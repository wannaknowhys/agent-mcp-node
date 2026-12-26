const COLUMNS = [
  { key: "open", label: "待认领 (open)", states: ["open"] },
  { key: "active", label: "进行中 (claimed / running)", states: ["claimed", "running"] },
  { key: "attention", label: "需关注 (review / failed / interrupted / stopped)", states: ["review", "failed", "interrupted", "stopped"] },
  { key: "done", label: "已完成 (done)", states: ["done"] },
  { key: "cancelled", label: "已取消 (cancelled)", states: ["cancelled"], hideWhenEmpty: true },
];

const COMPONENT_LABELS = {
  http: "HTTP 服务",
  oauth: "OAuth 鉴权",
  collaboration: "协作看板",
  desktop: "桌面控制器",
};

const DEFAULT_PAGE_LIMIT = 200;
const LEASE_EXPIRING_SOON_MS = 2 * 60 * 1000;

export function formatLeaseCountdown(expiresAt, nowMs = Date.now()) {
  const exp = Number(expiresAt);
  if (!Number.isFinite(exp) || exp <= 0) return "";
  const diffMs = exp - nowMs;
  const absSec = Math.max(0, Math.floor(Math.abs(diffMs) / 1000));
  const h = Math.floor(absSec / 3600);
  const m = Math.floor((absSec % 3600) / 60);
  const s = absSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function computeLeaseBadge(task, nowMs = Date.now()) {
  const rawState = task?.leaseState ?? null;
  const exp = Number(task?.leaseExpiresAt);
  const hasExp = Number.isFinite(exp) && exp > 0;
  if (!rawState && !hasExp) return null;

  if (rawState === "expired" || (hasExp && exp <= nowMs && rawState !== null)) {
    const ago = hasExp ? formatLeaseCountdown(exp, nowMs) : "";
    return {
      status: "expired",
      className: "pill pill-lease-expired",
      text: ago ? `租约已过期 ${ago}` : "租约过期",
    };
  }
  if (rawState === "active") {
    if (hasExp) {
      const remaining = exp - nowMs;
      const countdown = formatLeaseCountdown(exp, nowMs);
      if (remaining <= LEASE_EXPIRING_SOON_MS) {
        return {
          status: "expiring",
          className: "pill pill-lease-expiring",
          text: `即将过期 ${countdown}`,
        };
      }
      return {
        status: "active",
        className: "pill pill-lease-active",
        text: `租约 ${countdown}`,
      };
    }
    return {
      status: "active",
      className: "pill pill-lease-active",
      text: "租约活跃",
    };
  }
  return {
    status: rawState || "other",
    className: "pill pill-low",
    text: `lease: ${rawState}`,
  };
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === "AbortError");
}

function getElements(doc) {
  return {
    tabBoard: doc.getElementById("tab-board"),
    tabOverview: doc.getElementById("tab-overview"),
    boardView: doc.getElementById("board-view"),
    overviewView: doc.getElementById("overview-view"),
    userBadge: doc.getElementById("user-badge"),
    logoutBtn: doc.getElementById("logout-btn"),
    googleLoginBtn: doc.getElementById("google-login-btn"),
    authDiagnostic: doc.getElementById("auth-diagnostic"),
    lastUpdated: doc.getElementById("last-updated"),
    themeToggle: doc.getElementById("theme-toggle"),
    tokenToggle: doc.getElementById("token-toggle"),
    refreshBtn: doc.getElementById("refresh-btn"),
    authPanel: doc.getElementById("auth-panel"),
    tokenInput: doc.getElementById("token-input"),
    tokenConnect: doc.getElementById("token-connect"),
    tokenClear: doc.getElementById("token-clear"),
    authError: doc.getElementById("auth-error"),
    statTotal: doc.getElementById("stat-total"),
    statOpen: doc.getElementById("stat-open"),
    statActive: doc.getElementById("stat-active"),
    statAttention: doc.getElementById("stat-attention"),
    statDone: doc.getElementById("stat-done"),
    statBlocked: doc.getElementById("stat-blocked"),
    searchInput: doc.getElementById("search-input"),
    stateFilter: doc.getElementById("state-filter"),
    priorityFilter: doc.getElementById("priority-filter"),
    leaseFilter: doc.getElementById("lease-filter"),
    presetBar: doc.getElementById("preset-bar"),
    autoRefresh: doc.getElementById("auto-refresh"),
    statusBanner: doc.getElementById("status-banner"),
    boardColumns: doc.getElementById("board-columns"),
    boardPagination: doc.getElementById("board-pagination"),
    paginationInfo: doc.getElementById("pagination-info"),
    pagePrev: doc.getElementById("page-prev"),
    pageNext: doc.getElementById("page-next"),
    collabStatusPanel: doc.getElementById("collab-status-panel"),
    csBadgeQueue: doc.getElementById("cs-badge-queue"),
    csBadgeModels: doc.getElementById("cs-badge-models"),
    csBadgeQuota: doc.getElementById("cs-badge-quota"),
    csUpdated: doc.getElementById("cs-updated"),
    csRefreshBtn: doc.getElementById("cs-refresh-btn"),
    csLiveBtn: doc.getElementById("cs-live-btn"),
    csQueueContent: doc.getElementById("cs-queue-content"),
    csModelsContent: doc.getElementById("cs-models-content"),
    csQuotaContent: doc.getElementById("cs-quota-content"),
    ovStatusPill: doc.getElementById("ov-status-pill"),
    ovServerName: doc.getElementById("ov-server-name"),
    ovVersion: doc.getElementById("ov-version"),
    ovInstanceId: doc.getElementById("ov-instance-id"),
    ovUptime: doc.getElementById("ov-uptime"),
    ovInflight: doc.getElementById("ov-inflight"),
    ovComponents: doc.getElementById("ov-components"),
    ovWorkload: doc.getElementById("ov-workload"),
    ovQuickLinks: doc.getElementById("ov-quick-links"),
    drawerBackdrop: doc.getElementById("drawer-backdrop"),
    detailDrawer: doc.getElementById("detail-drawer"),
    drawerTitle: doc.getElementById("drawer-title"),
    drawerEyebrow: doc.getElementById("drawer-eyebrow"),
    drawerBody: doc.getElementById("drawer-body"),
    drawerClose: doc.getElementById("drawer-close"),
  };
}

