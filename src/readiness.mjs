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
  if (board.startupRecovered !== true) return { enabled: true, ready: false, status: "recovering", activeJobs };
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
    // Readiness never calls ensure(): that can start or restart a desktop process.
    if (typeof controllerManager.isReady === "function") {
      const ok = controllerManager.isReady() === true;
      return { enabled: true, ready: ok, status: ok ? "ok" : "disconnected" };
    }
    return { enabled: true, ready: false, status: "unavailable" };
  } catch {
    return { enabled: true, ready: false, status: "disconnected" };
  }
}

function checkBrowser({ config, browserRuntime, browserManager }) {
  const runtime = browserRuntime ?? null;
  const manager = browserManager ?? runtime?.manager ?? null;
  if (!runtime && !manager) {
    // Reporter not wired with a browser runtime (unit tests): not a failure.
    return { enabled: false, ready: true, status: "disabled" };
  }
  // Status probe only: readiness never launches the browser, and an idle
  // (not-yet-launched) browser does not make the MCP unready (design §2).
  let summary;
  try {
    summary = runtime
      ? runtime.statusSummary()
      : (() => {
          const s = manager.status();
          return {
            enabled: s.enabled, state: s.state, draining: s.draining,
            sessionCount: s.sessionCount, tabCount: s.tabCount, inFlight: s.inFlight,
          };
        })();
  } catch {
    return { enabled: true, ready: true, status: "degraded", state: "degraded" };
  }
  if (!summary.enabled || config?.browser_enabled === false) {
    return { enabled: false, ready: true, status: "disabled", state: "disabled" };
  }
  const closing = summary.draining || summary.state === "closing";
  return {
    enabled: true,
    ready: !closing,
    status: closing ? "draining" : summary.state,
    state: summary.state,
    sessionCount: summary.sessionCount ?? 0,
    tabCount: summary.tabCount ?? 0,
    inFlight: summary.inFlight ?? 0,
  };
}

export function createReadinessReporter({
  instanceId = resolveInstanceId(),
  pid = process.pid,
  startedAt = new Date(Date.now() - process.uptime()*1000).toISOString(),
  config,
  authStore,
  board,
  controllerManager,
  browserRuntime = null,
  browserManager = null,
  adminDesktopExpected = false,
  isDraining = () => false,
  inFlightCount = () => 0,
  desktopProbeCacheMs = 2000,
  desktopProbeTimeoutMs = 2500,
} = {}) {
  let cachedDesktopProbe = null;
  let cachedDesktopAt = 0;
  let pendingDesktopProbe = null;

  function withTimeout(promise, timeoutMs) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("desktop_probe_timeout")), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([
      promise.finally(() => {
        if (timer) clearTimeout(timer);
      }),
      timeoutPromise,
    ]);
  }

  async function probeDesktop({ force = false } = {}) {
    const enabled = Boolean(config?.computer_controller) || adminDesktopExpected || Boolean(controllerManager);
    if (!enabled) {
      return { enabled: false, ready: true, status: "disabled" };
    }
    if (!controllerManager) {
      return { enabled: true, ready: false, status: "unavailable" };
    }
    if (typeof controllerManager.probeReady !== "function") {
      return checkDesktop({ config, controllerManager, adminDesktopExpected });
    }
    const now = Date.now();
    if (!force && cachedDesktopProbe && now - cachedDesktopAt < desktopProbeCacheMs) {
      return cachedDesktopProbe;
    }
    if (pendingDesktopProbe) {
      return pendingDesktopProbe;
    }
    pendingDesktopProbe = (async () => {
      let ok = false;
      try {
        ok = (await withTimeout(Promise.resolve(controllerManager.probeReady()), desktopProbeTimeoutMs)) === true;
      } catch {
        ok = false;
      }
      const result = { enabled: true, ready: ok, status: ok ? "ok" : "disconnected" };
      // Cache only short-lived healthy probes or briefly remember failures to avoid probe storms;
      // draining/oauth/collab/browser are always evaluated live inside snapshot().
      cachedDesktopProbe = result;
      cachedDesktopAt = Date.now();
      return result;
    })().finally(() => {
      pendingDesktopProbe = null;
    });
    return pendingDesktopProbe;
  }

  function snapshot(desktopProbe = undefined) {
    const draining = Boolean(isDraining());
    const oauth = checkOAuth({ config, authStore });
    const collaboration = checkCollaboration({ config, board });
    const desktop = desktopProbe ?? checkDesktop({ config, controllerManager, adminDesktopExpected });
    const browser = checkBrowser({ config, browserRuntime, browserManager });
    const httpComponent = {
      enabled: true,
      ready: !draining,
      status: draining ? "draining" : "ok",
      inFlight: Math.max(0, Number(inFlightCount()) || 0),
    };

    const enabledChecks = [httpComponent, oauth, collaboration, desktop, browser].filter((c) => c.enabled);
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
        browser,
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

  function publicReadiness(snap) {
    // Restart-Mcp checks both identity fields against runtime-instance.json.
    // Keep detailed workload counters in the internal snapshot only.
    const components = {};
    for (const [name, { enabled, ready, status }] of Object.entries(snap.components)) {
      components[name] = { enabled, ready, status };
    }
    const browser = components.browser;
    // Session/tab counts are operational capacity signals existing probes
    // already consume; keep them, unlike workload and startup details.
    for (const key of ["sessionCount", "tabCount"]) {
      const value = snap.components.browser?.[key];
      if (Number.isInteger(value) && value >= 0) browser[key] = value;
    }
    if (browser.enabled) {
      const states = ["idle", "launching", "ready", "degraded", "closing", "draining"];
      if (!states.includes(browser.status)) browser.status = "degraded";
      browser.state = browser.status;
    } else {
      browser.state = "disabled";
    }
    return {
      statusCode: snap.ready ? 200 : 503,
      body: {
        status: snap.status, ready: snap.ready, draining: snap.draining,
        instance: { id: instanceId, pid },
        components,
      },
    };
  }

  function readyResponse() {
    return publicReadiness(snapshot());
  }

  return {
    instanceId,
    pid,
    startedAt,
    snapshot,
    healthResponse,
    readyResponse,
    async probeSnapshot({ force = false } = {}) {
      const desktop = await probeDesktop({ force });
      return snapshot(desktop);
    },
    async probeReadyResponse() {
      if (typeof controllerManager?.probeReady !== "function") return readyResponse();
      const desktop = await probeDesktop({ force: true });
      return publicReadiness(snapshot(desktop));
    },
  };
}
