// Shared long-lived BrowserManager implementing PLAYWRIGHT_DESIGN.md §2, §3.1, and §6.

import nodeFs from "node:fs";
import {
  BROWSER_STATES,
  BrowserError,
  ERROR_CODES,
  assertBrowserAvailable,
  createRecoveryMetadataStore,
  detectBrowserCapabilities,
  normalizeLaunchOptions,
  resolveBrowserConfig,
  safeText,
  sanitizeUrl,
} from "./lifecycle.mjs";
import { BrowserSession } from "./session.mjs";
import { TabRegistry } from "./tab-registry.mjs";

function deriveSessionKey(callContext = {}) {
  return callContext.sessionKey || callContext.grantFamilyId || callContext.sessionId || callContext.clientId || null;
}

export class BrowserManager {
  constructor({
    config = {},
    audit = null,
    playwright = null,
    identityValidator = null,
    diagnostics = null,
    fs = nodeFs,
    now = () => Date.now(),
    env = process.env,
    platform = process.platform,
  } = {}) {
    this.config = resolveBrowserConfig(config);
    this.audit = audit;
    this.injectedPlaywright = playwright;
    this.playwrightModule = playwright;
    this.identityValidator = typeof identityValidator === "function" ? identityValidator : null;
    this.diagnostics = diagnostics || null;
    this.fs = fs;
    this.now = now;
    this.env = env;
    this.platform = platform;

    this.sessions = new Map();
    this.activeProfiles = new Map(); // profileDir -> sessionId
    this.launchingByKey = new Map(); // compatKey -> Promise<BrowserSession>
    this.launchingCount = 0;
    this.draining = false;
    this.state = this.config.enabled ? BROWSER_STATES.IDLE : BROWSER_STATES.DISABLED;

    this.tabRegistry = new TabRegistry({ now });
    this.metadataStore = createRecoveryMetadataStore({
      sessionsDir: this.config.sessionsDir,
      fs,
      now,
    });
    this.recovered = this.metadataStore.loadAll();
  }

  _logAudit(event, detail = {}) {
    if (!this.audit || typeof this.audit.log !== "function") return;
    try {
      this.audit.log(event, detail);
    } catch {
      // never fail browser operations due to audit errors
    }
  }

  _assertEnabled() {
    if (!this.config.enabled) {
      throw new BrowserError(ERROR_CODES.BROWSER_DISABLED, "Browser automation is disabled in server configuration.");
    }
  }

  _assertNotDraining() {
    if (this.draining || this.state === BROWSER_STATES.CLOSING) {
      throw new BrowserError(ERROR_CODES.DRAINING, "BrowserManager is draining/closing and rejects new operations.");
    }
  }

  _recomputeState() {
    if (!this.config.enabled) {
      this.state = BROWSER_STATES.DISABLED;
      return;
    }
    if (this.draining) {
      this.state = BROWSER_STATES.CLOSING;
      return;
    }
    if (this.launchingCount > 0) {
      this.state = BROWSER_STATES.LAUNCHING;
      return;
    }
    const active = Array.from(this.sessions.values()).filter((s) => !s.closed);
    if (active.length === 0) {
      this.state = BROWSER_STATES.IDLE;
      return;
    }
    if (active.some((s) => s.state === BROWSER_STATES.DEGRADED)) {
      this.state = BROWSER_STATES.DEGRADED;
      return;
    }
    this.state = BROWSER_STATES.READY;
  }

  async _loadPlaywright() {
    if (this.playwrightModule) return this.playwrightModule;
    try {
      const mod = await import("playwright");
      this.playwrightModule = mod;
      return mod;
    } catch (err) {
      throw new BrowserError(
        ERROR_CODES.BROWSER_OFFLINE,
        "Playwright Node package is not installed. Run `npm install` and `node scripts/install-browser.mjs --install`.",
        { cause: err },
      );
    }
  }

  _persistSession(session, extra = {}) {
    const tabs = this.tabRegistry.list({ sessionId: session.sessionId });
    this.metadataStore.write({
      sessionId: session.sessionId,
      mode: session.mode,
      profile: session.profile,
      channel: session.channel ?? null,
      headless: session.headless,
      status: extra.status ?? session.state,
      startedAt: session.createdAt,
      lastCrashAt: session.lastCrashAt,
      recoveredFromCrash: Boolean(extra.recoveredFromCrash),
      tabs,
    });
  }

