// Native node:http server hosting OAuth 2.0 endpoints, /transfer routes, and owner-only /mcp transport.

import http from "node:http";
import { Board, actor } from "../collab/board.mjs";
import { attachIntegration } from "../collab/integration.mjs";
import { WorktreeWriteGuard } from "../collab/lease-guard.mjs";
import { sameMachinePeer } from "./trial.mjs";
import path from "node:path";
import { handleOAuthRequest } from "../auth/oauth.mjs";
import { Workspace } from "../tools/workspace.mjs";
import { TransferStore } from "../tools/transfer.mjs";
import { ControllerManager } from "../tools/computer.mjs";
import { createReadinessReporter } from "../readiness.mjs";
import { createShutdownCoordinator } from "../shutdown.mjs";
import { handleWebUiRequest } from "../webui/routes.mjs";
import { createBrowserRuntime } from "../tools/browser.mjs";
import { createDangerousCommandGuard } from "../tools/confirm.mjs";

function buildAllowedHosts(config) {
  const hosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
  if (config.host && config.host !== "0.0.0.0" && config.host !== "::") {
    hosts.add(config.host.toLowerCase());
  }
  if (config.public_url) {
    try {
      hosts.add(new URL(config.public_url).hostname.toLowerCase());
    } catch {
      // Validated earlier in loadConfig.
    }
  }
  for (const h of config.allowed_hosts || []) {
    hosts.add(h.toLowerCase());
  }
  return hosts;
}

function extractHostname(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end !== -1 ? trimmed.slice(0, end + 1) : trimmed;
  }
  const colon = trimmed.indexOf(":");
  return colon !== -1 ? trimmed.slice(0, colon) : trimmed;
}

function isAllowedHost(req, allowedHosts) {
  const hostHeader = req.headers.host;
  if (!hostHeader) return false;
  const hostname = extractHostname(hostHeader);
  if (allowedHosts.has("*") || allowedHosts.has(hostname) || allowedHosts.has(hostHeader.toLowerCase())) {
    return true;
  }
  return false;
}

function isAllowedOrigin(req, config) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (origin === config.public_url || (config.allowed_origins ?? []).includes(origin)) {
    return true;
  }
  if (typeof origin !== "string" || !req.headers.host || typeof req.headers.host !== "string") {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.origin !== origin) return false;
  const expectedProtocol = req.socket?.encrypted ? "https:" : "http:";
  const requestHost = req.headers.host.trim().toLowerCase();
  return parsed.protocol === expectedProtocol && parsed.host.toLowerCase() === requestHost;
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Range",
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Mcp-Session-Id, WWW-Authenticate, X-File-Sha256, X-File-Size, Content-Range",
  );
}

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Create the native HTTP server (not yet listening).
 */
