// WebUI Google OAuth login and bounded HttpOnly server-side session management.

import { constantTimeEqual, randomToken } from "../auth/crypto.mjs";
import { digest } from "../auth/owner.mjs";

export const UI_AUTH_LOGIN_PATH = "/ui/auth/login";
export const UI_AUTH_CALLBACK_PATH = "/ui/auth/callback";
export const UI_AUTH_ME_PATH = "/ui/auth/me";
export const UI_AUTH_LOGOUT_PATH = "/ui/auth/logout";

export const UI_LOGIN_COOKIE = "amcp_ui_login";
export const UI_SESSION_COOKIE = "amcp_ui_session";

const LOGIN_TTL_MS = 300_000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_PENDING_LOGINS = 64;
const MAX_SESSIONS = 32;

const stores = new WeakMap();

function getStore(authStore) {
  let state = stores.get(authStore);
  if (!state) {
    state = {
      logins: new Map(),
      sessions: new Map(),
    };
    stores.set(authStore, state);
  }
  return state;
}

function pruneExpired(state, nowMs = Date.now()) {
  for (const [key, entry] of state.logins) {
    if (entry.expires <= nowMs) state.logins.delete(key);
  }
  for (const [key, entry] of state.sessions) {
    if (entry.expiresAtMs <= nowMs) state.sessions.delete(key);
  }
}

export function parseCookies(cookieHeader) {
  const result = new Map();
  if (typeof cookieHeader !== "string" || !cookieHeader) return result;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (name && !result.has(name)) {
      result.set(name, value);
    }
  }
  return result;
}

export function isHttpsRequest(req, config) {
  if (req.socket?.encrypted) return true;
  const forwardedProto = req.headers?.["x-forwarded-proto"];
  if (typeof forwardedProto === "string") {
    const first = forwardedProto.split(",")[0]?.trim().toLowerCase();
    if (first === "https") return true;
  }
  if (config?.public_url?.startsWith("https://") && typeof req.headers?.host === "string") {
    try {
      const publicHost = new URL(config.public_url).host.toLowerCase();
      if (req.headers.host.trim().toLowerCase() === publicHost) return true;
    } catch {
      // Ignore malformed public_url here; validated elsewhere.
    }
  }
  return false;
}

