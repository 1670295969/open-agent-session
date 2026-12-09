/* 页面内恢复：输入栏、模型/思考强度自绘下拉、SSE 流式收发 */
"use strict";

// hermes 会话是只读存储，不支持页面内恢复
function isEmbeddable(s) { return !!s && s.tool !== "hermes"; }

/* ---- 占用预检（2026-12-09，BOSS 实报「被占用的会话还能打字发消息」）----
   旧行为：用户对着被外部进程占用的会话打完一整段话按下发送，才被后端
   预检拒掉——消息白打、还没地方提前知道。现在打开会话就后台查一次占用
   （lsof 轻查询，与后端 runAgentTurn 的 occupancyNotice 同源判据），
   占用成立 → 输入栏上方常驻横幅（列占用者 + 接管/分身/重检按钮）+ 锁发送。
   输入框本身不锁：草稿照常能写，占用解除（对面关了进程）横幅自动消失，
   半截话直接能发。占用期间每 15s 复探一次做自愈；不占用时只查一次。 */
state.occ = null;        // { file, holders, daemon, unknown } —— 只对应当前 active
let _occSeq = 0;         // 探测序号：切会话后丢弃在途的旧响应
let _occTimer = null;    // 占用中的复探定时器

function occInfo() {
  const o = state.occ;
  if (!o || !state.active || o.file !== state.active.file) return null;
  return o.holders && o.holders.length ? o : null;
}

// 把占用状态写进 DOM：横幅 + 发送按钮锁 + 输入框 placeholder。
// renderChat 重建、setEmbedBusy 复位、探测返回后都要调（幂等）。
function applyOccLock() {
  const occ = occInfo();
  const wrap = document.getElementById("occhintwrap");
  if (wrap) wrap.innerHTML = occBannerHtml();
  const ta = document.getElementById("embed-input");
  const btn = document.getElementById("embed-send");
  if (ta) ta.placeholder = occ
    ? "此会话正被外部进程占用，发消息不会写入（可先写好草稿，接管后即可发送）…"
    : (state.embedBusy ? "输入内容将排队，本轮跑完自动发送…" : "继续此会话…");
  if (btn) {
    // busy 优先（排队发送合法）；占用时才硬锁
    btn.disabled = !!occ && !state.embedBusy;
    btn.title = occ ? "会话被外部进程占用，发消息无效——先点上方「⚡ 接管」或「🍴 分身继续」" : "";
  }
  document.body.classList.toggle("occ-locked", !!occ);
}

async function probeOccupancy(s) {
  s = s || state.active;
  if (!s || !isEmbeddable(s)) return;
  // 外部占用与「本页回合在跑」互斥的场景不用查：dsh 没有 file 也查不了
  if (!s.file) return;
  const seq = ++_occSeq;
  let h;
  try {
    h = await (await fetch("/api/session/holders?file=" + encodeURIComponent(s.file || "") +
      "&tool=" + encodeURIComponent(s.tool) + "&id=" + encodeURIComponent(s.id || ""))).json();
  } catch { return; }
  if (seq !== _occSeq || !state.active || state.active.file !== s.file) return; // 已切走
  state.occ = { file: s.file, holders: h.holders || [], daemon: !!h.daemon, unknown: !!h.unknown };
  applyOccLock();
  clearTimeout(_occTimer);
  // 占用中：15s 后自动复探（对面一关进程，这边横幅自己消失）。
  // 空闲时不轮询——切会话、发消息失败、手动重检都会再查。
  if (occInfo()) _occTimer = setTimeout(() => probeOccupancy(state.active), 15000);
}

/* 分身继续（fork）：从当前进度复制一个新会话再聊，原会话不动。
   三家 CLI 都有原生 fork（实测 2026-12-07）：
     claude --resume <id> --fork-session
     codex  exec fork <id> -
     pi     --fork <file> -p
   dsh 没有 fork 选项，hermes 只读，都不显示该菜单项。
   claude / codex 靠 id 定位原会话，pi 靠文件路径——缺哪个都没得分。 */
function canFork(s) {
  if (!s || s.tool === "hermes" || s.tool === "dsh") return false;
  return s.tool === "pi" ? !!s.file : !!s.id;
}

/* 输入栏上方的占用横幅（独立于嵌入开关常显）：
   会话被外部 agent 进程占着时，页面内发消息「发了也看不到」（对方独占写锁，
   后端预检直接拒）。旧行为是等用户打完字按下发送才报错——白打半天字。
   现在打开会话就后台预检（见 probeOccupancy），占用成立时横幅说明占用者
   并给「接管 / 分身 / 重检」入口，同时锁住发送按钮（输入框仍可打字存草稿）。 */
function occBannerHtml() {
  const o = occInfo();
  if (!o) return "";
  const who = o.holders.map((x) => x.cmd + "（pid " + x.pid + "）").join("、");
  const daemonNote = o.daemon
    ? "占用者是 VSCode 里的 Codex 插件服务：接管会先结束它（VSCode 会自动重启该服务，但重启后不再锁本会话）。"
    : "";
  return '<div id="occhint"><span class="occhint-text">🔒 正被 <b>' + esc(who) +
    '</b> 占用 —— 现在发消息不会写入会话（发了也看不到）。' + esc(daemonNote) +
    '</span><span class="occhint-btns">' +
    '<button class="primary" onclick="resumeTakeover()" title="结束占用进程并在本页接着聊">⚡ 接管</button>' +
    (state.active && canFork(state.active)
      ? '<button onclick="forkInPage()" title="从当前进度分叉新会话，原会话不动，两边互不影响">🍴 分身继续</button>' : "") +
    '<button onclick="probeOccupancy(state.active)" title="那边手动关掉后点此重新检测">↻ 重检</button>' +
    '</span></div>';
}

function inputBarHtml(embedOn) {
  return '<div id="occhintwrap">' + occBannerHtml() + '</div>' +
    '<div id="inputbar" class="' + (embedOn ? "show" : "") + '">' +
    '<textarea id="embed-input" placeholder="继续此会话…" ' +
      'title="Enter 发送，Shift+Enter 换行"></textarea>' +
    '<div class="selcol col-model"><label>模型</label>' +
      '<div class="dd" id="dd-model">' +
        '<div class="ddbtn" onclick="toggleDD(\'dd-model\')"><span>默认</span></div>' +
        '<div class="ddlist" id="dd-model-list"></div>' +
      '</div></div>' +
    '<div class="selcol col-effort"><label>思考强度</label>' +
      '<div class="dd" id="dd-effort">' +
        '<div class="ddbtn" onclick="toggleDD(\'dd-effort\')"><span>默认</span></div>' +
        '<div class="ddlist" id="dd-effort-list"></div>' +
      '</div></div>' +
    '<button class="primary" id="embed-send" onclick="sendEmbed()">发送</button>' +
    '<button id="embed-stop" onclick="stopEmbed()" title="终止正在运行的回合（断线不会终止，只有这里会）" style="display:none">⏹</button>' +
    '<div id="embed-queue"></div>' +
  '</div>';
}

// ---- 自绘下拉（原生 <select> 弹层宽度不可控，故自己画） ----
/* 把弹层夹进视口。
   弹层默认 right:0（右边缘贴按钮），但模型下拉在输入栏左侧、强度在右侧，
   宽度又远大于按钮（桌面 460、手机整行），于是窄屏上左边缘会被推出视口，
   左边一截（正是模型名开头）看不见。纯 CSS 夹不住 —— 两个下拉的基准点不同。
   这里按实测矩形算需要平移多少，用 left/right 覆盖回来。 */
function clampDD(box) {
  const list = box.querySelector(".ddlist");
  if (!list) return;
  // 先清掉上次的补偿，否则会越算越偏
  list.style.left = "";
  list.style.right = "";
  const r = list.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const pad = 8;
  let shift = 0;
  if (r.left < pad) shift = pad - r.left;              // 左边出去了，往右推
  else if (r.right > vw - pad) shift = (vw - pad) - r.right;  // 右边出去了，往左拉
  if (!shift) return;
  // 用「相对当前的偏移」写回，弹层是 absolute 定位于按钮，负 left 即向左平移
  const baseLeft = r.left - (box.getBoundingClientRect().left);
  list.style.left = Math.round(baseLeft + shift) + "px";
  list.style.right = "auto";
}

function toggleDD(id) {
  const box = document.getElementById(id);
  if (!box) return;
  const wasOpen = box.classList.contains("open");
  closeDD();
  if (!wasOpen) {
    box.classList.add("open");
    clampDD(box);
  }
}

function closeDD() {
  document.querySelectorAll("#inputbar .dd.open").forEach((b) => b.classList.remove("open"));
}

