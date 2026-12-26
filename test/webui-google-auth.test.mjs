import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHttpServer } from "../src/http/server.mjs";
import { actor, PROJECT } from "../src/collab/board.mjs";
import { AuditLogger } from "../src/audit.mjs";
import { fixture, issuer, owner, tokens } from "./owner-fixture.mjs";
import {
  UI_LOGIN_COOKIE,
  UI_SESSION_COOKIE,
  maskEmail,
  sanitizeReturnTo,
} from "../src/webui/auth.mjs";
import { initWebUi } from "../src/webui/public/app.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, "../src/webui/public");

function initTempGitRepo(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: rootDir, stdio: "ignore" });
  fs.writeFileSync(path.join(rootDir, "README.md"), "# google-auth-test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: rootDir, stdio: "ignore" });
}

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookiePair(setCookieList, name) {
  for (const raw of setCookieList) {
    const first = raw.split(";", 1)[0].trim();
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}

function cookieHeader(setCookieList, name) {
  for (const raw of setCookieList) {
    const first = raw.split(";", 1)[0].trim();
    if (first.startsWith(`${name}=`)) return raw;
  }
  return null;
}

async function startServer({ collaboration = true, sessionTtlMs = null, sameMachineOnly = false, disableGoogle = false } = {}) {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mcp-ui-auth-"));
  const rootDir = path.join(tmpBase, "repo");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(workDir, { recursive: true });
  initTempGitRepo(rootDir);

  const { authStore, config } = fixture(rootDir, workDir);
  config.collaboration = collaboration;
  if (sessionTtlMs !== null) config.webui_session_ttl_ms = sessionTtlMs;
  if (sameMachineOnly) config.sameMachineOnly = true;
  if (disableGoogle) authStore.google = null;

  const audit = new AuditLogger(path.join(config.dataDir, "audit.log"));
  const server = createHttpServer({ config, authStore, audit });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const cleanup = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  };
  return { server, authStore, config, baseUrl, cleanup };
}

async function startUiLogin(baseUrl, { next = "", extraHeaders = {} } = {}) {
  const query = next ? `?next=${encodeURIComponent(next)}` : "";
  const res = await fetch(`${baseUrl}/ui/auth/login${query}`, {
    redirect: "manual",
    headers: extraHeaders,
  });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get("location"));
  const setCookies = getSetCookies(res);
  const loginCookieRaw = cookieHeader(setCookies, UI_LOGIN_COOKIE);
  const loginCookie = cookiePair(setCookies, UI_LOGIN_COOKIE);
  assert.ok(loginCookieRaw && loginCookie, "Expected UI login CSRF cookie");
  return {
    res,
    location,
    state: location.searchParams.get("state"),
    loginCookieRaw,
    loginCookie,
  };
}

function makeFakeElement(tag = "div", id = "") {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  let text = "";
  return {
    tagName: tag.toUpperCase(),
    id,
    value: "",
    type: "",
    title: "",
    disabled: false,
    dataset: {},
    children,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) { classes.delete(name); return false; }
          classes.add(name); return true;
        }
        if (force) classes.add(name); else classes.delete(name);
        return Boolean(force);
      },
      contains: (name) => classes.has(name),
    },
    get className() { return [...classes].join(" "); },
    set className(val) {
      classes.clear();
      for (const part of String(val || "").split(/\s+/).filter(Boolean)) classes.add(part);
    },
    get textContent() { return text + children.map((c) => c.textContent).join(""); },
    set textContent(val) { children.length = 0; text = val == null ? "" : String(val); },
    append(...nodes) { for (const n of nodes) children.push(n); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
}

