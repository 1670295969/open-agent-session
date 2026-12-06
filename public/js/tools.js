/* OpenSession 增强面板：待办提取 / 用量可视化 / Worktree 管理（借鉴 Antumi）
   独立于网关，整屏覆盖 #main。数据按需拉取，切页签时才请求对应接口。 */
"use strict";

const tools = {
  open: false,
  tab: "todos",       // todos | usage | worktree
  todoData: null,
  usageData: null,
  wtData: null,
  todoShowDone: false,
  usageDays: 30,
};

function toolsFetch(url, opts) {
  return fetch(url, opts).then(async (r) => {
    let d = null;
    try { d = await r.json(); } catch { d = null; }
    if (!r.ok) { const err = new Error((d && d.error) || ("HTTP " + r.status)); err.body = d; throw err; }
    return d;
  });
}

function toolsOpen(tab) {
  tools.open = true;
  if (tab) tools.tab = tab;
  document.documentElement.classList.add("tools-open");
  document.documentElement.classList.remove("gw-open");
  // 首次打开（或结构丢失）才重建外壳，之后只切 tab + 填 body
  if (!document.getElementById("toolsbar")) {
    document.getElementById("toolsview").innerHTML = toolsShell();
  } else {
    document.querySelectorAll("#tooltabs button").forEach((x) =>
      x.classList.toggle("on", x.dataset.t === tools.tab));
    document.getElementById("toolsbody").innerHTML = '<div class="tools-loading">加载中…</div>';
  }
  loadTab(tools.tab);
}

function toolsClose() {
  tools.open = false;
  document.documentElement.classList.remove("tools-open");
}

function toolsTab(t) {
  tools.tab = t;
  document.querySelectorAll("#tooltabs button").forEach((x) =>
    x.classList.toggle("on", x.dataset.t === t));
  document.getElementById("toolsbody").innerHTML = '<div class="tools-loading">加载中…</div>';
  loadTab(t);
}

// 顶部 tab 数字徽标随数据更新
function toolsBadge() {
  const b = document.getElementById("todo-badge");
  if (!b) return;
  if (tools.todoData) {
    const n = tools.todoData.items.length;
    b.textContent = n;
    b.classList.toggle("zero", n === 0);
    b.style.display = "inline-block";
  }
}

function loadTab(t) {
  if (t === "todos") {
    toolsFetch("/api/todos" + (tools.todoShowDone ? "?done=1" : ""))
      .then((d) => { tools.todoData = d; renderTodos(); toolsBadge(); })
      .catch((e) => toolsErr("待办加载失败：" + e.message));
  } else if (t === "usage") {
    toolsFetch("/api/usage?days=" + tools.usageDays)
      .then((d) => { tools.usageData = d; renderUsage(); })
      .catch((e) => toolsErr("用量加载失败：" + e.message));
  } else if (t === "worktree") {
    toolsFetch("/api/worktree")
      .then((d) => { tools.wtData = d; renderWt(); })
      .catch((e) => toolsErr("worktree 加载失败：" + e.message));
  }
}

function toolsShell() {
  return '<div id="toolsbar">' +
      '<h2>🧰 增强面板</h2>' +
      '<div id="tooltabs">' +
        '<button data-t="todos" class="' + (tools.tab === "todos" ? "on" : "") + '" onclick="toolsTab(\'todos\')">📋 待办<span id="todo-badge" class="cnt" style="display:none"></span></button>' +
        '<button data-t="usage" class="' + (tools.tab === "usage" ? "on" : "") + '" onclick="toolsTab(\'usage\')">📊 用量</button>' +
        '<button data-t="worktree" class="' + (tools.tab === "worktree" ? "on" : "") + '" onclick="toolsTab(\'worktree\')">🌳 Worktree</button>' +
      '</div>' +
      '<span class="grow"></span>' +
      '<button onclick="loadTab(tools.tab)" title="重新拉取">↻</button>' +
      '<button onclick="toolsClose()" title="关闭（Esc）">✕ 关闭</button>' +
    '</div>' +
    '<div id="toolsbody"><div class="tools-loading">加载中…</div></div>';
}

