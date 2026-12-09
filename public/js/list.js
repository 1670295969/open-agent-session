/* 左侧会话列表：筛选、统一分页、分组渲染 */
"use strict";

// TOOL_LABELS / EMBED_TOOLS 来自 toolsdef.js（单一来源）

function filteredSessions() {
  let set = state.sessions;
  if (state.typeFilter !== "all") set = set.filter((s) => s.tool === state.typeFilter);
  // 视图分流（线程管理）：活跃 = 非归档；pinned / archived = 只看对应子集。
  // 后端 decorate 保持数组全量可见（9 处数组契约消费者），隐藏只发生在这里。
  const view = state.viewFilter || "active";
  if (view === "active") set = set.filter((s) => !s.archived);
  else if (view === "pinned") set = set.filter((s) => s.pinned && !s.archived);
  else if (view === "archived") set = set.filter((s) => s.archived);
  // 时间筛选：按 mtime 落在最近 N 天内。0 = 不限。
  if (state.timeFilter) {
    const since = Date.now() - state.timeFilter * 86400000;
    set = set.filter((s) => s.mtime >= since);
  }
  const q = ($("#search").value || "").toLowerCase().trim();
  if (q) {
    set = set.filter((s) =>
      String(s.title || "").toLowerCase().includes(q) ||
      String(s.cwd || "").toLowerCase().includes(q));
  }
  return set;
}

function itemEl(s, withBadge) {
  const div = document.createElement("div");
  const picked = state.selected && state.selected.has(s.file);
  div.className = "item" +
    (state.active && state.active.file === s.file ? " active" : "") +
    (state.selectMode ? " selecting" : "") +
    (picked ? " picked" : "");
  const badge = withBadge
    ? '<span class="badge b-' + s.tool + '">' + esc(TOOL_LABELS[s.tool] || s.tool) + '</span>'
    : "";
  // 空会话（只有元数据、没有对话正文）单独标一下，避免点开一片空白莫名其妙
  const emptyTag = s.empty
    ? '<span class="badge empty" title="该会话文件只有元数据，没有对话正文">空</span>'
    : "";
  // 线程状态徽标：置顶 / 归档（带唤醒时间的 snooze 显示到点时刻）
  const pinTag = s.pinned
    ? '<span class="badge pin" title="已置顶">📌</span>'
    : "";
  const archTag = s.archived
    ? (s.snoozed
        ? '<span class="badge snooze" title="小睡中，' + esc(fmtTime(s.wakeAt)) + ' 自动回列表">🌙' +
            new Date(s.wakeAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) + '</span>'
        : '<span class="badge snooze" title="已归档">🌙</span>')
    : "";

  // 多选模式下左侧显示勾选框，否则悬停显示删除按钮
  const check = state.selectMode
    ? '<span class="chk' + (picked ? " on" : "") + '"></span>'
    : "";

  // 供 hover 预览卡取数（DOM 属性引用，不进 HTML）
  div._s = s;
  div.innerHTML =
    check +
    '<div class="body">' +
      '<div class="title">' + esc(s.title) + '</div>' +
      '<div class="meta">' + badge + pinTag + archTag + emptyTag +
        '<span class="mtime" title="' + esc(fmtTime(s.mtime)) + '">' + fmtRelTime(s.mtime) + '</span>' +
        '<span>' + fmtSize(s.size) + '</span>' +
        '<span>' + esc(shortCwd(s.cwd)) + '</span>' +
      '</div>' +
    '</div>';

  // 删除按钮用 DOM API 绑定，不走内联 onclick——
  // 会话路径可能含中文、括号、单引号，拼进属性里容易把 onclick 打断
  if (!state.selectMode) {
    // 分屏对照按钮（借鉴 Orca Split Anything）：悬停显现，点了在右栏只读打开。
    // 只在已有主会话时给——没有左栏对照物，分屏没有意义。
    if (state.active && state.active.file !== s.file) {
      const sp = document.createElement("button");
      sp.className = "splitbtn";
      sp.title = "在右栏分屏对照打开";
      sp.innerHTML = "◫";
      sp.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openSplitRight(s);
      });
      div.appendChild(sp);
    }
    const btn = document.createElement("button");
    btn.className = "delbtn";
    btn.title = "移入回收站";
    btn.innerHTML = trashIcon();
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      askDelete(s.file);
    });
    div.appendChild(btn);
    // 线程操作钮（置顶/归档/小睡）：放删除钮左边，同为悬停显现
    const tb = document.createElement("button");
    tb.className = "threadbtn";
    tb.title = "置顶 / 归档 / 定时唤醒";
    tb.textContent = "🧷";
    tb.addEventListener("click", (ev) => {
      ev.stopPropagation();
      threadPop(tb, s);
    });
    div.appendChild(tb);
  }

  div.onclick = (ev) => onItemTap(s, ev);
  return div;
}

