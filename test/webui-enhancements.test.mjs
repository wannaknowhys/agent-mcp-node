import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createHttpServer } from "../src/http/server.mjs";
import { actor, PROJECT } from "../src/collab/board.mjs";
import { AuditLogger } from "../src/audit.mjs";
import { sanitizeText } from "../src/webui/routes.mjs";
import { buildCollabStatusPayload } from "../src/webui/collab-status.mjs";
import { computeLeaseBadge, formatLeaseCountdown } from "../src/webui/public/app.mjs";
import { fixture, tokens } from "./owner-fixture.mjs";

function initTempGitRepo(rootDir) {
  fs.mkdirSync(rootDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.test"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: rootDir, stdio: "ignore" });
  fs.writeFileSync(path.join(rootDir, "README.md"), "# temp\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: rootDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: rootDir, stdio: "ignore" });
}

async function startServer({ collaboration = true, collaborationOptions = undefined } = {}) {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mcp-ui03-"));
  const rootDir = path.join(tmpBase, "repo");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(workDir, { recursive: true });
  initTempGitRepo(rootDir);

  const { authStore, config } = fixture(rootDir, workDir);
  config.collaboration = collaboration;
  const audit = new AuditLogger(path.join(config.dataDir, "audit.log"));
  const server = createHttpServer({
    config,
    authStore,
    audit,
    collaborationOptions,
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const cleanup = async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  };

  return { server, authStore, config, baseUrl, cleanup };
}

test("formatLeaseCountdown and computeLeaseBadge classify active, expiring soon, and expired leases", () => {
  const now = 1_700_000_000_000;

  assert.equal(formatLeaseCountdown(null, now), "");
  assert.equal(formatLeaseCountdown(now + 45_000, now), "45s");
  assert.equal(formatLeaseCountdown(now + 125_000, now), "2m 05s");
  assert.equal(formatLeaseCountdown(now + 3_720_000, now), "1h 2m");

  assert.equal(computeLeaseBadge({ leaseState: null, leaseExpiresAt: null }, now), null);

  const active = computeLeaseBadge({ leaseState: "active", leaseExpiresAt: now + 5 * 60_000 }, now);
  assert.equal(active.status, "active");
  assert.equal(active.className, "pill pill-lease-active");
  assert.match(active.text, /5m 00s/);

  const expiring = computeLeaseBadge({ leaseState: "active", leaseExpiresAt: now + 90_000 }, now);
  assert.equal(expiring.status, "expiring");
  assert.equal(expiring.className, "pill pill-lease-expiring");
  assert.match(expiring.text, /即将过期 1m 30s/);

  const expired = computeLeaseBadge({ leaseState: "expired", leaseExpiresAt: now - 15_000 }, now);
  assert.equal(expired.status, "expired");
  assert.equal(expired.className, "pill pill-lease-expired");
  assert.match(expired.text, /已过期 15s/);

  const expiredByClock = computeLeaseBadge({ leaseState: "active", leaseExpiresAt: now - 5_000 }, now);
  assert.equal(expiredByClock.status, "expired");
  assert.equal(expiredByClock.className, "pill pill-lease-expired");

  const noTimestamp = computeLeaseBadge({ leaseState: "active", leaseExpiresAt: null }, now);
  assert.equal(noTimestamp.status, "active");
  assert.equal(noTimestamp.text, "租约活跃");
});

test("buildCollabStatusPayload sanitizes fallback queue, models, and quota and handles missing/failing sources", async () => {
  const now = 1_700_000_000_000;

  // 1. Missing db and providers
  const empty = await buildCollabStatusPayload({ board: null, sanitizeText, includeLive: false, now });
  assert.equal(empty.ok, true);
  assert.equal(empty.readOnly, true);
  assert.equal(empty.queue.available, false);
  assert.equal(empty.queue.counts.total, 0);
  assert.equal(empty.models.available, false);
  assert.equal(empty.quota.status, "unknown");

  // 2. Populated SQLite with secrets, paths, prompt fields, and >50 queue rows
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY, body TEXT);
    CREATE TABLE fallback_queue(task TEXT PRIMARY KEY, owner TEXT, state TEXT, due INTEGER, body TEXT);
  `);
  const insertTask = db.prepare("INSERT INTO tasks VALUES (?, ?)");
  const insertQueue = db.prepare("INSERT INTO fallback_queue VALUES (?, ?, ?, ?, ?)");

  insertTask.run(
    "00000000-0000-4000-8000-000000000001",
    JSON.stringify({ title: "Fix sk-secret1234567890abcdef at C:\\Users\\dev\\secret.txt", state: "failed" }),
  );
  insertQueue.run(
    "00000000-0000-4000-8000-000000000001",
    "abcdef0123456789abcdef01",
    "blocked",
    now + 60_000,
    JSON.stringify({
      reason: "quota_exhausted sk-anothersecret12345678 /home/alice/.codex/auth.json",
      prompt: "TOP_SECRET_PROMPT_SHOULD_NOT_APPEAR",
      stderr: "STACK_TRACE_SHOULD_NOT_APPEAR",
      nextAction: "manual_review",
      nextActions: ["wait_for_verified_quota", "manual_review"],
      attempt: 2,
    }),
  );

  for (let i = 2; i <= 55; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    insertQueue.run(id, "abcdef0123456789abcdef01", i % 2 === 0 ? "waiting" : "running", now + i * 1000, "{}");
  }

  const fakeBoard = {
    db,
    jobs: new Map([["job1", {}]]),
    models: async () => [
      {
        id: "gpt-5.3-codex",
        default: true,
        defaultEffort: "medium",
        efforts: ["low", "medium", "high"],
        description: "Primary model C:\\Users\\dev\\model.bin",
      },
    ],
    integration: {
      usage: async () => ({
        status: "exhausted",
        accountVerified: true,
        cli: "available",
        quotaSource: "verified_quota_observation",
        quota: { status: "exhausted", observedAt: now - 5_000, resetAt: now + 300_000 },
        reason: "limit_reached Bearer tok_supersecret999999",
        nextActions: ["wait_for_verified_quota"],
        activeJobs: 1,
        maxConcurrentJobs: 3,
      }),
    },
  };

  // Idle mode skips live quota probe while custom models mock runs safely
  const idleRes = await buildCollabStatusPayload({ board: fakeBoard, sanitizeText, includeLive: false, now });
  assert.equal(idleRes.queue.available, true);
  assert.equal(idleRes.queue.counts.total, 55);
  assert.equal(idleRes.queue.counts.blocked, 1);
  assert.equal(idleRes.queue.items.length, 50);
  assert.equal(idleRes.queue.truncated, true);
  assert.equal(idleRes.quota.reason, "live_probe_not_requested");

  // Live mode runs sanitized quota probe too
  const liveRes = await buildCollabStatusPayload({
    board: fakeBoard,
    clientId: "client-1",
    sanitizeText,
    includeLive: true,
    now,
  });
  assert.equal(liveRes.models.status, "ok");
  assert.equal(liveRes.models.items[0].id, "gpt-5.3-codex");
  assert.equal(liveRes.quota.status, "exhausted");
  assert.equal(liveRes.quota.accountVerified, true);
  assert.equal(liveRes.quota.activeJobs, 1);

  const raw = JSON.stringify(liveRes);
  assert.ok(!raw.includes("sk-secret1234567890abcdef"));
  assert.ok(!raw.includes("sk-anothersecret12345678"));
  assert.ok(!raw.includes("tok_supersecret999999"));
  assert.ok(!raw.includes("C:\\Users\\dev\\secret.txt"));
  assert.ok(!raw.includes("/home/alice/.codex/auth.json"));
  assert.ok(!raw.includes("TOP_SECRET_PROMPT_SHOULD_NOT_APPEAR"));
  assert.ok(!raw.includes("STACK_TRACE_SHOULD_NOT_APPEAR"));

  // 3. Model catalog timeout / error handling
  const failingBoard = {
    db,
    jobs: new Map(),
    models: async () => new Promise(() => {}),
    integration: {
      usage: async () => {
        throw new Error("quota boom sk-leak1234567890abcdef");
      },
    },
  };
  const failed = await buildCollabStatusPayload({
    board: failingBoard,
    sanitizeText,
    includeLive: true,
    modelTimeoutMs: 40,
    quotaTimeoutMs: 40,
    now,
  });
  assert.equal(failed.models.status, "unavailable");
  assert.match(failed.models.message, /timed out/i);
  assert.equal(failed.quota.status, "unknown");
  assert.ok(!JSON.stringify(failed).includes("sk-leak1234567890abcdef"));

  db.close();
});

test("WebUI HTML includes preset chips and collapsible collab status panel without external CDNs", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: false });
  t.after(cleanup);

  const res = await fetch(`${baseUrl}/ui/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /id="preset-bar"/);
  for (const preset of ["all", "open", "lease-active", "lease-expired", "blocked"]) {
    assert.match(html, new RegExp(`data-preset="${preset}"`));
  }
  assert.match(html, /id="collab-status-panel"/);
  assert.match(html, /id="cs-refresh-btn"/);
  assert.match(html, /id="cs-live-btn"/);
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i);
});

