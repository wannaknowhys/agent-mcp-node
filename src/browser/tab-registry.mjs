// Explicit tab registry with per-tab serial FIFO queues and document generation tracking.

import { BrowserError, ERROR_CODES, createOpaqueId, safeText, sanitizeUrl } from "./lifecycle.mjs";

export class TabRegistry {
  constructor({ now = () => Date.now(), onRemove = null } = {}) {
    this.now = now;
    this.onRemove = typeof onRemove === "function" ? onRemove : null;
    this.tabs = new Map();
    this.selectedTabBySession = new Map();
    this.inFlightTotal = 0;
  }

  register({
    tabId,
    sessionId,
    page,
    url = "about:blank",
    title = "",
    taskId = null,
    ownerClientId = null,
    ownerSessionKey = null,
    leaseGeneration = null,
    diagnosticsDispose = null,
  }) {
    const id = tabId || createOpaqueId("tab");
    if (this.tabs.has(id)) {
      throw new BrowserError(ERROR_CODES.SESSION_CONFLICT, `Tab "${id}" already exists.`, {
        tabId: id,
        sessionId,
      });
    }
    const ts = new Date(this.now()).toISOString();
    const entry = {
      tabId: id,
      sessionId,
      page,
      url: sanitizeUrl(url),
      title: safeText(title, 200),
      generation: 1,
      generationListeners: new Set(),
      taskId: taskId || null,
      ownerClientId: ownerClientId || null,
      ownerSessionKey: ownerSessionKey || null,
      leaseGeneration: leaseGeneration ?? null,
      diagnosticsDispose: typeof diagnosticsDispose === "function" ? diagnosticsDispose : null,
      createdAt: ts,
      updatedAt: ts,
      closed: false,
      degraded: false,
      degradedReason: null,
      chain: Promise.resolve(),
      pendingCount: 0,
    };
    this.tabs.set(id, entry);
    if (!this.selectedTabBySession.has(sessionId)) {
      this.selectedTabBySession.set(sessionId, id);
    }
    return entry;
  }

  get(tabId) {
    if (!tabId) return null;
    const entry = this.tabs.get(tabId);
    if (!entry || entry.closed) return null;
    return entry;
  }

  findByPage(page) {
    if (!page) return null;
    for (const entry of this.tabs.values()) {
      if (!entry.closed && entry.page === page) return entry;
    }
    return null;
  }

