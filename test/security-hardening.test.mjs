// Regression tests for JS security hardening:
// - webfetch restricted ports, HTML parse byte cap, and worker_threads isolation
// - Workspace.isWithin realpath normalization
// - non-UTF-8 write/edit/patch corruption guard and duplicate patch target rejection
// - globTool maxEntries scan cap
// - PKCE RFC 7636 charset validation and OAuth /token rate limiting

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { verifyPkceS256 } from "../src/auth/crypto.mjs";
import { handleOAuthRequest } from "../src/auth/oauth.mjs";
import { Workspace } from "../src/tools/workspace.mjs";
import { editTool, writeTool } from "../src/tools/files.mjs";
import { applyPatch } from "../src/tools/patch.mjs";
import { globTool } from "../src/tools/search.mjs";
import {
  assertHtmlParseSize,
  isBlockedPort,
  runHtmlWorker,
  safeFetch,
} from "../src/tools/web.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("webfetch port guards & worker_threads HTML isolation", () => {
  it("blocks restricted non-HTTP ports and allows standard HTTP/HTTPS ports", () => {
    for (const p of [0, 22, 25, 3306, 5432, 6379, 27017, 65536, -1]) {
      assert.equal(isBlockedPort(p), true, `port ${p} should be blocked`);
    }
    for (const p of [80, 443, 8080, 8443]) {
      assert.equal(isBlockedPort(p), false, `port ${p} should be allowed`);
    }
  });

  it("rejects safeFetch to restricted ports before DNS/network access", async () => {
    await assert.rejects(
      () => safeFetch("http://example.com:6379/"),
      /restricted port 6379/i,
    );
    await assert.rejects(
      () => safeFetch("https://example.com:22/"),
      /restricted port 22/i,
    );
  });

  it("rejects oversized HTML payloads via assertHtmlParseSize", () => {
    assert.doesNotThrow(() => assertHtmlParseSize("<p>ok</p>", 1024));
    assert.throws(
      () => assertHtmlParseSize("a".repeat(2048), 1024),
      /exceeds parser safety limit/i,
    );
  });

  it("parses HTML into markdown and plain text inside worker_threads", async () => {
    const html = "<html><head><title>Demo</title></head><body><script>evil()</script><article><h1>Hello</h1><p>World content here.</p></article></body></html>";
    const textRes = await runHtmlWorker({ mode: "text", html }, 5000);
    assert.equal(textRes.ok, true);
    assert.match(textRes.text, /Hello/);
    assert.match(textRes.text, /World content here/);
    assert.doesNotMatch(textRes.text, /evil/);

    const mdRes = await runHtmlWorker({ mode: "markdown", html, url: "https://example.com/demo" }, 5000);
    assert.equal(mdRes.ok, true);
    assert.match(mdRes.header, /URL: https:\/\/example\.com\/demo/);
  });
});

describe("workspace, file encoding, patch, and glob hardening", () => {
  it("rejects non-UTF-8 files in writeTool, editTool, and applyPatch", () => {
    const dir = makeTempDir("amcp-enc-");
    try {
      const ws = new Workspace(dir);
      const cfg = { max_read_bytes: 1024 * 1024 };
      const gbkPath = path.join(dir, "gbk.txt");
      // Invalid UTF-8 byte sequence (GBK bytes for "中文")
      fs.writeFileSync(gbkPath, Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));

      assert.throws(
        () => writeTool(ws, cfg, { path: "gbk.txt", content: "new content" }),
        /non-UTF-8/i,
      );
      assert.throws(
        () => editTool(ws, cfg, { path: "gbk.txt", oldString: "a", newString: "b" }),
        /non-UTF-8/i,
      );
      const patchText = [
        "*** Begin Patch",
        "*** Update File: gbk.txt",
        "@@",
        "-a",
        "+b",
        "*** End Patch",
      ].join("\n");
      assert.throws(
        () => applyPatch(ws, cfg, patchText),
        /non-UTF-8/i,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects duplicate target paths within a single patch", () => {
    const dir = makeTempDir("amcp-patch-dup-");
    try {
      const ws = new Workspace(dir);
      const cfg = { max_read_bytes: 1024 * 1024 };
      fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n", "utf8");
      const dupPatch = [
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
      ].join("\n");
      assert.throws(
        () => applyPatch(ws, cfg, dupPatch),
        /Duplicate patch target/i,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes paths in Workspace.isWithin against workspace root", () => {
    const dir = makeTempDir("amcp-ws-");
    try {
      const ws = new Workspace(dir);
      assert.equal(ws.isWithin(path.join(dir, "sub", "file.txt")), true);
      assert.equal(ws.isWithin(path.join(dir, "..", "outside.txt")), false);
      assert.equal(ws.isWithin(`${dir}..sibling`), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps globTool directory traversal at maxEntries", () => {
    const dir = makeTempDir("amcp-glob-");
    try {
      for (let i = 0; i < 15; i += 1) {
        fs.writeFileSync(path.join(dir, `f${i}.txt`), "x", "utf8");
      }
      const ws = new Workspace(dir);
      const res = globTool(ws, { pattern: "*.txt", maxEntries: 5 });
      assert.match(res.content[0].text, /scan capped at 5 entries/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OAuth PKCE charset and /token rate limit", () => {
  it("enforces RFC 7636 unreserved character set in verifyPkceS256", () => {
    const validVerifier = "a".repeat(43);
    const validChallenge = crypto.createHash("sha256").update(validVerifier, "ascii").digest("base64url");
    assert.equal(verifyPkceS256(validVerifier, validChallenge), true);

    const invalidVerifier = "a".repeat(42) + " ";
    const matchingChallenge = crypto.createHash("sha256").update(invalidVerifier, "ascii").digest("base64url");
    assert.equal(verifyPkceS256(invalidVerifier, matchingChallenge), false);
  });

  it("rate-limits /token floods with 429 temporarily_unavailable", async () => {
    const store = {
      issuer: "https://example.test",
      resource: "https://example.test/mcp",
      prune() {},
      authenticate() { return null; },
    };
    const audit = { log() {} };
    const makeRes = () => {
      const headers = {};
      return {
        statusCode: 200,
        headers,
        body: "",
        once() {},
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
        writeHead(code, h = {}) { this.statusCode = code; Object.assign(headers, h); },
        end(chunk = "") { this.body = String(chunk); },
      };
    };
    const makeReq = () => ({
      method: "POST",
      url: "/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      socket: { remoteAddress: "127.0.0.1" },
      async *iterator() {
        yield Buffer.from("grant_type=authorization_code");
      },
    });
    const tokenUrl = new URL("https://example.test/token");

    let lastStatus = 0;
    for (let i = 0; i < 121; i += 1) {
      const res = makeRes();
      await handleOAuthRequest(makeReq(), res, tokenUrl, { authStore: store, audit });
      lastStatus = res.statusCode;
    }
    assert.equal(lastStatus, 429);
  });
});
