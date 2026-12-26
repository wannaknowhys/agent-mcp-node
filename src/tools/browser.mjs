// Single `browser` MCP tool integration (PW-04, PLAYWRIGHT_DESIGN.md §2/§3/§3.1).
//
// One BrowserManager per HTTP server instance is shared across stateless MCP
// requests; it launches on demand only (health/readyz never start it).
// Lifecycle ops go to BrowserManager.dispatchLifecycle, page ops to
// dispatchPageAction inside manager.withTab (per-tab serial queue), artifact
// ops to dispatchArtifactAction with workspace/lease/in-flight-guarded file
// services injected here. Full-permission and OAuth/confirm policy are
// unchanged: identity checks only stop a stale session/lease generation from
// writing to a tab bound to a collaboration task it no longer owns.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { BrowserManager } from "../browser/manager.mjs";
import { PAGE_ACTION_OPS, dispatchPageAction, resolveTarget } from "../browser/actions.mjs";
import {
  ARTIFACT_OPS,
  attachTabDiagnostics,
  dispatchArtifactAction,
  redactText,
  redactUrl,
} from "../browser/artifacts.mjs";
import { sanitizeDownloadFilename } from "../browser/download.mjs";
import { actor } from "../collab/board.mjs";
import { leaseState, sessionIdentity } from "../collab/lease.mjs";
import { convertPngToGeminiJpeg, isGeminiUserAgent } from "./computer.mjs";

export const LIFECYCLE_OPS = Object.freeze([
  "launch", "connect", "status", "close", "tabs", "new-tab", "switch-tab", "close-tab", "handoff-tab",
]);

export const BROWSER_OPS = Object.freeze([
  ...LIFECYCLE_OPS,
  ...PAGE_ACTION_OPS,
  ...ARTIFACT_OPS,
]);

const KNOWN_CODES = new Set([
  "INVALID_ARGUMENT", "BROWSER_DISABLED", "BROWSER_OFFLINE", "TAB_NOT_FOUND",
  "STALE_REF", "AMBIGUOUS_TARGET", "TARGET_NOT_FOUND", "TIMEOUT",
  "ACTION_OUTCOME_UNKNOWN", "ACTION_FAILED", "SESSION_CONFLICT", "DRAINING",
  "UNSUPPORTED", "RESOURCE_LIMIT",
]);

export class BrowserToolError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "BrowserToolError";
    this.code = code;
    this.retryable = Boolean(options.retryable);
    if (options.outcomeUnknown) this.outcomeUnknown = true;
    if (options.candidates) this.candidates = options.candidates;
    if (options.details) this.details = options.details;
    if (options.tabId !== undefined) this.tabId = options.tabId;
    if (options.sessionId !== undefined) this.sessionId = options.sessionId;
    if (options.generation !== undefined) this.generation = options.generation;
  }
}

function invalidArgument(message) {
  return new BrowserToolError("INVALID_ARGUMENT", message);
}

/** Map any module error onto the shared structured error contract (§3). */
export function normalizeBrowserError(err, { op = null, tabId = null } = {}) {
  if (err instanceof BrowserToolError) return err;
  const rawCode = typeof err?.code === "string" ? err.code : null;
  let code = KNOWN_CODES.has(rawCode) ? rawCode : null;
  const message = redactText(err?.message ?? String(err), 600);
  if (!code) {
    if (rawCode === "ABORTED") code = "TIMEOUT";
    else if (/worktree write denied|lease|not the current owner|different OAuth session/i.test(message)) {
      code = "SESSION_CONFLICT";
    } else if (/outside workspace|Path not found|must be a non-empty|not allowed on workspace root/i.test(message)) {
      code = "INVALID_ARGUMENT";
    } else if (/already exists|no-overwrite|refusing to overwrite/i.test(message)) {
      code = "SESSION_CONFLICT";
    } else {
      code = "ACTION_FAILED";
    }
  }
  return new BrowserToolError(code, message, {
    retryable: Boolean(err?.retryable),
    outcomeUnknown: Boolean(err?.outcomeUnknown),
    candidates: err?.candidates,
    details: err?.details,
    tabId: err?.tabId ?? tabId ?? undefined,
    sessionId: err?.sessionId,
    generation: err?.generation,
  });
}

