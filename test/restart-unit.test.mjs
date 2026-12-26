import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createReadinessReporter, resolveInstanceId } from "../src/readiness.mjs";
import {
  createShutdownCoordinator,
  removeInstanceMetadataIfOwned,
  writeInstanceMetadata,
} from "../src/shutdown.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

test("resolveInstanceId honors valid --muse-instance flag and generates hex otherwise", () => {
  const explicit = "a".repeat(32);
  assert.equal(resolveInstanceId([`--muse-instance=${explicit}`]), explicit);
  assert.match(resolveInstanceId(["--muse-instance=not-hex"]), /^[0-9a-f]{32}$/);
  assert.notEqual(resolveInstanceId([]), resolveInstanceId([]));
});

test("createReadinessReporter distinguishes components and detects degraded states without secrets", () => {
  const id = "2".repeat(32);
  const r = createReadinessReporter({
    instanceId: id,
    config: { public_url: "https://mcp.example.test", collaboration: true },
    authStore: { issuer: "https://mcp.example.test", closed: false },
    board: { closed: true, jobs: new Map() },
    controllerManager: { isReady: () => false },
    adminDesktopExpected: true,
  });
  const res = r.readyResponse();
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.status, "degraded");
  assert.equal(res.body.ready, false);
  assert.equal(res.body.instance.id, id);
  assert.equal(res.body.components.oauth.ready, true);
  assert.equal(res.body.components.collaboration.enabled, true);
  assert.equal(res.body.components.collaboration.ready, false);
  assert.equal(res.body.components.desktop.enabled, true);
  assert.equal(res.body.components.desktop.ready, false);
});

test("createShutdownCoordinator drains, blocks on active jobs without forcing, and stops once clear", async () => {
  let jobs = 1;
  let closed = 0;
  let saved = 0;
  const statuses = [];
  const coord = createShutdownCoordinator({
    drainTimeoutMs: 80,
    getActiveJobs: () => jobs,
    onSaveProgress: () => { saved += 1; },
    onCloseServer: () => { closed += 1; },
    onStatus: (s) => statuses.push(s),
  });

  const blocked = await coord.shutdown("local-stop");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.state, "blocked");
  assert.equal(saved, 1);
  assert.equal(closed, 0);
  assert.equal(coord.isDraining(), true);
  assert.equal(coord.beginRequest(), null);
  assert.equal(statuses.at(-1).state, "blocked");

  jobs = 0;
  const stopped = await coord.shutdown("local-stop");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.state, "stopped");
  assert.equal(closed, 1);
});

test("instance metadata write and owned removal prevent deleting another instance record", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-meta-unit-"));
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-build-unit-"));
  const outDir = path.join(tmp, "out");
  const stageDir = path.join(tmp, "stage");
  const fakeCl = path.join(tmp, "fake-cl.cmd");
  const buildBat = path.join(repoRoot, "computer-use", "build-private.bat");

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const oldBytes = Buffer.from("MZOLD-CONTROLLER-BINARY");
  const oldHash = crypto.hash("sha256", oldBytes).toUpperCase();
  fs.writeFileSync(path.join(outDir, "controller-admin.exe"), oldBytes);
  fs.writeFileSync(path.join(outDir, "controller-admin.exe.sha256"), `${oldHash}\n`, "ascii");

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
      if (process.env.DEBUG_BUILD_TEST) {
        console.error("BUILD EXIT:", e.status, "\nSTDOUT:", e.stdout, "\nSTDERR:", e.stderr);
      }
      return e.status ?? 1;
    }
  };

  try {
    assert.notEqual(runBuild([], { FAKE_CL_MODE: "fail" }), 0);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe")).toString(), oldBytes.toString());
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), oldHash);

    assert.notEqual(runBuild([], { FAKE_CL_MODE: "badpe" }), 0);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe")).toString(), oldBytes.toString());
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), oldHash);

    assert.equal(runBuild([], { FAKE_CL_MODE: "ok" }), 0);
    const newBytes = fs.readFileSync(path.join(outDir, "controller-admin.exe"));
    const newHash = crypto.hash("sha256", newBytes).toUpperCase();
    assert.equal(newBytes.toString(), "MZNEW-CONTROLLER-BINARY");
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), newHash);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.bak")).toString(), oldBytes.toString());

    assert.equal(runBuild(["--rollback"]), 0);
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe")).toString(), oldBytes.toString());
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), oldHash);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("readiness never starts desktop controller and waits for collaboration recovery", async () => {
  let calls=0;
  const board={closed:false,startupRecovered:false,jobs:new Map()};
  const controllerManager={ensure:async()=>{calls++;},probeReady:async()=>true};
  const reporter=createReadinessReporter({config:{public_url:"https://mcp.example.test",collaboration:true},
    authStore:{issuer:"https://mcp.example.test"},board,controllerManager});
  const starting=await reporter.probeReadyResponse();
  assert.equal(starting.statusCode,503);
  assert.equal(starting.body.components.collaboration.status,"recovering");
  board.startupRecovered=true;
  assert.equal((await reporter.probeReadyResponse()).statusCode,200);
  assert.equal(calls,0);
});
test("shutdown refuses to close if progress cannot be saved", async () => {
  let closed=false;
  const coordinator=createShutdownCoordinator({
    drainTimeoutMs:10,onSaveProgress:()=>{throw Error("disk full");},onCloseServer:()=>{closed=true;},logger:{error(){}}
  });
  const blocked=await coordinator.shutdown("test");
  assert.equal(blocked.state,"blocked");
  assert.equal(blocked.progressSaved,false);
  assert.equal(closed,false);
});

