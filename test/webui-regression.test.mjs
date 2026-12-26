import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHttpServer } from "../src/http/server.mjs";
import { actor, PROJECT } from "../src/collab/board.mjs";
import { AuditLogger } from "../src/audit.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";
import { initWebUi } from "../src/webui/public/app.mjs";

function initTempGitRepo(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: rootDir, stdio: "ignore" });
  fs.writeFileSync(path.join(rootDir, "README.md"), "# regression\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: rootDir, stdio: "ignore" });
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

function createFakeDoc() {
  const byId = new Map();
  const ids = [
    "tab-board", "tab-overview", "board-view", "overview-view",
    "last-updated", "theme-toggle", "token-toggle", "refresh-btn",
    "auth-panel", "token-input", "token-connect", "token-clear", "auth-error",
    "stat-total", "stat-open", "stat-active", "stat-attention", "stat-done", "stat-blocked",
    "search-input", "state-filter", "priority-filter", "lease-filter", "auto-refresh",
    "status-banner", "board-columns", "board-pagination", "pagination-info", "page-prev", "page-next",
    "ov-status-pill", "ov-server-name", "ov-version", "ov-instance-id", "ov-uptime", "ov-inflight",
    "ov-components", "ov-workload", "ov-quick-links",
    "drawer-backdrop", "detail-drawer", "drawer-title", "drawer-eyebrow", "drawer-body", "drawer-close",
  ];
  for (const id of ids) byId.set(id, makeFakeElement("div", id));
  for (const hiddenId of ["auth-panel", "token-clear", "status-banner", "auth-error", "overview-view", "drawer-backdrop", "detail-drawer", "board-pagination"]) {
    byId.get(hiddenId).classList.add("hidden");
  }
  byId.get("auto-refresh").value = "0";
  const docListeners = new Map();
  return {
    hidden: false,
    documentElement: makeFakeElement("html"),
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => makeFakeElement(tag),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    elements: byId,
  };
}

test("UI-FIX-03 regression: integrated backend+frontend handles real expired/legacy/unknown leases, probeReady, and active filter", async (t) => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "webui-reg-"));
  const rootDir = path.join(tmpBase, "repo");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(workDir, { recursive: true });
  initTempGitRepo(rootDir);

  let probeOk = true;
  let ensureCalled = false;
  const controllerManager = {
    async probeReady() { return probeOk; },
    ensure() { ensureCalled = true; throw new Error("ensure must not be called"); },
  };

  const { authStore, config } = fixture(rootDir, workDir);
  config.collaboration = true;
  const audit = new AuditLogger(path.join(config.dataDir, "audit.log"));
  const server = createHttpServer({
    config,
    authStore,
    audit,
    controllerManager,
    adminDesktopExpected: true,
    instanceId: "deadbeef01234567deadbeef01234567",
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  const grant = await tokens(baseUrl);
  const token = grant.access_token;
  const auth = { Authorization: `Bearer ${token}` };
  const who = actor(grant.client.client_id);

  // Seed diverse lease states
  const tActive = server.board.create(who, { project: PROJECT, title: "Active Claimed", requestId: "reg-1", priority: "high" });
  server.board.update(who, { id: tActive.id, rev: tActive.rev, action: "claim" });

  const tRunning = server.board.create(who, { project: PROJECT, title: "Running Expired", requestId: "reg-2", priority: "urgent" });
  const claimedRun = server.board.update(who, { id: tRunning.id, rev: tRunning.rev, action: "claim" });
  const runningExpired = {
    ...claimedRun,
    state: "running",
    lease: { ...claimedRun.lease, expiresAt: Date.now() - 10_000 },
  };
  server.board.db.prepare("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(runningExpired), tRunning.id);

  const tNone = server.board.create(who, { project: PROJECT, title: "Open None", requestId: "reg-3", priority: "normal" });

  const tLegacy = server.board.create(who, { project: PROJECT, title: "Legacy Unbounded", requestId: "reg-4", priority: "low" });
  server.board.db.prepare("UPDATE tasks SET body=? WHERE id=?").run(
    JSON.stringify({ ...tLegacy, owner: who, state: "review", lease: null }),
    tLegacy.id,
  );

  const tUnknown = server.board.create(who, { project: PROJECT, title: "Unknown Lease Shape", requestId: "reg-5", priority: "normal" });
  server.board.db.prepare("UPDATE tasks SET body=? WHERE id=?").run(
    JSON.stringify({ ...tUnknown, owner: who, state: "review", lease: { malformed: true } }),
    tUnknown.id,
  );

  // 1. /readyz and /api/overview match on probeReady-only controller
  const readyOk = await fetch(`${baseUrl}/readyz`);
  assert.equal(readyOk.status, 200);
  const ovOkRes = await fetch(`${baseUrl}/api/overview`, { headers: auth });
  assert.equal(ovOkRes.status, 200);
  const ovOk = await ovOkRes.json();
  assert.equal(ovOk.components.desktop.status, "ok");
  assert.equal(ensureCalled, false);

  // Exact lease counts: active=1, expired=1, none=1, other(legacy+unknown)=2
  assert.equal(ovOk.board.leases.active, 1);
  assert.equal(ovOk.board.leases.expired, 1);
  assert.equal(ovOk.board.leases.none, 1);
  assert.equal(ovOk.board.leases.other, 2);
  assert.equal(ovOk.board.summary.total, 5);

  const activeLink = ovOk.quickLinks.find((l) => l.key === "active");
  assert.equal(activeLink.count, 2);
  assert.equal(activeLink.filter.state, "active");

  // Combination filter: state=active&lease=expired returns only tRunning
  const comboRes = await fetch(`${baseUrl}/api/board?state=active&lease=expired`, { headers: auth });
  assert.equal(comboRes.status, 200);
  const combo = await comboRes.json();
  assert.equal(combo.pagination.total, 1);
  assert.equal(combo.tasks[0].id, tRunning.id);

  // lease=none excludes both legacy and unknown
  const noneRes = await fetch(`${baseUrl}/api/board?lease=none`, { headers: auth });
  const none = await noneRes.json();
  assert.equal(none.pagination.total, 1);
  assert.equal(none.tasks[0].id, tNone.id);

  // 2. Drive the real frontend module initWebUi against the live loopback server
  const doc = createFakeDoc();
  const seenUrls = [];
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: (url, opts) => {
      seenUrls.push(url);
      return fetch(`${baseUrl}${url}`, opts);
    },
  });

  await ui.connectToken(token);
  assert.equal(ui.state.tasks.length, 5);
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), true);

  await ui.switchTab("overview");
  assert.equal(ui.state.overview?.board?.leases?.expired, 1);

  await ui.applyQuickFilter(activeLink.filter, activeLink.key);
  assert.equal(seenUrls.at(-1), "/api/board?state=active");
  assert.equal(ui.state.tasks.length, 2);
  assert.ok(ui.state.tasks.every((x) => x.state === "claimed" || x.state === "running"));

  await ui.openTaskDetail(tRunning.id);
  assert.equal(doc.elements.get("detail-drawer").classList.contains("hidden"), false);
  assert.match(doc.elements.get("drawer-title").textContent, /Running Expired/);

  ui.clearToken();
  assert.equal(ui.state.tasks.length, 0);
  assert.equal(ui.state.overview, null);
  assert.equal(doc.elements.get("detail-drawer").classList.contains("hidden"), true);
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);

  await ui.connectToken("invalid-token");
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);
  assert.equal(doc.elements.get("auth-error").classList.contains("hidden"), false);

  // 3. Disconnected probeReady matches /readyz=503 and /api/overview desktop=disconnected
  probeOk = false;
  const readyBad = await fetch(`${baseUrl}/readyz`);
  assert.equal(readyBad.status, 503);
  const ovBad = await (await fetch(`${baseUrl}/api/overview`, { headers: auth })).json();
  assert.equal(ovBad.components.desktop.status, "disconnected");
  assert.equal(ovBad.ready, false);

  // A legacy row can include credential-like values outside free-text fields.
  const markers = ["client", "access", "refresh", "secret"].map(k => "amcp-" + k + "-SYNTHETIC9-");
  const legacy = {
    ...tNone, title: markers[0], target: markers[1],
    spec: { ...tNone.spec, model: markers[2], description: "prefix_" + markers[3] },
  };
  server.board.db.prepare("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(legacy), tNone.id);
  for (const route of ["/api/board", "/api/board?q=" + markers[0], "/api/tasks/" + tNone.id]) {
    const response = await fetch(baseUrl + route, { headers: auth });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes("SYNTHETIC9"));
    assert.ok(text.includes("[REDACTED]"));
  }

  // Expiry is independent of the family deadline. No refresh or new scope.
  authStore.db.exec("UPDATE tokens SET expires = 0 WHERE kind = 'access'");
  for (const route of ["/api/board", "/api/overview", "/api/tasks/" + tRunning.id]) {
    const expired = await fetch(baseUrl + route, { headers: auth });
    assert.equal(expired.status, 401);
    assert.ok(!(await expired.text()).includes(token));
  }
});