function browserConfigFrom(config = {}) {
  const nested = config.browser && typeof config.browser === "object" ? config.browser : {};
  const dataDir = config.browser_data_dir
    || nested.dataDir
    || path.join(config.dataDir || path.join(config.rootDir || process.cwd(), "data"), "browser");
  return {
    enabled: config.browser_enabled ?? nested.enabled ?? true,
    dataDir,
    defaultMode: config.browser_mode || nested.defaultMode || "persistent",
    defaultChannel: config.browser_channel || nested.defaultChannel || undefined,
    defaultHeadless: config.browser_headless ?? nested.defaultHeadless ?? false,
    defaultProfile: config.browser_profile || nested.defaultProfile || "default",
    maxSessions: config.browser_max_sessions ?? nested.maxSessions,
    maxTabsPerSession: config.browser_max_tabs_per_session ?? nested.maxTabsPerSession,
    maxInFlight: config.browser_max_in_flight ?? nested.maxInFlight,
    maxTraces: config.browser_max_traces ?? nested.maxTraces,
    actionTimeoutMs: config.browser_action_timeout_ms ?? nested.actionTimeoutMs,
    navTimeoutMs: config.browser_nav_timeout_ms ?? nested.navTimeoutMs,
    drainTimeoutMs: config.browser_drain_timeout_ms ?? nested.drainTimeoutMs,
    closeTimeoutMs: config.browser_close_timeout_ms ?? nested.closeTimeoutMs,
    cdpEndpoints: config.browser_cdp_endpoints ?? nested.cdpEndpoints,
    cdpTimeoutMs: config.browser_cdp_timeout_ms ?? nested.cdpTimeoutMs,
  };
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function uniquePath(finalPath) {
  if (!fs.existsSync(finalPath)) return finalPath;
  const dir = path.dirname(finalPath);
  const ext = path.extname(finalPath);
  const stem = path.basename(finalPath, ext);
  for (let i = 1; i < 10000; i += 1) {
    const candidate = path.join(dir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new BrowserToolError("RESOURCE_LIMIT", "Could not allocate a non-overwriting download name.");
}

export function createBrowserRuntime({
  config = {},
  audit = null,
  board = null,
  workspace = null,
  writeGuard = null,
  transferStore = null,
  manager = null,
} = {}) {
  const browserCfg = browserConfigFrom(config);
  const deps = { board, workspace, writeGuard, transferStore };
  const pendingArtifacts = new Map(); // downloadId -> record
  let closePromise = null;
  let closed = false;

  const auditLog = (entry) => {
    try {
      audit?.log?.({ event: "browser", ...entry });
    } catch { /* audit must never fail an operation */ }
  };

  function taskBinding(taskId, callContext) {
    // Server-side verification only: never trust a client-supplied owner,
    // lease generation or session. Throws SESSION_CONFLICT on mismatch.
    if (!deps.board) {
      throw new BrowserToolError(
        "SESSION_CONFLICT",
        "Tab is bound to a collaboration task but collaboration is not enabled on this server.",
      );
    }
    let task;
    try {
      task = deps.board.get(taskId);
    } catch {
      throw new BrowserToolError("SESSION_CONFLICT", `Collaboration task ${taskId} was not found.`);
    }
    const who = callContext?.actor ?? null;
    if (!who || task.owner !== who) {
      throw new BrowserToolError(
        "SESSION_CONFLICT",
        `Caller is not the current owner of task ${taskId}; stale session/generation rejected.`,
      );
    }
    if (["done", "cancelled", "interrupted", "running"].includes(task.state)) {
      throw new BrowserToolError(
        "SESSION_CONFLICT",
        `Task ${taskId} is ${task.state}; browser writes to its tabs are rejected.`,
      );
    }
    const state = leaseState(task, deps.board.clock());
    if (state !== "active") {
      throw new BrowserToolError(
        "SESSION_CONFLICT",
        `Lease for task ${taskId} is ${state ?? "missing"}; browser writes require an active lease.`,
      );
    }
    const boundSession = task.lease?.session ?? null;
    if (boundSession && boundSession !== (callContext?.sessionKey ?? null)) {
      throw new BrowserToolError(
        "SESSION_CONFLICT",
        `Lease for task ${taskId} belongs to a different OAuth grant-family session.`,
      );
    }
    return { task, leaseGeneration: task.lease.generation, sessionKey: boundSession ?? callContext.sessionKey };
  }

  function identityValidator(callContext, tab) {
    // Ordinary (non-task) tabs keep full-permission shared behaviour.
    if (!tab?.taskId) return true;
    if (callContext?.taskId && callContext.taskId !== tab.taskId) return false;
    try {
      const binding = taskBinding(tab.taskId, callContext);
      // Board is the source of truth; refresh the cached tab binding so the
      // new owner after a board handoff can operate, while the old owner
      // (actor/session mismatch above) is rejected.
      tab.leaseGeneration = binding.leaseGeneration;
      tab.ownerSessionKey = binding.sessionKey;
      tab.ownerClientId = binding.task.owner;
      return true;
    } catch {
      return false;
    }
  }

  const browserManager = manager ?? new BrowserManager({
    config: { browser: browserCfg },
    // Manager calls audit.log(event, detail); AuditLogger takes one object.
    audit: { log: (event, detail = {}) => auditLog({ browserEvent: event, ...detail }) },
    identityValidator,
    diagnostics: { attachTabDiagnostics },
  });
  // Injected managers (tests) still get the same identity/diagnostics wiring
  // when they expose the hooks and have none configured.
  if (manager && !manager.identityValidator) manager.identityValidator = identityValidator;
  if (manager && !manager.diagnostics) manager.diagnostics = { attachTabDiagnostics };

  function bindDeps(next = {}) {
    for (const key of ["board", "workspace", "writeGuard", "transferStore"]) {
      if (next[key] && !deps[key]) deps[key] = next[key];
    }
    return deps;
  }

  function enrichCallContext(callContext = {}, params = {}) {
    const taskId = params.taskId ?? callContext.taskId ?? null;
    const enriched = { ...callContext, taskId };
    if (taskId) {
      const binding = taskBinding(taskId, callContext);
      enriched.leaseGeneration = binding.leaseGeneration;
      enriched.sessionKey = binding.sessionKey ?? callContext.sessionKey;
    }
    return enriched;
  }

  function artifactServices(callContext, tabContext) {
    const maxDownloadBytes = Number(config.browser_max_download_bytes) > 0
      ? Number(config.browser_max_download_bytes)
      : Number(config.transfer_max_file_bytes) > 0
        ? Number(config.transfer_max_file_bytes)
        : undefined;
    const maxScreenshotBytes = Number(config.browser_max_screenshot_bytes) > 0
      ? Number(config.browser_max_screenshot_bytes)
      : undefined;
    const maxUploadBytes = Number(config.browser_max_upload_bytes) > 0
      ? Number(config.browser_max_upload_bytes)
      : undefined;
    const maxUploadFiles = Number(config.browser_max_upload_files) > 0
      ? Number(config.browser_max_upload_files)
      : undefined;
    const traceMaxBytes = Number(config.browser_max_trace_bytes) > 0
      ? Number(config.browser_max_trace_bytes)
      : undefined;
    const traceMaxDurationMs = Number(config.browser_max_trace_duration_ms) > 0
      ? Number(config.browser_max_trace_duration_ms)
      : undefined;

    const discardRecord = async (record, state = "cancelled") => {
      if (!record || record.settled) return;
      record.settled = true;
      pendingArtifacts.delete(record.downloadId);
      try { deps.writeGuard?.finishInflight?.(record.inflightHandle, state); } catch { /* ignore */ }
      await fs.promises.rm(record.stagingPath, { force: true }).catch(() => {});
    };

    const prepare = async ({ suggestedFilename, destination = null, kind = "download", maxBytes = null }) => {
      if (!deps.workspace) {
        throw new BrowserToolError("UNSUPPORTED", "Browser file artifacts require a workspace binding.");
      }
      const filename = sanitizeDownloadFilename(suggestedFilename || (kind === "trace" ? "trace.zip" : "download"));
      let finalPath;
      let requestedPath;
      if (destination) {
        if (typeof destination !== "string" || !destination.trim()) {
          throw invalidArgument("destination must be a non-empty path string");
        }
        const resolved = deps.workspace.resolve(destination, { mustExist: false, allowRoot: false });
        requestedPath = path.isAbsolute(destination) ? destination : path.join(deps.workspace.root, destination);
        let isDir = false;
        try { isDir = fs.statSync(resolved).isDirectory(); } catch { /* new file */ }
        finalPath = isDir ? path.join(resolved, filename) : resolved;
        if (isDir) requestedPath = path.join(requestedPath, filename);
        if (fs.existsSync(finalPath)) {
          throw new BrowserToolError(
            "SESSION_CONFLICT",
            `Destination already exists and will not be overwritten: ${deps.workspace.display(finalPath)}`,
          );
        }
      } else {
        const dir = path.join(browserCfg.dataDir, kind === "trace" ? "traces" : "downloads");
        fs.mkdirSync(dir, { recursive: true });
        finalPath = uniquePath(path.join(dir, filename));
        requestedPath = finalPath;
      }
      // Re-verify task-tab ownership & live tab validity before staging anything.
      if (typeof tabContext?.assertValid === "function") tabContext.assertValid("artifact:prepare");
      else if (tabContext?.taskId) taskBinding(tabContext.taskId, callContext);
      const auth = { mode: "oauth", clientId: callContext.rawClientId, family: callContext.family ?? null };
      const binding = deps.writeGuard
        ? deps.writeGuard.authorizeUpload(finalPath, { auth, requestedPath })
        : (deps.workspace.assertWriteAllowed(finalPath, { tool: `browser_${kind}`, auth }), null);
      const downloadId = crypto.randomUUID();
      const stagingDir = path.join(browserCfg.dataDir, "staging");
      fs.mkdirSync(stagingDir, { recursive: true });
      const stagingPath = path.join(stagingDir, `${downloadId}.part`);
      let inflightHandle = null;
      try {
        inflightHandle = binding
          ? (deps.writeGuard.beginArtifact
            ? deps.writeGuard.beginArtifact(binding, finalPath, `browser-${kind}`)
            : deps.writeGuard.beginUpload(binding, finalPath))
          : null;
      } catch (err) {
        throw normalizeBrowserError(err);
      }
      const record = {
        downloadId, stagingPath, finalPath, requestedPath, binding, inflightHandle,
        kind, maxBytes, settled: false,
        tabId: tabContext?.tabId ?? null, taskId: tabContext?.taskId ?? null,
        actor: callContext.actor, sessionKey: callContext.sessionKey,
      };
      pendingArtifacts.set(downloadId, record);
      return {
        stagingPath,
        finalPath,
        downloadId,
        cleanup: () => discardRecord(record, "cancelled"),
        discard: () => discardRecord(record, "cancelled"),
      };
    };

    const commit = async ({ stagingPath, size, sha256, downloadId = null }) => {
      const record = (downloadId && pendingArtifacts.get(downloadId))
        || [...pendingArtifacts.values()].find((r) => r.stagingPath === stagingPath);
      if (!record || record.settled) {
        throw new BrowserToolError("ACTION_OUTCOME_UNKNOWN", "Artifact commit has no matching prepared staging record; not landed.", { outcomeUnknown: true });
      }
      try {
        // Synchronous verify + revalidate + no-overwrite land in one tick:
        // board handoff/takeover transitions are synchronous too (and are
        // additionally blocked by the in-flight record), so ownership cannot
        // change between the check and the rename.
        const stat = fs.statSync(record.stagingPath);
        if (Number.isFinite(size) && stat.size !== size) {
          throw new BrowserToolError("ACTION_OUTCOME_UNKNOWN", `Artifact size mismatch (staged ${stat.size}, expected ${size}); not landed.`, { outcomeUnknown: true });
        }
        if (sha256 && sha256FileSync(record.stagingPath) !== sha256) {
          throw new BrowserToolError("ACTION_OUTCOME_UNKNOWN", "Artifact sha256 mismatch; not landed.", { outcomeUnknown: true });
        }
        if (record.taskId) taskBinding(record.taskId, callContext);
        if (record.binding) deps.writeGuard.revalidateUploadBinding(record.binding, record.finalPath);
        else deps.workspace.assertWriteAllowed(record.finalPath, {
          tool: `browser_${record.kind}`,
          auth: { mode: "oauth", clientId: callContext.rawClientId, family: callContext.family ?? null },
        });
        fs.mkdirSync(path.dirname(record.finalPath), { recursive: true });
        try {
          fs.linkSync(record.stagingPath, record.finalPath); // fails if target appeared
          fs.rmSync(record.stagingPath, { force: true });
        } catch (err) {
          if (err?.code === "EEXIST") {
            throw new BrowserToolError("SESSION_CONFLICT", `Destination appeared before commit and will not be overwritten: ${deps.workspace.display(record.finalPath)}`);
          }
          if (err?.code !== "EXDEV" && err?.code !== "EPERM") throw err;
          fs.copyFileSync(record.stagingPath, record.finalPath, fs.constants.COPYFILE_EXCL);
          fs.rmSync(record.stagingPath, { force: true });
        }
        record.settled = true;
        pendingArtifacts.delete(record.downloadId);
        try { deps.writeGuard?.finishInflight?.(record.inflightHandle, "finished"); } catch { /* ignore */ }
        auditLog({
          browserEvent: "browser_artifact_committed", kind: record.kind,
          tabId: record.tabId, taskId: record.taskId, size: stat.size,
          path: deps.workspace.display(record.finalPath),
        });
        return { path: record.finalPath, finalPath: record.finalPath, downloadId: record.downloadId };
      } catch (err) {
        await discardRecord(record, "failed");
        throw normalizeBrowserError(err);
      }
    };

    return {
      resolveTarget,
      userAgent: callContext.userAgent ?? "",
      ...(isGeminiUserAgent(callContext.userAgent)
        ? { convertScreenshotForGemini: convertPngToGeminiJpeg }
        : {}),
      maxDownloadBytes,
      maxScreenshotBytes,
      maxUploadBytes,
      maxUploadFiles,
      traceMaxBytes,
      traceMaxDurationMs,
      maxConcurrentTraces: browserManager.config?.limits?.maxTraces,
      closeTimeoutMs: browserManager.config?.limits?.closeTimeoutMs,
      resolveUploadPath: async (entry) => {
        if (!deps.workspace) throw new BrowserToolError("UNSUPPORTED", "Upload requires a workspace binding.");
        const resolved = deps.workspace.resolve(entry, { mustExist: true, allowRoot: false });
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) throw invalidArgument(`Upload path is not a file: ${path.basename(resolved)}`);
        return { path: resolved, size: stat.size };
      },
      prepareDownload: (args) => prepare({ ...args, kind: "download" }),
      commitDownload: commit,
      prepareTrace: (args) => prepare({ ...args, kind: "trace" }),
      commitTrace: commit,
      audit: (entry) => auditLog({ browserEvent: "browser_artifact", ...entry }),
      redact: (text) => redactText(text),
    };
  }

  async function handleHandoff(params, callContext) {
    const tabId = params.tabId;
    if (typeof tabId !== "string" || !tabId) throw invalidArgument("handoff-tab requires explicit tabId");
    const entry = browserManager.tabRegistry.require(tabId);
    const targetTaskId = params.targetTaskId ?? params.taskId ?? params.target?.taskId ?? null;
    if (targetTaskId) {
      // Caller must currently own the target task (server-verified); the tab
      // is then bound to that task's live lease generation/session.
      const binding = taskBinding(targetTaskId, callContext);
      return browserManager.dispatchLifecycle("handoff-tab", {
        tabId,
        target: {
          taskId: targetTaskId,
          clientId: binding.task.owner,
          sessionKey: binding.sessionKey,
          leaseGeneration: binding.leaseGeneration,
        },
      }, { ...callContext, taskId: entry.taskId ?? targetTaskId });
    }
    // Unbind to an ordinary tab: caller must be authorized for the tab now.
    if (entry.taskId) taskBinding(entry.taskId, callContext);
    return browserManager.dispatchLifecycle("handoff-tab", {
      tabId,
      target: { taskId: null, clientId: null, sessionKey: null, leaseGeneration: null },
    }, { ...callContext, taskId: entry.taskId ?? null });
  }

  async function handle(op, params = {}, callContext = {}) {
    if (params === null || params === undefined) params = {};
    if (typeof params !== "object" || Array.isArray(params)) throw invalidArgument("params must be an object");
    if (closed && op !== "status") {
      throw new BrowserToolError("DRAINING", "Browser runtime is closed/draining and rejects new operations.");
    }
    try {
      if (LIFECYCLE_OPS.includes(op)) {
        if (op === "handoff-tab") return await handleHandoff(params, callContext);
        if (op === "new-tab") {
          const enriched = enrichCallContext(callContext, params);
          // Store the actor hash, never the raw OAuth client id, on the tab.
          return await browserManager.dispatchLifecycle(op, params, {
            ...enriched, clientId: enriched.actor ?? enriched.clientId,
          });
        }
        if (op === "close-tab" || op === "switch-tab") {
          const entry = params.tabId ? browserManager.tabRegistry.get(params.tabId) : null;
          const enriched = entry?.taskId
            ? enrichCallContext(callContext, { taskId: entry.taskId })
            : callContext;
          return await browserManager.dispatchLifecycle(op, params, enriched);
        }
        return await browserManager.dispatchLifecycle(op, params, callContext);
      }
      if (PAGE_ACTION_OPS.includes(op) || ARTIFACT_OPS.includes(op)) {
        const tabId = params.tabId;
        if (typeof tabId !== "string" || !tabId) {
          throw invalidArgument(`${op} requires explicit tabId (no implicit/selected tab)`);
        }
        const entry = browserManager.tabRegistry.get(tabId);
        const enriched = entry?.taskId
          ? enrichCallContext(callContext, { taskId: entry.taskId })
          : { ...callContext, taskId: params.taskId ?? callContext.taskId ?? null };
        if (!entry?.taskId && enriched.taskId) {
          // Caller claims a task for an ordinary tab: verify it, but do not
          // silently bind the tab; binding happens via new-tab/handoff-tab.
          taskBinding(enriched.taskId, callContext);
        }
        return await browserManager.withTab(tabId, enriched, async (tabContext) => {
          tabContext.userAgent = callContext.userAgent ?? "";
          if (PAGE_ACTION_OPS.includes(op)) return dispatchPageAction(op, params, tabContext);
          return dispatchArtifactAction(op, params, tabContext, artifactServices(enriched, tabContext));
        });
      }
      throw new BrowserToolError("UNSUPPORTED", `Unsupported browser op "${op}".`);
    } catch (err) {
      throw normalizeBrowserError(err, { op, tabId: params.tabId ?? null });
    }
  }

  function statusSummary() {
    try {
      const status = browserManager.status();
      return {
        enabled: status.enabled,
        state: status.state,
        draining: status.draining,
        sessionCount: status.sessionCount,
        tabCount: status.tabCount,
        inFlight: status.inFlight,
      };
    } catch {
      return { enabled: Boolean(browserCfg.enabled), state: "degraded", draining: closed, sessionCount: 0, tabCount: 0, inFlight: 0 };
    }
  }

  async function close({ drain = true, timeoutMs } = {}) {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      const result = await browserManager.close({
        drain,
        timeoutMs: timeoutMs ?? browserCfg.drainTimeoutMs ?? 15000,
      });
      // Discard any artifact staging that never committed.
      for (const record of [...pendingArtifacts.values()]) {
        record.settled = true;
        try { deps.writeGuard?.finishInflight?.(record.inflightHandle, "cancelled"); } catch { /* ignore */ }
        await fs.promises.rm(record.stagingPath, { force: true }).catch(() => {});
      }
      pendingArtifacts.clear();
      auditLog({ browserEvent: "browser_runtime_closed", drained: result.drained, ok: result.ok });
      return result;
    })();
    return closePromise;
  }

  return {
    manager: browserManager,
    config: browserCfg,
    deps,
    bindDeps,
    handle,
    statusSummary,
    inFlightCount: () => browserManager.inFlightCount(),
    get closed() { return closed; },
    close,
  };
}

