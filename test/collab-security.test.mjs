// Security & regression tests for verified Lease takeover, process-tree identity,
// and task worktree write ownership / lease / shell boundary protection.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";
import { createOsProcessInspector } from "../src/collab/lease-guard.mjs";
import { sessionIdentity } from "../src/collab/lease.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";

const IS_WIN = process.platform === "win32";
const fakeModels = [{ id: "codex-mini", efforts: ["medium", "high"], tier: "efficient" }];
const authA = { mode: "oauth", clientId: "sec-client-alpha", family: "sec-family-alpha" };
const authB = { mode: "oauth", clientId: "sec-client-beta", family: "sec-family-beta" };
const authC = { mode: "oauth", clientId: "sec-client-gamma", family: "sec-family-gamma" };
const whoA = actor(authA.clientId);
const whoB = actor(authB.clientId);
const whoC = actor(authC.clientId);

function setupRepo(t, boardOpts = {}, integrationOpts = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-sec-"));
  const rootDir = path.join(base, PROJECT);
  const dataDir = path.join(base, "data");
  fs.mkdirSync(rootDir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-m", "fixture", "--allow-empty");
  const config = { rootDir, dataDir };
  const boards = [];
  const createBoard = (overrideBoard = {}, overrideInt = {}) => {
    const board = new Board(config, {
      models: async () => fakeModels,
      run: async () => "ok",
      ...boardOpts,
      ...overrideBoard,
    });
    const integration = attachIntegration(board, {
      getCliStatus: async () => "available",
      getAccountKey: async () => "acct-sec-1",
      getUsage: async () => null,
      ...integrationOpts,
      ...overrideInt,
    });
    boards.push(board);
    return { board, integration };
  };
  const initial = createBoard();
  t.after(() => {
    for (const b of boards) b.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return { ...initial, createBoard, config, base, rootDir, dataDir };
}

test("negative proofs: Web AI expiry, post-restart missing memory, and erroneous markExited all reject takeover", async (t) => {
  let now = 10_000;
  let procs = [];
  const inspector = { snapshot: () => ({ verifiable: true, processes: procs }) };

  const { board, integration, createBoard } = setupRepo(
    t,
    { clock: () => now, leaseMs: 100 },
    { processInspector: inspector },
  );

  // --- Scenario 1 (Old Bug 1): Web AI task expires -> another client MUST be rejected ---
  const tWeb = board.create(whoA, { project: PROJECT, title: "Web AI task", requestId: "neg-web-1" });
  const cWeb = board.update(whoA, { id: tWeb.id, rev: tWeb.rev, action: "claim" });
  const rWeb = await integration.route(authA, {
    id: cWeb.id,
    rev: cWeb.rev,
    complexity: "simple",
    reason: "Direct MCP edit",
  });
  now = 10_500; // Lease expired
  // Even with spoofed client proof flags, cross-client takeover of Web AI
  // MUST NOT be granted without owner-local approval.
  const approval = await integration.takeover(authB, {
    id: rWeb.id,
    rev: rWeb.rev,
    executorStopped: true,
    processTreeStopped: true,
  });
  assert.equal(approval.approvalRequired, true);
  assert.equal(board.get(rWeb.id).owner, whoA);

  // --- Scenario 2 (Old Bug 3): Erroneous markExited while process is STILL alive -> rejected ---
  const tMark = board.create(whoA, { project: PROJECT, title: "Erroneous markExited", requestId: "neg-mark-1" });
  const cMark = board.update(whoA, { id: tMark.id, rev: tMark.rev, action: "claim" });
  let resolveMark;
  board.run = (_task, _sig, hooks) => {
    procs = [{ pid: 61001, ppid: process.pid, startTime: "2026-12-26T00:10:00.000Z", name: "codex.exe" }];
    hooks.onSpawn({ pid: 61001 });
    return new Promise((r) => {
      resolveMark = r;
    });
  };
  await integration.route(authA, {
    id: cMark.id,
    rev: cMark.rev,
    complexity: "complex",
    model: "codex-mini",
    effort: "high",
    reason: "Start codex",
    prompt: "Run work",
  });
  await new Promise((r) => setImmediate(r));
  // Finish runner callback (transitions to review & calls markExited), while OS process 61001 is STILL alive!
  resolveMark("done");
  await new Promise((r) => setImmediate(r));
  const afterMark = board.get(cMark.id);
  assert.equal(afterMark.state, "review");
  integration.tracker.markExited(cMark.id, 61001);
  now = 12_000; // Lease expired
  await assert.rejects(
    integration.takeover(authB, { id: afterMark.id, rev: afterMark.rev }),
    /Stop not verified/,
  );

  // --- Scenario 3 (Old Bug 2): Server restart loses in-memory tracker while process is STILL alive -> rejected ---
  const tRestart = board.create(whoA, { project: PROJECT, title: "Restart persistence", requestId: "neg-restart-1" });
  const cRestart = board.update(whoA, { id: tRestart.id, rev: tRestart.rev, action: "claim" });
  const dirtyFile = path.join(cRestart.directory, "dirty.txt");
  const untrackedFile = path.join(cRestart.directory, "untracked.txt");
  fs.writeFileSync(dirtyFile, "keep-dirty");
  fs.writeFileSync(untrackedFile, "keep-untracked");

  board.run = (_task, _sig, hooks) => {
    procs = [{ pid: 62001, ppid: process.pid, startTime: "2026-12-26T00:12:00.000Z", name: "codex.exe" }];
    hooks.onSpawn({ pid: 62001 });
    return new Promise(() => {}); // hangs until restart
  };
  await integration.route(authA, {
    id: cRestart.id,
    rev: cRestart.rev,
    complexity: "complex",
    model: "codex-mini",
    effort: "high",
    reason: "Will restart",
    prompt: "Start work",
  });
  await new Promise((r) => setImmediate(r));
  board.close();

  // Reopen server (fresh Board + fresh empty in-memory ProcessTracker!)
  const { board: reopened, integration: reopenedInt } = createBoard(
    { clock: () => now, leaseMs: 100 },
    { processInspector: inspector },
  );
  reopened.recoverStartup({ inspector });
  const interrupted = reopened.get(cRestart.id);
  assert.equal(interrupted.state, "interrupted");
  assert.match(reopened.inspect(interrupted.id).history[0].note, /stop not verified.*executor_process_alive/);
  now = 15_000; // Lease expired
  // Process 62001 is STILL alive in OS -> MUST be rejected even though in-memory tracker is empty!
  await assert.rejects(
    reopenedInt.takeover(authB, { id: interrupted.id, rev: interrupted.rev }),
    /Stop not verified/,
  );

  // Once OS confirms process 62001 actually exited -> legitimate takeover succeeds & preserves worktree!
  procs = [];
  const taken = await reopenedInt.takeover(authB, { id: interrupted.id, rev: interrupted.rev });
  assert.equal(taken.owner, whoB);
  assert.notEqual(taken.lease.generation, interrupted.lease.generation);
  assert.equal(taken.directory, cRestart.directory);
  assert.equal(fs.readFileSync(dirtyFile, "utf8"), "keep-dirty");
  assert.equal(fs.readFileSync(untrackedFile, "utf8"), "keep-untracked");
});

test("PID reuse, surviving child processes, OS inspection failure, and same-client reconnection", async (t) => {
  let now = 20_000;
  let snapResult = { verifiable: true, processes: [] };
  const inspector = { snapshot: () => snapResult };

  const { board, integration } = setupRepo(
    t,
    { clock: () => now, leaseMs: 100 },
    { processInspector: inspector },
  );

  // 1. PID reuse: original PID 71001 (startTime T1) exits, new unrelated process reuses PID 71001 (startTime T2)
  const tReuse = board.create(whoA, { project: PROJECT, title: "PID reuse", requestId: "edge-reuse-1" });
  const cReuse = board.update(whoA, { id: tReuse.id, rev: tReuse.rev, action: "claim" });
  snapResult = {
    verifiable: true,
    processes: [{ pid: 71001, ppid: process.pid, startTime: "2026-12-26T00:20:00.000Z", name: "codex.exe" }],
  };
  integration.tracker.track(cReuse.id, cReuse.lease.generation, { pid: 71001 }, whoA);
  now = 20_500;

  // Same PID + same startTime -> still alive -> rejected
  await assert.rejects(integration.takeover(authB, { id: cReuse.id, rev: cReuse.rev }), /Stop not verified/);

  // OS inspection failure -> fail closed -> rejected
  snapResult = { verifiable: false, processes: [], error: "wmi_timeout" };
  await assert.rejects(integration.takeover(authB, { id: cReuse.id, rev: cReuse.rev }), /Stop not verified/);

  // Same PID + DIFFERENT startTime (PID reused by unrelated OS process) -> original stopped -> takeover allowed!
  snapResult = {
    verifiable: true,
    processes: [{ pid: 71001, ppid: 4, startTime: "2026-12-26T00:25:00.000Z", name: "notepad.exe" }],
  };
  const reusedTakeover = await integration.takeover(authB, { id: cReuse.id, rev: cReuse.rev });
  assert.equal(reusedTakeover.owner, whoB);

  // 2. Surviving child process (parent exited, orphan child still alive) -> rejected until child exits
  const tChild = board.create(whoA, { project: PROJECT, title: "Surviving child", requestId: "edge-child-1" });
  const cChild = board.update(whoA, { id: tChild.id, rev: tChild.rev, action: "claim" });
  snapResult = {
    verifiable: true,
    processes: [
      { pid: 72001, ppid: process.pid, startTime: "2026-12-26T00:21:00.000Z", name: "codex.exe" },
      { pid: 72002, ppid: 72001, startTime: "2026-12-26T00:21:01.000Z", name: "node.exe" },
    ],
  };
  integration.tracker.track(cChild.id, cChild.lease.generation, { pid: 72001 }, whoA);
  now = 21_500;

  // Parent 72001 exited, but child 72002 is still alive -> MUST be rejected!
  snapResult = {
    verifiable: true,
    processes: [{ pid: 72002, ppid: 72001, startTime: "2026-12-26T00:21:01.000Z", name: "node.exe" }],
  };
  await assert.rejects(integration.takeover(authB, { id: cChild.id, rev: cChild.rev }), /Stop not verified/);

  // Child 72002 also exits -> concurrent race between B and C yields 1 winner
  snapResult = { verifiable: true, processes: [] };
  const race = await Promise.allSettled([
    integration.takeover(authB, { id: cChild.id, rev: cChild.rev }),
    integration.takeover(authC, { id: cChild.id, rev: cChild.rev }),
  ]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);

  // 3. Same-client reconnection: Web AI A reconnects to its own expired task -> allowed & preserves worktree
  const tSelf = board.create(whoA, { project: PROJECT, title: "Self reconnect", requestId: "edge-self-1" });
  const cSelf = board.update(whoA, { id: tSelf.id, rev: tSelf.rev, action: "claim" },
    sessionIdentity(authA.clientId, authA.family));
  const selfDirty = path.join(cSelf.directory, "self-wip.txt");
  fs.writeFileSync(selfDirty, "self-uncommitted");
  now = 22_500;
  // Another client B is not granted without owner approval
  assert.equal((await integration.takeover(authB, { id: cSelf.id, rev: cSelf.rev })).approvalRequired, true);
  // Same client A reconnects -> succeeds, rotates generation, preserves worktree
  const reconnected = await integration.takeover(authA, { id: cSelf.id, rev: cSelf.rev });
  assert.equal(reconnected.owner, whoA);
  assert.notEqual(reconnected.lease.generation, cSelf.lease.generation);
  assert.equal(fs.readFileSync(selfDirty, "utf8"), "self-uncommitted");

  // Same-client reconnection on a Codex task with a STILL-ALIVE process -> MUST still be rejected!
  snapResult = {
    verifiable: true,
    processes: [{ pid: 73001, ppid: process.pid, startTime: "2026-12-26T00:22:00.000Z", name: "codex.exe" }],
  };
  integration.tracker.track(reconnected.id, reconnected.lease.generation, { pid: 73001 }, whoA);
  now = 23_500;
  await assert.rejects(
    integration.takeover(authA, { id: reconnected.id, rev: reconnected.rev }),
    /Stop not verified/,
  );
});

test("real OS process inspector verifies live child process blocks takeover and exited child allows takeover", async (t) => {
  let now = 30_000;
  const realInspector = createOsProcessInspector();
  const { board, integration } = setupRepo(
    t,
    { clock: () => now, leaseMs: 100 },
    { processInspector: realInspector },
  );

  const task = board.create(whoA, { project: PROJECT, title: "Real OS proc", requestId: "real-os-1" });
  const claimed = board.update(whoA, { id: task.id, rev: task.rev, action: "claim" });

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
    windowsHide: true,
    stdio: "ignore",
  });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });

  // Track the real spawned child using the real OS inspector
  integration.tracker.track(claimed.id, claimed.lease.generation, child, whoA);
  const persisted = board.executionStore.get(claimed.id, claimed.lease.generation);
  assert.equal(persisted.pid, child.pid);
  assert.ok(persisted.processStartTime, "real OS inspector should capture process creation startTime");

  now = 30_500; // Expire lease while real child is still running
  await assert.rejects(
    integration.takeover(authB, { id: claimed.id, rev: claimed.rev }),
    /Stop not verified/,
  );

  // Kill real child and wait for exit
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;

  // Now real OS inspector proves process & tree stopped -> takeover succeeds
  const taken = await integration.takeover(authB, { id: claimed.id, rev: claimed.rev });
  assert.equal(taken.owner, whoB);
});

