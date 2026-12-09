/* 群聊（多 Agent 会话室）前端：房间列表 → 进入房间 → SSE 时间线 */
"use strict";

const RM = {
  list: [],          // /api/rooms 摘要
  cur: null,         // 当前房间全量 { room, queue, running }
  es: null,          // EventSource
  live: {},          // mid -> { bubble, nameEl, text, think, thinkEl }（流式中的 DOM 引用）
  tab: "rooms",      // 视图内页：rooms 大厅 | chat 房间
  busy: false,       // 队列非空或 running
};

// 成员名字配色的色相表：按 mid 稳定散列，同房不同人颜色不同
const RM_HUES = [190, 28, 96, 320, 210, 58, 262, 152];
function rmHue(mid) {
  let h = 0;
  for (const c of String(mid)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return RM_HUES[h % RM_HUES.length];
}

function rmFetch(url, opts) {
  return fetch(url, opts).then(async (r) => {
    let d = null;
    try { d = await r.json(); } catch {}
    if (!r.ok) throw new Error((d && d.error) || ("HTTP " + r.status));
    return d;
  });
}

function rmOpen() {
  document.documentElement.classList.add("room-open");
  document.documentElement.classList.remove("gw-open", "tools-open", "cmd-open");
  rmLoadList();
}

function rmClose() {
  document.documentElement.classList.remove("room-open");
  rmLeave();
}

function rmLeave() {
  if (RM.es) { RM.es.close(); RM.es = null; }
  RM.cur = null;
  RM.live = {};
  rmLeaveFeishu();
}

async function rmLoadList() {
  RM.tab = "rooms";
  rmLeave();   // 回大厅即断开房间事件流
  try { RM.list = await rmFetch("/api/rooms"); }
  catch (e) { toast("房间列表加载失败: " + e.message); RM.list = []; }
  rmRender();
}

// ---- 渲染：大厅 ----

function rmRender() {
  const bar = $("#roombar"), body = $("#roombody"), inp = $("#roominput");
  if (!bar) return;
  if (RM.tab === "rooms") {
    bar.innerHTML = '<h2>👥 群聊 · 多 Agent 会话室</h2><span class="grow"></span>' +
        '<button onclick="rmBoardTab()" title="跨房间共享的长期记忆库">🧠 记忆库</button>' +
      '<button onclick="rmPeerTab()" title="跨设备对等协作：加/管别人电脑上的 agent">🌐 协作</button>' +
      '<button onclick="rmFeishuTab()">📱 群聊桥</button>' +
      '<button onclick="openRoomModal()">＋ 新建群聊</button>' +
      '<button onclick="rmClose()" title="关闭（Esc）">✕ 关闭</button>';
    inp.innerHTML = "";
    inp.className = "";
    body.innerHTML = rmHallHtml();
    return;
  }
  if (RM.tab === "feishu") { rmRenderFeishu(); return; }
  if (RM.tab === "board") { rmRenderBoard(); return; }
  if (RM.tab === "peer") { rmRenderPeer(); return; }
  // 房间视图
  const room = RM.cur && RM.cur.room;
  if (!room) return rmLoadList();
  const mode = room.mode === "mention" ? "点名" : "广播";
  bar.innerHTML =
    '<button onclick="rmBackHall()" title="返回房间列表">←</button>' +
    '<h2>' + esc(room.title) + '</h2>' +
    '<span class="rmode">' + mode + '</span>' +
    '<span class="rcwd" title="' + escAttr(room.cwd) + '">' + esc(room.cwd) + '</span>' +
    '<span class="grow"></span>' +
    '<span id="rmstatus"></span>' +
    '<button onclick="rmToggleBoard()" title="' + (room.board ? '断开后成员不再读写全局共享记忆库' : '接通跨房间共享的全局记忆库') + '">' +
    (room.board ? '🧠 已接记忆库' : '🧠 接记忆库') + '</button>' +
    '<button onclick="rmBindFeishu(\'' + room.id + '\')" title="绑定/查看飞书或 Lark 会话">' +
    (room.feishuChatId || room.larkChatId ? '📱 已接' + (room.feishuChatId ? '飞书' : '') + (room.larkChatId ? (room.feishuChatId ? '+Lark' : 'Lark') : '') : '📱 接桥') + '</button>' +
    '<button onclick="rmStop()" title="终止当前成员并清空队列">■ 停止</button>' +
    '<button onclick="rmDeleteRoom()">🗑 删房</button>' +
    '<button onclick="rmClose()" title="关闭（Esc）">✕ 关闭</button>';
  rmRenderMembers();
  inp.innerHTML = rmInputHtml(room);
  inp.className = "show";
  rmRenderMsgs();
  rmStatus();
  rmConnect();
}

function rmHallHtml() {
  if (!RM.list.length) {
    return '<div class="rmempty"><span class="em">👥</span>还没有群聊房间。<br>' +
      '一个房间里可同时召集多个 agent（claude / codex / pi / dsh），' +
      '你发一条消息，它们按顺序看到时间线并依次作答。<br><br>' +
      '<button class="primary" onclick="openRoomModal()">＋ 建第一个群聊</button></div>';
  }
  return '<div class="rmgrid">' + RM.list.map((r) => {
    const last = r.lastMsg ? esc(r.lastMsg.text) + ' <i>' + fmtTime(r.lastMsg.ts) + '</i>' : '（还没有消息）';
    return '<div class="rmcard" onclick="rmEnter(\'' + r.id + '\')">' +
      '<div class="rmctop"><b>' + esc(r.title) + '</b>' +
      '<span class="rmode">' + (r.kind === "takeover" ? "🎛 接管" : (r.mode === "mention" ? "点名" : "广播")) + '</span></div>' +
      '<div class="rmmetas">' + r.members.map((m) =>
        '<span class="badge b-' + esc(m.tool) + '">' + esc(m.name) + (m.remote ? ' 🌐' : '') + '</span>').join(" ") + '</div>' +
      '<div class="rmlast">' + last + '</div>' +
      '</div>';
  }).join("") + '</div>';
}

function rmBackHall() { rmLoadList(); }

// ---- 渲染：房间 ----

function rmRenderMembers() {
  const room = RM.cur.room;
  const body = $("#roombody");
  let side = document.getElementById("rmmem");
  if (!side) {
    body.innerHTML = '<div id="rmwrap"><div id="rmmem"></div><div id="rmtl"></div></div>';
    side = document.getElementById("rmmem");
  }
  side.innerHTML = '<div class="rmmem-h">成员 <button onclick="rmAddMemberPrompt()" title="加成员">＋</button></div>' +
    room.members.map((m) => {
      const bound = m.session && (m.session.id || m.session.file);
      // 远程成员：📄 查看无效（会话文件在对端磁盘），隐藏入口；加 🌐 徽标。
      // remote 形状两处不同：/api/room 全量是 {url}，/api/rooms 摘要是字符串 —— 都兼容
      const rurl = m.remote ? (m.remote.url || m.remote) : "";
      return '<div class="rmmem-r" style="--mh:' + rmHue(m.mid) + '">' +
        '<span class="rmdot"></span><span class="rmname">' + esc(m.name) + '</span>' +
        '<span class="badge b-' + esc(m.tool) + '">' + esc(m.tool) + '</span>' +
        (rurl ? '<span class="rmremote" title="对端机器上的 agent：' + escAttr(rurl) + '">🌐</span>' : '') +
        (bound && !m.remote ? '<a class="rmlink" onclick="rmOpenMemberSession(\'' + m.mid + '\')" title="查看它的完整会话记录">📄</a>' : '') +
        '<button class="rmdel" onclick="rmDelMember(\'' + m.mid + '\')" title="移出成员">✕</button>' +
        '</div>';
    }).join("") +
    '<div class="rmmem-tip">发言顺序 = 列表顺序；<br>@名字 可指定先答' +
    (room.mode === "mention" ? '（点名模式：只有被@者应答）' : '') + '</div>';
}

function rmTl() { return document.getElementById("rmtl"); }

function rmMsgHtml(m) {
  const ts = m.ts ? '<span class="rmtime">' + fmtTime(m.ts) + '</span>' : '';
  if (m.from === "sys") return '<div class="rmsys">' + esc(m.text) + '</div>';
  if (m.from === "user") {
    return '<div class="rmrow rmuser"><div class="rmav">主人</div>' +
      '<div class="rmbody"><div class="rmhead">' + ts + '</div>' +
      '<div class="rmtext">' + mdToHtml(m.text) + '</div></div></div>';
  }
  const hue = rmHue(m.mid);
  // 定稿消息不带 remote 字段，从成员表反查（历史消息重进房同样能出徽标）
  const mem = RM.cur && RM.cur.room.members.find((x) => x.mid === m.mid);
  const rtag = mem && mem.remote ? '<span class="rmremote" title="对端机器上的 agent">🌐</span>' : '';
  const think = m.think ? '<details class="rmthink"><summary>思考 ' + m.think + ' 字</summary></details>' : '';
  return '<div class="rmrow" data-mid="' + escAttr(m.mid) + '">' +
    '<div class="rmav" style="background:hsl(' + hue + ',45%,32%)">' + esc(m.name) + '</div>' +
    '<div class="rmbody"><div class="rmhead">' +
    '<span class="rmname" style="color:hsl(' + hue + ',70%,72%)">' + esc(m.name) + '</span>' +
    '<span class="badge b-' + esc(m.tool) + '">' + esc(m.tool) + '</span>' + rtag + ts + '</div>' +
    think +
    '<div class="rmtext">' + mdToHtml(m.text) + '</div></div></div>';
}

function rmRenderMsgs() {
  const tl = rmTl();
  if (!tl) return;
  const msgs = RM.cur.room.msgs;
  tl.innerHTML = msgs.map(rmMsgHtml).join("") ||
    '<div class="rmempty">还没有消息。发第一条，成员们会依次入场。</div>';
  tl.scrollTop = tl.scrollHeight;
}

function rmInputHtml(room) {
  const ats = room.members.map((m) => '@' + escAttr(m.name)).join(' ');
  return '<div class="rmi-hint">' + (ats ? '可点名：' + ats : '（房间暂无成员，先点成员栏 ＋ 添加）') + '</div>' +
    '<div class="rmi-row">' +
    '<textarea id="rm-input" rows="2" placeholder="发消息给房间…（Enter 发送，Shift+Enter 换行）"></textarea>' +
    '<button class="primary" id="rm-send" onclick="rmSend()">发送</button></div>';
}

// ---- SSE ----

function rmConnect() {
  if (RM.es) { RM.es.close(); RM.es = null; }
  const room = RM.cur.room;
  RM.es = new EventSource("/api/room/events?id=" + room.id);
  RM.es.onmessage = (ev) => {
    let o;
    try { o = JSON.parse(ev.data); } catch { return; }
    rmEvent(o);
  };
  RM.es.onerror = () => { /* EventSource 自动重连；房间被删时后端连接会断，静默即可 */ };
  const ta = $("#rm-input");
  if (ta) {
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); rmSend(); }
    });
    if (!RM.busy) ta.focus();
  }
}

