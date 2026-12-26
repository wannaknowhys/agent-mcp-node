// File search tools: glob and grep (ripgrep-accelerated with pure-JS fallback).

import { Worker, workerData, parentPort } from "node:worker_threads";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Workspace, ToolError, decodeText, looksBinary, normalizeNewlines } from "./workspace.mjs";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const TIMEOUT_MS = 30_000;
const MAX_BRACE_EXPANSIONS = 64;
const MAX_GREP_FILE_BYTES = 10 * 1024 * 1024;
const MAX_GREP_LINE_CHARS = 500;
const IS_WIN = process.platform === "win32";

export const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  "temp",
  "tmp",
]);

function clampLimit(limit) {
  if (limit === undefined || limit === null) return DEFAULT_LIMIT;
  const n = Math.trunc(Number(limit));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, n);
}

/**
 * Expand brace expressions like `src/{a,b}/*.{js,mjs}` up to MAX_BRACE_EXPANSIONS.
 */
function expandBraces(pattern) {
  const results = [pattern];
  const out = [];

  while (results.length > 0 && out.length < MAX_BRACE_EXPANSIONS) {
    const cur = results.shift();
    let depth = 0;
    let start = -1;
    let end = -1;
    const commas = [];

    for (let i = 0; i < cur.length; i += 1) {
      const ch = cur[i];
      if (ch === "\\" && i + 1 < cur.length) {
        i += 1;
        continue;
      }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          end = i;
          break;
        }
      } else if (ch === "," && depth === 1) {
        commas.push(i);
      }
    }

    if (start === -1 || end === -1 || commas.length === 0) {
      out.push(cur);
      continue;
    }

    const prefix = cur.slice(0, start);
    const suffix = cur.slice(end + 1);
    const parts = [];
    let prev = start + 1;
    for (const cIdx of commas) {
      parts.push(cur.slice(prev, cIdx));
      prev = cIdx + 1;
    }
    parts.push(cur.slice(prev, end));

    for (const part of parts) {
      if (results.length + out.length >= MAX_BRACE_EXPANSIONS) break;
      results.push(`${prefix}${part}${suffix}`);
    }
  }

  return out;
}

/**
 * Convert a POSIX-style glob pattern (supporting **, *, ?, [...]) to a RegExp.
 */
function globToRegExp(glob) {
  const norm = glob.replace(/\\/g, "/");
  let re = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "[") {
      const close = norm.indexOf("]", i + 1);
      if (close === -1) {
        re += "\\[";
        i += 1;
      } else {
        let body = norm.slice(i + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        re += `[${body}]`;
        i = close + 1;
      }
    } else if ("\\^$.|+()".includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re, IS_WIN ? "i" : "");
}

function compileGlobMatchers(pattern) {
  const expanded = expandBraces(pattern.replace(/\\/g, "/"));
  return expanded.map((p) => {
    const cleaned = p.startsWith("./") ? p.slice(2) : p;
    return globToRegExp(cleaned);
  });
}

