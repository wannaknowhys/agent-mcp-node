import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";
import { ExecutionFailure } from "../src/collab/fallback-errors.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";
import { createHttpServer } from "../src/http/server.mjs";

const fakeModels = [{ id: "codex-mini", efforts: ["medium", "high"], tier: "efficient" }];
const authA = { mode: "oauth", clientId: "client-alpha" };
const authB = { mode: "oauth", clientId: "client-beta" };
const authC = { mode: "oauth", clientId: "client-gamma" };
const whoA = actor(authA.clientId);
const whoB = actor(authB.clientId);
const whoC = actor(authC.clientId);

function setup(t, boardOpts = {}, integrationOpts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-int-"));
  const rootDir = path.join(base, PROJECT);
  const dataDir = path.join(base, "data");
  fs.mkdirSync(rootDir);
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-m", "fixture", "--allow-empty");
  const config = { rootDir, dataDir };
  const board = new Board(config, {
    models: async () => fakeModels,
    run: async () => "completed review",
    ...boardOpts
  });
  const integration = attachIntegration(board, {
    getCliStatus: async () => "available",
    getAccountKey: async () => "acct-test-1",
    getUsage: async () => null,
    ...integrationOpts
  });
  t.after(() => {
    board.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return { board, integration, config, base };
}

test("end-to-end HTTP /mcp discovers all 13 collab tools, enforces OAuth ownership & params, and preserves worktree", async t => {
  const { base, board, config: repo } = setup(t);
  board.close();
  const { config, authStore } = fixture(repo.rootDir, base);
  let quotaCalls = 0;
  const server = createHttpServer({
    config: { ...config, rootDir: repo.rootDir, collaboration: true },
    authStore,
    audit: { log() {} },
    collaborationOptions: {
      getCliStatus: async () => "available",
      getQuotaObservation: async () => {
        quotaCalls += 1;
        return { accountKey: undefined, usage: null, reason: "quota_observation_unavailable" };
      },
    },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  try {
    const tokenX = (await tokens(url)).access_token;
    const tokenY = (await tokens(url)).access_token;

    const listRes = await fetch(url + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer " + tokenX
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    const listJson = await listRes.json();
    assert.ok(listJson.result, JSON.stringify(listJson.error));
    const names = new Set(listJson.result.tools.map(tool => tool.name));
    for (const expected of [
      "collab_board", "collab_create", "collab_status", "collab_update", "collab_models", "collab_route",
      "collab_checkpoint", "collab_resume", "collab_heartbeat", "collab_recover", "collab_takeover",
      "collab_queue", "collab_usage"
    ]) {
      assert.ok(names.has(expected), `missing tool: ${expected}`);
    }

    async function callRaw(token, name, args = {}) {
      const res = await fetch(url + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + token
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })
      });
      return res.json();
    }

    async function callOk(token, name, args = {}) {
      const json = await callRaw(token, name, args);
      assert.ok(json.result && !json.result.isError, `${name} failed: ${JSON.stringify(json)}`);
      return JSON.parse(json.result.content[0].text);
    }

    // Create & claim via legacy tools
    const created = await callOk(tokenX, "collab_create", {
      project: PROJECT,
      title: "E2E 7-tool check",
      requestId: "e2e-req-1",
      description: "Verify all 7 new tools over stateless OAuth HTTP"
    });
    const claimed = await callOk(tokenX, "collab_update", {
      id: created.id,
      rev: created.rev,
      action: "claim"
    });

    // Write uncommitted code in worktree
    const dirtyFile = path.join(claimed.directory, "wip.txt");
    fs.writeFileSync(dirtyFile, "uncommitted-work-do-not-touch");
    const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: claimed.directory, encoding: "utf8" }).trim();

    // 1. collab_checkpoint (owner succeeds, redacts secrets, does not touch worktree)
    const cp = await callOk(tokenX, "collab_checkpoint", {
      id: claimed.id,
      rev: claimed.rev,
      summary: "Implemented step 1 with Bearer super-secret-token-12345",
      completed: ["step-1"],
      remaining: ["step-2"]
    });
    assert.equal(cp.seq, 1);
    assert.ok(cp.redactions >= 1);
    assert.equal(fs.readFileSync(dirtyFile, "utf8"), "uncommitted-work-do-not-touch");
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: claimed.directory, encoding: "utf8" }).trim(), headBefore);

    // Cross-OAuth ownership check: tokenY cannot save checkpoint or heartbeat
    const wrongCp = await callRaw(tokenY, "collab_checkpoint", { id: claimed.id, summary: "hijack" });
    assert.ok(wrongCp.error || wrongCp.result?.isError);
    const wrongHb = await callRaw(tokenY, "collab_heartbeat", { id: claimed.id, rev: claimed.rev });
    assert.ok(wrongHb.error || wrongHb.result?.isError);

    // Invalid params rejected
    const badUuid = await callRaw(tokenX, "collab_heartbeat", { id: "not-a-uuid", rev: 1 });
    assert.ok(badUuid.error || badUuid.result?.isError);
    const badRev = await callRaw(tokenX, "collab_heartbeat", { id: claimed.id, rev: -1 });
    assert.ok(badRev.error || badRev.result?.isError);

    // 2. collab_heartbeat (owner renews lease & advances rev)
    const hb = await callOk(tokenX, "collab_heartbeat", { id: claimed.id, rev: claimed.rev, activity: "writing tests" });
    assert.equal(hb.rev, claimed.rev + 1);
    assert.equal(hb.leaseState, "active");

    // 3. collab_resume (recovers redacted checkpoint + live worktree without modifying code)
    const resumed = await callOk(tokenX, "collab_resume", { id: claimed.id });
    assert.equal(resumed.status, "recovered");
    assert.ok(resumed.completedSteps.includes("step-1"));
    assert.ok(!JSON.stringify(resumed).includes("super-secret-token-12345"));
    assert.equal(resumed.worktree.status, "collected");
    assert.ok(resumed.worktree.all.includes("wip.txt"));
    assert.equal(fs.readFileSync(dirtyFile, "utf8"), "uncommitted-work-do-not-touch");

    // 4. collab_recover (inspects dirty worktree & active state)
    const rec = await callOk(tokenY, "collab_recover", { id: claimed.id });
    assert.ok(rec.anomalies.includes("worktree_dirty"));
    assert.equal(rec.task.leaseState, "active");

    // 5. collab_takeover (rejected while lease is active)
    const earlyTakeover = await callRaw(tokenY, "collab_takeover", { id: claimed.id, rev: hb.rev });
    assert.ok(earlyTakeover.error || earlyTakeover.result?.isError);

    // 6. collab_queue (list works cleanly for both identities)
    const q = await callOk(tokenX, "collab_queue", { action: "list" });
    assert.equal(q.capacity, 3);
    assert.deepEqual(q.entries, []);

    // 7. collab_usage (deterministic injected observation: unknown, and the
    // HTTP path must not spawn a real Codex app-server / read the account)
    const usage = await callOk(tokenX, "collab_usage");
    assert.equal(usage.status, "unknown");
    assert.equal(usage.accountVerified, false);
    assert.equal(usage.reason, "quota_observation_unavailable");
    assert.equal(quotaCalls, 1);
    assert.equal(usage.maxConcurrentJobs, 3);
  } finally {
    await new Promise(resolve => server.close(resolve));
    authStore.close();
  }
});