// ---- 模型 / 强度选择的记忆 ----
// 按「工具」分开记，存 localStorage（和侧栏折叠、命令显示的偏好一致）。
// 为什么不全局记一份：claude 的模型 id 给 codex 会直接报错，
// 所以 key 里必须带工具名。
function prefKey(kind, tool) { return "opensession.pick." + kind + "." + tool; }

function prefGet(kind, tool) {
  try { return localStorage.getItem(prefKey(kind, tool)) || ""; } catch { return ""; }
}

function prefSet(kind, tool, value) {
  try {
    if (value) localStorage.setItem(prefKey(kind, tool), value);
    else localStorage.removeItem(prefKey(kind, tool));
  } catch {}
}

function pickDD(kind, value, label, el) {
  const tool = state.active && state.active.tool;
  if (kind === "model") state.selModel = value;
  else state.selEffort = value;
  if (tool) prefSet(kind, tool, value);
  const box = document.getElementById("dd-" + kind);
  if (box) {
    const span = box.querySelector(".ddbtn > span");
    if (span) span.textContent = label || "默认";
    box.querySelectorAll(".ddopt").forEach((o) => o.classList.remove("sel"));
    if (el) el.classList.add("sel");
  }
  closeDD();
}

async function ensureModelCatalog() {
  if (state.modelCatalog) return state.modelCatalog;
  try {
    state.modelCatalog = await (await fetch("/api/models")).json();
  } catch {
    state.modelCatalog = { claude: [], codex: [], pi: [], efforts: {} };
  }
  return state.modelCatalog;
}

/* 丢掉前端与后端的双层缓存重取。指向 / 还原 agent 之后必须走这条路：
   后端有 10 分钟缓存，前端还缓存着一整份，只清一层都还是旧清单。
   重取后若输入栏正开着，立刻按新清单重画下拉。 */
async function gwRefreshModelCatalog() {
  state.modelCatalog = null;
  try {
    state.modelCatalog = await (await fetch("/api/models?force=1")).json();
  } catch { /* 拉不到就下次 ensure 时再试，不该挡住指向操作 */ }
  if (document.getElementById("inputbar") &&
      document.getElementById("inputbar").classList.contains("show")) {
    await fillEmbedSelectors();
  }
}

// 选项元素用 DOM 构造，避免拼字符串时的引号转义问题
function createOptionEl(kind, value, label, selected, disabled) {
  const el = document.createElement("div");
  el.className = "ddopt" + (selected ? " sel" : "") + (disabled ? " dis" : "");
  el.textContent = label;
  if (disabled) el.title = "该供应商已在网关停用，排序沉底；点击仍可尝试（可能超时/报错）";
  el.onclick = () => pickDD(kind, value, label, el);
  return el;
}

function fillList(box, kind, entries) {
  box.innerHTML = "";
  for (const { value, label, selected, disabled } of entries) {
    box.appendChild(createOptionEl(kind, value, label, selected, disabled));
  }
}

async function fillEmbedSelectors() {
  const tool = state.active && state.active.tool;
  const mlist = document.getElementById("dd-model-list");
  const elist = document.getElementById("dd-effort-list");
  if (!mlist || !elist || !tool) return;

  const cat = await ensureModelCatalog();
  const models = cat[tool] || [];
  const efforts = (cat.efforts && cat.efforts[tool]) || [];

  /* 🔴 这里以前无条件把 selModel / selEffort 清成空。
     而 openSession() 每次重绘都会走到这儿（发完一条消息也会），
     于是「选好模型 → 发送 → 显示回默认」，看着就是「模型改不了」。
     现在按工具各记一份：同一工具内重绘保留，换了工具才换另一套。
     跨工具绝对不能串 —— 把 claude 的模型 id 塞给 codex，CLI 直接报错。 */
  if (state.selTool !== tool) {
    state.selTool = tool;
    state.selModel = prefGet("model", tool);
    state.selEffort = prefGet("effort", tool);
  }
  // 记录里可能留着一个已经下线 / 被删掉的模型，那就退回默认，别让下拉显示一个不存在的名字
  if (state.selModel && !models.some((m) => m.id === state.selModel)) state.selModel = "";
  if (state.selEffort && !efforts.includes(state.selEffort)) state.selEffort = "";

  const curM = models.find((m) => m.id === state.selModel);
  // 供应商停用的模型已排到最后（lib/models.js sortDisabledLast），
  // 这里再加「（已停用）」后缀 + 置灰，让用户一眼分辨为什么它们沉在下面。
  fillList(mlist, "model", [{ value: "", label: "默认", selected: !state.selModel }].concat(
    models.map((m) => ({ value: m.id, label: (m.label || m.id) + (m.disabled ? "（已停用）" : ""), selected: m.id === state.selModel, disabled: !!m.disabled }))));
  fillList(elist, "effort", [{ value: "", label: "默认", selected: !state.selEffort }].concat(
    efforts.map((x) => ({ value: x, label: x, selected: x === state.selEffort }))));

  const mb = document.querySelector("#dd-model .ddbtn > span");
  const eb = document.querySelector("#dd-effort .ddbtn > span");
  if (mb) mb.textContent = curM ? (curM.label || curM.id) : "默认";
  if (eb) eb.textContent = state.selEffort || "默认";
  // 列表为空时必须能看出来「不是坏了，是这家没有可选清单」，
  // 否则下拉里只有「默认」一项，用户只会觉得控件失灵。
  const dd = document.getElementById("dd-model");
  if (dd) {
    dd.classList.toggle("nocat", models.length === 0);
    dd.title = models.length ? "" :
      "没有读到 " + tool + " 的模型清单，只能用默认模型。指向网关后这里会列全池子的模型。";
  }
}

// 点击空白处收起弹层
document.addEventListener("click", (e) => {
  if (!e.target.closest("#inputbar .dd")) closeDD();
});

// ---- 展开 / 收起输入栏 ----
function toggleEmbed(btn) {
  state.embedOpen = !state.embedOpen;
  const ib = document.getElementById("inputbar");
  const badge = document.getElementById("livebadge");
  if (ib) ib.classList.toggle("show", state.embedOpen);
  if (badge) badge.style.display = state.embedOpen ? "inline-flex" : "none";
  // 顶栏按钮已收进 ⋯ 菜单：改成 null 调用（不传按钮），文案由 barMenuAct 负责。
  // 这里仍保留按钮分支，是为兼容任何直接传按钮的旧调用点。
  if (btn) btn.textContent = state.embedOpen ? "✕ 关闭页面内会话" : "💻 页面内继续对话";
  syncInputBarClass();
  if (state.embedOpen) {
    fillEmbedSelectors();
    const ta = document.getElementById("embed-input");
    if (ta) ta.focus();
  }
}

/* body.has-input 标记「底部有输入栏」，供 CSS 把右下角的提问导航按钮往上顶，
   否则它会压在发送按钮上。输入栏是「打开状态 + 当前会话可嵌入」两个条件同时成立
   才真的存在，所以不能只看 state.embedOpen。 */
function syncInputBarClass() {
  const ib = document.getElementById("inputbar");
  document.body.classList.toggle("has-input", !!(ib && ib.classList.contains("show")));
}

function bindEmbedInput() {
  const ta = document.getElementById("embed-input");
  if (!ta) return;
  // 半截话抢救（2026-12-08）：#main 每次重建，textarea 连草稿一起扔掉。
  // 重建后按 _draftKey 恢复。**key 必须在绑定时记死**——openSession 是先
  // renderChat(loading 骨架，此时 active 还是旧会话) 再换 active 重绘，
  // 若 stash 时按「当前 active」猜归属，会把这些中间帧错记到旧会话头上，
  // 下一份草稿就会被串进别的输入框（实测复现）。
  const owner = draftOwner();
  ta._draftKey = owner;
  const old = state.drafts.get(owner) || "";
  if (old && !ta.value) ta.value = old;
  const save = () => {
    const k = ta._draftKey;
    if (ta.value.trim()) state.drafts.set(k, ta.value);
    else state.drafts.delete(k);
  };
  ta.oninput = save;
  ta.onblur = save;
  ta.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendEmbed(); // busy 时自动转为入队（见 sendEmbed）
    }
  };
  // 输入栏是新节点：占用锁（禁用发送/placeholder/横幅）必须重新套用
  applyOccLock();
}

// 草稿归属键：打开的会话用 file，未打开会话（新建草稿/移交等过渡视图）用 ""。
function draftOwner() {
  return (state.active && state.active.file) || "";
}

// 在旧输入栏被 innerHTML 冲掉之前把它存进 drafts —— renderChat 各重建点调用。
// （onblur 在切会话点列表时未必触发——点击直接换 DOM，节点消失前不派发 blur，
// 所以必须显式保存，不能只靠事件。）
function stashDraft() {
  const ta = document.getElementById("embed-input");
  if (!ta) return;
  // 注意：此刻 state.active 可能已经在换会话途中（loading 骨架帧），
  // 归属必须用节点上绑定时记死的 _draftKey，不能用 draftOwner() 现猜。
  const k = ta._draftKey !== undefined ? ta._draftKey : draftOwner();
  if (ta.value.trim()) state.drafts.set(k, ta.value);
  else state.drafts.delete(k);
  persistDrafts();
}

