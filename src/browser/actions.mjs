// Semantic page actions (PW-02, design §3.1 / §4).
//
// Contract exports:
//   dispatchPageAction(op, params, tabContext) -> result object
//   resolveTarget(params, tabContext)          -> unique Locator or throws
// tabContext comes from BrowserManager.withTab (PW-01):
//   { page, tabId, sessionId, generation, getGeneration?, bumpGeneration?,
//     signal?, refRegistry? }
// This module does not own HTTP/OAuth, browser launch, tab queues or file
// writes. Errors are BrowserActionError with shared codes (design §3);
// the MCP entry (PW-04) wraps results/errors into the unified JSON shape.
// Write actions resolve exactly one target or fail; nothing is guessed and
// an action with an unknown outcome (timeout) is never replayed here.

import { BrowserActionError, invalidArgument, registryFor } from "./refs.mjs";
import {
  buildLocator,
  describeSelector,
  mapPlaywrightError,
  normalizeFrame,
  normalizeSelector,
  resolveScope,
  resolveTarget,
  resolveTargetDetailed,
} from "./locator.mjs";
import { findElements, snapshotPage } from "./snapshot.mjs";
import { executeBatch } from "./batch.mjs";

export { resolveTarget, resolveTargetDetailed };
export { BrowserActionError } from "./refs.mjs";

export const PAGE_ACTION_OPS = Object.freeze([
  "navigate", "back", "forward", "reload",
  "snapshot", "find", "extract",
  "click", "fill", "type", "press", "select", "hover", "scroll", "wait",
  "check", "uncheck",
  "batch",
]);

const DEFAULT_ACTION_TIMEOUT_MS = 30000;
const DEFAULT_NAV_TIMEOUT_MS = 45000;
const EXTRACT_DEFAULT_LIMIT = 16000;
const EXTRACT_MAX_LIMIT = 64000;

function pageOf(tabContext) {
  const page = tabContext?.page;
  if (!page) throw new BrowserActionError("BROWSER_OFFLINE", "tabContext.page is required");
  return page;
}

function checkTab(params, tabContext) {
  if (params?.tabId !== undefined && tabContext?.tabId !== undefined
    && params.tabId !== tabContext.tabId) {
    throw invalidArgument(
      `tabId ${params.tabId} does not match the tab being operated on (${tabContext.tabId}); refusing to guess a tab`,
    );
  }
  if (tabContext?.signal?.aborted) {
    throw new BrowserActionError("ABORTED", "Operation aborted before it started");
  }
}

function timeoutOf(params, fallback) {
  const value = params?.timeoutMs;
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0 || value > 300000) {
    throw invalidArgument("timeoutMs must be a number between 0 and 300000");
  }
  return value;
}

async function pageMeta(page, tabContext) {
  let url = null;
  let title = null;
  try { if (typeof page.url === "function") url = page.url(); } catch { /* ignore */ }
  try { if (typeof page.title === "function") title = await page.title(); } catch { /* ignore */ }
  return {
    tabId: tabContext?.tabId ?? null,
    generation: registryFor(tabContext).generation(tabContext),
    url,
    title,
  };
}

const WAIT_UNTIL = new Set(["load", "domcontentloaded", "networkidle", "commit"]);

function waitUntilOf(params) {
  const value = params?.waitUntil ?? "load";
  if (!WAIT_UNTIL.has(value)) {
    throw invalidArgument(`waitUntil must be one of ${[...WAIT_UNTIL].join(", ")}`);
  }
  return value;
}

