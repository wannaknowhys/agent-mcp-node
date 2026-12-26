// Shared task checkpoint module for Web AI (MCP) and Codex CLI paths.
//
// Responsibilities:
// - Append-only SQLite checkpoint history with atomic sequence assignment.
// - Automatic collection hooks for Web AI updates, Codex CLI events/completion,
//   and catchable interruptions (process restart, timeout, cancellation).
// - Read-only Git worktree inspection (never commits, resets, or modifies code).
// - Recovery combining the latest valid checkpoint with live worktree state.
// - Sensitive data redaction prior to persistence and sharing.
// - OAuth identity, task ownership, parameter validation, and legacy compatibility.

import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { redactSecrets, redactSecretsWithCount } from "../audit.mjs";
import { actor } from "./board.mjs";

export { redactSecrets, redactSecretsWithCount };

const execFileAsync = promisify(execFile);

export const CHECKPOINT_SCHEMA_VERSION = 1;
export const MAX_CHECKPOINT_BYTES = 32 * 1024;
export const MAX_WORKTREE_FILES = 200;
export const MAX_FINGERPRINT_FILE_BYTES = 256 * 1024;
export const MAX_FINGERPRINT_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_FINGERPRINT_FILES = 100;
export const MAX_FINGERPRINT_MS = 1500;
export const GIT_INSPECT_TIMEOUT_MS = 10_000;
export const CHECKPOINT_SOURCES = Object.freeze(["mcp", "codex", "system"]);
export const CHECKPOINT_TRIGGERS = Object.freeze([
  "manual",
  "progress",
  "heartbeat",
  "periodic",
  "phase_end",
  "interrupt",
  "handoff",
  "review",
  "failed",
  "stopped",
  "complete",
]);
export const TEST_STATUSES = Object.freeze(["passed", "failed", "skipped", "partial", "missing"]);

const ACTOR_RE = /^[a-f0-9]{24}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Zod schemas for parameter validation and MCP integration reuse.
const shortText = z.string().trim().max(500);
const itemList = z.array(z.string().trim().min(1).max(300)).max(60);

export const progressSchema = z.object({
  percent: z.number().min(0).max(100).nullable().optional(),
  phase: z.string().trim().max(120).nullable().optional(),
  summary: z.string().trim().max(2000).nullable().optional(),
}).strict();

export const testResultsSchema = z.object({
  status: z.enum(TEST_STATUSES).optional(),
  passed: z.number().int().nonnegative().nullable().optional(),
  failed: z.number().int().nonnegative().nullable().optional(),
  skipped: z.number().int().nonnegative().nullable().optional(),
  command: z.string().trim().max(300).nullable().optional(),
  summary: z.string().trim().max(1000).nullable().optional(),
}).strict();

