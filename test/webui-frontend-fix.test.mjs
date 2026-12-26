import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initWebUi } from "../src/webui/public/app.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, "../src/webui/public");

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeElement(tag = "div", id = "") {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  let text = "";

  const el = {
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
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains: (name) => classes.has(name),
    },
    get className() {
      return [...classes].join(" ");
    },
    set className(val) {
      classes.clear();
      for (const part of String(val || "").split(/\s+/).filter(Boolean)) classes.add(part);
    },
    get textContent() {
      return text + children.map((c) => c.textContent).join("");
    },
    set textContent(val) {
      children.length = 0;
      text = val == null ? "" : String(val);
    },
    append(...nodes) {
      for (const n of nodes) children.push(n);
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
    querySelectorAll(predicate) {
      const out = [];
      for (const child of children) {
        if (predicate(child)) out.push(child);
        if (child.querySelectorAll) out.push(...child.querySelectorAll(predicate));
      }
      return out;
    },
  };
  return el;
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
  for (const id of ids) {
    const node = makeFakeElement("div", id);
    byId.set(id, node);
  }
  byId.get("auth-panel").classList.add("hidden");
  byId.get("token-clear").classList.add("hidden");
  byId.get("status-banner").classList.add("hidden");
  byId.get("auth-error").classList.add("hidden");
  byId.get("overview-view").classList.add("hidden");
  byId.get("drawer-backdrop").classList.add("hidden");
  byId.get("detail-drawer").classList.add("hidden");
  byId.get("board-pagination").classList.add("hidden");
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
    emit(type, event = {}) {
      for (const fn of docListeners.get(type) ?? []) fn(event);
    },
    elements: byId,
  };
}

function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function boardPayload(tasks, extra = {}) {
  const byState = { open: 0, claimed: 0, running: 0, review: 0, failed: 0, interrupted: 0, stopped: 0, done: 0, cancelled: 0 };
  for (const t of tasks) byState[t.state] = (byState[t.state] ?? 0) + 1;
  return {
    ok: true,
    readOnly: true,
    generatedAt: extra.generatedAt ?? "2026-12-26T06:00:00.000Z",
    summary: { total: tasks.length, byState, blockedCount: 0 },
    tasks,
    ...(extra.pagination ? { pagination: extra.pagination } : {}),
  };
}

function overviewPayload(status = "ok", extra = {}) {
  return {
    ok: true,
    readOnly: true,
    generatedAt: extra.generatedAt ?? "2026-12-26T06:01:00.000Z",
    status,
    statusLabel: status === "ok" ? "正常" : status,
    ready: status === "ok",
    draining: status === "draining",
    server: { name: "agent-mcp-node", version: "0.3.0", instanceId: "inst-12345678" },
    runtime: { uptimeSeconds: 120, inFlight: 0 },
    components: {
      http: { enabled: true, ready: true, status: "ok", label: "正常", inFlight: 0 },
      oauth: { enabled: true, ready: true, status: "ok", label: "正常" },
      collaboration: { enabled: true, ready: true, status: "ok", label: "正常" },
      desktop: { enabled: false, ready: true, status: "disabled", label: "未启用" },
    },
    board: {
      enabled: true,
      summary: { total: 3, byState: { open: 1, claimed: 1, running: 1 }, blockedCount: 0 },
      attentionCount: 0,
      leases: { active: 2, expired: 0, none: 1, other: 0 },
    },
    quickLinks: [
      {
        key: "active",
        label: "进行中",
        count: 2,
        tone: "accent",
        filter: { lease: "", state: "claimed", priority: "", q: "" },
      },
    ],
  };
}

