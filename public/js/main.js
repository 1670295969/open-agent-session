/* 入口：装配各模块并启动 */
"use strict";

// ---- 左侧列表折叠 ----
// 折叠状态挂在 <html> 上（不是 body、也不是 #side）：
// #side 折叠后会被推出视口，但 #main 的内容是反复整体重绘的，
// 状态类只能放在比它们都高的节点上，重绘才不会把状态冲掉。
const SIDE_KEY = "opensession.sideCollapsed";
// 工具调用的显示偏好：默认隐藏（1），用户点开过「⚙ 命令」就记住显示（0）
const TOOL_KEY = "opensession.toolOff";
const FOLD_KEY = "opensession.foldTurns";

function applySideCollapsed(on, save) {
  state.sideCollapsed = !!on;
  document.documentElement.classList.toggle("side-collapsed", !!on);
  if (save) {
    try { localStorage.setItem(SIDE_KEY, on ? "1" : "0"); } catch {}
  }
}

function toggleSide() {
  applySideCollapsed(!state.sideCollapsed, true);
}

// ---- 顶栏「☰」主菜单 ----
// 原来 ↻🔀🧰« 四个图标按钮挤在左上角，收成一个菜单。
// 行为与原按钮一一对应；「隐藏/显示侧栏」文案随状态变。
function mainMenu(e) {
  if (e) { e.preventDefault(); e.stopPropagation(); }
  const wrap = document.getElementById("mmwrap");
  if (!wrap) return;
  const open = !wrap.classList.contains("open");
  wrap.classList.toggle("open", open);
  const btn = document.getElementById("mmbtn");
  if (btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    // 文案随状态变；保留 .mm-hint 副文案结构（textContent 会抹掉 span）
    const side = document.querySelector("#mainmenu button[data-side]");
    if (side) side.innerHTML = (state.sideCollapsed
      ? "» 显示左侧列表" : "« 隐藏左侧列表")
      + '<span class="mm-hint">Ctrl+B</span>';
  }
}