async function navigate(op, params, tabContext) {
  const page = pageOf(tabContext);
  const timeout = timeoutOf(params, DEFAULT_NAV_TIMEOUT_MS);
  const waitUntil = waitUntilOf(params);
  let navigated = true;
  try {
    if (op === "navigate") {
      const url = params.url;
      if (typeof url !== "string" || !url.trim()) {
        throw invalidArgument("navigate requires a url string");
      }
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        throw invalidArgument(`Invalid url: ${url.slice(0, 200)}`);
      }
      if (!["http:", "https:", "about:", "data:", "file:"].includes(parsed.protocol)) {
        throw invalidArgument(`Unsupported url protocol ${parsed.protocol}`);
      }
      await page.goto(url, { waitUntil, timeout });
    } else if (op === "back") {
      navigated = (await page.goBack({ waitUntil, timeout })) !== null;
    } else if (op === "forward") {
      navigated = (await page.goForward({ waitUntil, timeout })) !== null;
    } else {
      await page.reload({ waitUntil, timeout });
    }
  } catch (error) {
    if (error instanceof BrowserActionError) throw error;
    // Navigation may have partially happened: outcome unknown, no replay.
    // Refs are invalidated either way because the document may have changed.
    registryFor(tabContext).invalidate(tabContext, op);
    throw mapPlaywrightError(error, `${op}`, { write: true });
  }
  if (navigated) registryFor(tabContext).invalidate(tabContext, op);
  return { op, navigated, ...(await pageMeta(page, tabContext)) };
}

/**
 * In-page extractor. Self-contained (Playwright serializes it).
 * Returns { text, markdown, links: [{text, href}] } for the scope element
 * (locator.evaluate) or the whole document (page.evaluate).
 */
export function extractInPage(arg) {
  const isElement = arg && typeof arg === "object" && arg.nodeType === 1;
  const root = isElement ? arg : document.body || document.documentElement;
  const clean = (s) => (s || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const text = clean(root.innerText || root.textContent || "");
  const links = [];
  const anchors = root.querySelectorAll ? Array.from(root.querySelectorAll("a[href]")) : [];
  for (const a of anchors.slice(0, 500)) {
    links.push({
      text: clean(a.textContent).slice(0, 200),
      href: (a.getAttribute ? a.getAttribute("href") : a.href) || "",
    });
  }
  const lines = [];
  const blocks = root.querySelectorAll
    ? Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,pre,blockquote"))
    : [];
  for (const block of blocks.slice(0, 1000)) {
    const tag = (block.tagName || "").toLowerCase();
    const content = clean(block.innerText || block.textContent || "");
    if (!content) continue;
    if (tag.startsWith("h")) lines.push(`${"#".repeat(Number(tag[1]) || 1)} ${content}`);
    else if (tag === "li") lines.push(`- ${content}`);
    else if (tag === "blockquote") lines.push(`> ${content}`);
    else lines.push(content);
  }
  return { text, markdown: lines.join("\n\n") || text, links };
}

async function extract(params, tabContext) {
  const page = pageOf(tabContext);
  const format = params.format ?? "text";
  if (!["text", "markdown", "links"].includes(format)) {
    throw invalidArgument("extract format must be text, markdown or links");
  }
  const offset = params.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw invalidArgument("extract offset must be a non-negative integer");
  }
  const limit = params.limit ?? EXTRACT_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > EXTRACT_MAX_LIMIT) {
    throw invalidArgument(`extract limit must be an integer between 1 and ${EXTRACT_MAX_LIMIT}`);
  }
  const timeout = timeoutOf(params, DEFAULT_ACTION_TIMEOUT_MS);

  let raw;
  try {
    if (params.ref !== undefined || params.selector !== undefined || params.frame || params.scope) {
      if (params.ref !== undefined || params.selector !== undefined) {
        // Extract is read-only: a selector may match several elements and
        // their contents are concatenated in document order. A ref, by
        // contrast, must still identify exactly one element.
        if (params.ref !== undefined) {
          const { locator } = await resolveTargetDetailed(params, tabContext);
          raw = await locator.evaluate(extractInPage);
        } else {
          const selector = normalizeSelector(params.selector);
          const scope = await resolveScope(tabContext, {
            frameSelector: params.frame ? normalizeFrame(params.frame) : selector.frame ?? null,
            scopeSelector: params.scope ?? null,
            timeoutMs: Math.min(timeout, 30000),
          });
          const locator = buildLocator(scope, selector);
          const count = await locator.count();
          if (count === 0) {
            throw new BrowserActionError(
              "TARGET_NOT_FOUND",
              `extract selector ${describeSelector(selector)} matched no elements`,
              { retryable: true },
            );
          }
          const parts = [];
          const mergedLinks = [];
          for (let i = 0; i < Math.min(count, 50); i += 1) {
            const part = await locator.nth(i).evaluate(extractInPage);
            parts.push(part);
            mergedLinks.push(...(part.links ?? []));
          }
          raw = {
            text: parts.map((p) => p.text).filter(Boolean).join("\n\n"),
            markdown: parts.map((p) => p.markdown).filter(Boolean).join("\n\n"),
            links: mergedLinks,
            matched: count,
          };
        }
      } else {
        const scope = await resolveScope(tabContext, {
          frameSelector: params.frame ? normalizeFrame(params.frame) : null,
          scopeSelector: params.scope ?? null,
          timeoutMs: Math.min(timeout, 30000),
        });
        const rootLocator = typeof scope.evaluate === "function" ? scope : scope.locator("body");
        raw = await rootLocator.evaluate(extractInPage);
      }
    } else if (typeof page.evaluate === "function") {
      raw = await page.evaluate(extractInPage);
    } else {
      throw new BrowserActionError("UNSUPPORTED", "Page does not support evaluate; cannot extract");
    }
  } catch (error) {
    throw mapPlaywrightError(error, "extracting content");
  }

  const generation = registryFor(tabContext).generation(tabContext);
  if (format === "links") {
    const links = raw.links ?? [];
    const pageLinks = links.slice(offset, offset + limit);
    const nextOffset = offset + pageLinks.length < links.length ? offset + pageLinks.length : null;
    return {
      tabId: tabContext?.tabId ?? null, generation, format,
      links: pageLinks, total: links.length, offset, nextOffset,
      truncated: nextOffset !== null,
      ...(raw.matched !== undefined ? { matched: raw.matched } : {}),
    };
  }
  const content = format === "markdown" ? raw.markdown ?? "" : raw.text ?? "";
  const slice = content.slice(offset, offset + limit);
  const nextOffset = offset + slice.length < content.length ? offset + slice.length : null;
  return {
    tabId: tabContext?.tabId ?? null, generation, format,
    content: slice, totalChars: content.length, offset, nextOffset,
    truncated: nextOffset !== null,
    ...(raw.matched !== undefined ? { matched: raw.matched } : {}),
  };
}