function toolsErr(msg) {
  const b = document.getElementById("toolsbody");
  if (b) b.innerHTML = '<div class="tools-empty">⚠ ' + esc(msg) + '</div>';
}

// 统一页容器：标题 + 内容
function page(inner) {
  const b = document.getElementById("toolsbody");
  if (b) b.innerHTML = inner;
}

// 把 token 数字压成人类可读（万/百万）
function fmtTok(n) {
  n = Number(n) || 0;
  if (n >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1) + " 万";
  return String(n);
}

/* ===================== 待办 ===================== */
const AGENT_COLORS = { codex: "#5b9dff", claude: "#d98a5b", pi: "#7bc47f", dsh: "#c58ad9", hermes: "#e0c060" };

function renderTodos() {
  if (!tools.todoData) return;
  const d = tools.todoData;
  const head = '<div class="gwcard"><h3>📋 跨会话待办 <span class="sub">' +
    d.items.length + ' 条待处理' +
    (d.truncated ? "（已截断，取最近的）" : "") +
    '</span><span class="grow"></span>' +
    '<label style="font-size:13px;color:var(--dim);cursor:pointer">' +
    '<input type="checkbox" ' + (tools.todoShowDone ? "checked" : "") +
    ' onchange="tools.todoShowDone=this.checked;tools.todoData=null;loadTab(\'todos\')"> 显示已完成</label>' +
    '</h3></div>';
  if (!d.items.length) {
    page(head + '<div class="tools-empty">没有从会话中识别到待办事项。<br>' +
      '<span style="font-size:13px">规则：扫描助手正文里的「需要你确认 / 建议后续 / 下一步 / 上线前要 / TODO」等表述。</span></div>');
    return;
  }
  const rows = d.items.map((it) => {
    const c = AGENT_COLORS[it.session.tool] || "var(--dim)";
    return '<div class="todo-row' + (it.done ? " done" : "") + '">' +
      '<span class="todo-chk' + (it.done ? " on" : "") + '" data-k="' + escAttr(it.key) + '" ' +
        'onclick="toggleTodo(\'' + escAttr(it.key) + '\',' + (it.done ? "false" : "true") + ')">✓</span>' +
      '<div class="todo-main">' +
        '<div class="todo-text">' + esc(it.text) + '</div>' +
        '<div class="todo-meta">' +
          '<span class="todo-badge" style="color:' + c + '">' + esc(TOOL_LABELS[it.session.tool] || it.session.tool) + '</span>' +
          '<span class="sesslink" data-file="' + escAttr(it.session.file) + '" data-tool="' + escAttr(it.session.tool) + '">📄 ' + esc(it.session.title || "(无标题)") + '</span>' +
          (it.time ? '<span>' + esc(String(it.time).slice(0, 16).replace("T", " ")) + '</span>' : "") +
        '</div>' +
      '</div>' +
      '<div class="todo-tools">' +
        (it.done ? '' : '<button class="todo-btn" onclick="toggleTodo(\'' + escAttr(it.key) + '\',null)" title="从清单忽略（不再扫描显示）">忽略</button>') +
      '</div>' +
    '</div>';
  }).join("");
  page(head + rows);
}

function toggleTodo(key, done) {
  // done=true/false 设置完成态；null = 忽略
  const body = done === null ? { key, ignored: true } : { key, done: !!done };
  toolsFetch("/api/todos/toggle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(() => {
    // 就地更新，避免整表重扫（重扫要遍历全部会话，慢）
    if (tools.todoData) {
      if (done === null) {
        tools.todoData.items = tools.todoData.items.filter((x) => x.key !== key);
      } else {
        const it = tools.todoData.items.find((x) => x.key === key);
        if (it) { it.done = done; }
      }
      renderTodos(); toolsBadge();
    }
    toast(done === null ? "已忽略" : (done ? "已完成" : "已取消完成"));
  }).catch((e) => toast("操作失败：" + e.message));
}

