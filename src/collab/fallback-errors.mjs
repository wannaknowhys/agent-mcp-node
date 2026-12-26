const kinds = new Set(["quota", "model_unavailable", "timeout", "network", "execution_failed",
  "cli_unavailable", "cancelled"]);

const codes = new Map(Object.entries({
  insufficient_quota: "quota",
  quota_exceeded: "quota",
  usage_limit_exceeded: "quota",
  usagelimitexceeded: "quota",
  model_not_found: "model_unavailable",
  model_unavailable: "model_unavailable",
  unsupported_model: "model_unavailable",
  model_not_supported: "model_unavailable",
  etimedout: "timeout",
  timeout: "timeout",
  request_timeout: "timeout",
  econnreset: "network",
  econnrefused: "network",
  eai_again: "network",
  enotfound: "network",
  enetunreach: "network",
  ehostunreach: "network",
  epipe: "network",
  network_error: "network",
  abort_err: "cancelled"
}));

export class ExecutionFailure extends Error {
  constructor(kind, {notStarted = false, retryAt} = {}) {
    if (!kinds.has(kind) || typeof notStarted !== "boolean" ||
        (retryAt !== undefined && (!Number.isSafeInteger(retryAt) || retryAt < 0))) {
      throw Error("Invalid execution failure");
    }
    super("Codex execution: " + kind);
    this.kind = kind;
    this.notStarted = notStarted;
    this.retryAt = retryAt;
  }
}

// Diagnostic strings identify a category only. They cannot certify dispatch safety.
export function classifyExecutionFailure(error) {
  if (error instanceof ExecutionFailure) return error;
  const code = typeof error?.code === "string" ? codes.get(error.code.toLowerCase()) : undefined;
  const message = (typeof error === "string" ? error : String(error?.message ?? "")).slice(0, 8192);
  let kind = code;
  if (!kind) {
    if (error?.name === "TimeoutError") kind = "timeout";
    else if (error?.name === "AbortError") kind = "cancelled";
    else if (/\b(?:insufficient.quota|quota.exceeded|quota.exhausted|usage limit (?:reached|exceeded)|hit (?:your |the )?usage limit)\b/i.test(message)) kind = "quota";
    else if (/\b(?:model.not.found|model.unavailable|unsupported.model|model is (?:unavailable|not supported)|model .*? (?:is not (?:available|supported)|does not exist))\b/i.test(message)) kind = "model_unavailable";
    else if (/\b(?:timed? out|timeout|deadline exceeded)\b/i.test(message)) kind = "timeout";
    else if (/\b(?:network (?:error|failure)|connection (?:reset|refused|closed)|stream disconnected|dns (?:error|failure)|failed to (?:connect|send request)|rate limit (?:reached|exceeded))\b/i.test(message)) kind = "network";
    else kind = "execution_failed";
  }
  return new ExecutionFailure(kind);
}
