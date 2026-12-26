// Optional P1 CDP adapter (PLAYWRIGHT_DESIGN.md §1, §2, §3.1).
//
// Connects exclusively to explicitly configured local loopback Chromium
// debugging endpoints (Chrome/Edge). Never auto-opens debugging ports, never
// reads/copies/modifies default user profiles, and disconnects cleanly without
// terminating the external browser process or closing pre-existing user tabs.

import { BrowserError, ERROR_CODES, normalizeTimeoutMs, safeText, withTimeout } from "./lifecycle.mjs";

export const CDP_ENDPOINT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const DEFAULT_CDP_TIMEOUT_MS = 10_000;

const ALLOWED_CDP_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHostname(hostname) {
  if (!hostname || typeof hostname !== "string") return false;
  const normalized = hostname.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  // IPv4 loopback block 127.0.0.0/8
  if (/^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(normalized)) {
    return true;
  }
  return false;
}

export function validateCdpEndpointId(endpointId) {
  if (typeof endpointId !== "string" || !endpointId.trim()) {
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "connect requires an explicit configured endpointId.");
  }
  const id = endpointId.trim();
  if (!CDP_ENDPOINT_ID_RE.test(id) || id === "." || id === ".." || id.includes("..")) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `Invalid CDP endpointId "${safeText(id, 64)}". Use 1-64 characters from [a-zA-Z0-9._-] without "..".`,
    );
  }
  return id;
}

export function validateLoopbackCdpUrl(rawUrl, { label = "CDP endpoint URL" } = {}) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `${label} must be a non-empty URL string.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, `${label} is not a valid URL.`);
  }
  if (!ALLOWED_CDP_PROTOCOLS.has(parsed.protocol)) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `${label} must use http:, https:, ws:, or wss: (got ${parsed.protocol}).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `${label} must not embed credentials.`,
    );
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      `${label} must point to a local loopback address (127.0.0.1, localhost, or ::1); got "${safeText(parsed.hostname, 64)}".`,
    );
  }
  const out = parsed.toString();
  if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.pathname === "/" && !parsed.search && !parsed.hash) {
    return out.replace(/\/+$/, "");
  }
  return out;
}

/**
 * Strip credentials, query strings, fragments, and browser target GUIDs so
 * logs, errors, and status payloads never leak CDP connection tokens.
 */
export function sanitizeCdpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    if (parsed.pathname.startsWith("/devtools/browser/")) {
      parsed.pathname = "/devtools/browser/[REDACTED]";
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return "[INVALID_CDP_URL]";
  }
}

export function resolveCdpEndpointConfig(rawEndpoints) {
  const resolved = Object.create(null);
  if (rawEndpoints === undefined || rawEndpoints === null || rawEndpoints === "") {
    return resolved;
  }
  if (typeof rawEndpoints !== "object" || Array.isArray(rawEndpoints)) {
    throw new BrowserError(
      ERROR_CODES.INVALID_ARGUMENT,
      "CDP endpoints configuration must be a JSON object mapping endpointId to a loopback URL or {url, label?, channel?}.",
    );
  }
  for (const [rawId, entry] of Object.entries(rawEndpoints)) {
    const id = validateCdpEndpointId(rawId);
    if (typeof entry === "string") {
      resolved[id] = {
        id,
        url: validateLoopbackCdpUrl(entry, { label: `CDP endpoint "${id}"` }),
        label: null,
        channel: null,
      };
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const url = validateLoopbackCdpUrl(entry.url, { label: `CDP endpoint "${id}"` });
      const label = typeof entry.label === "string" && entry.label.trim() ? safeText(entry.label.trim(), 120) : null;
      const channel =
        entry.channel === "chrome" || entry.channel === "msedge" || entry.channel === "chromium"
          ? entry.channel
          : null;
      resolved[id] = { id, url, label, channel };
    } else {
      throw new BrowserError(
        ERROR_CODES.INVALID_ARGUMENT,
        `CDP endpoint "${id}" must be a loopback URL string or an object with a "url" field.`,
      );
    }
  }
  return resolved;
}

function normalizeCdpConnectionError(err, { endpointId, sanitizedUrl, timeoutMs }) {
  if (err instanceof BrowserError) {
    return err;
  }
  const rawMsg = safeText(err?.message || String(err), 320);
  const idLabel = endpointId ? `"${endpointId}" ` : "";
  if (/timeout|timed out/i.test(rawMsg)) {
    return new BrowserError(
      ERROR_CODES.TIMEOUT,
      `Timed out connecting to CDP endpoint ${idLabel}(${sanitizedUrl}) after ${timeoutMs}ms. Verify the browser is running with --remote-debugging-port and a non-default --user-data-dir.`,
      { retryable: true, cause: err },
    );
  }
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|404|WebSocket error|fetch failed/i.test(rawMsg)) {
    return new BrowserError(
      ERROR_CODES.BROWSER_OFFLINE,
      `CDP endpoint ${idLabel}(${sanitizedUrl}) is not reachable (${rawMsg}). Ensure Chrome/Edge is explicitly started with --remote-debugging-port and a non-default --user-data-dir; this server never auto-opens debugging ports or modifies default profiles.`,
      { retryable: true, cause: err },
    );
  }
  return new BrowserError(
    ERROR_CODES.BROWSER_OFFLINE,
    `Failed to connect to CDP endpoint ${idLabel}(${sanitizedUrl}): ${rawMsg}`,
    { retryable: false, cause: err },
  );
}

