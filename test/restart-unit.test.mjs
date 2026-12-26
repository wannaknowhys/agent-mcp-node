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

  fs.writeFileSync(
    fakeCl,
    [
      "@echo off",
      "setlocal EnableDelayedExpansion",
      'set "OUT="',
      "for %%A in (%*) do (",
      '  set "ARG=%%~A"',
      '  if /I "!ARG:~0,4!"=="/Fe:" set "OUT=!ARG:~4!"',
      ")",
      'if "%FAKE_CL_MODE%"=="fail" exit /b 9',
      'if "%FAKE_CL_MODE%"=="badpe" (node -e "require(\'fs\').writeFileSync(process.argv[1], Buffer.from(\'NOT-A-PE\'))" "%OUT%" & exit /b 0)',
      'node -e "require(\'fs\').writeFileSync(process.argv[1], Buffer.from(\'MZNEW-CONTROLLER-BINARY\'))" "%OUT%"',
      "exit /b 0",
    ].join("\r\n"),
    "ascii",
  );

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