  require(tabId) {
    if (!tabId || typeof tabId !== "string") {
      throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "Explicit tabId is required.");
    }
    const entry = this.tabs.get(tabId);
    if (!entry || entry.closed) {
      throw new BrowserError(ERROR_CODES.TAB_NOT_FOUND, `Tab "${tabId}" was not found or is already closed.`, {
        tabId,
      });
    }
    return entry;
  }

  countForSession(sessionId) {
    let count = 0;
    for (const entry of this.tabs.values()) {
      if (!entry.closed && entry.sessionId === sessionId) count += 1;
    }
    return count;
  }

  countAll() {
    let count = 0;
    for (const entry of this.tabs.values()) {
      if (!entry.closed) count += 1;
    }
    return count;
  }

  list({ sessionId } = {}) {
    const out = [];
    for (const entry of this.tabs.values()) {
      if (entry.closed) continue;
      if (sessionId && entry.sessionId !== sessionId) continue;
      out.push(this.summarize(entry));
    }
    return out;
  }

  summarize(entry) {
    const selected = this.selectedTabBySession.get(entry.sessionId) === entry.tabId;
    return {
      tabId: entry.tabId,
      sessionId: entry.sessionId,
      url: entry.url,
      title: entry.title,
      generation: entry.generation,
      selected,
      shared: !entry.taskId,
      bindingType: entry.taskId ? "task" : "shared",
      taskId: entry.taskId,
      ownerClientId: entry.ownerClientId,
      leaseGeneration: entry.leaseGeneration,
      pending: entry.pendingCount,
      degraded: Boolean(entry.degraded),
      degradedReason: entry.degradedReason ?? null,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  markDegraded(tabId, reason = "unknown_outcome") {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.closed) return null;
    entry.degraded = true;
    entry.degradedReason = safeText(reason, 300);
    entry.updatedAt = new Date(this.now()).toISOString();
    return entry;
  }

  select(tabId) {
    const entry = this.require(tabId);
    this.selectedTabBySession.set(entry.sessionId, entry.tabId);
    entry.updatedAt = new Date(this.now()).toISOString();
    return entry;
  }

  syncMetadata(tabId, { url, title } = {}) {
    const entry = this.get(tabId);
    if (!entry) return;
    if (typeof url === "string") entry.url = sanitizeUrl(url);
    if (typeof title === "string") entry.title = safeText(title, 200);
    entry.updatedAt = new Date(this.now()).toISOString();
  }

  getGeneration(tabId) {
    return this.require(tabId).generation;
  }

  bumpGeneration(tabId, reason = "change") {
    const entry = this.require(tabId);
    entry.generation += 1;
    entry.updatedAt = new Date(this.now()).toISOString();
    for (const listener of entry.generationListeners) {
      try {
        listener({ tabId: entry.tabId, sessionId: entry.sessionId, generation: entry.generation, reason });
      } catch {
        // listener errors must not break tab generation tracking
      }
    }
    return entry.generation;
  }

  onGenerationBump(tabId, listener) {
    const entry = this.require(tabId);
    if (typeof listener !== "function") return () => {};
    entry.generationListeners.add(listener);
    return () => {
      entry.generationListeners.delete(listener);
    };
  }

  handoff(tabId, { taskId, ownerClientId, ownerSessionKey, leaseGeneration } = {}) {
    const entry = this.require(tabId);
    if (taskId !== undefined) entry.taskId = taskId || null;
    if (ownerClientId !== undefined) entry.ownerClientId = ownerClientId || null;
    if (ownerSessionKey !== undefined) entry.ownerSessionKey = ownerSessionKey || null;
    if (leaseGeneration !== undefined) entry.leaseGeneration = leaseGeneration ?? null;
    entry.updatedAt = new Date(this.now()).toISOString();
    return this.summarize(entry);
  }

  /**
   * Run fn strictly serially per tabId while allowing distinct tabIds to execute in parallel.
   * When maxInFlight is supplied, checks and reserves the global slot synchronously before enqueueing.
   */
  enqueue(tabId, signal, fn, { maxInFlight, reservedInFlight = 0 } = {}) {
    const entry = this.require(tabId);
    if (signal?.aborted) {
      return Promise.reject(
        new BrowserError(ERROR_CODES.TIMEOUT, `Operation aborted before entering tab "${tabId}" queue.`, {
          tabId,
          sessionId: entry.sessionId,
          generation: entry.generation,
          retryable: false,
        }),
      );
    }

    if (Number.isFinite(maxInFlight) && maxInFlight > 0 && this.inFlightTotal + reservedInFlight >= maxInFlight) {
      return Promise.reject(
        new BrowserError(
          ERROR_CODES.RESOURCE_LIMIT,
          `Global in-flight limit reached (maxInFlight=${maxInFlight}).`,
          { tabId, sessionId: entry.sessionId, generation: entry.generation, retryable: true },
        ),
      );
    }

    entry.pendingCount += 1;
    this.inFlightTotal += 1;

    const run = async () => {
      if (entry.closed) {
        throw new BrowserError(ERROR_CODES.TAB_NOT_FOUND, `Tab "${tabId}" was closed while queued.`, {
          tabId,
          sessionId: entry.sessionId,
          generation: entry.generation,
        });
      }
      if (signal?.aborted) {
        throw new BrowserError(ERROR_CODES.TIMEOUT, `Operation aborted while waiting for tab "${tabId}".`, {
          tabId,
          sessionId: entry.sessionId,
          generation: entry.generation,
          retryable: false,
        });
      }
      return fn(entry);
    };

    const taskPromise = entry.chain.then(run, run);
    entry.chain = taskPromise.then(
      () => undefined,
      () => undefined,
    );

    return taskPromise.finally(() => {
      entry.pendingCount = Math.max(0, entry.pendingCount - 1);
      this.inFlightTotal = Math.max(0, this.inFlightTotal - 1);
    });
  }

  remove(tabId) {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    entry.closed = true;
    entry.generationListeners.clear();
    if (entry.diagnosticsDispose) {
      try {
        entry.diagnosticsDispose();
      } catch {
        // swallow dispose error during cleanup
      }
      entry.diagnosticsDispose = null;
    }
    this.tabs.delete(tabId);
    if (this.onRemove) {
      try {
        this.onRemove(entry);
      } catch {
        // cleanup hooks must not break tab removal
      }
    }
    if (this.selectedTabBySession.get(entry.sessionId) === tabId) {
      const next = this.list({ sessionId: entry.sessionId })[0];
      if (next) {
        this.selectedTabBySession.set(entry.sessionId, next.tabId);
      } else {
        this.selectedTabBySession.delete(entry.sessionId);
      }
    }
    return entry;
  }

  removeBySession(sessionId) {
    const removed = [];
    for (const [id, entry] of Array.from(this.tabs.entries())) {
      if (entry.sessionId === sessionId) {
        removed.push(this.remove(id));
      }
    }
    return removed;
  }
}
