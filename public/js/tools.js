/* OpenSession 增强面板：待办提取 / 用量可视化 / Worktree 管理（借鉴 Antumi）
   独立于网关，整屏覆盖 #main。数据按需拉取，切页签时才请求对应接口。 */
"use strict";

const tools = {
  open: false,
  tab: "todos",       // todos | usage | worktree
  todoData: null,
  usageData: null,
  wtRows: [],         // Worktree 页签行缓存（renderWt 写入，onclick 按索引取，见 wt.js）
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
  document.documentElement.classList.remove("gw-open", "cmd-open");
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
    renderWt();
  } else if (t === "providers") {
    renderProviders();
  }
}

function toolsShell() {
  return '<div id="toolsbar">' +
      '<h2>🧰 增强面板</h2>' +
      '<div id="tooltabs">' +
        '<button data-t="todos" class="' + (tools.tab === "todos" ? "on" : "") + '" onclick="toolsTab(\'todos\')">📋 待办<span id="todo-badge" class="cnt" style="display:none"></span></button>' +
        '<button data-t="usage" class="' + (tools.tab === "usage" ? "on" : "") + '" onclick="toolsTab(\'usage\')">📊 用量</button>' +
        '<button data-t="worktree" class="' + (tools.tab === "worktree" ? "on" : "") + '" onclick="toolsTab(\'worktree\')">🌳 Worktree</button>' +
        '<button data-t="providers" class="' + (tools.tab === "providers" ? "on" : "") + '" onclick="toolsTab(\'providers\')">⚙️ Provider</button>' +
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
const AGENT_COLORS = { codex: "#6ea8ff", claude: "#d98a5b", pi: "#7bc47f", dsh: "#c58ad9", hermes: "#e0c060" };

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

/* ===================== Worktree =====================
   渲染与交互全部收敛在 wt.js（renderWt / resumeInWorktree / diff 抽屉 / fan-out）。
   本页签由 loadTab 的 worktree 分支转发进 renderWt()。 */

// Esc 关闭增强面板（与网关一致；网关开着时让网关优先）
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && tools.open &&
      !document.documentElement.classList.contains("gw-open")) {
    toolsClose();
  }
});

/* ===================== 会话移交 modal =====================
   三条恢复路径（不止复制命令）：
   ① 页面内续接 —— 用目标 agent 直接新建会话并把简报当第一句发（走 runEmbedStream
      create 模式，跑完 afterCreate 自动切过去，全程免刷新）
   ② 带原会话进群组 —— addMember 绑定原 session，群聊首条消息就是 resume，
      agent 记得自己聊过的一切（见 lib/groupchat/engine.js addMember）
   ③ 终端命令 —— 老路径，复制命令去终端粘贴简报 */
const ho = { data: null, sel: null, rooms: null, busy: false };
const HO_PAGE_TOOLS = ["claude", "codex", "pi", "dsh"];

async function openHandoff() {
  const s = state.active;
  if (!s) { toast("先打开一个会话"); return; }
  ho.data = null; ho.sel = null; ho.rooms = null; ho.busy = false;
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
  ho.sel = targets.find((t) => HO_PAGE_TOOLS.includes(t)) || targets[0] || null;
  renderHandoff();
  // 房间列表后台预取：进群区块要等它，先取着，点开区块时多半已就位
  hoRooms().catch(() => {});
}

async function hoRooms() {
  if (ho.rooms) return ho.rooms;
  ho.rooms = await rmFetch("/api/rooms");
  renderHandoff();
  return ho.rooms;
}

function renderHandoff() {
  const d = ho.data, m = document.getElementById("handoffmodal");
  if (!d) return;
  const src = d.meta.source;
  const tabs = Object.keys(d.commands).map((t) =>
    '<button data-t="' + escAttr(t) + '" class="' + (ho.sel === t ? "on" : "") +
      '" onclick="hoPick(\'' + escAttr(t) + '\')">' + esc(TOOL_LABELS[t] || t) + '</button>').join("");
  const sel = ho.sel && d.commands[ho.sel];
  const canPage = !!(ho.sel && HO_PAGE_TOOLS.includes(ho.sel) && ho.sel !== src);
  const pageBtn = canPage
    ? '<button class="primary" ' + (ho.busy ? "disabled" : "") + ' onclick="hoResumeInPage()">' +
        (ho.busy ? "启动中…" : "🚀 页面内用 " + esc(TOOL_LABELS[ho.sel] || ho.sel) + " 直接续接") + '</button>'
    : "";
  const cmdrow = sel ? ('<div class="ho-cmdrow"><div class="ho-cmd">' +
    cmdPrompt() + " " + esc(sel.cmd) + '</div>' +
    '<button class="todo-btn" onclick="copyText(' + JSON.stringify(sel.cmd) + ',\'已复制命令\')">⧉ 复制命令</button></div>') : "";
  // 群组区块：源会话可「带原历史」加进任意群聊房间
  let roomblk = "";
  if (src !== "hermes") {
    const list = ho.rooms;
    const inner = !list
      ? '<button class="todo-btn" onclick="hoRooms()">👥 加载群组列表</button>'
      : !list.length
        ? '<span class="ho-sub">还没有群聊房间，先到「群组」建一个</span>'
        : list.slice(0, 8).map((r) =>
            '<button class="todo-btn" ' + (ho.busy ? "disabled" : "") + ' title="把本会话（含已聊过的历史）作为成员加入" ' +
            'onclick="hoJoinRoom(\'' + escAttr(r.id) + '\')">➕ ' + esc(r.title) +
            '（' + ((r.members || []).length) + ' 员）</button>').join("");
    roomblk = '<div class="ho-sub" style="margin:8px 0 4px">👥 在 agent 群组里恢复（绑定原会话，成员保留完整记忆）</div>' +
      '<div class="ho-tabs">' + inner + "</div>";
  }
  m.innerHTML = '<div class="hbox">' +
    '<h3>🤝 恢复对话到其他 Agent / 群组</h3>' +
    '<div class="ho-sub">来源：' + esc(TOOL_LABELS[src] || src) +
      ' · ' + d.meta.turns + ' 轮对话 · ' + d.meta.files + ' 个相关文件 · 简报 ' + d.meta.chars + ' 字</div>' +
    '<label style="font-size:13px;color:var(--dim)">目标 Agent（🚀 = 页面内直接开聊；复制命令 = 去终端自己起）</label>' +
    '<div class="ho-tabs">' + (tabs || '<span class="ho-sub">无可移交目标工具</span>') + '</div>' +
    (pageBtn ? '<div style="margin:6px 0">' + pageBtn + "</div>" : "") +
    cmdrow +
    roomblk +
    '<div class="ho-sub" style="margin:6px 0">▼ 交接简报（跨 Agent 靠它续接，复制后粘贴给目标 Agent）</div>' +
    '<textarea class="ho-text" readonly spellcheck="false">' + esc(d.briefing) + '</textarea>' +
    '<div class="ho-foot">' +
      '<button onclick="copyText(' + JSON.stringify(d.briefing) + ',\'已复制交接简报\')">⧉ 复制简报</button>' +
      '<button class="primary" onclick="closeHandoff()">关闭</button>' +
    '</div></div>';
}

