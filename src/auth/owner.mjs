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

export function loadOwner(config) {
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
    const secret = Object.hasOwn(doc.web, "client_secret_dpapi")
      ? unprotect(doc.web.client_secret_dpapi) : doc.web.client_secret;
    if (typeof secret !== "string" || !secret.trim()) throw new Error();
    return { issuer, email, clientId, secret, extra };
  } catch {
    throw new Error("Invalid Google owner configuration, callback or Windows user. Check owner_file.");
  }
}

async function googleJson(url, options = {}) {
  const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Google request failed");
  return response.json();
}

export class GoogleLogin {
  constructor(owner) {
    this.owner = owner;
    this.keys = [];
    this.nextFetch = 0;
    this.expires = 0;
    this.fetching = null;
  }

  url({ state, nonce, verifier }, redirectUri = this.owner.issuer + CALLBACK) {
    return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
      client_id: this.owner.clientId, redirect_uri: redirectUri,
      response_type: "code", scope: "openid email", prompt: "select_account", state, nonce,
      code_challenge: digest(verifier, "base64url"), code_challenge_method: "S256",
    });
  }

  async key(kid) {
    const find = () => this.keys.find(k => k.kid === kid && k.kty === "RSA" &&
      (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256"));
    if (this.expires <= Date.now() || !find()) {
      if (!this.fetching) {
        if (Date.now() < this.nextFetch) throw new Error("Signing key unavailable");
        this.nextFetch = Date.now() + 5000;
        this.fetching = googleJson(JWKS).then(({ keys }) => {
          if (!Array.isArray(keys)) throw new Error("Invalid Google signing keys");
          this.keys = keys;
          this.expires = Date.now() + 300000;
        }).finally(() => { this.fetching = null; });
      }
      await this.fetching;
    }
    const jwk = find();
    if (!jwk) throw new Error("Unknown signing key");
    return createPublicKey({ key: jwk, format: "jwk" });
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