test("auto-checkpointing covers Web AI updates, Codex CLI events/activity heartbeat, and restart interruption", async t => {
  let now = 10_000;
  let capturedHooks = null;
  let resolveRun = null;

  const { board, integration, config } = setup(t, {
    clock: () => now,
    leaseMs: 1000,
    run: (_task, _signal, hooks) => {
      capturedHooks = hooks;
      return new Promise(resolve => { resolveRun = resolve; });
    }
  });

  // Web AI path: progress + handoff auto-save checkpoints without touching uncommitted files
  const t1 = board.create(whoA, { project: PROJECT, title: "Web AI path", requestId: "web-1" });
  const c1 = board.update(whoA, { id: t1.id, rev: t1.rev, action: "claim" });
  const wip1 = path.join(c1.directory, "draft.js");
  fs.writeFileSync(wip1, "export const v = 1;\n");

  const p1 = board.update(whoA, { id: c1.id, rev: c1.rev, action: "progress", note: "Completed: schema; Remaining: tests" });
  const h1 = board.update(whoA, { id: p1.id, rev: p1.rev, action: "handoff", note: "Handing off to B", target: whoB });
  const cpList1 = integration.checkpoints.list({ who: whoB, task: h1 });
  assert.equal(cpList1.total, 2);
  assert.equal(fs.readFileSync(wip1, "utf8"), "export const v = 1;\n");

  // Codex CLI path: onActivity renews lease, onEvent & finish auto-save checkpoints
  const t2 = board.create(whoA, { project: PROJECT, title: "Codex path", requestId: "codex-1" });
  const c2 = board.update(whoA, { id: t2.id, rev: t2.rev, action: "claim" });
  const wip2 = path.join(c2.directory, "codex-wip.txt");
  fs.writeFileSync(wip2, "codex-uncommitted");

  const r2 = await integration.route(authA, {
    id: c2.id,
    rev: c2.rev,
    complexity: "complex",
    model: "codex-mini",
    effort: "high",
    reason: "Run codex with hooks",
    prompt: "Implement feature"
  });
  assert.equal(r2.dispatched, true);
  assert.equal(r2.state, "running");
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(capturedHooks, "runner hooks should be wired");

  // Genuine Codex activity past minBeatInterval renews lease. R2-01 gates
  // renewal on a locally spawned live child, and the real runner always
  // reports onSpawn before JSONL activity, so the fixture must do the same.
  capturedHooks.onSpawn({ pid: process.pid });
  now += 500;
  capturedHooks.onActivity({ type: "item.completed", at: now });
  const afterBeat = board.get(c2.id);
  assert.equal(afterBeat.rev, r2.rev + 1, "activity should advance rev via heartbeat");
  assert.equal(afterBeat.lease.expiresAt, now + 1000);

  // Codex turn.completed event auto-saves checkpoint
  capturedHooks.onEvent({ type: "turn.completed", usage: { output_tokens: 100 } });
  resolveRun("Completed: parser; Tests: 5/5 passed");
  await new Promise(resolve => setImmediate(resolve));

  const finished2 = board.get(c2.id);
  assert.equal(finished2.state, "review");
  const resumed2 = integration.resume(authA, { id: c2.id });
  assert.equal(resumed2.status, "recovered");
  assert.ok(resumed2.latestCheckpoint.seq >= 2);
  assert.equal(fs.readFileSync(wip2, "utf8"), "codex-uncommitted");

  // Interrupt recovery on restart: running task transitions to interrupted & saves system checkpoint
  const t3 = board.create(whoA, { project: PROJECT, title: "Interrupt path", requestId: "int-1" });
  const c3 = board.update(whoA, { id: t3.id, rev: t3.rev, action: "claim" });
  const wip3 = path.join(c3.directory, "unsaved.txt");
  fs.writeFileSync(wip3, "keep-me-intact");
  await board.route(whoA, {
    id: c3.id,
    rev: c3.rev,
    complexity: "complex",
    model: "codex-mini",
    effort: "high",
    reason: "Will be interrupted by restart",
    prompt: "Start work"
  });
  board.close();

  const reopened = new Board(config, { clock: () => now, leaseMs: 1000 });
  try {
    const reopenedInt = attachIntegration(reopened);
    reopened.recoverStartup();
    const rec3 = reopenedInt.recover(authA, { id: c3.id });
    assert.equal(rec3.task.state, "interrupted");
    assert.ok(rec3.anomalies.includes("interrupted"));
    assert.ok(rec3.latestCheckpoint, "restart interruption should auto-save a system checkpoint");
    assert.equal(rec3.latestCheckpoint.source, "system");
    assert.equal(fs.readFileSync(wip3, "utf8"), "keep-me-intact");
  } finally {
    reopened.close();
  }
});