// 点待办里的会话链接 → 关闭面板并打开那个会话
document.addEventListener("click", (e) => {
  const l = e.target.closest(".sesslink[data-file]");
  if (!l) return;
  const file = l.dataset.file;
  const s = (state.sessions || []).find((x) => x.file === file);
  if (s) { toolsClose(); openSession(s); }
  else toast("该会话已不在列表中（可能已删除）");
});

/* ===================== 用量 ===================== */
function renderUsage() {
  if (!tools.usageData) return;
  const d = tools.usageData;
  const tools_ = ["claude", "codex", "pi"];
  let grand = 0, gIn = 0, gOut = 0, cost = 0;
  for (const t of tools_) {
    const a = d.agents[t]; if (!a) continue;
    grand += a.total; gIn += a.in; gOut += a.out; cost += a.cost || 0;
  }
  let gwIn = 0, gwOut = 0, gwReqs = 0;
  for (const day of Object.values(d.gateway || {})) {
    gwIn += day.in; gwOut += day.out; gwReqs += day.reqs;
  }
  const legend = tools_.map((t) =>
    '<span><i style="background:' + AGENT_COLORS[t] + '"></i>' + esc((TOOL_LABELS[t] || t)) + '</span>').join("") +
    '<span><i style="background:#8a8f98"></i>网关请求</span>';

  const head = '<div class="gwcard"><h3>📊 Token 用量 <span class="sub">近 ' + d.window + ' 天</span>' +
    '<span class="grow"></span><span style="font-size:13px">' +
    '<button class="todo-btn" onclick="setUsageDays(7)">7天</button> ' +
    '<button class="todo-btn" onclick="setUsageDays(30)">30天</button> ' +
    '<button class="todo-btn" onclick="setUsageDays(90)">90天</button></span></h3>' +
    '<div class="usage-agent-legend">' + legend + '</div>' +
    '<div class="usage-sum">' +
      '<div class="usage-kpi"><div class="k">Agent 会话总 token</div><div class="v">' + fmtTok(grand) + '</div></div>' +
      '<div class="usage-kpi"><div class="k">输入 / 输出</div><div class="v"><small>' + fmtTok(gIn) + ' / </small>' + fmtTok(gOut) + '</div></div>' +
      (cost > 0 ? '<div class="usage-kpi"><div class="k">Pi 估算费用</div><div class="v">¥' + cost.toFixed(2) + '</div></div>' : '') +
      '<div class="usage-kpi"><div class="k">网关请求数</div><div class="v">' + gwReqs + '</div></div>' +
      '<div class="usage-kpi"><div class="k">网关 in / out</div><div class="v"><small>' + fmtTok(gwIn) + ' / </small>' + fmtTok(gwOut) + '</div></div>' +
    '</div>' +
    '<div class="tools-empty" style="padding:6px 0;text-align:left">统计口径：Agent 按会话最后活跃日归集；codex 取累计快照、claude/pi 逐条累加。网关数据来自 OpenSession 自身转发记录。</div>' +
    '</div>';

  // 按日汇总表：日期 × 各 Agent 总量
  const days = (d.days || []).slice().reverse().slice(0, 20);
  const maxTotal = Math.max(1, ...days.map((day) => {
    let m = 0; for (const t of tools_) m = Math.max(m, (d.agents[t] && d.agents[t].days[day] || {}).total || 0);
    return m;
  }));
  const rows = days.map((day) => {
    const cells = tools_.map((t) => {
      const v = d.agents[t] && d.agents[t].days[day];
      const total = v ? v.total : 0;
      const w = Math.round((total / maxTotal) * 90);
      return '<td>' + (total
        ? '<span class="bar-mini" style="width:' + w + 'px;background:' + AGENT_COLORS[t] + '"></span>' + fmtTok(total)
        : '<span style="color:var(--dim)">·</span>') + '</td>';
    }).join("");
    const g = (d.gateway || {})[day];
    return '<tr><td class="day">' + esc(day) + '</td>' + cells +
      '<td>' + (g ? g.reqs + ' 次' : '<span style="color:var(--dim)">·</span>') + '</td></tr>';
  }).join("");
  const tbl = days.length
    ? '<div class="gwcard"><h3>按日明细</h3><table class="usage-tbl"><thead><tr><th>日期</th>' +
      tools_.map((t) => '<th>' + esc(TOOL_LABELS[t] || t) + '</th>').join("") +
      '<th>网关</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
    : "";
  page(head + tbl);
}

