// Core development tools registration (Phase 2: read, write, edit, patch, glob, grep, shell).

import { z } from "zod";
import { Workspace } from "./workspace.mjs";
import { editTool, patchTool, readTool, writeTool } from "./files.mjs";
import { globTool, grepTool } from "./search.mjs";
import { ShellRunner } from "./shell.mjs";

export function registerCoreTools(server, registerAuditedTool, { config, audit, authContext = null }) {
  const workspace = new Workspace(config.work_dir, config.allow_outside_root);
  const shellRunner = new ShellRunner(workspace);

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
    handler: async (args) => writeTool(workspace, config, args),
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
    handler: async (args) => editTool(workspace, config, args),
  });

  registerAuditedTool(server, audit, {
    name: "patch",
    description:
      "Apply a multi-file '*** Begin Patch' ... '*** End Patch' envelope atomically (add, update, move, delete).",
    inputSchema: {
      patchText: z.string().describe("Full patch text enclosed by '*** Begin Patch' and '*** End Patch'."),
    },
    authContext,
    handler: async (args) => patchTool(workspace, config, args),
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
      "Execute a shell command in the workspace with timeout process-tree termination or detached background log mode.",
    inputSchema: {
      command: z.string().describe("Shell command to execute."),
      workdir: z.string().optional().describe("Optional working directory inside workspace."),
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
    },
    authContext,
    handler: async (args) => shellRunner.run(args),
  });
}