function createFakeUiDoc() {
  const byId = new Map();
  const ids = [
    "tab-board", "tab-overview", "board-view", "overview-view",
    "user-badge", "logout-btn", "google-login-btn", "auth-diagnostic",
    "last-updated", "theme-toggle", "refresh-btn",
    "auth-panel", "auth-error",
    "stat-total", "stat-open", "stat-active", "stat-attention", "stat-done", "stat-blocked",
    "search-input", "state-filter", "priority-filter", "lease-filter", "auto-refresh",
    "status-banner", "board-columns", "board-pagination", "pagination-info", "page-prev", "page-next",
    "ov-status-pill", "ov-server-name", "ov-version", "ov-instance-id", "ov-uptime", "ov-inflight",
    "ov-components", "ov-workload", "ov-quick-links",
    "drawer-backdrop", "detail-drawer", "drawer-title", "drawer-eyebrow", "drawer-body", "drawer-close",
  ];
  for (const id of ids) byId.set(id, makeFakeElement("div", id));
  for (const h of ["user-badge", "logout-btn", "auth-diagnostic", "auth-panel", "auth-error", "status-banner", "overview-view", "drawer-backdrop", "detail-drawer", "board-pagination"]) {
    byId.get(h).classList.add("hidden");
  }
  byId.get("auto-refresh").value = "0";
  return {
    hidden: false,
    documentElement: makeFakeElement("html"),
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => makeFakeElement(tag),
    addEventListener() {},
    elements: byId,
  };
}

test("WebUI auth helpers mask email and block open redirects", () => {
  assert.equal(maskEmail("owner@example.test"), "o***r@example.test");
  assert.equal(maskEmail("ab@example.test"), "a***@example.test");
  assert.equal(maskEmail("a@example.test"), "a***@example.test");
  assert.equal(maskEmail(""), "owner");

  assert.equal(sanitizeReturnTo("/ui"), "/ui");
  assert.equal(sanitizeReturnTo("/ui/"), "/ui/");
  assert.equal(sanitizeReturnTo("/ui/?tab=overview"), "/ui/?tab=overview");
  assert.equal(sanitizeReturnTo("https://evil.example/steal"), "/ui");
  assert.equal(sanitizeReturnTo("//evil.example/ui"), "/ui");
  assert.equal(sanitizeReturnTo("/ui\\evil"), "/ui");
  assert.equal(sanitizeReturnTo("/oauth/consent"), "/ui");
});

test("WebUI /ui/auth/login issues PKCE S256 redirect, protects open redirect, and adds Secure on HTTPS", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: false });
  t.after(cleanup);

  const login = await startUiLogin(baseUrl, { next: "https://evil.example/phish" });
  assert.equal(login.location.origin, "https://accounts.google.com");
  assert.equal(login.location.searchParams.get("redirect_uri"), `${issuer}/ui/auth/callback`);
  assert.equal(login.location.searchParams.get("code_challenge_method"), "S256");
  assert.ok(login.location.searchParams.get("code_challenge"));
  assert.ok(login.state && login.state.length >= 20);
  assert.match(login.loginCookieRaw, /HttpOnly/);
  assert.match(login.loginCookieRaw, /SameSite=Lax/);
  assert.match(login.loginCookieRaw, /Path=\//);
  assert.doesNotMatch(login.loginCookieRaw, /; Secure\b/);

  // Complete callback with bad next -> redirects safely to /ui
  const cbRes = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(login.state)}&code=ok`, {
    headers: { Cookie: login.loginCookie },
    redirect: "manual",
  });
  assert.equal(cbRes.status, 303);
  assert.equal(cbRes.headers.get("location"), "/ui");

  // Behind HTTPS reverse proxy -> Secure attribute set
  const httpsLogin = await startUiLogin(baseUrl, {
    extraHeaders: { "X-Forwarded-Proto": "https" },
  });
  assert.match(httpsLogin.loginCookieRaw, /; Secure\b/);
  const httpsCb = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(httpsLogin.state)}&code=ok`, {
    headers: { Cookie: httpsLogin.loginCookie, "X-Forwarded-Proto": "https" },
    redirect: "manual",
  });
  assert.equal(httpsCb.status, 303);
  const httpsSessionRaw = cookieHeader(getSetCookies(httpsCb), UI_SESSION_COOKIE);
  assert.ok(httpsSessionRaw);
  assert.match(httpsSessionRaw, /HttpOnly/);
  assert.match(httpsSessionRaw, /SameSite=Lax/);
  assert.match(httpsSessionRaw, /; Secure\b/);
});

