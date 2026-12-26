import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Fallback } from "../src/collab/fallback.mjs";
import { classifyExecutionFailure, ExecutionFailure } from "../src/collab/fallback-errors.mjs";
import { runCodex } from "../src/collab/runner.mjs";
import { quotaStatus } from "../src/collab/usage.mjs";

const owner = {mode: "oauth", clientId: "fallback-test-owner"};
const other = {mode: "oauth", clientId: "fallback-test-other"};
const actor = auth => createHash("sha256").update(auth.clientId).digest("hex").slice(0, 24);
const runtime = {
  accountKey: "test-account",
  cli: "available",
  models: [
    {id: "primary", available: true, efforts: ["medium", "high"]},
    {id: "efficient", available: true, tier: "efficient", efforts: ["low", "medium"]},
    {id: "strong", available: true, tier: "strong", efforts: ["medium", "xhigh"]},
    {id: "catalog-only", efforts: ["high"]},
    {id: "denied", available: false, tier: "strong", efforts: ["high"]}
  ]
};

function setup(t, settings = {}, filename = ":memory:") {
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  db.exec("CREATE TABLE tasks(id TEXT PRIMARY KEY, request TEXT UNIQUE, rev INTEGER, body TEXT)");
  let now = 1000;
  const clock = () => now;
  const fallback = new Fallback(db, {now: clock, baseDelayMs: 10, maxDelayMs: 15, ...settings});
  return {
    db, fallback, clock, advance(ms) { now += ms; },
    task(spec, state = "claimed", auth = owner) {
      const id = randomUUID();
      db.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)").run(id, id, 1,
        JSON.stringify({id, rev: 1, owner: actor(auth), state, spec}));
      return {id, rev: 1};
    },
    start(task, context = runtime, difficulty = "standard") {
      return fallback.start(owner, {...task, complexity: "complex", difficulty, model: "primary", effort: "medium"}, context);
    },
    fail(task, run, error) {
      return fallback.finish(owner, {...task, lease: run.dispatch.lease, outcome: "failure", error});
    },
    poll(task, context = runtime) { return fallback.poll(owner, task, context); },
    usage(status, options) {
      return {source: "quota", accountKey: runtime.accountKey, observedAt: now, status, ...options};
    }
  };
}

test("classifies quota, model, timeout, network and ordinary errors without exporting diagnostics", () => {
  for (const [value, kind] of [
    [Error("You have hit your usage limit."), "quota"],
    [{code: "insufficient_quota", message: "fixture message"}, "quota"],
    [Error("The model abc is not supported when using Codex."), "model_unavailable"],
    [{code: "MODEL_NOT_FOUND"}, "model_unavailable"],
    [new DOMException("fixture timeout", "TimeoutError"), "timeout"],
    [{code: "ECONNRESET"}, "network"],
    [Error("stream disconnected before completion"), "network"],
    [Error("Sandbox rejected the workspace"), "execution_failed"]
  ]) {
    const failure = classifyExecutionFailure(value);
    assert.equal(failure.kind, kind);
    assert.equal(failure.notStarted, false);
    assert.equal(failure.message, "Codex execution: " + kind);
  }
  assert.equal(classifyExecutionFailure({code: "ECONNRESET", notStarted: true}).notStarted, false);
});

test("quota waits through reset and unknown readings, then resumes with verified fresh availability", t => {
  const env = setup(t);
  const task = env.task();
  const run = env.start(task);
  const oldReading = env.usage("available");
  const waiting = env.fail(task, run, new ExecutionFailure("quota", {notStarted: true, retryAt: 1030}));
  assert.equal(waiting.kind, "quota");
  assert.equal(waiting.retryAt, 1030);
  assert.deepEqual(env.fallback.ready(owner), []);
  env.advance(30);
  // Legacy no-lease fixture: visible in ready but explicitly not actionable.
  assert.deepEqual(env.fallback.ready(owner), [{...task, retryAt: 1030,
    taskState: "claimed", leaseState: "legacy", actionable: false,
    blockedReason: "lease_legacy"}]);
  assert.deepEqual(env.fallback.ready(other), []);
  assert.equal(env.poll(task, {...runtime, usage: oldReading}).reason, "quota_unknown");
  env.advance(10);
  const exhausted = env.usage("exhausted", {resetAt: 1060});
  assert.equal(env.poll(task, {...runtime, usage: exhausted}).retryAt, 1060);
  env.advance(20);
  assert.equal(env.poll(task, {...runtime, usage: exhausted}).reason, "quota_unknown");
  env.advance(10);
  assert.equal(env.poll(task, {...runtime, usage: env.usage("available")}).attempt, 2);
});

