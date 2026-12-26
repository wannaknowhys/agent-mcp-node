import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { BROWSER_STATES, ERROR_CODES } from "../src/browser/lifecycle.mjs";
import { BrowserManager } from "../src/browser/manager.mjs";

function createFakePlaywright() {
  const counts = { persistentLaunches: 0, ephemeralLaunches: 0, closedContexts: 0, closedBrowsers: 0 };

  const makePage = () => {
    const page = new EventEmitter();
    page._url = "about:blank";
    page._title = "";
    page.mainFrame = () => page;
    page.url = () => page._url;
    page.title = async () => page._title;
    page.goto = async (url) => {
      page._url = url;
      page._title = `Title:${url}`;
      page.emit("framenavigated", page);
    };
    page.bringToFront = async () => {};
    page.close = async () => {
      page.emit("close");
    };
    return page;
  };

  const makeContext = () => {
    const ctx = new EventEmitter();
    ctx.newPage = async () => makePage();
    ctx.close = async () => {
      counts.closedContexts += 1;
    };
    return ctx;
  };

  const makeBrowser = () => {
    const browser = new EventEmitter();
    const ctx = makeContext();
    browser.newContext = async () => ctx;
    browser.close = async () => {
      counts.closedBrowsers += 1;
    };
    return browser;
  };

  const playwright = {
    version: "1.66.1-fake",
    chromium: {
      executablePath: () => __filenameFallback(),
      launchPersistentContext: async () => {
        counts.persistentLaunches += 1;
        await new Promise((r) => setTimeout(r, 25));
        return makeContext();
      },
      launch: async () => {
        counts.ephemeralLaunches += 1;
        await new Promise((r) => setTimeout(r, 20));
        return makeBrowser();
      },
    },
  };

  return { playwright, counts };
}

function __filenameFallback() {
  return process.execPath;
}

