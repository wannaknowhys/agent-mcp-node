// Cross-platform shell execution tool with process-tree timeout termination and background log mode.

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ToolError, decodeText } from "./workspace.mjs";

const IS_WIN = process.platform === "win32";
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 1_000_000;
const HEAD_BYTES = 450_000;
const TAIL_BYTES = 450_000;

let cachedShellSpec = null;

function commandExists(cmd) {
  const probe = IS_WIN ? "where" : "which";
  try {
    const res = spawnSync(probe, [cmd], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 3000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

function resolveShellSpec() {
  if (cachedShellSpec) return cachedShellSpec;

  if (IS_WIN) {
    if (commandExists("pwsh.exe")) {
      cachedShellSpec = {
        exe: "pwsh.exe",
        args: (cmd) => ["-NoProfile", "-NonInteractive", "-Command", cmd],
      };
    } else if (commandExists("powershell.exe")) {
      cachedShellSpec = {
        exe: "powershell.exe",
        args: (cmd) => ["-NoProfile", "-NonInteractive", "-Command", cmd],
      };
    } else {
      cachedShellSpec = {
        exe: process.env.COMSPEC || "cmd.exe",
        args: (cmd) => ["/d", "/s", "/c", cmd],
      };
    }
  } else {
    const envShell = process.env.SHELL;
    if (envShell && fs.existsSync(envShell)) {
      cachedShellSpec = { exe: envShell, args: (cmd) => ["-lc", cmd] };
    } else if (commandExists("bash")) {
      cachedShellSpec = { exe: "bash", args: (cmd) => ["-lc", cmd] };
    } else {
      cachedShellSpec = { exe: "/bin/sh", args: (cmd) => ["-c", cmd] };
    }
  }

  return cachedShellSpec;
}

function buildShellEnv() {
  const env = { ...process.env };
  if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = "utf-8";
  if (!env.PAGER) env.PAGER = "cat";
  if (!env.GIT_PAGER) env.GIT_PAGER = "cat";
  return env;
}

function killProcessTree(pid) {
  if (!pid) return;
  if (IS_WIN) {
    try {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      // Ignore kill errors if process already exited.
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore kill errors if process already exited.
      }
    }
  }
}

function decodeShellBuffer(buf) {
  if (!buf || buf.length === 0) return "";
  if (
    (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) ||
    (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff)
  ) {
    return decodeText(buf).text;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

/**
 * Bounded head+tail output collector: keeps full output up to MAX_OUTPUT_BYTES,
 * and once exceeded preserves the exact first HEAD_BYTES and the exact latest TAIL_BYTES.
 */
class BoundedOutputCollector {
  constructor() {
    this.totalBytes = 0;
    this.overflowed = false;
    this.allChunks = [];
    this.headBuf = null;
    this.tailChunks = [];
    this.tailBytes = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.totalBytes += chunk.length;

    if (!this.overflowed) {
      this.allChunks.push(chunk);
      if (this.totalBytes <= MAX_OUTPUT_BYTES) {
        return;
      }
      // Transition to head + rolling tail mode.
      const merged = Buffer.concat(this.allChunks);
      this.allChunks = [];
      this.overflowed = true;
      this.headBuf = merged.subarray(0, HEAD_BYTES);
      const tailSlice = merged.subarray(Math.max(HEAD_BYTES, merged.length - TAIL_BYTES));
      if (tailSlice.length > 0) {
        this.tailChunks.push(tailSlice);
        this.tailBytes = tailSlice.length;
      }
      return;
    }

    this._pushTail(chunk);
  }

  _pushTail(chunk) {
    if (chunk.length >= TAIL_BYTES) {
      this.tailChunks = [chunk.subarray(chunk.length - TAIL_BYTES)];
      this.tailBytes = TAIL_BYTES;
      return;
    }
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > TAIL_BYTES && this.tailChunks.length > 0) {
      const excess = this.tailBytes - TAIL_BYTES;
      const first = this.tailChunks[0];
      if (first.length <= excess) {
        this.tailChunks.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailChunks[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }
  }

  format() {
    if (this.totalBytes === 0) return "";
    if (!this.overflowed) {
      return decodeShellBuffer(Buffer.concat(this.allChunks));
    }
    const head = this.headBuf ?? Buffer.alloc(0);
    const tail = this.tailChunks.length > 0 ? Buffer.concat(this.tailChunks) : Buffer.alloc(0);
    const omitted = Math.max(0, this.totalBytes - head.length - tail.length);
    return `${decodeShellBuffer(head)}\n... [truncated ${omitted} bytes] ...\n${decodeShellBuffer(tail)}`;
  }
}

export class ShellRunner {
  constructor(workspace, { inflightTracker = null } = {}) {
    this.workspace = workspace;
    this.inflightTracker = inflightTracker;
  }

  resolveWorkdir(workdir) {
    const resolved = workdir
      ? this.workspace.resolve(workdir, { mustExist: true, allowRoot: true })
      : this.workspace.root;
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) {
      throw new ToolError(`workdir is not a directory: ${this.workspace.display(resolved)}`);
    }
    return resolved;
  }

  runBackground(command, cwd, inflightHandles = []) {
    const logDir = path.join(this.workspace.root, ".agent-mcp", "shell");
    fs.mkdirSync(logDir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const suffix = crypto.randomBytes(4).toString("hex");
    const logPath = path.join(logDir, `shell-${stamp}-${process.pid}-${suffix}.log`);

    const spec = resolveShellSpec();
    const env = buildShellEnv();
    const logFd = fs.openSync(logPath, "a");

    let child;
    try {
      // On Windows, libuv's DETACHED_PROCESS (detached: true) drops redirected stdio
      // for PowerShell/console apps; keep detached=false + windowsHide=true + unref().
      child = spawn(spec.exe, spec.args(command), {
        cwd,
        env,
        detached: !IS_WIN,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
      });
      child.unref();
      if (inflightHandles.length > 0) {
        this.inflightTracker?.attachShellProcess(inflightHandles, child.pid);
        const refresh = setInterval(() => {
          this.inflightTracker?.refreshShellProcess(inflightHandles, child.pid);
        }, 5000);
        refresh.unref();
        child.on("error", (err) => {
          clearInterval(refresh);
          this.inflightTracker?.finishShell(inflightHandles, { spawnError: err.message });
        });
        child.on("close", () => {
          clearInterval(refresh);
          this.inflightTracker?.refreshShellProcess(inflightHandles, child.pid);
          this.inflightTracker?.finishShell(inflightHandles, {});
        });
      }
    } catch (err) {
      if (inflightHandles.length > 0) {
        this.inflightTracker?.finishShell(inflightHandles, { spawnError: err.message });
      }
      throw err;
    } finally {
      fs.closeSync(logFd);
    }

    const text = [
      `Started background command (PID ${child.pid ?? "unknown"}).`,
      `Log: ${this.workspace.display(logPath)}`,
      `Workdir: ${this.workspace.display(cwd)}`,
      `Command: ${command}`,
      "Use the read tool on the log path to check output.",
    ].join("\n");

    return { content: [{ type: "text", text }] };
  }

  async run({ command, workdir, timeout = DEFAULT_TIMEOUT_MS, background = false }, options = {}) {
    if (typeof command !== "string" || command.trim() === "") {
      throw new ToolError("command must be a non-empty string.");
    }

    const cwd = this.resolveWorkdir(workdir);
    const admission = this.workspace.guard
      ? this.workspace.guard.assertShellAllowed({
          command,
          workdir: cwd,
          background,
          auth: options.auth ?? null,
        })
      : (this.workspace.assertShellAllowed({
          command,
          workdir: cwd,
          background,
          auth: options.auth ?? null,
        }),
        { tasks: [] });
    // Register protected-task shell executions before spawning so handoff,
    // takeover and same-client reconnect cannot create a second writer
    // while this process tree is alive.
    const inflightHandles =
      this.inflightTracker?.beginShell(admission, { workdir: cwd }) ?? [];

    if (background) {
      return this.runBackground(command, cwd, inflightHandles);
    }

    const timeoutMs = Math.max(
      1000,
      Math.min(MAX_TIMEOUT_MS, Math.trunc(Number(timeout ?? DEFAULT_TIMEOUT_MS))),
    );
    const spec = resolveShellSpec();
    const env = buildShellEnv();

    return new Promise((resolve, reject) => {
      const child = spawn(spec.exe, spec.args(command), {
        cwd,
        env,
        detached: !IS_WIN,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const collector = new BoundedOutputCollector();
      let timedOut = false;
      if (inflightHandles.length > 0) {
        this.inflightTracker?.attachShellProcess(inflightHandles, child.pid);
      }
      const refreshTimer =
        inflightHandles.length > 0
          ? setInterval(() => {
              this.inflightTracker?.refreshShellProcess(inflightHandles, child.pid);
            }, 1000)
          : null;
      refreshTimer?.unref();
      const finishInflight = (opts) => {
        if (refreshTimer) clearInterval(refreshTimer);
        if (inflightHandles.length > 0) {
          this.inflightTracker?.refreshShellProcess(inflightHandles, child.pid);
          this.inflightTracker?.finishShell(inflightHandles, opts);
        }
      };

      const onData = (chunk) => {
        collector.push(chunk);
      };

      child.stdout.on("data", onData);
      child.stderr.on("data", onData);

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
      }, timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        finishInflight({ spawnError: err.message });
        reject(new ToolError(`Failed to spawn shell: ${err.message}`));
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        finishInflight({ timedOut });
        const body = collector.format().trimEnd();
        const parts = [];
        if (body) parts.push(body);
        if (timedOut) {
          const secs = (timeoutMs / 1000).toFixed(timeoutMs % 1000 === 0 ? 0 : 1);
          parts.push(`[timed out after ${secs}s]`);
        }
        if (code !== 0 && code !== null) {
          parts.push(`[exit code: ${code}]`);
        }
        const finalText = parts.length > 0 ? parts.join("\n") : "(no output)";
        resolve({ content: [{ type: "text", text: finalText }] });
      });
    });
  }
}
