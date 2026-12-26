import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ERROR_CODES,
  assertBrowserAvailable,
  createRecoveryMetadataStore,
  detectBrowserCapabilities,
  normalizeLaunchOptions,
  resolveBrowserConfig,
  sanitizeProfileName,
  sanitizeUrl,
} from "../src/browser/lifecycle.mjs";
import { BrowserSession } from "../src/browser/session.mjs";
import { TabRegistry } from "../src/browser/tab-registry.mjs";

test("sanitizeProfileName accepts valid slugs and rejects traversal", () => {
  assert.equal(sanitizeProfileName("work-profile_1.0"), "work-profile_1.0");
  assert.throws(() => sanitizeProfileName("../escape"), { code: ERROR_CODES.INVALID_ARGUMENT });
  assert.throws(() => sanitizeProfileName("a/b"), { code: ERROR_CODES.INVALID_ARGUMENT });
  assert.throws(() => sanitizeProfileName(".."), { code: ERROR_CODES.INVALID_ARGUMENT });
});

test("sanitizeUrl strips embedded credentials and redacts sensitive query keys", () => {
  const cleaned = sanitizeUrl("https://user:pass@example.test/cb?token=secret123&page=2&api_key=abc#frag");
  assert.ok(!cleaned.includes("user:pass"));
  assert.ok(!cleaned.includes("secret123"));
  assert.ok(!cleaned.includes("abc"));
  assert.ok(cleaned.includes("page=2"));
  assert.ok(cleaned.includes("REDACTED"));
});

test("normalizeLaunchOptions enforces mode/channel and isolates persistent profile dirs", () => {
  const cfg = resolveBrowserConfig({ work_dir: os.tmpdir() });
  const p1 = normalizeLaunchOptions({ mode: "persistent", profile: "alpha", headless: true }, cfg);
  const p2 = normalizeLaunchOptions({ mode: "persistent", profile: "beta", headless: true }, cfg);
  const e1 = normalizeLaunchOptions({ mode: "ephemeral", channel: "chrome", headless: true }, cfg);

  assert.equal(p1.mode, "persistent");
  assert.notEqual(p1.profileDir, p2.profileDir);
  assert.notEqual(p1.compatKey, p2.compatKey);
  assert.equal(e1.profileDir, null);
  assert.equal(e1.channel, "chrome");

  assert.throws(() => normalizeLaunchOptions({ mode: "unknown" }, cfg), { code: ERROR_CODES.INVALID_ARGUMENT });
  assert.throws(() => normalizeLaunchOptions({ channel: "safari" }, cfg), { code: ERROR_CODES.INVALID_ARGUMENT });
});

test("detectBrowserCapabilities and assertBrowserAvailable never download silently", () => {
  const fakeFs = { existsSync: (p) => p.includes("chrome.exe") };
  const fakePw = { chromium: { executablePath: () => "/missing/chromium" } };
  const caps = detectBrowserCapabilities({ playwright: fakePw, fs: fakeFs, platform: "win32", env: {} });

  assert.equal(caps.chromium.available, false);
  assert.equal(caps.channels.chrome.available, true);
  assert.equal(caps.channels.msedge.available, false);

  assert.doesNotThrow(() => assertBrowserAvailable({ channel: "chrome", capabilities: caps }));
  assert.throws(
    () => assertBrowserAvailable({ channel: undefined, capabilities: caps }),
    (err) => err.code === ERROR_CODES.BROWSER_OFFLINE && err.message.includes("install-browser"),
  );
  assert.throws(
    () => assertBrowserAvailable({ channel: "msedge", capabilities: caps }),
    (err) => err.code === ERROR_CODES.BROWSER_OFFLINE && err.message.includes("msedge"),
  );
});

