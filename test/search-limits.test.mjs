import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/tools/workspace.mjs";
import { globTool, grepTool } from "../src/tools/search.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "search-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return new Workspace(root);
}

test("dot-dot prefix is valid but parent traversal is not", t => {
  const ws = fixture(t);
  fs.mkdirSync(ws.resolve("..foo"));
  fs.writeFileSync(ws.resolve("..foo/a.txt"), "ok");
  assert.throws(() => ws.resolve(".."), /outside/);
  assert.throws(() => ws.resolve("../sibling"), /outside/);
  const result = globTool(ws, { path: "..foo", pattern: "**/*.txt" });
  assert.match(result.content[0].text, /\.\.foo\/a.txt/);
});

test("glob retains newest files across batches and counts all matches", t => {
  const ws = fixture(t);
  for (let i = 0; i < 512; i++) {
    const file = path.join(ws.root, i + ".txt");
    fs.writeFileSync(file, "");
    fs.utimesSync(file, 100000 + i, 100000 + i);
  }
  const result = globTool(ws, { pattern: "*.txt", limit: 2 });
  assert.match(result.content[0].text, /511\.txt\n510\.txt\n.*512 matches/);
});

test("JS search supports literal, line numbers, include and output limits", async t => {
  const ws = fixture(t);
  fs.writeFileSync(ws.resolve("a.txt"), "abc\r\n[x]" + "x".repeat(500000));
  fs.writeFileSync(ws.resolve("b.log"), "[x]");
  const js = { useRipgrep: false };
  const args = { pattern: "[X]", caseSensitive: false, literal: true, include: "*.txt", limit: 1 };
  for (const options of [js, {}]) {
    const result = await grepTool(ws, args, options);
    assert.match(result.content[0].text, /a.txt:2: \[x\]/);
    assert.ok(result.content[0].text.length < 650);
  }
  await assert.rejects(grepTool(ws, { pattern: "[" }, js), /Invalid regex/);
});

test("one expensive regex on a single line cannot block the event loop", async t => {
  const ws = fixture(t);
  fs.writeFileSync(ws.resolve("a.txt"), "a".repeat(10000) + "!");
  let ticks = 0;
  const timer = setInterval(() => ticks++, 10);
  t.after(() => clearInterval(timer));
  const start = Date.now();
  const result = await grepTool(ws, { pattern: "^(a+)+$", path: "a.txt" },
    { useRipgrep: false, timeoutMs: 350 });
  assert.match(result.content[0].text, /timed out/);
  assert.ok(ticks > 3 && Date.now() - start < 2000);
});