test("OAuth multi-client HTTP loopback enforces task worktree write/edit/patch/shell ownership, aliases, expiry, and non-collab compatibility", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-sec-http-"));
  const rootDir = path.join(base, PROJECT);
  const workDir = rootDir;
  fs.mkdirSync(rootDir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  fs.writeFileSync(path.join(rootDir, "normal.txt"), "normal-content\n", "utf8");
  git("add", "normal.txt");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-m", "init");

  const { config, authStore } = fixture(rootDir, workDir);
  const server = createHttpServer({
    config: {
      ...config,
      rootDir,
      work_dir: workDir,
      allow_outside_root: true, // Required so clients can address ../.agent-mcp-tasks/<id>
      collaboration: true,
    },
    authStore,
    audit: { log() {} },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    authStore.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });

  const tokenA = (await tokens(url)).access_token;
  const tokenB = (await tokens(url)).access_token;

  async function callRaw(token, name, args = {}) {
    const res = await fetch(url + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    return res.json();
  }

  async function callOk(token, name, args = {}) {
    const json = await callRaw(token, name, args);
    assert.ok(json.result && !json.result.isError, `${name} failed: ${JSON.stringify(json)}`);
    return json.result.content[0].text;
  }

  // Client A creates & claims a task
  const created = JSON.parse(
    await callOk(tokenA, "collab_create", {
      project: PROJECT,
      title: "Worktree write guard E2E",
      requestId: "http-guard-1",
    }),
  );
  const claimed = JSON.parse(
    await callOk(tokenA, "collab_update", {
      id: created.id,
      rev: created.rev,
      action: "claim",
    }),
  );
  const taskDir = claimed.directory;
  const targetFile = path.join(taskDir, "app.txt");

  // 1. Active owner A can write, edit, patch, and run safe foreground shell inside task worktree
  await callOk(tokenA, "write", { path: targetFile, content: "v1\n" });
  assert.equal(fs.readFileSync(targetFile, "utf8"), "v1\n");

  await callOk(tokenA, "edit", { path: targetFile, oldString: "v1", newString: "v2" });
  assert.equal(fs.readFileSync(targetFile, "utf8"), "v2\n");

  await callOk(tokenA, "patch", {
    patchText: `*** Begin Patch\n*** Update File: ${targetFile}\n@@\n-v2\n+v3\n*** End Patch`,
  });
  assert.equal(fs.readFileSync(targetFile, "utf8"), "v3\n");

  const ownerShell = await callOk(tokenA, "shell", { workdir: taskDir, command: "echo owner-ok" });
  assert.match(ownerShell, /owner-ok/);

  // Owner A CANNOT run background shell inside task worktree (unbounded by lease)
  const bgShell = await callRaw(tokenA, "shell", {
    workdir: taskDir,
    command: "echo bg-nope",
    background: true,
  });
  assert.equal(bgShell.result?.isError, true);
  assert.match(bgShell.result.content[0].text, /background shell execution is forbidden/i);

  // 2. Non-owner B is REJECTED across write, edit, patch (direct, relative, case alias, symlink/junction), and shell
  const bWrite = await callRaw(tokenB, "write", { path: targetFile, content: "hijack\n" });
  assert.equal(bWrite.result?.isError, true);
  assert.match(bWrite.result.content[0].text, /not the current owner/i);

  const bEdit = await callRaw(tokenB, "edit", { path: targetFile, oldString: "v3", newString: "hijack" });
  assert.equal(bEdit.result?.isError, true);

  // Relative path alias (../.agent-mcp-tasks/<id>/app.txt)
  const relAlias = path.join("..", ".agent-mcp-tasks", claimed.id, "app.txt");
  const bRelWrite = await callRaw(tokenB, "write", { path: relAlias, content: "rel-hijack\n" });
  assert.equal(bRelWrite.result?.isError, true);

  // Windows case-folded path alias
  if (IS_WIN) {
    const upperAlias = targetFile.toUpperCase();
    const bCaseWrite = await callRaw(tokenB, "write", { path: upperAlias, content: "case-hijack\n" });
    assert.equal(bCaseWrite.result?.isError, true);
  }

  // Symlink / Junction alias inside normal workspace pointing into A's task worktree
  const aliasLink = path.join(workDir, "sneaky-alias");
  fs.symlinkSync(taskDir, aliasLink, IS_WIN ? "junction" : "dir");
  const bLinkWrite = await callRaw(tokenB, "write", {
    path: path.join(aliasLink, "app.txt"),
    content: "junction-hijack\n",
  });
  assert.equal(bLinkWrite.result?.isError, true);

  // Cross-directory patch by B attempting to move a normal file into A's task worktree -> atomically rejected
  const normalSrc = path.join(workDir, "move-src.txt");
  fs.writeFileSync(normalSrc, "stay-here\n", "utf8");
  const bCrossPatch = await callRaw(tokenB, "patch", {
    patchText: `*** Begin Patch\n*** Update File: ${normalSrc}\n*** Move to: ${path.join(taskDir, "moved.txt")}\n@@\n stay-here\n*** End Patch`,
  });
  assert.equal(bCrossPatch.result?.isError, true);
  assert.equal(fs.existsSync(normalSrc), true);
  assert.equal(fs.existsSync(path.join(taskDir, "moved.txt")), false);

  // Non-owner B shell in task workdir -> rejected
  const bShellWorkdir = await callRaw(tokenB, "shell", { workdir: taskDir, command: "echo nope" });
  assert.equal(bShellWorkdir.result?.isError, true);

  // Non-owner B shell from workspace root referencing task worktree -> rejected
  const bShellCross = await callRaw(tokenB, "shell", {
    command: `echo hijacked > "${path.join(taskDir, "pwn.txt")}"`,
  });
  assert.equal(bShellCross.result?.isError, true);
  assert.equal(fs.existsSync(path.join(taskDir, "pwn.txt")), false);

  // Unconstrainable obfuscated / link-creating shell from workspace root -> rejected
  const bShellObf = await callRaw(tokenB, "shell", {
    command: "powershell -EncodedCommand ZQBjAGgAbwAgAGgAaQA=",
  });
  assert.equal(bShellObf.result?.isError, true);

  // Read remains allowed for inspection, and original file is completely untouched
  const bRead = await callOk(tokenB, "read", { path: targetFile });
  assert.match(bRead, /1: v3/);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "v3\n");

  // 3. Normal non-task workspace operations remain compatible for both clients
  await callOk(tokenB, "write", { path: path.join(workDir, "b-normal.txt"), content: "ok-b\n" });
  const normalShell = await callOk(tokenB, "shell", { command: "echo normal-shell-ok" });
  assert.match(normalShell, /normal-shell-ok/);

  // 4. Handoff / ownership transfer to B immediately blocks stale owner A and enables new owner B
  const handed = JSON.parse(
    await callOk(tokenA, "collab_update", {
      id: claimed.id,
      rev: claimed.rev,
      action: "handoff",
      note: "Handing off to B",
    }),
  );
  // While open (unowned), A can no longer write
  const staleAWrite = await callRaw(tokenA, "write", { path: targetFile, content: "stale-a\n" });
  assert.equal(staleAWrite.result?.isError, true);

  // B claims the task -> B can write, stale A remains blocked
  await callOk(tokenB, "collab_update", { id: handed.id, rev: handed.rev, action: "claim" });
  await callOk(tokenB, "write", { path: targetFile, content: "v4-by-b\n" });
  assert.equal(fs.readFileSync(targetFile, "utf8"), "v4-by-b\n");

  const staleAAfterB = await callRaw(tokenA, "edit", {
    path: targetFile,
    oldString: "v4-by-b",
    newString: "stale-a",
  });
  assert.equal(staleAAfterB.result?.isError, true);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "v4-by-b\n");
});