function closeMainMenu() {
  const wrap = document.getElementById("mmwrap");
  if (wrap) wrap.classList.remove("open");
  const btn = document.getElementById("mmbtn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function mainMenuAct(act) {
  closeMainMenu();
  if (act === "refresh") return refreshAll(document.getElementById("mmbtn"));
  if (act === "rooms") return rmOpen();
  if (act === "cockpit") return cmdOpen();
  if (act === "gateway") return gwOpen();
  if (act === "opened") return openOpened();
  if (act === "todos") return toolsOpen("todos");
  if (act === "usage") return toolsOpen("usage");
  if (act === "worktree") return toolsOpen("worktree");
  if (act === "providers") return toolsOpen("providers");
  // 共同记忆是独立页（自带滚动布局，不能塞进 app.css 的 100vh flex 容器）
  if (act === "memory") { window.open("/memory.html", "_blank", "noopener"); return; }
  if (act === "side") return toggleSide();
}

document.addEventListener("click", (e) => {
  if (!e.target.closest("#mmwrap")) closeMainMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeMainMenu();
});

// ---- 手机档：列表 / 正文 两屏切换 ----
// 桌面上 #side 和 #main 并排；手机屏放不下两个，改成 #main 覆盖整屏滑入。
// 状态挂在 <html>.m-view：和 side-collapsed 同样的理由，正文会整体重绘，
// 状态类必须放在比它高的节点上。
// 只切 class，具体表现交给 CSS 的 @media (max-width:640px)，桌面端完全不受影响。
function isPhone() {
  return window.matchMedia("(max-width: 640px)").matches;
}

function applyMobileView(on) {
  document.documentElement.classList.toggle("m-view", !!on);
}

// 手机档返回列表；桌面档等价于「收起侧栏」，没有意义，直接忽略
function backToList() {
  if (!isPhone()) return;
  applyMobileView(false);
}

// ---- 手机档：筛选区折叠 ----
// 手机上「统计 + 工具 chip + 时间 chip」是三层，合计近 200px，列表被挤到只剩两三条。
// 折叠后只留一行按钮，按钮里带当前条件摘要，收起也知道列表为什么少。
// 状态挂 <html>.f-open（和 m-view 同理：正文/列表反复重绘，状态类必须放更高层）。
// 桌面档 #fbtn 恒为 display:none，且所有隐藏规则都在 640px 的媒体查询里，
// 所以桌面端加了这套东西以后布局零变化。
function toggleFilters() {
  state.filtersOpen = !state.filtersOpen;
  document.documentElement.classList.toggle("f-open", state.filtersOpen);
  const btn = $("#fbtn");
  if (btn) btn.setAttribute("aria-expanded", state.filtersOpen ? "true" : "false");
}

// 把当前筛选条件写进按钮摘要。收起状态靠它传达信息，展开时是个快捷回显。
function updateFilterBtn() {
  const btn = $("#fbtn");
  if (!btn) return;
  const parts = [];
  const tool = state.typeFilter && state.typeFilter !== "all"
    ? (TOOL_LABELS[state.typeFilter] || state.typeFilter) : "";
  if (tool) parts.push(tool);
  if (state.timeFilter) parts.push(state.timeFilter === 1 ? "今天" : state.timeFilter + "天");
  if (state.viewFilter && state.viewFilter !== "active") {
    parts.push(state.viewFilter === "pinned" ? "📌置顶" : "🌙归档");
  }
  const q = ($("#search") && $("#search").value || "").trim();
  if (q) parts.push("“" + (q.length > 8 ? q.slice(0, 8) + "…" : q) + "”");
  const sum = $("#fbtsum");
  if (sum) sum.textContent = parts.length ? parts.join(" · ") : "全部";
  // 摘要非默认（有筛选/有搜索）→ 按钮描边高亮，提示「列表被筛过」
  btn.classList.toggle("on", parts.length > 0);
}

// ---- 顶栏控件布局（2026-12-05 产品优化后）----
// ☑多选 常驻标题行 .headbtns，⚙筛选 常驻 #searchrow（桌面档由 CSS
// display:none 隐藏）。两者都写死在 index.html 里，跨断点纯靠 CSS 切换，
// 不再需要 JS 挪 DOM——原来的 relocateHeaderControls 连同 #statsrow 一起删了。

function initMobile() {
  // 手机上先看列表（不记忆偏好：每次进来都是列表更符合预期）
  applyMobileView(false);
  // 筛选区默认收起：手机上它占的高度比列表还多，谁要找筛选会主动点。
  // 桌面档这段状态无害（CSS 忽略），但不影响用户，也不写 localStorage。
  state.filtersOpen = false;
  document.documentElement.classList.remove("f-open");
  // 跨档位缩放时的两种方向都要处理，只做一边会留下视觉 bug：
  //   ① 手机 → 桌面：必须清掉 m-view，否则 #main 的 translateX(0) 残留，
  //      但桌面档 CSS 不覆盖 position:fixed，正文会盖在列表上。
  //   ② 桌面 → 手机：CSS 立刻把 #main 推到屏外，若 m-view 还是 false，
  //      用户看到的是「点了会话正文不见了」（实测 mainLeft=390）。
  //      这里回落到列表态，让用户重新点一次，行为可预期。
  //   ③ 手机档内部换设备（390→414）：保持当前状态不动，别把用户正在读的正文弹掉。
  const mq = window.matchMedia("(max-width: 640px)");
  let wasPhone = mq.matches;
  const onChange = (e) => {
    if (!mq.matches) {
      applyMobileView(false);          // 变宽：一定是并排布局
    } else if (!wasPhone) {
      applyMobileView(false);          // 刚变窄：回到列表，避免正文凭空消失
    }
    // 断点切换会改变列表底部形态（手机=上滑加载更多哨兵 / 桌面=翻页条）。
    // 若只在 boot 时按当时视口渲染，桌面窗口缩到手机宽会残留翻页条、
    // 手机放大到桌面宽拿不到哨兵。这里跨断点时重渲染一次列表纠正。
    if (wasPhone !== mq.matches && typeof renderList === "function") renderList();
    wasPhone = mq.matches;
  };
  if (mq.addEventListener) mq.addEventListener("change", onChange);
  else if (mq.addListener) mq.addListener(onChange); // Safari < 14
  // Esc 也能退出正文（有键盘的平板 / 外接键盘时）
  document.addEventListener("keydown", (e) => {
    // 网关视图开着时优先关网关：否则两套 Esc 会互相打架 ——
    // 手机档下 Esc 会先退回列表，但用户此时看着的是网关，视觉上是「按了没反应」
    if (e.key === "Escape" && document.documentElement.classList.contains("gw-open")) {
      gwClose();
      return;
    }
    if (e.key === "Escape" && isPhone() && document.documentElement.classList.contains("m-view")) {
      applyMobileView(false);
    }
  });
}

function initSide() {
  let saved = null;
  try { saved = localStorage.getItem(SIDE_KEY); } catch {}
  applySideCollapsed(saved === "1", false);
  // Ctrl+B 切换（与多数编辑器/浏览器的侧栏习惯一致）
  // Ctrl+K 聚焦搜索框（浏览器的 Ctrl+K 是「搜索地址栏」，这里覆盖掉更顺手）
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey &&
        (e.key === "b" || e.key === "B")) {
      // 焦点在输入框/文本域里时不劫持，避免影响正常输入
      const t = e.target;
      const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
      if (typing) return;
      e.preventDefault();
      toggleSide();
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey &&
        (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      // 命令面板（借鉴 Orca Jump Anywhere）——原来是聚焦侧栏搜索框，
      // 但折叠/分页时聚焦搜索并不能直达目标，面板一步跳过去更顺手。
      openPalette();
    }
  });
}