  _attachDiagnosticsIfConfigured(page, { tabId, sessionId }) {
    const attachFn =
      typeof this.diagnostics === "function"
        ? this.diagnostics
        : typeof this.diagnostics?.attachTabDiagnostics === "function"
          ? this.diagnostics.attachTabDiagnostics
          : null;
    if (!attachFn) return null;
    try {
      const dispose = attachFn(page, { tabId, sessionId });
      return typeof dispose === "function" ? dispose : null;
    } catch {
      return null;
    }
  }

  _registerPageEvents(session, page, tabId) {
    if (!page || typeof page.on !== "function") return;
    page.on("close", () => {
      if (this.tabRegistry.get(tabId)) {
        this.tabRegistry.remove(tabId);
        if (!session.closed) {
          this._persistSession(session);
        }
      }
    });
    page.on("framenavigated", (frame) => {
      try {
        if (typeof page.mainFrame === "function" && frame !== page.mainFrame()) return;
        const entry = this.tabRegistry.get(tabId);
        if (!entry) return;
        const nextUrl = typeof frame?.url === "function" ? frame.url() : undefined;
        this.tabRegistry.syncMetadata(tabId, { url: nextUrl });
        this.tabRegistry.bumpGeneration(tabId, "framenavigated");
      } catch {
        // ignore detached frame events
      }
    });
  }

  _handleSessionDisconnect(session, reason = "Browser disconnected unexpectedly.") {
    if (session.closed) return;
    session.markDegraded(reason);
    this.tabRegistry.removeBySession(session.sessionId);
    if (session.profileDir && this.activeProfiles.get(session.profileDir) === session.sessionId) {
      this.activeProfiles.delete(session.profileDir);
    }
    this._persistSession(session, { status: BROWSER_STATES.DEGRADED });
    this._recomputeState();
    this._logAudit("browser_disconnected", {
      sessionId: session.sessionId,
      profile: session.profile,
      mode: session.mode,
    });
  }

  _findCompatibleSession(compatKey) {
    for (const session of this.sessions.values()) {
      if (session.isCompatible({ compatKey })) return session;
    }
    return null;
  }

  _validateOwnership(tab, callContext = {}) {
    if (this.identityValidator) {
      const result = this.identityValidator(callContext, tab);
      if (result === false) {
        throw new BrowserError(
          ERROR_CODES.SESSION_CONFLICT,
          `Caller is not authorized for tab "${tab.tabId}".`,
          { tabId: tab.tabId, sessionId: tab.sessionId, generation: tab.generation },
        );
      }
      return;
    }

    if (tab.taskId) {
      const callerKey = deriveSessionKey(callContext);
      if (tab.ownerSessionKey && callerKey && tab.ownerSessionKey !== callerKey) {
        throw new BrowserError(
          ERROR_CODES.SESSION_CONFLICT,
          `Tab "${tab.tabId}" is bound to a different session.`,
          { tabId: tab.tabId, sessionId: tab.sessionId, generation: tab.generation },
        );
      }
      if (
        tab.leaseGeneration !== null &&
        callContext.leaseGeneration !== undefined &&
        callContext.leaseGeneration !== null &&
        String(callContext.leaseGeneration) !== String(tab.leaseGeneration)
      ) {
        throw new BrowserError(
          ERROR_CODES.SESSION_CONFLICT,
          `Tab "${tab.tabId}" lease generation changed; stale request rejected.`,
          { tabId: tab.tabId, sessionId: tab.sessionId, generation: tab.generation },
        );
      }
    }
  }

  inFlightCount() {
    return this.tabRegistry.inFlightTotal + this.launchingCount;
  }

  /**
   * Non-launching status snapshot. Safe for /readyz and health checks.
   */
  status(sessionId) {
    const capabilities = detectBrowserCapabilities({
      playwright: this.playwrightModule,
      fs: this.fs,
      env: this.env,
      platform: this.platform,
    });

    const sessionList = [];
    for (const session of this.sessions.values()) {
      if (session.closed) continue;
      if (sessionId && session.sessionId !== sessionId) continue;
      sessionList.push(session.summarize(this.tabRegistry.countForSession(session.sessionId)));
    }

    const tabs = this.tabRegistry.list(sessionId ? { sessionId } : {});
    return {
      state: this.state,
      enabled: this.config.enabled,
      draining: this.draining,
      defaultMode: this.config.defaultMode,
      defaultHeadless: this.config.defaultHeadless,
      version: this.playwrightModule?.version ?? null,
      capabilities,
      sessions: sessionList,
      sessionCount: sessionList.length,
      tabs,
      tabCount: tabs.length,
      inFlight: this.inFlightCount(),
      limits: { ...this.config.limits },
      recovery: {
        previousSessions: this.recovered.records.length,
        recoveredFromCrashCount: this.recovered.records.filter((r) => r.recoveredFromCrash).length,
        skippedCorrupt: this.recovered.skippedCorrupt,
      },
    };
  }