export const checkpointSaveSchema = z.object({
  taskId: z.string().regex(UUID_RE, "Invalid taskId UUID"),
  source: z.enum(CHECKPOINT_SOURCES).default("mcp"),
  trigger: z.enum(CHECKPOINT_TRIGGERS).default("manual"),
  progress: progressSchema.optional(),
  completed: itemList.optional(),
  remaining: itemList.optional(),
  modifiedFiles: z.array(shortText).max(200).optional(),
  testResults: testResultsSchema.optional(),
  note: z.string().trim().max(2000).optional(),
  directory: z.string().trim().min(1).max(1000).optional(),
  // Internal: automatic-checkpoint dedup fingerprint, persisted so dedup
  // state can be rebuilt after a restart instead of re-saving duplicates.
  autoFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

export const checkpointListSchema = z.object({
  taskId: z.string().regex(UUID_RE, "Invalid taskId UUID"),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  includeInvalid: z.boolean().default(false),
}).strict();

export const checkpointRecoverSchema = z.object({
  taskId: z.string().regex(UUID_RE, "Invalid taskId UUID"),
  directory: z.string().trim().min(1).max(1000).optional(),
  requireOwner: z.boolean().default(false),
}).strict();

export const checkpointToolSchemas = Object.freeze({
  save: checkpointSaveSchema.shape,
  list: checkpointListSchema.shape,
  recover: checkpointRecoverSchema.shape,
});

/**
 * Resolve OAuth actor identity and verify task ownership / access rules.
 * - Write operations require a valid OAuth actor matching task.owner, unless
 *   explicitly invoked by internal "system" for interrupt recovery.
 * - Read/recover operations require a valid OAuth actor (or "system"); when
 *   requireOwner is true, actor must also match task.owner.
 */
export function resolveActor({ who = null, clientId = null, allowSystem = false } = {}) {
  if (who === "system") {
    if (!allowSystem) throw new Error("OAuth client required");
    return "system";
  }
  if (clientId !== null && clientId !== undefined) {
    return actor(clientId);
  }
  if (typeof who === "string" && ACTOR_RE.test(who)) {
    return who;
  }
  throw new Error("OAuth client required");
}

export function authorizeCheckpointAccess({
  who = null,
  clientId = null,
  task = null,
  mode = "read",
  allowSystem = false,
  requireOwner = false,
} = {}) {
  const identity = resolveActor({ who, clientId, allowSystem });
  if (mode === "write") {
    if (!task) throw new Error("Task is required to save a checkpoint");
    if (identity !== "system") {
      if (!task.owner) throw new Error("Task must be claimed before saving checkpoints");
      if (task.owner !== identity) {
        throw new Error("Only the current task owner can save checkpoints");
      }
    }
  } else if (requireOwner && identity !== "system") {
    if (!task || task.owner !== identity) {
      throw new Error("Only the current task owner can access this checkpoint");
    }
  }
  return identity;
}

function classifyGitError(err) {
  if (err?.killed || err?.code === "ETIMEDOUT" || /timed?\s*out/i.test(String(err?.message ?? ""))) {
    return "timeout";
  }
  if (err?.code === "EACCES" || err?.code === "EPERM" || /permission denied/i.test(String(err?.message ?? ""))) {
    return "permission_denied";
  }
  return "git_error";
}

function runGitReadOnly(cwd, args, timeoutMs = GIT_INSPECT_TIMEOUT_MS) {
  return execFileSync("git", args, {
    cwd,
    timeout: timeoutMs,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function runGitReadOnlyAsync(cwd, args, timeoutMs = GIT_INSPECT_TIMEOUT_MS) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: timeoutMs,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

/**
 * Parse `git status --porcelain=v1 -z` output, distinguishing staged, unstaged,
 * untracked, staged-then-modified (e.g. MM/AM/RM), renames/copies (preserving `from`),
 * and folded directories (entries ending with `/`).
 */
export function parsePorcelainStatus(raw) {
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const renames = [];
  const gitEntries = new Map();
  const tokens = String(raw ?? "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3).replaceAll("\\", "/");
    if (!filePath) continue;
    if (xy === "??") {
      untracked.push(filePath);
      gitEntries.set(filePath, {
        code: "??",
        staged: false,
        unstaged: false,
        untracked: true,
        renamed: false,
        from: null,
        directoryFolded: filePath.endsWith("/"),
      });
    } else {
      const x = xy[0];
      const y = xy[1];
      const isStaged = Boolean(x && x !== " ");
      const isUnstaged = Boolean(y && y !== " ");
      const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";
      let origPath = null;
      // For renames/copies in -z output, the next NUL-delimited token is the source path.
      if (isRenameOrCopy && i + 1 < tokens.length) {
        origPath = tokens[++i].replaceAll("\\", "/") || null;
      }
      if (isStaged) staged.push(filePath);
      if (isUnstaged) unstaged.push(filePath);
      if (isRenameOrCopy) {
        renames.push({
          from: origPath,
          to: filePath,
          code: xy,
          staged: isStaged,
          unstaged: isUnstaged,
        });
      }
      gitEntries.set(filePath, {
        code: xy,
        staged: isStaged,
        unstaged: isUnstaged,
        untracked: false,
        renamed: isRenameOrCopy,
        from: origPath,
        directoryFolded: false,
      });
    }
  }
  const sortedStaged = [...new Set(staged)].sort();
  const sortedUnstaged = [...new Set(unstaged)].sort();
  const sortedUntracked = [...new Set(untracked)].sort();
  const sortedAll = [...new Set([...sortedStaged, ...sortedUnstaged, ...sortedUntracked])].sort();
  renames.sort((a, b) => a.to.localeCompare(b.to) || String(a.from ?? "").localeCompare(String(b.from ?? "")));
  return {
    staged: sortedStaged,
    unstaged: sortedUnstaged,
    untracked: sortedUntracked,
    renames,
    all: sortedAll,
    gitEntries,
  };
}

/**
 * Parse `git diff --cached --raw -z` output to capture staged blob OIDs in a
 * single read-only command without reading file contents or spawning per-file processes.
 */
export function parseCachedRawDiff(raw) {
  const indexOids = new Map();
  const tokens = String(raw ?? "").split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const meta = tokens[i];
    if (!meta || !meta.startsWith(":")) continue;
    const parts = meta.slice(1).trim().split(/\s+/);
    if (parts.length < 5) continue;
    const newOid = parts[3];
    const status = parts[4];
    const firstPath = tokens[++i];
    if (!firstPath) continue;
    let targetPath = firstPath.replaceAll("\\", "/");
    if ((status.startsWith("R") || status.startsWith("C")) && i + 1 < tokens.length) {
      targetPath = tokens[++i].replaceAll("\\", "/") || targetPath;
    }
    if (newOid && !/^0+$/.test(newOid)) {
      indexOids.set(targetPath, newOid);
    }
  }
  return indexOids;
}

function makeFingerprintEntry(meta, indexOid, fp) {
  return {
    status: fp.status,
    digest: fp.digest ?? null,
    size: fp.size ?? null,
    ...(fp.reason ? { reason: fp.reason } : {}),
    gitStatus: meta?.code ?? "unknown",
    staged: Boolean(meta?.staged),
    unstaged: Boolean(meta?.unstaged),
    untracked: Boolean(meta?.untracked),
    renamed: Boolean(meta?.renamed),
    ...(meta?.from ? { from: meta.from } : {}),
    ...(indexOid ? { indexOid } : {}),
  };
}

function normalizeFingerprintBudget(options = {}) {
  return {
    maxFileBytes: Number.isSafeInteger(options.maxFileBytes) && options.maxFileBytes > 0
      ? options.maxFileBytes
      : MAX_FINGERPRINT_FILE_BYTES,
    maxTotalBytes: Number.isSafeInteger(options.maxTotalBytes) && options.maxTotalBytes > 0
      ? options.maxTotalBytes
      : MAX_FINGERPRINT_TOTAL_BYTES,
    maxFiles: Number.isSafeInteger(options.maxFiles) && options.maxFiles > 0
      ? options.maxFiles
      : MAX_FINGERPRINT_FILES,
    maxMs: Number.isFinite(options.maxMs) && options.maxMs > 0
      ? options.maxMs
      : MAX_FINGERPRINT_MS,
    usedBytes: 0,
    hashedFiles: 0,
    deadline: Date.now() + (Number.isFinite(options.maxMs) && options.maxMs > 0 ? options.maxMs : MAX_FINGERPRINT_MS),
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : GIT_INSPECT_TIMEOUT_MS,
  };
}

function pathWithin(root, target) {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function stableFile(before, after, bytes) {
  return after.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && after.size === bytes &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function hashFileBoundedSync(directory, relPath, meta, budget) {
  if (meta?.directoryFolded || relPath.endsWith("/")) {
    return { status: "directory_folded", digest: null, size: null, reason: "directory_entry_folded" };
  }
  if (budget.hashedFiles >= budget.maxFiles) {
    return { status: "limit_exceeded", digest: null, size: null, reason: "max_files_exceeded" };
  }
  if (Date.now() > budget.deadline) {
    return { status: "timeout", digest: null, size: null, reason: "fingerprint_time_budget_exceeded" };
  }
  const fullPath = path.join(directory, relPath);
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "missing", digest: null, size: null, reason: "file_missing" };
    }
    return { status: "read_error", digest: null, size: null, reason: err?.code ?? "lstat_error" };
  }
  if (stat.isSymbolicLink()) {
    return { status: "symlink", digest: null, size: null, reason: "symlink_not_followed" };
  }
  if (stat.isDirectory()) {
    return { status: "directory_folded", digest: null, size: null, reason: "directory_entry_folded" };
  }
  if (!stat.isFile()) {
    return { status: "read_error", digest: null, size: null, reason: "not_regular_file" };
  }
  if (stat.size > budget.maxFileBytes) {
    return { status: "too_large", digest: null, size: stat.size, reason: "file_size_limit_exceeded" };
  }
  if (budget.usedBytes + stat.size > budget.maxTotalBytes) {
    return { status: "budget_exceeded", digest: null, size: stat.size, reason: "total_byte_budget_exceeded" };
  }
  let fd;
  try {
    if (!pathWithin(fs.realpathSync(directory), fs.realpathSync(fullPath))) {
      return { status: "read_error", digest: null, size: null, reason: "path_outside_worktree" };
    }
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!stableFile(stat, opened, stat.size)) {
      return { status: "read_error", digest: null, size: null, reason: "file_changed_before_read" };
    }
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, budget.maxFileBytes + 1));
    let totalRead = 0;
    while (totalRead < buf.length) {
      if (Date.now() > budget.deadline) return {status: "timeout", digest: null, size: null, reason: "fingerprint_time_budget_exceeded"};
      const n = fs.readSync(fd, buf, totalRead, buf.length - totalRead, null);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > budget.maxFileBytes) {
      return { status: "too_large", digest: null, size: totalRead, reason: "file_grew_past_limit" };
    }
    if (budget.usedBytes + totalRead > budget.maxTotalBytes) {
      return { status: "budget_exceeded", digest: null, size: totalRead, reason: "total_byte_budget_exceeded" };
    }
    if (!stableFile(opened, fs.fstatSync(fd), totalRead) || Date.now() > budget.deadline) {
      return {status: "read_error", digest: null, size: null, reason: "file_changed_during_read_or_timeout"};
    }
    budget.usedBytes += totalRead;
    budget.hashedFiles += 1;
    const digest = createHash("sha256").update(buf.subarray(0, totalRead)).digest("hex");
    return { status: "hashed", digest, size: totalRead };
  } catch (err) {
    return { status: "read_error", digest: null, size: null, reason: err?.code ?? "read_error" };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

async function hashFileBoundedAsync(directory, relPath, meta, budget) {
  if (meta?.directoryFolded || relPath.endsWith("/")) {
    return { status: "directory_folded", digest: null, size: null, reason: "directory_entry_folded" };
  }
  if (budget.hashedFiles >= budget.maxFiles) {
    return { status: "limit_exceeded", digest: null, size: null, reason: "max_files_exceeded" };
  }
  if (Date.now() > budget.deadline) {
    return { status: "timeout", digest: null, size: null, reason: "fingerprint_time_budget_exceeded" };
  }
  const fullPath = path.join(directory, relPath);
  let stat;
  try {
    stat = await fs.promises.lstat(fullPath);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
      return { status: "missing", digest: null, size: null, reason: "file_missing" };
    }
    return { status: "read_error", digest: null, size: null, reason: err?.code ?? "lstat_error" };
  }
  if (stat.isSymbolicLink()) {
    return { status: "symlink", digest: null, size: null, reason: "symlink_not_followed" };
  }
  if (stat.isDirectory()) {
    return { status: "directory_folded", digest: null, size: null, reason: "directory_entry_folded" };
  }
  if (!stat.isFile()) {
    return { status: "read_error", digest: null, size: null, reason: "not_regular_file" };
  }
  if (stat.size > budget.maxFileBytes) {
    return { status: "too_large", digest: null, size: stat.size, reason: "file_size_limit_exceeded" };
  }
  if (budget.usedBytes + stat.size > budget.maxTotalBytes) {
    return { status: "budget_exceeded", digest: null, size: stat.size, reason: "total_byte_budget_exceeded" };
  }
  let handle;
  try {
    if (!pathWithin(await fs.promises.realpath(directory), await fs.promises.realpath(fullPath))) {
      return { status: "read_error", digest: null, size: null, reason: "path_outside_worktree" };
    }
    handle = await fs.promises.open(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!stableFile(stat, opened, stat.size)) {
      return { status: "read_error", digest: null, size: null, reason: "file_changed_before_read" };
    }
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, budget.maxFileBytes + 1));
    let totalRead = 0;
    while (totalRead < buf.length) {
      if (Date.now() > budget.deadline) return {status: "timeout", digest: null, size: null, reason: "fingerprint_time_budget_exceeded"};
      const { bytesRead } = await handle.read(buf, totalRead, buf.length - totalRead, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > budget.maxFileBytes) {
      return { status: "too_large", digest: null, size: totalRead, reason: "file_grew_past_limit" };
    }
    if (budget.usedBytes + totalRead > budget.maxTotalBytes) {
      return { status: "budget_exceeded", digest: null, size: totalRead, reason: "total_byte_budget_exceeded" };
    }
    if (!stableFile(opened, await handle.stat(), totalRead) || Date.now() > budget.deadline) {
      return {status: "read_error", digest: null, size: null, reason: "file_changed_during_read_or_timeout"};
    }
    budget.usedBytes += totalRead;
    budget.hashedFiles += 1;
    const digest = createHash("sha256").update(buf.subarray(0, totalRead)).digest("hex");
    return { status: "hashed", digest, size: totalRead };
  } catch (err) {
    return { status: "read_error", digest: null, size: null, reason: err?.code ?? "read_error" };
  } finally {
    if (handle !== undefined) {
      try { await handle.close(); } catch {}
    }
  }
}

