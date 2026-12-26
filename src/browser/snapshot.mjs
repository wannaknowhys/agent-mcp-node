// Semantic page snapshot + ref issuance (PW-02, design §4).
//
// snapshotPage walks the document (including open Shadow DOM) in one
// in-page pass, returns a readable structure such as
//   - button "Sign in" [e3]
// plus structured nodes, and registers a ref for every actionable node.
// Refs bind tabId + document generation + locator basis (see refs.mjs);
// they are re-resolved and re-verified on every action.
//
// Support scope: main frame by default; an explicit frame selector snapshots
// that iframe; a scope selector snapshots a subtree (local snapshot). Open
// Shadow DOM is traversed and its elements get role/label/testId bases that
// Playwright locators can pierce. Closed shadow roots are not observable
// from page JS and are reported in `support.closedShadowDom`.

import { BrowserActionError, invalidArgument, registryFor } from "./refs.mjs";
import { redactText, redactUrl } from "./diagnostic.mjs";
import { normalizeTimeoutMs, withTimeout } from "./lifecycle.mjs";
import {
  buildLocator,
  describeElementInPage,
  describeSelector,
  mapPlaywrightError,
  normalizeFrame,
  normalizeSelector,
  requireUnique,
  resolveScope,
} from "./locator.mjs";

export const SNAPSHOT_DEFAULT_MAX_NODES = 500;
export const SNAPSHOT_MAX_NODES = 2000;
export const SNAPSHOT_DEFAULT_MAX_CHARS = 24000;
export const SNAPSHOT_MAX_CHARS = 96000;

/**
 * In-page collector. Self-contained (Playwright serializes it).
 * Called as page.evaluate(collectSnapshotInPage, options) or
 * locator.evaluate(collectSnapshotInPage, options) where the first argument
 * is then the scope element.
 * options: { maxNodes, includeHidden }
 * Returns { title, url, nodes, scanned, truncated } where each node carries
 * a locator-basis `selector` chosen by semantic priority.
 */