/* 草稿 + 排队消息跨刷新保留：都是用户已经打出来、但还没变成会话内容的字，
   整页刷新（手机浏览器切后台被回收尤其频繁）不该把它们抹掉。
   存 localStorage；会话被删后其草稿键成孤儿，由 loadDrafts 按现有列表清掉。 */
const DRAFTS_KEY = "opensession.drafts";
const QUEUE_KEY = "opensession.queue";
const TURNERR_KEY = "opensession.turnerrs";
function persistDrafts() {
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify([...state.drafts.entries()]));
    localStorage.setItem(QUEUE_KEY, JSON.stringify(state.queue || []));
    localStorage.setItem(TURNERR_KEY, JSON.stringify([...state.turnErrs.entries()]));
  } catch {}
}
function loadDrafts() {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFTS_KEY) || "null");
    if (Array.isArray(d)) state.drafts = new Map(d);
    const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || "null");
    if (Array.isArray(q)) state.queue = q;
    const e = JSON.parse(localStorage.getItem(TURNERR_KEY) || "null");
    if (Array.isArray(e)) state.turnErrs = new Map(e);
  } catch {}
  pruneDrafts();
}
// 孤儿清理：引用的会话已经不存在（被删/被回收）就丢它的草稿、排队消息、失败记录
function pruneDrafts() {
  if (!state.sessions || !state.sessions.length) return;
  const alive = new Set(state.sessions.map((s) => s.file));
  for (const k of [...state.drafts.keys()]) {
    if (k !== "" && !alive.has(k)) state.drafts.delete(k);
  }
  if (state.queue && state.queue.length) {
    state.queue = state.queue.filter((m) => !m.owner || m.owner === "" || alive.has(m.owner));
  }
  for (const k of [...state.turnErrs.keys()]) {
    if (!alive.has(k)) state.turnErrs.delete(k);
  }
  persistDrafts();
}

/* ---- 回合失败横幅（2026-12-09，BOSS 实报「客户端报错，页面恢复的对话不反馈」）----
   页面内恢复的回合失败时（CLI 异常退出 / 超时 / 请求被拒 / 续播断链），后端会
   发 err，前端 appendLiveMsg 贴一条即时气泡 —— 但收尾的 openSession 重载会把
   整个 #main 重建掉，那条气泡连节点一起被冲掉。用户切走再回来或直接刷新，
   报错凭空消失，看着就是「发了没反应」。
   解决：回合带错结束时把失败原因登记进 state.turnErrs（按会话 file，存 localStorage
   跨刷新保留），renderChat 尾部据此重画一条**常驻**失败横幅；该会话下一次成功
   回复则自动清除，手动「知道了」也可临时关闭。
   注意：占用被拒不算回合失败——那条有专门的占用横幅 + 放回输入框，调用方已过滤。 */
function recordTurnErr(file, text) {
  if (!file) return;
  state.turnErrs.set(file, { text: String(text || "回合失败").slice(0, 2000), at: Date.now() });
  persistDrafts();
}
function clearTurnErr(file) {
  if (file && state.turnErrs.delete(file)) persistDrafts();
}
function dismissTurnErr() {
  const s = state.active;
  if (s && s.file) clearTurnErr(s.file);
  const chat = document.getElementById("chat");
  const n = chat && chat.querySelector(".msg.turnfail");
  if (n) n.remove();
}
// renderChat 尾部调用：当前会话若登记了失败，就在正文末尾补一条常驻横幅。
// 结构对齐 appendLiveMsg（.who + .bubble），保证与历史消息排版一致。
function renderTurnErrBanner() {
  const s = state.active;
  const e = s && s.file && state.turnErrs.get(s.file);
  if (!e) return;
  const chat = document.getElementById("chat");
  if (!chat || chat.querySelector(".msg.turnfail")) return; // 幂等：不重复插
  const div = document.createElement("div");
  div.className = "msg assistant errmsg turnfail";
  const hhmm = new Date(e.at);
  const time = String(hhmm.getHours()).padStart(2, "0") + ":" +
    String(hhmm.getMinutes()).padStart(2, "0");
  div.innerHTML = '<div class="who"><i class="dot"></i><b class="role">页面内回合失败</b>' +
    '<span class="time">' + time + '</span><span class="tag">页面内</span></div>' +
    '<div class="bubble raw">⚠ ' + esc(e.text) +
    ' <button class="errdismiss" onclick="dismissTurnErr()" ' +
    'title="已知晓，关闭并清除这条提示">✕ 知道了</button></div>';
  chat.appendChild(div);
  scrollChatBottom();
}

// ---- 流式消息 ----
/* 实时消息的骨架必须和 chat.js 的 msgHtml 完全一致（.who > .dot/.role/.time，
   正文是 .msg > .bubble）。结构一旦不同，跑完刷新成历史渲染时会跳一下。 */
function appendLiveMsg(role, text, cls) {
  const chat = document.getElementById("chat");
  if (!chat) return null;
  const div = document.createElement("div");
  div.className = "msg " + role + (cls ? " " + cls : "") + " live";
  const now = new Date();
  const hhmm = String(now.getHours()).padStart(2, "0") + ":" +
    String(now.getMinutes()).padStart(2, "0");
  div.innerHTML = '<div class="who"><i class="dot"></i><b class="role">' +
    (role === "user" ? "用户" : "助手") + '</b><span class="time">' + hhmm +
    '</span><span class="tag">页面内</span></div><div class="bubble raw"></div>';
  const bubble = div.querySelector(".bubble");
  bubble.textContent = text;
  chat.appendChild(div);
  scrollChatBottom();
  return bubble;
}

/* 思考容器，懒建：只有真的收到 think 增量才插进来。
   这样 pi 这种拿不到思考明文的工具不会多出一个空的折叠框。
   返回可写入的 .tbody 元素。
   live 传当前累计正文：正文先到、思考后到的情况下不能清空气泡，
   否则那一段正文要等下一次 delta 才回来，中间是一片空白。 */
function ensureThinkBox(bubble, live, placeholder) {
  const wrap = bubble && bubble.parentElement;
  if (!wrap) return null;
  let box = wrap.querySelector("details.think");
  if (box) return box.querySelector(".tbody");
  box = document.createElement("details");
  box.className = "think live";
  // 实时对话期间默认展开 —— 这是「正在对话时能看到思考」的核心；
  // 历史会话里是折叠的，两者行为不同是有意的。
  box.open = true;
  box.innerHTML = '<summary><span class="temoji">💭</span> 思考过程 <span class="tmeta"></span></summary>' +
    '<div class="tbody raw">' + (placeholder || "") + "</div>";
  if (placeholder) box.dataset.placeholder = "1";
  wrap.insertBefore(box, bubble);
  // 用户手动点过就尊重他的选择，收尾时不再自动折叠
  box.addEventListener("click", () => { box.dataset.touched = "1"; }, { once: true });
  // 「思考中…」占位让位给真正的思考内容，避免两句叠在一起；已有正文就别动。
  // 预建（placeholder）时不清——等待提示由「思考中…」+呼吸块共同承担。
  if (!live && !placeholder) bubble.textContent = "";
  return box.querySelector(".tbody");
}

// 思考字数：和 chat.js 的 thinkHtml 保持同一套写法
function thinkSize(n) {
  return n >= 1000 ? (n / 1000).toFixed(1) + "k 字" : n + " 字";
}

/* 收尾：撤掉「进行中」的所有痕迹。卡片上的 live 类控制绿色边框，
   思考块的 live 类控制「· 进行中」标记。两者若不去掉，收尾后界面上
   还会一直显示「正在跑」，用户以为没结束。 */
function markSettled(bubble) {
  const wrap = bubble && bubble.parentElement;
  if (!wrap) return;
  wrap.classList.remove("live");
  const box = wrap.querySelector("details.think");
  if (box) box.classList.remove("live");
}

/* ---- 在途回合「现场」登记（2026-12-08）----
   问题：回合与连接早已解耦（runs.js），但界面气泡是 #main 里的 DOM 节点——
   切去看别的会话时 renderChat 重建 #main，在途气泡连带被摘掉；回来只剩
   历史正文，没有「思考中」没有 ⏹，用户以为思考停了（BOSS 实报）。
   方案：开流时把气泡节点（用户条+助手条）连同累计状态 st 登记进
   state.liveCards。节点被 innerHTML 冲掉无所谓——引用还在，流的增量照常
   攒进 st.live/st.think（consumeStream 的 isConnected 守卫让它不再写游离
   节点）；回到归属会话时 renderChat 尾部调 reattachLiveCards 把节点原样
   挂回 #chat、补画断连期间的增量、恢复 busy/⏹。回合终态一律销账。
   owner：恢复回合 = 会话 file；新建/分身/移交 = 草稿（空串），早期 created
   拿到真实 file 后改挂到该会话上（点进新会话即可续看直播）。 */
