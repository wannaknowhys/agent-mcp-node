// Workspace path sandboxing, text encoding preservation, atomic writes, and unified diff helpers.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class ToolError extends Error {
  constructor(message) {
    super(message);
    this.name = "ToolError";
  }
}

const IS_WIN = process.platform === "win32";

function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve symlinks for the deepest existing ancestor of a path so symlink escapes
 * cannot bypass workspace confinement even when the leaf does not exist yet.
 */
function resolveRealPathWithMissingTail(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingParts = [];
  let current = resolved;

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingParts.unshift(path.basename(current));
    current = parent;
  }

  let realBase;
  try {
    realBase = fs.realpathSync.native(current);
  } catch {
    realBase = fs.realpathSync(current);
  }
  return missingParts.length > 0 ? path.join(realBase, ...missingParts) : realBase;
}

export class Workspace {
  constructor(root, allowOutside = false) {
    const abs = path.resolve(root ?? ".");
    if (fs.existsSync(abs)) {
      try {
        this.root = fs.realpathSync.native(abs);
      } catch {
        this.root = fs.realpathSync(abs);
      }
    } else {
      this.root = abs;
    }
    this.allowOutside = Boolean(allowOutside);
    this._rootCmp = normalizeForCompare(this.root);
  }

  isWithin(targetPath) {
    const cmp = normalizeForCompare(resolveRealPathWithMissingTail(targetPath));
    if (cmp === this._rootCmp) return true;
    const rel = path.relative(this._rootCmp, cmp);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  }

  resolve(rawPath, { mustExist = false, allowRoot = true } = {}) {
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      throw new ToolError("Path must be a non-empty string.");
    }

    let expanded = rawPath.trim();
    if (expanded === "~") {
      expanded = os.homedir();
    } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
      expanded = path.join(os.homedir(), expanded.slice(2));
    }

    const candidate = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(this.root, expanded);

    const resolved = resolveRealPathWithMissingTail(candidate);

    if (!this.allowOutside && !this.isWithin(resolved)) {
      throw new ToolError(
        `Path '${rawPath}' resolves outside workspace root '${this.root}'.`,
      );
    }

    if (!allowRoot && normalizeForCompare(resolved) === this._rootCmp) {
      throw new ToolError(`Operation is not allowed on workspace root '${this.root}'.`);
    }

    if (mustExist && !fs.existsSync(resolved)) {
      throw new ToolError(`Path not found: ${rawPath}`);
    }

    return resolved;
  }

  display(targetPath) {
    const resolved = path.resolve(targetPath);
    if (this.isWithin(resolved)) {
      const rel = path.relative(this.root, resolved);
      return rel ? rel.split(path.sep).join("/") : ".";
    }
    return resolved.split(path.sep).join("/");
  }
}

const BOM_UTF8 = Buffer.from([0xef, 0xbb, 0xbf]);
const BOM_UTF16LE = Buffer.from([0xff, 0xfe]);
const BOM_UTF16BE = Buffer.from([0xfe, 0xff]);
const BOM_UTF32LE = Buffer.from([0xff, 0xfe, 0x00, 0x00]);
const BOM_UTF32BE = Buffer.from([0x00, 0x00, 0xfe, 0xff]);

function hasPrefix(buf, prefix) {
  if (buf.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (buf[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Heuristic binary detector matching Python agent-mcp semantics:
 * BOM-marked Unicode and BOM-less UTF-16 are treated as text; other NUL bytes are binary.
 */
export function looksBinary(buf) {
  if (!buf || buf.length === 0) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192));

  if (
    hasPrefix(sample, BOM_UTF8) ||
    hasPrefix(sample, BOM_UTF32LE) ||
    hasPrefix(sample, BOM_UTF32BE) ||
    hasPrefix(sample, BOM_UTF16LE) ||
    hasPrefix(sample, BOM_UTF16BE)
  ) {
    return false;
  }

  if (!sample.includes(0)) return false;

  // Check BOM-less UTF-16LE / UTF-16BE pattern.
  if (sample.length >= 4) {
    const pairs = Math.floor(sample.length / 2);
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < pairs * 2; i += 2) {
      if (sample[i] === 0) evenZeros += 1;
      if (sample[i + 1] === 0) oddZeros += 1;
    }
    const evenRatio = evenZeros / pairs;
    const oddRatio = oddZeros / pairs;
    if ((oddRatio > 0.3 && evenRatio < 0.05) || (evenRatio > 0.3 && oddRatio < 0.05)) {
      return false;
    }
  }

  return true;
}

function swap16(buf) {
  const len = buf.length - (buf.length % 2);
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 2) {
    out[i] = buf[i + 1];
    out[i + 1] = buf[i];
  }
  return out;
}

