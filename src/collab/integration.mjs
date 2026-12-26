import { actor, PROJECT } from "./board.mjs";
import { codexBinary } from "./catalog.mjs";
import { CheckpointStore, createCheckpointHooks, inspectWorktree, inspectWorktreeAsync, redactSecrets } from "./checkpoint.mjs";
import { Fallback } from "./fallback.mjs";
import { ExecutionFailure } from "./fallback-errors.mjs";
import { leaseState, requireActive, requireActor, requireLeaseSession, sessionIdentity } from "./lease.mjs";
import {
  createOsProcessInspector,
  createSecureStopVerifier,
  inspectAndRecordSpawn,
  snapshotTrackedChildren,
  verifyProcessRecordStopped,
  verifyProcessRecordStoppedFromSnapshot,
} from "./lease-guard.mjs";
import { routeOptions } from "./spec.mjs";
import { quotaStatus } from "./usage.mjs";
import { createQuotaProvider } from "./usage-provider.mjs";
import { permitsMcpEvaluation } from "./routing.mjs";

function isDecisiveStopProof(verdict) {
  return Boolean(verdict.executorStopped && verdict.processTreeStopped) ||
    ["executor_process_alive", "child_process_alive", "recorded_child_process_alive"].includes(verdict.reason);
}

export class ProcessTracker {
  /**
   * Bounded retention (R2-10): exited entries are deleted after
   * exitedRetentionMs (timer + pruneExited on track), and the map is
   * capped at maxTracked by evicting oldest exited entries first.
   * Active entries and exited entries whose stop is not otherwise
   * proven (a pid with no persisted execution store) are never
   * evicted; in production the store record remains for OS stop
   * verification after the in-memory entry is gone.
   */
  constructor({ store = null, inspector = null, clock = Date.now,
    exitedRetentionMs = 5 * 60_000, maxTracked = 512 } = {}) {
    this.store = store;
    this.inspector = inspector ?? createOsProcessInspector();
    this.clock = clock;
    this.active = new Map();
    this.exitedRetentionMs = Number.isSafeInteger(exitedRetentionMs) && exitedRetentionMs >= 0
      ? exitedRetentionMs : 5 * 60_000;
    this.maxTracked = Number.isSafeInteger(maxTracked) && maxTracked >= 1
      ? maxTracked : 512;
  }

  _evictable(entry) {
    return entry.exited && (this.store !== null || entry.pid === null);
  }

  pruneExited(now = this.clock()) {
    let removed = 0;
    for (const [taskId, entry] of this.active) {
      if (this._evictable(entry) && entry.exitedAt !== null &&
          now - entry.exitedAt >= this.exitedRetentionMs) {
        this.active.delete(taskId);
        removed++;
      }
    }
    if (this.active.size > this.maxTracked) {
      for (const [taskId, entry] of this.active) {
        if (this.active.size <= this.maxTracked) break;
        if (this._evictable(entry)) {
          this.active.delete(taskId);
          removed++;
        }
      }
    }
    return removed;
  }

  bind({ store = null, inspector = null, clock = null } = {}) {
    if (store && !this.store) this.store = store;
    if (inspector) this.inspector = inspector;
    if (clock) this.clock = clock;
  }

  track(taskId, generation, child, owner = null) {
    if (!taskId || !child) return;
    const pid = Number.isSafeInteger(child.pid) && child.pid > 0 ? child.pid : null;
    const now = this.clock();
    let recorded = null;
    if (pid !== null && this.store && generation) {
      recorded = inspectAndRecordSpawn(this.store, this.inspector, {
        taskId,
        generation,
        owner,
        pid,
        expectedParentPid: child.spawnfile ? process.pid : null,
        now,
      });
    }
    this.pruneExited(now);
    this.active.set(taskId, {
      pid,
      generation: generation ?? null,
      startTime: recorded?.startTime ?? null,
      exited: false,
      startedAt: now,
      exitedAt: null,
    });
    this.pruneExited(now);
  }

  refreshChildren(taskId, generation = null) {
    if (!this.store || !taskId) return [];
    const gen = generation ?? this.active.get(taskId)?.generation ?? null;
    if (!gen) return [];
    return snapshotTrackedChildren(this.store, this.inspector, {
      taskId,
      generation: gen,
      now: this.clock(),
    });
  }

  markExited(taskId, pid = null, { generation = null, exitCode = null, notStarted = false } = {}) {
    const entry = this.active.get(taskId);
    const gen = generation ?? entry?.generation ?? null;
    const now = this.clock();
    // Snapshot any surviving children before recording advisory exit metadata;
    // never delete persisted execution records or bypass OS stop verification.
    let children = [];
    if (this.store && gen) {
      children = snapshotTrackedChildren(this.store, this.inspector, {
        taskId,
        generation: gen,
        now,
      });
      this.store.recordExit({
        taskId,
        generation: gen,
        exitCode,
        notStarted,
        children,
        now,
      });
    }
    if (!entry) return;
    if (pid !== null && entry.pid !== null && entry.pid !== pid) return;
    entry.exited = true;
    entry.exitedAt = now;
    if (this._evictable(entry)) {
      // Delayed deletion keeps a short window for late isAlive checks;
      // the persisted execution record outlives the in-memory entry.
      const timer = setTimeout(() => {
        if (this.active.get(taskId) === entry) this.pruneExited();
      }, this.exitedRetentionMs);
      timer.unref?.();
    }
  }

