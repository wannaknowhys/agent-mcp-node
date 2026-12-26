// PW-04 integration: MCP registration, HTTP-instance singleton, disabled
// config, task-tab identity/lease binding, guarded artifact commit and drain.
// Real Chromium coverage lives in browser-e2e.test.mjs; here a fake
// Playwright drives the same manager/actions/artifacts wiring deterministically.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { BrowserManager } from "../src/browser/manager.mjs";
import { actor, PROJECT } from "../src/collab/board.mjs";
import { sessionIdentity } from "../src/collab/lease.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { createShutdownCoordinator } from "../src/shutdown.mjs";
import { createBrowserRuntime } from "../src/tools/browser.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";

const PNG_1X1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
  "0000000a49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

function fakePlaywright({ downloadBody = "hello-download", downloadDelayMs = 0 } = {}) {
  const counts = { launches: 0, pages: 0 };
  const makePage = () => {
    const page = new EventEmitter();
    page._url = "about:blank";
    page.mainFrame = () => page;
    page.url = () => page._url;
    page.title = async () => "Fake";
    page.goto = async (url) => { page._url = url; page.emit("framenavigated", page); };
    page.bringToFront = async () => {};
    page.close = async () => { page.emit("close"); };
    page.evaluate = async (expr) => (typeof expr === "string" ? 42 : null);
    page.screenshot = async () => PNG_1X1;
    page.context = () => page._context;
    page.waitForEvent = async (name) => {
      assert.equal(name, "download");
      return {
        suggestedFilename: () => "report.txt",
        url: () => "http://127.0.0.1/report.txt?token=secret-value",
        createReadStream: async () => {
          if (downloadDelayMs) await new Promise((r) => setTimeout(r, downloadDelayMs));
          return Readable.from([Buffer.from(downloadBody)]);
        },
        failure: async () => null,
        cancel: async () => {},
      };
    };
    return page;
  };
  const makeContext = () => {
    const ctx = new EventEmitter();
    ctx.newPage = async () => {
      counts.pages += 1;
      const page = makePage();
      page._context = ctx;
      return page;
    };
    ctx.close = async () => {};
    return ctx;
  };
  return {
    counts,
    playwright: {
      version: "fake",
      chromium: {
        executablePath: () => process.execPath,
        launchPersistentContext: async () => { counts.launches += 1; return makeContext(); },
        launch: async () => {
          counts.launches += 1;
          const ctx = makeContext();
          const browser = new EventEmitter();
          browser.newContext = async () => ctx;
          browser.close = async () => {};
          return browser;
        },
      },
    },
  };
}

function ctxFor(clientId, family) {
  return {
    mode: "oauth",
    clientId: actor(clientId),
    rawClientId: clientId,
    actor: actor(clientId),
    family,
    sessionKey: sessionIdentity(clientId, family),
    userAgent: "",
    signal: null,
  };
}

function setupRepo(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pw04-int-"));
  const rootDir = path.join(base, PROJECT);
  fs.mkdirSync(rootDir);
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-m", "fixture", "--allow-empty");
  return { base, rootDir };
}

async function startServer(t, { browserEnabled = true, fake = fakePlaywright() } = {}) {
  const { base, rootDir } = setupRepo(t);
  const { config, authStore } = fixture(rootDir, base);
  const fullConfig = {
    ...config,
    rootDir,
    collaboration: true,
    browser_enabled: browserEnabled,
    browser_data_dir: path.join(base, "browser-data"),
    browser_mode: "ephemeral",
    browser_headless: true,
  };
  const manager = new BrowserManager({
    config: { browser: { enabled: browserEnabled, dataDir: fullConfig.browser_data_dir } },
    playwright: fake.playwright,
  });
  const runtime = createBrowserRuntime({ config: fullConfig, audit: { log() {} }, manager });
  const server = createHttpServer({
    config: fullConfig, authStore, audit: { log() {} }, browserRuntime: runtime,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await runtime.close({ drain: false }).catch(() => {});
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const call = async (token, name, args = {}, headers = {}) => {
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args },
      }),
    });
    return res.json();
  };
  const browser = async (token, op, params = {}, headers) => {
    const json = await call(token, "browser", { op, params }, headers);
    assert.ok(json.result, JSON.stringify(json));
    return { ...JSON.parse(json.result.content[0].text), content: json.result.content, isError: json.result.isError };
  };
  return { base, rootDir, config: fullConfig, server, runtime, manager, fake, url, call, browser };
}