test("UI-FIX-02: out-of-order board responses only render latest query and ignore aborted requests", async () => {
  const doc = createFakeDoc();
  const requests = [];
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: (url, opts) => {
      const d = createDeferred();
      requests.push({ url, opts, d });
      return d.promise;
    },
  });

  const p1 = ui.fetchBoard();
  doc.elements.get("search-input").value = "second";
  const p2 = ui.fetchBoard();

  assert.equal(requests.length, 2);
  assert.equal(requests[0].opts.signal.aborted, true, "first request must be aborted");
  assert.equal(requests[1].opts.signal.aborted, false);

  // Resolve second request FIRST
  requests[1].d.resolve(makeJsonResponse(boardPayload(
    [{ id: "t2", title: "NEW", state: "open", priority: "high", rev: 2 }],
    { generatedAt: "2026-12-26T06:00:02.000Z" },
  )));
  await p2;
  assert.equal(ui.state.tasks.length, 1);
  assert.equal(ui.state.tasks[0].id, "t2");
  const updatedAfterP2 = doc.elements.get("last-updated").textContent;

  // Late response from first request arrives
  requests[0].d.resolve(makeJsonResponse(boardPayload(
    [{ id: "t1", title: "OLD", state: "open", priority: "low", rev: 1 }],
    { generatedAt: "2026-12-26T06:00:01.000Z" },
  )));
  await p1;

  assert.equal(ui.state.tasks[0].id, "t2", "late response must not overwrite latest tasks");
  assert.equal(doc.elements.get("last-updated").textContent, updatedAfterP2, "late response must not overwrite timestamp");
  assert.equal(doc.elements.get("status-banner").classList.contains("hidden"), true, "aborted request must not show error banner");
});

test("UI-FIX-02: switching tabs aborts stale board request so it cannot overwrite overview", async () => {
  const doc = createFakeDoc();
  const requests = [];
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: (url, opts) => {
      const d = createDeferred();
      requests.push({ url, opts, d });
      return d.promise;
    },
  });

  const boardReq = ui.fetchBoard();
  const overviewReq = ui.switchTab("overview");

  assert.equal(requests[0].url, "/api/board");
  assert.equal(requests[0].opts.signal.aborted, true);
  assert.equal(requests[1].url, "/api/overview");

  requests[1].d.resolve(makeJsonResponse(overviewPayload("ok", { generatedAt: "2026-12-26T06:05:00.000Z" })));
  await overviewReq;
  const ovTime = doc.elements.get("last-updated").textContent;

  // Even if late board response returns 500 or 401 or 200, it must be ignored
  requests[0].d.resolve(makeJsonResponse({ error: "server_error" }, 500));
  await boardReq;

  assert.equal(doc.elements.get("status-banner").classList.contains("hidden"), true);
  assert.equal(doc.elements.get("last-updated").textContent, ovTime);
  assert.equal(ui.state.overview?.status, "ok");
});

test("UI-FIX-02: clear token, change token, and 401 wipe both views, drawer, and ignore late responses", async () => {
  const doc = createFakeDoc();
  const requests = [];
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: (url, opts) => {
      const d = createDeferred();
      requests.push({ url, opts, d });
      return d.promise;
    },
  });

  // Connect token A and load board + overview + detail
  const c1 = ui.connectToken("token-A");
  requests[0].d.resolve(makeJsonResponse(boardPayload([{ id: "t1", title: "Secret A", state: "claimed", priority: "urgent", rev: 3 }])));
  await c1;

  const ov1 = ui.switchTab("overview");
  requests[1].d.resolve(makeJsonResponse(overviewPayload("ok")));
  await ov1;

  const det1 = ui.openTaskDetail("t1");
  requests[2].d.resolve(makeJsonResponse({ ok: true, task: { id: "t1", title: "Secret A Detail", state: "claimed", priority: "urgent", rev: 3, history: [] } }));
  await det1;

  // Start another in-flight request under token A
  const pendingOld = ui.fetchOverview();
  assert.equal(requests[3].opts.signal.aborted, false);

  // Clear token!
  ui.clearToken();
  assert.equal(requests[3].opts.signal.aborted, true, "clearToken must abort in-flight request");
  assert.equal(ui.state.tasks.length, 0);
  assert.equal(ui.state.summary, null);
  assert.equal(ui.state.overview, null);
  assert.equal(doc.elements.get("detail-drawer").classList.contains("hidden"), true);
  assert.equal(doc.elements.get("drawer-body").textContent, "");
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);
  assert.equal(doc.elements.get("last-updated").textContent, "未同步");

  // Late response from old token arrives -> MUST NOT repopulate or hide auth panel
  requests[3].d.resolve(makeJsonResponse(overviewPayload("ok")));
  await pendingOld;
  assert.equal(ui.state.overview, null);
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);

  // Now connect token B, receive 401 -> wipes everything again
  const c2 = ui.connectToken("token-B");
  requests[4].d.resolve(makeJsonResponse({ error: "unauthorized" }, 401));
  await c2;
  assert.equal(doc.elements.get("auth-panel").classList.contains("hidden"), false);
  assert.equal(doc.elements.get("auth-error").classList.contains("hidden"), false);
});

