// Append-only JSONL audit logger with automatic secret/token redaction
// and size + daily UTC rotation with retention pruning.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SENSITIVE_KEY_RE = /(token|bearer|secret|password|passwd|authorization|cookie|api[_-]?key|credential)/i;
const MAX_STRING_LEN = 500;

export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_AUDIT_MAX_FILES = 14;

export function summarizeTextForAudit(text) {
  if (typeof text !== "string") return text;
  const bytes = Buffer.byteLength(text, "utf8");
  const digest = crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
  return `[redacted text: ${bytes} bytes, sha256=${digest}]`;
}

const URL_SENSITIVE_PARAM_RE = /(token|bearer|secret|password|passwd|auth|cookie|key|credential|sig|signature|jwt)/i;

export function redactUrlSecrets(rawUrl) {
  if (typeof rawUrl !== "string") return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username) parsed.username = "redacted";
    if (parsed.password) parsed.password = "redacted";
    for (const key of [...parsed.searchParams.keys()]) {
      if (URL_SENSITIVE_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, "[redacted]");
      }
    }
    return parsed.toString();
  } catch {
    return redactInlineSecrets(rawUrl);
  }
}

export function redactInlineSecrets(text) {
  if (typeof text !== "string") return text;
  let out = text;
  // Authorization header values (Bearer / Basic)
  out = out.replace(/\b(Bearer|Basic)\s+[^\s'"]{8,}/gi, "$1 [redacted]");
  // JWT tokens (three base64url segments starting with eyJ)
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted:jwt]");
  // Well-known API token prefixes
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted:key]");
  // Sensitive URL query parameters (e.g. ?token=... or &api_key=...)
  out = out.replace(
    /([?&])([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|key|auth|sig|signature|jwt)[A-Za-z0-9_.-]*)=([^&\s'"]+)/gi,
    "$1$2=[redacted]",
  );
  // Inline key=value secret assignments (stop at '&' so adjacent URL query params are preserved)
  out = out.replace(
    /\b(password|passwd|secret|token|api[_-]?key|client[_-]?secret)\s*([=:])\s*(['"]?)[^\s'"&]{6,}\3/gi,
    "$1$2[redacted]",
  );
  return out;
}

/**
 * Redact high-risk tool argument bodies before writing to audit log.
 */
export function sanitizeToolArgsForAudit(toolName, args) {
  if (!args || typeof args !== "object") return args;
  const copy = { ...args };
  if (toolName === "write" && typeof copy.content === "string") {
    copy.content = summarizeTextForAudit(copy.content);
  } else if (toolName === "edit") {
    if (typeof copy.oldString === "string") copy.oldString = summarizeTextForAudit(copy.oldString);
    if (typeof copy.newString === "string") copy.newString = summarizeTextForAudit(copy.newString);
  } else if (toolName === "patch" && typeof copy.patchText === "string") {
    copy.patchText = summarizeTextForAudit(copy.patchText);
  } else if (toolName === "shell" && typeof copy.command === "string") {
    copy.command = redactInlineSecrets(copy.command);
  } else if (toolName === "webfetch" && typeof copy.url === "string") {
    copy.url = redactUrlSecrets(copy.url);
  } else if (toolName === "websearch" && typeof copy.query === "string") {
    copy.query = redactInlineSecrets(copy.query);
  } else if (
    toolName === "computer" &&
    (copy.op === "key-type" || copy.op === "clipboard-set") &&
    copy.params &&
    typeof copy.params === "object" &&
    typeof copy.params.text === "string"
  ) {
    copy.params = { ...copy.params, text: summarizeTextForAudit(copy.params.text) };
  }
  return copy;
}

function utcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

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
  constructor(
    filePath,
    {
      maxBytes = DEFAULT_AUDIT_MAX_BYTES,
      rotateDaily = true,
      maxFiles = DEFAULT_AUDIT_MAX_FILES,
      now = () => new Date(),
    } = {},
  ) {
    this.filePath = filePath || null;
    this.maxBytes = Number.isFinite(maxBytes) ? Math.max(0, maxBytes) : DEFAULT_AUDIT_MAX_BYTES;
    this.rotateDaily = Boolean(rotateDaily);
    this.maxFiles = Number.isFinite(maxFiles) ? Math.max(0, Math.floor(maxFiles)) : DEFAULT_AUDIT_MAX_FILES;
    this._now = now;
    this._activeSize = 0;
    this._activeDate = null;

    if (this.filePath) {
      this._dir = path.dirname(this.filePath);
      this._ext = path.extname(this.filePath);
      this._stem = path.basename(this.filePath, this._ext);
      this._archiveRe = new RegExp(
        `^${escapeRegExp(this._stem)}\\.(\\d{4}-\\d{2}-\\d{2})(?:\\.(\\d+))?${escapeRegExp(this._ext)}$`,
      );
      fs.mkdirSync(this._dir, { recursive: true });
      this._syncExistingState();
    }
  }

  _syncExistingState() {
    try {
      const st = fs.statSync(this.filePath);
      this._activeSize = st.size;
      this._activeDate = st.size > 0 ? utcDateKey(st.mtime) : null;
    } catch (err) {
      if (err?.code !== "ENOENT") {
        process.stderr.write(`[audit] failed to stat log: ${err.message}\n`);
      }
      this._activeSize = 0;
      this._activeDate = null;
    }
  }

  _nextArchivePath(dateKey) {
    const baseCandidate = path.join(this._dir, `${this._stem}.${dateKey}${this._ext}`);
    if (!fs.existsSync(baseCandidate)) return baseCandidate;
    let seq = 1;
    while (true) {
      const candidate = path.join(this._dir, `${this._stem}.${dateKey}.${seq}${this._ext}`);
      if (!fs.existsSync(candidate)) return candidate;
      seq += 1;
    }
  }

  _pruneArchives() {
    if (this.maxFiles <= 0) return;
    let entries;
    try {
      entries = fs.readdirSync(this._dir);
    } catch (err) {
      process.stderr.write(`[audit] failed to list log directory for pruning: ${err.message}\n`);
      return;
    }

    const archives = [];
    for (const name of entries) {
      const m = this._archiveRe.exec(name);
      if (!m) continue;
      archives.push({
        name,
        dateKey: m[1],
        seq: m[2] ? Number(m[2]) : 0,
      });
    }
    if (archives.length <= this.maxFiles) return;

    archives.sort((a, b) => {
      if (a.dateKey !== b.dateKey) return a.dateKey < b.dateKey ? -1 : 1;
      return a.seq - b.seq;
    });

    const excess = archives.length - this.maxFiles;
    for (let i = 0; i < excess; i += 1) {
      const target = path.join(this._dir, archives[i].name);
      try {
        fs.unlinkSync(target);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          process.stderr.write(`[audit] failed to prune old log ${archives[i].name}: ${err.message}\n`);
        }
      }
    }
  }

  _rotateIfNeeded(todayKey, incomingBytes) {
    if (this._activeSize <= 0) return;
    const dateRolled = this.rotateDaily && this._activeDate !== null && this._activeDate !== todayKey;
    const sizeExceeded = this.maxBytes > 0 && this._activeSize + incomingBytes > this.maxBytes;
    if (!dateRolled && !sizeExceeded) return;

    const archiveDate = this._activeDate || todayKey;
    const archivePath = this._nextArchivePath(archiveDate);
    try {
      fs.renameSync(this.filePath, archivePath);
      this._activeSize = 0;
      this._activeDate = todayKey;
      this._pruneArchives();
    } catch (err) {
      if (err?.code === "ENOENT") {
        this._activeSize = 0;
        this._activeDate = todayKey;
      } else {
        process.stderr.write(`[audit] failed to rotate log: ${err.message}\n`);
      }
    }
  }

  log(entry) {
    if (!this.filePath) return;
    const nowDate = this._now();
    const todayKey = utcDateKey(nowDate);
    const record = {
      ts: nowDate.toISOString(),
      ...sanitizeForAudit(entry),
    };
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");

    try {
      this._rotateIfNeeded(todayKey, lineBytes);
      fs.appendFileSync(this.filePath, line, "utf8");
      if (this._activeDate === null) {
        this._activeDate = todayKey;
      }
      this._activeSize += lineBytes;
    } catch (err) {
      // Never crash a request due to audit disk failure, but surface to stderr.
      process.stderr.write(`[audit] failed to write log: ${err.message}\n`);
    }
  }
}
