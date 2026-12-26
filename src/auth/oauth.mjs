import { randomToken } from "./crypto.mjs";
import { CALLBACK, digest } from "./owner.mjs";

const COOKIE = "__Host-agent-mcp-node";
const COOKIE_FLAGS = "; Path=/; HttpOnly; Secure; SameSite=Lax";
const TTL = 300_000;
const REVIEW = "/oauth/review";
const CONTINUE = "/oauth/continue";
const META = "/.well-known/oauth-authorization-server";
const PROTECTED = "/.well-known/oauth-protected-resource";
const ROUTES = new Set([META, "/.well-known/openid-configuration", PROTECTED, PROTECTED + "/mcp",
  "/register", "/authorize", CALLBACK, REVIEW, "/oauth/consent", CONTINUE, "/token"]);

// Count attempts at the socket boundary. Never trust arbitrary forwarding headers.
// A reverse proxy may share a bucket, so keep /token generous while still bounding floods.
const buckets = new WeakMap();
function limited(store, req, path) {
  const window = Math.floor(Date.now() / 60000);
  let bucket = buckets.get(store);
  if (bucket?.window !== window) {
    bucket = { window, counts: new Map() };
    buckets.set(store, bucket);
  }
  const key = path + "|" + req.socket.remoteAddress;
  const attempts = (bucket.counts.get(key) ?? 0) + 1;
  if (attempts === 1 && bucket.counts.size >= 1024) return true;
  bucket.counts.set(key, attempts);
  return attempts > (path === "/register" ? 20 : path === "/token" ? 120 : 60);
}

function escapeHtml(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

async function body(req, json = false) {
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== (json ? "application/json" : "application/x-www-form-urlencoded")) return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > 16384) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (json) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  const params = new URLSearchParams(raw);
  return new Set(params.keys()).size === params.size ? params : null;
}

function take(store, key, req) {
  const item = store.pending.get(key);
  const cookies = (req.headers.cookie ?? "").split(";").map(c => c.trim());
  if (!item || item.expires <= Date.now() || !cookies.includes(COOKIE + "=" + item.browser)) return null;
  store.pending.delete(key);
  return item;
}

// A clean review URL prevents the Google code and state from becoming a same-origin Referer.
function browserKey(stage, req) {
  const part = (req.headers.cookie ?? "").split(";").map(c => c.trim()).find(c => c.startsWith(COOKIE + "="));
  return part ? stage + ":" + digest(part.slice(COOKIE.length + 1)) : "";
}

function clientName(redirect) {
  let host = "";
  try { host = new URL(redirect).hostname; } catch { /* registered redirects are valid URLs */ }
  if (host === "agent.meta.ai" || host.endsWith(".meta.ai")) return "Muse";
  if (/^oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com$/.test(host)) return "Gemini";
  if (host === "chatgpt.com") return "ChatGPT";
  return "客户端";
}

function returnPage(res, approved, redirect) {
  const name = clientName(redirect);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="0;url=${CONTINUE}">
<title>返回 ${name}</title><h1>${approved ? `已确认授权，正在返回 ${name}` : `已拒绝授权，正在返回 ${name}`}</h1>
<p>若没有自动跳转，请点击 <a href="${CONTINUE}">返回 ${name}</a>。请勿重复提交上一页的表单。</p></html>`);
  return true;
}

function consent(res, redirect, csrf, client) {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  // client_name is self-reported at registration and unverified: a second
  // registration on an allowlisted callback domain can claim any name, so it
  // is shown only as a recognition aid next to the exact callback and the
  // registration id (the id `manage.mjs list` shows for revocation).
  const reported = client?.name
    ? `<p>客户端自报名称（未经验证）：<strong>${escapeHtml(client.name)}</strong></p>` : "";
  const registration = client?.id
    ? `<p>注册 ID：<code>${escapeHtml(client.id)}</code></p>` : "";
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Personal Agent MCP</title><h1>允许此连接控制电脑？</h1>
<p>请确认你刚刚主动发起了连接，并核对以下回调地址。</p><p><code>${escapeHtml(redirect)}</code></p>
${reported}${registration}
<p>此授权允许查看屏幕、操作键鼠、读写文件和运行系统命令，有效期最长 30 天。</p>
<form method="post" action="/oauth/consent"><input type="hidden" name="csrf" value="${csrf}">
<button name="decision" value="deny">拒绝</button>
<button name="decision" value="allow">确认授权</button></form></html>`);
  return true;
}