test("verified preflight exhaustion queues before using a CLI attempt", t => {
  const env = setup(t);
  const task = env.task();
  const result = env.start(task, {...runtime, usage: env.usage("exhausted")});
  assert.equal(result.state, "waiting");
  assert.equal(result.attempt, 0);
  assert.equal(result.dispatch, undefined);
  env.advance(10);
  assert.equal(env.poll(task, {...runtime, usage: env.usage("available")}).attempt, 1);
});

test("quota stays unknown for catalog data, other accounts, and stale or expired observations", t => {
  const env = setup(t);
  for (const evidence of [
    undefined, runtime.models, {status: "available"},
    env.usage("available", {accountKey: "different-account"}),
    env.usage("available", {observedAt: env.clock() + 100}),
    env.usage("exhausted", {resetAt: env.clock() - 1})
  ]) {
    assert.deepEqual(quotaStatus(evidence, runtime.accountKey, env.clock()), {status: "unknown"});
  }
  const old = env.usage("available");
  env.advance(60001);
  assert.deepEqual(quotaStatus(old, runtime.accountKey, env.clock()), {status: "unknown"});
});

test("model rejection selects an available fallback for the difficulty and preserves pins", t => {
  const env = setup(t);
  const standard = env.task();
  const high = env.task();
  const pinEffort = env.task({reasoningEffort: "medium"});
  const fail = new ExecutionFailure("model_unavailable", {notStarted: true});
  assert.equal(env.fail(standard, env.start(standard), fail).state, "waiting");
  env.fail(high, env.start(high, runtime, "high"), fail);
  env.fail(pinEffort, env.start(pinEffort, runtime, "high"), fail);
  env.advance(10);
  assert.equal(env.poll(standard, {...runtime, models: runtime.models.slice(3)}).reason, "no_supported_route");
  const strong = env.poll(high);
  assert.equal(strong.dispatch.model, "strong");
  assert.equal(strong.dispatch.effort, "xhigh");
  assert.equal(env.poll(pinEffort).dispatch.effort, "medium");
  env.advance(10);
  const efficient = env.poll(standard);
  assert.equal(efficient.dispatch.model, "efficient");
  assert.equal(efficient.dispatch.effort, "medium");
});

test("an unavailable pinned model stops and a known preflight rejection can queue", t => {
  const env = setup(t);
  const pinned = env.task({model: "primary"});
  const unavailable = new ExecutionFailure("model_unavailable", {notStarted: true});
  assert.equal(env.fail(pinned, env.start(pinned), unavailable).reason, "user_restrictions");
  const task = env.task();
  const context = {...runtime, models: [{id: "primary", available: false}, ...runtime.models.slice(1)]};
  assert.equal(env.start(task, context).kind, "model_unavailable");
  env.advance(10);
  assert.equal(env.poll(task, context).dispatch.model, "efficient");
});

test("timeout and network use bounded backoff, ordinary failures and cancellation stop", t => {
  const env = setup(t);
  const task = env.task();
  let run = env.start(task);
  const timeout = new ExecutionFailure("timeout", {notStarted: true});
  const network = new ExecutionFailure("network", {notStarted: true});
  assert.equal(env.fail(task, run, timeout).retryAt, 1010);
  assert.equal(env.poll(task).dispatch, undefined);
  env.advance(10);
  run = env.poll(task);
  assert.equal(run.dispatch.model, "primary");
  assert.equal(env.fail(task, run, network).retryAt, 1025);
  env.advance(15);
  assert.equal(env.fail(task, env.poll(task), network).reason, "retry_limit");
  for (const kind of ["execution_failed", "cancelled"]) {
    const next = env.task();
    assert.equal(env.fail(next, env.start(next), new ExecutionFailure(kind, {notStarted: true})).state, "stopped");
    assert.equal(env.poll(next).dispatch, undefined);
  }
});