/* 「创建中」虚拟条目：不可点（会话还不存在），带转圈与首条消息摘要。 */
function pendingItem(p) {
  const div = document.createElement("div");
  div.className = "item pending";
  const m = p.meta || {};
  const label = m.fork ? "分身中" : "创建中";
  const head = esc(m.tool || "?") + " · " + label;
  const msg = String(m.message || "").slice(0, 36);
  div.innerHTML =
    '<div class="body">' +
      '<div class="title"><span class="pendspin"></span>' + head + '</div>' +
      '<div class="meta">' +
        '<span class="badge b-' + esc(m.tool || "") + '">' +
          esc(TOOL_LABELS[m.tool] || m.tool || "?") + '</span>' +
        '<span>' + esc(shortCwd(m.cwd)) + '</span>' +
        '<span title="' + escAttr(String(m.message || "")) + '">' +
          esc(msg) + (String(m.message || "").length > 36 ? "…" : "") + '</span>' +
      '</div>' +
    '</div>';
  return div;
}


function renderList() {
  // 查询签名（类型|时间|搜索词）变了 → 收回无限滚动的预铺页。
  // 放在最顶（早于全文搜索的早返回）：两种列表视图共用一套预铺状态，
  // 集中在这判断，不用在每个 filter/搜索回调里各补一行 reset。
  const sig = [state.typeFilter, state.timeFilter, state.viewFilter || "active", ($("#search").value || "")].join("\u0001");
  if (sig !== state._listSig) { state._listSig = sig; state.prefPages = 1; }
  // 手机档「筛选」按钮上的条件摘要跟着列表一起更新：
  // 类型 / 时间 / 搜索词都只影响列表，挂在这里一次覆盖三条路径，
  // 不用在每个 setTypeFilter / bindTimeChips / 搜索回调里各补一行（漏一个就不同步）。
  if (typeof updateFilterBtn === "function") updateFilterBtn();
  // 全文搜索模式：列表位置交给搜索结果渲染。
  // 这里必须早返回 —— 否则下面会把搜索结果整片换成普通会话列表，
  // 用户搜完看到的还是全量列表，等于搜索没生效。
  if (state.searchMode === "full" && ($("#search").value || "").trim()) {
    renderSearchResults();
    return;
  }

  // 数据还没到（首屏 /api/sessions 在途）：渲染骨架屏。
  // 直接走下面的分支会命中「无匹配会话」—— 用户打开 App 先看到一片
  // 「没有会话」的错觉，等数据到了又整屏跳没，体验很怪。
  if (!state.listLoaded) { renderSkeleton(); return; }

  const set = filteredSessions();
  const totalPages = Math.max(1, Math.ceil(set.length / LIST_PAGE_SIZE));
  if (state.listPage >= totalPages) state.listPage = totalPages - 1;
  if (state.listPage < 0) state.listPage = 0;

  // 手机档：底部翻页条换成「上滑加载更多」——渲染当前页 + 预铺的后续页，
  // 滚到底再追加一页（见 bindListInfinite / appendNextPage）。
  // 桌面档保持逐页翻不动：滚轮在窄侧栏里翻页不如按钮直观。
  const infinite = isPhone();
  const endPage = infinite
    ? Math.min(totalPages - 1, state.listPage + state.prefPages - 1)
    : state.listPage;
  const pageItems = set.slice(state.listPage * LIST_PAGE_SIZE,
    (endPage + 1) * LIST_PAGE_SIZE);
  const list = $("#list");
  list.innerHTML = "";

  // 「创建中」占位：本设备或别处发起、会话还没落盘的回合（state.pendingRuns
  // 由 pollPendingRuns 维护）。挂在最顶——它比任何历史会话都"新"。
  // 不参与筛选/分页：就几条，藏进任何筛选条件后面反而看不见。
  for (const p of state.pendingRuns || []) list.appendChild(pendingItem(p));

  const flat = state.typeFilter !== "all" || ($("#search").value || "").trim();
  if (flat) {
    // 单类型 / 搜索：平铺，带徽标
    for (const s of pageItems) list.appendChild(itemEl(s, true));
  } else {
    // 「全部」视图：页内按工具分组，分页统一由底部全类分页器控制。
    // 组头整行删掉——工具计数在筛选 chip 上已有，重复一行纯占空间；
    // 保留 .ggroup 左侧细引导线做视觉分组，组间用间距分隔即可。
    for (const tool of ALL_TOOLS) {
      const items = pageItems.filter((s) => s.tool === tool);
      if (!items.length) continue;
      const g = document.createElement("div");
      g.className = "ggroup gg-" + tool;
      for (const s of items) g.appendChild(itemEl(s, false));
      list.appendChild(g);
    }
  }

  if (!list.children.length) {
    list.innerHTML = '<div style="padding:20px;color:var(--dim);font-size:12px">无匹配会话</div>';
  }
  if (infinite) renderListFoot(totalPages, set.length);
  else renderListPager(totalPages, set.length);
}

