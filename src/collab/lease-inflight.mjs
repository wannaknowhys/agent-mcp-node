// Persistent registry of in-flight direct operations (uploads and direct shell
// executions) bound to a collaboration task lease generation.
//
// Records live in board.sqlite so they survive a server restart: an upload
// session is memory-only (a record from a previous server instance can never
// commit), while a direct shell process tree may outlive the server and must
// be OS-verified as stopped before the worktree changes hands.

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { acquireBoardInstance } from "./instance-lock.mjs";
import { createOsProcessInspector, collectDescendantEntries, verifyProcessRecordStoppedFromSnapshot } from "./lease-guard.mjs";

function deserialize(row) {
  let childPids = [];
  try {
    childPids = row.child_pids ? JSON.parse(row.child_pids) : [];
  } catch {
    childPids = [];
  }
  return {
    id: row.id,
    taskId: row.task,
    owner: row.owner,
    generation: row.generation,
    kind: row.kind,
    target: row.target,
    pid: Number.isSafeInteger(row.pid) ? row.pid : null,
    processStartTime: row.process_start_time ?? null,
    childPids: Array.isArray(childPids) ? childPids : [],
    instanceId: row.instance_id,
    state: row.state,
    detail: row.detail ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at ?? null,
  };
}

export class InflightOperationStore {
  constructor(db, { instanceId = randomUUID(), clock = Date.now } = {}) {
    this.db = db;
    this.instanceId = instanceId;
    this.clock = clock;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS inflight_operations (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        owner TEXT NOT NULL,
        generation TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT,
        pid INTEGER,
        process_start_time TEXT,
        child_pids TEXT NOT NULL DEFAULT '[]',
        instance_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'active',
        detail TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_inflight_task_state
        ON inflight_operations(task, state, updated_at DESC);
    `);
  }

  begin({ taskId, owner, generation, kind, target = null, pid = null, processStartTime = null, children = [], now = null }) {
    if (!taskId || !owner || !generation || !kind) {
      throw new Error("inflight operation requires taskId, owner, generation and kind");
    }
    const at = now ?? this.clock();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO inflight_operations
           (id, task, owner, generation, kind, target, pid, process_start_time,
            child_pids, instance_id, state, detail, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        taskId,
        owner,
        generation,
        kind,
        target,
        Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        processStartTime,
        JSON.stringify(Array.isArray(children) ? children : []),
        this.instanceId,
        at,
        at,
      );
    return this.get(id);
  }

  get(id) {
    if (!id) return null;
    const row = this.db.prepare("SELECT * FROM inflight_operations WHERE id = ?").get(id);
    return row ? deserialize(row) : null;
  }

  updateProcess(id, { pid = null, processStartTime = null, children = null, detail = undefined, now = null } = {}) {
    const existing = this.get(id);
    if (!existing || existing.state !== "active") return existing;
    if ((existing.pid !== null && pid !== null && existing.pid !== pid) ||
        (existing.processStartTime && processStartTime && existing.processStartTime !== processStartTime)) {
      return existing; // A recorded identity is immutable; never adopt a reused PID.
    }
    const at = now ?? this.clock();
    this.db
      .prepare(
        `UPDATE inflight_operations
            SET pid = COALESCE(?, pid),
                process_start_time = COALESCE(?, process_start_time),
                child_pids = ?,
                detail = ?,
                updated_at = ?
          WHERE id = ? AND state = 'active'`,
      )
      .run(
        Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        processStartTime,
        JSON.stringify(Array.isArray(children) ? children : existing.childPids),
        detail === undefined ? existing.detail : detail,
        at,
        id,
      );
    return this.get(id);
  }

  finish(id, state = "finished", detail = null, now = null) {
    if (!id) return null;
    const at = now ?? this.clock();
    this.db
      .prepare(
        `UPDATE inflight_operations
            SET state = ?, detail = ?, finished_at = ?, updated_at = ?
          WHERE id = ? AND state = 'active'`,
      )
      .run(state, detail, at, at, id);
    return this.get(id);
  }

  abandonPreviousArtifacts() {
    const at = this.clock();
    return this.db.prepare(`UPDATE inflight_operations
      SET state='abandoned', detail='server_restarted_' || kind || '_session_gone',
          finished_at=?, updated_at=?
      WHERE state='active' AND instance_id<>? AND pid IS NULL
        AND kind IN ('upload','browser-download','browser-trace')`)
      .run(at, at, this.instanceId).changes;
  }

  listActive(taskId) {
    if (!taskId) return [];
    return this.db
      .prepare(
        "SELECT * FROM inflight_operations WHERE task = ? AND state = 'active' ORDER BY created_at ASC",
      )
      .all(taskId)
      .map(deserialize);
  }

  hasActive(taskId) {
    return this.listActive(taskId).length > 0;
  }
}

// Offline operator recovery for the narrow crash window where a shell may
// have spawned but its creation identity was never persisted. This is not
// an MCP operation and cannot run against a live board. An absent PID alone
// is not proof of unobserved orphan descendants: the operator must first
// independently verify the old process tree and inspect the worktree.
export function recoverUnidentifiedPreviousShell(store, id, inspector, { verifiedStopped = false, worktreeReviewed = false } = {}) {
  if (!verifiedStopped || !worktreeReviewed) throw Error("Independent stopped-tree and worktree review required");
  const op = store.get(id);
  if (!op || op.state !== "active" || op.kind !== "shell" || op.instanceId === store.instanceId || op.processStartTime) {
    throw Error("Only a prior-instance active shell without creation identity is eligible");
  }
  const snapshot = inspector.snapshot();
  if (!snapshot?.verifiable || !Array.isArray(snapshot.processes)) throw Error("OS process snapshot unavailable; recovery refused");
  if (op.pid !== null) {
    const { root, descendants } = collectDescendantEntries(snapshot.processes, op.pid);
    if (root || descendants.length) throw Error("Unknown shell PID or descendant still present; recovery refused");
  }
  for (const child of op.childPids) {
    const proof = verifyProcessRecordStoppedFromSnapshot({ pid: child.pid, processStartTime: child.startTime,
      childPids: [], notStarted: false }, snapshot);
    if (!proof.executorStopped || !proof.processTreeStopped) throw Error("Recorded child stop not verified; recovery refused");
  }
  return store.finish(id, "abandoned", "offline_operator_verified_unknown_shell_stopped_and_worktree_reviewed");
}

// Usage (service stopped; operator has independently verified the tree):
// node src/collab/lease-inflight.mjs --recover-shell <collaboration-home> <operation-id> --verified-stopped --worktree-reviewed
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  let lock, db;
  try {
    const [mode, home, id, ...flags] = process.argv.slice(2);
    if (mode !== "--recover-shell" || !home || !id || flags.length !== 2 ||
        !flags.includes("--verified-stopped") || !flags.includes("--worktree-reviewed")) {
      throw Error("Usage: --recover-shell <collaboration-home> <operation-id> --verified-stopped --worktree-reviewed");
    }
    const canonicalHome = fs.realpathSync(home);
    if (!fs.statSync(path.join(canonicalHome, "board.sqlite")).isFile()) throw Error("Existing board.sqlite required");
    lock = acquireBoardInstance(canonicalHome);
    db = new DatabaseSync(path.join(lock.home, "board.sqlite"));
    const store = new InflightOperationStore(db, { instanceId: lock.id });
    const updated = recoverUnidentifiedPreviousShell(store, id, createOsProcessInspector(), { verifiedStopped: true, worktreeReviewed: true });
    console.log(JSON.stringify({ id: updated.id, state: updated.state, detail: updated.detail }));
  } catch (error) {
    console.error(error.message); process.exitCode = 1;
  } finally { try { db?.close(); } finally { lock?.release(); } }
}
