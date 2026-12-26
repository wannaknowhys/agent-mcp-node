// Element reference registry for semantic browser snapshots (PW-02).
//
// A ref (e.g. "e3") is only meaningful together with the tab and document
// generation it was issued in. The registry binds each ref to that tab /
// generation plus the locator basis used to re-resolve it, so a later action
// never has to guess which element was meant: navigation, a generation bump,
// a changed match count or a descriptor mismatch all surface as STALE_REF /
// AMBIGUOUS_TARGET instead of silently acting on the wrong element.
//
// The Browser Manager (PW-01) owns tab metadata and the document generation;
// it passes { page, tabId, sessionId, generation, getGeneration,
// bumpGeneration } as tabContext. This module only consumes that contract.

export class BrowserActionError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "BrowserActionError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.candidates) this.candidates = options.candidates;
    if (options.outcomeUnknown) this.outcomeUnknown = true;
    if (options.cause) this.cause = options.cause;
    if (options.details) this.details = options.details;
  }

  toJSON() {
    const out = { code: this.code, message: this.message, retryable: this.retryable };
    if (this.candidates) out.candidates = this.candidates;
    if (this.outcomeUnknown) out.outcomeUnknown = true;
    if (this.details) out.details = this.details;
    return out;
  }
}

export function invalidArgument(message, details) {
  return new BrowserActionError("INVALID_ARGUMENT", message, { details });
}

const MAX_REFS_PER_TAB = 2000;
const MAX_REF_TOMBSTONES = 512;

export class RefRegistry {
  constructor() {
    // tabId -> { generation, localGeneration, counter, refs: Map<ref, record> }
    this.tabs = new Map();
    // Bounded tombstone map preserves counter & generation semantics across tab disposal.
    this.tombstones = new Map();
  }

  #tab(tabId) {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      const tomb = this.tombstones.get(tabId);
      tab = {
        generation: tomb ? tomb.generation : null,
        localGeneration: tomb ? tomb.localGeneration : 0,
        counter: tomb ? tomb.counter : 0,
        refs: new Map(),
      };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  /**
   * Effective document generation for a tab: the manager's generation when
   * available, never below any locally observed bump (navigation performed
   * through dispatchPageAction bumps locally even if the manager callback is
   * absent, so refs from before the navigation cannot be reused).
   */
  generation(tabContext) {
    const tab = this.#tab(tabContext?.tabId ?? "default");
    let managerGeneration = null;
    if (typeof tabContext?.getGeneration === "function") {
      const value = tabContext.getGeneration();
      if (Number.isFinite(value)) managerGeneration = value;
    } else if (Number.isFinite(tabContext?.generation)) {
      managerGeneration = tabContext.generation;
    }
    if (managerGeneration !== null) {
      if (tab.generation !== null && managerGeneration !== tab.generation) {
        // Document changed outside our control (manager bump): old refs die.
        tab.refs.clear();
      }
      tab.generation = managerGeneration;
    }
    return Math.max(tab.generation ?? 0, tab.localGeneration);
  }

  /** Invalidate every ref for the tab and advance the local generation. */
  invalidate(tabContext, reason = "navigation") {
    const tab = this.#tab(tabContext?.tabId ?? "default");
    tab.refs.clear();
    tab.localGeneration = this.generation(tabContext) + 1;
    let managerGeneration = null;
    if (typeof tabContext?.bumpGeneration === "function") {
      const value = tabContext.bumpGeneration(reason);
      if (Number.isFinite(value)) managerGeneration = value;
    }
    if (managerGeneration !== null) {
      tab.generation = managerGeneration;
      tab.localGeneration = Math.max(tab.localGeneration, managerGeneration);
    }
    return this.generation(tabContext);
  }

