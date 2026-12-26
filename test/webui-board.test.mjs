import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHttpServer } from "../src/http/server.mjs";
import { actor, PROJECT } from "../src/collab/board.mjs";
import { AuditLogger } from "../src/audit.mjs";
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

async function startServer({ collaboration = true } = {}) {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mcp-webui-"));
  const rootDir = path.join(tmpBase, "repo");
  const workDir = path.join(tmpBase, "work");
  fs.mkdirSync(workDir, { recursive: true });
  initTempGitRepo(rootDir);

  const { authStore, config } = fixture(rootDir, workDir);
  config.collaboration = collaboration;
  const audit = new AuditLogger(path.join(config.dataDir, "audit.log"));
  const server = createHttpServer({ config, authStore, audit });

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

test("WebUI serves static assets with security headers and blocks path traversal", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: false });
  t.after(cleanup);

  for (const route of ["/ui", "/ui/"]) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html;/);
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.ok(csp.includes("default-src 'self'"));
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("referrer-policy"), "same-origin");
    const html = await res.text();
    assert.match(html, /协作看板/);
    assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i);
  }

  const cssRes = await fetch(`${baseUrl}/ui/styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get("content-type") ?? "", /^text\/css;/);

  const jsRes = await fetch(`${baseUrl}/ui/app.mjs`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);

  const headRes = await fetch(`${baseUrl}/ui/index.html`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal((await headRes.text()).length, 0);

  // Path traversal and forbidden asset attempts
  for (const bad of [
    "/ui/../routes.mjs",
    "/ui/%2e%2e/routes.mjs",
    "/ui/..%5croutes.mjs",
    "/ui/.env",
    "/ui/nonexistent.css",
    "/ui/secret.txt",
  ]) {
    const res = await fetch(`${baseUrl}${bad}`);
    assert.ok([400, 403, 404].includes(res.status), `Expected blocked status for ${bad}, got ${res.status}`);
    const body = await res.text();
    assert.doesNotMatch(body, /handleWebUiRequest/);
  }
});

test("WebUI API enforces Bearer auth, read-only methods, and preserves existing routes", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: true });
  t.after(cleanup);

  // Existing probes still work
  const health = await fetch(`${baseUrl}/healthz`);
  assert.equal(health.status, 200);
  const ready = await fetch(`${baseUrl}/readyz`);
  assert.ok([200, 503].includes(ready.status));

  // Existing /mcp auth challenge still works
  const mcp = await fetch(`${baseUrl}/mcp`, { method: "POST" });
  assert.equal(mcp.status, 401);
  assert.match(mcp.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata=/);

  // Missing token -> 401
  const noAuthBoard = await fetch(`${baseUrl}/api/board`);
  assert.equal(noAuthBoard.status, 401);
  assert.match(noAuthBoard.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata=/);

  const badAuthBoard = await fetch(`${baseUrl}/api/board`, {
    headers: { Authorization: "Bearer definitely-invalid-token" },
  });
  assert.equal(badAuthBoard.status, 401);

  const noAuthTask = await fetch(`${baseUrl}/api/tasks/00000000-0000-0000-0000-000000000000`);
  assert.equal(noAuthTask.status, 401);

  // Mutating methods -> 405
  const postBoard = await fetch(`${baseUrl}/api/board`, { method: "POST" });
  assert.equal(postBoard.status, 405);
  assert.equal(postBoard.headers.get("allow"), "GET, HEAD");

  const delTask = await fetch(`${baseUrl}/api/tasks/00000000-0000-0000-0000-000000000000`, {
    method: "DELETE",
  });
  assert.equal(delTask.status, 405);

  const postUi = await fetch(`${baseUrl}/ui/`, { method: "POST" });
  assert.equal(postUi.status, 405);
});

test("WebUI API lists, filters, inspects, and redacts collaboration tasks", async (t) => {
  const { server, baseUrl, cleanup } = await startServer({ collaboration: true });
  t.after(cleanup);

  const grant = await tokens(baseUrl);
  const authHeader = { Authorization: `Bearer ${grant.access_token}` };
  const who = actor(grant.client.client_id);

  const fakeSecret = "sk-testsecretvalue1234567890abcdef";
  const fakeLocalPath = "D:\\Private\\secrets\\config.json";

  const t1 = server.board.create(who, {
    project: PROJECT,
    title: "UI Kanban Board Task",
    requestId: "req-ui-1",
    description: `Implement board with key ${fakeSecret} and path ${fakeLocalPath}`,
    acceptanceCriteria: ["Render open/claimed/done columns", "Hide secrets"],
    fileScope: ["src/webui/**", "src/http/server.mjs"],
    priority: "urgent",
    execution: "mcp",
  });

  const t2 = server.board.create(who, {
    project: PROJECT,
    title: "Follow-up Blocked Task",
    requestId: "req-ui-2",
    description: "Depends on UI-1",
    dependencies: [t1.id],
    fileScope: ["test/webui-board.test.mjs"],
    priority: "low",
    execution: "auto",
  });

  // Claim t1 so it has owner, leaseState, and directory on internal board record
  const claimed = server.board.update(who, { id: t1.id, rev: t1.rev, action: "claim" });
  assert.equal(claimed.state, "claimed");

  // Full board listing
  const boardRes = await fetch(`${baseUrl}/api/board`, { headers: authHeader });
  assert.equal(boardRes.status, 200);
  const boardData = await boardRes.json();
  assert.equal(boardData.ok, true);
  assert.equal(boardData.readOnly, true);
  assert.equal(boardData.summary.total, 2);
  assert.equal(boardData.summary.byState.claimed, 1);
  assert.equal(boardData.summary.byState.open, 1);
  assert.equal(boardData.summary.byPriority.urgent, 1);
  assert.equal(boardData.summary.byPriority.low, 1);
  assert.equal(boardData.summary.blockedCount, 1);

  // Filtering by state
  const openRes = await fetch(`${baseUrl}/api/board?state=open`, { headers: authHeader });
  const openData = await openRes.json();
  assert.equal(openData.tasks.length, 1);
  assert.equal(openData.tasks[0].id, t2.id);

  // Filtering by priority
  const urgentRes = await fetch(`${baseUrl}/api/board?priority=urgent`, { headers: authHeader });
  const urgentData = await urgentRes.json();
  assert.equal(urgentData.tasks.length, 1);
  assert.equal(urgentData.tasks[0].id, t1.id);

  // Filtering by keyword
  const searchRes = await fetch(`${baseUrl}/api/board?q=kanban`, { headers: authHeader });
  const searchData = await searchRes.json();
  assert.equal(searchData.tasks.length, 1);
  assert.equal(searchData.tasks[0].id, t1.id);

  // Task detail with redaction & sensitive field omission
  const detailRes = await fetch(`${baseUrl}/api/tasks/${t1.id}`, { headers: authHeader });
  assert.equal(detailRes.status, 200);
  const detailData = await detailRes.json();
  assert.equal(detailData.ok, true);
  assert.equal(detailData.readOnly, true);
  const task = detailData.task;
  assert.equal(task.id, t1.id);
  assert.equal(task.rev, claimed.rev);
  assert.equal(task.state, "claimed");
  assert.equal(task.owner, who);
  assert.equal(task.leaseState, "active");
  assert.deepEqual(task.fileScope, ["src/http/server.mjs", "src/webui/**"]);
  assert.equal("directory" in task, false);
  assert.equal("request" in task, false);
  assert.equal("lease" in task, false);
  assert.ok(!JSON.stringify(detailData).includes(fakeSecret));
  assert.ok(!JSON.stringify(detailData).includes(fakeLocalPath));
  assert.match(task.summary.description, /\[REDACTED_PATH\]/);
  assert.ok(Array.isArray(task.history) && task.history.length >= 2);

  // Invalid UUID -> 400
  const invalidRes = await fetch(`${baseUrl}/api/tasks/not-a-uuid`, { headers: authHeader });
  assert.equal(invalidRes.status, 400);

  // Missing UUID -> 404
  const missingRes = await fetch(`${baseUrl}/api/tasks/11111111-1111-4111-8111-111111111111`, {
    headers: authHeader,
  });
  assert.equal(missingRes.status, 404);
});

test("WebUI ES module enforces strict same-origin Origin validation", async (t) => {
  const { baseUrl, cleanup } = await startServer({ collaboration: false });
  t.after(cleanup);

  const port = new URL(baseUrl).port;

  // Same-origin Origin -> 200 OK with application/javascript
  const sameOriginRes = await fetch(`${baseUrl}/ui/app.mjs`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  assert.equal(sameOriginRes.status, 200);
  assert.match(sameOriginRes.headers.get("content-type") ?? "", /application\/javascript/);

  // Cross-origin Origin -> 403 Forbidden (invalid_origin)
  const crossOriginRes = await fetch(`${baseUrl}/ui/app.mjs`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(crossOriginRes.status, 403);
  const crossOriginBody = await crossOriginRes.json();
  assert.equal(crossOriginBody.error, "invalid_origin");

  // Scheme-mismatched Origin on plain HTTP -> 403 Forbidden (invalid_origin)
  const schemeMismatchRes = await fetch(`${baseUrl}/ui/app.mjs`, {
    headers: { Origin: `https://127.0.0.1:${port}` },
  });
  assert.equal(schemeMismatchRes.status, 403);
  const schemeMismatchBody = await schemeMismatchRes.json();
  assert.equal(schemeMismatchBody.error, "invalid_origin");
});
