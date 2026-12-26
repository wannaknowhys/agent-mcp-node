import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import {
  CheckpointStore,
  createCheckpointHooks,
  inspectWorktree,
  inspectWorktreeAsync,
  parseCachedRawDiff,
  parsePorcelainStatus,
} from "../src/collab/checkpoint.mjs";

const OWNER_CLIENT = "client-cp-fp-owner";
const OWNER_ACTOR = actor(OWNER_CLIENT);

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initTempRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cp-fp-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(root, "alpha.txt"), "hello-1111\n");
  fs.writeFileSync(path.join(root, "rename-src.txt"), "rename-body\n");
  fs.writeFileSync(path.join(root, "staged-edit.txt"), "base-line\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "initial"]);
  return root;
}

function setupBoard(t, repoRoot) {
  const dataDir = path.join(os.tmpdir(), `mcp-cp-fp-data-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const board = new Board(
    { rootDir: repoRoot, dataDir },
    { models: async () => [], run: async () => ({ result: "ok" }) },
  );
  const store = new CheckpointStore({ db: board.db });
  t.after(() => {
    store.close();
    board.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { board, store };
}

test("same-path same-length rewrite is detected as modifiedSinceCheckpoint, never unchanged", (t) => {
  const repo = initTempRepo(t);
  const { board, store } = setupBoard(t, repo);
  const created = board.create(OWNER_ACTOR, { project: PROJECT, requestId: "fp-same-len", title: "Same length" });
  const claimed = board.update(OWNER_ACTOR, { id: created.id, rev: created.rev, action: "claim" });

  // Modify alpha.txt (length 11 bytes: "hello-1111\n" -> "hello-2222\n")
  const alphaPath = path.join(claimed.directory, "alpha.txt");
  fs.writeFileSync(alphaPath, "hello-2222\n");
  const cp1 = store.save({
    who: OWNER_ACTOR,
    task: claimed,
    source: "mcp",
    trigger: "manual",
    note: "before same-length rewrite",
  });
  assert.equal(cp1.payload.modifiedFiles.fingerprints["alpha.txt"].status, "hashed");
  const digest1 = cp1.payload.modifiedFiles.fingerprints["alpha.txt"].digest;

  // Rewrite with exact same byte length (11 bytes)
  fs.writeFileSync(alphaPath, "hello-3333\n");
  const rec = store.recover({ who: OWNER_ACTOR, task: claimed });
  assert.ok(rec.worktreeDiff.modifiedSinceCheckpoint.includes("alpha.txt"));
  assert.ok(!rec.worktreeDiff.unchanged.includes("alpha.txt"));
  assert.equal(rec.worktreeDiff.details["alpha.txt"].reason, "content_changed");
  assert.notEqual(rec.worktree.fingerprints["alpha.txt"].digest, digest1);
  // Read-only guarantee: file content unchanged by recover()
  assert.equal(fs.readFileSync(alphaPath, "utf8"), "hello-3333\n");
});

test("classifies staged-then-modified, rename, untracked, directory folding, size/count limits, and legacy checkpoints", (t) => {
  const repo = initTempRepo(t);
  const { board, store } = setupBoard(t, repo);
  const created = board.create(OWNER_ACTOR, { project: PROJECT, requestId: "fp-classes", title: "Classes" });
  const claimed = board.update(OWNER_ACTOR, { id: created.id, rev: created.rev, action: "claim" });
  const dir = claimed.directory;

  // 1. Staged then modified (MM)
  const sePath = path.join(dir, "staged-edit.txt");
  fs.writeFileSync(sePath, "staged-version\n");
  git(dir, ["add", "staged-edit.txt"]);
  fs.writeFileSync(sePath, "unstaged-after-stage\n");

  // 2. Rename (R )
  git(dir, ["mv", "rename-src.txt", "rename-dst.txt"]);

  // 3. Untracked file
  fs.writeFileSync(path.join(dir, "secret-note.txt"), "OPENAI_API_KEY=sk-test-fake-0123456789abcdef\n");

  // 4. Untracked directory (folded by git status --porcelain=v1 -z)
  fs.mkdirSync(path.join(dir, "folded-dir"), { recursive: true });
  fs.writeFileSync(path.join(dir, "folded-dir", "inside.txt"), "nested\n");

  // 5. Oversized file (exceeds custom maxFileBytes in inspectWorktree)
  fs.writeFileSync(path.join(dir, "big.bin"), "x".repeat(4096));

  const wt = inspectWorktree(dir, { maxFileBytes: 1024 });
  assert.equal(wt.status, "collected");
  assert.ok(wt.staged.includes("staged-edit.txt"));
  assert.ok(wt.unstaged.includes("staged-edit.txt"));
  assert.equal(wt.fingerprints["staged-edit.txt"].gitStatus, "MM");
  assert.ok(wt.fingerprints["staged-edit.txt"].indexOid, "staged entry should record indexOid");

  assert.ok(wt.renames.some((r) => r.from === "rename-src.txt" && r.to === "rename-dst.txt"));
  assert.equal(wt.fingerprints["rename-dst.txt"].renamed, true);
  assert.equal(wt.fingerprints["rename-dst.txt"].from, "rename-src.txt");

  assert.equal(wt.fingerprints["secret-note.txt"].untracked, true);
  assert.equal(wt.fingerprints["secret-note.txt"].status, "hashed");
  assert.ok(!JSON.stringify(wt).includes("sk-test-fake-0123456789abcdef"), "must never store raw file contents or secrets");

  assert.equal(wt.fingerprints["folded-dir/"].status, "directory_folded");
  assert.equal(wt.fingerprints["big.bin"].status, "too_large");

  // Count limit
  const limited = inspectWorktree(dir, { maxFiles: 1 });
  const statuses = Object.values(limited.fingerprints).map((f) => f.status);
  assert.ok(statuses.includes("limit_exceeded"));

  // Legacy checkpoint without fingerprints -> marked unknown, NOT unchanged
  const cp = store.save({ who: OWNER_ACTOR, task: claimed, source: "mcp", trigger: "manual", note: "save then strip fp" });
  const row = board.db.prepare("SELECT body FROM checkpoints WHERE id=?").get(cp.id);
  const legacyBody = JSON.parse(row.body);
  delete legacyBody.modifiedFiles.fingerprints;
  board.db.prepare("UPDATE checkpoints SET body=? WHERE id=?").run(JSON.stringify(legacyBody), cp.id);

  const rec = store.recover({ who: OWNER_ACTOR, task: claimed });
  assert.ok(rec.worktreeDiff.unknown.includes("secret-note.txt"));
  assert.equal(rec.worktreeDiff.details["secret-note.txt"].reason, "legacy_no_fingerprint");
  assert.ok(!rec.worktreeDiff.unchanged.includes("secret-note.txt"));

  // Parser unit checks
  const parsed = parsePorcelainStatus("RM new.txt\0old.txt\0?? dir/\0");
  assert.deepEqual(parsed.staged, ["new.txt"]);
  assert.deepEqual(parsed.unstaged, ["new.txt"]);
  assert.deepEqual(parsed.untracked, ["dir/"]);
  assert.equal(parsed.renames[0].from, "old.txt");
  const oids = parseCachedRawDiff(":100644 100644 1111111 2222222 R100\0old.txt\0new.txt\0");
  assert.equal(oids.get("new.txt"), "2222222");
});

test("onWebHeartbeat detects same-path same-length content change and inspectWorktreeAsync matches sync", async (t) => {
  const repo = initTempRepo(t);
  const { board, store } = setupBoard(t, repo);
  let now = 1_700_000_000_000;
  const hooks = createCheckpointHooks(store, { clock: () => now, throttleMs: 0 });
  const created = board.create(OWNER_ACTOR, { project: PROJECT, requestId: "fp-hb", title: "Heartbeat fp" });
  const claimed = board.update(OWNER_ACTOR, { id: created.id, rev: created.rev, action: "claim" });

  const filePath = path.join(claimed.directory, "alpha.txt");
  fs.writeFileSync(filePath, "alpha-1111\n");
  const first = hooks.onWebHeartbeat({ who: OWNER_ACTOR, task: claimed });
  assert.equal(first.ok, true);
  assert.ok(first.checkpoint);

  // No change -> skipped
  const same = hooks.onWebHeartbeat({ who: OWNER_ACTOR, task: claimed });
  assert.equal(same.skipped, true);

  // Same-length rewrite -> MUST save a new checkpoint
  now += 5000;
  fs.writeFileSync(filePath, "alpha-2222\n");
  const changed = hooks.onWebHeartbeat({ who: OWNER_ACTOR, task: claimed });
  assert.equal(changed.ok, true);
  assert.ok(changed.checkpoint);

  const syncWt = inspectWorktree(claimed.directory);
  const asyncWt = await inspectWorktreeAsync(claimed.directory);
  assert.equal(asyncWt.status, "collected");
  assert.deepEqual(asyncWt.all, syncWt.all);
  assert.equal(asyncWt.fingerprints["alpha.txt"].digest, syncWt.fingerprints["alpha.txt"].digest);
});

test("failed live worktree inspection marks previously changed files unknown, not removed", t => {
  const repo=initTempRepo(t);
  const {board,store}=setupBoard(t,repo);
  const task=board.create(OWNER_ACTOR,{project:PROJECT,title:"Unknown inventory",requestId:"unknown-inventory"});
  const claimed=board.update(OWNER_ACTOR,{id:task.id,rev:task.rev,action:"claim"});
  fs.writeFileSync(path.join(claimed.directory,"alpha.txt"),"changed");
  store.save({who:OWNER_ACTOR,task:claimed,source:"mcp",trigger:"manual",note:"before"});
  const recovery=store.recover({who:OWNER_ACTOR,task:claimed,directory:path.join(claimed.directory,"missing-dir")});
  assert.equal(recovery.worktree.status,"missing");
  assert.deepEqual(recovery.worktreeDiff.removedSinceCheckpoint,[]);
  assert.ok(recovery.worktreeDiff.unknown.includes("alpha.txt"));
});

test("fingerprint map preserves special filename and redacts token-like filename keys", t => {
  const repo=initTempRepo(t);
  const {board,store}=setupBoard(t,repo);
  const task=board.create(OWNER_ACTOR,{project:PROJECT,title:"Fingerprint keys",requestId:"fingerprint-keys"});
  const claimed=board.update(OWNER_ACTOR,{id:task.id,rev:task.rev,action:"claim"});
  const tokenName="sk-0123456789abcdefghijk";
  fs.writeFileSync(path.join(claimed.directory,"__proto__"),"one");
  fs.writeFileSync(path.join(claimed.directory,tokenName),"two");
  const cp=store.save({who:OWNER_ACTOR,task:claimed,source:"mcp",trigger:"manual",note:"fingerprint keys"});
  assert.equal(cp.payload.modifiedFiles.fingerprints["__proto__"].status,"hashed");
  assert.ok(!JSON.stringify(cp).includes(tokenName));
  assert.ok(Object.hasOwn(cp.payload.modifiedFiles.fingerprints,"[REDACTED]"));
});
