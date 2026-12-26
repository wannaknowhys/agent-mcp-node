import { createHash, randomUUID } from "node:crypto";
import { redactSecrets } from "./checkpoint.mjs";
import { classifyExecutionFailure } from "./fallback-errors.mjs";
import { FallbackQueue, taskIdPattern } from "./queue.mjs";
import { permitsMcpEvaluation, selectFallbackRoute } from "./routing.mjs";
import { leaseState } from "./lease.mjs";
import { quotaStatus } from "./usage.mjs";

const option = /^[A-Za-z0-9_][\w.-]{0,119}$/;
const liveStates = ["claimed", "running", "failed", "stopped", "interrupted", "review"];
const uncertainStates = ["running", "failed", "stopped", "interrupted"];

function fields(input, allowed) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !allowed.includes(key))) throw Error("Invalid fallback parameters");
}

function integer(value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw Error("Invalid fallback limit");
  return value;
}

function validOption(value) {
  return typeof value === "string" && option.test(value);
}

function taskSpec(task) {
  const {execution = "auto", model = "auto", reasoningEffort = "auto"} = task.spec ?? {};
  if (!["auto", "codex", "mcp"].includes(execution) || !validOption(model) || !validOption(reasoningEffort)) {
    throw Error("Invalid task execution restrictions");
  }
  return {execution, model, reasoningEffort};
}

function validCandidate(model) {
  if (!validOption(model?.id) ||
      (model.available !== undefined && typeof model.available !== "boolean") ||
      (model.tier !== undefined && !["efficient", "strong"].includes(model.tier))) return false;
  if (model.efforts === undefined) return model.available === false;
  return Array.isArray(model.efforts) && model.efforts.length <= 32 &&
    (model.available === false || model.efforts.length > 0) && model.efforts.every(validOption);
}

function capabilities(context) {
  fields(context, ["accountKey", "cli", "models", "usage"]);
  const {accountKey, cli = "unknown", models = [], usage} = context;
  const validAccount = accountKey === undefined ? cli === "unavailable"
    : validOption(accountKey) && accountKey !== "unknown";
  if (!validAccount ||
      !["available", "unavailable", "unknown"].includes(cli) || !Array.isArray(models) ||
      models.length > 512 || !models.every(validCandidate) ||
      new Set(models.map(model => model.id)).size !== models.length) {
    throw Error("Invalid fallback capabilities");
  }
  const account = accountKey === undefined ? undefined : createHash("sha256").update(accountKey).digest("hex");
  return {accountKey, account, cli, models, usage};
}

function checkAccount(entry, runtime) {
  if (entry?.account && runtime.account && entry.account !== runtime.account) throw Error("CLI account changed");
}

function sanitizeDiag(val) {
  return typeof val === "string" ? redactSecrets(val) : val;
}

function status(entry) {
  if (!entry) return {state: "idle"};
  const {state, attempt, model, effort, kind, retryAt, reason} = entry;
  return {state, attempt, model, effort, kind: sanitizeDiag(kind), retryAt, reason: sanitizeDiag(reason)};
}

function taskStatus(task, entry, now = null) {
  const base = !entry && uncertainStates.includes(task.state)
    ? {state: "blocked", reason: "legacy_execution_unknown"}
    : status(entry);
  if (now === null) return base;
  const ls = leaseState(task, now);
  return {
    ...base,
    taskState: task.state,
    leaseState: ls,
    // Waiting is only pollable with an active lease on a live,
    // non-interrupted task; expired/interrupted/unknown stay explicit.
    actionable: base.state === "waiting" && ls === "active" &&
      task.state !== "interrupted" && liveStates.includes(task.state),
  };
}

function transition(entry, changes) {
  const merged = {...entry, retryAt: undefined, lease: undefined, reason: undefined, ...changes};
  if (typeof merged.reason === "string") merged.reason = redactSecrets(merged.reason);
  if (typeof merged.kind === "string") merged.kind = redactSecrets(merged.kind);
  return {entry: merged, value: status(merged)};
}

function dispatch(entry, route) {
  const lease = randomUUID();
  const next = transition(entry, {...route, state: "running", attempt: entry.attempt + 1, lease,
    quotaSince: undefined});
  next.value.dispatch = {lease, model: route.model, effort: route.effort};
  return next;
}

function cliUnavailable(entry, spec) {
  const allowed = permitsMcpEvaluation(spec);
  return transition(entry, {kind: "cli_unavailable",
    state: allowed ? "evaluate_mcp" : "stopped",
    reason: allowed ? "owner_evaluation_required" : "user_restrictions"});
}

export class Fallback {
  constructor(db, {now = Date.now, maxRetries = 2, baseDelayMs = 1000, maxDelayMs = 30000} = {}) {
    if (typeof now !== "function") throw Error("Invalid fallback clock");
    this.now = now;
    this.maxRetries = integer(maxRetries, 0, 10);
    this.maxDelayMs = integer(maxDelayMs, 1, 3600000);
    this.baseDelayMs = integer(baseDelayMs, 1, this.maxDelayMs);
    this.queue = new FallbackQueue(db);
  }