function rmEvent(o) {
  if (!RM.cur) return;
  if (o.t === "hello") { RM.busy = !!o.running; rmStatus(); return; }
  if (o.t === "queue") { RM.cur.queue = o.n; rmStatus(); return; }
  if (o.t === "done") { RM.busy = false; rmStatus(); return; }
  if (o.t === "room") {
    RM.cur.room = o.room;
    rmRenderMembers();
    return;
  }
  if (o.t === "msg") {
    // 定稿消息进时间线。流式中的成员气泡在 mdone 时已被就地替换，
    // 这里若还能匹配到 live 节点（乱序兜底）就清引用。
    const m = o.m;
    RM.cur.room.msgs.push(m);
    const tl = rmTl();
    if (!tl) return;
    if (m.from === "member") {
      const lv = RM.live[m.mid];
      if (lv && lv.row) {
        // 用定稿渲染（含 mdToHtml 完整正文）替换流式节点
        const tmp = document.createElement("div");
        tmp.innerHTML = rmMsgHtml(m);
        lv.row.replaceWith(tmp.firstElementChild);
        delete RM.live[m.mid];
      } else {
        tl.insertAdjacentHTML("beforeend", rmMsgHtml(m));
      }
    } else {
      const empty = tl.querySelector(".rmempty");
      if (empty) empty.remove();
      tl.insertAdjacentHTML("beforeend", rmMsgHtml(m));
    }
    rmScrollBottom();
    return;
  }
  if (o.t === "mstart") {
    RM.busy = true;
    const tl = rmTl();
    if (!tl) return;
    const empty = tl.querySelector(".rmempty");
    if (empty) empty.remove();
    const hue = rmHue(o.mid);
    tl.insertAdjacentHTML("beforeend",
      '<div class="rmrow" data-mid="' + escAttr(o.mid) + '"><div class="rmav" style="background:hsl(' + hue + ',45%,32%)">' +
      esc(o.name) + '</div><div class="rmbody"><div class="rmhead">' +
      '<span class="rmname" style="color:hsl(' + hue + ',70%,72%)">' + esc(o.name) + '</span>' +
      '<span class="badge b-' + esc(o.tool) + '">' + esc(o.tool) + '</span>' +
      (o.remote ? '<span class="rmremote" title="对端机器上的 agent：' + escAttr(o.remote) + '">🌐</span>' : '') +
      '<span class="rmtyping">思考中<i></i><i></i><i></i></span></div>' +
      '<details class="rmthink" style="display:none"><summary>思考中…</summary><pre class="rmth-pre"></pre></details>' +
      '<div class="rmtext rmstream"></div></div></div>');
    const row = tl.lastElementChild;
    RM.live[o.mid] = {
      row,
      text: row.querySelector(".rmstream"),
      thinkWrap: row.querySelector(".rmthink"),
      thinkPre: row.querySelector(".rmth-pre"),
      typing: row.querySelector(".rmtyping"),
      buf: "", tbuf: "",
    };
    rmScrollBottom();
    rmStatus();
    return;
  }
  if (o.t === "mdelta" || o.t === "mthink") {
    const lv = RM.live[o.mid];
    if (!lv) return;
    if (o.t === "mdelta") {
      lv.buf += o.s;
      lv.text.textContent = lv.buf;
      if (lv.typing) { lv.typing.remove(); lv.typing = null; }
    } else {
      lv.tbuf += o.s;
      lv.thinkWrap.style.display = "";
      lv.thinkPre.textContent = lv.tbuf;
      lv.thinkWrap.scrollTop = lv.thinkWrap.scrollHeight;
    }
    rmScrollBottom();
    return;
  }
  if (o.t === "mdone") {
    RM.busy = !!RM.cur.queue;
    rmStatus();
    // 定稿替换在 msg 事件里做；这里只兜底清 live（超时/断开时 msg 可能没来）
    const lv = RM.live[o.mid];
    if (lv && lv.row) lv.row.remove();
    delete RM.live[o.mid];
    return;
  }
}

