// Tool registration: 11 base tools here + browser (registered below) +
// health (registered by the MCP server) = 13; with collaboration enabled
// the 13 collab_* tools bring the total to 26 (verified by list-tools).

import path from "node:path";
import { z } from "zod";
import { actor } from "../collab/board.mjs";
import { WorktreeWriteGuard } from "../collab/lease-guard.mjs";
import { Workspace } from "./workspace.mjs";
import { editTool, patchTool, readTool, writeTool } from "./files.mjs";
import { globTool, grepTool } from "./search.mjs";
import { ShellRunner } from "./shell.mjs";
import { createDangerousCommandGuard } from "./confirm.mjs";
import { COMPUTER_OPS, runComputerOp } from "./computer.mjs";
import { webfetchTool, websearchTool } from "./web.mjs";
import { createBrowserRuntime, registerBrowserTool } from "./browser.mjs";

const TransferFileSpecSchema = z.object({
  path: z.string().describe("Target file path inside workspace."),
  size: z.number().int().min(0).optional().describe("File size in bytes (required for upload)."),
  sha256: z.string().optional().describe("Lowercase 64-hex SHA-256 digest (required for upload)."),
});

export function registerAllTools(
  server,
  registerAuditedTool,
  {
    config, audit, authContext = null, transferStore = null,
    controllerManager = null, board = null, browserRuntime = null, dangerGuard = null,
  },
) {
  const activeBoard = board ?? authContext?.board ?? null;
  const writeGuard = activeBoard
    ? (activeBoard.writeGuard ??= new WorktreeWriteGuard(activeBoard, actor))
    : null;
  const workspace = new Workspace(config.work_dir, config.allow_outside_root, {
    guard: writeGuard,
  });
  // Production passes one runtime per HTTP server instance (shared across
  // stateless requests). Direct createMcpServer callers get a per-server
  // runtime; either way the manager launches on demand only.
  const runtime = browserRuntime ?? createBrowserRuntime({
    config, audit, board: activeBoard, workspace, writeGuard, transferStore,
  });
  runtime.bindDeps({ board: activeBoard, workspace, writeGuard, transferStore });
  const shellRunner = new ShellRunner(workspace, { inflightTracker: writeGuard });
  const commandGuard = dangerGuard ?? createDangerousCommandGuard(config, audit);

  const resolveCallAuth = (extra) => ({
    mode:
      extra?.authInfo?.extra?.mode ??
      (extra?.authInfo ? "oauth" : (authContext?.mode ?? "unknown")),
    clientId: extra?.authInfo?.clientId ?? authContext?.clientId ?? "unknown",
    family: extra?.authInfo?.extra?.family ?? authContext?.family ?? null,
  });

  // --- Phase 2: Core Development Tools ---

  registerAuditedTool(server, audit, {
    name: "read",
    description:
      "Read a text file (with 1-based offset/limit pagination), return image/audio/PDF media, or list a directory.",
    inputSchema: {
      path: z.string().describe("File or directory path (relative to workspace root or absolute)."),
      offset: z.number().int().min(1).optional().describe("1-based starting line number (default 1)."),
      limit: z.number().int().min(1).max(2000).optional().describe("Maximum lines to return (default 2000)."),
    },
    authContext,
    handler: async (args) => readTool(workspace, config, args),
  });

  registerAuditedTool(server, audit, {
    name: "write",
    description: "Create or overwrite a text file atomically (preserving existing encoding/BOM).",
    inputSchema: {
      path: z.string().describe("Target file path."),
      content: z.string().describe("Full file text content to write."),
    },
    authContext,
    handler: async (args, extra) => writeTool(workspace, config, args, { auth: resolveCallAuth(extra) }),
  });

  registerAuditedTool(server, audit, {
    name: "edit",
    description:
      "Replace an exact string in a text file, preserving newline style and encoding, and return a unified diff.",
    inputSchema: {
      path: z.string().describe("Target text file path."),
      oldString: z.string().describe("Exact substring to find and replace."),
      newString: z.string().describe("Replacement text."),
      replaceAll: z.boolean().optional().describe("Replace all occurrences when true (default false)."),
    },
    authContext,
    handler: async (args, extra) => editTool(workspace, config, args, { auth: resolveCallAuth(extra) }),
  });

  registerAuditedTool(server, audit, {
    name: "patch",
    description:
      "Apply a multi-file '*** Begin Patch' ... '*** End Patch' envelope atomically (add, update, move, delete).",
    inputSchema: {
      patchText: z.string().describe("Full patch text enclosed by '*** Begin Patch' and '*** End Patch'."),
    },
    authContext,
    handler: async (args, extra) => patchTool(workspace, config, args, { auth: resolveCallAuth(extra) }),
  });

  registerAuditedTool(server, audit, {
    name: "glob",
    description: "Find files matching a glob pattern (supports ** and brace expansion), sorted newest-first.",
    inputSchema: {
      pattern: z.string().describe("Glob pattern (e.g. 'src/**/*.mjs')."),
      path: z.string().optional().describe("Optional base directory to search."),
      hidden: z.boolean().optional().describe("Include hidden dotfiles and dot-directories (default false)."),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum matches to return (default 100)."),
    },
    authContext,
    handler: async (args) => globTool(workspace, args),
  });

  registerAuditedTool(server, audit, {
    name: "grep",
    description: "Search file contents by regex or literal text, skipping common build/VCS directories.",
    inputSchema: {
      pattern: z.string().describe("Regular expression or literal search string."),
      path: z.string().optional().describe("Optional file or directory to search."),
      include: z.string().optional().describe("Optional filename glob filter (e.g. '*.mjs')."),
      caseSensitive: z.boolean().optional().describe("Case-sensitive match (default true)."),
      literal: z.boolean().optional().describe("Treat pattern as a literal string (default false)."),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum matches to return (default 100)."),
    },
    authContext,
    handler: async (args) => grepTool(workspace, args),
  });

  registerAuditedTool(server, audit, {
    name: "shell",
    description:
      "Execute a shell command in the workspace with timeout process-tree termination or detached background log mode. " +
      (commandGuard.enabled
        ? "Commands matching the dangerous-command guard (such as delete, shutdown or format) are blocked on first call. " +
          "Show the summary to the user, get explicit approval, then retry the same command in the same working directory with the one-time confirm_code." +
          (commandGuard.popupEnabled
            ? " Desktop confirmation is also enabled. After the user approves in the popup, retry without a code."
            : "")
        : "Dangerous-command confirmation is disabled."),
    inputSchema: {
      command: z.string().describe("Shell command to execute."),
      workdir: z.string().optional().describe(
        config.allow_outside_root
          ? "Optional working directory. Relative paths start at the workspace root. Absolute paths outside the workspace are allowed."
          : "Optional working directory inside the workspace.",
      ),
      timeout: z
        .number()
        .int()
        .min(1000)
        .max(600000)
        .optional()
        .describe("Timeout in milliseconds (default 120000)."),
      background: z
        .boolean()
        .optional()
        .describe("Run detached and redirect output to a workspace log file (default false)."),
      confirm_code: z
        .string()
        .optional()
        .describe(
          commandGuard.enabled
            ? "One-time code returned by the guard. Pass it only after explicit user approval of the exact command and working directory."
            : "Ignored while dangerous-command confirmation is disabled.",
        ),
    },
    authContext,
    handler: async (args, extra) => {
      const auth = resolveCallAuth(extra);
      if (!commandGuard.enabled) return shellRunner.run(args, { auth });

      const workdir = shellRunner.resolveWorkdir(args.workdir);
      const decision = commandGuard.check({
        clientId: auth.clientId,
        family: auth.family,
        workdir,
        command: args.command,
        confirmCode: args.confirm_code ?? null,
      });
      if (!decision.allow) {
        return { isError: true, content: [{ type: "text", text: decision.text }] };
      }
      return shellRunner.run({ ...args, workdir }, { auth });
    },
  });

  // --- Phase 3: Transfer, Desktop Control & Web Tools ---

  registerAuditedTool(server, audit, {
    name: "transfer_issue",
    description:
      "Issue a short-lived bearer grant for streamed binary upload/download on /transfer/<id>/<file_id>.",
    inputSchema: {
      op: z.enum(["download", "upload"]).describe("Transfer direction."),
      files: z.array(TransferFileSpecSchema).min(1).describe("Manifest of files to transfer."),
    },
    authContext,
    handler: async (args, extra) => {
      if (!transferStore) {
        throw new Error("Transfer store is not initialized.");
      }
      const auth = resolveCallAuth(extra);
      const bindings = [];
      if (args.op === "upload") {
        for (const spec of args.files) {
          const resolved = workspace.resolve(spec.path, { mustExist: false, allowRoot: false });
          const requested = spec.path.trim();
          // Bind task-worktree uploads to task/owner/generation/canonical
          // target; ordinary paths return null and stay fully compatible.
          bindings.push(
            writeGuard
              ? writeGuard.authorizeUpload(resolved, {
                  auth,
                  requestedPath: /^~(?:[\\/]|$)/.test(requested) ? requested : path.resolve(workspace.root, requested),
                })
              : (workspace.assertWriteAllowed(resolved, { tool: "transfer_issue", auth }), null),
          );
        }
      }
      const grant = await transferStore.issue(args.op, args.files, auth.family, { bindings, audit });
      return { content: [{ type: "text", text: JSON.stringify(grant) }] };
    },
  });

  registerAuditedTool(server, audit, {
    name: "computer",
    description:
      "Drive the interactive Windows desktop through the local controller. Prefer UI Automation (uia-*) to inspect and interact with controls before falling back to screenshot + mouse coordinates. " +
      "UIA ops: uia-tree ({hwnd?, windowTitle?, maxDepth<=12, maxNodes<=2000}) reads the control tree; " +
      "uia-find ({selector, maxResults<=100}) searches matching elements; " +
      "uia-invoke ({selector}) triggers Invoke/Toggle/Select/ExpandCollapse; " +
      "uia-set-value ({selector, value}) sets ValuePattern text (password fields are never echoed and return verified=false); " +
      "uia-focus ({selector}) focuses an element. " +
      "Selector = {name?, automationId?, controlType?, hwnd?, windowTitle?} where at least one of name or automationId is required (name is exact, case-insensitive); multiple matches return an error instead of guessing. " +
      "screenshot returns image content (use as fallback when UIA cannot see a control or the controller needs upgrade); other ops return JSON.",
    inputSchema: {
      op: z.enum(COMPUTER_OPS).describe("Desktop controller operation."),
      params: z
        .record(z.string(), z.any())
        .nullable()
        .optional()
        .describe("Operation-specific arguments object; omit or null when not needed."),
    },
    authContext,
    handler: async (args, extra) =>
      runComputerOp(controllerManager, args, {
        userAgent: extra?.authInfo?.extra?.userAgent ?? authContext?.userAgent ?? "",
      }),
  });

  registerAuditedTool(server, audit, {
    name: "webfetch",
    description:
      "Fetch a URL as clean Markdown (Defuddle extraction + PDF/image pass-through), plain text, or raw HTML with SSRF protection.",
    inputSchema: {
      url: z.string().describe("HTTP or HTTPS URL to fetch."),
      format: z
        .enum(["markdown", "text", "html"])
        .optional()
        .describe("Output format (default 'markdown')."),
      timeout: z.number().min(1).max(120).optional().describe("Timeout in seconds (default 30)."),
      offset: z.number().int().min(0).optional().describe("Character offset for paginated markdown (default 0)."),
    },
    authContext,
    handler: async (args) =>
      webfetchTool(args, { allowPrivate: Boolean(config.allow_private_web) }),
  });

  registerBrowserTool(server, registerAuditedTool, { audit, runtime, authContext });

  registerAuditedTool(server, audit, {
    name: "websearch",
    description:
      "Search the web through DuckDuckGo and return ranked title, URL, and snippet results (no API key needed).",
    inputSchema: {
      query: z.string().describe("Search query string."),
      max_results: z.number().int().min(1).max(15).optional().describe("Maximum results to return (default 8)."),
      recency: z
        .enum(["day", "week", "month", "year"])
        .nullable()
        .optional()
        .describe("Optional time filter."),
      news: z.boolean().optional().describe("Bias search toward recent news articles (default false)."),
    },
    authContext,
    handler: async (args) => websearchTool(args),
  });

  return { browserRuntime: runtime, workspace, writeGuard };
}
