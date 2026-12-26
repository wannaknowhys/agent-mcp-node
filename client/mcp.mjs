#!/usr/bin/env node
// Unified zero-dependency Streamable HTTP MCP CLI client (Node 18+).
// Single entry point: no wrapper shell scripts, no subprocess nesting, no per-tool flag tax.
//
// Usage:
//   node mcp.mjs <target> tools [--schema]
//   node mcp.mjs <target> <tool> [k=v ...] [k:=json ...] [k=@file ...] [--json '{...}'] [--timeout 45] [--raw]
//   node mcp.mjs <target> computer <op> [k=v ...] [--out shot.png]
//   node mcp.mjs <target> upload <localPath> <remotePath> [--exclude pat1,pat2]
//   node mcp.mjs <target> download <remotePath> <localPath> [--dir]
//
// Stdin convenience (when stdin is piped or redirected, e.g. `node mcp.mjs dev shell << 'EOF'`):
//   - shell -> stdin becomes `command`
//   - write -> stdin becomes `content`
//   - patch -> stdin becomes `patchText`
//   - other tools (or --stdin-json) -> stdin parsed as JSON arguments object

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TIMEOUT_MS = 45_000;
const TRANSFER_BATCH_SIZE = 50;
const DEFAULT_UA =
  process.env.MCP_USER_AGENT ||
  "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)";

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
    path.join(process.cwd(), "mcp_config.json"),
    path.join(__dirname, "mcp_config.json"),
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

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > 0 ? text : null;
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
    const eq = tok.indexOf("=");
    if (colonEq > 0 && (eq === -1 || colonEq < eq)) {
      const k = tok.slice(0, colonEq);
      const v = tok.slice(colonEq + 2);
      obj[k] = v.startsWith("@") ? JSON.parse(fs.readFileSync(v.slice(1), "utf8")) : JSON.parse(v);
    } else if (eq > 0) {
      const k = tok.slice(0, eq);
      const v = tok.slice(eq + 1);
      obj[k] = parseScalar(v);
    } else {
      throw new Error(`Unexpected positional argument '${tok}'. Use key=value, key:=json, key=@file, or JSON object.`);
    }
  }
  return obj;
}

export async function mcpRpc(target, method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "User-Agent": DEFAULT_UA,
        ...target.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });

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

function walkLocalDir(rootDir, excludeSet, relPrefix = "") {
  const results = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (excludeSet.has(entry.name)) continue;
    const full = path.join(rootDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkLocalDir(full, excludeSet, rel));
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

function parseGlobOutput(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines[0].startsWith("No files found")) return [];
  return lines.slice(1).filter((l) => !l.startsWith("... ["));
}

async function uploadBatch(target, items, timeoutMs) {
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

  let totalBytes = 0;
  for (let i = 0; i < fileSpecs.length; i += 1) {
    const spec = fileSpecs[i];
    const fileGrant = grant.files[i];
    const transferUrl = fileGrant.url.startsWith("http")
      ? fileGrant.url
      : new URL(fileGrant.url, target.url).href;

    const body = fs.readFileSync(spec.localPath);
    const postRes = await fetch(transferUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grant.bearer}`,
        "Content-Type": "application/octet-stream",
        "User-Agent": DEFAULT_UA,
      },
      body,
    });
    if (!postRes.ok) {
      throw new Error(`Upload failed for '${spec.remotePath}' (HTTP ${postRes.status}): ${await postRes.text()}`);
    }
    totalBytes += spec.size;
  }
  return { count: fileSpecs.length, bytes: totalBytes };
}

async function downloadBatch(target, items, timeoutMs) {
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

  let totalBytes = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const fileGrant = grant.files[i];
    const transferUrl = fileGrant.url.startsWith("http")
      ? fileGrant.url
      : new URL(fileGrant.url, target.url).href;

    const getRes = await fetch(transferUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${grant.bearer}`,
        "User-Agent": DEFAULT_UA,
      },
    });
    if (!getRes.ok) {
      throw new Error(`Download failed for '${item.remotePath}' (HTTP ${getRes.status}): ${await getRes.text()}`);
    }
    const buf = Buffer.from(await getRes.arrayBuffer());
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    if (fileGrant.sha256 && fileGrant.sha256.toLowerCase() !== sha256) {
      throw new Error(`SHA-256 mismatch for '${item.remotePath}': expected ${fileGrant.sha256}, got ${sha256}`);
    }
    fs.mkdirSync(path.dirname(path.resolve(item.localPath)), { recursive: true });
    fs.writeFileSync(item.localPath, buf);
    totalBytes += buf.length;
  }
  return { count: items.length, bytes: totalBytes };
}

