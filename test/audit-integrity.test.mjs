import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuditLogger, MAX_AUDIT_EVENT_BYTES, sanitizeForAudit, redactSecretsWithCount } from "../src/audit.mjs";
import { readTool } from "../src/tools/files.mjs";
import { Workspace } from "../src/tools/workspace.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-integrity-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "audit.jsonl") };
}

test("shared and audit records redact embedded OAuth values in text and keys, without altering explicit reads", t => {
  const { dir, file } = fixture(t);
  const values = ["access", "refresh", "secret", "client"].map(kind => "amcp-" + kind + "-SYNTHETIC_9-");
  const message = values.join(" / ") + " file_" + values[0] + ".txt Bearer SYNTHETIC0123456789";
  const original = { note: message, [values[2]]: "field", nested: { password: "SYNTHETIC" } };
  const result = redactSecretsWithCount(original);
  assert.ok(result.redactions >= 8);
  assert.equal(redactSecretsWithCount(result.value).redactions, 0);
  assert.ok(!JSON.stringify(result.value).includes("SYNTHETIC"));
  const logger = new AuditLogger(file);
  logger.log(original);
  logger.log({ event: "tool_call", client_id: values[3], details: "x".repeat(480) + values[2] });
  const log = fs.readFileSync(file, "utf8");
  assert.ok(!log.includes("SYNTHETIC"));
  assert.ok(!log.includes("amcp-"));
  assert.equal(original.note, message);
  fs.writeFileSync(path.join(dir, "source.txt"), message);
  const response = readTool(new Workspace(dir), { max_read_bytes: 4096 }, { path: "source.txt" });
  assert.ok(response.content[0].text.includes(message));
});

test("shared references are walked again while true cycles stay bounded", () => {
  const shared = { note: "amcp-access-SYNTHETIC_9-", count: 1 };
  const value = { first: shared, list: [shared, shared] };
  value.self = value;
  const result = redactSecretsWithCount(value);
  assert.equal(result.value.first.count, 1);
  assert.equal(result.value.list[0].count, 1);
  assert.equal(result.value.list[1].count, 1);
  assert.equal(result.value.self, "[Circular]");
  assert.ok(!JSON.stringify(result.value).includes("SYNTHETIC"));
});

test("audit bounds width, depth and encoded line bytes even with cycles and oversized keys", t => {
  const { file } = fixture(t);
  const logger = new AuditLogger(file);
  const entry = { event: "wide" };
  entry.self = entry;
  for (let i = 0; i < 500; i++) entry["row" + i] = "界".repeat(600);
  assert.ok(Object.keys(sanitizeForAudit(entry)).length <= 256);
  logger.log(entry);
  logger.log({ event: "large", ["k".repeat(50000)]: 3n, note: "x".repeat(50000) });
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).truncated, true);
  for (const line of lines) assert.ok(Buffer.byteLength(line + "\n") <= MAX_AUDIT_EVENT_BYTES);
});

test("zero limits disable size rotation and pruning independently of daily rotation and close", t => {
  const { file, dir } = fixture(t);
  let now = new Date("2026-01-01T00:00:00Z");
  const logger = new AuditLogger(file, { maxBytes: 0, maxFiles: 0, now: () => now });
  for (let i = 0; i < 4; i++) {
    logger.log({ event: "one" });
    logger.log({ event: "two" });
    now = new Date(+now + 86400000);
  }
  assert.equal(fs.readdirSync(dir).length, 4);
  logger.close();
  logger.close();
  assert.equal(logger.closed, true);
  logger.log({ event: "closed" });
  assert.equal(fs.readdirSync(dir).length, 4);
  assert.ok(!fs.readFileSync(file, "utf8").includes("closed"));
});
