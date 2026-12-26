// Semantic locator construction and unique-target resolution (PW-02).
//
// Selector priority (design §4): role+name, label, placeholder, text,
// testId, then CSS. Playwright locators pierce open Shadow DOM; closed
// shadow roots and native dialogs are not reachable this way and surface as
// TARGET_NOT_FOUND (use screenshot/UIA fallback). Iframes are addressed with
// an explicit frame selector: { frame: "iframe#pay", role: "button", ... }
// or params.frame alongside params.selector / params.ref.

import { BrowserActionError, invalidArgument, registryFor } from "./refs.mjs";
import { redactText, redactUrl } from "./diagnostic.mjs";
import { withTimeout } from "./lifecycle.mjs";

export const SELECTOR_KINDS = Object.freeze([
  "role",
  "label",
  "placeholder",
  "text",
  "testId",
  "css",
]);

const MAX_CANDIDATES = 10;
const POLL_MS = 50;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalize a caller selector into a single-kind descriptor:
 *   "button.primary"                  -> { css: "button.primary" }
 *   { role: "button", name: "Save" }  -> as-is (exact?: boolean)
 *   { label | placeholder | text | testId | css: "..." }
 * A frame selector may ride along as { frame: <css|string>, ...target }.
 * Throws INVALID_ARGUMENT for empty/ambiguous selector objects: exactly one
 * kind must be present so resolution never guesses.
 */
export function normalizeSelector(selector) {
  if (typeof selector === "string") {
    const css = selector.trim();
    if (!css) throw invalidArgument("Selector string must not be empty");
    return { css };
  }
  if (!isPlainObject(selector)) {
    throw invalidArgument("Selector must be a CSS string or an object such as {role, name} / {label} / {css}");
  }
  const kinds = [];
  if (typeof selector.role === "string" && selector.role.trim()) kinds.push("role");
  for (const kind of ["label", "placeholder", "text", "testId", "css"]) {
    const value = kind === "testId" ? selector.testId ?? selector.testid : selector[kind];
    if (typeof value === "string" && value.trim()) kinds.push(kind);
  }
  if (kinds.length === 0) {
    throw invalidArgument(
      "Selector needs one of role, label, placeholder, text, testId or css",
    );
  }
  if (kinds.length > 1) {
    throw invalidArgument(
      `Selector must use exactly one kind, got ${kinds.join(", ")}; pick the most semantic one`,
    );
  }
  const kind = kinds[0];
  const out = {};
  if (kind === "role") {
    out.role = selector.role.trim();
    if (selector.name !== undefined) {
      if (typeof selector.name !== "string") throw invalidArgument("Selector name must be a string");
      out.name = selector.name;
    }
  } else if (kind === "testId") {
    out.testId = (selector.testId ?? selector.testid).trim();
  } else {
    out[kind] = selector[kind].trim();
  }
  if (selector.exact !== undefined) {
    if (typeof selector.exact !== "boolean") throw invalidArgument("Selector exact must be a boolean");
    out.exact = selector.exact;
  }
  if (selector.frame !== undefined) out.frame = normalizeFrame(selector.frame);
  return out;
}

export function normalizeFrame(frame) {
  if (typeof frame === "string" && frame.trim()) return frame.trim();
  if (isPlainObject(frame) && typeof frame.css === "string" && frame.css.trim()) {
    return frame.css.trim();
  }
  throw invalidArgument("Frame selector must be a CSS string for the iframe element");
}

/** Human-readable one-line description of a normalized selector. */
export function describeSelector(selector) {
  if (!selector) return "(none)";
  if (selector.role) {
    return selector.name !== undefined
      ? `role=${selector.role} name=${JSON.stringify(selector.name)}`
      : `role=${selector.role}`;
  }
  for (const kind of ["label", "placeholder", "text", "testId", "css"]) {
    if (selector[kind]) return `${kind}=${JSON.stringify(selector[kind])}`;
  }
  return JSON.stringify(selector);
}

