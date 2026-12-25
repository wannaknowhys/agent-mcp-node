// Authentication store: loads hashed credentials and static OAuth clients,
// persists hashed OAuth tokens atomically, manages in-memory auth codes/CSRF,
// and enforces sliding-window rate limiting on login attempts.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  constantTimeEqual,
  hashTokenSha256,
  randomToken,
  verifyPasswordScrypt,
} from "./crypto.mjs";

const AUTH_CODE_TTL_MS = 60 * 1000;
const CSRF_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_S = 3600; // 1 hour
const REFRESH_TOKEN_TTL_S = 30 * 24 * 3600; // 30 days
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX_FAILURES_PER_IP = 5;
const RATE_MAX_FAILURES_GLOBAL = 20;
const MAX_INFLIGHT_LOGIN_PER_IP = 1;
const MAX_INFLIGHT_LOGIN_GLOBAL = 4;
const AUTHORIZE_GET_WINDOW_MS = 60 * 1000;
const AUTHORIZE_GET_MAX_PER_IP = 30;
const TOKEN_RATE_WINDOW_MS = 60 * 1000;
const TOKEN_RATE_MAX_PER_IP = 30;
const MAX_PENDING_CSRF = 256;

function readJsonStrict(filePath, label) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse ${label} (${filePath}): ${err.message}`);
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export class AuthStore {
  constructor({ authFile, oauthClientsFile, oauthTokensFile }) {
    this.authFile = authFile;
    this.oauthClientsFile = oauthClientsFile;
    this.oauthTokensFile = oauthTokensFile;

    this.adminPasswordHash = null;
    this.staticBearerHashes = [];
    this.clients = new Map(); // client_id -> { name, client_id, client_secret, redirect_uris }

    // Persisted hashed token records:
    // accessTokens: Map<sha256_hash, { clientId, scope, expiresAt, refreshHash }>
    // refreshTokens: Map<sha256_hash, { clientId, scope, expiresAt }>
    this.accessTokens = new Map();
    this.refreshTokens = new Map();

    // Ephemeral in-memory maps (intentionally lost on restart)
    this.pendingCsrf = new Map(); // csrfToken -> { clientId, redirectUri, state, codeChallenge, scope, expiresAt }
    this.authCodes = new Map(); // code -> { clientId, redirectUri, codeChallenge, scope, expiresAt }

    // Sliding-window failed login timestamps and inflight scrypt concurrency guards
    this.ipFailures = new Map();
    this.globalFailures = [];
    this.inflightLoginGlobal = 0;
    this.inflightLoginByIp = new Map();
    this.authorizeGetHits = new Map();
    this.tokenHits = new Map();

    this._loadSecrets();
    this._loadPersistedTokens();
  }

  _loadSecrets() {
    const auth = readJsonStrict(this.authFile, "auth secrets");
    if (!auth || typeof auth !== "object") {
      throw new Error(
        `Missing auth secrets file at ${this.authFile}. Run "npm run init-config" first.`,
      );
    }

    if (typeof auth.admin_password_hash === "string" && auth.admin_password_hash.startsWith("scrypt$")) {
      this.adminPasswordHash = auth.admin_password_hash;
    }

    if (Array.isArray(auth.static_bearer_hashes)) {
      for (const h of auth.static_bearer_hashes) {
        if (typeof h === "string" && /^sha256\$[0-9a-f]{64}$/i.test(h)) {
          this.staticBearerHashes.push(h.toLowerCase());
        }
      }
    }

    const clientsDoc = readJsonStrict(this.oauthClientsFile, "OAuth clients");
    if (clientsDoc && Array.isArray(clientsDoc.clients)) {
      for (const c of clientsDoc.clients) {
        if (
          !c ||
          typeof c.client_id !== "string" ||
          !c.client_id.trim() ||
          typeof c.client_secret !== "string" ||
          !c.client_secret.trim() ||
          !Array.isArray(c.redirect_uris)
        ) {
          throw new Error(
            `Invalid client entry in ${this.oauthClientsFile}: client_id, client_secret, and redirect_uris are required.`,
          );
        }
        const redirectUris = c.redirect_uris.map((u) => String(u).trim()).filter(Boolean);
        this.clients.set(c.client_id.trim(), {
          name: String(c.name || c.client_id).trim(),
          client_id: c.client_id.trim(),
          client_secret: c.client_secret.trim(),
          redirect_uris: redirectUris,
        });
      }
    }

    // Fail-closed: refuse to start if neither static bearer nor OAuth is usable.
    const oauthReady = Boolean(this.adminPasswordHash && this.clients.size > 0);
    const bearerReady = this.staticBearerHashes.length > 0;
    if (!oauthReady && !bearerReady) {
      throw new Error(
        "Fail-closed: neither static Bearer hashes nor OAuth credentials are configured. Run \"npm run init-config\".",
      );
    }
  }

  _loadPersistedTokens() {
    const doc = readJsonStrict(this.oauthTokensFile, "persisted OAuth tokens");
    if (!doc || typeof doc !== "object") return;
    const now = Date.now();
    if (Array.isArray(doc.access_tokens)) {
      for (const t of doc.access_tokens) {
        if (t && typeof t.hash === "string" && Number(t.expiresAt) > now) {
          this.accessTokens.set(t.hash, {
            clientId: t.clientId,
            scope: t.scope || "mcp",
            expiresAt: Number(t.expiresAt),
            refreshHash: t.refreshHash || null,
          });
        }
      }
    }
    if (Array.isArray(doc.refresh_tokens)) {
      for (const t of doc.refresh_tokens) {
        if (t && typeof t.hash === "string" && Number(t.expiresAt) > now) {
          this.refreshTokens.set(t.hash, {
            clientId: t.clientId,
            scope: t.scope || "mcp",
            expiresAt: Number(t.expiresAt),
          });
        }
      }
    }
  }

  _persistTokens() {
    const now = Date.now();
    const accessList = [];
    for (const [hash, rec] of this.accessTokens.entries()) {
      if (rec.expiresAt > now) {
        accessList.push({ hash, ...rec });
      } else {
        this.accessTokens.delete(hash);
      }
    }
    const refreshList = [];
    for (const [hash, rec] of this.refreshTokens.entries()) {
      if (rec.expiresAt > now) {
        refreshList.push({ hash, ...rec });
      } else {
        this.refreshTokens.delete(hash);
      }
    }
    writeJsonAtomic(this.oauthTokensFile, {
      version: 1,
      updated_at: new Date().toISOString(),
      access_tokens: accessList,
      refresh_tokens: refreshList,
    });
  }

  hasOAuthEnabled() {
    return Boolean(this.adminPasswordHash && this.clients.size > 0);
  }

  getClient(clientId) {
    if (typeof clientId !== "string") return null;
    return this.clients.get(clientId) ?? null;
  }

  verifyClientSecret(clientId, clientSecret) {
    const client = this.getClient(clientId);
    if (!client) return false;
    return constantTimeEqual(client.client_secret, clientSecret);
  }

  isAllowedRedirectUri(client, redirectUri) {
    if (!client || typeof redirectUri !== "string") return false;
    return client.redirect_uris.some((allowed) => constantTimeEqual(allowed, redirectUri));
  }

  /**
   * Dual-track bearer verification for /mcp.
   * Returns { mode, clientId, scopes } or null.
   */
  verifyBearer(rawToken) {
    if (typeof rawToken !== "string" || !rawToken) return null;
    const digest = hashTokenSha256(rawToken);

    // Track 1: static Bearer token hash
    for (const expected of this.staticBearerHashes) {
      if (constantTimeEqual(digest, expected)) {
        return {
          mode: "static_bearer",
          clientId: "static-bearer",
          scopes: ["mcp"],
          token: rawToken,
        };
      }
    }

    // Track 2: OAuth 2.0 access token hash
    const rec = this.accessTokens.get(digest);
    if (rec) {
      if (rec.expiresAt > Date.now()) {
        return {
          mode: "oauth",
          clientId: rec.clientId,
          scopes: rec.scope ? rec.scope.split(" ").filter(Boolean) : ["mcp"],
          token: rawToken,
        };
      }
      this.accessTokens.delete(digest);
    }

    return null;
  }

  // --- Rate limiting for /authorize password checks ---

  _pruneIpFailures(cutoff) {
    for (const [k, timestamps] of this.ipFailures.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        this.ipFailures.delete(k);
      } else if (fresh.length !== timestamps.length) {
        this.ipFailures.set(k, fresh);
      }
    }
  }

  checkRateLimit(ip) {
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    this.globalFailures = this.globalFailures.filter((ts) => ts > cutoff);
    if (this.ipFailures.size > 64) {
      this._pruneIpFailures(cutoff);
    }
    if (this.globalFailures.length >= RATE_MAX_FAILURES_GLOBAL) {
      return { allowed: false, retryAfterS: Math.ceil((this.globalFailures[0] + RATE_WINDOW_MS - now) / 1000) };
    }
    const list = (this.ipFailures.get(ip) || []).filter((ts) => ts > cutoff);
    if (list.length === 0) {
      this.ipFailures.delete(ip);
    } else {
      this.ipFailures.set(ip, list);
    }
    if (list.length >= RATE_MAX_FAILURES_PER_IP) {
      return { allowed: false, retryAfterS: Math.ceil((list[0] + RATE_WINDOW_MS - now) / 1000) };
    }
    return { allowed: true, retryAfterS: 0 };
  }

  recordLoginFailure(ip) {
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    if (this.ipFailures.size > 64) {
      this._pruneIpFailures(cutoff);
    }
    this.globalFailures.push(now);
    const list = (this.ipFailures.get(ip) || []).filter((ts) => ts > cutoff);
    list.push(now);
    this.ipFailures.set(ip, list);
  }

  /**
   * Atomically reserve a login/scrypt slot before running password verification.
   * Prevents parallel requests from bypassing sliding-window limits or saturating CPU.
   */
  reserveLoginSlot(ip) {
    const base = this.checkRateLimit(ip);
    if (!base.allowed) return base;

    const ipInflight = this.inflightLoginByIp.get(ip) || 0;
    const ipFailuresCount = (this.ipFailures.get(ip) || []).length;

    if (
      ipInflight >= MAX_INFLIGHT_LOGIN_PER_IP ||
      this.inflightLoginGlobal >= MAX_INFLIGHT_LOGIN_GLOBAL ||
      ipFailuresCount + ipInflight >= RATE_MAX_FAILURES_PER_IP ||
      this.globalFailures.length + this.inflightLoginGlobal >= RATE_MAX_FAILURES_GLOBAL
    ) {
      return { allowed: false, retryAfterS: 1 };
    }

    this.inflightLoginGlobal += 1;
    this.inflightLoginByIp.set(ip, ipInflight + 1);

    let released = false;
    return {
      allowed: true,
      retryAfterS: 0,
      release: (failed = false) => {
        if (released) return;
        released = true;
        this.inflightLoginGlobal = Math.max(0, this.inflightLoginGlobal - 1);
        const cur = (this.inflightLoginByIp.get(ip) || 1) - 1;
        if (cur <= 0) {
          this.inflightLoginByIp.delete(ip);
        } else {
          this.inflightLoginByIp.set(ip, cur);
        }
        if (failed) {
          this.recordLoginFailure(ip);
        }
      },
    };
  }

  checkTokenRateLimit(ip, now = Date.now()) {
    const cutoff = now - TOKEN_RATE_WINDOW_MS;
    for (const [key, timestamps] of this.tokenHits.entries()) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.tokenHits.delete(key);
      } else {
        this.tokenHits.set(key, kept);
      }
    }
    const list = this.tokenHits.get(ip) || [];
    if (list.length >= TOKEN_RATE_MAX_PER_IP) {
      const retryAfterS = Math.ceil((list[0] + TOKEN_RATE_WINDOW_MS - now) / 1000);
      return { allowed: false, retryAfterS: Math.max(1, retryAfterS) };
    }
    list.push(now);
    this.tokenHits.set(ip, list);
    return { allowed: true, retryAfterS: 0 };
  }

  async verifyAdminPassword(password) {
    if (!this.adminPasswordHash) return false;
    return verifyPasswordScrypt(password, this.adminPasswordHash);
  }

  checkAuthorizeGetLimit(ip, now = Date.now()) {
    const cutoff = now - AUTHORIZE_GET_WINDOW_MS;
    for (const [key, timestamps] of this.authorizeGetHits.entries()) {
      const kept = timestamps.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        this.authorizeGetHits.delete(key);
      } else {
        this.authorizeGetHits.set(key, kept);
      }
    }
    const list = this.authorizeGetHits.get(ip) || [];
    if (list.length >= AUTHORIZE_GET_MAX_PER_IP) {
      const retryAfterS = Math.ceil((list[0] + AUTHORIZE_GET_WINDOW_MS - now) / 1000);
      return { allowed: false, retryAfterS: Math.max(1, retryAfterS) };
    }
    list.push(now);
    this.authorizeGetHits.set(ip, list);
    return { allowed: true, retryAfterS: 0 };
  }

  // --- Ephemeral CSRF & authorization code management ---

  createPendingAuthorization(payload) {
    this._pruneEphemeral();
    while (this.pendingCsrf.size >= MAX_PENDING_CSRF) {
      const oldestKey = this.pendingCsrf.keys().next().value;
      if (oldestKey === undefined) break;
      this.pendingCsrf.delete(oldestKey);
    }
    const csrfToken = randomToken(24);
    this.pendingCsrf.set(csrfToken, {
      ...payload,
      expiresAt: Date.now() + CSRF_TTL_MS,
    });
    return csrfToken;
  }

  consumePendingAuthorization(csrfToken) {
    this._pruneEphemeral();
    const rec = this.pendingCsrf.get(csrfToken);
    if (!rec) return null;
    this.pendingCsrf.delete(csrfToken);
    if (rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  issueAuthCode(payload) {
    this._pruneEphemeral();
    const code = randomToken(32);
    this.authCodes.set(code, {
      ...payload,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });
    return code;
  }

  consumeAuthCode(code) {
    this._pruneEphemeral();
    const rec = this.authCodes.get(code);
    if (!rec) return null;
    this.authCodes.delete(code);
    if (rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  issueTokenPair({ clientId, scope = "mcp" }) {
    const accessToken = randomToken(32);
    const refreshToken = randomToken(32);
    const accessHash = hashTokenSha256(accessToken);
    const refreshHash = hashTokenSha256(refreshToken);
    const now = Date.now();

    this.accessTokens.set(accessHash, {
      clientId,
      scope,
      expiresAt: now + ACCESS_TOKEN_TTL_S * 1000,
      refreshHash,
    });
    this.refreshTokens.set(refreshHash, {
      clientId,
      scope,
      expiresAt: now + REFRESH_TOKEN_TTL_S * 1000,
    });
    this._persistTokens();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      scope,
    };
  }

  /**
   * Refresh an access token while returning the SAME refresh_token (no forced rotation),
   * avoiding re-link loops in clients like Gemini Web.
   */
  refreshAccessToken({ clientId, refreshToken }) {
    if (typeof refreshToken !== "string" || !refreshToken) return null;
    const refreshHash = hashTokenSha256(refreshToken);
    const rec = this.refreshTokens.get(refreshHash);
    if (!rec || rec.expiresAt <= Date.now() || rec.clientId !== clientId) {
      return null;
    }

    const accessToken = randomToken(32);
    const accessHash = hashTokenSha256(accessToken);
    this.accessTokens.set(accessHash, {
      clientId,
      scope: rec.scope,
      expiresAt: Date.now() + ACCESS_TOKEN_TTL_S * 1000,
      refreshHash,
    });
    this._persistTokens();

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_S,
      refresh_token: refreshToken,
      scope: rec.scope,
    };
  }

  _pruneEphemeral() {
    const now = Date.now();
    for (const [k, v] of this.pendingCsrf.entries()) {
      if (v.expiresAt <= now) this.pendingCsrf.delete(k);
    }
    for (const [k, v] of this.authCodes.entries()) {
      if (v.expiresAt <= now) this.authCodes.delete(k);
    }
  }
}
