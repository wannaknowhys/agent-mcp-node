// Playwright tracing (PW-03, design §5): off by default, started only by an
// explicit trace-start, bounded in time and output size. The trace file is
// written to an integrator-prepared staging path and committed through the
// same guarded artifact services as downloads; this module never invents a
// destination. Screenshots/snapshots/sources default off (sensitive pages).

import fs from "node:fs";
import path from "node:path";
import { BrowserArtifactError, invalidArgument } from "./diagnostic.mjs";
import { sha256File } from "./download.mjs";

export const DEFAULT_TRACE_MAX_DURATION_MS = 5 * 60 * 1000;
export const DEFAULT_TRACE_MAX_BYTES = 50 * 1024 * 1024;

const active = new WeakMap(); // context -> state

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

export function isTracing(page, services = {}) {
  try { return active.has(keyOf(page, services)); } catch { return false; }
}

export async function startTrace(page, params = {}, services = {}) {
  const tracing = tracingOf(page, services);
  const key = keyOf(page, services);
  if (active.has(key)) {
    throw new BrowserArtifactError("SESSION_CONFLICT", "a trace is already recording for this browser context; trace-stop it first");
  }
  const maxDurationMs = params.maxDurationMs ?? services.traceMaxDurationMs ?? DEFAULT_TRACE_MAX_DURATION_MS;
  if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > 30 * 60 * 1000) {
    throw invalidArgument("maxDurationMs must be a number between 1 and 1800000");
  }
  const maxBytes = params.maxBytes ?? services.traceMaxBytes ?? DEFAULT_TRACE_MAX_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw invalidArgument("maxBytes must be a positive number");

  await tracing.start({
    screenshots: params.screenshots === true,
    snapshots: params.snapshots === true,
    sources: params.sources === true,
    title: typeof params.title === "string" ? params.title.slice(0, 200) : undefined,
  });
  const state = { tracing, startedAt: Date.now(), maxDurationMs, maxBytes, timer: null, autoStopped: false };
  state.timer = setTimeout(() => {
    state.autoStopped = true;
    // Bound the recording even if nobody calls trace-stop; discard output.
    Promise.resolve(tracing.stop()).catch(() => {}).finally(() => active.delete(key));
  }, maxDurationMs);
  state.timer.unref?.();
  active.set(key, state);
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
  const prepare = services.prepareTrace ?? services.prepareArtifact ?? services.prepareDownload;
  const commit = services.commitTrace ?? services.commitArtifact ?? services.commitDownload;
  if (typeof prepare !== "function" || typeof commit !== "function") {
    throw new BrowserArtifactError(
      "UNSUPPORTED",
      "trace-stop requires injected prepare/commit artifact services (guarded paths are wired by the integrator); the trace keeps recording until they are provided or maxDurationMs elapses",
    );
  }
  const prepared = await prepare({
    suggestedFilename: "trace.zip",
    destination: params.destination ?? null,
    kind: "trace",
    tabId: tabContext.tabId ?? null,
    sessionId: tabContext.sessionId ?? null,
    maxBytes: state.maxBytes,
  });
  if (!prepared?.stagingPath) throw new BrowserArtifactError("UNSUPPORTED", "prepare for trace must return { stagingPath }");

  active.delete(key);
  if (state.timer) clearTimeout(state.timer);
  try {
    await state.tracing.stop({ path: prepared.stagingPath });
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

/** Tab/context teardown: stop and discard any recording. Idempotent. */
export async function disposeTrace(page, services = {}) {
  let key;
  try { key = keyOf(page, services); } catch { return; }
  const state = active.get(key);
  if (!state) return;
  active.delete(key);
  if (state.timer) clearTimeout(state.timer);
  await Promise.resolve(state.tracing.stop()).catch(() => {});
}