/**
 * Build a Playwright Locator for a normalized selector against a scope
 * (Page, Frame, FrameLocator or Locator — all expose the same getBy* /
 * locator surface). The frame part, if any, is handled by the caller.
 */
export function buildLocator(scope, selector) {
  if (!scope) throw invalidArgument("No page/scope available to resolve a locator against");
  const exact = selector.exact ? { exact: true } : undefined;
  if (selector.role) {
    const options = {};
    if (selector.name !== undefined) options.name = selector.name;
    if (selector.exact) options.exact = true;
    if (typeof scope.getByRole !== "function") {
      throw new BrowserActionError("UNSUPPORTED", "Scope does not support getByRole");
    }
    return scope.getByRole(selector.role, options);
  }
  if (selector.label) return scope.getByLabel(selector.label, exact);
  if (selector.placeholder) return scope.getByPlaceholder(selector.placeholder, exact);
  if (selector.text) return scope.getByText(selector.text, exact);
  if (selector.testId) return scope.getByTestId(selector.testId);
  if (selector.css) return scope.locator(selector.css);
  throw invalidArgument(`Cannot build locator for selector ${describeSelector(selector)}`);
}

/** Resolve the scope chain page -> frame -> scope selector. */
export async function resolveScope(tabContext, { frameSelector = null, scopeSelector = null, timeoutMs } = {}) {
  const page = tabContext?.page;
  if (!page) {
    throw new BrowserActionError("BROWSER_OFFLINE", "tabContext.page is required");
  }
  let scope = page;
  if (frameSelector) {
    if (typeof page.frameLocator !== "function") {
      throw new BrowserActionError("UNSUPPORTED", "Page does not support frameLocator");
    }
    scope = page.frameLocator(frameSelector);
  }
  if (scopeSelector) {
    const normalized = normalizeSelector(scopeSelector);
    const scopeLocator = buildLocator(scope, normalized);
    const unique = await requireUnique(scopeLocator, {
      description: `scope ${describeSelector(normalized)}`,
      timeoutMs,
      notFoundCode: "TARGET_NOT_FOUND",
    });
    scope = unique.locator;
  }
  return scope;
}

/**
 * In-page element descriptor. Self-contained: Playwright serializes this
 * function, so it must not close over module state. Never returns a password
 * value.
 */
export function describeElementInPage(el) {
  const tag = (el.tagName || "").toLowerCase();
  const type = (el.getAttribute && el.getAttribute("type")) || el.type || null;
  const implicit = {
    a: "link", button: "button", select: "combobox", textarea: "textbox",
    h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
    nav: "navigation", main: "main", header: "banner", footer: "contentinfo",
    form: "form", img: "img", ul: "list", ol: "list", li: "listitem",
    table: "table", iframe: "iframe", summary: "button",
  };
  let role = (el.getAttribute && el.getAttribute("role")) || implicit[tag] || null;
  if (tag === "input") {
    const t = (type || "text").toLowerCase();
    role = t === "checkbox" ? "checkbox" : t === "radio" ? "radio"
      : ["button", "submit", "reset"].includes(t) ? "button"
      : t === "range" ? "slider" : t === "hidden" ? null : "textbox";
  }
  const clean = (s) => (s || "").replace(/\s+/g, " ").trim().slice(0, 200);
  let name = clean(el.getAttribute && el.getAttribute("aria-label"));
  if (!name) {
    const labelledBy = el.getAttribute && el.getAttribute("aria-labelledby");
    if (labelledBy && typeof document !== "undefined" && document.getElementById) {
      name = clean(labelledBy.split(/\s+/).map((id) => {
        const target = document.getElementById(id);
        return target ? target.textContent : "";
      }).join(" "));
    }
  }
  if (!name && el.labels && el.labels.length) name = clean(el.labels[0].textContent);
  if (!name) name = clean(el.getAttribute && el.getAttribute("placeholder"));
  if (!name && tag === "img") name = clean(el.getAttribute && el.getAttribute("alt"));
  if (!name && tag === "input" && ["button", "submit", "reset"].includes((type || "").toLowerCase())) {
    name = clean(el.value);
  }
  if (!name) name = clean(el.textContent);
  if (!name) name = clean(el.getAttribute && el.getAttribute("title"));
  const isPassword = tag === "input" && (type || "").toLowerCase() === "password";
  const out = {
    tag, role, name: name || null, type: type || null,
    disabled: Boolean(el.disabled), checked: typeof el.checked === "boolean" ? el.checked : null,
    password: isPassword,
  };
  if (!isPassword && (tag === "input" || tag === "textarea" || tag === "select")) {
    out.value = typeof el.value === "string" ? el.value.slice(0, 200) : null;
  }
  if (tag === "a" && el.getAttribute) out.href = el.getAttribute("href");
  return out;
}