  async _launchSession(opts) {
    const existing = this._findCompatibleSession(opts.compatKey);
    if (existing) {
      return { session: existing, reused: true };
    }

    if (this.launchingByKey.has(opts.compatKey)) {
      const session = await this.launchingByKey.get(opts.compatKey);
      return { session, reused: true };
    }

    if (opts.mode === "persistent" && opts.profileDir && this.activeProfiles.has(opts.profileDir)) {
      const holderId = this.activeProfiles.get(opts.profileDir);
      throw new BrowserError(
        ERROR_CODES.SESSION_CONFLICT,
        `Persistent profile "${opts.profile}" is already open in session "${holderId}" with incompatible options.`,
        { sessionId: holderId },
      );
    }

    const activeCount = Array.from(this.sessions.values()).filter((s) => !s.closed).length;
    if (activeCount + this.launchingByKey.size >= this.config.limits.maxSessions) {
      throw new BrowserError(
        ERROR_CODES.RESOURCE_LIMIT,
        `Session limit reached (maxSessions=${this.config.limits.maxSessions}). Close an unused session first.`,
      );
    }

    const promise = (async () => {
      this.launchingCount += 1;
      this._recomputeState();
      try {
        const playwright = await this._loadPlaywright();
        const capabilities = detectBrowserCapabilities({
          playwright,
          fs: this.fs,
          env: this.env,
          platform: this.platform,
        });
        assertBrowserAvailable({ channel: opts.channel, capabilities });

        const launchArgs = {
          headless: opts.headless,
          ...(opts.channel ? { channel: opts.channel } : {}),
        };

        let browser = null;
        let context = null;

        if (opts.mode === "persistent") {
          if (!this.fs.existsSync(opts.profileDir)) {
            this.fs.mkdirSync(opts.profileDir, { recursive: true });
          }
          context = await playwright.chromium.launchPersistentContext(opts.profileDir, launchArgs);
        } else {
          browser = await playwright.chromium.launch(launchArgs);
          context = await browser.newContext();
        }

        const session = new BrowserSession({
          mode: opts.mode,
          profile: opts.profile,
          profileDir: opts.profileDir,
          channel: opts.channel,
          headless: opts.headless,
          compatKey: opts.compatKey,
          browser,
          context,
          now: this.now,
        });

        if (typeof context?.on === "function") {
          context.on("close", () => {
            if (!session.closed) {
              this._handleSessionDisconnect(session, "Browser context closed unexpectedly.");
            }
          });
        }
        if (typeof browser?.on === "function") {
          browser.on("disconnected", () => {
            if (!session.closed) {
              this._handleSessionDisconnect(session, "Browser process disconnected unexpectedly.");
            }
          });
        }

        this.sessions.set(session.sessionId, session);
        if (opts.mode === "persistent" && opts.profileDir) {
          this.activeProfiles.set(opts.profileDir, session.sessionId);
        }
        this._persistSession(session, { status: BROWSER_STATES.READY });
        this._logAudit("browser_session_launched", {
          sessionId: session.sessionId,
          mode: opts.mode,
          profile: opts.profile,
          channel: opts.channel ?? "chromium",
          headless: opts.headless,
        });
        return session;
      } finally {
        this.launchingCount = Math.max(0, this.launchingCount - 1);
        this.launchingByKey.delete(opts.compatKey);
        this._recomputeState();
      }
    })();

    this.launchingByKey.set(opts.compatKey, promise);
    const session = await promise;
    return { session, reused: false };
  }

