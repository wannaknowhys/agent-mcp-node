// Append-only JSONL audit logger with automatic secret/token argument redaction.

import fs from "node:fs";
import path from "node:path";

const SENSITIVE_KEY_RE = /(token|bearer|secret|password|passwd|authorization|cookie|api[_-]?key|credential)/i;
const MAX_STRING_LEN = 500;

export function sanitizeForAudit(value, depth = 0) {
  if (depth > 6) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > MAX_STRING_LEN
      ? `${value.slice(0, MAX_STRING_LEN)}... [len=${value.length}]`
      : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeForAudit(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = sanitizeForAudit(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export class AuditLogger {
  constructor(filePath) {
    this.filePath = filePath || null;
    if (this.filePath) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    }
  }

  log(entry) {
    if (!this.filePath) return;
    const record = {
      ts: new Date().toISOString(),
      ...sanitizeForAudit(entry),
    };
    try {
      fs.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, "utf8");
    } catch (err) {
      // Never crash a request due to audit disk failure, but surface to stderr.
      process.stderr.write(`[audit] failed to write log: ${err.message}\n`);
    }
  }
}
