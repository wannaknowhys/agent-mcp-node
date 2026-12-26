import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";

import {
  connectConfiguredChromium,
  isLoopbackHostname,
  resolveCdpEndpointConfig,
  sanitizeCdpUrl,
  validateCdpEndpointId,
  validateLoopbackCdpUrl,
} from "../src/browser/cdp.mjs";
import { dispatchPageAction } from "../src/browser/actions.mjs";
import { ERROR_CODES, detectBrowserCapabilities } from "../src/browser/lifecycle.mjs";
import { BrowserManager } from "../src/browser/manager.mjs";
import { loadConfig } from "../src/config.mjs";
import { createBrowserRuntime } from "../src/tools/browser.mjs";

function makeTempDir(prefix = "mcp-cdp-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function waitForJsonVersion(port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${port}/json/version`;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return await res.json();
    } catch {
      // retry until browser starts listening
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for Chrome CDP endpoint at ${url}`);
}

function makeFakePage(initialUrl = "http://127.0.0.1:4000/user", initialTitle = "User Tab") {
  const emitter = new EventEmitter();
  let url = initialUrl;
  let title = initialTitle;
  let closeCalls = 0;
  return {
    on: (ev, fn) => emitter.on(ev, fn),
    emit: (ev, ...args) => emitter.emit(ev, ...args),
    url: () => url,
    title: async () => title,
    goto: async (nextUrl) => { url = nextUrl; },
    bringToFront: async () => {},
    close: async () => {
      closeCalls += 1;
      emitter.emit("close");
    },
    get closeCalls() { return closeCalls; },
  };
}

function makeFakeCdpBrowser({ pages = [] } = {}) {
  const emitter = new EventEmitter();
  const ctxEmitter = new EventEmitter();
  let connected = true;
  let contextCloseCalls = 0;
  let browserCloseCalls = 0;
  let disconnectCalls = 0;
  const openPages = [...pages];

  const context = {
    pages: () => [...openPages],
    newPage: async () => {
      const p = makeFakePage("about:blank", "New CDP Tab");
      openPages.push(p);
      ctxEmitter.emit("page", p);
      return p;
    },
    on: (ev, fn) => ctxEmitter.on(ev, fn),
    close: async () => {
      contextCloseCalls += 1;
    },
  };

  const browser = {
    contexts: () => [context],
    isConnected: () => connected,
    on: (ev, fn) => emitter.on(ev, fn),
    emitDisconnect: () => {
      connected = false;
      emitter.emit("disconnected");
    },
    close: async () => {
      browserCloseCalls += 1;
      connected = false;
    },
    get contextCloseCalls() { return contextCloseCalls; },
    get browserCloseCalls() { return browserCloseCalls; },
    get disconnectCalls() { return disconnectCalls; },
    _markDisconnect: () => { disconnectCalls += 1; },
  };

  return { browser, context, openPages };
}

test("cdp URL validation accepts loopback only and redacts tokens", () => {
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("127.0.1.5"), true);
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("::1"), true);
  assert.equal(isLoopbackHostname("[::1]"), true);
  assert.equal(isLoopbackHostname("192.168.1.2"), false);
  assert.equal(isLoopbackHostname("0.0.0.0"), false);
  assert.equal(isLoopbackHostname("example.com"), false);

  assert.equal(validateLoopbackCdpUrl("http://127.0.0.1:9222/"), "http://127.0.0.1:9222");
  assert.equal(validateLoopbackCdpUrl("http://localhost:9222"), "http://localhost:9222");
  assert.equal(validateLoopbackCdpUrl("http://[::1]:9222"), "http://[::1]:9222");
  assert.equal(
    validateLoopbackCdpUrl("ws://127.0.0.1:9222/devtools/browser/abc-123"),
    "ws://127.0.0.1:9222/devtools/browser/abc-123",
  );

  assert.throws(() => validateLoopbackCdpUrl("http://192.168.1.5:9222"), /loopback/i);
  assert.throws(() => validateLoopbackCdpUrl("http://0.0.0.0:9222"), /loopback/i);
  assert.throws(() => validateLoopbackCdpUrl("https://example.com:9222"), /loopback/i);
  assert.throws(() => validateLoopbackCdpUrl("http://user:pass@127.0.0.1:9222"), /credentials/i);
  assert.throws(() => validateLoopbackCdpUrl("ftp://127.0.0.1:9222"), /http:, https:, ws:, or wss:/i);

  assert.equal(
    sanitizeCdpUrl("ws://127.0.0.1:9222/devtools/browser/secret-guid?token=supersecret#frag"),
    "ws://127.0.0.1:9222/devtools/browser/[REDACTED]",
  );
  assert.equal(validateCdpEndpointId("local-chrome"), "local-chrome");
  assert.throws(() => validateCdpEndpointId("../bad"), /Invalid CDP endpointId/i);

  const cfg = resolveCdpEndpointConfig({
    chrome: "http://127.0.0.1:9222",
    edge: { url: "http://localhost:9223", label: "Work Edge", channel: "msedge" },
  });
  assert.equal(cfg.chrome.url, "http://127.0.0.1:9222");
  assert.equal(cfg.edge.channel, "msedge");
  assert.equal(cfg.edge.label, "Work Edge");
});

test("loadConfig validates browser_cdp_endpoints and browser_cdp_timeout_ms", () => {
  const dir = makeTempDir("mcp-cdp-cfg-");
  try {
    const cfg = loadConfig({
      rootDir: dir,
      env: {
        BROWSER_CDP_ENDPOINTS: JSON.stringify({ dev: "http://127.0.0.1:9222" }),
        BROWSER_CDP_TIMEOUT_MS: "5000",
      },
    });
    assert.deepEqual({ ...cfg.browser_cdp_endpoints }, {
      dev: { id: "dev", url: "http://127.0.0.1:9222", label: null, channel: null },
    });
    assert.equal(cfg.browser_cdp_timeout_ms, 5000);

    assert.throws(() => loadConfig({
      rootDir: dir,
      env: { BROWSER_CDP_ENDPOINTS: JSON.stringify({ bad: "http://10.0.0.5:9222" }) },
    }), /Invalid browser_cdp_endpoints/i);

    assert.throws(() => loadConfig({
      rootDir: dir,
      env: { BROWSER_CDP_TIMEOUT_MS: "0" },
    }), /Invalid browser_cdp_timeout_ms/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("connectConfiguredChromium reports readable offline/timeout errors and disconnects safely", async () => {
  await assert.rejects(
    () => connectConfiguredChromium("http://127.0.0.1:9222", {
      playwright: {
        chromium: {
          connectOverCDP: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:9222"); },
        },
      },
      timeoutMs: 1000,
    }),
    (err) => err.code === ERROR_CODES.BROWSER_OFFLINE && /remote-debugging-port/i.test(err.message),
  );

  await assert.rejects(
    () => connectConfiguredChromium("http://127.0.0.1:9222", {
      playwright: {
        chromium: {
          connectOverCDP: () => new Promise(() => {}),
        },
      },
      timeoutMs: 100,
    }),
    (err) => err.code === ERROR_CODES.TIMEOUT,
  );

  const fake = makeFakeCdpBrowser();
  const conn = await connectConfiguredChromium(
    { id: "dev", url: "ws://127.0.0.1:9222/devtools/browser/secret-id?token=xyz" },
    {
      playwright: {
        chromium: {
          connectOverCDP: async () => fake.browser,
        },
      },
      timeoutMs: 1000,
    },
  );
  assert.equal(conn.isExternal, true);
  assert.equal(conn.endpointUrl, "ws://127.0.0.1:9222/devtools/browser/[REDACTED]");
  const d1 = await conn.disconnect();
  const d2 = await conn.disconnect();
  assert.equal(d1.ok, true);
  assert.equal(d2.alreadyDisconnected, true);
  assert.equal(fake.browser.contextCloseCalls, 0);
  assert.equal(fake.browser.browserCloseCalls, 1);
});

test("BrowserManager distinguishes external vs owned tabs, protects user tabs, and preserves native mode on CDP failure", async () => {
  const dataDir = makeTempDir("mcp-cdp-mgr-");
  try {
    const extPage = makeFakePage("https://example.test/existing", "Existing User Tab");
    const extraExtPage = makeFakePage("https://example.test/extra", "Extra User Tab");
    const fakeCdp = makeFakeCdpBrowser({ pages: [extPage, extraExtPage] });
    let disconnectCalls = 0;

    const nativePage = makeFakePage("about:blank", "Native");
    const nativeCtx = {
      pages: () => [nativePage],
      newPage: async () => makeFakePage("about:blank", "Native New"),
      on: () => {},
      close: async () => {},
    };
    const nativeBrowser = {
      newContext: async () => nativeCtx,
      on: () => {},
      close: async () => {},
    };

    const manager = new BrowserManager({
      config: {
        browser: {
          enabled: true,
          dataDir,
          maxTabsPerSession: 2,
          cdpEndpoints: {
            "user-chrome": "http://127.0.0.1:9222",
            "offline-edge": "http://127.0.0.1:9223",
          },
          cdpTimeoutMs: 1000,
        },
      },
      playwright: {
        chromium: {
          executablePath: () => process.execPath,
          launch: async () => nativeBrowser,
          connectOverCDP: async () => { throw new Error("ECONNREFUSED"); },
        },
      },
      connectCdp: async (endpoint) => {
        if (endpoint.id === "offline-edge") {
          throw new Error("ECONNREFUSED 127.0.0.1:9223");
        }
        return {
          browser: fakeCdp.browser,
          context: fakeCdp.context,
          contexts: [fakeCdp.context],
          endpointId: endpoint.id,
          endpointUrl: sanitizeCdpUrl(endpoint.url),
          channel: "chrome",
          isExternal: true,
          disconnect: async () => {
            disconnectCalls += 1;
            return { ok: true, errors: [] };
          },
        };
      },
    });

    // Unconfigured endpoint ID rejected
    await assert.rejects(
      () => manager.dispatchLifecycle("connect", { endpointId: "not-configured" }),
      (err) => err.code === ERROR_CODES.INVALID_ARGUMENT && /Unknown CDP endpointId/i.test(err.message),
    );

    // Offline CDP endpoint fails cleanly and does not break native launch
    await assert.rejects(
      () => manager.dispatchLifecycle("connect", { endpointId: "offline-edge" }),
      /ECONNREFUSED/i,
    );
    const nativeLaunched = await manager.dispatchLifecycle("launch", { mode: "ephemeral", headless: true });
    assert.equal(nativeLaunched.session.ownership, "owned");
    assert.equal(nativeLaunched.session.external, false);
    await manager.dispatchLifecycle("close", { sessionId: nativeLaunched.sessionId });

    // Connect to configured external endpoint
    const connected = await manager.dispatchLifecycle("connect", { endpointId: "user-chrome" });
    assert.equal(connected.external, true);
    assert.equal(connected.ownership, "cdp");
    assert.equal(connected.reused, false);
    assert.equal(connected.tabs.length, 2);
    assert.equal(connected.tabs[0].external, true);
    assert.equal(connected.tabs[0].ownership, "external");

    // Second connect reuses session
    const reused = await manager.dispatchLifecycle("connect", { endpointId: "user-chrome" });
    assert.equal(reused.reused, true);
    assert.equal(reused.sessionId, connected.sessionId);

    // close-tab refuses to close pre-existing external user tab
    await assert.rejects(
      () => manager.dispatchLifecycle("close-tab", { tabId: connected.tabs[0].tabId }),
      (err) => err.code === ERROR_CODES.UNSUPPORTED && /external/i.test(err.message),
    );
    assert.equal(extPage.closeCalls, 0);

    // Closing session disconnects only, never closes external context or pages
    const closed = await manager.dispatchLifecycle("close", { sessionId: connected.sessionId });
    assert.equal(closed.disconnected, true);
    assert.equal(closed.external, true);
    assert.equal(disconnectCalls, 1);
    assert.equal(fakeCdp.browser.contextCloseCalls, 0);
    assert.equal(extPage.closeCalls, 0);
    assert.equal(extraExtPage.closeCalls, 0);

    // Tool runtime wires op="connect" instead of returning UNSUPPORTED stub
    const runtime = createBrowserRuntime({
      config: { browser_enabled: true, browser_data_dir: dataDir, browser_cdp_endpoints: { "user-chrome": "http://127.0.0.1:9222" } },
      manager,
    });
    const rtConnected = await runtime.handle("connect", { endpointId: "user-chrome" });
    assert.equal(rtConnected.external, true);
    const rtStatus = await runtime.handle("status", {});
    assert.deepEqual(rtStatus.capabilities.cdp.configuredEndpoints, ["user-chrome", "offline-edge"]);
    await runtime.close({ drain: true });
    assert.equal(disconnectCalls, 2);
    assert.equal(extPage.closeCalls, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Real local headless Chrome CDP fixture: connect, list external tab, read/write ops, disconnect leaves browser alive", async (t) => {
  const caps = detectBrowserCapabilities();
  const chromePath = caps.channels?.chrome?.executablePath;
  if (!chromePath) {
    t.skip("Chrome channel is not installed on this machine.");
    return;
  }

  const tmpProfileDir = makeTempDir("mcp-cdp-chrome-fixture-");
  const dataDir = makeTempDir("mcp-cdp-data-");
  const debugPort = await getFreePort();

  const fixtureServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html>
<head><title>CDP Fixture Page</title></head>
<body>
  <h1>CDP Fixture</h1>
  <label for="note">Note</label>
  <input id="note" type="text" placeholder="Enter note" />
  <button id="save" onclick="document.getElementById('out').textContent = 'Saved: ' + document.getElementById('note').value">Save</button>
  <p id="out">Idle</p>
</body>
</html>`);
  });
  await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
  const fixturePort = fixtureServer.address().port;
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/`;

  const chromeProc = spawn(
    chromePath,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${tmpProfileDir}`,
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      fixtureUrl,
    ],
    { stdio: "ignore" },
  );

  const manager = new BrowserManager({
    config: {
      browser: {
        enabled: true,
        dataDir,
        cdpEndpoints: {
          "fixture-chrome": `http://127.0.0.1:${debugPort}`,
          "offline-endpoint": `http://127.0.0.1:${await getFreePort()}`,
        },
        cdpTimeoutMs: 5000,
      },
    },
  });

  try {
    const versionInfo = await waitForJsonVersion(debugPort, 15_000);
    assert.ok(versionInfo.Browser, "expected Chrome version metadata");

    // Verify failed CDP connect does not affect native ephemeral launch
    await assert.rejects(
      () => manager.dispatchLifecycle("connect", { endpointId: "offline-endpoint", timeoutMs: 1000 }),
      (err) => err.code === ERROR_CODES.BROWSER_OFFLINE || err.code === ERROR_CODES.TIMEOUT,
    );

    // Connect to the real external Chrome debugging fixture
    const connected = await manager.dispatchLifecycle("connect", { endpointId: "fixture-chrome" });
    assert.equal(connected.external, true);
    assert.equal(connected.ownership, "cdp");
    assert.ok(connected.tabs.length >= 1, "expected at least one pre-existing external tab");

    const extTab = connected.tabs.find((tab) => tab.url.startsWith(fixtureUrl)) ?? connected.tabs[0];
    assert.equal(extTab.external, true);
    assert.equal(extTab.ownership, "external");

    // Core read/write operations on the external tab
    const snap = await manager.withTab(extTab.tabId, {}, (ctx) => dispatchPageAction("snapshot", { tabId: extTab.tabId }, ctx));
    assert.ok(snap.text.includes("CDP Fixture"), "snapshot should contain fixture heading");

    await manager.withTab(extTab.tabId, {}, (ctx) =>
      dispatchPageAction("fill", { tabId: extTab.tabId, selector: { label: "Note" }, value: "Hello CDP" }, ctx),
    );
    await manager.withTab(extTab.tabId, {}, (ctx) =>
      dispatchPageAction("click", { tabId: extTab.tabId, selector: { role: "button", name: "Save" } }, ctx),
    );
    const extracted = await manager.withTab(extTab.tabId, {}, (ctx) =>
      dispatchPageAction("extract", { tabId: extTab.tabId, selector: { css: "#out" }, format: "text" }, ctx),
    );
    assert.equal(extracted.content.trim(), "Saved: Hello CDP");

    // close-tab must refuse closing pre-existing external tab
    await assert.rejects(
      () => manager.dispatchLifecycle("close-tab", { tabId: extTab.tabId }),
      (err) => err.code === ERROR_CODES.UNSUPPORTED,
    );

    // Open a CDP-owned tab and verify it is marked cdp-owned and can be closed
    const ownedTab = await manager.dispatchLifecycle("new-tab", { sessionId: connected.sessionId, url: fixtureUrl });
    assert.equal(ownedTab.external, false);
    assert.equal(ownedTab.ownership, "cdp-owned");
    const closedOwned = await manager.dispatchLifecycle("close-tab", { tabId: ownedTab.tabId });
    assert.equal(closedOwned.closed, true);

    // Disconnect CDP session; verify external Chrome process and original tab are still alive!
    const disconnectRes = await manager.dispatchLifecycle("close", { sessionId: connected.sessionId });
    assert.equal(disconnectRes.disconnected, true);
    assert.equal(disconnectRes.external, true);

    assert.equal(chromeProc.exitCode, null, "external Chrome process must stay alive after CDP disconnect");
    const listAfter = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json());
    assert.ok(
      listAfter.some((target) => target.type === "page" && String(target.url || "").startsWith(fixtureUrl)),
      "pre-existing external tab must remain open after CDP disconnect",
    );

    // Verify native Chrome channel launch still works after CDP disconnect
    const native = await manager.dispatchLifecycle("launch", { mode: "ephemeral", channel: "chrome", headless: true });
    assert.equal(native.session.external, false);
    assert.equal(native.session.ownership, "owned");
    await manager.dispatchLifecycle("close", { sessionId: native.sessionId });
  } finally {
    await manager.close({ drain: false }).catch(() => {});
    chromeProc.kill();
    await new Promise((resolve) => {
      if (chromeProc.exitCode !== null) return resolve();
      chromeProc.once("exit", resolve);
      setTimeout(resolve, 3000);
    });
    fixtureServer.close();
    fs.rmSync(tmpProfileDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