  isAliveWithSnapshot(taskId, generation = null, sharedSnapshot = null) {
    const gen = generation ?? this.active.get(taskId)?.generation ?? null;
    if (this.store) {
      const record = gen ? this.store.get(taskId, gen) : this.store.getLatest(taskId);
      if (record && record.executorType === "codex") {
        if (record.pid === null) {
          return record.notStarted
            ? { alive: false, verified: true, reason: "codex_not_started" }
            : { alive: null, verified: false, reason: "missing_process_identity" };
        }
        const verdict = sharedSnapshot
          ? verifyProcessRecordStoppedFromSnapshot(record, sharedSnapshot)
          : verifyProcessRecordStopped(record, this.inspector);
        const verified = isDecisiveStopProof(verdict);
        return {
          alive: verified ? !(verdict.executorStopped && verdict.processTreeStopped) : null,
          verified,
          reason: verdict.reason,
        };
      }
    }
    const entry = this.active.get(taskId);
    if (!entry) return { alive: false, verified: true, reason: "no_tracked_process" };
    if (entry.pid === null) return { alive: !entry.exited, verified: true, reason: entry.exited ? "exited" : "active_no_pid" };
    const record = {
      pid: entry.pid,
      processStartTime: entry.startTime,
      childPids: [],
      notStarted: false,
    };
    const verdict = sharedSnapshot
      ? verifyProcessRecordStoppedFromSnapshot(record, sharedSnapshot)
      : verifyProcessRecordStopped(record, this.inspector);
    const verified = isDecisiveStopProof(verdict);
    return {
      alive: verified ? !(verdict.executorStopped && verdict.processTreeStopped) : null,
      verified,
      reason: verdict.reason,
    };
  }

  isAlive(taskId, generation = null) {
    const gen = generation ?? this.active.get(taskId)?.generation ?? null;
    if (this.store) {
      const record = gen ? this.store.get(taskId, gen) : this.store.getLatest(taskId);
      if (record && record.executorType === "codex") {
        if (record.pid === null) {
          return record.exitedAt === null && !record.notStarted;
        }
        const verdict = verifyProcessRecordStopped(record, this.inspector);
        return !(verdict.executorStopped && verdict.processTreeStopped);
      }
    }
    const entry = this.active.get(taskId);
    if (!entry) return false;
    if (entry.pid === null) return !entry.exited;
    const verdict = verifyProcessRecordStopped(
      {
        pid: entry.pid,
        processStartTime: entry.startTime,
        childPids: [],
        notStarted: false,
      },
      this.inspector,
    );
    return !(verdict.executorStopped && verdict.processTreeStopped);
  }
}

export function createServerStopVerifier(board, tracker, options = {}) {
  return createSecureStopVerifier(board, tracker, options);
}

function defaultCliStatus() {
  try {
    codexBinary();
    return "available";
  } catch {
    return "unavailable";
  }
}

export function normalizeAuth(authOrClientId) {
  if (typeof authOrClientId === "string") {
    return { mode: "oauth", clientId: authOrClientId, family: null, session: null };
  }
  if (authOrClientId && typeof authOrClientId === "object") {
    const clientId = authOrClientId.clientId;
    const family = authOrClientId.family ?? null;
    return {
      mode: authOrClientId.mode ?? "oauth",
      clientId,
      family,
      session: authOrClientId.session ?? sessionIdentity(clientId, family),
    };
  }
  return { mode: null, clientId: null, family: null, session: null };
}

export function sessionFromAuth(authOrClientId) {
  return normalizeAuth(authOrClientId).session;
}

export function actorFromAuth(authOrClientId) {
  const auth = normalizeAuth(authOrClientId);
  if (auth.mode !== "oauth") throw Error("OAuth client required");
  return actor(auth.clientId);
}

function deriveDifficulty(effort, explicitDifficulty) {
  if (explicitDifficulty === "standard" || explicitDifficulty === "high") return explicitDifficulty;
  return ["high", "xhigh", "max"].includes(effort) ? "high" : "standard";
}

function summarizeTask(task, now) {
  return {
    id: task.id,
    rev: task.rev,
    title: typeof task.title === "string" ? redactSecrets(task.title) : task.title,
    state: task.state,
    owner: task.owner ?? null,
    leaseState: leaseState(task, now),
    lease: task.lease ?? null,
    route: task.route ?? null,
    model: task.model ?? null,
    effort: task.effort ?? null,
    directory: task.directory ?? null,
    branch: task.branch ?? null,
    updated: task.updated ?? null
  };
}

const DEFAULT_RECOVER_LIMIT = 25;
const MAX_RECOVER_LIMIT = 100;
const DEFAULT_RECOVER_CONCURRENCY = 4;
const MAX_RECOVER_CONCURRENCY = 16;

function encodeRecoverCursor({ id, includeAll }) {
  return Buffer.from(JSON.stringify({ v: 2, id, includeAll: Boolean(includeAll) }), "utf8")
    .toString("base64url");
}

function decodeRecoverCursor(raw, includeAll) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") throw Error("Invalid recover cursor");
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw Error("Invalid recover cursor");
  }
  if (!parsed || parsed.v !== 2 || typeof parsed.id !== "string" ||
      !/^[a-f0-9-]{36}$/i.test(parsed.id)) {
    throw Error("Invalid recover cursor");
  }
  if (Boolean(parsed.includeAll) !== Boolean(includeAll)) {
    throw Error("Recover cursor does not match includeAll option");
  }
  return parsed;
}

