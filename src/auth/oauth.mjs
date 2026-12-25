// Static OAuth 2.0 endpoints for MCP (DCR intentionally disabled).
// Supports RFC 9728 protected-resource metadata, RFC 8414 authorization-server
// metadata, /authorize (with password + CSRF + PKCE S256), and /token.

import { verifyPkceS256 } from "./crypto.mjs";

const MAX_FORM_BYTES = 16 * 1024;

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(res, status, html, { formActionOrigin = "" } = {}) {
  const formAction = formActionOrigin ? `'self' ${formActionOrigin}` : "'self'";
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'`,
    "Content-Length": Buffer.byteLength(html),
  });
  res.end(html);
}

async function readFormBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_FORM_BYTES) {
      throw new Error("Form body too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return new URLSearchParams(raw);
}

function parseBasicAuth(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = header.match(/^basic\s+(.+)$/i);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1].trim(), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx === -1) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return null;
  }
}

function normalizeIp(ip) {
  if (typeof ip !== "string") return "";
  const trimmed = ip.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) return trimmed.slice(7);
  return trimmed;
}

function isTrustedProxy(remoteAddr, trustedProxies) {
  if (!Array.isArray(trustedProxies) || trustedProxies.length === 0) return false;
  const norm = normalizeIp(remoteAddr);
  const isLoopback = norm === "127.0.0.1" || norm === "::1";
  for (const entry of trustedProxies) {
    const t = normalizeIp(entry);
    if (t === "*" || (t === "loopback" && isLoopback) || t === norm) {
      return true;
    }
  }
  return false;
}

function getClientIp(req, config) {
  const remoteRaw = req.socket?.remoteAddress || "unknown";
  const remote = normalizeIp(remoteRaw) || "unknown";
  const trusted = config?.trusted_proxies;
  if (isTrustedProxy(remote, trusted)) {
    const fwd = req.headers["x-forwarded-for"];
    if (typeof fwd === "string" && fwd.trim()) {
      const chain = fwd.split(",").map((s) => normalizeIp(s)).filter(Boolean);
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        if (!isTrustedProxy(chain[i], trusted)) {
          return chain[i];
        }
      }
      if (chain.length > 0) return chain[0];
    }
  }
  return remote;
}

function getIssuer(config, req) {
  if (config.public_url) return config.public_url;
  const host = req.headers.host || `${config.host}:${config.port}`;
  return `http://${host}`;
}

function renderLoginPage({ clientName, redirectHost, csrfToken, errorMessage = "" }) {
  const errBlock = errorMessage
    ? `<div class="err">${escapeHtml(errorMessage)}</div>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize MCP Access</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 380px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; color: #94a3b8; margin: 0 0 18px; line-height: 1.5; }
  .meta { background: #0f172a; border-radius: 8px; padding: 10px 12px; font-size: 12px; margin-bottom: 18px; word-break: break-all; }
  label { display: block; font-size: 13px; margin-bottom: 6px; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; }
  button { width: 100%; margin-top: 16px; padding: 10px 14px; border: 0; border-radius: 8px; background: #3b82f6; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #2563eb; }
  .err { background: #450a0a; border: 1px solid #dc2626; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
</style>
</head>
<body>
  <div class="card">
    <h1>Authorize MCP Client</h1>
    <p>Enter your admin password to grant host MCP access.</p>
    <div class="meta">
      <div><strong>Client:</strong> ${escapeHtml(clientName)}</div>
      <div><strong>Callback:</strong> ${escapeHtml(redirectHost)}</div>
    </div>
    ${errBlock}
    <form method="POST" action="/authorize">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <label for="password">Admin Password</label>
      <input id="password" name="password" type="password" required autofocus autocomplete="current-password">
      <button type="submit">Approve &amp; Connect</button>
    </form>
  </div>
</body>
</html>`;
}

/**
 * Handle OAuth 2.0 metadata, /authorize, and /token routes.
 * Returns true if the request was handled, false otherwise.
 */
