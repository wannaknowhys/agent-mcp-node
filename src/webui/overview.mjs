// Read-only sanitized service health overview aggregator for WebUI (/api/overview).

import { SERVER_NAME, SERVER_VERSION } from "../version.mjs";

const STATUS_LABELS = Object.freeze({
  ok: "正常",
  degraded: "降级",
  draining: "排空中",
  disabled: "未启用",
  unavailable: "不可用",
  disconnected: "已断开",
  recovering: "恢复中",
  misconfigured: "配置异常",
  closed: "已关闭",
  unknown: "未知",
});

function statusLabel(status) {
  return STATUS_LABELS[status] ?? STATUS_LABELS.unknown;
}

function sanitizeComponent(raw, fallbackStatus = "unknown", extra = {}) {
  const enabled = raw?.enabled !== false;
  const ready = Boolean(raw?.ready);
  const status = typeof raw?.status === "string" && raw.status ? raw.status : fallbackStatus;
  return {
    enabled,
    ready,
    status,
    label: statusLabel(status),
    ...extra,
  };
}

function computeUptimeSeconds(startedAt) {
  if (typeof startedAt === "string") {
    const startedMs = Date.parse(startedAt);
    if (Number.isFinite(startedMs)) {
      return Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
    }
  }
  return Math.max(0, Math.floor(process.uptime()));
}

function computeLeaseCounts(tasks) {
  const leases = { active: 0, expired: 0, none: 0, other: 0 };
  for (const task of tasks) {
    const state = task?.leaseState;
    if (!state) {
      leases.none += 1;
    } else if (state === "active") {
      leases.active += 1;
    } else if (state === "expired") {
      leases.expired += 1;
    } else {
      leases.other += 1;
    }
  }
  return leases;
}

/**
 * Build a sanitized, read-only overview payload aggregating /healthz, /readyz,
 * collaboration board counts, active/expired lease counts, and in-flight requests.
 * Never exposes tokens, secrets, PIDs, or local absolute filesystem paths.
 */
export function buildOverviewPayload({
  readiness = null,
  readySnap: precomputedReadySnap = null,
  shutdown = null,
  board = null,
  who = null,
  loadAllBoardTasks,
  buildSummary,
  sanitizeText,
}) {
  const health = readiness?.healthResponse?.()?.body ?? null;
  const readySnap = precomputedReadySnap ?? readiness?.snapshot?.() ?? null;

  const draining = Boolean(
    readySnap?.draining ?? health?.draining ?? shutdown?.isDraining?.() ?? false,
  );
  const inFlight = Math.max(
    0,
    Number(
      shutdown?.inFlightCount?.() ??
        readySnap?.components?.http?.inFlight ??
        0,
    ) || 0,
  );

  const startedAt = typeof readySnap?.instance?.startedAt === "string"
    ? readySnap.instance.startedAt
    : (typeof readiness?.startedAt === "string" ? readiness.startedAt : null);

  const instanceId = sanitizeText(
    readySnap?.instance?.id ?? health?.instanceId ?? readiness?.instanceId ?? null,
  );

  const rawComponents = readySnap?.components ?? {};
  const httpComponent = sanitizeComponent(
    rawComponents.http ?? { enabled: true, ready: !draining, status: draining ? "draining" : "ok" },
    draining ? "draining" : "ok",
    { inFlight },
  );
  const oauthComponent = sanitizeComponent(
    rawComponents.oauth ?? { enabled: true, ready: false, status: "unknown" },
    "unknown",
  );
  const collabComponent = sanitizeComponent(
    rawComponents.collaboration ?? { enabled: Boolean(board), ready: !board, status: board ? "ok" : "disabled" },
    board ? "ok" : "disabled",
    rawComponents.collaboration?.activeJobs !== undefined
      ? { activeJobs: Math.max(0, Number(rawComponents.collaboration.activeJobs) || 0) }
      : {},
  );
  const desktopComponent = sanitizeComponent(
    rawComponents.desktop ?? { enabled: false, ready: true, status: "disabled" },
    "disabled",
  );

  const overallStatus = typeof readySnap?.status === "string" && readySnap.status
    ? readySnap.status
    : (draining ? "draining" : (health?.status ?? "unknown"));
  const overallReady = Boolean(readySnap?.ready ?? (!draining && overallStatus === "ok"));

  let summary;
  let leases;
  let attentionCount;
  if (board && typeof board.summary === "function") {
    const boardSummary = board.summary();
    summary = {
      total: boardSummary.total,
      byState: boardSummary.byState,
      byPriority: boardSummary.byPriority,
      blockedCount: boardSummary.blockedCount,
    };
    leases = boardSummary.leases ?? { active: 0, expired: 0, none: 0, other: 0 };
    attentionCount = boardSummary.attentionCount ?? (
      (summary.byState.review ?? 0) +
      (summary.byState.failed ?? 0) +
      (summary.byState.interrupted ?? 0) +
      (summary.byState.stopped ?? 0)
    );
  } else {
    const tasks = board && typeof loadAllBoardTasks === "function" ? loadAllBoardTasks(board, who) : [];
    summary = buildSummary(tasks);
    leases = computeLeaseCounts(tasks);
    const byStateFallback = summary.byState ?? {};
    attentionCount =
      (byStateFallback.review ?? 0) +
      (byStateFallback.failed ?? 0) +
      (byStateFallback.interrupted ?? 0) +
      (byStateFallback.stopped ?? 0);
  }
  const byState = summary.byState ?? {};

  const quickLinks = [
    {
      key: "expired-leases",
      label: "过期租约",
      count: leases.expired,
      tone: leases.expired > 0 ? "danger" : "neutral",
      filter: { lease: "expired", state: "", priority: "", q: "" },
    },
    {
      key: "attention",
      label: "失败任务",
      count: byState.failed ?? 0,
      tone: (byState.failed ?? 0) > 0 ? "warn" : "neutral",
      filter: { lease: "", state: "failed", priority: "", q: "" },
    },
    {
      key: "open",
      label: "待认领",
      count: byState.open ?? 0,
      tone: "info",
      filter: { lease: "", state: "open", priority: "", q: "" },
    },
    {
      key: "active",
      label: "进行中",
      count: (byState.claimed ?? 0) + (byState.running ?? 0),
      tone: "accent",
      filter: { lease: "", state: "active", priority: "", q: "" },
    },
    {
      key: "done",
      label: "已完成",
      count: byState.done ?? 0,
      tone: "ok",
      filter: { lease: "", state: "done", priority: "", q: "" },
    },
  ];

  return {
    ok: true,
    readOnly: true,
    generatedAt: new Date().toISOString(),
    status: overallStatus,
    statusLabel: statusLabel(overallStatus),
    ready: overallReady,
    draining,
    server: {
      name: sanitizeText(readySnap?.server ?? health?.server ?? SERVER_NAME),
      version: sanitizeText(readySnap?.version ?? health?.version ?? SERVER_VERSION),
      instanceId,
    },
    runtime: {
      startedAt,
      uptimeSeconds: computeUptimeSeconds(startedAt),
      inFlight,
    },
    components: {
      http: httpComponent,
      oauth: oauthComponent,
      collaboration: collabComponent,
      desktop: desktopComponent,
    },
    board: {
      enabled: Boolean(board),
      summary,
      attentionCount,
      leases,
    },
    quickLinks,
  };
}
