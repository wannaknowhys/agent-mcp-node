import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";
import { MAX_CHECKPOINT_BYTES, redactSecretsWithCount } from "../src/collab/checkpoint.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";
import { createHttpServer } from "../src/http/server.mjs";

const fakeModels = [{ id: "codex-mini", efforts: ["medium", "high"], tier: "efficient" }];
const authA = { mode: "oauth", clientId: "client-redaction-alpha" };
const authB = { mode: "oauth", clientId: "client-redaction-beta" };
const whoA = actor(authA.clientId);
const whoB = actor(authB.clientId);

// Strictly synthetic dummy credentials for redaction tests (never real credentials).
const DUMMY_SECRETS = [
  "sk-proj-DUMMYTESTKEY0123456789ABCDEF",
  "ghp_DUMMYGITHUBTOKEN0123456789ABCD",
  "DummyBearerTokenValue9876543210",
  "DummyDbPassword9876",
  "dummy_env_api_key_99999",
  "dummy_client_secret_88888",
];

function assertNoSecrets(text, label) {
  const haystack = typeof text === "string" ? text : JSON.stringify(text);
  for (const secret of DUMMY_SECRETS) {
    assert.ok(!haystack.includes(secret), `${label} leaked dummy secret: ${secret}`);
  }
}

function setup(t, boardOpts = {}, integrationOpts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-redact-"));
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
    ...boardOpts,
  });
  const integration = attachIntegration(board, {
    getCliStatus: async () => "available",
    getAccountKey: async () => "acct-test-redaction",
    getUsage: async () => null,
    ...integrationOpts,
  });
  t.after(() => {
    board.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return { board, integration, config, base };
}

test("bare and embedded amcp credentials never reach shared task, event or checkpoint rows", t => {
  const { board } = setup(t);
  const markers = ["access", "refresh", "secret", "client"].map(kind => "amcp-" + kind + "-SYNTHETIC9_");
  const note = markers.join(" ") + " prefix_" + markers[0] + ".txt";
  const created = board.create(whoA, {
    project: PROJECT, requestId: "oauth-redact", title: markers[3],
    description: note, acceptanceCriteria: markers,
  });
  const claimed = board.update(whoA, { id: created.id, rev: created.rev, action: "claim" });
  board.update(whoA, { id: claimed.id, rev: claimed.rev, action: "progress", note });
  const shared = [
    board.inspect(created.id),
    board.db.prepare("SELECT body FROM tasks").all(),
    board.db.prepare("SELECT note FROM events").all(),
    board.db.prepare("SELECT body FROM checkpoints").all(),
  ];
  for (const item of shared) {
    const text = JSON.stringify(item);
    assert.ok(!text.includes("SYNTHETIC9"));
    assert.ok(text.includes("[REDACTED]"));
  }
});

test("unified pre-persistence redaction and defensive legacy output redaction prevent leaks across DB, responses, and logs", async t => {
  let codexReply = `Finished with token Bearer ${DUMMY_SECRETS[2]} and OPENAI_API_KEY=${DUMMY_SECRETS[4]}`;
  const { board, integration } = setup(t, {
    run: async (_task, _signal, hooks) => {
      hooks?.onEvent?.({
        type: "item.completed",
        item: { type: "agent_message", text: `Checked repo using ${DUMMY_SECRETS[1]}` },
      });
      hooks?.onEvent?.({
        type: "turn.completed",
        summary: `Done: patched handler with https://svc:${DUMMY_SECRETS[3]}@db.invalid/app`,
      });
      return codexReply;
    },
  }, {
    checkpointHooks: { throttleMs: 0 },
  });

  // 1. Pre-persistence redaction in Board.create (title, description, acceptanceCriteria)
  const created = board.create(whoA, {
    project: PROJECT,
    requestId: "redact-create-1",
    title: `Fix auth using ${DUMMY_SECRETS[0]}`,
    description: `Connect to https://svc:${DUMMY_SECRETS[3]}@db.invalid/app with OPENAI_API_KEY=${DUMMY_SECRETS[4]}`,
    acceptanceCriteria: [`Verify "clientSecret": "${DUMMY_SECRETS[5]}" is scrubbed`],
  });
  assertNoSecrets(created, "Board.create return");
  // Idempotent retry with identical raw request succeeds
  const retried = board.create(whoA, {
    project: PROJECT,
    requestId: "redact-create-1",
    title: `Fix auth using ${DUMMY_SECRETS[0]}`,
    description: `Connect to https://svc:${DUMMY_SECRETS[3]}@db.invalid/app with OPENAI_API_KEY=${DUMMY_SECRETS[4]}`,
    acceptanceCriteria: [`Verify "clientSecret": "${DUMMY_SECRETS[5]}" is scrubbed`],
  });
  assert.equal(retried.id, created.id);

  // 2. Claim & Board.update(progress) with raw secrets in note -> neither events nor checkpoints store raw secrets
  const claimed = board.update(whoA, { id: created.id, rev: created.rev, action: "claim" });
  const progressed = board.update(whoA, {
    id: claimed.id,
    rev: claimed.rev,
    action: "progress",
    note: `Tested with Authorization: Bearer ${DUMMY_SECRETS[2]} and ${DUMMY_SECRETS[1]}`,
  });

  // 3. Codex route -> reason, item/turn events, and final result are all redacted before SQLite persistence
  await integration.route(authA, {
    id: progressed.id,
    rev: progressed.rev,
    complexity: "complex",
    model: "codex-mini",
    effort: "medium",
    reason: `Delegate check using ${DUMMY_SECRETS[0]}`,
    prompt: "Run review",
  });
  // Wait for async runner completion
  for (let i = 0; i < 40; i++) {
    if (board.get(created.id).state === "review") break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(board.get(created.id).state, "review");

  // Inspect raw SQLite rows across tasks, events, checkpoints, and fallback_queue
  const rawTasks = board.db.prepare("SELECT body FROM tasks").all();
  const rawEvents = board.db.prepare("SELECT note FROM events").all();
  const rawCheckpoints = board.db.prepare("SELECT body FROM checkpoints").all();
  const rawFallback = board.db.prepare("SELECT body FROM fallback_queue").all();
  assertNoSecrets(rawTasks, "raw SQLite tasks");
  assertNoSecrets(rawEvents, "raw SQLite events");
  assertNoSecrets(rawCheckpoints, "raw SQLite checkpoints");
  assertNoSecrets(rawFallback, "raw SQLite fallback_queue");

  // 4. Defensive output redaction for legacy unredacted rows injected directly into SQLite
  const cur = board.get(created.id);
  const legacyTaskBody = JSON.stringify({
    ...cur,
    title: `Legacy title ${DUMMY_SECRETS[0]}`,
    result: `Legacy result Bearer ${DUMMY_SECRETS[2]}`,
    spec: { ...cur.spec, description: `Legacy desc OPENAI_API_KEY=${DUMMY_SECRETS[4]}` },
  });
  board.db.prepare("UPDATE tasks SET body=? WHERE id=?").run(legacyTaskBody, created.id);
  board.db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?)")
    .run(created.id, 999, whoA, "progress", `Legacy event ${DUMMY_SECRETS[1]}`, new Date().toISOString());
  board.db.prepare("UPDATE fallback_queue SET body=? WHERE task=?")
    .run(JSON.stringify({ owner: whoA, state: "waiting", attempt: 1, model: "codex-mini", effort: "medium", kind: "network", reason: `Legacy diag https://u:${DUMMY_SECRETS[3]}@h.invalid/x`, excluded: [] }), created.id);

  assertNoSecrets(board.get(created.id), "Board.get legacy defense");
  assertNoSecrets(board.list(whoA), "Board.list legacy defense");
  assertNoSecrets(board.inspect(created.id), "Board.inspect legacy defense");
  assertNoSecrets(integration.resume(authA, { id: created.id }), "integration.resume legacy defense");
  assertNoSecrets(integration.recover(authA, { id: created.id }), "integration.recover legacy defense");
  assertNoSecrets(await integration.queue(authA, { action: "list" }), "integration.queue(list) legacy defense");

  // 5. Idempotency: re-redacting already redacted string produces 0 additional redactions
  const once = redactSecretsWithCount(`OPENAI_API_KEY=${DUMMY_SECRETS[4]} Bearer ${DUMMY_SECRETS[2]}`);
  assert.ok(once.redactions >= 2);
  const twice = redactSecretsWithCount(once.value);
  assert.equal(twice.redactions, 0);
  assert.equal(twice.value, once.value);
});

test("Web AI auto-checkpoint on heartbeat/file change enforces dedup, throttle, size bounds, and marks missing fields without fabrication", t => {
  let now = 1_700_000_000_000;
  const { board, integration } = setup(
    t,
    { clock: () => now },
    {
      checkpointHooks: { throttleMs: 10_000 },
      checkpointStore: { maxPayloadBytes: 2048 },
    },
  );

  const created = board.create(whoA, { project: PROJECT, requestId: "web-auto-1", title: "Web auto checkpoint" });
  const claimed = board.update(whoA, { id: created.id, rev: created.rev, action: "claim" });

  // 1. Heartbeat with no activity and no file changes -> skipped (no spam)
  const hb1 = integration.heartbeat(authA, { id: claimed.id, rev: claimed.rev });
  assert.equal(hb1.checkpoint, null);
  assert.equal(hb1.checkpointSkipped, "no_observable_change");

  // 2. Create uncommitted file in worktree, then heartbeat without activity -> auto-saves with missingFields accurately marked
  fs.writeFileSync(path.join(claimed.directory, "draft.txt"), "work in progress\n");
  const hb2 = integration.heartbeat(authA, { id: hb1.id, rev: hb1.rev });
  assert.ok(hb2.checkpoint, "expected auto-checkpoint on observable file change");
  assert.equal(hb2.checkpoint.trigger, "heartbeat");
  const listAfterFile = integration.checkpoints.list({ who: whoA, task: board.get(claimed.id), taskId: claimed.id });
  assert.equal(listAfterFile.checkpoints.length, 1);
  const cp1 = listAfterFile.checkpoints[0];
  assert.deepEqual(cp1.payload.modifiedFiles.untracked, ["draft.txt"]);
  assert.deepEqual(cp1.payload.completed, []);
  assert.equal(cp1.payload.testResults.status, "missing");
  assert.ok(cp1.payload.missingFields.includes("completed"));
  assert.ok(cp1.payload.missingFields.includes("remaining"));
  assert.ok(cp1.payload.missingFields.includes("testResults"));
  assert.ok(cp1.payload.missingFields.includes("progress.summary"));

  // 3. Immediate heartbeat with no new change -> skipped (no_observable_change)
  const hb3 = integration.heartbeat(authA, { id: hb2.id, rev: hb2.rev });
  assert.equal(hb3.checkpoint, null);
  assert.equal(hb3.checkpointSkipped, "no_observable_change");

  // 4. New file change within throttleMs -> throttled
  fs.writeFileSync(path.join(claimed.directory, "draft2.txt"), "second file\n");
  now += 2000;
  const hb4 = integration.heartbeat(authA, { id: hb3.id, rev: hb3.rev, activity: "Edited draft2.txt" });
  assert.equal(hb4.checkpoint, null);
  assert.equal(hb4.checkpointSkipped, "throttled");

  // 5. Advance past throttleMs -> saves new heartbeat checkpoint with activity summary (still not fabricating tests/completed)
  now += 15_000;
  const hb5 = integration.heartbeat(authA, { id: hb4.id, rev: hb4.rev, activity: "Edited draft2.txt" });
  assert.ok(hb5.checkpoint);
  assert.equal(hb5.checkpoint.seq, 2);

  // 6. Advance past throttleMs again with identical activity and unchanged worktree -> deduplicated
  now += 15_000;
  const hb6 = integration.heartbeat(authA, { id: hb5.id, rev: hb5.rev, activity: "Edited draft2.txt" });
  assert.equal(hb6.checkpoint, null);
  assert.equal(hb6.checkpointSkipped, "deduplicated");

  // 7. Oversized payload is bounded cleanly within maxPayloadBytes
  const bigNote = "x".repeat(1800);
  const savedBig = integration.checkpoint(authA, {
    id: hb6.id,
    rev: hb6.rev,
    summary: bigNote,
    notes: bigNote,
  });
  const storedRow = board.db.prepare("SELECT body FROM checkpoints WHERE id=?").get(savedBig.id);
  assert.ok(Buffer.byteLength(storedRow.body, "utf8") <= 2048);
  assert.ok(Buffer.byteLength(storedRow.body, "utf8") <= MAX_CHECKPOINT_BYTES);
});

test("Codex CLI emits item-level and bounded periodic auto-checkpoints without fabricating missing fields", async t => {
  let releaseRunner;
  const runnerDone = new Promise(r => { releaseRunner = r; });
  const { board, integration } = setup(
    t,
    {
      periodicCheckpointMs: 40,
      maxPeriodicCheckpoints: 3,
      run: async (task, _signal, hooks) => {
        fs.writeFileSync(path.join(task.directory, "step1.mjs"), "export const a = 1;\n");
        hooks?.onEvent?.({ type: "item.completed", item: { type: "file_change", text: "Created step1.mjs" } });
        await new Promise(r => setTimeout(r, 70));
        fs.writeFileSync(path.join(task.directory, "step2.mjs"), "export const b = 2;\n");
        await new Promise(r => setTimeout(r, 90));
        await runnerDone;
        return "Done: created step1 and step2";
      },
    },
    { checkpointHooks: { throttleMs: 25 } },
  );

  const created = board.create(whoA, { project: PROJECT, requestId: "codex-periodic-1", title: "Long Codex task" });
  const claimed = board.update(whoA, { id: created.id, rev: created.rev, action: "claim" });
  await integration.route(authA, {
    id: claimed.id,
    rev: claimed.rev,
    complexity: "complex",
    model: "codex-mini",
    effort: "medium",
    reason: "Long multi-step run",
    prompt: "Create files incrementally",
  });

  await new Promise(r => setTimeout(r, 220));
  releaseRunner();
  for (let i = 0; i < 40; i++) {
    if (board.get(created.id).state === "review") break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(board.get(created.id).state, "review");

  const history = integration.checkpoints.list({ who: whoA, task: board.get(created.id), taskId: created.id }).checkpoints;
  const itemCps = history.filter(c => c.source === "codex" && c.payload.progress.phase === "item.file_change");
  const periodicCps = history.filter(c => c.source === "codex" && c.trigger === "periodic");
  assert.ok(itemCps.length >= 1, "expected item-level Codex checkpoint");
  assert.ok(periodicCps.length >= 1 && periodicCps.length <= 3, `expected bounded periodic checkpoints, got ${periodicCps.length}`);
  for (const cp of [...itemCps, ...periodicCps]) {
    assert.deepEqual(cp.payload.completed, [], "auto checkpoint must not fabricate completed steps");
    assert.equal(cp.payload.testResults.status, "missing", "auto checkpoint must not fabricate testResults");
    assert.ok(cp.payload.missingFields.includes("completed"));
    assert.ok(cp.payload.missingFields.includes("testResults"));
  }
});

test("long run crash, restart, corrupted checkpoints, read-only joint recovery, and anti-forgery by prior owner", async t => {
  let now = 1_700_000_000_000;
  let capturedHooks = null;
  const { board, integration, config } = setup(
    t,
    {
      clock: () => now,
      leaseMs: 5_000,
      periodicCheckpointMs: 0,
      run: async (_task, _signal, hooks) => {
        capturedHooks = hooks;
        // Stay pending until simulated crash/close
        return new Promise(() => {});
      },
    },
    { checkpointHooks: { throttleMs: 0 } },
  );

  const created = board.create(whoA, { project: PROJECT, requestId: "crash-recover-1", title: "Crash recovery test" });
  const claimed = board.update(whoA, { id: created.id, rev: created.rev, action: "claim" });
  const uncommittedPath = path.join(claimed.directory, "uncommitted.mjs");
  const originalContent = "export const intact = 'do-not-overwrite';\n";
  fs.writeFileSync(uncommittedPath, originalContent);
  const headBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: claimed.directory, encoding: "utf8" }).trim();

  // Save valid checkpoint #1
  const cp1 = integration.checkpoint(authA, {
    id: claimed.id,
    rev: claimed.rev,
    summary: "Implemented parser",
    completed: ["Step 1: parser"],
    remaining: ["Step 2: validator"],
  });
  assert.equal(cp1.seq, 1);

  // Start Codex run then simulate abrupt process crash / server restart
  await integration.route(authA, {
    id: claimed.id,
    rev: claimed.rev,
    complexity: "complex",
    model: "codex-mini",
    effort: "medium",
    reason: "Start long job",
    prompt: "Continue step 2",
  });
  await new Promise(r => setTimeout(r, 30));
  board.close();

  // Reopen Board + CollabIntegration (simulating server restart)
  const board2 = new Board(config, {
    models: async () => fakeModels,
    clock: () => now,
    leaseMs: 5_000,
    verifyStopped: async () => ({ executorStopped: true, processTreeStopped: true }),
  });
  try {
    const integration2 = attachIntegration(board2, {
      getCliStatus: async () => "available",
      getAccountKey: async () => "acct-test-redaction",
    });

    board2.recoverStartup();
    // Startup interrupted the running task and recorded a system interrupt checkpoint
    assert.equal(board2.get(created.id).state, "interrupted");

    // Inject two newer corrupted checkpoint rows directly into SQLite (corrupt JSON + valid=0)
    const maxSeq = board2.db.prepare("SELECT MAX(seq) AS m FROM checkpoints WHERE task=?").get(created.id).m;
    board2.db.prepare("INSERT INTO checkpoints VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(created.id, maxSeq + 1, "00000000-0000-4000-8000-000000000001", new Date(now).toISOString(), whoA, "mcp", "progress", 0, 0, "{}");
    board2.db.prepare("INSERT INTO checkpoints VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(created.id, maxSeq + 2, "00000000-0000-4000-8000-000000000002", new Date(now).toISOString(), whoA, "mcp", "progress", 1, 0, "{CORRUPT_JSON");

    // Expire lease and allow Client B to take over safely
    now += 10_000;
    const curBeforeTakeover = board2.get(created.id);
    const taken = await integration2.takeover(authB, { id: created.id, rev: curBeforeTakeover.rev });
    assert.equal(taken.owner, whoB);
    assert.equal(taken.recovery.status, "recovered");
    assert.ok(taken.recovery.skippedInvalid >= 2, "must skip corrupted rows");
    assert.ok(taken.recovery.completedSteps.includes("Step 1: parser"));
    assert.ok(taken.recovery.worktree.untracked.includes("uncommitted.mjs"));

    // Verify uncommitted worktree file and git HEAD are completely untouched
    assert.equal(fs.readFileSync(uncommittedPath, "utf8"), originalContent);
    const headAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: claimed.directory, encoding: "utf8" }).trim();
    assert.equal(headAfter, headBefore);

    // Old holder Client A cannot forge progress, heartbeat, or checkpoints
    assert.throws(() => board2.update(whoA, { id: created.id, rev: taken.rev, action: "progress", note: "forged" }));
    assert.throws(() => integration2.heartbeat(authA, { id: created.id, rev: taken.rev, activity: "forged" }));
    assert.throws(() => integration2.checkpoint(authA, { id: created.id, rev: taken.rev, summary: "forged" }));

    // Even if stale runner hooks fire after close/takeover, no new checkpoint is written
    const countBefore = board2.db.prepare("SELECT COUNT(*) AS c FROM checkpoints WHERE task=?").get(created.id).c;
    capturedHooks?.onEvent?.({ type: "turn.completed", summary: "stale runner forgery" });
    const countAfter = board2.db.prepare("SELECT COUNT(*) AS c FROM checkpoints WHERE task=?").get(created.id).c;
    assert.equal(countAfter, countBefore);
  } finally {
    board2.close();
  }
});

test("comprehensive OAuth multi-client HTTP /mcp loopback regression across all 13 collab tools, redaction, lease, fallback, and legacy tasks", async t => {
  const { base, board, config: repo } = setup(t);
  board.close();
  const auditLogs = [];
  const { config, authStore } = fixture(repo.rootDir, base);
  let quotaCalls = 0;
  const server = createHttpServer({
    config: { ...config, rootDir: repo.rootDir, collaboration: true },
    authStore,
    audit: { log(entry) { auditLogs.push(entry); } },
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
    const tokenA = (await tokens(url)).access_token;
    const tokenB = (await tokens(url)).access_token;

    async function rpc(token, method, params = {}) {
      const res = await fetch(url + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer " + token,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return res.json();
    }

    async function callOk(token, name, args = {}) {
      const json = await rpc(token, "tools/call", { name, arguments: args });
      assert.ok(json.result && !json.result.isError, `${name} failed: ${JSON.stringify(json)}`);
      assertNoSecrets(json.result.content[0].text, `MCP tool ${name} response`);
      return JSON.parse(json.result.content[0].text);
    }

    async function callErr(token, name, args = {}) {
      const json = await rpc(token, "tools/call", { name, arguments: args });
      assert.ok(json.result?.isError || json.error, `expected ${name} to fail`);
      return json;
    }

    // 1. Discover all 13 collab tools (6 original + 7 new)
    const listed = await rpc(tokenA, "tools/list", {});
    const toolNames = new Set(listed.result.tools.map(tool => tool.name));
    for (const expected of [
      "collab_board", "collab_create", "collab_status", "collab_update", "collab_models", "collab_route",
      "collab_checkpoint", "collab_resume", "collab_heartbeat", "collab_recover", "collab_takeover",
      "collab_queue", "collab_usage",
    ]) {
      assert.ok(toolNames.has(expected), `missing tool ${expected}`);
    }

    // 2. Create with dummy credentials -> redacted in create, board, status, events, checkpoints
    const created = await callOk(tokenA, "collab_create", {
      project: PROJECT,
      title: `OAuth regression ${DUMMY_SECRETS[0]}`,
      requestId: "oauth-reg-1",
      description: `Using Bearer ${DUMMY_SECRETS[2]} and OPENAI_API_KEY=${DUMMY_SECRETS[4]}`,
    });
    assert.ok(created.title.includes("[REDACTED]"));

    const claimed = await callOk(tokenA, "collab_update", { id: created.id, rev: created.rev, action: "claim" });
    const prog = await callOk(tokenA, "collab_update", {
      id: claimed.id,
      rev: claimed.rev,
      action: "progress",
      note: `Done: wired OAuth with ${DUMMY_SECRETS[1]}`,
    });

    // 3. Cross-identity enforcement & input validation
    await callErr(tokenB, "collab_update", { id: prog.id, rev: prog.rev, action: "progress", note: "hijack" });
    await callErr(tokenB, "collab_heartbeat", { id: prog.id, rev: prog.rev, activity: "hijack" });
    await callErr(tokenB, "collab_checkpoint", { id: prog.id, rev: prog.rev, summary: "hijack" });
    await callErr(tokenA, "collab_checkpoint", { id: "not-a-uuid", summary: "bad id" });
    await callErr(tokenB, "collab_takeover", { id: prog.id, rev: prog.rev });

    // 4. Heartbeat with activity auto-saves redacted checkpoint; resume & recover return clean state
    const hb = await callOk(tokenA, "collab_heartbeat", {
      id: prog.id,
      rev: prog.rev,
      activity: `Checked endpoint with https://u:${DUMMY_SECRETS[3]}@example.invalid/api`,
    });
    assert.ok(hb.checkpoint);

    const status = await callOk(tokenA, "collab_status", { id: created.id });
    assertNoSecrets(status, "collab_status");
    const boardList = await callOk(tokenA, "collab_board", {});
    assertNoSecrets(boardList, "collab_board");
    const resumed = await callOk(tokenA, "collab_resume", { id: created.id, includeHistory: true });
    assert.equal(resumed.status, "recovered");
    assertNoSecrets(resumed, "collab_resume");

    const recovered = await callOk(tokenA, "collab_recover", { id: created.id });
    assert.equal(recovered.task.id, created.id);
    assertNoSecrets(recovered, "collab_recover");

    // 5. Queue & usage tools + simple MCP route
    const routed = await callOk(tokenA, "collab_route", {
      id: hb.id,
      rev: hb.rev,
      complexity: "simple",
      reason: `Direct MCP with ${DUMMY_SECRETS[0]}`,
    });
    assert.equal(routed.route, "mcp");

    const queueList = await callOk(tokenA, "collab_queue", { action: "list" });
    assert.equal(queueList.capacity, 3);
    const usage = await callOk(tokenA, "collab_usage", {});
    assert.equal(usage.status, "unknown");
    assert.equal(usage.accountVerified, false);
    assert.equal(usage.reason, "quota_observation_unavailable");
    assert.equal(quotaCalls, 1);

    // 6. Complete task cleanly and verify audit logs never leaked dummy secrets
    const done = await callOk(tokenA, "collab_update", {
      id: routed.id,
      rev: routed.rev,
      action: "complete",
      note: "All regression checks passed",
    });
    assert.equal(done.state, "done");
    assertNoSecrets(auditLogs, "controlled audit logs");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
