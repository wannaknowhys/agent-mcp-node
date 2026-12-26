import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import {
  loadTargetConfig,
  normalizeHeaders,
  parseKvTokens,
  parseScalar,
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

  it("parses k=v, k:=json, and k=@file tokens accurately", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amcp-cli-kv-"));
    try {
      const f = path.join(tmp, "body.txt");
      fs.writeFileSync(f, "hello\nworld", "utf8");
      const parsed = parseKvTokens([
        "limit=25",
        "hidden=true",
        `content=@${f}`,
        'selector:={"name":"OK"}',
      ]);
      assert.deepEqual(parsed, {
        limit: 25,
        hidden: true,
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

  it("round-trips recursive directory upload and download with auto-created folders and SHA-256 verification", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amcp-cli-dir-"));
    const remoteRoot = path.join(tmp, "remote");
    const stagingRoot = path.join(tmp, "staging");
    const srcDir = path.join(tmp, "src-dir");
    const dstDir = path.join(tmp, "dst-dir");
    fs.mkdirSync(remoteRoot, { recursive: true });
    fs.mkdirSync(stagingRoot, { recursive: true });
    fs.mkdirSync(path.join(srcDir, "nested", "deep"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, "root.txt"), "root-content-123", "utf8");
    fs.writeFileSync(path.join(srcDir, "nested", "deep", "bin.dat"), Buffer.from([0, 1, 2, 3, 255, 128]));

    const ws = new Workspace(remoteRoot);
    const store = new TransferStore(ws, stagingRoot);
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname.startsWith("/transfer/")) {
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
        [CLIENT_PATH, "--config", cfgPath, "dev", "upload", srcDir, "synced"],
        { encoding: "utf8" },
      );
      const upJson = JSON.parse(upOut.trim());
      assert.equal(upJson.ok, true);
      assert.equal(upJson.kind, "directory");
      assert.equal(upJson.files, 2);
      assert.equal(fs.readFileSync(path.join(remoteRoot, "synced", "root.txt"), "utf8"), "root-content-123");

      const { stdout: downOut } = await execFileAsync(
        process.execPath,
        [CLIENT_PATH, "--config", cfgPath, "dev", "download", "synced", dstDir],
        { encoding: "utf8" },
      );
      const downJson = JSON.parse(downOut.trim());
      assert.equal(downJson.ok, true);
      assert.equal(downJson.kind, "directory");
      assert.equal(downJson.files, 2);
      assert.equal(fs.readFileSync(path.join(dstDir, "root.txt"), "utf8"), "root-content-123");
      assert.deepEqual(
        fs.readFileSync(path.join(dstDir, "nested", "deep", "bin.dat")),
        Buffer.from([0, 1, 2, 3, 255, 128]),
      );
    } finally {
      store.close();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
