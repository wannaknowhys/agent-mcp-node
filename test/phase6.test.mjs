// Phase 6 deep audit hardening regression suite.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { loadConfig } from "../src/config.mjs";
import { redactInlineSecrets, sanitizeToolArgsForAudit } from "../src/audit.mjs";
import { verifyPkceS256 } from "../src/auth/crypto.mjs";
import { AuthStore } from "../src/auth/store.mjs";
import { isPrivateIp, decompressBody, isBlockedPort, assertHtmlParseSize, runHtmlWorker } from "../src/tools/web.mjs";
import { Workspace, makeUnifiedDiff } from "../src/tools/workspace.mjs";
import { editTool, writeTool } from "../src/tools/files.mjs";
import { applyPatch } from "../src/tools/patch.mjs";
import { globTool } from "../src/tools/search.mjs";
import { TransferStore } from "../src/tools/transfer.mjs";
import { ControllerManager } from "../src/tools/computer.mjs";
import { runInitConfig } from "../scripts/init-config.mjs";

const LOOPBACK = ["127", "0", "0", "1"].join(".");

function makeTempDir(prefix = "agent-mcp-p6-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("isPrivateIp blocks legacy IPv4-compatible, 6to4 private, and Teredo addresses", () => {
  assert.equal(isPrivateIp(`::${LOOPBACK}`), true);
  assert.equal(isPrivateIp("2002:7f00:1::"), true);
  assert.equal(isPrivateIp("2002:0a00:0001::"), true);
  assert.equal(isPrivateIp("2002:c0a8:0101::1"), true);
  assert.equal(isPrivateIp("2001:0::1"), true);
  // Public 6to4 (1.1.1.1 -> 0101:0101) remains allowed
  assert.equal(isPrivateIp("2002:0101:0101::1"), false);
});

test("decompressBody rejects decompression bombs exceeding maxOutputLength", () => {
  const big = Buffer.alloc(256 * 1024, 0x41);
  const gz = zlib.gzipSync(big);
  assert.throws(
    () => decompressBody(gz, "gzip", 32 * 1024),
    /Decompressed response exceeds/,
  );
  const ok = decompressBody(gz, "gzip", 512 * 1024);
  assert.equal(ok.length, big.length);
});