function formatCookie(name, value, { maxAge, secure }) {
  const parts = [
    `${name}=${value}`,
    `Max-Age=${maxAge}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function maskEmail(email) {
  if (typeof email !== "string" || !email.trim()) return "owner";
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return "***";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (local.length <= 2) {
    return `${local[0]}***@${domain}`;
  }
  return `${local[0]}***${local.at(-1)}@${domain}`;
}

export function sanitizeReturnTo(raw) {
  if (typeof raw !== "string" || !raw) return "/ui";
  const trimmed = raw.trim();
  if (trimmed === "/ui" || trimmed === "/ui/") return trimmed;
  if (!trimmed.startsWith("/ui/") || trimmed.startsWith("//") || /[\\\r\n\0]/.test(trimmed)) {
    return "/ui";
  }
  try {
    const u = new URL(trimmed, "https://internal.invalid");
    if (u.origin !== "https://internal.invalid" || !u.pathname.startsWith("/ui")) {
      return "/ui";
    }
    return u.pathname + u.search;
  } catch {
    return "/ui";
  }
}

export function isStrictSameOrigin(req, config) {
  const origin = req.headers?.origin;
  if (typeof origin !== "string" || !origin) return false;
  if (origin === config?.public_url || (config?.allowed_origins ?? []).includes(origin)) {
    return true;
  }
  if (typeof req.headers?.host !== "string" || !req.headers.host) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.origin !== origin) return false;
  const expectedProtocol = isHttpsRequest(req, config) ? "https:" : "http:";
  const requestHost = req.headers.host.trim().toLowerCase();
  return parsed.protocol === expectedProtocol && parsed.host.toLowerCase() === requestHost;
}

export function getAuthAvailability(config, authStore) {
  const localHttpTrial = Boolean(config?.sameMachineOnly);
  const hasGoogleHelper = Boolean(
    authStore?.google &&
    typeof authStore.google.url === "function" &&
    typeof authStore.google.exchange === "function",
  );
  const publicUrl = typeof config?.public_url === "string" ? config.public_url : "";
  const validHttpsPublicUrl =
    publicUrl.startsWith("https://") &&
    URL.canParse(publicUrl) &&
    new URL(publicUrl).origin === publicUrl &&
    !publicUrl.includes("*");

  if (!hasGoogleHelper) {
    return {
      oauthAvailable: false,
      localHttpTrial,
      callbackPath: UI_AUTH_CALLBACK_PATH,
      callbackUrl: null,
      reason: "google_oauth_not_configured",
      message: "服务端尚未配置 Google OAuth 登录组件。",
    };
  }
  if (!validHttpsPublicUrl) {
    return {
      oauthAvailable: false,
      localHttpTrial,
      callbackPath: UI_AUTH_CALLBACK_PATH,
      callbackUrl: null,
      reason: "invalid_public_url",
      message: "Google OAuth 需要精确的 HTTPS public_url 作为回调域名。",
    };
  }
  return {
    oauthAvailable: true,
    localHttpTrial,
    callbackPath: UI_AUTH_CALLBACK_PATH,
    callbackUrl: `${publicUrl}${UI_AUTH_CALLBACK_PATH}`,
    reason: localHttpTrial ? "local_http_trial" : null,
    message: localHttpTrial
      ? `当前为本地 HTTP trial 模式；如需完成真实 Google 回调，请在 Google Cloud Console 配置 ${publicUrl}${UI_AUTH_CALLBACK_PATH} 并通过 HTTPS 访问。`
      : null,
  };
}

export function verifyWebUiSession(req, authStore) {
  if (!authStore) return null;
  const cookies = parseCookies(req.headers?.cookie);
  const rawToken = cookies.get(UI_SESSION_COOKIE);
  if (!rawToken || !/^[\w-]{20,256}$/.test(rawToken)) return null;

  const state = getStore(authStore);
  const nowMs = Date.now();
  pruneExpired(state, nowMs);

  const hash = digest(rawToken);
  const session = state.sessions.get(hash);
  if (!session || session.expiresAtMs <= nowMs) {
    if (session) state.sessions.delete(hash);
    return null;
  }

  return {
    mode: "webui_session",
    authType: "session",
    clientId: session.clientId,
    scopes: ["webui:read"],
    displayName: session.displayName,
    maskedEmail: session.maskedEmail,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
  };
}

function getEffectiveSessionTtlMs(config) {
  const override = Number(config?.webui_session_ttl_ms);
  if (Number.isFinite(override) && override > 0) {
    return Math.min(SESSION_TTL_MS, Math.floor(override));
  }
  return SESSION_TTL_MS;
}

function createSession(authStore, config, { email, subject }) {
  const state = getStore(authStore);
  const nowMs = Date.now();
  pruneExpired(state, nowMs);

  while (state.sessions.size >= MAX_SESSIONS) {
    const oldestKey = state.sessions.keys().next().value;
    if (oldestKey === undefined) break;
    state.sessions.delete(oldestKey);
  }

  const ttlMs = getEffectiveSessionTtlMs(config);
  const rawToken = randomToken();
  const hash = digest(rawToken);
  const masked = maskEmail(email);
  const expiresAtMs = nowMs + ttlMs;

  state.sessions.set(hash, {
    idHash: hash,
    clientId: "webui-owner",
    ownerSubHash: digest(subject),
    maskedEmail: masked,
    displayName: masked,
    createdAtMs: nowMs,
    expiresAtMs,
  });

  return {
    rawToken,
    maxAge: Math.max(1, Math.floor(ttlMs / 1000)),
    maskedEmail: masked,
    displayName: masked,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

function destroySession(req, authStore) {
  if (!authStore) return false;
  const cookies = parseCookies(req.headers?.cookie);
  const rawToken = cookies.get(UI_SESSION_COOKIE);
  if (!rawToken) return false;
  const state = getStore(authStore);
  return state.sessions.delete(digest(rawToken));
}

export function isWebUiAuthRoute(pathname) {
  return (
    pathname === UI_AUTH_LOGIN_PATH ||
    pathname === UI_AUTH_CALLBACK_PATH ||
    pathname === UI_AUTH_ME_PATH ||
    pathname === UI_AUTH_LOGOUT_PATH
  );
}

/**
 * Handle /ui/auth/* routes (login, callback, me, logout).
 * Returns true if handled.
 */
export async function handleWebUiAuthRequest(
  req,
  res,
  url,
  { config, authStore, audit, sendJson, securityHeaders },
) {
  const pathname = url.pathname;
  if (!isWebUiAuthRoute(pathname)) return false;

  const secure = isHttpsRequest(req, config);
  const baseHeaders = { ...securityHeaders, "Cache-Control": "no-store", Pragma: "no-cache" };

  if (pathname === UI_AUTH_ME_PATH) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed", message: "Use GET for /ui/auth/me." }, {
        ...baseHeaders,
        Allow: "GET, HEAD",
      });
      return true;
    }
    const availability = getAuthAvailability(config, authStore);
    const session = verifyWebUiSession(req, authStore);
    const payload = session
      ? {
          authenticated: true,
          authType: "session",
          displayName: session.displayName,
          maskedEmail: session.maskedEmail,
          expiresAt: session.expiresAt,
          oauthAvailable: availability.oauthAvailable,
          localHttpTrial: availability.localHttpTrial,
          callbackPath: availability.callbackPath,
          reason: availability.reason,
          message: availability.message,
        }
      : {
          authenticated: false,
          authType: null,
          displayName: null,
          maskedEmail: null,
          expiresAt: null,
          oauthAvailable: availability.oauthAvailable,
          localHttpTrial: availability.localHttpTrial,
          callbackPath: availability.callbackPath,
          reason: availability.reason,
          message: availability.message,
        };
    if (req.method === "HEAD") {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end();
      return true;
    }
    sendJson(res, 200, payload, baseHeaders);
    return true;
  }

  if (pathname === UI_AUTH_LOGIN_PATH) {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed", message: "Use GET for /ui/auth/login." }, {
        ...baseHeaders,
        Allow: "GET",
      });
      return true;
    }
    const availability = getAuthAvailability(config, authStore);
    if (!availability.oauthAvailable) {
      audit?.log?.({ event: "webui_auth_login_unavailable", reason: availability.reason });
      sendJson(
        res,
        503,
        {
          error: availability.reason,
          message: availability.message,
          callbackPath: availability.callbackPath,
          localHttpTrial: availability.localHttpTrial,
        },
        baseHeaders,
      );
      return true;
    }

    const stateStore = getStore(authStore);
    const nowMs = Date.now();
    pruneExpired(stateStore, nowMs);
    if (stateStore.logins.size >= MAX_PENDING_LOGINS) {
      sendJson(
        res,
        429,
        { error: "temporarily_unavailable", message: "Too many pending login attempts." },
        { ...baseHeaders, "Retry-After": "60" },
      );
      return true;
    }

    const loginState = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const browser = randomToken();
    const redirectUri = availability.callbackUrl;
    const returnTo = sanitizeReturnTo(url.searchParams.get("next"));

    stateStore.logins.set(loginState, {
      nonce,
      verifier,
      browser,
      redirectUri,
      returnTo,
      expires: nowMs + LOGIN_TTL_MS,
    });

    const location = authStore.google.url(
      { state: loginState, nonce, verifier },
      redirectUri,
    );

    audit?.log?.({ event: "webui_auth_login_start", status: 302 });
    res.writeHead(302, {
      ...baseHeaders,
      Location: location,
      "Set-Cookie": formatCookie(UI_LOGIN_COOKIE, browser, {
        maxAge: Math.floor(LOGIN_TTL_MS / 1000),
        secure,
      }),
    });
    res.end();
    return true;
  }

  if (pathname === UI_AUTH_CALLBACK_PATH) {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed", message: "Use GET for /ui/auth/callback." }, {
        ...baseHeaders,
        Allow: "GET",
      });
      return true;
    }

    const q = url.searchParams;
    const clearLoginCookie = formatCookie(UI_LOGIN_COOKIE, "", { maxAge: 0, secure });
    const deny = (reason) => {
      audit?.log?.({ event: "webui_auth_failed", reason, status: 403 });
      sendJson(
        res,
        403,
        {
          error: "access_denied",
          message: "Google 登录校验失败或当前账号不是已授权的 Owner。",
        },
        {
          ...baseHeaders,
          "Set-Cookie": clearLoginCookie,
        },
      );
      return true;
    };

    if (new Set(q.keys()).size !== q.size) return deny("duplicate_params");
    if (q.has("error")) return deny("provider_error");

    const loginState = q.get("state");
    const code = q.get("code");
    if (!loginState || !code) return deny("missing_code_or_state");

    const stateStore = getStore(authStore);
    const nowMs = Date.now();
    pruneExpired(stateStore, nowMs);

    const login = stateStore.logins.get(loginState);
    if (!login) return deny("invalid_or_expired_state");
    stateStore.logins.delete(loginState);

    const cookies = parseCookies(req.headers?.cookie);
    const browserCookie = cookies.get(UI_LOGIN_COOKIE) ?? "";
    if (
      login.expires <= nowMs ||
      !browserCookie ||
      !constantTimeEqual(browserCookie, login.browser)
    ) {
      return deny("browser_mismatch");
    }

    let subject;
    try {
      subject = await authStore.google.exchange(code, login, login.redirectUri);
    } catch {
      // Never log Google tokens, codes, remote error bodies, or identity claims.
      return deny("identity_verification_failed");
    }

    if (!subject || Date.now() >= login.expires || !authStore.pin(subject)) {
      return deny("owner_mismatch");
    }

    const ownerEmail = authStore.google?.owner?.email ?? "";
    const session = createSession(authStore, config, { email: ownerEmail, subject });
    audit?.log?.({ event: "webui_auth_login", status: 303 });
    res.writeHead(303, {
      ...baseHeaders,
      Location: login.returnTo || "/ui",
      "Set-Cookie": [
        clearLoginCookie,
        formatCookie(UI_SESSION_COOKIE, session.rawToken, {
          maxAge: session.maxAge,
          secure,
        }),
      ],
    });
    res.end();
    return true;
  }

  // POST /ui/auth/logout
  if (pathname === UI_AUTH_LOGOUT_PATH) {
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed", message: "Use POST for /ui/auth/logout." }, {
        ...baseHeaders,
        Allow: "POST",
      });
      return true;
    }
    if (!isStrictSameOrigin(req, config)) {
      audit?.log?.({
        event: "webui_auth_logout_rejected",
        reason: req.headers?.origin ? "origin_mismatch" : "missing_origin",
        status: 403,
      });
      sendJson(
        res,
        403,
        { error: "invalid_origin", message: "Same-origin Origin header is required." },
        baseHeaders,
      );
      return true;
    }

    destroySession(req, authStore);
    audit?.log?.({ event: "webui_auth_logout", status: 200 });
    sendJson(
      res,
      200,
      { ok: true, authenticated: false },
      {
        ...baseHeaders,
        "Set-Cookie": formatCookie(UI_SESSION_COOKIE, "", { maxAge: 0, secure }),
      },
    );
    return true;
  }

  return false;
}