function finalizeWorktreeResult({ parsed, head, branch, fingerprints, fingerprintStats }) {
  const truncated = parsed.all.length > MAX_WORKTREE_FILES;
  return {
    status: "collected",
    staged: parsed.staged.slice(0, MAX_WORKTREE_FILES),
    unstaged: parsed.unstaged.slice(0, MAX_WORKTREE_FILES),
    untracked: parsed.untracked.slice(0, MAX_WORKTREE_FILES),
    renames: parsed.renames.slice(0, MAX_WORKTREE_FILES),
    all: parsed.all.slice(0, MAX_WORKTREE_FILES),
    fingerprints,
    fingerprintStats,
    ...(truncated ? { truncated: true, totalFiles: parsed.all.length } : {}),
    head,
    branch,
    note: null,
  };
}

/**
 * Inspect a Git worktree strictly read-only. Never stages, commits, resets,
 * or modifies any file. Computes bounded SHA-256 content fingerprints (never
 * storing raw file contents).
 */
export function inspectWorktree(directory, options = {}) {
  if (!directory || typeof directory !== "string") {
    return {
      status: "missing",
      staged: [],
      unstaged: [],
      untracked: [],
      renames: [],
      all: [],
      fingerprints: {},
      head: null,
      branch: null,
      note: "worktree directory not provided",
    };
  }
  if (!fs.existsSync(directory)) {
    return {
      status: "missing",
      staged: [],
      unstaged: [],
      untracked: [],
      renames: [],
      all: [],
      fingerprints: {},
      head: null,
      branch: null,
      note: "worktree directory does not exist",
    };
  }
  const budget = normalizeFingerprintBudget(options);
  try {
    let head = null;
    try {
      head = runGitReadOnly(directory, ["rev-parse", "--verify", "HEAD"], budget.timeoutMs).trim() || null;
    } catch {
      head = null;
    }
    let branch = null;
    try {
      branch = runGitReadOnly(directory, ["branch", "--show-current"], budget.timeoutMs).trim() || null;
    } catch {
      branch = null;
    }
    const raw = runGitReadOnly(directory, ["status", "--porcelain=v1", "-z"], budget.timeoutMs);
    const parsed = parsePorcelainStatus(raw);
    let indexOids = new Map();
    if (parsed.staged.length > 0) {
      try {
        const diffRaw = runGitReadOnly(directory, ["diff", "--cached", "--raw", "--no-abbrev", "-z"], budget.timeoutMs);
        indexOids = parseCachedRawDiff(diffRaw);
      } catch {
        indexOids = new Map();
      }
    }
    const boundedFiles = parsed.all.slice(0, MAX_WORKTREE_FILES);
    budget.deadline = Date.now() + budget.maxMs;
    const fingerprints = Object.create(null);
    const stats = { hashed: 0, unknown: 0, totalBytes: 0, truncated: false };
    for (const relPath of boundedFiles) {
      const meta = parsed.gitEntries.get(relPath);
      const fp = hashFileBoundedSync(directory, relPath, meta, budget);
      fingerprints[relPath] = makeFingerprintEntry(meta, indexOids.get(relPath) ?? null, fp);
      if (fp.status === "hashed") stats.hashed += 1;
      else stats.unknown += 1;
    }
    stats.totalBytes = budget.usedBytes;
    stats.truncated = parsed.all.length > MAX_WORKTREE_FILES || budget.hashedFiles >= budget.maxFiles;
    return finalizeWorktreeResult({ parsed, head, branch, fingerprints, fingerprintStats: stats });
  } catch (err) {
    const reason = classifyGitError(err);
    return {
      status: "unverified",
      unverified: true,
      reason,
      staged: [],
      unstaged: [],
      untracked: [],
      renames: [],
      all: [],
      fingerprints: {},
      head: null,
      branch: null,
      note: `git inspection failed (${reason}): ${err?.message ? String(err.message).slice(0, 160) : "unknown error"}`,
    };
  }
}

/**
 * Non-blocking async variant of inspectWorktree() for batch recovery and scanning.
 * Never stages, commits, resets, or modifies any file.
 */
export async function inspectWorktreeAsync(directory, options = {}) {
  if (!directory || typeof directory !== "string") {
    return {
      status: "missing",
      staged: [],
      unstaged: [],
      untracked: [],
      renames: [],
      all: [],
      fingerprints: {},
      head: null,
      branch: null,
      note: "worktree directory not provided",
    };
  }
  try {
    await fs.promises.access(directory, fs.constants.R_OK);
  } catch (err) {
    const isMissing = err?.code === "ENOENT";
    return {
      status: isMissing ? "missing" : "unverified",
      ...(isMissing ? {} : { unverified: true, reason: "permission_denied" }),
      staged: [],
      unstaged: [],
      untracked: [],
      renames: [],
      all: [],
      fingerprints: {},
      head: null,
      branch: null,
      note: isMissing ? "worktree directory does not exist" : `worktree directory unreadable: ${err?.code ?? "error"}`,
    };
  }
  const budget = normalizeFingerprintBudget(options);
  try {
    let head = null;
    try {
      head = (await runGitReadOnlyAsync(directory, ["rev-parse", "--verify", "HEAD"], budget.timeoutMs)).trim() || null;
    } catch {
      head = null;
    }
    let branch = null;
    try {
      branch = (await runGitReadOnlyAsync(directory, ["branch", "--show-current"], budget.timeoutMs)).trim() || null;
    } catch {
      branch = null;
    }
    const raw = await runGitReadOnlyAsync(directory, ["status", "--porcelain=v1", "-z"], budget.timeoutMs);
    const parsed = parsePorcelainStatus(raw);
    let indexOids = new Map();
    if (parsed.staged.length > 0) {
      try {
        const diffRaw = await runGitReadOnlyAsync(directory, ["diff", "--cached", "--raw", "--no-abbrev", "-z"], budget.timeoutMs);
        indexOids = parseCachedRawDiff(diffRaw);
      } catch {
        indexOids = new Map();
      }
    }
    const boundedFiles = parsed.all.slice(0, MAX_WORKTREE_FILES);
    budget.deadline = Date.now() + budget.maxMs;
    const fingerprints = Object.create(null);
    const stats = { hashed: 0, unknown: 0, totalBytes: 0, truncated: false };
    for (const relPath of boundedFiles) {
      const meta = parsed.gitEntries.get(relPath);
      const fp = await hashFileBoundedAsync(directory, relPath, meta, budget);
      fingerprints[relPath] = makeFingerprintEntry(meta, indexOids.get(relPath) ?? null, fp);
      if (fp.status === "hashed") stats.hashed += 1;
      else stats.unknown += 1;
    }
    stats.totalBytes = budget.usedBytes;
    stats.truncated = parsed.all.length > MAX_WORKTREE_FILES || budget.hashedFiles >= budget.maxFiles;
    return finalizeWorktreeResult({ parsed, head, branch, fingerprints, fingerprintStats: stats });
  } catch (err) {
    const reason = classifyGitError(err);
    return {
      status: "unverified",
      unverified: true,
      reason,
      staged: [],
      unstaged: [],
      untracked: [],
      renames: [],
      all: [],
      fingerprints: {},
      head: null,
      branch: null,
      note: `git inspection failed (${reason}): ${err?.message ? String(err.message).slice(0, 160) : "unknown error"}`,
    };
  }
}

function normalizeModifiedFiles(explicitFiles, directory) {
  const worktree = inspectWorktree(directory);
  if (Array.isArray(explicitFiles) && explicitFiles.length > 0) {
    const normalized = [...new Set(explicitFiles.map((f) => f.replaceAll("\\", "/")))].sort();
    if (worktree.status === "collected") {
      const merged = [...new Set([...worktree.all, ...normalized])].sort();
      return { ...worktree, all: merged };
    }
    return {
      ...worktree, reportedOnly: true,
      staged: [], unstaged: normalized, untracked: [], all: normalized,
    };
  }
  return worktree;
}