test("WebUI /ui/auth/callback rejects invalid state, cookie mismatch, replay, and non-owner without issuing session cookie", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: false });
  t.after(cleanup);

  // Missing code/state
  const missingRes = await fetch(`${baseUrl}/ui/auth/callback`, { redirect: "manual" });
  assert.equal(missingRes.status, 403);
  assert.equal(cookiePair(getSetCookies(missingRes), UI_SESSION_COOKIE), null);

  // Provider error param
  const errRes = await fetch(`${baseUrl}/ui/auth/callback?error=access_denied`, { redirect: "manual" });
  assert.equal(errRes.status, 403);
  assert.equal(cookiePair(getSetCookies(errRes), UI_SESSION_COOKIE), null);

  // Valid login start, wrong browser cookie
  const mismatch = await startUiLogin(baseUrl);
  const mismatchCb = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(mismatch.state)}&code=ok`, {
    headers: { Cookie: `${UI_LOGIN_COOKIE}=wrong-browser-value` },
    redirect: "manual",
  });
  assert.equal(mismatchCb.status, 403);
  assert.equal(cookiePair(getSetCookies(mismatchCb), UI_SESSION_COOKIE), null);

  // Replay of already-consumed state -> 403
  const replayCb = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(mismatch.state)}&code=ok`, {
    headers: { Cookie: mismatch.loginCookie },
    redirect: "manual",
  });
  assert.equal(replayCb.status, 403);
  assert.equal(cookiePair(getSetCookies(replayCb), UI_SESSION_COOKIE), null);

  // Non-owner email -> 403, no session cookie
  const nonOwner = await startUiLogin(baseUrl);
  const nonOwnerCb = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(nonOwner.state)}&code=wrong`, {
    headers: { Cookie: nonOwner.loginCookie },
    redirect: "manual",
  });
  assert.equal(nonOwnerCb.status, 403);
  assert.equal(cookiePair(getSetCookies(nonOwnerCb), UI_SESSION_COOKIE), null);

  // Pin owner first via valid login, then changed subject must be rejected
  const valid = await startUiLogin(baseUrl);
  const validCb = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(valid.state)}&code=ok`, {
    headers: { Cookie: valid.loginCookie },
    redirect: "manual",
  });
  assert.equal(validCb.status, 303);
  assert.ok(cookiePair(getSetCookies(validCb), UI_SESSION_COOKIE));

  const changed = await startUiLogin(baseUrl);
  const changedCb = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(changed.state)}&code=changed`, {
    headers: { Cookie: changed.loginCookie },
    redirect: "manual",
  });
  assert.equal(changedCb.status, 403);
  assert.equal(cookiePair(getSetCookies(changedCb), UI_SESSION_COOKIE), null);
});

test("WebUI session cookie works on /ui/auth/me and /api/*, keeps Bearer compatibility, and never authorizes /mcp", async (t) => {
  const { server, baseUrl, cleanup } = await startServer({ collaboration: true });
  t.after(cleanup);

  const grant = await tokens(baseUrl);
  const bearerHeader = { Authorization: `Bearer ${grant.access_token}` };
  const who = actor(grant.client.client_id);
  const task = server.board.create(who, {
    project: PROJECT,
    title: "Session Cookie Board Task",
    requestId: "req-session-1",
    priority: "high",
  });

  // Unauthenticated /ui/auth/me
  const meAnonRes = await fetch(`${baseUrl}/ui/auth/me`);
  assert.equal(meAnonRes.status, 200);
  const meAnon = await meAnonRes.json();
  assert.equal(meAnon.authenticated, false);
  assert.equal(meAnon.oauthAvailable, true);
  assert.equal(meAnon.callbackPath, "/ui/auth/callback");

  // Perform Google login -> get session cookie
  const login = await startUiLogin(baseUrl);
  const cbRes = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(login.state)}&code=ok`, {
    headers: { Cookie: login.loginCookie },
    redirect: "manual",
  });
  assert.equal(cbRes.status, 303);
  const sessionCookie = cookiePair(getSetCookies(cbRes), UI_SESSION_COOKIE);
  assert.ok(sessionCookie);

  // Authenticated /ui/auth/me returns masked email & expiresAt (never raw email/token)
  const meRes = await fetch(`${baseUrl}/ui/auth/me`, {
    headers: { Cookie: sessionCookie },
  });
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.authenticated, true);
  assert.equal(me.authType, "session");
  assert.equal(me.maskedEmail, "o***r@example.test");
  assert.equal(me.displayName, "o***r@example.test");
  assert.ok(me.expiresAt);
  const meRaw = JSON.stringify(me);
  assert.ok(!meRaw.includes(owner.email));
  assert.ok(!meRaw.includes(sessionCookie.split("=")[1]));

  // /api/board, /api/overview, /api/tasks/:id accept Session Cookie
  const boardCookie = await fetch(`${baseUrl}/api/board`, { headers: { Cookie: sessionCookie } });
  assert.equal(boardCookie.status, 200);
  const boardData = await boardCookie.json();
  assert.equal(boardData.tasks.length, 1);
  assert.equal(boardData.tasks[0].id, task.id);

  const overviewCookie = await fetch(`${baseUrl}/api/overview`, { headers: { Cookie: sessionCookie } });
  assert.equal(overviewCookie.status, 200);

  const detailCookie = await fetch(`${baseUrl}/api/tasks/${task.id}`, { headers: { Cookie: sessionCookie } });
  assert.equal(detailCookie.status, 200);
  const detailData = await detailCookie.json();
  assert.equal(detailData.task.id, task.id);

  // /api/* still accepts OAuth Bearer token
  const boardBearer = await fetch(`${baseUrl}/api/board`, { headers: bearerHeader });
  assert.equal(boardBearer.status, 200);

  // Invalid explicit Bearer header MUST NOT silently fall back to session cookie
  const badBearerWithCookie = await fetch(`${baseUrl}/api/board`, {
    headers: {
      Cookie: sessionCookie,
      Authorization: "Bearer invalid-token",
    },
  });
  assert.equal(badBearerWithCookie.status, 401);

  // Host/Origin protection still enforced on cookie-authenticated API requests
  const badOrigin = await fetch(`${baseUrl}/api/board`, {
    headers: { Cookie: sessionCookie, Origin: "https://evil.example" },
  });
  assert.equal(badOrigin.status, 403);

  // /mcp STILL rejects WebUI Session Cookie alone (OAuth Bearer unchanged)
  const mcpCookieOnly = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { Cookie: sessionCookie },
  });
  assert.equal(mcpCookieOnly.status, 401);
  assert.match(mcpCookieOnly.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata=/);

  // POST /ui/auth/logout rejects missing or cross-origin Origin
  const logoutNoOrigin = await fetch(`${baseUrl}/ui/auth/logout`, {
    method: "POST",
    headers: { Cookie: sessionCookie },
  });
  assert.equal(logoutNoOrigin.status, 403);

  const logoutBadOrigin = await fetch(`${baseUrl}/ui/auth/logout`, {
    method: "POST",
    headers: { Cookie: sessionCookie, Origin: "https://evil.example" },
  });
  assert.equal(logoutBadOrigin.status, 403);

  // Valid same-origin logout destroys session and clears cookie
  const logoutOk = await fetch(`${baseUrl}/ui/auth/logout`, {
    method: "POST",
    headers: { Cookie: sessionCookie, Origin: baseUrl },
  });
  assert.equal(logoutOk.status, 200);
  const cleared = cookieHeader(getSetCookies(logoutOk), UI_SESSION_COOKIE);
  assert.ok(cleared && /Max-Age=0/.test(cleared));

  // Subsequent API call with destroyed session returns 401
  const afterLogout = await fetch(`${baseUrl}/api/board`, { headers: { Cookie: sessionCookie } });
  assert.equal(afterLogout.status, 401);
});