async function withTarget(op, params, tabContext, run) {
  const timeout = timeoutOf(params, DEFAULT_ACTION_TIMEOUT_MS);
  const detailed = await resolveTargetDetailed(params, tabContext);
  try {
    const extra = await run(detailed.locator, timeout);
    return {
      op,
      tabId: tabContext?.tabId ?? null,
      generation: registryFor(tabContext).generation(tabContext),
      ...(detailed.ref ? { ref: detailed.ref } : { selector: describeSelector(detailed.selector) }),
      ...(extra ?? {}),
    };
  } catch (error) {
    throw mapPlaywrightError(error, `${op} on ${detailed.ref ?? describeSelector(detailed.selector)}`, { write: true });
  }
}

async function clickLike(op, params, tabContext) {
  return withTarget(op, params, tabContext, async (locator, timeout) => {
    if (op === "click") {
      const button = params.button ?? "left";
      if (!["left", "right", "middle"].includes(button)) {
        throw invalidArgument("click button must be left, right or middle");
      }
      const options = { button, timeout };
      if (params.clickCount !== undefined) {
        if (!Number.isInteger(params.clickCount) || params.clickCount < 1 || params.clickCount > 3) {
          throw invalidArgument("clickCount must be an integer between 1 and 3");
        }
        options.clickCount = params.clickCount;
      }
      if (params.modifiers !== undefined) {
        if (!Array.isArray(params.modifiers)
          || params.modifiers.some((m) => !["Alt", "Control", "Meta", "Shift"].includes(m))) {
          throw invalidArgument("modifiers must be a subset of Alt, Control, Meta, Shift");
        }
        options.modifiers = params.modifiers;
      }
      if (params.force === true) options.force = true;
      await locator.click(options);
      return { clicked: true };
    }
    if (op === "hover") {
      await locator.hover({ timeout });
      return { hovered: true };
    }
    if (op === "check" || op === "uncheck") {
      await locator[op]({ timeout });
      return { checked: op === "check" };
    }
    throw invalidArgument(`Unsupported op ${op}`);
  });
}

