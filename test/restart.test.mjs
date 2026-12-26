import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AuthStore } from "../src/auth/store.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { createReadinessReporter, resolveInstanceId } from "../src/readiness.mjs";
import {
  createShutdownCoordinator,
  removeInstanceMetadataIfOwned,
  writeInstanceMetadata,
} from "../src/shutdown.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-restart-test-"));
  return {
    rootDir: dir,
    dataDir: path.join(dir, "data"),
    work_dir: path.join(dir, "work"),
    host: "127.0.0.1",
    port: 0,
    public_url: "https://mcp.example.test",
    require_pin: true,
    allow_outside_root: false,
    allowed_hosts: [],
    allowed_origins: [],
    stateless: true,
    json_response: true,
    collaboration: false,
    computer_controller: null,
    transfer_max_file_bytes: 1024 * 1024,
    transfer_max_bundle_bytes: 4 * 1024 * 1024,
    transfer_max_files: 10,
    transfer_min_rate_bps: 1024,
    transfer_idle_timeout_s: 30,
    transfer_ttl_base_s: 60,
    transfer_ttl_min_s: 30,
    transfer_ttl_max_s: 300,
    transfer_ttl_margin: 10,
    ...overrides,
  };
}

function makeAuthStore(config) {
  return new AuthStore({
    database: ":memory:",
    owner: {
      issuer: config.public_url,
      email: "secret-owner@example.test",
      clientId: "secret-client-id.apps.googleusercontent.com",
    },
  });
}

test("resolveInstanceId honors valid --muse-instance flag and generates hex otherwise", () => {
  const explicit = "a".repeat(32);
  assert.equal(resolveInstanceId([`--muse-instance=${explicit}`]), explicit);
  assert.match(resolveInstanceId(["--muse-instance=not-hex"]), /^[0-9a-f]{32}$/);
  assert.notEqual(resolveInstanceId([]), resolveInstanceId([]));
});

test("/healthz and /readyz distinguish components, detect degraded desktop, and leak no secrets", async () => {
  const config = makeConfig();
  const authStore = makeAuthStore(config);
  let desktopReady = false;
  const controllerManager = {
    isReady: () => desktopReady,
    close() {},
  };
  const instanceId = "1".repeat(32);
  const server = createHttpServer({
    config,
    authStore,
    audit: { log() {} },
    controllerManager,
    instanceId,
    adminDesktopExpected: true,
  });

  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Desktop enabled but disconnected -> /healthz 200 (alive), /readyz 503 degraded
    const h1 = await fetch(`${base}/healthz`);
    assert.equal(h1.status, 200);
    const hb1 = await h1.json();
    assert.equal(hb1.status, "ok");
    assert.equal(hb1.instanceId, instanceId);

    const r1 = await fetch(`${base}/readyz`);
    assert.equal(r1.status, 503);
    const rawR1 = await r1.text();
    const rb1 = JSON.parse(rawR1);
    assert.equal(rb1.status, "degraded");
    assert.equal(rb1.ready, false);
    assert.equal(rb1.instance.id, instanceId);
    assert.equal(rb1.components.http.ready, true);
    assert.equal(rb1.components.oauth.ready, true);
    assert.equal(rb1.components.collaboration.status, "disabled");
    assert.equal(rb1.components.desktop.enabled, true);
    assert.equal(rb1.components.desktop.ready, false);
    assert.equal(rb1.components.desktop.status, "disconnected");

    // No sensitive info leaked on public probes
    assert.equal(rawR1.includes("secret-owner@example.test"), false);
    assert.equal(rawR1.includes("secret-client-id"), false);
    assert.equal(rawR1.includes(config.dataDir), false);

    // Desktop becomes ready -> /readyz 200 ok
    desktopReady = true;
    const r2 = await fetch(`${base}/readyz`);
    assert.equal(r2.status, 200);
    const rb2 = await r2.json();
    assert.equal(rb2.status, "ok");
    assert.equal(rb2.ready, true);
    assert.equal(rb2.components.desktop.ready, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    authStore.close();
    fs.rmSync(config.rootDir, { recursive: true, force: true });
  }
});

