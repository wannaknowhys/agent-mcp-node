// Browser lifecycle states, error contract, capability probing, and bounded recovery metadata.

import nodeFs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const BROWSER_STATES = Object.freeze({
  DISABLED: "disabled",
  IDLE: "idle",
  LAUNCHING: "launching",
  READY: "ready",
  DEGRADED: "degraded",
  CLOSING: "closing",
});

export const ERROR_CODES = Object.freeze({
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  BROWSER_DISABLED: "BROWSER_DISABLED",
  BROWSER_OFFLINE: "BROWSER_OFFLINE",
  TAB_NOT_FOUND: "TAB_NOT_FOUND",
  STALE_REF: "STALE_REF",
  AMBIGUOUS_TARGET: "AMBIGUOUS_TARGET",
  TIMEOUT: "TIMEOUT",
  ACTION_OUTCOME_UNKNOWN: "ACTION_OUTCOME_UNKNOWN",
  SESSION_CONFLICT: "SESSION_CONFLICT",
  DRAINING: "DRAINING",
  UNSUPPORTED: "UNSUPPORTED",
  RESOURCE_LIMIT: "RESOURCE_LIMIT",
});

export const DEFAULT_BROWSER_LIMITS = Object.freeze({
  maxSessions: 3,
  maxTabsPerSession: 8,
  maxInFlight: 6,
  maxTraces: 3,
  actionTimeoutMs: 30_000,
  navTimeoutMs: 45_000,
  drainTimeoutMs: 15_000,
  closeTimeoutMs: 5_000,
});

const PROFILE_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const PROFILE_LOCK_RE = /SingletonLock|ProcessSingleton|profile\b.{0,24}\bin use|user data directory\b.{0,24}\bin use|locked by another|Opening in existing browser session|already running.*user.?data/i;
const ALLOWED_MODES = new Set(["persistent", "ephemeral"]);
const ALLOWED_CHANNELS = new Set(["chrome", "msedge"]);
const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "passwd",
  "pwd",
  "code",
  "auth",
  "authorization",
  "cookie",
  "session",
  "sessionid",
  "sig",
  "signature",
  "client_secret",
]);