export function createHttpServer({
  config,
  authStore,
  audit,
  controllerManager = undefined,
  readiness = undefined,
  shutdown = undefined,
  instanceId = undefined,
  adminDesktopExpected = false,
  browserRuntime = undefined,
  // Internal/test injection seam forwarded to attachIntegration (e.g. a
  // deterministic getQuotaObservation). Production callers omit it, so the
  // real Codex quota provider is used; it is never populated from requests.
  collaborationOptions = undefined,
}) {
  const allowedHosts = buildAllowedHosts(config);
  if (!config.public_url || config.public_url !== authStore.issuer) throw new Error("Invalid OAuth issuer");
  const workspace = new Workspace(config.work_dir, config.allow_outside_root);
  // Keep pending confirmations across stateless calls to this server.
  const dangerGuard = createDangerousCommandGuard(config, audit);
  // One shared guard instance binds uploads at issue time, registers them
  // in-flight, and revalidates lease generation synchronously at commit.
  const stagingRoot = path.join(config.dataDir, "transfer-staging");
  const board = config.collaboration === true ? new Board(config) : null;
  let transferStore, activeController, activeBrowserRuntime;
  try {
    const writeGuard = board ? (board.writeGuard ??= new WorktreeWriteGuard(board, actor)) : null;
    if (writeGuard) workspace.setGuard(writeGuard);
    transferStore = new TransferStore(workspace, stagingRoot, {
      uploadGuard: writeGuard,
      max_file_bytes: config.transfer_max_file_bytes,
      max_bundle_bytes: config.transfer_max_bundle_bytes,
      max_files: config.transfer_max_files,
      min_rate_bps: config.transfer_min_rate_bps,
      idle_timeout_s: config.transfer_idle_timeout_s,
      ttl_base_s: config.transfer_ttl_base_s,
      ttl_min_s: config.transfer_ttl_min_s,
      ttl_max_s: config.transfer_ttl_max_s,
      ttl_margin: config.transfer_ttl_margin,
    });

    activeController =
      controllerManager !== undefined
        ? controllerManager
        : config.computer_controller
          ? new ControllerManager(config.computer_controller)
          : null;

    // One BrowserManager for this HTTP server instance, shared across
    // stateless MCP requests (design §2). Construction never launches a
    // browser; launch is on demand via the browser tool.
    activeBrowserRuntime = browserRuntime !== undefined
      ? browserRuntime
      : createBrowserRuntime({
          config, audit, board, workspace,
          writeGuard: board?.writeGuard ?? null, transferStore,
        });
    activeBrowserRuntime?.bindDeps?.({
      board, workspace, writeGuard: board?.writeGuard ?? null, transferStore,
    });
  } catch (error) {
    try { transferStore?.close(); } finally { board?.close(); }
    throw error;
  }

  const activeShutdown =
    shutdown ??
    createShutdownCoordinator({
      // Drain waits for real browser operations too, including ones whose
      // MCP client already disconnected (manager in-flight count).
      getActiveJobs: () =>
        (board?.countActiveWork() ?? 0) + (activeBrowserRuntime?.inFlightCount() ?? 0),
    });

  const activeReadiness =
    readiness ??
    createReadinessReporter({
      ...(instanceId ? { instanceId } : {}),
      config,
      authStore,
      board,
      controllerManager: activeController,
      browserRuntime: activeBrowserRuntime,
      adminDesktopExpected,
      isDraining: () => activeShutdown.isDraining(),
      inFlightCount: () => activeShutdown.inFlightCount(),
    });

  const server = http.createServer(async (req, res) => {
    try {
      if (board && !server.collaborationReady) {
        sendJson(res, 503, { error: "collaboration_starting" });
        return;
      }
      // Log before any peer, Host or Origin check. Never retain incoming URLs or headers.
      const consent = req.url?.split("?", 1)[0] === "/oauth/consent";
      const rejectAtEntry = (status, payload) => {
        if (consent) audit.log({ event: "consent_rejected", port: config.port, status, reason: payload.error });
        sendJson(res, status, payload);
      };
      if (consent) {
        const method = ["POST", "GET", "OPTIONS"].includes(req.method) ? req.method : "other";
        audit.log({ event: "consent_received", port: config.port, method });
      }
      // The trial accepts only local TCP peers, regardless of forwarding headers.
      if (config.sameMachineOnly && !sameMachinePeer(req.socket.remoteAddress, config.host)) {
        rejectAtEntry(403, { error: "local_peer_required" });
        return;
      }
      // 1. Host header validation (DNS rebinding protection).
      if (!isAllowedHost(req, allowedHosts)) {
        rejectAtEntry(421, { error: "invalid_host", message: "Host header is not allowed." });
        return;
      }

      // 2. Origin validation & CORS preflight.
      if (!isAllowedOrigin(req, config)) {
        rejectAtEntry(403, { error: "invalid_origin", message: "Origin header is not allowed." });
        return;
      }
      applyCorsHeaders(req, res);

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

      // 3. Unauthenticated liveness & readiness probes (never expose secrets).
      if (req.method === "GET" && url.pathname === "/healthz") {
        const { statusCode, body } = activeReadiness.healthResponse();
        sendJson(res, statusCode, body);
        return;
      }
      if (req.method === "GET" && url.pathname === "/readyz") {
        const { statusCode, body } = await (activeReadiness.probeReadyResponse?.() ?? activeReadiness.readyResponse());
        sendJson(res, statusCode, body);
        return;
      }

      // 4. OAuth 2.0 discovery, authorization, token, and DCR endpoints.
      const handledOAuth = await handleOAuthRequest(req, res, url, { config, authStore, audit });
      if (handledOAuth) return;

      // 5. Streamed binary transfer routes (/transfer/:tid/:fid).
      if (url.pathname.startsWith("/transfer/")) {
        const releaseTransfer = activeShutdown.beginRequest();
        if (!releaseTransfer) {
          sendJson(res, 503, { error: "server_draining", message: "Server is draining for restart." });
          return;
        }
        try {
          const handledTransfer = await transferStore.handleHttpRequest(req, res, url.pathname, {
            authStore,
          });
          if (handledTransfer) return;
        } finally {
          releaseTransfer();
        }
      }

      // 6. Protected MCP Streamable HTTP endpoint (/mcp).
      if (url.pathname === "/mcp") {
        const releaseMcp = activeShutdown.beginRequest();
        if (!releaseMcp) {
          sendJson(res, 503, { error: "server_draining", message: "Server is draining for restart." });
          return;
        }
        try {
          const rawToken = extractBearerToken(req);
          const verified = rawToken ? authStore.verifyBearer(rawToken) : null;

          if (!verified) {
            const origin = config.public_url;
            const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource`;
            audit.log({
              event: "mcp_auth_failed",
              method: req.method,
              path: url.pathname,
              reason: rawToken ? "invalid_token" : "missing_token",
            });
            sendJson(
              res,
              401,
              {
                error: "unauthorized",
                error_description: "Google owner OAuth access token required.",
              },
              {
                "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
              },
            );
            return;
          }

          const userAgent =
            typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";

          // Attach AuthInfo so McpServer tool handlers receive verified auth context.
          // User-Agent is used only for response-format compatibility and is not audited.
          req.auth = {
            token: verified.token,
            clientId: verified.clientId,
            scopes: verified.scopes,
            extra: {
              mode: verified.mode,
              family: verified.family,
              userAgent,
            },
          };

          const { createMcpServer, NodeStreamableHTTPServerTransport } = await import("../mcp/server.mjs");
          const mcpServer = createMcpServer({
            config,
            audit,
            authContext: { ...verified, userAgent, board },
            transferStore,
            controllerManager: activeController,
            board,
            browserRuntime: activeBrowserRuntime,
            dangerGuard,
          });
          const transport = new NodeStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: config.json_response,
          });

          res.on("close", () => {
            transport.close().catch(() => {});
            mcpServer.close().catch(() => {});
          });

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res);
          return;
        } finally { releaseMcp(); }
      }

      // 7. Read-only WebUI (/ui, /api/board, /api/tasks/:id, /api/overview).
      const handledWebUi = await handleWebUiRequest(req, res, url, {
        config,
        authStore,
        board,
        audit,
        readiness: activeReadiness,
        shutdown: activeShutdown,
        sendJson,
      });
      if (handledWebUi) return;

      sendJson(res, 404, { error: "not_found", message: `Unknown route: ${url.pathname}` });
    } catch (err) {
      audit.log({
        event: "http_error",
        method: req.method,
        status: 500,
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error", message: "Internal server error." });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.readiness = activeReadiness;
  server.shutdown = activeShutdown;
  server.board = board;
  server.browserRuntime = activeBrowserRuntime;
  server.browserManager = activeBrowserRuntime?.manager ?? null;

  // The listening event is synchronous before any request can be processed.
  // Keep this hook ahead of callers' listen callbacks.
  server.collaborationReady = !board;
  server.collaborationInstanceId = board?.instance.id ?? null;
  const dispose = () => {
    // Close only browser resources this server created/owns. Drain has
    // already waited for in-flight operations on the graceful path; the
    // runtime close is idempotent with the shutdown coordinator's call.
    try { activeBrowserRuntime?.close({ drain: false }).catch(() => {}); } catch { /* ignore */ }
    try { transferStore.close(); } finally { board?.close(); }
  };
  const onBindError = () => dispose();
  server.once("error", onBindError);
  server.once("listening", () => {
    server.off("error", onBindError);
    if (!board) return;
    try {
      const integration = attachIntegration(board, collaborationOptions ?? {});
      board.recoverStartup({ inspector: integration.tracker.inspector });
      server.collaborationReady = true;
    } catch (error) {
      server.close();
      server.emit("error", error);
    }
  });
  server.on("close", () => {
    server.collaborationReady = false;
    dispose();
  });

  return server;
}