test("TabRegistry serializes same-tab operations, runs distinct tabs in parallel, and notifies generation bumps", async () => {
  const registry = new TabRegistry();
  const t1 = registry.register({ sessionId: "sess-1", page: { id: 1 } });
  const t2 = registry.register({ sessionId: "sess-1", page: { id: 2 } });

  const order = [];
  const p1 = registry.enqueue(t1.tabId, undefined, async () => {
    order.push("t1-start-1");
    await new Promise((r) => setTimeout(r, 40));
    order.push("t1-end-1");
  });
  const p2 = registry.enqueue(t1.tabId, undefined, async () => {
    order.push("t1-start-2");
    order.push("t1-end-2");
  });
  const p3 = registry.enqueue(t2.tabId, undefined, async () => {
    order.push("t2-start");
    await new Promise((r) => setTimeout(r, 10));
    order.push("t2-end");
  });

  await Promise.all([p1, p2, p3]);
  assert.ok(order.indexOf("t1-end-1") < order.indexOf("t1-start-2"));
  assert.ok(order.indexOf("t2-start") < order.indexOf("t1-end-1"));
  assert.equal(registry.inFlightTotal, 0);

  let bumped = 0;
  const off = registry.onGenerationBump(t1.tabId, ({ generation }) => {
    bumped = generation;
  });
  assert.equal(registry.bumpGeneration(t1.tabId, "nav"), 2);
  assert.equal(bumped, 2);
  off();
  assert.equal(registry.bumpGeneration(t1.tabId, "nav2"), 3);
  assert.equal(bumped, 2);

  // Aborted operation is rejected without blocking queue
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => registry.enqueue(t1.tabId, ac.signal, async () => "nope"), {
    code: ERROR_CODES.TIMEOUT,
  });
  assert.equal(registry.inFlightTotal, 0);
});

test("TabRegistry releases queue after exception and disposes diagnostics on remove", async () => {
  const registry = new TabRegistry();
  let disposed = 0;
  const t = registry.register({
    sessionId: "sess-1",
    page: {},
    diagnosticsDispose: () => {
      disposed += 1;
    },
  });

  await assert.rejects(
    () =>
      registry.enqueue(t.tabId, undefined, async () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  const after = await registry.enqueue(t.tabId, undefined, async () => "recovered");
  assert.equal(after, "recovered");
  assert.equal(registry.inFlightTotal, 0);

  registry.remove(t.tabId);
  assert.equal(disposed, 1);
  assert.throws(() => registry.require(t.tabId), { code: ERROR_CODES.TAB_NOT_FOUND });
});

test("BrowserSession close only closes owned context and browser idempotently", async () => {
  let ctxClosed = 0;
  let browserClosed = 0;
  const session = new BrowserSession({
    mode: "ephemeral",
    profile: "ephemeral",
    headless: true,
    compatKey: "k",
    browser: { close: async () => { browserClosed += 1; } },
    context: { close: async () => { ctxClosed += 1; } },
  });

  const r1 = await session.close();
  const r2 = await session.close();
  assert.equal(r1.ok, true);
  assert.equal(r2.alreadyClosed, true);
  assert.equal(ctxClosed, 1);
  assert.equal(browserClosed, 1);
});

test("createRecoveryMetadataStore sanitizes URLs, skips corrupt files, and flags crash recovery", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw01-meta-"));
  try {
    const store = createRecoveryMetadataStore({ sessionsDir: tmpDir });
    store.write({
      sessionId: "sess-active",
      mode: "persistent",
      profile: "default",
      headless: true,
      status: "ready",
      startedAt: new Date().toISOString(),
      tabs: [{ tabId: "tab-1", url: "https://example.test/?token=supersecret&ok=1", title: "Home", generation: 2 }],
    });
    fs.writeFileSync(path.join(tmpDir, "corrupt.json"), "{not-json", "utf8");

    const loaded = store.loadAll();
    assert.equal(loaded.skippedCorrupt, 1);
    assert.equal(loaded.records.length, 1);
    assert.equal(loaded.records[0].recoveredFromCrash, true);
    assert.ok(!loaded.records[0].tabs[0].url.includes("supersecret"));
    assert.ok(loaded.records[0].tabs[0].url.includes("ok=1"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
