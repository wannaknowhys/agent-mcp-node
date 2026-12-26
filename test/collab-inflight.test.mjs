// P0-04 regression tests: in-flight uploads / direct shells bound to a lease
// generation must not overwrite results across handoff, expiry, same-client
// reconnect, target redirection, or server restart.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { WorktreeWriteGuard, createSecureStopVerifier } from "../src/collab/lease-guard.mjs";
import { Workspace } from "../src/tools/workspace.mjs";
import { TransferStore } from "../src/tools/transfer.mjs";
import { ShellRunner } from "../src/tools/shell.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";
import { createShutdownCoordinator } from "../src/shutdown.mjs";
import { recoverUnidentifiedPreviousShell } from "../src/collab/lease-inflight.mjs";

const a = actor("a"), b = actor("b");
const authA = { mode: "oauth", clientId: "a" };
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function setup(t, { leaseMs = 600_000 } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "collab-inflight-"));
  const rootDir = path.join(base, PROJECT), dataDir = path.join(base, "data");
  fs.mkdirSync(rootDir);
  const git = (...args) => execFileSync("git", args, { cwd: rootDir, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=test@example.org", "-c", "user.name=Test", "commit", "-m", "fixture", "--allow-empty");
  let now = 1_000_000;
  const config = { rootDir, dataDir };
  const boards = [];
  const makeBoard = () => {
    const board = new Board(config, { clock: () => now, leaseMs });
    boards.push(board);
    return board;
  };
  const board = makeBoard();
  const task = board.update(a, {
    ...board.create(a, { project: PROJECT, title: "inflight", requestId: "k1" }),
    action: "claim",
  });
  const stores = [];
  t.after(() => {
    for (const s of stores) s.close();
    for (const bd of boards) { try { bd.close(); } catch {} }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return {
    base, rootDir, dataDir, config, board, task, makeBoard, stores,
    time: (n) => { now = n; },
    now: () => now,
  };
}

function makeTransfer(ctx, guard) {
  const workspace = new Workspace(ctx.rootDir, true, { guard });
  const staging = path.join(ctx.base, "staging");
  const store = new TransferStore(workspace, staging, { uploadGuard: guard });
  ctx.stores.push(store);
  return { workspace, store, staging };
}

async function serveTransfer(t, store, authStore = null) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    store.handleHttpRequest(req, res, url.pathname, { authStore }).catch(() => {
      if (!res.headersSent) { res.writeHead(500); res.end(); }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function issueUpload(ctx, guard, store, target, content, family = null) {
  const binding = guard.authorizeUpload(target, { auth: authA });
  const grant = await store.issue(
    "upload",
    [{ path: target, size: content.length, sha256: sha(content) }],
    family,
    { bindings: [binding] },
  );
  return { binding, grant, file: grant.files[0] };
}

function postUpload(baseUrl, grant, file, content) {
  return fetch(`${baseUrl}${file.url}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${grant.bearer}`, "Content-Length": String(content.length) },
    body: content,
  });
}

function partialUpload(baseUrl, grant, file, content, firstBytes) {
  const url = new URL(`${baseUrl}${file.url}`);
  let resolveResponse;
  const response = new Promise((r) => { resolveResponse = r; });
  const req = http.request({
    hostname: url.hostname, port: url.port, path: url.pathname, method: "POST",
    headers: { Authorization: `Bearer ${grant.bearer}`, "Content-Length": String(content.length) },
  }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolveResponse({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
  });
  req.write(content.subarray(0, firstBytes));
  return {
    response,
    async finish() {
      req.end(content.subarray(firstBytes));
      return response;
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 60));

test("upload in flight blocks handoff; commit lands; then handoff succeeds", async (t) => {
  const ctx = setup(t);
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const { store } = makeTransfer(ctx, guard);
  const baseUrl = await serveTransfer(t, store);
  const target = path.join(ctx.task.directory, "up.bin");
  const content = Buffer.from("hello-inflight-world");
  const { grant, file } = await issueUpload(ctx, guard, store, target, content);

  const pending = partialUpload(baseUrl, grant, file, content, 5);
  await tick();
  assert.equal(ctx.board.inflightStore.listActive(ctx.task.id).length, 1);
  assert.throws(
    () => ctx.board.update(a, { ...ctx.task, action: "handoff", note: "x" }),
    /in-flight/,
  );
  const res = await pending.finish();
  assert.equal(res.status, 200, res.body);
  assert.equal(fs.readFileSync(target, "utf8"), content.toString());
  assert.equal(ctx.board.inflightStore.listActive(ctx.task.id).length, 0);
  const open = ctx.board.update(a, { ...ctx.task, action: "handoff", note: "ready" });
  assert.equal(open.state, "open");
});

test("lease expiry during upload rejects commit, cleans staging, preserves target", async (t) => {
  const ctx = setup(t, { leaseMs: 1000 });
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const { store, staging } = makeTransfer(ctx, guard);
  const baseUrl = await serveTransfer(t, store);
  const target = path.join(ctx.task.directory, "keep.txt");
  fs.writeFileSync(target, "original");
  const content = Buffer.from("stale-overwrite-attempt");
  const { grant, file } = await issueUpload(ctx, guard, store, target, content);

  const pending = partialUpload(baseUrl, grant, file, content, 5);
  await tick();
  ctx.time(ctx.now() + 2000); // lease expires mid-upload
  const res = await pending.finish();
  assert.equal(res.status, 409, res.body);
  assert.equal(fs.readFileSync(target, "utf8"), "original");
  assert.equal(ctx.board.inflightStore.listActive(ctx.task.id).length, 0);
  const leftovers = fs.existsSync(staging)
    ? fs.readdirSync(staging, { recursive: true }).filter((f) => String(f).endsWith(".part"))
    : [];
  assert.deepEqual(leftovers, []);
});

test("old generation upload cannot commit after handoff + reclaim (incl. same client)", async (t) => {
  const ctx = setup(t);
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const { store } = makeTransfer(ctx, guard);
  const baseUrl = await serveTransfer(t, store);
  const target = path.join(ctx.task.directory, "gen.txt");
  fs.writeFileSync(target, "v1");
  const content = Buffer.from("old-generation");
  const { grant, file } = await issueUpload(ctx, guard, store, target, content);

  // Simulate the race already lost: handoff, then same client reclaims with
  // a fresh generation and writes newer results.
  const open = ctx.board.update(a, { ...ctx.task, action: "handoff", note: "x" });
  const reclaimed = ctx.board.update(a, { ...open, action: "claim" });
  assert.notEqual(reclaimed.lease.generation, ctx.task.lease.generation);
  fs.writeFileSync(target, "v2-newer");

  const res = await postUpload(baseUrl, grant, file, content);
  assert.equal(res.status, 409);
  assert.equal(fs.readFileSync(target, "utf8"), "v2-newer");
});

test("target redirection after issue is rejected at commit gate", async (t) => {
  const ctx = setup(t);
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const { store } = makeTransfer(ctx, guard);
  const baseUrl = await serveTransfer(t, store);
  const real1 = path.join(ctx.task.directory, "real1");
  const real2 = path.join(ctx.task.directory, "real2");
  fs.mkdirSync(real1); fs.mkdirSync(real2);
  const link = path.join(ctx.task.directory, "link");
  fs.symlinkSync(real1, link, process.platform === "win32" ? "junction" : "dir");
  const target = path.join(link, "redir.txt");
  const content = Buffer.from("redirected");
  const { grant, file } = await issueUpload(ctx, guard, store, target, content);

  fs.rmSync(link, { recursive: true, force: true });
  fs.symlinkSync(real2, link, process.platform === "win32" ? "junction" : "dir");

  const res = await postUpload(baseUrl, grant, file, content);
  assert.equal(res.status, 409);
  assert.equal(fs.existsSync(path.join(real2, "redir.txt")), false);
  assert.equal(fs.existsSync(path.join(real1, "redir.txt")), false);
});

test("grant family invalidation during upload rejects commit", async (t) => {
  const ctx = setup(t);
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const { store } = makeTransfer(ctx, guard);
  let familyActive = true;
  const authStore = { activeFamily: () => familyActive, verifyBearer: () => null };
  const baseUrl = await serveTransfer(t, store, authStore);
  const target = path.join(ctx.task.directory, "fam.txt");
  const content = Buffer.from("family-bound");
  const { grant, file } = await issueUpload(ctx, guard, store, target, content, "fam-1");

  const pending = partialUpload(baseUrl, grant, file, content, 4);
  await tick();
  familyActive = false;
  const res = await pending.finish();
  assert.equal(res.status, 409, res.body);
  assert.equal(fs.existsSync(target), false);
});

test("non-task upload stays compatible without binding", async (t) => {
  const ctx = setup(t);
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const { store } = makeTransfer(ctx, guard);
  const baseUrl = await serveTransfer(t, store);
  const target = path.join(ctx.rootDir, "plain.txt");
  const content = Buffer.from("plain-upload");
  const { binding, grant, file } = await issueUpload(ctx, guard, store, target, content);
  assert.equal(binding, null);
  const res = await postUpload(baseUrl, grant, file, content);
  assert.equal(res.status, 200);
  assert.equal(fs.readFileSync(target, "utf8"), "plain-upload");
});

test("direct shell in task worktree registers in-flight and blocks handoff until done", async (t) => {
  const ctx = setup(t);
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const workspace = new Workspace(ctx.rootDir, true, { guard });
  const runner = new ShellRunner(workspace, { inflightTracker: guard });
  fs.writeFileSync(path.join(ctx.task.directory, "sleep.mjs"), "setTimeout(()=>{}, Number(process.argv[2]||1000));");
  const running = runner.run(
    { command: "node sleep.mjs 1800", workdir: ctx.task.directory, timeout: 20000 },
    { auth: authA },
  );
  await tick();
  const active = ctx.board.inflightStore.listActive(ctx.task.id);
  assert.equal(active.length, 1);
  assert.equal(active[0].kind, "shell");
  assert.ok(active[0].pid > 0);
  assert.throws(
    () => ctx.board.update(a, { ...ctx.task, action: "handoff", note: "x" }),
    /in-flight/,
  );
  await running;
  assert.equal(ctx.board.inflightStore.listActive(ctx.task.id).length, 0);
  assert.equal(ctx.board.update(a, { ...ctx.task, action: "handoff", note: "done" }).state, "open");
});

test("shell timeout kills tree, records timeout, releases handoff", async (t) => {
  const ctx = setup(t);
  const guard = new WorktreeWriteGuard(ctx.board, actor);
  const workspace = new Workspace(ctx.rootDir, true, { guard });
  const runner = new ShellRunner(workspace, { inflightTracker: guard });
  fs.writeFileSync(path.join(ctx.task.directory, "sleep.mjs"), "setTimeout(()=>{}, Number(process.argv[2]||1000));");
  const out = await runner.run(
    { command: "node sleep.mjs 30000", workdir: ctx.task.directory, timeout: 1000 },
    { auth: authA },
  );
  assert.match(out.content[0].text, /timed out/);
  const records = ctx.board.db
    .prepare("SELECT state FROM inflight_operations WHERE task = ?")
    .all(ctx.task.id);
  assert.deepEqual(records.map((r) => r.state), ["timeout"]);
  assert.equal(ctx.board.update(a, { ...ctx.task, action: "handoff", note: "done" }).state, "open");
});

test("alive shell tree blocks same-client reconnect takeover; verified stopped allows it", async (t) => {
  const ctx = setup(t, { leaseMs: 1000 });
  const startTime = "2026-12-26T00:00:00.000Z";
  let processes = [{ pid: 424242, ppid: 1, startTime, name: "pwsh.exe" }];
  const inspector = { snapshot: () => ({ verifiable: true, processes }) };
  ctx.board._inflightInspector = inspector;
  ctx.board.inflightStore.begin({
    taskId: ctx.task.id, owner: a, generation: ctx.task.lease.generation,
    kind: "shell", target: ctx.task.directory, pid: 424242, processStartTime: startTime,
  });
  ctx.time(ctx.now() + 2000); // lease expired
  const verify = createSecureStopVerifier(ctx.board, null, { processInspector: inspector });
  const proof = await verify({ ...ctx.task, requestedBy: a });
  assert.equal(proof.executorStopped, false);
  assert.equal(proof.reason, "inflight_operations_active");

  processes = []; // tree verifiably stopped
  const proof2 = await verify({ ...ctx.task, requestedBy: a });
  assert.equal(proof2.executorStopped, true);
  assert.equal(ctx.board.inflightStore.listActive(ctx.task.id).length, 0);
});

test("restart: previous-instance shell still recognized; upload record pruned", async (t) => {
  const ctx = setup(t);
  const startTime = "2026-12-26T00:00:00.000Z";
  ctx.board.inflightStore.begin({
    taskId: ctx.task.id, owner: a, generation: ctx.task.lease.generation,
    kind: "shell", target: ctx.task.directory, pid: 434343, processStartTime: startTime,
  });
  ctx.board.inflightStore.begin({
    taskId: ctx.task.id, owner: a, generation: ctx.task.lease.generation,
    kind: "upload", target: path.join(ctx.task.directory, "x.bin"),
  });
  ctx.board.close();
  const reopened = ctx.makeBoard();
  assert.notEqual(reopened.inflightStore.instanceId, ctx.board.inflightStore.instanceId);
  let processes = [{ pid: 434343, ppid: 1, startTime, name: "pwsh.exe" }];
  reopened._inflightInspector = { snapshot: () => ({ verifiable: true, processes }) };
  const task = reopened.get(ctx.task.id);
  assert.throws(() => reopened.assertNoInflight(task, "handoff"), /in-flight/);
  // Upload record from dead instance was pruned; only the shell blocks.
  const active = reopened.inflightStore.listActive(ctx.task.id);
  assert.deepEqual(active.map((op) => op.kind), ["shell"]);
  processes = [];
  reopened.assertNoInflight(task, "handoff"); // now verified stopped
  assert.equal(reopened.inflightStore.listActive(ctx.task.id).length, 0);
});

test("detached grandchild keeps record active until verified stopped", async (t) => {
  const ctx = setup(t);
  const startTime = "2026-12-26T00:00:00.000Z";
  let processes = [
    { pid: 515151, ppid: 1, startTime, name: "node.exe" },
  ];
  const inspector = { snapshot: () => ({ verifiable: true, processes }) };
  const guard = new WorktreeWriteGuard(ctx.board, actor, { processInspector: inspector });
  const handle = ctx.board.inflightStore.begin({
    taskId: ctx.task.id, owner: a, generation: ctx.task.lease.generation,
    kind: "shell", target: ctx.task.directory, pid: 515150, processStartTime: startTime,
    children: [{ pid: 515151, ppid: 515150, startTime, name: "node.exe" }],
  });
  guard.finishShell([handle], {});
  assert.equal(ctx.board.inflightStore.listActive(ctx.task.id).length, 1);
  processes = [];
  ctx.board._inflightInspector = inspector;
  ctx.board.assertNoInflight(ctx.task, "handoff");
  assert.equal(ctx.board.inflightStore.listActive(ctx.task.id).length, 0);
});

test("drain saves a checkpoint and refuses shutdown while a background task operation is active", async t => {
  const ctx = setup(t);
  const integration = attachIntegration(ctx.board);
  const operation = ctx.board.inflightStore.begin({
    taskId: ctx.task.id, generation: ctx.task.lease.generation, owner: ctx.task.owner, kind: "shell",
    pid: 434343, processStartTime: "start"
  });
  let processes = [{pid:434343,ppid:1,startTime:"start",name:"pwsh.exe"}];
  ctx.board._inflightInspector = {snapshot:()=>({verifiable:true,processes})};
  let closed = false;
  const shutdown = createShutdownCoordinator({
    drainTimeoutMs: 20, getActiveJobs:()=>ctx.board.countActiveWork(),
    onSaveProgress:()=>ctx.board.saveShutdownProgress(), onCloseServer:()=>{closed=true;}
  });
  const blocked = await shutdown.shutdown("test");
  assert.equal(blocked.state,"blocked");
  assert.equal(blocked.activeJobs,1);
  assert.equal(closed,false);
  assert.equal(ctx.board.get(ctx.task.id).state,"claimed");
  assert.match(integration.checkpoints.latestValid(ctx.task.id).checkpoint.payload.progress.summary,/Server drain requested/);
  processes = [];
  const stopped = await shutdown.shutdown("test");
  assert.equal(stopped.ok,true);
  assert.equal(closed,true);
  assert.equal(ctx.board.inflightStore.get(operation.id).state,"finished");
});


test("restart abandons browser artifacts but never blindly clears unidentified shell", t => {
  const ctx=setup(t);
  const input={taskId:ctx.task.id,owner:a,generation:ctx.task.lease.generation,target:ctx.task.directory};
  const download=ctx.board.inflightStore.begin({...input,kind:"browser-download"});
  const trace=ctx.board.inflightStore.begin({...input,kind:"browser-trace"});
  const shell=ctx.board.inflightStore.begin({...input,kind:"shell",pid:424242});
  ctx.board.close();
  const reopened=ctx.makeBoard();
  let processes=[];
  const inspector={snapshot:()=>({verifiable:true,processes})};
  reopened._inflightInspector=inspector;
  reopened.recoverStartup({inspector});
  assert.equal(reopened.inflightStore.get(download.id).state,"abandoned");
  assert.throws(()=>reopened.assertNoInflight(ctx.task,"handoff"),/in-flight/);
  assert.equal(reopened.inflightStore.get(trace.id).state,"abandoned");
  assert.equal(reopened.inflightStore.get(shell.id).state,"active");
  assert.throws(()=>recoverUnidentifiedPreviousShell(reopened.inflightStore,shell.id,inspector),/review required/);
  processes=[{pid:424242,ppid:1,startTime:"reused"}];
  const reviewed={verifiedStopped:true,worktreeReviewed:true};
  assert.throws(()=>recoverUnidentifiedPreviousShell(reopened.inflightStore,shell.id,inspector,reviewed),/still present/);
  processes=[];
  assert.equal(recoverUnidentifiedPreviousShell(reopened.inflightStore,shell.id,inspector,reviewed).state,"abandoned");
  reopened.assertNoInflight(ctx.task,"handoff");
});

test("shell identity captured at attach, reused PID cannot replace root or add unrelated children", t => {
  const ctx=setup(t);
  let processes=[{pid:55111,ppid:process.pid,startTime:"original",name:"shell"},
    {pid:55112,ppid:55111,startTime:"child",name:"node"}];
  const guard=new WorktreeWriteGuard(ctx.board,actor,{processInspector:{snapshot:()=>({verifiable:true,processes})}});
  const handle=ctx.board.inflightStore.begin({taskId:ctx.task.id,owner:a,generation:ctx.task.lease.generation,kind:"shell"});
  guard.attachShellProcess([handle],55111);
  assert.equal(ctx.board.inflightStore.get(handle.id).processStartTime,"original");
  processes=[{pid:55111,ppid:process.pid,startTime:"reused",name:"shell"},
    {pid:55113,ppid:55111,startTime:"unrelated",name:"node"}];
  guard.refreshShellProcess([handle],55111);
  const record=ctx.board.inflightStore.get(handle.id);
  assert.equal(record.processStartTime,"original");
  assert.deepEqual(record.childPids.map(c=>c.pid),[55112]);
  guard.finishShell([handle]);
  assert.equal(ctx.board.inflightStore.get(handle.id).state,"finished");
});


test("offline shell recovery command refuses a live board lock", t => {
  const ctx=setup(t);
  const handle=ctx.board.inflightStore.begin({taskId:ctx.task.id,owner:a,generation:ctx.task.lease.generation,kind:"shell"});
  assert.throws(()=>execFileSync(process.execPath,["src/collab/lease-inflight.mjs","--recover-shell",ctx.board.home,handle.id,"--verified-stopped","--worktree-reviewed"],
    {stdio:["ignore","pipe","pipe"],encoding:"utf8"}), e=>/exclusive collaboration/.test(e.stderr));
  assert.equal(ctx.board.inflightStore.get(handle.id).state,"active");
});