export function initWebUi({
  doc = globalThis.document,
  fetchImpl = globalThis.fetch,
  AbortControllerImpl = globalThis.AbortController,
  setIntervalImpl = globalThis.setInterval,
  clearIntervalImpl = globalThis.clearInterval,
  setTimeoutImpl = globalThis.setTimeout,
  clearTimeoutImpl = globalThis.clearTimeout,
  autoStart = true,
} = {}) {
  const els = getElements(doc);

  const state = {
    token: "",
    auth: {
      authenticated: false,
      displayName: null,
      maskedEmail: null,
      expiresAt: null,
      oauthAvailable: true,
      localHttpTrial: false,
      message: null,
    },
    authVersion: 0,
    activeTab: "board",
    tasks: [],
    summary: null,
    overview: null,
    collabStatus: null,
    collabStatusLoaded: false,
    blockedOnly: false,
    pagination: null,
    offset: 0,
    limit: DEFAULT_PAGE_LIMIT,
    stale: false,
    drawerTaskId: null,
    drawerTask: null,
    timer: null,
    leaseTimer: null,
    theme: null,
    hidden: Boolean(doc.hidden),
    requests: {
      board: { seq: 0, controller: null, inFlight: false },
      overview: { seq: 0, controller: null, inFlight: false },
      detail: { seq: 0, controller: null, inFlight: false },
      collabStatus: { seq: 0, controller: null, inFlight: false },
    },
  };

  let searchDebounce = null;

  function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  }

  function formatUptime(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  function shortId(id) {
    return typeof id === "string" && id.length > 8 ? id.slice(0, 8) : String(id ?? "");
  }

  function authHeaders() {
    const headers = { Accept: "application/json" };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    return headers;
  }

  function showBanner(msg) {
    if (!msg) {
      els.statusBanner.classList.add("hidden");
      els.statusBanner.textContent = "";
      return;
    }
    els.statusBanner.textContent = msg;
    els.statusBanner.classList.remove("hidden");
  }

  function showAuthError(msg) {
    if (!els.authError) return;
    if (!msg) {
      els.authError.classList.add("hidden");
      els.authError.textContent = "";
      return;
    }
    els.authError.textContent = msg;
    els.authError.classList.remove("hidden");
  }

  function showAuthDiagnostic(msg) {
    if (!els.authDiagnostic) return;
    if (!msg) {
      els.authDiagnostic.classList.add("hidden");
      els.authDiagnostic.textContent = "";
      return;
    }
    els.authDiagnostic.textContent = msg;
    els.authDiagnostic.classList.remove("hidden");
  }

  function updateAuthUi() {
    const auth = state.auth;
    if (els.userBadge) {
      if (auth.authenticated && (auth.displayName || auth.maskedEmail)) {
        els.userBadge.textContent = auth.displayName || auth.maskedEmail;
        if (auth.expiresAt) {
          els.userBadge.title = `会话过期时间：${formatTime(auth.expiresAt)}`;
        }
        els.userBadge.classList.remove("hidden");
      } else {
        els.userBadge.textContent = "";
        els.userBadge.title = "";
        els.userBadge.classList.add("hidden");
      }
    }
    if (els.logoutBtn) {
      els.logoutBtn.classList.toggle("hidden", !auth.authenticated);
    }
    if (els.googleLoginBtn) {
      const disabled = auth.oauthAvailable === false;
      els.googleLoginBtn.classList.toggle("hidden", disabled);
    }
    showAuthDiagnostic(auth.message || "");
  }

  function setLoading(channel, loading) {
    if (channel === "board" && els.boardView?.setAttribute) {
      els.boardView.setAttribute("aria-busy", String(Boolean(loading)));
    } else if (channel === "overview" && els.overviewView?.setAttribute) {
      els.overviewView.setAttribute("aria-busy", String(Boolean(loading)));
    }
    if (els.refreshBtn) {
      const anyActive = state.activeTab === "overview"
        ? state.requests.overview.inFlight
        : state.requests.board.inFlight;
      els.refreshBtn.disabled = Boolean(anyActive);
    }
  }

  function setStale(isStale) {
    state.stale = Boolean(isStale);
    if (els.boardColumns) els.boardColumns.classList.toggle("is-stale", state.stale);
    if (els.overviewView) els.overviewView.classList.toggle("is-stale", state.stale);
  }

  function beginRequest(channel) {
    const slot = state.requests[channel];
    if (slot.controller) {
      slot.controller.abort();
      slot.controller = null;
    }
    const controller = new AbortControllerImpl();
    slot.seq += 1;
    slot.controller = controller;
    slot.inFlight = true;
    const ticket = {
      channel,
      seq: slot.seq,
      authVersion: state.authVersion,
      controller,
      signal: controller.signal,
    };
    setLoading(channel, true);
    return ticket;
  }

  function finishRequest(ticket) {
    const slot = state.requests[ticket.channel];
    if (slot.seq === ticket.seq) {
      slot.controller = null;
      slot.inFlight = false;
      setLoading(ticket.channel, false);
    }
  }

  function isTicketCurrent(ticket, expectedTab = null) {
    const slot = state.requests[ticket.channel];
    if (ticket.authVersion !== state.authVersion) return false;
    if (slot.seq !== ticket.seq) return false;
    if (ticket.signal?.aborted) return false;
    if (expectedTab && state.activeTab !== expectedTab) return false;
    return true;
  }

  function abortChannel(channel) {
    const slot = state.requests[channel];
    slot.seq += 1;
    if (slot.controller) {
      const ctrl = slot.controller;
      slot.controller = null;
      slot.inFlight = false;
      ctrl.abort();
    } else {
      slot.inFlight = false;
    }
    setLoading(channel, false);
  }

  function abortAllRequests() {
    abortChannel("board");
    abortChannel("overview");
    abortChannel("detail");
    abortChannel("collabStatus");
  }

  function clearSearchDebounce() {
    if (searchDebounce !== null) {
      clearTimeoutImpl(searchDebounce);
      searchDebounce = null;
    }
  }

  function stopLeaseTimer() {
    if (state.leaseTimer !== null) {
      clearIntervalImpl(state.leaseTimer);
      state.leaseTimer = null;
    }
  }

  function updateLeaseCountdowns() {
    if (state.hidden) return;
    const nowMs = Date.now();
    const nodes = els.boardColumns?.querySelectorAll?.("[data-lease-state]") ?? [];
    for (const node of nodes) {
      const leaseState = node.dataset?.leaseState || null;
      const exp = Number(node.dataset?.leaseExpiresAt);
      const badge = computeLeaseBadge(
        { leaseState, leaseExpiresAt: Number.isFinite(exp) && exp > 0 ? exp : null },
        nowMs,
      );
      if (badge) {
        node.className = badge.className;
        node.textContent = badge.text;
      }
    }
    const drawerNodes = els.drawerBody?.querySelectorAll?.("[data-lease-state]") ?? [];
    for (const node of drawerNodes) {
      const leaseState = node.dataset?.leaseState || null;
      const exp = Number(node.dataset?.leaseExpiresAt);
      const badge = computeLeaseBadge(
        { leaseState, leaseExpiresAt: Number.isFinite(exp) && exp > 0 ? exp : null },
        nowMs,
      );
      if (badge) {
        node.className = badge.className;
        node.textContent = badge.text;
      }
    }
  }

  function ensureLeaseTimer() {
    const hasTimedLease =
      state.tasks.some((t) => Number.isFinite(Number(t?.leaseExpiresAt)) && Number(t.leaseExpiresAt) > 0) ||
      Boolean(state.drawerTask && Number.isFinite(Number(state.drawerTask.leaseExpiresAt)) && Number(state.drawerTask.leaseExpiresAt) > 0);
    if (!hasTimedLease || state.hidden) {
      stopLeaseTimer();
      return;
    }
    if (state.leaseTimer === null && typeof setIntervalImpl === "function") {
      state.leaseTimer = setIntervalImpl(updateLeaseCountdowns, 1000);
    }
  }

  function syncPresetChips() {
    if (!els.presetBar) return;
    const st = els.stateFilter.value;
    const pr = els.priorityFilter.value;
    const lease = els.leaseFilter.value;
    const q = els.searchInput.value.trim();
    let activePreset = "";
    if (!q && !pr && !state.blockedOnly) {
      if (!st && !lease) activePreset = "all";
      else if (st === "open" && !lease) activePreset = "open";
      else if (!st && lease === "active") activePreset = "lease-active";
      else if (!st && lease === "expired") activePreset = "lease-expired";
    } else if (!q && !pr && !st && !lease && state.blockedOnly) {
      activePreset = "blocked";
    }
    const buttons = els.presetBar.querySelectorAll?.("button[data-preset]") ?? [];
    for (const btn of buttons) {
      const isMatch = btn.dataset?.preset === activePreset;
      btn.classList?.toggle?.("is-active", isMatch);
      btn.setAttribute?.("aria-pressed", String(isMatch));
    }
  }

  function hasActiveFilters() {
    return Boolean(
      els.searchInput.value.trim() ||
      els.stateFilter.value ||
      els.priorityFilter.value ||
      els.leaseFilter.value ||
      state.blockedOnly,
    );
  }

  function clearFilters() {
    clearSearchDebounce();
    state.offset = 0;
    state.blockedOnly = false;
    els.searchInput.value = "";
    els.stateFilter.value = "";
    els.priorityFilter.value = "";
    els.leaseFilter.value = "";
    syncPresetChips();
    return fetchBoard();
  }

  function applyPreset(presetKey) {
    clearSearchDebounce();
    state.offset = 0;
    state.blockedOnly = false;
    els.searchInput.value = "";
    els.priorityFilter.value = "";
    els.stateFilter.value = "";
    els.leaseFilter.value = "";
    if (presetKey === "open") {
      els.stateFilter.value = "open";
    } else if (presetKey === "lease-active") {
      els.leaseFilter.value = "active";
    } else if (presetKey === "lease-expired") {
      els.leaseFilter.value = "expired";
    } else if (presetKey === "blocked") {
      state.blockedOnly = true;
    }
    syncPresetChips();
    return fetchBoard();
  }

  async function copyText(text, btn, idleLabel) {
    const value = String(text ?? "");
    let copied = false;
    try {
      const clipboard = globalThis.navigator?.clipboard;
      if (clipboard && typeof clipboard.writeText === "function") {
        await clipboard.writeText(value);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (btn) {
      btn.textContent = copied ? "已复制" : "请手动复制";
      setTimeoutImpl(() => {
        btn.textContent = idleLabel;
      }, 1500);
    }
    if (!copied) showBanner(`已选中文本，请手动复制：${value}`);
    return copied;
  }

  function closeDrawer() {
    abortChannel("detail");
    state.drawerTaskId = null;
    state.drawerTask = null;
    els.drawerBackdrop.classList.add("hidden");
    els.detailDrawer.classList.add("hidden");
    els.drawerTitle.textContent = "—";
    els.drawerBody.textContent = "";
    ensureLeaseTimer();
  }

  function clearAllData({ resetOffset = false } = {}) {
    state.tasks = [];
    state.summary = null;
    state.overview = null;
    state.collabStatus = null;
    state.collabStatusLoaded = false;
    state.pagination = null;
    if (resetOffset) state.offset = 0;
    stopLeaseTimer();
    setStale(false);
    renderSummary(null);
    renderBoard([]);
    renderPagination(null);
    renderOverview(null);
    renderCollabStatus(null);
    closeDrawer();
    els.lastUpdated.textContent = "未同步";
  }

  function handleUnauthorized({ message = "请使用 Google 账号登录以查看控制台。", authError = "" } = {}) {
    state.authVersion += 1;
    state.auth = {
      ...state.auth,
      authenticated: false,
      displayName: null,
      maskedEmail: null,
      expiresAt: null,
    };
    updateAuthUi();
    clearSearchDebounce();
    abortAllRequests();
    clearAllData();
    els.authPanel.classList.remove("hidden");
    showAuthError(authError);
    showBanner(message);
  }

  function clearToken() {
    state.token = "";
    state.authVersion += 1;
    clearSearchDebounce();
    abortAllRequests();
    clearAllData({ resetOffset: true });
    if (els.tokenInput) els.tokenInput.value = "";
    if (els.tokenClear) els.tokenClear.classList.add("hidden");
    els.authPanel.classList.remove("hidden");
    showAuthError("");
    showBanner("已清除当前标签页中的访问令牌。");
  }

  function connectToken(rawValue) {
    const nextToken = String(rawValue ?? "").trim();
    const tokenChanged = nextToken !== state.token;
    state.token = nextToken;
    if (els.tokenInput) els.tokenInput.value = "";
    if (!nextToken) {
      clearToken();
      return Promise.resolve();
    }
    if (tokenChanged) {
      state.authVersion += 1;
      clearSearchDebounce();
      abortAllRequests();
      clearAllData({ resetOffset: true });
      showAuthError("");
      showBanner("");
      if (els.tokenClear) els.tokenClear.classList.remove("hidden");
    }
    return refreshActive();
  }

  async function checkAuthStatus() {
    try {
      const res = await fetchImpl("/ui/auth/me", {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!res.ok) return state.auth;
      const data = await res.json();
      state.auth = {
        authenticated: Boolean(data?.authenticated),
        displayName: data?.displayName ?? null,
        maskedEmail: data?.maskedEmail ?? null,
        expiresAt: data?.expiresAt ?? null,
        oauthAvailable: data?.oauthAvailable !== false,
        localHttpTrial: Boolean(data?.localHttpTrial),
        message: data?.message ?? null,
      };
      updateAuthUi();
      if (state.auth.authenticated) {
        els.authPanel.classList.add("hidden");
        showAuthError("");
      } else {
        els.authPanel.classList.remove("hidden");
      }
      return state.auth;
    } catch {
      return state.auth;
    }
  }

  async function logout() {
    state.authVersion += 1;
    clearSearchDebounce();
    abortAllRequests();
    try {
      await fetchImpl("/ui/auth/logout", {
        method: "POST",
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch {
      // Clear local UI state even if network request fails.
    }
    state.token = "";
    state.auth = {
      ...state.auth,
      authenticated: false,
      displayName: null,
      maskedEmail: null,
      expiresAt: null,
    };
    updateAuthUi();
    clearAllData({ resetOffset: true });
    els.authPanel.classList.remove("hidden");
    showAuthError("");
    showBanner("已退出登录。");
  }

  function renderSummary(summary) {
    const s = summary?.byState ?? {};
    els.statTotal.textContent = String(summary?.total ?? 0);
    els.statOpen.textContent = String(s.open ?? 0);
    els.statActive.textContent = String((s.claimed ?? 0) + (s.running ?? 0));
    els.statAttention.textContent = String(
      (s.review ?? 0) + (s.failed ?? 0) + (s.interrupted ?? 0) + (s.stopped ?? 0),
    );
    els.statDone.textContent = String(s.done ?? 0);
    els.statBlocked.textContent = String(summary?.blockedCount ?? 0);
  }

  function renderPagination(pagination) {
    if (!els.boardPagination) return;
    if (!pagination) {
      els.boardPagination.classList.add("hidden");
      if (els.paginationInfo) els.paginationInfo.textContent = "";
      if (els.pagePrev) els.pagePrev.disabled = true;
      if (els.pageNext) els.pageNext.disabled = true;
      return;
    }
    const offset = Math.max(0, Number(pagination.offset) || 0);
    const limit = Math.max(1, Number(pagination.limit) || state.limit);
    const total = Math.max(0, Number(pagination.total) || 0);
    const returned = Math.max(0, Number(pagination.returned ?? state.tasks.length) || 0);
    const hasMore = Boolean(pagination.hasMore ?? (offset + returned < total));
    const truncated = Boolean(pagination.truncated ?? (hasMore || total > returned));
    const shouldShow = total > limit || offset > 0 || hasMore || truncated;

    if (!shouldShow) {
      els.boardPagination.classList.add("hidden");
      if (els.paginationInfo) els.paginationInfo.textContent = "";
      if (els.pagePrev) els.pagePrev.disabled = true;
      if (els.pageNext) els.pageNext.disabled = true;
      return;
    }

    const start = total === 0 || returned === 0 ? 0 : offset + 1;
    const end = total === 0 || returned === 0 ? 0 : offset + returned;
    let info = `显示 ${start}-${end} / 共 ${total} 项`;
    if (truncated) info += "（已分页，切换页码查看其余任务）";
    if (els.paginationInfo) els.paginationInfo.textContent = info;
    if (els.pagePrev) els.pagePrev.disabled = offset <= 0;
    if (els.pageNext) els.pageNext.disabled = !hasMore;
    els.boardPagination.classList.remove("hidden");
  }

  function buildTaskCard(task) {
    const btn = el("button", "task-card");
    btn.type = "button";
    btn.dataset.taskId = task.id;

    const top = el("div", "card-top");
    const left = el("div", "card-meta");
    left.append(el("span", `pill pill-${task.priority || "normal"}`, task.priority || "normal"));
    left.append(el("span", `pill pill-state-${task.state || "open"}`, task.state || "open"));
    if (Array.isArray(task.blockedBy) && task.blockedBy.length > 0) {
      left.append(el("span", "pill pill-blocked", `阻塞 ${task.blockedBy.length}`));
    }
    if (Number(task.dependentsCount) > 0) {
      left.append(el("span", "pill pill-dep-info", `被依赖 ${task.dependentsCount}`));
    }
    const leaseBadge = computeLeaseBadge(task);
    if (leaseBadge) {
      const leasePill = el("span", leaseBadge.className, leaseBadge.text);
      leasePill.dataset.leaseState = task.leaseState || "";
      if (Number.isFinite(Number(task.leaseExpiresAt)) && Number(task.leaseExpiresAt) > 0) {
        leasePill.dataset.leaseExpiresAt = String(task.leaseExpiresAt);
      }
      left.append(leasePill);
    }
    top.append(left);
    top.append(el("span", "mono", `rev ${task.rev ?? 0}`));

    const title = el("h3", "card-title", task.title || "(无标题)");

    const meta = el("div", "card-meta");
    meta.append(el("span", "mono", `#${shortId(task.id)}`));
    if (task.owner) meta.append(el("span", "", `owner: ${shortId(task.owner)}`));
    if (task.leaseState && !leaseBadge) meta.append(el("span", "", `lease: ${task.leaseState}`));
    if (task.fileCount) meta.append(el("span", "", `${task.fileCount} files`));
    meta.append(el("span", "", formatTime(task.updated)));

    btn.append(top, title, meta);
    btn.addEventListener("click", () => openTaskDetail(task.id));
    return btn;
  }

  function renderBoard(tasks) {
    els.boardColumns.textContent = "";
    const stateVal = els.stateFilter.value;

    if (tasks.length === 0 && hasActiveFilters()) {
      const box = el("div", "empty-state-box");
      box.append(el("p", "meta-text", "当前筛选条件下没有匹配的任务。"));
      const resetBtn = el("button", "btn btn-ghost btn-sm", "清除筛选");
      resetBtn.type = "button";
      resetBtn.addEventListener("click", clearFilters);
      box.append(resetBtn);
      els.boardColumns.append(box);
      return;
    }

    for (const col of COLUMNS) {
      const items = tasks.filter((t) => col.states.includes(t.state));
      if (col.hideWhenEmpty && items.length === 0 && !col.states.includes(stateVal)) {
        continue;
      }

      const section = el("section", "column");
      section.dataset.column = col.key;

      const header = el("div", "column-header");
      header.append(el("h2", "column-title", col.label));
      header.append(el("span", "column-count", String(items.length)));

      const list = el("div", "card-list");
      if (items.length === 0) {
        list.append(el("div", "empty-col", "暂无任务"));
      } else {
        for (const task of items) {
          list.append(buildTaskCard(task));
        }
      }

      section.append(header, list);
      els.boardColumns.append(section);
    }
  }

  function renderCollabStatus(data) {
    if (!els.collabStatusPanel) return;
    if (!data) {
      if (els.csBadgeQueue) {
        els.csBadgeQueue.className = "pill pill-state-cancelled";
        els.csBadgeQueue.textContent = "队列 —";
      }
      if (els.csBadgeModels) {
        els.csBadgeModels.className = "pill pill-state-cancelled";
        els.csBadgeModels.textContent = "模型 —";
      }
      if (els.csBadgeQuota) {
        els.csBadgeQuota.className = "pill pill-state-cancelled";
        els.csBadgeQuota.textContent = "额度 —";
      }
      if (els.csUpdated) els.csUpdated.textContent = "展开时读取只读摘要（不触发模型/额度实时探测）";
      if (els.csQueueContent) els.csQueueContent.textContent = "尚未加载";
      if (els.csModelsContent) els.csModelsContent.textContent = "尚未加载";
      if (els.csQuotaContent) els.csQuotaContent.textContent = "尚未加载";
      return;
    }

    const q = data.queue ?? { available: false, counts: { total: 0, waiting: 0, running: 0, blocked: 0 }, items: [] };
    const m = data.models ?? { available: false, status: "idle", count: 0, items: [], message: null };
    const quota = data.quota ?? { status: "unknown", cli: "unknown", accountVerified: false, reason: null };

    if (els.csUpdated) {
      els.csUpdated.textContent = `更新于 ${formatTime(data.generatedAt)}${data.live ? "（含实时探测）" : "（轻量摘要）"}`;
    }

    if (els.csBadgeQueue) {
      const qTotal = q.counts?.total ?? 0;
      const hasBlocked = (q.counts?.blocked ?? 0) > 0;
      els.csBadgeQueue.className = hasBlocked
        ? "pill pill-lease-expired"
        : qTotal > 0
          ? "pill pill-lease-expiring"
          : "pill pill-lease-active";
      els.csBadgeQueue.textContent = `队列 ${qTotal}`;
    }

    if (els.csBadgeModels) {
      if (m.status === "ok") {
        els.csBadgeModels.className = "pill pill-lease-active";
        els.csBadgeModels.textContent = `模型 ${m.count ?? m.items?.length ?? 0}`;
      } else if (m.status === "idle") {
        els.csBadgeModels.className = "pill pill-state-cancelled";
        els.csBadgeModels.textContent = "模型 待探测";
      } else {
        els.csBadgeModels.className = "pill pill-lease-expiring";
        els.csBadgeModels.textContent = "模型 不可用";
      }
    }

    if (els.csBadgeQuota) {
      if (quota.status === "available") {
        els.csBadgeQuota.className = "pill pill-lease-active";
        els.csBadgeQuota.textContent = "额度 可用";
      } else if (quota.status === "exhausted") {
        els.csBadgeQuota.className = "pill pill-lease-expired";
        els.csBadgeQuota.textContent = "额度 耗尽";
      } else {
        els.csBadgeQuota.className = "pill pill-state-cancelled";
        els.csBadgeQuota.textContent = "额度 未知";
      }
    }

    if (els.csQueueContent) {
      els.csQueueContent.textContent = "";
      if (!q.available) {
        els.csQueueContent.append(el("p", "meta-text", "当前无法读取 Fallback 队列。"));
      } else {
        const c = q.counts ?? {};
        els.csQueueContent.append(
          el(
            "p",
            "meta-text",
            `共 ${c.total ?? 0} 项 · 等待 ${c.waiting ?? 0} · 运行 ${c.running ?? 0} · 阻塞 ${c.blocked ?? 0}`,
          ),
        );
        if (Array.isArray(q.items) && q.items.length > 0) {
          const ul = el("ul", "cs-list");
          for (const item of q.items) {
            const li = el("li", "cs-item");
            const top = el("div", "cs-item-top");
            const jumpBtn = el("button", "btn btn-ghost btn-sm mono", `#${shortId(item.id)}`);
            jumpBtn.type = "button";
            jumpBtn.addEventListener("click", () => openTaskDetail(item.id));
            top.append(jumpBtn);
            top.append(el("span", "pill pill-state-review", item.state || "unknown"));
            li.append(top);
            if (item.title) li.append(el("div", "", item.title));
            if (item.reason) li.append(el("div", "meta-text", `原因：${item.reason}`));
            if (item.retryAt) li.append(el("div", "meta-text mono", `重试：${formatTime(item.retryAt)}`));
            ul.append(li);
          }
          els.csQueueContent.append(ul);
        } else {
          els.csQueueContent.append(el("p", "meta-text", "队列为空。"));
        }
      }
    }

    if (els.csModelsContent) {
      els.csModelsContent.textContent = "";
      if (Array.isArray(m.items) && m.items.length > 0) {
        const ul = el("ul", "cs-list");
        for (const model of m.items) {
          const li = el("li", "cs-item");
          const top = el("div", "cs-item-top");
          top.append(el("span", "mono", model.id));
          if (model.default) top.append(el("span", "pill pill-lease-active", "默认"));
          li.append(top);
          if (Array.isArray(model.efforts) && model.efforts.length > 0) {
            li.append(el("div", "meta-text", `efforts: ${model.efforts.join(", ")}`));
          }
          if (model.description) {
            li.append(el("div", "meta-text", model.description));
          }
          ul.append(li);
        }
        els.csModelsContent.append(ul);
      } else {
        els.csModelsContent.append(el("p", "meta-text", m.message || "暂无模型信息。"));
      }
    }

    if (els.csQuotaContent) {
      els.csQuotaContent.textContent = "";
      const ul = el("ul", "cs-list");
      const summaryLi = el("li", "cs-item");
      summaryLi.append(el("div", "", `状态：${quota.status || "unknown"} · CLI：${quota.cli || "unknown"}`));
      summaryLi.append(
        el("div", "meta-text", `账号校验：${quota.accountVerified ? "已验证" : "未验证"} · 并发任务：${quota.activeJobs ?? 0}/${quota.maxConcurrentJobs ?? 3}`),
      );
      if (quota.observedAt) {
        summaryLi.append(el("div", "meta-text mono", `观测时间：${formatTime(quota.observedAt)}`));
      }
      if (quota.resetAt) {
        summaryLi.append(el("div", "meta-text mono", `预计重置：${formatTime(quota.resetAt)}`));
      }
      if (quota.reason) {
        summaryLi.append(el("div", "meta-text", `说明：${quota.reason}`));
      }
      ul.append(summaryLi);
      els.csQuotaContent.append(ul);
    }
  }

  function renderOverview(data) {
    if (!data) {
      els.ovStatusPill.className = "pill pill-health-unknown";
      els.ovStatusPill.textContent = "未知";
      els.ovServerName.textContent = "agent-mcp-node";
      els.ovVersion.textContent = "—";
      els.ovInstanceId.textContent = "—";
      els.ovInstanceId.title = "";
      els.ovUptime.textContent = "—";
      els.ovInflight.textContent = "0";
      els.ovComponents.textContent = "";
      els.ovWorkload.textContent = "";
      els.ovQuickLinks.textContent = "";
      return;
    }

    const status = data.status || "unknown";
    els.ovStatusPill.className = `pill pill-health-${status}`;
    els.ovStatusPill.textContent = data.statusLabel || status;
    els.ovServerName.textContent = data.server?.name || "agent-mcp-node";
    els.ovVersion.textContent = data.server?.version || "—";
    els.ovInstanceId.textContent = data.server?.instanceId ? shortId(data.server.instanceId) : "—";
    els.ovInstanceId.title = data.server?.instanceId || "";
    els.ovUptime.textContent = formatUptime(data.runtime?.uptimeSeconds);
    els.ovInflight.textContent = String(data.runtime?.inFlight ?? 0);

    els.ovComponents.textContent = "";
    const comps = data.components ?? {};
    for (const key of ["http", "oauth", "collaboration", "desktop"]) {
      const comp = comps[key] ?? { enabled: false, ready: false, status: "unknown", label: "未知" };
      const card = el("div", "component-card");
      card.dataset.component = key;

      const top = el("div", "component-card-top");
      top.append(el("h4", "component-name", COMPONENT_LABELS[key] || key));
      top.append(el("span", `pill pill-health-${comp.status || "unknown"}`, comp.label || comp.status || "未知"));

      const meta = el("div", "component-meta");
      meta.append(el("span", "mono", `status: ${comp.status || "unknown"}`));
      meta.append(el("span", "", comp.enabled ? (comp.ready ? "就绪" : "未就绪") : "未启用"));
      if (comp.inFlight !== undefined) meta.append(el("span", "", `inFlight: ${comp.inFlight}`));
      if (comp.activeJobs !== undefined) meta.append(el("span", "", `activeJobs: ${comp.activeJobs}`));

      card.append(top, meta);
      els.ovComponents.append(card);
    }

    els.ovWorkload.textContent = "";
    const summary = data.board?.summary ?? {};
    const leases = data.board?.leases ?? {};
    const cards = [
      ["全部任务", summary.total ?? 0],
      ["活跃租约", leases.active ?? 0],
      ["过期租约", leases.expired ?? 0],
      ["需关注", data.board?.attentionCount ?? 0],
      ["被阻塞", summary.blockedCount ?? 0],
      ["待认领", summary.byState?.open ?? 0],
    ];
    for (const [label, value] of cards) {
      const c = el("div", "stat-card");
      c.append(el("span", "stat-label", label));
      c.append(el("strong", "stat-value", String(value)));
      els.ovWorkload.append(c);
    }

    els.ovQuickLinks.textContent = "";
    const links = Array.isArray(data.quickLinks) ? data.quickLinks : [];
    for (const link of links) {
      const btn = el("button", `quick-link-btn quick-link-${link.tone || "neutral"}`);
      btn.type = "button";
      btn.dataset.quickLink = link.key;
      btn.append(el("span", "quick-link-label", `${link.label} →`));
      btn.append(el("span", "quick-link-count", String(link.count ?? 0)));
      btn.addEventListener("click", () => applyQuickFilter(link.filter, link.key));
      els.ovQuickLinks.append(btn);
    }
  }

  function switchTab(tab) {
    const next = tab === "overview" ? "overview" : "board";
    state.activeTab = next;

    const isBoard = next === "board";
    els.tabBoard.classList.toggle("is-active", isBoard);
    els.tabBoard.setAttribute("aria-selected", String(isBoard));
    els.tabOverview.classList.toggle("is-active", !isBoard);
    els.tabOverview.setAttribute("aria-selected", String(!isBoard));

    els.boardView.classList.toggle("hidden", !isBoard);
    els.overviewView.classList.toggle("hidden", isBoard);

    // Abort the inactive tab's pending request so it cannot mutate shared state.
    if (isBoard) {
      abortChannel("overview");
      return fetchBoard();
    }
    abortChannel("board");
    return fetchOverview();
  }

  function applyQuickFilter(filter, linkKey = "") {
    clearSearchDebounce();
    state.offset = 0;
    state.blockedOnly = Boolean(filter?.blocked);
    els.searchInput.value = filter?.q ?? "";
    const nextState = linkKey === "active" ? "active" : (filter?.state ?? "");
    els.stateFilter.value = nextState;
    els.priorityFilter.value = filter?.priority ?? "";
    els.leaseFilter.value = filter?.lease ?? "";
    syncPresetChips();
    return switchTab("board");
  }

  async function fetchCollabStatus({ live = false } = {}) {
    if (!els.collabStatusPanel) return;
    const ticket = beginRequest("collabStatus");
    if (els.csRefreshBtn) els.csRefreshBtn.disabled = true;
    if (els.csLiveBtn) els.csLiveBtn.disabled = true;
    if (els.csUpdated) els.csUpdated.textContent = live ? "正在探测队列、模型与额度…" : "正在读取只读摘要…";
    try {
      const url = live ? "/api/collab/status?live=1" : "/api/collab/status";
      const res = await fetchImpl(url, {
        headers: authHeaders(),
        credentials: "same-origin",
        cache: "no-store",
        signal: ticket.signal,
      });
      if (!isTicketCurrent(ticket)) return;
      if (res.status === 401) {
        handleUnauthorized({
          message: "登录会话已失效或未登录，请使用 Google 账号重新登录。",
          authError: state.token
            ? "令牌无效或已过期，请重新登录。"
            : "当前会话未认证或已过期，请点击「使用 Google 登录」。",
        });
        return;
      }
      if (!res.ok) {
        if (els.csUpdated) els.csUpdated.textContent = `读取队列与额度状态失败（HTTP ${res.status}）`;
        return;
      }
      const data = await res.json();
      if (!isTicketCurrent(ticket)) return;
      state.collabStatus = data;
      state.collabStatusLoaded = true;
      renderCollabStatus(data);
    } catch (err) {
      if (isAbortError(err, ticket.signal) || !isTicketCurrent(ticket)) return;
      if (els.csUpdated) els.csUpdated.textContent = "网络错误，未能读取队列与额度状态。";
    } finally {
      finishRequest(ticket);
      if (els.csRefreshBtn) els.csRefreshBtn.disabled = false;
      if (els.csLiveBtn) els.csLiveBtn.disabled = false;
    }
  }

  async function fetchBoard({ isAuto = false } = {}) {
    if (isAuto && state.requests.board.inFlight) return;

    const ticket = beginRequest("board");
    const params = new URLSearchParams();
    const q = els.searchInput.value.trim();
    const st = els.stateFilter.value;
    const pr = els.priorityFilter.value;
    const lease = els.leaseFilter.value;
    if (q) params.set("q", q);
    if (st) params.set("state", st);
    if (pr) params.set("priority", pr);
    if (lease) params.set("lease", lease);
    if (state.blockedOnly) params.set("blocked", "true");
    if (state.offset > 0) params.set("offset", String(state.offset));
    if (state.limit !== DEFAULT_PAGE_LIMIT) params.set("limit", String(state.limit));

    const query = params.toString();
    const url = query ? `/api/board?${query}` : "/api/board";

    try {
      const res = await fetchImpl(url, {
        headers: authHeaders(),
        credentials: "same-origin",
        cache: "no-store",
        signal: ticket.signal,
      });
      if (!isTicketCurrent(ticket, "board")) return;

      if (res.status === 401) {
        handleUnauthorized({
          message: "登录会话已失效或未登录，请使用 Google 账号重新登录。",
          authError: state.token
            ? "令牌无效或已过期，请重新登录。"
            : "当前会话未认证或已过期，请点击「使用 Google 登录」。",
        });
        return;
      }
      if (!res.ok) {
        setStale(state.tasks.length > 0 || Boolean(state.summary));
        showBanner(
          state.stale
            ? `读取看板失败（HTTP ${res.status}），当前显示可能为旧数据。`
            : `读取看板失败（HTTP ${res.status}）。`,
        );
        return;
      }
      const data = await res.json();
      if (!isTicketCurrent(ticket, "board")) return;

      showAuthError("");
      showBanner("");
      setStale(false);
      state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
      state.summary = data.summary ?? null;
      state.pagination = data.pagination ?? null;
      if (state.pagination && Number.isFinite(Number(state.pagination.offset))) {
        state.offset = Math.max(0, Number(state.pagination.offset));
      }
      els.authPanel.classList.add("hidden");
      if (state.token && els.tokenClear) {
        els.tokenClear.classList.remove("hidden");
      }
      renderSummary(state.summary);
      renderBoard(state.tasks);
      renderPagination(state.pagination);
      syncPresetChips();
      ensureLeaseTimer();
      els.lastUpdated.textContent = `更新于 ${formatTime(data.generatedAt)}`;
    } catch (err) {
      if (isAbortError(err, ticket.signal) || !isTicketCurrent(ticket, "board")) return;
      setStale(state.tasks.length > 0 || Boolean(state.summary));
      showBanner(
        state.stale
          ? "无法连接到 MCP 服务，当前显示可能为旧数据。"
          : "无法连接到 MCP 服务，请确认服务正在运行。",
      );
    } finally {
      finishRequest(ticket);
    }
  }

  async function fetchOverview({ isAuto = false } = {}) {
    if (isAuto && state.requests.overview.inFlight) return;

    const ticket = beginRequest("overview");
    try {
      const res = await fetchImpl("/api/overview", {
        headers: authHeaders(),
        credentials: "same-origin",
        cache: "no-store",
        signal: ticket.signal,
      });
      if (!isTicketCurrent(ticket, "overview")) return;

      if (res.status === 401) {
        handleUnauthorized({
          message: "登录会话已失效或未登录，请使用 Google 账号重新登录。",
          authError: state.token
            ? "令牌无效或已过期，请重新登录。"
            : "当前会话未认证或已过期，请点击「使用 Google 登录」。",
        });
        return;
      }
      if (!res.ok) {
        setStale(Boolean(state.overview));
        showBanner(
          state.stale
            ? `读取服务总览失败（HTTP ${res.status}），当前显示可能为旧数据。`
            : `读取服务总览失败（HTTP ${res.status}）。`,
        );
        return;
      }
      const data = await res.json();
      if (!isTicketCurrent(ticket, "overview")) return;

      showAuthError("");
      showBanner("");
      setStale(false);
      state.overview = data;
      els.authPanel.classList.add("hidden");
      if (state.token && els.tokenClear) {
        els.tokenClear.classList.remove("hidden");
      }
      renderOverview(data);
      els.lastUpdated.textContent = `更新于 ${formatTime(data.generatedAt)}`;
    } catch (err) {
      if (isAbortError(err, ticket.signal) || !isTicketCurrent(ticket, "overview")) return;
      setStale(Boolean(state.overview));
      showBanner(
        state.stale
          ? "无法连接到 MCP 服务，当前显示可能为旧数据。"
          : "无法连接到 MCP 服务，请确认服务正在运行。",
      );
    } finally {
      finishRequest(ticket);
    }
  }

  function refreshActive(opts = {}) {
    if (state.activeTab === "overview") return fetchOverview(opts);
    return fetchBoard(opts);
  }

  function addKv(grid, label, value, isMono = false) {
    const item = el("div", "kv-item");
    item.append(el("div", "kv-label", label));
    item.append(el("div", isMono ? "kv-value mono" : "kv-value", value ?? "—"));
    grid.append(item);
  }

  function buildDepJumpList(items) {
    const ul = el("ul", "dep-link-list");
    for (const item of items) {
      const depId = typeof item === "string" ? item : item.id;
      const depTitle = typeof item === "object" && item?.title ? item.title : "";
      const depState = typeof item === "object" && item?.state ? item.state : "";
      const li = el("li");
      const btn = el("button", "dep-link-btn");
      btn.type = "button";
      btn.dataset.jumpTaskId = depId;
      const main = el("div", "dep-link-main");
      main.append(el("span", "dep-link-title", depTitle || `#${shortId(depId)}`));
      main.append(el("span", "mono meta-text", depId));
      btn.append(main);
      if (depState) btn.append(el("span", `pill pill-state-${depState}`, depState));
      btn.addEventListener("click", () => openTaskDetail(depId));
      li.append(btn);
      ul.append(li);
    }
    return ul;
  }

  function renderTaskDetail(task) {
    state.drawerTask = task;
    els.drawerEyebrow.textContent = `任务详情（只读） · ${task.project || "agent-mcp-node"}`;
    els.drawerTitle.textContent = task.title || "(无标题)";
    els.drawerBody.textContent = "";

    const branchName = task.branch || `collab/${task.id}`;
    const copyRow = el("div", "copy-actions");
    const copyIdBtn = el("button", "btn btn-ghost btn-sm", "复制 Task ID");
    copyIdBtn.type = "button";
    copyIdBtn.dataset.copy = "task-id";
    copyIdBtn.addEventListener("click", () => copyText(task.id, copyIdBtn, "复制 Task ID"));
    const copyBranchBtn = el("button", "btn btn-ghost btn-sm", "复制分支名");
    copyBranchBtn.type = "button";
    copyBranchBtn.dataset.copy = "branch";
    copyBranchBtn.addEventListener("click", () => copyText(branchName, copyBranchBtn, "复制分支名"));
    copyRow.append(copyIdBtn, copyBranchBtn);
    els.drawerBody.append(copyRow);

    const grid = el("div", "kv-grid");
    addKv(grid, "ID", task.id, true);
    addKv(grid, "Revision", `rev ${task.rev ?? 0}`, true);
    addKv(grid, "状态", task.state || "—");
    addKv(grid, "优先级", task.priority || "—");
    addKv(grid, "execution", task.execution || "auto");
    addKv(grid, "route", task.route || "—");
    addKv(grid, "分支名", branchName, true);
    addKv(grid, "owner", task.owner || "—", true);
    const leaseItem = el("div", "kv-item");
    leaseItem.append(el("div", "kv-label", "leaseState"));
    const leaseVal = el("div", "kv-value");
    const badge = computeLeaseBadge(task);
    if (badge) {
      const pill = el("span", badge.className, badge.text);
      pill.dataset.leaseState = task.leaseState || "";
      if (Number.isFinite(Number(task.leaseExpiresAt)) && Number(task.leaseExpiresAt) > 0) {
        pill.dataset.leaseExpiresAt = String(task.leaseExpiresAt);
      }
      leaseVal.append(pill);
    } else {
      leaseVal.textContent = task.leaseState || "—";
    }
    leaseItem.append(leaseVal);
    grid.append(leaseItem);
    addKv(grid, "更新时间", formatTime(task.updated));
    addKv(grid, "fileCount", String(task.fileCount ?? 0));
    els.drawerBody.append(grid);

    const blockedSection = el("section", "detail-section");
    blockedSection.append(el("h3", "", "blockedBy 依赖阻塞"));
    const blockedItems = Array.isArray(task.blockedByDetails) && task.blockedByDetails.length > 0
      ? task.blockedByDetails
      : (Array.isArray(task.blockedBy) ? task.blockedBy : []);
    if (blockedItems.length > 0) {
      blockedSection.append(buildDepJumpList(blockedItems));
    } else {
      blockedSection.append(el("p", "meta-text", "无未完成阻塞依赖。"));
    }
    els.drawerBody.append(blockedSection);

    const dependentsSection = el("section", "detail-section");
    dependentsSection.append(el("h3", "", "dependents 被阻塞子任务"));
    const dependents = Array.isArray(task.dependents) ? task.dependents : [];
    if (dependents.length > 0) {
      dependentsSection.append(buildDepJumpList(dependents));
    } else {
      dependentsSection.append(el("p", "meta-text", "无下游依赖任务。"));
    }
    els.drawerBody.append(dependentsSection);

    const scopeSection = el("section", "detail-section");
    scopeSection.append(el("h3", "", "fileScope"));
    if (Array.isArray(task.fileScope) && task.fileScope.length > 0) {
      const ul = el("ul", "detail-list");
      for (const f of task.fileScope) ul.append(el("li", "mono", f));
      scopeSection.append(ul);
    } else {
      scopeSection.append(el("p", "meta-text", "未指定 fileScope。"));
    }
    els.drawerBody.append(scopeSection);

    const desc = task.summary?.description;
    if (desc) {
      const sec = el("section", "detail-section");
      sec.append(el("h3", "", "任务说明（已脱敏）"));
      sec.append(el("pre", "detail-pre", desc));
      els.drawerBody.append(sec);
    }

    const criteria = task.summary?.acceptanceCriteria;
    if (Array.isArray(criteria) && criteria.length > 0) {
      const sec = el("section", "detail-section");
      sec.append(el("h3", "", "验收标准"));
      const ul = el("ul", "detail-list");
      for (const c of criteria) ul.append(el("li", "", c));
      sec.append(ul);
      els.drawerBody.append(sec);
    }

    if (task.summary?.result) {
      const sec = el("section", "detail-section");
      sec.append(el("h3", "", "结果摘要（已脱敏）"));
      sec.append(el("pre", "detail-pre", task.summary.result));
      els.drawerBody.append(sec);
    }

    const histSection = el("section", "detail-section");
    histSection.append(el("h3", "", "最近事件"));
    if (Array.isArray(task.history) && task.history.length > 0) {
      const ul = el("ul", "history-list");
      for (const row of task.history) {
        const li = el("li", "history-item");
        const top = el("div", "history-top");
        top.append(el("span", "mono", `rev ${row.rev} · ${row.action || ""}`));
        top.append(el("span", "", `${row.who ? shortId(row.who) + " · " : ""}${formatTime(row.at)}`));
        li.append(top);
        if (row.note) li.append(el("div", "", row.note));
        ul.append(li);
      }
      histSection.append(ul);
    } else {
      histSection.append(el("p", "meta-text", "暂无历史记录。"));
    }
    els.drawerBody.append(histSection);
    ensureLeaseTimer();
  }

  async function openTaskDetail(id) {
    state.drawerTaskId = id;
    state.drawerTask = null;
    els.drawerBackdrop.classList.remove("hidden");
    els.detailDrawer.classList.remove("hidden");
    els.drawerTitle.textContent = "加载中…";
    els.drawerBody.textContent = "";

    const ticket = beginRequest("detail");
    try {
      const res = await fetchImpl(`/api/tasks/${encodeURIComponent(id)}`, {
        headers: authHeaders(),
        credentials: "same-origin",
        cache: "no-store",
        signal: ticket.signal,
      });
      if (!isTicketCurrent(ticket) || state.drawerTaskId !== id) return;

      if (res.status === 401) {
        handleUnauthorized({
          message: "登录会话已失效或未登录，请使用 Google 账号重新登录。",
          authError: state.token
            ? "令牌无效或已过期，请重新登录。"
            : "当前会话未认证或已过期，请点击「使用 Google 登录」。",
        });
        return;
      }
      if (!res.ok) {
        els.drawerTitle.textContent = "无法加载任务详情";
        els.drawerBody.textContent = "";
        els.drawerBody.append(el("p", "error-text", `请求返回 HTTP ${res.status}`));
        const retryBtn = el("button", "btn btn-ghost btn-sm", "重试");
        retryBtn.type = "button";
        retryBtn.addEventListener("click", () => openTaskDetail(id));
        els.drawerBody.append(retryBtn);
        return;
      }
      const data = await res.json();
      if (!isTicketCurrent(ticket) || state.drawerTaskId !== id) return;

      if (data?.task) renderTaskDetail(data.task);
    } catch (err) {
      if (isAbortError(err, ticket.signal) || !isTicketCurrent(ticket) || state.drawerTaskId !== id) return;
      els.drawerTitle.textContent = "加载失败";
      els.drawerBody.textContent = "";
      els.drawerBody.append(el("p", "error-text", "网络错误，未能获取任务详情。"));
      const retryBtn = el("button", "btn btn-ghost btn-sm", "重试");
      retryBtn.type = "button";
      retryBtn.addEventListener("click", () => openTaskDetail(id));
      els.drawerBody.append(retryBtn);
    } finally {
      finishRequest(ticket);
    }
  }

  function stopAutoRefresh() {
    if (state.timer !== null) {
      clearIntervalImpl(state.timer);
      state.timer = null;
    }
  }

  function updateAutoRefresh() {
    stopAutoRefresh();
    const seconds = Number(els.autoRefresh.value);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    if (state.hidden) return;
    state.timer = setIntervalImpl(() => {
      if (state.hidden) return;
      refreshActive({ isAuto: true });
    }, seconds * 1000);
  }

  function handleVisibilityChange() {
    const nowHidden = Boolean(doc.hidden);
    const wasHidden = state.hidden;
    state.hidden = nowHidden;
    if (nowHidden) {
      stopAutoRefresh();
      stopLeaseTimer();
      return;
    }
    if (wasHidden) {
      ensureLeaseTimer();
      const seconds = Number(els.autoRefresh.value);
      if (Number.isFinite(seconds) && seconds > 0) {
        updateAutoRefresh();
        refreshActive({ isAuto: true });
      }
    }
  }

  function onFilterChange() {
    clearSearchDebounce();
    state.offset = 0;
    state.blockedOnly = false;
    syncPresetChips();
    return fetchBoard();
  }

  els.searchInput.addEventListener("input", () => {
    clearSearchDebounce();
    state.offset = 0;
    syncPresetChips();
    searchDebounce = setTimeoutImpl(() => {
      searchDebounce = null;
      fetchBoard();
    }, 200);
  });
  els.stateFilter.addEventListener("change", onFilterChange);
  els.priorityFilter.addEventListener("change", onFilterChange);
  els.leaseFilter.addEventListener("change", onFilterChange);
  els.refreshBtn.addEventListener("click", () => refreshActive());
  els.autoRefresh.addEventListener("change", updateAutoRefresh);

  if (els.presetBar) {
    const buttons = els.presetBar.querySelectorAll?.("button[data-preset]") ?? [];
    for (const btn of buttons) {
      btn.addEventListener("click", () => {
        applyPreset(btn.dataset?.preset || "all");
      });
    }
  }

  if (els.collabStatusPanel) {
    els.collabStatusPanel.addEventListener("toggle", () => {
      if (els.collabStatusPanel.open && !state.collabStatusLoaded) {
        fetchCollabStatus({ live: false });
      }
    });
  }
  if (els.csRefreshBtn) {
    els.csRefreshBtn.addEventListener("click", () => fetchCollabStatus({ live: false }));
  }
  if (els.csLiveBtn) {
    els.csLiveBtn.addEventListener("click", () => fetchCollabStatus({ live: true }));
  }

  if (els.pagePrev) {
    els.pagePrev.addEventListener("click", () => {
      const limit = Number(state.pagination?.limit) || state.limit;
      state.offset = Math.max(0, state.offset - limit);
      fetchBoard();
    });
  }
  if (els.pageNext) {
    els.pageNext.addEventListener("click", () => {
      if (!state.pagination?.hasMore) return;
      const limit = Number(state.pagination?.limit) || state.limit;
      const nextOffset = Number(state.pagination?.nextOffset);
      state.offset = Number.isFinite(nextOffset) ? nextOffset : state.offset + limit;
      fetchBoard();
    });
  }

  els.tabBoard.addEventListener("click", () => switchTab("board"));
  els.tabOverview.addEventListener("click", () => switchTab("overview"));

  els.themeToggle.addEventListener("click", () => {
    const root = doc.documentElement;
    const current = root.getAttribute("data-theme");
    const next = current === "dark" ? "light" : current === "light" ? "dark" : "dark";
    root.setAttribute("data-theme", next);
    state.theme = next;
  });

  if (els.logoutBtn) {
    els.logoutBtn.addEventListener("click", () => {
      logout();
    });
  }

  if (els.tokenToggle) {
    els.tokenToggle.addEventListener("click", () => {
      els.authPanel.classList.toggle("hidden");
    });
  }

  if (els.tokenConnect && els.tokenInput) {
    els.tokenConnect.addEventListener("click", () => {
      connectToken(els.tokenInput.value);
    });
  }

  if (els.tokenInput) {
    els.tokenInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        connectToken(els.tokenInput.value);
      }
    });
  }

  if (els.tokenClear) {
    els.tokenClear.addEventListener("click", () => {
      clearToken();
    });
  }

  els.drawerClose.addEventListener("click", closeDrawer);
  els.drawerBackdrop.addEventListener("click", closeDrawer);
  doc.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.detailDrawer.classList.contains("hidden")) {
      closeDrawer();
    }
  });
  doc.addEventListener("visibilitychange", handleVisibilityChange);

  if (autoStart) {
    checkAuthStatus().then((auth) => {
      if (auth.authenticated) {
        fetchBoard();
      }
    });
  }

  return {
    state,
    els,
    checkAuthStatus,
    logout,
    fetchBoard,
    fetchOverview,
    fetchCollabStatus,
    openTaskDetail,
    closeDrawer,
    switchTab,
    applyQuickFilter,
    applyPreset,
    clearFilters,
    clearToken,
    connectToken,
    updateAutoRefresh,
    stopAutoRefresh,
    stopLeaseTimer,
    updateLeaseCountdowns,
    handleVisibilityChange,
  };
}

if (typeof document !== "undefined" && document.getElementById("board-columns")) {
  initWebUi();
}
