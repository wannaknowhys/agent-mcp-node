// MCP server factory and audited tool registration helper.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { registerAllTools } from "../tools/index.mjs";
import { registerCollaboration, policy } from "../collab/tools.mjs";

import { SERVER_NAME, SERVER_VERSION } from "../version.mjs";
export { SERVER_NAME, SERVER_VERSION };
export { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";

/**
 * Register a tool with automatic timing and redacted JSONL audit logging.
 */
export function registerAuditedTool(server, audit, { name, description, inputSchema, handler, authContext = null }) {
  server.registerTool(
    name,
    {
      description,
      inputSchema,
    },
    async (args, extra) => {
      const startedAt = Date.now();
      const authInfo = extra?.authInfo ?? null;
      const clientId = authInfo?.clientId ?? authContext?.clientId ?? "unknown";
      const authMode = authInfo?.extra?.mode ?? authContext?.mode ?? "unknown";

      try {
        const result = await handler(args ?? {}, extra);
        audit.log({
          event: "tool_call",
          tool: name,
          ok: !result?.isError,
          duration_ms: Date.now() - startedAt,
          client_id: clientId,
          auth_mode: authMode,
          argument_count: Object.keys(args ?? {}).length,
        });
        return result;
      } catch (err) {
        audit.log({
          event: "tool_call",
          tool: name,
          ok: false,
          duration_ms: Date.now() - startedAt,
          client_id: clientId,
          auth_mode: authMode,
          argument_count: Object.keys(args ?? {}).length,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Error in ${name}: ${err?.message ?? String(err)}`,
            },
          ],
        };
      }
    },
  );
}

/**
 * Create a configured McpServer instance (per-request in stateless mode).
 */
export function createMcpServer({
  config,
  audit,
  authContext = null,
  transferStore = null,
  controllerManager = null,
  board = null,
  browserRuntime = null,
  dangerGuard = null,
}) {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      ...(board ? { instructions: policy } : {}),
    },
  );

  // Built-in diagnostic tool (verifies MCP transport + owner OAuth).
  registerAuditedTool(server, audit, {
    name: "health",
    description: "Check MCP server health, version, and active authentication mode.",
    inputSchema: {
      echo: z.string().optional().describe("Optional message to echo back."),
    },
    authContext,
    handler: async (args, extra) => {
      const authInfo = extra?.authInfo ?? null;
      const payload = {
        status: "ok",
        server: SERVER_NAME,
        version: SERVER_VERSION,
        node: process.version,
        platform: process.platform,
        stateless: config.stateless,
        collaboration: board ? "agent-mcp-node" : false,
        // Status only: health never launches the browser (PW-04).
        browser: browserRuntime
          ? browserRuntime.statusSummary()
          : { enabled: config.browser_enabled !== false, state: "idle" },
        auth_mode: authInfo?.extra?.mode ?? authContext?.mode ?? "unknown",
        client_id: authInfo?.clientId ?? authContext?.clientId ?? "unknown",
        timestamp: new Date().toISOString(),
      };
      if (args.echo !== undefined) {
        payload.echo = args.echo;
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  });

  // Register Phase 2 + Phase 3 tools (incl. the single browser tool; the
  // HTTP layer passes one shared runtime across stateless requests).
  const registered = registerAllTools(server, registerAuditedTool, {
    config,
    audit,
    authContext,
    transferStore,
    controllerManager,
    board,
    browserRuntime,
    dangerGuard,
  });
  server.browserRuntime = registered?.browserRuntime ?? browserRuntime;

  if (board) registerCollaboration(board,server,registerAuditedTool,audit,authContext);
  return server;
}
