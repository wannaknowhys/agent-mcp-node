// Playwright tracing (PW-03, design §5): off by default, started only by an
// explicit trace-start, bounded in time and output size. The trace file is
// written to an integrator-prepared staging path and committed through the
// same guarded artifact services as downloads; this module never invents a
// destination. Screenshots/snapshots/sources default off (sensitive pages).

import fs from "node:fs";
import path from "node:path";
import { BrowserArtifactError, invalidArgument } from "./diagnostic.mjs";
import { sha256File } from "./download.mjs";
import { DEFAULT_BROWSER_LIMITS, withTimeout } from "./lifecycle.mjs";

export const DEFAULT_TRACE_MAX_DURATION_MS = 5 * 60 * 1000;
export const DEFAULT_TRACE_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_TRACES = DEFAULT_BROWSER_LIMITS.maxTraces;

const active = new WeakMap(); // context tracing object -> state
const activeStates = new Set(); // tracks concurrent active/starting/stopping trace count

function tracingOf(page, services) {
  const tracing = services.tracing
    ?? (typeof page?.context === "function" ? page.context()?.tracing : null)
    ?? page?.context?.tracing
    ?? null;
  if (!tracing || typeof tracing.start !== "function" || typeof tracing.stop !== "function") {
    throw new BrowserArtifactError("UNSUPPORTED", "trace requires page.context().tracing (or injected services.tracing)");
  }
  return tracing;
}

function keyOf(page, services) {
  // The Tracing object is stable per BrowserContext; page.context() wrappers
  // are not guaranteed to be identical objects across calls.
  return services.tracing
    ?? (typeof page?.context === "function" ? page.context()?.tracing : null)
    ?? page?.context?.tracing
    ?? page;
}

function removeState(key, state) {
  if (state?.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  if (active.get(key) === state) {
    active.delete(key);
  }
  activeStates.delete(state);
}

export function activeTraceCount() {
  return activeStates.size;
}

export function isTracing(page, services = {}) {
  try {
    const state = active.get(keyOf(page, services));
    return Boolean(state && (state.phase === "recording" || state.phase === "starting" || state.phase === "stopping"));
  } catch {
    return false;
  }
}

export async function startTrace(page, params = {}, services = {}) {
  const tracing = tracingOf(page, services);
  const key = keyOf(page, services);
  if (active.has(key)) {
    const current = active.get(key);
    throw new BrowserArtifactError(
      "SESSION_CONFLICT",
      current?.phase === "stopping"
        ? "a trace is currently stopping for this browser context; wait for it to finish"
        : "a trace is already recording or starting for this browser context; trace-stop it first",
    );
  }
  const maxTraces = Number.isInteger(services.maxConcurrentTraces) && services.maxConcurrentTraces > 0
    ? services.maxConcurrentTraces
    : DEFAULT_MAX_CONCURRENT_TRACES;
  if (activeStates.size >= maxTraces) {
    throw new BrowserArtifactError(
      "RESOURCE_LIMIT",
      `concurrent trace limit reached (maxTraces=${maxTraces}); stop an existing trace first`,
    );
  }
  const serverMaxDurationMs = Number.isFinite(services.traceMaxDurationMs) && services.traceMaxDurationMs > 0
    ? Math.floor(services.traceMaxDurationMs)
    : DEFAULT_TRACE_MAX_DURATION_MS;
  const maxDurationMs = params.maxDurationMs ?? serverMaxDurationMs;
  if (typeof maxDurationMs !== "number" || !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > 30 * 60 * 1000) {
    throw invalidArgument("maxDurationMs must be a number between 1 and 1800000");
  }
  if (maxDurationMs > serverMaxDurationMs) {
    throw new BrowserArtifactError(
      "RESOURCE_LIMIT",
      `maxDurationMs=${maxDurationMs} exceeds server trace duration limit ${serverMaxDurationMs}; single-call parameters cannot raise server caps`,
    );
  }
  const serverMaxBytes = Number.isFinite(services.traceMaxBytes) && services.traceMaxBytes > 0
    ? Math.floor(services.traceMaxBytes)
    : DEFAULT_TRACE_MAX_BYTES;
  const maxBytes = params.maxBytes ?? serverMaxBytes;
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw invalidArgument("maxBytes must be a positive number");
  }
  if (Math.floor(maxBytes) > serverMaxBytes) {
    throw new BrowserArtifactError(
      "RESOURCE_LIMIT",
      `maxBytes=${Math.floor(maxBytes)} exceeds server trace byte limit ${serverMaxBytes}; single-call parameters cannot raise server resource caps`,
    );
  }

  // Synchronously reserve the context and global concurrency slot before awaiting tracing.start.
  const state = {
    tracing,
    phase: "starting",
    startedAt: Date.now(),
    maxDurationMs,
    maxBytes,
    timer: null,
    autoStopped: false,
    disposed: false,
  };
  active.set(key, state);
  activeStates.add(state);

  try {
    await tracing.start({
      screenshots: params.screenshots === true,
      snapshots: params.snapshots === true,
      sources: params.sources === true,
      title: typeof params.title === "string" ? params.title.slice(0, 200) : undefined,
    });
  } catch (err) {
    removeState(key, state);
    throw err;
  }

  // If disposed/closed while starting, immediately stop and discard.
  if (state.disposed) {
    removeState(key, state);
    await Promise.resolve(tracing.stop()).catch(() => {});
    throw new BrowserArtifactError("BROWSER_OFFLINE", "browser context closed while trace was starting");
  }

  state.phase = "recording";
  state.startedAt = Date.now();
  state.timer = setTimeout(() => {
    if (state.phase !== "recording") return;
    state.autoStopped = true;
    state.phase = "stopping";
    // Bound the recording even if nobody calls trace-stop; discard output.
    Promise.resolve(tracing.stop()).catch(() => {}).finally(() => removeState(key, state));
  }, maxDurationMs);
  state.timer.unref?.();

  return {
    status: "recording",
    startedAt: new Date(state.startedAt).toISOString(),
    maxDurationMs,
    maxBytes,
    screenshots: params.screenshots === true,
    snapshots: params.snapshots === true,
    sources: params.sources === true,
  };
}