function splitAbsoluteGlob(pattern) {
  const norm = pattern.replace(/\\/g, "/");
  const wildcardIdx = norm.search(/[*?[{]/);
  if (wildcardIdx === -1) {
    return { base: path.dirname(pattern), relPattern: path.basename(pattern) };
  }
  const slashBefore = norm.lastIndexOf("/", wildcardIdx);
  if (slashBefore <= 0) {
    return { base: path.parse(pattern).root, relPattern: norm.replace(/^\/+/, "") };
  }
  return {
    base: norm.slice(0, slashBefore),
    relPattern: norm.slice(slashBefore + 1),
  };
}

function isHiddenName(name) {
  return name.startsWith(".") && name !== "." && name !== "..";
}

const MAX_GLOB_ENTRIES = 100_000;

// Bound directory buffers by depth and close handles on early return.
function* walkFiles(dir, state, hidden, rel = "") {
  let handle;
  try {
    handle = fs.opendirSync(dir);
  } catch {
    return;
  }
  try {
    while (!state.timedOut && !state.capped) {
      if (Date.now() >= state.deadline) {
        state.timedOut = true;
        return;
      }
      let entry;
      try {
        entry = handle.readSync();
      } catch {
        return;
      }
      if (!entry) return;
      if (state.maxEntries > 0 && ++state.scanned > state.maxEntries) {
        state.capped = true;
        return;
      }
      if (entry.isSymbolicLink() || (!hidden && isHiddenName(entry.name))) continue;
      const fullPath = path.join(dir, entry.name);
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) {
        yield* walkFiles(fullPath, state, hidden, entryRel);
      } else if (entry.isFile()) {
        yield { fullPath, entryRel };
      }
    }
  } finally {
    handle.closeSync();
  }
}

function newestFirst(a, b) {
  return b.mtimeMs - a.mtimeMs || a.display.localeCompare(b.display);
}

/**
 * Find files matching a glob pattern, sorted newest-first by mtime.
 */
export function globTool(workspace, { pattern, path: rawPath, hidden = false, limit, maxEntries = MAX_GLOB_ENTRIES }) {
  if (typeof pattern !== "string" || pattern.trim() === "") {
    throw new ToolError("pattern must be a non-empty string.");
  }

  let searchRoot;
  let relPattern = pattern.trim();

  if (rawPath) {
    searchRoot = workspace.resolve(rawPath, { mustExist: true, allowRoot: true });
  } else if (path.isAbsolute(relPattern)) {
    const split = splitAbsoluteGlob(relPattern);
    searchRoot = workspace.resolve(split.base, { mustExist: true, allowRoot: true });
    relPattern = split.relPattern;
  } else {
    searchRoot = workspace.root;
  }

  const stat = fs.statSync(searchRoot);
  if (!stat.isDirectory()) {
    throw new ToolError(`Search path is not a directory: ${workspace.display(searchRoot)}`);
  }

  const matchers = compileGlobMatchers(relPattern);
  const cap = clampLimit(limit);
  const entryCap = Number.isFinite(Number(maxEntries)) && Number(maxEntries) > 0
    ? Math.trunc(Number(maxEntries))
    : MAX_GLOB_ENTRIES;
  const state = {
    deadline: Date.now() + TIMEOUT_MS,
    timedOut: false,
    maxEntries: entryCap,
    scanned: 0,
    capped: false,
  };
  const matches = [];
  let total = 0;
  for (const { fullPath, entryRel } of walkFiles(searchRoot, state, hidden)) {
    if (!matchers.some((re) => re.test(entryRel))) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(fullPath).mtimeMs;
    } catch {
      // A file can disappear before stat.
    }
    total++;
    matches.push({ display: workspace.display(fullPath), mtimeMs });
    // Batch pruning retains the exact top K without storing every match.
    if (matches.length >= 2 * cap) {
      matches.sort(newestFirst);
      matches.length = cap;
    }
  }
  const { timedOut, capped } = state;

  if (matches.length === 0) {
    const suffix = timedOut
      ? " (search timed out)"
      : capped
        ? ` (scan capped at ${entryCap} entries)`
        : "";
    return {
      content: [
        {
          type: "text",
          text: `No files found matching '${pattern}' in '${workspace.display(searchRoot)}'${suffix}.`,
        },
      ],
    };
  }

  matches.sort(newestFirst);
  const shown = matches.slice(0, cap);
  const lines = [
    `Found ${shown.length} file(s) matching '${pattern}':`,
    ...shown.map((m) => m.display),
  ];
  if (total > cap) {
    lines.push(`... [limited to ${cap}; ${total}${timedOut || capped ? "+" : ""} matches]`);
  } else if (timedOut) {
    lines.push("... [search timed out before completing]");
  } else if (capped) {
    lines.push(`... [scan capped at ${entryCap} entries before completing]`);
  }

  return { content: [{ type: "text", text: lines.join("\n") }] };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateGrepLine(line) {
  if (line.length <= MAX_GREP_LINE_CHARS) return line;
  return `${line.slice(0, MAX_GREP_LINE_CHARS)}…`;
}

function runRipgrep(workspace, targetPath, { pattern, include, caseSensitive, literal, cap, deadline }) {
  return new Promise((resolve, reject) => {
    const args = [
      "--no-heading",
      "--with-filename",
      "--line-number",
      "--color=never",
      "--max-filesize=10M",
    ];
    if (literal) args.push("-F");
    if (!caseSensitive) args.push("-i");
    if (include) {
      for (const part of expandBraces(include)) {
        args.push("--glob", part);
      }
    }
    for (const dir of IGNORED_DIRS) {
      args.push("--glob", `!${dir}/**`);
      args.push("--glob", `!**/${dir}/**`);
    }
    args.push("--", pattern, targetPath);

    const child = spawn("rg", args, {
      cwd: workspace.root,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const matches = [];
    let capped = false;
    let timedOut = false;
    let stderr = "";
    let carry = "";

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
    }, Math.max(1, deadline - Date.now()));

    const processLine = (rawLine) => {
      if (!rawLine || matches.length >= cap) return;
      // On Windows, absolute paths begin with C:\..., so find :digits: separator.
      const match = rawLine.match(/^(.+?):(\d+):(.*)$/);
      if (!match) return;
      const filePart = match[1];
      const lineNum = match[2];
      const content = match[3];
      const absFile = path.isAbsolute(filePart)
        ? filePart
        : path.resolve(workspace.root, filePart);
      matches.push(`${workspace.display(absFile)}:${lineNum}: ${truncateGrepLine(content)}`);
      if (matches.length >= cap) {
        capped = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill error.
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (capped || timedOut) return;
      const text = carry + chunk;
      const lines = text.split(/\r?\n/);
      // Keep room for a Windows path, line number and preview.
      carry = (lines.pop() ?? "").slice(0, 32768 + 64 + MAX_GREP_LINE_CHARS);
      for (const line of lines) {
        processLine(line);
        if (capped) break;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (carry && !capped && !timedOut) processLine(carry);
      // rg exit codes: 0 = matches, 1 = no matches, 2 = error (unless killed by us on cap/timeout).
      if (code === 2 && !capped && !timedOut && matches.length === 0) {
        reject(new ToolError(`grep failed: ${stderr.trim() || "invalid pattern"}`));
        return;
      }
      resolve({ matches, capped, timedOut });
    });
  });
}

function runPureJsGrep(workspace, targetPath, { pattern, include, caseSensitive, literal, cap, deadline }) {
  let regex;
  try {
    const source = literal ? escapeRegExp(pattern) : pattern;
    regex = new RegExp(source, caseSensitive ? "" : "i");
  } catch (err) {
    throw new ToolError(`Invalid regex pattern '${pattern}': ${err.message}`);
  }

  const includeMatchers = include ? compileGlobMatchers(include) : null;
  const state = { deadline, timedOut: false };
  const matches = [];
  let capped = false;

  const inspectFile = (fullPath, relForInclude) => {
    if (includeMatchers) {
      const baseName = path.basename(fullPath);
      const ok = includeMatchers.some(
        (re) => re.test(relForInclude) || re.test(baseName),
      );
      if (!ok) return;
    }

    // Read at most the original file size even if a log keeps growing.
    let fd;
    let raw;
    try {
      fd = fs.openSync(fullPath, "r");
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_GREP_FILE_BYTES) return;
      raw = Buffer.allocUnsafe(st.size);
      let offset = 0;
      while (offset < raw.length) {
        const count = fs.readSync(fd, raw, offset, raw.length - offset, null);
        if (!count) break;
        offset += count;
      }
      raw = raw.subarray(0, offset);
    } catch {
      return;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    if (looksBinary(raw)) return;

    const { text } = decodeText(raw);
    const normalized = normalizeNewlines(text);
    const disp = workspace.display(fullPath);
    let start = 0;
    for (let number = 1; start <= normalized.length; number++) {
      if (Date.now() >= deadline) {
        state.timedOut = true;
        return;
      }
      const end = normalized.indexOf("\n", start);
      const line = normalized.slice(start, end < 0 ? undefined : end);
      if (regex.test(line)) {
        matches.push(`${disp}:${number}: ${truncateGrepLine(line)}`);
        if (matches.length >= cap) {
          capped = true;
          return;
        }
      }
      if (end < 0) break;
      start = end + 1;
    }
  };

  if (fs.statSync(targetPath).isFile()) {
    inspectFile(targetPath, path.basename(targetPath));
  } else {
    for (const { fullPath, entryRel } of walkFiles(targetPath, state, true)) {
      inspectFile(fullPath, entryRel);
      if (capped || state.timedOut) break;
    }
  }
  return { matches, capped, timedOut: state.timedOut };
}

// JS uses ECMAScript regex and includes hidden/ignored files except IGNORED_DIRS.
// rg uses Rust regex and its own hidden-file and ignore rules. Never retry a
// rejected rg pattern in a different dialect.
if (workerData?.kind === "agent-mcp-js-grep") {
  try {
    const { root, allowOutside, targetPath, options } = workerData;
    const result = runPureJsGrep(new Workspace(root, allowOutside), targetPath, options);
    parentPort.postMessage({ result });
  } catch (err) {
    parentPort.postMessage({ error: err.message });
  }
}

function isolatedGrep(workspace, targetPath, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: {
        kind: "agent-mcp-js-grep", root: workspace.root,
        allowOutside: workspace.allowOutside, targetPath, options,
      },
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    // A single RegExp.test can outlive all cooperative deadline checks.
    const timer = setTimeout(() => {
      resolve({ matches: [], capped: false, timedOut: true });
      void worker.terminate();
    }, Math.max(1, options.deadline - Date.now()));
    worker.once("message", ({ result, error }) => {
      clearTimeout(timer);
      if (error) reject(new ToolError(error));
      else resolve(result);
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      clearTimeout(timer);
      if (code) reject(new ToolError(`Search worker exited with code ${code}`));
    });
  });
}

