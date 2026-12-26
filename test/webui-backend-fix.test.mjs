import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createReadinessReporter } from "../src/readiness.mjs";
import { handleWebUiRequest } from "../src/webui/routes.mjs";
import { Board, actor } from "../src/collab/board.mjs";

function makeTempBoard(clockRef) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webui-bfix-"));
  const repoDir = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  const board = new Board({ rootDir: repoDir, dataDir }, { clock: () => clockRef.now, leaseMs: 10_000 });
  board.recoverStartup();
  return {
    board,
    cleanup: () => {
      try { board.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeAuthStore(token = "valid-tok", clientId = "client-1") {
  return {
    issuer: "https://example.test",
    closed: false,
    verifyBearer: (t) => (t === token ? { clientId } : null),
  };
}

async function callRoute(urlPath, { method = "GET", token = "valid-tok", board = null, readiness = null, shutdown = null, authStore = makeAuthStore() } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const req = { method, headers };
  const url = new URL(`http://127.0.0.1:8765${urlPath}`);
  let statusCode = 0;
  let body = null;
  let resHeaders = null;
  const res = {};
  const sendJson = (_res, code, payload, hdrs) => {
    statusCode = code;
    body = payload;
    resHeaders = hdrs;
  };
  const handled = await handleWebUiRequest(req, res, url, {
    config: { public_url: "https://example.test", collaboration: true, computer_controller: true },
    authStore,
    board,
    audit: null,
    readiness,
    shutdown,
    sendJson,
  });
  return { handled, statusCode, body, resHeaders };
}

test("UI-FIX-01: /api/overview matches /readyz for probeReady-only controller without calling ensure()", async () => {
  let probeCalls = 0;
  let ensureCalls = 0;
  let probeOk = true;
  let draining = false;

  const controllerManager = {
    async probeReady() {
      probeCalls += 1;
      return probeOk;
    },
    ensure() {
      ensureCalls += 1;
      throw new Error("ensure must never be called");
    },
  };

  const readiness = createReadinessReporter({
    instanceId: "a".repeat(32),
    pid: 99999,
    config: { public_url: "https://example.test", collaboration: false, computer_controller: true },
    authStore: makeAuthStore(),
    board: null,
    controllerManager,
    isDraining: () => draining,
    desktopProbeCacheMs: 5000,
  });

  const ready1 = await readiness.probeReadyResponse();
  assert.equal(ready1.statusCode, 200);
  assert.equal(ready1.body.components.desktop.status, "ok");

  const ov1 = await callRoute("/api/overview", { readiness });
  assert.equal(ov1.statusCode, 200);
  assert.equal(ov1.body.status, "ok");
  assert.equal(ov1.body.components.desktop.status, "ok");
  assert.equal(ov1.body.components.desktop.ready, true);
  assert.equal(ensureCalls, 0);
  assert.equal(JSON.stringify(ov1.body).includes("99999"), false, "must not leak PID");

  // draining must NOT be masked by cached healthy desktop probe
  draining = true;
  const ovDrain = await callRoute("/api/overview", { readiness });
  assert.equal(ovDrain.statusCode, 200);
  assert.equal(ovDrain.body.draining, true);
  assert.equal(ovDrain.body.status, "draining");
  assert.equal(ovDrain.body.ready, false);

  // force fresh failure probe
  draining = false;
  probeOk = false;
  const readyFail = await readiness.probeReadyResponse();
  assert.equal(readyFail.statusCode, 503);
  assert.equal(readyFail.body.components.desktop.status, "disconnected");

  const ovFail = await callRoute("/api/overview", { readiness });
  assert.equal(ovFail.statusCode, 200);
  assert.equal(ovFail.body.components.desktop.status, "disconnected");
  assert.equal(ovFail.body.ready, false);
  assert.ok(probeCalls >= 2);
});

test("UI-FIX-01: single-flight dedupes concurrent probes and recovers after timeout/error", async () => {
  let probeCalls = 0;
  let mode = "slow-ok";
  const readiness = createReadinessReporter({
    config: { public_url: "https://example.test", collaboration: false, computer_controller: true },
    authStore: makeAuthStore(),
    board: null,
    desktopProbeCacheMs: 100,
    desktopProbeTimeoutMs: 40,
    controllerManager: {
      async probeReady() {
        probeCalls += 1;
        if (mode === "slow-ok") {
          await new Promise((r) => setTimeout(r, 20));
          return true;
        }
        if (mode === "timeout") {
          await new Promise((r) => setTimeout(r, 150));
          return true;
        }
        if (mode === "throw") {
          throw new Error("boom");
        }
        return true;
      },
    },
  });

  const [a, b, c] = await Promise.all([
    readiness.probeSnapshot(),
    readiness.probeSnapshot(),
    readiness.probeSnapshot(),
  ]);
  assert.equal(probeCalls, 1, "concurrent probes must coalesce via single-flight");
  assert.equal(a.components.desktop.status, "ok");
  assert.equal(b.components.desktop.status, "ok");
  assert.equal(c.components.desktop.status, "ok");

  // Wait for cache TTL to expire, then trigger timeout -> disconnected
  await new Promise((r) => setTimeout(r, 120));
  mode = "timeout";
  const timedOut = await readiness.probeSnapshot();
  assert.equal(timedOut.components.desktop.status, "disconnected");

  // Wait for cache TTL to expire, then recover to ok
  await new Promise((r) => setTimeout(r, 120));
  mode = "ok";
  const recovered = await readiness.probeSnapshot();
  assert.equal(recovered.components.desktop.status, "ok");
});

test("UI-FIX-01: >1000 tasks accurate stats, legacy lease isolation, pagination, and state=active", async () => {
  const clockRef = { now: Date.parse("2026-12-26T06:00:00.000Z") };
  const { board, cleanup } = makeTempBoard(clockRef);
  try {
    const who = actor("client-1");
    const insertTask = board.db.prepare("INSERT INTO tasks VALUES(?,?,?,?)");

    // Seed 1,150 tasks directly to test scale without 1,150 git worktrees
    const totalTasks = 1150;
    let expectedClaimed = 0;
    let expectedRunning = 0;
    let expectedActiveLease = 0;
    let expectedExpiredLease = 0;
    let expectedLegacyLease = 0;
    let expectedNoneLease = 0;
    let expectedBlocked = 0;

    const openDoneId = "00000000-0000-4000-8000-000000000001";
    const openUndoneId = "00000000-0000-4000-8000-000000000002";

    board.db.exec("BEGIN");
    for (let i = 1; i <= totalTasks; i += 1) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      let state = "open";
      let owner = null;
      let lease = null;
      let deps = [];
      if (i === 1) {
        state = "done";
      } else if (i === 2) {
        state = "open";
      } else if (i <= 52) {
        state = "claimed";
        owner = who;
        lease = { generation: `g-${i}`, heartbeatAt: clockRef.now, expiresAt: clockRef.now + 60_000 };
        expectedClaimed += 1;
        expectedActiveLease += 1;
      } else if (i <= 82) {
        state = "running";
        owner = who;
        lease = { generation: `g-${i}`, heartbeatAt: clockRef.now - 30_000, expiresAt: clockRef.now - 1000 };
        expectedRunning += 1;
        expectedExpiredLease += 1;
      } else if (i <= 92) {
        // Legacy pre-lease task: owner set, lease null
        state = "review";
        owner = who;
        lease = null;
        expectedLegacyLease += 1;
      } else if (i <= 102) {
        state = "open";
        deps = [openUndoneId];
        expectedBlocked += 1;
      } else if (i <= 112) {
        state = "open";
        deps = [openDoneId];
      }

      if (!owner && !lease) expectedNoneLease += 1;

      const body = {
        id,
        request: `seed:${i}`,
        title: `Task ${i}`,
        project: "agent-mcp-node",
        rev: 1,
        owner,
        state,
        lease,
        updated: new Date(clockRef.now - i * 1000).toISOString(),
        spec: {
          description: "",
          acceptanceCriteria: [],
          dependencies: deps,
          fileScope: i === 50 ? ["src/webui/routes.mjs"] : [],
          priority: i % 10 === 0 ? "high" : "normal",
          execution: "auto",
          model: "auto",
          reasoningEffort: "auto",
        },
      };
      insertTask.run(id, `seed:${i}`, 1, JSON.stringify(body));
    }
    board.db.exec("COMMIT");

    const t0 = performance.now();
    const sum = board.summary();
    const summaryMs = performance.now() - t0;
    assert.equal(sum.total, totalTasks);
    assert.equal(sum.byState.claimed, expectedClaimed);
    assert.equal(sum.byState.running, expectedRunning);
    assert.equal(sum.leases.active, expectedActiveLease);
    assert.equal(sum.leases.expired, expectedExpiredLease);
    assert.equal(sum.leases.other, expectedLegacyLease, "legacy leases must be in leases.other");
    assert.equal(sum.leases.none, expectedNoneLease);
    assert.equal(sum.blockedCount, expectedBlocked);
    assert.ok(summaryMs < 2000, `summary should be fast, got ${summaryMs.toFixed(1)}ms`);

    // Verify /api/overview quickLink 'active' uses state=active and exact count
    const ov = await callRoute("/api/overview", { board });
    assert.equal(ov.statusCode, 200);
    const activeLink = ov.body.quickLinks.find((l) => l.key === "active");
    assert.equal(activeLink.count, expectedClaimed + expectedRunning);
    assert.equal(activeLink.filter.state, "active");

    // Verify /api/board?state=active returns claimed + running
    const activeRes = await callRoute("/api/board?state=active&limit=200", { board });
    assert.equal(activeRes.statusCode, 200);
    assert.equal(activeRes.body.filters.state, "active");
    assert.equal(activeRes.body.pagination.total, expectedClaimed + expectedRunning);
    assert.equal(activeRes.body.tasks.length, expectedClaimed + expectedRunning);
    assert.ok(activeRes.body.tasks.every((t) => t.state === "claimed" || t.state === "running"));

    // Verify lease=none excludes legacy tasks
    const noneLease = await callRoute("/api/board?lease=none&limit=500", { board });
    assert.equal(noneLease.statusCode, 200);
    assert.equal(noneLease.body.pagination.total, expectedNoneLease);

    // Verify pagination covers >1000 tasks without silent cap
    const page1 = await callRoute("/api/board?offset=0&limit=500", { board });
    const page2 = await callRoute("/api/board?offset=500&limit=500", { board });
    const page3 = await callRoute("/api/board?offset=1000&limit=500", { board });
    assert.equal(page1.body.pagination.total, totalTasks);
    assert.equal(page1.body.pagination.hasMore, true);
    assert.equal(page1.body.pagination.truncated, true);
    assert.equal(page1.body.tasks.length, 500);
    assert.equal(page2.body.tasks.length, 500);
    assert.equal(page3.body.tasks.length, 150);
    assert.equal(page3.body.pagination.hasMore, false);
    assert.equal(page3.body.pagination.truncated, false);
    const seen = new Set([...page1.body.tasks, ...page2.body.tasks, ...page3.body.tasks].map((t) => t.id));
    assert.equal(seen.size, totalTasks, "all 1,150 tasks must be uniquely reachable via pagination");
  } finally {
    cleanup();
  }
});