let _cardSeq = 0;
function beginLiveCard(st, owner, bubbles, kind) {
  const wraps = (bubbles || []).map((b) => b && b.parentElement).filter(Boolean);
  const bubble = bubbles && bubbles.length ? bubbles[bubbles.length - 1] : null;
  const rec = { key: "c" + (++_cardSeq), owner: owner || "", wraps, bubble, st, kind: kind || "" };
  state.liveCards.set(rec.key, rec);
  return rec;
}
function endLiveCard(rec) { if (rec) state.liveCards.delete(rec.key); }
function liveCardFor(owner) {
  if (!owner) return null;
  for (const rec of state.liveCards.values()) if (rec.owner === owner) return rec;
  return null;
}
/* 重挂后补画：live/think 都是累计全文，整体重刷即可，无需 diff。 */
function repaintLive(rec) {
  const st = rec.st, bubble = rec.bubble;
  if (!bubble) return;
  bubble.textContent = st.live || "";
  if (st.think) {
    const tb = ensureThinkBox(bubble, st.live);
    if (tb) { tb.textContent = st.think; if (tb.parentElement) delete tb.parentElement.dataset.placeholder; }
  }
}
function reattachLiveCards(owner) {
  const rec = liveCardFor(owner);
  if (!rec) return false;
  const chat = document.getElementById("chat");
  if (!chat) return false;
  let moved = false;
  for (const n of rec.wraps) {
    if (!n.isConnected) { chat.appendChild(n); moved = true; }
  }
  if (!moved) return false;
  repaintLive(rec);
  if (rec.st.runId) {
    state.curRunId = rec.st.runId;
    setEmbedBusy(true);   // 恢复输入排队态与 ⏹
  }
  scrollChatBottom();
  return true;
}

/* 流结束后把思考块定型：转 Markdown（与正文渲染一致），并收起成一行摘要。
   流式期间是纯文本 + 展开，因为边打字边解析会闪；收尾一次成型最稳。 */
function settleThink(bubble, think) {
  const wrap = bubble && bubble.parentElement;
  const box = wrap && wrap.querySelector("details.think");
  if (!box) return;
  box.classList.remove("live");   // 撤掉「进行中」标记与呼吸动画
  const tb = box.querySelector(".tbody");
  const meta = box.querySelector(".tmeta");
  if (tb && think) {
    delete box.dataset.placeholder; // 有真实内容：流光占位视觉到此为止
    if (state.mdOff) { tb.className = "tbody raw"; tb.textContent = think; }
    else { tb.className = "tbody"; tb.innerHTML = mdToHtml(think); }
  }
  if (meta) meta.textContent = think ? thinkSize(think.length) : "";
  // 预建的占位块（runEmbedStream 开场插的呼吸框）：整轮没收到任何思考增量
  // 就摘掉它——不能谎称「模型进行了推理」。真实推理时 codex adapter 会发
  // token 数 think 事件（st.think 非空），走上面正常路径，与此分支互斥。
  // 撤掉后界面回到旧行为：没有思考内容就不留空折叠框。
  if (!think && box.dataset.placeholder) { box.remove(); return; }
  // 用户手动展开/收起过就不动它
  if (!box.dataset.touched) box.open = false;
}

/* ---- 可断线重连的 SSE 流（2026-12-07 手机端事故后重构）----
   服务端回合已和连接解耦（lib/embed/runs.js）：断线不再杀 agent。
   前端对应地不再把「流断了」当失败：只要拿到过 runId，就用
   /api/run/attach?runId=&since= 续播，seq 去重不重不漏。
   手机切后台 / 锁屏 / VPN 抖动 / 刷新页面，都不再丢半截回复，
   也不再丢 created 事件（新建会话不回列表的根因）。
   runId 同时写进 localStorage：整页刷新后 boot 能接回还在跑的回合。 */
const RUNCTX_KEY = "opensession.runctx";
function saveRunCtx(o) { try { localStorage.setItem(RUNCTX_KEY, JSON.stringify(o)); } catch {} }
function loadRunCtx() { try { return JSON.parse(localStorage.getItem(RUNCTX_KEY) || "null"); } catch { return null; } }
function clearRunCtx() { try { localStorage.removeItem(RUNCTX_KEY); } catch {} }

/* ---- 「创建中」侧栏占位（2026-12-07）----
   页面内新建/分身从发起到会话落盘有十几秒到几分钟的窗口，期间列表里
   什么都看不到——手机上进别的页面再回来，得手动刷新才知道"建没建成"。
   后端 /api/run/list 能看到所有在途回合（含别的标签页/设备发起的），
   轮询它：running 且 create/fork 且还没发出 created 的 → 列表顶部挂
   虚拟占位条目；回合消失后强制重扫一次，真实会话自然就位。
   10s 一次、页面不可见时跳过——纯内存端点，成本可忽略。 */
let _pendTimer = null;
let _pendHad = false;

async function pollPendingRuns() {
  if (document.hidden) return;
  let runs;
  try {
    const r = await fetch("/api/run/list");
    runs = (await r.json()).runs || [];
  } catch { return; }   // 服务重启瞬间：下轮再试
  const pend = runs.filter((x) => x.state === "running" &&
    x.meta && (x.meta.create || x.meta.fork) && !x.created);
  const changed = pend.length !== (state.pendingRuns || []).length ||
    pend.some((p, i) => state.pendingRuns[i] && state.pendingRuns[i].runId !== p.runId);
  if (changed) { state.pendingRuns = pend; renderList(); }
  if (_pendHad && !pend.length) {
    // 刚有一批创建结束：真实会话文件可能落盘还没一秒，强制重扫保证可见
    loadSessions(true).catch(() => {});
  }
  _pendHad = !!pend.length;
}

function startPendWatch() {
  if (_pendTimer) return;
  _pendTimer = setInterval(pollPendingRuns, 10000);
  // 手机从后台切回来时立刻查一次，不用等下个间隔
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollPendingRuns();
  });
  pollPendingRuns();
}

/* 读一条流并把增量写进 bubble，累计进 st。
   返回 true = 收到 done 正常收尾；false = 流被掐断（连接断，回合还活着）。
   非 SSE 响应（400/404 JSON）与 fetch 网络错误都 throw，由 drive 层决定是否重连。 */
async function consumeStream(url, init, st, bubble, onCreated) {
  const r = await fetch(url, init);
  if (!r.body) throw new Error("HTTP " + r.status);
  // 正常是 200 + text/event-stream。请求体不合法等异常走的是 JSON 分支
  // （router 的 catch 返回 500 JSON），此时绝不能当 SSE 读——那样一个字节都
  // 匹配不上 `data: `，界面会安静地什么都没有，用户以为点了没反应。
  const ctype = r.headers.get("Content-Type") || "";
  if (!ctype.includes("text/event-stream")) {
    let detail = "";
    try {
      const j = await r.json();
      detail = j && (j.error || j.s);
    } catch {}
    throw new Error("HTTP " + r.status + (detail ? " · " + detail : ""));
  }

  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let gotDone = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (!chunk.startsWith("data: ")) continue;
      let o;
      try { o = JSON.parse(chunk.slice(6)); } catch { continue; }
      if (o.seq) st.seq = o.seq;   // 水位：重连时告诉服务端从哪续
      if (o.t === "run") {
        st.runId = o.runId;
        state.curRunId = o.runId;
        saveRunCtx({ runId: o.runId, savedAt: Date.now() });
      } else if (o.t === "delta") {
        st.live += o.s;
        // 用户可能在流没跑完时切到别的会话，此时 bubble 已不在文档里，
        // 再写只是改一个游离节点；滚动也无意义。
        if (bubble && bubble.isConnected) { bubble.textContent = st.live; scrollChatBottom(); }
      } else if (o.t === "think") {
        st.think += o.s;
        if (bubble && bubble.isConnected) {
          const tb = ensureThinkBox(bubble, st.live);
          if (tb) {
            tb.textContent = st.think;
            // 占位「（推理中…）」被真实增量顶掉：必须摘掉流光标记，
            // 否则真思考文字也一直在 shimmer（占位视觉 = 还没内容，互斥）。
            if (tb.parentElement) delete tb.parentElement.dataset.placeholder;
            // 滚思考块内部，而不是把整页滚到思考末尾 —— 否则正文会被顶出视野
            tb.scrollTop = tb.scrollHeight;
            const meta = tb.parentElement && tb.parentElement.querySelector(".tmeta");
            if (meta) meta.textContent = thinkSize(st.think.length);
            scrollChatBottom();
          }
        }
      } else if (o.t === "err") {
        st.errs.push(String(o.s));
        // 同理：不能往「当前」#chat 里塞上一个会话的错误，那会张冠李戴
        if (!bubble || bubble.isConnected) appendLiveMsg("assistant", "⚠ " + o.s, "errmsg");
      } else if (o.t === "created") {
        st.created = { tool: o.tool, id: o.id, file: o.file };
        if (onCreated) onCreated(st.created);
      } else if (o.t === "done") {
        gotDone = true;
      } else if (o.t === "trunc") {
        // 服务端事件缓冲超限（超长正文才会碰到）：断线期间这段增量补不回来了
        if (!bubble || bubble.isConnected) {
          appendLiveMsg("assistant", "⚠ 断线期间的部分增量过长未能补发，最终结果以会话文件为准", "errmsg");
        }
      }
    }
  }
  return gotDone;
}

