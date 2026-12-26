import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { CheckpointStore, createCheckpointHooks } from "../src/collab/checkpoint.mjs";
import { ProcessTracker, attachIntegration } from "../src/collab/integration.mjs";

const who = actor("r2-10-owner");
const auth = { mode: "oauth", clientId: "r2-10-owner", family: null, session: null };

function setupBoard(t, opts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-r210-"));
  const rootDir = path.join(base, PROJECT);
  const dataDir = path.join(base, "data");
  fs.mkdirSync(rootDir);
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test",
    "commit", "-m", "fixture", "--allow-empty");
  let now = opts.now ?? Date.now();
  const board = new Board({ rootDir, dataDir }, {
    models: async () => [], run: async () => "ok",
    clock: () => now, ...opts.board,
  });
  t.after(() => {
    try { board.close(); } catch {}
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return { board, base, advance: (ms) => { now += ms; }, now: () => now };
}

function insertTask(board, { state = "open", priority = "normal", updated, owner = null, lease = null } = {}) {
  const id = randomUUID();
  const body = {
    id, request: "fixture:" + id, title: "task " + id.slice(0, 8), project: PROJECT,
    rev: 1, owner, state, target: null,
    updated: updated ?? new Date(board.clock()).toISOString(),
    ...(lease ? { lease } : {}),
    spec: {
      description: "", acceptanceCriteria: [], dependencies: [], fileScope: [],
      priority, execution: "auto", model: "auto", reasoningEffort: "auto",
    },
  };
  board.db.prepare("INSERT INTO tasks VALUES (?,?,?,?)")
    .run(id, body.request, 1, JSON.stringify(body));
  return body;
}

test("board cursor pagination is stable across updates, filters state, stays legacy-compatible", (t) => {
  const { board, advance } = setupBoard(t);
  const base = board.clock();
  const ids = [];
  for (let i = 0; i < 60; i++) {
    const task = insertTask(board, {
      state: i % 3 === 0 ? "claimed" : "open",
      priority: i % 10 === 0 ? "urgent" : "normal",
      updated: new Date(base - i * 1000).toISOString(),
      owner: i % 3 === 0 ? who : null,
      lease: i % 3 === 0
        ? { generation: randomUUID(), heartbeatAt: base, expiresAt: base + 600_000 }
        : null,
    });
    ids.push(task.id);
  }

  // Legacy shape: 25-page default plus additive pagination fields.
  const legacy = board.list(who);
  assert.equal(legacy.you, who);
  assert.equal(legacy.tasks.length, 25);
  assert.equal(legacy.total, 60);
  assert.equal(legacy.hasMore, true);
  assert.equal(legacy.nextOffset, 25);
  assert.ok(legacy.nextCursor);
  assert.equal(board.list(who, 50).tasks.length, 10);
  assert.equal(board.list(who, 50).hasMore, false);
  assert.equal(board.list(who, 50).nextOffset, null);

  // Cursor scan: mutate ordering/state and add a task between pages.
  const started = performance.now();
  const seen = [];
  let page = board.list(who, { limit: 25 });
  seen.push(...page.tasks.map((x) => x.id));
  const victim = page.snapshot.total; // 60
  assert.equal(victim, 60);
  const unvisited = ids.find((id) => !seen.includes(id));
  const row = board.db.prepare("SELECT body FROM tasks WHERE id=?").get(unvisited);
  const mutated = JSON.parse(row.body);
  mutated.updated = new Date(base + 10_000_000).toISOString(); // would jump to front
  mutated.state = "done";
  board.db.prepare("UPDATE tasks SET body=? WHERE id=?")
    .run(JSON.stringify(mutated), unvisited);
  const fresh = insertTask(board, { updated: new Date(base + 20_000_000).toISOString() });
  while (page.hasMore) {
    page = board.list(who, { limit: 25, cursor: page.nextCursor });
    seen.push(...page.tasks.map((x) => x.id));
  }
  t.diagnostic(`60-task cursor scan: ${(performance.now() - started).toFixed(1)}ms, ${seen.length} rows`);
  assert.equal(seen.length, 60);
  assert.equal(new Set(seen).size, 60, "no duplicates or skips during updates");
  assert.ok(!seen.includes(fresh.id), "new task waits for a fresh scan");
  assert.ok(seen.includes(unvisited), "state-changed task keeps its snapshot slot");
  assert.equal(board.list(who).total, 61);

  // State filters, including open/claimed and active alias.
  const countState = (state) => board.db.prepare(
    "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(body,'$.state')=?").get(state).n;
  assert.equal(board.list(who, { state: "open", limit: 100 }).total, countState("open"));
  const claimed = board.list(who, { state: "claimed", limit: 100 });
  assert.equal(claimed.total, countState("claimed"));
  assert.ok(claimed.total >= 19 && claimed.tasks.every((x) => x.state === "claimed"));
  assert.equal(board.list(who, { state: "active", limit: 100 }).total, claimed.total);
  assert.throws(() => board.list(who, { state: "bogus" }), /Invalid board state/);
  assert.throws(() => board.list(who, { limit: 101 }), /Invalid board page limit/);
  assert.throws(() => board.list(who, { cursor: "not-a-cursor" }), /Invalid board cursor/);

  // Cursor/filter mismatch and expiry fail explicitly, never drift.
  const openPage = board.list(who, { state: "open", limit: 5 });
  assert.throws(
    () => board.list(who, { state: "claimed", cursor: openPage.nextCursor }),
    /does not match state/);
  advance(11 * 60_000);
  assert.throws(
    () => board.list(who, { state: "open", cursor: openPage.nextCursor }),
    /cursor expired/);

  // WebUI query() contract unchanged.
  const queried = board.query({ state: "open", offset: 0, limit: 10 });
  assert.equal(queried.tasks.length, 10);
  assert.equal(queried.pagination.total, countState("open"));
  assert.equal(queried.pagination.hasMore, true);
  assert.equal(queried.pagination.nextOffset, 10);
});

test("checkpoint latestValid/recover scan incrementally and report unknown explicitly", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = new CheckpointStore({ db });
  const taskId = randomUUID();
  const task = { id: taskId, owner: who, state: "claimed", rev: 1, directory: null };
  const note = "x".repeat(1500);
  for (let i = 0; i < 300; i++) {
    store.save({
      who, task, taskId, source: "mcp", trigger: "manual",
      progress: { summary: "step " + i }, completed: ["step-" + i],
      remaining: ["later"], note,
    });
  }
  // Two corrupted newer rows must be skipped without scanning history.
  for (const seq of [301, 302]) {
    db.prepare(`INSERT INTO checkpoints
      (task, seq, id, created_at, actor, source, trigger, valid, redactions, body)
      VALUES (?, ?, ?, ?, ?, 'mcp', 'manual', 1, 0, 'not json')`)
      .run(taskId, seq, randomUUID(), new Date().toISOString(), who);
  }
  const latest = store.latestValid(taskId);
  assert.equal(latest.checkpoint.seq, 300);
  assert.equal(latest.skippedInvalid, 2);
  assert.equal(latest.totalRecords, 302);
  assert.equal(latest.scannedRecords, 3, "only invalid rows + latest valid body loaded");

  const totalBytes = db.prepare(
    "SELECT SUM(LENGTH(body)) AS n FROM checkpoints WHERE task=?").get(taskId).n;
  const started = performance.now();
  const recovery = store.recover({ who, task, taskId });
  const elapsed = performance.now() - started;
  t.diagnostic(
    `recover 302 checkpoints: ${elapsed.toFixed(1)}ms, completed scan ` +
    `${recovery.scan.completedScannedBytes}B of ${totalBytes}B stored`);
  assert.equal(recovery.completedSteps.length, 300);
  assert.equal(recovery.scan.latestScannedRecords, 3);
  assert.equal(recovery.scan.completedScannedRecords, 300);
  assert.ok(recovery.scan.completedScannedBytes < totalBytes / 10,
    "completed extraction does not load full bodies");
  assert.equal(recovery.unknownCount, 0);
  assert.equal(recovery.summary.totalRecords, 302);

  // Unknown/unverified files are counted and named in guidance.
  const task2Id = randomUUID();
  const task2 = { id: task2Id, owner: who, state: "claimed", rev: 1, directory: null };
  store.save({
    who, task: task2, taskId: task2Id, source: "mcp", trigger: "manual",
    progress: { summary: "unknown fixture" }, completed: [], remaining: [],
    modifiedFiles: ["a.txt"],
  });
  const unknownRecovery = store.recover({ who, task: task2, taskId: task2Id });
  assert.equal(unknownRecovery.unknownCount, 1);
  assert.deepEqual(unknownRecovery.worktreeDiff.unknown, ["a.txt"]);
  assert.equal(unknownRecovery.summary.unknownCount, 1);
  assert.match(unknownRecovery.resumeGuidance, /1 file\(s\) are unknown\/unverified/);
  assert.match(unknownRecovery.resumeGuidance, /a\.txt/);
});