/**
 * Connect to an explicitly configured local Chromium debugging endpoint via
 * Playwright's `connectOverCDP`.
 *
 * Contract (§3.1): returns `{ browser, context, contexts, endpointId,
 * endpointUrl, isExternal, disconnect }`.
 *
 * Calling `disconnect()` detaches the CDP client cleanly without killing the
 * external browser process or closing any pre-existing user tabs.
 */
export async function connectConfiguredChromium(endpoint, options = {}) {
  const endpointObj = typeof endpoint === "string" ? { id: null, url: endpoint } : endpoint;
  if (!endpointObj || typeof endpointObj !== "object") {
    throw new BrowserError(ERROR_CODES.INVALID_ARGUMENT, "connectConfiguredChromium requires an endpoint URL or config object.");
  }

  const endpointId = endpointObj.id ? validateCdpEndpointId(endpointObj.id) : null;
  const url = validateLoopbackCdpUrl(endpointObj.url, {
    label: endpointId ? `CDP endpoint "${endpointId}"` : "CDP endpoint URL",
  });
  const sanitizedUrl = sanitizeCdpUrl(url);
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs, DEFAULT_CDP_TIMEOUT_MS, {
    max: 300_000,
    name: "timeoutMs",
  });

  const playwright = options.playwright;
  if (!playwright?.chromium || typeof playwright.chromium.connectOverCDP !== "function") {
    throw new BrowserError(
      ERROR_CODES.BROWSER_OFFLINE,
      "Playwright chromium.connectOverCDP is unavailable. Ensure `playwright` is installed.",
    );
  }

  let browser = null;
  try {
    const connectOpts = {
      timeout: timeoutMs,
      ...(options.headers && typeof options.headers === "object" ? { headers: options.headers } : {}),
    };
    browser = await withTimeout(
      () => playwright.chromium.connectOverCDP(url, connectOpts),
      {
        timeoutMs: timeoutMs + 500,
        signal: options.signal ?? null,
        code: ERROR_CODES.TIMEOUT,
        message: `Timed out connecting to CDP endpoint ${endpointId ? `"${endpointId}" ` : ""}(${sanitizedUrl}) after ${timeoutMs}ms.`,
        retryable: true,
      },
    );
  } catch (err) {
    throw normalizeCdpConnectionError(err, { endpointId, sanitizedUrl, timeoutMs });
  }

  if (!browser) {
    throw new BrowserError(
      ERROR_CODES.BROWSER_OFFLINE,
      `CDP endpoint ${endpointId ? `"${endpointId}" ` : ""}(${sanitizedUrl}) returned an empty browser handle.`,
    );
  }

  const contexts = typeof browser.contexts === "function" ? browser.contexts() : [];
  const context = contexts[0] ?? null;
  if (!context) {
    try {
      await safeDisconnectBrowser(browser, Math.min(timeoutMs, 5_000));
    } catch {
      // ignore disconnect failure during rollback
    }
    throw new BrowserError(
      ERROR_CODES.BROWSER_OFFLINE,
      `CDP endpoint ${endpointId ? `"${endpointId}" ` : ""}(${sanitizedUrl}) exposed no default browser context.`,
    );
  }

  let disconnected = false;
  const disconnect = async ({ timeoutMs: disconnectTimeoutMs = 5_000 } = {}) => {
    if (disconnected) return { ok: true, alreadyDisconnected: true, errors: [] };
    disconnected = true;
    return safeDisconnectBrowser(browser, disconnectTimeoutMs);
  };

  return {
    browser,
    context,
    contexts,
    endpointId,
    endpointUrl: sanitizedUrl,
    channel: endpointObj.channel ?? null,
    label: endpointObj.label ?? null,
    isExternal: true,
    disconnect,
  };
}

async function safeDisconnectBrowser(browser, timeoutMs = 5_000) {
  const errors = [];
  if (!browser) return { ok: true, errors };
  if (typeof browser.isConnected === "function") {
    try {
      if (!browser.isConnected()) return { ok: true, alreadyDisconnected: true, errors };
    } catch {
      // proceed to attempt disconnect
    }
  }
  const boundMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5_000;
  // For CDP-attached browsers, Playwright's browser.close() disconnects the
  // CDP transport only; it never terminates the external browser process or
  // closes pre-existing user tabs. Prefer an explicit disconnect() when an
  // adapter/mock provides one.
  const fn =
    typeof browser.disconnect === "function"
      ? () => browser.disconnect()
      : typeof browser.close === "function"
        ? () => browser.close()
        : null;
  if (!fn) return { ok: true, errors };
  try {
    await withTimeout(fn, {
      timeoutMs: boundMs,
      message: `cdp.disconnect timed out after ${boundMs}ms`,
    });
  } catch (err) {
    errors.push(`cdp.disconnect: ${safeText(err?.message || String(err), 200)}`);
  }
  return { ok: errors.length === 0, errors };
}