export class BrowserError extends Error {
  constructor(code, message, { tabId, sessionId, generation, retryable = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "BrowserError";
    this.code = code;
    if (tabId !== undefined) this.tabId = tabId;
    if (sessionId !== undefined) this.sessionId = sessionId;
    if (generation !== undefined) this.generation = generation;
    this.retryable = Boolean(retryable);
  }

  toJSON() {
    const out = {
      ok: false,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.tabId !== undefined) out.tabId = this.tabId;
    if (this.sessionId !== undefined) out.sessionId = this.sessionId;
    if (this.generation !== undefined) out.generation = this.generation;
    return out;
  }
}

export function createOpaqueId(prefix) {
  return `${prefix}-${randomBytes(8).toString("hex")}`;
}

export function resolveBrowserConfig(config = {}) {
  const nested = config?.browser && typeof config.browser === "object" ? config.browser : {};
  const enabled =
    nested.enabled !== undefined
      ? Boolean(nested.enabled)
      : config?.browser_enabled !== undefined
        ? Boolean(config.browser_enabled)
        : true;

  const rootDir = path.resolve(config?.work_dir || process.cwd());
  const dataDir = path.resolve(
    nested.dataDir ?? config?.browser_data_dir ?? path.join(rootDir, "data", "browser"),
  );

  const positiveInt = (val, fallback) => {
    const n = Number(val);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };

  const rawDefaultMode = String(nested.defaultMode ?? config?.browser_mode ?? "persistent").toLowerCase();
  const defaultMode = ALLOWED_MODES.has(rawDefaultMode) ? rawDefaultMode : "persistent";

  const rawChannel = nested.defaultChannel ?? config?.browser_channel ?? undefined;
  const defaultChannel = rawChannel && ALLOWED_CHANNELS.has(String(rawChannel).toLowerCase())
    ? String(rawChannel).toLowerCase()
    : undefined;

  const defaultHeadless =
    nested.defaultHeadless !== undefined
      ? Boolean(nested.defaultHeadless)
      : config?.browser_headless !== undefined
        ? Boolean(config.browser_headless)
        : false;

  const defaultProfile = sanitizeProfileName(
    nested.defaultProfile ?? config?.browser_profile ?? "default",
    "default",
  );

  return {
    enabled,
    dataDir,
    profilesDir: path.join(dataDir, "profiles"),
    downloadsDir: path.join(dataDir, "downloads"),
    sessionsDir: path.join(dataDir, "sessions"),
    tracesDir: path.join(dataDir, "traces"),
    defaultMode,
    defaultChannel,
    defaultHeadless,
    defaultProfile,
    limits: {
      maxSessions: positiveInt(nested.maxSessions ?? config?.browser_max_sessions, DEFAULT_BROWSER_LIMITS.maxSessions),
      maxTabsPerSession: positiveInt(
        nested.maxTabsPerSession ?? config?.browser_max_tabs_per_session,
        DEFAULT_BROWSER_LIMITS.maxTabsPerSession,
      ),
      maxInFlight: positiveInt(nested.maxInFlight ?? config?.browser_max_in_flight, DEFAULT_BROWSER_LIMITS.maxInFlight),
      maxTraces: positiveInt(nested.maxTraces ?? config?.browser_max_traces, DEFAULT_BROWSER_LIMITS.maxTraces),
      actionTimeoutMs: positiveInt(
        nested.actionTimeoutMs ?? config?.browser_action_timeout_ms,
        DEFAULT_BROWSER_LIMITS.actionTimeoutMs,
      ),
      navTimeoutMs: positiveInt(
        nested.navTimeoutMs ?? config?.browser_nav_timeout_ms,
        DEFAULT_BROWSER_LIMITS.navTimeoutMs,
      ),
      drainTimeoutMs: positiveInt(
        nested.drainTimeoutMs ?? config?.browser_drain_timeout_ms,
        DEFAULT_BROWSER_LIMITS.drainTimeoutMs,
      ),
      closeTimeoutMs: positiveInt(
        nested.closeTimeoutMs ?? config?.browser_close_timeout_ms,
        DEFAULT_BROWSER_LIMITS.closeTimeoutMs,
      ),
    },
  };
}

export function sanitizeProfileName(value, fallback) {
  if (value === undefined || value === null || value === "") {
    if (fallback !== undefined) return fallback;
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "Profile name is required.");
  }
  const str = String(value).trim();
  if (!PROFILE_NAME_RE.test(str) || str === "." || str === ".." || str.includes("..")) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `Invalid profile name "${str}". Use 1-64 characters from [a-zA-Z0-9._-] without "..".`,
    );
  }
  return str;
}

/**
 * Returns true when an error from Playwright/Chromium indicates a persistent
 * profile directory is already locked by another browser process.
 */
export function isProfileLockError(err) {
  if (!err) return false;
  const msg = String(err?.message ?? err);
  return PROFILE_LOCK_RE.test(msg);
}

/**
 * Lists valid persistent profile directory names without reading any files
 * (cookies, history, storage) inside them.
 */
export function listPersistentProfiles(profilesDir, { fs = nodeFs } = {}) {
  if (!profilesDir || typeof profilesDir !== "string") return [];
  try {
    if (!fs.existsSync(profilesDir)) return [];
    const entries = fs.readdirSync(profilesDir, { withFileTypes: true });
    const names = [];
    for (const entry of entries) {
      const name = typeof entry === "string" ? entry : entry?.name;
      if (!name || !PROFILE_NAME_RE.test(name) || name === "." || name === ".." || name.includes("..")) {
        continue;
      }
      const isDir = typeof entry?.isDirectory === "function"
        ? entry.isDirectory()
        : (() => {
            try {
              return fs.statSync(path.join(profilesDir, name)).isDirectory();
            } catch {
              return false;
            }
          })();
      if (isDir) names.push(name);
    }
    return names.sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function normalizeLaunchOptions(params = {}, cfg) {
  const mode = params.mode !== undefined ? String(params.mode).toLowerCase() : cfg.defaultMode;
  if (!ALLOWED_MODES.has(mode)) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `Unsupported launch mode "${params.mode}". Expected "persistent" or "ephemeral".`,
    );
  }

  let channel;
  if (params.channel !== undefined && params.channel !== null && params.channel !== "") {
    const ch = String(params.channel).toLowerCase();
    if (!ALLOWED_CHANNELS.has(ch)) {
      throw new BrowserError(
        ERROR_CODES.INVALID_ARGUMENT,
        `Unsupported browser channel "${params.channel}". Expected "chrome", "msedge", or omit for managed Chromium.`,
      );
    }
    channel = ch;
  } else {
    channel = cfg.defaultChannel;
  }

  const headless = params.headless !== undefined ? Boolean(params.headless) : cfg.defaultHeadless;
  const profile =
    mode === "persistent"
      ? sanitizeProfileName(params.profile ?? cfg.defaultProfile)
      : params.profile
        ? sanitizeProfileName(params.profile)
        : "ephemeral";

  const profileDir = mode === "persistent" ? path.join(cfg.profilesDir, profile) : null;
  const compatKey = `${mode}|${profile}|${channel ?? "chromium"}|${headless ? "headless" : "headed"}`;

  return { mode, profile, profileDir, channel, headless, compatKey };
}

