import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

// Resolve the native executable rather than executing task arguments through a cmd wrapper.
export function codexBinary() {
  if (process.platform !== "win32") return "codex";
  const arch = {x64:"x86_64", arm64:"aarch64"}[process.arch];
  const base = path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex");
  const exe = path.join(base, "node_modules", "@openai", "codex-win32-" + process.arch,
    "vendor", arch + "-pc-windows-msvc", "bin", "codex.exe");
  if (!arch || !existsSync(exe)) throw Error("Codex CLI native executable not found. Check the npm installation.");
  return exe;
}

export function parseModels(rows) {
  return rows.filter(m => !m.hidden && typeof m.id==="string" && /^[\w][\w.-]*$/.test(m.id)).map(m => ({
    id: m.id, default: !!m.isDefault, defaultEffort: m.defaultReasoningEffort,
    efforts: (m.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort).filter(Boolean),
    description: String(m.description ?? "").slice(0,300)
  })).filter(m => m.efforts.length);
}

// Local catalog only. Never request credentials or send an inference prompt.
export function listModels(binary = codexBinary()) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["app-server","--listen","stdio://"], {
      cwd: os.homedir(), windowsHide: true, stdio: ["pipe","pipe","ignore"]
    });
    const input = createInterface({ input: child.stdout });
    let ended = false;
    const timer = setTimeout(() => finish("Codex model discovery timed out"), 25000);
    function finish(error, value) {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      input.close();
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      if (error) reject(Error(error));
      else resolve(value);
    }
    child.once("error", () => finish("Could not start Codex CLI"));
    child.stdin.on("error", () => finish("Codex input unavailable"));
    child.once("exit", () => finish("Codex exited during model discovery"));
    const send = msg => child.stdin.write(JSON.stringify({jsonrpc:"2.0", ...msg}) + "\n");
    const rows = [];
    let next = 2;
    input.on("line", line => {
      if (ended) return;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== 1 && msg.id !== next) return;
        if (msg.error) return finish("Codex rejected catalog request");
        if (msg.id === 1) send({method:"initialized"});
        else {
          rows.push(...msg.result.data);
          if (!msg.result.nextCursor) {
            const models = parseModels(rows);
            return finish(models.length ? null : "No models with reasoning levels available", models);
          }
          if (++next > 20) return finish("Too many catalog pages");
        }
        send({id:next, method:"model/list", params:{cursor:msg.result.nextCursor ?? null, limit:100}});
      } catch { finish("Unexpected Codex catalog response"); }
    });
    send({id:1,method:"initialize",params:{clientInfo:{name:"agent_mcp",title:"Agent MCP",version:"1.0.0"}}});
  });
}
