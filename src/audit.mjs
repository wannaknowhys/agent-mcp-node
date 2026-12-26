// Append-only JSONL audit logger with automatic secret/token redaction
// and size + daily UTC rotation with retention pruning.

import fs from "node:fs";
import path from "node:path";

const AUDIT_KEY_RE = /(token|bearer|secret|password|passwd|authorization|cookie|api[_-]?key|credential)/i;
const MAX_STRING_LEN = 500;
export const MAX_AUDIT_EVENT_BYTES = 16 * 1024;

const REDACTED = "[REDACTED]";

// Sensitive object key names (exact or prefixed snake/kebab/camelCase).
const SENSITIVE_KEY_RE = /^(?:(?:[a-z0-9_-]*[_-])?(?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization|cookie|set[_-]?cookie|private[_-]?key|session[_-]?id|bearer|credential(?:s)?)|auth|apiKey|accessToken|refreshToken|idToken|clientSecret|privateKey|sessionId|authToken|secretKey|dbPassword|sessionToken)$/i;

// Ordered patterns for scrubbing credentials/tokens from strings.
const SECRET_PATTERNS = [
  // PEM private keys
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // Authorization headers / Bearer tokens
  /\b(Bearer\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(Basic\s+)(?!\[REDACTED\])[A-Za-z0-9+/=]{8,}/gi,
  // JWTs (header.payload.signature)
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  // Well-known provider tokens (OpenAI, Anthropic, GitHub, GitLab, Google, AWS, Slack, HF, npm)
  /\b(?:sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,})\b/g,
  // URL embedded credentials: scheme://user:pass@host
  /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)(?!\[REDACTED\])([^/\s@]+)(@)/gi,
  // JSON-style secret fields: "token": "value"
  /("(?:(?:[a-z0-9_-]*[_-])?(?:password|passwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization|cookie|private[_-]?key)|apiKey|accessToken|refreshToken|idToken|clientSecret|privateKey|authToken|secretKey)"\s*:\s*")(?!\[REDACTED\])([^"\r\n]{1,})(")/gi,
  // Key=value or Key: value pairs (env vars, headers, query strings)
  /(\b(?:(?:[A-Za-z0-9_-]*[_-])?(?:password|passwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|authorization|cookie|set-cookie|private[_-]?key)|apiKey|accessToken|refreshToken|clientSecret|privateKey|authToken|secretKey)\s*[:=]\s*["']?)(?!\[REDACTED\])([^\s"',;}\r\n]{4,})(["']?)/gi,
  // OAuth values may be bare, embedded in filenames, or end in '-' / '_'.
  /amcp-(?:access|refresh|secret|client|code)-[A-Za-z0-9_-]+/gi,
];

export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_AUDIT_MAX_FILES = 14;

function utcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Only the audit sink applies size limits. Shared records retain their full
// structure and explicit tool results never pass through this walker.
function sanitize(input, audit = false, depth = 0) {
  let redactions = 0;
  let remaining = 256;
  const seen = new WeakSet();

  function scrubString(str) {
    if (audit && str.length > MAX_AUDIT_EVENT_BYTES) return "[truncated]";
    let out = str;
    for (const re of SECRET_PATTERNS) {
      out = out.replace(re, (_match, ...args) => {
        redactions++;
        // Drop replace()'s trailing offset and original string.
        const [prefix = "", , suffix = ""] = args.slice(0, -2);
        return prefix + REDACTED + suffix;
      });
    }
    return audit && out.length > MAX_STRING_LEN
      ? out.slice(0, MAX_STRING_LEN) + "... [len=" + out.length + "]" : out;
  }

  function walk(val, level) {
    if (audit && level > 6) return "[truncated]";
    if (typeof val === "string") return scrubString(val);
    if (val == null || typeof val === "boolean" || typeof val === "number") return val;
    if (typeof val !== "object") return audit ? scrubString(String(val)) : val;
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    if (Array.isArray(val)) {
      let result;
      if (!audit) {
        result = val.map(item => walk(item, level + 1));
      } else {
        result = [];
        for (let i = 0; i < Math.min(val.length, 50) && remaining > 0; i++) {
          remaining--;
          result.push(walk(val[i], level + 1));
        }
      }
      // Ancestor-only cycle detection: a shared (non-circular) reference
      // elsewhere in the record must be walked again, not marked Circular.
      seen.delete(val);
      return result;
    }
    const out = {};
    for (const k in val) {
      if (!Object.hasOwn(val, k)) continue;
      if (audit && remaining-- <= 0) break;
      const safeKey = scrubString(k);
      let value;
      if (audit && (AUDIT_KEY_RE.test(k) || SENSITIVE_KEY_RE.test(k))) {
        value = "[redacted]";
      } else {
        const v = val[k];
        if (SENSITIVE_KEY_RE.test(k) && v != null && v !== "") {
          if (v !== REDACTED) redactions++;
          value = REDACTED;
        } else {
          value = walk(v, level + 1);
        }
      }
      Object.defineProperty(out, safeKey, { value, enumerable: true, writable: true, configurable: true });
    }
    seen.delete(val);
    return out;
  }
  return { value: walk(input, depth), redactions };
}

export function redactSecretsWithCount(input) {
  return sanitize(input);
}

export function redactSecrets(input) {
  return sanitize(input).value;
}

export function sanitizeForAudit(value, depth = 0) {
  return sanitize(value, true, depth).value;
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
    // Zero disables size rotation or archive pruning respectively.
    this.closed = false;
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
        process.stderr.write(`[audit] failed to stat log: ${err.code ?? "error"}\n`);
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
      process.stderr.write(`[audit] failed to list log directory for pruning: ${err.code ?? "error"}\n`);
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
          process.stderr.write(`[audit] failed to prune old log ${archives[i].name}: ${err.code ?? "error"}\n`);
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
        process.stderr.write(`[audit] failed to rotate log: ${err.code ?? "error"}\n`);
      }
    }
  }

  close() {
    this.closed = true;
  }

  log(entry) {
    if (this.closed || !this.filePath) return;
    try {
      const nowDate = this._now();
      const todayKey = utcDateKey(nowDate);
      const ts = nowDate.toISOString();
      const record = { ...sanitizeForAudit(entry), ts };
      let line = JSON.stringify(record) + "\n";
      if (Buffer.byteLength(line) > MAX_AUDIT_EVENT_BYTES) {
        const event = typeof record.event === "string" ? record.event : "oversize";
        line = JSON.stringify({ ts, event, truncated: true }) + "\n";
      }
      const lineBytes = Buffer.byteLength(line);
      this._rotateIfNeeded(todayKey, lineBytes);
      fs.appendFileSync(this.filePath, line, "utf8");
      if (this._activeDate === null) {
        this._activeDate = todayKey;
      }
      this._activeSize += lineBytes;
    } catch (err) {
      // Never crash a request due to audit disk failure, but surface to stderr.
      process.stderr.write(`[audit] failed to write log: ${err.code ?? "error"}\n`);
    }
  }
}