async function fillLike(op, params, tabContext) {
  if (typeof params.value !== "string") {
    throw invalidArgument(`${op} requires a string value`);
  }
  return withTarget(op, params, tabContext, async (locator, timeout) => {
    if (op === "fill") {
      await locator.fill(params.value, { timeout });
    } else if (typeof locator.pressSequentially === "function") {
      const options = { timeout };
      if (params.delayMs !== undefined) {
        if (!Number.isFinite(params.delayMs) || params.delayMs < 0 || params.delayMs > 1000) {
          throw invalidArgument("delayMs must be between 0 and 1000");
        }
        options.delay = params.delayMs;
      }
      await locator.pressSequentially(params.value, options);
    } else {
      await locator.fill(params.value, { timeout });
    }
    // The value is never echoed back: it may be a password.
    return { filled: true };
  });
}

async function press(params, tabContext) {
  const key = params.key;
  if (typeof key !== "string" || !key.trim()) {
    throw invalidArgument("press requires a key string (e.g. Enter, Tab, Control+A)");
  }
  const timeout = timeoutOf(params, DEFAULT_ACTION_TIMEOUT_MS);
  if (params.ref !== undefined || params.selector !== undefined) {
    return withTarget("press", params, tabContext, async (locator) => {
      await locator.press(key, { timeout });
      return { pressed: key };
    });
  }
  const page = pageOf(tabContext);
  try {
    await page.keyboard.press(key);
  } catch (error) {
    throw mapPlaywrightError(error, `press ${key}`, { write: true });
  }
  return {
    op: "press", tabId: tabContext?.tabId ?? null,
    generation: registryFor(tabContext).generation(tabContext), pressed: key,
  };
}

async function select(params, tabContext) {
  const hasValue = typeof params.value === "string";
  const hasLabel = typeof params.label === "string";
  const hasIndex = Number.isInteger(params.index);
  if ([hasValue, hasLabel, hasIndex].filter(Boolean).length !== 1) {
    throw invalidArgument("select requires exactly one of value, label or index");
  }
  return withTarget("select", params, tabContext, async (locator, timeout) => {
    const option = hasValue ? params.value : hasLabel ? { label: params.label } : { index: params.index };
    const selected = await locator.selectOption(option, { timeout });
    return { selected: Array.isArray(selected) ? selected : [selected] };
  });
}

async function scroll(params, tabContext) {
  const dx = params.dx ?? 0;
  const dy = params.dy ?? 0;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
    throw invalidArgument("scroll dx/dy must be numbers");
  }
  if (params.ref !== undefined || params.selector !== undefined) {
    return withTarget("scroll", params, tabContext, async (locator, timeout) => {
      await locator.scrollIntoViewIfNeeded({ timeout });
      return { scrolled: true, intoView: true };
    });
  }
  const page = pageOf(tabContext);
  try {
    if (page.mouse && typeof page.mouse.wheel === "function") {
      await page.mouse.wheel(dx, dy);
    } else if (typeof page.evaluate === "function") {
      await page.evaluate(({ x, y }) => window.scrollBy(x, y), { x: dx, y: dy });
    } else {
      throw new BrowserActionError("UNSUPPORTED", "Page supports neither mouse.wheel nor evaluate");
    }
  } catch (error) {
    throw mapPlaywrightError(error, "scrolling page", { write: true });
  }
  return {
    op: "scroll", tabId: tabContext?.tabId ?? null,
    generation: registryFor(tabContext).generation(tabContext),
    scrolled: true, dx, dy,
  };
}

