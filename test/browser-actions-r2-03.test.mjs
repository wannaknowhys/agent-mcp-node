import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";

import { BrowserManager } from "../src/browser/manager.mjs";
import { dispatchPageAction } from "../src/browser/actions.mjs";
import { dispatchArtifactAction } from "../src/browser/artifacts.mjs";
import { performDownload } from "../src/browser/download.mjs";
import { startTrace, stopTrace } from "../src/browser/trace.mjs";
import { RefRegistry } from "../src/browser/refs.mjs";
import { validateNavigationUrl } from "../src/browser/lifecycle.mjs";

function makeMinimalFakePlaywright(pageFactory) {
  return {
    chromium: {
      executablePath: () => process.execPath,
      async launch() {
        return {
          on() {},
          async newContext() {
            return {
              on() {},
              pages: () => [],
              async newPage() {
                return pageFactory();
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };
}

function makeFakePage(overrides = {}) {
  const page = new EventEmitter();
  page.off = page.removeListener.bind(page);
  page._url = "about:blank";
  page._title = "Fixture";
  page.gotoCalls = [];
  page.clickCalls = [];
  page.url = () => page._url;
  page.title = async () => page._title;
  page.goto = async (url, opts) => {
    page.gotoCalls.push({ url, opts });
    page._url = url;
    return {};
  };
  page.goBack = async () => ({});
  page.goForward = async () => ({});
  page.reload = async () => ({});
  page.close = async () => {};
  page.screenshot = async (opts) => {
    page._lastScreenshotOpts = opts;
    const buf = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(100, 16);
    buf.writeUInt32BE(100, 20);
    return buf;
  };
  const makeLoc = (countVal = 1) => ({
    count: async () => countVal,
    click: async (opts) => { page.clickCalls.push(opts); },
    fill: async () => {},
    press: async () => {},
    selectOption: async () => ["x"],
    hover: async () => {},
    check: async () => {},
    uncheck: async () => {},
    scrollIntoViewIfNeeded: async () => {},
    waitFor: async () => {},
    nth() { return this; },
    first() { return this; },
    evaluate: async () => ({ text: "raw token=visible123", markdown: "raw token=visible123", links: [] }),
  });
  page.locator = () => makeLoc(1);
  page.getByRole = () => makeLoc(1);
  page.getByLabel = () => makeLoc(1);
  page.getByPlaceholder = () => makeLoc(1);
  page.getByText = () => makeLoc(1);
  page.getByTestId = () => makeLoc(1);
  page.evaluate = async (fnOrExpr) => {
    if (typeof fnOrExpr === "function" && fnOrExpr.name === "extractInPage") {
      return { text: "explicit Bearer secret_abc", markdown: "explicit Bearer secret_abc", links: [] };
    }
    return "ok";
  };
  return Object.assign(page, overrides);
}

test("R2-03: timeoutMs=0 and invalid values are rejected everywhere (no infinite waits)", async () => {
  const page = makeFakePage();
  const ctx = { page, tabId: "t1", sessionId: "s1", refRegistry: new RefRegistry() };

  for (const op of ["navigate", "click", "extract", "snapshot", "wait"]) {
    const params = op === "navigate" ? { url: "http://127.0.0.1:8080/", timeoutMs: 0 }
      : op === "click" ? { selector: "#btn", timeoutMs: 0 }
        : { timeoutMs: 0 };
    await assert.rejects(
      () => dispatchPageAction(op, params, ctx),
      (err) => err.code === "INVALID_ARGUMENT",
      `${op} must reject timeoutMs=0`,
    );
  }
  await assert.rejects(
    () => dispatchPageAction("find", { selector: "button", timeoutMs: 0 }, ctx),
    (err) => err.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => dispatchArtifactAction("screenshot", { timeoutMs: 0 }, ctx, {}),
    (err) => err.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => dispatchArtifactAction("evaluate", { expression: "1+1", timeoutMs: 0 }, ctx, {}),
    (err) => err.code === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => performDownload({
      download: { suggestedFilename: () => "a.txt", url: () => "http://example.test/a.txt" },
      params: { timeoutMs: 0 },
      tabContext: ctx,
      services: {
        prepareDownload: async () => ({ stagingPath: "unused" }),
        commitDownload: async () => ({ path: "unused" }),
      },
    }),
    (err) => err.code === "INVALID_ARGUMENT",
  );
});

test("R2-03: configured navTimeoutMs and actionTimeoutMs take effect via manager.withTab", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "r2-03-cfg-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const page = makeFakePage();
  const manager = new BrowserManager({
    config: {
      browser: {
        enabled: true,
        dataDir: dir,
        actionTimeoutMs: 4321,
        navTimeoutMs: 9876,
      },
    },
    playwright: makeMinimalFakePlaywright(() => page),
  });
  t.after(() => manager.close({ drain: false }));

  const { sessionId } = await manager.dispatchLifecycle("launch", { mode: "ephemeral", headless: true });
  const tab = await manager.dispatchLifecycle("new-tab", { sessionId, url: "http://127.0.0.1:9999/start" });
  assert.equal(page.gotoCalls.at(-1).opts.timeout, 9876);

  await manager.withTab(tab.tabId, {}, async (tabContext) => {
    await dispatchPageAction("navigate", { url: "http://localhost:9999/next" }, tabContext);
    assert.equal(page.gotoCalls.at(-1).opts.timeout, 9876);
    await dispatchPageAction("click", { selector: "#go" }, tabContext);
    assert.equal(page.clickCalls.at(-1).timeout, 4321);
    await dispatchArtifactAction("screenshot", {}, tabContext, {});
    assert.equal(page._lastScreenshotOpts.timeout, 4321);
  });

  // new-tab explicitly rejects timeoutMs=0 without opening another tab.
  await assert.rejects(
    () => manager.dispatchLifecycle("new-tab", { sessionId, url: "http://127.0.0.1/", timeoutMs: 0 }),
    (err) => err.code === "INVALID_ARGUMENT",
  );
});

test("R2-03: hung evaluate/snapshot/extract/find time out, mark tab degraded, block concurrent writes, and recover on close-tab", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "r2-03-degrade-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  let evalCalls = 0;
  let clickCalls = 0;
  const page = makeFakePage({
    evaluate: async (fnOrExpr) => {
      evalCalls += 1;
      if (fnOrExpr === "hangForever()" || fnOrExpr?.name === "collectSnapshotInPage" || fnOrExpr?.name === "extractInPage") {
        return new Promise(() => {}); // never resolves
      }
      return "ok";
    },
    locator: () => ({
      count: async () => new Promise(() => {}),
      click: async () => { clickCalls += 1; },
      nth() { return this; },
      evaluate: async () => new Promise(() => {}),
    }),
  });
  const manager = new BrowserManager({
    config: { browser: { enabled: true, dataDir: dir, actionTimeoutMs: 500 } },
    playwright: makeMinimalFakePlaywright(() => page),
  });
  t.after(() => manager.close({ drain: false }));

  const { sessionId } = await manager.dispatchLifecycle("launch", { mode: "ephemeral", headless: true });

  // 1) Hung evaluate -> TIMEOUT with outcomeUnknown -> tab marked degraded -> subsequent write blocked!
  const tab1 = await manager.dispatchLifecycle("new-tab", { sessionId });
  await assert.rejects(
    () => manager.withTab(tab1.tabId, {}, (ctx) => dispatchArtifactAction("evaluate", { expression: "hangForever()", timeoutMs: 40 }, ctx, {})),
    (err) => err.code === "TIMEOUT" && err.outcomeUnknown === true,
  );
  assert.equal(evalCalls, 1, "evaluate must not be replayed");

  const summaryAfterEval = manager.tabRegistry.summarize(manager.tabRegistry.require(tab1.tabId));
  assert.equal(summaryAfterEval.degraded, true);

  await assert.rejects(
    () => manager.withTab(tab1.tabId, {}, (ctx) => dispatchPageAction("click", { selector: "#write" }, ctx)),
    (err) => err.code === "ACTION_OUTCOME_UNKNOWN" && /degraded/i.test(err.message),
  );
  assert.equal(clickCalls, 0, "subsequent write must NOT execute on degraded tab");

  // Reliable recovery via close-tab.
  const closed = await manager.dispatchLifecycle("close-tab", { tabId: tab1.tabId });
  assert.equal(closed.closed, true);

  // 2) Hung snapshot/extract/find are bounded by timeoutMs.
  const tab2 = await manager.dispatchLifecycle("new-tab", { sessionId });
  await assert.rejects(
    () => manager.withTab(tab2.tabId, {}, (ctx) => dispatchPageAction("snapshot", { timeoutMs: 35 }, ctx)),
    (err) => err.code === "TIMEOUT",
  );
  await manager.dispatchLifecycle("close-tab", { tabId: tab2.tabId });

  const tab3 = await manager.dispatchLifecycle("new-tab", { sessionId });
  await assert.rejects(
    () => manager.withTab(tab3.tabId, {}, (ctx) => dispatchPageAction("extract", { timeoutMs: 35 }, ctx)),
    (err) => err.code === "TIMEOUT",
  );
  await manager.dispatchLifecycle("close-tab", { tabId: tab3.tabId });

  const tab4 = await manager.dispatchLifecycle("new-tab", { sessionId });
  await assert.rejects(
    () => manager.withTab(tab4.tabId, {}, (ctx) => dispatchPageAction("find", { selector: "#x", timeoutMs: 35 }, ctx)),
    (err) => err.code === "TIMEOUT",
  );
  await manager.dispatchLifecycle("close-tab", { tabId: tab4.tabId });
});

test("R2-03: batch enforces total budget with withTimeout and runs assertValid between steps", async () => {
  const hungPage = makeFakePage({
    evaluate: async () => new Promise(() => {}),
  });
  const ctx = { page: hungPage, tabId: "t1", sessionId: "s1", refRegistry: new RefRegistry() };
  const started = Date.now();
  const res = await dispatchPageAction("batch", {
    timeoutMs: 80,
    actions: [
      { op: "extract" },
      { op: "click", selector: "#after" },
    ],
  }, ctx);
  const elapsed = Date.now() - started;
  assert.equal(res.ok, false);
  assert.equal(res.failedIndex, 0);
  assert.equal(res.results[0].error.code, "TIMEOUT");
  assert.equal(res.results[1].skipped, true);
  assert.ok(elapsed < 1000, `batch should stop promptly, took ${elapsed}ms`);

  // assertValid called between steps stops stale-generation writes.
  let valid = true;
  let clicks = 0;
  const stepPage = makeFakePage({
    locator: () => ({
      count: async () => 1,
      click: async () => { clicks += 1; valid = false; },
      nth() { return this; },
    }),
  });
  const guardedCtx = {
    page: stepPage,
    tabId: "t1",
    sessionId: "s1",
    refRegistry: new RefRegistry(),
    assertValid: (reason) => {
      if (!valid) {
        const e = new Error(`stale at ${reason}`);
        e.code = "SESSION_CONFLICT";
        throw e;
      }
    },
  };
  const guardedRes = await dispatchPageAction("batch", {
    actions: [
      { op: "click", selector: "#first" },
      { op: "click", selector: "#second" },
    ],
  }, guardedCtx);
  assert.equal(guardedRes.ok, false);
  assert.equal(guardedRes.failedIndex, 0);
  assert.equal(guardedRes.results[1].skipped, true);
  assert.equal(clicks, 1);

  // Explicit step timeoutMs=0 fails validation instead of silently becoming infinite.
  const zeroRes = await dispatchPageAction("batch", {
    actions: [{ op: "click", selector: "#a", timeoutMs: 0 }],
  }, ctx);
  assert.equal(zeroRes.ok, false);
  assert.equal(zeroRes.results[0].error.code, "INVALID_ARGUMENT");
});

test("R2-03: server resource limits cannot be raised by per-call params; write stream error and trace-stop timeout recover cleanly", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "r2-03-limits-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const page = makeFakePage();
  const ctx = { page, tabId: "t1", sessionId: "s1" };

  // Screenshot cap cannot be raised.
  await assert.rejects(
    () => dispatchArtifactAction("screenshot", { maxBytes: 1024 }, ctx, { maxScreenshotBytes: 512 }),
    (err) => err.code === "RESOURCE_LIMIT",
  );

  // Upload cap cannot be raised.
  const f = path.join(dir, "tiny.txt");
  await fs.promises.writeFile(f, "hi");
  await assert.rejects(
    () => dispatchArtifactAction(
      "upload",
      { selector: "input[type=file]", paths: ["tiny.txt"], maxBytes: 1024 },
      ctx,
      { maxUploadBytes: 100, resolveUploadPath: async () => f, resolveTarget: async () => ({ setInputFiles: async () => {} }) },
    ),
    (err) => err.code === "RESOURCE_LIMIT",
  );

  // Download cap cannot be raised.
  await assert.rejects(
    () => performDownload({
      download: { suggestedFilename: () => "a.bin", url: () => "http://example.test/a.bin" },
      params: { maxBytes: 2048 },
      tabContext: ctx,
      services: {
        maxDownloadBytes: 512,
        prepareDownload: async () => ({ stagingPath: path.join(dir, "dl.part") }),
        commitDownload: async () => ({ path: path.join(dir, "dl.bin") }),
      },
    }),
    (err) => err.code === "RESOURCE_LIMIT",
  );

  // Download write stream error does not crash/hang and cleans up staging.
  const origCreateWriteStream = fs.createWriteStream;
  const stagingErrPath = path.join(dir, "err.part");
  let cleaned = false;
  fs.createWriteStream = (...args) => {
    const stream = origCreateWriteStream(...args);
    const origWrite = stream.write.bind(stream);
    stream.write = (...wArgs) => {
      const ok = origWrite(...wArgs);
      process.nextTick(() => stream.emit("error", new Error("ENOSPC: disk full")));
      return ok;
    };
    return stream;
  };
  try {
    await assert.rejects(
      () => performDownload({
        download: {
          suggestedFilename: () => "big.bin",
          url: () => "http://example.test/big.bin",
          createReadStream: async () => {
            let sent = 0;
            return new Readable({
              read() {
                if (sent === 0) {
                  sent = 1;
                  this.push(Buffer.alloc(32));
                } else if (sent === 1) {
                  sent = 2;
                  setTimeout(() => {
                    this.push(Buffer.alloc(32));
                    this.push(null);
                  }, 25);
                }
              },
            });
          },
          cancel: async () => {},
        },
        params: {},
        tabContext: ctx,
        services: {
          maxDownloadBytes: 1024,
          prepareDownload: async () => ({
            stagingPath: stagingErrPath,
            cleanup: async () => {
              cleaned = true;
              await fs.promises.rm(stagingErrPath, { force: true }).catch(() => {});
            },
          }),
          commitDownload: async () => ({ path: path.join(dir, "big.bin") }),
        },
      }),
      (err) => err.code === "ACTION_OUTCOME_UNKNOWN" && /disk full/i.test(err.message),
    );
  } finally {
    fs.createWriteStream = origCreateWriteStream;
  }
  assert.equal(cleaned, true, "staging cleanup must run on write stream error");
  assert.equal(fs.existsSync(stagingErrPath), false);

  // Trace limits cannot be raised, and hung trace-stop times out & cleans staging.
  const tracing = {
    start: async () => {},
    stop: async () => new Promise(() => {}),
  };
  const tracePage = makeFakePage({ context: () => ({ tracing }) });
  await assert.rejects(
    () => startTrace(tracePage, { maxBytes: 10_000 }, { traceMaxBytes: 1000 }),
    (err) => err.code === "RESOURCE_LIMIT",
  );
  await assert.rejects(
    () => startTrace(tracePage, { maxDurationMs: 60_000 }, { traceMaxDurationMs: 5000 }),
    (err) => err.code === "RESOURCE_LIMIT",
  );
  await startTrace(tracePage, { maxDurationMs: 2000, maxBytes: 1000 }, { traceMaxDurationMs: 5000, traceMaxBytes: 1000 });
  let traceCleaned = false;
  await assert.rejects(
    () => stopTrace(tracePage, {}, ctx, {
      traceStopTimeoutMs: 40,
      prepareTrace: async () => ({
        stagingPath: path.join(dir, "trace.part"),
        cleanup: async () => { traceCleaned = true; },
      }),
      commitTrace: async () => ({ path: path.join(dir, "trace.zip") }),
    }),
    (err) => err.code === "TIMEOUT" && err.outcomeUnknown === true,
  );
  assert.equal(traceCleaned, true, "trace staging cleanup must run on trace-stop timeout");
});

test("R2-03: navigate & new-tab share identical protocol policy while preserving localhost/intranet/file", async (t) => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "r2-03-proto-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  let openPageCount = 0;
  const page = makeFakePage();
  const manager = new BrowserManager({
    config: { browser: { enabled: true, dataDir: dir } },
    playwright: makeMinimalFakePlaywright(() => {
      openPageCount += 1;
      return page;
    }),
  });
  t.after(() => manager.close({ drain: false }));

  const { sessionId } = await manager.dispatchLifecycle("launch", { mode: "ephemeral", headless: true });

  for (const bad of ["javascript:alert(1)", "chrome://settings", "ftp://example.test/a", "not-a-url"]) {
    assert.throws(() => validateNavigationUrl(bad), (err) => err.code === "INVALID_ARGUMENT");
    const before = openPageCount;
    await assert.rejects(
      () => manager.dispatchLifecycle("new-tab", { sessionId, url: bad }),
      (err) => err.code === "INVALID_ARGUMENT",
      `new-tab must reject ${bad}`,
    );
    assert.equal(openPageCount, before, `new-tab must reject ${bad} before opening a page`);
  }

  for (const good of [
    "http://127.0.0.1:8080/app",
    "http://localhost:3000/",
    "http://192.168.1.50/admin",
    "file:///C:/temp/index.html",
    "about:blank",
  ]) {
    assert.doesNotThrow(() => validateNavigationUrl(good));
  }
  const tab = await manager.dispatchLifecycle("new-tab", { sessionId, url: "http://192.168.1.50/admin" });
  assert.ok(tab.tabId);
});

test("R2-03: snapshot default display and ambiguous candidates redact secrets, while explicit extract/evaluate stay unredacted", async () => {
  const secretHref = "https://example.test/callback?token=super_secret_token&ok=1";
  const secretValue = "api_key=my_raw_secret_key";
  const page = makeFakePage({
    _url: "https://user:pass@example.test/home?access_token=abc123",
    evaluate: async (fnOrExpr) => {
      if (fnOrExpr?.name === "collectSnapshotInPage") {
        return {
          title: "Dash Bearer hdr_secret_xyz",
          url: "https://user:pass@example.test/home?access_token=abc123",
          nodes: [
            { tag: "a", role: "link", name: "Callback", depth: 0, actionable: true, selector: { role: "link", name: "Callback" }, href: secretHref },
            { tag: "input", role: "textbox", name: "Key", depth: 0, actionable: true, selector: { label: "Key" }, value: secretValue },
          ],
          scanned: 2,
          truncated: false,
        };
      }
      if (fnOrExpr?.name === "extractInPage") {
        return { text: "token=keep_explicit_read", markdown: "token=keep_explicit_read", links: [{ text: "cb", href: secretHref }] };
      }
      return "token=keep_explicit_eval";
    },
    locator: () => ({
      count: async () => 2,
      nth: () => ({
        evaluate: async () => ({
          tag: "a",
          role: "link",
          name: "Dup token=cand_secret",
          href: secretHref,
          value: secretValue,
        }),
      }),
    }),
  });
  const ctx = { page, tabId: "t1", sessionId: "s1", refRegistry: new RefRegistry() };

  // Snapshot redacts URLs, hrefs, titles, values.
  const snap = await dispatchPageAction("snapshot", {}, ctx);
  const snapJson = JSON.stringify(snap);
  assert.ok(!snapJson.includes("super_secret_token"));
  assert.ok(!snapJson.includes("my_raw_secret_key"));
  assert.ok(!snapJson.includes("abc123"));
  assert.ok(!snapJson.includes("hdr_secret_xyz"));
  assert.ok(!snapJson.includes(":pass@"));

  // Ambiguous candidate diagnostics redact secrets.
  await assert.rejects(
    () => dispatchPageAction("click", { selector: "a" }, ctx),
    (err) => {
      assert.equal(err.code, "AMBIGUOUS_TARGET");
      const json = JSON.stringify(err.candidates);
      assert.ok(!json.includes("super_secret_token"));
      assert.ok(!json.includes("my_raw_secret_key"));
      assert.ok(!json.includes("cand_secret"));
      return true;
    },
  );

  // Explicit extract & evaluate do NOT rewrite returned data.
  const ext = await dispatchPageAction("extract", { format: "text" }, ctx);
  assert.equal(ext.content, "token=keep_explicit_read");
  const ev = await dispatchArtifactAction("evaluate", { expression: "read()" }, ctx, {});
  assert.equal(ev.value, "token=keep_explicit_eval");
});
