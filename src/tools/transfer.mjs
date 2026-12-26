// Binary file transfer store and streamed HTTP handlers (GET/POST /transfer/:tid/:fid).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ToolError } from "./workspace.mjs";

export const DEFAULT_TRANSFER_LIMITS = Object.freeze({
  max_file_bytes: 1 * 1024 ** 3,
  max_bundle_bytes: 5 * 1024 ** 3,
  max_files: 100,
  min_rate_bps: 2 * 1024 * 1024,
  idle_timeout_s: 120,
  ttl_base_s: 120,
  ttl_min_s: 300,
  ttl_max_s: 7200,
  ttl_margin: 1.5,
});

const GRACE_MS = 30_000;
const SWEEP_INTERVAL_MS = 15_000;
const CHUNK_BYTES = 256 * 1024;

export function computeTtl(totalBytes, limits = DEFAULT_TRANSFER_LIMITS) {
  const rate = Math.max(limits.min_rate_bps || DEFAULT_TRANSFER_LIMITS.min_rate_bps, 1);
  const raw = limits.ttl_base_s + (totalBytes / rate) * limits.ttl_margin;
  return Math.trunc(Math.min(Math.max(raw, limits.ttl_min_s), limits.ttl_max_s));
}

function isValidSha256(value) {
  return typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value);
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: CHUNK_BYTES });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export function parseRange(header, size) {
  if (!header) return null;
  const trimmed = String(header).trim();
  if (!trimmed.startsWith("bytes=")) {
    throw new Error("only bytes ranges are supported");
  }
  const spec = trimmed.slice("bytes=".length).trim();
  if (spec.includes(",")) {
    throw new Error("multiple ranges are not supported");
  }
  if (spec.startsWith("-")) {
    const n = Number(spec.slice(1));
    if (!Number.isInteger(n) || n <= 0) throw new Error("bad suffix range");
    const start = Math.max(size - n, 0);
    return [start, size - 1];
  }
  const dash = spec.indexOf("-");
  if (dash === -1) throw new Error("bad range");
  const startStr = spec.slice(0, dash);
  const endStr = spec.slice(dash + 1);
  const start = Number(startStr);
  const end = endStr === "" ? size - 1 : Number(endStr);
  if (!Number.isInteger(start) || !Number.isInteger(end)) throw new Error("bad range");
  if (start < 0 || start >= size || end < start) throw new Error("range not satisfiable");
  return [start, Math.min(end, size - 1)];
}

function formatContentDisposition(filePath) {
  const base = path.basename(filePath);
  const asciiFallback = base.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(base).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function getFreeBytesBestEffort(targetPath) {
  let ancestor = path.dirname(targetPath);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  try {
    if (typeof fs.statfsSync === "function") {
      const st = fs.statfsSync(ancestor);
      return Number(st.bavail) * Number(st.bsize);
    }
  } catch {
    // Ignore statfs errors on unsupported filesystems.
  }
  return null;
}

function commitStagingFile(stagingPath, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  try {
    fs.renameSync(stagingPath, targetPath);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      // Cross-device fallback (e.g. staging on C: and target on F:).
      fs.copyFileSync(stagingPath, targetPath);
      fs.unlinkSync(stagingPath);
    } else {
      throw err;
    }
  }
}

export class TransferStore {
  constructor(workspace, stagingRoot, limits = {}) {
    this.workspace = workspace;
    this.stagingRoot = path.resolve(stagingRoot);
    fs.mkdirSync(this.stagingRoot, { recursive: true });
    const { uploadGuard = null, ...limitOverrides } = limits;
    this.uploadGuard = uploadGuard;
    this.limits = { ...DEFAULT_TRANSFER_LIMITS, ...limitOverrides };
    this._byToken = new Map(); // tokenHash -> session
    this._byId = new Map(); // sessionId -> session
    this._timers = new Set();
    this._sweeper = setInterval(() => this._sweepOnce(), SWEEP_INTERVAL_MS);
    this._sweeper.unref();
  }

  close() {
    if (this._sweeper) {
      clearInterval(this._sweeper);
      this._sweeper = null;
    }
    for (const timer of this._timers) {
      clearTimeout(timer);
    }
    this._timers.clear();
  }

