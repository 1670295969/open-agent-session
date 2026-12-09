/* 右侧正文：打开会话、渲染消息、分页、顶部操作栏 */
"use strict";

async function openSession(s) {
  state.active = s;
  renderList();
  // 手机档：选中会话后把正文滑进来（桌面档 applyMobileView 无副作用，
  // 因为 CSS 只在 ≤640px 时才会让 #main 位移）
  if (isPhone()) applyMobileView(true);
  state.loading = true;
  renderChat();
  // 占用预检（2026-12-09）：与消息拉取并行查「会话是否被外部 agent 占着」，
  // 占用 → 输入栏上方横幅 + 锁发送，免得用户打完一整段才被后端拒。
  // 异步不阻塞渲染；探测回包晚于 renderChat 也没关系（applyOccLock 幂等，
  // bindEmbedInput 重建输入栏时会再套一次）。见 embed.js probeOccupancy。
  if (typeof probeOccupancy === "function") probeOccupancy(s);
  const url = "/api/session?file=" + encodeURIComponent(s.file) + "&tool=" + s.tool;
  let msgs;
  try { msgs = await (await fetch(url)).json(); }
  catch (e) {
    state.loading = false;
    state.msgs = [];
    state.loadErr = "解析失败: " + esc(String(e));
    renderChat();
    return;
  }
  state.loading = false;
  if (!Array.isArray(msgs)) {
    state.msgs = [];
    state.loadErr = "解析失败: " + esc(msgs && msgs.error || "");
    renderChat();
    return;
  }
  state.loadErr = "";
  state.msgs = msgs;
  renderChat();
}

// 思考过程：默认折叠，点一行摘要展开。
// 用原生 <details> 而不是自绘 div：键盘 / 读屏天然可用，也不用自己管展开状态。
// 折叠状态下只有一行摘要（💭 思考过程 + 字数），不会把正文挤走。
// 注意：折叠时内容虽在 DOM 里，但浏览器内查找（Ctrl+F）搜不到 —— 实测
// window.find 返回 false，展开后才能命中。想全库搜思考内容需要先点开。
function thinkHtml(t) {
  if (!t) return "";
  const body = state.mdOff
    ? '<div class="raw">' + esc(t) + "</div>"
    : mdToHtml(t);
  const n = t.length;
  const size = n >= 1000 ? (n / 1000).toFixed(1) + "k 字" : n + " 字";
  return '<details class="think">' +
      '<summary>💭 思考过程 <span class="tmeta">' + size + "</span></summary>" +
      '<div class="tbody">' + body + "</div>" +
    "</details>";
}

/* 消息时间戳：同一天只显示 HH:MM，跨天补上 MM-DD。
   🔴 必须先换算本地时区：各家会话文件里的时间戳都是 UTC（尾缀 Z，实测
   claude/codex/pi 一致），以前直接截字符串显示，21:41 发的消息标成
   「13:41」（2026-12-07 手机端截图实锤）。裸串（无时区标记）按本地解析，
   解析失败原样兜底。
   ⚠️ 不能叫 fmtTime —— state.js 已有同名函数（吃毫秒时间戳，列表在用），
   重名会把它整个覆盖掉，左侧列表的时间全变成一串数字。 */
function fmtMsgTime(t) {
  if (!t) return "";
  const s = String(t).replace("T", " ");
  const d = new Date(String(t));
  if (!isNaN(d.getTime())) {
    const now = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const today = d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return (today ? "" : p(d.getMonth() + 1) + "-" + p(d.getDate()) + " ") +
      p(d.getHours()) + ":" + p(d.getMinutes());
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ ](\d{2}):(\d{2})/);
  if (!m) return s.slice(0, 16);
  return m[2] + "-" + m[3] + " " + m[4] + ":" + m[5];
}

/* 这条消息渲染出来会不会是一张空卡片。
   隐藏工具调用后，「只调了个工具、没说话」的消息会只剩一个角色行，白占一张卡片。
   实测全库 9546 条消息里 3915 条除工具调用外什么都没有 —— 不过滤就是 3915 张空卡。
   判断要和 msgHtml 里实际渲染的三个部分（text / think / tool）严格对齐，否则会误删有内容的行。 */
function msgEmpty(m) {
  if (!m) return true;
  if (m.text) return false;
  if (m.think) return false;
  if (m.tool && !state.toolOff) return false;
  return true;
}

/* 工具调用：默认整块不显示，顶栏「⚙ 命令」打开才铺出来。
   🔴 为什么默认隐藏：一次回答背后常挂着十几个 exec_command / write_stdin，
   实测全库 7319 条带工具调用的消息里 3915 条除了调用什么都没有，
   铺在正文里等于把答案淹了。打开后每条只显示一行摘要 chip，点开才看完整命令。
   摘要行借鉴 Antumi 的「动作: 对象」形式：chip 后跟命令首行（截断），
   不开详情也能扫出来这步到底跑了什么。 */