function buildPayload(parsed, task) {
  const missingFields = [];

  const progress = {
    percent: parsed.progress?.percent ?? null,
    phase: parsed.progress?.phase ?? task?.state ?? null,
    summary: parsed.progress?.summary ?? parsed.note ?? null,
  };
  if (progress.summary === null || progress.summary === "") {
    missingFields.push("progress.summary");
  }

  const hasCompleted = Array.isArray(parsed.completed);
  const completed = hasCompleted ? [...new Set(parsed.completed)] : [];
  if (!hasCompleted) missingFields.push("completed");

  const hasRemaining = Array.isArray(parsed.remaining);
  const remaining = hasRemaining ? [...new Set(parsed.remaining)] : [];
  if (!hasRemaining) missingFields.push("remaining");

  const dir = parsed.directory ?? task?.directory ?? null;
  const modifiedFiles = normalizeModifiedFiles(parsed.modifiedFiles, dir);
  if (modifiedFiles.status !== "collected") {
    missingFields.push("modifiedFiles");
  }

  const hasTestResults = Boolean(parsed.testResults && Object.keys(parsed.testResults).length > 0);
  const testResults = hasTestResults
    ? {
        status: parsed.testResults.status ?? "missing",
        passed: parsed.testResults.passed ?? null,
        failed: parsed.testResults.failed ?? null,
        skipped: parsed.testResults.skipped ?? null,
        command: parsed.testResults.command ?? null,
        summary: parsed.testResults.summary ?? null,
      }
    : {
        status: "missing",
        passed: null,
        failed: null,
        skipped: null,
        command: null,
        summary: null,
      };
  if (!hasTestResults || testResults.status === "missing") {
    missingFields.push("testResults");
  }

  return {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    taskRev: typeof task?.rev === "number" ? task.rev : null,
    taskState: task?.state ?? null,
    progress,
    completed,
    remaining,
    modifiedFiles,
    testResults,
    note: parsed.note ?? null,
    missingFields,
    ...(parsed.autoFingerprint ? { autoFingerprint: parsed.autoFingerprint } : {}),
  };
}

function isValidCheckpointBody(body) {
  if (!body || typeof body !== "object") return false;
  if (body.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) return false;
  if (!body.progress || typeof body.progress !== "object") return false;
  if (!Array.isArray(body.completed) || !Array.isArray(body.remaining)) return false;
  if (!body.modifiedFiles || typeof body.modifiedFiles !== "object" || !Array.isArray(body.modifiedFiles.all)) {
    return false;
  }
  if (!body.testResults || typeof body.testResults !== "object") return false;
  if (!Array.isArray(body.missingFields)) return false;
  return true;
}

function parseRow(row) {
  if (!row) return null;
  try {
    const body = JSON.parse(row.body);
    const valid = row.valid === 1 && isValidCheckpointBody(body);
    const sanitized = valid ? redactSecrets(body) : null;
    return {
      id: row.id,
      taskId: row.task,
      seq: row.seq,
      createdAt: row.created_at,
      actor: row.actor,
      source: row.source,
      trigger: row.trigger,
      valid,
      redactions: row.redactions ?? 0,
      payload: sanitized,
    };
  } catch {
    return {
      id: row.id,
      taskId: row.task,
      seq: row.seq,
      createdAt: row.created_at,
      actor: row.actor,
      source: row.source,
      trigger: row.trigger,
      valid: false,
      redactions: row.redactions ?? 0,
      payload: null,
    };
  }
}

