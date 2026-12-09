/* 指挥看板（cockpit）前端 —— 借鉴 All Agents in One 的多会话指挥范式：
   卡片网格 + 状态圆点(Working/就绪/待查看) + 元信息密度行 + 最近动作流 + 快捷输入。
   发送复用 /api/embed（页面内回合，与主会话区同一注册表，互不冲突），
   停止复用 /api/run/stop；数据由 /api/cockpit 聚合，5s 轮询。 */
"use strict";

const CMD = {
  open: false,
  timer: null,
  hours: 24,
  cards: [],
  seq: 0, // 请求序号：过期响应直接丢弃
  live: new Map(), // file -> { actsEl, inputEl, sending } 流式期间 DOM 引用
  drafts: {}, // file -> 输入草稿（跨重绘/折叠保留）
  collapsed: new Set(), // 折叠的项目分组（cwd 键）
};
const CMD_POLL_MS = 5000;
const CMD_READ_KEY = "opensession.cmdRead.";
const CMD_COLLAPSE_KEY = "opensession.cmdCollapsed";
try { CMD.collapsed = new Set(JSON.parse(localStorage.getItem(CMD_COLLAPSE_KEY) || "[]")); } catch {}

function cmdFetch(url, opts) {
  return fetch(url, opts).then(async (r) => {
    let d = null;
    try { d = await r.json(); } catch {}
    if (!r.ok) throw new Error((d && d.error) || ("HTTP " + r.status));
    return d;
  });
}

function cmdOpen() {
  CMD.open = true;
  document.documentElement.classList.add("cmd-open");
  document.documentElement.classList.remove("gw-open", "tools-open", "room-open");
  cmdLoad();
  if (!CMD.timer) CMD.timer = setInterval(() => { if (CMD.open) cmdLoad(true); }, CMD_POLL_MS);
}

function cmdClose() {
  CMD.open = false;
  document.documentElement.classList.remove("cmd-open");
  if (CMD.timer) { clearInterval(CMD.timer); CMD.timer = null; }
}

function cmdScope(h) {
  CMD.hours = h;
  document.querySelectorAll("#cmdscope button").forEach((x) =>
    x.classList.toggle("on", Number(x.dataset.h) === h));
  cmdLoad();
}

async function cmdLoad(silent) {
  const my = ++CMD.seq;
  if (!silent) {
    const g = $("#cmdgrid");
    if (g) g.innerHTML = '<div class="cmd-loading">正在聚合各 Agent 状态…</div>';
  }
  let d;
  try { d = await cmdFetch("/api/cockpit?hours=" + CMD.hours); }
  catch (e) {
    if (my === CMD.seq) {
      const g = $("#cmdgrid");
      if (g) g.innerHTML = '<div class="cmd-loading">加载失败: ' + esc(e.message) + '</div>';
    }
    return;
  }
  if (my !== CMD.seq || !CMD.open) return;
  // 首次见到某会话：把当前 mtime 记为已读水位，避免一进来满屏「待查看」
  for (const c of d.cards) {
    if (localStorage.getItem(CMD_READ_KEY + c.file) === null) {
      try { localStorage.setItem(CMD_READ_KEY + c.file, String(c.mtime)); } catch {}
    }
  }
  CMD.cards = d.cards;
  cmdRender();
}

function cmdUnread(c) {
  if (c.status === "running") return false;
  const mark = Number(localStorage.getItem(CMD_READ_KEY + c.file) || 0);
  return c.mtime > mark;
}

function cmdElapsed(c) {
  if (!c.startedAt) return "";
  const s = Math.floor((Date.now() - c.startedAt) / 1000);
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m" + (s % 60) + "s";
  return Math.floor(s / 3600) + "h" + Math.floor((s % 3600) / 60) + "m";
}

function fmtTok(n) {
  if (!n) return "0";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "k";
  return String(n);
}