test("Restart-Mcp.ps1 regression guards: build failure, freshness, rollback, lock, detach", () => {
  const script = fs.readFileSync(path.join(repoRoot, "scripts", "Restart-Mcp.ps1"), "utf8");
  // Build/promotion failure must be reported as failure, never SUCCESS.
  assert.match(script, /PARTIAL\/build_failed/);
  assert.match(script, /exit 8/);
  assert.doesNotMatch(script, /WARNING: controller build failed/);
  // Verified controllers are stopped; readiness requires startedAt freshness.
  assert.match(script, /Stop-VerifiedControllers -Controllers \$targets\.Controllers/);
  assert.match(script, /-StartedAfter \$launchAt/);
  assert.match(script, /stale\/old instance/);
  // Rollback recovers the service and re-verifies, with distinct exit codes.
  assert.match(script, /Invoke-ControllerRollbackRecovery/);
  assert.match(script, /exit 12/);
  assert.match(script, /exit 13/);
  // Cross-session lock + abandoned mutex + stale replacement recheck.
  assert.match(script, /Global\\AgentMcpRestart-/);
  assert.match(script, /AbandonedMutexException/);
  assert.match(script, /lock_replaced/);
  // Port listeners enumerated and filtered by address.
  assert.match(script, /Resolve-PortListeners/);
  assert.match(script, /PortOwnerPids/);
  // Detach forwards timeouts; params are range-validated.
  assert.match(script, /'-StopTimeoutSeconds', "\$StopTimeout"/);
  assert.match(script, /'-ReadyTimeoutSeconds', "\$ReadyTimeout"/);
  assert.match(script, /\[ValidateRange\(1, 3600\)\]\s*\[int\]\$StopTimeoutSeconds/);
  // No hardcoded trial-host fallback; stop marker removed on blocked/timeout.
  assert.doesNotMatch(script, /else \{ '192\.168\.1\.2' \}/);
  assert.match(script, /Remove-StopMarker -MarkerPath \$marker/);
});

test("build-private.bat rollback regenerates hash when backup hash is missing", { skip: process.platform !== "win32" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-build-rb-"));
  const outDir = path.join(tmp, "out");
  const stageDir = path.join(tmp, "stage");
  const buildBat = path.join(repoRoot, "computer-use", "build-private.bat");
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const oldBytes = Buffer.from("MZOLD-CONTROLLER-BINARY");
  const oldHash = crypto.hash("sha256", oldBytes).toUpperCase();
  // Promoted (new) binary + its hash live; backup exe exists, backup hash does not.
  fs.writeFileSync(path.join(outDir, "controller-admin.exe"), Buffer.from("MZNEW-CONTROLLER-BINARY"));
  fs.writeFileSync(path.join(outDir, "controller-admin.exe.sha256"), `${"F".repeat(64)}\n`, "ascii");
  fs.writeFileSync(path.join(outDir, "controller-admin.exe.bak"), oldBytes);
  const env = {
    ...process.env,
    BUILD_PRIVATE_OUT_DIR: outDir,
    BUILD_PRIVATE_STAGE_DIR: stageDir,
    BUILD_PRIVATE_SKIP_VCVARS: "1",
    BUILD_PRIVATE_SKIP_SOURCE_CHECK: "1",
  };
  try {
    execFileSync("cmd.exe", ["/c", buildBat, "--rollback"], { env, encoding: "utf8", stdio: "pipe" });
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe")).toString(), oldBytes.toString());
    assert.equal(fs.readFileSync(path.join(outDir, "controller-admin.exe.sha256"), "utf8").trim(), oldHash);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
