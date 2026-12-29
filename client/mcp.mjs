#!/usr/bin/env node
// Unified zero-dependency Streamable HTTP MCP CLI client (Node 18+).
// Single entry point: no wrapper shell scripts, no subprocess nesting, no per-tool flag tax.
//
// Usage:
//   node mcp.mjs <target> tools [--schema]
//   node mcp.mjs <target> <tool> [k=v ...] [k==rawstr ...] [k:=json ...] [k=@file ...] [--json '{...}']
//   node mcp.mjs <target> computer <op> [k=v ...] [--out shot.png]
//   node mcp.mjs <target> upload <localPath> <remotePath> [--exclude .git,node_modules] [--concurrency 4]
//   node mcp.mjs <target> download <remotePath> <localPath> [--dir] [--concurrency 4]
//
// Stdin convenience (only for shell/write/patch when primary field is omitted, or with --stdin-json):
//   - shell -> stdin becomes `command`
//   - write -> stdin becomes `content`
//   - patch -> stdin becomes `patchText`
//   - Uses a 200ms first-byte timeout so open non-TTY pipes in agent harnesses never hang.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120_000;
const STDIN_FIRST_BYTE_TIMEOUT_MS = 200;
const TRANSFER_BATCH_SIZE = 50;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;
const DEFAULT_UA = process.env.MCP_USER_AGENT || "agent-mcp-cli/1.0";

const STDIN_FIELD_MAP = {
  shell: "command",
  write: "content",
  patch: "patchText",
};

function expandEnv(str) {
  if (typeof str !== "string") return str;
  return str.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, k) => process.env[k] ?? "");
}

export function normalizeHeaders(rawHeaders = {}) {
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    let val = expandEnv(v);
    if (k.toLowerCase() === "authorization" && val && !/^(Bearer|Basic)\s+/i.test(val)) {
      val = `Bearer ${val}`;
    }
    headers[k] = val;
  }
  return headers;
}

export function loadTargetConfig(targetName, explicitConfigPath) {
  const candidates = [
    explicitConfigPath,
    process.env.MCP_CONFIG,
    path.join(__dirname, "mcp_config.json"),
    path.join(process.cwd(), "mcp_config.json"),
  ].filter(Boolean);

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const servers = raw.mcpServers || raw.servers || raw;
    const keys = Object.keys(servers);
    if (keys.length === 0) continue;

    const pickedKey =
      (targetName && servers[targetName] && targetName) ||
      (targetName && servers[`mcp-${targetName}`] && `mcp-${targetName}`) ||
      (!targetName && (servers["mcp-dev"] ? "mcp-dev" : servers.dev ? "dev" : keys[0]));

    if (pickedKey) {
      const entry = servers[pickedKey];
      return {
        name: pickedKey,
        url: expandEnv(entry.url),
        headers: normalizeHeaders(entry.headers || {}),
      };
    }
  }

  const upper = (targetName || "dev").toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const url = process.env[`MCP_ENDPOINT_${upper}`] || process.env.MCP_ENDPOINT;
  const token = process.env[`AGENT_MCP_TOKEN_${upper}`] || process.env.AGENT_MCP_TOKEN;
  if (url) {
    return {
      name: targetName || "env",
      url,
      headers: token ? normalizeHeaders({ Authorization: token }) : {},
    };
  }

  throw new Error(
    `No MCP target config found for '${targetName || "default"}'. Set MCP_CONFIG or place mcp_config.json next to mcp.mjs.`,
  );
}

/**
 * Read stdin with a first-byte race timeout so open non-TTY pipes (common in agent
 * exec harnesses) never hang indefinitely when nothing is piped.
 */
function readStdinBounded(firstByteTimeoutMs = STDIN_FIRST_BYTE_TIMEOUT_MS) {
  if (process.stdin.isTTY) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let gotData = false;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onError);
    };

    const onData = (chunk) => {
      gotData = true;
      clearTimeout(timer);
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const text = Buffer.concat(chunks).toString("utf8");
      resolve(text.length > 0 ? text : null);
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      if (gotData || settled) return;
      settled = true;
      cleanup();
      process.stdin.pause();
      resolve(null);
    }, firstByteTimeoutMs);
    timer.unref();

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });
}

