// Owned Playwright browser/context session wrapper. Never touches external user browsers.

import { BROWSER_STATES, DEFAULT_BROWSER_LIMITS, createOpaqueId, withTimeout } from "./lifecycle.mjs";

export class BrowserSession {
  constructor({
    sessionId = createOpaqueId("sess"),
    mode,
    profile,
    profileDir = null,
    channel = undefined,
    headless = false,
    compatKey,
    browser = null,
    context,
    ownership = "owned",
    endpointId = null,
    endpointUrl = null,
    disconnectFn = null,
    now = () => Date.now(),
  }) {
    this.sessionId = sessionId;
    this.mode = mode;
    this.profile = profile;
    this.profileDir = profileDir;
    this.channel = channel;
    this.headless = Boolean(headless);
    this.compatKey = compatKey;
    this.ownedBrowser = browser;
    this.ownedContext = context;
    this.ownership = ownership === "cdp" ? "cdp" : "owned";
    this.endpointId = endpointId || null;
    this.endpointUrl = endpointUrl || null;
    this.disconnectFn = typeof disconnectFn === "function" ? disconnectFn : null;
    this.externalTabIds = new Set();
    this.state = BROWSER_STATES.READY;
    this.createdAt = new Date(now()).toISOString();
    this.updatedAt = this.createdAt;
    this.lastCrashAt = null;
    this.lastError = null;
    this.closed = false;
    this.now = now;
  }

  get isExternal() {
    return this.ownership === "cdp";
  }

  markExternalTab(tabId) {
    if (tabId) this.externalTabIds.add(tabId);
  }

  isExternalTab(tabId) {
    return Boolean(tabId) && this.externalTabIds.has(tabId);
  }

  removeTabOwnership(tabId) {
    if (tabId) this.externalTabIds.delete(tabId);
  }

  isCompatible({ compatKey }) {
    return !this.closed && this.state === BROWSER_STATES.READY && this.compatKey === compatKey;
  }

  markDegraded(errorMessage) {
    this.state = BROWSER_STATES.DEGRADED;
    this.lastCrashAt = new Date(this.now()).toISOString();
    this.lastError = errorMessage || "Browser disconnected unexpectedly.";
    this.updatedAt = this.lastCrashAt;
  }

  getPages() {
    if (this.ownedContext && typeof this.ownedContext.pages === "function") {
      try {
        const pages = this.ownedContext.pages();
        return Array.isArray(pages) ? pages : [];
      } catch {
        return [];
      }
    }
    return [];
  }

  async openPage() {
    const page = await this.ownedContext.newPage();
    this.updatedAt = new Date(this.now()).toISOString();
    return page;
  }

  async close({ timeoutMs = DEFAULT_BROWSER_LIMITS.closeTimeoutMs } = {}) {
    if (this.closed) return { ok: true, alreadyClosed: true, errors: [] };
    this.closed = true;
    this.state = BROWSER_STATES.CLOSING;
    const errors = [];
    const boundMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BROWSER_LIMITS.closeTimeoutMs;

    // For externally attached CDP browsers, ONLY disconnect the CDP transport.
    // Never call context.close() or browser.close() directly on external browsers
    // or close pre-existing user tabs.
    if (this.isExternal) {
      if (this.disconnectFn) {
        try {
          const res = await withTimeout(() => this.disconnectFn({ timeoutMs: boundMs }), {
            timeoutMs: boundMs,
            message: `cdp.disconnect timed out after ${boundMs}ms`,
            sessionId: this.sessionId,
          });
          if (res && Array.isArray(res.errors) && res.errors.length > 0) {
            errors.push(...res.errors);
          }
        } catch (err) {
          errors.push(`cdp.disconnect: ${err?.message || String(err)}`);
        }
      }
      this.updatedAt = new Date(this.now()).toISOString();
      return { ok: errors.length === 0, disconnected: true, external: true, errors };
    }

    if (this.ownedContext && typeof this.ownedContext.close === "function") {
      try {
        await withTimeout(() => this.ownedContext.close(), {
          timeoutMs: boundMs,
          message: `context.close timed out after ${boundMs}ms`,
          sessionId: this.sessionId,
        });
      } catch (err) {
        errors.push(`context.close: ${err?.message || String(err)}`);
      }
    }

    if (this.ownedBrowser && typeof this.ownedBrowser.close === "function") {
      try {
        await withTimeout(() => this.ownedBrowser.close(), {
          timeoutMs: boundMs,
          message: `browser.close timed out after ${boundMs}ms`,
          sessionId: this.sessionId,
        });
      } catch (err) {
        errors.push(`browser.close: ${err?.message || String(err)}`);
      }
    }

    this.updatedAt = new Date(this.now()).toISOString();
    return { ok: errors.length === 0, errors };
  }

  summarize(tabCount = 0) {
    return {
      sessionId: this.sessionId,
      mode: this.mode,
      ownership: this.ownership,
      external: this.isExternal,
      profile: this.profile,
      channel: this.channel ?? "chromium",
      headless: this.headless,
      state: this.state,
      tabCount,
      ...(this.isExternal
        ? {
            endpointId: this.endpointId,
            endpointUrl: this.endpointUrl,
            externalTabCount: this.externalTabIds.size,
          }
        : {}),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      lastCrashAt: this.lastCrashAt,
      lastError: this.lastError,
    };
  }
}