/* 手机档列表底部：还有下一页 → 哨兵 + 转圈（滚到即自动追加）；
   全部加载完 → 一行收尾提示。哨兵进视口由 bindListInfinite 的
   IntersectionObserver 触发 appendNextPage。 */
function renderListFoot(totalPages, total) {
  const list = $("#list");
  const pager = $("#listpager");
  if (pager) pager.innerHTML = "";
  const end = Math.min(totalPages - 1, state.listPage + state.prefPages - 1);
  if (end >= totalPages - 1) {
    if (total > LIST_PAGE_SIZE) {
      const d = document.createElement("div");
      d.className = "listfoot";
      d.textContent = "已全部加载 · 共 " + total + " 个";
      list.appendChild(d);
    }
    return;
  }
  const d = document.createElement("div");
  d.className = "listfoot";
  d.id = "listfoot";
  d.innerHTML = '<span class="footspin"></span>上滑加载更多（还有 ' +
    (total - (end + 1) * LIST_PAGE_SIZE) + ' 个）';
  list.appendChild(d);
  observeListFoot();
}

/* 骨架屏：列表未加载时的占位动画（手机 / 桌面通用，≤400px 侧栏也放得下）。
   行结构对齐真实 item（标题条 + meta 条），shimmer 扫过，加载完被 renderList 整体替换。 */
function renderSkeleton() {
  const list = $("#list");
  if (!list) return;
  const row = () =>
    '<div class="skel-row"><span class="skel-badge"></span>' +
    '<div class="skel-lines"><span class="skel l1"></span><span class="skel l2"></span></div></div>';
  list.innerHTML = '<div class="skel-wrap" aria-hidden="true">' + row().repeat(8) + "</div>";
  const pager = $("#listpager");
  if (pager) pager.innerHTML = "";
}

let listFootIO = null;
function observeListFoot() {
  const foot = $("#listfoot");
  if (!foot) return;
  // 环境不支持 IntersectionObserver（老浏览器）→ 退回底部按钮，不至于永远加载不出
  if (!("IntersectionObserver" in window)) {
    foot.classList.add("clickable");
    foot.textContent = "点击加载更多";
    foot.onclick = appendNextPage;
    return;
  }
  if (listFootIO) listFootIO.disconnect();
  listFootIO = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting) { appendNextPage(); break; }
    }
  }, { root: $("#list"), rootMargin: "120px 0px" });
  listFootIO.observe(foot);
}