function toolOneLine(body) {
  const s = String(body || "").replace(/\s+/g, " ").trim();
  return s.length > 72 ? s.slice(0, 72) + "…" : s;
}
function toolHtml(m) {
  if (state.toolOff) return "";
  if (!m.tool) return "";
  const peek = Array.isArray(m.toolFull) && m.toolFull.length
    ? '<span class="toolpeek">' + esc(toolOneLine(m.toolFull[0].body)) + "</span>" : "";
  const chip = '<span class="toolchip">⚙ ' + esc(m.tool) + "</span>" + peek;
  if (!Array.isArray(m.toolFull) || !m.toolFull.length) return chip;

  // 每个完整命令一块：名字 + 复制按钮 + 保留缩进的原文。
  // 只有 1 条时省掉块头里的函数名 —— summary 那行 chip 已经写了
  // `exec_command("…")`，展开后再顶一遍同名标题纯属重复占位。
  const blocks = m.toolFull.map((f, k) => {
    const title = m.toolFull.length > 1
      ? '<div class="tfhead"><b>' + esc(f.name) + '</b>'
          + '<span class="tfmeta">' + f.body.length + ' 字</span>'
          + '<button class="tfcopy" data-k="' + k + '" title="复制这段命令原文">⧉ 复制</button></div>'
      : '<div class="tfhead"><button class="tfcopy" data-k="' + k +
          '" title="复制这段命令原文">⧉ 复制命令</button></div>';
    return '<div class="tfblock">' + title +
      '<pre class="tfbody">' + esc(f.body) + '</pre></div>';
  }).join("");

  // 多个调用时 summary 里补个数量，否则展开后对不上「哪来的三条」
  const more = m.toolFull.length > 1
    ? '<span class="tfcount">展开 ' + m.toolFull.length + ' 条命令</span>' : "";
  return '<details class="toolcall">' +
      '<summary>' + chip + more + '</summary>' +
      '<div class="tfold">' + blocks + '</div>' +
    '</details>';
}

/* cont = 上一条也是助手，属于同一轮里的后续动作。
   助手一次回答常被拆成「一句话 + 一串工具调用」（实测某会话连续 5 条），
   每条都重印「助手 18:02:18」会糊成一片。cont 的消息不画角色行，
   只在组首标一次时间，读起来才像「一次回答里的几个步骤」。 */
function msgHtml(m, cont, end, idx) {
  const sc = m.sidechain ? " sidechain" : "";
  const role = m.role === "user" ? "用户" : "助手";
  const rawTime = m.time ? String(m.time).replace("T", " ") : "";
  const time = fmtMsgTime(m.time);
  const timeHtml = time
    ? '<span class="time" title="' + escAttr(rawTime) + '">' + esc(time) + "</span>" : "";
  const sideHtml = m.sidechain ? '<span class="tag">sidechain</span>' : "";
  // 正文走 Markdown 渲染（md.js），已是安全 HTML，不再 esc
  const body = m.text
    ? (state.mdOff ? '<div class="raw">' + esc(m.text) + "</div>" : mdToHtml(m.text))
    : "";
  const who = cont ? "" :
    '<div class="who"><i class="dot"></i><b class="role">' + role + "</b>" +
      timeHtml + sideHtml + "</div>";
  const cls = "msg " + m.role + sc + (cont ? " cont" : "") + (end ? " end" : "");
  // data-i 是消息序号：全文搜索命中后要按序号滚到那一条并高亮（search.js 用）
  const di = idx == null ? "" : ' data-i="' + idx + '"';
  // 悬停出现的复制按钮。用 DOM 绑定而不是内联 onclick：消息正文里可能带引号，
  // 拼进属性会把 onclick 打断（这个坑 escAttr 那节记过一次）。
  return '<div class="' + cls + '"' + di + ">" +
      '<button class="msgcopy" title="复制这条消息的原文">⧉</button>' +
      who + thinkHtml(m.think) +
      (body ? '<div class="bubble md">' + body + "</div>" : "") + toolHtml(m) +
    "</div>";
}

/* 会话规模摘要：消息数 + 时间跨度。
   放在 cwd 行里而不是新加一行 —— #bar 已经两行（cwd / 命令），
   再加一行会把固定栏压得很高，正文可见区域变小。
   时间跨度用「首次→末次」而不是「耗时」：中间可能隔了好几天没用，
   说耗时是错的，只有首末时间是真事实。
   隐藏工具调用时条数按**看得见的**算 —— 顶上写「139 条」而正文只有几十张卡片，
   用户会以为渲染漏了。原始条数放进 title，要核对时悬停即可。
   🔴 时间跨度仍用**全部**消息算：跨度描述的是「这段会话活跃了多久」，
   工具调用也是真实发生过的动作，按可见消息算会把首尾削掉。 */
function spanHtml(visible, all) {
  if (!visible.length) return "";
  const times = all.map((m) => m.time).filter(Boolean).sort();
  let span = "";
  if (times.length >= 2) {
    const a = new Date(String(times[0]).replace(" ", "T"));
    const b = new Date(String(times[times.length - 1]).replace(" ", "T"));
    const d = (b - a) / 1000;
    if (isFinite(d) && d > 0) {
      const fmt = (s) => s < 60 ? Math.round(s) + " 秒"
        : s < 3600 ? Math.round(s / 60) + " 分"
        : s < 86400 ? (s / 3600).toFixed(1) + " 小时"
        : (s / 86400).toFixed(1) + " 天";
      span = " · 跨 " + fmt(d);
    }
  }
  const hidden = all.length > visible.length
    ? "（全文共 " + all.length + " 条原始记录）" : "";
  return '<span class="cwdmeta" title="消息条数与首次到末次的时间跨度' + hidden + '">' +
    visible.length + " 条" + span + "</span>";
}

/* 借鉴 Antumi 聊天流规范：「回合完成后，路上的工作收成一行，留下答案」。
   一整个助手回合里，最终回答之前的中间步骤（过程话语、思考、工具调用）
   折进一行「N 步 · M 次工具调用 · 用时」，点开可看全过程。
   🔴 折叠用 <details> 包裹而不是移除节点：.msg 和 data-i 都还在 DOM 里，
   全文搜索 / 提问导航跳进折叠段时由 jumpToMsg / outline 先 open 再滚。 */
function turnBand(items) {
  const stepN = items.length;
  const toolN = items.reduce((n, it) => n + (it.m.tool ? 1 : 0), 0);
  let dur = "";
  const ts = items.map((x) => x.m.time).filter(Boolean);
  if (ts.length >= 2) {
    const a = new Date(String(ts[0]).replace(" ", "T"));
    const b = new Date(String(ts[ts.length - 1]).replace(" ", "T"));
    const d = (b - a) / 1000;
    if (isFinite(d) && d > 0) dur = " · " + fmtDur(d);
  }
  const inner = items.map((it) => msgHtml(it.m, it.cont, false, it.i)).join("");
  return '<details class="band"><summary>⚙ 过程 ' + stepN + " 步" +
    (toolN ? " · " + toolN + " 次工具调用" : "") + esc(dur) +
    '<span class="bandhint">点开看全过程</span></summary>' +
    '<div class="bandin">' + inner + "</div></details>";
}