test("disabled browser: tool discoverable, structured BROWSER_DISABLED, other tools + readyz unaffected, nothing launched", async (t) => {
  const { url, call, browser, fake, server } = await startServer(t, { browserEnabled: false });
  const token = (await tokens(url)).access_token;

  const listRes = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const names = (await listRes.json()).result.tools.map((tool) => tool.name);
  assert.ok(names.includes("browser"));
  assert.ok(names.includes("health") && names.includes("webfetch") && names.includes("computer"));

  const health = JSON.parse((await call(token, "health", {})).result.content[0].text);
  assert.equal(health.browser.state, "disabled");

  const status = await browser(token, "status");
  assert.equal(status.ok, true);
  assert.equal(status.result.state, "disabled");

  const launch = await browser(token, "launch", { mode: "ephemeral", headless: true });
  assert.equal(launch.ok, false);
  assert.equal(launch.code, "BROWSER_DISABLED");
  assert.equal(launch.isError, true);
  assert.equal(fake.counts.launches, 0);

  const ready = await (await fetch(`${url}/readyz`)).json();
  assert.equal(ready.components.browser.status, "disabled");
  assert.equal(ready.components.browser.enabled, false);
  assert.equal(server.browserRuntime.statusSummary().state, "disabled");
});

test("dual OAuth clients share one manager across stateless requests; ordinary tabs, evaluate, screenshot, console redaction", async (t) => {
  const { url, browser, fake, server } = await startServer(t);
  const tokenA = (await tokens(url)).access_token;
  const tokenB = (await tokens(url)).access_token;

  const readyBefore = await (await fetch(`${url}/readyz`)).json();
  assert.equal(readyBefore.components.browser.state, "idle");
  assert.equal(fake.counts.launches, 0, "readyz must not launch");

  const launched = await browser(tokenA, "launch", { mode: "ephemeral", headless: true });
  assert.equal(launched.ok, true, JSON.stringify(launched));
  const sessionId = launched.result.sessionId;

  // Second client reuses the same session/manager (singleton per HTTP server).
  const relaunched = await browser(tokenB, "launch", { mode: "ephemeral", headless: true });
  assert.equal(relaunched.result.sessionId, sessionId);
  assert.equal(relaunched.result.reused, true);
  assert.equal(fake.counts.launches, 1);
  assert.equal(server.browserManager, server.browserRuntime.manager);

  const tabA = await browser(tokenA, "new-tab", { sessionId, url: "http://127.0.0.1/a" });
  const tabB = await browser(tokenB, "new-tab", { sessionId, url: "http://127.0.0.1/b" });
  assert.notEqual(tabA.result.tabId, tabB.result.tabId);
  assert.equal(tabA.result.leaseGeneration, undefined, "lease generation is server-side only");

  const evaluated = await browser(tokenB, "evaluate", { tabId: tabB.result.tabId, expression: "1+1" });
  assert.equal(evaluated.result.value, 42);

  const shot = await browser(tokenA, "screenshot", { tabId: tabA.result.tabId });
  assert.equal(shot.ok, true);
  assert.equal(shot.content[1].type, "image");
  assert.equal(shot.content[1].mimeType, "image/png");

  const missingTab = await browser(tokenA, "snapshot", {});
  assert.equal(missingTab.code, "INVALID_ARGUMENT");

  const connect = await browser(tokenA, "connect", {});
  assert.equal(connect.code, "INVALID_ARGUMENT");
});

