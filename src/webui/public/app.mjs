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

const state = {
  token: "",
  activeTab: "board",
  tasks: [],
  summary: null,
  overview: null,
  timer: null,
  theme: null,
};

const els = {
  tabBoard: document.getElementById("tab-board"),
  tabOverview: document.getElementById("tab-overview"),
  boardView: document.getElementById("board-view"),
  overviewView: document.getElementById("overview-view"),
  lastUpdated: document.getElementById("last-updated"),
  themeToggle: document.getElementById("theme-toggle"),
  tokenToggle: document.getElementById("token-toggle"),
  refreshBtn: document.getElementById("refresh-btn"),
  authPanel: document.getElementById("auth-panel"),
  tokenInput: document.getElementById("token-input"),
  tokenConnect: document.getElementById("token-connect"),
  tokenClear: document.getElementById("token-clear"),
  authError: document.getElementById("auth-error"),
  statTotal: document.getElementById("stat-total"),
  statOpen: document.getElementById("stat-open"),
  statActive: document.getElementById("stat-active"),
  statAttention: document.getElementById("stat-attention"),
  statDone: document.getElementById("stat-done"),
  statBlocked: document.getElementById("stat-blocked"),
  searchInput: document.getElementById("search-input"),
  stateFilter: document.getElementById("state-filter"),
  priorityFilter: document.getElementById("priority-filter"),
  leaseFilter: document.getElementById("lease-filter"),
  autoRefresh: document.getElementById("auto-refresh"),
  statusBanner: document.getElementById("status-banner"),
  boardColumns: document.getElementById("board-columns"),
  ovStatusPill: document.getElementById("ov-status-pill"),
  ovServerName: document.getElementById("ov-server-name"),
  ovVersion: document.getElementById("ov-version"),
  ovInstanceId: document.getElementById("ov-instance-id"),
  ovUptime: document.getElementById("ov-uptime"),
  ovInflight: document.getElementById("ov-inflight"),
  ovComponents: document.getElementById("ov-components"),
  ovWorkload: document.getElementById("ov-workload"),
  ovQuickLinks: document.getElementById("ov-quick-links"),
  drawerBackdrop: document.getElementById("drawer-backdrop"),
  detailDrawer: document.getElementById("detail-drawer"),
  drawerTitle: document.getElementById("drawer-title"),
  drawerEyebrow: document.getElementById("drawer-eyebrow"),
  drawerBody: document.getElementById("drawer-body"),
  drawerClose: document.getElementById("drawer-close"),
};

function el(tag, className, text) {
  const node = document.createElement(tag);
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
  if (!msg) {
    els.authError.classList.add("hidden");
    els.authError.textContent = "";
    return;
  }
  els.authError.textContent = msg;
  els.authError.classList.remove("hidden");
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

  if (isBoard) fetchBoard();
  else fetchOverview();
}

function applyQuickFilter(filter) {
  els.searchInput.value = filter?.q ?? "";
  els.stateFilter.value = filter?.state ?? "";
  els.priorityFilter.value = filter?.priority ?? "";
  els.leaseFilter.value = filter?.lease ?? "";
  switchTab("board");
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
  if (task.leaseState === "expired") {
    left.append(el("span", "pill pill-blocked", "租约过期"));
  }
  top.append(left);
  top.append(el("span", "mono", `rev ${task.rev ?? 0}`));

  const title = el("h3", "card-title", task.title || "(无标题)");

  const meta = el("div", "card-meta");
  meta.append(el("span", "mono", `#${shortId(task.id)}`));
  if (task.owner) meta.append(el("span", "", `owner: ${shortId(task.owner)}`));
  if (task.leaseState) meta.append(el("span", "", `lease: ${task.leaseState}`));
  if (task.fileCount) meta.append(el("span", "", `${task.fileCount} files`));
  meta.append(el("span", "", formatTime(task.updated)));

  btn.append(top, title, meta);
  btn.addEventListener("click", () => openTaskDetail(task.id));
  return btn;
}