function fmtDur(s) {
  return s < 60 ? Math.round(s) + " 秒"
    : s < 3600 ? Math.round(s / 60) + " 分"
    : s < 86400 ? (s / 3600).toFixed(1) + " 小时"
    : (s / 86400).toFixed(1) + " 天";
}

/* ---------- 文件改动面板（借鉴 Orca Review AI Output） ----------
 * 把整段会话里写类工具调用（files 字段，后端 parsers/collectFiles 抽取）
 * 按出现顺序聚合成清单：每个文件标被改动次数。点击复用 fileview peek
 * 预览——相对路径（apply_patch 的惯例）先用会话 cwd 拼成绝对路径，
 * 拼错了也没关系：/api/peek 本身就按 cwd 再解析一次，两边取其一必中。
 * 排序按「首次出现」：会话里先动过的文件排前面，和读时间线的心智一致。 */
function fileChanges(msgs) {
  const order = [];
  const cnt = new Map();
  for (const m of msgs) {
    if (!Array.isArray(m.files)) continue;
    for (const p of m.files) {
      if (!cnt.has(p)) { cnt.set(p, 0); order.push(p); }
      cnt.set(p, cnt.get(p) + 1);
    }
  }
  return order.map((p) => ({ path: p, n: cnt.get(p) }));
}

function resolvePath(p, cwd) {
  if (!p) return p;
  if (/^([A-Za-z]:[\\/]|[~/])/.test(p) || p.startsWith("/")) return p;
  return cwd ? String(cwd).replace(/[\\/]$/, "") + "/" + p : p;
}

function filePanelHtml(msgs, cwd) {
  const list = fileChanges(msgs);
  if (!list.length) {
    return '<div id="filepanel"><div class="fpempty">' +
      '本会话没有可识别的文件改动（Edit / Write / apply_patch 类调用为零）。<br>' +
      '<span class="fpnote">注：通过 shell 重定向、sed -i 之类间接写文件的行为不统计。</span></div></div>';
  }
  // 按目录分组展示：同目录文件挨在一起，长路径不用每行重复读一遍前缀
  const rows = list.map((f) => {
    const abs = resolvePath(f.path, cwd);
    const dir = abs.replace(/[\\/][^\\/]+$/, "");
    const base = abs.slice(dir.length + 1);
    return '<div class="fprow" data-file="' + escAttr(abs) + '" title="' + escAttr(abs) + '">' +
      '<span class="fpname">' + esc(base) + '</span>' +
      '<span class="fpdir">' + esc(shortCwd(dir)) + '</span>' +
      (f.n > 1 ? '<span class="fpcnt">' + f.n + " 次</span>" : "") +
      '</div>';
  }).join("");
  return '<div id="filepanel">' +
    '<div class="fphead">' + list.length + " 个文件被改动" +
      '<span class="fpnote">点击预览当前内容 · 相对路径已按会话目录解析</span></div>' +
    rows + "</div>";
}

/* 跳转定位到某条消息前调用：如果它藏在折叠的「过程」带里，先把带展开，
   否则滚动/高亮会作用在一个 display 收起的节点上，跳了等于没跳。 */
function expandBandFor(el) {
  if (!el) return;
  const band = el.closest("details.band");
  if (band) band.open = true;
}

/* foldTurns 开启时的整页组装：按「用户提问 → 助手回合」切段，
   回合里最后一条有正文的助手消息 = 答案，留在带外；之前的都是过程，折进 turnBand。
   答案之后的收尾动作（通常是工具调用）平铺在答案下面，不再折——
   时间在答案之后，塞进「过程」是睁眼说瞎话。 */
function renderTurns(visible) {
  let out = "", band = [];
  const flush = () => { if (band.length) out += turnBand(band); band = []; };
  let k = 0;
  while (k < visible.length) {
    const it = visible[k];
    if (it.m.role !== "assistant" || it.m.sidechain) {
      flush();
      const next = visible[k + 1];
      const end = !next || next.m.role !== "assistant" || !!next.m.sidechain;
      out += msgHtml(it.m, false, end, it.i);
      k++; continue;
    }
    // 收集连续助手回合 k..j
    let j = k;
    while (j + 1 < visible.length && visible[j + 1].m.role === "assistant" &&
           !visible[j + 1].m.sidechain) j++;
    // 最后一条「有正文」的 = 答案
    let last = -1;
    for (let x = k; x <= j; x++) if (visible[x].m.text) last = x;
    if (last === -1) {
      // 整回合无正文（只有工具/思考，开着「⚙ 命令」才会出现）：
      // 平铺并保持 cont 分组，折起来反而把用户点名要看的东西藏了
      for (let x = k; x <= j; x++) out += msgHtml(visible[x].m, x !== k, x === j, visible[x].i);
      k = j + 1; continue;
    }
    for (let x = k; x < last; x++) band.push({ m: visible[x].m, i: visible[x].i, cont: x !== k });
    flush();
    out += msgHtml(visible[last].m, false, last === j, visible[last].i);
    for (let x = last + 1; x <= j; x++) out += msgHtml(visible[x].m, true, x === j, visible[x].i);
    k = j + 1;
  }
  flush();
  return out;
}

/* 消息体（chat 区内部 HTML）：两个 pane 共用同一套渲染。
   返回 { visible, inner } —— visible 供顶栏统计，inner 是消息卡片串。 */
