import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { codexBinary } from "./catalog.mjs";
import { redactSecrets } from "./checkpoint.mjs";
import { classifyExecutionFailure, ExecutionFailure } from "./fallback-errors.mjs";

export function runCodex(task, signal, binary, spawnProcess = spawn, hooks = null) {
  if (signal.aborted) {
    const {kind} = classifyExecutionFailure(signal.reason);
    return Promise.reject(new ExecutionFailure(kind, {notStarted: true}));
  }
  if (binary === undefined) {
    try {
      binary = codexBinary();
    } catch {
      return Promise.reject(new ExecutionFailure("cli_unavailable", {notStarted: true}));
    }
  }
  const args = ["exec","--ignore-user-config","--ephemeral","--sandbox","workspace-write",
    "--model", task.model, "--effort", task.effort,
    "-c","sandbox_workspace_write.exclude_tmpdir_env_var=true",
    "-c","sandbox_workspace_write.exclude_slash_tmp=true",
    "-c","sandbox_workspace_write.network_access=false",
    "-c","forced_login_method=\"chatgpt\"",
    "-c","approval_policy=\"never\"",
    ...(process.platform === "win32" ? ["-c",'windows.sandbox="elevated"'] : []),
    "--json","-"];
  const env = {};
  for (const key of ["PATH","SystemRoot","WINDIR","SystemDrive","COMSPEC","PATHEXT","USERPROFILE",
    "HOMEDRIVE","HOMEPATH","HOME","LOCALAPPDATA","APPDATA","TEMP","TMP","PROGRAMDATA",
    "ProgramFiles","ProgramFiles(x86)","USERNAME","USERDOMAIN","PROCESSOR_ARCHITECTURE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve,reject) => {
    const child = spawnProcess(binary, args, {
      cwd:task.directory, env, windowsHide:true, shell:false, stdio:["pipe","pipe","pipe"]
    });
    try { hooks?.onSpawn?.(child); } catch {}
    let reply = "", completed = false, failed = false;
    let diagnostic, stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", text => { stderr = (stderr + text).slice(-8192); });
    const stop = () => {
      if (!child.pid || child.exitCode !== null) return;
      if (process.platform === "win32") {
        const kill = spawn(process.env.SystemRoot + "\\System32\\taskkill.exe",
          ["/PID",String(child.pid),"/T","/F"], {windowsHide:true,stdio:"ignore"});
        kill.on("error", () => child.kill());
        kill.on("exit", code => { if (code) child.kill(); });
      } else child.kill();
    };
    signal.addEventListener("abort",stop,{once:true});
    const lines = createInterface({input:child.stdout});
    lines.on("line", line => {
      try {
        const e = JSON.parse(line);
        try { hooks?.onActivity?.({ type: e.type, at: Date.now() }); } catch {}
        if (e.type === "turn.completed") completed = true;
        if (e.type === "turn.failed") failed = true;
        if (
          e.type === "turn.completed" ||
          e.type === "turn.failed" ||
          (e.type === "item.completed" && ["agent_message", "file_change", "command_execution"].includes(e.item?.type))
        ) {
          try {
            const safeEvent =
              e.type === "item.completed"
                ? {
                    type: e.type,
                    item: {
                      type: e.item.type,
                      ...(typeof e.item.text === "string" ? { text: redactSecrets(e.item.text).slice(0, 500) } : {}),
                    },
                  }
                : {
                    type: e.type,
                    ...(typeof e.summary === "string" ? { summary: redactSecrets(e.summary).slice(0, 500) } : {}),
                    ...(e.error ? { error: redactSecrets(typeof e.error === "string" ? e.error : String(e.error.message ?? e.error.code ?? "error")).slice(0, 300) } : {}),
                  };
            hooks?.onEvent?.(safeEvent);
          } catch {}
        }
        if (e.type === "turn.failed" || e.type === "error") {
          const info = e.error ?? e;
          const failure = classifyExecutionFailure({
            code: info.code ?? info.codex_error_info ?? info.codexErrorInfo,
            message: info.message
          });
          if (!diagnostic || failure.kind !== "execution_failed") diagnostic = failure;
        }
        if (e.type === "item.completed" && e.item?.type === "agent_message" && e.item.phase !== "commentary")
          reply = redactSecrets(String(e.item.text).slice(0, 12000));
      } catch { /* No raw events, commands or environment data on the shared board. */ }
    });
    child.stdin.on("error", () => { failed = true; });
    child.once("error", error => {
      try { hooks?.onExit?.({ code: null, pid: child.pid ?? null, error }); } catch {}
      // ENOENT can refer to the working directory as well as the executable.
      const missingCli = error.code === "ENOENT" && error.path === binary &&
        typeof task.directory === "string" && existsSync(task.directory);
      const kind = missingCli ? "cli_unavailable" : classifyExecutionFailure(error).kind;
      reject(new ExecutionFailure(kind, {notStarted: !child.pid}));
    });
    child.once("close", code => {
      signal.removeEventListener("abort",stop);
      try { hooks?.onExit?.({ code, pid: child.pid ?? null }); } catch {}
      if (signal.aborted) return reject(new ExecutionFailure(classifyExecutionFailure(signal.reason).kind));
      if (code !== 0 || !completed || failed || !reply) {
        const failure = diagnostic?.kind !== "execution_failed" && diagnostic
          ? diagnostic : classifyExecutionFailure(stderr);
        return reject(failure);
      }
      resolve(reply);
    });
    child.stdin.end([
      "Work only in this task worktree. Do not touch other projects, production, credentials or services.",
      "No git commits, merge, push, deployment, external MCP, or delegation. Leave local changes for review.",
      "Summarize changes, tests and remaining problems. Do not include private content or credentials.",
      "User task:", task.title, task.prompt
    ].join("\n"));
  });
}
