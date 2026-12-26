// Page evaluate (PW-03, design §5): explicit JS execution in the page
// context with a hard timeout and a bounded serialized result. A timeout or
// abort means the outcome is unknown; the expression is never replayed.

import { BrowserArtifactError, invalidArgument, redactText } from "./diagnostic.mjs";

export const DEFAULT_EVALUATE_TIMEOUT_MS = 30000;
export const DEFAULT_MAX_RESULT_CHARS = 65536;
export const MAX_RESULT_CHARS = 262144;

function serializeResult(value, maxChars) {
  if (value === undefined) return { value: null, undefined: true, serializedChars: 0, truncated: false };
  let json;
  try {
    json = JSON.stringify(value, (key, v) => {
      if (typeof v === "bigint") return `${v}n`;
      if (typeof v === "function") return `[function ${v.name || "anonymous"}]`;
      return v;
    });
  } catch (err) {
    return {
      value: null, unserializable: true,
      preview: redactText(String(value), 500),
      serializedChars: null, truncated: true,
      note: `result is not JSON-serializable: ${redactText(err?.message ?? String(err), 200)}`,
    };
  }
  if (json === undefined) {
    return { value: null, unserializable: true, preview: redactText(String(value), 500), serializedChars: null, truncated: true };
  }
  if (json.length > maxChars) {
    return {
      value: null, truncated: true, serializedChars: json.length,
      preview: json.slice(0, maxChars),
      note: `serialized result is ${json.length} chars, over the ${maxChars}-char limit; preview only`,
    };
  }
  return { value: JSON.parse(json), serializedChars: json.length, truncated: false };
}

export async function runEvaluate(page, params = {}, { signal = null, defaultTimeoutMs = DEFAULT_EVALUATE_TIMEOUT_MS } = {}) {
  if (!page || typeof page.evaluate !== "function") {
    throw new BrowserArtifactError("BROWSER_OFFLINE", "evaluate requires a Page with .evaluate()");
  }
  const expression = params.expression;
  if (typeof expression !== "string" || !expression.trim()) {
    throw invalidArgument("evaluate requires a non-empty expression string");
  }
  if (expression.length > 100000) throw invalidArgument("expression exceeds 100000 chars");
  const fallbackTimeout = Number.isFinite(defaultTimeoutMs) && defaultTimeoutMs > 0
    ? Math.floor(defaultTimeoutMs)
    : DEFAULT_EVALUATE_TIMEOUT_MS;
  const timeoutMs = params.timeoutMs ?? fallbackTimeout;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 300000) {
    throw invalidArgument("timeoutMs must be a number between 1 and 300000 (0/infinite waits are rejected)");
  }
  const maxResultChars = params.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  if (!Number.isInteger(maxResultChars) || maxResultChars < 100 || maxResultChars > MAX_RESULT_CHARS) {
    throw invalidArgument(`maxResultChars must be an integer between 100 and ${MAX_RESULT_CHARS}`);
  }
  if (params.arg !== undefined) {
    let argJson;
    try { argJson = JSON.stringify(params.arg); } catch {
      throw invalidArgument("evaluate arg must be JSON-serializable");
    }
    if (argJson && argJson.length > MAX_RESULT_CHARS) throw invalidArgument("evaluate arg is too large");
  }
  if (signal?.aborted) throw new BrowserArtifactError("ABORTED", "evaluate aborted before it started");

  // Exactly one page.evaluate call. With an arg, wrap so both an expression
  // ("1+1") and a function expression ("x => x + 1") work.
  const call = params.arg === undefined
    ? page.evaluate(expression)
    : page.evaluate(
        (payload) => {
          // eslint-disable-next-line no-eval
          const evaluated = (0, eval)(payload.expression);
          return typeof evaluated === "function" ? evaluated(payload.arg) : evaluated;
        },
        { expression, arg: params.arg },
      );

  let timer = null;
  let onAbort = null;
  const guards = [
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new BrowserArtifactError(
        "TIMEOUT",
        `evaluate did not finish within ${timeoutMs}ms; outcome unknown and not replayed`,
        { outcomeUnknown: true },
      )), timeoutMs);
      timer.unref?.();
    }),
  ];
  if (signal) {
    guards.push(new Promise((_, reject) => {
      onAbort = () => reject(new BrowserArtifactError(
        "ABORTED", "evaluate aborted; outcome unknown and not replayed", { outcomeUnknown: true },
      ));
      signal.addEventListener("abort", onAbort, { once: true });
    }));
  }
  try {
    const value = await Promise.race([call, ...guards]);
    return serializeResult(value, maxResultChars);
  } catch (err) {
    if (err instanceof BrowserArtifactError) throw err;
    throw new BrowserArtifactError(
      "ACTION_OUTCOME_UNKNOWN",
      `evaluate failed: ${redactText(err?.message ?? String(err), 500)}`,
      { outcomeUnknown: true, cause: err },
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener?.("abort", onAbort);
    // Avoid an unhandled rejection if the page call settles after timeout.
    Promise.resolve(call).catch(() => {});
  }
}