/* 驱动层：断流就重连，直到 done 或明确失败。
   - 还没拿到 runId 就断 → 请求本身没建立（服务没起 / 参数被拒），照旧抛错；
   - 拿到过 runId → 回合在服务端独立活着，attach 续播；
   - attach 回 404（run 已过期被清除）→ 抛错收尾；
   - 重连窗口 12 分钟（略长于服务端 10 分钟回合超时，保证总能等到终态）。 */
async function driveEmbedStream(firstUrl, firstInit, st, bubble, onCreated) {
  const deadline = Date.now() + 12 * 60 * 1000;
  let url = firstUrl, init = firstInit;
  for (;;) {
    let gotDone = false, err = null;
    try { gotDone = await consumeStream(url, init, st, bubble, onCreated); }
    catch (e) { err = e; }
    if (gotDone) { clearRunCtx(); state.curRunId = ""; return; }
    if (!st.runId) throw err || new Error("流意外结束");
    if (err && /HTTP 404/.test(String(err.message || err))) throw err;
    if (Date.now() > deadline) throw err || new Error("重连超时");
    await new Promise((r) => setTimeout(r, 1000));
    url = "/api/run/attach?runId=" + encodeURIComponent(st.runId) + "&since=" + st.seq;
    init = { method: "GET" };
  }
}

/* 跑一条页面内回合流，把增量写进 bubble。
   返回 { live, think, created, errs }：live 是累计正文，think 是累计思考，
   created 是新建会话成功后后端回的 { tool, id, file }（恢复模式恒为 null），
   errs 是后端发过的错误文案（用于收尾叙述）。
   抽成函数是因为「页面内恢复」和「页面内新建」走的是同一条流，
   差别只在于消息发送前/后怎么处理，不必复制一遍 reader 循环。
   opts: { owner, bubbles } —— 在途现场登记参数（见上方 beginLiveCard）。 */
async function runEmbedStream(body, bubble, onCreated, opts) {
  const st = { live: "", think: "", created: null, errs: [], runId: "", seq: 0 };
  state.curRunId = "";
  // 等待期预建呼吸思考块（2026-12-09，BOSS 实报「思考过程没了」）：
  // 旧行为是「收到 think 增量才建块」，而上游 2026-12 起 codex 各家改加密
  // 推理、不再导出摘要文字——恢复回合全程只有「思考中…」一行，肉眼无法
  // 区分「在想但看不到」和「思考功能坏了」。现在恢复回合开场就挂一个带
  // 呼吸「进行中」标记的折叠块；真收到增量照常覆盖；终态一条增量都没有
  // 则由 settleThink 摘掉（不能谎称推理过）。新建/分身不预建——那条路径
  // 占位语义是「创建中」（多半卡在 CLI 启动/落盘，不是模型在思考）。
  if (bubble && bubble.isConnected && !body.create && !body.fork) {
    ensureThinkBox(bubble, "", "（推理中…）");
  }
  const rec = opts ? beginLiveCard(st, opts.owner, opts.bubbles || [bubble]) : null;
  const wrapCreated = rec ? (c) => {
    // 新建回合拿到真实 file 后，把草稿卡改挂到该会话上：
    // 用户切去别的界面再点进这条新会话，气泡能原样回来。
    if (c && c.file) rec.owner = c.file;
    if (onCreated) onCreated(c);
  } : onCreated;
  try {
    await driveEmbedStream(
      "/api/embed",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      st, bubble, wrapCreated);
  } finally {
    if (rec) endLiveCard(rec);
    // 回合终态统一销 busy：reattachLiveCards 挂回现场时置过 setEmbedBusy(true)，
    // 而 createInPage/forkInPage/hoResumeInPage 自己不管 busy——不在这清的话，
    // 流跑完后输入栏永远停在「排队」态。sendEmbed 后面还会再置一次，无害。
    if (state.embedBusy) setEmbedBusy(false);
  }
  settleThink(bubble, st.think);
  return { live: st.live, think: st.think, created: st.created, errs: st.errs };
}

/* 手动停止当前回合：唯一的终止入口（断线不再杀进程，要停就明确点 ⏹）。
   服务端 kill 子进程后会推 err（「用户手动停止」）+ done，流自然收尾。 */
async function stopEmbed() {
  if (!state.curRunId) return toast("当前没有可停止的回合");
  try {
    await fetch("/api/run/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: state.curRunId }),
    });
    toast("已请求停止");
  } catch (e) { toast("停止请求失败: " + e); }
}

/* 整页刷新 / 手机恢复后接回还在服务端跑的回合（boot 在列表加载后调用）。
   status 说 run 没了就清标记；还在跑（或刚结束不久）就按 meta 重建视图，
   attach since=0 全量重放缓冲事件 —— 正文、思考、created 一个不丢。 */
async function restoreRun() {
  const ctx = loadRunCtx();
  if (!ctx || !ctx.runId) return;
  let run = null;
  try {
    run = await (await fetch("/api/run/status?runId=" + encodeURIComponent(ctx.runId))).json();
  } catch { return; }   // 服务暂时不可达：保留标记，下次再试
  if (!run || run.gone || !run.meta) { clearRunCtx(); return; }

  // 卷宗路径：手机杀页超过服务端缓冲保留期再回来，事件流已无法续播，
  // 但后端 1 小时「身后卷宗」里还留着 created —— 直接按结果收尾：
  // 重扫列表 + 打开新会话（带输入栏），不让用户自己刷新找那条会话。
  if (run.tomb) {
    clearRunCtx();
    state.curRunId = "";
    await loadSessions(true).catch(() => {});
    if (run.created && !state.active) { try { await afterCreate(run.created); } catch {} }
    else if (run.created) toast("创建回合已结束，可在左侧列表点开新会话");
    return;
  }
  const m = run.meta;

  if (m.create || m.fork) {
    appendNewChat({ cwd: m.cwd, tool: m.tool, message: m.message });
    if (m.fork) {
      const cmd = document.querySelector("#bar .cmd");
      if (cmd) cmd.textContent = "🍴 分身继续 · " + m.tool + " · 已接回后台运行中的回合";
    }
  } else {
    // 恢复模式：active 先按 meta 搭一个够用的壳（file/tool/id/cwd），
    // 回合跑完再从磁盘重载正文 —— 与 sendEmbed 的收尾一致。
    state.active = {
      tool: m.tool, id: m.id, file: m.file, cwd: m.cwd,
      title: String(m.file || "").split(/[\\/]/).pop(),
    };
    state.msgs = [];
    state.embedOpen = true;
    renderList();
    const bar = '<div id="bar"><div class="info">' +
        '<div class="cwd">📁 ' + esc(m.cwd || "") +
          '<span id="livebadge" style="display:inline-flex">重连接续中</span></div>' +
        '<div class="cmd">' + esc("页面内继续 · " + m.tool) +
        " · 已接回后台运行中的回合</div></div></div>";
    stashDraft();
    $("#main").innerHTML = bar + '<div id="chat"></div>';
    if (m.message) appendLiveMsg("user", m.message);
  }
  // 新建/分身续播的本职是建会话，占位与徽章同语义；恢复续播仍是「思考中」
  const bubble = appendLiveMsg("assistant",
    (m.create || m.fork) ? "创建中，请稍候…" : "思考中…", "");
  // 续播气泡的用户消息一并登记：切走时整行随气泡进现场，切回来原样挂回
  const userBubble = document.querySelector("#chat .msg.user .bubble");
  const st = { live: "", think: "", created: null, errs: [], runId: ctx.runId, seq: 0 };
  state.curRunId = ctx.runId;
  // 刷新接回的回合同样要登记现场：否则接回后用户再切走，气泡又被重建冲掉，
  // 回来照样「像停了」。owner 与草稿/会话语义保持一致（新建/分身先挂草稿，
  // created 带回 file 后由 wrapCreated 改挂真会话）。
  const rec = beginLiveCard(st, (m.create || m.fork) ? "" : m.file, [userBubble, bubble].filter(Boolean), "restore");
  const wrapCreated = (c) => {
    if (c && c.file) rec.owner = c.file;
    const badge = document.getElementById("livebadge");
    if (badge && c.id) badge.textContent = "● 已落盘 " + String(c.id).slice(-8);
    if ((m.create || m.fork)) adoptCreated(c, m.fork ? "已分身" : "已创建");
  };
  // 续播期间同样置 busy：否则用户此刻发消息会并发第二个 /api/embed 回合，
  // 两个流往同一个会话文件里写，界面就串台了（与 sendEmbed 的互斥一致）。
  setEmbedBusy(true);
  try {
    await driveEmbedStream(
      "/api/run/attach?runId=" + encodeURIComponent(ctx.runId) + "&since=0",
      { method: "GET" }, st, bubble, wrapCreated);
  } catch (e) {
    const msg = "续播失败: " + (e && e.message || e);
    if (bubble && bubble.isConnected) {
      appendLiveMsg("assistant", "⚠ " + msg, "errmsg");
    }
    // 续播都接不回去（run 已过期 / 服务重启）——用户更得知道这个回合没了
    if (!m.create && !m.fork && m.file) recordTurnErr(m.file, msg);
  } finally {
    endLiveCard(rec);
  }
  setEmbedBusy(false);
  if (bubble && bubble.isConnected) markSettled(bubble);
  if (st.live && bubble && bubble.isConnected && !state.mdOff) {
    bubble.innerHTML = mdToHtml(st.live);
    bubble.classList.remove("raw");
  }
  if (st.created) {
    if (await settleCreated(st.created)) { clearRunCtx(); return; }
    return afterCreate(st.created);
  }
  // 续播结束时同步回合状态：带错 → 登记横幅（openSession 重建后仍可见）；
  // 有产出 → 撤旧错。占用文案同样排除（接管横幅另有路径）。
  if (m.file) {
    if (st.errs && st.errs.length && !/占用/.test(st.errs.join(""))) {
      recordTurnErr(m.file, st.errs.join("\n"));
    } else if (st.live || st.think) {
      clearTurnErr(m.file);
    }
  }
  if (!st.live && !st.think) {
    const wrap = bubble && bubble.parentElement;
    if (wrap) wrap.remove();
  }
  clearRunCtx();
  if (state.active && state.active.file) openSession(state.active);
}


