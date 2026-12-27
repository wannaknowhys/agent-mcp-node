// File search tools: glob and grep (ripgrep-accelerated with pure-JS fallback).

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ToolError, decodeText, looksBinary, normalizeNewlines } from "./workspace.mjs";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const TIMEOUT_MS = 30_000;
const MAX_BRACE_EXPANSIONS = 64;
const MAX_GREP_FILE_BYTES = 10 * 1024 * 1024;
const MAX_GREP_LINE_CHARS = 500;
const MAX_GLOB_ENTRIES = 50_000;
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

/**
 * Find files matching a glob pattern, sorted newest-first by mtime.
 */
export function globTool(
  workspace,
  { pattern, path: rawPath, hidden = false, includeIgnored = false, limit },
  { maxEntries = MAX_GLOB_ENTRIES } = {},
) {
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
  const deadline = Date.now() + TIMEOUT_MS;
  const matches = [];
  let timedOut = false;
  let scanCapped = false;
  let visited = 0;

  const stack = [{ dir: searchRoot, rel: "" }];
  while (stack.length > 0 && !scanCapped) {
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    const { dir, rel } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) {
        scanCapped = true;
        break;
      }
      if (!hidden && isHiddenName(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;

      const fullPath = path.join(dir, entry.name);
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (!includeIgnored && IGNORED_DIRS.has(entry.name)) continue;
        stack.push({ dir: fullPath, rel: entryRel });
      } else if (entry.isFile()) {
        if (matchers.some((re) => re.test(entryRel))) {
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(fullPath).mtimeMs;
          } catch {
            // Keep 0 if stat races with deletion.
          }
          matches.push({
            display: workspace.display(fullPath),
            mtimeMs,
          });
        }
      }
    }
  }

  if (matches.length === 0) {
    const suffix = timedOut
      ? " (search timed out)"
      : scanCapped
        ? ` (scan stopped after ${maxEntries} entries)`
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

  matches.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.display.localeCompare(b.display);
  });

  const shown = matches.slice(0, cap);
  const lines = [
    `Found ${shown.length} file(s) matching '${pattern}':`,
    ...shown.map((m) => m.display),
  ];
  if (matches.length > cap) {
    lines.push(`... [limited to ${cap}; ${matches.length}${timedOut || scanCapped ? "+" : ""} matches]`);
  } else if (timedOut) {
    lines.push("... [search timed out before completing]");
  } else if (scanCapped) {
    lines.push(`... [scan stopped after ${maxEntries} entries; narrow 'path' or 'pattern']`);
  }

  return { content: [{ type: "text", text: lines.join("\n") }] };
}

let cachedRgAvailable = null;

function hasRipgrep() {
  if (cachedRgAvailable !== null) return cachedRgAvailable;
  try {
    const res = spawnSync("rg", ["--version"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 3000,
    });
    cachedRgAvailable = res.status === 0;
  } catch {
    cachedRgAvailable = false;
  }
  return cachedRgAvailable;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function truncateGrepLine(line) {
  if (line.length <= MAX_GREP_LINE_CHARS) return line;
  return `${line.slice(0, MAX_GREP_LINE_CHARS)}…`;
}

function runRipgrep(workspace, targetPath, { pattern, include, caseSensitive, literal, cap }) {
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
        child.kill();
      } catch {
        // Ignore kill error.
      }
    }, TIMEOUT_MS);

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
          child.kill();
        } catch {
          // Ignore kill error.
        }
      }
    };

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    child.stdout.on("data", (chunk) => {
      if (capped) return;
      const text = carry + stdoutDecoder.write(chunk);
      const lines = text.split(/\r?\n/);
      carry = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
        if (capped) break;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += stderrDecoder.write(chunk);
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const rest = stdoutDecoder.end();
      if (rest) carry += rest;
      stderr += stderrDecoder.end();
      if (carry && !capped) processLine(carry);
      // rg exit codes: 0 = matches, 1 = no matches, 2 = error (unless killed by us on cap/timeout).
      if (code === 2 && !capped && !timedOut && matches.length === 0) {
        reject(new ToolError(`grep failed: ${stderr.trim() || "invalid pattern"}`));
        return;
      }
      resolve({ matches, capped, timedOut });
    });
  });
}

function runPureJsGrep(workspace, targetPath, { pattern, include, caseSensitive, literal, cap }) {
  let regex;
  try {
    const source = literal ? escapeRegExp(pattern) : pattern;
    regex = new RegExp(source, caseSensitive ? "" : "i");
  } catch (err) {
    throw new ToolError(`Invalid regex pattern '${pattern}': ${err.message}`);
  }

  const includeMatchers = include ? compileGlobMatchers(include) : null;
  const deadline = Date.now() + TIMEOUT_MS;
  const matches = [];
  let capped = false;
  let timedOut = false;

  const inspectFile = (fullPath, relForInclude) => {
    if (includeMatchers) {
      const baseName = path.basename(fullPath);
      const ok = includeMatchers.some(
        (re) => re.test(relForInclude) || re.test(baseName),
      );
      if (!ok) return;
    }

    let st;
    try {
      st = fs.statSync(fullPath);
    } catch {
      return;
    }
    if (!st.isFile() || st.size > MAX_GREP_FILE_BYTES) return;

    let raw;
    try {
      raw = fs.readFileSync(fullPath);
    } catch {
      return;
    }
    if (looksBinary(raw)) return;

    const { text } = decodeText(raw);
    const lines = normalizeNewlines(text).split("\n");
    const disp = workspace.display(fullPath);

    for (let i = 0; i < lines.length; i += 1) {
      if (regex.test(lines[i])) {
        matches.push(`${disp}:${i + 1}: ${truncateGrepLine(lines[i])}`);
        if (matches.length >= cap) {
          capped = true;
          return;
        }
      }
    }
  };

  const targetStat = fs.statSync(targetPath);
  if (targetStat.isFile()) {
    inspectFile(targetPath, path.basename(targetPath));
    return { matches, capped, timedOut };
  }

  const stack = [{ dir: targetPath, rel: "" }];
  while (stack.length > 0 && !capped) {
    if (Date.now() > deadline) {
      timedOut = true;
      break;
    }
    const { dir, rel } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        stack.push({ dir: fullPath, rel: entryRel });
      } else if (entry.isFile()) {
        inspectFile(fullPath, entryRel);
        if (capped) break;
      }
    }
  }

  return { matches, capped, timedOut };
}

/**
 * Search file contents using ripgrep when available, with a pure-JS fallback.
 */
export async function grepTool(
  workspace,
  { pattern, path: rawPath, include, caseSensitive = true, literal = false, limit },
) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new ToolError("pattern must be a non-empty string.");
  }

  const targetPath = rawPath
    ? workspace.resolve(rawPath, { mustExist: true, allowRoot: true })
    : workspace.root;
  const cap = clampLimit(limit);

  let result;
  if (hasRipgrep()) {
    try {
      result = await runRipgrep(workspace, targetPath, {
        pattern,
        include,
        caseSensitive,
        literal,
        cap,
      });
    } catch (err) {
      if (err instanceof ToolError) throw err;
      result = runPureJsGrep(workspace, targetPath, {
        pattern,
        include,
        caseSensitive,
        literal,
        cap,
      });
    }
  } else {
    result = runPureJsGrep(workspace, targetPath, {
      pattern,
      include,
      caseSensitive,
      literal,
      cap,
    });
  }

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
