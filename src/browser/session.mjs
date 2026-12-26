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
    this.state = BROWSER_STATES.READY;
    this.createdAt = new Date(now()).toISOString();
    this.updatedAt = this.createdAt;
    this.lastCrashAt = null;
    this.lastError = null;
    this.closed = false;
    this.now = now;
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
      profile: this.profile,
      channel: this.channel ?? "chromium",
      headless: this.headless,
      state: this.state,
      tabCount,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      lastCrashAt: this.lastCrashAt,
      lastError: this.lastError,
    };
  }
}