export const ALLOWED_NAV_PROTOCOLS = Object.freeze(["http:", "https:", "about:", "data:", "file:"]);

export function validateNavigationUrl(url) {
  if (typeof url !== "string" || !url.trim()) {
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "navigate requires a url string");
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `Invalid url: ${url.slice(0, 200)}`);
  }
  if (!ALLOWED_NAV_PROTOCOLS.includes(parsed.protocol)) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `Unsupported url protocol ${parsed.protocol} (allowed: ${ALLOWED_NAV_PROTOCOLS.join(", ")})`,
    );
  }
  return parsed;
}

export function normalizeTimeoutMs(value, fallback, { max = 300_000, name = "timeoutMs" } = {}) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > max) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `${name} must be a number between 1 and ${max} (0/infinite waits are rejected)`,
    );
  }
  return Math.floor(value);
}

export function capServerLimit(requested, serverLimit, { name = "maxBytes" } = {}) {
  const cap = Number.isFinite(serverLimit) && serverLimit > 0 ? Math.floor(serverLimit) : null;
  if (requested === undefined) return cap;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `${name} must be a positive number`);
  }
  const value = Math.floor(requested);
  if (cap !== null && value > cap) {
    throw new BrowserError(
      ERROR_CODES.RESOURCE_LIMIT,
      `${name}=${value} exceeds server limit ${cap}; single-call parameters cannot raise server resource caps`,
    );
  }
  return value;
}

export function sanitizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.slice(0, 512);
  }
}

export function safeText(value, maxLen = 256) {
  if (value === undefined || value === null) return "";
  return String(value).slice(0, maxLen);
}

function defaultChannelPaths(channel, env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const pf = env.PROGRAMFILES || "C:\\Program Files";
    const pfx86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || "";
    if (channel === "chrome") {
      return [
        path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
        local ? path.join(local, "Google", "Chrome", "Application", "chrome.exe") : "",
      ].filter(Boolean);
    }
    if (channel === "msedge") {
      return [
        path.join(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        local ? path.join(local, "Microsoft", "Edge", "Application", "msedge.exe") : "",
      ].filter(Boolean);
    }
  }
  if (platform === "darwin") {
    if (channel === "chrome") {
      return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
    }
    if (channel === "msedge") {
      return ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
    }
  }
  if (channel === "chrome") {
    return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/google-chrome"];
  }
  if (channel === "msedge") {
    return ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"];
  }
  return [];
}

/**
 * Non-launching capability probe. Never downloads browsers or spawns processes.
 */
export function detectBrowserCapabilities({
  playwright,
  fs = nodeFs,
  env = process.env,
  platform = process.platform,
} = {}) {
  let chromiumPath = "";
  let chromiumInstalled = false;
  try {
    if (playwright?.chromium && typeof playwright.chromium.executablePath === "function") {
      chromiumPath = playwright.chromium.executablePath() || "";
      chromiumInstalled = Boolean(chromiumPath) && fs.existsSync(chromiumPath);
    }
  } catch {
    chromiumInstalled = false;
  }

  const probeChannel = (channel) => {
    const candidates = defaultChannelPaths(channel, env, platform);
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          return { available: true, executablePath: candidate };
        }
      } catch {
        // ignore unreadable path
      }
    }
    return { available: false, executablePath: null };
  };

  return {
    modes: ["persistent", "ephemeral"],
    chromium: {
      available: chromiumInstalled,
      executablePath: chromiumInstalled ? chromiumPath : null,
    },
    channels: {
      chrome: probeChannel("chrome"),
      msedge: probeChannel("msedge"),
    },
    installHint: "node scripts/install-browser.mjs --install",
  };
}

