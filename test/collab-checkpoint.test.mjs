import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import {
  CheckpointStore,
  createCheckpointHooks,
  inspectWorktree,
  redactSecrets,
  redactSecretsWithCount,
  checkpointToolSchemas,
} from "../src/collab/checkpoint.mjs";

const ownerClientId = "oauth-client-owner-1";
const otherClientId = "oauth-client-other-2";
const ownerActor = actor(ownerClientId);
const otherActor = actor(otherClientId);

function setupRepoAndBoard(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-cp-test-"));
  const rootDir = path.join(base, PROJECT);
  const dataDir = path.join(base, "data");
  fs.mkdirSync(rootDir, { recursive: true });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: rootDir,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-q");
  fs.writeFileSync(path.join(rootDir, "tracked.txt"), "initial line\n", "utf8");
  git("add", "tracked.txt");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-q", "-m", "init");

  const board = new Board({ rootDir, dataDir }, { models: async () => [], run: async () => "ok" });
  const store = new CheckpointStore({ db: board.db });
  t.after(() => {
    store.close();
    board.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return { base, rootDir, dataDir, board, store };
}

function createClaimedTask(board, who = ownerActor, requestId = "cp-task-1") {
  const created = board.create(who, { project: PROJECT, title: "Checkpoint test task", requestId });
  return board.update(who, { id: created.id, rev: created.rev, action: "claim" });
}

test("auto-collection hooks cover Web AI and Codex paths and mark missing fields explicitly", (t) => {
  const { board, store } = setupRepoAndBoard(t);
  const task = createClaimedTask(board);
  const hooks = createCheckpointHooks(store, { throwOnError: true });

  // 1. Web AI progress with structured hints
  const webRes = hooks.onWebUpdate({
    task,
    who: ownerActor,
    action: "progress",
    note: "已完成: 设计表结构; 实现脱敏\n剩余: 补齐测试; 更新文档\n60%\n12 passed, 0 failed, 1 skipped",
  });
  assert.equal(webRes.ok, true);
  assert.equal(webRes.checkpoint.source, "mcp");
  assert.equal(webRes.checkpoint.trigger, "progress");
  assert.deepEqual(webRes.checkpoint.payload.completed, ["设计表结构", "实现脱敏"]);
  assert.deepEqual(webRes.checkpoint.payload.remaining, ["补齐测试", "更新文档"]);
  assert.equal(webRes.checkpoint.payload.progress.percent, 60);
  assert.equal(webRes.checkpoint.payload.testResults.status, "partial");
  assert.equal(webRes.checkpoint.payload.testResults.passed, 12);
  assert.equal(webRes.checkpoint.payload.testResults.skipped, 1);
  assert.deepEqual(webRes.checkpoint.payload.missingFields, []);

  // 2. Codex phase_end event with sparse info -> missingFields explicitly annotated
  const codexTurn = hooks.onCodexEvent({
    task,
    who: ownerActor,
    event: { type: "turn.completed", summary: "Finished first pass" },
  });
  assert.equal(codexTurn.ok, true);
  assert.equal(codexTurn.checkpoint.source, "codex");
  assert.equal(codexTurn.checkpoint.trigger, "phase_end");
  assert.ok(codexTurn.checkpoint.payload.missingFields.includes("completed"));
  assert.ok(codexTurn.checkpoint.payload.missingFields.includes("remaining"));
  assert.ok(codexTurn.checkpoint.payload.missingFields.includes("testResults"));
  assert.equal(codexTurn.checkpoint.payload.testResults.status, "missing");

  // Non-phase Codex event is skipped cleanly
  const ignored = hooks.onCodexEvent({ task, who: ownerActor, event: { type: "item.delta" } });
  assert.equal(ignored.ok, true);
  assert.equal(ignored.skipped, true);

  // 3. Codex finish (failed -> interrupt)
  const codexFail = hooks.onCodexFinish({
    task,
    who: ownerActor,
    state: "failed",
    error: "sandbox timeout",
  });
  assert.equal(codexFail.ok, true);
  assert.equal(codexFail.checkpoint.source, "codex");
  assert.equal(codexFail.checkpoint.trigger, "interrupt");

  // 4. System interrupt (server restart recovery) without directory -> modifiedFiles marked missing
  const sysInterrupt = hooks.onInterrupt({
    task: { ...task, directory: undefined },
    who: "system",
    source: "system",
    reason: "host restarted during run",
  });
  assert.equal(sysInterrupt.ok, true);
  assert.equal(sysInterrupt.checkpoint.source, "system");
  assert.equal(sysInterrupt.checkpoint.trigger, "interrupt");
  assert.ok(sysInterrupt.checkpoint.payload.missingFields.includes("modifiedFiles"));
});

test("history is traceable and recovery skips corrupted rows, merges completed steps, and diffs worktree", (t) => {
  const { board, store } = setupRepoAndBoard(t);
  const task = createClaimedTask(board);

  // Modify a file in worktree before checkpoint 1
  fs.writeFileSync(path.join(task.directory, "step1.mjs"), "export const a = 1;\n", "utf8");
  const cp1 = store.save({
    clientId: ownerClientId,
    task,
    source: "mcp",
    trigger: "progress",
    progress: { percent: 30, phase: "impl", summary: "Step 1 done" },
    completed: ["Step 1: schema"],
    remaining: ["Step 2: hooks", "Step 3: tests"],
  });
  assert.equal(cp1.seq, 1);

  const cp2 = store.save({
    clientId: ownerClientId,
    task,
    source: "codex",
    trigger: "phase_end",
    progress: { percent: 70, phase: "impl", summary: "Step 2 done" },
    completed: ["Step 2: hooks"],
    remaining: ["Step 1: schema", "Step 2: hooks", "Step 3: tests"],
    testResults: { status: "passed", passed: 5, failed: 0, skipped: 0, command: "npm test" },
  });
  assert.equal(cp2.seq, 2);

  // Simulate a corrupted latest row (seq 3) left by an abnormal crash
  board.db
    .prepare(
      "INSERT INTO checkpoints (task, seq, id, created_at, actor, source, trigger, valid, redactions, body) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)",
    )
    .run(task.id, 3, "00000000-0000-4000-8000-000000000099", new Date().toISOString(), ownerActor, "codex", "interrupt", "{not valid json");

  // Add another file after cp2 to test live worktree diff
  fs.writeFileSync(path.join(task.directory, "step3-wip.mjs"), "export const wip = true;\n", "utf8");

  const hist = store.list({ clientId: ownerClientId, task });
  assert.equal(hist.total, 3);
  assert.equal(hist.checkpoints.length, 2); // invalid row filtered out by default
  assert.equal(hist.checkpoints[0].seq, 2);
  assert.equal(hist.checkpoints[1].seq, 1);

  const recovered = store.recover({ clientId: ownerClientId, task });
  assert.equal(recovered.status, "recovered");
  assert.equal(recovered.skippedInvalid, 1);
  assert.equal(recovered.latestCheckpoint.seq, 2);
  // Cumulative completed steps prevent repeating Step 1 or Step 2
  assert.deepEqual(recovered.completedSteps, ["Step 1: schema", "Step 2: hooks"]);
  assert.deepEqual(recovered.remainingSteps, ["Step 3: tests"]);
  assert.deepEqual(recovered.worktreeDiff.addedSinceCheckpoint, ["step3-wip.mjs"]);
  assert.deepEqual(recovered.worktreeDiff.unchanged, ["step1.mjs"]);
  assert.match(recovered.resumeGuidance, /checkpoint #2/);
  assert.match(recovered.resumeGuidance, /Skipped 1 newer invalid/);
});

test("sensitive credentials and tokens are redacted before persistence and sharing", (t) => {
  const { board, store } = setupRepoAndBoard(t);
  const task = createClaimedTask(board);

  const fakeSecrets = [
    "sk-proj-abc12345678901234567890",
    "ghp_1234567890abcdefghij1234567890",
    "AIzaSyD-1234567890abcdef1234567890abcdef",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    "superSecretPass99",
    "myRefreshTok8899",
  ];

  const dirtyNote = [
    `Authorization: Bearer ${fakeSecrets[0]}`,
    `GitHub=${fakeSecrets[1]} Google=${fakeSecrets[2]}`,
    `JWT ${fakeSecrets[3]}`,
    `https://admin:${fakeSecrets[4]}@internal.example.com/api`,
    `{"refresh_token": "${fakeSecrets[5]}"}`,
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----",
  ].join("\n");

  const saved = store.save({
    clientId: ownerClientId,
    task,
    source: "mcp",
    trigger: "progress",
    note: dirtyNote,
    progress: { summary: `token=${fakeSecrets[4]}` },
    completed: [`tested with Bearer ${fakeSecrets[1]}`],
  });

  assert.ok(saved.redactions >= 7, `expected >= 7 redactions, got ${saved.redactions}`);

  // Verify raw SQLite body contains none of the secrets
  const rawRow = board.db.prepare("SELECT body FROM checkpoints WHERE id = ?").get(saved.id);
  for (const secret of fakeSecrets) {
    assert.equal(rawRow.body.includes(secret), false, `SQLite persisted secret: ${secret}`);
    assert.equal(JSON.stringify(saved).includes(secret), false, `Returned object leaked secret: ${secret}`);
  }
  assert.equal(rawRow.body.includes("MIIEpAIBAAKCAQEAtestkeydata"), false);

  // Verify redactSecrets also masks sensitive object keys directly
  const { value: objRedacted, redactions } = redactSecretsWithCount({
    password: "abc",
    clientSecret: "xyz",
    safeField: "hello",
  });
  assert.equal(objRedacted.password, "[REDACTED]");
  assert.equal(objRedacted.clientSecret, "[REDACTED]");
  assert.equal(objRedacted.safeField, "hello");
  assert.equal(redactions, 2);
  assert.equal(redactSecrets("Bearer abcdefgh12345678"), "Bearer [REDACTED]");
});

test("concurrent checkpoint writes across two handles maintain atomic unique sequences", async (t) => {
  const { board, dataDir } = setupRepoAndBoard(t);
  const task = createClaimedTask(board);
  const storeA = new CheckpointStore({ dataDir });
  const storeB = new CheckpointStore({ dataDir });
  try {
    const writes = [];
    for (let i = 0; i < 20; i++) {
      const targetStore = i % 2 === 0 ? storeA : storeB;
      writes.push(
        Promise.resolve().then(() =>
          targetStore.save({
            clientId: ownerClientId,
            task,
            source: i % 2 === 0 ? "mcp" : "codex",
            trigger: "progress",
            note: `concurrent write #${i}`,
            completed: [`item-${i}`],
          }),
        ),
      );
    }
    const results = await Promise.all(writes);
    const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
    assert.deepEqual(
      seqs,
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  } finally {
    storeA.close();
    storeB.close();
  }
});

test("save, interrupt, list, and recover never commit or overwrite uncommitted worktree code", (t) => {
  const { board, store } = setupRepoAndBoard(t);
  const task = createClaimedTask(board);
  const dir = task.directory;
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  // Create staged, unstaged, and untracked uncommitted changes
  const stagedPath = path.join(dir, "staged.txt");
  const unstagedPath = path.join(dir, "tracked.txt");
  const untrackedPath = path.join(dir, "untracked.txt");
  fs.writeFileSync(stagedPath, "staged content v1\n", "utf8");
  git("add", "staged.txt");
  fs.writeFileSync(unstagedPath, "initial line\nunstaged local edit\n", "utf8");
  fs.writeFileSync(untrackedPath, "untracked draft\n", "utf8");

  const headBefore = git("rev-parse", "HEAD").trim();
  const statusBefore = git("status", "--porcelain=v1");

  const hooks = createCheckpointHooks(store, { throwOnError: true });
  hooks.onWebUpdate({ task, who: ownerActor, action: "progress", note: "mid-work" });
  hooks.onInterrupt({ task, who: "system", source: "system", reason: "unexpected stop" });
  store.list({ clientId: ownerClientId, task });
  const recovered = store.recover({ clientId: ownerClientId, task });

  assert.equal(git("rev-parse", "HEAD").trim(), headBefore);
  assert.equal(git("status", "--porcelain=v1"), statusBefore);
  assert.equal(fs.readFileSync(stagedPath, "utf8"), "staged content v1\n");
  assert.equal(fs.readFileSync(unstagedPath, "utf8"), "initial line\nunstaged local edit\n");
  assert.equal(fs.readFileSync(untrackedPath, "utf8"), "untracked draft\n");
  assert.deepEqual(recovered.worktree.staged, ["staged.txt"]);
  assert.deepEqual(recovered.worktree.unstaged, ["tracked.txt"]);
  assert.deepEqual(recovered.worktree.untracked, ["untracked.txt"]);
});

test("OAuth identity, task ownership, parameter validation, and legacy board compatibility", (t) => {
  const { board, store } = setupRepoAndBoard(t);
  const openTask = board.create(ownerActor, { project: PROJECT, title: "Open task", requestId: "open-1" });

  // Unauthenticated / unknown client rejected
  assert.throws(() => store.save({ clientId: "unknown", task: openTask, note: "x" }), /OAuth client required/);
  assert.throws(() => store.save({ who: "system", task: openTask, source: "mcp", note: "x" }), /OAuth client required/);
  assert.throws(() => store.list({ who: "not-a-valid-actor", taskId: openTask.id }), /OAuth client required/);

  // Unclaimed task cannot be checkpointed by user
  assert.throws(() => store.save({ clientId: ownerClientId, task: openTask, note: "x" }), /must be claimed/);

  const claimed = board.update(ownerActor, { id: openTask.id, rev: openTask.rev, action: "claim" });

  // Non-owner cannot save checkpoint or recover with requireOwner=true
  assert.throws(
    () => store.save({ clientId: otherClientId, task: claimed, note: "hijack" }),
    /Only the current task owner/,
  );
  assert.throws(
    () => store.recover({ clientId: otherClientId, task: claimed, requireOwner: true }),
    /Only the current task owner/,
  );

  // Authenticated non-owner can read/recover shared checkpoint when requireOwner=false
  const noCp = store.recover({ clientId: otherClientId, task: claimed });
  assert.equal(noCp.status, "no_checkpoint");

  // Parameter validation rejects invalid UUID, percent out of range, unknown fields
  assert.throws(() => store.save({ clientId: ownerClientId, task: claimed, taskId: "bad-id" }));
  assert.throws(() =>
    store.save({ clientId: ownerClientId, task: claimed, progress: { percent: 150 } }),
  );
  assert.throws(() =>
    store.save({ clientId: ownerClientId, task: claimed, unexpectedField: 123 }),
  );

  // Legacy task row without `spec` continues working alongside CheckpointStore
  board.db.prepare("UPDATE tasks SET body = json_remove(body, '$.spec') WHERE id = ?").run(claimed.id);
  const legacyTask = board.get(claimed.id);
  assert.equal(legacyTask.spec.execution, "auto");
  const cp = store.save({ clientId: ownerClientId, task: legacyTask, note: "legacy compatible" });
  assert.equal(cp.seq, 1);
  assert.ok(checkpointToolSchemas.save.taskId);
  assert.ok(checkpointToolSchemas.list.limit);
  assert.ok(checkpointToolSchemas.recover.requireOwner);
  assert.equal(inspectWorktree(null).status, "missing");
});
