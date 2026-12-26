// Binary file transfer store and streamed HTTP handlers (GET/POST /transfer/:tid/:fid).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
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

async function sha256File(filePath, size, { signal, snapshot, session, start, end } = {}) {
  const hash = crypto.createHash("sha256");
  let read = 0;
  // Inclusive end reads at most one extra byte to detect concurrent growth.
  const source = fs.createReadStream(filePath, { highWaterMark: CHUNK_BYTES, signal, end: size });
  for await (const chunk of source) {
    const offset = read;
    read += chunk.length;
    if (read > size) throw new ToolError("source grew");
    hash.update(chunk);
    if (snapshot) {
      // X-File-Sha256 covers the whole file. Only stage the requested bytes.
      if (read > start && offset <= end) {
        await snapshot.writeFile(chunk.subarray(Math.max(0, start - offset), end + 1 - offset));
      }
      session.lastActivityMs = Date.now();
    }
  }
  if (read !== size) throw new ToolError("source shrank");
  return hash.digest("hex");
}

export function parseRange(header, size) {
  if (!header) return null;
  if (!size) throw new Error("range not satisfiable");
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
  if (res.destroyed || res.writableEnded) return;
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

function pathKey(file) {
  return process.platform === "win32" ? file.toLowerCase() : file;
}

// A canonical path alone cannot distinguish a replaced file at the same name.
function targetVersion(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new ToolError("upload target is not a regular file");
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
}

function discard(file) {
  try { fs.unlinkSync(file); } catch { /* best effort */ }
}

function commitStagingFile(stagingPath, targetPath, revalidate) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  try {
    fs.renameSync(stagingPath, targetPath);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      // A cross-volume copy must never partially overwrite the destination.
      const sibling = path.join(path.dirname(targetPath), crypto.randomUUID() + ".part");
      fs.copyFileSync(stagingPath, sibling, fs.constants.COPYFILE_EXCL);
      try {
        revalidate();
        fs.renameSync(sibling, targetPath);
      } finally {
        discard(sibling);
      }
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
    const { uploadGuard = workspace.guard, audit = null, ...limitOverrides } = limits;
    this.audit = audit;
    this.closed = false;
    this.uploadGuard = uploadGuard;
    this.limits = { ...DEFAULT_TRANSFER_LIMITS, ...limitOverrides };
    this._byToken = new Map(); // tokenHash -> session
    this._byId = new Map(); // sessionId -> session
    this._uploads = new Set();
    this._timers = new Set();
    this._sweeper = setInterval(() => this._sweepOnce(), SWEEP_INTERVAL_MS);
    this._sweeper.unref();
  }

  close() {
    this.closed = true;
    for (const session of this._byId.values()) {
      this._failSession(session, "closed");
      this._destroy(session.sessionId);
    }
    // The HTTP server closes the board synchronously after this call. All
    // commit gates are now closed, so settle before SQLite becomes unavailable.
    for (const handle of this._uploads) {
      this._uploads.delete(handle);
      this.uploadGuard.finishInflight(handle, "failed");
    }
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
    for (const controller of session.active) controller.abort();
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
    for (const controller of session.active) controller.abort();
    this._byId.delete(sessionId);
    this._byToken.delete(session.tokenHash);
  }

  async issue(op, files, family = null, { bindings = [], audit = null } = {}) {
    if (this.closed) throw new ToolError("transfer store closed");
    // MCP registration supplies the HTTP server's audit sink on first use.
    this.audit ??= audit;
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
        const actualSha = await sha256File(resolved, size);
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

      const key = pathKey(resolved);
      if (seen.has(key)) {
        throw new ToolError(`duplicate path in manifest: ${rawPath}`);
      }
      seen.add(key);
      totalBytes += size;

      const binding = op === "upload" ? (bindings[entryIndex] ?? null) : null;
      if (binding) {
        // Compare canonical forms on both sides: the guard's target and the
        // workspace resolution can differ lexically (8.3 names, junctions)
        // while naming the same file. Re-resolving also rejects a target
        // redirected since authorization.
        let bound;
        try {
          bound = this.workspace.resolve(binding.canonicalTarget, { mustExist: false, allowRoot: false });
        } catch {
          throw new ToolError("upload binding target mismatch");
        }
        if (pathKey(bound) !== key) throw new ToolError("upload binding target mismatch");
      }
      grants.push({
        rawPath,
        targetVersion: op === "upload" ? targetVersion(resolved) : null,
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

    if (this.closed) throw new ToolError("transfer store closed");
    const ttlSeconds = computeTtl(totalBytes, this.limits);
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const bearer = crypto.randomBytes(32).toString("base64url");
    const tokenHash = sha256Hex(bearer);
    const sessionId = crypto.randomUUID();

    const fileMap = new Map(grants.map((g) => [g.fileId, g]));
    const session = {
      active: new Set(),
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
        if (!session?.family || session.family !== verified.family) return null;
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

    const start = Date.now();
    const controller = new AbortController();
    const abort = () => controller.abort();
    const onClose = () => {
      // IncomingMessage closes on normal body completion too.
      if (!req.complete && !req.readableEnded) abort();
    };
    const onResponseClose = () => { if (!res.writableFinished) abort(); };
    req.once("aborted", abort);
    req.once("error", abort);
    req.once("close", onClose);
    res.once("close", onResponseClose);
    res.once("error", abort);
    let session;
    try {
      if (req.aborted || res.destroyed || (req.destroyed && !req.complete)) {
        abort();
        return true;
      }
      let transferId, fileId;
      try {
        transferId = decodeURIComponent(match[1]);
        fileId = decodeURIComponent(match[2]);
      } catch {
        sendJson(res, 400, { error: "invalid transfer path" });
        return true;
      }
      if (req.method !== "GET" && req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      session = this._authenticate(req, transferId, authStore);
      if (!session) {
        sendJson(res, 401, { error: "unknown or expired transfer bearer" });
        return true;
      }
      const grant = session.files.get(fileId);
      if (session.sessionId !== transferId || !grant) {
        sendJson(res, 404, { error: "unknown transfer or file" });
        return true;
      }
      if (grant.op !== (req.method === "GET" ? "download" : "upload")) {
        sendJson(res, 400, { error: "wrong transfer operation" });
        return true;
      }
      if (grant.status === "failed") {
        sendJson(res, 410, { error: "file failed" });
        return true;
      }
      session.active.add(controller);
      const context = { session, grant, authStore, signal: controller.signal };
      if (req.method === "GET") await this._handleDownload(req, res, context);
      else await this._handleUpload(req, res, context);
      return true;
    } finally {
      session?.active.delete(controller);
      req.off("aborted", abort);
      req.off("error", abort);
      req.off("close", onClose);
      res.off("close", onResponseClose);
      res.off("error", abort);
      // Exactly one fixed-shape event per request. No URL, token, filename,
      // family, digest, or arbitrary error string crosses this boundary.
      try {
        this.audit?.log({
          event: "transfer", method: ["GET", "POST"].includes(req.method) ? req.method : "other",
          status: controller.signal.aborted ? 499 : res.headersSent ? res.statusCode : 500,
          duration_ms: Date.now() - start,
        });
      } catch { /* audit failure must not change transfer outcome */ }
    }
  }

  _resolveTarget(grant) {
    const current = this.workspace.resolve(grant.rawPath, {
      mustExist: grant.op === "download", allowRoot: false,
    });
    if (pathKey(current) !== pathKey(grant.path)) throw new ToolError("target changed");
    if (grant.op === "upload") {
      if (targetVersion(current) !== grant.targetVersion) throw new ToolError("target replaced");
      if (grant.binding) {
        this.uploadGuard.revalidateUploadBinding(grant.binding, current);
      } else {
        // A previously ordinary path cannot acquire a task lease implicitly.
        if (!this.uploadGuard?.authorizeUpload || this.uploadGuard !== this.workspace.guard) {
          this.workspace.assertWriteAllowed(current, { tool: "transfer_commit" });
        }
        if (this.uploadGuard?.authorizeUpload?.(current)) {
          throw new ToolError("binding required");
        }
      }
    }
    return current;
  }

  _checkSession({ session, grant, authStore, signal }) {
    signal.throwIfAborted();
    if (this.closed || Date.now() >= session.expiresAtMs || grant.status === "failed" ||
        (session.family && !authStore?.activeFamily(session.family))) {
      throw new ToolError("transfer no longer active");
    }
  }

  async _handleDownload(req, res, context) {
    const { session, grant, signal } = context;
    const size = grant.size;
    let span;
    try {
      span = parseRange(req.headers.range, size);
    } catch {
      sendJson(res, 416, { error: "range not satisfiable" }, { "Content-Range": "bytes */" + size });
      return;
    }
    const [start, end] = span ?? [0, size - 1];
    const length = end - start + 1;
    session.started = true;
    session.lastActivityMs = Date.now();
    const temp = path.join(this.stagingRoot, crypto.randomUUID() + ".part");
    let snapshot;
    try {
      const source = this._resolveTarget(grant);
      const st = fs.statSync(source);
      if (!st.isFile() || st.size !== size) throw new ToolError("source changed");
      // Verify the entire file before headers (also for Range). Stream from
      // this private descriptor so later writes to the source cannot race GET.
      snapshot = await fs.promises.open(temp, "wx+", 0o600);
      const digest = await sha256File(source, size, { signal, snapshot, session, start, end });
      if (digest !== grant.sha256) throw new ToolError("source changed");
      this._checkSession(context);
      const headers = {
        "Content-Length": String(length),
        "X-File-Sha256": grant.sha256,
        "X-File-Size": String(size),
        "Accept-Ranges": "bytes",
        "Content-Type": "application/octet-stream",
        "Content-Disposition": formatContentDisposition(grant.path),
        "Cache-Control": "no-store",
      };
      if (span) headers["Content-Range"] = "bytes " + start + "-" + end + "/" + size;
      res.writeHead(span ? 206 : 200, headers);
      if (length) {
        const stream = snapshot.createReadStream({ start: 0, end: length - 1, highWaterMark: CHUNK_BYTES });
        stream.on("data", chunk => {
          session.lastActivityMs = Date.now();
          grant.bytesTransferred += chunk.length;
        });
        await pipeline(stream, res, { signal });
      } else {
        res.end();
      }
      if (length === size && !signal.aborted && grant.status !== "failed") {
        grant.status = "done";
        this._checkAllTerminal(session);
      }
    } catch {
      if (!res.headersSent) sendJson(res, signal.aborted ? 408 : 409, { error: "download unavailable or changed" });
      else if (!res.writableFinished) res.destroy();
    } finally {
      if (snapshot) {
        await snapshot.close().catch(() => {});
        discard(temp);
      }
    }
  }

  async _handleUpload(req, res, context) {
    const { session, grant, signal } = context;
    if (grant.status !== "pending") {
      sendJson(res, 409, { error: "file already uploaded or in progress" });
      return;
    }
    const declared = grant.size;
    const contentLength = req.headers["content-length"];
    if (contentLength !== undefined && Number(contentLength) !== declared) {
      this._failGrant(session, grant, "size mismatch");
      sendJson(res, Number(contentLength) > declared ? 413 : 400, { error: "size mismatch" });
      return;
    }

    const stagingPath = path.join(this.stagingRoot, crypto.randomUUID() + ".part");
    const input = new PassThrough();
    let handle;
    try {
      this._resolveTarget(grant);
      if (grant.binding) {
        handle = this.uploadGuard.beginUpload(grant.binding, grant.path);
        if (!handle) throw new ToolError("in-flight registration unavailable");
        this._uploads.add(handle);
      }
    } catch {
      this._failGrant(session, grant, "invalid target or lease");
      sendJson(res, 409, { error: "lease_binding_invalid" });
      return;
    }

    try {
      session.started = true;
      session.lastActivityMs = Date.now();
      grant.status = "in_progress";
      const hash = crypto.createHash("sha256");
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          grant.bytesTransferred += chunk.length;
          if (grant.bytesTransferred > declared) return callback(new Error("oversize"));
          hash.update(chunk);
          session.lastActivityMs = Date.now();
          callback(null, chunk);
        },
      });
      // Keep req out of pipeline's destroy-on-error set so a chunked upload
      // over its limit can still receive a 413 instead of a socket reset.
      try {
        const output = fs.createWriteStream(stagingPath, { flags: "wx", mode: 0o600 });
        await pipeline(req.pipe(input), meter, output, { signal });
      } catch {
        const oversize = grant.bytesTransferred > declared;
        this._failGrant(session, grant, oversize ? "oversize" : "upload interrupted");
        sendJson(res, oversize ? 413 : signal.aborted ? 408 : 500, { error: grant.error });
        return;
      }
      if (grant.bytesTransferred !== declared || hash.digest("hex") !== grant.sha256) {
        this._failGrant(session, grant, grant.bytesTransferred !== declared ? "size mismatch" : "sha256 mismatch");
        sendJson(res, 400, { error: grant.error });
        return;
      }

      // No await between fresh workspace, family and lease checks and rename.
      const revalidate = () => {
        this._checkSession(context);
        if (session.terminalAt !== null || grant.status !== "in_progress") throw new ToolError("inactive upload");
        this._resolveTarget(grant);
      };
      try {
        revalidate();
        commitStagingFile(stagingPath, grant.path, revalidate);
      } catch {
        this._failGrant(session, grant, "commit denied");
        sendJson(res, 409, { error: "commit_denied" });
        return;
      }
      grant.status = "done";
      this._checkAllTerminal(session);
      sendJson(res, 200, { status: "ok", file_id: grant.fileId, size: declared, sha256: grant.sha256 });
    } finally {
      req.unpipe(input);
      if (!req.complete && !req.destroyed) req.resume();
      discard(stagingPath);
      if (this._uploads.delete(handle)) {
        this.uploadGuard.finishInflight(handle, grant.status === "done" ? "finished" : "failed");
      }
    }
  }

  _failGrant(session, grant, reason) {
    grant.status = "failed";
    grant.error = reason;
    this._checkAllTerminal(session);
  }
}