export async function stopTrace(page, params = {}, tabContext = {}, services = {}) {
  const key = keyOf(page, services);
  const state = active.get(key);
  if (!state) {
    throw invalidArgument("no trace is recording for this browser context (trace is off by default; trace-start first)");
  }
  if (state.phase === "starting") {
    throw new BrowserArtifactError("SESSION_CONFLICT", "trace is still starting for this browser context; retry after start finishes");
  }
  if (state.phase === "stopping") {
    throw new BrowserArtifactError("SESSION_CONFLICT", "trace-stop is already in progress for this browser context");
  }

  const prepare = services.prepareTrace ?? services.prepareArtifact ?? services.prepareDownload;
  const commit = services.commitTrace ?? services.commitArtifact ?? services.commitDownload;
  if (typeof prepare !== "function" || typeof commit !== "function") {
    throw new BrowserArtifactError(
      "UNSUPPORTED",
      "trace-stop requires injected prepare/commit artifact services (guarded paths are wired by the integrator); the trace keeps recording until they are provided or maxDurationMs elapses",
    );
  }

  // Synchronously reserve stopping phase before awaiting prepare so concurrent stop calls conflict cleanly.
  state.phase = "stopping";
  let prepared;
  try {
    prepared = await prepare({
      suggestedFilename: "trace.zip",
      destination: params.destination ?? null,
      kind: "trace",
      tabId: tabContext.tabId ?? null,
      sessionId: tabContext.sessionId ?? null,
      maxBytes: state.maxBytes,
    });
    if (!prepared?.stagingPath) {
      throw new BrowserArtifactError("UNSUPPORTED", "prepare for trace must return { stagingPath }");
    }
  } catch (err) {
    if (!state.disposed && !state.autoStopped && active.get(key) === state) {
      state.phase = "recording";
    }
    throw err;
  }

  if (state.disposed || state.autoStopped || active.get(key) !== state) {
    try {
      if (typeof prepared.cleanup === "function") await prepared.cleanup();
      else if (typeof prepared.discard === "function") await prepared.discard();
      else await fs.promises.rm(prepared.stagingPath, { force: true });
    } catch { /* best effort */ }
    throw new BrowserArtifactError("BROWSER_OFFLINE", "trace was already stopped or disposed before commit");
  }

  removeState(key, state);
  const stopTimeoutMs = Number.isFinite(services.traceStopTimeoutMs) && services.traceStopTimeoutMs > 0
    ? Math.floor(services.traceStopTimeoutMs)
    : Number.isFinite(services.closeTimeoutMs) && services.closeTimeoutMs > 0
      ? Math.max(Math.floor(services.closeTimeoutMs), 5000)
      : 15_000;
  try {
    await withTimeout(() => Promise.resolve(state.tracing.stop({ path: prepared.stagingPath })), {
      timeoutMs: stopTimeoutMs,
      signal: tabContext?.signal ?? null,
      message: `trace-stop timed out after ${stopTimeoutMs}ms; staging discarded`,
      outcomeUnknown: true,
    });
    const size = (await fs.promises.stat(prepared.stagingPath)).size;
    if (size > state.maxBytes) {
      throw new BrowserArtifactError("RESOURCE_LIMIT", `trace is ${size} bytes, over the ${state.maxBytes}-byte limit; discarded`);
    }
    const sha256 = await sha256File(prepared.stagingPath);
    const committed = await commit({
      stagingPath: prepared.stagingPath,
      destination: params.destination ?? prepared.finalPath ?? null,
      suggestedFilename: "trace.zip",
      kind: "trace",
      size,
      sha256,
      tabId: tabContext.tabId ?? null,
      sessionId: tabContext.sessionId ?? null,
    });
    const finalPath = committed?.path ?? committed?.finalPath ?? prepared.finalPath ?? params.destination ?? null;
    if (!finalPath || path.resolve(finalPath) !== path.resolve(prepared.stagingPath)) {
      await fs.promises.rm(prepared.stagingPath, { force: true }).catch(() => {});
    }
    return {
      status: "stopped",
      path: finalPath,
      size,
      sha256,
      durationMs: Date.now() - state.startedAt,
    };
  } catch (err) {
    try {
      if (typeof prepared.cleanup === "function") await prepared.cleanup();
      else if (typeof prepared.discard === "function") await prepared.discard();
      else await fs.promises.rm(prepared.stagingPath, { force: true });
    } catch { /* best effort */ }
    throw err;
  }
}

/** Tab/context teardown: stop and discard any recording. Idempotent and bounded. */
export async function disposeTrace(page, services = {}) {
  let key;
  try { key = keyOf(page, services); } catch { return; }
  const state = active.get(key);
  if (!state) return;
  state.disposed = true;
  if (state.phase === "starting") {
    // startTrace will detect disposed=true and call stop() once start() settles.
    removeState(key, state);
    return;
  }
  removeState(key, state);
  const timeoutMs = Number.isFinite(services.closeTimeoutMs) && services.closeTimeoutMs > 0
    ? services.closeTimeoutMs
    : DEFAULT_BROWSER_LIMITS.closeTimeoutMs;
  await withTimeout(() => Promise.resolve(state.tracing.stop()), {
    timeoutMs,
    message: "trace dispose timed out",
  }).catch(() => {});
}
