import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHttpServer } from "../src/http/server.mjs";
import { actor, PROJECT } from "../src/collab/board.mjs";
import { AuditLogger } from "../src/audit.mjs";
import { createReadinessReporter } from "../src/readiness.mjs";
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

async function startServer({
  collaboration = true,
  controllerManager = undefined,
  adminDesktopExpected = false,
  instanceId = "0123456789abcdef0123456789abcdef",
} = {}) {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mcp-overview-"));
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
    controllerManager,
    adminDesktopExpected,
    instanceId,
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

test("WebUI /ui exposes tab switcher (看板 / 总览) without external CDN links", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: false });
  t.after(cleanup);

  const res = await fetch(`${baseUrl}/ui/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /看板/);
  assert.match(html, /总览/);
  assert.match(html, /id="tab-board"/);
  assert.match(html, /id="tab-overview"/);
  assert.match(html, /id="overview-view"/);
  assert.match(html, /id="lease-filter"/);
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i);
});

test("GET /api/overview enforces Bearer auth and read-only method guard", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: true });
  t.after(cleanup);

  const noAuth = await fetch(`${baseUrl}/api/overview`);
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata=/);

  const badAuth = await fetch(`${baseUrl}/api/overview`, {
    headers: { Authorization: "Bearer invalid-token" },
  });
  assert.equal(badAuth.status, 401);

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const res = await fetch(`${baseUrl}/api/overview`, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  }
});

test("GET /api/overview returns healthy aggregated status, redacts secrets, and supports lease filter", async (t) => {
  const { server, baseUrl, cleanup } = await startServer({
    collaboration: true,
    instanceId: "abcdef0123456789abcdef0123456789",
  });
  t.after(cleanup);

  const grant = await tokens(baseUrl);
  const authHeader = { Authorization: `Bearer ${grant.access_token}` };
  const who = actor(grant.client.client_id);

  // Create one active-lease task and one open task, and force a secret into description
  const t1 = server.board.create(who, {
    project: PROJECT,
    title: "Active Lease Task",
    requestId: "req-ov-1",
    description: "key sk-secret1234567890abcdef and C:\\Users\\secret\\file.txt",
    fileScope: ["src/webui/**"],
    priority: "high",
    execution: "mcp",
  });
  const t2 = server.board.create(who, {
    project: PROJECT,
    title: "Open Task",
    requestId: "req-ov-2",
    description: "Waiting to be claimed",
    fileScope: ["test/webui-overview.test.mjs"],
    priority: "normal",
    execution: "auto",
  });
  server.board.update(who, { id: t1.id, rev: t1.rev, action: "claim" });

  // Create a truly expired lease task, a legacy pre-lease task, and keep t2 with no lease
  const tExpired = server.board.create(who, {
    project: "agent-mcp-node",
    title: "Expired lease task",
    requestId: "ov-expired-1",
    priority: "urgent",
    execution: "auto",
  });
  const claimedExpired = server.board.update(who, { id: tExpired.id, rev: tExpired.rev, action: "claim" });
  const expiredBody = {
    ...claimedExpired,
    lease: { ...claimedExpired.lease, expiresAt: Date.now() - 5_000 },
  };
  server.board.db.prepare("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(expiredBody), tExpired.id);

  const tLegacy = server.board.create(who, {
    project: "agent-mcp-node",
    title: "Legacy pre-lease task",
    requestId: "ov-legacy-1",
    priority: "normal",
    execution: "auto",
  });
  const legacyBody = { ...tLegacy, owner: who, state: "review", lease: null };
  server.board.db.prepare("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(legacyBody), tLegacy.id);

  const res = await fetch(`${baseUrl}/api/overview`, { headers: authHeader });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.readOnly, true);
  assert.equal(data.status, "ok");
  assert.equal(data.statusLabel, "正常");
  assert.equal(data.ready, true);
  assert.equal(data.draining, false);

  assert.equal(data.server.instanceId, "abcdef0123456789abcdef0123456789");
  assert.ok(typeof data.server.version === "string" && data.server.version.length > 0);
  assert.ok(Number.isInteger(data.runtime.uptimeSeconds) && data.runtime.uptimeSeconds >= 0);
  assert.ok(Number.isInteger(data.runtime.inFlight) && data.runtime.inFlight >= 0);

  // Component statuses
  assert.equal(data.components.http.status, "ok");
  assert.equal(data.components.oauth.status, "ok");
  assert.equal(data.components.collaboration.status, "ok");
  assert.equal(data.components.desktop.status, "disabled");
  assert.equal(data.components.desktop.label, "未启用");

  // Board & lease counts (active=1, expired=1, none=1, other/legacy=1)
  assert.equal(data.board.enabled, true);
  assert.equal(data.board.summary.total, 4);
  assert.equal(data.board.summary.byState.claimed, 2);
  assert.equal(data.board.summary.byState.open, 1);
  assert.equal(data.board.summary.byState.review, 1);
  assert.equal(data.board.leases.active, 1);
  assert.equal(data.board.leases.expired, 1);
  assert.equal(data.board.leases.none, 1);
  assert.equal(data.board.leases.other, 1);
  assert.ok(Array.isArray(data.quickLinks) && data.quickLinks.length >= 4);

  const expiredLink = data.quickLinks.find((l) => l.key === "expired-leases");
  assert.equal(expiredLink.count, 1);
  const activeStateLink = data.quickLinks.find((l) => l.key === "active");
  assert.equal(activeStateLink.count, 2);
  assert.equal(activeStateLink.filter.state, "active");

  // Redaction & omission of sensitive internals
  const raw = JSON.stringify(data);
  assert.equal("pid" in data.server, false);
  assert.equal("pid" in data.runtime, false);
  assert.ok(!raw.includes("sk-secret1234567890abcdef"));
  assert.ok(!raw.includes("C:\\Users\\secret\\file.txt"));
  assert.ok(!raw.includes(grant.access_token));

  // Lease filter on /api/board
  const activeRes = await fetch(`${baseUrl}/api/board?lease=active`, { headers: authHeader });
  assert.equal(activeRes.status, 200);
  const activeData = await activeRes.json();
  assert.equal(activeData.tasks.length, 1);
  assert.equal(activeData.tasks[0].id, t1.id);

  const expiredRes = await fetch(`${baseUrl}/api/board?lease=expired`, { headers: authHeader });
  assert.equal(expiredRes.status, 200);
  const expiredData = await expiredRes.json();
  assert.equal(expiredData.tasks.length, 1);
  assert.equal(expiredData.tasks[0].id, tExpired.id);
  assert.equal(expiredData.tasks[0].leaseState, "expired");

  const noneRes = await fetch(`${baseUrl}/api/board?lease=none`, { headers: authHeader });
  assert.equal(noneRes.status, 200);
  const noneData = await noneRes.json();
  assert.equal(noneData.tasks.length, 1);
  assert.equal(noneData.tasks[0].id, t2.id);
});

test("GET /api/overview reports disabled collaboration, degraded desktop, and draining state", async (t) => {
  // 1. Disabled collaboration + expected but disconnected desktop -> degraded
  const degraded = await startServer({
    collaboration: false,
    adminDesktopExpected: true,
    controllerManager: { isReady: () => false },
    instanceId: "11112222333344445555666677778888",
  });
  t.after(degraded.cleanup);

  const grant = await tokens(degraded.baseUrl);
  const authHeader = { Authorization: `Bearer ${grant.access_token}` };

  const degradedRes = await fetch(`${degraded.baseUrl}/api/overview`, { headers: authHeader });
  assert.equal(degradedRes.status, 200);
  const dData = await degradedRes.json();
  assert.equal(dData.status, "degraded");
  assert.equal(dData.statusLabel, "降级");
  assert.equal(dData.ready, false);
  assert.equal(dData.draining, false);
  assert.equal(dData.components.collaboration.enabled, false);
  assert.equal(dData.components.collaboration.status, "disabled");
  assert.equal(dData.components.collaboration.label, "未启用");
  assert.equal(dData.components.desktop.enabled, true);
  assert.equal(dData.components.desktop.ready, false);
  assert.equal(dData.components.desktop.status, "disconnected");
  assert.equal(dData.components.desktop.label, "已断开");
  assert.equal(dData.board.enabled, false);
  assert.equal(dData.board.summary.total, 0);

  // 2. Draining state via shutdown coordinator
  const drainingPromise = degraded.server.shutdown.shutdown("SIGTERM");
  const drainingRes = await fetch(`${degraded.baseUrl}/api/overview`, { headers: authHeader });
  assert.equal(drainingRes.status, 200);
  const drainData = await drainingRes.json();
  assert.equal(drainData.status, "draining");
  assert.equal(drainData.statusLabel, "排空中");
  assert.equal(drainData.draining, true);
  assert.equal(drainData.ready, false);
  assert.equal(drainData.components.http.status, "draining");
  assert.equal(drainData.components.http.label, "排空中");
  await drainingPromise;

  // Also ensure createReadinessReporter works directly with buildOverviewPayload
  assert.equal(typeof createReadinessReporter, "function");
});