test("task-bound tab: owner/session/lease enforced, board handoff rejects old session, download commit + in-flight blocks handoff", async (t) => {
  const fake = fakePlaywright({ downloadDelayMs: 250 });
  const { url, browser, server, base } = await startServer(t, { fake });
  const tokenA = (await tokens(url)).access_token;
  const tokenB = (await tokens(url)).access_token;

  async function callOk(token, name, args) {
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } }),
    });
    const json = await res.json();
    assert.ok(json.result && !json.result.isError, `${name}: ${JSON.stringify(json)}`);
    return JSON.parse(json.result.content[0].text);
  }

  const created = await callOk(tokenA, "collab_create", {
    project: PROJECT, title: "PW-04 tab binding", requestId: "pw04-tab-1",
  });
  const claimed = await callOk(tokenA, "collab_update", { id: created.id, rev: created.rev, action: "claim" });

  const launched = await browser(tokenA, "launch", { mode: "ephemeral", headless: true });
  const sessionId = launched.result.sessionId;

  // Non-owner cannot bind a tab to the task.
  const deniedBind = await browser(tokenB, "new-tab", { sessionId, taskId: created.id });
  assert.equal(deniedBind.code, "SESSION_CONFLICT");

  const tab = await browser(tokenA, "new-tab", { sessionId, taskId: created.id, url: "http://127.0.0.1/task" });
  assert.equal(tab.ok, true, JSON.stringify(tab));
  const tabId = tab.result.tabId;

  // Other client cannot write to the task tab; owner can.
  const denied = await browser(tokenB, "evaluate", { tabId, expression: "1" });
  assert.equal(denied.code, "SESSION_CONFLICT");
  const allowed = await browser(tokenA, "evaluate", { tabId, expression: "1" });
  assert.equal(allowed.ok, true);

  // Download into the task worktree: in-flight record blocks board handoff
  // until commit; commit verifies size/sha and lands without overwrite.
  const destination = path.join(claimed.directory, "report.txt");
  const downloadPromise = browser(tokenA, "download", { tabId, destination, timeoutMs: 10000 });
  await new Promise((r) => setTimeout(r, 80));
  const board = server.board;
  const current = board.get(created.id);
  assert.throws(
    () => board.update(
      current.owner,
      { id: created.id, rev: current.rev, action: "handoff", note: "x" },
      current.lease.session,
    ),
    /in-flight/,
  );
  const downloaded = await downloadPromise;
  assert.equal(downloaded.ok, true, JSON.stringify(downloaded));
  assert.equal(fs.readFileSync(destination, "utf8"), "hello-download");
  assert.match(downloaded.result.sha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(downloaded).includes("secret-value"), "source URL token redacted");

  // No-overwrite: same destination again is refused, file untouched.
  const again = await browser(tokenA, "download", { tabId, destination, timeoutMs: 10000 });
  assert.equal(again.ok, false);
  assert.equal(fs.readFileSync(destination, "utf8"), "hello-download");

  // Board handoff to B: old session A is rejected, new owner B can operate
  // (tab binding refreshes from the board, the source of truth).
  const beforeHandoff = board.get(created.id);
  const handed = await callOk(tokenA, "collab_update", {
    id: created.id, rev: beforeHandoff.rev, action: "handoff", note: "to B",
  });
  const claimedB = await callOk(tokenB, "collab_update", { id: created.id, rev: handed.rev, action: "claim" });
  assert.ok(claimedB.directory);
  const stale = await browser(tokenA, "evaluate", { tabId, expression: "1" });
  assert.equal(stale.code, "SESSION_CONFLICT");
  const fresh = await browser(tokenB, "evaluate", { tabId, expression: "1" });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));

  // Explicit handoff-tab: new owner can (re)bind, old owner cannot.
  const rebound = await browser(tokenB, "handoff-tab", { tabId, targetTaskId: created.id });
  assert.equal(rebound.ok, true, JSON.stringify(rebound));
  assert.equal(rebound.result.taskId, created.id);
  const steal = await browser(tokenA, "handoff-tab", { tabId, targetTaskId: created.id });
  assert.equal(steal.ok, false);
  assert.equal(steal.code, "SESSION_CONFLICT");

  // Destination outside the workspace root is refused by workspace guard.
  const outside = await browser(tokenB, "download", {
    tabId, destination: path.join(os.tmpdir(), "pw04-outside.txt"), timeoutMs: 10000,
  });
  assert.equal(outside.ok, false);
  assert.equal(outside.code, "INVALID_ARGUMENT");
  assert.ok(base);
});

