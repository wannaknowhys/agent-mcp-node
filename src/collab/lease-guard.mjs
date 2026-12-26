// Persistent lease execution tracking, OS-verified stop proof, and task worktree write protection.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { leaseState } from "./lease.mjs";
import { ToolError } from "../tools/workspace.mjs";

const IS_WIN = process.platform === "win32";

function stripExtendedPrefix(p) {
  if (!IS_WIN || typeof p !== "string") return p;
  if (p.startsWith("\\\\?\\UNC\\")) return "\\\\" + p.slice(8);
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

export function normalizePathForCompare(p) {
  const cleaned = stripExtendedPrefix(path.resolve(p));
  return IS_WIN ? cleaned.toLowerCase() : cleaned;
}

export function resolveCanonicalPath(rawPath, baseDir = process.cwd()) {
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
    : path.resolve(baseDir, expanded);

  const missingParts = [];
  let current = stripExtendedPrefix(candidate);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return stripExtendedPrefix(candidate);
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
  realBase = stripExtendedPrefix(realBase);
  return missingParts.length > 0 ? path.join(realBase, ...missingParts) : realBase;
}

export function isPathWithin(targetPath, parentPath) {
  const targetCmp = normalizePathForCompare(targetPath);
  const parentCmp = normalizePathForCompare(parentPath);
  if (targetCmp === parentCmp) return true;
  const rel = path.relative(parentCmp, targetCmp);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Default OS process snapshot inspector.
 * Returns { verifiable: boolean, processes: Array<{ pid, ppid, startTime, name }>, error?: string }.
 */
export function createOsProcessInspector() {
  return {
    snapshot() {
      try {
        if (IS_WIN) {
          const psScript = [
            "$ErrorActionPreference = 'Stop'",
            "$list = @(Get-CimInstance Win32_Process | ForEach-Object {",
            "  $cd = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }",
            "  [PSCustomObject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; startTime = $cd; name = $_.Name }",
            "})",
            "$list | ConvertTo-Json -Compress -Depth 2",
          ].join("; ");
          const raw = execFileSync(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", psScript],
            {
              encoding: "utf8",
              timeout: 10_000,
              windowsHide: true,
              maxBuffer: 8 * 1024 * 1024,
              stdio: ["ignore", "pipe", "pipe"],
            },
          ).trim();
          if (!raw) return { verifiable: false, processes: [], error: "empty_snapshot" };
          const parsed = JSON.parse(raw);
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          const processes = arr
            .filter((p) => p && Number.isSafeInteger(p.pid) && p.pid > 0)
            .map((p) => ({
              pid: p.pid,
              ppid: Number.isSafeInteger(p.ppid) ? p.ppid : 0,
              startTime: typeof p.startTime === "string" && p.startTime ? p.startTime : null,
              name: typeof p.name === "string" ? p.name : null,
            }));
          return { verifiable: true, processes };
        }

        const raw = execFileSync("ps", ["-eo", "pid=,ppid=,lstart=,comm="], {
          encoding: "utf8",
          timeout: 5_000,
          maxBuffer: 8 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const processes = [];
        for (const line of raw.split(/\r?\n/)) {
          const m = line
            .trim()
            .match(/^(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
          if (!m) continue;
          const pid = Number(m[1]);
          const ppid = Number(m[2]);
          if (!Number.isSafeInteger(pid) || pid <= 0) continue;
          processes.push({
            pid,
            ppid: Number.isSafeInteger(ppid) ? ppid : 0,
            startTime: m[3].trim(),
            name: m[4].trim(),
          });
        }
        return { verifiable: processes.length > 0, processes };
      } catch (err) {
        return {
          verifiable: false,
          processes: [],
          error: err?.message ?? "os_inspection_failed",
        };
      }
    },
  };
}

function collectDescendantEntries(processes, rootPid, rootStartTime = null) {
  const byPpid = new Map();
  const byPid = new Map();
  for (const p of processes) {
    byPid.set(p.pid, p);
    if (!byPpid.has(p.ppid)) byPpid.set(p.ppid, []);
    byPpid.get(p.ppid).push(p);
  }

  const root = byPid.get(rootPid) ?? null;
  const rootMatches =
    root !== null &&
    (rootStartTime === null || (root.startTime !== null && root.startTime === rootStartTime));

  const descendants = [];
  const visited = new Set([rootPid]);
  const queue = [];

  if (rootMatches) {
    for (const child of byPpid.get(rootPid) ?? []) {
      queue.push(child);
    }
  } else if (root === null) {
    // Root exited: only treat direct children as potential orphans if their startTime is >= rootStartTime (when comparable).
    const rootEpoch = rootStartTime ? Date.parse(rootStartTime) : Number.NaN;
    for (const child of byPpid.get(rootPid) ?? []) {
      if (Number.isFinite(rootEpoch) && child.startTime) {
        const childEpoch = Date.parse(child.startTime);
        if (Number.isFinite(childEpoch) && childEpoch < rootEpoch - 1000) {
          continue;
        }
      }
      queue.push(child);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || visited.has(cur.pid)) continue;
    visited.add(cur.pid);
    descendants.push({
      pid: cur.pid,
      ppid: cur.ppid,
      startTime: cur.startTime ?? null,
      name: cur.name ?? null,
    });
    for (const next of byPpid.get(cur.pid) ?? []) {
      if (!visited.has(next.pid)) queue.push(next);
    }
  }

  return { root, rootMatches, descendants, byPid };
}

/**
 * SQLite-backed store of lease execution identity and process-tree metadata.
 * Shares board.sqlite so records survive server restarts and are written atomically.
 */
export class LeaseExecutionStore {
  constructor(db) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS lease_executions (
        task TEXT NOT NULL,
        generation TEXT NOT NULL,
        owner TEXT NOT NULL,
        executor_type TEXT NOT NULL,
        pid INTEGER,
        process_start_time TEXT,
        process_identity TEXT,
        child_pids TEXT,
        spawned_at INTEGER,
        exited_at INTEGER,
        exit_code INTEGER,
        not_started INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (task, generation)
      );
      CREATE INDEX IF NOT EXISTS idx_lease_executions_task ON lease_executions(task, updated_at DESC);
    `);
  }

  recordAssignment({ taskId, generation, owner, executorType = "web_ai", now = Date.now() }) {
    if (!taskId || !generation || !owner) return;
    this.db
      .prepare(
        `INSERT INTO lease_executions (
          task, generation, owner, executor_type, pid, process_start_time, process_identity,
          child_pids, spawned_at, exited_at, exit_code, not_started, updated_at
        ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, '[]', NULL, NULL, NULL, 0, ?)
        ON CONFLICT(task, generation) DO UPDATE SET
          owner = excluded.owner,
          executor_type = excluded.executor_type,
          updated_at = excluded.updated_at`,
      )
      .run(taskId, generation, owner, executorType, now);
  }

  recordDelegation({ taskId, generation, owner, now = Date.now() }) {
    if (!taskId || !generation || !owner) return;
    this.db
      .prepare(
        `INSERT INTO lease_executions (
          task, generation, owner, executor_type, pid, process_start_time, process_identity,
          child_pids, spawned_at, exited_at, exit_code, not_started, updated_at
        ) VALUES (?, ?, ?, 'codex', NULL, NULL, NULL, '[]', ?, NULL, NULL, 0, ?)
        ON CONFLICT(task, generation) DO UPDATE SET
          owner = excluded.owner,
          executor_type = 'codex',
          pid = NULL,
          process_start_time = NULL,
          process_identity = NULL,
          child_pids = '[]',
          spawned_at = excluded.spawned_at,
          exited_at = NULL,
          exit_code = NULL,
          not_started = 0,
          updated_at = excluded.updated_at`,
      )
      .run(taskId, generation, owner, now, now);
  }

  recordSpawn({
    taskId,
    generation,
    owner = null,
    pid,
    startTime = null,
    identity = null,
    children = [],
    now = Date.now(),
  }) {
    if (!taskId || !generation || !Number.isSafeInteger(pid) || pid <= 0) return;
    const existing = this.get(taskId, generation);
    const mergedChildren = mergeChildren(existing?.childPids ?? [], children);
    const identityJson = identity ? JSON.stringify(identity) : null;
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO lease_executions (
            task, generation, owner, executor_type, pid, process_start_time, process_identity,
            child_pids, spawned_at, exited_at, exit_code, not_started, updated_at
          ) VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, ?, NULL, NULL, 0, ?)`,
        )
        .run(
          taskId,
          generation,
          owner ?? "unknown",
          pid,
          startTime,
          identityJson,
          JSON.stringify(mergedChildren),
          now,
          now,
        );
      return;
    }
    this.db
      .prepare(
        `UPDATE lease_executions
         SET executor_type = 'codex',
             pid = ?,
             process_start_time = COALESCE(?, process_start_time),
             process_identity = COALESCE(?, process_identity),
             child_pids = ?,
             spawned_at = COALESCE(spawned_at, ?),
             exited_at = NULL,
             not_started = 0,
             updated_at = ?
         WHERE task = ? AND generation = ?`,
      )
      .run(
        pid,
        startTime,
        identityJson,
        JSON.stringify(mergedChildren),
        now,
        now,
        taskId,
        generation,
      );
  }

  recordChildren({ taskId, generation, children = [], now = Date.now() }) {
    if (!taskId || !generation || !Array.isArray(children) || children.length === 0) return;
    const existing = this.get(taskId, generation);
    if (!existing) return;
    const merged = mergeChildren(existing.childPids ?? [], children);
    this.db
      .prepare("UPDATE lease_executions SET child_pids = ?, updated_at = ? WHERE task = ? AND generation = ?")
      .run(JSON.stringify(merged), now, taskId, generation);
  }

  recordExit({ taskId, generation, exitCode = null, notStarted = false, children = [], now = Date.now() }) {
    if (!taskId || !generation) return;
    const existing = this.get(taskId, generation);
    if (!existing) return;
    const merged = mergeChildren(existing.childPids ?? [], children);
    this.db
      .prepare(
        `UPDATE lease_executions
         SET exited_at = COALESCE(exited_at, ?),
             exit_code = COALESCE(?, exit_code),
             not_started = CASE WHEN ? = 1 AND pid IS NULL THEN 1 ELSE not_started END,
             child_pids = ?,
             updated_at = ?
         WHERE task = ? AND generation = ?`,
      )
      .run(now, exitCode, notStarted ? 1 : 0, JSON.stringify(merged), now, taskId, generation);
  }

  get(taskId, generation) {
    if (!taskId || !generation) return null;
    const row = this.db
      .prepare("SELECT * FROM lease_executions WHERE task = ? AND generation = ?")
      .get(taskId, generation);
    return row ? deserializeExecutionRow(row) : null;
  }

  getLatest(taskId) {
    if (!taskId) return null;
    const row = this.db
      .prepare("SELECT * FROM lease_executions WHERE task = ? ORDER BY updated_at DESC LIMIT 1")
      .get(taskId);
    return row ? deserializeExecutionRow(row) : null;
  }
}

function mergeChildren(existing, incoming) {
  const byKey = new Map();
  for (const item of [...(existing ?? []), ...(incoming ?? [])]) {
    if (!item || !Number.isSafeInteger(item.pid) || item.pid <= 0) continue;
    const key = `${item.pid}:${item.startTime ?? ""}`;
    byKey.set(key, {
      pid: item.pid,
      ppid: Number.isSafeInteger(item.ppid) ? item.ppid : null,
      startTime: typeof item.startTime === "string" && item.startTime ? item.startTime : null,
      name: typeof item.name === "string" ? item.name : null,
    });
  }
  return Array.from(byKey.values());
}

function deserializeExecutionRow(row) {
  let childPids = [];
  let processIdentity = null;
  try {
    childPids = row.child_pids ? JSON.parse(row.child_pids) : [];
  } catch {
    childPids = [];
  }
  try {
    processIdentity = row.process_identity ? JSON.parse(row.process_identity) : null;
  } catch {
    processIdentity = null;
  }
  return {
    taskId: row.task,
    generation: row.generation,
    owner: row.owner,
    executorType: row.executor_type,
    pid: Number.isSafeInteger(row.pid) ? row.pid : null,
    processStartTime: row.process_start_time ?? null,
    processIdentity,
    childPids: Array.isArray(childPids) ? childPids : [],
    spawnedAt: row.spawned_at ?? null,
    exitedAt: row.exited_at ?? null,
    exitCode: row.exit_code ?? null,
    notStarted: row.not_started === 1,
    updatedAt: row.updated_at,
  };
}

/**
 * Evaluate whether a tracked process and its entire descendant tree are verifiably stopped.
 * Fail-closed on any missing identity or OS inspection error.
 */
export function verifyProcessRecordStopped(record, inspector) {
  if (!record) {
    return { executorStopped: false, processTreeStopped: false, reason: "missing_execution_record" };
  }
  if (record.notStarted && record.pid === null) {
    return { executorStopped: true, processTreeStopped: true, reason: "codex_not_started" };
  }
  if (record.pid === null) {
    // Codex was delegated but never recorded a PID and never confirmed notStarted -> fail closed.
    return { executorStopped: false, processTreeStopped: false, reason: "missing_process_identity" };
  }
  if (!record.processStartTime) {
    // Without a verifiable process creation timestamp, PID reuse or exit cannot be safely proven.
    return { executorStopped: false, processTreeStopped: false, reason: "unverifiable_process_start_time" };
  }

  const snap = inspector.snapshot();
  if (!snap || snap.verifiable !== true || !Array.isArray(snap.processes)) {
    return {
      executorStopped: false,
      processTreeStopped: false,
      reason: snap?.error ?? "os_inspection_unverifiable",
    };
  }

  const { root, rootMatches, descendants, byPid } = collectDescendantEntries(
    snap.processes,
    record.pid,
    record.processStartTime,
  );

  if (root !== null) {
    // If OS didn't return a startTime for this live PID, we cannot distinguish same process vs PID reuse -> fail closed.
    if (!root.startTime) {
      return { executorStopped: false, processTreeStopped: false, reason: "live_pid_unverifiable_start_time" };
    }
    if (rootMatches) {
      return { executorStopped: false, processTreeStopped: false, reason: "executor_process_alive" };
    }
    // Different startTime => original PID exited and was reused by another process.
  }

  // Check any live descendants discovered via current ppid chain.
  if (descendants.length > 0) {
    return { executorStopped: true, processTreeStopped: false, reason: "child_process_alive" };
  }

  // Check every previously observed descendant in record.childPids (catches orphaned grandchildren).
  for (const child of record.childPids ?? []) {
    const live = byPid.get(child.pid);
    if (!live) continue;
    if (!child.startTime || !live.startTime) {
      return { executorStopped: true, processTreeStopped: false, reason: "child_identity_unverifiable" };
    }
    if (live.startTime === child.startTime) {
      return { executorStopped: true, processTreeStopped: false, reason: "recorded_child_process_alive" };
    }
  }

  return { executorStopped: true, processTreeStopped: true, reason: "process_tree_verified_stopped" };
}

/**
 * Snapshot a newly spawned child process and persist its verifiable identity & initial children.
 */
export function inspectAndRecordSpawn(store, inspector, { taskId, generation, owner, pid, now = Date.now() }) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const snap = inspector.snapshot();
  let startTime = null;
  let identity = { pid };
  let children = [];
  if (snap?.verifiable && Array.isArray(snap.processes)) {
    const { root, descendants } = collectDescendantEntries(snap.processes, pid, null);
    if (root) {
      startTime = root.startTime ?? null;
      identity = {
        pid: root.pid,
        ppid: root.ppid,
        startTime: root.startTime ?? null,
        name: root.name ?? null,
      };
    }
    children = descendants;
  }
  store?.recordSpawn({ taskId, generation, owner, pid, startTime, identity, children, now });
  return { pid, startTime, identity, children };
}

/**
 * Snapshot any currently live descendants of a tracked process and persist them into child_pids.
 */
export function snapshotTrackedChildren(store, inspector, { taskId, generation, now = Date.now() }) {
  const record = store?.get(taskId, generation);
  if (!record || record.pid === null) return [];
  const snap = inspector.snapshot();
  if (!snap?.verifiable || !Array.isArray(snap.processes)) return [];
  const { descendants } = collectDescendantEntries(snap.processes, record.pid, record.processStartTime);
  if (descendants.length > 0) {
    store.recordChildren({ taskId, generation, children: descendants, now });
  }
  return descendants;
}

/**
 * Fail-closed server-side stop verifier for Board.takeover.
 * Never trusts missing in-memory records, bare PID absence without identity, erroneous markExited,
 * or client-supplied proof parameters.
 */
export function createSecureStopVerifier(board, tracker, options = {}) {
  const inspector = options.processInspector ?? tracker?.inspector ?? createOsProcessInspector();
  const store = options.executionStore ?? board?.executionStore ?? null;

  return async function verifyStopped(task) {
    if (!task || typeof task.id !== "string" || !task.lease?.generation) {
      return { executorStopped: false, processTreeStopped: false, reason: "invalid_task_or_lease" };
    }
    if (board.jobs.has(task.id) || task.state === "running") {
      return { executorStopped: false, processTreeStopped: false, reason: "local_job_running" };
    }

    const generation = task.lease.generation;
    const record = store?.get(task.id, generation) ?? null;

    // Missing persisted execution record (e.g. legacy or corrupted state): fail closed.
    if (!record) {
      return { executorStopped: false, processTreeStopped: false, reason: "missing_execution_record" };
    }

    // Ownership/generation consistency check against persisted record.
    if (record.owner !== task.owner || record.generation !== generation) {
      return { executorStopped: false, processTreeStopped: false, reason: "execution_record_mismatch" };
    }

    if (record.executorType === "codex") {
      return verifyProcessRecordStopped(record, inspector);
    }

    if (record.executorType === "web_ai") {
      // A remote Web AI client cannot be OS-verified as stopped for another client.
      // Only the SAME OAuth client reconnecting after its own lease expired may reclaim its worktree
      // (provided no local job or tracked process is alive).
      if (task.requestedBy && task.requestedBy === task.owner) {
        if (record.pid !== null) {
          return verifyProcessRecordStopped(record, inspector);
        }
        return { executorStopped: true, processTreeStopped: true, reason: "same_client_reconnect" };
      }
      return { executorStopped: false, processTreeStopped: false, reason: "web_ai_stop_unverifiable" };
    }

    return { executorStopped: false, processTreeStopped: false, reason: "unknown_executor_type" };
  };
}

// Patterns that cannot be reliably statically constrained against cross-directory task writes.
const UNCONSTRAINABLE_SHELL_PATTERNS = [
  /(?:^|[\s"'`])-(?:e|ec|enc|encodedcommand)\b/i,
  /\bfrombase64string\b/i,
  /\b(?:invoke-expression|iex)\b/i,
  /\bmklink\b/i,
  /\bnew-item\b[^\n\r]*-(?:itemtype|type)\s+['"]?(?:symboliclink|junction|hardlink)\b/i,
  /\bln\s+-[a-z]*s/i,
  /\bgit\s+worktree\b/i,
  /\bsubst\b/i,
];

const PARENT_TRAVERSAL_PATTERN = /(?:^|[\s"'`=:(;,{])(?:\.\.[\\/])/;

function extractOAuthActor(auth, actorFn) {
  if (!auth || typeof auth !== "object") return null;
  if (auth.mode !== "oauth" || typeof auth.clientId !== "string" || !auth.clientId.trim()) {
    return null;
  }
  try {
    return actorFn(auth.clientId);
  } catch {
    return null;
  }
}

/**
 * Enforces task worktree write ownership, active lease, and shell security boundaries
 * across read/write/edit/patch/shell/transfer tools while keeping non-collaboration paths compatible.
 */
export class WorktreeWriteGuard {
  constructor(board, actorFn) {
    this.board = board;
    this.actorFn = actorFn;
    const canonicalRoot = resolveCanonicalPath(board.root);
    this.tasksRoot = resolveCanonicalPath(path.join(path.dirname(canonicalRoot), ".agent-mcp-tasks"));
    this.gitWorktreesRoot = resolveCanonicalPath(path.join(canonicalRoot, ".git", "worktrees"));
  }

  _listTasksWithDirs() {
    const rows = this.board.db
      .prepare("SELECT body FROM tasks WHERE json_extract(body, '$.directory') IS NOT NULL")
      .all();
    return rows.map(({ body }) => JSON.parse(body));
  }

  findProtectedTarget(canonicalPath) {
    const tasks = this._listTasksWithDirs();
    for (const task of tasks) {
      if (task.directory) {
        const canonicalTaskDir = resolveCanonicalPath(task.directory);
        if (isPathWithin(canonicalPath, canonicalTaskDir)) {
          return { kind: "task_worktree", task };
        }
      }
      const gitWorktreeMeta = path.join(this.gitWorktreesRoot, task.id);
      if (isPathWithin(canonicalPath, gitWorktreeMeta)) {
        return { kind: "task_git_metadata", task };
      }
    }
    if (isPathWithin(canonicalPath, this.tasksRoot)) {
      return { kind: "tasks_root", task: null };
    }
    if (isPathWithin(canonicalPath, this.gitWorktreesRoot)) {
      return { kind: "git_worktrees_root", task: null };
    }
    return null;
  }

  _assertTaskWritable(task, who, toolName, expectedGeneration = null) {
    if (!who) {
      throw new ToolError(`Task worktree write denied (${toolName}): verified OAuth actor required.`);
    }
    if (!task) {
      throw new ToolError(`Task worktree write denied (${toolName}): path is inside protected collaboration task storage.`);
    }
    if (task.owner !== who) {
      throw new ToolError(
        `Task worktree write denied (${toolName}): caller is not the current owner of task ${task.id}.`,
      );
    }
    if (task.state === "running" || this.board.jobs.has(task.id)) {
      throw new ToolError(
        `Task worktree write denied (${toolName}): task ${task.id} is running under delegated execution; concurrent edits are forbidden.`,
      );
    }
    if (task.state === "done" || task.state === "cancelled") {
      throw new ToolError(
        `Task worktree write denied (${toolName}): task ${task.id} is already ${task.state}.`,
      );
    }
    if (task.state === "interrupted") {
      throw new ToolError(
        `Task worktree write denied (${toolName}): task ${task.id} is interrupted and requires verified recovery.`,
      );
    }
    const lState = leaseState(task, this.board.clock());
    if (lState !== "active") {
      throw new ToolError(
        `Task worktree write denied (${toolName}): lease for task ${task.id} is ${lState ?? "missing"} (active lease required).`,
      );
    }
    if (expectedGeneration && task.lease?.generation !== expectedGeneration) {
      throw new ToolError(
        `Task worktree write denied (${toolName}): stale lease generation for task ${task.id}.`,
      );
    }
  }

  assertWriteAllowed(resolvedPath, { tool = "write", auth = null, expectedGeneration = null } = {}) {
    const canonical = resolveCanonicalPath(resolvedPath);
    const hit = this.findProtectedTarget(canonical);
    if (!hit) return; // Non-collaboration path -> fully compatible.

    const who = extractOAuthActor(auth, this.actorFn);
    if (hit.kind === "tasks_root" || hit.kind === "git_worktrees_root") {
      throw new ToolError(
        `Task worktree write denied (${tool}): direct mutation of collaboration task root is forbidden.`,
      );
    }
    this._assertTaskWritable(hit.task, who, tool, expectedGeneration);
  }

  assertShellAllowed({ command, workdir, background = false, auth = null, expectedGeneration = null } = {}) {
    const canonicalCwd = resolveCanonicalPath(workdir);
    const cwdHit = this.findProtectedTarget(canonicalCwd);
    const who = extractOAuthActor(auth, this.actorFn);
    const cmdText = String(command ?? "");
    const cmdLower = cmdText.toLowerCase();
    const cmdNorm = cmdLower.replace(/\\/g, "/");
    const tasks = this._listTasksWithDirs();

    // 1. If workdir itself is inside a protected task directory (or tasks root).
    if (cwdHit) {
      if (cwdHit.kind === "tasks_root" || cwdHit.kind === "git_worktrees_root") {
        throw new ToolError("Task worktree shell denied: cannot execute commands in collaboration task root.");
      }
      this._assertTaskWritable(cwdHit.task, who, "shell", expectedGeneration);
      if (background) {
        throw new ToolError(
          "Task worktree shell denied: background shell execution is forbidden inside collaboration worktrees because detached processes cannot be bounded to lease expiry.",
        );
      }
      for (const pattern of UNCONSTRAINABLE_SHELL_PATTERNS) {
        if (pattern.test(cmdText)) {
          throw new ToolError(
            "Task worktree shell denied: command uses unconstrainable indirection, encoding, or link/worktree manipulation.",
          );
        }
      }
      // Block cross-directory traversal or references to any other task worktree.
      if (cmdNorm.includes(".agent-mcp-tasks") || cmdNorm.includes(".git/worktrees")) {
        throw new ToolError(
          "Task worktree shell denied: cross-worktree or .agent-mcp-tasks path references are forbidden.",
        );
      }
      if (PARENT_TRAVERSAL_PATTERN.test(cmdText)) {
        // Allow relative parent traversal only if it does not escape or reference other tasks:
        // conservatively block '..' when command targets task storage or another task id.
        const resolvedOwnerDir = normalizePathForCompare(cwdHit.task.directory);
        const tokens = cmdText.match(/[^\s"'`;|&<>]+/g) ?? [];
        for (const tok of tokens) {
          if (!tok.includes("..")) continue;
          try {
            const target = resolveCanonicalPath(tok, canonicalCwd);
            if (!isPathWithin(target, resolvedOwnerDir)) {
              const targetHit = this.findProtectedTarget(target);
              if (targetHit || !isPathWithin(target, resolvedOwnerDir)) {
                throw new ToolError(
                  "Task worktree shell denied: command attempts cross-directory access outside the owned task worktree.",
                );
              }
            }
          } catch (err) {
            if (err instanceof ToolError) throw err;
          }
        }
      }
      for (const other of tasks) {
        if (other.id === cwdHit.task.id) continue;
        const otherDirNorm = other.directory ? normalizePathForCompare(other.directory).replace(/\\/g, "/") : null;
        if (cmdLower.includes(other.id.toLowerCase()) || (otherDirNorm && cmdNorm.includes(otherDirNorm))) {
          throw new ToolError(
            `Task worktree shell denied: command references another task worktree (${other.id}).`,
          );
        }
      }
      return;
    }

    // 2. Workdir is outside task worktrees: keep normal non-collaboration commands compatible,
    //    but block direct/aliased/obfuscated attempts to mutate protected task worktrees.
    if (tasks.length === 0) return;

    // Check explicit references to any task ID or task directory path.
    const referencedTasks = [];
    for (const task of tasks) {
      const dirNorm = task.directory ? normalizePathForCompare(task.directory).replace(/\\/g, "/") : null;
      if (cmdLower.includes(task.id.toLowerCase()) || (dirNorm && cmdNorm.includes(dirNorm))) {
        referencedTasks.push(task);
      }
    }

    if (referencedTasks.length > 0) {
      if (background) {
        throw new ToolError(
          "Task worktree shell denied: background shell commands targeting collaboration worktrees are forbidden.",
        );
      }
      for (const task of referencedTasks) {
        this._assertTaskWritable(task, who, "shell", expectedGeneration);
      }
      for (const pattern of UNCONSTRAINABLE_SHELL_PATTERNS) {
        if (pattern.test(cmdText)) {
          throw new ToolError(
            "Task worktree shell denied: unconstrainable shell command targeting collaboration worktree is forbidden.",
          );
        }
      }
      return;
    }

    if (cmdNorm.includes(".agent-mcp-tasks") || cmdNorm.includes(".git/worktrees")) {
      throw new ToolError(
        "Task worktree shell denied: direct shell access to .agent-mcp-tasks or .git/worktrees requires an active owned task workdir.",
      );
    }

    // Check path-like tokens in command that resolve via relative/symlink/junction into any task worktree.
    const tokens = cmdText.match(/[^\s"'`;|&<>]+/g) ?? [];
    for (const tok of tokens) {
      if (!tok.includes("/") && !tok.includes("\\") && !tok.includes("..")) continue;
      try {
        const candidate = resolveCanonicalPath(tok, canonicalCwd);
        const hit = this.findProtectedTarget(candidate);
        if (hit) {
          if (hit.kind === "tasks_root" || hit.kind === "git_worktrees_root") {
            throw new ToolError(
              "Task worktree shell denied: command resolves into collaboration task storage.",
            );
          }
          if (background) {
            throw new ToolError(
              "Task worktree shell denied: background shell commands targeting collaboration worktrees are forbidden.",
            );
          }
          this._assertTaskWritable(hit.task, who, "shell", expectedGeneration);
        }
      } catch (err) {
        if (err instanceof ToolError) throw err;
      }
    }

    // Reject unconstrainable obfuscation/link-creation commands while protected collaboration worktrees exist.
    for (const pattern of UNCONSTRAINABLE_SHELL_PATTERNS) {
      if (pattern.test(cmdText)) {
        throw new ToolError(
          "Task worktree shell denied: unconstrainable obfuscated or link/worktree-manipulating command is blocked while collaboration task worktrees are active.",
        );
      }
    }
  }
}