function rmScrollBottom() {
  const tl = rmTl();
  if (tl) tl.scrollTop = tl.scrollHeight;
}

function rmStatus() {
  const el = $("#rmstatus");
  if (!el) return;
  const q = RM.cur && RM.cur.queue || 0;
  el.innerHTML = RM.busy
    ? '<span class="rmrun">● 运行中' + (q > 1 ? '（排队 ' + (q - 1) + '）' : '') + '</span>'
    : '<span class="rmidle">空闲</span>';
}

// ---- 操作 ----

async function rmEnter(id) {
  try { RM.cur = await rmFetch("/api/room?id=" + id); }
  catch (e) { toast("进房失败: " + e.message); return; }
  RM.tab = "chat";
  RM.live = {};
  rmRender();
}

async function rmSend() {
  const ta = $("#rm-input");
  const text = (ta && ta.value || "").trim();
  if (!text || !RM.cur) return;
  ta.value = "";
  try {
    const r = await rmFetch("/api/room/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: RM.cur.room.id, text }),
    });
    RM.cur.queue = r.queued;
  } catch (e) { toast("发送失败: " + e.message); }
}

async function rmStop() {
  if (!RM.cur) return;
  try { await rmFetch("/api/room/stop", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: RM.cur.room.id }),
  }); } catch (e) { toast(e.message); }
}

async function rmDeleteRoom() {
  if (!RM.cur) return;
  if (!confirm('删除房间「' + RM.cur.room.title + '」？\n聊天记录一并删除（成员各自的 agent 会话记录保留，可在左列表查看）。')) return;
  try {
    await rmFetch("/api/room/delete", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: RM.cur.room.id }),
    });
    toast("房间已删除");
    rmLoadList();
  } catch (e) { toast(e.message); }
}

async function rmDelMember(mid) {
  if (!RM.cur) return;
  try {
    await rmFetch("/api/room/member", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: RM.cur.room.id, act: "del", mid }),
    });
  } catch (e) { toast(e.message); }
}

// 加成员弹窗：本机 / 对端远程（跨机器）。远程成员可浏览对端会话续接。
let mmKind = "local";
let PCFG = null;   // /api/peers/config 缓存（对等面板与加成员弹窗共用）

function rmAddMemberPrompt() {
  if (!RM.cur) return;
  mmKind = "local";
  $("#mm-name").value = "";
  $("#mm-tool").value = "claude";
  $("#mm-persona").value = "";
  $("#mm-rdir").value = "";
  $("#mm-sess").style.display = "none";
  $("#mm-sess").innerHTML = "";
  $("#mm-sess-note").textContent = "不选 = 在对端新建会话";
  document.querySelectorAll("#mm-kind button").forEach((b) =>
    b.classList.toggle("on", b.dataset.k === "local"));
  $("#mm-remote-rows").style.display = "none";
  $("#memmodal").classList.add("show");
  setTimeout(() => $("#mm-name").focus(), 30);
  // 远程下拉惰性填充：已配对且校验通过的对端才列出
  rmFetch("/api/peers/config").then((c) => {
    PCFG = c;
    mmFillPeers();
  }).catch(() => { PCFG = null; mmFillPeers(); });
}