function buildChatBody(msgs) {
  const visible = [];
  for (let i = 0; i < msgs.length; i++) if (!msgEmpty(msgs[i])) visible.push({ m: msgs[i], i });
  let html;
  if (state.foldTurns) {
    html = renderTurns(visible);
  } else {
    html = visible.map((it, k) => {
      const prev = visible[k - 1], next = visible[k + 1];
      const cont = !!prev && it.m.role === "assistant" && prev.m.role === "assistant";
      // 组尾：下一条不是助手了，这条才拿回正常的大间距，把轮次分开
      const end = !next || next.m.role !== "assistant" || !!next.m.sidechain;
      return msgHtml(it.m, cont, end, it.i);
    }).join("");
  }
  // 工具调用条数：顶栏按钮上标个数字，隐藏时用户才知道「下面到底有没有东西」
  const toolN = msgs.reduce((n, m) => n + (m.tool ? 1 : 0), 0);
  // 全部消息都被滤掉（只有工具调用）时不能留白页 —— 说清楚为什么空、怎么切回去
  const onlyTools = !visible.length && toolN > 0
    ? '<div class="emptyhint">' +
        '<div class="eh-title">本会话只有工具调用</div>' +
        '<div class="eh-body">这段记录里没有用户提问和助手回复，只有 ' + toolN +
        ' 次工具调用（命令 / 读写文件）。<br>工具调用默认隐藏，点右上角 <b>⚙ 命令</b> 可以展开查看。' +
        '</div></div>'
    : "";
  const emptyHint = msgs.length
    ? ""
    : '<div class="emptyhint">' +
        '<div class="eh-title">该会话没有对话内容</div>' +
        '<div class="eh-body">文件里只有会话元数据（启动记录 / 中断标记），没有用户提问和助手回复。' +
        '常见原因：<br>' +
        '· <b>codex exec</b> 启动后立即被中断（<code>turn_aborted</code>）<br>' +
        '· 会话刚创建就退出，或上下文压缩后原消息被清理<br><br>' +
        '可以点右上角「▶ 终端恢复会话」继续这个会话，或直接删除。' +
      '</div>';
  return { visible, toolN, inner: html + (visible.length ? "" : onlyTools || emptyHint) };
}

