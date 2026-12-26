import { DEFAULT_LEASE_MS, leaseState, newLease, requireActive, requireActor, requireLeaseSession } from "./lease.mjs";
import { TakeoverApprovalStore } from "./takeover.mjs";
import { LeaseExecutionStore, createOsProcessInspector, verifyProcessRecordStopped, verifyInflightOperationsStopped } from "./lease-guard.mjs";
import { acquireBoardInstance } from "./instance-lock.mjs";
import { InflightOperationStore } from "./lease-inflight.mjs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { listModels } from "./catalog.mjs";
import { redactSecrets } from "./checkpoint.mjs";
import { validateRoute } from "./routing.mjs";
import { runCodex } from "./runner.mjs";
import { ExecutionFailure } from "./fallback-errors.mjs";
import { makeSpec, routeOptions, assignment } from "./spec.mjs";

export const PROJECT = "agent-mcp-node";

export const BOARD_PAGE_SIZE = 25;
export const BOARD_MAX_PAGE_SIZE = 100;
export const BOARD_STATES = Object.freeze([
  "open", "claimed", "running", "review", "failed",
  "interrupted", "stopped", "done", "cancelled", "active",
]);

/**
 * Retention policy (R2-10). Only proven-terminal records older than
 * `retentionMs` are pruned, in bounded batches, at startup
 * (recoverStartup) or on demand via pruneRetention(). Tasks themselves
 * are never deleted (dependencies/audit), active or unverified records
 * (active inflight ops, executions without exit proof, checkpoints of
 * non-terminal tasks, the newest checkpoints/events of terminal tasks,
 * and the latest valid checkpoint) are always kept. Every field is
 * configurable via Board options `{ retention: {...} }` or per-call
 * overrides to pruneRetention(); retentionMs <= 0 disables pruning.
 */
export const BOARD_RETENTION_DEFAULTS = Object.freeze({
  retentionMs: 90 * 24 * 60 * 60 * 1000,
  keepCheckpointsPerTerminalTask: 10,
  keepEventsPerTerminalTask: 20,
  maxDeletePerTable: 1000,
});

function normalizeRetention(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const pick = (key, min) => {
    const v = src[key];
    return Number.isSafeInteger(v) && v >= min ? v : BOARD_RETENTION_DEFAULTS[key];
  };
  return {
    // Explicit 0/negative retentionMs is the documented off switch.
    retentionMs: Number.isSafeInteger(src.retentionMs)
      ? src.retentionMs
      : BOARD_RETENTION_DEFAULTS.retentionMs,
    keepCheckpointsPerTerminalTask: pick("keepCheckpointsPerTerminalTask", 1),
    keepEventsPerTerminalTask: pick("keepEventsPerTerminalTask", 1),
    maxDeletePerTable: pick("maxDeletePerTable", 1),
  };
}

function sanitizeSpec(spec) {
  if (!spec || typeof spec !== "object") return spec;
  return {
    ...spec,
    ...(typeof spec.description === "string" ? { description: redactSecrets(spec.description) } : {}),
    ...(Array.isArray(spec.acceptanceCriteria) ? { acceptanceCriteria: spec.acceptanceCriteria.map(redactSecrets) } : {}),
    ...(Array.isArray(spec.fileScope) ? { fileScope: spec.fileScope.map(redactSecrets) } : {}),
  };
}

function sanitizeTaskFields(task) {
  if (!task || typeof task !== "object") return task;
  const out = { ...task };
  if (typeof out.title === "string") out.title = redactSecrets(out.title);
  if (out.spec && typeof out.spec === "object") out.spec = sanitizeSpec(out.spec);
  if (typeof out.result === "string") out.result = redactSecrets(out.result);
  return out;
}

function sanitizeEventRow(row) {
  if (!row || typeof row !== "object") return row;
  return {
    ...row,
    note: typeof row.note === "string" ? redactSecrets(row.note) : row.note,
  };
}
const git = (cwd,...args) => execFileSync("git",args,{
  cwd,timeout:15000, windowsHide:true, encoding:"utf8",stdio:["ignore","pipe","pipe"]
}).trim();