/* 滚到底：追加下一页。数据都在前端（/api/sessions 全量下发，分页纯客户端切片），
   所以无需再请求，直接多渲染一页 + 滚轮体验保持连续。150ms 节流防 IO 抖动连触；
   被节流跳过的这次不能直接丢——新哨兵若已在视口内，IO 只会触发一次，
   丢弃 = 转圈永远停着，所以排一个延迟重试。 */
let appendTs = 0, appendPending = false;
function appendNextPage() {
  if (!isPhone()) return;
  const now = Date.now();
  if (now - appendTs < 150) {
    if (!appendPending) {
      appendPending = true;
      setTimeout(() => { appendPending = false; appendNextPage(); }, 160);
    }
    return;
  }
  appendTs = now;
  state.prefPages += 1;
  renderList();
}

function renderListPager(totalPages, total) {
  const pager = $("#listpager");
  if (!pager) return;
  if (totalPages <= 1) { pager.innerHTML = ""; return; }
  pager.innerHTML =
    '<button onclick="gotoListPage(-1)"' + (state.listPage <= 0 ? " disabled" : "") + '>←</button>' +
    '<span>第 <span class="cur">' + (state.listPage + 1) + '</span> / ' + totalPages +
      ' 页 · 共 ' + total + ' 个</span>' +
    '<button onclick="gotoListPage(1)"' +
      (state.listPage >= totalPages - 1 ? " disabled" : "") + '>→</button>';
}

function gotoListPage(delta) {
  state.listPage += delta;
  if (state.listPage < 0) state.listPage = 0;
  renderList();
  const list = $("#list");
  if (list) list.scrollTop = 0;
}

function setTypeFilter(tool) {
  // 兜底：dataset.t 缺失时不要写进 state —— undefined 会让后面所有筛选都匹配不上，
  // 页面表现为「列表整片变空」，很难和别的 bug 区分。
  if (!tool) return;
  state.typeFilter = tool;
  state.listPage = 0;
  state.prefPages = 1;   // 条件变了 → 已预铺的后续页不再属于新集合，收回
  document.querySelectorAll(".tchip[data-t]").forEach((x) => x.classList.remove("on"));
  const chip = document.querySelector('.tchip[data-t="' + tool + '"]');
  if (chip) chip.classList.add("on");
  // 全文模式下类型是后端过滤条件，切 chip 要重搜
  if (state.searchMode === "full" && ($("#search").value || "").trim()) runFullSearch();
  else renderList();
}

async function loadSessions(fresh) {
  // 首屏在数据到达前先铺骨架屏：#list 初始是空的，不加这行用户点开 App 会先
  // 看到一片空白（旧数据没来时连「无匹配」都没有），几秒后才突然蹦出列表。
  if (!state.listLoaded) renderSkeleton();
  let failed = null;
  try {
    // 默认不吃 force：后端是 SWR 缓存（过期先回旧数据+后台刷新），首屏秒出；
    // 手动刷新按钮传 fresh=true 强制全量重扫，保证「刷新」真的扫一遍磁盘。
    const r = await fetch("/api/sessions" + (fresh ? "?force=1" : ""));
    state.sessions = await r.json();
  } catch (e) {
    failed = e;
  } finally {
    // 无论成败都要退出骨架屏：失败时画面停在闪烁占位行上，用户以为还在加载
    state.listLoaded = true;
    state.listPage = 0;
    state.prefPages = 1;   // 换数据集 → 无限滚动从第一页重新铺
    renderList();
    updateStats();
    // 定时唤醒回执：列表里带着刚唤醒的条目 → toast 一次并清标记
    if (typeof notifyWoken === "function") notifyWoken(state.sessions).catch(() => {});
  }
  if (failed) throw failed;   // 交给调用方 toast
}

