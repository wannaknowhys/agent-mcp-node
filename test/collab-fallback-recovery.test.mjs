import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";
import { ExecutionFailure, classifyExecutionFailure } from "../src/collab/fallback-errors.mjs";
import { detectCodexAccountKey, quotaStatus } from "../src/collab/usage.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";
import { createHttpServer } from "../src/http/server.mjs";

const fakeModels = [
  { id: "codex-mini", efforts: ["medium", "high"], tier: "efficient" },
  { id: "codex-pro", efforts: ["medium", "high"], tier: "strong" }
];
const authA = { mode: "oauth", clientId: "client-alpha" };
const authB = { mode: "oauth", clientId: "client-beta" };
const whoA = actor(authA.clientId);
const whoB = actor(authB.clientId);

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function setup(t, boardOpts = {}, integrationOpts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-fb-rec-"));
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
    getAccountKey: async () => "codex_acct_verified_0001",
    getUsage: async () => null,
    ...integrationOpts
  });
  t.after(() => {
    board.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { board, integration, config, base };
}

test("poll without valid prompt does not consume capacity or dispatch; concurrent poll & crash recovery stay consistent", async t => {
  let now = 50_000;
  let usageObs = { source: "quota", accountKey: "codex_acct_verified_0001", observedAt: now, status: "exhausted", resetAt: now + 2000 };
  let runCount = 0;
  let releaseRun = null;

  const { board, integration, config } = setup(t, {
    clock: () => now,
    leaseMs: 60_000,
    run: () => {
      runCount++;
      return new Promise(resolve => { releaseRun = resolve; });
    }
  }, {
    getUsage: async () => usageObs
  });

  const task = board.create(whoA, { project: PROJECT, title: "Poll consistency", requestId: "poll-1" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });

  // Preflight exhaustion queues task in waiting
  const queued = await integration.route(authA, {
    id: claimed.id, rev: claimed.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Initial complex route", prompt: "Do work"
  });
  assert.equal(queued.dispatched, false);
  assert.equal(queued.fallback.state, "waiting");

  // Advance past resetAt with fresh available quota
  now += 3000;
  usageObs = { source: "quota", accountKey: "codex_acct_verified_0001", observedAt: now, status: "available" };

  // 1. Poll WITHOUT prompt (and whitespace-only prompt) MUST NOT dispatch or mark running
  const noPrompt = await integration.queue(authA, { action: "poll", id: claimed.id, rev: claimed.rev });
  assert.equal(noPrompt.dispatched, false);
  assert.equal(noPrompt.promptRequired, true);
  assert.equal(noPrompt.reason, "prompt_required_for_dispatch");
  assert.equal(noPrompt.fallback.state, "waiting");

  const blankPrompt = await integration.queue(authA, { action: "poll", id: claimed.id, rev: claimed.rev, prompt: "   " });
  assert.equal(blankPrompt.dispatched, false);
  assert.equal(blankPrompt.promptRequired, true);

  const listAfterNoPrompt = await integration.queue(authA, { action: "list" });
  assert.equal(listAfterNoPrompt.activeCount, 0);
  assert.equal(board.jobs.size, 0);
  assert.equal(runCount, 0);

  // 2. Concurrent polls WITH valid prompt dispatch at most once
  const [p1, p2] = await Promise.allSettled([
    integration.queue(authA, { action: "poll", id: claimed.id, rev: claimed.rev, prompt: "Execute once" }),
    integration.queue(authA, { action: "poll", id: claimed.id, rev: claimed.rev, prompt: "Execute once" })
  ]);
  const dispatchedResults = [p1, p2].filter(r => r.status === "fulfilled" && r.value.dispatched === true);
  assert.equal(dispatchedResults.length, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runCount, 1);
  assert.equal(board.jobs.size, 1);

  releaseRun("done");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(board.get(claimed.id).state, "review");

  // 3. Simulated crash between fallback.poll (running) and board.route (task still claimed) survives restart and can reconcile
  const t2 = board.create(whoA, { project: PROJECT, title: "Orphaned dispatch", requestId: "poll-2" });
  const c2 = board.update(whoA, { id: t2.id, rev: t2.rev, action: "claim" });
  usageObs = { source: "quota", accountKey: "codex_acct_verified_0001", observedAt: now, status: "exhausted", resetAt: now + 1000 };
  await integration.route(authA, {
    id: c2.id, rev: c2.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Queue then crash", prompt: "Do work"
  });
  now += 2000;
  usageObs = { source: "quota", accountKey: "codex_acct_verified_0001", observedAt: now, status: "available" };
  // Directly reserve via fallback.poll without calling board.route (simulating mid-dispatch crash)
  const reserved = integration.fallback.poll(authA, { id: c2.id, rev: c2.rev }, await integration._runtimeContext());
  assert.ok(reserved.dispatch);
  assert.equal(board.get(c2.id).state, "claimed");

  // Restart server (close & reopen DB)
  board.close();
  const reopened = new Board(config, { clock: () => now, models: async () => fakeModels });
  try {
    const reopenedInt = attachIntegration(reopened, {
      getCliStatus: async () => "available",
      getAccountKey: async () => "codex_acct_verified_0001",
      getUsage: async () => usageObs
    });
    const st = await reopenedInt.queue(authA, { action: "status", id: c2.id, rev: c2.rev });
    assert.equal(st.state, "running");

    // Reconcile recovers orphaned running slot safely
    const rec = await reopenedInt.queue(authA, {
      action: "reconcile", id: c2.id, rev: c2.rev, executionStopped: true, worktreeReviewed: true
    });
    assert.equal(rec.state, "stopped");
    assert.equal(rec.reason, "manually_reconciled");
    assert.equal((await reopenedInt.queue(authA, { action: "list" })).activeCount, 0);
  } finally {
    reopened.close();
  }
});

test("started CLI quota exhaustion enters blocked and recovers via reconcile(wait) -> poll without duplicate execution", async t => {
  let now = 100_000;
  let usageObs = null;
  let runCount = 0;
  let nextErr = new ExecutionFailure("quota", { notStarted: false, retryAt: now + 5000 });

  const { board, integration } = setup(t, {
    clock: () => now,
    leaseMs: 120_000,
    run: async () => {
      runCount++;
      if (nextErr) {
        const err = nextErr;
        nextErr = null;
        throw err;
      }
      return "recovered after quota reset";
    }
  }, {
    getUsage: async () => usageObs
  });

  const task = board.create(whoA, { project: PROJECT, title: "Quota recovery", requestId: "quota-rec-1" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });

  // Started execution hits quota exhaustion
  const r1 = await integration.route(authA, {
    id: claimed.id, rev: claimed.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Start codex", prompt: "Implement fix"
  });
  assert.equal(r1.dispatched, true);
  await new Promise(resolve => setImmediate(resolve));

  const failed = board.get(claimed.id);
  assert.equal(failed.state, "failed");
  assert.equal(runCount, 1);

  const stBlocked = await integration.queue(authA, { action: "status", id: failed.id, rev: failed.rev });
  assert.equal(stBlocked.state, "blocked");
  assert.equal(stBlocked.kind, "quota");
  assert.equal(stBlocked.retryAt, now + 5000);

  // Reconcile without confirming stop + worktree review is rejected
  await assert.rejects(
    integration.queue(authA, { action: "reconcile", id: failed.id, rev: failed.rev, executionStopped: true, worktreeReviewed: false, nextAction: "wait" }),
    /confirm/i
  );

  // Reconcile with nextAction: "wait" moves blocked -> bounded waiting
  const waited = await integration.queue(authA, {
    action: "reconcile", id: failed.id, rev: failed.rev,
    executionStopped: true, worktreeReviewed: true, nextAction: "wait"
  });
  assert.equal(waited.state, "waiting");
  assert.equal(waited.kind, "quota");
  assert.equal(waited.reason, "reconciled_for_retry");
  assert.equal(waited.retryAt, now + 5000);

  // Polling before quota becomes available does not dispatch and applies bounded backoff
  now += 6000;
  const pollUnknown = await integration.queue(authA, { action: "poll", id: failed.id, rev: failed.rev, prompt: "Resume fix" });
  assert.equal(pollUnknown.dispatched, false);
  assert.equal(pollUnknown.fallback.state, "waiting");
  assert.ok(pollUnknown.fallback.retryAt > now, "unknown quota should advance bounded retryAt");
  assert.equal(runCount, 1);

  // Advance past bounded backoff with authoritative fresh available quota -> poll dispatches exactly once
  now = pollUnknown.fallback.retryAt + 100;
  usageObs = { source: "quota", accountKey: "codex_acct_verified_0001", observedAt: now, status: "available" };
  const pollReady = await integration.queue(authA, { action: "poll", id: failed.id, rev: failed.rev, prompt: "Resume fix" });
  assert.equal(pollReady.dispatched, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runCount, 2);
  assert.equal(board.get(failed.id).state, "review");
});

test("reconcile(evaluate_mcp) respects user-pinned execution restrictions", async t => {
  let now = 120_000;
  const { board, integration } = setup(t, {
    clock: () => now,
    run: async () => { throw new ExecutionFailure("quota", { notStarted: false }); }
  });

  // Auto execution allows evaluate_mcp
  const tAuto = board.create(whoA, { project: PROJECT, title: "Auto exec", requestId: "pin-auto" });
  const cAuto = board.update(whoA, { id: tAuto.id, rev: tAuto.rev, action: "claim" });
  await integration.route(authA, {
    id: cAuto.id, rev: cAuto.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Run auto", prompt: "Work"
  });
  await new Promise(resolve => setImmediate(resolve));
  const fAuto = board.get(cAuto.id);
  const recAuto = await integration.queue(authA, {
    action: "reconcile", id: fAuto.id, rev: fAuto.rev,
    executionStopped: true, worktreeReviewed: true, nextAction: "evaluate_mcp"
  });
  assert.equal(recAuto.state, "evaluate_mcp");

  // Pinned codex execution blocks evaluate_mcp and stops with user_restrictions
  const tPinned = board.create(whoA, {
    project: PROJECT, title: "Pinned codex", requestId: "pin-codex",
    execution: "codex", model: "codex-mini", reasoningEffort: "high"
  });
  const cPinned = board.update(whoA, { id: tPinned.id, rev: tPinned.rev, action: "claim" });
  await integration.route(authA, {
    id: cPinned.id, rev: cPinned.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Run pinned", prompt: "Work"
  });
  await new Promise(resolve => setImmediate(resolve));
  const fPinned = board.get(cPinned.id);
  const recPinned = await integration.queue(authA, {
    action: "reconcile", id: fPinned.id, rev: fPinned.rev,
    executionStopped: true, worktreeReviewed: true, nextAction: "evaluate_mcp"
  });
  assert.equal(recPinned.state, "stopped");
  assert.equal(recPinned.reason, "user_restrictions");
});

test("timeout is classified as timeout/failed rather than cancelled/stopped, distinct from user cancel", async t => {
  // 1. Timeout case
  const { board: bTimeout, integration: intTimeout } = setup(t, {
    timeout: 40,
    run: (_task, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(classifyExecutionFailure(signal.reason)), { once: true });
    })
  });
  const t1 = bTimeout.create(whoA, { project: PROJECT, title: "Timeout task", requestId: "to-1" });
  const c1 = bTimeout.update(whoA, { id: t1.id, rev: t1.rev, action: "claim" });
  await intTimeout.route(authA, {
    id: c1.id, rev: c1.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Will time out", prompt: "Long task"
  });
  await new Promise(resolve => setTimeout(resolve, 120));
  const afterTimeout = bTimeout.get(c1.id);
  assert.equal(afterTimeout.state, "failed");
  const fbTimeout = await intTimeout.queue(authA, { action: "status", id: afterTimeout.id, rev: afterTimeout.rev });
  assert.equal(fbTimeout.state, "blocked");
  assert.equal(fbTimeout.kind, "timeout");

  // 2. User cancel case
  const { board: bCancel, integration: intCancel } = setup(t, {
    timeout: 10_000,
    run: (_task, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(classifyExecutionFailure(signal.reason)), { once: true });
    })
  });
  const t2 = bCancel.create(whoA, { project: PROJECT, title: "Cancel task", requestId: "cancel-1" });
  const c2 = bCancel.update(whoA, { id: t2.id, rev: t2.rev, action: "claim" });
  const routed2 = await intCancel.route(authA, {
    id: c2.id, rev: c2.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Will be cancelled", prompt: "Cancel me"
  });
  const cancelled2 = bCancel.update(whoA, { id: routed2.id, rev: routed2.rev, action: "cancel" });
  assert.equal(cancelled2.state, "stopping");
  await new Promise(resolve => setTimeout(resolve, 40));
  const afterCancel = bCancel.get(c2.id);
  assert.equal(afterCancel.state, "stopped");
  const fbCancel = await intCancel.queue(authA, { action: "status", id: afterCancel.id, rev: afterCancel.rev });
  assert.equal(fbCancel.kind, "cancelled");
  // Permanently cancelling the stopped task cleans up the stale fallback_queue entry
  bCancel.update(whoA, { id: afterCancel.id, rev: afterCancel.rev, action: "cancel", note: "User abandoned task" });
  assert.equal((await intCancel.queue(authA, { action: "list" })).activeCount, 0);
});