function mmFillPeers() {
  const sel = $("#mm-peer");
  const ok = ((PCFG && PCFG.peers) || []).filter((p) => p.ok);
  sel.innerHTML = ok.length
    ? ok.map((p) => '<option value="' + escAttr(p.url) + '">' +
        esc(p.name || p.url.replace(/^https?:\/\//, "")) + "　" + esc(p.url) + '</option>').join("")
    : '<option value="">（还没有可用对端——先去「🌐 协作」面板配对）</option>';
  sel.disabled = !ok.length;
}

function closeMemModal() { $("#memmodal").classList.remove("show"); }

function mmLoadSessions() {
  const url = $("#mm-peer").value;
  if (!url) return toast("请先在协作面板配对对端机器");
  const note = $("#mm-sess-note");
  note.textContent = "正在读取对端会话…";
  rmFetch("/api/peers/sessions?url=" + encodeURIComponent(url)).then((d) => {
    const ss = d.sessions || [];
    const sel = $("#mm-sess");
    if (!ss.length) { note.textContent = "对端暂无可绑定的会话（新建即可）"; sel.style.display = "none"; return; }
    sel.innerHTML = '<option value="">— 不续接，新建会话 —</option>' +
      ss.map((s, i) => '<option data-i="' + i + '">' +
        esc(s.tool) + " · " + esc((s.title || s.id || s.file || "").slice(0, 50)) +
        " · " + (s.mtime ? fmtTime(s.mtime) : "") + '</option>').join("");
    sel.style.display = "";
    note.textContent = "共 " + ss.length + " 条对端会话；选中后自动带出对端目录";
    MM_SESS = ss;
    sel.onchange = () => {
      const o = sel.selectedOptions[0];
      const s = o && o.dataset.i !== undefined ? MM_SESS[+o.dataset.i] : null;
      if (s) {
        if (s.tool) $("#mm-tool").value = s.tool;
        if (s.cwd && !$("#mm-rdir").value.trim()) $("#mm-rdir").value = s.cwd;
      }
    };
  }).catch((e) => { note.textContent = "读取失败：" + e.message; });
}
let MM_SESS = [];

async function submitMember() {
  if (!RM.cur) return;
  const name = $("#mm-name").value.trim();
  if (!name) return toast("成员名字不能为空");
  const body = {
    id: RM.cur.room.id, act: "add", name,
    tool: $("#mm-tool").value,
    persona: $("#mm-persona").value.trim(),
  };
  if (mmKind === "remote") {
    const url = $("#mm-peer").value;
    if (!url) return toast("没有可用对端，请先到「🌐 协作」面板配对");
    body.remote = { url };
    body.remoteDir = $("#mm-rdir").value.trim();
    const sel = $("#mm-sess");
    const o = sel.style.display !== "none" && sel.selectedOptions[0];
    const s = o && o.dataset.i !== undefined ? MM_SESS[+o.dataset.i] : null;
    if (s) {
      // 续接对端已存在的会话：file/id/cwd 全是对端磁盘上的路径
      body.session = { tool: s.tool || body.tool, id: s.id || "", file: s.file || "", cwd: s.cwd || "" };
    }
  }
  try {
    await rmFetch("/api/room/member", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    closeMemModal();
  } catch (e) { toast(e.message); }
}

// 成员的 agent 会话已绑定真实会话文件 → 直接在主界面打开完整记录
async function rmOpenMemberSession(mid) {
  const m = RM.cur && RM.cur.room.members.find((x) => x.mid === mid);
  if (!m || !m.session || !m.session.file) return toast("该成员还没有落盘会话");
  rmClose();
  const s = state.sessions.find((x) => x.file === m.session.file);
  if (s) return openSession(s);
  // 新会话可能还不在缓存列表里 → force 刷新一次再找
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    renderList();
  } catch {}
  const s2 = state.sessions.find((x) => x.file === m.session.file);
  if (s2) openSession(s2);
  else toast("列表中找不到该会话（" + m.session.file + "）");
}

// ---- 新建群聊弹窗 ----

let rmMode = "broadcast";

function openRoomModal() {
  rmMode = "broadcast";
  $("#rm-title").value = "";
  $("#rm-cwd").value = (state.active && state.active.cwd) || "";
  $("#rm-board").checked = false;
  document.querySelectorAll(".rsegs button").forEach((b) =>
    b.classList.toggle("on", b.dataset.m === rmMode));
  const box = $("#rm-members");
  box.innerHTML = "";
  addMemberRow("评审员", "claude", "");
  addMemberRow("实现者", "codex", "");
  $("#roommodal").classList.add("show");
  setTimeout(() => $("#rm-title").focus(), 30);
}

function closeRoomModal() { $("#roommodal").classList.remove("show"); }

function addMemberRow(name, tool, persona) {
  const box = $("#rm-members");
  const row = document.createElement("div");
  row.className = "rmmrow";
  row.innerHTML =
    '<input class="m-name" placeholder="名字" value="' + escAttr(name || "") + '">' +
    '<select class="m-tool">' +
    ["claude", "codex", "pi", "dsh"].map((t) =>
      '<option' + (t === (tool || "claude") ? " selected" : "") + '>' + t + '</option>').join("") +
    '</select>' +
    '<input class="m-persona" placeholder="人设/分工（可选）" value="' + escAttr(persona || "") + '">' +
    '<button class="rmdel" title="移除">&#10005;</button>';
  row.querySelector(".rmdel").addEventListener("click", () => {
    if (box.children.length > 1) row.remove();
    else toast("至少保留一个成员");
  });
  box.appendChild(row);
}

document.addEventListener("click", (e) => {
  const seg = e.target.closest("#mm-kind button");
  if (seg) {
    mmKind = seg.dataset.k;
    document.querySelectorAll("#mm-kind button").forEach((b) => b.classList.toggle("on", b === seg));
    $("#mm-remote-rows").style.display = mmKind === "remote" ? "" : "none";
    if (mmKind === "remote" && !PCFG) rmFetch("/api/peers/config").then((c) => { PCFG = c; mmFillPeers(); }).catch(() => {});
    return;
  }
  const seg2 = e.target.closest(".rsegs button");
  if (seg2 && !seg2.closest("#mm-kind")) {
    rmMode = seg2.dataset.m;
    document.querySelectorAll("#roommodal .rsegs button").forEach((b) => b.classList.toggle("on", b === seg2));
  }
});

async function submitRoom() {
  const members = Array.from(document.querySelectorAll("#rm-members .rmmrow")).map((r) => ({
    name: r.querySelector(".m-name").value.trim(),
    tool: r.querySelector(".m-tool").value,
    persona: r.querySelector(".m-persona").value.trim(),
  }));
  if (members.some((m) => !m.name)) return toast("每个成员都要有名字");
  let room;
  try {
    room = await rmFetch("/api/room/create", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: $("#rm-title").value.trim(), mode: rmMode,
        cwd: $("#rm-cwd").value.trim(), members,
        board: !!$("#rm-board").checked,
      }),
    });
  } catch (e) { return toast("创建失败: " + e.message); }
  closeRoomModal();
  rmLoadList2(room.id);
}

