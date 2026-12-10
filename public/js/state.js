/* 全局状态与通用小工具（最先加载） */
"use strict";

// ---- 全局状态 ----
const state = {
  sessions: [],      // 全部会话
  active: null,      // 当前打开会话
  typeFilter: "all", // all | codex | claude | pi | dsh | hermes
  listPage: 0,       // 列表分页页码（统一全类分页）
  msgs: null,        // 当前会话消息
  loading: false,    // 主 pane 正在拉消息（renderChat 先画骨架再等数据）
  loadErr: "",       // 主 pane 加载错误文案
  embedBusy: false,
  embedOpen: false,
  // 当前页面内回合的服务端 runId（断线重连 / 刷新后接回用，见 embed.js restoreRun）
  curRunId: "",
  creating: false,   // 页面内新建会话是否在进行中（并发创建会互相覆盖界面）
  modelCatalog: null,
  selModel: "",
  selEffort: "",
  // 上次填下拉时用的是哪个工具的清单。换了工具才重置选择，
  // 同一工具重绘（发完消息会重绘）必须保留 —— 否则选好模型一发就回默认。
  selTool: null,
  selectMode: false, // 多选删除模式
  selected: new Set(), // 已勾选的 file 集合
  mdOff: false,      // 正文是否关闭 Markdown 渲染（退回纯文本）
  // 工具调用（⚙ exec_command…）是否隐藏。默认隐藏：一次回答背后常有十几个
  // write_stdin / exec_command，铺在正文里把答案淹了。顶栏「⚙ 命令」可切回显示。
  toolOff: true,
  // 回合折叠（借鉴 Antumi）：开启后每轮助手回答把「最终答案之前的过程」
  // 折成一行「⚙ 过程 N 步」。默认关 —— 关了和原来完全一样。
  foldTurns: false,
  // 文件改动面板（借鉴 Orca Review AI Output）：是否在顶栏下方展开本会话改动文件清单。
  showFiles: false,
  // 分屏对照（借鉴 Orca Split Anything）：右栏独立只读 pane。null = 未分屏。
  // 每个 pane 各自持有 active + msgs，全局 state.active/msgs 始终 = 左（主）pane。
  split: null,
  splitW: null,    // 右栏宽度百分比（拖拽分隔线调整，localStorage 记住）
  sideCollapsed: false, // 左侧列表是否折叠（localStorage 记住偏好）
  // 搜索：title = 只匹配标题/cwd（本地过滤，即时）；full = 服务端全文搜索
  searchMode: "title",
  searchRes: null,   // 全文搜索结果 { q, took, total, results }
  searchBusy: false,
  searchSeq: 0,      // 请求序号，丢弃过期响应（连打关键字时后到的旧结果会盖掉新的）
  timeFilter: 0,     // 0 = 全部，否则为「最近 N 天」
  viewFilter: "active", // 线程视图：active（隐藏归档）| pinned | archived
  filtersOpen: false, // 手机档筛选区是否展开（桌面档 CSS 直接忽略此状态）
  // 运行环境信息（后端 /api/trash 返回）：回收站路径与平台名，
  // 删除提示文案、路径缩短都按它走，避免把 Linux 的 ~/.local/share/Trash
  // 写死在页面里给 Windows 用户看
  platform: { name: "", isWin: false, isMac: false, trashDir: "" },
};

