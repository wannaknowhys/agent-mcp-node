// Read-only WebUI static asset server and sanitized collaboration board API routes.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { actor } from "../collab/board.mjs";
import { redactSecrets } from "../audit.mjs";
import { buildOverviewPayload } from "./overview.mjs";
import { buildCollabStatusPayload } from "./collab-status.mjs";
import {
  handleWebUiAuthRequest,
  isWebUiAuthRoute,
  verifyWebUiSession,
} from "./auth.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(MODULE_DIR, "public");
const REAL_PUBLIC_DIR = fs.existsSync(PUBLIC_DIR) ? fs.realpathSync(PUBLIC_DIR) : PUBLIC_DIR;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATES = new Set([
  "active",
  "open",
  "claimed",
  "running",
  "review",
  "failed",
  "interrupted",
  "stopped",
  "done",
  "cancelled",
]);
const VALID_PRIORITIES = new Set(["urgent", "high", "normal", "low"]);
const VALID_LEASES = new Set(["active", "expired", "none"]);

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
});

const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

const SECURITY_HEADERS = Object.freeze({
  "Content-Security-Policy": UI_CSP,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
});

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Scrub secrets and local absolute filesystem paths from user-facing strings.
 * Relative repo paths (e.g. src/webui/routes.mjs) are preserved.
 */