function renderChat() {
  const s = state.active;
  // 重建前先把输入栏里的半截话存进 drafts（#main 马上要 innerHTML 重建，
  // textarea 连字一起扔；见 embed.js stashDraft）
  if (typeof stashDraft === "function") stashDraft();

  if (!s) {
    $("#main").innerHTML = '<div id="empty"><div class="empty-emoji">🗂️</div>' +
      "左侧选择一个会话查看内容<button onclick=\"openNew()\">＋ 新建会话</button></div>";
    return;
  }

  if (state.loading) {
    // 大会话文件解析要 1–3 秒，纯文字「加载中…」看着像卡死 → 转圈动画
    $("#main").innerHTML = '<div class="panes"><div class="pane">' +
      '<div id="chat"><div class="loadhint"><span class="footspin"></span>正在加载会话内容…</div></div></div></div>';
    return;
  }
  if (state.loadErr) {
    $("#main").innerHTML = '<div class="panes"><div class="pane">' +
      '<div id="empty">' + state.loadErr + '</div></div></div>';
    return;
  }

  const msgs = state.msgs || [];
  const body = buildChatBody(msgs);
  const visible = body.visible;
  const toolN = body.toolN;
  const chat = '<div id="chat">' + body.inner + "</div>";

  const embedOn = state.embedOpen && isEmbeddable(s);
  const badge = isEmbeddable(s)
    ? '<span id="livebadge" style="display:' + (embedOn ? "inline-flex" : "none") + '">嵌入会话中</span>'
    : "";
  // 路径必须包一层可收缩的 span：#bar .cwd 是 flex 容器，直接放文本节点
  // 无法收缩，路径一长就把右侧的条数/跨度整个挤出可视区（overflow:hidden 吞掉）。
  // 同时做成可点的：点一下直接浏览这个目录（正文里的相对路径也靠它兜底，
  // 用户能先确认会话的工作目录到底是哪个）。
  // 手机档专用返回键：CSS 里默认 display:none，只有 ≤640px 且
  // html.m-view 时才显形，桌面和平板完全看不到这个按钮。
  // 放在 #bar 最前面，手指够得着的同时不打断既有按钮的换行节奏。
  // 🔴 顶栏按钮预算：这里每加一个按钮都要重新量一遍。
  // 2026-11-27 之前是 7 个常驻按钮（命令 / Markdown / 刷新 / 复制 / 导出 /
  // 页面内恢复 / 终端恢复），合计 697px —— 1024px 窗口下 info 只剩 256px，
  // 路径被截成 "/media/liu/source/download/0179..."，恢复命令也看不全，
  // 顶栏还被挤成 4 行（实测 112px 高）。
  // 现在只留「高频开关 + 主操作」，低频四项收进 ⋯ 菜单，按钮合计约 270px。
  const menu = [
    // 线程管理（置顶/归档/小睡）：操作对象是「这个会话」，菜单里现取列表数据，
    // 不依赖 state.active 上可能过期的注解。
    '<button data-act="pin" onclick="barMenuAct(\'pin\',this)">' +
      (listMeta(s).pinned ? "📌 取消置顶" : "📌 置顶") + '</button>',
    listMeta(s).archived
      ? '<button data-act="unarchive" onclick="barMenuAct(\'unarchive\',this)">☀️ 取消归档</button>'
      : '<button data-act="archive" onclick="barMenuAct(\'archive\',this)">🌙 归档（可从「归档」筛选找回）</button>',
    '<button data-act="files" onclick="barMenuAct(\'files\',this)">' +
      (state.showFiles ? "✕ 收起文件改动面板" : "🗂 查看改动的文件") + '</button>',
    '<button data-act="reload" onclick="barMenuAct(\'reload\',this)">↻ 刷新本会话</button>',
    '<button data-act="copy" onclick="barMenuAct(\'copy\',this)">⧉ 复制恢复命令</button>',
    '<button data-act="handoff" onclick="barMenuAct(\'handoff\',this)">🤝 在其他 Agent / 群组恢复</button>',
    '<button data-act="worktree" onclick="barMenuAct(\'worktree\',this)">🌳 在新 worktree 恢复</button>',
    '<button data-act="fanout" onclick="barMenuAct(\'fanout\',this)">⚡ Fan-out 并行对比</button>',
    '<button data-act="export" onclick="barMenuAct(\'export\',this)">⤓ 导出 Markdown</button>',
    '<button data-act="fold" onclick="barMenuAct(\'fold\',this)">' +
      (state.foldTurns ? "📖 展开所有过程" : "📕 过程折叠成一行") + '</button>',
    isEmbeddable(s)
      ? '<button data-act="embed" onclick="barMenuAct(\'embed\',this)">' +
          (embedOn ? "✕ 关闭页面内会话" : "💻 页面内继续对话") + '</button>' : "",
    // 关闭原会话并接管：会话被 VSCode/别的终端进程占着时，页面内发消息会
    // 「发了不显示」（对方独占文件）。这个入口 = 查占用 → 用户确认 →
    // 结束占用进程（连同本页面体系在跑的该会话回合）→ 直接打开页面内输入栏。
    // 没有被占用时等效「页面内继续对话」，一个入口两种情况都管。
    isEmbeddable(s) && (s.file || s.id)
      ? '<button data-act="closeresume" onclick="barMenuAct(\'closeresume\',this)">⚡ 关闭原有对话并接管</button>' : "",
    // 分身继续（fork）：从当前进度复制出一个新会话再聊，原会话一个字节不动。
    // claude --fork-session / codex exec fork / pi --fork 都是 CLI 原生能力（实测）；
    // dsh 没有 fork 选项，hermes 只读，两者不显示。
    // 典型用途：会话被 VSCode/别的终端占用时，绕开独占继续往前聊。
    canFork(s)
      ? '<button data-act="fork" onclick="barMenuAct(\'fork\',this)">🍴 分身继续</button>' : "",
    // 接管到飞书：复制「接管 <tool>:<id>」指令，粘到飞书/Lark 群里对机器人发，
    // 这个会话就被投影成房间遥控器（botmux 式）。hermes 只读存储接不了，不显示。
    isEmbeddable(s) && (s.id || s.file)
      ? '<button data-act="takeover" onclick="barMenuAct(\'takeover\',this)">📱 接管到飞书（复制指令）</button>' : "",
  ].join("");
  const bar = '<div id="bar">' +
      '<button id="backbtn" onclick="backToList()" title="返回会话列表">‹<span class="btnlong"> 列表</span></button>' +
      '<div class="info">' +
      '<div class="cwd">' +
        '<a class="cwdpath" href="#" data-file="' + escAttr(s.cwd || "") + '"' +
          ' title="点击浏览这个目录：' + escAttr(s.cwd || "") + '">📁 ' +
          esc(s.cwd || "(未知目录)") + '</a>' +
        badge + spanHtml(visible.map((it) => it.m), msgs) + '</div>' +
      '<div class="cmd">' + cmdPrompt() + ' ' + esc(s.resumeCmd) + '</div></div>' +
      '<button id="toolbtn" class="' + (state.toolOff ? "" : "on") + '" onclick="toggleTools(this)" ' +
        'title="显示 / 隐藏正文里的工具调用（本会话共 ' + toolN + ' 条）">⚙ 命令' +
        (state.toolOff && toolN ? ' <span class="btnnum">' + (toolN > 99 ? "99+" : toolN) + '</span>' : "") +
        '</button>' +
      '<button id="mdbtn" class="' + (state.mdOff ? "" : "on") + '" onclick="toggleMd(this)" ' +
        'aria-label="Markdown 渲染开关" ' +
        'title="' + (state.mdOff ? "当前为纯文本，点击恢复 Markdown 渲染" : "当前渲染 Markdown，点击切为纯文本") +
        '">M↓<span class="btnlong"> Markdown</span></button>' +
      '<span class="bmwrap" id="bmwrap">' +
        '<button id="morebtn" onclick="barMenu(event)" aria-haspopup="true" aria-expanded="false" ' +
          'title="更多：刷新 / 复制命令 / 导出 / 页面内继续">⋯</button>' +
        '<div id="barmenu" role="menu">' + menu + '</div>' +
      '</span>' +
      '<button class="primary" id="resumebtn" onclick="doResume(this)" title="在终端里恢复这个会话">' +
        '▶<span class="btnhalf"> 恢复</span><span class="btnlong"> 终端恢复会话</span></button></div>';

  // 左栏 = 完整功能栏（含文件面板、嵌入输入条）；右栏（分屏时）= 精简对照栏
  const panel = state.showFiles ? filePanelHtml(msgs, s.cwd) : "";
  const leftPane = '<div class="pane" id="paneL">' + bar + panel + chat +
    (isEmbeddable(s) ? inputBarHtml(embedOn) : "") + "</div>";

  if (state.split && state.split.pane) {
    $("#main").innerHTML = '<div class="panes">' + leftPane +
      '<div id="splitbar" title="拖动调整宽度，双击还原"></div>' +
      renderRightPane(state.split.pane) + "</div>";
    bindSplitDrag();
  } else {
    $("#main").innerHTML = '<div class="panes">' + leftPane + "</div>";
  }
  bindEmbedInput();
  syncInputBarClass();
  // 提问导航随会话内容重建：换会话 / 追加消息后，大纲里的条目必须跟着变，
  // 否则点进去会跳到已经不存在的序号。
  renderOutline();
  if (embedOn) {
    fillEmbedSelectors();
    const ta = $("#embed-input");
    if (ta) ta.focus();
  }
  // 在途回合现场挂回（2026-12-08）：用户切走时 renderChat 重建了 #main，
  // 「思考中」气泡连同累计状态被存进 state.liveCards；切回来必须原样放回，
  // 否则页面看起来像"思考停了"，用户会误判回合已结束。见 embed.js。
  if (typeof reattachLiveCards === "function") reattachLiveCards(s.file);
  // 重建后重绘排队条（#embed-queue 是新节点，state.queue 里的存量必须重画），
  // 并尝试出队：切走期间回合跑完的话，排着的消息在这里补发。
  if (typeof renderQueue === "function") renderQueue();
  if (typeof drainQueue === "function" && !state.embedBusy) drainQueue();
  // 回合失败横幅重画（2026-12-09）：上面的 reattachLiveCards / openSession 重载
  // 都可能把即时错误气泡冲掉，这里按 state.turnErrs 补一条常驻的，
  // 保证「客户端报过错」在刷新、切走再回来之后依然看得见。见 embed.js。
  if (typeof renderTurnErrBanner === "function") renderTurnErrBanner();
}

