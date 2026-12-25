// Phase 4 exercises tools using two independent owner OAuth grants.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { AuditLogger } from "../src/audit.mjs";
import { fixture as ownerFixture, tokens } from "./owner-fixture.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { ControllerManager } from "../src/tools/computer.mjs";
import "../src/mcp/server.mjs";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=",
  "base64",
);

function makeTempDir(prefix = "agent-mcp-node-p4-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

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
        else if (req.method === "capture") result = { format: "png", data: TINY_PNG.toString("base64") };
        const reply = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), "utf8");
        const hdr = Buffer.allocUnsafe(4);
        hdr.writeUInt32LE(reply.length, 0);
        socket.end(Buffer.concat([hdr, reply]));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    host: "127.0.0.1",
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startLocalFixture() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><head><title>P4 Fixture</title></head><body><article><h1>P4 Fixture</h1><p>Dual-track verified.</p></article></body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("Owner OAuth sessions exercise MCP tools and reject legacy credentials", async () => {
  const rootDir = makeTempDir("agent-mcp-p4-srv-");
  const workDir = makeTempDir("agent-mcp-p4-ws-");
  const mockCtrl = await startMockController();
  const fixture = await startLocalFixture();

  const { config, authStore } = ownerFixture(rootDir, workDir, { allowPrivateWeb: true });
  const audit = new AuditLogger(config.audit_log_path);
  const controllerManager = new ControllerManager("", {
    host: mockCtrl.host,
    port: mockCtrl.port,
  });
  const server = createHttpServer({ config, authStore, audit, controllerManager });
  server.once("close", () => authStore.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function callMcp(token, method, params = {}, id = 1) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(res.status, 200, `Expected 200 for ${method}`);
    const json = await res.json();
    assert.equal(json.error, undefined, `Unexpected RPC error: ${JSON.stringify(json.error)}`);
    return json.result;
  }

  try {
    const oauthToken = (await tokens(baseUrl)).access_token;
    const secondToken = (await tokens(baseUrl)).access_token;
    const revoked = await fetch(baseUrl + "/mcp", { headers: { Authorization: "Bearer legacy-static" } });
    assert.equal(revoked.status, 401);
    const oauthHealth = JSON.parse(
      (await callMcp(oauthToken, "tools/call", { name: "health", arguments: {} })).content[0].text,
    );
    assert.equal(oauthHealth.auth_mode, "oauth");

    const secondHealth = JSON.parse(
      (await callMcp(secondToken, "tools/call", { name: "health", arguments: {} })).content[0].text,
    );
    assert.equal(secondHealth.auth_mode, "oauth");

    // Write via OAuth, Edit via second session, Patch via OAuth, Glob & Grep via OAuth.
    await callMcp(oauthToken, "tools/call", {
      name: "write",
      arguments: { path: "p4.txt", content: "hello phase4\nline2\n" },
    });
    await callMcp(secondToken, "tools/call", {
      name: "edit",
      arguments: { path: "p4.txt", oldString: "hello phase4", newString: "hello dual-track" },
    });
    const readBack = await callMcp(oauthToken, "tools/call", {
      name: "read",
      arguments: { path: "p4.txt" },
    });
    assert.match(readBack.content[0].text, /hello dual-track/);

    const grepRes = await callMcp(oauthToken, "tools/call", {
      name: "grep",
      arguments: { pattern: "dual-track" },
    });
    assert.match(grepRes.content[0].text, /p4\.txt:1:/);

    const globRes = await callMcp(secondToken, "tools/call", {
      name: "glob",
      arguments: { pattern: "*.txt" },
    });
    assert.match(globRes.content[0].text, /p4\.txt/);

    const shellRes = await callMcp(oauthToken, "tools/call", {
      name: "shell",
      arguments: { command: process.platform === "win32" ? "Write-Output p4-ok" : "echo p4-ok" },
    });
    assert.match(shellRes.content[0].text, /p4-ok/);

    // Transfer issued via OAuth, downloaded via OAuth access token (dual-pass fallback).
    const dlGrant = JSON.parse(
      (
        await callMcp(oauthToken, "tools/call", {
          name: "transfer_issue",
          arguments: { op: "download", files: [{ path: "p4.txt" }] },
        })
      ).content[0].text,
    );
    const dlRes = await fetch(`${baseUrl}${dlGrant.files[0].url}`, {
      headers: { Authorization: `Bearer ${oauthToken}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(sha256(Buffer.from(await dlRes.arrayBuffer())), dlGrant.files[0].sha256);

    // Computer & webfetch via OAuth token.
    const compRes = await callMcp(oauthToken, "tools/call", {
      name: "computer",
      arguments: { op: "ping" },
    });
    assert.equal(JSON.parse(compRes.content[0].text).result.pong, true);

    const webRes = await callMcp(oauthToken, "tools/call", {
      name: "webfetch",
      arguments: { url: fixture.url, format: "markdown" },
    });
    assert.match(webRes.content[0].text, /Dual-track verified/);

    // Verify audit log recorded the auth mode without leaking any token or password.
    const auditText = fs.readFileSync(config.audit_log_path, "utf8");
    assert.ok(auditText.includes('"auth_mode":"oauth"'));
    assert.ok(!auditText.includes('"auth_mode":"static_bearer"'));
    assert.equal(auditText.includes(secondToken), false);
    assert.equal(auditText.includes(oauthToken), false);
    assert.equal(auditText.includes("hello phase4"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await mockCtrl.close();
    await fixture.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