test("CLI unavailability returns an owner evaluation only when the restrictions allow it", t => {
  const env = setup(t);
  const unavailable = new ExecutionFailure("cli_unavailable", {notStarted: true});
  const task = env.task();
  const evaluation = env.fail(task, env.start(task), unavailable);
  assert.equal(evaluation.state, "evaluate_mcp");
  assert.equal(evaluation.dispatch, undefined);
  assert.equal(env.poll(task).dispatch, undefined);
  for (const spec of [{execution: "codex"}, {model: "primary"}, {reasoningEffort: "medium"}]) {
    const pinned = env.task(spec);
    assert.equal(env.fail(pinned, env.start(pinned), unavailable).reason, "user_restrictions");
    assert.equal(env.start(env.task(spec), {...runtime, cli: "unavailable"}).state, "stopped");
  }
  assert.throws(() => env.start(env.task({execution: "mcp"})), /restrictions/);
  assert.equal(env.start(env.task(), {...runtime, cli: "unavailable"}).state, "evaluate_mcp");
  assert.equal(env.start(env.task(), {cli: "unavailable"}).state, "evaluate_mcp");
  assert.throws(() => env.start(env.task(), {cli: "available", models: runtime.models}), /capabilities/);
});

test("OAuth owner, current revision, capabilities, dispatch lease and account binding are required", t => {
  const env = setup(t);
  const task = env.task();
  const args = {...task, complexity: "complex", model: "primary", effort: "medium"};
  for (const auth of [null, {...owner, mode: "legacy"}, {...owner, clientId: "unknown"}, other]) {
    assert.throws(() => env.fallback.start(auth, args, runtime), /OAuth|owner/);
  }
  for (const invalid of [{rev: 2}, {id: "invalid"}, {difficulty: "bogus"}, {extra: "invalid"}]) {
    assert.throws(() => env.fallback.start(owner, {...args, ...invalid}, runtime));
  }
  assert.throws(() => env.start(task, {...runtime, models: [...runtime.models, runtime.models[0]]}), /capabilities/);
  const run = env.start(task);
  assert.equal(env.start(task).dispatch, undefined);
  assert.throws(() => env.fallback.start(owner, {...args, difficulty: "high"}, runtime), /different assignment/);
  assert.throws(() => env.fallback.finish(owner, {...task, lease: randomUUID(), outcome: "success"}), /lease/);
  const failure = new ExecutionFailure("network", {notStarted: true});
  env.fail(task, run, failure);
  assert.throws(() => env.fail(task, run, failure), /lease/);
  env.advance(10);
  assert.throws(() => env.poll(task, {...runtime, accountKey: "other-account"}), /account changed/);
  const next = env.poll(task);
  assert.equal(next.attempt, 2);
  assert.equal(env.fallback.finish(owner, {...task, lease: next.dispatch.lease, outcome: "success"}).state, "succeeded");
  assert.equal(env.poll(task).dispatch, undefined);
});