test("WebUI session expires cleanly after configured TTL", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: true, sessionTtlMs: 80 });
  t.after(cleanup);

  const login = await startUiLogin(baseUrl);
  const cbRes = await fetch(`${baseUrl}/ui/auth/callback?state=${encodeURIComponent(login.state)}&code=ok`, {
    headers: { Cookie: login.loginCookie },
    redirect: "manual",
  });
  assert.equal(cbRes.status, 303);
  const sessionCookie = cookiePair(getSetCookies(cbRes), UI_SESSION_COOKIE);

  const activeMe = await (await fetch(`${baseUrl}/ui/auth/me`, { headers: { Cookie: sessionCookie } })).json();
  assert.equal(activeMe.authenticated, true);

  await new Promise((r) => setTimeout(r, 120));

  const expiredMe = await (await fetch(`${baseUrl}/ui/auth/me`, { headers: { Cookie: sessionCookie } })).json();
  assert.equal(expiredMe.authenticated, false);

  const expiredBoard = await fetch(`${baseUrl}/api/board`, { headers: { Cookie: sessionCookie } });
  assert.equal(expiredBoard.status, 401);
});

test("WebUI auth reports clear diagnostics when unconfigured or in local HTTP trial mode", async (t) => {
  const unconf = await startServer({ collaboration: false, disableGoogle: true });
  t.after(unconf.cleanup);

  const meRes = await fetch(`${unconf.baseUrl}/ui/auth/me`);
  assert.equal(meRes.status, 200);
  const me = await meRes.json();
  assert.equal(me.oauthAvailable, false);
  assert.equal(me.reason, "google_oauth_not_configured");
  assert.ok(me.message);

  const loginRes = await fetch(`${unconf.baseUrl}/ui/auth/login`, { redirect: "manual" });
  assert.equal(loginRes.status, 503);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.error, "google_oauth_not_configured");

  const trial = await startServer({ collaboration: false, sameMachineOnly: true });
  t.after(trial.cleanup);
  const trialMe = await (await fetch(`${trial.baseUrl}/ui/auth/me`)).json();
  assert.equal(trialMe.localHttpTrial, true);
  assert.equal(trialMe.reason, "local_http_trial");
  assert.match(trialMe.message, /\/ui\/auth\/callback/);
});