test("GET /api/collab/status enforces auth/read-only guards, and /api/board + /api/tasks expose dependency jumps & leaseExpiresAt", async (t) => {
  // Disabled collaboration -> 503
  const disabled = await startServer({ collaboration: false });
  t.after(disabled.cleanup);
  const disabledGrant = await tokens(disabled.baseUrl);
  const disabledRes = await fetch(`${disabled.baseUrl}/api/collab/status`, {
    headers: { Authorization: `Bearer ${disabledGrant.access_token}` },
  });
  assert.equal(disabledRes.status, 503);

  // Enabled collaboration
  const { server, baseUrl, cleanup } = await startServer({
    collaboration: true,
    collaborationOptions: {
      getQuotaObservation: async () => ({
        accountKey: "codex_acct_0123456789abcdef01234567",
        usage: {
          source: "quota",
          accountKey: "codex_acct_0123456789abcdef01234567",
          observedAt: Date.now(),
          status: "available",
        },
        reason: null,
      }),
    },
  });
  t.after(cleanup);

  const noAuth = await fetch(`${baseUrl}/api/collab/status`);
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata=/);

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const res = await fetch(`${baseUrl}/api/collab/status`, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  }

  const grant = await tokens(baseUrl);
  const authHeader = { Authorization: `Bearer ${grant.access_token}` };
  const who = actor(grant.client.client_id);

  const parent = server.board.create(who, {
    project: PROJECT,
    title: "Parent task",
    requestId: "ui03-parent",
    priority: "high",
    execution: "mcp",
  });
  const claimedParent = server.board.update(who, { id: parent.id, rev: parent.rev, action: "claim" });

  const child = server.board.create(who, {
    project: PROJECT,
    title: "Child dependent task",
    requestId: "ui03-child",
    dependencies: [parent.id],
    priority: "normal",
    execution: "auto",
  });

  // /api/board returns leaseExpiresAt and dependentsCount
  const boardRes = await fetch(`${baseUrl}/api/board`, { headers: authHeader });
  assert.equal(boardRes.status, 200);
  const boardData = await boardRes.json();
  const parentCard = boardData.tasks.find((x) => x.id === parent.id);
  const childCard = boardData.tasks.find((x) => x.id === child.id);
  assert.equal(parentCard.dependentsCount, 1);
  assert.equal(parentCard.leaseExpiresAt, claimedParent.lease.expiresAt);
  assert.equal(childCard.blockedBy.length, 1);
  assert.equal(childCard.blockedBy[0], parent.id);

  // /api/board?blocked=true filters to blocked tasks only
  const blockedRes = await fetch(`${baseUrl}/api/board?blocked=true`, { headers: authHeader });
  assert.equal(blockedRes.status, 200);
  const blockedData = await blockedRes.json();
  assert.equal(blockedData.filters.blocked, true);
  assert.equal(blockedData.tasks.length, 1);
  assert.equal(blockedData.tasks[0].id, child.id);

  // /api/tasks/:id returns blockedByDetails, dependents, branch, and leaseExpiresAt
  const parentDetailRes = await fetch(`${baseUrl}/api/tasks/${parent.id}`, { headers: authHeader });
  assert.equal(parentDetailRes.status, 200);
  const parentDetail = (await parentDetailRes.json()).task;
  assert.equal(parentDetail.branch, `collab/${parent.id}`);
  assert.equal(parentDetail.leaseExpiresAt, claimedParent.lease.expiresAt);
  assert.equal(parentDetail.dependents.length, 1);
  assert.equal(parentDetail.dependents[0].id, child.id);
  assert.equal(parentDetail.dependents[0].title, "Child dependent task");

  const childDetailRes = await fetch(`${baseUrl}/api/tasks/${child.id}`, { headers: authHeader });
  assert.equal(childDetailRes.status, 200);
  const childDetail = (await childDetailRes.json()).task;
  assert.equal(childDetail.blockedByDetails.length, 1);
  assert.equal(childDetail.blockedByDetails[0].id, parent.id);
  assert.equal(childDetail.blockedByDetails[0].title, "Parent task");

  // /api/collab/status returns sanitized payload (never leaks tokens or absolute paths)
  const statusRes = await fetch(`${baseUrl}/api/collab/status`, { headers: authHeader });
  assert.equal(statusRes.status, 200);
  const statusData = await statusRes.json();
  assert.equal(statusData.ok, true);
  assert.equal(statusData.readOnly, true);
  assert.equal(statusData.queue.available, true);
  assert.ok(!JSON.stringify(statusData).includes(grant.access_token));
});