export function decodeText(buf) {
  let bom = Buffer.alloc(0);
  let encoding = "utf-8";
  let payload = buf;

  if (hasPrefix(buf, BOM_UTF8)) {
    bom = BOM_UTF8;
    encoding = "utf-8";
    payload = buf.subarray(3);
  } else if (hasPrefix(buf, BOM_UTF16LE) && !hasPrefix(buf, BOM_UTF32LE)) {
    bom = BOM_UTF16LE;
    encoding = "utf-16le";
    payload = buf.subarray(2);
  } else if (hasPrefix(buf, BOM_UTF16BE)) {
    bom = BOM_UTF16BE;
    encoding = "utf-16be";
    payload = buf.subarray(2);
  } else if (buf.length >= 4 && buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
    const sample = buf.subarray(0, Math.min(buf.length, 8192));
    const pairs = Math.floor(sample.length / 2);
    let evenZeros = 0;
    let oddZeros = 0;
    for (let i = 0; i < pairs * 2; i += 2) {
      if (sample[i] === 0) evenZeros += 1;
      if (sample[i + 1] === 0) oddZeros += 1;
    }
    if (oddZeros / pairs > 0.3 && evenZeros / pairs < 0.05) {
      encoding = "utf-16le";
    } else if (evenZeros / pairs > 0.3 && oddZeros / pairs < 0.05) {
      encoding = "utf-16be";
    }
  }

  let text;
  if (encoding === "utf-16le") {
    text = payload.toString("utf16le");
  } else if (encoding === "utf-16be") {
    text = swap16(payload).toString("utf16le");
  } else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    } catch {
      encoding = "latin1";
      text = payload.toString("latin1");
    }
  }

  let newline = "\n";
  if (text.includes("\r\n")) {
    newline = "\r\n";
  } else if (text.includes("\r")) {
    newline = "\r";
  }
  const hadFinalNewline = text.endsWith("\n") || text.endsWith("\r");

  return { text, bom, encoding, newline, hadFinalNewline };
}

export function encodeText(text, { bom = Buffer.alloc(0), encoding = "utf-8" } = {}) {
  let body;
  if (encoding === "utf-16le") {
    body = Buffer.from(text, "utf16le");
  } else if (encoding === "utf-16be") {
    body = swap16(Buffer.from(text, "utf16le"));
  } else if (encoding === "latin1") {
    body = Buffer.from(text, "latin1");
  } else {
    body = Buffer.from(text, "utf8");
  }
  return bom && bom.length > 0 ? Buffer.concat([bom, body]) : body;
}

export function normalizeNewlines(text) {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreNewlines(text, newline) {
  if (!newline || newline === "\n") return text;
  return text.replace(/\n/g, newline);
}

export function readBytes(filePath, maxBytes) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    throw new ToolError(`Cannot stat '${filePath}': ${err.message}`);
  }
  if (!stat.isFile()) {
    throw new ToolError(`Not a regular file: ${filePath}`);
  }
  if (Number.isFinite(maxBytes) && stat.size > maxBytes) {
    throw new ToolError(
      `File size (${stat.size} bytes) exceeds limit (${maxBytes} bytes).`,
    );
  }
  return fs.readFileSync(filePath);
}

/**
 * Atomically write bytes via temp file + fsync + rename in the target directory.
 */
export function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.tmp-agent-mcp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");

  let existingMode = null;
  if (process.platform !== "win32") {
    try {
      existingMode = fs.statSync(filePath).mode & 0o777;
    } catch {
      // Target does not exist yet.
    }
  }

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx", existingMode ?? 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    if (existingMode !== null) {
      fs.fchmodSync(fd, existingMode);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore unlink error during cleanup.
    }
    throw err;
  }
}