test("WebUI frontend replaces manual token paste gate with Google login and logout controls", async () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const js = fs.readFileSync(path.join(PUBLIC_DIR, "app.mjs"), "utf8");

  assert.match(html, /使用 Google 登录/);
  assert.match(html, /href="\/ui\/auth\/login"/);
  assert.match(html, /id="logout-btn"/);
  assert.match(html, /id="user-badge"/);
  assert.doesNotMatch(html, /id="token-input"/);
  assert.doesNotMatch(html, /id="token-connect"/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);

  const doc = createFakeUiDoc();
  const seen = [];
  let authed = false;
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: async (url, opts) => {
      seen.push({ url, method: opts?.method ?? "GET", credentials: opts?.credentials });
      if (url === "/ui/auth/me") {
        return {
          ok: true,
          status: 200,
          json: async () => authed
            ? { authenticated: true, displayName: "o***r@example.test", maskedEmail: "o***r@example.test", expiresAt: "2026-12-26T22:00:00.000Z", oauthAvailable: true }
            : { authenticated: false, displayName: null, maskedEmail: null, expiresAt: null, oauthAvailable: true },
        };
      }
      if (url === "/ui/auth/logout") {
        authed = false;
        return { ok: true, status: 200, json: async () => ({ ok: true, authenticated: false }) };
      }
      return { ok: false, status: 401, json: async () => ({ error: "unauthorized" }) };
    },
  });

  // Unauthenticated shows Google login card
  await ui.checkAuthStatus();
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);
  assert.equal(doc.elements.get("logout-btn").classList.contains("hidden"), true);
  assert.equal(doc.elements.get("user-badge").classList.contains("hidden"), true);

  // Authenticated shows badge & logout, hides login card
  authed = true;
  await ui.checkAuthStatus();
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), true);
  assert.equal(doc.elements.get("logout-btn").classList.contains("hidden"), false);
  assert.equal(doc.elements.get("user-badge").textContent, "o***r@example.test");

  // 401 session expiry wipes state and guides re-login
  await ui.fetchBoard();
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);
  assert.equal(doc.elements.get("logout-btn").classList.contains("hidden"), true);
  assert.match(doc.elements.get("auth-error").textContent, /使用 Google 登录/);

  // Logout calls POST /ui/auth/logout with credentials: same-origin
  authed = true;
  await ui.checkAuthStatus();
  await ui.logout();
  const logoutCall = seen.find((c) => c.url === "/ui/auth/logout");
  assert.ok(logoutCall);
  assert.equal(logoutCall.method, "POST");
  assert.equal(logoutCall.credentials, "same-origin");
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);
});