test("UI-FIX-02: quick filter 'active' sends state=active and HTML contains active option without token persistence", async () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const js = fs.readFileSync(path.join(PUBLIC_DIR, "app.mjs"), "utf8");

  assert.match(html, /<option value="active">/, "index.html must include state=active option");
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/, "app.mjs must not persist tokens");

  const doc = createFakeDoc();
  const seenUrls = [];
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: async (url) => {
      seenUrls.push(url);
      return makeJsonResponse(boardPayload([
        { id: "c1", title: "Claimed task", state: "claimed", priority: "high", rev: 1 },
        { id: "r1", title: "Running task", state: "running", priority: "urgent", rev: 2 },
      ]));
    },
  });

  await ui.applyQuickFilter({ state: "claimed", lease: "", priority: "", q: "" }, "active");
  assert.equal(doc.elements.get("state-filter").value, "active");
  assert.equal(seenUrls[0], "/api/board?state=active");
  assert.equal(ui.state.tasks.length, 2);
});

test("UI-FIX-02: auto-refresh prevents overlap, pauses in background, and resumes in foreground", async () => {
  const doc = createFakeDoc();
  let intervalFn = null;
  let cleared = 0;
  const requests = [];
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: (url, opts) => {
      const d = createDeferred();
      requests.push({ url, opts, d });
      return d.promise;
    },
    setIntervalImpl: (fn) => {
      intervalFn = fn;
      return 42;
    },
    clearIntervalImpl: () => {
      cleared += 1;
      intervalFn = null;
    },
  });

  doc.elements.get("auto-refresh").value = "15";
  ui.updateAutoRefresh();
  assert.equal(typeof intervalFn, "function");

  // First tick starts request
  intervalFn();
  assert.equal(requests.length, 1);

  // Second tick while first is still in-flight MUST NOT overlap
  intervalFn();
  assert.equal(requests.length, 1);

  requests[0].d.resolve(makeJsonResponse(boardPayload([])));
  await new Promise((r) => setImmediate(r));

  // Go to background -> stops timer
  doc.hidden = true;
  ui.handleVisibilityChange();
  assert.equal(cleared, 1);
  assert.equal(intervalFn, null);

  // Return to foreground -> restarts timer and triggers immediate refresh
  doc.hidden = false;
  ui.handleVisibilityChange();
  assert.equal(typeof intervalFn, "function");
  assert.equal(requests.length, 2);
  requests[1].d.resolve(makeJsonResponse(boardPayload([])));
  await new Promise((r) => setImmediate(r));
});

test("UI-FIX-02: pagination bar shows truncation notice and moves to next page", async () => {
  const doc = createFakeDoc();
  const seenUrls = [];
  const ui = initWebUi({
    doc,
    autoStart: false,
    fetchImpl: async (url) => {
      seenUrls.push(url);
      if (url.includes("offset=200")) {
        return makeJsonResponse(boardPayload(
          [{ id: "p2", title: "Page 2", state: "open", priority: "normal", rev: 1 }],
          { pagination: { offset: 200, limit: 200, total: 201, returned: 1, hasMore: false, nextOffset: null, truncated: false } },
        ));
      }
      return makeJsonResponse(boardPayload(
        [{ id: "p1", title: "Page 1", state: "open", priority: "normal", rev: 1 }],
        { pagination: { offset: 0, limit: 200, total: 201, returned: 200, hasMore: true, nextOffset: 200, truncated: true } },
      ));
    },
  });

  await ui.fetchBoard();
  assert.equal(doc.elements.get("board-pagination").classList.contains("hidden"), false);
  assert.match(doc.elements.get("pagination-info").textContent, /1-200 \/ 共 201 项/);
  assert.equal(doc.elements.get("page-prev").disabled, true);
  assert.equal(doc.elements.get("page-next").disabled, false);

  doc.elements.get("page-next").dispatchEvent("click");
  await new Promise((r) => setImmediate(r));
  assert.equal(seenUrls[1], "/api/board?offset=200");
  assert.equal(doc.elements.get("page-prev").disabled, false);
  assert.equal(doc.elements.get("page-next").disabled, true);
});