const LIST_PAGE_SIZE = 25;
// 正文不分页，没有消息分页尺寸
// —— 手机档无限滚动（2026-12-05）——
// listLoaded: 首屏 /api/sessions 是否返回过。未返回前列表渲染骨架屏而不是「无匹配会话」。
// prefPages:  手机档一次渲染几页。刚进会话时列表只有骨架，用户还没开始滚，
//             首帧预铺 2 页能减少「边滚边等」的顿挫；往后每滚到底再 +1 页。
state.listLoaded = false;
state.prefPages = 1;
// pendingRuns: 别的标签页/设备刚发起、会话还没落盘的「创建中」回合
// （/api/run/list 轮询所得，见 embed.js pollPendingRuns）。列表顶部挂
// 虚拟占位条目，落盘后自动换成真实会话——不用手动刷新。
state.pendingRuns = [];
// liveCards: 在途回合的「现场」注册表（key = 归属会话 file 或草稿键）。
// 切去看别的会话时 renderChat 会重建 #main，在途气泡节点被摘下来存进这里
// （引用还在，流继续往里写）；回到该会话时原样挂回 —— 修复「切走再回来
// 思考中没了，以为回合停了」。见 embed.js reattachLiveCard。
state.liveCards = new Map();
// drafts: 输入栏里还没发出的半截话，按会话 file 记（2026-12-08）。
// renderChat 整体重建 #main 会把 textarea 连字一起扔掉——切走再回来
// 用户发现写的东西没了，和「思考中消失」一样是状态丢失。见 embed.js。
state.drafts = new Map();
state.queue = state.queue || [];
// turnErrs: 会话最近一次页面内回合的失败原因（key = 会话 file）。
// 2026-12-09 BOSS 实报「客户端报错时页面恢复的对话不反馈错误」——错误气泡
// 挂在 #chat 里，回合收尾的 openSession 重载会把它连节点一起冲掉，切走再回来/
// 刷新后什么痕迹都没有。现在回合带错收尾就登记进这里，renderChat 尾部按
// 当前会话重画常驻横幅；下一轮成功自动清除。存 localStorage 跨刷新保留。
state.turnErrs = new Map();

const $ = (s) => document.querySelector(s);

// ---- 通用格式化 ----
function toast(msg) {
  const t = $("#toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 2000);
}

function esc(s) {
  const d = document.createElement("div");
  d.textContent = s == null ? "" : String(s);
  return d.innerHTML;
}

// 属性值专用转义：esc() 走 textContent，只处理 & < >，**不转义引号**。
// 直接拼进 title="..." / value="..." 时，值里一旦有 " 就会提前闭合属性，
// 后面的内容被吞掉（表现为消息整条不显示）。属性里一律用 escAttr。
//
// ⚠️ 只适用于「属性值是数据」的场合（title / value / data-*）。
//   ❌ 不要用于 onclick="fn('${escAttr(x)}')" 这类**属性值里有 JS 代码**的写法：
//      浏览器先把 HTML 实体解码成 JS 源码再执行，&#39; 解码回来就是单引号，
//      转义完全失效（实测：模型名 x');alert(1);// 直接执行）。
//      HTML 转义与 JS 字符串转义是两套规则，不能互相顶替。
//      正确做法是不拼事件属性：createElement + addEventListener + textContent。
function escAttr(s) {
  return esc(s).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fmtTime(ms) {
  const d = new Date(ms);
  return d.toLocaleDateString("zh-CN") + " " +
    d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

// 相对时间（2026-12-05 产品优化）：列表行原来显示「2026/12/5 19:34」这种
// 绝对时间——先要在心里跟"现在"做减法才知道新旧。改成「刚刚 / 14分钟前 /
// 今天 11:20 / 昨天 18:04 / 3天前 / 12月2日」，扫一眼即得。完整时间放 title，
// 悬停可见，不丢信息。
function fmtRelTime(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const diff = now - ms;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return Math.floor(diff / 60000) + "分钟前";
  // 自然日差：按日历日（抹掉时分秒）比，不按 24h 滚动
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const d0 = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((day0 - d0) / 86400000);
  const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  if (days === 0) return "今天 " + hm;
  if (days === 1) return "昨天 " + hm;
  if (days <= 6) return days + "天前";
  if (d.getFullYear() === now.getFullYear())
    return (d.getMonth() + 1) + "月" + d.getDate() + "日";
  return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
}

function fmtSize(b) {
  return b > 1048576 ? (b / 1048576).toFixed(1) + "MB" : Math.ceil(b / 1024) + "KB";
}

// 命令提示符：zsh/bash 用 `$`，Windows 用 `>`（与各自 shell 一致；zsh 也认 `$`）
function cmdPrompt() {
  return (state.platform && state.platform.isWin) ? ">" : "$";
}

// 工作目录缩写：把家目录压成 ~
//   Linux   /home/xxx
//   macOS   /Users/xxx
//   Windows C:\Users\xxx（只对这类路径做反斜杠归一，避免误改 Linux 上
//           文件名里合法出现的反斜杠）
function shortCwd(c) {
  const s = String(c || "");
  if (/^[A-Za-z]:\\/.test(s) || /^\\\\/.test(s)) {
    return s.replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~").replace(/\\/g, "/");
  }
  return s
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^\/Users\/[^/]+/, "~");
}