test("drain waits for real in-flight browser operation and rejects new work; close releases owned sessions", async (t) => {
  const fake = fakePlaywright({ downloadDelayMs: 300 });
  const { url, browser, runtime, server } = await startServer(t, { fake });
  const token = (await tokens(url)).access_token;
  const launched = await browser(token, "launch", { mode: "ephemeral", headless: true });
  const tab = await browser(token, "new-tab", { sessionId: launched.result.sessionId });

  const downloadPromise = browser(token, "download", { tabId: tab.result.tabId, timeoutMs: 10000 });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(runtime.inFlightCount() > 0);

  const coordinator = createShutdownCoordinator({
    drainTimeoutMs: 5000,
    getActiveJobs: () => runtime.inFlightCount(),
    onCloseResources: async () => { await runtime.close({ drain: true }); },
  });
  const shutdownPromise = coordinator.shutdown("test");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(coordinator.isDraining(), true);
  assert.equal(coordinator.beginRequest(), null, "new requests rejected while draining");

  const [downloaded, result] = await Promise.all([downloadPromise, shutdownPromise]);
  assert.equal(downloaded.ok, true, JSON.stringify(downloaded));
  assert.equal(result.ok, true);
  assert.equal(result.state, "stopped");
  assert.equal(runtime.inFlightCount(), 0);
  assert.equal(runtime.statusSummary().sessionCount, 0);
  assert.ok(server.browserRuntime === runtime);

  const after = await runtime.handle("launch", { mode: "ephemeral" }, ctxFor("client-x", "fam-x"))
    .then(() => null, (err) => err);
  assert.equal(after.code, "DRAINING");
});

test("client disconnect mid-download: drain still waits for the real operation, no partial file lands", async (t) => {
  const fake = fakePlaywright({ downloadDelayMs: 400 });
  const { url, browser, runtime, base } = await startServer(t, { fake });
  const token = (await tokens(url)).access_token;
  const launched = await browser(token, "launch", { mode: "ephemeral", headless: true });
  const tab = await browser(token, "new-tab", { sessionId: launched.result.sessionId });
  const destination = path.join(base, "disconnect-report.txt");

  const controller = new AbortController();
  const request = fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 9, method: "tools/call",
      params: {
        name: "browser",
        arguments: { op: "download", params: { tabId: tab.result.tabId, destination, timeoutMs: 10000 } },
      },
    }),
    signal: controller.signal,
  }).catch(() => null);
  await new Promise((r) => setTimeout(r, 80));
  controller.abort();
  await request;

  const coordinator = createShutdownCoordinator({
    drainTimeoutMs: 5000,
    getActiveJobs: () => runtime.inFlightCount(),
    onCloseResources: async () => { await runtime.close({ drain: true }); },
  });
  const result = await coordinator.shutdown("disconnect-test");
  assert.equal(result.ok, true);
  assert.equal(runtime.inFlightCount(), 0);
  // Either the download committed completely before the abort settled, or it
  // was discarded: never a partial destination or leftover staging file.
  if (fs.existsSync(destination)) {
    assert.equal(fs.readFileSync(destination, "utf8"), "hello-download");
  }
  const staging = path.join(base, "browser-data", "staging");
  const leftovers = fs.existsSync(staging) ? fs.readdirSync(staging) : [];
  assert.deepEqual(leftovers, []);
});
