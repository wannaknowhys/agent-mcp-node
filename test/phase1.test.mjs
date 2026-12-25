// Phase 1 end-to-end verification suite using Node.js built-in test runner.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  hashPasswordScrypt,
  verifyPasswordScrypt,
  hashTokenSha256,
  verifyPkceS256,
} from "../src/auth/crypto.mjs";
import { loadConfig } from "../src/config.mjs";
import { AuditLogger } from "../src/audit.mjs";
import { AuthStore } from "../src/auth/store.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { runInitConfig } from "../scripts/init-config.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-mcp-node-p1-"));
}

function pkceChallenge(verifier) {
  return crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
}

async function startTestServer(rootDir) {
  const config = loadConfig({ rootDir });
  const authStore = new AuthStore({
    authFile: config.authFile,
    oauthClientsFile: config.oauthClientsFile,
    oauthTokensFile: config.oauthTokensFile,
  });
  const audit = new AuditLogger(config.audit_log_path);
  const server = createHttpServer({ config, authStore, audit });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, baseUrl, config, authStore, audit };
}

test("scrypt password hashing with random salt verifies correctly and rejects wrong passwords", async () => {
  const h1 = await hashPasswordScrypt("correct-horse-battery-staple");
  const h2 = await hashPasswordScrypt("correct-horse-battery-staple");
  assert.ok(h1.startsWith("scrypt$"));
  assert.notEqual(h1, h2, "each hash must use a fresh random salt");
  assert.equal(await verifyPasswordScrypt("correct-horse-battery-staple", h1), true);
  assert.equal(await verifyPasswordScrypt("wrong-password", h1), false);
  assert.equal(await verifyPasswordScrypt("correct-horse-battery-staple", "invalid"), false);
});

test("PKCE S256 verifier matches challenge", () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = pkceChallenge(verifier);
  assert.equal(verifyPkceS256(verifier, challenge), true);
  assert.equal(verifyPkceS256("wrong-verifier", challenge), false);
});

