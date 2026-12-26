// Persistent registry of in-flight direct operations (uploads and direct shell
// executions) bound to a collaboration task lease generation.
//
// Records live in board.sqlite so they survive a server restart: an upload
// session is memory-only (a record from a previous server instance can never
// commit), while a direct shell process tree may outlive the server and must
// be OS-verified as stopped before the worktree changes hands.

import { randomUUID } from "node:crypto";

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