function callContextFrom(authContext, extra) {
  const clientId = extra?.authInfo?.clientId ?? authContext?.clientId ?? "unknown";
  const family = extra?.authInfo?.extra?.family ?? authContext?.family ?? null;
  const userAgent = extra?.authInfo?.extra?.userAgent ?? authContext?.userAgent ?? "";
  let actorId = null;
  try { actorId = actor(clientId); } catch { actorId = null; }
  return {
    mode: extra?.authInfo?.extra?.mode ?? authContext?.mode ?? "oauth",
    clientId: actorId ?? clientId,
    rawClientId: clientId,
    actor: actorId,
    family,
    sessionKey: sessionIdentity(clientId, family) ?? actorId,
    userAgent,
    signal: extra?.signal ?? null,
  };
}

export function registerBrowserTool(server, registerAuditedTool, {
  audit,
  runtime,
  authContext = null,
} = {}) {
  registerAuditedTool(server, audit, {
    name: "browser",
    description:
      "Playwright browser automation in an isolated dedicated profile (never the user's own browser). " +
      "Default saved-account workflow: native persistent mode (one-time headed login via `node scripts/browser-login.mjs`, then reuse via launch {mode:\"persistent\",profile?}). " +
      "Prefer snapshot + ref/selector ({role,name}|{label}|{placeholder}|{text}|{testId}|{css}, optional frame) over coordinates. " +
      "Lifecycle: launch {mode?:persistent|ephemeral,profile?,channel?:chrome|msedge,headless?} -> sessionId; " +
      "connect {endpointId,timeoutMs?} (optional fallback for explicitly configured loopback CDP endpoints only; disconnect never kills external browser or closes user tabs); " +
      "new-tab {sessionId,url?,taskId?} -> tabId; tabs/status/switch-tab/close-tab/handoff-tab {tabId,targetTaskId?}/close {sessionId}. " +
      "Page ops require explicit tabId: navigate/back/forward/reload, snapshot, find, extract, click, fill, type, press, select, hover, scroll, wait, check, uncheck, batch (<=12 same-tab steps). " +
      "Artifact ops require explicit tabId: screenshot (image/resource + JSON metadata), upload {paths}, download {ref|selector,destination?}, console, network, evaluate, trace-start, trace-stop. " +
      "Results are JSON {ok,op,sessionId?,tabId?,generation?,result,durationMs}; errors {ok:false,code,message,retryable} with isError. " +
      "Write targets must resolve uniquely (AMBIGUOUS_TARGET/STALE_REF otherwise); unknown-outcome actions are never replayed. " +
      "Use webfetch/websearch for static pages and computer/UIA for desktop apps.",
    inputSchema: {
      op: z.enum(BROWSER_OPS).describe("Browser operation."),
      params: z
        .record(z.string(), z.any())
        .nullable()
        .optional()
        .describe("Operation-specific arguments object; tab ops require explicit tabId."),
    },
    authContext,
    handler: async (args, extra) => {
      const startedAt = Date.now();
      const op = args.op;
      const params = args.params ?? {};
      const callContext = callContextFrom(authContext, extra);
      try {
        const raw = await runtime.handle(op, params, callContext);
        const isMedia = raw && Array.isArray(raw.content) && raw.result !== undefined;
        const result = isMedia ? raw.result : raw;
        const envelope = {
          ok: true,
          op,
          ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result?.tabId ?? params.tabId ? { tabId: result?.tabId ?? params.tabId } : {}),
          ...(result?.generation !== undefined ? { generation: result.generation } : {}),
          result: sanitizeResult(result),
          durationMs: Date.now() - startedAt,
        };
        const text = { type: "text", text: JSON.stringify(envelope) };
        return { content: isMedia ? [text, ...raw.content.slice(1)] : [text] };
      } catch (err) {
        const normalized = normalizeBrowserError(err, { op, tabId: params?.tabId ?? null });
        const envelope = {
          ok: false,
          op,
          code: normalized.code,
          message: normalized.message,
          retryable: normalized.retryable,
          ...(normalized.outcomeUnknown ? { outcomeUnknown: true } : {}),
          ...(normalized.candidates ? { candidates: normalized.candidates } : {}),
          ...(normalized.tabId ? { tabId: normalized.tabId } : {}),
          ...(normalized.sessionId ? { sessionId: normalized.sessionId } : {}),
          ...(normalized.generation !== undefined ? { generation: normalized.generation } : {}),
          durationMs: Date.now() - startedAt,
        };
        return { isError: true, content: [{ type: "text", text: JSON.stringify(envelope) }] };
      }
    },
  });
}

function sanitizeResult(result) {
  if (!result || typeof result !== "object") return result ?? null;
  // Redact sensitive URL query values anywhere a url/sourceUrl is returned.
  const walk = (value, depth) => {
    if (depth > 6 || value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if ((key === "url" || key === "sourceUrl") && typeof item === "string") out[key] = redactUrl(item);
      else if (key === "leaseGeneration") continue; // server-side binding, not client data
      else out[key] = walk(item, depth + 1);
    }
    return out;
  };
  return walk(result, 0);
}