test("automatic checkpoint dedup and cap survive a restart (new hooks instance)", () => {
  const db = new DatabaseSync(":memory:");
  const store = new CheckpointStore({ db });
  const taskId = randomUUID();
  const task = { id: taskId, owner: who, state: "running", rev: 1 };
  let now = Date.now();
  const clock = () => now;
  const hooks1 = createCheckpointHooks(store,
    { clock, throttleMs: 1000, maxAutoPerTask: 1, throwOnError: true });
  const first = hooks1.onCodexPeriodic({ who, task, lastEventType: "item.completed" });
  assert.equal(first.ok, true);
  assert.ok(first.checkpoint.payload.autoFingerprint);

  // Simulated restart: brand-new hooks, clock beyond the throttle window.
  now += 60_000;
  const hooks2 = createCheckpointHooks(store, { clock, throttleMs: 1000, maxAutoPerTask: 1 });
  const again = hooks2.onCodexPeriodic({ who, task, lastEventType: "item.completed" });
  assert.equal(again.skipped, true);
  assert.ok(["deduplicated", "limit_reached"].includes(again.reason));
  const different = hooks2.onCodexPeriodic({ who, task, lastEventType: "turn.completed" });
  assert.equal(different.skipped, true);
  assert.equal(different.reason, "limit_reached", "auto count rebuilt from persisted rows");
  assert.equal(store.latestValid(taskId).totalRecords, 1);
  db.close();
});