async function mapWithConcurrency(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export class CollabIntegration {
  constructor(board, options = {}) {
    this.board = board;
    this.tracker =
      options.tracker ??
      new ProcessTracker({
        store: board.executionStore,
        inspector: options.processInspector ?? null,
        clock: board.clock,
      });
    this.tracker.bind?.({
      store: board.executionStore,
      inspector: options.processInspector ?? null,
      clock: board.clock,
    });
    this.checkpoints = new CheckpointStore({ db: board.db, ...(options.checkpointStore ?? {}) });
    this.checkpointHooks = createCheckpointHooks(this.checkpoints, {
      clock: board.clock,
      ...(options.checkpointHooks ?? {}),
    });
    this.fallback = new Fallback(board.db, {
      now: board.clock,
      ...(options.fallback ?? {})
    });
    // Queue reservation precedes the async Board.route model check. A
    // reconcile during that gap must not release the still-live reservation.
    this.pendingDispatches = new Set();
    this.getCliStatus = options.getCliStatus ?? defaultCliStatus;
    // Keep injectable legacy test/custom adapters, but production reads the
    // account and quota from a single authenticated app-server observation.
    this.getQuotaObservation = options.getQuotaObservation ??
      (options.getAccountKey || options.getUsage ? async () => {
        const accountKey = await options.getAccountKey?.();
        const usage = accountKey ? await options.getUsage?.(accountKey) : null;
        return { accountKey, usage };
      } : createQuotaProvider({ clock: board.clock }));

    // Wire lifecycle hooks onto the Board instance
    board.checkpointHooks = this.checkpointHooks;
    board.processTracker = this.tracker;
    if (this.tracker.inspector) board._inflightInspector = this.tracker.inspector;
    if (!board._hasCustomStopVerifier) {
      board.verifyStopped =
        options.verifyStopped ??
        createServerStopVerifier(board, this.tracker, {
          processInspector: options.processInspector ?? this.tracker.inspector,
          executionStore: board.executionStore,
        });
    }
    // Capture restart-interrupted tasks that were transitioned by explicit startup recovery
    if (Array.isArray(board._startupInterrupted) && board._startupInterrupted.length > 0) {
      for (const interruptedTask of board._startupInterrupted) {
        this.checkpointHooks.onInterrupt({
          task: interruptedTask,
          reason: "server_restart"
        });
      }
      board._startupInterrupted = [];
    }
  }

  /** Bounded retention prune: board tables + in-memory tracker. */
  pruneRetention(options = {}) {
    const board = this.board.pruneRetention(options);
    const trackerRemoved = options.dryRun ? 0 : this.tracker.pruneExited();
    return { ...board, trackerRemoved, trackerTracked: this.tracker.active.size };
  }

  async _quotaContext(cli) {
    if (cli !== "available") return { quotaReason: "cli_unavailable" };
    try {
      const observation = await this.getQuotaObservation();
      const accountKey = typeof observation?.accountKey === "string" &&
        /^[A-Za-z0-9_][\w.-]{0,119}$/.test(observation.accountKey) &&
        observation.accountKey !== "unknown" ? observation.accountKey : undefined;
      const usage = accountKey ? observation.usage : null;
      return { accountKey, usage, quotaReason: observation?.reason ??
        (quotaStatus(usage, accountKey, this.board.clock()).status === "unknown"
          ? "quota_observation_unavailable" : null) };
    } catch {
      return { quotaReason: "quota_source_unavailable" };
    }
  }

  async _runtimeContext() {
    const cli = await this.getCliStatus();
    let models = [];
    if (cli === "available") {
      try {
        const listed = await this.board.models();
        models = Array.isArray(listed)
          ? listed.map(m => ({ ...m, available: m.available ?? true }))
          : [];
      } catch {
        models = [];
      }
    }
    const { accountKey, usage } = await this._quotaContext(cli);
    return { accountKey, cli, models, usage };
  }

  _queueTask(who, args, session, { allowInterrupted = false } = {}) {
    const task = this.board.get(args.id);
    if (task.owner !== who || task.rev !== args.rev) throw Error("Current task owner and revision required");
    requireLeaseSession(task, session);
    if (allowInterrupted && task.state === "interrupted") {
      if (leaseState(task, this.board.clock()) !== "active") throw Error("Lease inactive; verify before recovery");
    } else requireActive(task, this.board.clock());
    return task;
  }

  _fallbackGuidance(task, decision) {
    const spec = { execution: "auto", model: "auto", reasoningEffort: "auto", ...task.spec };
    if (decision.state === "blocked" || decision.state === "running") {
      return { ...decision, nextActions: ["inspect_execution", "review_worktree", "reconcile_after_stop"] };
    }
    if (decision.state === "waiting" || decision.state === "unknown") {
      return { ...decision, nextActions: ["wait_for_verified_quota", "manual_review",
        ...(permitsMcpEvaluation(spec) ? [
          ...(decision.state === "waiting" ? ["cancel_waiting"] : []), "evaluate_direct_mcp"
        ] : [])] };
    }
    return decision;
  }

  _readFallbackEntry(taskId) {
    try {
      const row = this.board.db.prepare("SELECT owner, state, due, body FROM fallback_queue WHERE task=?").get(taskId);
      if (!row) return null;
      const body = JSON.parse(row.body);
      return {
        owner: row.owner,
        state: row.state,
        retryAt: row.due ?? null,
        kind: typeof body.kind === "string" ? redactSecrets(body.kind) : (body.kind ?? null),
        reason: typeof body.reason === "string" ? redactSecrets(body.reason) : (body.reason ?? null),
        attempt: body.attempt ?? 0,
        model: body.model ?? null,
        effort: body.effort ?? null
      };
    } catch {
      return null;
    }
  }

  checkpoint(authOrClientId, args) {
    const who = actorFromAuth(authOrClientId);
    const task = this.board.get(args.id);
    if (args.rev !== undefined && task.rev !== args.rev) {
      throw Error("Stale revision. Read the task again.");
    }
    if (task.owner !== who) {
      throw Error("Only the current assignee can save a checkpoint");
    }
    requireLeaseSession(task, sessionFromAuth(authOrClientId));
    requireActive(task, this.board.clock());
    const sourceMap = { web_ai: "mcp", codex_cli: "codex", manual: "mcp", mcp: "mcp", codex: "codex" };
    const source = sourceMap[args.source] ?? "mcp";
    const progress = {};
    if (args.summary !== undefined) progress.summary = args.summary;
    if (args.phase !== undefined) progress.phase = args.phase;
    else if (args.currentStep !== undefined) progress.phase = String(args.currentStep).slice(0, 120);
    if (args.percent !== undefined) progress.percent = args.percent;
    const noteParts = [
      args.note,
      args.notes,
      Array.isArray(args.blockers) && args.blockers.length > 0 ? `Blockers: ${args.blockers.join("; ")}` : null,
      args.nextStep ? `Next: ${args.nextStep}` : null
    ].filter(Boolean);
    const saveInput = {
      who,
      task,
      taskId: task.id,
      source,
      trigger: args.trigger ?? "manual",
      ...(task.directory ? { directory: task.directory } : {}),
      ...(Object.keys(progress).length > 0 ? { progress } : {}),
      ...(args.completed !== undefined ? { completed: args.completed } : {}),
      ...(args.remaining !== undefined ? { remaining: args.remaining } : {}),
      ...(args.modifiedFiles !== undefined ? { modifiedFiles: args.modifiedFiles } : {}),
      ...(args.testResults !== undefined ? {
        testResults: typeof args.testResults === "string"
          ? { summary: args.testResults }
          : args.testResults
      } : {}),
      ...(noteParts.length > 0 ? { note: noteParts.join("\n").slice(0, 2000) } : {})
    };
    const saved = this.checkpoints.save(saveInput);
    return {
      ...saved,
      taskRev: task.rev,
      leaseState: leaseState(task, this.board.clock())
    };
  }

  resume(authOrClientId, args) {
    const who = actorFromAuth(authOrClientId);
    const task = this.board.get(args.id);
    const recovery = this.checkpoints.recover({
      who,
      task,
      taskId: task.id,
      ...(task.directory ? { directory: task.directory } : {}),
      requireOwner: args.requireOwner === true
    });
    const history = args.includeHistory === true
      ? this.checkpoints.list({ who, task, taskId: task.id, limit: 20 }).checkpoints
      : undefined;
    const fb = this._readFallbackEntry(task.id);
    return {
      ...recovery,
      ...(history !== undefined ? { history } : {}),
      task: summarizeTask(task, this.board.clock()),
      fallback: fb && fb.owner === who ? fb : null
    };
  }

  heartbeat(authOrClientId, args) {
    const who = actorFromAuth(authOrClientId);
    const updated = this.board.heartbeat(who, { id: args.id, rev: args.rev }, sessionFromAuth(authOrClientId));
    const cpResult = this.checkpointHooks.onWebHeartbeat({
      who,
      task: updated,
      activity: args.activity ?? "",
    });
    return {
      id: updated.id,
      rev: updated.rev,
      owner: updated.owner,
      state: updated.state,
      lease: updated.lease,
      leaseState: leaseState(updated, this.board.clock()),
      updated: updated.updated,
      checkpoint: cpResult?.checkpoint
        ? { id: cpResult.checkpoint.id, seq: cpResult.checkpoint.seq, trigger: cpResult.checkpoint.trigger }
        : null,
      checkpointSkipped: cpResult?.skipped ? (cpResult.reason ?? "skipped") : null,
    };
  }

  _buildAnomalyReport(task, who, now, { processCheck, worktree, session = null }) {
    const lState = leaseState(task, now);
    const liveJob = this.board.jobs.has(task.id);
    const processAlive = processCheck.verified ? processCheck.alive : null;
    const execRecord = task.lease?.generation
      ? this.board.executionStore?.get(task.id, task.lease.generation) ?? null
      : null;
    const fb = this._readFallbackEntry(task.id);
    const anomalies = [];

    if (lState === "expired") anomalies.push("lease_expired");
    if (task.state === "interrupted") anomalies.push("interrupted");
    if (task.state === "failed") anomalies.push("failed");
    if (task.state === "stopped") anomalies.push("stopped");
    if (task.state === "running" && !liveJob) anomalies.push("running_without_local_job");
    if (!processCheck.verified) anomalies.push("process_unverified");
    if (fb?.state === "blocked") anomalies.push("fallback_blocked");
    if (fb?.state === "waiting") anomalies.push("fallback_waiting");
    const hasInflight = Boolean(this.board.inflightStore?.hasActive(task.id)) || this.pendingDispatches.has(task.id);
    if (hasInflight) anomalies.push("inflight_operations");

    let isDirty = false;
    if (task.directory && worktree) {
      isDirty = worktree.status === "collected" && Array.isArray(worktree.all) && worktree.all.length > 0;
      if (["missing", "unavailable"].includes(worktree.status)) anomalies.push("missing_worktree");
      else if (worktree.status === "unverified") anomalies.push("worktree_unverified");
      else if (isDirty) anomalies.push("worktree_dirty");
    }

    const latest = this.checkpoints.latestValid(task.id);
    const latestCheckpoint = latest?.checkpoint ?? null;
    let recommendedAction = "none";
    const canSelfReconnect = execRecord?.executorType === "web_ai" && task.owner === who &&
      (task.lease?.session ?? null) === session;
    const canOwnerApprove = execRecord?.executorType === "web_ai" && !canSelfReconnect && Boolean(session);
    const canCodexTakeover = execRecord?.executorType === "codex" && processCheck.verified && processAlive === false;
    if (
      lState === "expired" &&
      !liveJob &&
      !hasInflight &&
      processCheck.verified &&
      processAlive === false &&
      task.state !== "running" &&
      task.directory &&
      worktree?.status === "collected" &&
      task.project === PROJECT &&
      (canSelfReconnect || canCodexTakeover || canOwnerApprove)
    ) {
      recommendedAction = canOwnerApprove ? "request_owner_approval" : task.owner === who ? "resume_or_takeover" : "takeover";
    } else if (hasInflight || (worktree && worktree.status !== "collected")) {
      recommendedAction = "manual_verify";
    } else if (fb?.state === "blocked" && task.owner === who) {
      recommendedAction = "reconcile_fallback";
    } else if (!processCheck.verified) {
      recommendedAction = "manual_verify";
    } else if (task.state === "interrupted" || task.state === "failed" || task.state === "stopped") {
      recommendedAction = "resume";
    } else if (fb?.state === "waiting") {
      recommendedAction = "wait_for_retry";
    } else if (isDirty) {
      recommendedAction = "inspect_worktree";
    }

    return {
      task: summarizeTask(task, now),
      anomalies,
      liveJob,
      processAlive,
      processCheck,
      worktree,
      latestCheckpoint: latestCheckpoint ? {
        seq: latestCheckpoint.seq,
        source: latestCheckpoint.source,
        trigger: latestCheckpoint.trigger,
        createdAt: latestCheckpoint.createdAt,
        summary: latestCheckpoint.payload?.progress?.summary ?? null,
        missingFields: latestCheckpoint.payload?.missingFields ?? [],
        unknownCount: latestCheckpoint.payload?.modifiedFiles?.fingerprintStats?.unknown ?? 0,
        skippedInvalid: latest.skippedInvalid ?? 0
      } : null,
      fallback: fb ? {
        state: fb.state,
        kind: fb.kind,
        reason: fb.reason,
        retryAt: fb.retryAt,
        isOwner: fb.owner === who
      } : null,
      recommendedAction
    };
  }

  _inspectAnomalies(task, who, now, { sharedSnapshot = null, session = null } = {}) {
    const processCheck = this.tracker.isAliveWithSnapshot(task.id, task.lease?.generation ?? null, sharedSnapshot);
    const worktree = task.directory ? inspectWorktree(task.directory) : null;
    return this._buildAnomalyReport(task, who, now, { processCheck, worktree, session });
  }

  async _inspectAnomaliesAsync(task, who, now, { sharedSnapshot = null, scanTimeoutMs = undefined, session = null } = {}) {
    const processCheck = this.tracker.isAliveWithSnapshot(task.id, task.lease?.generation ?? null, sharedSnapshot);
    const worktree = task.directory
      ? await inspectWorktreeAsync(task.directory, scanTimeoutMs ? { timeoutMs: scanTimeoutMs } : {})
      : null;
    return this._buildAnomalyReport(task, who, now, { processCheck, worktree, session });
  }

  async _captureBatchProcessSnapshot(timeoutMs) {
    const inspector = this.tracker?.inspector;
    if (!inspector) {
      return { verifiable: false, processes: [], error: "inspector_unavailable" };
    }
    try {
      if (typeof inspector.snapshotAsync === "function") {
        const snap = await inspector.snapshotAsync(timeoutMs ? { timeoutMs } : {});
        return snap && typeof snap === "object"
          ? snap
          : { verifiable: false, processes: [], error: "empty_snapshot" };
      }
      if (typeof inspector.snapshot === "function") {
        const snap = inspector.snapshot();
        return snap && typeof snap === "object"
          ? snap
          : { verifiable: false, processes: [], error: "empty_snapshot" };
      }
      return { verifiable: false, processes: [], error: "snapshot_unsupported" };
    } catch (err) {
      return { verifiable: false, processes: [], error: err?.message ?? "os_inspection_failed" };
    }
  }

  _queryRecoverCandidates({ includeAll = false, limit = DEFAULT_RECOVER_LIMIT, cursor = null }) {
    const decoded = decodeRecoverCursor(cursor, includeAll);
    const effectiveLimit = Number.isSafeInteger(limit)
      ? Math.max(1, Math.min(limit, MAX_RECOVER_LIMIT))
      : DEFAULT_RECOVER_LIMIT;

    const baseWhere = includeAll
      ? "1=1"
      : "json_extract(body, '$.state') NOT IN ('done', 'cancelled', 'open')";

    const totalCandidates = this.board.db
      .prepare(`SELECT COUNT(*) AS count FROM tasks WHERE ${baseWhere}`)
      .get().count;

    // Task IDs do not change on progress/heartbeat. Paging by updated time
    // would skip an unvisited row if another session renewed its lease.
    // A live board is not a frozen snapshot: newly eligible tasks can appear
    // between pages and should be found by a fresh scan.
    const whereClause = decoded ? `${baseWhere} AND id < ?` : baseWhere;
    const sql = `SELECT id, body FROM tasks WHERE ${whereClause}
      ORDER BY id DESC LIMIT ?`;
    const params = decoded ? [decoded.id, effectiveLimit + 1] : [effectiveLimit + 1];

    const rows = this.board.db.prepare(sql).all(...params);
    const hasMore = rows.length > effectiveLimit;
    const pageRows = hasMore ? rows.slice(0, effectiveLimit) : rows;
    const last = pageRows[pageRows.length - 1] ?? null;
    const nextCursor = hasMore && last
      ? encodeRecoverCursor({ id: last.id, includeAll })
      : null;

    return {
      pageRows,
      totalCandidates,
      hasMore,
      nextCursor,
      limit: effectiveLimit,
    };
  }

  recover(authOrClientId, args = {}) {
    const who = actorFromAuth(authOrClientId);
    const now = this.board.clock();
    if (args?.id) {
      const task = this.board.get(args.id);
      return {
        you: who,
        checkedAt: new Date(now).toISOString(),
        ...this._inspectAnomalies(task, who, now, { session: sessionFromAuth(authOrClientId) })
      };
    }
    return this.recoverAsync(authOrClientId, args);
  }

  async recoverAsync(authOrClientId, args = {}) {
    const who = actorFromAuth(authOrClientId);
    const now = this.board.clock();
    const scanTimeoutMs = Number.isFinite(args?.scanTimeoutMs) && args.scanTimeoutMs > 0
      ? Math.floor(args.scanTimeoutMs)
      : undefined;

    if (args?.id) {
      const task = this.board.get(args.id);
      const sharedSnapshot = await this._captureBatchProcessSnapshot(scanTimeoutMs);
      const report = await this._inspectAnomaliesAsync(task, who, now, { sharedSnapshot, scanTimeoutMs, session: sessionFromAuth(authOrClientId) });
      return {
        you: who,
        checkedAt: new Date(now).toISOString(),
        snapshot: {
          verifiable: Boolean(sharedSnapshot?.verifiable),
          processCount: Array.isArray(sharedSnapshot?.processes) ? sharedSnapshot.processes.length : 0,
          ...(sharedSnapshot?.error ? { error: String(sharedSnapshot.error).slice(0, 160) } : {}),
        },
        ...report
      };
    }

    const includeAll = args?.includeAll === true;
    const concurrency = Number.isSafeInteger(args?.concurrency)
      ? Math.max(1, Math.min(args.concurrency, MAX_RECOVER_CONCURRENCY))
      : DEFAULT_RECOVER_CONCURRENCY;

    const { pageRows, totalCandidates, hasMore, nextCursor, limit } = this._queryRecoverCandidates({
      includeAll,
      limit: args?.limit,
      cursor: args?.cursor,
    });

    // Capture a single OS process snapshot shared across the entire batch.
    const sharedSnapshot = pageRows.length > 0
      ? await this._captureBatchProcessSnapshot(scanTimeoutMs)
      : { verifiable: true, processes: [] };

    const tasks = pageRows.map((r) => JSON.parse(r.body));
    const reports = await mapWithConcurrency(
      tasks,
      concurrency,
      (task) => this._inspectAnomaliesAsync(task, who, now, { sharedSnapshot, scanTimeoutMs, session: sessionFromAuth(authOrClientId) }),
    );

    const anomalies = includeAll ? reports : reports.filter((r) => r.anomalies.length > 0);
    const unverifiedCount = reports.filter(
      (r) => !r.processCheck?.verified || r.worktree?.status === "unverified",
    ).length;

    return {
      you: who,
      checkedAt: new Date(now).toISOString(),
      includeAll,
      limit,
      concurrency,
      scannedCount: pageRows.length,
      totalCandidates,
      hasMore,
      nextCursor,
      unverifiedCount,
      snapshot: {
        verifiable: Boolean(sharedSnapshot?.verifiable),
        processCount: Array.isArray(sharedSnapshot?.processes) ? sharedSnapshot.processes.length : 0,
        ...(sharedSnapshot?.error ? { error: String(sharedSnapshot.error).slice(0, 160) } : {}),
      },
      anomalies,
    };
  }

  async takeover(authOrClientId, args) {
    const who = actorFromAuth(authOrClientId);
    const session = sessionFromAuth(authOrClientId);
    const before = this.board.get(args.id);
    if (this.pendingDispatches.has(args.id)) throw Error("Takeover blocked: local dispatch still pending");
    if (!before.directory) throw Error("Takeover blocked: task worktree is missing; manual owner recovery required");
    const worktree = await inspectWorktreeAsync(before.directory);
    if (worktree.status !== "collected" || !worktree.head || worktree.branch !== before.branch) {
      throw Error("Takeover blocked: task worktree cannot be verified; manual owner recovery required");
    }
    const next = await this.board.takeover(who, { id: args.id, rev: args.rev }, session);
    if (next.approvalRequired) return next;
    // Clear any stale fallback queue entry from the prior assignee after stop is verified
    try {
      this.board.db.prepare("DELETE FROM fallback_queue WHERE task=? AND owner!=?").run(next.id, who);
    } catch { /* fallback_queue may not have an entry */ }
    const recovery = this.checkpoints.recover({
      who,
      task: next,
      taskId: next.id,
      ...(next.directory ? { directory: next.directory } : {}),
      requireOwner: false
    });
    return {
      ...next,
      leaseState: leaseState(next, this.board.clock()),
      recovery
    };
  }

  async queue(authOrClientId, args = {}) {
    const auth = normalizeAuth(authOrClientId);
    const who = actorFromAuth(auth);
    const action = args.action ?? (args.id ? "status" : "list");

    if (action === "list") {
      const limit = args.limit ?? 25;
      const now = this.board.clock();
      const ready = this.fallback.ready(auth, limit);
      const rows = this.board.db.prepare(
        `SELECT q.task, q.state, q.due, q.body,
                json_extract(t.body,'$.state') AS taskState,
                json_extract(t.body,'$.owner') AS taskOwner,
                json_extract(t.body,'$.lease') AS lease
         FROM fallback_queue q LEFT JOIN tasks t ON t.id=q.task
         WHERE q.owner=? ORDER BY COALESCE(q.due, 9223372036854775807), q.task LIMIT ?`
      ).all(who, limit);
      const entries = rows.map(row => {
        const body = JSON.parse(row.body);
        const lease = row.lease ? JSON.parse(row.lease) : null;
        const ls = row.taskState === null ? "unknown"
          : leaseState({ owner: row.taskOwner, state: row.taskState, lease }, now);
        // Accurate status: an expired/interrupted/unknown-lease waiting
        // entry is visible here but never actionable or "ready".
        let blockedReason = null;
        if (row.taskState === null) blockedReason = "task_missing";
        else if (row.taskOwner !== who) blockedReason = "owner_changed";
        else if (row.taskState === "interrupted") blockedReason = "task_interrupted";
        else if (ls === "expired") blockedReason = "lease_expired";
        else if (ls !== "active") blockedReason = "lease_" + (ls ?? "none");
        else if (row.state === "waiting" && row.due !== null && row.due > now)
          blockedReason = "not_due";
        else if (row.state !== "waiting") blockedReason = "queue_" + row.state;
        return {
          id: row.task,
          state: row.state,
          taskState: row.taskState ?? null,
          leaseState: ls,
          actionable: blockedReason === null,
          blockedReason,
          retryAt: row.due ?? null,
          kind: typeof body.kind === "string" ? redactSecrets(body.kind) : (body.kind ?? null),
          reason: typeof body.reason === "string" ? redactSecrets(body.reason) : (body.reason ?? null),
          attempt: body.attempt ?? 0,
          model: body.model ?? null,
          effort: body.effort ?? null
        };
      });
      const summary = {
        returned: entries.length,
        actionable: entries.filter(e => e.actionable).length,
        expiredLease: entries.filter(e => e.leaseState === "expired").length,
        interrupted: entries.filter(e => e.taskState === "interrupted").length,
        unknownLease: entries.filter(e =>
          ["unknown", "legacy"].includes(e.leaseState)).length,
      };
      const activeCount = this.board.db.prepare(
        `SELECT count(*) AS count FROM fallback_queue q
         JOIN tasks t ON t.id = q.task
         WHERE q.state IN ('running', 'blocked')
           AND json_extract(t.body, '$.owner') = q.owner
           AND json_extract(t.body, '$.state') NOT IN ('done', 'cancelled', 'open')`
      ).get().count;
      return {
        you: who,
        ready,
        entries,
        summary,
        activeCount,
        capacity: 3
      };
    }

    if (!args.id || !Number.isSafeInteger(args.rev) || args.rev < 1) {
      throw Error("Task id and current rev are required for queue action: " + action);
    }

    if (action === "status") {
      const current = this.fallback.status(auth, { id: args.id, rev: args.rev });
      return this._fallbackGuidance(this.board.get(args.id), current);
    }
    if (action === "cancel") {
      this._queueTask(who, args, auth.session);
      return this.fallback.cancel(auth, { id: args.id, rev: args.rev });
    }
    if (action === "reconcile") {
      const task = this._queueTask(who, args, auth.session, { allowInterrupted: true });
      this.board.assertNoInflight(task, "fallback reconciliation");
      if (this.pendingDispatches.has(args.id) || this.board.jobs.has(args.id) || this.tracker.isAlive(args.id)) {
        throw Error("Cannot reconcile while local execution is still running");
      }
      let recoverInterrupted = null;
      if (task.state === "interrupted") {
        const record = this.board.executionStore.get(task.id, task.lease.generation);
        if (record?.owner !== who || record.executorType !== "codex") throw Error("Interrupted execution identity not verified");
        const proof = verifyProcessRecordStopped(record, this.tracker.inspector);
        if (!proof.executorStopped || !proof.processTreeStopped) throw Error("Interrupted executor stop not verified");
        if (!task.directory) throw Error("Interrupted worktree missing; manual recovery required");
        this.board.checkout(task); // verify the existing worktree before changing queue/task state
        recoverInterrupted = current => {
          if (leaseState(current, this.board.clock()) !== "active") throw Error("Lease inactive; verify before recovery");
          const recovered = this.board.save(current,who,"reconcile-interrupted",{state:"claimed"},
            "Previous execution verified stopped; worktree reviewed for fallback reconciliation.",null,true);
          return {rev: recovered.rev};
        };
      }
      return this.fallback.reconcile(auth, {
        id: args.id,
        rev: args.rev,
        executionStopped: args.executionStopped === true,
        worktreeReviewed: args.worktreeReviewed === true,
        ...(args.nextAction !== undefined ? { nextAction: args.nextAction } : {})
      }, recoverInterrupted);
    }
    if (action === "poll") {
      this._queueTask(who, args, auth.session);
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!prompt) {
        const current = this.fallback.status(auth, { id: args.id, rev: args.rev });
        return {
          dispatched: false,
          promptRequired: true,
          reason: "prompt_required_for_dispatch",
          fallback: this._fallbackGuidance(this.board.get(args.id), current)
        };
      }
      const context = await this._runtimeContext();
      const task = this._queueTask(who, args, auth.session);
      if (context.cli !== "unavailable" && !context.accountKey) {
        const current = this.fallback.status(auth, { id: args.id, rev: args.rev });
        return {
          dispatched: false,
          reason: "cli_account_unverifiable",
          fallback: this._fallbackGuidance(task, { ...current, accountStatus: "unknown" })
        };
      }
      this.board.assertNoInflight(task, "fallback retry");
      const decision = this.fallback.poll(auth, { id: args.id, rev: args.rev }, context);
      if (decision.dispatch) {
        this.pendingDispatches.add(args.id);
        try {
          const routed = await this.board.route(who, {
            id: args.id,
            rev: args.rev,
            complexity: "complex",
            model: decision.dispatch.model,
            effort: decision.dispatch.effort,
            reason: args.reason ?? "Fallback retry dispatch",
            prompt,
            _fallback: { auth, lease: decision.dispatch.lease, fallback: this.fallback }
          }, auth.session);
          return { ...routed, dispatched: true, fallback: decision };
        } catch (err) {
          try {
            const cur = this.board.get(args.id);
            this.fallback.finish(auth, {
              id: args.id,
              rev: cur.rev,
              lease: decision.dispatch.lease,
              outcome: "failure",
              error: new ExecutionFailure("execution_failed", {
                notStarted: cur.rev === args.rev && cur.state !== "running" && !this.board.jobs.has(args.id)
              })
            });
          } catch { /* ignore cleanup error */ }
          throw err;
        } finally {
          this.pendingDispatches.delete(args.id);
        }
      }
      return { dispatched: false, fallback: this._fallbackGuidance(task, decision) };
    }

    throw Error("Invalid queue action");
  }

  async usage(authOrClientId) {
    actorFromAuth(authOrClientId);
    const cli = await this.getCliStatus();
    const { accountKey, usage, quotaReason } = await this._quotaContext(cli);
    // Capture now AFTER the async RPC, not before its observedAt timestamp.
    const now = this.board.clock();
    const quota = quotaStatus(usage, accountKey, now);
    const counts = this.board.db.prepare(`SELECT
      SUM(CASE WHEN q.state='waiting' THEN 1 ELSE 0 END) AS waiting,
      SUM(CASE WHEN q.state='blocked' THEN 1 ELSE 0 END) AS blocked,
      SUM(CASE WHEN q.state='running' THEN 1 ELSE 0 END) AS running
      FROM fallback_queue q
      JOIN tasks t ON t.id = q.task
      WHERE json_extract(t.body, '$.owner') = q.owner
        AND json_extract(t.body, '$.state') NOT IN ('done', 'cancelled', 'open')`).get();
    return {
      status: quota.status,
      accountVerified: Boolean(accountKey),
      quota,
      quotaSource: quota.status === "unknown" ? null : "verified_quota_observation",
      ...(quota.status === "unknown" ? { reason: quotaReason ?? "quota_observation_unavailable",
        nextActions: ["verify_cli_account", "manual_review", "evaluate_direct_mcp_if_allowed"] } : {}),
      ...(quota.status === "exhausted" ? {
        nextActions: ["wait_for_verified_quota", "manual_review", "evaluate_direct_mcp_if_allowed"]
      } : {}),
      cli,
      activeJobs: this.board.jobs.size,
      maxConcurrentJobs: 3,
      queueSummary: {
        waiting: counts?.waiting ?? 0,
        blocked: counts?.blocked ?? 0,
        running: counts?.running ?? 0
      },
      checkedAt: new Date(now).toISOString()
    };
  }

  async route(authOrClientId, args) {
    const auth = normalizeAuth(authOrClientId);
    const who = actorFromAuth(auth);
    const task = this.board.get(args.id);
    if (task.owner !== who || task.rev !== args.rev || !["claimed", "review", "failed", "interrupted", "stopped"].includes(task.state)) {
      throw Error("Claim the task first or refresh its revision");
    }
    requireActor(who);
    requireLeaseSession(task, auth.session);
    requireActive(task, this.board.clock());

    const { direct, model, effort } = routeOptions(task.spec, args);
    if (direct) {
      const existing = this.fallback.status(auth, { id: args.id, rev: args.rev });
      if (["waiting", "running", "blocked"].includes(existing.state)) {
        throw Error("Fallback pending: cancel waiting or reconcile execution before direct MCP");
      }
      // Do not bypass explicit model/effort pins via direct fallback.
      if (!permitsMcpEvaluation({
        execution: "auto", model: "auto", reasoningEffort: "auto", ...task.spec
      })) {
        throw Error("Direct MCP violates task restrictions");
      }
      this.board.assertNoInflight(task, "direct fallback");
      return this.board.route(who, args, auth.session);
    }

    // Complex Codex route goes through restricted Fallback to prevent duplicate execution
    // and handle quota exhaustion / unavailable CLI / unavailable model safely.
    const context = await this._runtimeContext();
    this._queueTask(who, args, auth.session);
    if (context.cli !== "unavailable" && !context.accountKey) {
      return {
        id: task.id,
        rev: task.rev,
        state: task.state,
        dispatched: false,
        fallback: this._fallbackGuidance(task, {
          state: "unknown",
          reason: "cli_account_unverifiable"
        })
      };
    }
    const difficulty = deriveDifficulty(effort, args.difficulty);
    const decision = this.fallback.start(auth, {
      id: args.id,
      rev: args.rev,
      complexity: "complex",
      difficulty,
      model,
      effort
    }, context);

    if (!decision.dispatch) {
      return {
        id: task.id,
        rev: task.rev,
        state: task.state,
        dispatched: false,
        fallback: this._fallbackGuidance(task, decision)
      };
    }

    this.pendingDispatches.add(args.id);
    try {
      const routed = await this.board.route(who, {
        ...args,
        model: decision.dispatch.model,
        effort: decision.dispatch.effort,
        _fallback: { auth, lease: decision.dispatch.lease, fallback: this.fallback }
      }, auth.session);
      return {
        ...routed,
        dispatched: true,
        fallback: decision
      };
    } catch (err) {
      try {
        const cur = this.board.get(args.id);
        this.fallback.finish(auth, {
          id: args.id,
          rev: cur.rev,
          lease: decision.dispatch.lease,
          outcome: "failure",
          error: new ExecutionFailure("execution_failed", {
            notStarted: cur.rev === args.rev && cur.state !== "running" && !this.board.jobs.has(args.id)
          })
        });
      } catch { /* ignore cleanup error */ }
      throw err;
    } finally {
      this.pendingDispatches.delete(args.id);
    }
  }
}

export function attachIntegration(board, options = {}) {
  if (board.integration && Object.keys(options).length === 0) {
    return board.integration;
  }
  const integration = new CollabIntegration(board, options);
  board.integration = integration;
  return integration;
}
