// Isolated graceful shutdown & drain coordinator (no startup lock; complements P0-01).

import fs from "node:fs";
import path from "node:path";

const DEFAULT_DRAIN_TIMEOUT_MS = 15000;
const POLL_INTERVAL_MS = 100;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createShutdownCoordinator({
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  getActiveJobs = () => 0,
  onSaveProgress = null,
  onCloseServer = null,
  onCloseResources = null,
  onStatus = null,
  logger = console,
} = {}) {
  let draining = false;
  let inFlight = 0;
  let shutdownPromise = null;
  let lastResult = null;
  const idleWaiters = new Set();

  function notifyIdleIfReady() {
    if (inFlight > 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  function beginRequest() {
    if (draining) return null;
    inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      inFlight = Math.max(0, inFlight - 1);
      notifyIdleIfReady();
    };
  }

  async function waitForDrain(timeoutMs) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
      const activeJobs = Math.max(0, Number(getActiveJobs?.()) || 0);
      if (inFlight === 0 && activeJobs === 0) {
        return { drained: true, inFlight: 0, activeJobs: 0 };
      }
      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(10, deadline - Date.now())));
    }
    const activeJobs = Math.max(0, Number(getActiveJobs?.()) || 0);
    return {
      drained: inFlight === 0 && activeJobs === 0,
      inFlight,
      activeJobs,
    };
  }

  async function emitStatus(payload) {
    lastResult = payload;
    if (typeof onStatus === "function") {
      try {
        await onStatus(payload);
      } catch {
        // Status persistence must not break shutdown reporting.
      }
    }
  }

  function shutdown(signal = "SIGTERM", { forceCloseOnTimeout = false } = {}) {
    if (shutdownPromise) return shutdownPromise;
    draining = true;

    shutdownPromise = (async () => {
      const initialActiveJobs = Math.max(0, Number(getActiveJobs?.()) || 0);
      const initialInFlight = inFlight;

      let progressSaved = true;
      let saveError = null;
      if (typeof onSaveProgress === "function") {
        try {
          await onSaveProgress({ signal, activeJobs: initialActiveJobs, inFlight: initialInFlight });
        } catch (err) {
          progressSaved = false;
          saveError = err?.message || String(err);
          logger?.error?.("[shutdown] failed to save progress:", saveError);
        }
      }

      const drainState = await waitForDrain(drainTimeoutMs);
      if (!progressSaved || (!drainState.drained && !forceCloseOnTimeout)) {
        const reason = !progressSaved ? "Failed to save progress; refusing unsafe stop." : `Drain timed out with ${drainState.inFlight} in-flight request(s) and ${drainState.activeJobs} active collaboration job(s). Refusing unsafe stop.`;
        const result = {
          ok: false,
          state: "blocked",
          signal,
          reason,
          progressSaved,
          saveError,
          inFlight: drainState.inFlight,
          activeJobs: drainState.activeJobs,
          at: new Date().toISOString(),
        };
        await emitStatus(result);
        // Allow continued serving or manual retry if blocked? Keep draining=true so no new jobs start.
        shutdownPromise = null;
        return result;
      }

      let serverClosed = true;
      if (typeof onCloseServer === "function") {
        try {
          await onCloseServer();
        } catch (err) {
          serverClosed = false;
          logger?.error?.("[shutdown] server close error:", err?.message || String(err));
        }
      }

      if (typeof onCloseResources === "function") {
        try {
          await onCloseResources();
        } catch (err) {
          logger?.error?.("[shutdown] resource close error:", err?.message || String(err));
        }
      }

      const result = {
        ok: progressSaved && serverClosed && drainState.drained,
        state: drainState.drained ? "stopped" : "forced",
        signal,
        reason: drainState.drained
          ? "graceful_shutdown_complete"
          : `forced_after_timeout(inFlight=${drainState.inFlight},activeJobs=${drainState.activeJobs})`,
        progressSaved,
        saveError,
        serverClosed,
        inFlight: drainState.inFlight,
        activeJobs: drainState.activeJobs,
        at: new Date().toISOString(),
      };
      await emitStatus(result);
      return result;
    })();

    return shutdownPromise;
  }

  return {
    isDraining: () => draining,
    inFlightCount: () => inFlight,
    beginRequest,
    lastResult: () => lastResult,
    shutdown,
  };
}

/**
 * Atomically write a JSON file using temp file + rename.
 */
export function writeJsonAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Write non-secret runtime instance metadata for Restart-Mcp.ps1 strict verification.
 */
export function writeInstanceMetadata(filePath, { instanceId, pid = process.pid, startedAt, host, port, rootDir, entryPath, stopMarker }) {
  const payload = {
    instanceId,
    pid,
    startedAt,
    host,
    port,
    rootDir,
    entryPath,
    stopMarker,
  };
  writeJsonAtomic(filePath, payload);
  return payload;
}

/**
 * Remove runtime instance metadata only if it still belongs to this instanceId.
 */
export function removeInstanceMetadataIfOwned(filePath, instanceId) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const raw = fs.readFileSync(filePath, "utf8");
    const data = JSON.parse(raw);
    if (data?.instanceId === instanceId) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