test("collab_takeover enforces server-side stop proof, resolves concurrent race to one winner, and preserves dirty worktree", async t => {
  let now = 5000;
  let fakeProcs = [{ pid: 42420, ppid: process.pid, startTime: "2026-12-26T00:00:00.0000000Z", name: "codex.exe" }];
  const mockInspector = { snapshot: () => ({ verifiable: true, processes: fakeProcs }) };
  const { board, integration } = setup(
    t,
    { clock: () => now, leaseMs: 100 },
    { processInspector: mockInspector }
  );

  const task = board.create(whoA, { project: PROJECT, title: "Takeover race", requestId: "takeover-1" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });
  const dirty = path.join(claimed.directory, "uncommitted.txt");
  fs.writeFileSync(dirty, "owner-a-wip");
  integration.checkpoint(authA, {
    id: claimed.id,
    rev: claimed.rev,
    summary: "Halfway done",
    completed: ["part-1"],
    remaining: ["part-2"]
  });

  // Not expired yet -> rejected
  await assert.rejects(integration.takeover(authB, { id: claimed.id, rev: claimed.rev }), /eligible/);

  // Expire lease, simulate tracked Codex process still alive -> rejected (server-side stop verifier)
  now = 5200;
  integration.tracker.track(claimed.id, claimed.lease.generation, { pid: 42420 }, whoA);
  await assert.rejects(integration.takeover(authB, { id: claimed.id, rev: claimed.rev }), /Stop not verified/);

  // Erroneous markExited while process is STILL alive -> MUST still be rejected!
  integration.tracker.markExited(claimed.id, 42420);
  await assert.rejects(integration.takeover(authB, { id: claimed.id, rev: claimed.rev }), /Stop not verified/);

  // Process actually exits in OS -> concurrent takeover race between B and C yields exactly one winner
  fakeProcs = [];
  const results = await Promise.allSettled([
    integration.takeover(authB, { id: claimed.id, rev: claimed.rev }),
    integration.takeover(authC, { id: claimed.id, rev: claimed.rev })
  ]);
  const winners = results.filter(r => r.status === "fulfilled");
  assert.equal(winners.length, 1);
  const won = winners[0].value;
  assert.equal(won.directory, claimed.directory);
  assert.notEqual(won.lease.generation, claimed.lease.generation);
  assert.equal(won.recovery.status, "recovered");
  assert.ok(won.recovery.completedSteps.includes("part-1"));
  assert.equal(fs.readFileSync(dirty, "utf8"), "owner-a-wip");

  // Previous owner A can no longer heartbeat or checkpoint
  assert.throws(() => integration.heartbeat(authA, { id: won.id, rev: won.rev }), /assignee/);
  assert.throws(() => integration.checkpoint(authA, { id: won.id, rev: won.rev, summary: "late" }), /assignee/);
});