test("verifiable CLI account detection never fabricates local-codex or exposes secrets and blocks silent account switch", async t => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 4 }));

  // Missing auth.json -> null (unknown)
  assert.equal(detectCodexAccountKey({ codexHome: tmpHome }), null);

  // Valid auth.json with JWT claims -> deterministic non-secret fingerprint
  const secretToken = "sk-secret-access-token-do-not-expose";
  fs.writeFileSync(path.join(tmpHome, "auth.json"), JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: secretToken,
      id_token: makeJwt({
        sub: "user-sub-123",
        email: "dev@example.org",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-org-999" }
      })
    }
  }));
  const acct1 = detectCodexAccountKey({ codexHome: tmpHome });
  assert.ok(acct1 && /^codex_acct_[a-f0-9]{24}$/.test(acct1));
  assert.ok(!acct1.includes("acct-org-999") && !acct1.includes("dev@example.org") && !acct1.includes(secretToken));
  assert.equal(detectCodexAccountKey({ codexHome: tmpHome }), acct1);

  // Unverifiable account in CollabIntegration -> usage is unknown, complex route does not fabricate local-codex
  const { board, integration } = setup(t, {}, { getAccountKey: async () => null });
  const usage = await integration.usage(authA);
  assert.equal(usage.status, "unknown");
  assert.equal(usage.accountVerified, false);

  const task = board.create(whoA, { project: PROJECT, title: "No account", requestId: "no-acct-1" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });
  const routed = await integration.route(authA, {
    id: claimed.id, rev: claimed.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Try without verifiable account", prompt: "Do work"
  });
  assert.equal(routed.dispatched, false);
  assert.equal(routed.fallback.state, "unknown");
  assert.equal(routed.fallback.reason, "cli_account_unverifiable");

  // Catalog data cannot fabricate available quota
  assert.equal(quotaStatus({ source: "catalog", accountKey: acct1, observedAt: 1000, status: "available" }, acct1, 1000).status, "unknown");

  // Account switch between queue and poll is rejected
  let currentAcct = acct1;
  let now = 10_000;
  const { board: b2, integration: int2 } = setup(t, { clock: () => now }, {
    getAccountKey: async () => currentAcct,
    getUsage: async key => ({ source: "quota", accountKey: key, observedAt: now, status: "exhausted", resetAt: now + 1000 })
  });
  const t2 = b2.create(whoA, { project: PROJECT, title: "No acct switch", requestId: "acct-sw-1" });
  const c2 = b2.update(whoA, { id: t2.id, rev: t2.rev, action: "claim" });
  await int2.route(authA, {
    id: c2.id, rev: c2.rev, complexity: "complex", model: "codex-mini", effort: "high",
    reason: "Queue on acct1", prompt: "Work"
  });
  now += 2000;
  currentAcct = "codex_acct_different_9999";
  await assert.rejects(
    int2.queue(authA, { action: "poll", id: c2.id, rev: c2.rev, prompt: "Work" }),
    /CLI account changed/
  );
});