function setUsageDays(n) {
  tools.usageDays = n;
  tools.usageData = null;
  loadTab("usage");
}

/* ===================== Worktree ===================== */
function renderWt() {
  const head = '<div class="gwcard"><h3>🌳 Worktree 隔离任务 <span class="sub">恢复会话 / fan-out 时创建的独立工作副本</span></h3>' +
    '<div class="wt-help">每个 worktree 是会话仓库的独立副本（分支 <code>os/&lt;编号&gt;</code>），agent 在里面改，主工作区零污染。' +
    '跑完点「审查」看逐行 diff，满意点「⇦ 回流」带回主工作区，再「🗑」清理。<b>有未提交改动时删除会被拦下</b>。</div>' +
    '<div class="wt-actions"><button class="primary" onclick="fanOpen()">⚡ Fan-out 并行对比（同需求多 agent 挑最好）</button></div>' +
    '</div>';
  toolsFetch("/api/worktree/status").catch(() => toolsFetch("/api/worktree")).then((d) => {
    const list = d.worktrees || [];
    if (!list.length) {
      page(head + '<div class="tools-empty">还没有 worktree。<br>打开任意会话 → 顶栏「⋯」→「🌳 在新 worktree 恢复」，或点上方 Fan-out。</div>');
      return;
    }
    // 行数据缓存：onclick 里嵌路径字符串会撞 HTML 引号，统一走索引
    tools.wtRows = list;
    const rows = list.map((w, i) => {
      return '<div class="wt-row">' +
        '<span class="wt-branch">⎇ ' + esc(w.branch || w.name) + '</span>' +
        (w.tag ? '<span class="wt-tag">' + esc(w.tag) + '</span>' : '') +
        '<span class="wt-flag ' + (w.dirty ? "dirty" : "clean") + '">' +
          (w.dirty ? "● 有改动" : "○ 干净") +
          (w.changed ? " " + w.changed + "文件" : "") +
          (w.ahead ? " ·" + w.ahead + "提交" : "") + '</span>' +
        '<span class="wt-path">' + esc(w.path) + '</span>' +
        '<button class="todo-btn" onclick="wtOpenDiff(tools.wtRows[' + i + '].path)" title="审查改动">🔍</button>' +
        '<button class="todo-btn" onclick="wtRemove(tools.wtRows[' + i + '].path,false,false)" title="删除（脏改动会拦截）">🗑</button>' +
        '<button class="todo-btn" onclick="copyText(tools.wtRows[' + i + '].path,\'已复制路径\')" title="复制路径">⧉</button>' +
      '</div>';
    }).join("");
    page(head + rows);
  }).catch((e) => toolsErr("worktree 加载失败：" + e.message));
}

// Esc 关闭增强面板（与网关一致；网关开着时让网关优先）
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && tools.open &&
      !document.documentElement.classList.contains("gw-open")) {
    toolsClose();
  }
});

/* ===================== 在新 worktree 恢复（会话「⋯」菜单入口） ===================== */
function resumeInWorktree() {
  const s = state.active;
  if (!s) { toast("先打开一个会话"); return; }
  if (!s.cwd) { toast("该会话没有工作目录，无法定位 git 仓库"); return; }
  toast("正在创建 worktree…");
  toolsFetch("/api/resume-worktree", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: s.tool, id: s.id, file: s.file, cwd: s.cwd }),
  }).then((r) => {
    toast("已在新 worktree 恢复：" + r.branch + " → " + r.worktree);
    if (tools.open && tools.tab === "worktree") loadTab("worktree");
  }).catch((e) => toast("worktree 恢复失败：" + e.message));
}