function setEmbedBusy(busy) {
  state.embedBusy = busy;
  const ta = document.getElementById("embed-input");
  const btn = document.getElementById("embed-send");
  const mdd = document.getElementById("dd-model");
  const edd = document.getElementById("dd-effort");
  // 运行中不再锁输入：消息进队列，当前轮跑完自动依次发送（借鉴 Orca chat）
  if (ta) ta.disabled = false;
  if (ta) ta.placeholder = busy ? "输入内容将排队，本轮跑完自动发送…" : "继续此会话…";
  if (btn) { btn.disabled = false; btn.textContent = busy ? "排队" : "发送"; }
  if (mdd) mdd.style.pointerEvents = busy ? "none" : "";
  if (edd) edd.style.pointerEvents = busy ? "none" : "";
  // ⏹ 只在有活动回合时出现（busy 或有 curRunId）。断线重连恢复现场也要能停。
  const sb = document.getElementById("embed-stop");
  if (sb) sb.style.display = (busy || state.curRunId) ? "" : "none";
  if (!busy) { if (ta) ta.focus(); drainQueue(); }
  renderQueue();
  // busy 文案会让位给占用文案（占用优先：这时候排队也没意义）
  applyOccLock();
}

/* ---- 消息队列：busy 时点发送 = 入队；空闲时自动依次出队 ----
   入队只收纯文本；模型/思考强度选择器在 busy 时是锁的，出队沿用当前值即可。 */
function enqueueMsg(text) {
  if (!state.queue) state.queue = [];
  state.queue.push({ owner: state.active && state.active.file, text });
  renderQueue();
  persistDrafts();
}

function renderQueue() {
  const wrap = document.getElementById("embed-queue");
  if (!wrap) return;
  const q = state.queue || [];
  if (!q.length) { wrap.innerHTML = ""; wrap.classList.remove("show"); return; }
  wrap.classList.add("show");
  wrap.innerHTML = q.map((m, i) =>
    '<span class="qitem" title="' + escAttr(m.text) + '">' + esc(m.text.slice(0, 24)) +
    (m.text.length > 24 ? "…" : "") +
    '<button class="qdel" onclick="dequeueMsg(' + i + ')" title="撤回这条">✕</button></span>').join("") +
    '<button class="qclear" onclick="clearQueue()">清空队列</button>';
}

function dequeueMsg(i) { (state.queue || []).splice(i, 1); renderQueue(); persistDrafts(); }
function clearQueue() { state.queue = []; renderQueue(); persistDrafts(); }

function drainQueue() {
  const q = state.queue || [];
  // 只发属于当前会话的排队消息；切了会话就留在队列里等切回去
  const hit = q.findIndex((m) => state.active && m.owner === state.active.file);
  if (hit < 0 || state.embedBusy || state.creating) return;
  // 占用中不出队：消息留在队列里，等接管成功 / 横幅消失后 setEmbedBusy(false)
  // 或下一次 drain 再发。直接走 sendEmbed 的话它会拦下并 return，而消息已经
  // splice 出队 —— 等于自动出队顺手把话弄丢（与下方「不写输入框」同教训）。
  if (occInfo()) return;
  const [m] = q.splice(hit, 1);
  renderQueue();
  persistDrafts();
  // 直接带文本发送，**不要**写进 #embed-input：输入框里此刻可能是用户
  // 还没发的草稿，塞排队消息会覆盖它，发送路径又会按归属键把草稿删掉
  // ——等于自动出队顺手抹了半截话（实测复现）。
  sendEmbed(m.text);
}

// 当前输入栏节点对应的草稿归属键（绑定时记死，见 bindEmbedInput）。
function draftKeyOf(ta) {
  return ta && ta._draftKey !== undefined ? ta._draftKey : draftOwner();
}

/* sendEmbed(presetText)：不传 = 用户手点发送，文本取自输入框，发送后清空
   输入框并删该归属的草稿；传 presetText = 队列自动出队，不碰输入框、
   不动草稿——两件事各归各的，互不牵连。 */