test("sanitizeToolArgsForAudit summarizes file write/edit/patch bodies and redacts shell secrets", () => {
  const writeSan = sanitizeToolArgsForAudit("write", { path: "a.txt", content: "SUPER_SECRET_BODY" });
  assert.match(writeSan.content, /^\[redacted text: \d+ bytes, sha256=[0-9a-f]{12}\]$/);
  assert.equal(writeSan.content.includes("SUPER_SECRET_BODY"), false);

  const editSan = sanitizeToolArgsForAudit("edit", { path: "a.txt", oldString: "old", newString: "secret123" });
  assert.match(editSan.oldString, /^\[redacted text:/);
  assert.match(editSan.newString, /^\[redacted text:/);

  const patchSan = sanitizeToolArgsForAudit("patch", { patchText: "*** Begin Patch\n+TOKEN=abc\n*** End Patch" });
  assert.match(patchSan.patchText, /^\[redacted text:/);

  const shellSan = sanitizeToolArgsForAudit("shell", {
    command: "curl -H 'Authorization: Bearer my-super-secret-token-12345' -d 'password=mysecretpass' https://example.com",
  });
  assert.equal(shellSan.command.includes("my-super-secret-token-12345"), false);
  assert.equal(shellSan.command.includes("mysecretpass"), false);
  assert.ok(shellSan.command.includes("Bearer [redacted]"));
  assert.ok(shellSan.command.includes("password=[redacted]"));
});

test("Workspace.isWithin allows '..foo' filenames and makeUnifiedDiff bounds large disjoint diffs", () => {
  const workDir = makeTempDir("agent-mcp-p6-ws-");
  try {
    const ws = new Workspace(workDir, false);
    const dotDotFile = path.join(workDir, "..foo");
    assert.equal(ws.isWithin(dotDotFile), true);
    assert.equal(ws.isWithin(path.join(workDir, "..", "outside")), false);

    // 4000 completely different lines should complete quickly without OOM via fallback.
    const a = Array.from({ length: 4000 }, (_, i) => `old_line_${i}`).join("\n");
    const b = Array.from({ length: 4000 }, (_, i) => `new_line_${i}`).join("\n");
    const diff = makeUnifiedDiff(a, b, "a/big", "b/big");
    assert.ok(diff.includes("--- a/big"));
    assert.ok(diff.includes("+++ b/big"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("editTool and applyPatch reject non-UTF-8 (GBK/latin1) files to prevent corruption", () => {
  const workDir = makeTempDir("agent-mcp-p6-enc-");
  try {
    // GBK bytes for "你好" (invalid UTF-8 sequence)
    const gbkBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]);
    fs.writeFileSync(path.join(workDir, "gbk.txt"), gbkBytes);
    const ws = new Workspace(workDir, false);

    assert.throws(
      () => editTool(ws, { max_read_bytes: 1024 * 1024 }, { path: "gbk.txt", oldString: "a", newString: "b" }),
      /Refusing to edit non-UTF-8 file/,
    );
    assert.throws(
      () =>
        applyPatch(
          ws,
          { max_read_bytes: 1024 * 1024 },
          "*** Begin Patch\n*** Update File: gbk.txt\n@@\n-a\n+b\n*** End Patch",
        ),
      /Refusing to patch non-UTF-8 file/,
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("applyPatch rejects duplicate target paths within the same patch", () => {
  const workDir = makeTempDir("agent-mcp-p6-dup-");
  try {
    fs.writeFileSync(path.join(workDir, "a.txt"), "one\ntwo\n", "utf8");
    const ws = new Workspace(workDir, false);
    assert.throws(
      () =>
        applyPatch(
          ws,
          { max_read_bytes: 1024 * 1024 },
          [
            "*** Begin Patch",
            "*** Update File: a.txt",
            "@@",
            "-one",
            "+ONE",
            "*** Update File: a.txt",
            "@@",
            "-two",
            "+TWO",
            "*** End Patch",
          ].join("\n"),
        ),
      /Duplicate path in patch/,
    );
    // Original file remains untouched.
    assert.equal(fs.readFileSync(path.join(workDir, "a.txt"), "utf8"), "one\ntwo\n");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("TransferStore prunes orphan .transfer-* staging directories on startup", () => {
  const workDir = makeTempDir("agent-mcp-p6-tr-ws-");
  const stagingRoot = makeTempDir("agent-mcp-p6-tr-st-");
  try {
    const orphan = path.join(stagingRoot, ".transfer-orphan-deadbeef");
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, "part.bin"), "leftover");

    const ws = new Workspace(workDir, false);
    const store = new TransferStore(ws, stagingRoot);
    store.close();
    assert.equal(fs.existsSync(orphan), false);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
});

test("verifyPkceS256 rejects non-RFC-7636 characters and AuthStore caps pendingCsrf", async () => {
  const nonAscii = "é".repeat(45);
  const challenge = crypto.createHash("sha256").update(nonAscii, "ascii").digest("base64url");
  assert.equal(verifyPkceS256(nonAscii, challenge), false);

  const rootDir = makeTempDir("agent-mcp-p6-oauth-");
  try {
    await runInitConfig([
      "--root-dir",
      rootDir,
      "--non-interactive",
      "--port",
      "8766",
      "--password",
      "Phase6-Admin-Pass!",
      "--client-name",
      "Test",
      "--redirect-uri",
      "https://example.test/cb",
    ]);
    const cfg = loadConfig({ rootDir, argv: [], env: {} });
    const store = new AuthStore({
      authFile: cfg.authFile,
      oauthClientsFile: cfg.oauthClientsFile,
      oauthTokensFile: cfg.oauthTokensFile,
    });
    for (let i = 0; i < 300; i += 1) {
      store.createPendingAuthorization({ clientId: "c", redirectUri: "https://example.test/cb" });
    }
    assert.ok(store.pendingCsrf.size <= 256);

    // GET /authorize rate limit triggers after 30 hits in 60s.
    const now = Date.now();
    for (let i = 0; i < 30; i += 1) {
      assert.equal(store.checkAuthorizeGetLimit("203.0.113.10", now).allowed, true);
    }
    assert.equal(store.checkAuthorizeGetLimit("203.0.113.10", now).allowed, false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("loadConfig rejects invalid numeric fields instead of silently producing NaN", () => {
  const rootDir = makeTempDir("agent-mcp-p6-cfg-");
  try {
    fs.mkdirSync(path.join(rootDir, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "config", "server.json"),
      JSON.stringify({ max_read_bytes: "oops" }),
      "utf8",
    );
    assert.throws(() => loadConfig({ rootDir, argv: [], env: {} }), /Invalid max_read_bytes/);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("ControllerManager handles spawn failure without crashing the process", async () => {
  if (process.platform !== "win32") return;
  const dir = makeTempDir("agent-mcp-p6-ctrl-");
  const badExe = path.join(dir, "not-a-valid-exe.exe");
  try {
    fs.writeFileSync(badExe, "not-an-exe");
    const mgr = new ControllerManager(badExe, { host: LOOPBACK, port: 31999 });
    await assert.rejects(() => mgr.ensure(), /could not start controller|did not answer|exited/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OAuth reserveLoginSlot prevents parallel scrypt bypass and checkTokenRateLimit throttles /token", async () => {
  const rootDir = makeTempDir("agent-mcp-p6-slot-");
  try {
    await runInitConfig([
      "--root-dir",
      rootDir,
      "--non-interactive",
      "--port",
      "8766",
      "--password",
      "Phase6-Admin-Pass!",
      "--client-name",
      "Test",
      "--redirect-uri",
      "https://example.test/cb",
    ]);
    const cfg = loadConfig({ rootDir, argv: [], env: {} });
    const store = new AuthStore({
      authFile: cfg.authFile,
      oauthClientsFile: cfg.oauthClientsFile,
      oauthTokensFile: cfg.oauthTokensFile,
    });

    const ip = "203.0.113.55";
    const s1 = store.reserveLoginSlot(ip);
    assert.equal(s1.allowed, true);
    // Concurrent second login from same IP is rejected immediately before scrypt.
    const s2 = store.reserveLoginSlot(ip);
    assert.equal(s2.allowed, false);
    s1.release(true);
    // After release, another slot is allowed until 5 failures accumulate.
    const s3 = store.reserveLoginSlot(ip);
    assert.equal(s3.allowed, true);
    s3.release(false);

    // /token per-IP rate limit triggers after 30 hits in 60s.
    const now = Date.now();
    for (let i = 0; i < 30; i += 1) {
      assert.equal(store.checkTokenRateLimit(ip, now).allowed, true);
    }
    assert.equal(store.checkTokenRateLimit(ip, now).allowed, false);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("webfetch blocks restricted non-HTTP ports and oversized HTML parser inputs", () => {
  assert.equal(isBlockedPort(22), true);
  assert.equal(isBlockedPort(25), true);
  assert.equal(isBlockedPort(3306), true);
  assert.equal(isBlockedPort(6379), true);
  assert.equal(isBlockedPort(27017), true);
  assert.equal(isBlockedPort(80), false);
  assert.equal(isBlockedPort(443), false);
  assert.equal(isBlockedPort(8080), false);

  assert.throws(
    () => assertHtmlParseSize("<div>" + "a".repeat(2048) + "</div>", 1024),
    /exceeds parser safety limit/,
  );
  assert.doesNotThrow(() => assertHtmlParseSize("<p>ok</p>", 1024));
});

test("globTool stops cleanly when maxEntries scan cap is reached", () => {
  const workDir = makeTempDir("agent-mcp-p6-globcap-");
  try {
    for (let i = 0; i < 12; i += 1) {
      fs.writeFileSync(path.join(workDir, `file_${i}.txt`), "x");
    }
    const ws = new Workspace(workDir, false);
    const res = globTool(ws, { pattern: "*.txt" }, { maxEntries: 5 });
    const text = res.content[0].text;
    assert.match(text, /scan stopped after 5 entries/);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("writeTool rejects overwriting non-UTF-8 (GBK/latin1) files without corrupting them", () => {
  const workDir = makeTempDir("agent-mcp-p6-write-enc-");
  try {
    const gbkPath = path.join(workDir, "gbk.txt");
    const gbkBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]);
    fs.writeFileSync(gbkPath, gbkBytes);
    const ws = new Workspace(workDir, false);

    assert.throws(
      () => writeTool(ws, { max_read_bytes: 1024 * 1024 }, { path: "gbk.txt", content: "你好\n" }),
      /Refusing to overwrite non-UTF-8 file/,
    );
    assert.equal(fs.readFileSync(gbkPath).equals(gbkBytes), true);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("audit redaction covers webfetch URL secrets, punctuated Bearer tokens, and error messages", () => {
  const wf = sanitizeToolArgsForAudit("webfetch", {
    url: "https://alice:topsecret@x.test/path?token=supersecretvalue123&page=2",
  });
  assert.equal(wf.url.includes("supersecretvalue123"), false);
  assert.equal(wf.url.includes("topsecret"), false);
  assert.ok(wf.url.includes("page=2"));

  const sh = sanitizeToolArgsForAudit("shell", {
    command: "curl -H 'Authorization: Bearer abcdefgh!TRAILINGSECRET' https://example.com",
  });
  assert.equal(sh.command.includes("TRAILINGSECRET"), false);
  assert.ok(sh.command.includes("Bearer [redacted]"));

  const errMsg = redactInlineSecrets("HTTP 403 fetching https://x.test/api?api_key=leakme9999&ok=1");
  assert.equal(errMsg.includes("leakme9999"), false);
  assert.ok(errMsg.includes("api_key=[redacted]"));
  assert.ok(errMsg.includes("ok=1"));
});

test("AuthStore caps authorizeGetHits and tokenHits map size under multi-IP flood", async () => {
  const rootDir = makeTempDir("agent-mcp-p6-mapcap-");
  try {
    await runInitConfig([
      "--root-dir",
      rootDir,
      "--non-interactive",
      "--port",
      "8766",
      "--password",
      "Phase6-Admin-Pass!",
      "--client-name",
      "Test",
      "--redirect-uri",
      "https://example.test/cb",
    ]);
    const cfg = loadConfig({ rootDir, argv: [], env: {} });
    const store = new AuthStore({
      authFile: cfg.authFile,
      oauthClientsFile: cfg.oauthClientsFile,
      oauthTokensFile: cfg.oauthTokensFile,
    });
    const now = Date.now();
    for (let i = 0; i < 1200; i += 1) {
      const ip = `198.51.${Math.floor(i / 256)}.${i % 256}`;
      store.checkAuthorizeGetLimit(ip, now);
      store.checkTokenRateLimit(ip, now);
    }
    assert.ok(store.authorizeGetHits.size <= 1024);
    assert.ok(store.tokenHits.size <= 1024);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("runHtmlWorker isolates HTML extraction and terminates hung worker on timeout", async () => {
  const ok = await runHtmlWorker(
    { mode: "markdown", html: "<article><h1>Hello</h1><p>World</p></article>", url: "https://example.test" },
    10_000,
  );
  assert.equal(ok.ok, true);
  assert.ok(ok.bodyMd.includes("World"));

  // Deeply nested HTML to exercise worker isolation + hard timeout guard.
  const nested = "<div>".repeat(25000) + "x" + "</div>".repeat(25000);
  const start = Date.now();
  try {
    const res = await runHtmlWorker({ mode: "text", html: nested }, 250);
    assert.equal(res.ok, true);
  } catch (err) {
    assert.match(err.message, /timed out|worker/i);
  }
  assert.ok(Date.now() - start < 5000);
});