function renderBoard(tasks) {
  els.boardColumns.textContent = "";
  const stateVal = els.stateFilter.value;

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

function renderOverview(data) {
  const status = data?.status || "unknown";
  els.ovStatusPill.className = `pill pill-health-${status}`;
  els.ovStatusPill.textContent = data?.statusLabel || status;
  els.ovServerName.textContent = data?.server?.name || "agent-mcp-node";
  els.ovVersion.textContent = data?.server?.version || "—";
  els.ovInstanceId.textContent = data?.server?.instanceId ? shortId(data.server.instanceId) : "—";
  els.ovInstanceId.title = data?.server?.instanceId || "";
  els.ovUptime.textContent = formatUptime(data?.runtime?.uptimeSeconds);
  els.ovInflight.textContent = String(data?.runtime?.inFlight ?? 0);

  els.ovComponents.textContent = "";
  const comps = data?.components ?? {};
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
  const summary = data?.board?.summary ?? {};
  const leases = data?.board?.leases ?? {};
  const cards = [
    ["全部任务", summary.total ?? 0],
    ["活跃租约", leases.active ?? 0],
    ["过期租约", leases.expired ?? 0],
    ["需关注", data?.board?.attentionCount ?? 0],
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
  const links = Array.isArray(data?.quickLinks) ? data.quickLinks : [];
  for (const link of links) {
    const btn = el("button", `quick-link-btn quick-link-${link.tone || "neutral"}`);
    btn.type = "button";
    btn.dataset.quickLink = link.key;
    btn.append(el("span", "quick-link-label", `${link.label} →`));
    btn.append(el("span", "quick-link-count", String(link.count ?? 0)));
    btn.addEventListener("click", () => applyQuickFilter(link.filter));
    els.ovQuickLinks.append(btn);
  }
}

async function fetchBoard() {
  const params = new URLSearchParams();
  const q = els.searchInput.value.trim();
  const st = els.stateFilter.value;
  const pr = els.priorityFilter.value;
  const lease = els.leaseFilter.value;
  if (q) params.set("q", q);
  if (st) params.set("state", st);
  if (pr) params.set("priority", pr);
  if (lease) params.set("lease", lease);

  const query = params.toString();
  const url = query ? `/api/board?${query}` : "/api/board";

  try {
    const res = await fetch(url, { headers: authHeaders(), cache: "no-store" });
    if (res.status === 401) {
      els.authPanel.classList.remove("hidden");
      showAuthError(state.token ? "令牌无效或已过期，请重新输入。" : "");
      showBanner("需要 OAuth Bearer 访问令牌才能读取看板数据。");
      renderBoard([]);
      return;
    }
    if (!res.ok) {
      showBanner(`读取看板失败（HTTP ${res.status}）。`);
      return;
    }
    const data = await res.json();
    showAuthError("");
    showBanner("");
    state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
    state.summary = data.summary ?? null;
    if (state.token) {
      els.authPanel.classList.add("hidden");
      els.tokenClear.classList.remove("hidden");
    }
    renderSummary(state.summary);
    renderBoard(state.tasks);
    els.lastUpdated.textContent = `更新于 ${formatTime(data.generatedAt)}`;
  } catch {
    showBanner("无法连接到 MCP 服务，请确认服务正在运行。");
  }
}

async function fetchOverview() {
  try {
    const res = await fetch("/api/overview", { headers: authHeaders(), cache: "no-store" });
    if (res.status === 401) {
      els.authPanel.classList.remove("hidden");
      showAuthError(state.token ? "令牌无效或已过期，请重新输入。" : "");
      showBanner("需要 OAuth Bearer 访问令牌才能读取服务总览。");
      return;
    }
    if (!res.ok) {
      showBanner(`读取服务总览失败（HTTP ${res.status}）。`);
      return;
    }
    const data = await res.json();
    showAuthError("");
    showBanner("");
    state.overview = data;
    if (state.token) {
      els.authPanel.classList.add("hidden");
      els.tokenClear.classList.remove("hidden");
    }
    renderOverview(data);
    els.lastUpdated.textContent = `更新于 ${formatTime(data.generatedAt)}`;
  } catch {
    showBanner("无法连接到 MCP 服务，请确认服务正在运行。");
  }
}

function refreshActive() {
  if (state.activeTab === "overview") fetchOverview();
  else fetchBoard();
}

function addKv(grid, label, value, isMono = false) {
  const item = el("div", "kv-item");
  item.append(el("div", "kv-label", label));
  item.append(el("div", isMono ? "kv-value mono" : "kv-value", value ?? "—"));
  grid.append(item);
}

function renderTaskDetail(task) {
  els.drawerEyebrow.textContent = `任务详情（只读） · ${task.project || "agent-mcp-node"}`;
  els.drawerTitle.textContent = task.title || "(无标题)";
  els.drawerBody.textContent = "";

  const grid = el("div", "kv-grid");
  addKv(grid, "ID", task.id, true);
  addKv(grid, "Revision", `rev ${task.rev ?? 0}`, true);
  addKv(grid, "状态", task.state || "—");
  addKv(grid, "优先级", task.priority || "—");
  addKv(grid, "execution", task.execution || "auto");
  addKv(grid, "route", task.route || "—");
  addKv(grid, "owner", task.owner || "—", true);
  addKv(grid, "leaseState", task.leaseState || "—");
  addKv(grid, "更新时间", formatTime(task.updated));
  addKv(grid, "fileCount", String(task.fileCount ?? 0));
  els.drawerBody.append(grid);

  const blockedSection = el("section", "detail-section");
  blockedSection.append(el("h3", "", "blockedBy 依赖阻塞"));
  if (Array.isArray(task.blockedBy) && task.blockedBy.length > 0) {
    const ul = el("ul", "detail-list");
    for (const dep of task.blockedBy) ul.append(el("li", "mono", dep));
    blockedSection.append(ul);
  } else {
    blockedSection.append(el("p", "meta-text", "无未完成阻塞依赖。"));
  }
  els.drawerBody.append(blockedSection);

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
}

async function openTaskDetail(id) {
  els.drawerBackdrop.classList.remove("hidden");
  els.detailDrawer.classList.remove("hidden");
  els.drawerTitle.textContent = "加载中…";
  els.drawerBody.textContent = "";

  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
      headers: authHeaders(),
      cache: "no-store",
    });
    if (!res.ok) {
      els.drawerTitle.textContent = "无法加载任务详情";
      els.drawerBody.append(el("p", "error-text", `请求返回 HTTP ${res.status}`));
      return;
    }
    const data = await res.json();
    if (data?.task) renderTaskDetail(data.task);
  } catch {
    els.drawerTitle.textContent = "加载失败";
    els.drawerBody.append(el("p", "error-text", "网络错误，未能获取任务详情。"));
  }
}

