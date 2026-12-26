// SQLite transactions serialize token rotation across requests and processes.
import { DatabaseSync } from "node:sqlite";
import { allowedRedirect, digest, GoogleLogin, MUSE } from "./owner.mjs";
import { constantTimeEqual, randomToken, verifyPkceS256 } from "./crypto.mjs";

const METHODS = ["client_secret_post", "client_secret_basic", "none"];
const LIFETIME = 30 * 86400;
const ACCESS = 900;
const now = () => Math.floor(Date.now() / 1000);
const validHash = h => typeof h === "string" && /^[0-9a-f]{64}$/.test(h);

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
    const row = this.db.prepare("SELECT * FROM clients WHERE id=?").get(id);
    if (!row) return null;
    const redirects = JSON.parse(row.redirects);
    return this.redirectsOK(redirects) ? { ...row, redirects } : null;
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
    return this.transaction(() => {
      this.db.prepare("DELETE FROM clients WHERE used=0 AND created<?").run(created - 86400);
      if (this.db.prepare("SELECT count(*) n FROM clients WHERE used=0").get().n >= 128) {
        return { error: "temporarily_unavailable" };
      }
      this.db.prepare("INSERT INTO clients VALUES(?,?,?,?,?,0)")
        .run(id, method, secret ? digest(secret) : "", JSON.stringify(uris), created);
      return {
        client_id: id, client_id_issued_at: created, redirect_uris: uris,
        client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "mcp-client",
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
    this.prune();
    const grant = form.get("grant_type");
    let family;
    if (grant === "authorization_code") {
      const hash = digest(form.get("code") ?? "");
      const code = this.codes.get(hash);
      this.codes.delete(hash);
      const verifier = form.get("code_verifier");
      if (!code || code.clientId !== clientId || code.redirect !== form.get("redirect_uri") ||
          !/^[\w.~\-]{43,128}$/.test(verifier) || !verifyPkceS256(verifier, code.challenge)) return null;
    } else if (grant !== "refresh_token") return null;

    return this.transaction(() => {
      const at = now();
      this.db.prepare("DELETE FROM families WHERE deadline<=?").run(at);
      this.db.prepare("DELETE FROM tokens WHERE expires<=?").run(at);
      let deadline = at + LIFETIME;
      if (grant === "refresh_token") {
        const hash = digest(form.get("refresh_token") ?? "");
        const old = this.db.prepare(`SELECT t.kind,t.family,f.deadline FROM tokens t
          JOIN families f ON f.id=t.family WHERE t.hash=? AND f.client=?`).get(hash, clientId);
        if (!old || old.kind === "access") return null;
        if (old.kind === "spent") {
          // Commit the deletion even though the replay receives invalid_grant.
          this.db.prepare("DELETE FROM families WHERE id=?").run(old.family);
          return null;
        }
        if (old.kind !== "refresh") return null;
        family = old.family;
        deadline = old.deadline;
        this.db.prepare("UPDATE tokens SET kind='spent' WHERE hash=?").run(hash);
      } else {
        family = randomToken();
        this.db.prepare("UPDATE clients SET used=1 WHERE id=?").run(clientId);
        this.db.prepare("INSERT INTO families VALUES(?,?,?)").run(family, clientId, deadline);
      }
      const access = "amcp-access-" + randomToken();
      const refresh = "amcp-refresh-" + randomToken();
      const ttl = Math.min(ACCESS, deadline - at);
      const insert = this.db.prepare("INSERT INTO tokens VALUES(?,?,?,?)");
      insert.run(digest(access), family, "access", at + ttl);
      insert.run(digest(refresh), family, "refresh", deadline);
      return { access_token: access, refresh_token: refresh, expires_in: ttl, token_type: "Bearer", scope: "mcp" };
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
}