test("AuthStore fails closed when auth.json is missing", () => {
  const dir = makeTempDir();
  try {
    assert.throws(
      () =>
        new AuthStore({
          authFile: path.join(dir, "secrets", "auth.json"),
          oauthClientsFile: path.join(dir, "secrets", "oauth-clients.json"),
          oauthTokensFile: path.join(dir, "data", "oauth-tokens.json"),
        }),
      /Missing auth secrets file/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1 full flow: init-config, static bearer, OAuth PKCE S256, refresh retention, restart persistence, rate limit, and audit redaction", async () => {
  const dir = makeTempDir();
  const legacyToken = "legacy-static-bearer-token-do-not-store-plaintext";
  const legacyTokenFile = path.join(dir, "legacy.token");
  fs.writeFileSync(legacyTokenFile, `${legacyToken}\n`, "utf8");

  const adminPassword = "Test-Admin-Password-2026!";
  const redirectUri = "https://gemini.google.com/oauth/callback";

  let server;
  try {
    const initRes = await runInitConfig([
      "--root-dir",
      dir,
      "--non-interactive",
      "--port",
      "8766",
      "--public-url",
      "https://mcp.example.test",
      "--password",
      adminPassword,
      "--import-bearer-file",
      legacyTokenFile,
      "--client-name",
      "Gemini Web",
      "--redirect-uri",
      redirectUri,
    ]);

    // Verify secrets hygiene on disk: no plaintext password or static bearer token.
    const authRaw = fs.readFileSync(initRes.authPath, "utf8");
    assert.equal(authRaw.includes(adminPassword), false);
    assert.equal(authRaw.includes(legacyToken), false);
    assert.ok(authRaw.includes(hashTokenSha256(legacyToken)));

    // Verify client_secret IS stored in plaintext in secrets/oauth-clients.json per user preference.
    const clientsRaw = fs.readFileSync(initRes.clientsPath, "utf8");
    assert.ok(clientsRaw.includes(initRes.createdClient.client_secret));

    const started = await startTestServer(dir);
    server = started.server;
    const { baseUrl, config } = started;

    // 1. Unauthenticated /healthz works
    const healthz = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthz.status, 200);

    // 2. Unauthenticated /mcp returns 401 + WWW-Authenticate resource_metadata
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);
    const wwwAuth = unauth.headers.get("www-authenticate") || "";
    assert.match(wwwAuth, /resource_metadata="https:\/\/mcp\.example\.test\/\.well-known\/oauth-protected-resource"/);

    // 3. Static Bearer token authenticates on /mcp and calls health tool
    const staticList = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${legacyToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(staticList.status, 200);
    const listBody = await staticList.json();
    assert.ok(listBody.result.tools.some((t) => t.name === "health"));

    const staticCall = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${legacyToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "health", arguments: { echo: "ping" } },
      }),
    });
    assert.equal(staticCall.status, 200);
    const callBody = await staticCall.json();
    const healthPayload = JSON.parse(callBody.result.content[0].text);
    assert.equal(healthPayload.auth_mode, "static_bearer");
    assert.equal(healthPayload.echo, "ping");

    // 4. Discovery metadata endpoints & disabled DCR
    const prm = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json();
    assert.equal(prm.resource, "https://mcp.example.test/mcp");
    const asMeta = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asMeta.authorization_endpoint, "https://mcp.example.test/authorize");
    assert.equal(asMeta.token_endpoint, "https://mcp.example.test/token");
    assert.equal(asMeta.registration_endpoint, undefined);

    const dcrRes = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "rogue" }),
    });
    assert.equal(dcrRes.status, 403);

    // 5. Full OAuth 2.0 Authorization Code + PKCE S256 flow
    const { client_id, client_secret } = initRes.createdClient;
    const verifier = "verifier-string-with-sufficient-entropy-0123456789abcdef";
    const challenge = pkceChallenge(verifier);
    const state = "state-xyz-123";

    const authzUrl = new URL(`${baseUrl}/authorize`);
    authzUrl.searchParams.set("response_type", "code");
    authzUrl.searchParams.set("client_id", client_id);
    authzUrl.searchParams.set("redirect_uri", redirectUri);
    authzUrl.searchParams.set("code_challenge", challenge);
    authzUrl.searchParams.set("code_challenge_method", "S256");
    authzUrl.searchParams.set("state", state);
    authzUrl.searchParams.set("scope", "mcp");

    const formRes = await fetch(authzUrl);
    assert.equal(formRes.status, 200);
    const html = await formRes.text();
    const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
    assert.ok(csrfMatch, "login form must include csrf_token");
    const csrfToken = csrfMatch[1];

    // Submit valid password
    const postAuthz = await fetch(`${baseUrl}/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf_token: csrfToken, password: adminPassword }),
    });
    assert.equal(postAuthz.status, 302);
    const location = new URL(postAuthz.headers.get("location"));
    assert.equal(`${location.origin}${location.pathname}`, redirectUri);
    assert.equal(location.searchParams.get("state"), state);
    const code = location.searchParams.get("code");
    assert.ok(code);

    // Exchange code for token pair
    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id,
        client_secret,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);

    // Verify OAuth access_token works on /mcp
    const oauthCall = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "health", arguments: {} },
      }),
    });
    assert.equal(oauthCall.status, 200);
    const oauthPayload = JSON.parse((await oauthCall.json()).result.content[0].text);
    assert.equal(oauthPayload.auth_mode, "oauth");
    assert.equal(oauthPayload.client_id, client_id);

    // 6. Refresh token returns a new access_token and the SAME refresh_token
    const refreshRes = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id,
        client_secret,
      }),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = await refreshRes.json();
    assert.notEqual(refreshed.access_token, tokens.access_token);
    assert.equal(refreshed.refresh_token, tokens.refresh_token);

    // 7. Token persistence across AuthStore reload (and no plaintext tokens in data/oauth-tokens.json)
    const persistedRaw = fs.readFileSync(config.oauthTokensFile, "utf8");
    assert.equal(persistedRaw.includes(refreshed.access_token), false);
    assert.equal(persistedRaw.includes(refreshed.refresh_token), false);

    const reloadedStore = new AuthStore({
      authFile: config.authFile,
      oauthClientsFile: config.oauthClientsFile,
      oauthTokensFile: config.oauthTokensFile,
    });
    const verifiedAfterReload = reloadedStore.verifyBearer(refreshed.access_token);
    assert.ok(verifiedAfterReload);
    assert.equal(verifiedAfterReload.mode, "oauth");
    assert.equal(verifiedAfterReload.clientId, client_id);

    // 8. Rate limiting after 5 failed password attempts
    for (let i = 0; i < 5; i += 1) {
      const f = await fetch(authzUrl);
      const m = (await f.text()).match(/name="csrf_token"\s+value="([^"]+)"/);
      const bad = await fetch(`${baseUrl}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf_token: m[1], password: "wrong-password" }),
      });
      assert.equal(bad.status, 401);
    }
    const f6 = await fetch(authzUrl);
    const m6 = (await f6.text()).match(/name="csrf_token"\s+value="([^"]+)"/);
    const limited = await fetch(`${baseUrl}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf_token: m6[1], password: adminPassword }),
    });
    assert.equal(limited.status, 429);

    // 9. Audit log exists and never leaks secrets
    const auditRaw = fs.readFileSync(config.audit_log_path, "utf8");
    assert.ok(auditRaw.includes('"event":"tool_call"'));
    assert.equal(auditRaw.includes(legacyToken), false);
    assert.equal(auditRaw.includes(adminPassword), false);
    assert.equal(auditRaw.includes(client_secret), false);
    assert.equal(auditRaw.includes(tokens.access_token), false);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
