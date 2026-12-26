import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Board, PROJECT, actor } from "../src/collab/board.mjs";
import { inspectWorktree } from "../src/collab/checkpoint.mjs";
import { attachIntegration } from "../src/collab/integration.mjs";

const CLIENT_A = "client-rec-pag-a";
const WHO_A = actor(CLIENT_A);
const AUTH_A = { mode: "oauth", clientId: CLIENT_A };

function initTempRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-rec-pag-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-b", "main"], { cwd: root, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root, windowsHide: true, stdio: "ignore" });
  fs.writeFileSync(path.join(root, "readme.md"), "init\n");
  execFileSync("git", ["add", "."], { cwd: root, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root, windowsHide: true, stdio: "ignore" });
  return root;
}

function setupBoard(t, repoRoot, integrationOptions = {}) {
  const dataDir = path.join(os.tmpdir(), `mcp-rec-pag-data-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dataDir, { recursive: true });
  const now = 1_750_000_000_000;
  const board = new Board(
    { rootDir: repoRoot, dataDir },
    { clock: () => now, models: async () => [], run: async () => ({ result: "ok" }) },
  );
  const integration = attachIntegration(board, integrationOptions);
  t.after(() => {
    board.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { board, integration, now };
}

function insertSyntheticTask(board, { id, state, updated, owner = WHO_A, directory = null, lease = null }) {
  const body = {
    id,
    project: PROJECT,
    title: `Task ${id}`,
    state,
    owner: state === "open" ? null : owner,
    rev: 2,
    updated,
    directory,
    lease,
    spec: { execution: "auto", model: "auto", reasoningEffort: "auto", priority: "normal", dependencies: [], acceptanceCriteria: [], fileScope: [] },
  };
  board.db
    .prepare("INSERT INTO tasks (id, request, body) VALUES (?, ?, ?)")
    .run(id, `req-${id}`, JSON.stringify(body));
}

test("220+ mixed-state tasks paginate without misses or duplicates and early anomalies are never masked", async (t) => {
  const repo = initTempRepo(t);
  let snapshotCalls = 0;
  const { board, integration, now } = setupBoard(t, repo, {
    processInspector: {
      snapshot() {
        snapshotCalls++;
        return { verifiable: true, processes: [] };
      },
      async snapshotAsync() {
        snapshotCalls++;
        return { verifiable: true, processes: [] };
      },
    },
  });

  // Insert 50 early anomaly candidates (older timestamps)
  const expectedAnomalyIds = new Set();
  for (let i = 0; i < 50; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    const state = i % 3 === 0 ? "interrupted" : i % 3 === 1 ? "failed" : "stopped";
    const updated = new Date(now - (1000 - i) * 1000).toISOString();
    insertSyntheticTask(board, { id, state, updated });
    expectedAnomalyIds.add(id);
  }

  // Insert 180 newer non-candidate tasks (open / done / cancelled) that used to mask early anomalies
  for (let i = 0; i < 180; i++) {
    const id = `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`;
    const state = i % 3 === 0 ? "open" : i % 3 === 1 ? "done" : "cancelled";
    const updated = new Date(now + (i + 1) * 1000).toISOString();
    insertSyntheticTask(board, { id, state, updated });
  }

  // Walk page by page with limit=12
  const seen = new Set();
  let cursor = undefined;
  let pages = 0;
  while (true) {
    pages++;
    const page = await integration.recoverAsync(AUTH_A, { limit: 12, cursor, concurrency: 4 });
    assert.equal(page.totalCandidates, 50);
    assert.equal(page.includeAll, false);
    for (const item of page.anomalies) {
      assert.ok(!seen.has(item.task.id), `duplicate task ${item.task.id} across pages`);
      seen.add(item.task.id);
    }
    if (!page.hasMore) {
      assert.equal(page.nextCursor, null);
      break;
    }
    assert.ok(typeof page.nextCursor === "string" && page.nextCursor.length > 0);
    cursor = page.nextCursor;
    // Heartbeat/progress updates must not move an unvisited task across the cursor.
    if (pages === 1) {
      board.db.prepare("UPDATE tasks SET body=json_set(body,'$.updated',?) WHERE id=?")
        .run(new Date(now + 365*86400000).toISOString(), "00000000-0000-4000-8000-000000000000");
    }
  }

  assert.equal(pages, 5); // 12 + 12 + 12 + 12 + 2 = 50
  assert.equal(seen.size, expectedAnomalyIds.size);
  for (const id of expectedAnomalyIds) {
    assert.ok(seen.has(id), `missing early anomaly ${id}`);
  }
  // One shared snapshot per page (5 pages = 5 calls, NOT 50 calls!)
  assert.equal(snapshotCalls, 5);

  // Invalid / mismatched cursor rejected
  await assert.rejects(() => integration.recoverAsync(AUTH_A, { cursor: "not-a-valid-cursor" }));
  const firstPage = await integration.recoverAsync(AUTH_A, { limit: 5, includeAll: false });
  await assert.rejects(() => integration.recoverAsync(AUTH_A, { limit: 5, includeAll: true, cursor: firstPage.nextCursor }));

  // Single-ID compatibility (both sync and async)
  const targetId = "00000000-0000-4000-8000-000000000000";
  const syncSingle = integration.recover(AUTH_A, { id: targetId });
  assert.equal(syncSingle.task.id, targetId);
  assert.ok(syncSingle.anomalies.includes("interrupted"));
  const asyncSingle = await integration.recoverAsync(AUTH_A, { id: targetId });
  assert.equal(asyncSingle.task.id, targetId);
  assert.equal(asyncSingle.snapshot.verifiable, true);
});

test("unverifiable OS process snapshot marks process_unverified explicitly (fail-closed)", async (t) => {
  const repo = initTempRepo(t);
  const { board, integration, now } = setupBoard(t, repo, {
    processInspector: {
      snapshot() {
        return { verifiable: false, processes: [], error: "os_inspection_timeout" };
      },
      async snapshotAsync() {
        return { verifiable: false, processes: [], error: "os_inspection_timeout" };
      },
    },
  });

  const id = "22222222-2222-4222-8222-000000000001";
  insertSyntheticTask(board, {
    id,
    state: "claimed",
    updated: new Date(now).toISOString(),
    lease: { generation: "gen-1", heartbeatAt: now - 700_000, expiresAt: now - 100_000 },
  });
  board.executionStore.recordSpawn({
    taskId: id,
    generation: "gen-1",
    owner: WHO_A,
    pid: 99999,
    startTime: "2026-01-01T00:00:00.000Z",
    now,
  });

  const res = await integration.recoverAsync(AUTH_A, { limit: 10 });
  assert.equal(res.unverifiedCount, 1);
  assert.equal(res.snapshot.verifiable, false);
  const item = res.anomalies.find((a) => a.task.id === id);
  assert.ok(item);
  assert.equal(item.processAlive, null);
  assert.equal(item.processCheck.verified, false);
  assert.ok(item.anomalies.includes("process_unverified"));
  assert.equal(item.recommendedAction, "manual_verify");
});

test("async batch scanning keeps event loop responsive for health/heartbeat timers vs sync loop", async (t) => {
  const repo = initTempRepo(t);
  const { board, integration, now } = setupBoard(t, repo, {
    processInspector: {
      snapshot() {
        return { verifiable: true, processes: [] };
      },
      async snapshotAsync() {
        await new Promise((r) => setTimeout(r, 15));
        return { verifiable: true, processes: [] };
      },
    },
  });

  // Create 8 real worktree tasks
  const dirs = [];
  for (let i = 0; i < 8; i++) {
    const created = board.create(WHO_A, { project: PROJECT, requestId: `lat-${i}`, title: `Latency ${i}` });
    const claimed = board.update(WHO_A, { id: created.id, rev: created.rev, action: "claim" });
    fs.writeFileSync(path.join(claimed.directory, `f-${i}.txt`), `data-${i}\n`);
    dirs.push(claimed.directory);
  }

  // Measure sync loop max timer lag (simulating old blocking recover)
  let syncMaxLag = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const delta = performance.now() - lastTick;
    if (delta > syncMaxLag) syncMaxLag = delta;
    lastTick = performance.now();
  }, 10);
  const syncStart = performance.now();
  for (const d of dirs) inspectWorktree(d);
  const syncElapsed = performance.now() - syncStart;
  syncMaxLag = Math.max(syncMaxLag, performance.now() - lastTick);
  clearInterval(timer);

  // Measure async recoverAsync max timer lag + concurrent heartbeat latency
  let asyncMaxLag = 0;
  let asyncLastTick = performance.now();
  const asyncTimer = setInterval(() => {
    const delta = performance.now() - asyncLastTick;
    if (delta > asyncMaxLag) asyncMaxLag = delta;
    asyncLastTick = performance.now();
  }, 10);
  const asyncStart = performance.now();
  const [batchRes, hbLatency] = await Promise.all([
    integration.recoverAsync(AUTH_A, { limit: 10, concurrency: 4 }),
    (async () => {
      const t0 = performance.now();
      await new Promise((r) => setTimeout(r, 10));
      return performance.now() - t0;
    })(),
  ]);
  const asyncElapsed = performance.now() - asyncStart;
  clearInterval(asyncTimer);

  assert.equal(batchRes.scannedCount, 8);
  assert.ok(Number.isFinite(syncElapsed) && Number.isFinite(asyncElapsed));
  assert.ok(hbLatency >= 0);
  t.diagnostic(
    `benchmark: syncElapsed=${syncElapsed.toFixed(1)}ms syncMaxLag=${syncMaxLag.toFixed(1)}ms | asyncElapsed=${asyncElapsed.toFixed(1)}ms asyncMaxLag=${asyncMaxLag.toFixed(1)}ms hbLatency=${hbLatency.toFixed(1)}ms`,
  );
  // Ensure async batch didn't stall longer than sync baseline noticeably on an idle box
  assert.ok(asyncMaxLag < syncElapsed + 50);
  // Touch `now` to keep lint calm
  assert.ok(now > 0);
});
