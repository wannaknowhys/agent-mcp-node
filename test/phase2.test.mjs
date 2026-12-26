// Phase 2 end-to-end verification suite for core tools (read, write, edit, patch, glob, grep, shell).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AuditLogger } from "../src/audit.mjs";
import { fixture as ownerFixture, tokens } from "./owner-fixture.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import "../src/mcp/server.mjs";

const IS_WIN = process.platform === "win32";

function makeTempDir(prefix = "agent-mcp-node-p2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// The background shell child holds its cwd and log handle until it exits;
// deleting the workspace before then is the parallel-run EPERM flake.
// Wait for the exact reported PID to disappear (never kill it).
async function waitForPidExit(pid, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if (err.code === "ESRCH") return true;
      if (err.code !== "EPERM") throw err;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function startTestServer(rootDir, workDir) {
  const { config, authStore } = ownerFixture(rootDir, workDir);
  const audit = new AuditLogger(config.audit_log_path);
  const server = createHttpServer({ config, authStore, audit });
  server.once("close", () => authStore.close());

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const bearerToken = (await tokens(baseUrl)).access_token;

  async function mcpRpc(method, params = {}, id = 1) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(res.status, 200, `Expected HTTP 200 for ${method}, got ${res.status}`);
    const json = await res.json();
    assert.equal(json.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(json.error)}`);
    return json.result;
  }

  async function callTool(name, args) {
    return mcpRpc("tools/call", { name, arguments: args });
  }

  return {
    server,
    baseUrl,
    config,
    mcpRpc,
    callTool,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("Phase 2 core tools: read, write, edit, patch, glob, grep, shell over /mcp", async () => {
  const rootDir = makeTempDir("agent-mcp-p2-srv-");
  const workDir = makeTempDir("agent-mcp-p2-ws-");
  const outsideDir = makeTempDir("agent-mcp-p2-out-");
  const env = await startTestServer(rootDir, workDir);
  let bgPid = null;

  try {
    // 1. tools/list contains all Phase 1 + Phase 2 tools.
    const listed = await env.mcpRpc("tools/list", {});
    const toolNames = listed.tools.map((t) => t.name).sort();
    for (const expected of ["edit", "glob", "grep", "health", "patch", "read", "shell", "write"]) {
      assert.ok(toolNames.includes(expected), `Missing tool: ${expected}`);
    }

    // 2. Workspace sandbox rejects outside paths.
    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "do-not-read", "utf8");
    const escapeRes = await env.callTool("read", { path: outsideFile });
    assert.equal(escapeRes.isError, true);
    assert.match(escapeRes.content[0].text, /outside workspace root/i);

    const relEscapeRes = await env.callTool("write", {
      path: "../escaped.txt",
      content: "nope",
    });
    assert.equal(relEscapeRes.isError, true);
    assert.match(relEscapeRes.content[0].text, /outside workspace root/i);

    // 3. write + read (pagination, directory listing, binary rejection, PNG image).
    const writeRes = await env.callTool("write", {
      path: "notes/hello.txt",
      content: "line1\nline2\nline3\nline4\nline5\n",
    });
    assert.ok(!writeRes.isError);
    assert.match(writeRes.content[0].text, /Wrote \d+ bytes to notes\/hello\.txt/);

    const readPage = await env.callTool("read", {
      path: "notes/hello.txt",
      offset: 2,
      limit: 2,
    });
    assert.ok(!readPage.isError);
    assert.match(readPage.content[0].text, /2: line2\n3: line3/);
    assert.match(readPage.content[0].text, /2 more lines; continue with offset=4/);

    const readDir = await env.callTool("read", { path: "." });
    assert.ok(!readDir.isError);
    assert.match(readDir.content[0].text, /\[D\] notes\//);

    // Binary file rejected by read & write.
    fs.writeFileSync(path.join(workDir, "raw.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]));
    const binRead = await env.callTool("read", { path: "raw.bin" });
    assert.equal(binRead.isError, true);
    assert.match(binRead.content[0].text, /binary file/i);

    // 1x1 PNG returned as MCP image content.
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=",
      "base64",
    );
    fs.writeFileSync(path.join(workDir, "pixel.png"), tinyPng);
    const pngRead = await env.callTool("read", { path: "pixel.png" });
    assert.ok(!pngRead.isError);
    assert.equal(pngRead.content[0].type, "image");
    assert.equal(pngRead.content[0].mimeType, "image/png");
    assert.equal(pngRead.content[0].data, tinyPng.toString("base64"));

    // 4. edit: CRLF + UTF-8 BOM preservation, ambiguity error, and replaceAll.
    const bomCrlf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("alpha = 1\r\nbeta = 1\r\ngamma = 1\r\n", "utf8"),
    ]);
    fs.writeFileSync(path.join(workDir, "crlf.txt"), bomCrlf);

    const ambigEdit = await env.callTool("edit", {
      path: "crlf.txt",
      oldString: "= 1",
      newString: "= 2",
    });
    assert.equal(ambigEdit.isError, true);
    assert.match(ambigEdit.content[0].text, /matched 3 times/);

    const okEdit = await env.callTool("edit", {
      path: "crlf.txt",
      oldString: "= 1",
      newString: "= 2",
      replaceAll: true,
    });
    assert.ok(!okEdit.isError);
    assert.match(okEdit.content[0].text, /3 replacement\(s\)/);

    const afterEditBuf = fs.readFileSync(path.join(workDir, "crlf.txt"));
    assert.equal(afterEditBuf[0], 0xef);
    assert.equal(afterEditBuf[1], 0xbb);
    assert.equal(afterEditBuf[2], 0xbf);
    assert.equal(
      afterEditBuf.subarray(3).toString("utf8"),
      "alpha = 2\r\nbeta = 2\r\ngamma = 2\r\n",
    );

    // 5. patch: multi-file add, update+move, delete, plus atomic rollback on bad hunk.
    const patchRes = await env.callTool("patch", {
      patchText: [
        "*** Begin Patch",
        "*** Add File: src/added.mjs",
        "+export const x = 1;",
        "+export const y = 2;",
        "*** Update File: notes/hello.txt",
        "*** Move to: notes/renamed.txt",
        "@@",
        " line1",
        "-line2",
        "+line2-updated",
        " line3",
        "*** End Patch",
      ].join("\n"),
    });
    assert.ok(!patchRes.isError, patchRes.content[0].text);
    assert.equal(fs.existsSync(path.join(workDir, "src", "added.mjs")), true);
    assert.equal(fs.existsSync(path.join(workDir, "notes", "hello.txt")), false);
    assert.match(
      fs.readFileSync(path.join(workDir, "notes", "renamed.txt"), "utf8"),
      /line2-updated/,
    );

    // Atomic rollback: second file hunk fails, so first file add must NOT be committed.
    const badPatch = await env.callTool("patch", {
      patchText: [
        "*** Begin Patch",
        "*** Add File: src/should-not-exist.mjs",
        "+export const nope = true;",
        "*** Update File: src/added.mjs",
        "@@",
        "-nonexistent line",
        "+replacement",
        "*** End Patch",
      ].join("\n"),
    });
    assert.equal(badPatch.isError, true);
    assert.equal(fs.existsSync(path.join(workDir, "src", "should-not-exist.mjs")), false);

    // Delete file via patch.
    const delPatch = await env.callTool("patch", {
      patchText: "*** Begin Patch\n*** Delete File: notes/renamed.txt\n*** End Patch",
    });
    assert.ok(!delPatch.isError);
    assert.equal(fs.existsSync(path.join(workDir, "notes", "renamed.txt")), false);

    // 6. glob: brace expansion, hidden filtering, newest-first sorting.
    fs.mkdirSync(path.join(workDir, ".hidden"), { recursive: true });
    fs.writeFileSync(path.join(workDir, ".hidden", "secret.mjs"), "export const h = 1;\n");
    fs.writeFileSync(path.join(workDir, "src", "older.js"), "console.log('old');\n");
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(workDir, "src", "older.js"), oldTime, oldTime);

    const globDefault = await env.callTool("glob", { pattern: "**/*.{js,mjs}" });
    assert.ok(!globDefault.isError);
    const globText = globDefault.content[0].text;
    assert.ok(!globText.includes(".hidden/secret.mjs"), "hidden files excluded by default");
    const idxAdded = globText.indexOf("src/added.mjs");
    const idxOlder = globText.indexOf("src/older.js");
    assert.ok(idxAdded !== -1 && idxOlder !== -1 && idxAdded < idxOlder, "newest-first ordering");

    const globHidden = await env.callTool("glob", { pattern: "**/*.mjs", hidden: true });
    assert.ok(!globHidden.isError);
    assert.ok(globHidden.content[0].text.includes(".hidden/secret.mjs"));

    // 7. grep: regex, literal, caseSensitive, include, and IGNORED_DIRS skipping.
    fs.mkdirSync(path.join(workDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(workDir, "node_modules", "pkg", "ignored.js"),
      "export const NEEDLE_TOKEN = 99;\n",
    );
    fs.writeFileSync(
      path.join(workDir, "src", "target.mjs"),
      "const value = 'Needle.Token';\nconst other = 'needle+token';\n",
    );

    const grepInsensitive = await env.callTool("grep", {
      pattern: "needle\\.token",
      caseSensitive: false,
      include: "*.mjs",
    });
    assert.ok(!grepInsensitive.isError);
    assert.match(grepInsensitive.content[0].text, /src\/target\.mjs:1:/);
    assert.ok(!grepInsensitive.content[0].text.includes("node_modules"));

    const grepLiteral = await env.callTool("grep", {
      pattern: "needle+token",
      literal: true,
    });
    assert.ok(!grepLiteral.isError);
    assert.match(grepLiteral.content[0].text, /src\/target\.mjs:2:/);

    // 8. shell: stdout, exit code, workdir, timeout kill, and background log file.
    const shOk = await env.callTool("shell", {
      command: IS_WIN ? "Write-Output 'hello-shell-p2'" : "echo hello-shell-p2",
      workdir: "src",
    });
    assert.ok(!shOk.isError);
    assert.match(shOk.content[0].text, /hello-shell-p2/);

    const shFail = await env.callTool("shell", {
      command: IS_WIN ? "exit 7" : "exit 7",
    });
    assert.ok(!shFail.isError);
    assert.match(shFail.content[0].text, /\[exit code: 7\]/);

    const shTimeout = await env.callTool("shell", {
      command: IS_WIN ? "Start-Sleep -Seconds 10" : "sleep 10",
      timeout: 1500,
    });
    assert.ok(!shTimeout.isError);
    assert.match(shTimeout.content[0].text, /\[timed out after 1\.5s\]/);

    const shBg = await env.callTool("shell", {
      command: IS_WIN ? "Write-Output 'bg-output-marker'" : "echo bg-output-marker",
      background: true,
    });
    assert.ok(!shBg.isError);
    const bgText = shBg.content[0].text;
    const bgPidMatch = bgText.match(/Started background command \(PID (\d+)\)\./);
    assert.ok(bgPidMatch, `Missing background PID in: ${bgText}`);
    bgPid = Number(bgPidMatch[1]);
    const logMatch = bgText.match(/^Log:\s*(.+)$/m);
    assert.ok(logMatch, `Missing Log line in: ${bgText}`);
    const logRelPath = logMatch[1].trim();

    // Poll briefly for background child to flush output.
    let logContent = "";
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await new Promise((r) => setTimeout(r, 150));
      const readLog = await env.callTool("read", { path: logRelPath });
      if (!readLog.isError && readLog.content[0].text.includes("bg-output-marker")) {
        logContent = readLog.content[0].text;
        break;
      }
    }
    assert.match(logContent, /bg-output-marker/);

    // Marker in the log does not mean the child exited or released the
    // workspace cwd/log handle; cleanup must wait for actual exit.
    assert.equal(await waitForPidExit(bgPid), true, `background child ${bgPid} did not exit`);
    bgPid = null;
  } finally {
    await env.close();
    if (bgPid !== null) await waitForPidExit(bgPid);
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
});