test("stale fallback_queue rows are cleaned on complete, handoff, takeover, and cancel, freeing concurrency slots", async t => {
  let now = 200_000;
  let fakePid = 55500;
  let fakeProcs = [];
  const mockInspector = { snapshot: () => ({ verifiable: true, processes: fakeProcs }) };
  const { board, integration } = setup(t, {
    clock: () => now,
    leaseMs: 100,
    run: async (_task, _signal, hooks) => {
      fakePid++;
      fakeProcs = [{ pid: fakePid, ppid: process.pid, startTime: `2026-12-26T00:00:0${fakePid % 10}.0000000Z`, name: "codex.exe" }];
      hooks?.onSpawn?.({ pid: fakePid });
      fakeProcs = [];
      throw new ExecutionFailure("execution_failed", { notStarted: false });
    }
  }, {
    processInspector: mockInspector
  });

  // Create 3 tasks that all fail into blocked (filling all 3 concurrency slots)
  const tasks = [];
  for (let i = 1; i <= 3; i++) {
    const tk = board.create(whoA, { project: PROJECT, title: `Slot ${i}`, requestId: `slot-${i}` });
    const cl = board.update(whoA, { id: tk.id, rev: tk.rev, action: "claim" });
    await integration.route(authA, {
      id: cl.id, rev: cl.rev, complexity: "complex", model: "codex-mini", effort: "high",
      reason: "Fill slot", prompt: "Fail into blocked"
    });
    await new Promise(resolve => setImmediate(resolve));
    tasks.push(board.get(cl.id));
  }
  assert.equal((await integration.queue(authA, { action: "list" })).activeCount, 3);

  // 1. Complete task 1 -> frees slot 1
  board.update(whoA, { id: tasks[0].id, rev: tasks[0].rev, action: "complete", note: "Done manually via MCP" });
  assert.equal((await integration.queue(authA, { action: "list" })).activeCount, 2);

  // 2. Handoff task 2 -> frees slot 2
  board.update(whoA, { id: tasks[1].id, rev: tasks[1].rev, action: "handoff", note: "Handing off", target: whoB });
  assert.equal((await integration.queue(authA, { action: "list" })).activeCount, 1);

  // 3. Expire lease & takeover task 3 by B -> frees slot 3
  now += 500;
  await integration.takeover(authB, { id: tasks[2].id, rev: tasks[2].rev });
  assert.equal((await integration.queue(authA, { action: "list" })).activeCount, 0);
  assert.equal((await integration.usage(authA)).queueSummary.blocked, 0);
});

