// SQLite transactions serialize token rotation across requests and processes.
import { DatabaseSync } from "node:sqlite";
import { allowedRedirect, digest, GoogleLogin, MUSE } from "./owner.mjs";
import { constantTimeEqual, randomToken, verifyPkceS256 } from "./crypto.mjs";

const METHODS = ["client_secret_post", "client_secret_basic", "none"];
const LIFETIME = 30 * 86400;
const ACCESS = 900;
const now = () => Math.floor(Date.now() / 1000);
const validHash = h => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);

// A registration with no live family (no session) is retained this long after
// its last grant so a client whose 30-day family expired can re-authorize
// without re-registering; after that it is orphan cleanup material. Manual
// cleanup can choose a shorter retention explicitly. Clients with a live
// family are never cleanup candidates, so cleanup cannot kick a connected
// client, and there is no per-client permission tier: every live family has
// the same full access as before.
export const ORPHAN_CLIENT_RETENTION_SECONDS = 30 * 86400;
const UNUSED_CLIENT_RETENTION_SECONDS = 86400;

// client_name is self-reported at dynamic registration and is never an
// identity: it is stored only so the owner can recognise a registration in
// listings and on the consent page, always labelled unverified. Revocation
// is by exact client_id / family_id only.
export function sanitizeClientName(value) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120).trim();
  return cleaned || null;
}

const iso = epochSeconds => epochSeconds == null ? null : new Date(epochSeconds * 1000).toISOString();