/* ---------- 分屏对照（借鉴 Orca Split Anything） ----------
 * 右栏是独立的只读 pane：有自己的会话与消息缓存（state.split.pane），
 * 但工具显隐 / Markdown / 折叠开关和左栏共用全局 state —— 对照读时
 * 两边的「读法」必须一致，否则同一段对话两种呈现，没法比。
 * 🔴 消息 data-i 序号两边会重复：outline / search 的跳转查询一律用
 * `$("#chat")` 限定在左栏（#chat 只在左栏存在），不会误中右栏节点。 */
function renderRightPane(p) {
  const s = p.s;
  const wstyle = state.splitW ? ' style="flex:0 0 ' + state.splitW + '%"' : "";
  if (p.loading) {
    return '<div class="pane" id="paneR"' + wstyle + '><div class="rbar">' +
      '<span class="badge b-' + esc(s.tool) + '">' + esc(TOOL_LABELS[s.tool] || s.tool) + "</span>" +
      '<span class="rtitle">' + esc(s.title) + '</span><span class="rgrow"></span>' +
      '<button onclick="closeSplit()">✕</button></div>' +
      '<div id="chatR"><div class="loadhint"><span class="footspin"></span>正在加载…</div></div></div>';
  }
  if (p.err) {
    return '<div class="pane" id="paneR"' + wstyle + '><div class="rbar">' +
      '<span class="rtitle">' + esc(s.title) + '</span><span class="rgrow"></span>' +
      '<button onclick="closeSplit()">✕ 关闭</button></div>' +
      '<div id="chatR"><p style="color:var(--dim)">' + esc(p.err) + "</p></div></div>";
  }
  const body = buildChatBody(p.msgs || []);
  return '<div class="pane" id="paneR"' + wstyle + "><div class=\"rbar\">" +
      '<span class="badge b-' + esc(s.tool) + '">' + esc(TOOL_LABELS[s.tool] || s.tool) + "</span>" +
      '<span class="rtitle" title="' + escAttr(s.title) + '">' + esc(s.title) + "</span>" +
      '<span class="rmeta">' + (p.msgs || []).length + " 条 · " + esc(shortCwd(s.cwd || "")) + "</span>" +
      '<span class="rgrow"></span>' +
      '<button onclick="swapSplit()" title="左右互换">⇄</button>' +
      '<button onclick="closeSplit()" title="关闭对照（Esc）">✕ 关闭</button>' +
    "</div>" +
    '<div id="chatR">' + body.inner + "</div></div>";
}

// 在右栏打开一个会话（列表 ⧉ 按钮 / 命令面板 Alt+Enter 都走这里）
async function openSplitRight(s) {
  if (state.split && state.split.pane && state.split.pane.s.file === s.file) {
    toast("该会话已在右栏");
    return;
  }
  state.split = state.split || {};
  state.split.pane = { s, msgs: null, loading: true, err: "" };
  renderChat();
  try {
    const url = "/api/session?file=" + encodeURIComponent(s.file) + "&tool=" + s.tool;
    const msgs = await (await fetch(url)).json();
    if (!Array.isArray(msgs)) throw new Error(msgs && msgs.error || "解析失败");
    state.split.pane.msgs = msgs;
    state.split.pane.loading = false;
  } catch (e) {
    state.split.pane.err = String(e);
    state.split.pane.loading = false;
  }
  renderChat();
}

function closeSplit() {
  if (!state.split) return;
  state.split = null;
  renderChat();
}

// Esc 关闭分屏。用 capture：抢在 peek / 菜单的 Esc 委托之前判断。
// 只读栏按钮的 title 里承诺了 Esc，这里兑现它。
// 让路给更上层的浮层：命令面板开着 → 交给 palette；预览弹窗开着 → 只关弹窗
// （PEEK.open 在 capture 阶段还是 true，peek 自己的委托在冒泡阶段才清）。
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !state.split) return;
  if (typeof PAL !== "undefined" && PAL.open) return;
  if (typeof PEEK !== "undefined" && PEEK.open) return;
  e.preventDefault();
  e.stopPropagation();
  closeSplit();
}, true);

// 左右互换：主栏（有顶栏完整操作）换到右栏那份，只读栏换成当前主会话
function swapSplit() {
  const r = state.split && state.split.pane;
  if (!r || r.loading || r.err) return;
  const ls = state.active, lmsgs = state.msgs;
  state.active = r.s;
  state.msgs = r.msgs;
  state.split.pane = { s: ls, msgs: lmsgs, loading: false, err: "" };
  renderList();
  renderChat();
}