  async _closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new BrowserError(ERROR_CODES.BROWSER_OFFLINE, `Session "${sessionId}" was not found.`, { sessionId });
    }
    this.tabRegistry.removeBySession(sessionId);
    const result = await session.close();
    if (session.profileDir && this.activeProfiles.get(session.profileDir) === sessionId) {
      this.activeProfiles.delete(session.profileDir);
    }
    this.sessions.delete(sessionId);
    this.metadataStore.write({
      sessionId: session.sessionId,
      mode: session.mode,
      profile: session.profile,
      channel: session.channel ?? null,
      headless: session.headless,
      status: "closed",
      startedAt: session.createdAt,
      lastCrashAt: session.lastCrashAt,
      recoveredFromCrash: false,
      tabs: [],
    });
    this._recomputeState();
    this._logAudit("browser_session_closed", { sessionId, ok: result.ok });
    return { sessionId, closed: true, ...result };
  }

  async dispatchLifecycle(op, params = {}, callContext = {}) {
    if (op === "status") {
      return this.status(params?.sessionId);
    }

    this._assertEnabled();
    this._assertNotDraining();

    switch (op) {
      case "launch": {
        const opts = normalizeLaunchOptions(params, this.config);
        const { session, reused } = await this._launchSession(opts);
        return {
          sessionId: session.sessionId,
          reused,
          state: this.state,
          session: session.summarize(this.tabRegistry.countForSession(session.sessionId)),
        };
      }

      case "close": {
        if (!params?.sessionId || typeof params.sessionId !== "string") {
          throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "close requires explicit sessionId.");
        }
        return this._closeSession(params.sessionId);
      }

      case "tabs": {
        return {
          tabs: this.tabRegistry.list(params?.sessionId ? { sessionId: params.sessionId } : {}),
        };
      }

      case "new-tab": {
        if (!params?.sessionId || typeof params.sessionId !== "string") {
          throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "new-tab requires explicit sessionId.");
        }
        const session = this.sessions.get(params.sessionId);
        if (!session || session.closed || session.state !== BROWSER_STATES.READY) {
          throw new BrowserError(
            ERROR_CODES.BROWSER_OFFLINE,
            `Session "${params.sessionId}" is not ready.`,
            { sessionId: params.sessionId },
          );
        }
        const currentCount = this.tabRegistry.countForSession(session.sessionId);
        if (currentCount >= this.config.limits.maxTabsPerSession) {
          throw new BrowserError(
            ERROR_CODES.RESOURCE_LIMIT,
            `Tab limit reached for session "${session.sessionId}" (maxTabsPerSession=${this.config.limits.maxTabsPerSession}).`,
            { sessionId: session.sessionId },
          );
        }

        const page = await session.openPage();
        const entry = this.tabRegistry.register({
          sessionId: session.sessionId,
          page,
          url: "about:blank",
          title: "",
          taskId: params.taskId ?? callContext.taskId ?? null,
          ownerClientId: callContext.clientId ?? null,
          ownerSessionKey: deriveSessionKey(callContext),
          leaseGeneration: callContext.leaseGeneration ?? null,
        });

        const dispose = this._attachDiagnosticsIfConfigured(page, {
          tabId: entry.tabId,
          sessionId: session.sessionId,
        });
        if (dispose) entry.diagnosticsDispose = dispose;
        this._registerPageEvents(session, page, entry.tabId);

        if (params.url) {
          if (typeof page.goto === "function") {
            const timeout = Number(params.timeoutMs) > 0 ? Number(params.timeoutMs) : this.config.limits.navTimeoutMs;
            await page.goto(params.url, { timeout, waitUntil: params.waitUntil || "domcontentloaded" });
            const url = typeof page.url === "function" ? page.url() : params.url;
            const title = typeof page.title === "function" ? await page.title() : "";
            this.tabRegistry.syncMetadata(entry.tabId, { url, title });
          } else {
            this.tabRegistry.syncMetadata(entry.tabId, { url: params.url });
          }
        }

        this._persistSession(session);
        return this.tabRegistry.summarize(entry);
      }

      case "switch-tab": {
        const entry = this.tabRegistry.select(params?.tabId);
        if (entry.page && typeof entry.page.bringToFront === "function") {
          try {
            await entry.page.bringToFront();
          } catch {
            // non-fatal for headless/fake pages
          }
        }
        return this.tabRegistry.summarize(entry);
      }

      case "close-tab": {
        const entry = this.tabRegistry.require(params?.tabId);
        this._validateOwnership(entry, callContext);
        const session = this.sessions.get(entry.sessionId);
        this.tabRegistry.remove(entry.tabId);
        if (entry.page && typeof entry.page.close === "function") {
          try {
            await entry.page.close();
          } catch {
            // tab already closed or browser crashed
          }
        }
        if (session && !session.closed) {
          this._persistSession(session);
        }
        return { tabId: entry.tabId, sessionId: entry.sessionId, closed: true };
      }

      case "handoff-tab": {
        const entry = this.tabRegistry.require(params?.tabId);
        this._validateOwnership(entry, callContext);
        const target = params?.target && typeof params.target === "object" ? params.target : {};
        const updated = this.tabRegistry.handoff(entry.tabId, {
          taskId: target.taskId !== undefined ? target.taskId : entry.taskId,
          ownerClientId: target.clientId ?? target.ownerClientId ?? null,
          ownerSessionKey: target.sessionKey ?? target.grantFamilyId ?? target.clientId ?? null,
          leaseGeneration: target.leaseGeneration !== undefined ? target.leaseGeneration : null,
        });
        const session = this.sessions.get(entry.sessionId);
        if (session && !session.closed) {
          this._persistSession(session);
        }
        return updated;
      }

      default:
        throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported browser lifecycle op "${op}".`);
    }
  }

  /**
   * Execute fn against an explicit tab inside its per-tab serial FIFO queue.
   * Re-validates draining state and latest ownership/lease inside the queue before invoking fn.
   */
  async withTab(tabId, callContext = {}, fn) {
    this._assertEnabled();
    this._assertNotDraining();

    if (typeof fn !== "function") {
      throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "withTab requires a callback function.");
    }
    const existing = this.tabRegistry.require(tabId);
    const session = this.sessions.get(existing.sessionId);
    if (!session || session.closed || session.state !== BROWSER_STATES.READY) {
      throw new BrowserError(
        ERROR_CODES.BROWSER_OFFLINE,
        `Session "${existing.sessionId}" for tab "${tabId}" is not ready.`,
        { tabId, sessionId: existing.sessionId, generation: existing.generation },
      );
    }

    if (this.inFlightCount() >= this.config.limits.maxInFlight) {
      throw new BrowserError(
        ERROR_CODES.RESOURCE_LIMIT,
        `Global in-flight limit reached (maxInFlight=${this.config.limits.maxInFlight}).`,
        { tabId, sessionId: existing.sessionId, generation: existing.generation, retryable: true },
      );
    }

    const signal = callContext?.signal;
    return this.tabRegistry.enqueue(tabId, signal, async (entry) => {
      if (session.closed || session.state !== BROWSER_STATES.READY) {
        throw new BrowserError(
          ERROR_CODES.BROWSER_OFFLINE,
          `Session "${entry.sessionId}" became unavailable.`,
          { tabId: entry.tabId, sessionId: entry.sessionId, generation: entry.generation },
        );
      }
      this._validateOwnership(entry, callContext);

      const tabContext = {
        page: entry.page,
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        taskId: entry.taskId,
        get generation() {
          return entry.generation;
        },
        getGeneration: () => entry.generation,
        bumpGeneration: (reason = "action") => this.tabRegistry.bumpGeneration(entry.tabId, reason),
        onGenerationBump: (listener) => this.tabRegistry.onGenerationBump(entry.tabId, listener),
        syncMetadata: (meta) => this.tabRegistry.syncMetadata(entry.tabId, meta),
        signal,
        callContext,
      };

      try {
        const result = await fn(tabContext);
        if (entry.page && typeof entry.page.url === "function") {
          const url = entry.page.url();
          if (typeof url === "string" && url) {
            this.tabRegistry.syncMetadata(entry.tabId, { url });
          }
        }
        if (!session.closed) {
          this._persistSession(session);
        }
        return result;
      } catch (err) {
        if (err instanceof BrowserError) throw err;
        const msg = safeText(err?.message || String(err), 500);
        if (/Target page, context or browser has been closed|Target closed/i.test(msg)) {
          throw new BrowserError(
            ERROR_CODES.BROWSER_OFFLINE,
            `Tab "${entry.tabId}" or browser closed during operation: ${msg}`,
            { tabId: entry.tabId, sessionId: entry.sessionId, generation: entry.generation, cause: err },
          );
        }
        throw err;
      }
    });
  }

  async close({ drain = false, timeoutMs = this.config.limits.drainTimeoutMs } = {}) {
    this.draining = true;
    this.state = BROWSER_STATES.CLOSING;

    let drained = true;
    if (drain && this.inFlightCount() > 0) {
      const deadline = this.now() + Math.max(0, Number(timeoutMs) || 0);
      while (this.inFlightCount() > 0 && this.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      drained = this.inFlightCount() === 0;
    }

    const errors = [];
    const closedSessions = [];
    for (const session of Array.from(this.sessions.values())) {
      this._persistSession(session, { status: drained ? "closed" : "interrupted" });
      this.tabRegistry.removeBySession(session.sessionId);
      const res = await session.close();
      if (!res.ok) errors.push(...res.errors);
      closedSessions.push(session.sessionId);
      if (session.profileDir && this.activeProfiles.get(session.profileDir) === session.sessionId) {
        this.activeProfiles.delete(session.profileDir);
      }
      this.sessions.delete(session.sessionId);
    }

    this.draining = false;
    this.state = this.config.enabled ? (errors.length > 0 ? BROWSER_STATES.DEGRADED : BROWSER_STATES.IDLE) : BROWSER_STATES.DISABLED;

    return {
      ok: errors.length === 0 && drained,
      drained,
      remainingInFlight: this.inFlightCount(),
      closedSessions,
      errors,
    };
  }
}

export { sanitizeUrl };