export function collectSnapshotInPage(arg, maybeOptions) {
  const isElement = arg && typeof arg === "object" && arg.nodeType === 1;
  const root = isElement ? arg : document.documentElement;
  const options = (isElement ? maybeOptions : arg) || {};
  const maxNodes = Math.max(1, Math.min(2000, options.maxNodes || 500));
  const includeHidden = Boolean(options.includeHidden);
  const maxScan = 8000;

  const clean = (s, limit) => (s || "").replace(/\s+/g, " ").trim().slice(0, limit || 200);
  const attr = (el, name) => (el.getAttribute ? el.getAttribute(name) : null);

  // Label lookup by `for` id, gathered once per document/shadow tree walk.
  const labelsByFor = new Map();
  const collectLabels = (node) => {
    const kids = node.children ? Array.from(node.children) : [];
    for (const kid of kids) {
      if ((kid.tagName || "").toLowerCase() === "label") {
        const forId = attr(kid, "for");
        if (forId) labelsByFor.set(forId, clean(kid.textContent));
      }
      if (kid.shadowRoot) collectLabels(kid.shadowRoot);
      collectLabels(kid);
    }
  };
  collectLabels(root);

  const implicitRole = (tag, el) => {
    if (tag === "input") {
      const t = (attr(el, "type") || el.type || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (["button", "submit", "reset", "image"].includes(t)) return "button";
      if (t === "range") return "slider";
      if (t === "hidden") return null;
      return "textbox";
    }
    const map = {
      a: "link", button: "button", select: "combobox", textarea: "textbox",
      h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading",
      nav: "navigation", main: "main", header: "banner", footer: "contentinfo",
      form: "form", img: "img", ul: "list", ol: "list", li: "listitem",
      table: "table", iframe: "iframe", summary: "button",
    };
    return map[tag] || null;
  };

  const accessibleName = (el, tag) => {
    let name = clean(attr(el, "aria-label"));
    if (!name) {
      const labelledBy = attr(el, "aria-labelledby");
      if (labelledBy && typeof document !== "undefined" && document.getElementById) {
        name = clean(labelledBy.split(/\s+/).map((id) => {
          const target = document.getElementById(id);
          return target ? target.textContent : "";
        }).join(" "));
      }
    }
    if (!name && el.id && labelsByFor.has(el.id)) name = labelsByFor.get(el.id);
    if (!name && el.labels && el.labels.length) name = clean(el.labels[0].textContent);
    if (!name) {
      let parent = el.parentElement;
      while (parent) {
        if ((parent.tagName || "").toLowerCase() === "label") {
          name = clean(parent.textContent);
          break;
        }
        parent = parent.parentElement;
      }
    }
    if (!name && tag === "img") name = clean(attr(el, "alt"));
    if (!name && tag === "iframe") name = clean(attr(el, "title") || attr(el, "name"));
    if (!name && tag === "input") {
      const t = (attr(el, "type") || "").toLowerCase();
      if (["button", "submit", "reset"].includes(t)) name = clean(el.value);
    }
    if (!name) name = clean(el.textContent);
    if (!name) name = clean(attr(el, "placeholder"));
    if (!name) name = clean(attr(el, "title"));
    return name || null;
  };

  const labelText = (el) => {
    if (el.id && labelsByFor.has(el.id)) return labelsByFor.get(el.id);
    if (el.labels && el.labels.length) return clean(el.labels[0].textContent) || null;
    let parent = el.parentElement;
    while (parent) {
      if ((parent.tagName || "").toLowerCase() === "label") return clean(parent.textContent) || null;
      parent = parent.parentElement;
    }
    return null;
  };

  const isVisible = (el) => {
    try {
      const view = el.ownerDocument && el.ownerDocument.defaultView;
      if (view && view.getComputedStyle) {
        const style = view.getComputedStyle(el);
        if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      }
      if (el.getBoundingClientRect) {
        const rect = el.getBoundingClientRect();
        if (rect && rect.width === 0 && rect.height === 0) return false;
      }
    } catch { /* visibility unknown: assume visible */ }
    return true;
  };

  const cssBasis = (el, tag) => {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `#${el.id}`;
    const nameAttr = attr(el, "name");
    if (nameAttr) return `${tag}[name="${nameAttr.replace(/"/g, '\\"')}"]`;
    // nth-of-type path from the nearest identified ancestor (or root).
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 6) {
      const nodeTag = (node.tagName || "").toLowerCase();
      if (node !== el && node.id && /^[A-Za-z][\w-]*$/.test(node.id)) {
        parts.unshift(`#${node.id}`);
        break;
      }
      let index = 1;
      let sibling = node.previousElementSibling;
      while (sibling) {
        if ((sibling.tagName || "").toLowerCase() === nodeTag) index += 1;
        sibling = sibling.previousElementSibling;
      }
      parts.unshift(`${nodeTag}:nth-of-type(${index})`);
      node = node.parentElement;
      depth += 1;
    }
    return parts.join(" > ");
  };

  const basisFor = (el, tag, role, name) => {
    const testId = attr(el, "data-testid") || attr(el, "data-test-id");
    if (testId) return { testId };
    const label = ["input", "select", "textarea"].includes(tag) ? labelText(el) : null;
    if (role && name && !["heading", "listitem", "img"].includes(role)) {
      return { role, name };
    }
    if (label) return { label };
    const placeholder = attr(el, "placeholder");
    if (placeholder) return { placeholder };
    if (role && name) return { role, name };
    return { css: cssBasis(el, tag) };
  };

  const actionableTags = new Set(["a", "button", "input", "select", "textarea", "summary"]);
  const structuralTags = new Set([
    "h1", "h2", "h3", "h4", "h5", "h6", "nav", "main", "header", "footer",
    "form", "img", "iframe", "table",
  ]);

  const nodes = [];
  let scanned = 0;
  let truncated = false;

  const visit = (el, depth, inShadow) => {
    if (truncated || scanned >= maxScan) { truncated = truncated || scanned >= maxScan; return; }
    scanned += 1;
    const tag = (el.tagName || "").toLowerCase();
    const explicitRole = attr(el, "role");
    const role = explicitRole || implicitRole(tag, el);
    const tabindex = attr(el, "tabindex");
    const actionable = actionableTags.has(tag)
      || (explicitRole && ["button", "link", "checkbox", "radio", "textbox", "combobox", "tab", "menuitem", "switch", "slider"].includes(explicitRole))
      || (tabindex !== null && tabindex !== "-1" && tag !== "body");
    const structural = structuralTags.has(tag) || Boolean(explicitRole);
    if ((actionable || structural) && tag !== "body" && tag !== "html") {
      const visible = isVisible(el);
      if (visible || includeHidden) {
        if (nodes.length >= maxNodes) {
          truncated = true;
          return;
        }
        const name = accessibleName(el, tag);
        const type = attr(el, "type") || el.type || null;
        const isPassword = tag === "input" && (type || "").toLowerCase() === "password";
        const node = {
          tag,
          role: role || null,
          name,
          depth,
          actionable: Boolean(actionable && visible),
          selector: basisFor(el, tag, role, name),
        };
        if (type) node.type = type;
        if (el.disabled) node.disabled = true;
        if (typeof el.checked === "boolean" && (type === "checkbox" || type === "radio")) {
          node.checked = el.checked;
        }
        if (isPassword) node.password = true;
        else if (["input", "textarea", "select"].includes(tag) && typeof el.value === "string" && el.value) {
          node.value = el.value.slice(0, 200);
        }
        if (tag === "a") {
          const href = attr(el, "href");
          if (href) node.href = href.slice(0, 500);
        }
        if (tag === "iframe") node.frame = true;
        if (inShadow) node.shadow = true;
        if (!visible) node.hidden = true;
        nodes.push(node);
      }
    }
    if (el.shadowRoot) {
      const shadowKids = el.shadowRoot.children ? Array.from(el.shadowRoot.children) : [];
      for (const kid of shadowKids) visit(kid, depth + 1, true);
    }
    const kids = el.children ? Array.from(el.children) : [];
    for (const kid of kids) {
      if (truncated) return;
      visit(kid, depth + 1, inShadow);
    }
  };

  if (isElement) {
    const kids = root.children ? Array.from(root.children) : [];
    if (root.shadowRoot) {
      for (const kid of Array.from(root.shadowRoot.children || [])) visit(kid, 0, true);
    }
    for (const kid of kids) visit(kid, 0, false);
  } else {
    visit(root, 0, false);
  }

  return {
    title: typeof document !== "undefined" ? document.title || null : null,
    url: typeof location !== "undefined" ? location.href : null,
    nodes,
    scanned,
    truncated,
  };
}