export class AuthStore {
  constructor({ owner, database, seed, requireInitialized = false, requirePin = false, google = new GoogleLogin(owner) }) {
    this.google = google;
    this.issuer = owner.issuer;
    this.resource = this.issuer + "/mcp";
    this.extra = owner.extra ?? [];
    this.pending = new Map();
    this.codes = new Map();
    // Python json.dumps uses comma-space separators for these ASCII strings.
    const binding = digest("[" + [this.resource, owner.clientId, owner.email]
      .map(value => JSON.stringify(value)).join(", ") + "]");
    this.db = new DatabaseSync(database);
    try {
      this.db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;");
      this.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, pin TEXT);
          CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, method TEXT NOT NULL, secret TEXT NOT NULL,
            redirects TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS families (id TEXT PRIMARY KEY, client TEXT REFERENCES clients(id) ON DELETE CASCADE,
            deadline INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, family TEXT REFERENCES families(id) ON DELETE CASCADE,
            kind TEXT NOT NULL, expires INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS tokens_family ON tokens(family);
        `);
        // Lifecycle metadata lives in side tables so the original
        // clients/families/tokens shapes are unchanged: upgrading in place
        // never invalidates a live registration or family, and existing rows
        // simply have no metadata row (unknown name / last use).
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS client_lifecycle (client TEXT PRIMARY KEY
            REFERENCES clients(id) ON DELETE CASCADE, name TEXT, last_used INTEGER);
          CREATE TABLE IF NOT EXISTS family_lifecycle (family TEXT PRIMARY KEY
            REFERENCES families(id) ON DELETE CASCADE, created INTEGER, last_used INTEGER);
        `);
        const existing = this.db.prepare("SELECT * FROM owner").get();
        if (requireInitialized && !existing) throw new Error("Owner database is not initialized");
        if (existing && existing.binding !== binding) throw new Error("OAuth owner binding changed");
        if (seed && existing) throw new Error("Cannot reseed an initialized owner database");
        if (requirePin && !(existing ? validHash(existing.pin) : seed?.owner?.subject)) {
          throw new Error("Owner pin required");
        }
        if (existing) return;
        if (seed && (seed.owner?.binding !== binding || typeof seed.owner.subject !== "string" ||
            !seed.owner.subject || !seed.clients || typeof seed.clients !== "object" || Array.isArray(seed.clients))) {
          throw new Error("Python owner pin or binding mismatch");
        }
        this.db.prepare("INSERT INTO owner VALUES(1,?,?)")
          .run(binding, seed ? digest(seed.owner.subject) : null);
        for (const [id, client] of Object.entries(seed?.clients ?? {})) {
          // Older Google clients have a secret hash but no recorded Basic/POST preference.
          const method = client.method ?? "legacy_secret";
          if (!/^amcp-client-[\w-]+$/.test(id) || !this.redirectsOK(client.redirect_uris) ||
              ![...METHODS, "legacy_secret"].includes(method) ||
              (method === "none" ? client.secret_hash !== "" : !validHash(client.secret_hash))) {
            throw new Error("Invalid Python client registration");
          }
          this.db.prepare("INSERT INTO clients VALUES(?,?,?,?,?,1)")
            .run(id, method, client.secret_hash, JSON.stringify(client.redirect_uris), now());
          this.db.prepare("INSERT INTO client_lifecycle(client,name) VALUES(?,?)")
            .run(id, sanitizeClientName(client.client_name));
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  closed = false;

  close() {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  pin(subject) {
    if (typeof subject !== "string" || !subject) return false;
    const pin = digest(subject);
    this.db.prepare("UPDATE owner SET pin=? WHERE pin IS NULL").run(pin);
    return this.db.prepare("SELECT pin FROM owner").get().pin === pin;
  }

  redirectsOK(uris) {
    return Array.isArray(uris) && uris.length >= 1 && uris.length <= 12 &&
      uris.every(uri => allowedRedirect(uri, this.extra));
  }

  client(id) {
    if (!id) return null;
    const row = this.db.prepare(`SELECT c.*, m.name AS name, m.last_used AS last_used
      FROM clients c LEFT JOIN client_lifecycle m ON m.client = c.id WHERE c.id=?`).get(id);
    if (!row) return null;
    const redirects = JSON.parse(row.redirects);
    return this.redirectsOK(redirects) ? { ...row, redirects } : null;
  }

  // Delete registrations that hold no session: never-used registrations past
  // the short window, and used registrations with no family whose last grant
  // is past the retention window. Bounded per call; returns removed ids.
  #cleanupOrphans(at, { retentionSeconds = ORPHAN_CLIENT_RETENTION_SECONDS, limit = 128, dryRun = false } = {}) {
    if (!dryRun) this.db.prepare("DELETE FROM families WHERE deadline<=?").run(at);
    const rows = this.db.prepare(`
      SELECT c.id FROM clients c
      LEFT JOIN client_lifecycle m ON m.client = c.id
      WHERE NOT EXISTS (SELECT 1 FROM families f WHERE f.client = c.id AND f.deadline > ?)
        AND ((c.used = 0 AND c.created < ?)
          OR COALESCE(m.last_used, c.created) <= ?)
      ORDER BY c.created ASC LIMIT ?`).all(
      at, at - UNUSED_CLIENT_RETENTION_SECONDS, at - retentionSeconds, limit);
    const ids = rows.map(row => row.id);
    if (!dryRun && ids.length) {
      const remove = this.db.prepare("DELETE FROM clients WHERE id=?");
      for (const id of ids) remove.run(id);
      this.#purgePending(ids);
    }
    return ids;
  }

  #purgePending(clientIds) {
    const ids = new Set(clientIds);
    for (const [key, record] of this.pending) {
      if (record?.clientId && ids.has(record.clientId)) this.pending.delete(key);
    }
    for (const [key, record] of this.codes) {
      if (record?.clientId && ids.has(record.clientId)) this.codes.delete(key);
    }
  }

  register(body) {
    const uris = body?.redirect_uris;
    if (!this.redirectsOK(uris)) return { error: "invalid_redirect_uri" };
    const method = Object.hasOwn(body, "token_endpoint_auth_method") ? body.token_endpoint_auth_method :
      (uris.every(uri => MUSE.has(uri)) ? "none" : "client_secret_post");
    if (!METHODS.includes(method)) return { error: "invalid_client_metadata" };
    const id = "amcp-client-" + randomToken();
    const secret = method === "none" ? "" : "amcp-secret-" + randomToken();
    const created = now();
    const name = sanitizeClientName(body?.client_name);
    return this.transaction(() => {
      this.#cleanupOrphans(created);
      if (this.db.prepare("SELECT count(*) n FROM clients WHERE used=0").get().n >= 128) {
        return { error: "temporarily_unavailable" };
      }
      this.db.prepare("INSERT INTO clients VALUES(?,?,?,?,?,0)")
        .run(id, method, secret ? digest(secret) : "", JSON.stringify(uris), created);
      this.db.prepare("INSERT INTO client_lifecycle(client,name) VALUES(?,?)").run(id, name);
      return {
        client_id: id, client_id_issued_at: created, redirect_uris: uris,
        client_name: name ?? "mcp-client",
        grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        token_endpoint_auth_method: method,
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      };
    });
  }

  authenticate(form, header) {
    let id = form.get("client_id");
    let secret = form.get("client_secret");
    if (header !== undefined) {
      if (!/^Basic [A-Za-z0-9+/]+=*$/i.test(header) || form.has("client_secret")) return null;
      const parts = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
      if (parts.length !== 2 || (id !== null && parts[0] !== id)) return null;
      [id, secret] = parts;
    }
    const client = this.client(id);
    if (!client) return null;
    if (client.method === "none") return !header && !secret ? id : null;
    if (client.method !== "legacy_secret" && client.method !== (header ? "client_secret_basic" : "client_secret_post")) return null;
    return secret && constantTimeEqual(digest(secret), client.secret) ? id : null;
  }

  prune() {
    for (const map of [this.pending, this.codes]) {
      for (const [key, record] of map) if (record.expires <= Date.now()) map.delete(key);
    }
  }

  exchange(clientId, form) {
    return this.exchangeDetailed(clientId, form).pair;
  }

  // Refresh-token reuse policy: a spent refresh token presented again is
  // indistinguishable between a legitimate client retrying after a lost
  // response and an attacker replaying a stolen token. Returning a pair to
  // the spent presenter (which would also require storing plaintext tokens,
  // today only hashes are kept) or sparing the family for a grace window
  // would both weaken replay detection/containment, so neither is offered:
  // the family is revoked and the presenter gets invalid_grant. Recovery is
  // a fresh Google-owner authorization, which creates a new family and does
  // not disturb other clients; if a leak is suspected, revoke the whole
  // client locally (see manage.mjs) before re-authorizing.
  exchangeDetailed(clientId, form) {
    this.prune();
    const grant = form.get("grant_type");
    let family;
    if (grant === "authorization_code") {
      const hash = digest(form.get("code") ?? "");
      const code = this.codes.get(hash);
      this.codes.delete(hash);
      const verifier = form.get("code_verifier");
      if (!code || code.clientId !== clientId || code.redirect !== form.get("redirect_uri") ||
          !/^[\w.~-]{43,128}$/.test(verifier) || !verifyPkceS256(verifier, code.challenge)) {
        return { pair: null, outcome: "invalid_code" };
      }
    } else if (grant !== "refresh_token") return { pair: null, outcome: "unsupported_grant" };

    return this.transaction(() => {
      const at = now();
      this.db.prepare("DELETE FROM families WHERE deadline<=?").run(at);
      this.db.prepare("DELETE FROM tokens WHERE expires<=?").run(at);
      let deadline = at + LIFETIME;
      if (grant === "refresh_token") {
        const hash = digest(form.get("refresh_token") ?? "");
        const old = this.db.prepare(`SELECT t.kind,t.family,f.deadline FROM tokens t
          JOIN families f ON f.id=t.family WHERE t.hash=? AND f.client=?`).get(hash, clientId);
        // Unknown, access-kind, or another client's token: reject only this
        // attempt. In particular a spent token replayed under a different
        // client registration does not revoke the victim family.
        if (!old || old.kind === "access") return { pair: null, outcome: "invalid_grant" };
        if (old.kind === "spent") {
          // Commit the deletion even though the replay receives invalid_grant.
          this.db.prepare("DELETE FROM families WHERE id=?").run(old.family);
          return { pair: null, outcome: "refresh_replay_family_revoked" };
        }
        if (old.kind !== "refresh") return { pair: null, outcome: "invalid_grant" };
        family = old.family;
        deadline = old.deadline;
        this.db.prepare("UPDATE tokens SET kind='spent' WHERE hash=?").run(hash);
        this.db.prepare(`INSERT INTO family_lifecycle(family,last_used) VALUES(?,?)
          ON CONFLICT(family) DO UPDATE SET last_used=excluded.last_used`).run(family, at);
      } else {
        family = randomToken();
        this.db.prepare("INSERT INTO families VALUES(?,?,?)").run(family, clientId, deadline);
        this.db.prepare("INSERT INTO family_lifecycle(family,created,last_used) VALUES(?,?,?)")
          .run(family, at, at);
      }
      this.db.prepare("UPDATE clients SET used=1 WHERE id=?").run(clientId);
      this.db.prepare(`INSERT INTO client_lifecycle(client,last_used) VALUES(?,?)
        ON CONFLICT(client) DO UPDATE SET last_used=excluded.last_used`).run(clientId, at);
      const access = "amcp-access-" + randomToken();
      const refresh = "amcp-refresh-" + randomToken();
      const ttl = Math.min(ACCESS, deadline - at);
      const insert = this.db.prepare("INSERT INTO tokens VALUES(?,?,?,?)");
      insert.run(digest(access), family, "access", at + ttl);
      insert.run(digest(refresh), family, "refresh", deadline);
      return {
        pair: { access_token: access, refresh_token: refresh, expires_in: ttl, token_type: "Bearer", scope: "mcp" },
        outcome: grant === "refresh_token" ? "refresh_rotated" : "authorization_code_exchanged",
      };
    });
  }

  activeFamily(family) {
    if (this.closed) return false;
    const f = this.db.prepare("SELECT client FROM families WHERE id=? AND deadline>?").get(family, now());
    return Boolean(f && this.client(f.client));
  }

  verifyBearer(token) {
    if (this.closed) return null;
    if (typeof token !== "string" || !token.startsWith("amcp-access-")) return null;
    const t = this.db.prepare(`SELECT f.client, t.family FROM tokens t JOIN families f ON t.family=f.id
      WHERE t.kind='access' AND t.hash=? AND t.expires>? AND f.deadline>?`).get(digest(token), now(), now());
    if (!t || !this.client(t.client)) return null;
    return { mode: "oauth", clientId: t.client, family: t.family, scopes: ["mcp"], token };
  }

  // ---- Local lifecycle management (no HTTP route exposes these) ----
  // Output never contains client secrets, secret hashes, or token hashes.
  // familyId/clientId are identifiers for the local operator, not credentials.

  listClients() {
    const at = now();
    const clients = this.db.prepare(`SELECT c.*, m.name AS lifecycle_name, m.last_used AS lifecycle_last_used
      FROM clients c LEFT JOIN client_lifecycle m ON m.client = c.id
      ORDER BY c.created ASC, c.id ASC`).all();
    const families = this.db.prepare(`
      SELECT f.*, m.created AS lifecycle_created, m.last_used AS lifecycle_last_used,
        (SELECT count(*) FROM tokens t WHERE t.family = f.id AND t.kind = 'access' AND t.expires > ?) AS live_access,
        (SELECT count(*) FROM tokens t WHERE t.family = f.id AND t.kind = 'spent') AS spent_refresh
      FROM families f LEFT JOIN family_lifecycle m ON m.family = f.id
      ORDER BY m.created ASC, f.id ASC`).all(at);
    const byClient = new Map();
    for (const f of families) {
      const entry = {
        familyId: f.id,
        clientId: f.client,
        createdAt: iso(f.lifecycle_created),
        lastUsedAt: iso(f.lifecycle_last_used),
        deadlineAt: iso(f.deadline),
        active: f.deadline > at,
        liveAccessTokens: f.live_access,
        spentRefreshTokens: f.spent_refresh,
      };
      if (!byClient.has(f.client)) byClient.set(f.client, []);
      byClient.get(f.client).push(entry);
    }
    return clients.map(row => {
      const own = byClient.get(row.id) ?? [];
      let redirects = [];
      try { redirects = JSON.parse(row.redirects); } catch { /* surfaced as empty; client() rejects it */ }
      return {
        clientId: row.id,
        // Self-reported at registration; may be absent (legacy) or misleading.
        clientName: row.lifecycle_name ?? null,
        clientNameSelfReported: true,
        method: row.method,
        redirects,
        createdAt: iso(row.created),
        lastUsedAt: iso(row.lifecycle_last_used),
        used: row.used === 1,
        familyCount: own.length,
        activeFamilyCount: own.filter(f => f.active).length,
        families: own,
      };
    });
  }

  revokeFamily(familyId) {
    if (typeof familyId !== "string" || !familyId) return { revoked: false, familyId: familyId ?? null };
    return this.transaction(() => {
      const family = this.db.prepare("SELECT id, client FROM families WHERE id=?").get(familyId);
      if (!family) return { revoked: false, familyId };
      const tokens = this.db.prepare("SELECT count(*) n FROM tokens WHERE family=?").get(familyId).n;
      this.db.prepare("DELETE FROM families WHERE id=?").run(familyId);
      return { revoked: true, familyId, clientId: family.client, tokensRevoked: tokens };
    });
  }

  revokeClient(clientId) {
    if (typeof clientId !== "string" || !clientId) return { revoked: false, clientId: clientId ?? null };
    const result = this.transaction(() => {
      const client = this.db.prepare(`SELECT c.id, m.name FROM clients c
        LEFT JOIN client_lifecycle m ON m.client = c.id WHERE c.id=?`).get(clientId);
      if (!client) return { revoked: false, clientId };
      const families = this.db.prepare("SELECT count(*) n FROM families WHERE client=?").get(clientId).n;
      const tokens = this.db.prepare(`SELECT count(*) n FROM tokens t
        JOIN families f ON f.id = t.family WHERE f.client=?`).get(clientId).n;
      // Foreign-key cascade removes the client's families and their tokens;
      // other clients and their families are untouched.
      this.db.prepare("DELETE FROM clients WHERE id=?").run(clientId);
      return {
        revoked: true, clientId, clientName: client.name ?? null,
        familiesRevoked: families, tokensRevoked: tokens,
      };
    });
    if (result.revoked) this.#purgePending([clientId]);
    return result;
  }

  cleanupOrphanClients({ olderThanSeconds = ORPHAN_CLIENT_RETENTION_SECONDS, dryRun = false, limit = 1000 } = {}) {
    if (!Number.isSafeInteger(olderThanSeconds) || olderThanSeconds < 0) {
      throw new Error("olderThanSeconds must be a non-negative integer");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
      throw new Error("limit must be an integer between 1 and 10000");
    }
    return this.transaction(() => {
      const ids = this.#cleanupOrphans(now(), { retentionSeconds: olderThanSeconds, limit, dryRun });
      return { dryRun: Boolean(dryRun), olderThanSeconds, removedClientIds: ids, removed: dryRun ? 0 : ids.length };
    });
  }
}
