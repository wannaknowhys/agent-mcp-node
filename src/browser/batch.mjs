// Same-tab batch execution (PW-02, design §4).
//
// Steps run serially inside the manager's per-tab queue (dispatchPageAction
// is only ever called from within withTab). Limits: at most 12 steps and
// 90s total by default (design §6); callers may lower, not raise, them.
// The first failure stops the batch: later steps are reported as skipped,
// earlier side effects are not rolled back, and a step whose outcome is
// unknown (timeout on a write) is never replayed.

import { BrowserActionError, invalidArgument, registryFor } from "./refs.mjs";
import { withTimeout } from "./lifecycle.mjs";

export const BATCH_MAX_STEPS = 12;
export const BATCH_MAX_TOTAL_MS = 90000;

// Ops allowed inside a batch: page actions only. Lifecycle (launch/close),
// artifacts (screenshot/upload/download/evaluate/trace) and nested batch
// are deliberately excluded.
export const BATCH_ALLOWED_OPS = Object.freeze([
  "navigate", "back", "forward", "reload",
  "snapshot", "find", "extract",
  "click", "fill", "type", "press", "select", "hover", "scroll", "wait",
  "check", "uncheck",
]);

function errorPayload(error) {
  if (error instanceof BrowserActionError) return error.toJSON();
  if (error && typeof error.code === "string" && error.code) {
    const out = {
      code: error.code,
      message: String(error?.message ?? error).split("\n")[0].slice(0, 500),
      retryable: Boolean(error.retryable),
    };
    if (error.outcomeUnknown) out.outcomeUnknown = true;
    return out;
  }
  return {
    code: "ACTION_FAILED",
    message: String(error?.message ?? error).split("\n")[0].slice(0, 500),
    retryable: false,
  };
}

/**
 * executeBatch(params, tabContext, dispatch)
 * params: { actions: [{op, ...params} | {op, params}], maxSteps?, timeoutMs? }
 * dispatch(op, params, tabContext) is injected by actions.mjs to avoid a
 * circular import and to keep batch unit-testable in isolation.
 */
