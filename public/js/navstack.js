/* 手机档导航栈 —— 把「边缘滑动 / 返回键」从退出网站变成逐级返回
 * ----------------------------------------------------------------------------
 * 问题：全站此前零 History API，文档只有一条历史记录。手机浏览器边缘滑动 =
 * 浏览器后退 = 没有可退的同文档条目 = 直接离开站点。
 *
 * 方案（单哨兵）：只要还有任何覆盖层开着，历史栈里就恰好有一条「哨兵」条目
 * （pushState 不带 URL，地址栏完全不变）。后退先消费哨兵：
 *   popstate → 关掉最顶层一层 → 还有层则重新压哨兵；层全关了则哨兵留空，
 *   下一次后退才真正离开页面。程序化关闭（点✕/遮罩/Esc）不回收哨兵——
 *   哨兵留着无害：再开层直接复用，最后一次后退时由 popstate 的补跳逻辑
 *   兑现「逐级退出后，末次后退离开」的预期。
 * 为什么不用「每层一条 + 关闭时 history.back() 回收」：back() 是异步的，
 *   用户关层后立刻重开会与新条目竞态，误关刚打开的层。单哨兵没有这个问题。
 *
 * 层级顺序（先关最靠内的）：目录选择器 → 各类弹窗 → 悬浮预览/命令面板 →
 *   ☰/⋯ 菜单 → 全屏视图(网关/工具/群聊) → 会话详情(m-view)。
 *
 * 桌面端：布局零影响；浏览器后退从「整页跳走」变为「先关弹窗/视图」，
 *   这是 Web App 的标准预期行为。
 */
"use strict";

const NAV = { guard: false };

function navDepth() {
  const el = (id) => document.getElementById(id);
  const shown = (id) => { const e = el(id); return !!(e && e.classList.contains("show")); };
  const root = document.documentElement;
  let d = 0;
  if (shown("dirmodal")) d++;
  if (shown("modal")) d++;
  if (shown("delmodal")) d++;
  if (shown("roommodal")) d++;
  if (shown("handoffmodal")) d++;
  if (shown("openedmodal")) d++;
  if (shown("peek")) d++;
  if (typeof PAL !== "undefined" && PAL.open) d++;
  const mm = el("mmwrap"); if (mm && mm.classList.contains("open")) d++;
  const bw = el("bmwrap"); if (bw && bw.classList.contains("open")) d++;
  if (root.classList.contains("gw-open")) d++;
  if (root.classList.contains("tools-open")) d++;
  if (root.classList.contains("room-open")) d++;
  if (root.classList.contains("cmd-open")) d++;
  if (root.classList.contains("m-view")) d++;
  return d;
}

// 关闭栈顶一层；有关掉返回 true。目录选择器嵌在 #modal 之上，必须先关。
function navCloseTop() {
  const el = (id) => document.getElementById(id);
  const shown = (id) => { const e = el(id); return !!(e && e.classList.contains("show")); };
  const root = document.documentElement;
  if (shown("dirmodal")) { closeDirPicker(); return true; }
  if (shown("modal")) { closeNew(); return true; }
  if (shown("delmodal")) { closeDeleteModal(); return true; }
  if (shown("roommodal")) { closeRoomModal(); return true; }
  if (shown("handoffmodal")) { closeHandoff(); return true; }
  if (shown("openedmodal")) { closeOpened(); return true; }
  if (shown("peek")) { closePeek(); return true; }
  if (typeof PAL !== "undefined" && PAL.open) { closePalette(); return true; }
  const mm = el("mmwrap"); if (mm && mm.classList.contains("open")) { closeMainMenu(); return true; }
  const bw = el("bmwrap"); if (bw && bw.classList.contains("open")) { closeBarMenu(); return true; }
  if (root.classList.contains("gw-open")) { gwClose(); return true; }
  if (root.classList.contains("tools-open")) { toolsClose(); return true; }
  if (root.classList.contains("room-open")) { rmClose(); return true; }
  if (root.classList.contains("cmd-open")) { cmdClose(); return true; }
  if (root.classList.contains("m-view")) { applyMobileView(false); return true; }
  return false;
}

// 对账：有层没哨兵 → 补一条。哨兵从不主动删（见顶部注释）。
function navSync() {
  if (!NAV.guard && navDepth() > 0) {
    NAV.guard = true;
    NAV.bridged = false;
    history.pushState({ ns: 1 }, "");
  }
}

window.addEventListener("popstate", () => {
  NAV.guard = false;               // 哨兵（若在）已被这次后退消费
  const closed = navCloseTop();    // 关掉栈顶一层
  if (navDepth() > 0) {            // 还有层 → 重压哨兵，继续拦住下一次后退
    NAV.guard = true;
    history.pushState({ ns: 1 }, "");
    NAV.bridged = false;
  } else if (!closed && !NAV.bridged) {
    // 这次后退在应用内没关掉任何东西（层早被 ✕ 关完 / reload 残留哨兵）→
    // 兑现用户的真实「离开」意图，直接后退到上一页，避免空转一次。
    // bridged 防环：桥接的 back() 万一又落回本页，第二次不再补跳。
    NAV.bridged = true;
    history.back();
  }
});

// 打开类入口同步补哨兵（关层无需动作，见 navSync）。async 函数的状态变更
// 都在首个 await 之前完成，同步返回后即对账是安全的。
["openSession", "openNew", "openDeleteModal", "openDirPicker", "openRoomModal",
 "openPeek", "openPalette", "openHandoff", "openOpened", "gwOpen", "toolsOpen", "rmOpen", "cmdOpen",
 "mainMenu", "barMenu"].forEach((name) => {
  const orig = window[name];
  if (typeof orig !== "function") return; // 脚本加载顺序兜底
  window[name] = function () {
    const r = orig.apply(this, arguments);
    navSync();
    return r;
  };
});

// 兜底：不经上述函数、直接改 class 的路径（showSessPeek 等）由 MutationObserver
// 对账。rAF 去抖，流式渲染期间的海量变更只触发一次空转。
let navSyncPending = false;
new MutationObserver(() => {
  if (navSyncPending) return;
  navSyncPending = true;
  requestAnimationFrame(() => { navSyncPending = false; navSync(); });
}).observe(document.documentElement, {
  subtree: true, attributes: true, attributeFilter: ["class"],
});