/* 页面内跨 agent 续接：目标 CLI 新会话 + 简报作为第一条消息。
   和 createInPage 同一条流（runEmbedStream create 模式），差别只在
   cwd 沿用源会话目录、消息是简报全文。 */
async function hoResumeInPage() {
  const d = ho.data, s = state.active;
  if (!d || !ho.sel || ho.busy) return;
  if (state.embedBusy || state.creating) return toast("当前有消息在跑，先等这一轮结束");
  ho.busy = true; renderHandoff();
  const target = ho.sel, briefing = d.briefing;
  closeHandoff();
  state.creating = true;
  state.active = null;
  state.msgs = [];
  state.embedOpen = false;
  renderList();
  const bar = '<div id="bar"><div class="info">' +
      '<div class="cwd">📁 ' + esc((s && s.cwd) || "") +
        '<span id="livebadge" style="display:inline-flex">移交中</span></div>' +
      '<div class="cmd">' + esc("🤝 从「" + ((s && s.title) || (s && s.tool) || "") + "」移交给 " + target) +
      " · 首条消息跑完后自动切换</div></div></div>";
  stashDraft();
  $("#main").innerHTML = bar + '<div id="chat"></div>';
  appendLiveMsg("user", "（交接简报 " + briefing.length + " 字 —— 展开看全文）\n\n" +
    briefing.slice(0, 200) + "…");
  const userBubble = document.querySelector("#chat .msg.user .bubble");
  const bubble = appendLiveMsg("assistant", "目标会话创建中，请稍候…", "");
  let created = null, failed = "";
  try {
    const r = await runEmbedStream({ create: true, tool: target, cwd: (s && s.cwd) || "", message: briefing },
      bubble, (c) => {
        created = c;
        const badge = document.getElementById("livebadge");
        if (badge && c.id) badge.textContent = "● 已落盘 " + String(c.id).slice(-8);
        // 早期 created（后端轮询到会话文件落盘即发）→ 自动切进新会话继续看正文，
        // 不用等整轮跑完才离开「移交中」（与 createInPage 一致）。
        adoptCreated(c, "已移交");
      }, { owner: "", bubbles: [userBubble, bubble] });
    created = r.created || created;
    if (r.errs && r.errs.length && !failed) failed = r.errs[0];
  } catch (e) {
    failed = String(e.message || e);
    appendLiveMsg("assistant", "⚠ 移交失败: " + failed, "errmsg");
  } finally {
    state.creating = false;
    ho.busy = false;
  }
  if (created && await settleCreated(created)) return;
  if (created) return afterCreate(created);
  const badge = document.getElementById("livebadge");
  if (badge) { badge.textContent = "● 未移交"; badge.style.background = "#5c1d1d"; badge.style.color = "#fca5a5"; }
  if (!failed) appendLiveMsg("assistant", "⚠ 没有拿到新会话 id，原会话未受影响。简报可先复制，去终端手动续接。", "errmsg");
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    renderList(); updateStats();
  } catch {}
}

/* 带原会话进群：名字默认用会话标题（房间成员名去空格）。
   session 直接绑原会话 —— 群里 @它 说话时是 resume，不是 create。 */
async function hoJoinRoom(rid) {
  const s = state.active;
  if (!s || ho.busy) return;
  if (!s.id && !s.file) return toast("该会话缺少 id/文件，无法绑定");
  ho.busy = true; renderHandoff();
  const defName = String(s.title || (s.id || "").slice(0, 8) || s.tool).replace(/\s+/g, "").slice(0, 16);
  const name = prompt("它在群里的称呼（群成员互相 @ 用这个名字）：", defName);
  if (!name) { ho.busy = false; renderHandoff(); return; }
  try {
    await rmFetch("/api/room/member", {
      method: "POST",
      body: JSON.stringify({ id: rid, act: "add", name: name.trim(), tool: s.tool,
        session: { tool: s.tool, id: s.id || "", file: s.file || "", cwd: s.cwd || "" } }),
    });
    closeHandoff();
    rmOpen();
    setTimeout(() => rmEnter(rid), 60);
    toast("已带原会话加入群组，@它 即从历史继续");
  } catch (e) {
    toast("进群失败: " + (e.message || e));
    ho.busy = false; renderHandoff();
  }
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