test("restricted fallback, collab_queue, collab_usage, duplicate prevention, CLI unavailable & reconcile", async t => {
  let now = 20_000;
  let cliState = "available";
  let usageObs = null;
  let runCount = 0;
  let nextRunError = null;

  const { board, integration } = setup(t, {
    clock: () => now,
    leaseMs: 60_000,
    run: async () => {
      runCount++;
      if (nextRunError) {
        const err = nextRunError;
        nextRunError = null;
        throw err;
      }
      return "codex ok";
    }
  }, {
    getCliStatus: async () => cliState,
    getUsage: async () => usageObs
  });

  // 1. Unknown usage when no authoritative observation exists
  assert.equal((await integration.usage(authA)).status, "unknown");

  // 2. Preflight quota exhaustion queues task without launching CLI; duplicate route does not re-dispatch
  usageObs = { source: "quota", accountKey: "acct-test-1", observedAt: now, status: "exhausted", resetAt: now + 5000 };
  assert.equal((await integration.usage(authA)).status, "exhausted");

  const t1 = board.create(whoA, { project: PROJECT, title: "Quota queued", requestId: "fb-1" });
  const c1 = board.update(whoA, { id: t1.id, rev: t1.rev, action: "claim" });
  const r1 = await integration.route(authA, {
    id: c1.id, rev: c1.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Complex task", prompt: "Do work"
  });
  assert.equal(r1.dispatched, false);
  assert.equal(r1.fallback.state, "waiting");
  assert.equal(runCount, 0);

  // Duplicate route call returns waiting status without launching CLI
  const r1Dup = await integration.route(authA, {
    id: c1.id, rev: c1.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Complex task", prompt: "Do work"
  });
  assert.equal(r1Dup.dispatched, false);
  assert.equal(runCount, 0);

  // Queue list is scoped to owner A; B sees empty list and cannot inspect A's entry
  assert.equal((await integration.queue(authA, { action: "list" })).entries.length, 1);
  assert.equal((await integration.queue(authB, { action: "list" })).entries.length, 0);
  await assert.rejects(integration.queue(authB, { action: "status", id: c1.id, rev: c1.rev }), /owner/);

  // Advance past resetAt with fresh available quota -> poll dispatches once
  now += 6000;
  usageObs = { source: "quota", accountKey: "acct-test-1", observedAt: now, status: "available" };
  const polled = await integration.queue(authA, { action: "poll", id: c1.id, rev: c1.rev, prompt: "Do work" });
  assert.equal(polled.dispatched, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runCount, 1);
  assert.equal(board.get(c1.id).state, "review");

  // 3. CLI unavailable returns evaluate_mcp when spec allows MCP
  cliState = "unavailable";
  const t2 = board.create(whoA, { project: PROJECT, title: "CLI down", requestId: "fb-2" });
  const c2 = board.update(whoA, { id: t2.id, rev: t2.rev, action: "claim" });
  const r2 = await integration.route(authA, {
    id: c2.id, rev: c2.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Try codex", prompt: "Do work"
  });
  assert.equal(r2.dispatched, false);
  assert.equal(r2.fallback.state, "evaluate_mcp");

  // 4. Started execution failure -> blocked -> explicit reconcile required
  cliState = "available";
  usageObs = null;
  nextRunError = new ExecutionFailure("execution_failed", { notStarted: false });
  const t3 = board.create(whoA, { project: PROJECT, title: "Ambiguous fail", requestId: "fb-3" });
  const c3 = board.update(whoA, { id: t3.id, rev: t3.rev, action: "claim" });
  await integration.route(authA, {
    id: c3.id, rev: c3.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Run and fail after start", prompt: "Do work"
  });
  await new Promise(resolve => setImmediate(resolve));
  const failed3 = board.get(c3.id);
  assert.equal(failed3.state, "failed");
  const st3 = await integration.queue(authA, { action: "status", id: failed3.id, rev: failed3.rev });
  assert.equal(st3.state, "blocked");
  const rec3 = integration.recover(authA, { id: failed3.id });
  assert.ok(rec3.anomalies.includes("fallback_blocked"));
  assert.equal(rec3.recommendedAction, "reconcile_fallback");

  // Reconcile releases blocked slot
  const reconciled = await integration.queue(authA, {
    action: "reconcile", id: failed3.id, rev: failed3.rev, executionStopped: true, worktreeReviewed: true
  });
  assert.equal(reconciled.state, "stopped");
  assert.equal(reconciled.reason, "manually_reconciled");
});

test("legacy pre-spec / pre-lease task rows remain compatible with new integration tools", t => {
  const { board, config } = setup(t);
  const task = board.create(whoA, { project: PROJECT, title: "Legacy row", requestId: "legacy-1" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });
  // Simulate pre-spec, pre-lease row in SQLite
  board.db.prepare("UPDATE tasks SET body=json_remove(body,'$.spec','$.lease') WHERE id=?").run(claimed.id);
  board.close();

  const reopened = new Board(config);
  try {
    const reopenedInt = attachIntegration(reopened);
    reopened.recoverStartup();
    const migrated = reopened.get(claimed.id);
    assert.equal(migrated.spec.execution, "auto");
    assert.ok(migrated.lease && migrated.lease.expiresAt > 0);
    const resumed = reopenedInt.resume(authA, { id: claimed.id });
    assert.equal(resumed.status, "no_checkpoint");
    const hb = reopenedInt.heartbeat(authA, { id: migrated.id, rev: migrated.rev });
    assert.equal(hb.leaseState, "active");
    const rec = reopenedInt.recover(authA, { id: migrated.id });
    assert.equal(rec.task.id, migrated.id);
  } finally {
    reopened.close();
  }
});