// ================= 全局共享记忆库面板 =================

const BRD = { items: [] };

function rmBoardTab() {
  RM.tab = "board";
  rmLeave();
  rmRender();
  brdLoad();
}

async function brdLoad() {
  try { BRD.items = (await rmFetch("/api/board")).items || []; }
  catch (e) { toast("记忆库加载失败: " + e.message); BRD.items = []; }
  if (RM.tab === "board") rmRender();
}

function rmRenderBoard() {
  const bar = $("#roombar"), body = $("#roombody"), inp = $("#roominput");
  bar.innerHTML = '<button onclick="rmBackHall()" title="返回房间列表">←</button>' +
    '<h2>🧠 全局共享记忆库</h2><span class="grow"></span>' +
    '<button onclick="brdLoad()">↻ 刷新</button>' +
    (BRD.items.length ? '<button onclick="brdClear()" title="清空全部条目">🗑 清空</button>' : '') +
    '<button onclick="rmClose()" title="关闭（Esc）">✕ 关闭</button>';
  inp.innerHTML = ""; inp.className = "";
  body.innerHTML = '<div class="brd-wrap">' +
    '<div class="brd-add">' +
    '<input id="brd-key" placeholder="标题（可选）">' +
    '<textarea id="brd-text" rows="1" placeholder="记一条所有 agent 都能看到的长期结论…（Enter 保存）"></textarea>' +
    '<button class="primary" onclick="brdPut()">记录</button></div>' +
    '<div class="fsnote">这里存的条目会增量注入到「已接通记忆库」的房间成员提示词里；' +
    'agent 回复中用 <code>&lt;mem&gt;标题：内容&lt;/mem&gt;</code> 标注的话也会自动入库。跨房间、跨会话共享。</div>' +
    (BRD.items.length
      ? '<div class="brd-list">' + BRD.items.slice().reverse().map((it) =>
          '<div class="brd-item">' +
          (it.key ? '<span class="bk">' + esc(it.key) + '</span>' : '') +
          '<span class="bt">' + esc(it.text) + '</span>' +
          '<span class="ba">' + esc(it.author) + ' · ' + fmtTime(it.ts) + '</span>' +
          '<button class="rmdel" onclick="brdDel(\'' + it.bid + '\')" title="删除">✕</button>' +
          '</div>').join("") + '</div>'
      : '<div class="rmempty">记忆库还是空的。<br>手工记一条，或建一个接通记忆库的房间让 agent 自己记。</div>') +
    '</div>';
  const ta = $("#brd-text");
  if (ta) ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); brdPut(); } });
}

async function brdPut() {
  const text = ($("#brd-text").value || "").trim();
  if (!text) return;
  try {
    await rmFetch("/api/board/put", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: ($("#brd-key").value || "").trim(), text, author: "主人" }),
    });
    $("#brd-text").value = ""; $("#brd-key").value = "";
    brdLoad();
  } catch (e) { toast(e.message); }
}

async function brdDel(bid) {
  try { await rmFetch("/api/board/del", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ bid }) }); brdLoad(); }
  catch (e) { toast(e.message); }
}

async function brdClear() {
  if (!confirm("清空全局共享记忆库的全部条目？此操作不可撤销。")) return;
  try { await rmFetch("/api/board/clear", { method: "POST" }); brdLoad(); }
  catch (e) { toast(e.message); }
}

// 房间视图里开关本房的记忆库连接
async function rmToggleBoard() {
  if (!RM.cur) return;
  const on = !RM.cur.room.board;
  try {
    await rmFetch("/api/room/board", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: RM.cur.room.id, on }),
    });
    RM.cur.room.board = on;
    rmRender();
  } catch (e) { toast(e.message); }
}

async function rmLoadList2(enterId) {
  try { RM.list = await rmFetch("/api/rooms"); } catch {}
  if (enterId) return rmEnter(enterId);
  rmRender();
}

// ---- Esc 关闭（capture 层，链：弹窗 → 房间视图 → 不拦截交给下层） ----
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if ($("#memmodal").classList.contains("show")) { closeMemModal(); e.stopPropagation(); return; }
  if ($("#roommodal").classList.contains("show")) { closeRoomModal(); e.stopPropagation(); return; }
  if (document.documentElement.classList.contains("room-open")) { rmClose(); e.stopPropagation(); }
}, true);

// ================= 群聊桥（飞书 + Lark） =================
// 群聊 ↔ IM 会话：一个飞书/Lark 群（或私聊）绑定一个 OpenSession 房间。
// 两路独立连接，互不拖垮。连接用官方 SDK 长连接（本机无需公网回调），
// 在群里对机器人发「配对 <房间id>」完成绑定；房间里的 agent 回答自动发回该群。
// Lark（国际版）与飞书是两套应用：开放平台域名不同（larksuite.com），
// 凭据各自填写，SDK 用 domain 参数切换。