async function describeCandidates(locator, count, { timeoutMs = 2000, signal = null } = {}) {
  const candidates = [];
  const limit = Math.min(count, MAX_CANDIDATES);
  const deadline = Date.now() + Math.max(1, Math.min(timeoutMs, 5000));
  for (let i = 0; i < limit; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal?.aborted) break;
    let descriptor = null;
    try {
      const nth = typeof locator.nth === "function" ? locator.nth(i) : locator;
      if (typeof nth.evaluate === "function") {
        descriptor = await withTimeout(() => nth.evaluate(describeElementInPage), {
          timeoutMs: remaining,
          signal,
          message: "describing candidate timed out",
        });
      }
    } catch {
      descriptor = null;
    }
    if (descriptor && typeof descriptor === "object") {
      descriptor = { ...descriptor };
      if (typeof descriptor.href === "string") descriptor.href = redactUrl(descriptor.href);
      if (typeof descriptor.value === "string") descriptor.value = redactText(descriptor.value, 200);
      if (typeof descriptor.name === "string") descriptor.name = redactText(descriptor.name, 200);
    }
    candidates.push({ index: i, ...(descriptor ?? {}) });
  }
  return candidates;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait (bounded) for a locator to match exactly one element.
 * - 0 matches until timeout -> notFoundCode (STALE_REF for refs,
 *   TARGET_NOT_FOUND otherwise). Polling gives dynamically rendered
 *   elements a chance to appear without fixed sleeps in caller code.
 * - >1 matches -> AMBIGUOUS_TARGET immediately, with candidate descriptors.
 *   Never picks the first match.
 * An explicit nth (caller-chosen index) is honoured and verified in range.
 */