export function sanitizeText(value) {
  if (typeof value !== "string") return value;
  let out = redactSecrets(value);
  // Redact Windows absolute paths (e.g. C:\Users\..., D:/Coding/...)
  out = out.replace(/\b[A-Za-z]:[\\/][^\s"'`<>|*?()[\]{},;]+/g, "[REDACTED_PATH]");
  // Redact common POSIX home/system absolute paths while leaving API routes like /api/board alone.
  out = out.replace(/(^|[\s"'`(])\/(?:Users|home|root|var|etc|tmp|opt|mnt)\/[^\s"'`<>|*?()[\]{},;]+/g, "$1[REDACTED_PATH]");
  return out;
}

function buildTaskMetadataIndex(board) {
  const byId = new Map();
  const dependentsById = new Map();
  const leaseExpiresById = new Map();
  if (!board?.db) {
    return { byId, dependentsById, leaseExpiresById };
  }
  let rows = [];
  try {
    rows = board.db
      .prepare(
        `SELECT id,
                json_extract(body, '$.title') AS title,
                json_extract(body, '$.state') AS state,
                json_extract(body, '$.spec.priority') AS priority,
                json_extract(body, '$.spec.dependencies') AS deps,
                json_extract(body, '$.lease.expiresAt') AS leaseExpiresAt
           FROM tasks`,
      )
      .all();
  } catch {
    return { byId, dependentsById, leaseExpiresById };
  }

  for (const row of rows) {
    if (!row?.id) continue;
    const ref = {
      id: row.id,
      title: sanitizeText(String(row.title ?? "")),
      state: typeof row.state === "string" ? row.state : "open",
      priority: typeof row.priority === "string" ? row.priority : "normal",
    };
    byId.set(row.id, ref);
    const exp = Number(row.leaseExpiresAt);
    leaseExpiresById.set(row.id, Number.isFinite(exp) && exp > 0 ? Math.trunc(exp) : null);
  }

  for (const row of rows) {
    if (!row?.id || !row.deps) continue;
    let deps;
    try {
      deps = JSON.parse(row.deps);
    } catch {
      continue;
    }
    if (!Array.isArray(deps)) continue;
    const childRef = byId.get(row.id);
    if (!childRef) continue;
    for (const depId of deps) {
      if (typeof depId !== "string") continue;
      if (!dependentsById.has(depId)) dependentsById.set(depId, []);
      dependentsById.get(depId).push(childRef);
    }
  }

  return { byId, dependentsById, leaseExpiresById };
}

function sanitizeTaskSummary(task, metaIndex = null) {
  const leaseExpiresAt =
    metaIndex?.leaseExpiresById?.has(task.id)
      ? metaIndex.leaseExpiresById.get(task.id)
      : (Number.isFinite(Number(task.leaseExpiresAt)) && Number(task.leaseExpiresAt) > 0
          ? Math.trunc(Number(task.leaseExpiresAt))
          : null);
  const dependents = metaIndex?.dependentsById?.get(task.id) ?? [];
  return {
    id: task.id,
    rev: task.rev,
    title: sanitizeText(task.title ?? ""),
    state: task.state ?? "open",
    priority: task.priority ?? "normal",
    execution: task.execution ?? "auto",
    owner: task.owner ?? null,
    target: task.target ?? null,
    leaseState: task.leaseState ?? null,
    leaseExpiresAt,
    blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy.filter((x) => typeof x === "string") : [],
    dependentsCount: dependents.length,
    fileScope: Array.isArray(task.fileScope) ? task.fileScope.map((x) => sanitizeText(String(x))) : [],
    fileCount: Number.isInteger(task.fileCount) ? task.fileCount : (Array.isArray(task.fileScope) ? task.fileScope.length : 0),
    updated: task.updated ?? null,
  };
}

function sanitizeTaskDetail(inspected, metaIndex = null) {
  const spec = inspected.spec ?? {};
  const fileScope = Array.isArray(spec.fileScope) ? spec.fileScope.map((x) => sanitizeText(String(x))) : [];
  const acceptanceCriteria = Array.isArray(spec.acceptanceCriteria)
    ? spec.acceptanceCriteria.map((x) => sanitizeText(String(x)))
    : [];
  const dependencies = Array.isArray(spec.dependencies)
    ? spec.dependencies.filter((x) => typeof x === "string")
    : [];
  const blockedBy = Array.isArray(inspected.blockedBy)
    ? inspected.blockedBy.filter((x) => typeof x === "string")
    : [];
  const blockedByDetails = blockedBy.map((depId) => {
    const found = metaIndex?.byId?.get(depId);
    return found ?? { id: depId, title: "", state: "unknown", priority: "normal" };
  });
  const dependents = metaIndex?.dependentsById?.get(inspected.id) ?? [];
  const rawExp = Number(inspected.lease?.expiresAt);
  const leaseExpiresAt =
    Number.isFinite(rawExp) && rawExp > 0
      ? Math.trunc(rawExp)
      : (metaIndex?.leaseExpiresById?.get(inspected.id) ?? null);
  const branch =
    typeof inspected.branch === "string" && inspected.branch.trim()
      ? sanitizeText(inspected.branch.trim())
      : `collab/${inspected.id}`;
  const history = Array.isArray(inspected.history)
    ? inspected.history.map((row) => ({
        rev: row.rev,
        who: row.who ?? null,
        action: row.action ?? null,
        note: sanitizeText(row.note ?? ""),
        at: row.at ?? null,
      }))
    : [];

  return {
    id: inspected.id,
    project: inspected.project ?? "agent-mcp-node",
    title: sanitizeText(inspected.title ?? ""),
    state: inspected.state ?? "open",
    rev: inspected.rev,
    priority: spec.priority ?? "normal",
    execution: spec.execution ?? "auto",
    model: spec.model ?? "auto",
    reasoningEffort: spec.reasoningEffort ?? "auto",
    route: inspected.route ?? null,
    branch,
    owner: inspected.owner ?? null,
    target: inspected.target ?? null,
    leaseState: inspected.leaseState ?? null,
    leaseExpiresAt,
    blockedBy,
    blockedByDetails,
    dependents,
    dependencies,
    fileScope,
    fileCount: fileScope.length,
    updated: inspected.updated ?? null,
    summary: {
      description: sanitizeText(spec.description ?? ""),
      acceptanceCriteria,
      result: typeof inspected.result === "string" ? sanitizeText(inspected.result) : null,
    },
    history,
  };
}

function loadAllBoardTasks(board, who) {
  const all = [];
  const pageSize = 25;
  let offset = 0;
  while (true) {
    const page = board.list(who, offset);
    const items = Array.isArray(page?.tasks) ? page.tasks : [];
    for (const item of items) all.push(sanitizeTaskSummary(item));
    if (items.length < pageSize) break;
    offset += items.length;
    if (offset >= 1000) break;
  }
  return all;
}

function buildSummary(tasks) {
  const byState = {
    open: 0,
    claimed: 0,
    running: 0,
    review: 0,
    failed: 0,
    interrupted: 0,
    stopped: 0,
    done: 0,
    cancelled: 0,
  };
  const byPriority = {
    urgent: 0,
    high: 0,
    normal: 0,
    low: 0,
  };
  let blockedCount = 0;
  for (const t of tasks) {
    if (Object.hasOwn(byState, t.state)) byState[t.state] += 1;
    else byState[t.state] = 1;
    if (Object.hasOwn(byPriority, t.priority)) byPriority[t.priority] += 1;
    else byPriority[t.priority] = 1;
    if (Array.isArray(t.blockedBy) && t.blockedBy.length > 0) blockedCount += 1;
  }
  return {
    total: tasks.length,
    byState,
    byPriority,
    blockedCount,
  };
}

function resolveStaticAsset(rawSubPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSubPath);
  } catch {
    return { status: 400, error: "invalid_path" };
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) {
    return { status: 400, error: "invalid_path" };
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  if (!relative) return { status: 404, error: "not_found" };

  const segments = relative.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      return { status: 403, error: "forbidden_path" };
    }
  }

  const ext = path.extname(relative).toLowerCase();
  const contentType = MIME_TYPES[ext];
  if (!contentType) {
    return { status: 404, error: "not_found" };
  }

  const candidate = path.resolve(PUBLIC_DIR, ...segments);
  if (!candidate.startsWith(PUBLIC_DIR + path.sep)) {
    return { status: 403, error: "forbidden_path" };
  }

  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return { status: 404, error: "not_found" };
  }
  if (!stat.isFile()) {
    return { status: 404, error: "not_found" };
  }

  let realCandidate;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return { status: 404, error: "not_found" };
  }
  if (!realCandidate.startsWith(REAL_PUBLIC_DIR + path.sep)) {
    return { status: 403, error: "forbidden_path" };
  }

  return { status: 200, filePath: realCandidate, contentType };
}

