// Read-only sanitized aggregator for fallback queue, Codex model catalog,
// and Codex quota observation summary (GET /api/collab/status).

import { listModels } from "../collab/catalog.mjs";

const MAX_QUEUE_ITEMS = 50;
const MAX_MODEL_ITEMS = 50;
const DEFAULT_PROBE_TIMEOUT_MS = 4000;

function shortId(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  return trimmed.length > 12 ? trimmed.slice(0, 12) : trimmed;
}

function toIsoOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

function toMsOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out`));
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function readFallbackQueue(board, sanitizeText) {
  const emptyCounts = { total: 0, waiting: 0, running: 0, blocked: 0, other: 0 };
  if (!board?.db) {
    return { available: false, counts: emptyCounts, items: [], truncated: false };
  }

  let tableExists = false;
  try {
    const row = board.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fallback_queue'")
      .get();
    tableExists = Boolean(row);
  } catch {
    return { available: false, counts: emptyCounts, items: [], truncated: false };
  }

  if (!tableExists) {
    return { available: true, counts: emptyCounts, items: [], truncated: false };
  }

  let rows = [];
  try {
    rows = board.db
      .prepare(
        `SELECT q.task AS id, q.owner AS owner, q.state AS state, q.due AS due, q.body AS body,
                json_extract(t.body, '$.title') AS title,
                json_extract(t.body, '$.state') AS taskState
           FROM fallback_queue q
           LEFT JOIN tasks t ON t.id = q.task
           ORDER BY COALESCE(q.due, 9999999999999) ASC, q.task ASC`,
      )
      .all();
  } catch {
    return { available: false, counts: emptyCounts, items: [], truncated: false };
  }

  const counts = { total: rows.length, waiting: 0, running: 0, blocked: 0, other: 0 };
  const items = [];

  for (const row of rows) {
    const st = typeof row.state === "string" && row.state ? row.state : "other";
    if (st === "waiting") counts.waiting += 1;
    else if (st === "running") counts.running += 1;
    else if (st === "blocked") counts.blocked += 1;
    else counts.other += 1;

    if (items.length >= MAX_QUEUE_ITEMS) continue;

    let body = {};
    try {
      const parsed = JSON.parse(row.body ?? "{}");
      if (parsed && typeof parsed === "object") body = parsed;
    } catch {
      body = {};
    }

    const retryAtMs = toMsOrNull(row.due ?? body.retryAt);
    const updatedAtMs = toMsOrNull(body.updatedAt ?? body.at ?? body.lastAttemptAt);
    const rawReason =
      body.reason ?? body.lastReason ?? body.failureCategory ?? body.category ?? body.errorCode ?? null;
    const rawNextAction = body.nextAction ?? null;
    const nextActions = Array.isArray(body.nextActions)
      ? body.nextActions
          .filter((x) => typeof x === "string" && x.trim())
          .slice(0, 6)
          .map((x) => sanitizeText(x.trim()))
      : [];

    const attempt = Number.isSafeInteger(body.attempt ?? body.attempts)
      ? Number(body.attempt ?? body.attempts)
      : null;

    items.push({
      id: typeof row.id === "string" ? row.id : "",
      title: row.title ? sanitizeText(String(row.title)) : null,
      owner: shortId(row.owner),
      state: st,
      taskState: typeof row.taskState === "string" ? row.taskState : null,
      retryAt: toIsoOrNull(retryAtMs),
      retryAtMs,
      updatedAt: toIsoOrNull(updatedAtMs),
      attempt,
      reason: typeof rawReason === "string" && rawReason.trim() ? sanitizeText(rawReason.trim().slice(0, 240)) : null,
      nextAction:
        typeof rawNextAction === "string" && rawNextAction.trim()
          ? sanitizeText(rawNextAction.trim().slice(0, 120))
          : null,
      nextActions,
    });
  }

  return {
    available: true,
    counts,
    items,
    truncated: rows.length > items.length,
  };
}

function sanitizeModelsList(rows, sanitizeText) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (typeof row.id !== "string" || !row.id.trim()) continue;
    const efforts = Array.isArray(row.efforts)
      ? row.efforts
          .filter((e) => typeof e === "string" && e.trim())
          .slice(0, 12)
          .map((e) => sanitizeText(e.trim()))
      : [];
    out.push({
      id: sanitizeText(row.id.trim()),
      default: Boolean(row.default),
      defaultEffort:
        typeof row.defaultEffort === "string" && row.defaultEffort.trim()
          ? sanitizeText(row.defaultEffort.trim())
          : null,
      efforts,
      description:
        typeof row.description === "string" && row.description.trim()
          ? sanitizeText(row.description.trim().slice(0, 240))
          : "",
    });
    if (out.length >= MAX_MODEL_ITEMS) break;
  }
  return out;
}

async function readModelsSummary(board, sanitizeText, { includeLive = false, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
  if (!board || typeof board.models !== "function") {
    return {
      available: false,
      status: "unavailable",
      count: 0,
      items: [],
      message: "未配置模型目录提供器。",
    };
  }

  const isCustomProvider = board.models !== listModels;
  if (!isCustomProvider && !includeLive) {
    return {
      available: false,
      status: "idle",
      count: 0,
      items: [],
      message: "点击“刷新实时状态”以查询本机 Codex 模型目录。",
    };
  }

  try {
    const raw = await withTimeout(board.models(), timeoutMs, "Model catalog");
    const items = sanitizeModelsList(raw, sanitizeText);
    return {
      available: items.length > 0,
      status: items.length > 0 ? "ok" : "empty",
      count: items.length,
      items,
      message: items.length > 0 ? null : "未发现可用模型。",
    };
  } catch (err) {
    const rawMsg = typeof err?.message === "string" && err.message.trim() ? err.message.trim() : "模型目录查询失败";
    return {
      available: false,
      status: "unavailable",
      count: 0,
      items: [],
      message: sanitizeText(rawMsg.slice(0, 200)),
    };
  }
}

function sanitizeQuotaPayload(raw, sanitizeText, fallbackNowMs) {
  if (!raw || typeof raw !== "object") {
    return {
      status: "unknown",
      accountVerified: false,
      cli: "unknown",
      quotaSource: null,
      observedAt: null,
      resetAt: null,
      reason: "quota_observation_unavailable",
      nextActions: ["manual_review"],
      activeJobs: 0,
      maxConcurrentJobs: 3,
      checkedAt: new Date(fallbackNowMs).toISOString(),
    };
  }

  const status = ["available", "exhausted", "unknown"].includes(raw.status) ? raw.status : "unknown";
  const quotaObj = raw.quota && typeof raw.quota === "object" ? raw.quota : {};
  const observedAtMs = toMsOrNull(quotaObj.observedAt ?? raw.observedAt);
  const resetAtMs = toMsOrNull(quotaObj.resetAt ?? raw.resetAt);

  return {
    status,
    accountVerified: Boolean(raw.accountVerified),
    cli: typeof raw.cli === "string" && raw.cli.trim() ? sanitizeText(raw.cli.trim()) : "unknown",
    quotaSource:
      typeof raw.quotaSource === "string" && raw.quotaSource.trim()
        ? sanitizeText(raw.quotaSource.trim())
        : null,
    observedAt: toIsoOrNull(observedAtMs),
    observedAtMs,
    resetAt: toIsoOrNull(resetAtMs),
    resetAtMs,
    reason:
      typeof raw.reason === "string" && raw.reason.trim()
        ? sanitizeText(raw.reason.trim().slice(0, 200))
        : null,
    nextActions: Array.isArray(raw.nextActions)
      ? raw.nextActions
          .filter((x) => typeof x === "string" && x.trim())
          .slice(0, 6)
          .map((x) => sanitizeText(x.trim()))
      : [],
    activeJobs: Math.max(0, Number(raw.activeJobs) || 0),
    maxConcurrentJobs: Math.max(1, Number(raw.maxConcurrentJobs) || 3),
    checkedAt: toIsoOrNull(raw.checkedAt) ?? new Date(fallbackNowMs).toISOString(),
  };
}

async function readQuotaSummary(
  board,
  clientId,
  sanitizeText,
  { includeLive = false, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, now = Date.now() } = {},
) {
  const activeJobs = board?.jobs?.size ?? 0;
  const integration = board?.integration;
  if (!integration || typeof integration.usage !== "function") {
    return {
      status: "unknown",
      accountVerified: false,
      cli: "unknown",
      quotaSource: null,
      observedAt: null,
      resetAt: null,
      reason: "integration_unavailable",
      nextActions: [],
      activeJobs,
      maxConcurrentJobs: 3,
      checkedAt: new Date(now).toISOString(),
    };
  }

  if (!includeLive) {
    return {
      status: "unknown",
      accountVerified: false,
      cli: "idle",
      quotaSource: null,
      observedAt: null,
      resetAt: null,
      reason: "live_probe_not_requested",
      nextActions: [],
      activeJobs,
      maxConcurrentJobs: 3,
      checkedAt: new Date(now).toISOString(),
    };
  }

  try {
    const authArg = clientId ? { mode: "oauth", clientId } : "webui-readonly";
    const raw = await withTimeout(integration.usage(authArg), timeoutMs, "Quota usage");
    return sanitizeQuotaPayload(raw, sanitizeText, now);
  } catch (err) {
    const rawMsg = typeof err?.message === "string" && err.message.trim() ? err.message.trim() : "quota_source_unavailable";
    return {
      status: "unknown",
      accountVerified: false,
      cli: "unknown",
      quotaSource: null,
      observedAt: null,
      resetAt: null,
      reason: sanitizeText(rawMsg.slice(0, 200)),
      nextActions: ["manual_review"],
      activeJobs,
      maxConcurrentJobs: 3,
      checkedAt: new Date(now).toISOString(),
    };
  }
}

/**
 * Build a sanitized, read-only collaboration status payload summarizing
 * fallback queue entries, available model catalog, and Codex quota observation.
 * Never exposes tokens, secrets, prompts, raw stack traces, or local paths.
 */
export async function buildCollabStatusPayload({
  board = null,
  clientId = null,
  sanitizeText = (v) => v,
  includeLive = false,
  modelTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  quotaTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  now = Date.now(),
} = {}) {
  const queue = readFallbackQueue(board, sanitizeText);
  const [models, quota] = await Promise.all([
    readModelsSummary(board, sanitizeText, { includeLive, timeoutMs: modelTimeoutMs }),
    readQuotaSummary(board, clientId, sanitizeText, { includeLive, timeoutMs: quotaTimeoutMs, now }),
  ]);

  return {
    ok: true,
    readOnly: true,
    generatedAt: new Date(now).toISOString(),
    live: Boolean(includeLive),
    queue,
    models,
    quota,
  };
}