export async function requireUnique(locator, options = {}) {
  const {
    description = "target",
    timeoutMs = 5000,
    notFoundCode = "TARGET_NOT_FOUND",
    nth = null,
    expectedCount = null,
    signal = null,
  } = options;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  for (;;) {
    if (signal?.aborted) {
      throw new BrowserActionError("ABORTED", `Aborted while resolving ${description}`);
    }
    const remaining = Math.max(1, deadline - Date.now());
    let count;
    try {
      count = await withTimeout(() => locator.count(), {
        timeoutMs: remaining,
        signal,
        message: `Timed out counting ${description}`,
      });
    } catch (error) {
      throw mapPlaywrightError(error, `resolving ${description}`);
    }
    if (expectedCount !== null && count !== 0 && count !== expectedCount) {
      const candidates = await describeCandidates(locator, count, { timeoutMs: Math.max(1, deadline - Date.now()), signal });
      throw new BrowserActionError(
        "STALE_REF",
        `${description}: match count changed from ${expectedCount} to ${count} since the snapshot; identity is unprovable, take a fresh snapshot`,
        { candidates },
      );
    }
    if (count === 1) return { locator, count };
    if (count > 1) {
      if (nth !== null && nth !== undefined) {
        if (!Number.isInteger(nth) || nth < 0 || nth >= count) {
          throw invalidArgument(`nth=${nth} is out of range for ${count} matches of ${description}`);
        }
        return { locator: locator.nth(nth), count };
      }
      const candidates = await describeCandidates(locator, count, { timeoutMs: Math.max(1, deadline - Date.now()), signal });
      throw new BrowserActionError(
        "AMBIGUOUS_TARGET",
        `${description} matched ${count} elements; refine the selector or use a snapshot ref / explicit nth. Refusing to guess.`,
        { candidates },
      );
    }
    // count === 0
    if (Date.now() >= deadline) {
      throw new BrowserActionError(
        notFoundCode,
        notFoundCode === "STALE_REF"
          ? `${description} no longer exists in the document; take a fresh snapshot`
          : `${description} matched no elements within ${timeoutMs}ms (closed Shadow DOM and native dialogs are not reachable by locator)`,
        { retryable: notFoundCode !== "STALE_REF" },
      );
    }
    await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/** Map Playwright errors onto the shared error codes (design §3). */
export function mapPlaywrightError(error, context, { write = false } = {}) {
  if (error instanceof BrowserActionError) return error;
  const message = error?.message ? String(error.message) : String(error);
  const name = error?.name ?? "";
  if (error?.code === "TIMEOUT" || name === "TimeoutError" || /timeout .*exceeded|timed out/i.test(message)) {
    return new BrowserActionError(
      "TIMEOUT",
      `Timed out ${context}: ${firstLine(message)}. The outcome is unknown; do not automatically replay this action.`,
      { retryable: false, outcomeUnknown: Boolean(error?.outcomeUnknown || write), cause: error },
    );
  }
  if (/target (page|closed)|browser has been closed|context.*closed|page.*closed/i.test(message)) {
    return new BrowserActionError("BROWSER_OFFLINE", `Browser/page closed ${context}: ${firstLine(message)}`, {
      outcomeUnknown: write, cause: error,
    });
  }
  if (/strict mode violation/i.test(message)) {
    return new BrowserActionError("AMBIGUOUS_TARGET", `Ambiguous target ${context}: ${firstLine(message)}`, {
      cause: error,
    });
  }
  return new BrowserActionError("ACTION_FAILED", `Failed ${context}: ${firstLine(message)}`, {
    outcomeUnknown: write, cause: error,
  });
}

function firstLine(text) {
  return String(text).split("\n")[0].slice(0, 500);
}

function resolveTimeoutMs(params, tabContext) {
  const value = params?.resolveTimeoutMs ?? params?.timeoutMs;
  if (value === undefined) {
    const cfg = tabContext?.limits?.actionTimeoutMs;
    return Number.isFinite(cfg) && cfg > 0 ? Math.min(cfg, 5000) : 5000;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1 || value > 120000) {
    throw invalidArgument("timeoutMs must be a number between 1 and 120000 (0/infinite waits are rejected)");
  }
  return Math.min(Math.floor(value), 30000);
}

/**
 * Resolve params.ref / params.selector to exactly one Locator, or throw a
 * coded BrowserActionError. This is the §3.1 contract export reused by the
 * artifacts module (PW-03) via dependency injection.
 *
 * params: { ref?, selector?, frame?, scope?, nth?, timeoutMs?,
 *           resolveTimeoutMs?, generation?, tabId? }
 * A bare selector object ({role, name} etc.) is also accepted as params.
 */
export async function resolveTarget(params, tabContext) {
  const detailed = await resolveTargetDetailed(params, tabContext);
  return detailed.locator;
}

export async function resolveTargetDetailed(params, tabContext) {
  if (!isPlainObject(params)) throw invalidArgument("Target params must be an object");
  if (params.tabId !== undefined && tabContext?.tabId !== undefined && params.tabId !== tabContext.tabId) {
    throw invalidArgument(
      `tabId ${params.tabId} does not match the tab being operated on (${tabContext.tabId}); refusing to guess a tab`,
    );
  }
  const timeoutMs = resolveTimeoutMs(params, tabContext);
  const signal = tabContext?.signal ?? null;

  const hasRef = params.ref !== undefined && params.ref !== null;
  const selectorInput = params.selector ?? (hasRef ? null : params);
  const hasSelector = selectorInput !== null && selectorInput !== undefined
    && !(isPlainObject(selectorInput) && Object.keys(selectorInput).length === 0)
    && (typeof selectorInput === "string"
      || SELECTOR_KINDS.some((kind) => selectorInput[kind] !== undefined)
      || selectorInput.testid !== undefined);
  if (hasRef && params.selector !== undefined) {
    throw invalidArgument("Provide either ref or selector, not both");
  }
  if (!hasRef && !hasSelector) {
    throw invalidArgument("Target requires a ref or a selector ({role,name} / {label} / {placeholder} / {text} / {testId} / {css})");
  }

  if (hasRef) {
    const registry = registryFor(tabContext);
    const record = registry.lookup(tabContext, {
      ref: typeof params.ref === "object" ? params.ref.ref : params.ref,
      generation: params.generation ?? (typeof params.ref === "object" ? params.ref.generation : undefined),
      tabId: params.tabId ?? (typeof params.ref === "object" ? params.ref.tabId : undefined),
    });
    const scope = await resolveScope(tabContext, {
      frameSelector: params.frame ? normalizeFrame(params.frame) : record.frameSelector,
      scopeSelector: params.scope ?? record.scopeSelector,
      timeoutMs,
    });
    const locator = buildLocator(scope, record.selector);
    // Identity pinning: same match count as at snapshot time, then the
    // recorded occurrence; descriptor re-checked below. A re-render that
    // preserves structure resolves to the replacement node; any structural
    // change is STALE_REF rather than a guessed click.
    const unique = await requireUnique(locator, {
      description: `ref ${record.ref} (${describeSelector(record.selector)})`,
      timeoutMs,
      notFoundCode: "STALE_REF",
      nth: record.matchCount !== null && record.matchCount > 1 ? record.occurrence : null,
      expectedCount: record.matchCount,
      signal,
    });
    await verifyDescriptor(unique.locator, record);
    return { locator: unique.locator, ref: record.ref, selector: record.selector, count: unique.count, record };
  }

  const selector = normalizeSelector(selectorInput);
  const frameSelector = params.frame ? normalizeFrame(params.frame) : selector.frame ?? null;
  const scope = await resolveScope(tabContext, {
    frameSelector,
    scopeSelector: params.scope ?? null,
    timeoutMs,
  });
  const locator = buildLocator(scope, selector);
  const nth = params.nth ?? params.index ?? null;
  if (nth !== null && (!Number.isInteger(nth) || nth < 0)) {
    throw invalidArgument("nth must be a non-negative integer");
  }
  const unique = await requireUnique(locator, {
    description: describeSelector(selector),
    timeoutMs,
    notFoundCode: "TARGET_NOT_FOUND",
    nth,
    signal,
  });
  return { locator: unique.locator, ref: null, selector, count: unique.count };
}

async function verifyDescriptor(locator, record) {
  if (typeof locator.evaluate !== "function") return;
  let descriptor;
  try {
    descriptor = await locator.evaluate(describeElementInPage);
  } catch (error) {
    throw new BrowserActionError(
      "STALE_REF",
      `Ref ${record.ref} could not be re-verified (${firstLine(error?.message ?? error)}); take a fresh snapshot`,
      { cause: error },
    );
  }
  if (!descriptor) return;
  const roleMismatch = record.role && descriptor.role && record.role !== descriptor.role;
  const nameMismatch = record.name && descriptor.name && record.name !== descriptor.name;
  if (roleMismatch || nameMismatch) {
    throw new BrowserActionError(
      "STALE_REF",
      `Ref ${record.ref} now resolves to ${descriptor.role ?? descriptor.tag} ${JSON.stringify(descriptor.name)} instead of ${record.role} ${JSON.stringify(record.name)}; the document changed, take a fresh snapshot`,
      { candidates: [descriptor] },
    );
  }
}