export async function handleOAuthRequest(req, res, url, { authStore: store, audit }) {
  const path = url.pathname;
  if (!ROUTES.has(path)) return false;
  const { issuer, resource } = store;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  const browserFlow = path === "/authorize" || path.startsWith("/oauth/");
  res.setHeader("Referrer-Policy", browserFlow ? "same-origin" : "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Only constant outcome codes are logged. Do not expose them to unauthenticated callers.
  let outcome;
  res.once("finish", () => audit.log({ event: "oauth", path, status: res.statusCode,
    ...(outcome ? { outcome } : {}) }));
  function json(value, status = 200) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(value));
    return true;
  }
  const fail = (error, status = 400) => json({ error }, status);
  function redirect(location, status) {
    res.writeHead(status, { Location: location });
    res.end();
    return true;
  }
  const post = ["/register", "/oauth/consent", "/token"].includes(path);
  if (req.method !== (post ? "POST" : "GET")) return fail("invalid_request", 405);

  if (path.startsWith(PROTECTED)) return json({
    resource, authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: ["mcp"],
  });
  if (path.startsWith("/.well-known/")) return json({
    issuer, authorization_response_iss_parameter_supported: true, authorization_endpoint: issuer + "/authorize",
    registration_endpoint: issuer + "/register", token_endpoint: issuer + "/token",
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], scopes_supported: ["mcp"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
  });

  if ((path === "/register" || path === "/authorize" || path === "/token") && limited(store, req, path)) {
    res.setHeader("Retry-After", "60");
    return fail("temporarily_unavailable", 429);
  }
  if (path === "/register") {
    const result = store.register(await body(req, true));
    if (result.error) return fail(result.error, result.error === "temporarily_unavailable" ? 429 : 400);
    return json(result, 201);
  }

  if (path !== "/oauth/consent") store.prune();
  const q = url.searchParams;
  if (new Set(q.keys()).size !== q.size) return fail("invalid_request");
  if (path === "/authorize" || path === "/token") {
    const p = post ? await body(req) : q;
    if (!p) return fail("invalid_request");
    if (p.has("resource") && p.get("resource") !== resource) return fail("invalid_target");
    if (p.get("scope") && p.get("scope") !== "mcp") return fail("invalid_scope");
    if (post) {
      const clientId = store.authenticate(p, req.headers.authorization);
      if (!clientId) return fail("invalid_client", 401);
      if (!["authorization_code", "refresh_token"].includes(p.get("grant_type"))) return fail("unsupported_grant_type");
      const { pair, outcome: exchangeOutcome } = store.exchangeDetailed(clientId, p);
      // Constant outcome code for the audit log only (e.g.
      // refresh_replay_family_revoked); callers still see plain invalid_grant.
      outcome = exchangeOutcome;
      return pair ? json(pair) : fail("invalid_grant");
    }
    const clientId = q.get("client_id");
    const client = store.client(clientId);
    if (!client) return fail("invalid_client");
    const target = q.get("redirect_uri");
    const challenge = q.get("code_challenge");
    const state = q.get("state") || "";
    if (!client.redirects.includes(target) || state.length > 2048 || q.get("response_type") !== "code" ||
        q.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge)) return fail("invalid_request");
    if (store.pending.size >= 256) return fail("temporarily_unavailable", 429);
    const login = { state: randomToken(), nonce: randomToken(), verifier: randomToken(), browser: randomToken(),
      clientId, redirect: target, challenge, clientState: state, expires: Date.now() + TTL };
    store.pending.set("login:" + login.state, login);
    res.setHeader("Set-Cookie", COOKIE + "=" + login.browser + "; Max-Age=300" + COOKIE_FLAGS);
    return redirect(store.google.url(login), 302);
  }

  if (path === CALLBACK) {
    const login = take(store, "login:" + q.get("state"), req);
    if (!login || !q.get("code") || q.has("error")) return fail("access_denied", 403);
    let subject;
    try {
      subject = await store.google.exchange(q.get("code"), login);
    } catch {
      // Never log Google tokens, codes, remote error bodies or identity claims.
      return fail("access_denied", 403);
    }
    if (Date.now() >= login.expires || !store.pin(subject)) return fail("access_denied", 403);
    store.pending.set("review:" + digest(login.browser), login);
    return redirect(REVIEW, 303);
  }

  if (path === REVIEW) {
    const login = take(store, browserKey("review", req), req);
    if (!login) return fail("access_denied", 403);
    // A client revoked locally after the Google callback must not reach a
    // consent page; re-read the registration instead of trusting the login.
    const client = store.client(login.clientId);
    if (!client?.redirects.includes(login.redirect)) return fail("access_denied", 403);
    const csrf = randomToken();
    store.pending.set("consent:" + csrf, login);
    return consent(res, login.redirect, csrf, client);
  }

  if (path === CONTINUE) {
    // Only a previously verified POST can create this short-lived, one-use handoff.
    // No code, state or callback address is accepted from this request.
    if (q.size || req.headers["sec-fetch-site"] === "cross-site") return fail("access_denied", 403);
    const ticket = take(store, browserKey("return", req), req);
    if (!ticket || !store.client(ticket.clientId)?.redirects.includes(ticket.redirect)) return fail("access_denied", 403);
    outcome = ticket.approved ? "approved_return" : "declined_return";
    return finish(ticket, ticket.approved);
  }

  function deny(reason) {
    outcome = reason;
    return fail("access_denied", 403);
  }
  if (req.headers.origin !== issuer) return deny(req.headers.origin ? "origin_mismatch" : "missing_origin");
  const form = await body(req);
  if (!form) return deny("invalid_form");
  if (!form.get("csrf")) return deny("missing_csrf");
  const key = "consent:" + form.get("csrf");
  const pending = store.pending.get(key);
  if (!pending) {
    // A double click can only redisplay a still-pending return page in the same
    // browser. Never approve again, change a decision, issue a code or extend expiry.
    const ticket = store.pending.get(browserKey("return", req));
    if (ticket && ticket.expires > Date.now() && ticket.formHash === digest(form.get("csrf")) &&
        form.get("decision") === (ticket.approved ? "allow" : "deny")) {
      outcome = "duplicate_return_page";
      return returnPage(res, ticket.approved, ticket.redirect);
    }
    return deny("unknown_or_spent");
  }
  if (pending.expires <= Date.now()) {
    store.pending.delete(key);
    return deny("expired");
  }
  const login = take(store, key, req);
  if (!login) return deny("browser_mismatch");
  if (!store.client(login.clientId)?.redirects.includes(login.redirect)) return deny("invalid_client_redirect");
  const approved = form.get("decision") === "allow";
  outcome = approved ? "approved" : "declined";
  // Complete the POST on our own origin for every registered client. A direct
  // cross-origin 303 from the form POST is not reliably followed by client
  // popups (observed with both Muse and Gemini); a new top-level GET via
  // /oauth/continue returns to the registered client instead, without a
  // cross-origin form submission or raw codes in HTML.
  const { browser, clientId, redirect: target, clientState, challenge } = login;
  store.pending.set("return:" + digest(browser), {
    browser, clientId, redirect: target, clientState, challenge, approved, formHash: digest(form.get("csrf")),
    expires: Math.min(Date.now() + 60000, login.expires),
  });
  return returnPage(res, approved, target);

  function finish(login, approved) {
    const target = new URL(login.redirect);
    target.searchParams.set("iss", issuer);
    if (login.clientState) target.searchParams.set("state", login.clientState);
    if (approved) {
      const code = "amcp-code-" + randomToken();
      store.codes.set(digest(code), { clientId: login.clientId, redirect: login.redirect,
        challenge: login.challenge, expires: Date.now() + TTL });
      target.searchParams.set("code", code);
    } else {
      target.searchParams.set("error", "access_denied");
    }
    res.setHeader("Set-Cookie", COOKIE + "=; Max-Age=0" + COOKIE_FLAGS);
    return redirect(target.href, 302);
  }
}