async function sendEmbed(presetText) {
  const ta = document.getElementById("embed-input");
  const fromBox = presetText == null;
  const text = String(presetText != null ? presetText : (ta && ta.value) || "").trim();
  if (!text) return;
  // 没有 active 说明当前是「新建草稿」这类过渡视图，没有可恢复的目标。
  // 以前这里静默 return —— 用户按了回车、什么都没发生、也没提示，
  // 看起来就是「输入消息报错」。现在明确告诉他为什么没发出去。
  if (!state.active) {
    toast("当前没有打开的会话，先点左侧列表选一个，或等新建跑完");
    return;
  }
  // 占用锁检查（2026-12-09）：外部进程持锁时发消息后端必拒（发了也看不到），
  // 这里在**发送入口**再拦一道——横幅是提前告知，这是竞态兜底（探测与点击
  // 之间对面才启动的进程）。顺手复探：可能横幅是旧的，对面其实已经放了锁。
  if (occInfo()) {
    toast("此会话正被外部进程占用，消息不会写入 —— 点输入栏上方「⚡ 接管」或「🍴 分身继续」");
    probeOccupancy(state.active);
    return;
  }
  // 运行中 → 入队而不是丢弃（队列在当前轮结束后自动发送）
  if (state.embedBusy) {
    if (fromBox && ta) ta.value = "";
    if (fromBox) { state.drafts.delete(draftKeyOf(ta)); persistDrafts(); }
    enqueueMsg(text);
    toast("已排队，本轮结束后自动发送");
    return;
  }

  // 记下本次回复属于哪个会话：流跑完要重画，若此时用户已切到别的会话，
  // 就不能拿旧会话去 openSession，否则会把用户刚点开的会话顶掉。
  const owner = state.active;
  setEmbedBusy(true);
  closeDD();
  if (fromBox && ta) ta.value = "";
  if (fromBox) { state.drafts.delete(draftKeyOf(ta)); persistDrafts(); }

  const userBubble = appendLiveMsg("user", text);
  const bubble = appendLiveMsg("assistant", "思考中…", "");

  let live = "", think = "";
  try {
    const r = await runEmbedStream({
      tool: owner.tool, id: owner.id, file: owner.file,
      cwd: owner.cwd, message: text,
      model: state.selModel, effort: state.selEffort,
    }, bubble, null,
      // 现场登记：切走再回来气泡原样挂回（含用户这条），见 beginLiveCard
      { owner: owner.file, bubbles: [userBubble, bubble] });
    live = r.live;
    think = r.think || "";
    // 后端把消息拒了且是占用文案（竞态：预检后才出现的占用者）→ 刷新横幅，
    // 并把这半截话还给用户：文本刚从输入框清掉、草稿也删了，占用拒收不该
    // 等于把人写的字弄丢。只在用户还停在该会话且没另写新草稿时还。
    if (r.errs && r.errs.length && /占用/.test(r.errs.join(""))) {
      probeOccupancy(owner);
      if (state.active && state.active.file === owner.file) {
        const tb = document.getElementById("embed-input");
        if (tb && !tb.value.trim()) tb.value = text;
        state.drafts.set(owner.file, text);
        persistDrafts();
        toast("消息未发出（会话被占用），已放回输入框");
      }
    } else if (r.errs && r.errs.length) {
      // 回合真正失败（CLI 异常退出 / 超时 / 未知错误）：登记进 turnErrs，
      // 收尾 openSession 重建 #main 后由 renderChat 重画常驻横幅（见函数注释）。
      recordTurnErr(owner.file, r.errs.join("\n"));
    } else if (live || think) {
      clearTurnErr(owner.file);   // 本轮有产出即视为恢复，撤掉旧失败横幅
    }
  } catch (e) {
    const msg = "请求失败: " + (e && e.message || e);
    if (!bubble || bubble.isConnected) appendLiveMsg("assistant", "⚠ " + msg, "errmsg");
    recordTurnErr(owner.file, msg);
  }

  // 收尾收拾：只有思考、没有正文时（模型想了但没答），把空正文气泡摘掉，
  // 保留思考块；两者都没有才把整张卡片删掉。
  if (bubble && bubble.isConnected) {
    markSettled(bubble);
    if (think && !live) bubble.remove();
    else if (!live && !think) {
      const wrap = bubble.parentElement;
      if (wrap) wrap.remove();
    }
  }
  // 流式期间是纯文本（边打字边解析会闪烁），结束后一次性转 Markdown
  if (live && bubble && bubble.isConnected && !state.mdOff) {
    bubble.innerHTML = mdToHtml(live);
    bubble.classList.remove("raw");
  }
  setEmbedBusy(false);
  // 嵌入会话已写回文件，刷新列表与消息
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    renderList();
    updateStats();
  } catch {}
  // 只有用户还停在这个会话上才重载；否则会把他正在看的会话换掉，
  // 但要告诉他回复落在哪个会话里，不然他以为没发出去。
  if (state.active && state.active.file === owner.file) openSession(state.active);
  else toast("「" + owner.title + "」已回复，切回该会话可查看");
}

/* ---- 关闭原有对话并接管 ----
   会话被别的 agent 进程（VSCode 插件 / 另一终端的 CLI）占着时，页面内发消息
   「发了不显示」——对方独占会话文件。这里给一条主动清场路径：
   查占用 → 列出进程让用户确认 → 结束占用（连同本页面体系在跑的该会话回合）
   → 重扫列表拿最新状态 → 直接打开页面内输入栏。全程免刷新、免去那边手动关。 */
async function resumeTakeover() {
  const s = state.active;
  if (!s) return toast("先打开一个会话");
  if (state.embedBusy || state.creating) return toast("当前有消息在跑，先等这一轮结束");
  let h;
  try {
    h = await (await fetch("/api/session/holders?file=" + encodeURIComponent(s.file || "") +
      "&tool=" + encodeURIComponent(s.tool) + "&id=" + encodeURIComponent(s.id || ""))).json();
  } catch (e) { return toast("查询占用失败: " + (e.message || e)); }
  if (h.error) return toast("查询占用失败: " + h.error);

  const holders = h.holders || [];
  let closeNote = "";
  if (holders.length) {
    // 破坏性操作必须过用户确认：写清楚要杀哪些进程（pid + 命令名）
    const who = holders.map((x) => "· " + x.cmd + "（pid " + x.pid + "）").join("\n");
    const okc = confirm("该会话正被下面 " + holders.length + " 个进程占用：\n\n" + who +
      "\n\n确认关闭它们？那边的未保存上下文会丢失（会话文件本身不动），" +
      "关闭后本页立即接着聊。");
    if (!okc) return;
    let r;
    try {
      r = await (await fetch("/api/session/close", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: s.file, tool: s.tool, id: s.id }),
      })).json();
    } catch (e) { return toast("关闭失败: " + (e.message || e)); }
    if (!r.ok) return toast("关闭失败: " + (r.error || "未知错误"));
    const stuck = (r.killed || []).filter((k) => k.how === "stuck");
    if (stuck.length) return toast("这些进程杀不掉（可能权限不足）: " + stuck.map((k) => k.pid).join("、"));
    closeNote = (r.killed || []).length + " 个占用进程已结束";
    if (r.stoppedRuns) closeNote += "，" + r.stoppedRuns + " 个页面内回合已停止";
  } else if (h.selfRuns) {
    // 没有外部占用，但本页面体系（可能另一设备）在跑该会话回合 —— 一并停掉再接管
    const okc = confirm("该会话有 " + h.selfRuns + " 个页面内回合正在运行（可能是另一台设备）。\n\n" +
      "确认停止它们并在本页接管？");
    if (!okc) return;
    try {
      const r = await (await fetch("/api/session/close", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: s.file, tool: s.tool, id: s.id }),
      })).json();
      closeNote = r.stoppedRuns + " 个回合已停止";
    } catch (e) { return toast("停止失败: " + (e.message || e)); }
  }

  // 清场完成 → 先本地解除占用锁（横幅/发送禁用立即消失，不等探测回包），
  // 重扫列表（那边进程退出前可能又写了消息，active 要用最新元数据），
  // 再按 file 找回会话打开；找不到（罕见：被别的接管改了名）退回用原对象。
  state.occ = null;
  _occSeq++; // 作废接管前发出的在途探测，防止旧结果把横幅又贴回来
  clearTimeout(_occTimer);
  toast(closeNote || "没有被占用，直接接管");
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    renderList();
    updateStats();
  } catch {}
  const fresh = (state.sessions || []).find((x) => x.file === s.file) || s;
  state.embedOpen = true;
  await openSession(fresh);
  const ta = document.getElementById("embed-input");
  if (ta) ta.focus();
}

/* ---- 分身继续（fork）----
   从当前会话分叉一个新会话再聊，原会话不动。后端三家 CLI 都是原生 fork
   （见 lib/embed/adapters/），新会话通过 created 事件回带 id/file，
   跑完交给 afterCreate 切过去 —— 和页面内新建共用同一条收尾路径。 */
async function forkInPage() {
  const s = state.active;
  if (!s || !canFork(s)) return toast("这个会话无法分身（缺少 id 或该工具不支持 fork）");
  const first = prompt("分身继续：\n从「" + (s.title || s.id || "") + "」的当前进度" +
    "复制一个新会话，并发送下面这条消息作为分叉后的第一句。\n（原会话保持不变）", "");
  if (first === null) return;
  const message = first.trim();
  if (!message) return toast("分叉后的第一句不能为空");
  if (state.embedBusy || state.creating) return toast("当前有消息在跑，先等这一轮结束");

  state.creating = true;
  state.active = null;
  state.msgs = [];
  state.embedOpen = false;
  renderList();
  const bar = '<div id="bar"><div class="info">' +
      '<div class="cwd">📁 ' + esc(s.cwd || "") +
        '<span id="livebadge" style="display:inline-flex">分身中</span></div>' +
      '<div class="cmd">' + esc("🍴 分身自「" + (s.title || s.id || "") + "」 · " + s.tool) +
      " · 首条消息跑完后自动切换</div></div></div>";
  stashDraft();
  $("#main").innerHTML = bar + '<div id="chat"></div>';
  appendLiveMsg("user", message);
  const userBubble = document.querySelector("#chat .msg.user .bubble");
  const bubble = appendLiveMsg("assistant", "分身创建中，请稍候…", "");

  let live = "", think = "", created = null, failed = "";
  try {
    let r;
    try {
      r = await runEmbedStream({
        fork: true, tool: s.tool, id: s.id, file: s.file, cwd: s.cwd, message,
        model: state.selModel, effort: state.selEffort,
      }, bubble, (c) => {
        created = c;
        const badge = document.getElementById("livebadge");
        if (badge) badge.textContent = "● 已落盘 " + String(c.id || "").slice(-8);
        adoptCreated(c, "已分身");
      }, { owner: "", bubbles: [userBubble, bubble] });
      live = r.live;
      think = r.think || "";
      created = r.created || created;
      if (r.errs && r.errs.length && !failed) failed = r.errs[0];
    } catch (e) {
      failed = String(e.message || e);
      appendLiveMsg("assistant", "⚠ 分身失败: " + failed, "errmsg");
    }
  } finally {
    state.creating = false;
  }
  // 已建出新会话但回合中途报错 → 错挂到新会话上记档，adopt 重载后横幅照显示
  if (failed && created && created.file) recordTurnErr(created.file, failed);

  if (bubble && bubble.isConnected) markSettled(bubble);
  if (!live && think && bubble && bubble.isConnected) bubble.remove();
  else if (!live && !think && bubble) {
    const wrap = bubble.parentElement;
    if (wrap) wrap.remove();
  }
  if (live && bubble && bubble.isConnected && !state.mdOff) {
    bubble.innerHTML = mdToHtml(live);
    bubble.classList.remove("raw");
  }

  // 已 adopt 进真会话（视图就是它）→ 重载完整正文收尾；否则交回 afterCreate。
  if (created && await settleCreated(created)) return;
  if (created) return afterCreate(created);

  // 没拿到新会话：给出明确收尾，别停在「分身中」假状态
  const badge = document.getElementById("livebadge");
  if (badge) {
    badge.textContent = "● 未分身";
    badge.style.background = "#5c1d1d";
    badge.style.color = "#fca5a5";
  }
  if (!failed) appendLiveMsg("assistant", "⚠ 分叉没有返回新会话 id（" + s.tool +
    " 的 fork 可能失败），原会话未受影响。可在终端里手动 fork。", "errmsg");
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    renderList();
    updateStats();
  } catch {}
}