export function parseScalar(raw) {
  if (raw.startsWith("@") && raw.length > 1) {
    return fs.readFileSync(raw.slice(1), "utf8");
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) return Number(raw);
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function parseKvTokens(tokens) {
  const obj = {};
  for (const tok of tokens) {
    if (tok.startsWith("{") && tok.endsWith("}")) {
      Object.assign(obj, JSON.parse(tok));
      continue;
    }
    const colonEq = tok.indexOf(":=");
    const doubleEq = tok.indexOf("==");
    const eq = tok.indexOf("=");

    // Pick earliest operator among `:=`, `==`, `=`
    const ops = [
      colonEq > 0 ? { idx: colonEq, kind: ":=" } : null,
      doubleEq > 0 ? { idx: doubleEq, kind: "==" } : null,
      eq > 0 ? { idx: eq, kind: "=" } : null,
    ].filter(Boolean).sort((a, b) => a.idx - b.idx);

    if (ops.length === 0) {
      throw new Error(
        `Unexpected positional argument '${tok}'. Use key=value, key==rawstring, key:=json, key=@file, or JSON object.`,
      );
    }

    const op = ops[0];
    if (op.kind === ":=") {
      const k = tok.slice(0, op.idx);
      const v = tok.slice(op.idx + 2);
      obj[k] = v.startsWith("@") ? JSON.parse(fs.readFileSync(v.slice(1), "utf8")) : JSON.parse(v);
    } else if (op.kind === "==") {
      // Explicit raw string without numeric/boolean/JSON coercion
      const k = tok.slice(0, op.idx);
      obj[k] = tok.slice(op.idx + 2);
    } else {
      const k = tok.slice(0, op.idx);
      const v = tok.slice(op.idx + 1);
      obj[k] = parseScalar(v);
    }
  }
  return obj;
}

export function formatFetchError(err, targetLabel, rawUrl) {
  let safeUrl = rawUrl || "(unknown url)";
  let isLoopback = false;
  try {
    const u = new URL(rawUrl);
    safeUrl = `${u.origin}${u.pathname}`;
    const h = u.hostname.toLowerCase();
    isLoopback = h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
  } catch {
    // Keep rawUrl fallback when unparseable.
  }
  const baseMsg = err?.message ?? String(err);
  const causeCode = err?.cause?.code;
  const causeMsg = err?.cause?.message;
  const causeDetail = causeCode
    ? ` (${causeCode})`
    : causeMsg && causeMsg !== baseMsg
      ? ` (${causeMsg})`
      : "";
  const hint = isLoopback ? " — check whether the local proxy/server is running" : "";
  return new Error(`Request failed for '${targetLabel}' (${safeUrl}): ${baseMsg}${causeDetail}${hint}`);
}

export async function mcpRpc(target, method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res;
    try {
      res = await fetch(target.url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "User-Agent": DEFAULT_UA,
          ...target.headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: controller.signal,
      });
    } catch (err) {
      throw formatFetchError(err, target.name || "mcp", target.url);
    }

    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    let payload;
    if (ct.includes("text/event-stream")) {
      const dataLines = text
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      payload = JSON.parse(dataLines[dataLines.length - 1] || "{}");
    } else {
      payload = JSON.parse(text);
    }

    if (payload.error) {
      throw new Error(`MCP error ${payload.error.code ?? ""}: ${payload.error.message ?? JSON.stringify(payload.error)}`);
    }
    return payload.result;
  } finally {
    clearTimeout(timer);
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function isExcluded(name, relPath, excludePatterns) {
  if (excludePatterns.length === 0) return false;
  const normRel = relPath.replace(/\\/g, "/");
  for (const pat of excludePatterns) {
    if (name === pat || normRel === pat || normRel.startsWith(`${pat}/`) || normRel.includes(`/${pat}/`)) {
      return true;
    }
  }
  return false;
}

function walkLocalDir(rootDir, excludePatterns, relPrefix = "") {
  const results = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (isExcluded(entry.name, rel, excludePatterns)) continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkLocalDir(full, excludePatterns, rel));
    } else if (entry.isFile()) {
      results.push({ localPath: full, relPath: rel });
    }
  }
  return results;
}

function joinRemotePath(base, rel) {
  const cleanBase = base.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "");
  return `${cleanBase}/${cleanRel}`;
}

