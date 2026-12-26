// R2-02 lifecycle, tab-queue, reservation, popup, drain, trace, and refs regression tests.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BROWSER_STATES, ERROR_CODES, createOperationGuard, withTimeout } from "../src/browser/lifecycle.mjs";
import { BrowserManager } from "../src/browser/manager.mjs";
import { RefRegistry } from "../src/browser/refs.mjs";
import { BrowserSession } from "../src/browser/session.mjs";
import { activeTraceCount, disposeTrace, isTracing, startTrace, stopTrace } from "../src/browser/trace.mjs";

function makeTempDir(prefix = "browser-r2-02-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePage(initialUrl = "about:blank", { gotoImpl, closeImpl } = {}) {
  const emitter = new EventEmitter();
  let url = initialUrl;
  let closed = false;
  return {
    closed: () => closed,
    closeCalls: 0,
    on: emitter.on.bind(emitter),
    emit: emitter.emit.bind(emitter),
    mainFrame: () => ({ url: () => url }),
    url: () => url,
    title: async () => `Title:${url}`,
    bringToFront: async () => {},
    goto: async (target, opts) => {
      if (gotoImpl) return gotoImpl(target, opts);
      url = target;
    },
    close: async () => {
      closed = true;
      if (closeImpl) return closeImpl();
      emitter.emit("close");
    },
  };
}

function makeFakeContext({ initialPages = [], openPageImpl, closeImpl } = {}) {
  const emitter = new EventEmitter();
  const pages = [...initialPages];
  return {
    pages: () => pages,
    on: emitter.on.bind(emitter),
    emit: emitter.emit.bind(emitter),
    newPage: async () => {
      const p = openPageImpl ? await openPageImpl() : makeFakePage();
      pages.push(p);
      return p;
    },
    close: async () => {
      if (closeImpl) return closeImpl();
      emitter.emit("close");
    },
  };
}

function makeFakePlaywright({ launchPersistentContext, launch } = {}) {
  return {
    version: "fake-1.0",
    chromium: {
      executablePath: () => process.execPath,
      launchPersistentContext: launchPersistentContext ?? (async () => makeFakeContext()),
      launch: launch ?? (async () => {
        const ctx = makeFakeContext();
        const b = new EventEmitter();
        b.newContext = async () => ctx;
        b.close = async () => {};
        return b;
      }),
    },
  };
}