  time() {
    return integer(this.now(), 0, Number.MAX_SAFE_INTEGER - 3600000);
  }

  start(auth, request, context) {
    fields(request, ["id", "rev", "complexity", "difficulty", "model", "effort"]);
    const {complexity, difficulty = "standard", model, effort} = request;
    if (complexity !== "complex" || !["standard", "high"].includes(difficulty) ||
        !validOption(model) || !validOption(effort)) throw Error("Invalid Codex fallback assignment");
    const runtime = capabilities(context);
    return this.queue.forTask(auth, request, (task, entry, active) => {
      if (entry) {
        checkAccount(entry, runtime);
        if (entry.initialModel !== model || entry.initialEffort !== effort || entry.difficulty !== difficulty) {
          throw Error("Fallback already started with different assignment parameters");
        }
        return {value: status(entry)};
      }
      if (!["claimed", "review"].includes(task.state)) throw Error("Task requires review before fallback");
      const spec = taskSpec(task);
      if (spec.execution === "mcp" || (spec.model !== "auto" && spec.model !== model) ||
          (spec.reasoningEffort !== "auto" && spec.reasoningEffort !== effort)) {
        throw Error("Conflicting task execution restrictions");
      }
      const bound = {account: runtime.account, attempt: 0, model, effort, difficulty, excluded: [],
        initialModel: model, initialEffort: effort};
      if (runtime.cli === "unavailable") return cliUnavailable(bound, spec);
      const now = this.time();
      const quota = quotaStatus(runtime.usage, runtime.accountKey, now);
      if (quota.status === "exhausted") {
        return transition(bound, {state: "waiting", kind: "quota", quotaSince: runtime.usage.observedAt,
          retryAt: Math.max(now + this.baseDelayMs, quota.resetAt ?? 0)});
      }
      if (runtime.cli !== "available") throw Error("Initial CLI route must have verified capabilities");
      const candidate = runtime.models.find(item => item.id === model && item.available === true);
      const unavailable = runtime.models.find(item => item.id === model && item.available === false);
      if (unavailable) {
        if (spec.model !== "auto") {
          return transition(bound, {state: "stopped", kind: "model_unavailable", reason: "user_restrictions"});
        }
        return transition(bound, {state: "waiting", kind: "model_unavailable", excluded: [model],
          retryAt: now + this.baseDelayMs});
      }
      if (!candidate?.efforts.includes(effort)) throw Error("Initial CLI route must have verified capabilities");
      return active() >= 3 ? {value: {state: "capacity"}} : dispatch(bound, {model, effort});
    });
  }

