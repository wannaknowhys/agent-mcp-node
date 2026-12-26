// Shared long-lived BrowserManager implementing PLAYWRIGHT_DESIGN.md §2, §3.1, and §6.

import nodeFs from "node:fs";
import {
  BROWSER_STATES,
  BrowserError,
  ERROR_CODES,
  assertBrowserAvailable,
  createOperationGuard,
  createRecoveryMetadataStore,
  detectBrowserCapabilities,
  isProfileLockError,
  listPersistentProfiles,
  normalizeLaunchOptions,
  normalizeTimeoutMs,
  resolveBrowserConfig,
  safeText,
  sanitizeUrl,
  validateNavigationUrl,
  withTimeout,
} from "./lifecycle.mjs";
import {
  DEFAULT_CDP_TIMEOUT_MS,
  connectConfiguredChromium,
  resolveCdpEndpointConfig,
  validateCdpEndpointId,
} from "./cdp.mjs";
import { defaultRefRegistry } from "./refs.mjs";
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
    connectCdp = null,
    identityValidator = null,
    diagnostics = null,
    refRegistry = defaultRefRegistry,
    fs = nodeFs,
    now = () => Date.now(),
    env = process.env,
    platform = process.platform,
  } = {}) {
    this.config = resolveBrowserConfig(config);
    const nested = config?.browser && typeof config.browser === "object" ? config.browser : {};
    this.cdpEndpoints = resolveCdpEndpointConfig(nested.cdpEndpoints ?? config?.browser_cdp_endpoints);
    this.cdpTimeoutMs = normalizeTimeoutMs(
      nested.cdpTimeoutMs ?? config?.browser_cdp_timeout_ms,
      DEFAULT_CDP_TIMEOUT_MS,
      { max: 300_000, name: "cdpTimeoutMs" },
    );
    this.connectCdp = typeof connectCdp === "function" ? connectCdp : connectConfiguredChromium;
    this.audit = audit;
    this.injectedPlaywright = playwright;
    this.playwrightModule = playwright;
    this.identityValidator = typeof identityValidator === "function" ? identityValidator : null;
    this.diagnostics = diagnostics || null;
    this.refRegistry = refRegistry || null;
    this.fs = fs;
    this.now = now;
    this.env = env;
    this.platform = platform;

    this.sessions = new Map();
    this.activeProfiles = new Map(); // profileDir -> sessionId
    this.launchingProfiles = new Map(); // profileDir -> compatKey (synchronous reservation)
    this.launchingByKey = new Map(); // compatKey -> Promise<BrowserSession>
    this.reservedTabsBySession = new Map(); // sessionId -> number (pending new-tab reservations)
    this.launchingCount = 0;
    this.draining = false;
    this.state = this.config.enabled ? BROWSER_STATES.IDLE : BROWSER_STATES.DISABLED;

    this.tabRegistry = new TabRegistry({
      now,
      onRemove: (entry) => {
        if (this.refRegistry && typeof this.refRegistry.dispose === "function") {
          this.refRegistry.dispose(entry.tabId);
        }
      },
    });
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

  _reservedTabsFor(sessionId) {
    return this.reservedTabsBySession.get(sessionId) ?? 0;
  }

  _reserveTabSlot(sessionId) {
    const next = this._reservedTabsFor(sessionId) + 1;
    this.reservedTabsBySession.set(sessionId, next);
  }

  _releaseTabSlot(sessionId) {
    const next = Math.max(0, this._reservedTabsFor(sessionId) - 1);
    if (next === 0) this.reservedTabsBySession.delete(sessionId);
    else this.reservedTabsBySession.set(sessionId, next);
  }

  _totalReservedTabs() {
    let total = 0;
    for (const count of this.reservedTabsBySession.values()) total += count;
    return total;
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

  async _safeClosePage(page, timeoutMs = this.config.limits.closeTimeoutMs) {
    if (!page || typeof page.close !== "function") return;
    try {
      await withTimeout(() => page.close(), {
        timeoutMs,
        message: `page.close timed out after ${timeoutMs}ms`,
      });
    } catch {
      // page already closed, timed out, or browser crashed
    }
  }

  async _safeCloseOwnedResources(context, browser, timeoutMs = this.config.limits.closeTimeoutMs) {
    const errors = [];
    if (context && typeof context.close === "function") {
      try {
        await withTimeout(() => context.close(), {
          timeoutMs,
          message: `context.close timed out after ${timeoutMs}ms`,
        });
      } catch (err) {
        errors.push(`context.close: ${err?.message || String(err)}`);
      }
    }
    if (browser && typeof browser.close === "function") {
      try {
        await withTimeout(() => browser.close(), {
          timeoutMs,
          message: `browser.close timed out after ${timeoutMs}ms`,
        });
      } catch (err) {
        errors.push(`browser.close: ${err?.message || String(err)}`);
      }
    }
    return errors;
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

  _enrichTabSummary(summary) {
    if (!summary) return summary;
    const session = this.sessions.get(summary.sessionId);
    const isExternalTab = Boolean(session?.isExternalTab(summary.tabId));
    const ownership = session?.isExternal ? (isExternalTab ? "external" : "cdp-owned") : "owned";
    return {
      ...summary,
      external: isExternalTab,
      ownership,
    };
  }

  _adoptPage(session, page, {
    url = undefined,
    title = "",
    taskId = null,
    ownerClientId = null,
    ownerSessionKey = null,
    leaseGeneration = null,
    source = "initial",
    external = false,
  } = {}) {
    if (!page) return null;
    const existing = this.tabRegistry.findByPage(page);
    if (existing) return existing;

    const currentCount = this.tabRegistry.countForSession(session.sessionId) + this._reservedTabsFor(session.sessionId);
    if (this.draining || session.closed || currentCount >= this.config.limits.maxTabsPerSession) {
      // Never close pages in externally attached CDP browsers.
      if (!session.isExternal) {
        this._safeClosePage(page).catch(() => {});
      }
      this._logAudit(session.isExternal ? "browser_external_tab_skipped" : "browser_popup_rolled_back", {
        sessionId: session.sessionId,
        source,
        reason: this.draining ? "draining" : session.closed ? "session_closed" : "tab_limit",
      });
      return null;
    }

    let pageUrl = url;
    if (pageUrl === undefined) {
      try {
        pageUrl = typeof page.url === "function" ? page.url() || "about:blank" : "about:blank";
      } catch {
        pageUrl = "about:blank";
      }
    }

    const entry = this.tabRegistry.register({
      sessionId: session.sessionId,
      page,
      url: pageUrl,
      title,
      taskId,
      ownerClientId,
      ownerSessionKey,
      leaseGeneration,
    });
    if (external) {
      session.markExternalTab(entry.tabId);
    }
    const dispose = this._attachDiagnosticsIfConfigured(page, {
      tabId: entry.tabId,
      sessionId: session.sessionId,
    });
    if (dispose) entry.diagnosticsDispose = dispose;
    this._registerPageEvents(session, page, entry.tabId);
    return entry;
  }

  _handleSessionDisconnect(session, reason = "Browser disconnected unexpectedly.") {
    if (session.closed) return;
    session.markDegraded(reason);
    this.tabRegistry.removeBySession(session.sessionId);
    if (session.profileDir && this.activeProfiles.get(session.profileDir) === session.sessionId) {
      this.activeProfiles.delete(session.profileDir);
    }
    this.reservedTabsBySession.delete(session.sessionId);
    this._persistSession(session, { status: BROWSER_STATES.DEGRADED });
    // Release the session slot immediately so a degraded/crashed session does not exhaust maxSessions.
    this.sessions.delete(session.sessionId);
    session.closed = true;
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
    return this.tabRegistry.inFlightTotal + this.launchingCount + this._totalReservedTabs();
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

    const tabs = this.tabRegistry.list(sessionId ? { sessionId } : {}).map((t) => this._enrichTabSummary(t));
    const profiles = listPersistentProfiles(this.config.profilesDir, { fs: this.fs });
    return {
      state: this.state,
      enabled: this.config.enabled,
      draining: this.draining,
      defaultMode: this.config.defaultMode,
      defaultProfile: this.config.defaultProfile,
      profilesDir: this.config.profilesDir,
      profiles,
      defaultHeadless: this.config.defaultHeadless,
      version: this.playwrightModule?.version ?? null,
      capabilities: {
        ...capabilities,
        cdp: {
          configuredEndpoints: Object.keys(this.cdpEndpoints),
          timeoutMs: this.cdpTimeoutMs,
        },
      },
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

    if (opts.mode === "persistent" && opts.profileDir) {
      if (this.activeProfiles.has(opts.profileDir)) {
        const holderId = this.activeProfiles.get(opts.profileDir);
        throw new BrowserError(
          ERROR_CODES.SESSION_CONFLICT,
          `Persistent profile "${opts.profile}" is already open in session "${holderId}" with incompatible options.`,
          { sessionId: holderId },
        );
      }
      if (this.launchingProfiles.has(opts.profileDir)) {
        throw new BrowserError(
          ERROR_CODES.SESSION_CONFLICT,
          `Persistent profile "${opts.profile}" is currently launching with incompatible options.`,
        );
      }
    }

    const activeCount = Array.from(this.sessions.values()).filter(
      (s) => !s.closed && s.state !== BROWSER_STATES.DEGRADED,
    ).length;
    if (activeCount + this.launchingByKey.size >= this.config.limits.maxSessions) {
      throw new BrowserError(
        ERROR_CODES.RESOURCE_LIMIT,
        `Session limit reached (maxSessions=${this.config.limits.maxSessions}). Close an unused session first.`,
      );
    }

    // Synchronously reserve profile slot before async launch so concurrent incompatible launches fail fast.
    if (opts.mode === "persistent" && opts.profileDir) {
      this.launchingProfiles.set(opts.profileDir, opts.compatKey);
    }

    const promise = (async () => {
      this.launchingCount += 1;
      this._recomputeState();
      let browser = null;
      let context = null;
      try {
        const playwright = await this._loadPlaywright();
        const capabilities = detectBrowserCapabilities({
          playwright,
          fs: this.fs,
          env: this.env,
          platform: this.platform,
        });
        assertBrowserAvailable({ channel: opts.channel, capabilities });

        if (this.draining) {
          throw new BrowserError(ERROR_CODES.DRAINING, "BrowserManager began draining before browser launch.");
        }

        const launchArgs = {
          headless: opts.headless,
          ...(opts.channel ? { channel: opts.channel } : {}),
        };

        if (opts.mode === "persistent") {
          if (!this.fs.existsSync(opts.profileDir)) {
            this.fs.mkdirSync(opts.profileDir, { recursive: true });
          }
          try {
            context = await playwright.chromium.launchPersistentContext(opts.profileDir, launchArgs);
          } catch (err) {
            if (isProfileLockError(err)) {
              throw new BrowserError(
                ERROR_CODES.SESSION_CONFLICT,
                `Persistent profile "${opts.profile}" is locked or already in use by another browser process (for example, an open login helper window or stray browser process). Close the process using this profile and retry.`,
                { retryable: false, cause: err },
              );
            }
            throw err;
          }
        } else {
          browser = await playwright.chromium.launch(launchArgs);
          context = await browser.newContext();
        }

        // Catch late-finishing launch if drain/close started while awaiting launch.
        if (this.draining) {
          await this._safeCloseOwnedResources(context, browser);
          context = null;
          browser = null;
          throw new BrowserError(
            ERROR_CODES.DRAINING,
            "BrowserManager drained while launch was in progress; newly launched resources were closed.",
          );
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

        this.sessions.set(session.sessionId, session);
        if (opts.mode === "persistent" && opts.profileDir) {
          this.activeProfiles.set(opts.profileDir, session.sessionId);
        }

        // Adopt any initial pages created by persistent launch (up to maxTabsPerSession), closing extras.
        for (const initialPage of session.getPages()) {
          this._adoptPage(session, initialPage, { source: "initial" });
        }

        if (typeof context?.on === "function") {
          context.on("page", (popupPage) => {
            if (session.closed) return;
            const handlePopup = () => {
              if (session.closed || this.tabRegistry.findByPage(popupPage)) return;
              this._adoptPage(session, popupPage, { source: "popup" });
              if (!session.closed) {
                this._persistSession(session);
              }
            };
            // Playwright emits context "page" before context.newPage() resolves;
            // if a new-tab call is in flight for this session, defer one turn so
            // new-tab registers the page with its task/owner metadata first.
            if (this._reservedTabsFor(session.sessionId) > 0) {
              setImmediate(handlePopup);
            } else {
              handlePopup();
            }
          });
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

        this._persistSession(session, { status: BROWSER_STATES.READY });
        this._logAudit("browser_session_launched", {
          sessionId: session.sessionId,
          mode: opts.mode,
          profile: opts.profile,
          channel: opts.channel ?? "chromium",
          headless: opts.headless,
        });
        return session;
      } catch (err) {
        if (context || browser) {
          await this._safeCloseOwnedResources(context, browser);
        }
        throw err;
      } finally {
        if (opts.mode === "persistent" && opts.profileDir && this.launchingProfiles.get(opts.profileDir) === opts.compatKey) {
          this.launchingProfiles.delete(opts.profileDir);
        }
        this.launchingCount = Math.max(0, this.launchingCount - 1);
        this.launchingByKey.delete(opts.compatKey);
        this._recomputeState();
      }
    })();

    this.launchingByKey.set(opts.compatKey, promise);
    const session = await promise;
    return { session, reused: false };
  }

  async _connectCdpSession({ endpointId, timeoutMs }, callContext = {}) {
    const id = validateCdpEndpointId(endpointId);
    const endpoint = this.cdpEndpoints[id];
    if (!endpoint) {
      const configured = Object.keys(this.cdpEndpoints);
      const hint = configured.length > 0
        ? `Configured endpoints: ${configured.join(", ")}.`
        : "No CDP endpoints are configured in browser_cdp_endpoints.";
      throw new BrowserError(
        ERROR_CODES.INVALID_ARGUMENT,
        `Unknown CDP endpointId "${id}". ${hint}`,
      );
    }

    const compatKey = `cdp|${id}`;
    const existing = this._findCompatibleSession(compatKey);
    if (existing) {
      const tabs = this.tabRegistry.list({ sessionId: existing.sessionId }).map((t) => this._enrichTabSummary(t));
      return { session: existing, reused: true, tabs, unadoptedExternalTabs: 0 };
    }

    if (this.launchingByKey.has(compatKey)) {
      const session = await this.launchingByKey.get(compatKey);
      const tabs = this.tabRegistry.list({ sessionId: session.sessionId }).map((t) => this._enrichTabSummary(t));
      return { session, reused: true, tabs, unadoptedExternalTabs: 0 };
    }

    const activeCount = Array.from(this.sessions.values()).filter(
      (s) => !s.closed && s.state !== BROWSER_STATES.DEGRADED,
    ).length;
    if (activeCount + this.launchingByKey.size >= this.config.limits.maxSessions) {
      throw new BrowserError(
        ERROR_CODES.RESOURCE_LIMIT,
        `Session limit reached (maxSessions=${this.config.limits.maxSessions}). Close an unused session first.`,
      );
    }

    const boundedTimeout = normalizeTimeoutMs(timeoutMs, this.cdpTimeoutMs, {
      max: 300_000,
      name: "timeoutMs",
    });

    let unadoptedExternalTabs = 0;
    const promise = (async () => {
      this.launchingCount += 1;
      this._recomputeState();
      let conn = null;
      try {
        const playwright = await this._loadPlaywright();
        if (this.draining) {
          throw new BrowserError(ERROR_CODES.DRAINING, "BrowserManager began draining before CDP connect.");
        }

        conn = await this.connectCdp(endpoint, {
          playwright,
          timeoutMs: boundedTimeout,
          signal: callContext?.signal ?? null,
        });

        if (this.draining) {
          await conn.disconnect?.({ timeoutMs: this.config.limits.closeTimeoutMs }).catch(() => {});
          conn = null;
          throw new BrowserError(
            ERROR_CODES.DRAINING,
            "BrowserManager drained while CDP connect was in progress; connection was cleanly disconnected.",
          );
        }

        const session = new BrowserSession({
          mode: "cdp",
          profile: id,
          profileDir: null,
          channel: conn.channel ?? endpoint.channel ?? undefined,
          headless: false,
          compatKey,
          browser: conn.browser,
          context: conn.context,
          ownership: "cdp",
          endpointId: id,
          endpointUrl: conn.endpointUrl,
          disconnectFn: conn.disconnect,
          now: this.now,
        });

        this.sessions.set(session.sessionId, session);

        // Adopt pre-existing external tabs without ever closing extras.
        for (const page of session.getPages()) {
          const adopted = this._adoptPage(session, page, { source: "external", external: true });
          if (!adopted) {
            unadoptedExternalTabs += 1;
          } else {
            let title = "";
            try {
              if (typeof page.title === "function") title = await page.title();
            } catch {
              // ignore unreadable title on external tab
            }
            if (title) this.tabRegistry.syncMetadata(adopted.tabId, { title });
          }
        }

        if (typeof conn.context?.on === "function") {
          conn.context.on("page", (popupPage) => {
            if (session.closed) return;
            const handlePopup = () => {
              if (session.closed || this.tabRegistry.findByPage(popupPage)) return;
              this._adoptPage(session, popupPage, { source: "external-popup", external: true });
              if (!session.closed) this._persistSession(session);
            };
            if (this._reservedTabsFor(session.sessionId) > 0) {
              setImmediate(handlePopup);
            } else {
              handlePopup();
            }
          });
        }
        if (typeof conn.browser?.on === "function") {
          conn.browser.on("disconnected", () => {
            if (!session.closed) {
              this._handleSessionDisconnect(session, `CDP endpoint "${id}" disconnected.`);
            }
          });
        }

        this._persistSession(session, { status: BROWSER_STATES.READY });
        this._logAudit("browser_cdp_connected", {
          sessionId: session.sessionId,
          endpointId: id,
          endpointUrl: conn.endpointUrl,
          externalTabCount: session.externalTabIds.size,
          unadoptedExternalTabs,
        });
        return session;
      } catch (err) {
        if (conn?.disconnect) {
          await conn.disconnect({ timeoutMs: this.config.limits.closeTimeoutMs }).catch(() => {});
        }
        throw err;
      } finally {
        this.launchingCount = Math.max(0, this.launchingCount - 1);
        this.launchingByKey.delete(compatKey);
        this._recomputeState();
      }
    })();

    this.launchingByKey.set(compatKey, promise);
    const session = await promise;
    const tabs = this.tabRegistry.list({ sessionId: session.sessionId }).map((t) => this._enrichTabSummary(t));
    return { session, reused: false, tabs, unadoptedExternalTabs };
  }

  async _closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new BrowserError(ERROR_CODES.BROWSER_OFFLINE, `Session "${sessionId}" was not found.`, { sessionId });
    }
    this.tabRegistry.removeBySession(sessionId);
    this.reservedTabsBySession.delete(sessionId);
    const result = await session.close({ timeoutMs: this.config.limits.closeTimeoutMs });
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

      case "connect": {
        const { session, reused, tabs, unadoptedExternalTabs } = await this._connectCdpSession(
          { endpointId: params?.endpointId, timeoutMs: params?.timeoutMs },
          callContext,
        );
        return {
          sessionId: session.sessionId,
          endpointId: session.endpointId,
          endpointUrl: session.endpointUrl,
          reused,
          external: true,
          ownership: "cdp",
          state: this.state,
          session: session.summarize(this.tabRegistry.countForSession(session.sessionId)),
          tabs,
          unadoptedExternalTabs,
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
          tabs: this.tabRegistry
            .list(params?.sessionId ? { sessionId: params.sessionId } : {})
            .map((t) => this._enrichTabSummary(t)),
        };
      }

      case "new-tab": {
        if (!params?.sessionId || typeof params.sessionId !== "string") {
          throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "new-tab requires explicit sessionId.");
        }
        const initialUrl = params.url !== undefined && params.url !== null ? params.url : null;
        if (initialUrl !== null) {
          validateNavigationUrl(initialUrl);
        }
        const navTimeoutMs = normalizeTimeoutMs(params.timeoutMs, this.config.limits.navTimeoutMs);
        const waitUntil = params.waitUntil ?? "domcontentloaded";
        if (!["load", "domcontentloaded", "networkidle", "commit"].includes(waitUntil)) {
          throw new BrowserError(
            ERROR_CODES.INVALID_ARGUMENT,
            "waitUntil must be one of load, domcontentloaded, networkidle, commit",
          );
        }
        const session = this.sessions.get(params.sessionId);
        if (!session || session.closed || session.state !== BROWSER_STATES.READY) {
          throw new BrowserError(
            ERROR_CODES.BROWSER_OFFLINE,
            `Session "${params.sessionId}" is not ready.`,
            { sessionId: params.sessionId },
          );
        }
        const currentCount = this.tabRegistry.countForSession(session.sessionId) + this._reservedTabsFor(session.sessionId);
        if (currentCount >= this.config.limits.maxTabsPerSession) {
          throw new BrowserError(
            ERROR_CODES.RESOURCE_LIMIT,
            `Tab limit reached for session "${session.sessionId}" (maxTabsPerSession=${this.config.limits.maxTabsPerSession}).`,
            { sessionId: session.sessionId },
          );
        }

        // Reserve tab slot synchronously before awaiting openPage so concurrent new-tab calls cannot exceed cap.
        this._reserveTabSlot(session.sessionId);
        let page = null;
        let entry = null;
        try {
          page = await session.openPage();
          if (this.draining || session.closed) {
            await this._safeClosePage(page);
            page = null;
            throw new BrowserError(
              this.draining ? ERROR_CODES.DRAINING : ERROR_CODES.BROWSER_OFFLINE,
              this.draining
                ? "BrowserManager began draining while opening tab; page was closed."
                : `Session "${session.sessionId}" closed while opening tab.`,
              { sessionId: session.sessionId },
            );
          }

          entry = this.tabRegistry.register({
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

          if (initialUrl !== null) {
            if (typeof page.goto === "function") {
              await withTimeout(
                () => page.goto(initialUrl, { timeout: navTimeoutMs, waitUntil }),
                {
                  timeoutMs: navTimeoutMs,
                  signal: callContext?.signal ?? null,
                  tabId: entry.tabId,
                  sessionId: session.sessionId,
                  generation: entry.generation,
                  message: `new-tab navigation timed out after ${navTimeoutMs}ms.`,
                  outcomeUnknown: true,
                },
              );
              const url = typeof page.url === "function" ? page.url() : initialUrl;
              const title = typeof page.title === "function" ? await page.title() : "";
              this.tabRegistry.syncMetadata(entry.tabId, { url, title });
            } else {
              this.tabRegistry.syncMetadata(entry.tabId, { url: initialUrl });
            }
          }

          if (!session.closed) {
            this._persistSession(session);
          }
          return this._enrichTabSummary(this.tabRegistry.summarize(entry));
        } catch (err) {
          if (entry) {
            this.tabRegistry.remove(entry.tabId);
          }
          if (page) {
            await this._safeClosePage(page);
          }
          if (!session.closed) {
            this._persistSession(session);
          }
          throw err;
        } finally {
          this._releaseTabSlot(session.sessionId);
        }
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
        return this._enrichTabSummary(this.tabRegistry.summarize(entry));
      }

      case "close-tab": {
        const existing = this.tabRegistry.require(params?.tabId);
        return this.tabRegistry.enqueue(existing.tabId, callContext?.signal, async (entry) => {
          this._validateOwnership(entry, callContext);
          const session = this.sessions.get(entry.sessionId);
          if (session?.isExternalTab(entry.tabId)) {
            throw new BrowserError(
              ERROR_CODES.UNSUPPORTED,
              `Refusing to close pre-existing external browser tab "${entry.tabId}"; disconnect the CDP session with op="close" instead.`,
              { tabId: entry.tabId, sessionId: entry.sessionId, generation: entry.generation },
            );
          }
          this.tabRegistry.remove(entry.tabId);
          session?.removeTabOwnership?.(entry.tabId);
          await this._safeClosePage(entry.page);
          if (session && !session.closed) {
            this._persistSession(session);
          }
          return { tabId: entry.tabId, sessionId: entry.sessionId, closed: true };
        });
      }

      case "handoff-tab": {
        const existing = this.tabRegistry.require(params?.tabId);
        return this.tabRegistry.enqueue(existing.tabId, callContext?.signal, async (entry) => {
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
          return this._enrichTabSummary(updated);
        });
      }

      default:
        throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported browser lifecycle op "${op}".`);
    }
  }

  /**
   * Execute fn against an explicit tab inside its per-tab serial FIFO queue.
   * Reserves maxInFlight atomically, re-validates draining/session/ownership/generation
   * inside the queue and via tabContext.assertValid() / runStep() for long ops & batch steps.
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

    const signal = callContext?.signal ?? null;
    return this.tabRegistry.enqueue(
      tabId,
      signal,
      async (entry) => {
        const assertValid = (reason = "operation") => {
          if (entry.closed) {
            throw new BrowserError(ERROR_CODES.TAB_NOT_FOUND, `Tab "${entry.tabId}" was closed before ${reason}.`, {
              tabId: entry.tabId,
              sessionId: entry.sessionId,
              generation: entry.generation,
            });
          }
          if (entry.degraded) {
            const err = new BrowserError(
              ERROR_CODES.ACTION_OUTCOME_UNKNOWN,
              `Tab "${entry.tabId}" is degraded (${entry.degradedReason || "previous operation had unknown outcome"}); close this tab and open a new one to recover.`,
              {
                tabId: entry.tabId,
                sessionId: entry.sessionId,
                generation: entry.generation,
                retryable: false,
              },
            );
            err.outcomeUnknown = true;
            throw err;
          }
          if (session.closed || session.state !== BROWSER_STATES.READY) {
            throw new BrowserError(
              ERROR_CODES.BROWSER_OFFLINE,
              `Session "${entry.sessionId}" became unavailable before ${reason}.`,
              { tabId: entry.tabId, sessionId: entry.sessionId, generation: entry.generation },
            );
          }
          this._validateOwnership(entry, callContext);
        };

        assertValid("enter");

        const createGuard = (options = {}) =>
          createOperationGuard({
            timeoutMs: options.timeoutMs ?? this.config.limits.actionTimeoutMs,
            signal: options.signal ?? signal,
            assertValid,
            tabId: entry.tabId,
            sessionId: entry.sessionId,
            getGeneration: () => entry.generation,
            now: this.now,
          });

        const tabContext = {
          page: entry.page,
          tabId: entry.tabId,
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          shared: !entry.taskId,
          bindingType: entry.taskId ? "task" : "shared",
          get generation() {
            return entry.generation;
          },
          getGeneration: () => entry.generation,
          bumpGeneration: (reason = "action") => this.tabRegistry.bumpGeneration(entry.tabId, reason),
          onGenerationBump: (listener) => this.tabRegistry.onGenerationBump(entry.tabId, listener),
          syncMetadata: (meta) => {
            if (!entry.closed) this.tabRegistry.syncMetadata(entry.tabId, meta);
          },
          // Unified long-operation / timeout / recheck contract for R2-03.
          limits: { ...this.config.limits },
          markDegraded: (reason) => this.tabRegistry.markDegraded(entry.tabId, reason),
          assertValid,
          createOperationGuard: createGuard,
          withTimeout: (promiseOrFn, options = {}) =>
            withTimeout(promiseOrFn, {
              timeoutMs: options.timeoutMs ?? this.config.limits.actionTimeoutMs,
              signal: options.signal ?? signal,
              tabId: entry.tabId,
              sessionId: entry.sessionId,
              generation: entry.generation,
              ...options,
            }),
          runStep: (op, stepFn, options = {}) => createGuard(options).runStep(op, stepFn, options),
          signal,
          callContext,
        };

        try {
          const result = await fn(tabContext);
          if (!entry.closed && entry.page && typeof entry.page.url === "function") {
            const url = entry.page.url();
            if (typeof url === "string" && url) {
              this.tabRegistry.syncMetadata(entry.tabId, { url });
            }
          }
          if (!entry.closed && !session.closed) {
            this._persistSession(session);
          }
          return result;
        } catch (err) {
          if (err?.outcomeUnknown === true && !entry.closed) {
            this.tabRegistry.markDegraded(
              entry.tabId,
              safeText(err?.message || err?.code || "outcome_unknown", 300),
            );
            this._logAudit("browser_tab_degraded", {
              tabId: entry.tabId,
              sessionId: entry.sessionId,
              code: err?.code ?? null,
              reason: safeText(err?.message || "outcome_unknown", 200),
            });
            if (!session.closed) {
              this._persistSession(session);
            }
          }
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
      },
      {
        maxInFlight: this.config.limits.maxInFlight,
        reservedInFlight: this.launchingCount + this._totalReservedTabs(),
      },
    );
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

    // Wait briefly for any late-finishing launch promises so they self-close before shutdown completes.
    if (this.launchingByKey.size > 0) {
      const pendingLaunches = Array.from(this.launchingByKey.values()).map((p) => p.catch(() => null));
      await withTimeout(() => Promise.all(pendingLaunches), {
        timeoutMs: this.config.limits.closeTimeoutMs,
        message: "waiting for in-flight launches timed out during close",
      }).catch(() => {});
    }

    const errors = [];
    const closedSessions = [];
    for (const session of Array.from(this.sessions.values())) {
      this._persistSession(session, { status: drained ? "closed" : "interrupted" });
      this.tabRegistry.removeBySession(session.sessionId);
      this.reservedTabsBySession.delete(session.sessionId);
      const res = await session.close({ timeoutMs: this.config.limits.closeTimeoutMs });
      if (!res.ok) errors.push(...res.errors);
      closedSessions.push(session.sessionId);
      if (session.profileDir && this.activeProfiles.get(session.profileDir) === session.sessionId) {
        this.activeProfiles.delete(session.profileDir);
      }
      this.sessions.delete(session.sessionId);
    }

    this.draining = false;
    this.state = this.config.enabled
      ? (errors.length > 0 ? BROWSER_STATES.DEGRADED : BROWSER_STATES.IDLE)
      : BROWSER_STATES.DISABLED;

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