// 支持从 URL 预置筛选（opensession-open --tool=xx / --q=xx 时用）
//   ?tool=claude&q=关键字
function applyUrlPrefs() {
  let p;
  try { p = new URLSearchParams(location.search); } catch { return; }
  const tool = p.get("tool");
  const q = p.get("q");
  if (tool && ALL_TOOLS.includes(tool)) {
    state.typeFilter = tool;
    document.querySelectorAll(".tchip[data-t]").forEach((x) => x.classList.remove("on"));
    const chip = document.querySelector('.tchip[data-t="' + tool + '"]');
    if (chip) chip.classList.add("on");
  }
  if (q) {
    const el = $("#search");
    if (el) el.value = q;
    // 启动参数可以带 --full=关键词 直接进全文模式（不加则按标题过滤，保持原行为）
    if (p.get("full") === "1") {
      state.searchMode = "full";
      const btn = $("#smode");
      if (btn) { btn.textContent = "全文"; btn.classList.add("on"); }
      const inp = $("#search");
      if (inp) inp.placeholder = "搜索正文 / 思考内容…（回车立即搜）";
      if (q) setTimeout(runFullSearch, 300);
    }
  }
  // 折叠状态也可由启动参数强制指定：--noside
  if (p.get("side") === "0") applySideCollapsed(true, true);
}

// 读运行环境信息（平台名 / 回收站位置）。失败不阻塞主流程——
// 拿不到就退回 Linux 文案，反正删除本身由后端决定，与提示措辞无关。
function loadEnv() {
  return fetch("/api/trash")
    .then((r) => r.json())
    .then((j) => {
      state.platform = {
        name: j.platform || "",
        isWin: !!j.isWin,
        // isMac 必须一起存：漏了它 del.js 里「废纸篓」的分支永远走不到，
        // macOS 用户会看到 Linux 的 ~/.local/share/Trash 文案（后端一直在返回这个字段）
        isMac: !!j.isMac,
        trashDir: j.dir || "",
      };
    })
    .catch(() => {});
}

function initToolPref() {
  try {
    const v = localStorage.getItem(TOOL_KEY);
    // 默认隐藏（toolOff=true）。只有明确存过 "0" 才显示。
    if (v === "0") state.toolOff = false;
    const f = localStorage.getItem(FOLD_KEY);
    if (f === "1") state.foldTurns = true;
    // 文件改动面板是低频开关：只有明确开过（"1"）才记住，默认关
    state.showFiles = localStorage.getItem("opensession.showFiles") === "1";
    // 分屏宽度：只记忆比例；是否分屏本身不跨会话保留（重开页面回单栏）
    const w = parseFloat(localStorage.getItem("opensession.splitW"));
    if (w >= 20 && w <= 70) state.splitW = w;
  } catch {}
}

function boot() {
  initSide();
  initMobile();
  initToolPref();
  applyUrlPrefs();
  loadEnv();
  bindSearch();
  bindTypeChips();
  bindNewModal();
  loadSessions().then(() => {
    // 先恢复草稿/排队（loadDrafts 内部按会话列表清掉已删会话的孤儿键），
    // 再 restoreRun —— 续播重建视图时 bindEmbedInput 要能把草稿填回去。
    try { loadDrafts(); } catch {}
    // 列表就位后再尝试接回后台运行中的回合（刷新/手机恢复场景）：
    // restoreRun 结束后可能要 openSession 新会话，列表必须先有它。
    restoreRun().catch(() => {});
    // 「创建中」侧栏占位轮询（含其它标签页/设备发起的回合）
    startPendWatch();
    // 未关闭会话徽标：首拉 + 60s 轮询（防暴涨统计，见 opened.js）
    startOpenedWatch();
  }).catch((e) => {
    console.error(e);
    toast("加载会话列表失败: " + e);
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
