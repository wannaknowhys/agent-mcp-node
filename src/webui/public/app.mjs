const COLUMNS = [
  { key: "open", label: "待认领 (open)", states: ["open"] },
  { key: "active", label: "进行中 (claimed / running)", states: ["claimed", "running"] },
  { key: "attention", label: "需关注 (review / failed / interrupted / stopped)", states: ["review", "failed", "interrupted", "stopped"] },
  { key: "done", label: "已完成 (done)", states: ["done"] },
  { key: "cancelled", label: "已取消 (cancelled)", states: ["cancelled"], hideWhenEmpty: true },
];

const state = {
  token: "",
  tasks: [],
  summary: null,
  timer: null,
  theme: null,
};

const els = {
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
  autoRefresh: document.getElementById("auto-refresh"),
  statusBanner: document.getElementById("status-banner"),
  boardColumns: document.getElementById("board-columns"),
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

async function fetchBoard() {
  const params = new URLSearchParams();
  const q = els.searchInput.value.trim();
  const st = els.stateFilter.value;
  const pr = els.priorityFilter.value;
  if (q) params.set("q", q);
  if (st) params.set("state", st);
  if (pr) params.set("priority", pr);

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
    state.timer = setInterval(fetchBoard, seconds * 1000);
  }
}

let searchDebounce = null;
els.searchInput.addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(fetchBoard, 200);
});
els.stateFilter.addEventListener("change", fetchBoard);
els.priorityFilter.addEventListener("change", fetchBoard);
els.refreshBtn.addEventListener("click", fetchBoard);
els.autoRefresh.addEventListener("change", updateAutoRefresh);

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
  fetchBoard();
});

els.tokenInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    state.token = els.tokenInput.value.trim();
    els.tokenInput.value = "";
    fetchBoard();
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
