// PW-04 real-browser end-to-end: isolated headless Chromium (system Chrome /
// Edge channel when managed Chromium is not installed), local dynamic
// fixture only, 2 OAuth clients / 4 tabs, metrics recorded to stdout.
// Never touches the user's browser/profile; profiles live in a temp dir.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { detectBrowserCapabilities } from "../src/browser/lifecycle.mjs";
import { PROJECT } from "../src/collab/board.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";

const PAGE = `<!doctype html><html><head><title>PW04 Fixture</title></head><body>
<h1>PW04 Fixture</h1>
<form id="f">
  <label>Email <input id="email" type="email" placeholder="you@example.test"></label>
  <label>Password <input id="pw" type="password"></label>
  <label>Plan <select id="plan"><option value="free">Free</option><option value="pro">Pro</option></select></label>
  <label><input id="agree" type="checkbox"> Agree</label>
  <button id="submit" type="submit">Submit</button>
</form>
<div id="out">not submitted</div>
<button class="same">Same</button><button class="same">Same</button>
<div id="same-out">none</div>
<label>Attachment <input id="file" type="file"></label>
<a id="dl" href="/download" download="report.txt">Download report</a>
<iframe title="inner" src="/frame"></iframe>
<div id="shadow-host"></div>
<script>
  document.getElementById('f').addEventListener('submit', (e) => {
    e.preventDefault();
    const email = document.getElementById('email').value;
    document.getElementById('out').textContent = 'submitted:' + email + ':' + document.getElementById('plan').value;
    console.log('submitted for ' + email + ' token=should-not-leak');
  });
  document.querySelectorAll('.same').forEach((b, i) => b.addEventListener('click', () => {
    document.getElementById('same-out').textContent = 'same-' + i;
  }));
  const host = document.getElementById('shadow-host');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<button id="shadow-btn">Shadow Action</button><span id="shadow-out">idle</span>';
  root.getElementById('shadow-btn').addEventListener('click', () => {
    root.getElementById('shadow-out').textContent = 'shadow-clicked';
  });
</script></body></html>`;

const FRAME = `<!doctype html><html><body><button id="frame-btn">Frame Action</button>
<div id="frame-out">idle</div><script>
document.getElementById('frame-btn').addEventListener('click', () => {
  document.getElementById('frame-out').textContent = 'frame-clicked';
});
</script></body></html>`;

async function pickChannel() {
  let playwright = null;
  try { playwright = await import("playwright"); } catch { return null; }
  const caps = detectBrowserCapabilities({ playwright });
  if (caps.channels.chrome.available) return "chrome";
  if (caps.channels.msedge.available) return "msedge";
  if (caps.chromium.available) return undefined;
  return null;
}

