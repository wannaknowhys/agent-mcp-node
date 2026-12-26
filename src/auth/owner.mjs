import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";

export const CALLBACK = "/oauth/google/callback";
export const MUSE = new Set([
  "https://agent.meta.ai/api/hatch/oauth/callback",
  "https://muse.ai/api/hatch/oauth/callback",
  "https://platform.muse.ai/oauth/credential-test/callback",
]);
const GOOGLE = /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[A-Za-z0-9._~-]+$/;
const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
const JWKS = "https://www.googleapis.com/oauth2/v3/certs";
const TOKEN = "https://oauth2.googleapis.com/token";

// JWKS cache policy. A successful fetch replaces the key set outright, so a
// key Google stops publishing (rotation or revocation) stops being trusted as
// soon as that fetch lands. Freshness follows the response Cache-Control
// max-age, clamped so a hostile or broken header can neither pin keys for an
// unbounded time nor force a fetch on every login. If a refresh fetch fails,
// a cached key that matches the token's kid may still be used for a bounded
// stale grace past its fresh expiry; an unknown kid or a cache older than
// that is never trusted. Token claim checks (exp/iss/aud/nonce/email/sub)
// are unchanged in every path.
export const JWKS_DEFAULT_MAX_AGE_MS = 300_000;
export const JWKS_MIN_MAX_AGE_MS = 30_000;
export const JWKS_MAX_MAX_AGE_MS = 3_600_000;
export const JWKS_STALE_GRACE_MS = 15 * 60_000;
export const JWKS_MIN_FETCH_INTERVAL_MS = 15_000;

export function allowedRedirect(uri, extra = []) {
  if (typeof uri !== "string" || uri.length > 1024 || /[^\x21-\x7e]|[\\#*]/.test(uri)) return false;
  if (!URL.canParse(uri) || uri.includes("@")) return false;
  const u = new URL(uri);
  return u.protocol === "https:" && !u.username && !u.password && u.href === uri &&
    ![".", ".."].includes(uri.split("/").at(-1)) &&
    (GOOGLE.test(uri) || uri === CHATGPT || MUSE.has(uri) || extra.includes(uri));
}

export function digest(value, encoding = "hex") {
  return createHash("sha256").update(value).digest(encoding);
}

// Match the existing Windows CurrentUser DPAPI envelope. No secret in argv or files.
function unprotect(blob) {
  if (process.platform !== "win32" || typeof blob !== "string" || !blob) throw new Error("DPAPI required");
  const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$b = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$out = [Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser')",
    "[Console]::OpenStandardOutput().Write($out,0,$out.Length)",
  ].join("\n");
  return execFileSync(exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true, timeout: 10000, input: blob, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  });
}

/**
 * Parse owner configuration without decrypting or returning any secret.
 *
 * Secret storage contract:
 * - `web.client_secret_dpapi` (Windows CurrentUser DPAPI) is the supported
 *   production form and is authoritative when present: if it cannot be
 *   decrypted, loading fails and never downgrades to a plaintext value that
 *   may also be present in the file.
 * - `web.client_secret` plaintext is a legacy/development compatibility form.
 *   It still loads, but `secretSource` reports "plaintext" and loadOwner
 *   warns at startup so the exposure is explicit, not silent.
 * Local management tooling uses this metadata form so listing or revoking
 * clients never needs the Google client secret at all.
 */
function parseOwnerFile(config) {
  const issuer = config.public_url;
  if (!issuer?.startsWith("https://") || !URL.canParse(issuer) ||
      new URL(issuer).origin !== issuer || issuer.includes("*")) {
    throw new Error("Google owner login requires an exact HTTPS public_url origin");
  }
  try {
    const doc = JSON.parse(fs.readFileSync(config.ownerFile, "utf8").replace(/^\uFEFF/, ""));
    const email = doc.owner_email.trim().toLowerCase();
    const { client_id: clientId, redirect_uris: redirects } = doc.web;
    const extra = doc.extra_redirect_uris ?? [];
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
        !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId) ||
        !Array.isArray(redirects) || !redirects.includes(issuer + CALLBACK) ||
        !Array.isArray(extra) || !extra.every(uri => allowedRedirect(uri, extra))) throw new Error();
    const hasDpapi = Object.hasOwn(doc.web, "client_secret_dpapi");
    const hasPlaintext = Object.hasOwn(doc.web, "client_secret");
    if (!hasDpapi && !hasPlaintext) throw new Error();
    return {
      meta: {
        issuer, email, clientId, extra,
        secretSource: hasDpapi ? "dpapi" : "plaintext",
        hasPlaintextSecret: hasPlaintext,
      },
      web: doc.web,
    };
  } catch {
    throw new Error("Invalid Google owner configuration, callback or Windows user. Check owner_file.");
  }
}

export function loadOwnerMetadata(config) {
  return parseOwnerFile(config).meta;
}

export function loadOwner(config, { warn = message => console.warn(message) } = {}) {
  const { meta: owner, web } = parseOwnerFile(config);
  let secret;
  try {
    secret = owner.secretSource === "dpapi" ? unprotect(web.client_secret_dpapi) : web.client_secret;
  } catch {
    throw new Error("Invalid Google owner configuration, callback or Windows user. Check owner_file.");
  }
  if (typeof secret !== "string" || !secret.trim()) {
    throw new Error("Invalid Google owner configuration, callback or Windows user. Check owner_file.");
  }
  if (owner.secretSource === "plaintext") {
    warn("WARNING: owner client_secret is stored in plaintext in owner_file; " +
      "migrate to client_secret_dpapi (Windows CurrentUser DPAPI) and remove the plaintext value.");
  } else if (owner.hasPlaintextSecret) {
    warn("WARNING: owner_file also contains a plaintext client_secret next to client_secret_dpapi; " +
      "the DPAPI value is authoritative, remove the plaintext value.");
  }
  return { ...owner, secret };
}