// 刷新按钮：列表 + 当前打开的会话正文一起重取
async function refreshAll(btn) {
  if (btn) { btn.classList.add("spin"); btn.disabled = true; }
  const prev = state.active;
  try {
    await loadSessions(true);
    if (prev) {
      // 会话可能已被外部删除
      const still = state.sessions.find((s) => s.file === prev.file);
      if (still) await openSession(still);
      else {
        state.active = null; state.msgs = null;
        $("#main").innerHTML = '<div id="empty"><div class="empty-emoji">🗂️</div>' +
          "该会话已不存在（可能被外部删除）</div>";
        renderList();
      }
    }
    toast("已刷新 · " + state.sessions.length + " 个会话");
  } catch (e) {
    toast("刷新失败: " + e);
  } finally {
    if (btn) { btn.classList.remove("spin"); btn.disabled = false; }
  }
}

function updateStats() {
  // 计数直接填进工具 chip 的 <b>（2026-12-05 产品优化：原独立统计网格已删，
  // 「每工具多少个」和「按工具筛选」是同一件事，合并后省两行头部）。
  // 「全部」chip 显示总数；某工具为 0 → chip 置灰（.zero）但仍可点（点了
  // 就是空列表 + 「无匹配会话」，比禁用更好解释，也不会让人怀疑筛选坏了）。
  const c = Object.fromEntries(ALL_TOOLS.map((t) => [t, 0]));
  for (const s of state.sessions) c[s.tool] = (c[s.tool] || 0) + 1;
  const all = document.querySelector('#typebar .tchip[data-t="all"] b');
  if (all) all.textContent = state.sessions.length;
  for (const t of ALL_TOOLS) {
    const chip = document.querySelector('#typebar .tchip[data-t="' + t + '"]');
    if (!chip) continue;
    const b = chip.querySelector("b");
    if (b) b.textContent = c[t] || 0;
    chip.classList.toggle("zero", !(c[t] > 0));
  }
  // 归档 chip 计数：有归档条目才显示数字，0 时留空（chip 仍可点，点了是空列表）
  const archN = state.sessions.filter((s) => s.archived).length;
  const archB = document.querySelector('#typebar .tchip[data-v="archived"] b');
  if (archB) archB.textContent = archN || "";
}

function bindSearch() {
  bindSearchMode();
  bindTimeChips();
  bindViewChips();
  bindSessPeek();
}

/* 视图 chip（活跃/置顶/归档）：与时间 chip 同机制，data-v 独立命名空间，
   避免被 bindTimeChips 的 [data-d] 选择器误绑。 */
function bindViewChips() {
  document.querySelectorAll(".tchip[data-v]").forEach((ch) => {
    ch.onclick = () => {
      state.viewFilter = ch.dataset.v;
      document.querySelectorAll(".tchip[data-v]").forEach((x) => x.classList.remove("on"));
      ch.classList.add("on");
      state.listPage = 0;
      renderList();
    };
  });
}

/* ---------- hover 会话预览卡（借鉴 Antumi task-row hover peek） ----------
 * 列表行标题/路径都被省略号截断，原生 title 要等 ~1s 且样式不可控。
 * 悬停 380ms 在行右侧弹卡：标题全文、时间/体积、cwd 全文、续接命令（可复制）。
 * 挂 body + position:fixed：#list 有 overflow-y，挂在里面会被裁。 */
const SP = { timer: 0, el: null, shownFor: null };

function spEl() {
  if (SP.el && document.body.contains(SP.el)) return SP.el;
  const box = document.createElement("div");
  box.className = "sesspeek";
  box.addEventListener("mouseleave", hideSessPeek);
  box.addEventListener("click", (e) => {
    const cp = e.target.closest("[data-copy]");
    if (!cp || !SP.shownFor) return;
    const s = SP.shownFor;
    if (cp.dataset.copy === "cmd") copyText(s.resumeCmd, "已复制续接命令");
    if (cp.dataset.copy === "cwd") copyText(s.cwd, "已复制工作目录");
  });
  document.body.appendChild(box);
  SP.el = box;
  return box;
}