export async function executeBatch(params = {}, tabContext, dispatch) {
  if (typeof dispatch !== "function") {
    throw invalidArgument("executeBatch requires a dispatch function");
  }
  const actions = params.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    throw invalidArgument("batch requires a non-empty actions array");
  }
  const maxSteps = params.maxSteps ?? BATCH_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > BATCH_MAX_STEPS) {
    throw invalidArgument(`maxSteps must be an integer between 1 and ${BATCH_MAX_STEPS}`);
  }
  if (actions.length > maxSteps) {
    throw new BrowserActionError(
      "RESOURCE_LIMIT",
      `batch has ${actions.length} steps, limit is ${maxSteps}; split it and re-snapshot between batches`,
    );
  }
  const totalMs = params.timeoutMs ?? BATCH_MAX_TOTAL_MS;
  if (!Number.isFinite(totalMs) || totalMs < 1 || totalMs > BATCH_MAX_TOTAL_MS) {
    throw invalidArgument(`batch timeoutMs must be between 1 and ${BATCH_MAX_TOTAL_MS}`);
  }

  const startedAt = Date.now();
  const results = [];
  let failedIndex = null;

  for (let index = 0; index < actions.length; index += 1) {
    const step = actions[index];
    if (failedIndex !== null) {
      results.push({ index, op: step?.op ?? null, ok: false, skipped: true });
      continue;
    }
    if (!step || typeof step !== "object" || typeof step.op !== "string") {
      failedIndex = index;
      results.push({
        index, op: null, ok: false,
        error: { code: "INVALID_ARGUMENT", message: "Each batch step needs an op string", retryable: false },
      });
      continue;
    }
    const { op, params: nested, ...inline } = step;
    const stepParams = { ...inline, ...(nested ?? {}) };
    if (!BATCH_ALLOWED_OPS.includes(op)) {
      failedIndex = index;
      results.push({
        index, op, ok: false,
        error: {
          code: "UNSUPPORTED",
          message: `Op ${op} is not allowed in batch (allowed: ${BATCH_ALLOWED_OPS.join(", ")})`,
          retryable: false,
        },
      });
      continue;
    }
    if (stepParams.tabId !== undefined && tabContext?.tabId !== undefined
      && stepParams.tabId !== tabContext.tabId) {
      failedIndex = index;
      results.push({
        index, op, ok: false,
        error: {
          code: "INVALID_ARGUMENT",
          message: `Batch step tabId ${stepParams.tabId} differs from batch tab ${tabContext.tabId}; batch is same-tab only`,
          retryable: false,
        },
      });
      continue;
    }
    const elapsed = Date.now() - startedAt;
    const remaining = totalMs - elapsed;
    if (remaining <= 0) {
      failedIndex = index;
      results.push({
        index, op, ok: false,
        error: {
          code: "TIMEOUT",
          message: `Batch exceeded its ${totalMs}ms budget before step ${index}; remaining steps not run`,
          retryable: false,
        },
      });
      continue;
    }
    if (tabContext?.signal?.aborted) {
      failedIndex = index;
      results.push({
        index, op, ok: false,
        error: { code: "ABORTED", message: "Batch aborted before this step", retryable: false },
      });
      continue;
    }
    if (typeof tabContext?.assertValid === "function") {
      try {
        tabContext.assertValid(`batch:step-${index}:${op}`);
      } catch (error) {
        failedIndex = index;
        results.push({
          index, op, ok: false, error: errorPayload(error),
          durationMs: 0,
        });
        continue;
      }
    }
    // Cap the step's timeout by the remaining batch budget without
    // inflating configured/default timeouts when the budget is generous,
    // and without silently fixing invalid explicit values like 0.
    const isNavOp = op === "navigate" || op === "back" || op === "forward" || op === "reload";
    const configuredDefault = isNavOp
      ? (Number.isFinite(tabContext?.limits?.navTimeoutMs) && tabContext.limits.navTimeoutMs > 0 ? tabContext.limits.navTimeoutMs : 45000)
      : (Number.isFinite(tabContext?.limits?.actionTimeoutMs) && tabContext.limits.actionTimeoutMs > 0 ? tabContext.limits.actionTimeoutMs : 30000);
    const stepBudgetMs = Math.max(1, Math.floor(remaining));
    if (stepParams.timeoutMs === undefined) {
      if (stepBudgetMs < configuredDefault) stepParams.timeoutMs = stepBudgetMs;
    } else if (typeof stepParams.timeoutMs === "number" && Number.isFinite(stepParams.timeoutMs) && stepParams.timeoutMs > stepBudgetMs) {
      stepParams.timeoutMs = stepBudgetMs;
    }
    const stepStarted = Date.now();
    try {
      const result = await withTimeout(
        () => dispatch(op, stepParams, tabContext),
        {
          timeoutMs: stepBudgetMs,
          signal: tabContext?.signal ?? null,
          tabId: tabContext?.tabId,
          sessionId: tabContext?.sessionId,
          generation: registryFor(tabContext).generation(tabContext),
          message: `Batch step ${index} (${op}) exceeded remaining budget (${stepBudgetMs}ms); outcome unknown and not replayed`,
          outcomeUnknown: true,
        },
      );
      if (typeof tabContext?.assertValid === "function") {
        tabContext.assertValid(`batch:step-${index}:${op}:after`);
      }
      results.push({ index, op, ok: true, result, durationMs: Date.now() - stepStarted });
    } catch (error) {
      failedIndex = index;
      results.push({
        index, op, ok: false, error: errorPayload(error),
        durationMs: Date.now() - stepStarted,
      });
    }
  }

  const registry = registryFor(tabContext);
  return {
    tabId: tabContext?.tabId ?? null,
    generation: registry.generation(tabContext),
    ok: failedIndex === null,
    completed: results.filter((r) => r.ok).length,
    failedIndex,
    continued: false,
    results,
    durationMs: Date.now() - startedAt,
  };
}