export class CheckpointStore {
  /**
   * Accepts either an existing SQLite DatabaseSync (`db`, e.g. board.db) or a
   * `dataDir` (opens `<dataDir>/collaboration/board.sqlite`).
   * Does not alter existing `tasks` or `events` tables.
   */
  constructor({ db = null, dataDir = null, dbPath = null, maxPayloadBytes = MAX_CHECKPOINT_BYTES } = {}) {
    if (db) {
      this.db = db;
      this.ownsDb = false;
    } else {
      const target = dbPath ?? (dataDir ? path.join(dataDir, "collaboration", "board.sqlite") : null);
      if (!target) throw new Error("CheckpointStore requires db, dbPath, or dataDir");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      this.db = new DatabaseSync(target);
      this.ownsDb = true;
    }
    this.maxPayloadBytes = Number.isSafeInteger(maxPayloadBytes) && maxPayloadBytes >= 1024
      ? maxPayloadBytes
      : MAX_CHECKPOINT_BYTES;
    this.closed = false;
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS checkpoints (
        task TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT UNIQUE NOT NULL,
        created_at TEXT NOT NULL,
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        trigger TEXT NOT NULL,
        valid INTEGER NOT NULL DEFAULT 1,
        redactions INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL,
        PRIMARY KEY (task, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_checkpoints_task_created ON checkpoints(task, seq DESC);
    `);
  }

  /**
   * Save a redacted checkpoint atomically. Enforces OAuth identity, task
   * ownership, and schema validation.
   */
  save({ who = null, clientId = null, task, allowSystem = false, ...input }) {
    if (this.closed) throw new Error("CheckpointStore is closed");
    const parsed = checkpointSaveSchema.parse({
      ...input,
      taskId: input.taskId ?? task?.id,
    });
    if (task && task.id && task.id !== parsed.taskId) {
      throw new Error("taskId does not match provided task");
    }
    const isSystemTrigger = allowSystem && parsed.source === "system" && who === "system";
    const identity = authorizeCheckpointAccess({
      who,
      clientId,
      task,
      mode: "write",
      allowSystem: isSystemTrigger,
    });

    const rawPayload = buildPayload(parsed, task);
    const { value: redactedPayload, redactions } = redactSecretsWithCount(rawPayload);
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    let serialized = JSON.stringify(redactedPayload);
    if (Buffer.byteLength(serialized, "utf8") > this.maxPayloadBytes) {
      // Bound oversized payloads by trimming verbose text and file lists while preserving structure.
      const suffix = "...[truncated]";
      if (typeof redactedPayload.note === "string" && redactedPayload.note.length > 512) {
        redactedPayload.note = redactedPayload.note.slice(0, 512) + suffix;
      }
      if (typeof redactedPayload.progress?.summary === "string" && redactedPayload.progress.summary.length > 512) {
        redactedPayload.progress.summary = redactedPayload.progress.summary.slice(0, 512) + suffix;
      }
      if (typeof redactedPayload.testResults?.summary === "string" && redactedPayload.testResults.summary.length > 256) {
        redactedPayload.testResults.summary = redactedPayload.testResults.summary.slice(0, 256) + suffix;
      }
      serialized = JSON.stringify(redactedPayload);
      if (Buffer.byteLength(serialized, "utf8") > this.maxPayloadBytes) {
        const mf = redactedPayload.modifiedFiles;
        if (mf && mf.fingerprints && typeof mf.fingerprints === "object") {
          const keys = Object.keys(mf.fingerprints).sort();
          if (keys.length > 30) {
            const trimmed = Object.create(null);
            for (const k of keys.slice(0, 30)) trimmed[k] = mf.fingerprints[k];
            mf.fingerprints = trimmed;
            mf.fingerprintsTruncated = true;
            serialized = JSON.stringify(redactedPayload);
          }
        }
      }
      if (Buffer.byteLength(serialized, "utf8") > this.maxPayloadBytes) {
        const mf = redactedPayload.modifiedFiles;
        if (mf && Array.isArray(mf.all) && mf.all.length > 30) {
          mf.totalFiles = mf.totalFiles ?? mf.all.length;
          mf.truncated = true;
          mf.staged = (mf.staged ?? []).slice(0, 30);
          mf.unstaged = (mf.unstaged ?? []).slice(0, 30);
          mf.untracked = (mf.untracked ?? []).slice(0, 30);
          if (Array.isArray(mf.renames)) mf.renames = mf.renames.slice(0, 30);
          mf.all = mf.all.slice(0, 30);
          if (mf.fingerprints && typeof mf.fingerprints === "object") {
            const keep = new Set(mf.all);
            const trimmed = Object.create(null);
            for (const k of Object.keys(mf.fingerprints).sort()) {
              if (keep.has(k)) trimmed[k] = mf.fingerprints[k];
            }
            mf.fingerprints = trimmed;
            mf.fingerprintsTruncated = true;
          }
          serialized = JSON.stringify(redactedPayload);
        }
      }
      if (Buffer.byteLength(serialized, "utf8") > this.maxPayloadBytes) {
        const mf = redactedPayload.modifiedFiles;
        if (mf && mf.fingerprints && typeof mf.fingerprints === "object" && Object.keys(mf.fingerprints).length > 0) {
          mf.fingerprints = {};
          mf.fingerprintsTruncated = true;
          serialized = JSON.stringify(redactedPayload);
        }
      }
      if (Buffer.byteLength(serialized, "utf8") > this.maxPayloadBytes) {
        throw new Error(`Checkpoint payload exceeds maximum size limit (${this.maxPayloadBytes} bytes)`);
      }
    }

    // Atomic sequence assignment via BEGIN IMMEDIATE prevents concurrent write collisions.
    let seq;
    let attempts = 0;
    while (true) {
      attempts++;
      try {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const row = this.db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM checkpoints WHERE task = ?")
            .get(parsed.taskId);
          seq = (row?.maxSeq ?? 0) + 1;
          this.db
            .prepare(
              "INSERT INTO checkpoints (task, seq, id, created_at, actor, source, trigger, valid, redactions, body) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
            )
            .run(parsed.taskId, seq, id, createdAt, identity, parsed.source, parsed.trigger, redactions, serialized);
          this.db.exec("COMMIT");
          break;
        } catch (err) {
          try { this.db.exec("ROLLBACK"); } catch {}
          throw err;
        }
      } catch (err) {
        const msg = String(err?.message ?? "");
        if (attempts < 5 && (msg.includes("SQLITE_BUSY") || msg.includes("database is locked"))) {
          continue;
        }
        throw err;
      }
    }

    return {
      id,
      taskId: parsed.taskId,
      seq,
      createdAt,
      actor: identity,
      source: parsed.source,
      trigger: parsed.trigger,
      valid: true,
      redactions,
      payload: redactedPayload,
    };
  }

  /**
   * List checkpoint history for a task (newest first).
   */
  list({ who = null, clientId = null, task = null, allowSystem = false, ...input }) {
    if (this.closed) throw new Error("CheckpointStore is closed");
    const parsed = checkpointListSchema.parse({
      ...input,
      taskId: input.taskId ?? task?.id,
    });
    authorizeCheckpointAccess({ who, clientId, task, mode: "read", allowSystem });

    const rows = this.db
      .prepare(
        "SELECT task, seq, id, created_at, actor, source, trigger, valid, redactions, body FROM checkpoints WHERE task = ? ORDER BY seq DESC LIMIT ? OFFSET ?",
      )
      .all(parsed.taskId, parsed.limit, parsed.offset);
    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS total FROM checkpoints WHERE task = ?")
      .get(parsed.taskId);
    const parsedRows = rows.map(parseRow);
    const checkpoints = parsed.includeInvalid ? parsedRows : parsedRows.filter((r) => r.valid);

    return {
      taskId: parsed.taskId,
      total: totalRow?.total ?? 0,
      checkpoints,
    };
  }

  /**
   * Return the latest valid checkpoint for a task, along with how many newer
   * invalid/corrupted rows were skipped.
   */
  latestValid(taskId, { batchSize = 20 } = {}) {
    if (this.closed) throw new Error("CheckpointStore is closed");
    if (!UUID_RE.test(taskId)) throw new Error("Invalid taskId UUID");
    const batch = Number.isSafeInteger(batchSize) && batchSize >= 1
      ? Math.min(batchSize, 100) : 20;
    const totalRecords = this.db
      .prepare("SELECT COUNT(*) AS n FROM checkpoints WHERE task = ?")
      .get(taskId).n;
    // Incremental scan newest-first: only bodies up to the first valid
    // record are loaded, however long the task history is. The seq
    // cursor keeps batches stable if a checkpoint lands mid-scan.
    let skippedInvalid = 0;
    let scannedRecords = 0;
    let scannedBytes = 0;
    let beforeSeq = null;
    while (true) {
      const rows = beforeSeq === null
        ? this.db.prepare(
            `SELECT task, seq, id, created_at, actor, source, trigger, valid, redactions, body,
                    LENGTH(body) AS body_bytes
             FROM checkpoints WHERE task = ? ORDER BY seq DESC LIMIT ?`)
            .all(taskId, batch)
        : this.db.prepare(
            `SELECT task, seq, id, created_at, actor, source, trigger, valid, redactions, body,
                    LENGTH(body) AS body_bytes
             FROM checkpoints WHERE task = ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
            .all(taskId, beforeSeq, batch);
      if (rows.length === 0) break;
      for (const row of rows) {
        scannedRecords++;
        scannedBytes += row.body_bytes ?? 0;
        const parsed = parseRow(row);
        if (parsed?.valid) {
          return { checkpoint: parsed, skippedInvalid, totalRecords, scannedRecords, scannedBytes };
        }
        skippedInvalid++;
      }
      beforeSeq = rows[rows.length - 1].seq;
      if (rows.length < batch) break;
    }
    return { checkpoint: null, skippedInvalid, totalRecords, scannedRecords, scannedBytes };
  }

  /**
   * Cumulative completed steps without loading full checkpoint bodies:
   * SQL extracts only $.completed (plus cheap validity shape checks
   * mirroring isValidCheckpointBody) in seq-cursor batches.
   */
  completedSteps(taskId, { batchSize = 100 } = {}) {
    if (this.closed) throw new Error("CheckpointStore is closed");
    if (!UUID_RE.test(taskId)) throw new Error("Invalid taskId UUID");
    const batch = Number.isSafeInteger(batchSize) && batchSize >= 1
      ? Math.min(batchSize, 500) : 100;
    const completedSet = new Set();
    let scannedRecords = 0;
    let scannedBytes = 0;
    let afterSeq = 0;
    while (true) {
      const rows = this.db.prepare(
        `SELECT seq, json_extract(body,'$.completed') AS completed,
                LENGTH(json_extract(body,'$.completed')) AS completed_bytes
         FROM checkpoints
         WHERE task = ? AND seq > ? AND valid = 1 AND json_valid(body)
           AND json_extract(body,'$.schemaVersion') = ?
           AND json_type(body,'$.progress') = 'object'
           AND json_type(body,'$.completed') = 'array'
           AND json_type(body,'$.remaining') = 'array'
           AND json_type(body,'$.modifiedFiles') = 'object'
           AND json_type(body,'$.modifiedFiles.all') = 'array'
           AND json_type(body,'$.testResults') = 'object'
           AND json_type(body,'$.missingFields') = 'array'
         ORDER BY seq ASC LIMIT ?`)
        .all(taskId, afterSeq, CHECKPOINT_SCHEMA_VERSION, batch);
      if (rows.length === 0) break;
      for (const row of rows) {
        scannedRecords++;
        scannedBytes += row.completed_bytes ?? 0;
        let steps = null;
        try { steps = JSON.parse(row.completed); } catch { steps = null; }
        if (Array.isArray(steps)) {
          for (const step of steps) if (typeof step === "string") completedSet.add(step);
        }
      }
      afterSeq = rows[rows.length - 1].seq;
      if (rows.length < batch) break;
    }
    return { completedSteps: [...completedSet], scannedRecords, scannedBytes };
  }

  /**
   * Restart dedup state for automatic checkpoints: latest valid
   * checkpoint (incremental), its persisted autoFingerprint when
   * present, and auto-trigger count/last time from indexed columns
   * only. Legacy checkpoints without a fingerprint return null here;
   * callers reconstruct a best-effort fingerprint from the payload.
   */
  dedupState(taskId) {
    const { checkpoint, totalRecords, scannedRecords } = this.latestValid(taskId);
    const auto = this.db.prepare(
      `SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM checkpoints
       WHERE task = ? AND (trigger IN ('heartbeat','periodic')
         OR (json_valid(body) AND json_extract(body,'$.autoFingerprint') IS NOT NULL))`)
      .get(taskId);
    const lastAutoAt = auto?.last_at ? Date.parse(auto.last_at) : null;
    return {
      checkpoint,
      fingerprint: typeof checkpoint?.payload?.autoFingerprint === "string"
        ? checkpoint.payload.autoFingerprint : null,
      autoCount: auto?.n ?? 0,
      lastAutoAt: Number.isSafeInteger(lastAutoAt) ? lastAutoAt : null,
      totalRecords,
      scannedRecords,
    };
  }

  /**
   * Build a recovery snapshot combining the latest valid checkpoint (plus
   * cumulative completed steps across valid history) with a live read-only
   * Git worktree inspection. Never commits or overwrites files.
   */
  recover({ who = null, clientId = null, task = null, allowSystem = false, ...input }) {
    if (this.closed) throw new Error("CheckpointStore is closed");
    const parsed = checkpointRecoverSchema.parse({
      ...input,
      taskId: input.taskId ?? task?.id,
    });
    authorizeCheckpointAccess({
      who,
      clientId,
      task,
      mode: "read",
      allowSystem,
      requireOwner: parsed.requireOwner,
    });

    const dir = parsed.directory ?? task?.directory ?? null;
    const worktree = inspectWorktree(dir);
    const { checkpoint, skippedInvalid, totalRecords, scannedRecords } =
      this.latestValid(parsed.taskId);

    // Aggregate completed steps across valid history without loading
    // full bodies (SQL extracts only $.completed, in seq batches).
    const completedScan = this.completedSteps(parsed.taskId);
    const completedSteps = completedScan.completedSteps;
    const completedSet = new Set(completedSteps);
    const scan = {
      totalRecords,
      latestScannedRecords: scannedRecords,
      completedScannedRecords: completedScan.scannedRecords,
      completedScannedBytes: completedScan.scannedBytes,
    };

    if (!checkpoint) {
      const missingFields = ["checkpoint"];
      if (worktree.status !== "collected") missingFields.push("modifiedFiles");
      const unknownCount = worktree.fingerprintStats?.unknown ?? 0;
      return {
        taskId: parsed.taskId,
        status: "no_checkpoint",
        skippedInvalid,
        totalRecords,
        scan,
        unknownCount,
        summary: { unknownCount, skippedInvalid, totalRecords },
        latestCheckpoint: null,
        completedSteps: [],
        remainingSteps: [],
        testResults: { status: "missing", passed: null, failed: null, skipped: null, command: null, summary: null },
        worktree,
        worktreeDiff: {
          addedSinceCheckpoint: worktree.all,
          removedSinceCheckpoint: [],
          modifiedSinceCheckpoint: [],
          unknown: [],
          unknownCount,
          unchanged: [],
          details: {},
        },
        missingFields,
        resumeGuidance: [
          worktree.all.length > 0
            ? `No valid checkpoint found; inspect ${worktree.all.length} uncommitted file(s) in the worktree before proceeding.`
            : "No valid checkpoint found; start from the task specification.",
          ...(unknownCount > 0
            ? [`${unknownCount} file(s) have unknown/unverified fingerprints; do not assume they are unchanged.`]
            : []),
        ].join(" "),
      };
    }

    const cpFiles = new Set(checkpoint.payload.modifiedFiles.all);
    const liveFiles = new Set(worktree.all);
    const cpFingerprints = checkpoint.payload.modifiedFiles.fingerprints && typeof checkpoint.payload.modifiedFiles.fingerprints === "object"
      ? checkpoint.payload.modifiedFiles.fingerprints
      : null;
    const liveFingerprints = worktree.fingerprints && typeof worktree.fingerprints === "object"
      ? worktree.fingerprints
      : null;
    const added = [...liveFiles].filter((f) => !cpFiles.has(f)).sort();
    const removed = [...cpFiles].filter((f) => !liveFiles.has(f)).sort();
    const checkpointComplete = checkpoint.payload.modifiedFiles.status === "collected" &&
      !checkpoint.payload.modifiedFiles.truncated && !checkpoint.payload.modifiedFiles.reportedOnly;
    const liveComplete = worktree.status === "collected" && !worktree.truncated;
    const addedSinceCheckpoint = checkpointComplete && worktree.status === "collected" ? added : [];
    const removedSinceCheckpoint = liveComplete && checkpoint.payload.modifiedFiles.status === "collected" ? removed : [];
    const overlapping = [...liveFiles].filter((f) => cpFiles.has(f)).sort();
    const modifiedSinceCheckpoint = [];
    const unknown = [...(addedSinceCheckpoint.length !== added.length ? added : []),
      ...(removedSinceCheckpoint.length !== removed.length ? removed : [])];
    const unchanged = [];
    const diffDetails = Object.create(null);
    for (const f of unknown) diffDetails[f] = { classification: "unknown", reason: "incomplete_file_inventory" };

    for (const f of overlapping) {
      const cpFp = cpFingerprints?.[f] ?? null;
      const liveFp = liveFingerprints?.[f] ?? null;
      if (!cpFp) {
        unknown.push(f);
        diffDetails[f] = {
          classification: "unknown",
          reason: "legacy_no_fingerprint",
          liveStatus: liveFp?.status ?? "unknown",
          gitStatus: liveFp?.gitStatus ?? "unknown",
        };
        continue;
      }
      if (!liveFp) {
        unknown.push(f);
        diffDetails[f] = {
          classification: "unknown",
          reason: "live_fingerprint_missing",
          checkpointStatus: cpFp.status ?? "unknown",
        };
        continue;
      }
      if (cpFp.status === "hashed" && liveFp.status === "hashed" &&
          ((cpFp.staged && !cpFp.indexOid) || (liveFp.staged && !liveFp.indexOid)) &&
          cpFp.digest === liveFp.digest && cpFp.gitStatus === liveFp.gitStatus &&
          (cpFp.from ?? null) === (liveFp.from ?? null)) {
        unknown.push(f);
        diffDetails[f] = { classification: "unknown", reason: "staged_blob_unverified" };
        continue;
      }
      if (cpFp.status !== "hashed" || liveFp.status !== "hashed") {
        // Still report deterministic gitState changes (e.g. directory_folded, rename, staged-then-modified) when known.
        const stateChanged =
          (cpFp.gitStatus && liveFp.gitStatus && cpFp.gitStatus !== liveFp.gitStatus) ||
          (cpFp.indexOid && liveFp.indexOid && cpFp.indexOid !== liveFp.indexOid) ||
          (cpFp.from ?? null) !== (liveFp.from ?? null);
        if (stateChanged) {
          modifiedSinceCheckpoint.push(f);
          diffDetails[f] = {
            classification: "modified",
            reason: "git_state_changed",
            checkpointStatus: cpFp.status,
            liveStatus: liveFp.status,
            checkpointGitStatus: cpFp.gitStatus ?? "unknown",
            liveGitStatus: liveFp.gitStatus ?? "unknown",
          };
        } else {
          unknown.push(f);
          diffDetails[f] = {
            classification: "unknown",
            reason: liveFp.status !== "hashed" ? (liveFp.status ?? "unverified") : (cpFp.status ?? "unverified"),
            checkpointStatus: cpFp.status,
            liveStatus: liveFp.status,
            ...(liveFp.reason ? { detail: liveFp.reason } : {}),
          };
        }
        continue;
      }
      const contentChanged = cpFp.digest !== liveFp.digest;
      const gitStateChanged =
        (cpFp.gitStatus ?? null) !== (liveFp.gitStatus ?? null) ||
        (cpFp.indexOid ?? null) !== (liveFp.indexOid ?? null) ||
        (cpFp.from ?? null) !== (liveFp.from ?? null);
      if (contentChanged || gitStateChanged) {
        modifiedSinceCheckpoint.push(f);
        diffDetails[f] = {
          classification: "modified",
          reason: contentChanged && gitStateChanged
            ? "content_and_git_state_changed"
            : contentChanged
              ? "content_changed"
              : "git_state_changed",
          checkpointGitStatus: cpFp.gitStatus ?? "unknown",
          liveGitStatus: liveFp.gitStatus ?? "unknown",
          ...(cpFp.from || liveFp.from ? { from: liveFp.from ?? cpFp.from ?? null } : {}),
        };
      } else {
        unchanged.push(f);
      }
    }

    // Filter out steps already completed in any valid checkpoint to avoid repeating work.
    const remainingSteps = checkpoint.payload.remaining.filter((s) => !completedSet.has(s));

    const missingFields = [...checkpoint.payload.missingFields];
    if (worktree.status !== "collected" && !missingFields.includes("modifiedFiles")) {
      missingFields.push("modifiedFiles");
    }

    const guidanceParts = [
      `Resume from checkpoint #${checkpoint.seq} (${checkpoint.source}/${checkpoint.trigger} at ${checkpoint.createdAt}).`,
    ];
    if (completedSteps.length > 0) {
      guidanceParts.push(`Skip ${completedSteps.length} already-completed step(s).`);
    }
    if (remainingSteps.length > 0) {
      guidanceParts.push(`Continue with ${remainingSteps.length} remaining step(s).`);
    }
    if (
      addedSinceCheckpoint.length > 0 ||
      removedSinceCheckpoint.length > 0 ||
      modifiedSinceCheckpoint.length > 0 ||
      unknown.length > 0
    ) {
      guidanceParts.push(
        `Worktree changed since checkpoint (+${addedSinceCheckpoint.length}/-${removedSinceCheckpoint.length}/~${modifiedSinceCheckpoint.length}/?${unknown.length} files); review diff before editing.`,
      );
    }
    if (skippedInvalid > 0) {
      guidanceParts.push(`Skipped ${skippedInvalid} newer invalid checkpoint record(s).`);
    }
    const unknownCount = unknown.length;
    if (unknownCount > 0) {
      guidanceParts.push(
        `${unknownCount} file(s) are unknown/unverified (not proven unchanged): ` +
        `${unknown.slice(0, 10).join(", ")}${unknownCount > 10 ? ", ..." : ""}.`);
    }

    return {
      taskId: parsed.taskId,
      status: "recovered",
      skippedInvalid,
      totalRecords,
      scan,
      unknownCount,
      summary: {
        unknownCount,
        added: addedSinceCheckpoint.length,
        removed: removedSinceCheckpoint.length,
        modified: modifiedSinceCheckpoint.length,
        unchanged: unchanged.length,
        skippedInvalid,
        totalRecords,
      },
      latestCheckpoint: checkpoint,
      completedSteps,
      remainingSteps,
      testResults: checkpoint.payload.testResults,
      worktree,
      worktreeDiff: {
        addedSinceCheckpoint,
        removedSinceCheckpoint,
        modifiedSinceCheckpoint,
        unknown,
        unknownCount,
        unchanged,
        details: diffDetails,
      },
      missingFields,
      resumeGuidance: guidanceParts.join(" "),
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) this.db.close();
  }
}

/**
 * Parse optional structured hints from a free-text note or Codex summary
 * (e.g., "Done: ...; Remaining: ...; Tests: 10 passed, 0 failed") so automatic
 * hooks populate fields when present and clearly mark missing ones otherwise.
 */
export function extractStructuredHints(text) {
  if (typeof text !== "string" || !text.trim()) return {};
  const out = {};
  const lines = text.split(/\r?\n/);
  const completed = [];
  const remaining = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const doneMatch = line.match(/^(?:done|completed|已完成)\s*[:：]\s*(.+)$/i);
    if (doneMatch) {
      completed.push(...doneMatch[1].split(/[;；]/).map((s) => s.trim()).filter(Boolean));
      continue;
    }
    const remMatch = line.match(/^(?:remaining|todo|next|剩余|待办)\s*[:：]\s*(.+)$/i);
    if (remMatch) {
      remaining.push(...remMatch[1].split(/[;；]/).map((s) => s.trim()).filter(Boolean));
      continue;
    }
  }
  if (completed.length > 0) out.completed = completed;
  if (remaining.length > 0) out.remaining = remaining;