function splitLinesKeepEmpty(text) {
  if (text === "") return [];
  const norm = normalizeNewlines(text);
  const parts = norm.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

const MAX_MYERS_D = 500;

/**
 * Compute a compact line-level Myers diff edit script:
 * returns array of { type: "=" | "-" | "+", line: string }.
 * Strips common prefix/suffix and bounds max edit distance to cap memory (< 2 MB).
 */
function diffLines(a, b) {
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const n = midA.length;
  const m = midB.length;

  const wrapResult = (midEdits) => {
    const out = [];
    for (let i = 0; i < prefix; i += 1) out.push({ type: "=", line: a[i] });
    for (const e of midEdits) out.push(e);
    for (let i = a.length - suffix; i < a.length; i += 1) out.push({ type: "=", line: a[i] });
    return out;
  };

  if (n === 0 && m === 0) return wrapResult([]);
  if (n === 0) return wrapResult(midB.map((line) => ({ type: "+", line })));
  if (m === 0) return wrapResult(midA.map((line) => ({ type: "-", line })));

  const fallback = () => {
    const out = [];
    for (const line of midA) out.push({ type: "-", line });
    for (const line of midB) out.push({ type: "+", line });
    return wrapResult(out);
  };

  const maxD = Math.min(n + m, MAX_MYERS_D);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace = [];

  let found = false;
  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && midA[x] === midB[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
    if (found) break;
  }

  if (!found) {
    return fallback();
  }

  const edits = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    const prev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prev[k - 1 + offset] < prev[k + 1 + offset])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      edits.push({ type: "=", line: midA[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (x === prevX) {
      edits.push({ type: "+", line: midB[y - 1] });
      y -= 1;
    } else {
      edits.push({ type: "-", line: midA[x - 1] });
      x -= 1;
    }
  }
  while (x > 0 && y > 0) {
    edits.push({ type: "=", line: midA[x - 1] });
    x -= 1;
    y -= 1;
  }
  edits.reverse();
  return wrapResult(edits);
}

export function makeUnifiedDiff(
  oldText,
  newText,
  oldLabel,
  newLabel,
  { context = 3, maxLines = 400, maxChars = 12000 } = {},
) {
  const a = splitLinesKeepEmpty(oldText);
  const b = splitLinesKeepEmpty(newText);
  const edits = diffLines(a, b);

  // Locate changed indices.
  const changed = [];
  for (let i = 0; i < edits.length; i += 1) {
    if (edits[i].type !== "=") changed.push(i);
  }
  if (changed.length === 0) return "";

  // Group into hunks separated by > 2 * context equal lines.
  const hunks = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(edits.length - 1, changed[0] + context);
  for (let i = 1; i < changed.length; i += 1) {
    const nextStart = Math.max(0, changed[i] - context);
    const nextEnd = Math.min(edits.length - 1, changed[i] + context);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  // Precompute 1-based line coordinates before each edit index.
  const oldPos = new Int32Array(edits.length + 1);
  const newPos = new Int32Array(edits.length + 1);
  let ol = 1;
  let nl = 1;
  for (let i = 0; i < edits.length; i += 1) {
    oldPos[i] = ol;
    newPos[i] = nl;
    if (edits[i].type === "=" || edits[i].type === "-") ol += 1;
    if (edits[i].type === "=" || edits[i].type === "+") nl += 1;
  }
  oldPos[edits.length] = ol;
  newPos[edits.length] = nl;

  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const [hStart, hEnd] of hunks) {
    let oldCount = 0;
    let newCount = 0;
    for (let i = hStart; i <= hEnd; i += 1) {
      if (edits[i].type === "=" || edits[i].type === "-") oldCount += 1;
      if (edits[i].type === "=" || edits[i].type === "+") newCount += 1;
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldPos[hStart] - 1) : oldPos[hStart];
    const newStart = newCount === 0 ? Math.max(0, newPos[hStart] - 1) : newPos[hStart];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let i = hStart; i <= hEnd; i += 1) {
      const prefix = edits[i].type === "=" ? " " : edits[i].type;
      out.push(`${prefix}${edits[i].line}`);
    }
  }

  let truncated = false;
  let lines = out;
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    truncated = true;
  }
  let joined = lines.join("\n");
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars);
    truncated = true;
  }
  if (truncated) {
    joined += "\n... [diff truncated]";
  }
  return joined;
}
