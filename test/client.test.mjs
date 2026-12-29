import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  formatFetchError,
  isDirectExecution,
  loadTargetConfig,
  normalizeHeaders,
  parseGlobOutput,
  parseKvTokens,
  parseScalar,
  resolveRelativeFromRemoteDir,
} from "../client/mcp.mjs";
import { Workspace } from "../src/tools/workspace.mjs";
import { TransferStore } from "../src/tools/transfer.mjs";
import { globTool } from "../src/tools/search.mjs";

const CLIENT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/mcp.mjs");

describe("unified JS MCP client (client/mcp.mjs)", () => {
  it("normalizes raw Authorization tokens by prepending Bearer", () => {
    assert.deepEqual(normalizeHeaders({ Authorization: "rawtok123" }), {
      Authorization: "Bearer rawtok123",
    });
    assert.deepEqual(normalizeHeaders({ Authorization: "Bearer already" }), {
      Authorization: "Bearer already",
    });
  });

  it("parses k=v, k==rawstring, k:=json, and k=@file tokens accurately", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amcp-cli-kv-"));
    try {
      const f = path.join(tmp, "body.txt");
      fs.writeFileSync(f, "hello\nworld", "utf8");
      const parsed = parseKvTokens([
        "limit=25",
        "hidden=true",
        "ver==1.20",
        "id==12345",
        `content=@${f}`,
        'selector:={"name":"OK"}',
      ]);
      assert.deepEqual(parsed, {
        limit: 25,
        hidden: true,
        ver: "1.20",
        id: "12345",
        content: "hello\nworld",
        selector: { name: "OK" },
      });
      assert.equal(parseScalar("false"), false);
      assert.equal(parseScalar("null"), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves short target aliases like 'dev' -> 'mcp-dev' from mcp_config.json", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amcp-cli-cfg-"));
    try {
      const cfgPath = path.join(tmp, "mcp_config.json");
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          mcpServers: {
            "mcp-dev": { url: "http://127.0.0.1:9999/mcp", headers: { Authorization: "tok123" } },
          },
        }),
        "utf8",
      );
      const target = loadTargetConfig("dev", cfgPath);
      assert.equal(target.name, "mcp-dev");
      assert.equal(target.url, "http://127.0.0.1:9999/mcp");
      assert.equal(target.headers.Authorization, "Bearer tok123");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("maps absolute Windows remoteDir paths via suffix-overlap without flattening and fails closed on mismatch", () => {
    assert.equal(
      resolveRelativeFromRemoteDir("F:\\Dev\\agent-mcp-node\\temp\\up-remote", "agent-mcp-node/temp/up-remote/sub/deep/c.bin"),
      "sub/deep/c.bin",
    );
    assert.equal(
      resolveRelativeFromRemoteDir("synced", "synced/nested/deep/bin.dat"),
      "nested/deep/bin.dat",
    );
    assert.throws(
      () => resolveRelativeFromRemoteDir("F:\\Other\\dir", "unrelated/file.txt"),
      /without flattening/i,
    );
  });

  it("detects glob truncation markers instead of silently dropping them", () => {
    const out = parseGlobOutput(
      "Found 2 file(s) matching '**/*':\na.txt\nb.txt\n... [limited to 1000; 1250 matches]",
    );
    assert.equal(out.truncated, true);
    assert.match(out.reason, /limited to 1000/);
    assert.deepEqual(out.files, ["a.txt", "b.txt"]);
  });

  it("includes target name, sanitized URL, cause code, and local-proxy hint on fetch failure", () => {
    const err = new TypeError("fetch failed");
    err.cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:18765"), { code: "ECONNREFUSED" });
    const localOut = formatFetchError(err, "mcp-dev", "http://127.0.0.1:18765/mcp?foo=1");
    assert.match(localOut.message, /mcp-dev/);
    assert.match(localOut.message, /http:\/\/127\.0\.0\.1:18765\/mcp/);
    assert.equal(localOut.message.includes("foo=1"), false);
    assert.match(localOut.message, /ECONNREFUSED/);
    assert.match(localOut.message, /local proxy\/server/);

    const remoteOut = formatFetchError(err, "mcp-dev", "https://mcp-dev.example.com/mcp");
    assert.match(remoteOut.message, /https:\/\/mcp-dev\.example\.com\/mcp/);
    assert.equal(remoteOut.message.includes("local proxy"), false);
  });

  it("does not hang on open non-TTY stdin pipes for non-stdin tools and fails fast for omitted shell command", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amcp-cli-stdin-"));
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: JSON.stringify({ status: "ok", tool: rpc.params?.name }) }] },
      }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const cfgPath = path.join(tmp, "mcp_config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          "mcp-dev": { url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "tok" } },
        },
      }),
      "utf8",
    );

    const runWithOpenStdin = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLIENT_PATH, "--config", cfgPath, ...args], {
          stdio: ["pipe", "pipe", "pipe"], // keep stdin OPEN (never .end())
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Child hung with open stdin for args: ${args.join(" ")}`));
        }, 5000);
        child.once("exit", (code) => {
          clearTimeout(killTimer);
          resolve({ code, stdout, stderr });
        });
      });

    try {
      const healthRes = await runWithOpenStdin(["dev", "health"]);
      assert.equal(healthRes.code, 0);
      assert.match(healthRes.stdout, /"status":"ok"/);

      const shellMissing = await runWithOpenStdin(["dev", "shell"]);
      assert.equal(shellMissing.code, 1);
      assert.match(shellMissing.stderr, /Missing required field 'command'/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("round-trips streaming directory upload, absolute-path download, and reports per-file concurrency failures", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amcp-cli-dir-"));
    const remoteRoot = path.join(tmp, "remote");
    const stagingRoot = path.join(tmp, "staging");
    const srcDir = path.join(tmp, "src-dir");
    const dstAbsDir = path.join(tmp, "dst-abs-dir");
    const dstExclDir = path.join(tmp, "dst-excl-dir");
    const dstFailDir = path.join(tmp, "dst-fail-dir");
    fs.mkdirSync(remoteRoot, { recursive: true });
    fs.mkdirSync(stagingRoot, { recursive: true });
    fs.mkdirSync(path.join(srcDir, "nested", "deep"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, "root.txt"), "root-content-123", "utf8");
    fs.writeFileSync(path.join(srcDir, "empty.txt"), "", "utf8");
    fs.writeFileSync(path.join(srcDir, "nested", "deep", "bin.dat"), Buffer.from([0, 1, 2, 3, 255, 128]));
    fs.writeFileSync(path.join(srcDir, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n", "utf8");
    fs.writeFileSync(path.join(srcDir, "node_modules", "pkg", "index.js"), "module.exports = 42;\n", "utf8");

    const ws = new Workspace(remoteRoot);
    const store = new TransferStore(ws, stagingRoot);
    let failBinDownload = false;

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/transfer/")) {
        if (failBinDownload && req.method === "GET") {
          const m = url.pathname.match(/^\/transfer\/([^/]+)\/([^/]+)$/);
          const sess = m && store._byId.get(m[1]);
          const grant = sess && sess.files.get(m[2]);
          if (grant && grant.display.endsWith("bin.dat")) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("injected-transfer-failure");
            return;
          }
        }
        await store.handleHttpRequest(req, res, url.pathname);
        return;
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const { name, arguments: args } = rpc.params || {};
        let result;
        try {
          if (name === "transfer_issue") {
            const grant = await store.issue(args.op, args.files);
            result = { content: [{ type: "text", text: JSON.stringify(grant) }] };
          } else if (name === "glob") {
            result = globTool(ws, args);
          } else {
            result = { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] };
          }
        } catch (err) {
          result = { isError: true, content: [{ type: "text", text: err.message }] };
        }
        const body = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(body);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const cfgPath = path.join(tmp, "mcp_config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          "mcp-dev": { url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "test-tok" } },
        },
      }),
      "utf8",
    );

    try {
      const { stdout: upOut } = await execFileAsync(
        process.execPath,
        [CLIENT_PATH, "--config", cfgPath, "--concurrency", "4", "dev", "upload", srcDir, "synced"],
        { encoding: "utf8" },
      );
      const upJson = JSON.parse(upOut.trim());
      assert.equal(upJson.ok, true);
      assert.equal(upJson.kind, "directory");
      assert.equal(upJson.files, 5);

      // Download using ABSOLUTE remote path to verify nested structure is NOT flattened
      const absRemoteDir = path.join(remoteRoot, "synced");
      const { stdout: downOut } = await execFileAsync(
        process.execPath,
        [CLIENT_PATH, "--config", cfgPath, "--concurrency", "4", "--dir", "dev", "download", absRemoteDir, dstAbsDir],
        { encoding: "utf8" },
      );
      const downJson = JSON.parse(downOut.trim());
      assert.equal(downJson.ok, true);
      assert.equal(downJson.kind, "directory");
      assert.equal(downJson.files, 5);
      assert.equal(fs.readFileSync(path.join(dstAbsDir, "root.txt"), "utf8"), "root-content-123");
      assert.equal(fs.readFileSync(path.join(dstAbsDir, "empty.txt"), "utf8"), "");
      assert.deepEqual(
        fs.readFileSync(path.join(dstAbsDir, "nested", "deep", "bin.dat")),
        Buffer.from([0, 1, 2, 3, 255, 128]),
      );
      assert.equal(
        fs.readFileSync(path.join(dstAbsDir, ".git", "config"), "utf8"),
        "[core]\n\trepositoryformatversion = 0\n",
      );
      assert.equal(
        fs.readFileSync(path.join(dstAbsDir, "node_modules", "pkg", "index.js"), "utf8"),
        "module.exports = 42;\n",
      );

      // Explicit --exclude on download skips .git and node_modules while preserving the rest
      const { stdout: exclOut } = await execFileAsync(
        process.execPath,
        [
          CLIENT_PATH,
          "--config",
          cfgPath,
          "--concurrency",
          "4",
          "--dir",
          "--exclude",
          ".git,node_modules",
          "dev",
          "download",
          absRemoteDir,
          dstExclDir,
        ],
        { encoding: "utf8" },
      );
      const exclJson = JSON.parse(exclOut.trim());
      assert.equal(exclJson.ok, true);
      assert.equal(exclJson.files, 3);
      assert.equal(fs.existsSync(path.join(dstExclDir, ".git")), false);
      assert.equal(fs.existsSync(path.join(dstExclDir, "node_modules")), false);

      // Inject partial failure during concurrent download -> MUST exit non-zero and name the failed file
      failBinDownload = true;
      await assert.rejects(
        () =>
          execFileAsync(
            process.execPath,
            [CLIENT_PATH, "--config", cfgPath, "--concurrency", "4", "--dir", "dev", "download", absRemoteDir, dstFailDir],
            { encoding: "utf8" },
          ),
        (err) => {
          assert.equal(err.code, 1);
          const report = JSON.parse(err.stderr.trim());
          assert.equal(report.ok, false);
          assert.equal(report.failed, 1);
          assert.equal(report.succeeded, 4);
          assert.match(report.failures[0].path, /bin\.dat$/);
          assert.match(report.failures[0].error, /500/);
          return true;
        },
      );
    } finally {
      store.close();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("recognizes direct execution through real paths and symlinks", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-symlink-"));
    try {
      assert.equal(isDirectExecution(CLIENT_PATH), true);
      assert.equal(isDirectExecution(null), false);
      assert.equal(isDirectExecution(""), false);
      assert.equal(isDirectExecution(path.join(tmp, "other.mjs")), false);

      const linkPath = path.join(tmp, "mcp-link.mjs");
      try {
        fs.symlinkSync(CLIENT_PATH, linkPath, "file");
      } catch (err) {
        if (err && (err.code === "EPERM" || err.code === "EACCES")) {
          t.diagnostic("Skipping OS symlink test: insufficient privileges to create file symlinks");
          return;
        }
        throw err;
      }

      assert.equal(isDirectExecution(linkPath), true);
      const { stdout } = await execFileAsync(process.execPath, [linkPath, "--help"], {
        encoding: "utf8",
      });
      assert.match(stdout, /Unified zero-dependency MCP CLI client/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