test("OAuth multi-client HTTP /mcp loopback enforces poll prompt check, reconcile nextAction, and owner isolation", async t => {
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

    async function callRaw(token, name, args = {}) {
      const res = await fetch(url + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + token
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
      });
      return res.json();
    }
    async function callOk(token, name, args = {}) {
      const json = await callRaw(token, name, args);
      assert.ok(json.result && !json.result.isError, `${name} failed: ${JSON.stringify(json)}`);
      return JSON.parse(json.result.content[0].text);
    }

    const created = await callOk(tokenX, "collab_create", {
      project: PROJECT, title: "HTTP poll check", requestId: "http-fb-1"
    });
    const claimed = await callOk(tokenX, "collab_update", { id: created.id, rev: created.rev, action: "claim" });

    // Poll without prompt over HTTP /mcp returns promptRequired=true, dispatched=false
    const pollRes = await callOk(tokenX, "collab_queue", { action: "poll", id: claimed.id, rev: claimed.rev });
    assert.equal(pollRes.dispatched, false);
    assert.equal(pollRes.promptRequired, true);

    // Second OAuth client Y cannot poll or inspect X's task
    const otherPoll = await callRaw(tokenY, "collab_queue", { action: "poll", id: claimed.id, rev: claimed.rev, prompt: "hijack" });
    assert.ok(otherPoll.error || otherPoll.result?.isError);

    // Usage endpoint returns the injected deterministic unknown observation;
    // no real Codex app-server is spawned and no account is read.
    const usage = await callOk(tokenX, "collab_usage");
    assert.equal(usage.status, "unknown");
    assert.equal(usage.accountVerified, false);
    assert.equal(usage.reason, "quota_observation_unavailable");
    assert.equal(quotaCalls, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    authStore.close();
  }
});