function makeTempDir(prefix = "pw01-mgr-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("BrowserManager coalesces concurrent launches and isolates incompatible modes/profiles", async () => {
  const tmpDir = makeTempDir();
  const { playwright, counts } = createFakePlaywright();
  const manager = new BrowserManager({
    config: { work_dir: tmpDir, browser: { maxSessions: 3, maxTabsPerSession: 4 } },
    playwright,
  });

  try {
    assert.equal(manager.status().state, BROWSER_STATES.IDLE);

    const [l1, l2, l3] = await Promise.all([
      manager.dispatchLifecycle("launch", { mode: "persistent", profile: "team-a", headless: true }),
      manager.dispatchLifecycle("launch", { mode: "persistent", profile: "team-a", headless: true }),
      manager.dispatchLifecycle("launch", { mode: "persistent", profile: "team-a", headless: true }),
    ]);

    assert.equal(counts.persistentLaunches, 1);
    assert.equal(l1.sessionId, l2.sessionId);
    assert.equal(l2.sessionId, l3.sessionId);
    assert.equal(manager.status().state, BROWSER_STATES.READY);

    // Same persistent profile with incompatible headless flag must be rejected
    await assert.rejects(
      () => manager.dispatchLifecycle("launch", { mode: "persistent", profile: "team-a", headless: false }),
      { code: ERROR_CODES.SESSION_CONFLICT },
    );

    // Different profile and ephemeral mode launch separately
    const other = await manager.dispatchLifecycle("launch", { mode: "persistent", profile: "team-b", headless: true });
    const eph = await manager.dispatchLifecycle("launch", { mode: "ephemeral", headless: true });
    assert.notEqual(other.sessionId, l1.sessionId);
    assert.notEqual(eph.sessionId, l1.sessionId);

    // maxSessions=3 enforced
    await assert.rejects(
      () => manager.dispatchLifecycle("launch", { mode: "persistent", profile: "team-c", headless: true }),
      { code: ERROR_CODES.RESOURCE_LIMIT },
    );
  } finally {
    const closed = await manager.close({ drain: true });
    assert.equal(closed.ok, true);
    assert.equal(manager.status().state, BROWSER_STATES.IDLE);
    assert.equal(counts.closedContexts, 3);
    assert.equal(counts.closedBrowsers, 1);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BrowserManager enforces tab limits, serializes same-tab writes, runs identityValidator & diagnostics", async () => {
  const tmpDir = makeTempDir();
  const { playwright } = createFakePlaywright();
  const diagEvents = [];
  let validatorCalls = 0;

  const manager = new BrowserManager({
    config: { work_dir: tmpDir, browser: { maxTabsPerSession: 2, maxInFlight: 6 } },
    playwright,
    diagnostics: {
      attachTabDiagnostics: (_page, meta) => {
        diagEvents.push(`attach:${meta.tabId}`);
        return () => diagEvents.push(`dispose:${meta.tabId}`);
      },
    },
    identityValidator: (callCtx, tab) => {
      validatorCalls += 1;
      if (callCtx.deny) return false;
      if (tab.ownerClientId && callCtx.clientId && tab.ownerClientId !== callCtx.clientId) return false;
      return true;
    },
  });

  try {
    const launched = await manager.dispatchLifecycle("launch", { mode: "ephemeral", headless: true });
    const t1 = await manager.dispatchLifecycle(
      "new-tab",
      { sessionId: launched.sessionId, taskId: "task-1" },
      { clientId: "client-a", leaseGeneration: "lg-1" },
    );
    const t2 = await manager.dispatchLifecycle(
      "new-tab",
      { sessionId: launched.sessionId },
      { clientId: "client-a" },
    );

    assert.equal(diagEvents.length, 2);

    await assert.rejects(
      () => manager.dispatchLifecycle("new-tab", { sessionId: launched.sessionId }),
      { code: ERROR_CODES.RESOURCE_LIMIT },
    );

    // Parallel on different tabs, serial on same tab
    const log = [];
    await Promise.all([
      manager.withTab(t1.tabId, { clientId: "client-a", leaseGeneration: "lg-1" }, async (ctx) => {
        assert.equal(ctx.tabId, t1.tabId);
        assert.equal(ctx.sessionId, launched.sessionId);
        assert.equal(ctx.getGeneration(), 1);
        log.push("t1-a-start");
        await new Promise((r) => setTimeout(r, 35));
        ctx.bumpGeneration("manual");
        assert.equal(ctx.getGeneration(), 2);
        log.push("t1-a-end");
      }),
      manager.withTab(t1.tabId, { clientId: "client-a", leaseGeneration: "lg-1" }, async (ctx) => {
        log.push(`t1-b-gen-${ctx.getGeneration()}`);
      }),
      manager.withTab(t2.tabId, { clientId: "client-a" }, async () => {
        log.push("t2-start");
        await new Promise((r) => setTimeout(r, 10));
        log.push("t2-end");
      }),
    ]);

    assert.ok(log.indexOf("t1-a-end") < log.indexOf("t1-b-gen-2"));
    assert.ok(log.indexOf("t2-start") < log.indexOf("t1-a-end"));
    assert.ok(validatorCalls >= 3);

    // Identity conflict rejected inside queue
    await assert.rejects(
      () => manager.withTab(t1.tabId, { clientId: "client-b" }, async () => "bad"),
      { code: ERROR_CODES.SESSION_CONFLICT },
    );

    // Handoff transfers ownership so old owner is rejected
    await manager.dispatchLifecycle(
      "handoff-tab",
      { tabId: t1.tabId, target: { clientId: "client-b", leaseGeneration: "lg-2" } },
      { clientId: "client-a" },
    );
    await assert.rejects(
      () => manager.withTab(t1.tabId, { clientId: "client-a", leaseGeneration: "lg-1" }, async () => "stale"),
      { code: ERROR_CODES.SESSION_CONFLICT },
    );
    const allowed = await manager.withTab(
      t1.tabId,
      { clientId: "client-b", leaseGeneration: "lg-2" },
      async () => "ok",
    );
    assert.equal(allowed, "ok");

    await manager.dispatchLifecycle("close-tab", { tabId: t2.tabId }, { clientId: "client-a" });
    assert.ok(diagEvents.includes(`dispose:${t2.tabId}`));
  } finally {
    await manager.close({ drain: true });
    assert.ok(diagEvents.some((e) => e.startsWith("dispose:")));
    assert.equal(manager.inFlightCount(), 0);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BrowserManager rejects new ops while draining and recovers crash metadata without replay", async () => {
  const tmpDir = makeTempDir();
  const { playwright } = createFakePlaywright();
  const manager = new BrowserManager({ config: { work_dir: tmpDir }, playwright });

  try {
    const launched = await manager.dispatchLifecycle("launch", { mode: "persistent", profile: "p1", headless: true });
    const tab = await manager.dispatchLifecycle("new-tab", { sessionId: launched.sessionId });

    // Start slow op and trigger draining close concurrently
    const opPromise = manager.withTab(tab.tabId, {}, async () => {
      await new Promise((r) => setTimeout(r, 60));
      return "finished";
    });
    const closePromise = manager.close({ drain: true, timeoutMs: 2000 });

    await assert.rejects(
      () => manager.dispatchLifecycle("new-tab", { sessionId: launched.sessionId }),
      { code: ERROR_CODES.DRAINING },
    );

    const [opRes, closeRes] = await Promise.all([opPromise, closePromise]);
    assert.equal(opRes, "finished");
    assert.equal(closeRes.drained, true);
    assert.equal(closeRes.ok, true);

    // Simulate crash metadata written before restart
    const sessionsDir = path.join(tmpDir, "data", "browser", "sessions");
    fs.writeFileSync(
      path.join(sessionsDir, "sess-crashed.json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: "sess-crashed",
        mode: "persistent",
        profile: "p1",
        headless: true,
        status: "ready",
        startedAt: new Date().toISOString(),
        tabs: [{ tabId: "tab-old", url: "https://example.test/?secret=xyz", title: "Old", generation: 4 }],
      }),
      "utf8",
    );

    const restarted = new BrowserManager({ config: { work_dir: tmpDir }, playwright });
    const st = restarted.status();
    assert.equal(st.state, BROWSER_STATES.IDLE);
    assert.equal(st.recovery.recoveredFromCrashCount, 1);
    assert.equal(st.tabCount, 0); // never auto-replays crashed tabs
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BrowserManager maps external persistent profile lock errors to SESSION_CONFLICT and exposes profile metadata in status()", async () => {
  const tmpDir = makeTempDir("pw06-lock-");
  const profilesDir = path.join(tmpDir, "data", "browser", "profiles");
  fs.mkdirSync(path.join(profilesDir, "saved-b"), { recursive: true });
  fs.mkdirSync(path.join(profilesDir, "saved-a"), { recursive: true });
  fs.writeFileSync(path.join(profilesDir, "not-a-dir.txt"), "ignored", "utf8");

  const lockPlaywright = {
    version: "1.66.1-fake",
    chromium: {
      executablePath: () => process.execPath,
      launchPersistentContext: async () => {
        throw new Error("Failed to create a ProcessSingleton for your profile directory (SingletonLock).");
      },
    },
  };

  const manager = new BrowserManager({
    config: { work_dir: tmpDir, browser: { defaultProfile: "saved-a" } },
    playwright: lockPlaywright,
  });

  try {
    const st = manager.status();
    assert.equal(st.defaultProfile, "saved-a");
    assert.equal(st.profilesDir, profilesDir);
    assert.deepEqual(st.profiles, ["saved-a", "saved-b"]);

    await assert.rejects(
      () => manager.dispatchLifecycle("launch", { mode: "persistent", profile: "saved-a", headless: true }),
      (err) => {
        assert.equal(err.code, ERROR_CODES.SESSION_CONFLICT);
        assert.equal(err.retryable, false);
        assert.match(err.message, /saved-a/);
        assert.match(err.message, /Close the process/i);
        return true;
      },
    );

    // Reservation must be released after lock failure so manager returns to IDLE.
    assert.equal(manager.status().state, BROWSER_STATES.IDLE);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Real isolated browser smoke test (headless channel fallback if managed Chromium unavailable)", async (t) => {
  const tmpDir = makeTempDir("pw01-real-");
  const manager = new BrowserManager({
    config: { work_dir: tmpDir, browser: { defaultHeadless: true } },
  });

  const caps = manager.status().capabilities;
  let channel;
  if (caps.chromium.available) {
    channel = undefined;
  } else if (caps.channels.chrome.available) {
    channel = "chrome";
  } else if (caps.channels.msedge.available) {
    channel = "msedge";
  } else {
    t.skip("No Chromium/Chrome/Edge binary installed in this environment.");
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html><head><title>PW01 Smoke</title></head><body><h1>Isolated OK</h1></body></html>");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}/`;

  try {
    const launched = await manager.dispatchLifecycle("launch", {
      mode: "ephemeral",
      channel,
      headless: true,
    });
    const tab = await manager.dispatchLifecycle("new-tab", {
      sessionId: launched.sessionId,
      url: baseUrl,
    });

    const info = await manager.withTab(tab.tabId, {}, async (ctx) => {
      const title = await ctx.page.title();
      const text = await ctx.page.textContent("h1");
      return { title, text, generation: ctx.getGeneration() };
    });

    assert.equal(info.title, "PW01 Smoke");
    assert.equal(info.text, "Isolated OK");
    assert.ok(info.generation >= 1);

    const closed = await manager.close({ drain: true });
    assert.equal(closed.ok, true);
    assert.equal(manager.status().state, BROWSER_STATES.IDLE);
  } finally {
    await manager.close({ drain: false });
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