test("shutdown coordinator drains requests, blocks on active jobs without forcing, and rejects new /mcp work with 503", async () => {
  let savedCalled = 0;
  let closedCalled = 0;
  let activeJobs = 1;
  const statuses = [];
  const coord = createShutdownCoordinator({
    drainTimeoutMs: 120,
    getActiveJobs: () => activeJobs,
    onSaveProgress: () => {
      savedCalled += 1;
    },
    onCloseServer: () => {
      closedCalled += 1;
    },
    onStatus: (s) => statuses.push(s),
  });

  // First attempt: active job prevents draining -> blocked, no server close
  const blocked = await coord.shutdown("local-stop");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.state, "blocked");
  assert.equal(savedCalled, 1);
  assert.equal(closedCalled, 0);
  assert.equal(coord.isDraining(), true);
  assert.equal(coord.beginRequest(), null);
  assert.equal(statuses.at(-1).state, "blocked");

  // Once job finishes, graceful shutdown succeeds
  activeJobs = 0;
  const stopped = await coord.shutdown("local-stop");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, "stopped");
  assert.equal(closedCalled, 1);

  // Verify HTTP server returns 503 server_draining on /mcp when draining
  const config = makeConfig();
  const authStore = makeAuthStore(config);
  const server = createHttpServer({
    config,
    authStore,
    audit: { log() {} },
    controllerManager: null,
    shutdown: coord,
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/mcp`, { method: "POST" });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, "server_draining");

    const hz = await fetch(`${base}/healthz`);
    assert.equal(hz.status, 503);
    assert.equal((await hz.json()).status, "draining");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    authStore.close();
    fs.rmSync(config.rootDir, { recursive: true, force: true });
  }
});

test("createReadinessReporter reports collaboration unavailable when enabled board is closed", () => {
  const config = makeConfig({ collaboration: true, public_url: "https://mcp.example.test" });
  const reporter = createReadinessReporter({
    instanceId: "2".repeat(32),
    config,
    authStore: { issuer: config.public_url, closed: false },
    board: { closed: true, jobs: new Map() },
    controllerManager: null,
  });
  const { statusCode, body } = reporter.readyResponse();
  assert.equal(statusCode, 503);
  assert.equal(body.status, "degraded");
  assert.equal(body.components.collaboration.enabled, true);
  assert.equal(body.components.collaboration.ready, false);
  fs.rmSync(config.rootDir, { recursive: true, force: true });
});

test("instance metadata write and owned removal prevent deleting another instance record", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-meta-test-"));
  const metaPath = path.join(dir, "runtime-instance.json");
  try {
    writeInstanceMetadata(metaPath, {
      instanceId: "a".repeat(32),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      host: "127.0.0.1",
      port: 8765,
      rootDir: dir,
      entryPath: path.join(dir, "src", "index.mjs"),
      stopMarker: path.join(dir, "stop"),
    });
    assert.equal(removeInstanceMetadataIfOwned(metaPath, "b".repeat(32)), false);
    assert.equal(fs.existsSync(metaPath), true);
    assert.equal(removeInstanceMetadataIfOwned(metaPath, "a".repeat(32)), true);
    assert.equal(fs.existsSync(metaPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("build-private.bat stages, verifies, backs up, preserves old binary on failure, and rolls back", { skip: process.platform !== "win32" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-build-test-"));
  const outDir = path.join(tmp, "out");
  const stageDir = path.join(tmp, "stage");
  const fakeCl = path.join(tmp, "fake-cl.cmd");
  const buildBat = path.join(repoRoot, "computer-use", "build-private.bat");

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });

  // Seed existing "old" controller binary and hash
  const oldBytes = Buffer.from("MZOLD-CONTROLLER-BINARY");
  const oldHash = crypto.hash("sha256", oldBytes).toUpperCase();
  fs.writeFileSync(path.join(outDir, "controller-admin.exe"), oldBytes);
  fs.writeFileSync(path.join(outDir, "controller-admin.exe.sha256"), `${oldHash}\n`, "ascii");

  // Fake cl.exe driven by FAKE_CL_MODE
  // Use Node to parse compiler arguments. cmd FOR / delayed expansion breaks
  // paths containing ! and treats quoted /Fe values inconsistently.
  fs.writeFileSync(path.join(tmp, "fake-cl.cjs"), `
    const fs = require("node:fs");
    const out = process.argv.slice(2).find(x => x.toLowerCase().startsWith("/fe:"))?.slice(4);
    if (!out) process.exit(8);
    if (process.env.FAKE_CL_MODE === "fail") process.exit(9);
    fs.writeFileSync(out, process.env.FAKE_CL_MODE === "badpe" ? "NOT-A-PE" : "MZNEW-CONTROLLER-BINARY");
  `);
  fs.writeFileSync(fakeCl, '@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "%~dp0fake-cl.cjs" %*\r\nexit /b %errorlevel%\r\n', "ascii");

  const runBuild = (args = [], extraEnv = {}) => {
    const env = {
      ...process.env,
      BUILD_PRIVATE_OUT_DIR: outDir,
      BUILD_PRIVATE_STAGE_DIR: stageDir,
      BUILD_PRIVATE_SKIP_VCVARS: "1",
      BUILD_PRIVATE_SKIP_SOURCE_CHECK: "1",
      BUILD_PRIVATE_CL: fakeCl,
      ...extraEnv,
    };
    try {
      execFileSync("cmd.exe", ["/c", buildBat, ...args], { env, encoding: "utf8", stdio: "pipe" });
      return 0;
    } catch (e) {
      return e.status ?? 1;
    }
  };

  try {
    // 1. Compile failure leaves old binary & hash intact
    assert.notEqual(runBuild([], { FAKE_CL_MODE: "fail" }), 0);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe")).toString(), oldBytes.toString());
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), oldHash);

    // 2. Invalid PE artifact fails verification and leaves old binary intact
    assert.notEqual(runBuild([], { FAKE_CL_MODE: "badpe" }), 0);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe")).toString(), oldBytes.toString());
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), oldHash);

    // 3. Valid build promotes new binary and creates .bak + uppercase sha256
    assert.equal(runBuild([], { FAKE_CL_MODE: "ok" }), 0);
    const newBytes = fs.readFileSync(path.join(outDir, "controller-admin.exe"));
    const newHash = crypto.hash("sha256", newBytes).toUpperCase();
    assert.equal(newBytes.toString(), "MZNEW-CONTROLLER-BINARY");
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), newHash);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.bak")).toString(), oldBytes.toString());

    // 4. Rollback restores old binary & verifies hash
    assert.equal(runBuild(["--rollback"]), 0);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe")).toString(), oldBytes.toString());
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), oldHash);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