test("queue ready/entries expose expired, interrupted and unknown lease states accurately", async (t) => {
  const { board, now } = setupBoard(t);
  const integration = attachIntegration(board);
  const base = now();
  const mk = (state, lease) => insertTask(board, { state, owner: who, lease });
  const active = mk("claimed",
    { generation: randomUUID(), heartbeatAt: base, expiresAt: base + 600_000 });
  const expired = mk("claimed",
    { generation: randomUUID(), heartbeatAt: base - 700_000, expiresAt: base - 1000 });
  const interrupted = mk("interrupted",
    { generation: randomUUID(), heartbeatAt: base, expiresAt: base + 600_000 });
  const unknown = mk("claimed",
    { generation: randomUUID(), heartbeatAt: base + 600_000, expiresAt: base + 900_000 });
  const insertQueue = board.db.prepare(
    "INSERT INTO fallback_queue VALUES (?, ?, 'waiting', ?, ?)");
  for (const task of [active, expired, interrupted, unknown]) {
    insertQueue.run(task.id, who, base - 1000,
      JSON.stringify({ owner: who, state: "waiting", attempt: 1, retryAt: base - 1000 }));
  }
  const listed = await integration.queue(auth, { action: "list", limit: 25 });
  const byId = new Map(listed.entries.map((e) => [e.id, e]));
  assert.equal(byId.get(active.id).actionable, true);
  assert.equal(byId.get(active.id).leaseState, "active");
  assert.equal(byId.get(expired.id).leaseState, "expired");
  assert.equal(byId.get(expired.id).blockedReason, "lease_expired");
  assert.equal(byId.get(interrupted.id).taskState, "interrupted");
  assert.equal(byId.get(interrupted.id).blockedReason, "task_interrupted");
  assert.equal(byId.get(unknown.id).leaseState, "unknown");
  assert.equal(byId.get(unknown.id).actionable, false);
  assert.deepEqual(listed.summary,
    { returned: 4, actionable: 1, expiredLease: 1, interrupted: 1, unknownLease: 1 });
  const readyIds = listed.ready.map((r) => r.id);
  assert.ok(readyIds.includes(active.id));
  assert.ok(!readyIds.includes(expired.id), "expired lease is never ready");
  assert.ok(!readyIds.includes(interrupted.id), "interrupted task is never ready");
  const unknownReady = listed.ready.find((r) => r.id === unknown.id);
  assert.equal(unknownReady.actionable, false);
  assert.equal(unknownReady.leaseState, "unknown");
});