/* ---- 页面内新建会话：不弹终端，直接在本页跑第一条消息 ---- */
function appendNewChat(draft) {
  stashDraft();
  state.active = null;
  state.msgs = [];
  state.embedOpen = false;
  // 左侧列表要跟着取消高亮：新会话还没落盘，此时任何高亮的旧会话都是错觉
  renderList();
  const bar = '<div id="bar"><div class="info">' +
      '<div class="cwd">📁 ' + esc(draft.cwd) +
        '<span id="livebadge" style="display:inline-flex">新建会话中</span></div>' +
      '<div class="cmd">' + esc("页面内新建 · " + (draft.tool || "")) +
      " · 首条消息跑完后自动切换</div></div></div>";
  $("#main").innerHTML = bar + '<div id="chat"></div>';
  appendLiveMsg("user", draft.message);
}

/* 拿到 created（文件已落盘）就立刻把视图从「创建中」草稿切进真会话，
   不等首条消息跑完（2026-12-08，BOSS 实报「创建中显示太久像卡死」）。
   后端现在是早期 created：CLI 一落盘（实测几秒）就回事件，用户几乎马上
   能看到带输入栏的会话页 + ⏹，「思考中」气泡原样搬进新页面继续直播，
   回合结束再 openSession 重载一次即为完整正文。
   历史故意不拉（msgs=[]）：落盘文件里可能已有本轮的部分消息，和 live
   气泡并存会重复显示；终态重载会补齐。
   只在用户仍停在草稿视图时切（active 非空 = 他自己点开过别的会话，不抢）。
   失败静默：切不过去没关系，回合结束后的 afterCreate 是兜底。 */
let _adopted = null;
async function adoptCreated(c, kindLabel) {
  if (!c || !c.file || state.active) return false;
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    const hit = (state.sessions || []).find((s) => s.file === c.file) ||
      (state.sessions || []).find((s) => s.id && c.id && s.id === c.id);
    if (!hit) return false;
    renderList();
    updateStats();
    // 现场登记的归属先改到新会话，再重建视图 —— renderChat 尾部
    // reattachLiveCards 会据此把在途气泡挂回来。
    const rec = liveCardFor("");
    if (rec) rec.owner = hit.file;
    _adopted = hit.file;
    state.active = hit;
    state.msgs = [];
    state.loadErr = "";
    state.loading = false;
    state.embedOpen = true;
    renderChat();
    const badge = document.getElementById("livebadge");
    if (badge) {
      badge.style.display = "inline-flex";
      badge.textContent = "● " + (kindLabel || "已创建") + " · 首轮进行中";
    }
    toast("会话已创建，正文正在页面内继续生成");
    return true;
  } catch { return false; }
}

/* 回合终态收尾选择：已 adopt 进真会话 → 重载完整正文；用户切走了 →
   交回 afterCreate 的「不打扰」路径。 */
async function settleCreated(created) {
  if (_adopted && state.active && state.active.file === _adopted) {
    _adopted = null;
    await openSession(state.active);
    return true;
  }
  _adopted = null;
  return false;
}

async function createInPage({ tool, cwd, message }) {
  state.creating = true;
  appendNewChat({ tool, cwd, message });
  // 占位文案与徽章同步用「创建中」语义：这条回合的本职是**建会话**，
  // 说「思考中…」会让用户以为模型在答题，而实际此刻多半卡在 CLI 启动/落盘。
  const userBubble = document.querySelector("#chat .msg.user .bubble");
  const bubble = appendLiveMsg("assistant", "创建中，请稍候…", "");
  let live = "", think = "", created = null, failed = "";

  try {
    // 不传 model / effort：弹窗里没有模型选择，带上前一个会话的残留值
    // 会把 A 工具的模型 id 塞给 B 工具，CLI 直接报错。新建一律用各 CLI 默认。
    let r;
    try {
      r = await runEmbedStream({
        create: true, tool, cwd, message,
      }, bubble, (c) => {
        created = c;
        const badge = document.getElementById("livebadge");
        if (badge) badge.textContent = "● 已落盘 " + String(c.id || "").slice(-8);
        adoptCreated(c, "已创建");
      }, { owner: "", bubbles: [userBubble, bubble] });
      live = r.live;
      think = r.think || "";
      created = r.created || created;
      // 后端明确报错（如目录不存在）时，即便 created 有值也以错误叙述为主，
      // 免得界面显示"成功"而用户不知道其实没跑起来。这里只收集不覆盖。
      if (r.errs && r.errs.length && !failed) failed = r.errs[0];
    } catch (e) {
      failed = String(e.message || e);
      appendLiveMsg("assistant", "⚠ 请求失败: " + failed, "errmsg");
    }
  } finally {
    state.creating = false;
  }
  // 已 adopt 进真会话后回合才报错 → 视图切走了，末尾的「没有创建成功」提示
  // 画不到屏幕上；错必须挂到新会话记档，重载后由失败横幅显示
  if (failed && created && created.file) recordTurnErr(created.file, failed);

  // 先判断草稿视图还在不在：下面没正文时会把这个 bubble 连壳删掉，
  // 删完 isConnected 就是 false，不能再拿它当「用户切走了」的证据。
  const stillDraft = !state.active && !!document.getElementById("chat");

  // 只有思考没有正文时也要留着（模型想过但没答），只摘掉空正文气泡
  if (bubble && bubble.isConnected) markSettled(bubble);
  if (!live && think && bubble && bubble.isConnected) bubble.remove();
  else if (!live && !think && bubble) {
    const wrap = bubble.parentElement;
    if (wrap) wrap.remove();
  }
  if (live && bubble && !state.mdOff) {
    bubble.innerHTML = mdToHtml(live);
    bubble.classList.remove("raw");
  }

  // 已 adopt 进真会话（视图就是它）→ 重载完整正文收尾；
  // 否则交回 afterCreate（用户切走 = 只提示不抢视图，没找到 = stuck 兜底）。
  if (created && await settleCreated(created)) return;
  if (created) return afterCreate(created);

  // 创建期间用户已切到别的会话：草稿视图已被换掉，别再往人家页面上贴失败卡片
  if (!stillDraft) {
    toast("新建失败：" + (failed || "命令行工具没有返回新会话 id"));
    return;
  }

  // 没拿到 created：这条会话在列表里不存在，留在「新建会话中」的假状态里
  // 会让用户以为还在跑（输入栏也没有，无处可退）。明确收尾，给出下一步。
  const badge = document.getElementById("livebadge");
  if (badge) {
    badge.textContent = "● 未创建";
    badge.style.background = "#5c1d1d";
    badge.style.color = "#fca5a5";
  }
  const chat = document.getElementById("chat");
  if (chat) {
    const tip = document.createElement("div");
    tip.className = "emptyhint";
    tip.innerHTML = '<div class="eh-title">没有创建成功</div><div class="eh-body">' +
      esc(failed || "命令行工具没有返回新会话 id。") +
      '<br><br>可以点左上角「＋ 新建会话」改填工作目录后重试，' +
      '或改用「启动终端」在终端里创建。若命令行工具本身报错，' +
      '先在同一目录下用终端跑一次排查看具体原因。</div>';
    chat.appendChild(tip);
  }
  // 至少把列表刷出来（万一文件其实落盘了，只是没回 id）
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    renderList();
    updateStats();
  } catch {}
}