function requireApiAuth(req, res, { config, authStore, audit, sendJson, pathname }) {
  const hasAuthHeader = typeof req.headers.authorization === "string";
  const rawToken = hasAuthHeader ? extractBearerToken(req) : null;
  if (hasAuthHeader) {
    const verified = rawToken ? authStore.verifyBearer(rawToken) : null;
    if (verified) return { ...verified, authType: "bearer" };
  } else {
    const session = verifyWebUiSession(req, authStore);
    if (session) return session;
  }

  const resourceMetadataUrl = `${config.public_url}/.well-known/oauth-protected-resource`;
  audit?.log?.({
    event: "webui_api_auth_failed",
    method: req.method,
    path: pathname.startsWith("/api/tasks/") ? "/api/tasks/:id" : pathname,
    reason: hasAuthHeader ? "invalid_token" : "missing_auth",
  });
  sendJson(
    res,
    401,
    {
      error: "unauthorized",
      error_description: "Google owner session or OAuth access token required.",
    },
    {
      ...SECURITY_HEADERS,
      "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl}"`,
    },
  );
  return null;
}

function methodNotAllowed(res, sendJson) {
  sendJson(
    res,
    405,
    { error: "method_not_allowed", message: "WebUI endpoints are read-only (GET/HEAD only)." },
    { ...SECURITY_HEADERS, Allow: "GET, HEAD" },
  );
}

/**
 * Handle read-only WebUI static routes (/ui, /ui/*) and API routes
 * (/api/overview, /api/board, /api/tasks/:id).
 * Returns true if the request was handled by this module.
 */
export async function handleWebUiRequest(
  req,
  res,
  url,
  { config, authStore, board, audit, readiness = null, shutdown = null, sendJson },
) {
  const pathname = url.pathname;

  const isAuthRoute = isWebUiAuthRoute(pathname);
  const isUiRoute = pathname === "/ui" || pathname.startsWith("/ui/");
  const isOverviewApi = pathname === "/api/overview";
  const isBoardApi = pathname === "/api/board";
  const isCollabStatusApi = pathname === "/api/collab/status";
  const isTaskApi = pathname.startsWith("/api/tasks/");

  if (!isUiRoute && !isOverviewApi && !isBoardApi && !isCollabStatusApi && !isTaskApi) {
    return false;
  }

  // 0. WebUI Google OAuth & session routes (/ui/auth/login, callback, me, logout)
  if (isAuthRoute) {
    return handleWebUiAuthRequest(req, res, url, {
      config,
      authStore,
      audit,
      sendJson,
      securityHeaders: SECURITY_HEADERS,
    });
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    methodNotAllowed(res, sendJson);
    return true;
  }

  // 1. Static read-only WebUI assets (/ui, /ui/, /ui/<file>)
  if (isUiRoute) {
    const rawSubPath = pathname === "/ui" ? "/" : pathname.slice("/ui".length);
    const resolved = resolveStaticAsset(rawSubPath);
    if (resolved.status !== 200) {
      sendJson(res, resolved.status, { error: resolved.error }, SECURITY_HEADERS);
      return true;
    }
    const body = fs.readFileSync(resolved.filePath);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": resolved.contentType,
      "Content-Length": body.byteLength,
    });
    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(body);
    }
    return true;
  }

  // 2. Read-only authenticated API routes (/api/overview, /api/board, /api/tasks/:id)
  const verified = requireApiAuth(req, res, { config, authStore, audit, sendJson, pathname });
  if (!verified) return true;

  let who;
  try {
    who = actor(verified.clientId);
  } catch {
    who = null;
  }

  if (isOverviewApi) {
    const readySnap = typeof readiness?.probeSnapshot === "function"
      ? await readiness.probeSnapshot()
      : (readiness?.snapshot?.() ?? null);
    const payload = buildOverviewPayload({
      readiness,
      readySnap,
      shutdown,
      board,
      who,
      loadAllBoardTasks,
      buildSummary,
      sanitizeText,
    });
    sendJson(res, 200, redactSecrets(payload), SECURITY_HEADERS);
    return true;
  }

  if (!board) {
    sendJson(
      res,
      503,
      { error: "collaboration_disabled", message: "Collaboration board is not enabled." },
      SECURITY_HEADERS,
    );
    return true;
  }

  if (isCollabStatusApi) {
    const liveParam = (url.searchParams.get("live") ?? "").trim().toLowerCase();
    const includeLive = liveParam === "1" || liveParam === "true";
    const payload = await buildCollabStatusPayload({
      board,
      clientId: verified.clientId ?? null,
      sanitizeText,
      includeLive,
      now: typeof board.clock === "function" ? board.clock() : Date.now(),
    });
    sendJson(res, 200, redactSecrets(payload), SECURITY_HEADERS);
    return true;
  }

  const metaIndex = buildTaskMetadataIndex(board);

  if (isBoardApi) {
    const rawQ = (url.searchParams.get("q") ?? "").trim();
    const stateParam = (url.searchParams.get("state") ?? "").trim().toLowerCase();
    const priorityParam = (url.searchParams.get("priority") ?? "").trim().toLowerCase();
    const leaseParam = (url.searchParams.get("lease") ?? "").trim().toLowerCase();
    const blockedParam = (url.searchParams.get("blocked") ?? "").trim().toLowerCase();
    const blockedOnly = blockedParam === "1" || blockedParam === "true";
    const offsetParam = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "200", 10);

    const effectiveState = stateParam && VALID_STATES.has(stateParam) ? stateParam : "";
    const effectivePriority = priorityParam && VALID_PRIORITIES.has(priorityParam) ? priorityParam : "";
    const effectiveLease = leaseParam && VALID_LEASES.has(leaseParam) ? leaseParam : "";
    const safeOffset = Number.isFinite(offsetParam) && offsetParam > 0 ? offsetParam : 0;
    const safeLimit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(500, limitParam) : 200;

    let summary;
    let tasks;
    let pagination;

    if (typeof board.summary === "function" && typeof board.query === "function") {
      const boardSummary = board.summary();
      summary = {
        total: boardSummary.total,
        byState: boardSummary.byState,
        byPriority: boardSummary.byPriority,
        blockedCount: boardSummary.blockedCount,
      };
      if (blockedOnly) {
        const queried = board.query({
          state: effectiveState,
          priority: effectivePriority,
          lease: effectiveLease,
          q: rawQ,
          offset: 0,
          limit: 500,
        });
        const filtered = queried.tasks
          .filter((task) => Array.isArray(task.blockedBy) && task.blockedBy.length > 0)
          .map((task) => sanitizeTaskSummary(task, metaIndex));
        tasks = filtered.slice(safeOffset, safeOffset + safeLimit);
        const hasMore = safeOffset + tasks.length < filtered.length;
        pagination = {
          offset: safeOffset,
          limit: safeLimit,
          total: filtered.length,
          returned: tasks.length,
          hasMore,
          nextOffset: hasMore ? safeOffset + tasks.length : null,
          truncated: hasMore,
        };
      } else {
        const queried = board.query({
          state: effectiveState,
          priority: effectivePriority,
          lease: effectiveLease,
          q: rawQ,
          offset: safeOffset,
          limit: safeLimit,
        });
        tasks = queried.tasks.map((task) => sanitizeTaskSummary(task, metaIndex));
        pagination = queried.pagination;
      }
    } else {
      const q = rawQ.toLowerCase();
      const allTasks = loadAllBoardTasks(board, who).map((task) => sanitizeTaskSummary(task, metaIndex));
      summary = buildSummary(allTasks);
      const matched = allTasks.filter((task) => {
        if (effectiveState === "active" && task.state !== "claimed" && task.state !== "running") return false;
        if (effectiveState && effectiveState !== "active" && task.state !== effectiveState) return false;
        if (effectivePriority && task.priority !== effectivePriority) return false;
        if (effectiveLease) {
          if (effectiveLease === "none" && task.leaseState) return false;
          if (effectiveLease !== "none" && task.leaseState !== effectiveLease) return false;
        }
        if (blockedOnly && !(Array.isArray(task.blockedBy) && task.blockedBy.length > 0)) return false;
        if (q) {
          const haystack = [
            task.id,
            task.title,
            task.owner ?? "",
            task.state,
            task.priority,
            task.leaseState ?? "",
            ...(task.fileScope ?? []),
          ]
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        return true;
      });
      tasks = matched.slice(safeOffset, safeOffset + safeLimit);
      const hasMore = safeOffset + tasks.length < matched.length;
      pagination = {
        offset: safeOffset,
        limit: safeLimit,
        total: matched.length,
        returned: tasks.length,
        hasMore,
        nextOffset: hasMore ? safeOffset + tasks.length : null,
        truncated: hasMore,
      };
    }

    sendJson(
      res,
      200,
      redactSecrets({
        ok: true,
        readOnly: true,
        generatedAt: new Date().toISOString(),
        you: who,
        summary,
        pagination,
        filters: {
          q: rawQ ? sanitizeText(rawQ) : "",
          state: effectiveState,
          priority: effectivePriority,
          lease: effectiveLease,
          blocked: blockedOnly,
        },
        tasks,
      }),
      SECURITY_HEADERS,
    );
    return true;
  }

  // GET /api/tasks/:id
  const rawId = pathname.slice("/api/tasks/".length);
  let taskId;
  try {
    taskId = decodeURIComponent(rawId);
  } catch {
    sendJson(res, 400, { error: "invalid_task_id", message: "Malformed task ID." }, SECURITY_HEADERS);
    return true;
  }
  if (!UUID_RE.test(taskId)) {
    sendJson(res, 400, { error: "invalid_task_id", message: "Task ID must be a valid UUID." }, SECURITY_HEADERS);
    return true;
  }

  try {
    const inspected = board.inspect(taskId);
    sendJson(
      res,
      200,
      {
        ok: true,
        readOnly: true,
        task: redactSecrets(sanitizeTaskDetail(inspected, metaIndex)),
      },
      SECURITY_HEADERS,
    );
  } catch (err) {
    if (err?.message === "Task not found") {
      sendJson(res, 404, { error: "task_not_found", message: "Task not found." }, SECURITY_HEADERS);
      return true;
    }
    throw err;
  }
  return true;
}