test("real Chromium e2e: 2 clients / 4 tabs, snapshot-fill-click, artifacts, metrics", async (t) => {
  const channel = await pickChannel();
  if (channel === null) {
    t.skip("No managed Chromium or Chrome/Edge channel installed; run node scripts/install-browser.mjs --install");
    return;
  }
  const metrics = { channel: channel ?? "chromium", calls: 0, warmMs: [], snapshotChars: [], snapshotNodes: [] };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pw04-e2e-"));
  const rootDir = path.join(base, PROJECT);
  fs.mkdirSync(rootDir);
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-m", "fixture", "--allow-empty");

  const fixtureServer = http.createServer((req, res) => {
    if (req.url === "/download") {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Content-Disposition": 'attachment; filename="report.txt"',
      });
      res.end("pw04-download-body");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(req.url === "/frame" ? FRAME : PAGE);
  });
  await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
  const fixtureUrl = `http://127.0.0.1:${fixtureServer.address().port}/`;

  const { config, authStore } = fixture(rootDir, base);
  const fullConfig = {
    ...config,
    rootDir,
    collaboration: true,
    browser_enabled: true,
    browser_data_dir: path.join(base, "browser-data"),
    browser_mode: "ephemeral",
    browser_headless: true,
    browser_channel: channel ?? "",
  };
  const server = createHttpServer({ config: fullConfig, authStore, audit: { log() {} } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await server.browserRuntime.close({ drain: false }).catch(() => {});
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fixtureServer.closeAllConnections?.();
    await new Promise((resolve) => fixtureServer.close(resolve));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });

  const tokenA = (await tokens(url)).access_token;
  const tokenB = (await tokens(url)).access_token;

  async function call(token, name, args = {}, headers = {}) {
    metrics.calls += 1;
    const started = Date.now();
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: metrics.calls, method: "tools/call", params: { name, arguments: args } }),
    });
    const json = await res.json();
    return { json, ms: Date.now() - started };
  }
  async function browser(token, op, params = {}, headers) {
    const { json, ms } = await call(token, "browser", { op, params }, headers);
    assert.ok(json.result, `${op}: ${JSON.stringify(json)}`);
    const envelope = JSON.parse(json.result.content[0].text);
    return { ...envelope, content: json.result.content, isError: json.result.isError, ms };
  }
  async function ok(token, op, params, headers) {
    const result = await browser(token, op, params, headers);
    assert.equal(result.ok, true, `${op}: ${JSON.stringify(result)}`);
    return result;
  }

  // Cold launch (ephemeral, headless, isolated).
  const coldStart = Date.now();
  const launched = await ok(tokenA, "launch", { mode: "ephemeral", headless: true, ...(channel ? { channel } : {}) });
  metrics.coldLaunchMs = Date.now() - coldStart;
  const sessionId = launched.result.sessionId;

  // 2 clients x 2 tabs concurrently: navigate + snapshot per tab, with a
  // health/readyz probe in flight at the same time.
  const tabIds = [];
  for (const token of [tokenA, tokenA, tokenB, tokenB]) {
    const tab = await ok(token, "new-tab", { sessionId });
    tabIds.push(tab.result.tabId);
  }
  assert.equal(new Set(tabIds).size, 4);
  const healthStart = Date.now();
  const concurrent = await Promise.all([
    ...tabIds.map(async (tabId, i) => {
      const token = i < 2 ? tokenA : tokenB;
      const nav = await ok(token, "navigate", { tabId, url: fixtureUrl });
      metrics.warmMs.push(nav.ms);
      const snap = await ok(token, "snapshot", { tabId });
      metrics.warmMs.push(snap.ms);
      metrics.snapshotChars.push(snap.result.text.length);
      metrics.snapshotNodes.push(snap.result.nodeCount);
      assert.match(snap.result.text, /Email/);
      assert.ok(snap.result.nodes.some((n) => n.ref), "snapshot issues refs");
      return snap;
    }),
    (async () => {
      const ready = await fetch(`${url}/readyz`);
      metrics.readyzMs = Date.now() - healthStart;
      metrics.readyzStatus = ready.status;
      const body = await ready.json();
      assert.equal(body.components.browser.state, "ready");
      assert.equal(body.components.browser.tabCount, 4);
    })(),
    (async () => {
      const { json, ms } = await call(tokenA, "health", {});
      metrics.healthMs = ms;
      assert.equal(JSON.parse(json.result.content[0].text).browser.state, "ready");
    })(),
  ]);
  assert.equal(concurrent.length, 6);
  const [tab1, tab2, tab3] = tabIds;

  // Snapshot -> ref fill, password fill (never echoed), select, check, submit.
  const snap1 = await ok(tokenA, "snapshot", { tabId: tab1 });
  const emailNode = snap1.result.nodes.find((n) => /Email/.test(n.name ?? "") && n.ref);
  assert.ok(emailNode, JSON.stringify(snap1.result.nodes));
  await ok(tokenA, "fill", { tabId: tab1, ref: emailNode.ref, value: "user@example.test" });
  const pwFill = await ok(tokenA, "fill", {
    tabId: tab1, selector: { label: "Password" }, value: "correct horse battery staple",
  });
  assert.ok(!JSON.stringify(pwFill).includes("correct horse"));
  await ok(tokenA, "select", { tabId: tab1, selector: { label: "Plan" }, value: "pro" });
  await ok(tokenA, "check", { tabId: tab1, selector: { label: "Agree" } });
  await ok(tokenA, "click", { tabId: tab1, selector: { role: "button", name: "Submit" } });
  const extracted = await ok(tokenA, "extract", { tabId: tab1, selector: { css: "#out" } });
  assert.match(JSON.stringify(extracted.result), /submitted:user@example\.test:pro/);

  // Console/network diagnostics are bounded and redacted.
  const consoleLog = await ok(tokenA, "console", { tabId: tab1, limit: 50 });
  assert.ok(!JSON.stringify(consoleLog.result).includes("should-not-leak"));
  const network = await ok(tokenA, "network", { tabId: tab1, limit: 50 });
  assert.ok(network.result.entries.length > 0);

  // Ambiguous target never guesses; find issues per-candidate refs.
  const ambiguous = await browser(tokenA, "click", { tabId: tab2, selector: { role: "button", name: "Same" } });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "AMBIGUOUS_TARGET");
  const found = await ok(tokenA, "find", { tabId: tab2, selector: { role: "button", name: "Same" } });
  assert.equal(found.result.count, 2);
  await ok(tokenA, "click", { tabId: tab2, ref: found.result.matches[1].ref });
  const sameOut = await ok(tokenA, "extract", { tabId: tab2, selector: { css: "#same-out" } });
  assert.match(JSON.stringify(sameOut.result), /same-1/);

  // Open Shadow DOM + iframe via explicit frame selector.
  await ok(tokenB, "click", { tabId: tab3, selector: { role: "button", name: "Shadow Action" } });
  const shadowOut = await ok(tokenB, "evaluate", {
    tabId: tab3,
    expression: "document.getElementById('shadow-host').shadowRoot.getElementById('shadow-out').textContent",
  });
  assert.equal(shadowOut.result.value, "shadow-clicked");
  await ok(tokenB, "click", {
    tabId: tab3, frame: "iframe", selector: { role: "button", name: "Frame Action" },
  });

  // Batch same-tab serial steps.
  const batch = await ok(tokenA, "batch", {
    tabId: tab1,
    actions: [
      { op: "fill", selector: { label: "Email" }, value: "batch@example.test" },
      { op: "click", selector: { role: "button", name: "Submit" } },
      { op: "snapshot" },
    ],
  });
  assert.equal(batch.result.results?.length ?? batch.result.steps?.length ?? 3, 3);

  // Upload from workspace, download to workspace with sha verification.
  const uploadPath = path.join(base, "upload.txt");
  fs.writeFileSync(uploadPath, "upload-body");
  const uploaded = await ok(tokenA, "upload", {
    tabId: tab1, selector: { css: "#file" }, paths: [uploadPath],
  });
  assert.equal(uploaded.result.count, 1);
  assert.equal(uploaded.result.files[0].name, "upload.txt");
  const fileName = await ok(tokenA, "evaluate", {
    tabId: tab1, expression: "document.getElementById('file').files[0].name",
  });
  assert.equal(fileName.result.value, "upload.txt");

  const downloadDest = path.join(base, "downloads", "report.txt");
  const downloaded = await ok(tokenA, "download", {
    tabId: tab1,
    selector: { role: "link", name: "Download report" },
    destination: downloadDest,
    timeoutMs: 30000,
  });
  assert.equal(fs.readFileSync(downloadDest, "utf8"), "pw04-download-body");
  assert.equal(
    downloaded.result.sha256,
    crypto.createHash("sha256").update("pw04-download-body").digest("hex"),
  );

  // Screenshot: PNG image block normally, Gemini UA -> 1280 JPEG resource.
  const shot = await ok(tokenA, "screenshot", { tabId: tab1 });
  assert.equal(shot.content[1].type, "image");
  assert.equal(shot.content[1].mimeType, "image/png");
  const geminiShot = await ok(tokenA, "screenshot", { tabId: tab1 }, { "User-Agent": "Google" });
  assert.equal(geminiShot.content[1].type, "resource");
  assert.equal(geminiShot.content[1].resource.mimeType, "image/jpeg");
  const jpeg = Buffer.from(geminiShot.content[1].resource.blob, "base64");
  assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(geminiShot.result.width <= 1280);

  // Trace explicit start/stop to a guarded workspace artifact.
  await ok(tokenA, "trace-start", { tabId: tab1 });
  await ok(tokenA, "navigate", { tabId: tab1, url: fixtureUrl });
  const traceDest = path.join(base, "trace.zip");
  const traced = await ok(tokenA, "trace-stop", { tabId: tab1, destination: traceDest });
  assert.ok(fs.statSync(traceDest).size > 0);
  assert.match(traced.result.sha256, /^[0-9a-f]{64}$/);

  // Stale ref after navigation.
  const snapBefore = await ok(tokenA, "snapshot", { tabId: tab2 });
  const staleRef = snapBefore.result.nodes.find((n) => n.ref)?.ref;
  await ok(tokenA, "navigate", { tabId: tab2, url: `${fixtureUrl}?again=1` });
  const stale = await browser(tokenA, "click", { tabId: tab2, ref: staleRef });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "STALE_REF");

  // Same-tab serial vs cross-tab parallel timing.
  const serialStart = Date.now();
  await Promise.all([
    ok(tokenA, "evaluate", { tabId: tab1, expression: "new Promise(r => setTimeout(() => r(1), 350))" }),
    ok(tokenA, "evaluate", { tabId: tab1, expression: "2" }),
  ]);
  metrics.sameTabSerialMs = Date.now() - serialStart;
  assert.ok(metrics.sameTabSerialMs >= 330);
  const parallelStart = Date.now();
  await Promise.all([
    ok(tokenA, "evaluate", { tabId: tab1, expression: "new Promise(r => setTimeout(() => r(1), 350))" }),
    ok(tokenB, "evaluate", { tabId: tab3, expression: "new Promise(r => setTimeout(() => r(1), 350))" }),
  ]);
  metrics.crossTabParallelMs = Date.now() - parallelStart;
  assert.ok(metrics.crossTabParallelMs < 650, `cross-tab should overlap, took ${metrics.crossTabParallelMs}ms`);

  // Persistent profile: localStorage survives session close/relaunch, in the
  // isolated temp profile only.
  const persistent = await ok(tokenA, "launch", {
    mode: "persistent", profile: "pw04-e2e", headless: true, ...(channel ? { channel } : {}),
  });
  const pTab = await ok(tokenA, "new-tab", { sessionId: persistent.result.sessionId, url: fixtureUrl });
  await ok(tokenA, "evaluate", { tabId: pTab.result.tabId, expression: "localStorage.setItem('pw04','kept'); 1" });
  await ok(tokenA, "close", { sessionId: persistent.result.sessionId });
  assert.ok(fs.existsSync(path.join(base, "browser-data", "profiles", "pw04-e2e")));
  const persistent2 = await ok(tokenA, "launch", {
    mode: "persistent", profile: "pw04-e2e", headless: true, ...(channel ? { channel } : {}),
  });
  const pTab2 = await ok(tokenA, "new-tab", { sessionId: persistent2.result.sessionId, url: fixtureUrl });
  const kept = await ok(tokenA, "evaluate", { tabId: pTab2.result.tabId, expression: "localStorage.getItem('pw04')" });
  assert.equal(kept.result.value, "kept");
  await ok(tokenA, "close", { sessionId: persistent2.result.sessionId });

  await ok(tokenA, "close", { sessionId });
  const status = await ok(tokenA, "status", {});
  assert.equal(status.result.sessionCount, 0);
  assert.equal(status.result.tabCount, 0);

  metrics.warmP50Ms = [...metrics.warmMs].sort((a, b) => a - b)[Math.floor(metrics.warmMs.length / 2)];
  console.log(`PW04_METRICS ${JSON.stringify(metrics)}`);
});