  /**
   * Register a ref for a snapshot/find node.
   * record: { selector, scopeSelector?, frameSelector?, role?, name?,
   *           occurrence?, matchCount?, descriptor? }
   * occurrence/matchCount pin identity among same-basis matches: if the
   * match count changes before the action, identity is unprovable -> stale.
   */
  register(tabContext, record) {
    const tabId = tabContext?.tabId ?? "default";
    const tab = this.#tab(tabId);
    const generation = this.generation(tabContext);
    if (tab.refs.size >= MAX_REFS_PER_TAB) {
      throw new BrowserActionError(
        "RESOURCE_LIMIT",
        `Too many live element refs for tab ${tabId}; take a fresh snapshot`,
      );
    }
    tab.counter += 1;
    const ref = `e${tab.counter}`;
    const stored = {
      ref,
      tabId,
      generation,
      selector: record.selector,
      scopeSelector: record.scopeSelector ?? null,
      frameSelector: record.frameSelector ?? null,
      role: record.role ?? null,
      name: record.name ?? null,
      occurrence: record.occurrence ?? 0,
      matchCount: record.matchCount ?? null,
      descriptor: record.descriptor ?? null,
    };
    tab.refs.set(ref, stored);
    return stored;
  }

  /**
   * Look up a ref supplied by a caller. Accepts "e3" or
   * { ref: "e3", generation?, tabId? }. Throws STALE_REF when the ref is
   * unknown, belongs to another tab, or was issued in another generation.
   */
  lookup(tabContext, refInput) {
    const tabId = tabContext?.tabId ?? "default";
    let ref = refInput;
    let claimedGeneration = null;
    let claimedTabId = null;
    if (refInput && typeof refInput === "object") {
      ref = refInput.ref;
      if (Number.isFinite(refInput.generation)) claimedGeneration = refInput.generation;
      if (typeof refInput.tabId === "string") claimedTabId = refInput.tabId;
    }
    if (typeof ref !== "string" || !/^e\d+$/.test(ref)) {
      throw invalidArgument(`Invalid element ref: ${JSON.stringify(refInput)}`);
    }
    if (claimedTabId !== null && claimedTabId !== tabId) {
      throw new BrowserActionError(
        "STALE_REF",
        `Ref ${ref} belongs to tab ${claimedTabId}, not ${tabId}; take a fresh snapshot`,
      );
    }
    const generation = this.generation(tabContext);
    if (claimedGeneration !== null && claimedGeneration !== generation) {
      throw new BrowserActionError(
        "STALE_REF",
        `Ref ${ref} is from document generation ${claimedGeneration}, current is ${generation}; take a fresh snapshot`,
      );
    }
    const tab = this.#tab(tabId);
    const record = tab.refs.get(ref);
    if (!record) {
      throw new BrowserActionError(
        "STALE_REF",
        `Ref ${ref} is unknown for tab ${tabId} (never issued, or invalidated by navigation); take a fresh snapshot`,
      );
    }
    if (record.generation !== generation) {
      tab.refs.delete(ref);
      throw new BrowserActionError(
        "STALE_REF",
        `Ref ${ref} is from document generation ${record.generation}, current is ${generation}; take a fresh snapshot`,
      );
    }
    return record;
  }

  clear(tabContext) {
    const tab = this.#tab(tabContext?.tabId ?? "default");
    // Preserve generation, localGeneration, and counter so old ref IDs are never reissued or accepted.
    tab.refs.clear();
  }

  /**
   * Release memory for a closed tab while keeping a bounded tombstone of its
   * last generation and ref counter so stale refs from that tab can never be misrecognized.
   */
  dispose(tabContextOrId) {
    const tabId = typeof tabContextOrId === "string"
      ? tabContextOrId
      : (tabContextOrId?.tabId ?? "default");
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.refs.clear();
    this.tabs.delete(tabId);
    const nextLocal = Math.max(tab.localGeneration, (tab.generation ?? 0)) + 1;
    this.tombstones.delete(tabId);
    this.tombstones.set(tabId, {
      generation: tab.generation,
      localGeneration: nextLocal,
      counter: tab.counter,
    });
    while (this.tombstones.size > MAX_REF_TOMBSTONES) {
      const oldestKey = this.tombstones.keys().next().value;
      if (oldestKey === undefined) break;
      this.tombstones.delete(oldestKey);
    }
  }

  size(tabContext) {
    return this.#tab(tabContext?.tabId ?? "default").refs.size;
  }
}

// Process-wide default registry, keyed by tabId. tabContext may inject its
// own registry (refRegistry / registry) for isolation in tests or if the
// manager prefers to own the lifetime.
export const defaultRefRegistry = new RefRegistry();

export function registryFor(tabContext) {
  const injected = tabContext?.refRegistry ?? tabContext?.registry;
  if (injected && typeof injected.register === "function" && typeof injected.lookup === "function") {
    return injected;
  }
  return defaultRefRegistry;
}