function closeDrawer() {
  els.drawerBackdrop.classList.add("hidden");
  els.detailDrawer.classList.add("hidden");
}

function updateAutoRefresh() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
  const seconds = Number(els.autoRefresh.value);
  if (Number.isFinite(seconds) && seconds > 0) {
    state.timer = setInterval(refreshActive, seconds * 1000);
  }
}

let searchDebounce = null;
els.searchInput.addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(fetchBoard, 200);
});
els.stateFilter.addEventListener("change", fetchBoard);
els.priorityFilter.addEventListener("change", fetchBoard);
els.leaseFilter.addEventListener("change", fetchBoard);
els.refreshBtn.addEventListener("click", refreshActive);
els.autoRefresh.addEventListener("change", updateAutoRefresh);

els.tabBoard.addEventListener("click", () => switchTab("board"));
els.tabOverview.addEventListener("click", () => switchTab("overview"));

els.themeToggle.addEventListener("click", () => {
  const root = document.documentElement;
  const current = root.getAttribute("data-theme");
  const next = current === "dark" ? "light" : current === "light" ? "dark" : "dark";
  root.setAttribute("data-theme", next);
  state.theme = next;
});

els.tokenToggle.addEventListener("click", () => {
  els.authPanel.classList.toggle("hidden");
});

els.tokenConnect.addEventListener("click", () => {
  state.token = els.tokenInput.value.trim();
  els.tokenInput.value = "";
  refreshActive();
});

els.tokenInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    state.token = els.tokenInput.value.trim();
    els.tokenInput.value = "";
    refreshActive();
  }
});

els.tokenClear.addEventListener("click", () => {
  state.token = "";
  els.tokenInput.value = "";
  els.tokenClear.classList.add("hidden");
  renderSummary(null);
  renderBoard([]);
  els.authPanel.classList.remove("hidden");
  showBanner("已清除当前标签页中的访问令牌。");
});

els.drawerClose.addEventListener("click", closeDrawer);
els.drawerBackdrop.addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.detailDrawer.classList.contains("hidden")) {
    closeDrawer();
  }
});

fetchBoard();
