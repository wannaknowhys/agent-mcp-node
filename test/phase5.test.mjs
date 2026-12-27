// Phase 5 hardening regression suite: IPv6 SSRF, non-ASCII transfer download,
// CORS origin restriction, CSP form-action, X-Forwarded-For rate-limit spoofing,
// glob IGNORED_DIRS skipping, and patch inter-section blank lines.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../src/config.mjs";
import { AuditLogger } from "../src/audit.mjs";
import { AuthStore } from "../src/auth/store.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { isPrivateIp } from "../src/tools/web.mjs";
import { Workspace } from "../src/tools/workspace.mjs";
import { globTool } from "../src/tools/search.mjs";
import { applyPatch } from "../src/tools/patch.mjs";
import { runInitConfig } from "../scripts/init-config.mjs";

const LOOPBACK = ["127", "0", "0", "1"].join(".");

function makeTempDir(prefix = "agent-mcp-p5-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("SSRF IPv6 classifier blocks non-canonical loopback, IPv4-mapped, NAT64, and site-local", () => {
  assert.equal(isPrivateIp("0::1"), true);
  assert.equal(isPrivateIp("0:0:0:0:0:0:0:1"), true);
  assert.equal(isPrivateIp("0:0:0:0:0:0:0:0"), true);
  assert.equal(isPrivateIp(`0:0:0:0:0:ffff:${LOOPBACK}`), true);
  assert.equal(isPrivateIp("::ffff:7f00:1"), true);
  assert.equal(isPrivateIp("::ffff:10.0.0.1"), true);
  assert.equal(isPrivateIp(`64:ff9b::${LOOPBACK}`), true);
  assert.equal(isPrivateIp("64:ff9b::192.168.1.1"), true);
  assert.equal(isPrivateIp("64:ff9b:1::1"), true);
  assert.equal(isPrivateIp("fec0::1"), true);
  assert.equal(isPrivateIp("fe80::1"), true);
  assert.equal(isPrivateIp("2001:db8::1"), true);
  // Public IPv6 and public IPv4-mapped/NAT64 remain allowed
  assert.equal(isPrivateIp("2606:4700:4700::1111"), false);
  assert.equal(isPrivateIp("::ffff:1.1.1.1"), false);
  assert.equal(isPrivateIp("64:ff9b::1.1.1.1"), false);
});