  const pctMatch = text.match(/\b(100|[1-9]?\d)\s*%/);
  if (pctMatch) {
    out.progress = { percent: Number(pctMatch[1]) };
  }

  const testMatch = text.match(/(\d+)\s*(?:passed|通过)(?:[^\n\d]*(\d+)\s*(?:failed|失败))?(?:[^\n\d]*(\d+)\s*(?:skipped|跳过))?/i);
  if (testMatch) {
    const passed = Number(testMatch[1]);
    const failed = testMatch[2] !== undefined ? Number(testMatch[2]) : 0;
    const skipped = testMatch[3] !== undefined ? Number(testMatch[3]) : 0;
    out.testResults = {
      status: failed > 0 ? "failed" : skipped > 0 ? "partial" : "passed",
      passed,
      failed,
      skipped,
      summary: testMatch[0],
    };
  }
  return out;
}

const WEB_ACTION_TRIGGER = Object.freeze({
  progress: "progress",
  handoff: "handoff",
  complete: "complete",
  cancel: "interrupt",
});

const CODEX_STATE_TRIGGER = Object.freeze({
  review: "phase_end",
  failed: "interrupt",
  stopped: "interrupt",
  interrupted: "interrupt",
});

function canonicalFingerprintList(worktree) {
  const fps = worktree?.fingerprints;
  if (!fps || typeof fps !== "object") return null;
  const out = [];
  for (const key of Object.keys(fps).sort()) {
    const entry = fps[key];
    if (!entry) continue;
    // Include every recorded signal so non-hashed files (symlink,
    // too_large, timeout) still change the dedup fingerprint when their
    // size/status/git state changes; unknown is never treated as equal
    // to a proven hash.
    out.push([
      key,
      entry.status ?? "unknown",
      entry.digest ?? null,
      entry.size ?? null,
      entry.reason ?? null,
      entry.gitStatus ?? null,
      entry.staged ?? null,
      entry.unstaged ?? null,
      entry.untracked ?? null,
      entry.renamed ?? null,
      entry.indexOid ?? null,
      entry.from ?? null,
    ]);
  }
  return out;
}