  finish(auth, request) {
    fields(request, ["id", "rev", "lease", "outcome", "error"]);
    const {lease, outcome, error} = request;
    if (typeof lease !== "string" || !taskIdPattern.test(lease) ||
        !["success", "failure"].includes(outcome) || (outcome === "success") !== (error === undefined)) {
      throw Error("Invalid fallback outcome");
    }
    return this.queue.forTask(auth, request, (task, entry) => {
      if (entry?.state !== "running" || entry.lease !== lease) throw Error("Current dispatch lease required");
      if (outcome === "success") return transition(entry, {state: "succeeded", kind: undefined});
      const {kind, notStarted, retryAt} = classifyExecutionFailure(error);
      const spec = taskSpec(task);
      if (!notStarted) return transition(entry, {state: "blocked", kind, retryAt, reason: "execution_unknown"});
      if (kind === "cli_unavailable") return cliUnavailable(entry, spec);
      if (kind === "cancelled" || kind === "execution_failed") return transition(entry, {state: "stopped", kind});
      if (kind === "model_unavailable" && spec.model !== "auto") {
        return transition(entry, {state: "stopped", kind, reason: "user_restrictions"});
      }
      if (entry.attempt > this.maxRetries) return transition(entry, {state: "stopped", kind, reason: "retry_limit"});
      const delay = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (entry.attempt - 1));
      const now = this.time();
      return transition(entry, {state: "waiting", kind,
        retryAt: Math.max(now + delay, retryAt ?? 0),
        quotaSince: kind === "quota" ? now : entry.quotaSince,
        excluded: kind === "model_unavailable" ? [...entry.excluded, entry.model] : entry.excluded});
    });
  }

  poll(auth, request, context) {
    fields(request, ["id", "rev"]);
    const runtime = capabilities(context);
    return this.queue.forTask(auth, request, (task, entry, active) => {
      checkAccount(entry, runtime);
      if (entry?.state !== "waiting") return {value: taskStatus(task, entry, this.time())};
      if (!liveStates.includes(task.state)) throw Error("Task unavailable");
      const now = this.time();
      if (now < entry.retryAt) return {value: status(entry)};
      const spec = taskSpec(task);
      if (runtime.cli === "unavailable") return cliUnavailable(entry, spec);
      if (spec.execution === "mcp") return cliUnavailable(entry, spec);
      const quota = quotaStatus(runtime.usage, runtime.accountKey, now);
      const defer = (reason, due = 0, extra = {}) => transition(entry, {state: "waiting", reason,
        retryAt: Math.max(now + this.baseDelayMs, due), ...extra});
      // A quota failure discovered during ANY retry (e.g. model or network
      // failure) must persist the gate. A later unknown read cannot clear it.
      if (quota.status === "exhausted") return defer("quota_exhausted", quota.resetAt,
        {quotaSince: Math.max(entry.quotaSince ?? 0, runtime.usage.observedAt)});
      if ((entry.kind === "quota" || entry.quotaSince !== undefined) &&
          (quota.status !== "available" || runtime.usage.observedAt <= (entry.quotaSince ?? now))) {
        return defer("quota_unknown");
      }
      if (runtime.cli !== "available") return defer("cli_status_unknown");
      if (entry.attempt > this.maxRetries) {
        return transition(entry, {state: "stopped", reason: "retry_limit"});
      }
      const same = runtime.models.find(item => item.available === true && item.id === entry.model &&
        item.efforts.includes(entry.effort));
      const keep = same && !entry.excluded.includes(entry.model) &&
        (spec.model === "auto" || spec.model === entry.model) &&
        (spec.reasoningEffort === "auto" || spec.reasoningEffort === entry.effort);
      const route = keep ? {model: entry.model, effort: entry.effort}
        : selectFallbackRoute({spec, difficulty: entry.difficulty, models: runtime.models, excluded: entry.excluded});
      if (!route) return defer("no_supported_route");
      if (active() >= 3) return defer("capacity");
      return dispatch(entry, route);
    });
  }

  status(auth, request) {
    fields(request, ["id", "rev"]);
    return this.queue.forTask(auth, request, (task, entry) => ({value: taskStatus(task, entry, this.time())}));
  }

  ready(auth, limit = 25) {
    return this.queue.ready(auth, this.time(), integer(limit, 1, 100));
  }

  cancel(auth, request) {
    fields(request, ["id", "rev"]);
    return this.queue.forTask(auth, request, (_, entry) => {
      if (entry?.state !== "waiting") throw Error("Only waiting fallback can be cancelled");
      return transition(entry, {state: "stopped", kind: "cancelled"});
    });
  }

  // Operations staff must verify the original execution stopped and the
  // assignee reviewed the worktree. Releases capacity without duplicate replay,
  // and optionally transitions retryable failures to bounded waiting or MCP evaluation.
  reconcile(auth, request, afterChange=null) {
    fields(request, ["id", "rev", "executionStopped", "worktreeReviewed", "nextAction"]);
    if (request.executionStopped !== true || request.worktreeReviewed !== true) {
      throw Error("Confirm execution stopped and worktree reviewed");
    }
    const nextAction = request.nextAction ?? "stop";
    if (!["stop", "wait", "evaluate_mcp"].includes(nextAction)) {
      throw Error("Invalid reconcile nextAction");
    }
    return this.queue.forTask(auth, request, (task, entry) => {
      const recoverable = ["claimed", "interrupted", "failed", "stopped", "review"].includes(task.state);
      if (entry?.state !== "blocked" && !(entry?.state === "running" && recoverable)) {
        throw Error("Task has no recoverable execution");
      }
      const spec = taskSpec(task);
      if (nextAction === "evaluate_mcp") {
        return cliUnavailable(entry, spec);
      }
      if (nextAction === "wait") {
        const kind = entry.kind ?? "execution_failed";
        if (spec.execution === "mcp") {
          return cliUnavailable(entry, spec);
        }
        if (kind === "cli_unavailable") {
          return cliUnavailable(entry, spec);
        }
        if (kind === "cancelled" || kind === "execution_failed") {
          return transition(entry, {state: "stopped", kind, reason: "manually_reconciled"});
        }
        if (kind === "model_unavailable" && spec.model !== "auto") {
          return transition(entry, {state: "stopped", kind, reason: "user_restrictions"});
        }
        if (entry.attempt > this.maxRetries) {
          return transition(entry, {state: "stopped", kind, reason: "retry_limit"});
        }
        const delay = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.max(0, entry.attempt - 1));
        const now = this.time();
        return transition(entry, {
          state: "waiting",
          kind,
          reason: "reconciled_for_retry",
          retryAt: Math.max(now + delay, entry.retryAt ?? 0),
          quotaSince: kind === "quota" ? now : entry.quotaSince,
          excluded: kind === "model_unavailable" ? [...entry.excluded, entry.model] : entry.excluded,
        });
      }
      return transition(entry, {state: "stopped", reason: "manually_reconciled"});
    }, afterChange);
  }
}