test("globTool skips IGNORED_DIRS like node_modules and dist", () => {
  const workDir = makeTempDir("agent-mcp-p5-glob-");
  try {
    fs.mkdirSync(path.join(workDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(workDir, "src", "app.mjs"), "export const a = 1;\n");
    fs.writeFileSync(path.join(workDir, "node_modules", "pkg", "dep.mjs"), "export const b = 2;\n");
    fs.writeFileSync(path.join(workDir, "dist", "bundle.mjs"), "export const c = 3;\n");

    const ws = new Workspace(workDir, false);
    const res = globTool(ws, { pattern: "**/*.mjs" });
    const text = res.content[0].text;
    assert.ok(text.includes("src/app.mjs"));
    assert.equal(text.includes("node_modules"), false);
    assert.equal(text.includes("dist/bundle.mjs"), false);

    const resAll = globTool(ws, { pattern: "**/*.mjs", includeIgnored: true });
    const textAll = resAll.content[0].text;
    assert.ok(textAll.includes("src/app.mjs"));
    assert.ok(textAll.includes("node_modules/pkg/dep.mjs"));
    assert.ok(textAll.includes("dist/bundle.mjs"));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("applyPatch ignores trailing blank lines between file sections", () => {
  const workDir = makeTempDir("agent-mcp-p5-patch-");
  try {
    fs.writeFileSync(path.join(workDir, "a.txt"), "one\ntwo\n", "utf8");
    const ws = new Workspace(workDir, false);
    const out = applyPatch(
      ws,
      { max_read_bytes: 1024 * 1024 },
      [
        "*** Begin Patch",
        "*** Update File: a.txt",
        "@@",
        " one",
        "-two",
        "+TWO",
        "",
        "*** Add File: b.txt",
        "+hello",
        "*** End Patch",
      ].join("\n"),
    );
    assert.match(out, /Applied patch to 2 path\(s\)/);
    assert.equal(fs.readFileSync(path.join(workDir, "a.txt"), "utf8"), "one\nTWO\n");
    assert.equal(fs.readFileSync(path.join(workDir, "b.txt"), "utf8"), "hello\n");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("HTTP hardening: CORS, CSP form-action, XFF spoofing protection, and non-ASCII transfer download", async () => {
  const rootDir = makeTempDir("agent-mcp-p5-srv-");
  const workDir = makeTempDir("agent-mcp-p5-ws-");
  const bearerToken = "phase5-bearer-token-abcdef123456";
  const tokenFile = path.join(rootDir, "token.txt");
  fs.writeFileSync(tokenFile, `${bearerToken}\n`, "utf8");

  const redirectUri = "https://gemini.google.com/oauth/callback";
  const initRes = await runInitConfig([
    "--root-dir",
    rootDir,
    "--non-interactive",
    "--port",
    "8766",
    "--public-url",
    "https://mcp.example.test",
    "--password",
    "Phase5-Admin-Pass!",
    "--import-bearer-file",
    tokenFile,
    "--client-name",
    "Gemini Web",
    "--redirect-uri",
    redirectUri,
  ]);

  const config = loadConfig({ rootDir, argv: ["--work-dir", workDir] });
  const authStore = new AuthStore({
    authFile: config.authFile,
    oauthClientsFile: config.oauthClientsFile,
    oauthTokensFile: config.oauthTokensFile,
  });
  const audit = new AuditLogger(config.audit_log_path);
  const server = createHttpServer({ config, authStore, audit });
  await new Promise((resolve) => server.listen(0, LOOPBACK, resolve));
  const { port } = server.address();
  const baseUrl = `http://${LOOPBACK}:${port}`;

  try {
    // 1. Default CORS blocks arbitrary https origins, allows registered OAuth client origin.
    const badOrigin = await fetch(`${baseUrl}/healthz`, {
      headers: { Origin: "https://evil.example.org" },
    });
    assert.equal(badOrigin.status, 403);

    const goodOrigin = await fetch(`${baseUrl}/healthz`, {
      headers: { Origin: "https://gemini.google.com" },
    });
    assert.equal(goodOrigin.status, 200);
    assert.equal(goodOrigin.headers.get("access-control-allow-origin"), "https://gemini.google.com");

    // 2. GET /authorize sets CSP form-action including validated redirectHost.
    const challenge = crypto.createHash("sha256").update("v".repeat(48)).digest("base64url");
    const authzUrl = new URL(`${baseUrl}/authorize`);
    authzUrl.searchParams.set("response_type", "code");
    authzUrl.searchParams.set("client_id", initRes.createdClient.client_id);
    authzUrl.searchParams.set("redirect_uri", redirectUri);
    authzUrl.searchParams.set("code_challenge", challenge);
    authzUrl.searchParams.set("code_challenge_method", "S256");

    const formRes = await fetch(authzUrl);
    assert.equal(formRes.status, 200);
    const csp = formRes.headers.get("content-security-policy") || "";
    assert.ok(csp.includes("form-action 'self' https://gemini.google.com"), `Unexpected CSP: ${csp}`);

    // 3. Spoofed X-Forwarded-For does not bypass per-IP rate limiting when trusted_proxies is empty.
    for (let i = 0; i < 5; i += 1) {
      const f = await fetch(authzUrl);
      const csrf = (await f.text()).match(/name="csrf_token"\s+value="([^"]+)"/)[1];
      const bad = await fetch(`${baseUrl}/authorize`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Forwarded-For": `203.0.113.${i + 1}`,
        },
        body: new URLSearchParams({ csrf_token: csrf, password: "wrong" }),
      });
      assert.equal(bad.status, 401);
    }
    const f6 = await fetch(authzUrl);
    const csrf6 = (await f6.text()).match(/name="csrf_token"\s+value="([^"]+)"/)[1];
    const limited = await fetch(`${baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Forwarded-For": "198.51.100.99",
      },
      body: new URLSearchParams({ csrf_token: csrf6, password: "Phase5-Admin-Pass!" }),
    });
    assert.equal(limited.status, 429);

    // 4. Non-ASCII filename download succeeds with RFC 5987 Content-Disposition.
    const cnName = "测试文件-中文.bin";
    const data = Buffer.from("hello-unicode-transfer");
    fs.writeFileSync(path.join(workDir, cnName), data);

    const issueRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "transfer_issue", arguments: { op: "download", files: [{ path: cnName }] } },
      }),
    });
    assert.equal(issueRes.status, 200);
    const grant = JSON.parse((await issueRes.json()).result.content[0].text);

    const dlRes = await fetch(`${baseUrl}${grant.files[0].url}`, {
      headers: { Authorization: `Bearer ${grant.bearer}` },
    });
    assert.equal(dlRes.status, 200);
    const cd = dlRes.headers.get("content-disposition") || "";
    assert.ok(cd.includes("filename*=UTF-8''"), `Expected RFC 5987 header, got: ${cd}`);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(dlBuf.equals(data), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("loadConfig auto-discovers local computer-use/controller.exe on Windows when unset", () => {
  if (process.platform !== "win32") return;
  const rootDir = makeTempDir("agent-mcp-p5-ctrl-");
  try {
    const emptyCfg = loadConfig({ rootDir, argv: [], env: {} });
    assert.equal(emptyCfg.computer_controller, "");

    const ctrlDir = path.join(rootDir, "computer-use");
    fs.mkdirSync(ctrlDir, { recursive: true });
    const ctrlExe = path.join(ctrlDir, "controller.exe");
    fs.writeFileSync(ctrlExe, Buffer.from("MZ"));

    const autoCfg = loadConfig({ rootDir, argv: [], env: {} });
    assert.equal(autoCfg.computer_controller, ctrlExe);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("AuditLogger rotates by UTC date, by size with sequence suffix, and prunes old archives", () => {
  const dir = makeTempDir("agent-mcp-p5-audit-");
  const logPath = path.join(dir, "audit.jsonl");
  try {
    let fakeNow = new Date("2026-12-24T23:59:50.000Z");
    const logger = new AuditLogger(logPath, {
      maxBytes: 180,
      rotateDaily: true,
      maxFiles: 3,
      now: () => fakeNow,
    });

    // Day 1: single entry stays in active audit.jsonl.
    logger.log({ event: "day1_a", note: "first" });
    assert.equal(fs.readdirSync(dir).sort().join(","), "audit.jsonl");

    // Day 2: UTC date rollover archives day 1 into audit.2026-12-24.jsonl.
    fakeNow = new Date("2026-12-25T00:00:05.000Z");
    logger.log({ event: "day2_a", payload: "a".repeat(90) });
    assert.ok(fs.existsSync(path.join(dir, "audit.2026-12-24.jsonl")));

    // Same day size overflow creates audit.2026-12-25.jsonl, then .1, .2, .3 and prunes to maxFiles=3.
    logger.log({ event: "day2_b", payload: "b".repeat(90) });
    logger.log({ event: "day2_c", payload: "c".repeat(90) });
    logger.log({ event: "day2_d", payload: "d".repeat(90) });
    logger.log({ event: "day2_e", payload: "e".repeat(90) });

    const files = fs.readdirSync(dir).sort();
    const archives = files.filter((f) => f !== "audit.jsonl");
    assert.equal(archives.length, 3, `Expected 3 retained archives, got: ${archives.join(", ")}`);
    assert.ok(files.includes("audit.jsonl"));
    // Oldest archive (2026-12-24) should have been pruned first.
    assert.equal(archives.includes("audit.2026-12-24.jsonl"), false);
    assert.match(fs.readFileSync(logPath, "utf8"), /day2_e/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AuditLogger rotates a pre-existing previous-day log on startup", () => {
  const dir = makeTempDir("agent-mcp-p5-audit-boot-");
  const logPath = path.join(dir, "audit.jsonl");
  try {
    fs.writeFileSync(logPath, '{"ts":"2026-12-23T12:00:00.000Z","event":"old"}\n', "utf8");
    const oldTime = new Date("2026-12-23T12:00:00.000Z");
    fs.utimesSync(logPath, oldTime, oldTime);

    const logger = new AuditLogger(logPath, {
      maxBytes: 1024 * 1024,
      rotateDaily: true,
      maxFiles: 7,
      now: () => new Date("2026-12-25T10:00:00.000Z"),
    });
    logger.log({ event: "fresh" });

    assert.ok(fs.existsSync(path.join(dir, "audit.2026-12-23.jsonl")));
    assert.match(fs.readFileSync(path.join(dir, "audit.2026-12-23.jsonl"), "utf8"), /"old"/);
    assert.match(fs.readFileSync(logPath, "utf8"), /"fresh"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