test("interrupted and ambiguous executions survive reopen and need explicit reconciliation", t => {
  const dir = mkdtempSync(fileURLToPath(new URL("./.fallback-test-", import.meta.url)));
  const filename = path.join(dir, "fallback.sqlite");
  const env = setup(t, {}, filename);
  const second = new DatabaseSync(filename);
  t.after(() => {
    second.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const consumer = new Fallback(second, {now: env.clock});
  const legacy = env.task(undefined, "interrupted");
  assert.throws(() => env.start(legacy), /review/);
  assert.equal(consumer.status(owner, legacy).reason, "legacy_execution_unknown");
  const task = env.task(); // Legacy task body has no spec.
  const run = env.start(task);
  assert.equal(consumer.poll(owner, task, runtime).dispatch, undefined);
  assert.equal(env.fail(task, run, Error("network error")).state, "blocked");
  assert.equal(consumer.poll(owner, task, {...runtime, cli: "unavailable"}).state, "blocked");
  env.db.prepare("UPDATE tasks SET rev=2, body=json_set(body,'$.state','interrupted') WHERE id=?").run(task.id);
  assert.throws(() => env.poll(task), /revision/);
  const recovery = {id: task.id, rev: 2, executionStopped: true, worktreeReviewed: true};
  assert.throws(() => consumer.reconcile(owner, {...recovery, executionStopped: false}), /Confirm/);
  assert.equal(consumer.reconcile(owner, recovery).reason, "manually_reconciled");
  assert.equal(consumer.poll(owner, {id: task.id, rev: 2}, runtime).dispatch, undefined);
});

test("two database connections can reserve only one eligible retry", t => {
  const dir = mkdtempSync(fileURLToPath(new URL("./.fallback-test-", import.meta.url)));
  const filename = path.join(dir, "fallback.sqlite");
  const env = setup(t, {}, filename);
  const second = new DatabaseSync(filename);
  t.after(() => {
    second.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const consumer = new Fallback(second, {now: env.clock});
  const task = env.task();
  env.fail(task, env.start(task), new ExecutionFailure("timeout", {notStarted: true}));
  env.advance(10);
  env.db.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => consumer.poll(owner, task, runtime), /locked/);
  } finally {
    env.db.exec("ROLLBACK");
  }
  assert.ok(consumer.poll(owner, task, runtime).dispatch);
  assert.equal(env.poll(task).dispatch, undefined);
});

test("waiting work can be cancelled and capacity includes unresolved executions", t => {
  const env = setup(t);
  const tasks = Array.from({length: 4}, () => env.task());
  const runs = tasks.slice(0, 3).map(task => env.start(task));
  assert.equal(env.fail(tasks[0], runs[0], Error("request timed out")).state, "blocked");
  assert.equal(env.start(tasks[3]).state, "capacity");
  assert.throws(() => env.fallback.cancel(owner, tasks[1]), /Only waiting/);
  env.fail(tasks[1], runs[1], new ExecutionFailure("network", {notStarted: true}));
  assert.equal(env.fallback.cancel(owner, tasks[1]).kind, "cancelled");
  env.advance(10);
  assert.deepEqual(env.fallback.ready(owner), []);
  assert.equal(env.poll(tasks[1]).dispatch, undefined);
  assert.ok(env.start(tasks[3]).dispatch);
});

test("runner preserves timeout before spawn and reports a missing executable safely", async () => {
  const directory = fileURLToPath(new URL(".", import.meta.url));
  const task = {directory, title: "fixture", prompt: "fixture", model: "primary", effort: "medium"};
  const binary = path.join(directory, "absent-fallback-" + randomUUID());
  const timeout = new DOMException("fixture timeout", "TimeoutError");
  await assert.rejects(runCodex(task, AbortSignal.abort(timeout), binary),
    {kind: "timeout", notStarted: true});
  await assert.rejects(runCodex(task, new AbortController().signal, binary),
    {kind: "cli_unavailable", notStarted: true});
});

test("runner parses CLI JSON failures conservatively and keeps its string success contract", async () => {
  const directory = fileURLToPath(new URL(".", import.meta.url));
  const task = {directory, title: "fixture", prompt: "fixture", model: "primary", effort: "medium"};
  const simulate = (events, code) => (_binary, _args, options) => spawn(process.execPath, ["-e", `
    process.stdin.resume();
    for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
    process.exitCode = ${code};
  `], options);
  const signal = new AbortController().signal;
  await assert.rejects(runCodex(task, signal, "fixture", simulate([
    {type: "turn.started"},
    {type: "turn.failed", error: {codexErrorInfo: "usageLimitExceeded", message: "test fixture"}}
  ], 1)), {kind: "quota", notStarted: false, message: "Codex execution: quota"});
  const reply = await runCodex(task, signal, "fixture", simulate([
    {type: "item.completed", item: {type: "agent_message", text: "fixture result"}},
    {type: "turn.completed"}
  ], 0));
  assert.equal(reply, "fixture result");
});

test("quota exhaustion observed during a model retry persists a quota gate even after an unknown read", t => {
  const env = setup(t);
  const task = env.task();
  env.fail(task, env.start(task), new ExecutionFailure("model_unavailable", {notStarted: true}));
  env.advance(10);
  const exhausted = env.poll(task, {...runtime, usage: env.usage("exhausted")});
  assert.equal(exhausted.reason, "quota_exhausted");
  env.advance(10);
  assert.equal(env.poll(task, {...runtime, usage: undefined}).reason, "quota_unknown");
  env.advance(10);
  assert.ok(env.poll(task, {...runtime, usage: env.usage("available")}).dispatch);
});