export function actor(clientId) {
  if (typeof clientId!=="string" || !clientId.trim() || clientId.trim() === "unknown") throw Error("OAuth client required");
  return createHash("sha256").update(clientId).digest("hex").slice(0,24);
}
export class Board {
  constructor({rootDir,dataDir}, {models=listModels,run=runCodex,timeout=1800000,
    clock=Date.now,leaseMs=DEFAULT_LEASE_MS,verifyStopped,
    periodicCheckpointMs=60000,maxPeriodicCheckpoints=30,
    retention=null,boardSnapshotTtlMs=10*60_000,maxBoardSnapshots=32}={}) {
    this.retention = normalizeRetention(retention ?? {});
    this.boardSnapshotTtlMs = Number.isSafeInteger(boardSnapshotTtlMs) && boardSnapshotTtlMs > 0
      ? boardSnapshotTtlMs : 10*60_000;
    this.maxBoardSnapshots = Number.isSafeInteger(maxBoardSnapshots) && maxBoardSnapshots >= 1
      ? Math.min(maxBoardSnapshots, 256) : 32;
    // Bounded stable-pagination snapshots: id -> {ids,state,createdAt,expiresAt}.
    this._boardSnapshots = new Map();
    this.lastRetentionPrune = null;
    this.root = fs.realpathSync(rootDir);
    this.home = path.join(dataDir,"collaboration");
    this.models = models;
    this.run = run;
    this.timeout = timeout;
    if (!Number.isSafeInteger(leaseMs) || leaseMs<=0) throw Error("Invalid lease duration");
    this.clock=clock;
    this.leaseMs=leaseMs;
    this.periodicCheckpointMs = Number.isSafeInteger(periodicCheckpointMs) && periodicCheckpointMs >= 0 ? periodicCheckpointMs : 60000;
    this.maxPeriodicCheckpoints = Number.isSafeInteger(maxPeriodicCheckpoints) && maxPeriodicCheckpoints >= 0 ? maxPeriodicCheckpoints : 30;
    this._hasCustomStopVerifier = typeof verifyStopped === "function";
    this.verifyStopped=verifyStopped ?? (()=>false);
    this.checkpointHooks = null;
    this.processTracker = null;
    this.integration = null;
    this._startupInterrupted = [];
    this.jobs = new Map();
    this.instance = acquireBoardInstance(this.home);
    this.home = this.instance.home;
    try {
      this.db = new DatabaseSync(path.join(this.home,"board.sqlite"));
      this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, request TEXT UNIQUE, rev INTEGER, body TEXT);
      CREATE TABLE IF NOT EXISTS events(task TEXT, rev INTEGER, who TEXT, action TEXT, note TEXT, at TEXT,
        PRIMARY KEY(task,rev));`);
      this.executionStore = new LeaseExecutionStore(this.db);
      this.inflightStore = new InflightOperationStore(this.db, { clock: this.clock, instanceId: this.instance.id });
      this.takeoverApprovals = new TakeoverApprovalStore(this);
      this._inflightInspector = null;
    } catch (error) {
      try { this.db?.close(); } finally { this.instance.release(); }
      throw error;
    }
  }
  _tableExists(name) {
    return Boolean(this.db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name));
  }

  /**
   * Bounded retention prune (see BOARD_RETENTION_DEFAULTS). Deletes only
   * proven-terminal records older than the cutoff (stale terminal
   * fallback-queue rows of terminal tasks have no timestamp and are
   * removed as already-terminal), at most
   * maxDeletePerTable rows per table per call; repeat calls drain more.
   * Never deletes tasks, active/unverified inflight operations,
   * executions without exit proof, checkpoints of non-terminal tasks,
   * the newest keep* checkpoints/events of a terminal task, or a task's
   * latest valid-flagged checkpoint. `dryRun` reports counts only.
   */
  pruneRetention({ now = this.clock(), dryRun = false, ...overrides } = {}) {
    const policy = normalizeRetention({ ...this.retention, ...overrides });
    const result = {
      policy, dryRun: Boolean(dryRun), now,
      cutoff: policy.retentionMs > 0 ? now - policy.retentionMs : null,
      deleted: {}, candidates: {},
    };
    if (policy.retentionMs <= 0 || !Number.isSafeInteger(now)) {
      result.disabled = true;
      return result;
    }
    const cutoff = result.cutoff;
    const cutoffIso = new Date(cutoff).toISOString();
    const limit = policy.maxDeletePerTable;
    // Each entry: [table, rowid-select SQL, params]. The rowid subquery
    // bounds every DELETE; the same predicate drives dry-run counts.
    const jobs = [];
    if (this._tableExists("inflight_operations")) jobs.push(["inflight_operations",
      `SELECT rowid FROM inflight_operations
       WHERE state='finished' AND finished_at IS NOT NULL AND finished_at < ?`, [cutoff]]);
    if (this._tableExists("lease_executions")) jobs.push(["lease_executions",
      `SELECT le.rowid FROM lease_executions le JOIN tasks t ON t.id=le.task
       WHERE json_extract(t.body,'$.state') IN ('done','cancelled')
         AND le.updated_at < ?
         AND (le.exited_at IS NOT NULL OR le.not_started=1)
         AND le.generation IS NOT json_extract(t.body,'$.lease.generation')`, [cutoff]]);
    if (this._tableExists("takeover_requests")) jobs.push(["takeover_requests",
      `SELECT rowid FROM takeover_requests WHERE expires_at < ?`, [cutoff]]);
    if (this._tableExists("fallback_queue")) jobs.push(["fallback_queue",
      `SELECT q.rowid FROM fallback_queue q JOIN tasks t ON t.id=q.task
       WHERE json_extract(t.body,'$.state') IN ('done','cancelled')
         AND q.state IN ('succeeded','stopped')`, []]);
    if (this._tableExists("checkpoints")) jobs.push(["checkpoints",
      `SELECT c.rowid FROM checkpoints c JOIN tasks t ON t.id=c.task
       WHERE json_extract(t.body,'$.state') IN ('done','cancelled')
         AND c.created_at < ?
         AND (SELECT COUNT(*) FROM checkpoints newer
              WHERE newer.task=c.task AND newer.seq>c.seq) >= ?
         AND c.seq IS NOT (SELECT MAX(seq) FROM checkpoints lv
              WHERE lv.task=c.task AND lv.valid=1)`,
      [cutoffIso, policy.keepCheckpointsPerTerminalTask]]);
    jobs.push(["events",
      `SELECT e.rowid FROM events e JOIN tasks t ON t.id=e.task
       WHERE json_extract(t.body,'$.state') IN ('done','cancelled')
         AND e.at < ?
         AND (SELECT COUNT(*) FROM events newer
              WHERE newer.task=e.task AND newer.rev>e.rev) >= ?`,
      [cutoffIso, policy.keepEventsPerTerminalTask]]);
    for (const [table, select, params] of jobs) {
      const count = this.db.prepare(
        `SELECT COUNT(*) AS n FROM (${select})`).get(...params).n;
      result.candidates[table] = count;
      result.deleted[table] = 0;
      if (!dryRun && count > 0) {
        result.deleted[table] = this.db.prepare(
          `DELETE FROM ${table} WHERE rowid IN (${select} LIMIT ?)`)
          .run(...params, limit).changes;
      }
    }
    result.totalDeleted = Object.values(result.deleted).reduce((a, b) => a + b, 0);
    result.totalCandidates = Object.values(result.candidates).reduce((a, b) => a + b, 0);
    if (!dryRun) this.lastRetentionPrune = result;
    return result;
  }

  // Called only after successful HTTP listen (or explicitly by standalone tests).
  // Interruption means the previous server lost result tracking, not that its
  // process tree stopped. The original lease and execution record stay intact.
  recoverStartup({ inspector = createOsProcessInspector(), prune = true } = {}) {
    if (this.closed) throw Error("Board is closed");
    if (this.startupRecovered) return;
    // Old in-memory artifact sessions cannot commit in this instance. Keep
    // their terminal records for audit, and never clear unknown shell trees.
    this.inflightStore.abandonPreviousArtifacts();
    // Reuse one lazily acquired OS snapshot across all recovery candidates.
    let snapshot;
    const sharedInspector = { snapshot: () => snapshot ??= inspector.snapshot() };
    for (const {body} of this.db.prepare("SELECT body FROM tasks WHERE json_extract(body,'$.state')='running'").all()) {
      const task = JSON.parse(body);
      const record = task.lease?.generation ? this.executionStore.get(task.id, task.lease.generation) : null;
      let proof = { executorStopped: false, processTreeStopped: false, reason: "execution_record_missing_or_mismatched" };
      if (record?.owner === task.owner && record?.executorType === "codex") {
        try { proof = verifyProcessRecordStopped(record, sharedInspector); }
        catch { proof.reason = "process_inspection_failed"; }
      }
      const stopped = proof.executorStopped === true && proof.processTreeStopped === true;
      const interrupted = this.save(task,"system","interrupted",{state:"interrupted"},
        `Previous server lost result tracking. Process tree ${stopped ? "verified stopped" : "stop not verified"} (${proof.reason}). Inspect worktree before retry; takeover requires fresh verification.`);
      if (this.checkpointHooks) this.checkpointHooks.onInterrupt({task: interrupted, reason: "server_restart"});
      else this._startupInterrupted.push(interrupted);
    }
    // Bound pre-lease assignments once, without granting fresh time on each restart.
    for (const {body} of this.db.prepare(`SELECT body FROM tasks
      WHERE json_extract(body,'$.owner') IS NOT NULL AND json_extract(body,'$.lease') IS NULL`).all()) {
      const t=JSON.parse(body);
      if (leaseState(t,this.clock())==="legacy")
        this.save(t,"system","lease-migration",{lease:newLease(this.clock(),this.leaseMs)});
    }
    // Bounded retention prune once at startup; a prune failure must never
    // block recovery, and active/unverified records are never candidates.
    if (prune) {
      try { this.pruneRetention(); } catch { /* retention is best-effort */ }
    }
    this.startupRecovered = true;
  }
  /**
   * Ownership transitions (claim/handoff/complete/cancel) are mutually
   * exclusive with registered in-flight uploads/direct shells: while one is
   * active (or not yet OS-verified stopped after a restart) the transition
   * is refused, so an old generation can never land writes after handover.
   */
  assertNoInflight(task, action) {
    if (!this.inflightStore) return;
    this._inflightInspector ??= createOsProcessInspector();
    const proof = verifyInflightOperationsStopped(this.inflightStore, this._inflightInspector, task.id);
    if (!proof.stopped) {
      const kinds = [...new Set(proof.active.map((op) => op.kind))].join(", ");
      throw Error(
        `Task ${action} blocked: ${proof.active.length} in-flight operation(s) (${kinds}) ` +
          `still active for task ${task.id}; wait for them to finish or verify them stopped first.`,
      );
    }
  }

  // Drain must include direct/background operations whose HTTP response already
  // ended, in addition to delegated jobs. Verify persisted process trees.
  countActiveWork() {
    if (this.closed) return 0;
    this._inflightInspector ??= createOsProcessInspector();
    let snapshot;
    const inspector = { snapshot: () => snapshot ??= this._inflightInspector.snapshot() };
    let count = this.jobs.size;
    for (const {task} of this.db.prepare("SELECT DISTINCT task FROM inflight_operations WHERE state='active'").all()) {
      try { count += verifyInflightOperationsStopped(this.inflightStore, inspector, task).active.length; }
      catch { count += 1; } // Unknown operation state must block shutdown.
    }
    return count;
  }

  saveShutdownProgress() {
    const store = this.integration?.checkpoints;
    if (!store) return;
    for (const {body} of this.db.prepare("SELECT body FROM tasks WHERE json_extract(body,'$.state') IN ('claimed','running')").all()) {
      const task = JSON.parse(body);
      store.save({ who: "system", allowSystem: true, source: "system", trigger: "manual", task,
        progress: { phase: task.state, summary: "Server drain requested; worktree snapshot before shutdown." } });
    }
  }

  get(id) {
    const row = this.db.prepare("SELECT body FROM tasks WHERE id=?").get(id);
    if (!row) throw Error("Task not found");
    const task=JSON.parse(row.body);
    task.spec ??= makeSpec({});
    return sanitizeTaskFields(task);
  }
  save(task,who,action,changes,note="",beforeCommit=null,inTransaction=false) {
    const safeNote = typeof note === "string" ? redactSecrets(note) : "";
    const next = sanitizeTaskFields({...task,...changes,rev:task.rev+1,updated:new Date().toISOString()});
    if (!inTransaction) this.db.exec("BEGIN IMMEDIATE");
    try {
      // A busy writer can delay BEGIN past the lease deadline.
      if (["heartbeat","direct","delegate","progress","handoff","complete","cancel"].includes(action))
        requireActive(task,this.clock());
      if (action==="takeover" && leaseState(task,this.clock())!=="expired")
        throw Error("Lease no longer expired");
      if (!task.rev) this.db.prepare("INSERT INTO tasks VALUES(?,?,?,?)")
        .run(task.id,task.request,next.rev,JSON.stringify(next));
      else if (!this.db.prepare("UPDATE tasks SET rev=?,body=? WHERE id=? AND rev=?")
        .run(next.rev,JSON.stringify(next),task.id,task.rev).changes)
          throw Error("Task changed. Read current revision.");
      this.db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?)")
        .run(task.id,next.rev,who,action,safeNote,next.updated);
      if (next.lease?.generation && next.owner) {
        if (action === "claim" || action === "takeover" || action === "direct") {
          this.executionStore.recordAssignment({
            taskId: next.id,
            generation: next.lease.generation,
            owner: next.owner,
            executorType: "web_ai",
            now: this.clock(),
          });
        } else if (action === "delegate") {
          this.executionStore.recordDelegation({
            taskId: next.id,
            generation: next.lease.generation,
            owner: next.owner,
            now: this.clock(),
          });
        }
      }
      if (action === "handoff" || action === "complete" || action === "cancel" || action === "takeover") {
        try {
          this.db.prepare("DELETE FROM fallback_queue WHERE task=?").run(next.id.toLowerCase());
        } catch { /* fallback_queue table may not be initialized yet */ }
      }
      beforeCommit?.();
      if (!inTransaction) this.db.exec("COMMIT");
      return next;
    } catch (e) { if (!inTransaction) this.db.exec("ROLLBACK"); throw e; }
  }
  create(who,{title,requestId,project,...options}) {
    if (project!==PROJECT) throw Error("Ask the owner before adding another project");
    const safeTitle = redactSecrets(title);
    const spec=sanitizeSpec(makeSpec(options));
    const request = who + ":" + requestId;
    const old = this.db.prepare("SELECT body FROM tasks WHERE request=?").get(request);
    if (old) {
      const t=sanitizeTaskFields(JSON.parse(old.body));
      t.spec ??= makeSpec({});
      if (safeTitle!==t.title || JSON.stringify(spec)!==JSON.stringify(t.spec))
        throw Error("requestId already used for different task requirements");
      return t;
    }
    // Dependencies are immutable references to earlier tasks, so cycles cannot form.
    for (const dependency of spec.dependencies) {
      const row=this.db.prepare("SELECT body FROM tasks WHERE id=?").get(dependency);
      if (!row || JSON.parse(row.body).project!==project) throw Error("Unknown dependency: "+dependency);
      if (JSON.parse(row.body).state==="cancelled") throw Error("Cancelled dependency: "+dependency);
    }
    const id=randomUUID();
    return this.save({id,request,title:safeTitle,project,spec,rev:0,owner:null,state:"open"},who,"create",{});
  }
  blockedBy(spec) {
    const state=this.db.prepare("SELECT json_extract(body,'$.state') AS state FROM tasks WHERE id=?");
    return spec.dependencies.filter(id=>state.get(id)?.state!=="done");
  }
  inspect(id) {
    const task=this.get(id);
    const history=this.db.prepare("SELECT * FROM events WHERE task=? ORDER BY rev DESC LIMIT 20").all(id).map(sanitizeEventRow);
    return {...task,leaseState:leaseState(task,this.clock()),blockedBy:this.blockedBy(task.spec),history};
  }
  _pruneBoardSnapshots(now) {
    for (const [id, snap] of this._boardSnapshots) {
      if (now >= snap.expiresAt) this._boardSnapshots.delete(id);
    }
    while (this._boardSnapshots.size >= this.maxBoardSnapshots) {
      const oldest = this._boardSnapshots.keys().next().value;
      if (oldest === undefined) break;
      this._boardSnapshots.delete(oldest);
    }
  }

  /**
   * Backward-compatible board pagination (R2-10).
   * Legacy calls list(who) / list(who, offset) keep the 25-task page and
   * {you,tasks} shape, with total/hasMore/nextOffset/nextCursor added.
   * Options form: list(who, {offset, limit, state, cursor}); limit is
   * 1..100 (default 25), state filters by task state ("active" =
   * claimed+running; "open"/"claimed" are the common cases).
   * Stable snapshot semantics: the first page (no cursor) freezes the
   * ordered task-id membership for the filter; following nextCursor
   * pages through that frozen order, so updates/heartbeats/new tasks
   * between pages can neither duplicate nor skip rows. Task fields are
   * read live (rev/state/lease may be newer than the snapshot), newly
   * created tasks appear only in a fresh scan, and a task whose state
   * changed after the snapshot is still returned in its snapshot slot.
   * Snapshots are bounded (maxBoardSnapshots, boardSnapshotTtlMs); an
   * expired/unknown cursor fails explicitly instead of drifting.
   * Offset-only paging remains available for legacy clients but each
   * call starts a fresh snapshot, so cursor paging is the stable path.
   */
  list(who, offsetOrOptions = 0) {
    const opts = typeof offsetOrOptions === "number"
      ? { offset: offsetOrOptions }
      : (offsetOrOptions && typeof offsetOrOptions === "object" ? offsetOrOptions : {});
    const limit = opts.limit === undefined ? BOARD_PAGE_SIZE : opts.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOARD_MAX_PAGE_SIZE)
      throw Error(`Invalid board page limit (1-${BOARD_MAX_PAGE_SIZE})`);
    const state = opts.state === undefined || opts.state === null || opts.state === ""
      ? null : String(opts.state).trim().toLowerCase();
    if (state !== null && !BOARD_STATES.includes(state))
      throw Error("Invalid board state filter: " + state);
    const now = this.clock();
    let snapshot;
    let offset;
    if (opts.cursor !== undefined && opts.cursor !== null && opts.cursor !== "") {
      let decoded;
      try {
        decoded = JSON.parse(Buffer.from(String(opts.cursor), "base64url").toString("utf8"));
      } catch { throw Error("Invalid board cursor"); }
      if (!decoded || decoded.v !== 1 || typeof decoded.snap !== "string" ||
          !Number.isSafeInteger(decoded.pos) || decoded.pos < 0)
        throw Error("Invalid board cursor");
      snapshot = this._boardSnapshots.get(decoded.snap);
      if (!snapshot || now >= snapshot.expiresAt) {
        this._boardSnapshots.delete(decoded.snap);
        throw Error("Board cursor expired; restart pagination from the first page");
      }
      if ((snapshot.state ?? null) !== state)
        throw Error("Board cursor does not match state filter");
      offset = decoded.pos;
    } else {
      offset = opts.offset === undefined ? 0 : opts.offset;
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw Error("Invalid board offset");
      const where = state === null ? ""
        : state === "active"
          ? "WHERE COALESCE(json_extract(body,'$.state'),'open') IN ('claimed','running')"
          : "WHERE COALESCE(json_extract(body,'$.state'),'open') = ?";
      const params = state === null || state === "active" ? [] : [state];
      // Ids only: a snapshot never loads every task body.
      const ids = this.db.prepare(`SELECT id FROM tasks ${where} ORDER BY
        CASE json_extract(body,'$.spec.priority') WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'low' THEN 3 ELSE 2 END,
        json_extract(body,'$.updated') DESC,id`).all(...params).map(r => r.id);
      this._pruneBoardSnapshots(now);
      snapshot = {
        id: randomUUID(), ids, state,
        createdAt: now, expiresAt: now + this.boardSnapshotTtlMs,
      };
      this._boardSnapshots.set(snapshot.id, snapshot);
    }
    const total = snapshot.ids.length;
    const pageIds = snapshot.ids.slice(offset, offset + limit);
    const getBody = this.db.prepare("SELECT body FROM tasks WHERE id=?");
    const tasks = [];
    for (const id of pageIds) {
      const row = getBody.get(id);
      if (!row) continue; // deleted after snapshot: slot advances, no drift
      const task = sanitizeTaskFields(JSON.parse(row.body));
      const {rev,title,owner,state:taskState,updated,target,spec=makeSpec({})}=task;
      tasks.push({id,rev,title,owner,state:taskState,updated,target,
        leaseState:leaseState(task,now),priority:spec.priority,execution:spec.execution,
        blockedBy:this.blockedBy(spec),fileScope:spec.fileScope.slice(0,5),
        fileCount:spec.fileScope.length});
    }
    const returned = pageIds.length;
    const hasMore = offset + returned < total;
    const nextOffset = hasMore ? offset + returned : null;
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({v:1, snap:snapshot.id, pos:nextOffset}), "utf8")
          .toString("base64url")
      : null;
    return {
      you: who, tasks, total, hasMore, nextOffset, nextCursor,
      offset, limit, state,
      pagination: { offset, limit, total, returned: tasks.length, hasMore, nextOffset, nextCursor },
      snapshot: {
        id: snapshot.id, createdAt: snapshot.createdAt, expiresAt: snapshot.expiresAt,
        total, state: snapshot.state,
        semantics: "frozen membership/order; live fields; new tasks need a fresh scan",
      },
    };
  }
  /**
   * Compute full-board counts in a single SQL pass without constructing task DTOs
   * or running N+1 dependency queries. Preserves exact leaseState() semantics
   * (legacy/unknown are counted in leases.other, never miscounted as active/expired/none).
   */
  summary() {
    const now = this.clock();
    const rows = this.db.prepare(`SELECT id,
      json_extract(body,'$.state') AS state,
      json_extract(body,'$.spec.priority') AS priority,
      json_extract(body,'$.spec.dependencies') AS deps,
      json_extract(body,'$.owner') AS owner,
      json_extract(body,'$.lease') AS lease
      FROM tasks`).all();

    const byState = {
      open: 0, claimed: 0, running: 0, review: 0,
      failed: 0, interrupted: 0, stopped: 0, done: 0, cancelled: 0,
    };
    const byPriority = { urgent: 0, high: 0, normal: 0, low: 0 };
    const leases = { active: 0, expired: 0, none: 0, other: 0 };
    const doneIds = new Set();

    for (const row of rows) {
      const st = row.state ?? "open";
      if (st === "done") doneIds.add(row.id);
      if (Object.hasOwn(byState, st)) byState[st] += 1;
      else byState[st] = 1;

      const pr = row.priority ?? "normal";
      if (Object.hasOwn(byPriority, pr)) byPriority[pr] += 1;
      else byPriority[pr] = 1;

      const parsedLease = row.lease ? JSON.parse(row.lease) : null;
      const ls = leaseState({ owner: row.owner ?? null, lease: parsedLease }, now);
      if (ls === null) leases.none += 1;
      else if (ls === "active") leases.active += 1;
      else if (ls === "expired") leases.expired += 1;
      else leases.other += 1;
    }

    let blockedCount = 0;
    for (const row of rows) {
      if (!row.deps) continue;
      let deps;
      try { deps = JSON.parse(row.deps); } catch { deps = null; }
      if (Array.isArray(deps) && deps.some((depId) => !doneIds.has(depId))) {
        blockedCount += 1;
      }
    }

    const attentionCount =
      (byState.review ?? 0) +
      (byState.failed ?? 0) +
      (byState.interrupted ?? 0) +
      (byState.stopped ?? 0);

    return {
      total: rows.length,
      byState,
      byPriority,
      blockedCount,
      attentionCount,
      leases,
    };
  }
  /**
   * Filtered, paginated board query in a single SQL pass (no 1000-task cap, no N+1).
   * state="active" matches claimed + running to match the overview quick link count.
   * lease="none" matches only leaseState===null (legacy/unknown are excluded).
   */
  query({ state = "", priority = "", lease = "", q = "", offset = 0, limit = 200 } = {}) {
    const now = this.clock();
    const safeOffset = Math.max(0, Number.isSafeInteger(offset) ? offset : Math.floor(Number(offset) || 0));
    const rawLimit = Number.isSafeInteger(limit) ? limit : Math.floor(Number(limit) || 200);
    const safeLimit = Math.min(500, Math.max(1, rawLimit));
    const stFilter = String(state ?? "").trim().toLowerCase();
    const prFilter = String(priority ?? "").trim().toLowerCase();
    const leaseFilter = String(lease ?? "").trim().toLowerCase();
    const needle = String(q ?? "").trim().toLowerCase();

    // Prefilter state/priority in SQL so non-matching bodies are never
    // parsed; lease/search filters still need JS leaseState() semantics.
    // Ordering and pagination shape are unchanged for the WebUI.
    const where = [];
    const params = [];
    if (stFilter === "active") where.push("COALESCE(json_extract(body,'$.state'),'open') IN ('claimed','running')");
    else if (stFilter) { where.push("COALESCE(json_extract(body,'$.state'),'open') = ?"); params.push(stFilter); }
    if (prFilter) {
      where.push("COALESCE(json_extract(body,'$.spec.priority'),'normal') = ?");
      params.push(prFilter);
    }
    const rows = this.db.prepare(`SELECT id, body, json_extract(body,'$.state') AS state
      FROM tasks ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY
        CASE json_extract(body,'$.spec.priority') WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'low' THEN 3 ELSE 2 END,
        json_extract(body,'$.updated') DESC, id`).all(...params);

    const doneIds = new Set(
      this.db.prepare("SELECT id FROM tasks WHERE json_extract(body,'$.state')='done'")
        .all().map(r => r.id));

    const matched = [];
    for (const row of rows) {
      const task = JSON.parse(row.body);
      const spec = task.spec ?? makeSpec({});
      const tState = task.state ?? "open";
      const tPriority = spec.priority ?? "normal";
      const ls = leaseState(task, now);

      if (stFilter) {
        if (stFilter === "active") {
          if (tState !== "claimed" && tState !== "running") continue;
        } else if (tState !== stFilter) {
          continue;
        }
      }
      if (prFilter && tPriority !== prFilter) continue;
      if (leaseFilter) {
        if (leaseFilter === "none" && ls !== null) continue;
        if (leaseFilter !== "none" && ls !== leaseFilter) continue;
      }
      if (needle) {
        const haystack = [
          task.id,
          task.title ?? "",
          task.owner ?? "",
          tState,
          tPriority,
          ls ?? "",
          ...(Array.isArray(spec.fileScope) ? spec.fileScope : []),
        ].join(" ").toLowerCase();
        if (!haystack.includes(needle)) continue;
      }

      matched.push({ task, spec, ls });
    }

    const total = matched.length;
    const slice = matched.slice(safeOffset, safeOffset + safeLimit).map(({ task, spec, ls }) => {
      const clean = sanitizeTaskFields(task);
      const cleanSpec = clean.spec ?? spec;
      const deps = Array.isArray(cleanSpec.dependencies) ? cleanSpec.dependencies : [];
      return {
        id: clean.id,
        rev: clean.rev,
        title: clean.title,
        owner: clean.owner ?? null,
        state: clean.state ?? "open",
        updated: clean.updated ?? null,
        target: clean.target ?? null,
        leaseState: ls,
        priority: cleanSpec.priority ?? "normal",
        execution: cleanSpec.execution ?? "auto",
        blockedBy: deps.filter((depId) => !doneIds.has(depId)),
        fileScope: Array.isArray(cleanSpec.fileScope) ? cleanSpec.fileScope.slice(0, 5) : [],
        fileCount: Array.isArray(cleanSpec.fileScope) ? cleanSpec.fileScope.length : 0,
      };
    });

    const returned = slice.length;
    const hasMore = safeOffset + returned < total;
    return {
      tasks: slice,
      pagination: {
        offset: safeOffset,
        limit: safeLimit,
        total,
        returned,
        hasMore,
        nextOffset: hasMore ? safeOffset + returned : null,
        truncated: hasMore,
      },
    };
  }
  checkout(t) {
    if (t.directory) {
      if (fs.realpathSync(t.directory)!==t.directory || git(t.directory,"branch","--show-current")!==t.branch ||
          fs.realpathSync(git(t.directory,"rev-parse","--path-format=absolute","--git-common-dir"))!==
          fs.realpathSync(git(this.root,"rev-parse","--path-format=absolute","--git-common-dir")))
        throw Error("Worktree changed. Inspect manually.");
      return {directory:t.directory};
    }
    const base=git(this.root,"rev-parse","--verify","HEAD");
    const branch="collab/"+t.id;
    const parent=path.join(path.dirname(this.root),".agent-mcp-tasks");
    fs.mkdirSync(parent,{recursive:true});
    if (fs.realpathSync(parent)!==parent) throw Error("Unexpected worktree parent");
    const directory=path.join(parent,t.id);
    git(this.root,"worktree","add","-b",branch,directory,base);
    return {directory:fs.realpathSync(directory),branch,base};
  }
  leaseTask(who,{id,rev}) {
    requireActor(who);
    if (typeof id!=="string" || !Number.isSafeInteger(rev) || rev<1) throw Error("Invalid task reference");
    const t=this.get(id);
    if (t.rev!==rev) throw Error("Stale revision. Read the task again.");
    return t;
  }
  heartbeat(who,args,session=null) {
    const t=this.leaseTask(who,args);
    if (t.owner!==who) throw Error("Only the current assignee can renew");
    const bound=requireLeaseSession(t,session,{allowLegacyBind:true});
    const now=this.clock();
    requireActive(t,now);
    return this.save(t,who,"heartbeat",{lease:newLease(now,this.leaseMs,t.lease.generation,bound)});
  }
  async takeover(who,args,session=null) {
    const t=this.leaseTask(who,args);
    const eligible=task=>{
      if (leaseState(task,this.clock())!=="expired" || this.jobs.has(task.id) ||
          task.state==="running" || !task.directory || task.project!==PROJECT)
        throw Error("Task not eligible for takeover");
    };
    eligible(t);
    this.assertNoInflight(t,"takeover");
    const sameSession = t.owner===who && (t.lease?.session ?? null)===session;
    let approvalHash=null;
    const approvalTarget={targetActor:who,targetSession:session};
    if (!sameSession) {
      const record=t.lease?.generation ? this.executionStore.get(t.id,t.lease.generation) : null;
      if (record?.executorType!=="codex") {
        approvalHash=this.takeoverApprovals.validate(t,approvalTarget);
        if (!approvalHash)
          return this.takeoverApprovals.request(t,{targetActor:who,targetSession:session});
      }
    }
    // Only a server-side verifier may attest to this exact revision. Ignore client flags.
    const proof=await this.verifyStopped({...structuredClone(t),requestedBy:who,requestedSession:session,ownerApprovalVerified:Boolean(approvalHash)});
    if (proof?.executorStopped!==true || proof?.processTreeStopped!==true)
      throw Error("Stop not verified");
    const current=this.leaseTask(who,{id:t.id,rev:t.rev});
    eligible(current);
    // Re-check in-flight operations after the async stop verification so a
    // direct shell/upload registered meanwhile cannot race the takeover.
    this.assertNoInflight(current,"takeover");
    this.checkout(current);
    const taken=this.save(current,who,"takeover",{owner:who,state:"claimed",target:null,
      route:null,model:null,effort:null,lease:newLease(this.clock(),this.leaseMs,undefined,session)},"",
      approvalHash ? () => {
        if (!this.takeoverApprovals.consume(current,approvalTarget,approvalHash))
          throw Error("Takeover approval changed or expired; retry with valid approval");
      } : null);
    if (approvalHash) this.takeoverApprovals.cleanup(current,approvalHash);
    return taken;
  }
  update(who,{id,rev,action,note="",target=null},session=null) {
    const t=this.leaseTask(who,{id,rev});
    if (action==="claim") {
      if (t.state!=="open" || (t.target && t.target!==who)) throw Error("Task unavailable");
      this.assertNoInflight(t,"claim");
      const blocked=this.blockedBy(t.spec);
      if (blocked.length) throw Error("Unfinished dependencies: "+blocked.join(", "));
      return this.save(t,who,action,{...this.checkout(t),state:"claimed",owner:who,target:null,lease:newLease(this.clock(),this.leaseMs,undefined,session)});
    }
    if (t.owner!==who) throw Error("Only the current assignee can change this task");
    requireLeaseSession(t,session);
    if (action==="cancel" && t.state==="running") {
      this.jobs.get(id)?.abort(new ExecutionFailure("cancelled", { notStarted: false }));
      this.checkpointHooks?.onInterrupt?.({ task: t, reason: "cancelled_by_owner" });
      return {id,state:"stopping"};
    }
    if (t.state==="running" || t.state==="done" || t.state==="cancelled") throw Error("Task is locked");
    requireActive(t,this.clock());
    if (!note.trim()) throw Error("Provide a progress or handoff note");
    if (action==="handoff") {
      this.assertNoInflight(t,"handoff");
      const next = this.save(t,who,action,{state:"open",owner:null,lease:null,target},note);
      this.checkpointHooks?.onWebUpdate?.({ who, task: t, action: "handoff", note });
      return next;
    }
    if (action==="progress") {
      const next = this.save(t,who,action,{},note);
      this.checkpointHooks?.onWebUpdate?.({ who, task: next, action: "progress", note });
      return next;
    }
    if (action==="complete") {
      this.assertNoInflight(t,"complete");
      const next = this.save(t,who,action,{state:"done",lease:null},note);
      this.checkpointHooks?.onWebUpdate?.({ who, task: next, action: "complete", note });
      return next;
    }
    if (action==="cancel") {
      this.assertNoInflight(t,"cancel");
      const next = this.save(t,who,action,{state:"cancelled",lease:null},note);
      this.checkpointHooks?.onWebUpdate?.({ who, task: next, action: "cancel", note });
      return next;
    }
    throw Error("Invalid task transition");
  }
  async route(who,args,session=null) {
    const {id,rev,reason,prompt,complexity,_fallback}=args;
    const check=()=>{
      const t=this.get(id);
      if (t.owner!==who || t.rev!==rev || !["claimed","review","failed","interrupted","stopped"].includes(t.state))
        throw Error("Claim the task first or refresh its revision");
      requireActor(who);
      requireLeaseSession(t,session);
      requireActive(t,this.clock());
      return t;
    };
    const {direct,model,effort}=routeOptions(check().spec,args);
    if (direct && prompt !== undefined) throw Error("Direct MCP uses no Codex prompt");
    const route=direct
      ? validateRoute({...args,complexity:"simple"})
      : validateRoute({...args,model,effort},await this.models());
    const t=check();
    this.checkout(t);
    requireActive(t,this.clock());
    if (route==="mcp") return this.save(t,who,"direct",{state:"claimed",route,model:null,effort:null},reason);
    if (!prompt?.trim()) throw Error("Explicit Codex assignment required");
    this.assertNoInflight(t,"delegate");
    if (this.jobs.size>=3) throw Error("Three Codex jobs already active");
    const controller=new AbortController();
    const next=this.save(t,who,"delegate",{state:"running",route,model,effort,result:null},reason);
    this.jobs.set(id,controller);
    let timedOut = false;
    const timer=setTimeout(()=>{
      timedOut = true;
      controller.abort(new ExecutionFailure("timeout", { notStarted: false }));
    },this.timeout);
    controller.signal.addEventListener("abort",()=>clearTimeout(timer),{once:true});
    let lastHeartbeatAt = this.clock();
    let lastEventType = null;
    let periodicCount = 0;
    const minBeatInterval = Math.min(30000, Math.max(1, Math.floor(this.leaseMs / 4)));
    const periodicTimer =
      this.periodicCheckpointMs > 0 && this.maxPeriodicCheckpoints > 0
        ? setInterval(() => {
            if (this.closed || controller.signal.aborted) return;
            if (periodicCount >= this.maxPeriodicCheckpoints) return;
            try {
              const cur = this.get(id);
              if (cur.state === "running" && cur.owner === who && cur.lease?.generation === next.lease.generation) {
                const res = this.checkpointHooks?.onCodexPeriodic?.({ who, task: cur, lastEventType });
                if (res?.checkpoint) periodicCount += 1;
              }
            } catch { /* ignore periodic checkpoint errors */ }
          }, this.periodicCheckpointMs)
        : null;
    periodicTimer?.unref?.();
    controller.signal.addEventListener("abort", () => { if (periodicTimer) clearInterval(periodicTimer); }, { once: true });
    let runnerLive = false;
    let runnerChild = null;
    const renewRunnerLease = () => {
      if (!runnerLive || runnerChild?.exitCode != null || runnerChild?.signalCode != null ||
          this.closed || controller.signal.aborted || this.jobs.get(id) !== controller) return;
      const now = this.clock();
      if (now - lastHeartbeatAt < minBeatInterval) return;
      try {
        const cur = this.get(id);
        if (cur.state !== "running" || cur.owner !== who || cur.lease?.generation !== next.lease.generation ||
            (cur.lease?.session ?? null) !== (next.lease?.session ?? null)) return;
        // The locally tracked child is still running, independent of JSONL
        // output. Only this exact job/generation may renew after timer delay.
        this.save(cur,who,"runner-heartbeat",{lease:newLease(now,this.leaseMs,cur.lease.generation,cur.lease.session ?? null)});
        lastHeartbeatAt = now;
        try { this.processTracker?.refreshChildren?.(id, next.lease.generation); } catch {}
      } catch { /* Concurrent revision changes do not grant another job a lease. */ }
    };
    const heartbeatTimer = setInterval(renewRunnerLease, minBeatInterval);
    heartbeatTimer.unref?.();
    controller.signal.addEventListener("abort",()=>clearInterval(heartbeatTimer),{once:true});
    const runnerHooks = {
      onSpawn: child => {
        runnerChild = child;
        runnerLive = Number.isSafeInteger(child?.pid) && child.pid > 0;
        if (this.processTracker) {
          this.processTracker.track(id, next.lease.generation, child, who);
        } else if (Number.isSafeInteger(child?.pid) && child.pid > 0) {
          this.executionStore.recordSpawn({
            taskId: id,
            generation: next.lease.generation,
            owner: who,
            pid: child.pid,
            now: this.clock(),
          });
        }
      },
      onExit: ({ pid, code } = {}) => {
        runnerLive = false;
        if (this.processTracker) {
          this.processTracker.markExited(id, pid ?? null, {
            generation: next.lease.generation,
            exitCode: code ?? null,
          });
        } else {
          this.executionStore.recordExit({
            taskId: id,
            generation: next.lease.generation,
            exitCode: code ?? null,
            now: this.clock(),
          });
        }
      },
      onActivity: info => {
        if (info?.type) lastEventType = String(info.type);
        if (this.closed || controller.signal.aborted) return;
        renewRunnerLease();
      },
      onEvent: event => {
        if (event?.type) lastEventType = String(event.type);
        if (this.closed) return;
        try {
          const cur = this.get(id);
          if (cur.state === "running" && cur.owner === who && cur.lease?.generation === next.lease.generation) {
            this.checkpointHooks?.onCodexEvent?.({ who, task: cur, event });
          }
        } catch { /* ignore checkpoint hook errors */ }
      }
    };
    const finish=(state,result,err=null)=>{
      runnerLive = false;
      clearInterval(heartbeatTimer);
      clearTimeout(timer);
      if (periodicTimer) clearInterval(periodicTimer);
      this.jobs.delete(id);
      if (this.processTracker) {
        this.processTracker.markExited(id, null, {
          generation: next.lease.generation,
          notStarted: Boolean(err?.notStarted),
        });
      } else {
        this.executionStore.recordExit({
          taskId: id,
          generation: next.lease.generation,
          notStarted: Boolean(err?.notStarted),
          now: this.clock(),
        });
      }
      if (this.closed) return;
      // Heartbeats advance rev while the same runner still owns its generation.
      const current=this.get(id);
      let saved = null;
      if (current.state==="running" && current.owner===who &&
          current.lease?.generation===next.lease.generation) {
        saved = this.save(current,who,state,{state,result});
        this.checkpointHooks?.onCodexFinish?.({ who, task: saved, state, result: saved.result });
      }
      if (_fallback && saved) {
        try {
          const outcome = state === "review" ? "success" : "failure";
          const failureErr = outcome === "failure"
            ? (err ?? new ExecutionFailure(state === "stopped" ? "cancelled" : "execution_failed"))
            : undefined;
          _fallback.fallback.finish(_fallback.auth, {
            id,
            rev: saved.rev,
            lease: _fallback.lease,
            outcome,
            ...(failureErr !== undefined ? { error: failureErr } : {})
          });
        } catch { /* ignore fallback finish mismatch */ }
      }
    };
    Promise.resolve().then(()=>{
      controller.signal.throwIfAborted();
      const payload = {...next,prompt:assignment(t.spec,prompt)};
      return this.run === runCodex
        ? this.run(payload, controller.signal, undefined, undefined, runnerHooks)
        : this.run(payload, controller.signal, runnerHooks);
    })
      .then(
        result => timedOut
          ? finish("failed", "Execution timed out. Inspect worktree before retry.", new ExecutionFailure("timeout", { notStarted: false }))
          : controller.signal.aborted
            ? finish("stopped", null, new ExecutionFailure("cancelled", { notStarted: false }))
            : finish("review", result),
        err => timedOut
          ? finish("failed", "Execution timed out. Inspect worktree before retry.", new ExecutionFailure("timeout", { notStarted: false }))
          : controller.signal.aborted
            ? finish("stopped", null, new ExecutionFailure("cancelled", { notStarted: false }))
            : finish("failed", "Inspect worktree. Check sandbox, login, quota and model. No automatic retry.", err)
      )
      .catch(()=>console.error("Collaboration board failed to persist task outcome",id));
    return next;
  }
  close() {
    if (this.closed) return;
    this.closed=true;
    for (const job of this.jobs.values()) job.abort();
    try { this.db.close(); } finally { this.instance.release(); }
  }
}