test("usage accepts an asynchronously observed timestamp and reports an unavailable provider safely", async t => {
  let now = 1000;
  let unavailable = false;
  const { integration } = setup(t, { clock: () => now }, {
    getQuotaObservation: async () => {
      now += 100;
      if (unavailable) throw Error("secret diagnostic");
      const accountKey = "codex_acct_verified_0001";
      return { accountKey, usage: { source: "quota", accountKey, observedAt: now, status: "available" } };
    }
  });
  assert.equal((await integration.usage(authA)).status, "available");
  unavailable = true;
  const result = await integration.usage(authA);
  assert.equal(result.status, "unknown");
  assert.equal(result.reason, "quota_source_unavailable");
  assert.doesNotMatch(JSON.stringify(result), /secret diagnostic/);
});

test("direct MCP cannot bypass a pending quota retry, but explicit cancellation allows safe auto fallback", async t => {
  const { board, integration } = setup(t, {}, {
    getQuotaObservation: async () => {
      const accountKey = "codex_acct_verified_0001";
      return { accountKey, usage: { source: "quota", accountKey, observedAt: Date.now(), status: "exhausted" } };
    }
  });
  const task = board.create(whoA, { project: PROJECT, title: "Direct fallback", requestId: "quota-direct" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });
  const args = { id: claimed.id, rev: claimed.rev, reason: "Quota fallback" };
  const queued = await integration.route(authA, {
    ...args, complexity: "complex", model: "codex-mini", effort: "high", prompt: "Do work"
  });
  assert.equal(queued.fallback.state, "waiting");
  assert.ok(queued.fallback.nextActions.includes("cancel_waiting"));
  await assert.rejects(integration.route(authA, { ...args, complexity: "simple" }), /Fallback pending/);
  await integration.queue(authA, { ...args, action: "cancel" });
  const direct = await integration.route(authA, { ...args, complexity: "simple" });
  assert.equal(direct.route, "mcp");
  assert.equal((await integration.queue(authA, { id: task.id, rev: direct.rev, action: "status" })).state, "stopped");
});