/**
 * Search file contents using ripgrep when available, with a pure-JS fallback.
 */
export async function grepTool(
  workspace,
  { pattern, path: rawPath, include, caseSensitive = true, literal = false, limit },
  { timeoutMs = TIMEOUT_MS, useRipgrep = true } = {},
) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new ToolError("pattern must be a non-empty string.");
  }

  const targetPath = rawPath
    ? workspace.resolve(rawPath, { mustExist: true, allowRoot: true })
    : workspace.root;
  const cap = clampLimit(limit);

  const options = {
    pattern, include, caseSensitive, literal, cap, deadline: Date.now() + timeoutMs,
  };
  let result;
  if (useRipgrep) {
    try {
      result = await runRipgrep(workspace, targetPath, options);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  result ??= await isolatedGrep(workspace, targetPath, options);

  const { matches, capped, timedOut } = result;
  if (matches.length === 0) {
    const suffix = timedOut ? " (search timed out)" : "";
    return {
      content: [
        {
          type: "text",
          text: `No matches found for '${pattern}' in '${workspace.display(targetPath)}'${suffix}.`,
        },
      ],
    };
  }

  const lines = [`Found ${matches.length} match(es) for '${pattern}':`, ...matches];
  if (capped) {
    lines.push(`... [limited to ${cap} matches]`);
  } else if (timedOut) {
    lines.push("... [search timed out before completing]");
  }
  return { content: [{ type: "text", text: lines.join("\n") }] };
}