function validateLimit(value, fallback, max, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw invalidArgument(`${name} must be an integer between 1 and ${max}`);
  }
  return value;
}

function renderNodeLine(node) {
  const indent = "  ".repeat(Math.min(node.depth ?? 0, 8));
  const label = node.role ?? node.tag;
  const name = node.name ? ` ${JSON.stringify(node.name)}` : "";
  const ref = node.ref ? ` [${node.ref}]` : "";
  const flags = [];
  if (node.disabled) flags.push("disabled");
  if (node.checked !== undefined) flags.push(node.checked ? "checked" : "unchecked");
  if (node.password) flags.push("password");
  if (node.frame) flags.push("iframe");
  if (node.shadow) flags.push("shadow");
  if (node.hidden) flags.push("hidden");
  const suffix = flags.length ? ` (${flags.join(", ")})` : "";
  return `${indent}- ${label}${name}${ref}${suffix}`;
}

/**
 * Take a semantic snapshot.
 * params: { maxNodes?, maxChars?, scope?, frame?, includeHidden?, timeoutMs? }
 * scope is a selector (local snapshot); frame is an iframe CSS selector.
 * Returns { tabId, generation, url, title, text, nodes, nodeCount,
 *           truncated, scope, frame, support }.
 */
export async function snapshotPage(params = {}, tabContext) {
  const page = tabContext?.page;
  if (!page) throw new BrowserActionError("BROWSER_OFFLINE", "tabContext.page is required");
  const maxNodes = validateLimit(params.maxNodes, SNAPSHOT_DEFAULT_MAX_NODES, SNAPSHOT_MAX_NODES, "maxNodes");
  const maxChars = validateLimit(params.maxChars, SNAPSHOT_DEFAULT_MAX_CHARS, SNAPSHOT_MAX_CHARS, "maxChars");
  const defaultTimeout = Number.isFinite(tabContext?.limits?.actionTimeoutMs) && tabContext.limits.actionTimeoutMs > 0
    ? tabContext.limits.actionTimeoutMs
    : 30000;
  const timeoutMs = normalizeTimeoutMs(params.timeoutMs, defaultTimeout);
  const signal = tabContext?.signal ?? null;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const registry = registryFor(tabContext);
  const generation = registry.generation(tabContext);

  const frameSelector = params.frame ? normalizeFrame(params.frame) : null;
  const scopeSelector = params.scope ?? null;

  let raw;
  try {
    if (scopeSelector || frameSelector) {
      const scope = await resolveScope(tabContext, {
        frameSelector,
        scopeSelector,
        timeoutMs: Math.min(remainingMs(), 5000),
      });
      // Scope may be a FrameLocator (frame only) or a Locator (scope given).
      const rootLocator = typeof scope.evaluate === "function" ? scope : scope.locator("body");
      raw = await withTimeout(
        () => rootLocator.evaluate(collectSnapshotInPage, {
          maxNodes, includeHidden: Boolean(params.includeHidden),
        }),
        {
          timeoutMs: remainingMs(),
          signal,
          message: `snapshot timed out after ${timeoutMs}ms`,
          outcomeUnknown: true,
        },
      );
    } else if (typeof page.evaluate === "function") {
      raw = await withTimeout(
        () => page.evaluate(collectSnapshotInPage, {
          maxNodes, includeHidden: Boolean(params.includeHidden),
        }),
        {
          timeoutMs: remainingMs(),
          signal,
          message: `snapshot timed out after ${timeoutMs}ms`,
          outcomeUnknown: true,
        },
      );
    } else {
      throw new BrowserActionError("UNSUPPORTED", "Page does not support evaluate; cannot snapshot");
    }
  } catch (error) {
    throw mapPlaywrightError(error, "taking snapshot", { write: Boolean(error?.outcomeUnknown) });
  }
  if (!raw || !Array.isArray(raw.nodes)) {
    throw new BrowserActionError("ACTION_FAILED", "Snapshot collector returned no nodes");
  }

  // Pin identity among identical bases: occurrence + total count, so refs
  // for same-named controls stay distinguishable and structural changes are
  // detected as stale instead of clicking a neighbour.
  const basisKey = (node) => JSON.stringify(node.selector);
  const totals = new Map();
  for (const node of raw.nodes) {
    if (node.actionable) totals.set(basisKey(node), (totals.get(basisKey(node)) ?? 0) + 1);
  }
  // Verify each distinct basis against the live document: if the locator
  // matches a different number of elements than the snapshot collected
  // (hidden duplicates, substring name matches), identity cannot be pinned
  // by occurrence, so the ref resolves through the strict unique check and
  // reports AMBIGUOUS_TARGET instead of acting on a guessed element.
  const actualCounts = new Map();
  if (deadline - Date.now() > 0 && !signal?.aborted) {
    try {
      const scope = await resolveScope(tabContext, {
        frameSelector, scopeSelector, timeoutMs: Math.min(remainingMs(), 5000),
      });
      const distinct = [...new Set(raw.nodes.filter((n) => n.actionable).map(basisKey))];
      for (const key of distinct.slice(0, 200)) {
        if (deadline - Date.now() <= 0 || signal?.aborted) break;
        const selector = JSON.parse(key);
        try {
          const cnt = await withTimeout(() => buildLocator(scope, selector).count(), {
            timeoutMs: Math.min(remainingMs(), 2000),
            signal,
            message: "snapshot count check timed out",
          });
          actualCounts.set(key, cnt);
        } catch {
          actualCounts.set(key, null);
        }
      }
    } catch {
      // Scope resolution already succeeded for collection; if re-resolution
      // fails here, fall back to snapshot totals.
    }
  }
  const seen = new Map();
  const nodes = [];
  let truncated = Boolean(raw.truncated);
  let text = "";
  for (const node of raw.nodes) {
    const out = { ...node };
    if (typeof out.href === "string") out.href = redactUrl(out.href);
    if (typeof out.value === "string") out.value = redactText(out.value, 200);
    if (typeof out.name === "string") out.name = redactText(out.name, 200);
    if (node.actionable) {
      const key = basisKey(node);
      const occurrence = seen.get(key) ?? 0;
      seen.set(key, occurrence + 1);
      const record = registry.register(tabContext, {
        selector: node.selector,
        scopeSelector: scopeSelector ? normalizeSelector(scopeSelector) : null,
        frameSelector,
        role: node.role,
        name: node.name,
        occurrence,
        matchCount: actualCounts.has(key) && actualCounts.get(key) !== (totals.get(key) ?? 1)
          ? null
          : totals.get(key) ?? 1,
        descriptor: { tag: node.tag, role: node.role, name: node.name },
      });
      out.ref = record.ref;
      out.generation = generation;
    }
    const line = renderNodeLine(out);
    if (text.length + line.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    text += (text ? "\n" : "") + line;
    nodes.push(out);
  }
  if (nodes.length < raw.nodes.length) truncated = true;

  let url = raw.url ?? null;
  let title = raw.title ?? null;
  try { if (typeof page.url === "function") url = page.url() ?? url; } catch { /* keep collector url */ }
  try {
    if (typeof page.title === "function" && deadline - Date.now() > 0 && !signal?.aborted) {
      title = (await withTimeout(() => page.title(), {
        timeoutMs: Math.min(remainingMs(), 2000),
        signal,
        message: "snapshot title timed out",
      })) ?? title;
    }
  } catch { /* keep */ }

  return {
    tabId: tabContext?.tabId ?? null,
    generation,
    url: typeof url === "string" ? redactUrl(url) : url,
    title: typeof title === "string" ? redactText(title, 200) : title,
    text,
    nodes,
    nodeCount: nodes.length,
    truncated,
    scope: scopeSelector ? describeSelector(normalizeSelector(scopeSelector)) : null,
    frame: frameSelector,
    support: {
      shadowDom: "open shadow roots traversed; locators pierce open shadow DOM",
      closedShadowDom: "unsupported (not observable); use screenshot/UIA fallback",
      frames: "main frame by default; pass frame selector for an iframe snapshot",
    },
  };
}

/**
 * Read-only find: list every match (never throws on multiple), issuing a ref
 * per candidate so the caller can act on an explicit choice.
 * params: { selector, frame?, scope?, maxResults?, timeoutMs? }
 */
export async function findElements(params = {}, tabContext) {
  if (params.selector === undefined) throw invalidArgument("find requires a selector");
  const selector = normalizeSelector(params.selector);
  const maxResults = validateLimit(params.maxResults, 20, 100, "maxResults");
  const defaultTimeout = Number.isFinite(tabContext?.limits?.actionTimeoutMs) && tabContext.limits.actionTimeoutMs > 0
    ? tabContext.limits.actionTimeoutMs
    : 30000;
  const timeoutMs = normalizeTimeoutMs(params.timeoutMs, defaultTimeout);
  const signal = tabContext?.signal ?? null;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(1, deadline - Date.now());
  const frameSelector = params.frame ? normalizeFrame(params.frame) : selector.frame ?? null;
  const scopeSelector = params.scope ?? null;
  const scope = await resolveScope(tabContext, {
    frameSelector, scopeSelector, timeoutMs: Math.min(remainingMs(), 5000),
  });
  const locator = buildLocator(scope, selector);
  let count;
  try {
    count = await withTimeout(() => locator.count(), {
      timeoutMs: remainingMs(),
      signal,
      message: `find timed out after ${timeoutMs}ms`,
      outcomeUnknown: true,
    });
  } catch (error) {
    throw mapPlaywrightError(error, `finding ${describeSelector(selector)}`, { write: Boolean(error?.outcomeUnknown) });
  }
  const registry = registryFor(tabContext);
  const generation = registry.generation(tabContext);
  const matches = [];
  const limit = Math.min(count, maxResults);
  for (let i = 0; i < limit; i += 1) {
    if (deadline - Date.now() <= 0 || signal?.aborted) break;
    let descriptor = null;
    try {
      const nth = typeof locator.nth === "function" ? locator.nth(i) : locator;
      if (typeof nth.evaluate === "function") {
        descriptor = await withTimeout(() => nth.evaluate(describeElementInPage), {
          timeoutMs: Math.min(remainingMs(), 5000),
          signal,
          message: "describing find match timed out",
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
    const record = registry.register(tabContext, {
      selector,
      scopeSelector: scopeSelector ? normalizeSelector(scopeSelector) : null,
      frameSelector,
      role: descriptor?.role ?? selector.role ?? null,
      name: descriptor?.name ?? selector.name ?? null,
      occurrence: i,
      matchCount: count,
      descriptor,
    });
    matches.push({ index: i, ref: record.ref, generation, ...(descriptor ?? {}) });
  }
  return {
    tabId: tabContext?.tabId ?? null,
    generation,
    selector: describeSelector(selector),
    count,
    matches,
    truncated: count > limit,
  };
}

export { requireUnique };