export async function handleOAuthRequest(req, res, url, { config, authStore, audit }) {
  const pathname = url.pathname;
  const issuer = getIssuer(config, req);

  // RFC 9728 Protected Resource Metadata
  if (
    req.method === "GET" &&
    (pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp")
  ) {
    sendJson(res, 200, {
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    });
    return true;
  }

  // RFC 8414 Authorization Server Metadata (DCR intentionally omitted)
  if (
    req.method === "GET" &&
    (pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/openid-configuration")
  ) {
    sendJson(res, 200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp"],
    });
    return true;
  }

  // GET /authorize
  if (req.method === "GET" && pathname === "/authorize") {
    if (!authStore.hasOAuthEnabled()) {
      sendJson(res, 503, { error: "server_error", error_description: "OAuth is not configured on this server." });
      return true;
    }

    const ip = getClientIp(req, config);
    const getLimit = authStore.checkAuthorizeGetLimit(ip);
    if (!getLimit.allowed) {
      audit.log({ event: "oauth_authorize_get_rate_limited", ip });
      sendJson(
        res,
        429,
        { error: "temporarily_unavailable", error_description: "Too many authorization requests. Try again later." },
        { "Retry-After": String(Math.max(1, getLimit.retryAfterS)) },
      );
      return true;
    }

    const responseType = url.searchParams.get("response_type");
    const clientId = url.searchParams.get("client_id") || "";
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    const state = url.searchParams.get("state") || "";
    const codeChallenge = url.searchParams.get("code_challenge") || "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
    const scope = url.searchParams.get("scope") || "mcp";

    const client = authStore.getClient(clientId);
    if (!client) {
      sendJson(res, 400, { error: "invalid_client", error_description: "Unknown client_id." });
      return true;
    }
    if (!authStore.isAllowedRedirectUri(client, redirectUri)) {
      sendJson(res, 400, { error: "invalid_request", error_description: "redirect_uri is not in allowlist." });
      return true;
    }
    if (responseType !== "code") {
      sendJson(res, 400, { error: "unsupported_response_type", error_description: "Only response_type=code is supported." });
      return true;
    }
    if (codeChallengeMethod !== "S256" || !codeChallenge) {
      sendJson(res, 400, { error: "invalid_request", error_description: "PKCE S256 code_challenge is required." });
      return true;
    }

    const csrfToken = authStore.createPendingAuthorization({
      clientId: client.client_id,
      clientName: client.name,
      redirectUri,
      state,
      codeChallenge,
      scope,
    });

    const redirectHost = new URL(redirectUri).origin;
    sendHtml(
      res,
      200,
      renderLoginPage({ clientName: client.name, redirectHost, csrfToken }),
      { formActionOrigin: redirectHost },
    );
    return true;
  }

  // POST /authorize
  if (req.method === "POST" && pathname === "/authorize") {
    const ip = getClientIp(req, config);
    const limit = authStore.checkRateLimit(ip);
    if (!limit.allowed) {
      audit.log({ event: "oauth_authorize_rate_limited", ip });
      sendJson(
        res,
        429,
        { error: "temporarily_unavailable", error_description: "Too many failed login attempts. Try again later." },
        { "Retry-After": String(Math.max(1, limit.retryAfterS)) },
      );
      return true;
    }

    let form;
    try {
      form = await readFormBody(req);
    } catch {
      sendJson(res, 400, { error: "invalid_request", error_description: "Invalid form payload." });
      return true;
    }

    const csrfToken = form.get("csrf_token") || "";
    const password = form.get("password") || "";
    const pending = authStore.consumePendingAuthorization(csrfToken);
    if (!pending) {
      sendHtml(res, 400, renderLoginPage({
        clientName: "Unknown",
        redirectHost: "-",
        csrfToken: "",
        errorMessage: "Authorization session expired. Please restart login from your MCP client.",
      }));
      return true;
    }

    const slot = authStore.reserveLoginSlot(ip);
    if (!slot.allowed) {
      // Restore CSRF token so a legitimately rate-limited user doesn't lose state unnecessarily.
      audit.log({ event: "oauth_authorize_rate_limited", ip });
      sendJson(
        res,
        429,
        { error: "temporarily_unavailable", error_description: "Too many concurrent or failed login attempts. Try again later." },
        { "Retry-After": String(Math.max(1, slot.retryAfterS)) },
      );
      return true;
    }

    let ok = false;
    try {
      ok = await authStore.verifyAdminPassword(password);
    } finally {
      slot.release(!ok);
    }

    if (!ok) {
      audit.log({ event: "oauth_authorize_failed", clientId: pending.clientId, ip });
      // Re-issue a fresh CSRF token so the user can retry without restarting the flow
      const nextCsrf = authStore.createPendingAuthorization(pending);
      const redirectHost = new URL(pending.redirectUri).origin;
      sendHtml(
        res,
        401,
        renderLoginPage({
          clientName: pending.clientName,
          redirectHost,
          csrfToken: nextCsrf,
          errorMessage: "Invalid password.",
        }),
        { formActionOrigin: redirectHost },
      );
      return true;
    }

    const code = authStore.issueAuthCode({
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
    });
    audit.log({ event: "oauth_authorize_approved", clientId: pending.clientId, ip });

    const target = new URL(pending.redirectUri);
    target.searchParams.set("code", code);
    if (pending.state) target.searchParams.set("state", pending.state);

    res.writeHead(302, {
      Location: target.toString(),
      "Cache-Control": "no-store",
    });
    res.end();
    return true;
  }

  // POST /token
  if (req.method === "POST" && pathname === "/token") {
    const ip = getClientIp(req, config);
    const tokenLimit = authStore.checkTokenRateLimit(ip);
    if (!tokenLimit.allowed) {
      audit.log({ event: "oauth_token_rate_limited", ip });
      sendJson(
        res,
        429,
        { error: "temporarily_unavailable", error_description: "Too many token requests. Try again later." },
        { "Retry-After": String(Math.max(1, tokenLimit.retryAfterS)) },
      );
      return true;
    }

    let form;
    try {
      form = await readFormBody(req);
    } catch {
      sendJson(res, 400, { error: "invalid_request", error_description: "Malformed token request body." });
      return true;
    }

    const basic = parseBasicAuth(req);
    const clientId = basic?.clientId || form.get("client_id") || "";
    const clientSecret = basic?.clientSecret || form.get("client_secret") || "";

    if (!authStore.verifyClientSecret(clientId, clientSecret)) {
      audit.log({ event: "oauth_token_invalid_client", clientId });
      sendJson(res, 401, { error: "invalid_client", error_description: "Invalid client credentials." });
      return true;
    }

    const grantType = form.get("grant_type") || "";
    if (grantType === "authorization_code") {
      const code = form.get("code") || "";
      const redirectUri = form.get("redirect_uri") || "";
      const codeVerifier = form.get("code_verifier") || "";

      const rec = authStore.consumeAuthCode(code);
      if (!rec || rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
        audit.log({ event: "oauth_token_invalid_grant", clientId, grantType });
        sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired authorization code." });
        return true;
      }
      if (!verifyPkceS256(codeVerifier, rec.codeChallenge)) {
        audit.log({ event: "oauth_token_pkce_failed", clientId });
        sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed." });
        return true;
      }

      const tokenResponse = authStore.issueTokenPair({ clientId, scope: rec.scope });
      audit.log({ event: "oauth_token_issued", clientId, grantType });
      sendJson(res, 200, tokenResponse);
      return true;
    }

    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token") || "";
      const tokenResponse = authStore.refreshAccessToken({ clientId, refreshToken });
      if (!tokenResponse) {
        audit.log({ event: "oauth_refresh_invalid", clientId });
        sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh_token." });
        return true;
      }
      audit.log({ event: "oauth_token_refreshed", clientId });
      sendJson(res, 200, tokenResponse);
      return true;
    }

    sendJson(res, 400, { error: "unsupported_grant_type", error_description: `Unsupported grant_type: ${grantType}` });
    return true;
  }

  // Explicitly reject Dynamic Client Registration (DCR is disabled by design).
  if (pathname === "/register") {
    audit.log({ event: "oauth_dcr_rejected", method: req.method });
    sendJson(res, 403, {
      error: "access_denied",
      error_description: "Dynamic Client Registration is disabled. Configure static clients in secrets/oauth-clients.json.",
    });
    return true;
  }

  return false;
}