test("retention prunes only proven-terminal old records and preserves latest valid/active/unproven", (t) => {
  const { board, now } = setupBoard(t);
  attachIntegration(board); // creates fallback_queue + checkpoints tables
  const base = now();
  const old = base - 40 * 24 * 60 * 60 * 1000;
  const oldIso = new Date(old).toISOString();
  const done = insertTask(board, { state: "done", owner: who });
  const claimed = insertTask(board, {
    state: "claimed", owner: who,
    lease: { generation: randomUUID(), heartbeatAt: base, expiresAt: base + 600_000 },
  });

  // Checkpoints: seq1 valid (old), seq2-4 invalid (old), seq5 invalid (recent).
  // keep=2 must preserve seq4/5 and latest valid seq1; seq2/3 are pruned.
  const cp = board.db.prepare(`INSERT INTO checkpoints
    (task, seq, id, created_at, actor, source, trigger, valid, redactions, body)
    VALUES (?, ?, ?, ?, ?, 'mcp', 'manual', ?, 0, ?)`);
  const validBody = JSON.stringify({
    schemaVersion: 1, progress: {}, completed: [], remaining: [],
    modifiedFiles: { all: [] }, testResults: {}, missingFields: [],
  });
  cp.run(done.id, 1, randomUUID(), oldIso, who, 1, validBody);
  for (const seq of [2, 3, 4]) cp.run(done.id, seq, randomUUID(), oldIso, who, 0, "{}");
  cp.run(done.id, 5, randomUUID(), new Date(base).toISOString(), who, 0, "{}");
  cp.run(claimed.id, 1, randomUUID(), oldIso, who, 1, validBody); // active: never pruned

  const ev = board.db.prepare("INSERT INTO events VALUES (?, ?, ?, 'progress', '', ?)");
  for (let rev = 1; rev <= 5; rev++) ev.run(done.id, rev, who, oldIso);

  const inflight = board.db.prepare(`INSERT INTO inflight_operations
    (id, task, owner, generation, kind, instance_id, state, created_at, updated_at, finished_at)
    VALUES (?, ?, ?, ?, 'shell', 'fixture', ?, ?, ?, ?)`);
  inflight.run(randomUUID(), done.id, who, randomUUID(), "finished", old, old, old);
  inflight.run(randomUUID(), claimed.id, who, randomUUID(), "active", old, old, null);
  inflight.run(randomUUID(), done.id, who, randomUUID(), "abandoned", old, old, old);

  const exec = board.db.prepare(`INSERT INTO lease_executions
    (task, generation, owner, executor_type, pid, spawned_at, exited_at, not_started, updated_at)
    VALUES (?, ?, ?, 'codex', ?, ?, ?, ?, ?)`);
  exec.run(done.id, randomUUID(), who, 123, old, old, 0, old); // proven exited: prune
  exec.run(done.id, randomUUID(), who, 124, old, null, 0, old); // unproven: keep
  exec.run(claimed.id, randomUUID(), who, 125, old, old, 0, old); // active task: keep

  board.db.prepare(`INSERT INTO takeover_requests
    (task, target_actor, target_session, rev, generation, nonce_hash, expires_at, created_at)
    VALUES (?, ?, ?, 1, ?, 'x', ?, ?)`)
    .run(done.id, who, who, randomUUID(), old, old);
  board.db.prepare("INSERT INTO fallback_queue VALUES (?, ?, 'stopped', NULL, '{}')")
    .run(done.id, who);
  board.db.prepare("INSERT INTO fallback_queue VALUES (?, ?, 'waiting', ?, '{}')")
    .run(claimed.id, who, base);

  const options = {
    now: base, retentionMs: 30 * 24 * 60 * 60 * 1000,
    keepCheckpointsPerTerminalTask: 2, keepEventsPerTerminalTask: 2,
  };
  const dry = board.pruneRetention({ ...options, dryRun: true });
  assert.equal(dry.deleted.checkpoints, 0);
  assert.equal(dry.candidates.checkpoints, 2);
  assert.equal(dry.candidates.events, 3);
  assert.equal(dry.candidates.inflight_operations, 1);
  assert.equal(dry.candidates.lease_executions, 1);

  const pruned = board.pruneRetention(options);
  assert.equal(pruned.deleted.checkpoints, 2);
  assert.equal(pruned.deleted.events, 3);
  assert.equal(pruned.deleted.inflight_operations, 1);
  assert.equal(pruned.deleted.lease_executions, 1);
  assert.equal(pruned.deleted.takeover_requests, 1);
  assert.equal(pruned.deleted.fallback_queue, 1);
  t.diagnostic(`retention prune deleted ${pruned.totalDeleted} rows: ${JSON.stringify(pruned.deleted)}`);

  const cpSeqs = board.db.prepare(
    "SELECT seq FROM checkpoints WHERE task=? ORDER BY seq").all(done.id).map((r) => r.seq);
  assert.deepEqual(cpSeqs, [1, 4, 5], "latest valid + newest keep preserved");
  assert.equal(board.db.prepare(
    "SELECT COUNT(*) AS n FROM checkpoints WHERE task=?").get(claimed.id).n, 1);
  assert.equal(board.db.prepare(
    "SELECT COUNT(*) AS n FROM inflight_operations WHERE state='active'").get().n, 1);
  assert.equal(board.db.prepare(
    "SELECT COUNT(*) AS n FROM inflight_operations WHERE state='abandoned'").get().n, 1,
    "unproven inflight state is kept");
  assert.equal(board.db.prepare(
    "SELECT COUNT(*) AS n FROM lease_executions").get().n, 2);
  assert.ok(board.get(done.id), "tasks themselves are never pruned");
  // Idempotent second run and disabled policy.
  assert.equal(board.pruneRetention(options).totalDeleted, 0);
  assert.equal(board.pruneRetention({ now: base, retentionMs: 0 }).disabled, true);
});