async function googleFetch(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Google request failed");
  return response;
}

async function googleJson(url, options = {}) {
  return (await googleFetch(url, options)).json();
}

function jwksMaxAgeMs(cacheControl) {
  const match = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(cacheControl ?? "");
  if (!match) return JWKS_DEFAULT_MAX_AGE_MS;
  const seconds = Number(match[1]);
  if (!Number.isSafeInteger(seconds)) return JWKS_DEFAULT_MAX_AGE_MS;
  return Math.min(JWKS_MAX_MAX_AGE_MS, Math.max(JWKS_MIN_MAX_AGE_MS, seconds * 1000));
}

function usableKeys(keys) {
  if (!Array.isArray(keys)) return null;
  const usable = keys.filter(k => k && typeof k === "object" &&
    typeof k.kid === "string" && k.kid && k.kty === "RSA" &&
    (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256") &&
    typeof k.n === "string" && k.n && typeof k.e === "string" && k.e).slice(0, 32);
  return usable.length ? usable : null;
}

export class GoogleLogin {
  constructor(owner, { now = () => Date.now(), staleGraceMs = JWKS_STALE_GRACE_MS,
    minFetchIntervalMs = JWKS_MIN_FETCH_INTERVAL_MS } = {}) {
    this.owner = owner;
    this.keys = [];
    this.nextFetch = 0;
    this.expires = 0;
    this.fetching = null;
    this.now = now;
    this.staleGraceMs = staleGraceMs;
    this.minFetchIntervalMs = minFetchIntervalMs;
  }

  url({ state, nonce, verifier }, redirectUri = this.owner.issuer + CALLBACK) {
    return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
      client_id: this.owner.clientId, redirect_uri: redirectUri,
      response_type: "code", scope: "openid email", prompt: "select_account", state, nonce,
      code_challenge: digest(verifier, "base64url"), code_challenge_method: "S256",
    });
  }

  #find(kid) {
    return this.keys.find(k => k.kid === kid && k.kty === "RSA" &&
      (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256"));
  }

  #publicKey(jwk) {
    try {
      return createPublicKey({ key: jwk, format: "jwk" });
    } catch {
      throw new Error("Unknown signing key");
    }
  }

  async key(kid) {
    const cached = this.#find(kid);
    if (cached && this.expires > this.now()) return this.#publicKey(cached);

    // Bounded stale fallback: only a kid we already hold, only within the
    // grace window past fresh expiry. Anything else must fetch or fail.
    const staleUsable = () => {
      const hit = this.#find(kid);
      return hit && this.expires > 0 && this.now() < this.expires + this.staleGraceMs ? hit : null;
    };

    if (!this.fetching) {
      if (this.now() < this.nextFetch) {
        const stale = staleUsable();
        if (stale) return this.#publicKey(stale);
        throw new Error("Signing key unavailable");
      }
      this.nextFetch = this.now() + this.minFetchIntervalMs;
      this.fetching = (async () => {
        const response = await googleFetch(JWKS);
        const { keys } = await response.json();
        const usable = usableKeys(keys);
        // A malformed payload must not evict a still-usable cache.
        if (!usable) throw new Error("Invalid Google signing keys");
        this.keys = usable;
        this.expires = this.now() + jwksMaxAgeMs(response.headers?.get?.("cache-control"));
      })().finally(() => { this.fetching = null; });
    }
    try {
      await this.fetching;
    } catch (error) {
      const stale = staleUsable();
      if (stale) return this.#publicKey(stale);
      throw error;
    }
    const jwk = this.#find(kid);
    if (!jwk) throw new Error("Unknown signing key");
    return this.#publicKey(jwk);
  }

  async verifyIdToken(jwt, nonce) {
    const invalid = new Error("Invalid Google identity");
    if (typeof jwt !== "string" || jwt.length > 16384 ||
        !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) throw invalid;
    const [head, payload, sig] = jwt.split(".");
    const decode = value => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const h = decode(head);
    if (h.alg !== "RS256" || h.crit !== undefined || typeof h.kid !== "string" || !h.kid ||
        !verify("RSA-SHA256", Buffer.from(head + "." + payload), await this.key(h.kid),
          Buffer.from(sig, "base64url"))) throw invalid;
    const c = decode(payload);
    const now = Math.floor(Date.now() / 1000);
    if (!["https://accounts.google.com", "accounts.google.com"].includes(c.iss) ||
        c.aud !== this.owner.clientId || (c.azp !== undefined && c.azp !== c.aud) ||
        !Number.isSafeInteger(c.exp) || c.exp <= now || !Number.isSafeInteger(c.iat) ||
        c.iat > now + 30 || c.iat >= c.exp ||
        (c.nbf !== undefined && (!Number.isSafeInteger(c.nbf) || c.nbf > now)) ||
        !nonce || c.nonce !== nonce || c.email_verified !== true ||
        typeof c.email !== "string" || c.email.toLowerCase() !== this.owner.email ||
        typeof c.sub !== "string" || !c.sub.trim()) throw invalid;
    return c.sub;
  }

  async exchange(code, login, redirectUri = this.owner.issuer + CALLBACK) {
    const response = await googleJson(TOKEN, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", code, client_id: this.owner.clientId,
        client_secret: this.owner.secret, redirect_uri: redirectUri,
        code_verifier: login.verifier,
      }),
    });
    return this.verifyIdToken(response.id_token, login.nonce);
  }
}