function cmdMetaHtml(c) {
  const bits = [];
  if (c.cwd) bits.push('<span class="mv" title="' + escAttr(c.cwd) + '">' + esc(shortCwd(c.cwd).split("/").pop() || shortCwd(c.cwd)) + "</span>");
  if (c.git) bits.push('<span class="mv' + (c.git.dirty ? " dirty" : "") + '" title="git 分支' + (c.git.dirty ? " · " + c.git.dirty + " 个未提交变更" : "") + '">' +
    esc(c.git.branch) + (c.git.dirty ? " ±" + c.git.dirty : "") + "</span>");
  if (c.tokens) {
    const t = c.tokens;
    bits.push('<span class="mv tok" title="in ' + (t.in || 0).toLocaleString() + ' / out ' + (t.out || 0).toLocaleString() +
      ' / cache读 ' + (t.cacheRead || 0).toLocaleString() + '">' + fmtTok((t.in || 0) + (t.out || 0)) + " tok</span>");
  }
  bits.push('<span class="mv" title="' + escAttr(fmtTime(c.mtime)) + '">' + esc(fmtRelTime(c.mtime)) + "</span>");
  return bits.join("");
}

function cmdActHtml(a) {
  return '<div class="cmdact ' + a.k + '" title="' + escAttr(a.s) + '">' + esc(a.s) + "</div>";
}

function cmdCardHtml(c) {
  const running = c.status === "running";
  const cls = "cmdcard " + (running ? "running" : (c.status === "active" ? "active" : "idle"));
  // C：模型名直接跟在状态后（All Agents in One 的 "Ready · model" 密度写法）
  const state = (running ? "Working… " + cmdElapsed(c) : (c.status === "active" ? "Ready" : "Idle")) +
    (c.model ? " · " + c.model : "");
  const unread = cmdUnread(c) ? '<span class="cmdunread" onclick="cmdMarkRead(event,\'' + escAttr(c.file) + '\')" title="跑完了但你还没看，点击标记已读">待查看</span>' : "";
  const ro = !EMBED_TOOLS.includes(c.tool);
  const send = ro
    ? '<span class="cmdro">🔒 ' + esc(c.tool) + " 只读，去终端指挥</span>"
    : '<div class="cmdsend">' +
      '<input placeholder="直接给它下指令…（回车发送）" data-f="' + escAttr(c.file) + '" ' +
      'onkeydown="if(event.key===\'Enter\'&&!event.isComposing){event.preventDefault();cmdSend(\'' + escAttr(c.file) + '\')}">' +
      (running && c.runId
        ? '<button class="stop" onclick="cmdStop(\'' + escAttr(c.runId) + '\')" title="终止当前回合">⏹</button>'
        : "") +
      '<button class="primary" onclick="cmdSend(\'' + escAttr(c.file) + '\')">发送</button>' +
      "</div>";
  return '<div class="' + cls + '" data-f="' + escAttr(c.file) + '">' +
    '<div class="cmdhead"><span class="cmddot"></span>' +
    '<span class="cmdbadge ' + esc(c.tool) + '">' + esc((TOOL_LABELS && TOOL_LABELS[c.tool]) || c.tool) + "</span>" +
    '<span class="cmdtitle" onclick="cmdOpenSession(\'' + escAttr(c.file) + '\')" title="' + escAttr(c.title) + '">' + esc(c.title || "(无题)") + "</span>" +
    unread + '<span class="cmdstate">' + esc(state) + "</span></div>" +
    '<div class="cmdmeta">' + cmdMetaHtml(c) + "</div>" +
    '<div class="cmdacts" data-f="' + escAttr(c.file) + '">' + (c.actions || []).map(cmdActHtml).join("") + "</div>" +
    send + "</div>";
}

