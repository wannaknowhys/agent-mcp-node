// Native node:http server hosting OAuth 2.0 endpoints, /transfer routes, and dual-track /mcp transport.

import http from "node:http";
import path from "node:path";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { handleOAuthRequest } from "../auth/oauth.mjs";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "../mcp/server.mjs";
import { Workspace } from "../tools/workspace.mjs";
import { TransferStore } from "../tools/transfer.mjs";
import { ControllerManager } from "../tools/computer.mjs";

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

function buildDefaultAllowedOrigins(config, authStore) {
  const origins = new Set();
  if (config.public_url) {
    try {
      origins.add(new URL(config.public_url).origin);
    } catch {
      // Validated earlier in loadConfig.
    }
  }
  if (authStore?.clients) {
    for (const client of authStore.clients.values()) {
      for (const uri of client.redirect_uris || []) {
        try {
          origins.add(new URL(uri).origin);
        } catch {
          // Ignore malformed redirect URI.
        }
      }
    }
  }
  return origins;
}

function isAllowedOrigin(req, config, defaultOrigins) {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser clients omit Origin.
  if (!config.allowed_origins || config.allowed_origins.length === 0) {
    try {
      const parsed = new URL(origin);
      const h = parsed.hostname.toLowerCase();
      if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
      if (defaultOrigins.has(parsed.origin)) return true;
    } catch {
      return false;
    }
    return false;
  }
  return config.allowed_origins.includes("*") || config.allowed_origins.includes(origin);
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

function resolvePublicOrigin(req, config) {
  if (config.public_url) return config.public_url;
  const proto = req.headers["x-forwarded-proto"] || "http";
  const host = req.headers.host || `${config.host}:${config.port}`;
  return `${proto}://${host}`;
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
export function createHttpServer({ config, authStore, audit, controllerManager = undefined }) {
  const allowedHosts = buildAllowedHosts(config);
  const defaultOrigins = buildDefaultAllowedOrigins(config, authStore);
  const workspace = new Workspace(config.work_dir, config.allow_outside_root);
  const stagingRoot = path.join(config.dataDir, "transfer-staging");
  const transferStore = new TransferStore(workspace, stagingRoot, {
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

  const activeController =
    controllerManager !== undefined
      ? controllerManager
      : config.computer_controller
        ? new ControllerManager(config.computer_controller)
        : null;

  const server = http.createServer(async (req, res) => {
    try {
      // 1. Host header validation (DNS rebinding protection).
      if (!isAllowedHost(req, allowedHosts)) {
        sendJson(res, 421, { error: "invalid_host", message: "Host header is not allowed." });
        return;
      }

      // 2. Origin validation & CORS preflight.
      if (!isAllowedOrigin(req, config, defaultOrigins)) {
        sendJson(res, 403, { error: "invalid_origin", message: "Origin header is not allowed." });
        return;
      }
      applyCorsHeaders(req, res);

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

      // 3. Unauthenticated liveness probe (never exposes secrets).
      if (req.method === "GET" && url.pathname === "/healthz") {
        sendJson(res, 200, {
          status: "ok",
          server: SERVER_NAME,
          version: SERVER_VERSION,
        });
        return;
      }

      // 4. OAuth 2.0 discovery, authorization, token, and disabled DCR endpoints.
      const handledOAuth = await handleOAuthRequest(req, res, url, { config, authStore, audit });
      if (handledOAuth) return;

      // 5. Streamed binary transfer routes (/transfer/:tid/:fid).
      if (url.pathname.startsWith("/transfer/")) {
        const handledTransfer = await transferStore.handleHttpRequest(req, res, url.pathname, {
          authStore,
        });
        if (handledTransfer) return;
      }

      // 6. Protected MCP Streamable HTTP endpoint (/mcp).
      if (url.pathname === "/mcp") {
        const rawToken = extractBearerToken(req);
        const verified = rawToken ? authStore.verifyBearer(rawToken) : null;

        if (!verified) {
          const origin = resolvePublicOrigin(req, config);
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
              error_description: "Valid Bearer token or OAuth 2.0 access token required.",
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
        // User-Agent is used only for response-format compatibility and is never audited.
        req.auth = {
          token: verified.token,
          clientId: verified.clientId,
          scopes: verified.scopes,
          extra: {
            mode: verified.mode,
            userAgent,
          },
        };

        const mcpServer = createMcpServer({
          config,
          audit,
          authContext: { ...verified, userAgent },
          transferStore,
          controllerManager: activeController,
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
      }

      sendJson(res, 404, { error: "not_found", message: `Unknown route: ${url.pathname}` });
    } catch (err) {
      audit.log({
        event: "http_error",
        method: req.method,
        path: req.url,
        error: err?.message ?? String(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error", message: "Internal server error." });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.on("close", () => {
    transferStore.close();
    if (controllerManager === undefined) {
      activeController?.close?.();
    }
  });

  return server;
}