async function handleUpload(target, localPath, remotePath, { exclude = [], timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const st = fs.statSync(localPath);
  if (st.isDirectory()) {
    const excludeSet = new Set(exclude);
    const walked = walkLocalDir(localPath, excludeSet);
    if (walked.length === 0) {
      process.stdout.write(JSON.stringify({ ok: true, direction: "upload", kind: "directory", files: 0, bytes: 0, localPath, remotePath }) + "\n");
      return;
    }
    const items = walked.map((w) => ({
      localPath: w.localPath,
      remotePath: joinRemotePath(remotePath, w.relPath),
    }));
    let totalFiles = 0;
    let totalBytes = 0;
    for (let i = 0; i < items.length; i += TRANSFER_BATCH_SIZE) {
      const res = await uploadBatch(target, items.slice(i, i + TRANSFER_BATCH_SIZE), timeoutMs);
      totalFiles += res.count;
      totalBytes += res.bytes;
    }
    process.stdout.write(JSON.stringify({ ok: true, direction: "upload", kind: "directory", files: totalFiles, bytes: totalBytes, localPath, remotePath }) + "\n");
    return;
  }

  const res = await uploadBatch(target, [{ localPath, remotePath }], timeoutMs);
  process.stdout.write(JSON.stringify({ ok: true, direction: "upload", kind: "file", files: res.count, bytes: res.bytes, localPath, remotePath }) + "\n");
}

async function handleDownloadDir(target, remoteDir, localDir, timeoutMs) {
  const globRes = await mcpRpc(
    target,
    "tools/call",
    {
      name: "glob",
      arguments: { path: remoteDir, pattern: "**/*", hidden: true, limit: 1000 },
    },
    timeoutMs,
  );
  if (globRes?.isError) {
    throw new Error((globRes.content || []).map((c) => c.text).join("\n") || `Failed to list remote directory '${remoteDir}'`);
  }
  const text = (globRes.content || []).find((c) => c.type === "text")?.text || "";
  const matched = parseGlobOutput(text);
  if (matched.length === 0) {
    fs.mkdirSync(localDir, { recursive: true });
    process.stdout.write(JSON.stringify({ ok: true, direction: "download", kind: "directory", files: 0, bytes: 0, remotePath: remoteDir, localPath: localDir }) + "\n");
    return;
  }

  const normBase = remoteDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const items = matched.map((m) => {
    const normM = m.replace(/\\/g, "/");
    let rel = normM;
    if (normM.toLowerCase().startsWith(`${normBase.toLowerCase()}/`)) {
      rel = normM.slice(normBase.length + 1);
    } else {
      const idx = normM.toLowerCase().indexOf(`/${normBase.toLowerCase()}/`);
      if (idx >= 0) rel = normM.slice(idx + normBase.length + 2);
      else rel = path.basename(normM);
    }
    return {
      remotePath: m,
      localPath: path.join(localDir, ...rel.split("/")),
    };
  });

  let totalFiles = 0;
  let totalBytes = 0;
  for (let i = 0; i < items.length; i += TRANSFER_BATCH_SIZE) {
    const res = await downloadBatch(target, items.slice(i, i + TRANSFER_BATCH_SIZE), timeoutMs);
    totalFiles += res.count;
    totalBytes += res.bytes;
  }
  process.stdout.write(JSON.stringify({ ok: true, direction: "download", kind: "directory", files: totalFiles, bytes: totalBytes, remotePath: remoteDir, localPath: localDir }) + "\n");
}

async function handleDownload(target, remotePath, localPath, { isDir = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (isDir) {
    await handleDownloadDir(target, remotePath, localPath, timeoutMs);
    return;
  }
  try {
    const res = await downloadBatch(target, [{ remotePath, localPath }], timeoutMs);
    process.stdout.write(JSON.stringify({ ok: true, direction: "download", kind: "file", files: res.count, bytes: res.bytes, remotePath, localPath }) + "\n");
  } catch (err) {
    if (err.isNotRegularFile) {
      await handleDownloadDir(target, remotePath, localPath, timeoutMs);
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
  node mcp.mjs <target> <tool> [k=v ...] [k:=json ...] [k=@file ...] [--json '{...}']
  node mcp.mjs <target> computer <op> [k=v ...] [--out shot.png]
  node mcp.mjs <target> upload <localFileOrDir> <remotePath> [--exclude .git,node_modules]
  node mcp.mjs <target> download <remoteFileOrDir> <localPath> [--dir]

Options:
  --config <path>   Explicit mcp_config.json path (else MCP_CONFIG / ./mcp_config.json)
  --timeout <sec>   HTTP timeout in seconds (default: 45, no auto-retry)
  --out <path>      Local file path for image responses (e.g. computer screenshot)
  --json <str>      Raw JSON arguments object
  --stdin-json      Parse stdin as JSON arguments object
  --raw             Print raw MCP result JSON
  --schema          With 'tools', print full JSON inputSchema
  --dir             Force directory mode for 'download' (auto-detected if omitted)
  --exclude <list>  Comma-separated names to skip during directory upload`);
}

async function main() {
  const argv = process.argv.slice(2);
  let configPath = null;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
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
    else if (a === "--timeout" && argv[i + 1]) timeoutMs = Math.max(1000, Number(argv[++i]) * 1000);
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
    await handleUpload(target, rest[0], rest[1], { exclude, timeoutMs });
    return;
  }

  if (cmd === "download") {
    if (rest.length !== 2) throw new Error(`Usage: node mcp.mjs ${targetName} download <remotePath> <localPath>`);
    await handleDownload(target, rest[0], rest[1], { isDir, timeoutMs });
    return;
  }

  const stdinText = await readStdinIfPiped();
  let toolArgs = {};

  if (cmd === "computer") {
    if (rest.length < 1) throw new Error("Usage: node mcp.mjs <target> computer <op> [k=v ...]");
    const [op, ...opRest] = rest;
    const params = jsonArg ? JSON.parse(jsonArg) : parseKvTokens(opRest);
    if (stdinText !== null && (stdinJson || stdinText.trimStart().startsWith("{"))) {
      Object.assign(params, JSON.parse(stdinText));
    }
    toolArgs = Object.keys(params).length > 0 ? { op, params } : { op };
  } else {
    toolArgs = jsonArg ? JSON.parse(jsonArg) : parseKvTokens(rest);
    if (stdinText !== null) {
      if (stdinJson || (!STDIN_FIELD_MAP[cmd] && stdinText.trimStart().startsWith("{"))) {
        Object.assign(toolArgs, JSON.parse(stdinText));
      } else if (STDIN_FIELD_MAP[cmd] && toolArgs[STDIN_FIELD_MAP[cmd]] === undefined) {
        toolArgs[STDIN_FIELD_MAP[cmd]] = stdinText;
      }
    }
  }

  const result = await mcpRpc(target, "tools/call", { name: cmd, arguments: toolArgs }, timeoutMs);
  if (result?.isError) {
    renderResult(result, { raw, out });
    process.exit(1);
  }
  renderResult(result, { raw, out });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`error: ${err?.message ?? String(err)}`);
    process.exit(1);
  });
}
