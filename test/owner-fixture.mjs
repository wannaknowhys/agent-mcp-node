import assert from "node:assert/strict";
import { generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { loadConfig } from "../src/config.mjs";
import { AuthStore } from "../src/auth/store.mjs";
import { GoogleLogin, digest, CALLBACK } from "../src/auth/owner.mjs";

export const issuer = "https://mcp.example.test";
export const owner = { issuer, clientId: "fixture.apps.googleusercontent.com", email: "owner@example.test", secret: "fixture" };
export const muse = "https://agent.meta.ai/api/hatch/oauth/callback";
export const gemini = "https://oauth-redirect.googleusercontent.com/r/fixture";
export const chat = "https://chatgpt.com/connector_platform_oauth_redirect";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" };
const encode = o => Buffer.from(JSON.stringify(o)).toString("base64url");

export function signed(nonce, overrides = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const data = encode({ alg: "RS256", kid: "fixture", ...header }) + "." + encode({
    aud: owner.clientId, iss: "https://accounts.google.com", sub: "owner-sub", email: owner.email,
    email_verified: true, nonce, iat: now, exp: now + 120, ...overrides,
  });
  return data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
}

export function fixture(rootDir, workDir, { allowPrivateWeb = false, database = ":memory:" } = {}) {
  const config = loadConfig({ rootDir, env: {}, argv: ["--public-url", issuer, "--work-dir", workDir,
    "--allowed-origins", "https://gemini.google.com", "--allow-private-web", String(allowPrivateWeb)] });
  const google = new GoogleLogin(owner);
  google.keys = [jwk];
  google.expires = Infinity;
  google.exchange = async (code, login) => google.verifyIdToken(signed(login.nonce,
    code === "wrong" ? { email: "other@example.test" } : code === "changed" ? { sub: "different" } : {}), login.nonce);
  const authStore = new AuthStore({ owner, database, google });
  return { authStore, config };
}

export function post(url, data, headers = {}) {
  return fetch(url, { method: "POST", redirect: "manual", headers, body: new URLSearchParams(data) });
}

export async function register(base, redirect = muse, method) {
  return fetch(base + "/register", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: method }) });
}

export async function begin(base, target = muse, method) {
  const response = await register(base, target, method);
  assert.equal(response.status, 201);
  const client = await response.json();
  const verifier = randomBytes(48).toString("base64url");
  const start = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: target,
    code_challenge: digest(verifier, "base64url"), code_challenge_method: "S256",
    resource: issuer + "/mcp", state: "caller-state", scope: "mcp" });
  const auth = await fetch(base + "/authorize?" + start, { redirect: "manual" });
  assert.equal(auth.status, 302);
  assert.equal(auth.headers.get("referrer-policy"), "same-origin");
  const google = new URL(auth.headers.get("location"));
  assert.equal(google.origin, "https://accounts.google.com");
  assert.equal(google.searchParams.get("redirect_uri"), issuer + CALLBACK);
  assert.equal(google.searchParams.get("code_challenge_method"), "S256");
  assert.notEqual(google.searchParams.get("state"), "caller-state");
  const cookie = auth.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
  const headers = { Cookie: cookie.split(";")[0] };
  const callback = (code = "ok", h = headers) => fetch(base + CALLBACK + "?state=" +
    google.searchParams.get("state") + "&code=" + code, { headers: h, redirect: "manual" });
  return { base, callback, client, start, headers, verifier };
}

export async function consentPage(login) {
  const received = await login.callback();
  assert.equal(received.status, 303);
  assert.equal(received.headers.get("location"), "/oauth/review");
  const page = await fetch(login.base + "/oauth/review", { headers: login.headers, redirect: "manual" });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.ok(page.headers.get("content-security-policy").includes("form-action 'self'"));
  const csrf = (await page.text()).match(/name="csrf" value="([^"]+)"/)[1];
  return { csrf, decision: "allow" };
}

export async function codeGrant(base, target, method) {
  const login = await begin(base, target, method);
  const form = await consentPage(login);
  let answer = await post(base + "/oauth/consent", form, { ...login.headers, Origin: issuer });
  assert.equal(answer.headers.get("referrer-policy"), "same-origin");
  if (login.client.redirect_uris[0] === muse) {
    assert.equal(answer.status, 200);
    assert.match(await answer.text(), /href="\/oauth\/continue"/);
    answer = await fetch(base + "/oauth/continue", { headers: login.headers, redirect: "manual" });
    assert.equal(answer.status, 302);
  } else {
    assert.equal(answer.status, 303);
  }
  const url = new URL(answer.headers.get("location"));
  const client = login.client;
  assert.equal(url.origin + url.pathname, client.redirect_uris[0]);
  assert.equal(url.searchParams.get("iss"), issuer);
  assert.equal(url.searchParams.get("state"), "caller-state");
  const auth = { client_id: client.client_id };
  const headers = {};
  if (client.token_endpoint_auth_method === "client_secret_basic") {
    headers.Authorization = "Basic " + Buffer.from(client.client_id + ":" + client.client_secret).toString("base64");
    delete auth.client_id;
  } else if (client.client_secret) auth.client_secret = client.client_secret;
  const data = { ...auth, code: url.searchParams.get("code"), redirect_uri: client.redirect_uris[0],
    grant_type: "authorization_code", code_verifier: login.verifier };
  return { data, headers, auth, client };
}

export async function tokens(base, target, method) {
  const grant = await codeGrant(base, target, method);
  const res = await post(base + "/token", grant.data, grant.headers);
  assert.equal(res.status, 200);
  return { ...await res.json(), ...grant };
}
