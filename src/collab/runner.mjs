import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { codexBinary } from "./catalog.mjs";

export function runCodex(task, signal, binary = codexBinary()) {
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
    signal.throwIfAborted();
    const child = spawn(binary, args, {
      cwd:task.directory, env, windowsHide:true, shell:false, stdio:["pipe","pipe","ignore"]
    });
    let reply = "", completed = false, failed = false;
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
        if (e.type === "turn.completed") completed = true;
        if (e.type === "turn.failed") failed = true;
        if (e.type === "item.completed" && e.item?.type === "agent_message" && e.item.phase !== "commentary")
          reply = String(e.item.text).slice(0,12000);
      } catch { /* No raw events, commands or environment data on the shared board. */ }
    });
    child.stdin.on("error", () => { failed = true; });
    child.once("error", () => reject(Error("Codex CLI launch failed")));
    child.once("close", code => {
      signal.removeEventListener("abort",stop);
      if (signal.aborted) return reject(Error("Codex stopped"));
      if (code !== 0 || !completed || failed || !reply)
        return reject(Error("Codex did not complete. Check login, quota, model and sandbox locally."));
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