export function parseGlobOutput(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines[0].startsWith("No files found")) {
    const truncated = /\((?:search timed out|scan capped)/i.test(lines[0] || "");
    return { files: [], truncated, reason: truncated ? lines[0] : null };
  }
  const files = [];
  let truncated = false;
  let reason = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith("... [")) {
      truncated = true;
      reason = line;
    } else {
      files.push(line);
    }
  }
  return { files, truncated, reason };
}

/**
 * Compute relative path under `remoteDir` from a server-returned `glob` path.
 * Handles both relative and Windows absolute `remoteDir` by finding the longest
 * suffix of `remoteDir` segments that matches a prefix of `matchedPath` segments.
 * Throws fail-closed if no overlap exists (never silently flattens to basename).
 */
export function resolveRelativeFromRemoteDir(remoteDir, matchedPath) {
  const dirSegs = remoteDir.replace(/\\/g, "/").split("/").filter(Boolean);
  const fileSegs = matchedPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const dirLower = dirSegs.map((s) => s.toLowerCase());
  const fileLower = fileSegs.map((s) => s.toLowerCase());

  // 1. Direct prefix match or longest suffix-of-remoteDir == prefix-of-matchedPath
  const maxK = Math.min(dirLower.length, fileLower.length - 1);
  for (let k = maxK; k >= 1; k -= 1) {
    let ok = true;
    const dirStart = dirLower.length - k;
    for (let i = 0; i < k; i += 1) {
      if (dirLower[dirStart + i] !== fileLower[i]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      return fileSegs.slice(k).join("/");
    }
  }

  // 2. Subpath match when glob returns a longer path containing remoteDir inside it
  if (dirLower.length > 0 && fileLower.length > dirLower.length) {
    for (let start = 0; start <= fileLower.length - dirLower.length - 1; start += 1) {
      let ok = true;
      for (let i = 0; i < dirLower.length; i += 1) {
        if (fileLower[start + i] !== dirLower[i]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        return fileSegs.slice(start + dirLower.length).join("/");
      }
    }
  }

  throw new Error(
    `Cannot map remote glob path '${matchedPath}' under directory '${remoteDir}' without flattening.`,
  );
}

/**
 * Run async tasks with bounded concurrency, collecting all per-item results and failures.
 */
async function runBoundedPool(items, concurrency, workerFn) {
  const limit = Math.max(1, Math.min(MAX_CONCURRENCY, Math.trunc(concurrency || DEFAULT_CONCURRENCY)));
  const failures = [];
  let succeeded = 0;
  let totalBytes = 0;
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      const item = items[idx];
      try {
        const bytes = await workerFn(item, idx);
        succeeded += 1;
        totalBytes += bytes;
      } catch (err) {
        failures.push({
          path: item.remotePath || item.localPath || String(idx),
          error: err?.message ?? String(err),
        });
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return { succeeded, totalBytes, failures };
}

async function streamUploadFile(transferUrl, bearer, localPath, size, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const bodyStream = size > 0 ? fs.createReadStream(localPath) : null;
  try {
    const fetchOpts = {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(size),
        "User-Agent": DEFAULT_UA,
      },
      body: size > 0 ? bodyStream : new Uint8Array(0),
      signal: controller.signal,
    };
    if (size > 0) fetchOpts.duplex = "half";

    let postRes;
    try {
      postRes = await fetch(transferUrl, fetchOpts);
    } catch (err) {
      throw formatFetchError(err, "transfer-upload", transferUrl);
    }
    if (!postRes.ok) {
      const errBody = await postRes.text().catch(() => "");
      throw new Error(`HTTP ${postRes.status}: ${errBody.slice(0, 300)}`);
    }
    return size;
  } finally {
    clearTimeout(timer);
    if (bodyStream && !bodyStream.destroyed) bodyStream.destroy();
  }
}

async function streamDownloadFile(transferUrl, bearer, localPath, expectedSha256, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const resolvedDest = path.resolve(localPath);
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  const partPath = `${resolvedDest}.part.${crypto.randomBytes(6).toString("hex")}`;
  try {
    let getRes;
    try {
      getRes = await fetch(transferUrl, {
        method: "GET",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "User-Agent": DEFAULT_UA,
        },
        signal: controller.signal,
      });
    } catch (err) {
      throw formatFetchError(err, "transfer-download", transferUrl);
    }
    if (!getRes.ok) {
      const errBody = await getRes.text().catch(() => "");
      throw new Error(`HTTP ${getRes.status}: ${errBody.slice(0, 300)}`);
    }
    if (!getRes.body) {
      throw new Error("Empty response body stream");
    }

    const hash = crypto.createHash("sha256");
    let bytes = 0;
    const nodeReadable = Readable.fromWeb(getRes.body);
    nodeReadable.on("data", (chunk) => {
      hash.update(chunk);
      bytes += chunk.length;
    });
    const outStream = fs.createWriteStream(partPath);
    await pipeline(nodeReadable, outStream);

    const actualSha = hash.digest("hex");
    if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha) {
      throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`);
    }
    fs.renameSync(partPath, resolvedDest);
    return bytes;
  } catch (err) {
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
    } catch {
      // Best-effort cleanup of partial file.
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function uploadBatch(target, items, { timeoutMs, transferTimeoutMs, concurrency }) {
  const fileSpecs = [];
  for (const item of items) {
    const st = fs.statSync(item.localPath);
    const sha256 = await sha256File(item.localPath);
    fileSpecs.push({
      localPath: item.localPath,
      remotePath: item.remotePath,
      size: st.size,
      sha256,
    });
  }

  const issueRes = await mcpRpc(
    target,
    "tools/call",
    {
      name: "transfer_issue",
      arguments: {
        op: "upload",
        files: fileSpecs.map((f) => ({ path: f.remotePath, size: f.size, sha256: f.sha256 })),
      },
    },
    timeoutMs,
  );
  if (issueRes?.isError) {
    throw new Error((issueRes.content || []).map((c) => c.text).join("\n") || "transfer_issue upload failed");
  }

  const metaText = (issueRes.content || []).find((c) => c.type === "text")?.text || "{}";
  const grant = JSON.parse(metaText);
  if (!grant.bearer || !Array.isArray(grant.files) || grant.files.length !== fileSpecs.length) {
    throw new Error(`Unexpected transfer_issue response: ${metaText.slice(0, 200)}`);
  }

  const tasks = fileSpecs.map((spec, i) => ({
    ...spec,
    transferUrl: grant.files[i].url.startsWith("http")
      ? grant.files[i].url
      : new URL(grant.files[i].url, target.url).href,
  }));

  return runBoundedPool(tasks, concurrency, (task) =>
    streamUploadFile(task.transferUrl, grant.bearer, task.localPath, task.size, transferTimeoutMs),
  );
}

async function downloadBatch(target, items, { timeoutMs, transferTimeoutMs, concurrency }) {
  const issueRes = await mcpRpc(
    target,
    "tools/call",
    {
      name: "transfer_issue",
      arguments: {
        op: "download",
        files: items.map((f) => ({ path: f.remotePath })),
      },
    },
    timeoutMs,
  );
  if (issueRes?.isError) {
    const msg = (issueRes.content || []).map((c) => c.text).join("\n") || "transfer_issue download failed";
    const err = new Error(msg);
    err.isNotRegularFile = /not a regular file/i.test(msg);
    throw err;
  }

  const metaText = (issueRes.content || []).find((c) => c.type === "text")?.text || "{}";
  const grant = JSON.parse(metaText);
  if (!grant.bearer || !Array.isArray(grant.files) || grant.files.length !== items.length) {
    throw new Error(`Unexpected transfer_issue response: ${metaText.slice(0, 200)}`);
  }

  const tasks = items.map((item, i) => ({
    ...item,
    expectedSha256: grant.files[i].sha256,
    transferUrl: grant.files[i].url.startsWith("http")
      ? grant.files[i].url
      : new URL(grant.files[i].url, target.url).href,
  }));

  return runBoundedPool(tasks, concurrency, (task) =>
    streamDownloadFile(task.transferUrl, grant.bearer, task.localPath, task.expectedSha256, transferTimeoutMs),
  );
}

function reportTransferOutcome({ direction, kind, totalFiles, succeeded, totalBytes, failures, localPath, remotePath }) {
  if (failures.length > 0) {
    const report = {
      ok: false,
      direction,
      kind,
      total: totalFiles,
      succeeded,
      failed: failures.length,
      bytes: totalBytes,
      localPath,
      remotePath,
      failures,
    };
    process.stderr.write(JSON.stringify(report, null, 2) + "\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({ ok: true, direction, kind, files: succeeded, bytes: totalBytes, localPath, remotePath }) + "\n",
  );
}

async function handleUpload(target, localPath, remotePath, opts) {
  const st = fs.statSync(localPath);
  if (st.isDirectory()) {
    const walked = walkLocalDir(localPath, opts.exclude);
    if (walked.length === 0) {
      reportTransferOutcome({
        direction: "upload",
        kind: "directory",
        totalFiles: 0,
        succeeded: 0,
        totalBytes: 0,
        failures: [],
        localPath,
        remotePath,
      });
      return;
    }
    const items = walked.map((w) => ({
      localPath: w.localPath,
      remotePath: joinRemotePath(remotePath, w.relPath),
    }));
    let succeeded = 0;
    let totalBytes = 0;
    const failures = [];
    for (let i = 0; i < items.length; i += TRANSFER_BATCH_SIZE) {
      const res = await uploadBatch(target, items.slice(i, i + TRANSFER_BATCH_SIZE), opts);
      succeeded += res.succeeded;
      totalBytes += res.totalBytes;
      failures.push(...res.failures);
    }
    reportTransferOutcome({
      direction: "upload",
      kind: "directory",
      totalFiles: items.length,
      succeeded,
      totalBytes,
      failures,
      localPath,
      remotePath,
    });
    return;
  }

  const res = await uploadBatch(target, [{ localPath, remotePath }], opts);
  reportTransferOutcome({
    direction: "upload",
    kind: "file",
    totalFiles: 1,
    succeeded: res.succeeded,
    totalBytes: res.totalBytes,
    failures: res.failures,
    localPath,
    remotePath,
  });
}

async function handleDownloadDir(target, remoteDir, localDir, opts) {
  const globRes = await mcpRpc(
    target,
    "tools/call",
    {
      name: "glob",
      arguments: { path: remoteDir, pattern: "**/*", hidden: true, includeIgnored: true, limit: 1000 },
    },
    opts.timeoutMs,
  );
  if (globRes?.isError) {
    throw new Error((globRes.content || []).map((c) => c.text).join("\n") || `Failed to list remote directory '${remoteDir}'`);
  }
  const text = (globRes.content || []).find((c) => c.type === "text")?.text || "";
  const { files: matched, truncated, reason } = parseGlobOutput(text);
  if (truncated) {
    throw new Error(
      `Remote directory listing for '${remoteDir}' was truncated (${reason}); refusing partial download.`,
    );
  }
  if (matched.length === 0) {
    fs.mkdirSync(localDir, { recursive: true });
    reportTransferOutcome({
      direction: "download",
      kind: "directory",
      totalFiles: 0,
      succeeded: 0,
      totalBytes: 0,
      failures: [],
      localPath: localDir,
      remotePath: remoteDir,
    });
    return;
  }

  const seenDest = new Set();
  const excludePatterns = opts.exclude || [];
  const items = [];
  for (const m of matched) {
    const rel = resolveRelativeFromRemoteDir(remoteDir, m);
    const baseName = rel.split("/").pop() || rel;
    if (isExcluded(baseName, rel, excludePatterns)) continue;
    const dest = path.join(localDir, ...rel.split("/"));
    const normKey = path.resolve(dest).toLowerCase();
    if (seenDest.has(normKey)) {
      throw new Error(`Destination path collision while mapping '${m}' -> '${dest}'.`);
    }
    seenDest.add(normKey);
    items.push({ remotePath: m, localPath: dest });
  }

  if (items.length === 0) {
    fs.mkdirSync(localDir, { recursive: true });
    reportTransferOutcome({
      direction: "download",
      kind: "directory",
      totalFiles: 0,
      succeeded: 0,
      totalBytes: 0,
      failures: [],
      localPath: localDir,
      remotePath: remoteDir,
    });
    return;
  }

  let succeeded = 0;
  let totalBytes = 0;
  const failures = [];
  for (let i = 0; i < items.length; i += TRANSFER_BATCH_SIZE) {
    const res = await downloadBatch(target, items.slice(i, i + TRANSFER_BATCH_SIZE), opts);
    succeeded += res.succeeded;
    totalBytes += res.totalBytes;
    failures.push(...res.failures);
  }
  reportTransferOutcome({
    direction: "download",
    kind: "directory",
    totalFiles: items.length,
    succeeded,
    totalBytes,
    failures,
    localPath: localDir,
    remotePath: remoteDir,
  });
}

async function handleDownload(target, remotePath, localPath, opts) {
  if (opts.isDir) {
    await handleDownloadDir(target, remotePath, localPath, opts);
    return;
  }
  try {
    const res = await downloadBatch(target, [{ remotePath, localPath }], opts);
    reportTransferOutcome({
      direction: "download",
      kind: "file",
      totalFiles: 1,
      succeeded: res.succeeded,
      totalBytes: res.totalBytes,
      failures: res.failures,
      localPath,
      remotePath,
    });
  } catch (err) {
    if (err.isNotRegularFile) {
      await handleDownloadDir(target, remotePath, localPath, opts);
      return;
    }
    throw err;
  }
}

function saveImageContent(item, outPath, textMeta) {
  const ext = item.mimeType === "image/jpeg" ? ".jpg" : ".png";
  const finalPath =
    outPath ||
    path.join(process.cwd(), "shots", `shot-${new Date().toISOString().replace(/[:.]/g, "-")}${ext}`);
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  const buf = Buffer.from(item.data, "base64");
  fs.writeFileSync(finalPath, buf);
  let meta = {};
  if (textMeta) {
    try {
      meta = JSON.parse(textMeta);
    } catch {
      meta = {};
    }
  }
  return { ok: true, path: finalPath, bytes: buf.length, mimeType: item.mimeType, ...meta };
}

function renderResult(result, { raw = false, out = null } = {}) {
  if (raw) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }
  const content = Array.isArray(result?.content) ? result.content : [];
  const texts = content.filter((c) => c.type === "text").map((c) => c.text);
  const images = content.filter((c) => c.type === "image");

  if (images.length > 0) {
    const saved = saveImageContent(images[0], out, texts[0]);
    process.stdout.write(JSON.stringify(saved) + "\n");
    return;
  }

  if (texts.length > 0) {
    process.stdout.write(texts.join("\n") + (texts[texts.length - 1].endsWith("\n") ? "" : "\n"));
    return;
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

function printHelp() {
  console.log(`Unified zero-dependency MCP CLI client (Node 18+)

Usage:
  node mcp.mjs <target> tools [--schema]
  node mcp.mjs <target> <tool> [k=v ...] [k==rawstr ...] [k:=json ...] [k=@file ...] [--json '{...}']
  node mcp.mjs <target> computer <op> [k=v ...] [--out shot.png]
  node mcp.mjs <target> upload <localFileOrDir> <remotePath> [--exclude .git,node_modules] [--concurrency 4]
  node mcp.mjs <target> download <remoteFileOrDir> <localPath> [--dir] [--exclude .git,node_modules] [--concurrency 4]

Options:
  --config <path>      Explicit mcp_config.json path (else MCP_CONFIG, then next to mcp.mjs, then ./mcp_config.json)
  --timeout <sec>      HTTP timeout in seconds (default: 45 for RPC, 120 for transfer; no auto-retry)
  --concurrency <n>    Max parallel file transfers for directory upload/download (default: 4, max: 16)
  --out <path>         Local file path for image responses (e.g. computer screenshot)
  --json <str>         Raw JSON arguments object (merged with any k=v arguments)
  --stdin-json         Read stdin and parse as JSON arguments object
  --raw                Print raw MCP result JSON
  --schema             With 'tools', print full JSON inputSchema
  --dir                Force directory mode for 'download' (auto-detected if omitted)
  --exclude <list>     Comma-separated names or relative paths to skip during directory upload/download`);
}

async function main() {
  const argv = process.argv.slice(2);
  let configPath = null;
  let explicitTimeoutSec = null;
  let concurrency = DEFAULT_CONCURRENCY;
  let raw = false;
  let out = null;
  let jsonArg = null;
  let stdinJson = false;
  let showSchema = false;
  let isDir = false;
  let exclude = [];
  const pos = [];

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--config" && argv[i + 1]) configPath = argv[++i];
    else if (a === "--timeout" && argv[i + 1]) explicitTimeoutSec = Number(argv[++i]);
    else if (a === "--concurrency" && argv[i + 1]) concurrency = Number(argv[++i]);
    else if (a === "--out" && argv[i + 1]) out = argv[++i];
    else if (a === "--json" && argv[i + 1]) jsonArg = argv[++i];
    else if (a === "--exclude" && argv[i + 1]) exclude = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--raw") raw = true;
    else if (a === "--stdin-json") stdinJson = true;
    else if (a === "--schema") showSchema = true;
    else if (a === "--dir") isDir = true;
    else if (a === "-h" || a === "--help") {
      printHelp();
      process.exit(0);
    } else {
      pos.push(a);
    }
  }

  if (pos.length < 2) {
    printHelp();
    process.exit(1);
  }

  const timeoutMs =
    explicitTimeoutSec !== null && Number.isFinite(explicitTimeoutSec)
      ? Math.max(1000, explicitTimeoutSec * 1000)
      : DEFAULT_TIMEOUT_MS;
  const transferTimeoutMs =
    explicitTimeoutSec !== null && Number.isFinite(explicitTimeoutSec)
      ? Math.max(1000, explicitTimeoutSec * 1000)
      : DEFAULT_TRANSFER_TIMEOUT_MS;

  const [targetName, cmd, ...rest] = pos;
  const target = loadTargetConfig(targetName, configPath);

  if (cmd === "tools") {
    const res = await mcpRpc(target, "tools/list", {}, timeoutMs);
    const tools = res.tools || [];
    if (showSchema || raw) {
      process.stdout.write(JSON.stringify(tools, null, 2) + "\n");
    } else {
      for (const t of tools) {
        const req = t.inputSchema?.required?.join(", ") || "";
        console.log(`${t.name}${req ? ` (${req})` : ""} — ${(t.description || "").split("\n")[0]}`);
      }
    }
    return;
  }

  if (cmd === "upload") {
    if (rest.length !== 2) throw new Error(`Usage: node mcp.mjs ${targetName} upload <localPath> <remotePath>`);
    await handleUpload(target, rest[0], rest[1], { exclude, timeoutMs, transferTimeoutMs, concurrency });
    return;
  }

  if (cmd === "download") {
    if (rest.length !== 2) throw new Error(`Usage: node mcp.mjs ${targetName} download <remotePath> <localPath>`);
    await handleDownload(target, rest[0], rest[1], { isDir, exclude, timeoutMs, transferTimeoutMs, concurrency });
    return;
  }

  let toolArgs = {};

  if (cmd === "computer") {
    if (rest.length < 1) throw new Error("Usage: node mcp.mjs <target> computer <op> [k=v ...]");
    const [op, ...opRest] = rest;
    const params = {
      ...(jsonArg ? JSON.parse(jsonArg) : {}),
      ...parseKvTokens(opRest),
    };
    if (stdinJson) {
      const stdinText = await readStdinBounded();
      if (stdinText === null) throw new Error("--stdin-json specified but no data received on stdin.");
      Object.assign(params, JSON.parse(stdinText));
    }
    toolArgs = Object.keys(params).length > 0 ? { op, params } : { op };
  } else {
    toolArgs = {
      ...(jsonArg ? JSON.parse(jsonArg) : {}),
      ...parseKvTokens(rest),
    };
    const stdinField = STDIN_FIELD_MAP[cmd];
    if (stdinJson) {
      const stdinText = await readStdinBounded();
      if (stdinText === null) throw new Error("--stdin-json specified but no data received on stdin.");
      Object.assign(toolArgs, JSON.parse(stdinText));
    } else if (stdinField && toolArgs[stdinField] === undefined) {
      const stdinText = await readStdinBounded();
      if (stdinText === null) {
        throw new Error(
          `Missing required field '${stdinField}' for '${cmd}' (pass ${stdinField}=..., ${stdinField}=@file, or pipe via stdin).`,
        );
      }
      toolArgs[stdinField] = stdinText;
    }
  }

  const result = await mcpRpc(target, "tools/call", { name: cmd, arguments: toolArgs }, timeoutMs);
  if (result?.isError) {
    renderResult(result, { raw, out });
    process.exit(1);
  }
  renderResult(result, { raw, out });
}

export function isDirectExecution(argv1, moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const selfPath = fs.realpathSync(fileURLToPath(moduleUrl));
  let entryPath;
  try {
    entryPath = fs.realpathSync(argv1);
  } catch {
    entryPath = path.resolve(argv1);
  }
  if (process.platform === "win32") {
    return entryPath.toLowerCase() === selfPath.toLowerCase();
  }
  return entryPath === selfPath;
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error(`error: ${err?.message ?? String(err)}`);
    process.exit(1);
  });
}