const FS = { cfg: null, st: null, timer: null };
const FS_PLATS = [
  { key: "feishu", name: "飞书", icon: "📱", dev: "open.feishu.cn" },
  { key: "lark", name: "Lark", icon: "🌐", dev: "open.larksuite.com" },
];

function rmFeishuTab() {
  RM.tab = "feishu";
  rmRenderFeishu();
  fsPoll();
}

function rmLeaveFeishu() {
  if (FS.timer) { clearInterval(FS.timer); FS.timer = null; }
}

async function rmRenderFeishu() {
  const bar = $("#roombar"), body = $("#roombody"), inp = $("#roominput");
  bar.innerHTML = '<button onclick="rmBackHall()" title="返回房间列表">←</button>' +
    '<h2>📱 群聊桥 · 飞书 / Lark</h2><span class="grow"></span>' +
    '<button onclick="rmClose()" title="关闭（Esc）">✕ 关闭</button>';
  inp.innerHTML = ""; inp.className = "";
  body.innerHTML = '<div class="rmempty">加载中…</div>';
  try {
    if (!FS.cfg) FS.cfg = await rmFetch("/api/feishu/config");
    FS.st = await rmFetch("/api/feishu/status");
  } catch (e) {
    body.innerHTML = '<div class="rmempty">加载失败：' + esc(e.message) + '</div>';
    return;
  }
  body.innerHTML = fsPanelHtml();
}

function fsBadge(plat) {
  const s = FS.st && FS.st.platforms && FS.st.platforms[plat];
  const map = { open: ["● 已连接", "#4caf7d"], connecting: ["○ 连接中", "#d8a13c"],
    reconnecting: ["○ 重连中", "#d8a13c"], error: ["✕ 出错", "#e05b5b"], off: ["— 未连接", "#777"] };
  const [txt, color] = map[(s && s.status) || "off"] || map.off;
  return '<span style="color:' + color + '">' + txt + '</span>' +
    (s && s.status === "error" && s.lastError ? ' <span class="fserr">' + esc(s.lastError) + '</span>' : "");
}

function fsPlatCard(p) {
  const c = (FS.cfg && FS.cfg[p.key]) || {};
  return '<div class="fscard"><h4>' + p.icon + ' ' + p.name + ' <span class="fsplat-tag">' + p.dev + '</span></h4>' +
    '<div class="fsstatus" data-plat="' + p.key + '">' + fsBadge(p.key) + '</div>' +
    '<div class="rrow"><label>App ID</label><input id="fs-appid-' + p.key + '" placeholder="cli_xxxxxxxx" value="' + escAttr(c.appId || "") + '"></div>' +
    '<div class="rrow"><label>App Secret</label><input id="fs-secret-' + p.key + '" type="password" placeholder="' +
    (c.hasSecret ? escAttr(c.secretMask) + '（留空不改）' : "粘贴 App Secret") + '"></div>' +
    '<div class="fshrow">' +
    '<button onclick="fsSave(\'' + p.key + '\')">保存凭据</button>' +
    '<button class="primary" onclick="fsStart(\'' + p.key + '\')">启动连接</button>' +
    '<button onclick="fsStop(\'' + p.key + '\')">断开</button></div>' +
    '<div class="fsnote">接入步骤（' + p.dev + ' 建「企业自建应用」）：' +
    '① 添加「机器人」能力；② 权限管理批量导入 <code>im:message</code>（读取+发送）；' +
    '③ 保存本页凭据并启动连接；④ 「事件与回调」选<b>使用长连接接收事件</b>，添加事件 <code>im.message.receive_v1</code>（须先连上才允许保存）；' +
    '⑤ 发布版本。之后把机器人拉进群，发「配对 &lt;房间id&gt;」接入。改动凭据后需断开重连生效。</div></div>';
}

function fsPanelHtml() {
  const bindings = (FS.st && FS.st.bindings) || [];
  return '<div class="fsp">' +
    FS_PLATS.map(fsPlatCard).join("") +
    '<div class="fscard"><h4>🎛 两种玩法</h4><div class="fsnote">' +
    '<b>配对</b> —— 在飞书/Lark 群里发 <code>配对 &lt;房间id&gt;</code>：这个群变成多 Agent 协作室的投影，全员共享时间线、agent 互相接力。<br>' +
    '<b>接管</b>（botmux 式）—— 在任意会话页「⋯ → 📱 接管到飞书」复制指令，或直接在群里发 <code>接管 &lt;tool&gt;:&lt;会话id&gt;</code>：把一个已存在的 CLI 会话接成遥控器，你发的每句话都 resume 原会话，agent 全程记得历史，回复以纯文本发回。<code>解除接管</code> 断开（只删投影房间，原会话文件不动）。<br>' +
    '接管支持 claude / codex / pi / dsh（hermes 只读存储不行）。同一个群同时只能接一个会话；⚠️ 若原终端窗口还开着，两边会各拿一份上下文，建议关掉原窗口。</div></div>' +
    '<div class="fscard"><h4>已绑定的会话</h4>' +
    (bindings.length ? bindings.map((b) =>
      '<div class="fsbind"><span>' + esc(b.roomTitle) + '</span>' +
      '<span class="fsplat-tag">' + (b.plat === "lark" ? "Lark" : "飞书") + '</span>' +
      '<code title="' + escAttr(b.chatId) + '">' + esc(b.chatId) + '</code>' +
      '<button onclick="fsUnbind(\'' + b.roomId + '\',\'' + b.plat + '\')">解绑</button></div>').join("")
      : '<div class="fsnote">还没有绑定。在飞书/Lark 群里对机器人发：配对 &lt;房间id&gt;</div>') +
    '</div></div>';
}