/* ===================== 会话移交 modal ===================== */
const ho = { data: null, sel: null };

async function openHandoff() {
  const s = state.active;
  if (!s) { toast("先打开一个会话"); return; }
  ho.data = null; ho.sel = null;
  const m = document.getElementById("handoffmodal");
  m.classList.add("show");
  m.innerHTML = '<div class="hbox"><h3>🤝 移交给其他 Agent</h3>' +
    '<div class="ho-sub">正在从会话生成自包含交接简报…</div>' +
    '<div class="tools-loading">加载中…</div></div>';
  let d;
  try {
    const url = "/api/handoff?file=" + encodeURIComponent(s.file) +
      "&tool=" + encodeURIComponent(s.tool) +
      "&title=" + encodeURIComponent(s.title || "") +
      "&id=" + encodeURIComponent(s.id || "") +
      "&cwd=" + encodeURIComponent(s.cwd || "");
    d = await toolsFetch(url);
  } catch (e) {
    m.innerHTML = '<div class="hbox"><h3>🤝 移交给其他 Agent</h3>' +
      '<div class="tools-empty">⚠ 生成失败：' + esc(e.message) + '</div>' +
      '<div class="ho-foot"><button onclick="closeHandoff()">关闭</button></div></div>';
    return;
  }
  ho.data = d;
  const targets = Object.keys(d.commands);
  ho.sel = targets[0] || null;
  renderHandoff();
}

function renderHandoff() {
  const d = ho.data, m = document.getElementById("handoffmodal");
  if (!d) return;
  const tabs = Object.keys(d.commands).map((t) =>
    '<button data-t="' + escAttr(t) + '" class="' + (ho.sel === t ? "on" : "") +
      '" onclick="hoPick(\'' + escAttr(t) + '\')">' + esc(TOOL_LABELS[t] || t) + '</button>').join("");
  const sel = ho.sel && d.commands[ho.sel];
  const cmdrow = sel ? ('<div class="ho-cmdrow"><div class="ho-cmd">' +
    cmdPrompt() + " " + esc(sel.cmd) + '</div>' +
    '<button class="todo-btn" onclick="copyText(' + JSON.stringify(sel.cmd) + ',\'已复制命令\')">⧉ 复制命令</button></div>') : "";
  m.innerHTML = '<div class="hbox">' +
    '<h3>🤝 移交给其他 Agent</h3>' +
    '<div class="ho-sub">来源：' + esc(TOOL_LABELS[d.meta.source] || d.meta.source) +
      ' · ' + d.meta.turns + ' 轮对话 · ' + d.meta.files + ' 个相关文件 · 简报 ' + d.meta.chars + ' 字</div>' +
    '<label style="font-size:13px;color:var(--dim)">目标 Agent（会给出对应启动命令，进入后粘贴简报即可续接）</label>' +
    '<div class="ho-tabs">' + (tabs || '<span class="ho-sub">无可移交目标工具</span>') + '</div>' +
    cmdrow +
    '<div class="ho-sub" style="margin:6px 0">▼ 交接简报（复制到剪贴板，粘贴给目标 Agent）</div>' +
    '<textarea class="ho-text" readonly spellcheck="false">' + esc(d.briefing) + '</textarea>' +
    '<div class="ho-foot">' +
      '<button onclick="copyText(' + JSON.stringify(d.briefing) + ',\'已复制交接简报\')">⧉ 复制简报</button>' +
      '<button class="primary" onclick="closeHandoff()">关闭</button>' +
    '</div></div>';
}

function hoPick(t) { ho.sel = t; renderHandoff(); }
function closeHandoff() {
  const m = document.getElementById("handoffmodal");
  if (m) { m.classList.remove("show"); m.innerHTML = ""; }
  ho.data = null;
}
document.addEventListener("click", (e) => {
  const m = document.getElementById("handoffmodal");
  if (m && m.classList.contains("show") && e.target === m) closeHandoff();
});