  _sweepOnce() {
    const now = Date.now();
    for (const session of this._byId.values()) {
      if (session.terminalAt !== null) continue;
      if (now >= session.expiresAtMs) {
        this._failSession(session, "expired");
      } else if (
        session.started &&
        now - session.lastActivityMs > this.limits.idle_timeout_s * 1000
      ) {
        this._failSession(session, "idle timeout");
      }
    }
  }

  _failSession(session, reason) {
    for (const grant of session.files.values()) {
      if (grant.status === "pending" || grant.status === "in_progress") {
        grant.status = "failed";
        grant.error = reason;
      }
    }
    this._markTerminal(session);
  }

  _markTerminal(session) {
    if (session.terminalAt !== null) return;
    session.terminalAt = Date.now();
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      this._destroy(session.sessionId);
    }, GRACE_MS);
    timer.unref();
    this._timers.add(timer);
  }

  _checkAllTerminal(session) {
    for (const grant of session.files.values()) {
      if (grant.status !== "done" && grant.status !== "failed") return;
    }
    this._markTerminal(session);
  }

  _destroy(sessionId) {
    const session = this._byId.get(sessionId);
    if (!session) return;
    this._byId.delete(sessionId);
    this._byToken.delete(session.tokenHash);
    const stagingDir = path.join(this.stagingRoot, `.transfer-${sessionId}`);
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  async issue(op, files, family = null, { bindings = [] } = {}) {
    if (op !== "download" && op !== "upload") {
      throw new ToolError("op must be 'download' or 'upload'");
    }
    if (!Array.isArray(files) || files.length === 0) {
      throw new ToolError("files must be a non-empty list");
    }
    if (files.length > this.limits.max_files) {
      throw new ToolError(`too many files: ${files.length} > ${this.limits.max_files}`);
    }

    const grants = [];
    const seen = new Set();
    let totalBytes = 0;

    for (const [entryIndex, entry] of files.entries()) {
      if (!entry || typeof entry !== "object") {
        throw new ToolError("each file entry must be an object");
      }
      const rawPath = entry.path;
      if (typeof rawPath !== "string" || !rawPath.trim()) {
        throw new ToolError("each file needs a non-empty string 'path'");
      }

      let resolved;
      let size;
      let sha;

      if (op === "download") {
        resolved = this.workspace.resolve(rawPath, { mustExist: true, allowRoot: false });
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          throw new ToolError(`not a regular file: ${rawPath}`);
        }
        size = st.size;
        if (size > this.limits.max_file_bytes) {
          throw new ToolError(
            `${rawPath} is ${size} bytes, over the per-file cap ${this.limits.max_file_bytes}`,
          );
        }
        if (entry.size !== undefined && entry.size !== null && Number(entry.size) !== size) {
          throw new ToolError(
            `size mismatch for ${rawPath}: declared ${entry.size}, actual ${size}`,
          );
        }
        const suppliedSha = entry.sha256;
        if (suppliedSha !== undefined && suppliedSha !== null && !isValidSha256(suppliedSha)) {
          throw new ToolError(`bad sha256 for ${rawPath}`);
        }
        const actualSha = await sha256File(resolved);
        if (suppliedSha && suppliedSha.toLowerCase() !== actualSha) {
          throw new ToolError(`sha256 mismatch for ${rawPath}`);
        }
        sha = actualSha;
      } else {
        resolved = this.workspace.resolve(rawPath, { mustExist: false, allowRoot: false });
        if (!isValidSha256(entry.sha256)) {
          throw new ToolError(`upload needs a valid sha256 for ${rawPath}`);
        }
        sha = entry.sha256.toLowerCase();
        size = Number(entry.size);
        if (!Number.isInteger(size) || size < 0) {
          throw new ToolError(`upload needs a non-negative integer size for ${rawPath}`);
        }
        if (size > this.limits.max_file_bytes) {
          throw new ToolError(
            `${rawPath} is ${size} bytes, over the per-file cap ${this.limits.max_file_bytes}`,
          );
        }
        const free = getFreeBytesBestEffort(resolved);
        if (free !== null && free < size) {
          throw new ToolError(`not enough free space for ${rawPath}: need ${size}, have ${free}`);
        }
      }

      const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) {
        throw new ToolError(`duplicate path in manifest: ${rawPath}`);
      }
      seen.add(key);
      totalBytes += size;

      const binding = op === "upload" ? (bindings[entryIndex] ?? null) : null;
      if (binding) {
        const boundKey =
          process.platform === "win32"
            ? path.resolve(binding.canonicalTarget).toLowerCase()
            : path.resolve(binding.canonicalTarget);
        if (boundKey !== key) {
          throw new ToolError(`upload binding target mismatch for ${rawPath}`);
        }
      }
      grants.push({
        fileId: crypto.randomUUID().replace(/-/g, ""),
        path: resolved,
        binding,
        display: this.workspace.display(resolved),
        op,
        size,
        sha256: sha,
        status: "pending",
        bytesTransferred: 0,
        error: null,
      });
    }

    if (totalBytes > this.limits.max_bundle_bytes) {
      throw new ToolError(
        `bundle total ${totalBytes} bytes is over the cap ${this.limits.max_bundle_bytes}`,
      );
    }

    const ttlSeconds = computeTtl(totalBytes, this.limits);
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const bearer = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(bearer);
    const sessionId = crypto.randomUUID();

    const fileMap = new Map(grants.map((g) => [g.fileId, g]));
    const session = {
      family,
      sessionId,
      tokenHash,
      op,
      createdAtMs: now,
      expiresAtMs,
      expiresAt,
      ttlSeconds,
      files: fileMap,
      started: false,
      lastActivityMs: now,
      terminalAt: null,
    };

    this._byToken.set(tokenHash, session);
    this._byId.set(sessionId, session);

    return {
      transfer_id: sessionId,
      bearer,
      expires_at: expiresAt,
      ttl_seconds: ttlSeconds,
      files: grants.map((g) => ({
        file_id: g.fileId,
        path: g.display,
        size: g.size,
        sha256: g.sha256,
        url: `/transfer/${sessionId}/${g.fileId}`,
      })),
    };
  }

  /**
   * Authenticate a transfer request:
   * 1. Primary path: temporary transfer-scoped bearer token (matches host.py & transfer_test.py).
   * 2. Fallback path: OAuth access token belonging to the same grant family.
   */
  _authenticate(req, transferId, authStore) {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.toLowerCase().startsWith("bearer ")) {
      return null;
    }
    const token = header.slice(7).trim();
    if (!token) return null;

    // 1. Check transfer-scoped temporary bearer.
    const tokenHash = sha256Hex(token);
    const byToken = this._byToken.get(tokenHash);
    if (byToken) {
      if (byToken.family && !authStore?.activeFamily(byToken.family)) return null;
      if (Date.now() >= byToken.expiresAtMs) {
        this._failSession(byToken, "expired");
        return null;
      }
      return byToken;
    }

    // 2. Fallback: allow a current access token from this grant family.
    if (authStore && transferId) {
      const verified = authStore.verifyBearer(token);
      if (verified) {
        const session = this._byId.get(transferId);
        if (!session || session.family !== verified.family) return null;
        if (Date.now() >= session.expiresAtMs) {
          this._failSession(session, "expired");
          return null;
        }
        return session;
      }
    }

    return null;
  }

  async handleHttpRequest(req, res, pathname, { authStore = null } = {}) {
    const match = pathname.match(/^\/transfer\/([^/]+)\/([^/]+)$/);
    if (!match) return false;

    const transferId = decodeURIComponent(match[1]);
    const fileId = decodeURIComponent(match[2]);

    if (req.method === "GET") {
      await this._handleDownload(req, res, transferId, fileId, authStore);
      return true;
    }
    if (req.method === "POST") {
      await this._handleUpload(req, res, transferId, fileId, authStore);
      return true;
    }

    sendJson(res, 405, { error: "method_not_allowed" });
    return true;
  }

  async _handleDownload(req, res, transferId, fileId, authStore) {
    const session = this._authenticate(req, transferId, authStore);
    if (!session) {
      sendJson(res, 401, { error: "unknown or expired transfer bearer" });
      return;
    }
    if (transferId !== session.sessionId) {
      sendJson(res, 404, { error: "unknown transfer" });
      return;
    }
    const grant = session.files.get(fileId);
    if (!grant) {
      sendJson(res, 404, { error: "unknown file" });
      return;
    }
    if (grant.op !== "download") {
      sendJson(res, 400, { error: "file is not a download" });
      return;
    }
    if (grant.status === "failed") {
      sendJson(res, 410, { error: "file failed", detail: grant.error });
      return;
    }

    let size;
    try {
      size = fs.statSync(grant.path).size;
    } catch {
      sendJson(res, 500, { error: "file no longer available" });
      return;
    }
    if (size !== grant.size) {
      sendJson(res, 500, { error: "file changed since issue" });
      return;
    }

    let span = null;
    if (req.headers.range) {
      try {
        span = parseRange(req.headers.range, size);
      } catch {
        sendJson(res, 416, { error: "range not satisfiable" }, { "Content-Range": `bytes */${size}` });
        return;
      }
    }

    const start = span ? span[0] : 0;
    const end = span ? span[1] : size - 1;
    const length = size === 0 ? 0 : end - start + 1;
    const full = size === 0 || (start === 0 && end === size - 1);

    session.started = true;
    session.lastActivityMs = Date.now();
    grant.status = "in_progress";

    const headers = {
      "Content-Length": String(length),
      "X-File-Sha256": grant.sha256,
      "X-File-Size": String(size),
      "Accept-Ranges": "bytes",
      "Content-Type": "application/octet-stream",
      "Content-Disposition": formatContentDisposition(grant.path),
      "Cache-Control": "no-store",
    };
    if (span) {
      headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }

    res.writeHead(span ? 206 : 200, headers);

    if (length === 0) {
      res.end();
      grant.status = "done";
      this._checkAllTerminal(session);
      return;
    }

    let sent = 0;
    await new Promise((resolve) => {
      const stream = fs.createReadStream(grant.path, {
        start,
        end,
        highWaterMark: CHUNK_BYTES,
      });

      stream.on("data", (chunk) => {
        sent += chunk.length;
        session.lastActivityMs = Date.now();
        grant.bytesTransferred += chunk.length;
      });

      const finish = () => {
        if (full && sent >= length && grant.status === "in_progress") {
          grant.status = "done";
          this._checkAllTerminal(session);
        }
        resolve();
      };

      stream.on("error", () => {
        if (!res.writableEnded) res.destroy();
        resolve();
      });

      res.on("close", finish);
      res.on("finish", finish);
      stream.pipe(res);
    });
  }

  async _handleUpload(req, res, transferId, fileId, authStore) {
    const session = this._authenticate(req, transferId, authStore);
    if (!session) {
      sendJson(res, 401, { error: "unknown or expired transfer bearer" });
      return;
    }
    if (transferId !== session.sessionId) {
      sendJson(res, 404, { error: "unknown transfer" });
      return;
    }
    const grant = session.files.get(fileId);
    if (!grant) {
      sendJson(res, 404, { error: "unknown file" });
      return;
    }
    if (grant.op !== "upload") {
      sendJson(res, 400, { error: "file is not an upload" });
      return;
    }
    if (grant.status === "done") {
      sendJson(res, 409, { error: "file already uploaded" });
      return;
    }
    if (grant.status === "in_progress") {
      sendJson(res, 409, { error: "file upload already in progress" });
      return;
    }
    if (grant.status === "failed") {
      sendJson(res, 410, { error: "file failed", detail: grant.error });
      return;
    }

    // Task-worktree uploads are bound to task/owner/generation at issue time.
    // Register in-flight before receiving the body so handoff/takeover are
    // mutually exclusive with this upload, and fail closed without a guard.
    let inflightHandle = null;
    let inflightOutcome = "failed";
    if (grant.binding) {
      if (!this.uploadGuard) {
        sendJson(res, 409, { error: "upload_guard_unavailable" });
        return;
      }
      try {
        this.uploadGuard.revalidateUploadBinding(grant.binding, grant.path);
        inflightHandle = this.uploadGuard.beginUpload(grant.binding, grant.path);
      } catch (err) {
        this._failGrant(session, grant, `lease binding invalid: ${err.message}`);
        sendJson(res, 409, { error: "lease_binding_invalid", detail: err.message });
        return;
      }
    }
    try {
    const declared = grant.size;
    if (req.headers["content-length"] !== undefined) {
      const cl = Number(req.headers["content-length"]);
      if (!Number.isInteger(cl) || cl < 0) {
        sendJson(res, 400, { error: "bad Content-Length" });
        return;
      }
      if (cl > declared) {
        this._failGrant(session, grant, "over declared size");
        sendJson(res, 413, { error: "upload exceeds declared size" });
        return;
      }
    }

    const stagingDir = path.join(this.stagingRoot, `.transfer-${session.sessionId}`);
    fs.mkdirSync(stagingDir, { recursive: true });
    const stagingPath = path.join(stagingDir, `${fileId}.part`);

    session.started = true;
    session.lastActivityMs = Date.now();
    grant.status = "in_progress";

    const hash = crypto.createHash("sha256");
    let written = 0;
    let overSize = false;

    const cleanupStaging = () => {
      try {
        if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      } catch {
        // Ignore cleanup errors.
      }
    };

    try {
      const ws = fs.createWriteStream(stagingPath);
      await new Promise((resolve, reject) => {
        req.on("data", (chunk) => {
          if (overSize) return;
          written += chunk.length;
          if (written > declared) {
            overSize = true;
            ws.destroy();
            req.resume();
            resolve();
            return;
          }
          hash.update(chunk);
          session.lastActivityMs = Date.now();
          grant.bytesTransferred = written;
          if (!ws.write(chunk)) {
            req.pause();
            ws.once("drain", () => req.resume());
          }
        });
        req.on("end", () => {
          if (!overSize) ws.end();
        });
        req.on("error", (err) => {
          ws.destroy();
          reject(err);
        });
        ws.on("finish", resolve);
        ws.on("error", reject);
      });
    } catch (err) {
      cleanupStaging();
      this._failGrant(session, grant, `upload interrupted: ${err.message}`);
      sendJson(res, 500, { error: "upload interrupted" });
      return;
    }

    if (overSize) {
      cleanupStaging();
      this._failGrant(session, grant, "over declared size");
      sendJson(res, 413, { error: "upload exceeds declared size" });
      return;
    }

    if (written !== declared) {
      cleanupStaging();
      this._failGrant(session, grant, `size mismatch: got ${written}, declared ${declared}`);
      sendJson(res, 400, { error: "size mismatch", got: written, declared });
      return;
    }

    const actualSha = hash.digest("hex");
    if (actualSha !== grant.sha256) {
      cleanupStaging();
      this._failGrant(session, grant, "sha256 mismatch");
      sendJson(res, 400, { error: "sha256 mismatch" });
      return;
    }

    // Final commit gate, executed synchronously with the rename below (no
    // await in between): session/family must still be valid and, for task
    // worktrees, owner + active lease + exact generation + canonical target
    // are revalidated. A stale generation can never overwrite newer results.
    try {
      if (Date.now() >= session.expiresAtMs || session.terminalAt !== null) {
        throw new Error("transfer session expired before commit");
      }
      if (session.family && authStore && !authStore.activeFamily(session.family)) {
        throw new Error("grant family no longer active");
      }
      if (grant.status !== "in_progress") {
        throw new Error(`upload no longer in progress (${grant.status})`);
      }
      if (grant.binding) {
        this.uploadGuard.revalidateUploadBinding(grant.binding, grant.path);
      }
      commitStagingFile(stagingPath, grant.path);
    } catch (err) {
      cleanupStaging();
      this._failGrant(session, grant, `commit denied: ${err.message}`);
      sendJson(res, 409, { error: "commit_denied", detail: err.message });
      return;
    }

    inflightOutcome = "finished";
    grant.status = "done";
    this._checkAllTerminal(session);
    sendJson(res, 200, {
      status: "ok",
      file_id: fileId,
      size: written,
      sha256: actualSha,
    });
    } finally {
      if (inflightHandle) {
        this.uploadGuard?.finishInflight(inflightHandle, inflightOutcome);
      }
    }
  }

  _failGrant(session, grant, reason) {
    grant.status = "failed";
    grant.error = reason;
    this._checkAllTerminal(session);
  }
}