async function fsSave(plat) {
  const body = { plat, appId: $("#fs-appid-" + plat).value.trim() };
  const sec = $("#fs-secret-" + plat).value.trim();
  if (sec) body.appSecret = sec;
  try {
    FS.cfg = await rmFetch("/api/feishu/config", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    toast(plat === "lark" ? "Lark 凭据已保存" : "飞书凭据已保存");
    $("#roombody").innerHTML = fsPanelHtml();
  } catch (e) { toast("保存失败: " + e.message); }
}

async function fsStart(plat) {
  try {
    toast("正在连接" + (plat === "lark" ? " Lark…" : "飞书…"));
    await rmFetch("/api/feishu/start", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plat }),
    });
    FS.st = await rmFetch("/api/feishu/status");
    $("#roombody").innerHTML = fsPanelHtml();
  } catch (e) { toast("启动失败: " + e.message); FS.st = await rmFetch("/api/feishu/status").catch(() => FS.st); $("#roombody").innerHTML = fsPanelHtml(); }
}

async function fsStop(plat) {
  try {
    await rmFetch("/api/feishu/stop", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plat }),
    });
    FS.st = await rmFetch("/api/feishu/status");
    $("#roombody").innerHTML = fsPanelHtml();
  } catch (e) { toast(e.message); }
}

async function fsUnbind(roomId, plat) {
  try {
    await rmFetch("/api/feishu/bind", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId, chatId: "", plat }),
    });
    FS.st = await rmFetch("/api/feishu/status");
    if (RM.cur && RM.cur.room) {
      if (plat === "lark") RM.cur.room.larkChatId = "";
      else RM.cur.room.feishuChatId = "";
    }
    $("#roombody").innerHTML = fsPanelHtml();
    toast("已解绑");
  } catch (e) { toast(e.message); }
}

// 房间工具栏 📱：显示配对码（可复制）+ 手动填 chat_id + 解绑（飞书 / Lark 两路）
async function rmBindFeishu(roomId) {
  let st = null;
  try { st = await rmFetch("/api/feishu/status"); } catch {}
  const room = (RM.cur && RM.cur.room) || {};
  const pf = (st && st.platforms) || {};
  const sTxt = (k) => { const s = pf[k]; return s ? s.status : "off"; };
  const msg = "把飞书/Lark 群（或私聊）接到这个房间，桥状态：飞书=" + sTxt("feishu") + "，Lark=" + sTxt("lark") + "\n\n" +
    "输入内容（三选一）：\n" +
    "① 直接确定 = 复制配对码，去群里对机器人发「配对 " + roomId + "」（绑到消息来源那一路）\n" +
    "② 粘贴 chat_id（oc_ 开头）＝绑定飞书侧；加后缀空格 lark（如 oc_xxx lark）＝绑 Lark 侧\n" +
    "③ 留空并确定 = 两侧全部解绑\n\n" +
    "当前绑定：" +
    (room.feishuChatId ? "\n  飞书 " + room.feishuChatId : "") +
    (room.larkChatId ? "\n  Lark " + room.larkChatId : "") +
    (!room.feishuChatId && !room.larkChatId ? "无" : "");
  const v = prompt(msg, roomId);
  if (v === null) return;
  const t = v.trim();
  if (t === roomId) return;                 // 没改，只是复制了配对码 → 不动
  let plat = "feishu", chatId = t;
  const sp = t.match(/^(oc_\S+)\s+(feishu|lark)$/i);
  if (sp) { chatId = sp[1]; plat = sp[2].toLowerCase(); }
  else if (t !== "" && !t.startsWith("oc_")) {
    return toast("chat_id 应以 oc_ 开头（留空 = 两侧解绑，或改用群内「配对」指令）");
  }
  try {
    if (t === "") {
      for (const [fld, k] of [["feishuChatId", "feishu"], ["larkChatId", "lark"]]) {
        if (room[fld]) {
          await rmFetch("/api/feishu/bind", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ roomId, chatId: "", plat: k }),
          });
          room[fld] = "";
        }
      }
      rmRender();
      return toast("已解绑两侧");
    }
    const r = await rmFetch("/api/feishu/bind", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId, chatId, plat }),
    });
    room.feishuChatId = r.feishuChatId;
    room.larkChatId = r.larkChatId;
    rmRender();
    toast("已绑定" + (plat === "lark" ? " Lark" : "飞书") + "会话");
  } catch (e) { toast(e.message); }
}

function fsPoll() {
  rmLeaveFeishu();
  FS.timer = setInterval(async () => {
    if (RM.tab !== "feishu") return rmLeaveFeishu();
    try {
      const st = await rmFetch("/api/feishu/status");
      const old = (FS.st && FS.st.platforms) || {}, nw = st.platforms || {};
      const changed = FS_PLATS.some((p) => (old[p.key] || {}).status !== (nw[p.key] || {}).status);
      FS.st = st;
      for (const p of FS_PLATS) {           // 每路状态就地更新
        const el = document.querySelector('.fsstatus[data-plat="' + p.key + '"]');
        if (el) el.innerHTML = fsBadge(p.key);
      }
      if (changed) $("#roombody").innerHTML = fsPanelHtml();
    } catch {}
  }, 4000);
}

// ================= 对等协作（跨设备 agent）面板 =================
// 模型：每台 opensession 都是对等节点。别人拿「本机配对码」把我加成员（入站），
// 或我拿对方的配对码加对方（出站）。高危开关 allowLocalTurn 控制是否允许
// 对端驱动本机 agent 跑回合；换令牌 = 踢掉所有旧配对。

function rmPeerTab() {
  RM.tab = "peer";
  rmLeave();
  rmRenderPeer();
}

async function rmRenderPeer() {
  const bar = $("#roombar"), body = $("#roombody"), inp = $("#roominput");
  bar.innerHTML = '<button onclick="rmBackHall()" title="返回房间列表">←</button>' +
    '<h2>🌐 对等协作 · 跨设备 Agent</h2><span class="grow"></span>' +
    '<button onclick="rmRenderPeer()" title="刷新">↻</button>' +
    '<button onclick="rmClose()" title="关闭（Esc）">✕ 关闭</button>';
  inp.innerHTML = ""; inp.className = "";
  body.innerHTML = '<div class="rmempty">加载中…</div>';
  try { PCFG = await rmFetch("/api/peers/config"); }
  catch (e) { body.innerHTML = '<div class="rmempty">加载失败：' + esc(e.message) + '</div>'; return; }
  body.innerHTML = pcPanelHtml();
}

