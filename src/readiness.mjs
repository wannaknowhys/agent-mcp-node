// Isolated readiness & liveness probe helpers (no secrets exposed on public endpoints).

import { randomBytes } from "node:crypto";
import { SERVER_NAME, SERVER_VERSION } from "./version.mjs";

const INSTANCE_RE = /^[0-9a-f]{32}$/;

export function resolveInstanceId(argv = [], env = {}) {
  const fromArg = Array.isArray(argv)
    ? argv.find((arg) => typeof arg === "string" && arg.startsWith("--muse-instance="))
    : undefined;
  if (fromArg) {
    const candidate = fromArg.slice("--muse-instance=".length);
    if (INSTANCE_RE.test(candidate)) return candidate;
  }
  const fromEnv = typeof env?.MCP_INSTANCE_ID === "string" ? env.MCP_INSTANCE_ID.trim() : "";
  if (INSTANCE_RE.test(fromEnv)) return fromEnv;
  return randomBytes(16).toString("hex");
}

function checkOAuth({ config, authStore }) {
  const enabled = true;
  if (!config?.public_url || !authStore) {
    return { enabled, ready: false, status: "unavailable" };
  }
  if (authStore.issuer !== config.public_url) {
    return { enabled, ready: false, status: "misconfigured" };
  }
  if (authStore.closed === true) {
    return { enabled, ready: false, status: "closed" };
  }
  return { enabled, ready: true, status: "ok" };
}

function checkCollaboration({ config, board }) {
  const enabled = config?.collaboration === true;
  if (!enabled) {
    return { enabled: false, ready: true, status: "disabled" };
  }
  if (!board || board.closed === true) {
    return { enabled: true, ready: false, status: "unavailable" };
  }
  const activeJobs = board.jobs instanceof Map ? board.jobs.size : 0;
  return {
    enabled: true,
    ready: true,
    status: "ok",
    activeJobs,
  };
}

function checkDesktop({ config, controllerManager, adminDesktopExpected = false }) {
  const enabled = Boolean(config?.computer_controller) || adminDesktopExpected || Boolean(controllerManager);
  if (!enabled) {
    return { enabled: false, ready: true, status: "disabled" };
  }
  if (!controllerManager) {
    return { enabled: true, ready: false, status: "unavailable" };
  }
  try {
    // AdminController.ensure() is synchronous and throws when disconnected.
    // ControllerManager.ensure() may be async; check cached state without spawning.
    if (typeof controllerManager.isReady === "function") {
      const ok = Boolean(controllerManager.isReady());
      return { enabled: true, ready: ok, status: ok ? "ok" : "disconnected" };
    }
    if (typeof controllerManager.ensure === "function") {
      const res = controllerManager.ensure();
      if (res && typeof res.then === "function") {
        // Avoid triggering async side effects (like starting a process) inside a GET probe.
        res.catch(() => {});
        const ok = Boolean(controllerManager.info || controllerManager.connected);
        return { enabled: true, ready: ok, status: ok ? "ok" : "disconnected" };
      }
      return { enabled: true, ready: Boolean(res), status: res ? "ok" : "disconnected" };
    }
    return { enabled: true, ready: false, status: "unavailable" };
  } catch {
    return { enabled: true, ready: false, status: "disconnected" };
  }
}

export function createReadinessReporter({
  instanceId = resolveInstanceId(),
  pid = process.pid,
  startedAt = new Date().toISOString(),
  config,
  authStore,
  board,
  controllerManager,
  adminDesktopExpected = false,
  isDraining = () => false,
  inFlightCount = () => 0,
} = {}) {
  function snapshot() {
    const draining = Boolean(isDraining());
    const oauth = checkOAuth({ config, authStore });
    const collaboration = checkCollaboration({ config, board });
    const desktop = checkDesktop({ config, controllerManager, adminDesktopExpected });
    const httpComponent = {
      enabled: true,
      ready: !draining,
      status: draining ? "draining" : "ok",
      inFlight: Math.max(0, Number(inFlightCount()) || 0),
    };

    const enabledChecks = [httpComponent, oauth, collaboration, desktop].filter((c) => c.enabled);
    const allEnabledReady = enabledChecks.every((c) => c.ready);
    const status = draining ? "draining" : allEnabledReady ? "ok" : "degraded";
    const ready = !draining && allEnabledReady;

    return {
      status,
      ready,
      draining,
      server: SERVER_NAME,
      version: SERVER_VERSION,
      instance: {
        id: instanceId,
        pid,
        startedAt,
      },
      components: {
        http: httpComponent,
        oauth,
        collaboration,
        desktop,
      },
    };
  }

  function healthResponse() {
    const draining = Boolean(isDraining());
    return {
      statusCode: draining ? 503 : 200,
      body: {
        status: draining ? "draining" : "ok",
        server: SERVER_NAME,
        version: SERVER_VERSION,
        instanceId,
        draining,
      },
    };
  }

  function readyResponse() {
    const snap = snapshot();
    return {
      statusCode: snap.ready ? 200 : 503,
      body: snap,
    };
  }

  return {
    instanceId,
    pid,
    startedAt,
    snapshot,
    healthResponse,
    readyResponse,
  };
}