function fingerprintAutoState({ source, taskState, phase, summary, worktree, completed = [], remaining = [], testResults = null }) {
  const canonical = {
    source,
    taskState: taskState ?? null,
    phase: phase ?? null,
    summary: summary ?? null,
    completed,
    remaining,
    testResults: testResults ?? null,
    worktree: worktree
      ? {
          status: worktree.status,
          head: worktree.head,
          branch: worktree.branch,
          all: worktree.all,
          fingerprints: canonicalFingerprintList(worktree),
        }
      : null,
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function worktreeSignature(worktree) {
  if (!worktree || worktree.status !== "collected") return null;
  return createHash("sha256")
    .update(JSON.stringify({
      head: worktree.head,
      branch: worktree.branch,
      all: worktree.all,
      fingerprints: canonicalFingerprintList(worktree),
    }))
    .digest("hex");
}

/**
 * Event hooks for the integration task to wire into Board (Web AI updates,
 * heartbeats/observable file changes) and Codex runner (JSONL turn/item events,
 * bounded periodic snapshots, completion, and catchable interrupts).
 * Hooks are fault-isolated: they return { ok, checkpoint, error } and never
 * throw into callers unless throwOnError is explicitly true.
 */
export function createCheckpointHooks(
  store,
  { throwOnError = false, clock = Date.now, throttleMs = 15_000, maxAutoPerTask = 200,
    maxTrackedTasks = 1000 } = {},
) {
  const taskAutoState = new Map();
  const trackedCap = Number.isSafeInteger(maxTrackedTasks) && maxTrackedTasks >= 1
    ? maxTrackedTasks : 1000;

  function getAutoState(taskId) {
    let st = taskAutoState.get(taskId);
    if (!st) {
      st = {
        lastAutoAt: null, lastFingerprint: null, lastWorktreeSig: null,
        autoCount: 0, initialized: false,
      };
      taskAutoState.set(taskId, st);
      // Bounded memory: evict oldest tracked tasks. Eviction is safe
      // because dedup state is re-initialized from the persisted latest
      // checkpoint (autoFingerprint + auto count) on next use.
      while (taskAutoState.size > trackedCap) {
        const oldest = taskAutoState.keys().next().value;
        if (oldest === undefined || oldest === taskId) break;
        taskAutoState.delete(oldest);
      }
    }
    return st;
  }

  // Rebuild dedup/throttle/count state from persisted checkpoints once
  // per task per process, so a restart does not re-save an identical
  // periodic/heartbeat checkpoint or reset the per-task auto cap.
  function ensureInitialized(taskId) {
    const st = getAutoState(taskId);
    if (st.initialized || !taskId || typeof store?.dedupState !== "function") return st;
    st.initialized = true;
    try {
      const persisted = store.dedupState(taskId);
      st.autoCount = Math.max(st.autoCount, persisted.autoCount ?? 0);
      if (st.lastAutoAt === null) st.lastAutoAt = persisted.lastAutoAt ?? null;
      const latest = persisted.checkpoint;
      if (latest && st.lastFingerprint === null) {
        st.lastFingerprint = persisted.fingerprint ??
          fingerprintAutoState({
            source: latest.source,
            taskState: latest.payload?.taskState ?? null,
            phase: latest.payload?.progress?.phase ?? null,
            summary: latest.payload?.progress?.summary ?? null,
            worktree: latest.payload?.modifiedFiles ?? null,
            completed: latest.payload?.completed ?? [],
            remaining: latest.payload?.remaining ?? [],
            testResults: latest.payload?.testResults?.status === "missing"
              ? null : (latest.payload?.testResults ?? null),
          });
        if (st.lastWorktreeSig === null) {
          st.lastWorktreeSig = worktreeSignature(latest.payload?.modifiedFiles);
        }
      }
    } catch { /* dedup init is best-effort; saving still works */ }
    return st;
  }

  function recordSaved(taskId, checkpoint, { isAuto = false, fingerprint = null } = {}) {
    if (!taskId || !checkpoint) return;
    const st = getAutoState(taskId);
    const now = clock();
    if (isAuto) {
      st.lastAutoAt = now;
      st.autoCount += 1;
    }
    st.lastFingerprint =
      fingerprint ??
      fingerprintAutoState({
        source: checkpoint.source,
        taskState: checkpoint.payload?.taskState ?? null,
        phase: checkpoint.payload?.progress?.phase ?? null,
        summary: checkpoint.payload?.progress?.summary ?? null,
        worktree: checkpoint.payload?.modifiedFiles ?? null,
        completed: checkpoint.payload?.completed ?? [],
        remaining: checkpoint.payload?.remaining ?? [],
        testResults: checkpoint.payload?.testResults ?? null,
      });
    st.lastWorktreeSig = worktreeSignature(checkpoint.payload?.modifiedFiles);
  }

  function safeSave(args, { isAuto = false, fingerprint = null } = {}) {
    try {
      const checkpoint = store.save(
        fingerprint ? { ...args, autoFingerprint: fingerprint } : args);
      recordSaved(args.taskId ?? args.task?.id, checkpoint, { isAuto, fingerprint });
      return { ok: true, checkpoint, error: null };
    } catch (err) {
      if (throwOnError) throw err;
      return { ok: false, checkpoint: null, error: err?.message ?? String(err) };
    }
  }

  function checkAutoGate({ taskId, fingerprint }) {
    if (!taskId) return null;
    const st = ensureInitialized(taskId);
    if (st.autoCount >= maxAutoPerTask) return "limit_reached";
    if (fingerprint && st.lastFingerprint === fingerprint) return "deduplicated";
    const now = clock();
    if (throttleMs > 0 && st.lastAutoAt !== null && now - st.lastAutoAt < throttleMs) {
      return "throttled";
    }
    return null;
  }

  return {
    /**
     * Wire into Board.update() after progress / handoff / complete / cancel.
     */
    onWebUpdate({ task, who = null, clientId = null, action, note = "", details = {} }) {
      const trigger = WEB_ACTION_TRIGGER[action];
      if (!trigger) return { ok: true, checkpoint: null, error: null, skipped: true };
      const hints = extractStructuredHints(note);
      return safeSave({
        who: who ?? task?.owner ?? null,
        clientId,
        task,
        taskId: task?.id,
        source: "mcp",
        trigger,
        progress: {
          percent: details.progress?.percent ?? hints.progress?.percent ?? (action === "complete" ? 100 : null),
          phase: details.progress?.phase ?? task?.state ?? action,
          summary: details.progress?.summary ?? (note || null),
        },
        completed: details.completed ?? hints.completed,
        remaining: details.remaining ?? hints.remaining,
        modifiedFiles: details.modifiedFiles,
        testResults: details.testResults ?? hints.testResults,
        note: note || undefined,
        directory: details.directory ?? task?.directory,
      });
    },

    /**
     * Wire into Web AI heartbeat to auto-save when explicit activity is reported
     * or observable worktree files changed. Never fabricates completed/remaining/testResults.
     */
    onWebHeartbeat({ task, who = null, clientId = null, activity = "" }) {
      const taskId = task?.id;
      if (!taskId) return { ok: true, checkpoint: null, error: null, skipped: true, reason: "no_task" };
      const trimmedActivity = typeof activity === "string" ? activity.trim() : "";
      const worktree = inspectWorktree(task?.directory);
      const wtSig = worktreeSignature(worktree);
      // Restart-safe baseline: fingerprint, worktree signature, auto
      // count and throttle clock come from persisted checkpoints.
      const st = ensureInitialized(taskId);

      const worktreeChanged = wtSig !== null && wtSig !== st.lastWorktreeSig && (worktree.all.length > 0 || st.lastWorktreeSig !== null);
      if (!trimmedActivity && !worktreeChanged) {
        return { ok: true, checkpoint: null, error: null, skipped: true, reason: "no_observable_change" };
      }

      const summary = trimmedActivity ? redactSecrets(trimmedActivity) : null;
      const fingerprint = fingerprintAutoState({
        source: "mcp",
        taskState: task?.state ?? null,
        phase: task?.state ?? "claimed",
        summary,
        worktree,
      });
      const skipReason = checkAutoGate({ taskId, fingerprint });
      if (skipReason) {
        return { ok: true, checkpoint: null, error: null, skipped: true, reason: skipReason };
      }

      return safeSave(
        {
          who: who ?? task?.owner ?? null,
          clientId,
          task,
          taskId,
          source: "mcp",
          trigger: "heartbeat",
          progress: {
            percent: null,
            phase: task?.state ?? "claimed",
            summary,
          },
          note: summary || undefined,
          directory: task?.directory,
        },
        { isAuto: true, fingerprint },
      );
    },

    /**
     * Wire into runner.mjs JSONL stream for phase-level and item-level Codex auto-checkpoints.
     */
    onCodexEvent({ task, who = null, clientId = null, event }) {
      if (!event || typeof event !== "object") {
        return { ok: true, checkpoint: null, error: null, skipped: true };
      }
      const isTurnEnd = event.type === "turn.completed" || event.type === "turn.failed";
      const isMeaningfulItem =
        event.type === "item.completed" &&
        ["agent_message", "file_change", "command_execution"].includes(event.item?.type);
      if (!isTurnEnd && !isMeaningfulItem) {
        return { ok: true, checkpoint: null, error: null, skipped: true };
      }

      if (isMeaningfulItem) {
        const taskId = task?.id;
        const itemType = event.item.type;
        const rawText =
          typeof event.item.text === "string"
            ? event.item.text.trim().slice(0, 500)
            : typeof event.summary === "string"
              ? event.summary.trim().slice(0, 500)
              : "";
        const summary = redactSecrets(rawText || `Codex item completed: ${itemType}`);
        const worktree = inspectWorktree(task?.directory);
        const fingerprint = fingerprintAutoState({
          source: "codex",
          taskState: task?.state ?? null,
          phase: `item.${itemType}`,
          summary,
          worktree,
        });
        const skipReason = checkAutoGate({ taskId, fingerprint });
        if (skipReason) {
          return { ok: true, checkpoint: null, error: null, skipped: true, reason: skipReason };
        }
        // Do not fabricate completed/remaining/testResults on mid-run item events.
        return safeSave(
          {
            who: who ?? task?.owner ?? null,
            clientId,
            task,
            taskId,
            source: "codex",
            trigger: "phase_end",
            progress: {
              percent: null,
              phase: `item.${itemType}`,
              summary,
            },
            note: summary,
            directory: task?.directory,
          },
          { isAuto: true, fingerprint },
        );
      }

      const trigger = event.type === "turn.failed" ? "interrupt" : "phase_end";
      const summary = redactSecrets(
        typeof event.summary === "string"
          ? event.summary
          : event.type === "turn.failed"
            ? `Codex turn failed${event.error ? `: ${String(event.error).slice(0, 300)}` : ""}`
            : "Codex turn completed",
      );
      const hints = extractStructuredHints(summary);
      return safeSave({
        who: who ?? task?.owner ?? null,
        clientId,
        task,
        taskId: task?.id,
        source: "codex",
        trigger,
        progress: {
          percent: hints.progress?.percent ?? null,
          phase: event.type,
          summary,
        },
        completed: hints.completed,
        remaining: hints.remaining,
        testResults: hints.testResults,
        note: summary,
        directory: task?.directory,
      });
    },

    /**
     * Wire into Board.route() bounded periodic timer for long-running Codex jobs.
     * Never fabricates completed/remaining/testResults; applies dedup and throttle.
     */
    onCodexPeriodic({ task, who = null, clientId = null, lastEventType = null }) {
      const taskId = task?.id;
      if (!taskId) return { ok: true, checkpoint: null, error: null, skipped: true, reason: "no_task" };
      const worktree = inspectWorktree(task?.directory);
      const summary = lastEventType
        ? redactSecrets(`Periodic snapshot during Codex run (last event: ${String(lastEventType).slice(0, 80)})`)
        : null;
      const fingerprint = fingerprintAutoState({
        source: "codex",
        taskState: task?.state ?? null,
        phase: "running",
        summary,
        worktree,
      });
      const skipReason = checkAutoGate({ taskId, fingerprint });
      if (skipReason) {
        return { ok: true, checkpoint: null, error: null, skipped: true, reason: skipReason };
      }
      return safeSave(
        {
          who: who ?? task?.owner ?? null,
          clientId,
          task,
          taskId,
          source: "codex",
          trigger: "periodic",
          progress: {
            percent: null,
            phase: "running",
            summary,
          },
          note: summary || undefined,
          directory: task?.directory,
        },
        { isAuto: true, fingerprint },
      );
    },

    /**
     * Wire into Board.route() finish callback when Codex finishes or aborts.
     */
    onCodexFinish({ task, who = null, clientId = null, state, result = "", error = null }) {
      const trigger = CODEX_STATE_TRIGGER[state] ?? "phase_end";
      const text = redactSecrets(
        typeof result === "string" && result.trim()
          ? result
          : error
            ? `Codex ${state}: ${String(error).slice(0, 500)}`
            : `Codex finished with state=${state}`,
      );
      const hints = extractStructuredHints(text);
      return safeSave({
        who: who ?? task?.owner ?? null,
        clientId,
        task,
        taskId: task?.id,
        source: "codex",
        trigger,
        progress: {
          percent: hints.progress?.percent ?? null,
          phase: state,
          summary: text.slice(0, 2000),
        },
        completed: hints.completed,
        remaining: hints.remaining,
        testResults: hints.testResults,
        note: text.slice(0, 2000),
        directory: task?.directory,
      });
    },

    /**
     * Wire into Board startup recovery or process/signal interrupt handlers.
     */
    onInterrupt({ task, who = "system", clientId = null, source = "system", reason = "interrupted" }) {
      const allowSystem = who === "system" && source === "system";
      const safeReason = redactSecrets(typeof reason === "string" ? reason : String(reason ?? "interrupted"));
      return safeSave({
        who,
        clientId,
        allowSystem,
        task,
        taskId: task?.id,
        source,
        trigger: "interrupt",
        progress: {
          percent: null,
          phase: "interrupted",
          summary: safeReason,
        },
        note: safeReason,
        directory: task?.directory,
      });
    },
  };
}