function pcPanelHtml() {
  const c = PCFG || {};
  const invite = location.origin + "\n" + (c.inboundToken || "");
  const peers = c.peers || [];
  return '<div class="fsp">' +
    // —— 本机对外 ——
    '<div class="fscard"><h4>🖥 本机 · 被别人加为成员</h4>' +
    '<div class="fsstatus">' + (c.enabled ? '<span style="color:#4caf7d">● 对等协作已开启</span>' : '<span style="color:#777">— 已停用（不接任何对等请求）</span>') + '</div>' +
    '<div class="fshrow">' +
    '<button onclick="pcToggle(\'enabled\',' + (c.enabled ? "false" : "true") + ')">' + (c.enabled ? "停用入站" : "开启入站") + '</button>' +
    '<button onclick="pcToggle(\'allowLocalTurn\',' + (c.allowLocalTurn ? "false" : "true") + ')" title="关掉后对端只能浏览本机会话列表，不能驱动 agent 跑回合">' +
    (c.allowLocalTurn ? "⛔ 禁止对端驱动本机 agent" : "✅ 允许对端驱动本机 agent") + '</button>' +
    '<button onclick="pcRotToken()">🔄 更换配对令牌</button></div>' +
    '<div class="rrow" style="margin-top:10px"><label>配对码</label><textarea id="pc-invite" readonly rows="2" style="flex:1;font-family:var(--mono);font-size:12px">' + escAttr(invite) + '</textarea>' +
    '<button onclick="copyText(document.getElementById(\'pc-invite\').value,\'配对码已复制，发给你信任的人\')">复制</button></div>' +
    '<div class="fsnote">第一行是本机地址、第二行是配对令牌。对方在它的「🌐 协作」面板粘贴配对码即可把我加为远程成员。<br>' +
    '⚠️ 显示的是当前浏览器访问用的地址；若对端走局域网/内网穿透连你，请先把它改成对端可达的地址再复制。' +
    '令牌请只经可信渠道分发；更换令牌会踢掉所有已配对的对端。</div></div>' +
    // —— 已配对的对端 ——
    '<div class="fscard"><h4>🔗 已配对的机器（加成员时可选）</h4>' +
    (peers.length ? peers.map((p, i) =>
      '<div class="fsbind"><span>' + esc(p.name || "（未命名）") + '</span>' +
      '<code title="' + escAttr(p.url) + '">' + esc(p.url) + '</code>' +
      '<span style="color:' + (p.ok ? "#4caf7d" : "#e05b5b") + '">' + (p.ok ? "● 可用" : "✕ 上次校验失败") + '</span>' +
      (p.lastSeen ? '<span class="fsseen">见过 ' + fmtTime(p.lastSeen) + '</span>' : '') +
      '<button onclick="pcPing(\'' + escAttr(p.url) + '\')">重测</button>' +
      '<button onclick="pcDel(\'' + escAttr(p.url) + '\')">删除</button></div>').join("")
      : '<div class="fsnote">还没有配对任何机器。在下面填对方给你的配对码。</div>') +
    '</div>' +
    // —— 添加对端 ——
    '<div class="fscard"><h4>➕ 配对新机器</h4>' +
    '<div class="rrow"><label>备注名</label><input id="pc-add-name" placeholder="例如：办公室的电脑"></div>' +
    '<div class="rrow"><label>对端地址</label><textarea id="pc-add-url" rows="2" placeholder="http://192.168.1.20:8347（或整个配对码两行一起粘）"></textarea></div>' +
    '<div class="rrow"><label>配对令牌</label><input id="pc-add-token" placeholder="对方配对码第二行"></div>' +
    '<div class="fshrow" style="margin-top:6px"><button class="primary" onclick="pcAdd()">验证并配对</button>' +
    '<span class="fsnote" id="pc-add-tip">直接粘贴整个配对码（两行）到地址栏也行，会自动拆分</span></div></div>' +
    '</div>';
}

function pcParseInvite() {
  let url = $("#pc-add-url").value.trim();
  let token = $("#pc-add-token").value.trim();
  // 整个配对码粘进地址栏的容错：两行 → 拆
  if (url && !token && url.includes("\n")) {
    const [a, b] = url.split(/\n+/); url = a.trim(); token = b.trim();
  }
  if (!token && url && url.split(/\s+/).length === 2) {
    const [a, b] = url.split(/\s+/); url = a; token = b;
  }
  return { url, token };
}

async function pcAdd() {
  const { url, token } = pcParseInvite();
  if (!url || !token) return toast("需要对端地址和配对令牌");
  const tip = $("#pc-add-tip");
  tip.textContent = "正在握手验证…";
  try {
    const r = await rmFetch("/api/peers/add", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, token, name: $("#pc-add-name").value.trim() }),
    });
    toast("配对成功，对端支持 " + ((r.tools || []).join("/") || "?"));
    rmRenderPeer();
  } catch (e) { tip.textContent = "失败：" + e.message; }
}

async function pcToggle(key, val) {
  try {
    await rmFetch("/api/peers/config", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [key]: val }),
    });
    rmRenderPeer();
  } catch (e) { toast(e.message); }
}

async function pcRotToken() {
  if (!confirm("更换配对令牌？\n所有已配对的对端会立刻失效，需要把新配对码重新发给对方。")) return;
  try {
    await rmFetch("/api/peers/config", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rotToken: true }),
    });
    toast("令牌已更换");
    rmRenderPeer();
  } catch (e) { toast(e.message); }
}

async function pcPing(url) {
  try {
    const r = await rmFetch("/api/peers/ping", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    toast(r.ok ? "对端在线" : "对端不可达：" + (r.error || ""));
    rmRenderPeer();
  } catch (e) { toast(e.message); }
}

async function pcDel(url) {
  if (!confirm("解除与 " + url + " 的配对？")) return;
  try {
    await rmFetch("/api/peers/del", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    rmRenderPeer();
  } catch (e) { toast(e.message); }
}