// 分隔线拖拽：宽度写成右栏 flex-basis 百分比，松手存 localStorage。
// pointer 事件而不是 mouse —— 触屏笔记本也能拖。
function bindSplitDrag() {
  const sb = document.getElementById("splitbar");
  if (!sb) return;
  sb.addEventListener("dblclick", () => {
    state.splitW = null;
    try { localStorage.removeItem("opensession.splitW"); } catch {}
    renderChat();
  });
  sb.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    sb.setPointerCapture(e.pointerId);
    const main = $("#main").getBoundingClientRect();
    const move = (ev) => {
      const pct = ((main.right - ev.clientX) / main.width) * 100;
      state.splitW = Math.min(70, Math.max(20, pct));
      const r = document.getElementById("paneR");
      if (r) r.style.flex = "0 0 " + state.splitW + "%";
    };
    const up = () => {
      sb.removeEventListener("pointermove", move);
      sb.removeEventListener("pointerup", up);
      try { localStorage.setItem("opensession.splitW", String(state.splitW || "")); } catch {}
    };
    sb.addEventListener("pointermove", move);
    sb.addEventListener("pointerup", up);
  });
}

/* 消息序号 → 消息对象：左右两个 pane 的 data-i 是各自数组的下标，会重复。
   靠 closest("#paneR") 判断点在哪个栏，取对应的消息数组，否则右栏复制会
   张冠李戴拿到左栏的同序号消息。 */
function msgFromPane(el) {
  const i = el && el.closest(".msg") ? Number(el.closest(".msg").dataset.i) : -1;
  const inR = !!(el && el.closest("#paneR"));
  const arr = inR
    ? (state.split && state.split.pane && state.split.pane.msgs) || []
    : state.msgs || [];
  return i >= 0 ? arr[i] : null;
}

// ---- 单条消息复制 ----
// 用事件委托而不是给每个按钮绑 onclick：#chat 每次重绘都整体重建，
// 逐个绑会在长会话里挂上几百个监听，且重绘后旧引用全部泄漏。
document.addEventListener("click", (e) => {
  // 工具命令块的复制按钮：先判它，否则会被下面的 .msgcopy 逻辑当成整条消息复制
  const tc = e.target.closest(".tfcopy");
  if (tc) {
    e.stopPropagation();   // 别让点击冒泡到 <summary>，否则一复制就顺手折叠/展开
    e.preventDefault();
    const m = msgFromPane(tc);
    const k = Number(tc.dataset.k);
    const f = m && Array.isArray(m.toolFull) ? m.toolFull[k] : null;
    if (!f) return;
    copyText(f.body, "已复制命令原文");
    return;
  }
  const btn = e.target.closest(".msgcopy");
  if (!btn) return;
  e.stopPropagation();
  const m = msgFromPane(btn);
  if (!m) return;
  // 复制「原文」：正文 + 工具调用，不带思考（思考是旁注，混进去反而不好用）。
  // 想看思考就展开后手动选中。
  // 工具有完整命令时用原文而不是 chip 里那个 70 字摘要 —— 复制出去就是要能直接跑的。
  const parts = [];
  if (m.text) parts.push(m.text);
  if (Array.isArray(m.toolFull) && m.toolFull.length) {
    parts.push(m.toolFull.map((f) => "⚙ " + f.name + ":\n" + f.body).join("\n\n"));
  } else if (m.tool) {
    parts.push("⚙ " + m.tool);
  }
  const text = parts.join("\n\n");
  if (!text) { toast("这条消息只有思考内容，展开后可手动选中复制"); return; }
  copyText(text, "已复制这条消息");
});

// 复制并提示（剪贴板 API 不可用时自动退回 execCommand）
function copyText(text, okMsg) {
  if (!text) return;
  const done = () => toast(okMsg);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

// 非安全上下文（http 且非 localhost）下 clipboard API 不可用，退回到 execCommand
function fallbackCopy(text, done) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand("copy"); done(); } catch { toast("复制失败"); }
  ta.remove();
}

function scrollChatBottom() {
  const chat = $("#chat");
  if (chat) chat.scrollTop = chat.scrollHeight;
}

// ---- 工具调用开关 ----
// 默认隐藏：正文只看「人话」。想核对某一步执行了什么时点开。
// 偏好存 localStorage（和侧栏折叠一致），下次打开还是同一套读法。
function toggleTools(btn) {
  state.toolOff = !state.toolOff;
  if (btn) btn.classList.toggle("on", !state.toolOff);
  try { localStorage.setItem("opensession.toolOff", state.toolOff ? "1" : "0"); } catch {}
  renderChat();
  toast(state.toolOff ? "已隐藏工具调用" : "已显示工具调用");
}

// ---- 顶栏溢出菜单 ----
// 为什么要有：顶栏原来平铺 7 个按钮，1024px 下把路径和恢复命令挤成一条缝，
// 还撑成 4 行。刷新 / 复制命令 / 导出 / 页面内继续都是低频动作，
// 收进「⋯」既保住信息区宽度，也让「终端恢复」这个主操作更显眼。
function barMenu(e) {
  if (e) { e.preventDefault(); e.stopPropagation(); }
  const wrap = document.getElementById("bmwrap");
  if (!wrap) return;
  const open = !wrap.classList.contains("open");
  wrap.classList.toggle("open", open);
  const btn = document.getElementById("morebtn");
  if (btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) clampBarMenu();
}

// 菜单默认右对齐到「⋯」按钮（CSS right:0）。手机上「⋯」不在行末（后面还有终端恢复），
// 右对齐会让 178px 的菜单左侧探出视口（390px 实测 left=-22）。
// 所以只在**真的越界时**才修正，能贴着按钮就不动 —— 否则宽屏下菜单会飘到屏幕最右边，
// 跟「⋯」失去视觉联系。
function clampBarMenu() {
  const m = document.getElementById("barmenu");
  if (!m) return;
  const pad = 8;
  // 每次打开先清掉上次的修正，回到 CSS 的默认右对齐再量
  m.style.left = "";
  m.style.right = "";
  // 极窄屏（<=320）下 178px 也放不下时收窄，宁可折行也别出界
  m.style.maxWidth = window.innerWidth - pad * 2 + "px";
  let r = m.getBoundingClientRect();
  // ① 左边越界（手机档的典型情况）：整体右移到贴边
  if (r.left < pad) {
    m.style.left = pad - r.left + "px";
    m.style.right = "auto";
    r = m.getBoundingClientRect();
  }
  // ② 右边越界（按钮贴着视口右缘时可能出现）：整体左移到贴边
  if (r.right > window.innerWidth - pad) {
    m.style.left = "0px";
    m.style.right = "auto";
    const base = m.getBoundingClientRect().left;   // left:0 时的左边缘
    const target = window.innerWidth - pad - m.getBoundingClientRect().width;
    m.style.left = target - base + "px";
  }
}

