import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHttpServer } from "../src/http/server.mjs";
import { fixture, issuer, tokens } from "./owner-fixture.mjs";
import { UI_LOGIN_COOKIE, UI_SESSION_COOKIE } from "../src/webui/auth.mjs";

// UI-05 regression for R2-11: revoking an OAuth client or family locally
// must not disturb the WebUI Google-login session cookie, and the WebUI
// session must keep not authorizing MCP access.
async function startServer(t) {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mcp-ui-lifecycle-"));
  const rootDir = path.join(tmpBase, "repo");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: rootDir, stdio: "ignore" });
  fs.writeFileSync(path.join(rootDir, "README.md"), "# ui lifecycle\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: rootDir, stdio: "ignore" });

  const { authStore, config } = fixture(rootDir, workDir);
  const server = createHttpServer({ config, authStore, audit: { log: () => {} } });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    authStore.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });
  return { authStore, base: "http://127.0.0.1:" + server.address().port };
}

function cookiePair(res, name) {
  const cookies = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  for (const raw of cookies) {
    const first = raw.split(";", 1)[0].trim();
    if (first.startsWith(name + "=")) return { pair: first, raw };
  }
  return null;
}

async function loginSession(base) {
  const login = await fetch(base + "/ui/auth/login", { redirect: "manual" });
  assert.equal(login.status, 302);
  const state = new URL(login.headers.get("location")).searchParams.get("state");
  const loginCookie = cookiePair(login, UI_LOGIN_COOKIE);
  assert.ok(loginCookie);
  const callback = await fetch(base + "/ui/auth/callback?code=ok&state=" + state, {
    redirect: "manual", headers: { Cookie: loginCookie.pair },
  });
  assert.equal(callback.status, 303);
  const session = cookiePair(callback, UI_SESSION_COOKIE);
  assert.ok(session, "session cookie issued");
  assert.match(session.raw, /HttpOnly/);
  assert.match(session.raw, /SameSite=Lax/);
  return session.pair;
}

test("revoking OAuth family/client leaves the UI-05 WebUI session intact", async t => {
  const { authStore, base } = await startServer(t);
  const sessionCookie = await loginSession(base);
  const me = async () => (await fetch(base + "/ui/auth/me", { headers: { Cookie: sessionCookie } })).json();
  assert.equal((await me()).authenticated, true);

  const pair = await tokens(base);
  assert.ok(authStore.verifyBearer(pair.access_token));
  const family = authStore.verifyBearer(pair.access_token).family;
  assert.equal(authStore.revokeFamily(family).revoked, true);
  assert.equal(authStore.verifyBearer(pair.access_token), null);
  assert.equal((await me()).authenticated, true, "family revocation does not log out WebUI");

  const second = await tokens(base);
  assert.equal(authStore.revokeClient(second.client.client_id).revoked, true);
  assert.equal(authStore.verifyBearer(second.access_token), null);
  assert.equal((await me()).authenticated, true, "client revocation does not log out WebUI");

  // The WebUI session cookie still does not authorize MCP.
  const mcp = await fetch(base + "/mcp", { headers: { Cookie: sessionCookie } });
  assert.equal(mcp.status, 401);

  // Logout still invalidates the session.
  const logout = await fetch(base + "/ui/auth/logout", {
    method: "POST", headers: { Cookie: sessionCookie, Origin: issuer },
  });
  assert.equal(logout.status, 200);
  assert.equal((await me()).authenticated, false);
});