test("reconcile cannot release a dispatch reservation while Board.route is awaiting model validation", async t => {
  let resolveModels;
  let validationEntered;
  const entered = new Promise(resolve => { validationEntered = resolve; });
  let calls = 0, runs = 0;
  const { board, integration } = setup(t, {
    models: async () => {
      if (++calls === 1) return fakeModels;
      validationEntered();
      return new Promise(resolve => { resolveModels = resolve; });
    },
    run: async () => { runs++; return "done"; }
  });
  const task = board.create(whoA, { project: PROJECT, title: "Reservation", requestId: "pending-reconcile" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });
  const args = { id: claimed.id, rev: claimed.rev, reason: "Route" };
  const routed = integration.route(authA, {
    ...args, complexity: "complex", model: "codex-mini", effort: "high", prompt: "Do work"
  });
  await entered;
  try {
    assert.equal((await integration.queue(authA, { ...args, action: "status" })).state, "running");
    await assert.rejects(integration.queue(authA, { ...args, action: "reconcile",
      executionStopped: true, worktreeReviewed: true }), /execution is still running/);
  } finally { resolveModels(fakeModels); }
  assert.equal((await routed).dispatched, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs, 1);
});


test("interrupted fallback reconciliation requires verified stop then atomically recovers task and capacity", async t => {
  let now=50000;
  let observation={source:"quota",accountKey:"codex_acct_verified_0001",observedAt:now,status:"exhausted",resetAt:now+1000};
  const start="2026-12-26T00:00:00.000Z";
  let processes=[{pid:55199,ppid:process.pid,startTime:start,name:"codex.exe"}];
  const inspector={snapshot:()=>({verifiable:true,processes})};
  const {board,integration}=setup(t,{clock:()=>now,leaseMs:60000},{getUsage:async()=>observation,processInspector:inspector});
  const created=board.create(whoA,{project:PROJECT,title:"Interrupted",requestId:"interrupt-reconcile"});
  const task=board.update(whoA,{id:created.id,rev:created.rev,action:"claim"});
  await integration.route(authA,{id:task.id,rev:task.rev,complexity:"complex",model:"codex-mini",effort:"high",reason:"queue",prompt:"work"});
  now+=2000; observation={source:"quota",accountKey:"codex_acct_verified_0001",observedAt:now,status:"available"};
  assert.ok(integration.fallback.poll(authA,{id:task.id,rev:task.rev},await integration._runtimeContext()).dispatch);
  const running=board.save(task,whoA,"delegate",{state:"running"});
  board.executionStore.recordSpawn({taskId:task.id,generation:task.lease.generation,owner:whoA,pid:55199,startTime:start});
  // Simulate startup recovery while an OS process may still be present.
  board.recoverStartup({inspector});
  const interrupted=board.get(running.id);
  assert.equal(interrupted.state,"interrupted");
  const args={action:"reconcile",id:task.id,rev:interrupted.rev,executionStopped:true,worktreeReviewed:true};
  await assert.rejects(integration.queue(authA,args),/still running|not verified/);
  assert.equal((await integration.queue(authA,{action:"list"})).activeCount,1);
  processes=[];
  const result=await integration.queue(authA,args);
  assert.equal(result.state,"stopped");
  assert.equal(board.get(task.id).state,"claimed");
  assert.equal(result.rev,board.get(task.id).rev);
  assert.equal((await integration.queue(authA,{action:"list"})).activeCount,0);
});
