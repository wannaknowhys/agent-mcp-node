import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import { codexBinary } from "./catalog.mjs";

// Match the environment of runCodex (not the caller's arbitrary API keys or
// CODEX_HOME). Let Codex manage its own authentication; never open auth.json.
export function quotaEnvironment(env = process.env) {
  const result = {};
  for (const key of ["PATH","SystemRoot","WINDIR","SystemDrive","COMSPEC","PATHEXT","USERPROFILE",
    "HOMEDRIVE","HOMEPATH","HOME","LOCALAPPDATA","APPDATA","TEMP","TMP","PROGRAMDATA",
    "ProgramFiles","ProgramFiles(x86)","USERNAME","USERDOMAIN","PROCESSOR_ARCHITECTURE"]) {
    if (env[key]) result[key] = env[key];
  }
  return result;
}

const unknown = reason => ({ accountKey: undefined, usage: null, reason });
const identifier = value => typeof value === "string" && value.trim() !== "" && value.length <= 512;

// accountId is the workspace/account returned by the backend, not a display
// name or email. userId is the authenticated user returned by account/read.
// Preserve the existing fingerprint format where the old JWT subject matches.
export function accountFingerprint(accountId, userId) {
  if (!identifier(accountId) || !identifier(userId)) return undefined;
  const digest = createHash("sha256").update(`codex-account:${accountId}:${userId}`).digest("hex").slice(0, 24);
  return `codex_acct_${digest}`;
}

export function interpretQuota(before, limits, after, observedAt, finishedAt = observedAt) {
  if (before?.account?.type !== "chatgpt" || after?.account?.type !== "chatgpt" ||
      !identifier(before.userId) || before.userId !== after.userId ||
      before.account.workspaceName !== after.account.workspaceName ||
      before.account.planType !== after.account.planType) {
    return unknown("cli_account_unverifiable");
  }
  const accountKey = accountFingerprint(limits?.accountId, before.userId);
  if (!accountKey) return unknown("cli_account_unverifiable");
  // Per the generated app-server protocol, this is backend permission for
  // ordinary included usage, validated against the active account. No inference
  // from usedPercent, credits, plan, model catalog, or reset timestamps.
  if (typeof limits.ordinaryUsageAllowed !== "boolean" ||
      !Number.isSafeInteger(observedAt) || observedAt < 0 ||
      !Number.isSafeInteger(finishedAt) || finishedAt < observedAt || finishedAt - observedAt > 60000) {
    return { accountKey, usage: null, reason: "quota_permission_unavailable" };
  }
  return {
    accountKey,
    usage: { source: "quota", accountKey, observedAt,
      status: limits.ordinaryUsageAllowed ? "available" : "exhausted" },
    reason: null
  };
}

// Supported app-server JSON-RPC read methods. Probe one private stdio child,
// with no prompt, login, refresh request, credit redemption or daemon mutation.
// Bound input, duration and output; no raw RPC data or stderr in returned errors.
export function readCodexQuota({ binary, spawnProcess = spawn, clock = Date.now,
  timeoutMs = 12000, maxBytes = 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnProcess(binary ?? codexBinary(),
        ["app-server", "--listen", "stdio://", "--forced-login-method", "chatgpt"],
        { cwd: os.homedir(), env: quotaEnvironment(), windowsHide: true,
          shell: false, stdio: ["pipe", "pipe", "ignore"] });
    } catch { resolve(unknown("quota_source_unavailable")); return; }
    let finished = false, bytes = 0, buffer = "", expected = 1;
    let before, limits, observedAt;
    const timer = setTimeout(() => finish(unknown("quota_source_timeout")), timeoutMs);
    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.exitCode === null) { try { child.kill(); } catch {} }
      resolve(result);
    }
    function send(method, id, params) {
      const message = { jsonrpc: "2.0", method, ...(id === undefined ? {} : { id }),
        ...(params === undefined ? {} : { params }) };
      child.stdin.write(JSON.stringify(message) + "\n");
    }
    function handle(line) {
      let msg;
      try { msg = JSON.parse(line); }
      catch { return finish(unknown("quota_source_invalid_response")); }
      // Changes after the first account snapshot invalidate the observation.
      // Before it there is nothing to invalidate. Startup routing-ready is
      // not an account change (per protocol definition).
      if (expected > 2 && msg.method === "account/updated" && msg.params?.reason !== "workspaceRoutingReady") {
        return finish(unknown("cli_account_changed"));
      }
      if (msg.id !== expected || msg.method) return;
      if (msg.error || !msg.result || typeof msg.result !== "object") {
        return finish(unknown("quota_source_unavailable"));
      }
      switch (expected++) {
        case 1:
          send("initialized");
          send("account/read", 2, { refreshToken: false });
          break;
        case 2:
          before = msg.result;
          if (before.account?.type !== "chatgpt" || !identifier(before.userId)) {
            return finish(unknown("cli_account_unverifiable"));
          }
          send("account/rateLimits/read", 3);
          break;
        case 3:
          limits = msg.result;
          observedAt = clock();
          send("account/read", 4, { refreshToken: false });
          break;
        case 4:
          finish(interpretQuota(before, limits, msg.result, observedAt, clock()));
          break;
      }
    }
    child.once("error", () => finish(unknown("quota_source_unavailable")));
    child.once("exit", () => finish(unknown("quota_source_unavailable")));
    child.stdin.on("error", () => finish(unknown("quota_source_unavailable")));
    child.stdout.on("error", () => finish(unknown("quota_source_unavailable")));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (finished) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) return finish(unknown("quota_source_response_too_large"));
      buffer += chunk;
      let newline;
      while (!finished && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) handle(line);
      }
    });
    send("initialize", 1, { clientInfo: { name: "agent_mcp", title: "Agent MCP", version: "1.0.0" } });
  });
}

// Concurrent requests share a single in-progress observation, never a cached
// successful quota result after completion. A new read is required for retry.
export function createQuotaProvider(options = {}) {
  let pending;
  return () => {
    if (!pending) pending = readCodexQuota(options).finally(() => { pending = undefined; });
    return pending;
  };
}