function cmdRender() {
  const g = $("#cmdgrid");
  if (!g) return;
  const running = CMD.cards.filter((c) => c.status === "running").length;
  const unread = CMD.cards.filter(cmdUnread).length;
  const sum = $("#cmdsum");
  if (sum) sum.innerHTML = "共 <b>" + CMD.cards.length + "</b> 个会话 · 在跑 <b>" + running + "</b>" +
    (unread ? " · 待查看 <b>" + unread + "</b>" : "");
  // 重绘前收集草稿（含清空的值，避免删光的字被旧草稿回填）
  g.querySelectorAll(".cmdsend input").forEach((i) => { CMD.drafts[i.dataset.f] = i.value; });
  const focused = document.activeElement && document.activeElement.classList.contains("cmdin")
    ? document.activeElement.dataset.f : "";

  // A：按项目（cwd 尾段，空归「其他」）分组；组内 running>active>idle，组间按最新活动排
  const groups = new Map();
  for (const c of CMD.cards) {
    const key = (c.cwd ? shortCwd(c.cwd).split("/").filter(Boolean).pop() : "") || "其他";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const rank = { running: 0, active: 1, idle: 2 };
  const gs = [...groups.entries()].map(([name, cards]) => {
    cards.sort((a, b) => (rank[a.status] - rank[b.status]) || b.mtime - a.mtime);
    return { name, cards, mtime: Math.max(...cards.map((c) => c.mtime)) };
  }).sort((a, b) => b.mtime - a.mtime);

  let html = "";
  for (const grp of gs) {
    const collapsed = CMD.collapsed.has(grp.name);
    const gr = grp.cards.filter((c) => c.status === "running").length;
    html += '<div class="cmdgroup' + (collapsed ? " collapsed" : "") + '">' +
      '<div class="cmdghead" onclick="cmdToggleGroup(\'' + escAttr(grp.name) + '\')">' +
      '<span class="cmdgarrow">' + (collapsed ? "▸" : "▾") + "</span>" +
      '<span class="cmdgname" title="' + escAttr(grp.cards[0].cwd || "") + '">' + esc(grp.name) + "</span>" +
      (gr ? '<span class="cmdgrun">● ' + gr + " 在跑</span>" : "") +
      '<span class="cmdgcount">' + grp.cards.length + "</span></div>" +
      '<div class="cmdcards"' + (collapsed ? ' style="display:none"' : "") + ">" +
      grp.cards.map(cmdCardHtml).join("") + "</div></div>";
  }
  g.innerHTML = html ||
    '<div class="cmd-loading">最近 ' + CMD.hours + ' 小时没有活跃会话。去主界面跑一个，或放宽时间范围。</div>';
  g.querySelectorAll(".cmdsend input").forEach((i) => {
    i.classList.add("cmdin");
    if (CMD.drafts[i.dataset.f]) i.value = CMD.drafts[i.dataset.f];
    if (i.dataset.f === focused) i.focus();
  });
  g.querySelectorAll(".cmdacts").forEach((a) => { a.scrollTop = a.scrollHeight; });
  tickElapsed();
}

function cmdToggleGroup(name) {
  if (CMD.collapsed.has(name)) CMD.collapsed.delete(name); else CMD.collapsed.add(name);
  try { localStorage.setItem(CMD_COLLAPSE_KEY, JSON.stringify([...CMD.collapsed])); } catch {}
  cmdRender();
}

let cmdTick = null;
function tickElapsed() {
  if (cmdTick) clearInterval(cmdTick);
  cmdTick = setInterval(() => {
    if (!CMD.open) { clearInterval(cmdTick); cmdTick = null; return; }
    for (const c of CMD.cards) {
      if (c.status !== "running" || !c.startedAt) continue;
      const card = document.querySelector('.cmdcard[data-f="' + CSS.escape(c.file) + '"] .cmdstate');
      if (card) card.textContent = "Working… " + cmdElapsed(c) + (c.model ? " · " + c.model : "");
    }
  }, 1000);
}

function cmdMarkRead(e, file) {
  e.stopPropagation();
  const c = CMD.cards.find((x) => x.file === file);
  try { localStorage.setItem(CMD_READ_KEY + file, String(c ? c.mtime : Date.now())); } catch {}
  cmdRender();
}

// 点标题 → 关看板并打开该会话正文（复用主界面 openSession）
async function cmdOpenSession(file) {
  let s = (state.sessions || []).find((x) => x.file === file);
  if (!s) {
    const c = CMD.cards.find((x) => x.file === file);
    if (c) s = { tool: c.tool, id: c.id, file: c.file, cwd: c.cwd, title: c.title, mtime: c.mtime, size: c.size };
  }
  if (!s) return toast("会话已不存在");
  // 打开正文即视为已读
  try { localStorage.setItem(CMD_READ_KEY + file, String(s.mtime)); } catch {}
  cmdClose();
  await openSession(s);
}

async function cmdStop(runId) {
  try {
    await cmdFetch("/api/run/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runId }) });
    toast("已请求停止");
    cmdLoad(true);
  } catch (e) { toast("停止失败: " + e.message); }
}

/* 卡片快捷发送：不切主界面，直接在卡片动作流里追加快照。
   复用 /api/embed 的 SSE（与主会话区同一 runs 注册表：
   同会话两边同时发会排队互踩？不会——runs 按 file 各自成回合，
   但会话文件并发写有风险，所以这里若该会话已有 running 回合就直接拒绝提示去主界面排队。）*/
async function cmdSend(file) {
  const input = document.querySelector('.cmdsend input[data-f="' + CSS.escape(file) + '"]');
  const acts = document.querySelector('.cmdacts[data-f="' + CSS.escape(file) + '"]');
  if (!input || !acts) return;
  const text = String(input.value || "").trim();
  if (!text) return;
  const c = CMD.cards.find((x) => x.file === file);
  if (!c) return toast("会话已不在看板");
  if (c.status === "running") return toast("该会话正在跑回合，先 ⏹ 或去主界面排队");
  input.value = "";
  delete CMD.drafts[file];
  const add = (k, s) => {
    const d = document.createElement("div");
    d.className = "cmdact " + k;
    d.textContent = s;
    d.title = s;
    acts.appendChild(d);
    acts.scrollTop = acts.scrollHeight;
    return d;
  };
  add("ask", "❝ " + text);
  const think = add("live", "▶ 思考中…");
  c.status = "running";
  c.startedAt = Date.now();
  cmdRender(); // 立刻换出 ⏹ 按钮

  const st = { live: "", think: "" };
  try {
    const r = await fetch("/api/embed", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: c.tool, id: c.id, file: c.file, cwd: c.cwd, message: text }),
    });
    if (!r.ok || !r.body) throw new Error("HTTP " + r.status);
    const rd = r.body.getReader();
    const dec = new TextDecoder();
    let bufTxt = "";
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      bufTxt += dec.decode(value, { stream: true });
      let nl;
      while ((nl = bufTxt.indexOf("\n\n")) >= 0) {
        const chunk = bufTxt.slice(0, nl); bufTxt = bufTxt.slice(nl + 2);
        const dm = chunk.match(/^data: (.*)$/m);
        if (!dm) continue;
        let ev; try { ev = JSON.parse(dm[1]); } catch { continue; }
        if (ev.t === "run") { c.runId = ev.runId; continue; }
        if (ev.t === "delta") { st.live += ev.s; think.textContent = "▶ " + (st.live || "…").slice(-90); }
        else if (ev.t === "think") { st.think += ev.s; think.textContent = "~ " + st.think.slice(-90); }
        else if (ev.t === "err") { think.className = "cmdact err"; think.textContent = "! " + ev.s.slice(0, 120); }
        else if (ev.t === "created" && ev.file) { c.file = ev.file; }
      }
      acts.scrollTop = acts.scrollHeight;
    }
    if (st.live) { think.className = "cmdact say"; think.textContent = "▸ " + st.live.replace(/\s+/g, " ").slice(0, 90); }
    else if (!st.think) { think.remove(); }
  } catch (e) {
    think.className = "cmdact err";
    think.textContent = "! 发送失败: " + e.message;
  }
  // 回合结束：拉一次真实状态（含 tail 动作 + 待查看水位由用户点开正文消除）
  cmdLoad(true);
}

// Esc 关闭（排在网关之前判断，同 main.js 的互斥惯例）
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.documentElement.classList.contains("cmd-open")) cmdClose();
});