async function wait(params, tabContext) {
  const page = pageOf(tabContext);
  const timeout = timeoutOf(params, DEFAULT_ACTION_TIMEOUT_MS);
  const generation = () => registryFor(tabContext).generation(tabContext);
  try {
    if (params.url !== undefined) {
      if (typeof params.url !== "string" || !params.url) {
        throw invalidArgument("wait url must be a non-empty string (glob or substring pattern)");
      }
      await page.waitForURL(params.url, { timeout, waitUntil: waitUntilOf(params) });
      // A URL change means a new document: refs from before are stale.
      registryFor(tabContext).invalidate(tabContext, "wait-url");
      return { op: "wait", tabId: tabContext?.tabId ?? null, generation: generation(), waitedFor: "url" };
    }
    if (params.ref !== undefined || params.selector !== undefined) {
      const state = params.state ?? "visible";
      if (!["visible", "hidden", "attached", "detached"].includes(state)) {
        throw invalidArgument("wait state must be visible, hidden, attached or detached");
      }
      if (params.ref !== undefined) {
        const { locator } = await resolveTargetDetailed(
          { ...params, resolveTimeoutMs: Math.min(timeout, 30000) }, tabContext,
        );
        await locator.waitFor({ state, timeout });
      } else {
        const selector = normalizeSelector(params.selector);
        const scope = await resolveScope(tabContext, {
          frameSelector: params.frame ? normalizeFrame(params.frame) : selector.frame ?? null,
          scopeSelector: params.scope ?? null,
          timeoutMs: Math.min(timeout, 30000),
        });
        const locator = buildLocator(scope, selector);
        // waitFor on a multi-match locator is a strict-mode violation in
        // Playwright; surface that as AMBIGUOUS_TARGET via the mapper.
        await locator.waitFor({ state, timeout });
      }
      return { op: "wait", tabId: tabContext?.tabId ?? null, generation: generation(), waitedFor: state };
    }
    if (params.timeoutMs !== undefined) {
      const capped = Math.min(timeout, 30000);
      if (typeof page.waitForTimeout === "function") await page.waitForTimeout(capped);
      else await new Promise((resolve) => setTimeout(resolve, capped));
      return { op: "wait", tabId: tabContext?.tabId ?? null, generation: generation(), waitedMs: capped };
    }
    throw invalidArgument("wait requires a selector/ref (+state), a url, or an explicit timeoutMs");
  } catch (error) {
    if (error instanceof BrowserActionError) throw error;
    throw mapPlaywrightError(error, "waiting");
  }
}

/**
 * Dispatch one page action. See PAGE_ACTION_OPS. Lifecycle ops
 * (launch/status/tabs/close...), artifacts (screenshot/upload/download/
 * console/network/evaluate/trace) belong to PW-01/PW-03 and are rejected
 * here as UNSUPPORTED so integration wiring mistakes fail loudly.
 */
export async function dispatchPageAction(op, params = {}, tabContext) {
  if (typeof op !== "string" || !PAGE_ACTION_OPS.includes(op)) {
    throw new BrowserActionError(
      "UNSUPPORTED",
      `Op ${JSON.stringify(op)} is not a page action (allowed: ${PAGE_ACTION_OPS.join(", ")})`,
    );
  }
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw invalidArgument("params must be an object");
  }
  checkTab(params, tabContext);
  pageOf(tabContext);

  switch (op) {
    case "navigate":
    case "back":
    case "forward":
    case "reload":
      return navigate(op, params, tabContext);
    case "snapshot":
      return snapshotPage(params, tabContext);
    case "find":
      return findElements(params, tabContext);
    case "extract":
      return extract(params, tabContext);
    case "click":
    case "hover":
    case "check":
    case "uncheck":
      return clickLike(op, params, tabContext);
    case "fill":
    case "type":
      return fillLike(op, params, tabContext);
    case "press":
      return press(params, tabContext);
    case "select":
      return select(params, tabContext);
    case "scroll":
      return scroll(params, tabContext);
    case "wait":
      return wait(params, tabContext);
    case "batch":
      return executeBatch(params, tabContext, dispatchPageAction);
    default:
      throw new BrowserActionError("UNSUPPORTED", `Op ${op} is not implemented`);
  }
}