test("ProcessTracker retention deletes exited entries but never active/unproven ones", () => {
  let now = 1_000_000;
  const tracker = new ProcessTracker({
    store: { get: () => null, recordSpawn() {}, recordExit() {}, recordChildren() {} },
    inspector: { snapshot: () => ({ verifiable: true, processes: [] }) },
    clock: () => now, exitedRetentionMs: 1000, maxTracked: 2,
  });
  tracker.track("a", "g1", { pid: 111 }, who);
  tracker.track("b", "g2", { pid: 222 }, who);
  tracker.markExited("a", 111, { generation: "g1" });
  assert.equal(tracker.pruneExited(now), 0, "delayed deletion window");
  now += 1000;
  assert.equal(tracker.pruneExited(now), 1);
  assert.ok(!tracker.active.has("a"));
  assert.ok(tracker.active.has("b"), "active entry kept");

  // Cap eviction removes exited first; active entries survive over cap.
  tracker.track("c", "g3", { pid: 333 }, who);
  tracker.markExited("c", 333, { generation: "g3" });
  tracker.track("d", "g4", { pid: 444 }, who);
  assert.ok(tracker.active.has("b") && tracker.active.has("d"));

  // Without a persisted store, an exited pid entry is unproven: kept.
  const bare = new ProcessTracker({
    inspector: { snapshot: () => ({ verifiable: true, processes: [] }) },
    clock: () => now, exitedRetentionMs: 0, maxTracked: 1,
  });
  bare.track("x", "g", { pid: 999 }, who);
  bare.markExited("x", 999, { generation: "g" });
  now += 10_000;
  assert.equal(bare.pruneExited(now), 0);
  assert.ok(bare.active.has("x"));
});