function closeBarMenu() {
  const wrap = document.getElementById("bmwrap");
  if (wrap) wrap.classList.remove("open");
  const btn = document.getElementById("morebtn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

// 线程注解取列表数据（decorate 只在 /api/sessions 里做，state.active 是
// 详情接口的产物、没有 pinned/archived 字段），按 file 回查。
function listMeta(s) {
  return (state.sessions || []).find((x) => x.file === s.file) || {};
}

function barMenuAct(act, btn) {
  closeBarMenu();
  if (act === "pin") {
    const s = state.active; if (!s) return;
    return togglePin(s.file, !listMeta(s).pinned);
  }
  if (act === "archive") { const s = state.active; if (s) return archiveThread(s.file); }
  if (act === "unarchive") { const s = state.active; if (s) return unarchiveThread(s.file); }
  if (act === "reload") return reloadActive(btn);
  if (act === "copy") return copyCmd();
  if (act === "export") return doExport();
  if (act === "handoff") return openHandoff();
  if (act === "worktree") return resumeInWorktree();
  if (act === "fanout") return fanOpen();
  if (act === "files") {
    state.showFiles = !state.showFiles;
    try { localStorage.setItem("opensession.showFiles", state.showFiles ? "1" : "0"); } catch {}
    renderChat();
    return;
  }
  if (act === "fold") {
    state.foldTurns = !state.foldTurns;
    try { localStorage.setItem("opensession.foldTurns", state.foldTurns ? "1" : "0"); } catch {}
    renderChat();
    toast(state.foldTurns ? "过程已折叠成一行（点「⋯」再切回）" : "过程已展开");
    return;
  }
  if (act === "embed") {
    // 传 null：按钮文案由下面按状态改，交给 toggleEmbed 改会把菜单项文字写死
    toggleEmbed(null);
    if (btn) btn.textContent = state.embedOpen ? "✕ 关闭页面内会话" : "💻 页面内继续对话";
    return;
  }
  if (act === "fork") return forkInPage();
  if (act === "closeresume") return resumeTakeover();
  if (act === "takeover") {
    const s = state.active || {};
    // dsh 的恢复 id 是带 session- 前缀的目录名（与扫描器 id 一致），
    // 接管指令里直接用同一条，和机器人端的匹配规则对得上。
    const cmd = "接管 " + (s.tool || "") + ":" + (s.id || "");
    copyText(cmd, "已复制「" + cmd + "」—— 到飞书/Lark 群里对机器人发这句即可接管本会话");
  }
}

// 点别处 / 按 Esc 收起菜单。#bar 每次重绘都会重建菜单，所以监听挂在 document 上，
// 用 closest 判断是否点在菜单内部（重绘后依然有效，不依赖元素引用）。
document.addEventListener("click", (e) => {
  if (!e.target.closest("#bmwrap")) closeBarMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeBarMenu();
});

// ---- Markdown 开关 ----
function toggleMd(btn) {
  state.mdOff = !state.mdOff;
  btn.classList.toggle("on", !state.mdOff);
  renderChat();
  scrollChatTop();
}

// ---- 刷新当前会话（重读文件） ----
async function reloadActive(btn) {
  const s = state.active;
  if (!s) return;
  if (btn) { btn.classList.add("spin"); btn.disabled = true; }
  try {
    const url = "/api/session?file=" + encodeURIComponent(s.file) + "&tool=" + s.tool + "&t=" + Date.now();
    const msgs = await (await fetch(url)).json();
    if (!Array.isArray(msgs)) throw new Error(msgs && msgs.error || "解析失败");
    state.msgs = msgs;
    renderChat();
    scrollChatTop();
    toast("已刷新 · " + msgs.length + " 条消息");
  } catch (e) {
    toast("刷新失败: " + e);
  } finally {
    if (btn) { btn.classList.remove("spin"); btn.disabled = false; }
  }
}

function scrollChatTop() {
  const chat = $("#chat");
  if (chat) chat.scrollTop = 0;
}

// ---- 顶部操作 ----
function copyCmd() {
  if (!state.active) return;
  navigator.clipboard.writeText(state.active.resumeCmd).then(() => toast("已复制")).catch(() => {});
}

function doExport() {
  const s = state.active;
  if (!s) return;
  location.href = "/api/export?file=" + encodeURIComponent(s.file) +
    "&tool=" + s.tool +
    "&title=" + encodeURIComponent(s.title) +
    "&id=" + encodeURIComponent(s.id || "") +
    "&cwd=" + encodeURIComponent(s.cwd || "");
}

async function doResume(btn) {
  const s = state.active;
  if (!s) return;
  let j;
  try {
    const r = await fetch("/api/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tool: s.tool, id: s.id, file: s.file, cwd: s.cwd }),
    });
    j = await r.json();
  } catch (e) {
    toast("请求失败: " + e);
    return;
  }
  if (j.ok) {
    btn.textContent = "已打开终端 ✓";
    toast("终端: " + j.terminal);
    setTimeout(() => { btn.textContent = "▶ 终端恢复会话"; }, 2000);
  } else {
    toast("失败: " + j.error + " — 命令已复制");
    navigator.clipboard.writeText(s.resumeCmd).catch(() => {});
  }
}