export function assertBrowserAvailable({ channel, capabilities }) {
  if (channel) {
    const info = capabilities?.channels?.[channel];
    if (!info?.available) {
      throw new BrowserError(
        ERROR_CODES.BROWSER_OFFLINE,
        `Requested browser channel "${channel}" is not installed on this machine. Install ${channel} or omit "channel" to use managed Chromium (${capabilities?.installHint || "node scripts/install-browser.mjs --install"}).`,
      );
    }
    return;
  }
  if (!capabilities?.chromium?.available) {
    throw new BrowserError(
      ERROR_CODES.BROWSER_OFFLINE,
      `Managed Playwright Chromium is not installed. Run "${capabilities?.installHint || "node scripts/install-browser.mjs --install"}" (or pass channel "chrome" / "msedge" if installed). Server never downloads browsers silently.`,
    );
  }
}

export function isAbortError(err) {
  return err?.name === "AbortError" || err?.code === "ABORT_ERR";
}

/**
 * Race a promise (or factory) against a bounded timeout and optional AbortSignal.
 * Always cleans up timer and abort listeners so long-running processes do not leak.
 * Designed as the shared timeout primitive for R2-02/R2-03.
 */
export async function withTimeout(
  promiseOrFn,
  {
    timeoutMs,
    signal = null,
    code = ERROR_CODES.TIMEOUT,
    message = "Browser operation timed out.",
    tabId,
    sessionId,
    generation,
    retryable = false,
    outcomeUnknown = false,
    onTimeout = null,
  } = {},
) {
  if (signal?.aborted) {
    const err = new BrowserError(code, message || "Browser operation was aborted.", {
      tabId,
      sessionId,
      generation,
      retryable,
    });
    if (outcomeUnknown) err.outcomeUnknown = true;
    throw err;
  }

  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  let timer = null;
  let onAbort = null;

  const taskPromise = Promise.resolve().then(() =>
    typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn,
  );
  // Prevent unhandled rejection if timeout/abort wins before task settles.
  taskPromise.catch(() => {});

  if (!hasTimeout && !signal) {
    return taskPromise;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };
    const fail = (errMessage, isTimeout = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (isTimeout && typeof onTimeout === "function") {
        try { onTimeout(); } catch { /* ignore */ }
      }
      const err = new BrowserError(code, errMessage, {
        tabId,
        sessionId,
        generation,
        retryable,
      });
      if (outcomeUnknown) err.outcomeUnknown = true;
      reject(err);
    };

    if (hasTimeout) {
      timer = setTimeout(() => fail(message, true), timeoutMs);
      timer.unref?.();
    }
    if (signal) {
      onAbort = () => fail(`Operation aborted: ${message}`, false);
      signal.addEventListener("abort", onAbort, { once: true });
    }

    taskPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Shared long-operation guard for R2-03 (actions / batch / artifacts).
 * Tracks a single deadline, propagates abort signals, and runs assertValid()
 * before and after each step to prevent stale-generation trailing writes.
 */
export function createOperationGuard({
  timeoutMs = DEFAULT_BROWSER_LIMITS.actionTimeoutMs,
  signal = null,
  assertValid = null,
  tabId,
  sessionId,
  getGeneration = null,
  now = () => Date.now(),
} = {}) {
  const startedAt = now();
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const deadline = hasTimeout ? startedAt + timeoutMs : Infinity;

  const currentGeneration = () => {
    try {
      return typeof getGeneration === "function" ? getGeneration() : undefined;
    } catch {
      return undefined;
    }
  };

  function remainingMs() {
    if (!hasTimeout) return Infinity;
    return Math.max(0, deadline - now());
  }

  function assertActive(reason = "step") {
    if (signal?.aborted) {
      throw new BrowserError(ERROR_CODES.TIMEOUT, `Operation aborted before ${reason}.`, {
        tabId,
        sessionId,
        generation: currentGeneration(),
        retryable: false,
      });
    }
    if (hasTimeout && now() >= deadline) {
      throw new BrowserError(ERROR_CODES.TIMEOUT, `Operation budget exceeded (${timeoutMs}ms) before ${reason}.`, {
        tabId,
        sessionId,
        generation: currentGeneration(),
        retryable: false,
      });
    }
    if (typeof assertValid === "function") {
      assertValid(reason);
    }
  }

  async function runStep(op, fn, options = {}) {
    assertActive(op);
    const stepBudget = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.min(options.timeoutMs, remainingMs())
      : remainingMs();
    const res = await withTimeout(fn, {
      timeoutMs: Number.isFinite(stepBudget) ? stepBudget : undefined,
      signal: options.signal ?? signal,
      code: options.code ?? ERROR_CODES.TIMEOUT,
      message: options.message ?? `Browser step "${op}" timed out after ${Math.round(stepBudget)}ms.`,
      tabId,
      sessionId,
      generation: currentGeneration(),
      retryable: Boolean(options.retryable),
      outcomeUnknown: Boolean(options.outcomeUnknown),
      onTimeout: options.onTimeout,
    });
    if (options.recheckAfter !== false) {
      assertActive(`${op}:after`);
    }
    return res;
  }

  return {
    startedAt,
    deadline,
    signal,
    remainingMs,
    assertActive,
    runStep,
  };
}

export async function runBoundedOperation(fn, options = {}) {
  const guard = createOperationGuard(options);
  return guard.runStep(options.op ?? "operation", () => fn(guard), options);
}

export function createRecoveryMetadataStore({ sessionsDir, fs = nodeFs, now = () => Date.now() }) {
  const MAX_SESSIONS_ON_DISK = 50;
  const MAX_TABS_PER_SESSION_RECORD = 32;

  function ensureDir() {
    if (!fs.existsSync(sessionsDir)) {
      fs.mkdirSync(sessionsDir, { recursive: true });
    }
  }

  function filePathFor(sessionId) {
    const safe = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(sessionsDir, `${safe}.json`);
  }

  function write(record) {
    try {
      ensureDir();
      const target = filePathFor(record.sessionId);
      const tmp = `${target}.${process.pid}.${now()}.tmp`;
      const sanitized = {
        schemaVersion: 1,
        sessionId: record.sessionId,
        mode: record.mode,
        profile: record.profile,
        channel: record.channel ?? null,
        headless: Boolean(record.headless),
        status: record.status,
        startedAt: record.startedAt,
        updatedAt: new Date(now()).toISOString(),
        lastCrashAt: record.lastCrashAt ?? null,
        recoveredFromCrash: Boolean(record.recoveredFromCrash),
        tabs: Array.isArray(record.tabs)
          ? record.tabs.slice(0, MAX_TABS_PER_SESSION_RECORD).map((t) => ({
              tabId: t.tabId,
              url: sanitizeUrl(t.url),
              title: safeText(t.title, 200),
              generation: Number(t.generation) || 1,
              taskId: t.taskId ?? null,
              createdAt: t.createdAt ?? null,
            }))
          : [],
      };
      fs.writeFileSync(tmp, JSON.stringify(sanitized, null, 2), "utf8");
      fs.renameSync(tmp, target);
      return sanitized;
    } catch {
      return null;
    }
  }

  function loadAll() {
    const records = [];
    let skippedCorrupt = 0;
    try {
      if (!fs.existsSync(sessionsDir)) {
        return { records, skippedCorrupt };
      }
      const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".json")).slice(0, MAX_SESSIONS_ON_DISK);
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(sessionsDir, file), "utf8");
          const parsed = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || typeof parsed.sessionId !== "string") {
            skippedCorrupt += 1;
            continue;
          }
          records.push({
            ...parsed,
            recoveredFromCrash:
              parsed.status === "ready" || parsed.status === "launching" || parsed.status === "degraded"
                ? true
                : Boolean(parsed.recoveredFromCrash),
          });
        } catch {
          skippedCorrupt += 1;
        }
      }
    } catch {
      // ignore directory read errors
    }
    return { records, skippedCorrupt };
  }

  return { write, loadAll, filePathFor };
}
