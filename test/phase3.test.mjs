// Phase 3 end-to-end verification suite: transfer, computer (TCP JSON-RPC), and webfetch (SSRF + Defuddle).

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../src/config.mjs";
import { AuditLogger } from "../src/audit.mjs";
import { AuthStore } from "../src/auth/store.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { ControllerManager } from "../src/tools/computer.mjs";
import { isPrivateIp } from "../src/tools/web.mjs";
import { runInitConfig } from "../scripts/init-config.mjs";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=",
  "base64",
);

function makeTempDir(prefix = "agent-mcp-node-p3-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Start a mock length-prefixed (uint32LE) TCP JSON-RPC controller matching controller.exe framing.
 */
async function startMockController() {
  const server = net.createServer((socket) => {
    let chunks = [];
    let total = 0;
    let expected = null;

    socket.on("data", (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (expected === null && total >= 4) {
        const merged = Buffer.concat(chunks);
        expected = merged.readUInt32LE(0);
        chunks = [merged];
      }
      if (expected !== null && total >= 4 + expected) {
        const merged = Buffer.concat(chunks);
        const req = JSON.parse(merged.subarray(4, 4 + expected).toString("utf8"));
        let result = { ok: true };
        if (req.method === "ping") result = { pong: true };
        else if (req.method === "screen_info") result = { width: 1920, height: 1080 };
        else if (req.method === "window_list") result = [{ hwnd: 101, title: "TestWindow" }];
        else if (req.method === "capture") {
          result = { format: "png", data: TINY_PNG.toString("base64") };
        }
        const reply = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), "utf8");
        const hdr = Buffer.allocUnsafe(4);
        hdr.writeUInt32LE(reply.length, 0);
        socket.end(Buffer.concat([hdr, reply]));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    host: "127.0.0.1",
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * Start a local HTTP fixture server for webfetch tests (HTML, native Markdown, PNG, PDF).
 */
async function startFixtureWebServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/article") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>Phase 3 Article Title</title></head>
  <body>
    <nav><a href="/">Home</a><a href="/ads">Sponsored</a></nav>
    <article>
      <h1>Phase 3 Article Title</h1>
      <p>This is the primary body paragraph extracted by Defuddle for clean Markdown output.</p>
      <p>Second paragraph with <strong>bold emphasis</strong> and a <a href="https://example.org">reference link</a>.</p>
    </article>
    <footer>Copyright 2026 Noise Footer</footer>
  </body>
</html>`);
      return;
    }
    if (req.url === "/native.md") {
      res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
      res.end("# Native Markdown\n\nDirect markdown negotiation works.\n");
      return;
    }
    if (req.url === "/image.png") {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(TINY_PNG);
      return;
    }
    if (req.url === "/doc.pdf") {
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end(Buffer.from("%PDF-1.4\n%fake-pdf-body\n%%EOF\n", "ascii"));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startTestServer(rootDir, workDir, { allowPrivateWeb = false, controllerManager = null } = {}) {
  const bearerToken = "test-static-bearer-phase3-token-123456";
  const tokenFile = path.join(rootDir, "test.token");
  fs.writeFileSync(tokenFile, `${bearerToken}\n`, "utf8");

  await runInitConfig([
    "--root-dir",
    rootDir,
    "--non-interactive",
    "--port",
    "8766",
    "--public-url",
    "http://127.0.0.1:8766",
    "--password",
    "test-password-phase3",
    "--import-bearer-file",
    tokenFile,
    "--client-name",
    "phase3-test",
    "--redirect-uri",
    "http://127.0.0.1/cb",
  ]);

  const argv = ["--work-dir", workDir];
  if (allowPrivateWeb) argv.push("--allow-private-web", "true");
  const config = loadConfig({ rootDir, argv });
  const authStore = new AuthStore({
    authFile: config.authFile,
    oauthClientsFile: config.oauthClientsFile,
    oauthTokensFile: config.oauthTokensFile,
  });
  const audit = new AuditLogger(config.audit_log_path);
  const server = createHttpServer({ config, authStore, audit, controllerManager });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function mcpRpc(method, params = {}, id = 1, extraHeaders = {}) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...extraHeaders,
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.error, undefined, `Unexpected RPC error: ${JSON.stringify(json.error)}`);
    return json.result;
  }

  return {
    baseUrl,
    bearerToken,
    mcpRpc,
    callTool: (name, args, headers) =>
      mcpRpc("tools/call", { name, arguments: args }, 1, headers),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("SSRF private IP classifier blocks loopback, RFC1918, cloud metadata, and IPv6 ULA", () => {
  assert.equal(isPrivateIp("127.0.0.1"), true);
  assert.equal(isPrivateIp("10.0.0.5"), true);
  assert.equal(isPrivateIp("172.16.0.1"), true);
  assert.equal(isPrivateIp("192.168.1.1"), true);
  assert.equal(isPrivateIp("169.254.169.254"), true);
  assert.equal(isPrivateIp("::1"), true);
  assert.equal(isPrivateIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIp("fc00::1"), true);
  assert.equal(isPrivateIp("93.184.216.34"), false);
  assert.equal(isPrivateIp("1.1.1.1"), false);
});

test("Phase 3 end-to-end: transfer (upload/download/Range/dual-auth), computer TCP RPC, and webfetch", async () => {
  const rootDir = makeTempDir("agent-mcp-p3-srv-");
  const workDir = makeTempDir("agent-mcp-p3-ws-");
  const mockCtrl = await startMockController();
  const fixtureWeb = await startFixtureWebServer();

  const controllerManager = new ControllerManager("", {
    host: mockCtrl.host,
    port: mockCtrl.port,
  });

  // Start primary server with SSRF protection ON (allow_private_web=false).
  const env = await startTestServer(rootDir, workDir, {
    allowPrivateWeb: false,
    controllerManager,
  });

  // Start second server with allow_private_web=true to test Defuddle/PDF/PNG against local fixture.
  const rootDirWeb = makeTempDir("agent-mcp-p3-websrv-");
  const envWeb = await startTestServer(rootDirWeb, workDir, {
    allowPrivateWeb: true,
    controllerManager,
  });

  try {
    // 1. Verify all 12 tools (health + 11 core/Phase3 tools) are registered.
    const listed = await env.mcpRpc("tools/list", {});
    const names = listed.tools.map((t) => t.name).sort();
    for (const expected of [
      "computer",
      "edit",
      "glob",
      "grep",
      "health",
      "patch",
      "read",
      "shell",
      "transfer_issue",
      "webfetch",
      "websearch",
      "write",
    ]) {
      assert.ok(names.includes(expected), `Missing registered tool: ${expected}`);
    }

    // 2. Transfer upload (temp bearer) + SHA-256 verification + atomic commit.
    const payload = crypto.randomBytes(128 * 1024);
    const payloadHash = sha256(payload);

    const upGrantRes = await env.callTool("transfer_issue", {
      op: "upload",
      files: [{ path: "bin/data.bin", size: payload.length, sha256: payloadHash }],
    });
    assert.ok(!upGrantRes.isError, upGrantRes.content[0].text);
    const upGrant = JSON.parse(upGrantRes.content[0].text);
    assert.equal(upGrant.files.length, 1);

    // Reject missing/invalid bearer.
    const badAuth = await fetch(`${env.baseUrl}${upGrant.files[0].url}`, {
      method: "POST",
      headers: { Authorization: "Bearer invalid-token" },
      body: payload,
    });
    assert.equal(badAuth.status, 401);

    // Valid upload with transfer bearer.
    const upRes = await fetch(`${env.baseUrl}${upGrant.files[0].url}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${upGrant.bearer}` },
      body: payload,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.status, "ok");
    assert.equal(upJson.sha256, payloadHash);
    assert.equal(sha256(fs.readFileSync(path.join(workDir, "bin", "data.bin"))), payloadHash);

    // Upload SHA-256 mismatch rejected with 400 and target untouched.
    const badGrantRes = await env.callTool("transfer_issue", {
      op: "upload",
      files: [{ path: "bin/corrupt.bin", size: 10, sha256: "0".repeat(64) }],
    });
    const badGrant = JSON.parse(badGrantRes.content[0].text);
    const badUpload = await fetch(`${env.baseUrl}${badGrant.files[0].url}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${badGrant.bearer}` },
      body: Buffer.from("0123456789"),
    });
    assert.equal(badUpload.status, 400);
    assert.equal(fs.existsSync(path.join(workDir, "bin", "corrupt.bin")), false);

    // 3. Transfer download: Range 206 + full 200 + dual-pass MCP bearer fallback.
    const dlGrantRes = await env.callTool("transfer_issue", {
      op: "download",
      files: [{ path: "bin/data.bin" }],
    });
    assert.ok(!dlGrantRes.isError);
    const dlGrant = JSON.parse(dlGrantRes.content[0].text);
    const dlUrl = `${env.baseUrl}${dlGrant.files[0].url}`;

    // Range request using dual-pass MCP static bearer.
    const rangeRes = await fetch(dlUrl, {
      headers: {
        Authorization: `Bearer ${env.bearerToken}`,
        Range: "bytes=0-15",
      },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("x-file-sha256"), payloadHash);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-15/${payload.length}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.equals(payload.subarray(0, 16)), true);

    // Full download using temporary transfer bearer.
    const fullRes = await fetch(dlUrl, {
      headers: { Authorization: `Bearer ${dlGrant.bearer}` },
    });
    assert.equal(fullRes.status, 200);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(sha256(fullBuf), payloadHash);

    // 4. Computer tool over mock TCP JSON-RPC controller.
    const pingRes = await env.callTool("computer", { op: "ping" });
    assert.ok(!pingRes.isError, pingRes.content[0].text);
    const pingJson = JSON.parse(pingRes.content[0].text);
    assert.equal(pingJson.ok, true);
    assert.equal(pingJson.result.pong, true);

    const winListRes = await env.callTool("computer", { op: "window-list" });
    assert.ok(!winListRes.isError);
    assert.equal(JSON.parse(winListRes.content[0].text).result.windows[0].title, "TestWindow");

    const shotRes = await env.callTool("computer", { op: "screenshot" });
    assert.ok(!shotRes.isError);
    assert.equal(shotRes.content[0].type, "image");
    assert.equal(shotRes.content[0].mimeType, "image/png");
    assert.equal(shotRes.content[0].data, TINY_PNG.toString("base64"));

    // Gemini's exact User-Agent receives coordinate text + an embedded JPEG resource,
    // because Gemini strips standard MCP image content.
    const geminiShotRes = await env.callTool(
      "computer",
      { op: "screenshot" },
      { "User-Agent": "Google" },
    );
    assert.ok(!geminiShotRes.isError, geminiShotRes.content[0]?.text);
    assert.equal(geminiShotRes.content[0].type, "text");
    assert.match(geminiShotRes.content[0].text, /scaled to 1x1 \(JPEG\)/);
    assert.match(geminiShotRes.content[0].text, /Original screen is 1x1/);
    assert.equal(geminiShotRes.content[1].type, "resource");
    assert.match(
      geminiShotRes.content[1].resource.uri,
      /^urn:agent-mcp:screenshot:[0-9a-f-]{36}$/,
    );
    assert.equal(geminiShotRes.content[1].resource.mimeType, "image/jpeg");
    const geminiJpeg = Buffer.from(geminiShotRes.content[1].resource.blob, "base64");
    assert.deepEqual([...geminiJpeg.subarray(0, 3)], [0xff, 0xd8, 0xff]);

    // Invalid params rejected before RPC.
    const badMove = await env.callTool("computer", { op: "mouse-move", params: { x: "bad" } });
    assert.equal(badMove.isError, true);

    // 5. webfetch SSRF block on default server.
    const ssrfRes = await env.callTool("webfetch", { url: `${fixtureWeb.baseUrl}/article` });
    assert.equal(ssrfRes.isError, true);
    assert.match(ssrfRes.content[0].text, /Blocked request to private or loopback IP/i);

    // 6. webfetch extraction, native markdown, text, PNG, PDF on allowPrivateWeb server.
    const mdRes = await envWeb.callTool("webfetch", {
      url: `${fixtureWeb.baseUrl}/article`,
      format: "markdown",
    });
    assert.ok(!mdRes.isError, mdRes.content[0].text);
    const mdText = mdRes.content[0].text;
    assert.match(mdText, /Phase 3 Article Title/);
    assert.match(mdText, /primary body paragraph extracted by Defuddle/);

    const nativeMd = await envWeb.callTool("webfetch", {
      url: `${fixtureWeb.baseUrl}/native.md`,
      format: "markdown",
    });
    assert.ok(!nativeMd.isError);
    assert.match(nativeMd.content[0].text, /Direct markdown negotiation works/);

    const txtRes = await envWeb.callTool("webfetch", {
      url: `${fixtureWeb.baseUrl}/article`,
      format: "text",
    });
    assert.ok(!txtRes.isError);
    assert.match(txtRes.content[0].text, /primary body paragraph/);

    const imgRes = await envWeb.callTool("webfetch", {
      url: `${fixtureWeb.baseUrl}/image.png`,
      format: "markdown",
    });
    assert.ok(!imgRes.isError);
    assert.equal(imgRes.content[0].type, "image");
    assert.equal(imgRes.content[0].mimeType, "image/png");

    const pdfRes = await envWeb.callTool("webfetch", {
      url: `${fixtureWeb.baseUrl}/doc.pdf`,
      format: "markdown",
    });
    assert.ok(!pdfRes.isError);
    assert.equal(pdfRes.content[0].type, "resource");
    assert.equal(pdfRes.content[0].resource.mimeType, "application/pdf");
  } finally {
    await env.close();
    await envWeb.close();
    await mockCtrl.close();
    await fixtureWeb.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(rootDirWeb, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