test("handoff-tab and close-tab queue on the same per-tab FIFO queue and block stale writes", async () => {
  const dataDir = makeTempDir();
  const events = [];
  const manager = new BrowserManager({
    config: { browser: { dataDir, defaultMode: "ephemeral", defaultHeadless: true } },
    playwright: makeFakePlaywright(),
  });

  try {
    const { sessionId } = await manager.dispatchLifecycle("launch", { mode: "ephemeral" });
    const tab = await manager.dispatchLifecycle(
      "new-tab",
      { sessionId, taskId: "task-1" },
      { clientId: "alice", sessionKey: "sess-a", leaseGeneration: "gen-1" },
    );
    assert.equal(tab.shared, false);
    assert.equal(tab.bindingType, "task");

    const ordinary = await manager.dispatchLifecycle("new-tab", { sessionId }, { clientId: "alice" });
    assert.equal(ordinary.shared, true);
    assert.equal(ordinary.bindingType, "shared");

    let releaseOp;
    const opStarted = new Promise((resolve) => {
      // resolved inside withTab
      events.push(["init", resolve]);
    });
    const activeOp = manager.withTab(
      tab.tabId,
      { clientId: "alice", sessionKey: "sess-a", leaseGeneration: "gen-1" },
      async (ctx) => {
        events.push("op-start");
        events[0][1]();
        await new Promise((r) => { releaseOp = r; });
        ctx.assertValid("before-trailing-write");
        events.push("op-end");
        return "done";
      },
    );

    await opStarted;

    // Queue handoff while activeOp is still inside the tab queue.
    const handoffPromise = manager.dispatchLifecycle(
      "handoff-tab",
      {
        tabId: tab.tabId,
        target: { taskId: "task-1", clientId: "bob", sessionKey: "sess-b", leaseGeneration: "gen-2" },
      },
      { clientId: "alice", sessionKey: "sess-a", leaseGeneration: "gen-1" },
    ).then((res) => {
      events.push("handoff-done");
      return res;
    });

    // Queue stale write from alice behind handoff.
    const staleWrite = manager.withTab(
      tab.tabId,
      { clientId: "alice", sessionKey: "sess-a", leaseGeneration: "gen-1" },
      async () => {
        events.push("STALE-WRITE-SHOULD-NOT-RUN");
      },
    );

    // Give microtasks a tick: handoff must NOT have run yet while activeOp holds the queue.
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events.filter((e) => typeof e === "string"), ["op-start"]);

    releaseOp();
    assert.equal(await activeOp, "done");
    const handedOff = await handoffPromise;
    assert.equal(handedOff.ownerClientId, "bob");
    assert.equal(handedOff.leaseGeneration, "gen-2");

    await assert.rejects(staleWrite, (err) => err.code === ERROR_CODES.SESSION_CONFLICT);
    assert.equal(events.includes("STALE-WRITE-SHOULD-NOT-RUN"), false);

    // Queue close-tab behind a bob op and verify subsequent write fails with TAB_NOT_FOUND.
    let releaseBob;
    const bobOp = manager.withTab(
      tab.tabId,
      { clientId: "bob", sessionKey: "sess-b", leaseGeneration: "gen-2" },
      async () => {
        events.push("bob-start");
        await new Promise((r) => { releaseBob = r; });
        events.push("bob-end");
      },
    );
    const closePromise = manager.dispatchLifecycle(
      "close-tab",
      { tabId: tab.tabId },
      { clientId: "bob", sessionKey: "sess-b", leaseGeneration: "gen-2" },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(manager.tabRegistry.get(tab.tabId));
    releaseBob();
    await bobOp;
    const closed = await closePromise;
    assert.equal(closed.closed, true);
    assert.equal(manager.tabRegistry.get(tab.tabId), null);
  } finally {
    await manager.close({ drain: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("unified long-op / timeout / mid-step recheck guard prevents stale trailing writes", async () => {
  let valid = true;
  const guard = createOperationGuard({
    timeoutMs: 200,
    assertValid: (reason) => {
      if (!valid) throw new Error(`stale at ${reason}`);
    },
  });

  const step1 = await guard.runStep("step1", async () => "ok");
  assert.equal(step1, "ok");

  await assert.rejects(
    guard.runStep("step2", async () => {
      valid = false;
      return "should-reject-after";
    }),
    /stale at step2:after/,
  );

  await assert.rejects(
    withTimeout(() => new Promise((r) => setTimeout(r, 200)), { timeoutMs: 20, message: "boom" }),
    (err) => err.code === ERROR_CODES.TIMEOUT && /boom/.test(err.message),
  );
});

test("concurrent incompatible persistent profile launches reserve synchronously and fail fast", async () => {
  const dataDir = makeTempDir();
  let launchCalls = 0;
  let releaseFirst;
  const manager = new BrowserManager({
    config: { browser: { dataDir, maxSessions: 3 } },
    playwright: makeFakePlaywright({
      launchPersistentContext: async () => {
        launchCalls += 1;
        await new Promise((r) => { releaseFirst = r; });
        return makeFakeContext();
      },
    }),
  });

  try {
    const p1 = manager.dispatchLifecycle("launch", { mode: "persistent", profile: "shared-prof", headless: true });
    const p2 = manager.dispatchLifecycle("launch", { mode: "persistent", profile: "shared-prof", headless: false });

    await assert.rejects(p2, (err) => err.code === ERROR_CODES.SESSION_CONFLICT);
    assert.equal(launchCalls, 1);
    releaseFirst();
    const res1 = await p1;
    assert.ok(res1.sessionId);
  } finally {
    await manager.close({ drain: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("concurrent new-tab reserves cap and goto failure cleans up tab, diagnostics, and page", async () => {
  const dataDir = makeTempDir();
  let opened = 0;
  let disposed = 0;
  const manager = new BrowserManager({
    config: { browser: { dataDir, maxTabsPerSession: 2, maxInFlight: 2 } },
    diagnostics: () => () => { disposed += 1; },
    playwright: makeFakePlaywright({
      launch: async () => {
        const ctx = makeFakeContext({
          openPageImpl: async () => {
            opened += 1;
            await new Promise((r) => setTimeout(r, 25));
            return makeFakePage("about:blank", {
              gotoImpl: async (url) => {
                if (url.includes("fail")) throw new Error("net::ERR_FAILED");
              },
            });
          },
        });
        const b = new EventEmitter();
        b.newContext = async () => ctx;
        b.close = async () => {};
        return b;
      },
    }),
  });

  try {
    const { sessionId } = await manager.dispatchLifecycle("launch", { mode: "ephemeral" });
    const results = await Promise.allSettled([
      manager.dispatchLifecycle("new-tab", { sessionId }),
      manager.dispatchLifecycle("new-tab", { sessionId }),
      manager.dispatchLifecycle("new-tab", { sessionId }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const limited = results.filter((r) => r.status === "rejected" && r.reason?.code === ERROR_CODES.RESOURCE_LIMIT);
    assert.equal(ok.length, 2);
    assert.equal(limited.length, 1);
    assert.equal(opened, 2);

    // Close one tab, then test goto failure cleanup.
    await manager.dispatchLifecycle("close-tab", { tabId: ok[0].value.tabId });
    const prevDisposed = disposed;
    await assert.rejects(
      manager.dispatchLifecycle("new-tab", { sessionId, url: "http://example.test/fail" }),
      /ERR_FAILED/,
    );
    assert.equal(disposed, prevDisposed + 1);
    assert.equal(manager.tabRegistry.countForSession(sessionId), 1);

    // Atomic maxInFlight check: 3 concurrent withTab calls with maxInFlight=2 must reject 1.
    const t2 = await manager.dispatchLifecycle("new-tab", { sessionId });
    const inFlightResults = await Promise.allSettled([
      manager.withTab(ok[1].value.tabId, {}, () => new Promise((r) => setTimeout(() => r("a"), 30))),
      manager.withTab(t2.tabId, {}, () => new Promise((r) => setTimeout(() => r("b"), 30))),
      manager.withTab(ok[1].value.tabId, {}, () => new Promise((r) => setTimeout(() => r("c"), 30))),
    ]);
    assert.equal(inFlightResults.filter((r) => r.status === "fulfilled").length, 2);
    assert.equal(
      inFlightResults.filter((r) => r.status === "rejected" && r.reason?.code === ERROR_CODES.RESOURCE_LIMIT).length,
      1,
    );
  } finally {
    await manager.close({ drain: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("initial pages and popups are adopted up to cap and extras are rolled back cleanly", async () => {
  const dataDir = makeTempDir();
  const initial1 = makeFakePage("https://example.test/init1");
  const initial2 = makeFakePage("https://example.test/init2");
  const initialExtra = makeFakePage("https://example.test/extra");
  let ctxRef = null;

  const manager = new BrowserManager({
    config: { browser: { dataDir, maxTabsPerSession: 2 } },
    playwright: makeFakePlaywright({
      launchPersistentContext: async () => {
        ctxRef = makeFakeContext({ initialPages: [initial1, initial2, initialExtra] });
        return ctxRef;
      },
    }),
  });

  try {
    const { sessionId } = await manager.dispatchLifecycle("launch", { mode: "persistent", profile: "pop-prof" });
    assert.equal(manager.tabRegistry.countForSession(sessionId), 2);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(initialExtra.closed(), true);

    // Emit popup while at cap -> closed/rolled back.
    const popupOverflow = makeFakePage("https://example.test/popup-overflow");
    ctxRef.emit("page", popupOverflow);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(popupOverflow.closed(), true);
    assert.equal(manager.tabRegistry.countForSession(sessionId), 2);

    // Close one tab, then emit popup -> adopted!
    const tabs = manager.tabRegistry.list({ sessionId });
    await manager.dispatchLifecycle("close-tab", { tabId: tabs[0].tabId });
    const popupOk = makeFakePage("https://example.test/popup-ok");
    ctxRef.emit("page", popupOk);
    assert.equal(manager.tabRegistry.countForSession(sessionId), 2);
    assert.ok(manager.tabRegistry.findByPage(popupOk));
  } finally {
    await manager.close({ drain: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("degraded session frees maxSessions slot and profile lock immediately", async () => {
  const dataDir = makeTempDir();
  let ctx1 = null;
  let calls = 0;
  const manager = new BrowserManager({
    config: { browser: { dataDir, maxSessions: 1 } },
    playwright: makeFakePlaywright({
      launchPersistentContext: async () => {
        calls += 1;
        const c = makeFakeContext();
        if (calls === 1) ctx1 = c;
        return c;
      },
    }),
  });

  try {
    const s1 = await manager.dispatchLifecycle("launch", { mode: "persistent", profile: "p1" });
    assert.equal(manager.status().sessionCount, 1);

    // Simulate unexpected disconnect.
    ctx1.emit("close");
    assert.equal(manager.status().sessionCount, 0);
    assert.equal(manager.state, BROWSER_STATES.IDLE);

    // Replacement session for the same profile must succeed immediately (maxSessions=1).
    const s2 = await manager.dispatchLifecycle("launch", { mode: "persistent", profile: "p1" });
    assert.notEqual(s2.sessionId, s1.sessionId);
    assert.equal(manager.status().sessionCount, 1);
  } finally {
    await manager.close({ drain: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("late-finishing launch during drain self-closes and bounded session close never hangs", async () => {
  const dataDir = makeTempDir();
  let lateClosed = false;
  let releaseLaunch;
  const manager = new BrowserManager({
    config: { browser: { dataDir, closeTimeoutMs: 50, drainTimeoutMs: 50 } },
    playwright: makeFakePlaywright({
      launch: async () => {
        await new Promise((r) => { releaseLaunch = r; });
        const ctx = makeFakeContext({
          closeImpl: async () => {
            lateClosed = true;
          },
        });
        const b = new EventEmitter();
        b.newContext = async () => ctx;
        b.close = async () => {
          lateClosed = true;
        };
        return b;
      },
    }),
  });

  const launchPromise = manager.dispatchLifecycle("launch", { mode: "ephemeral" });
  await new Promise((r) => setTimeout(r, 15));
  const closePromise = manager.close({ drain: true, timeoutMs: 20 });
  releaseLaunch();

  await assert.rejects(launchPromise, (err) => err.code === ERROR_CODES.DRAINING);
  const closeRes = await closePromise;
  assert.equal(lateClosed, true);
  assert.equal(manager.sessions.size, 0);
  assert.equal(closeRes.remainingInFlight, 0);

  // Bounded session.close() on a hanging context.
  const hangingSession = new BrowserSession({
    mode: "ephemeral",
    profile: "ephemeral",
    compatKey: "hang",
    context: { close: () => new Promise(() => {}) },
    browser: { close: () => new Promise(() => {}) },
  });
  const started = Date.now();
  const res = await hangingSession.close({ timeoutMs: 40 });
  assert.equal(res.ok, false);
  assert.ok(Date.now() - started < 500);
  assert.ok(res.errors.some((e) => /timed out/i.test(e)));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("trace reservations prevent concurrent double-start/stop and enforce maxTraces", async () => {
  const dir = makeTempDir();
  let releaseStart;
  const makeTracing = (delayStart = false) => ({
    start: async () => {
      if (delayStart) await new Promise((r) => { releaseStart = r; });
    },
    stop: async ({ path: outPath } = {}) => {
      if (outPath) fs.writeFileSync(outPath, "zipdata");
    },
  });

  const t1 = makeTracing(true);
  const t2 = makeTracing(false);
  const p1 = { context: () => ({ tracing: t1 }) };
  const p2 = { context: () => ({ tracing: t2 }) };

  const start1 = startTrace(p1, {}, { maxConcurrentTraces: 1 });
  // Second concurrent start on same context -> SESSION_CONFLICT.
  await assert.rejects(
    startTrace(p1, {}, { maxConcurrentTraces: 1 }),
    (err) => err.code === "SESSION_CONFLICT",
  );
  // Start on another context while maxConcurrentTraces=1 -> RESOURCE_LIMIT.
  await assert.rejects(
    startTrace(p2, {}, { maxConcurrentTraces: 1 }),
    (err) => err.code === "RESOURCE_LIMIT",
  );
  assert.equal(activeTraceCount(), 1);
  releaseStart();
  const started = await start1;
  assert.equal(started.status, "recording");
  assert.equal(isTracing(p1), true);

  let releasePrepare;
  const services = {
    prepareTrace: async () => {
      await new Promise((r) => { releasePrepare = r; });
      return { stagingPath: path.join(dir, "trace.zip") };
    },
    commitTrace: async ({ stagingPath }) => {
      const finalPath = path.join(dir, "final-trace.zip");
      fs.renameSync(stagingPath, finalPath);
      return { path: finalPath };
    },
  };
  const stop1 = stopTrace(p1, {}, { tabId: "tab-1", sessionId: "s-1" }, services);
  await assert.rejects(
    stopTrace(p1, {}, { tabId: "tab-1", sessionId: "s-1" }, services),
    (err) => err.code === "SESSION_CONFLICT",
  );
  releasePrepare();
  const stopped = await stop1;
  assert.equal(stopped.status, "stopped");
  assert.equal(activeTraceCount(), 0);
  await disposeTrace(p1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("RefRegistry clear/dispose preserves generation and counter so old refs stay stale", () => {
  const registry = new RefRegistry();
  let gen = 1;
  const ctx = { tabId: "tab-x", getGeneration: () => gen, bumpGeneration: () => ++gen };
  const r1 = registry.register(ctx, { selector: { css: "#a" }, role: "button", name: "A" });
  assert.equal(r1.ref, "e1");
  registry.clear(ctx);
  assert.throws(() => registry.lookup(ctx, "e1"), (err) => err.code === "STALE_REF");
  const r2 = registry.register(ctx, { selector: { css: "#b" }, role: "button", name: "B" });
  assert.equal(r2.ref, "e2");

  // Dispose tab-x and ensure old refs remain stale even if the tabId is referenced again.
  registry.dispose("tab-x");
  assert.throws(() => registry.lookup(ctx, "e2"), (err) => err.code === "STALE_REF");
  const r3 = registry.register(ctx, { selector: { css: "#c" }, role: "button", name: "C" });
  assert.equal(r3.ref, "e3");
  assert.equal(r3.generation, 2);
});