function showSessPeek(itemDiv) {
  const s = itemDiv._s;
  if (!s || state.selectMode) return;
  const rect = itemDiv.getBoundingClientRect();
  if (!rect.height) return;
  const box = spEl();
  SP.shownFor = s;
  box.innerHTML =
    '<div class="spt">' + esc(s.title) + "</div>" +
    '<div class="spmeta"><span class="badge b-' + esc(s.tool) + '">' +
      esc(TOOL_LABELS[s.tool] || s.tool) + "</span>" +
      "<span>" + fmtTime(s.mtime) + "</span><span>" + fmtSize(s.size) + "</span></div>" +
    (s.cwd ? '<div class="sprow"><span class="spk">目录</span><code>' + esc(s.cwd) +
      '</code><button data-copy="cwd" title="复制路径">⧉</button></div>' : "") +
    (s.resumeCmd ? '<div class="sprow"><span class="spk">续接</span><code>' + esc(s.resumeCmd) +
      '</code><button data-copy="cmd" title="复制命令">⧉</button></div>' : "");
  box.classList.add("show");
  // 定位：贴着列表右缘；贴近底边时向上翻，防止卡片溢出视口
  const lr = $("#list").getBoundingClientRect();
  box.style.left = lr.right + 10 + "px";
  const h = box.offsetHeight || 150;
  let top = rect.top;
  if (top + h > window.innerHeight - 12) top = Math.max(12, window.innerHeight - h - 12);
  box.style.top = top + "px";
}

function hideSessPeek() {
  clearTimeout(SP.timer);
  SP.shownFor = null;
  if (SP.el) SP.el.classList.remove("show");
}

function bindSessPeek() {
  const list = $("#list");
  if (!list) return;
  list.addEventListener("mouseover", (e) => {
    const it = e.target.closest(".item");
    if (!it || !it._s) return;
    clearTimeout(SP.timer);
    // 已弹卡时移到别的行：快速切换；冷启动悬停：380ms 防路过误弹
    const delay = SP.el && SP.el.classList.contains("show") ? 80 : 380;
    SP.timer = setTimeout(() => showSessPeek(it), delay);
  });
  list.addEventListener("mouseout", (e) => {
    const to = e.relatedTarget;
    if (to && to.closest && (to.closest(".sesspeek") || to.closest(".item"))) return;
    hideSessPeek();
  });
  list.addEventListener("scroll", () => { if (SP.shownFor) hideSessPeek(); });
}

// 时间筛选 chip（与工具 chip 合并进 #typebar 后，用 [data-d] 区分两组）
function bindTimeChips() {
  document.querySelectorAll(".tchip[data-d]").forEach((ch) => {
    ch.onclick = () => {
      state.timeFilter = Number(ch.dataset.d) || 0;
      document.querySelectorAll(".tchip[data-d]").forEach((x) => x.classList.remove("on"));
      ch.classList.add("on");
      state.listPage = 0;
      // 全文模式下时间条件由后端过滤，必须重搜一次
      if (state.searchMode === "full" && ($("#search").value || "").trim()) runFullSearch();
      else renderList();
    };
  });
}

function bindTypeChips() {
  // 🔴 必须带 [data-t]：页面上有两组 .tchip（工具筛选 #typebar + 时间筛选 #timebar），
  // 用裸 `.tchip` 会把时间 chip 一起绑上，点击时 dataset.t 是 undefined，
  // state.typeFilter 被写成 undefined → filteredSessions 一个都不匹配，
  // 列表整片变空（连「回标题模式」都救不回来）。这个 bug 表现是「列表突然全空」，
  // 但根因在这里，不在筛选逻辑。
  document.querySelectorAll(".tchip[data-t]").forEach((ch) => {
    ch.onclick = () => setTypeFilter(ch.dataset.t);
  });
}
