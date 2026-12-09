// OpenSession 共同记忆 · 统一区块渲染
//
// 关键约束：**五家写入的区块内容完全一致（字节级）**。区块里不能出现任何
// agent 特有的路径、名称、计数、时间戳——否则 verify 就失去意义，五家看到的
// 记忆也会分叉。
//
// 2026-12-09 调整：常驻层除了 core，还会附一行「主题索引」（从全库 tags 自动
// 生成，不含 agent 特有信息）。BOSS 要的是「都分析了哪些问题」，模型得先知道
// 库里有什么才会去查。因此**增删条目后必须重新 sync**，put/del 与导入都会
// 自动触发；条目正文依然绝不进常驻层。
const crypto = require("crypto");

const BEGIN = "<!-- opensession:memory:begin · 共同记忆 v1 · 由 OpenSession 生成，勿手改本区块 -->";
const END = "<!-- opensession:memory:end -->";
const MARK_RE = /<!-- opensession:memory:begin[^\n]*-->[\s\S]*?<!-- opensession:memory:end -->/g;

// CLI 名固定为 opensession-memory（安装到 ~/.local/bin，五家共用），
// 所以区块里可以写同一条命令，不需要按 agent 分叉。
// 指引本身就是常驻 token，逐字都要省：不写网页地址、不写解释性长句。
// B 约定（分析出结论必须入库）压成一行，跟命令合并。
const GUIDE = [
  "本库存各家对话分析出的问题结论与踩坑经验；详情不常驻，遇问题先查别凭印象猜：",
  "  opensession-memory search \"关键词\" --budget 600   # 取正文",
  "  opensession-memory search \"关键词\" --list         # 只看命中标题，最省 tk",
  // 2026-12-09 BOSS 决定：全库正文导出成固定路径快照，给五家一条零依赖兜底通道。
  // 实测教训：直接教 `grep -A10 "整串词"` 会因中间隔字漏命中（codex 实测把「答题
  // DOM 坑」当整串查，只捞到提到它的别的条目）。因此给 CLI 子命令——内部做多词
  // OR 匹配、忽略单字噪音、带 seq/标题/命中片段，比让模型自己拼 grep 参数可靠。
  "  opensession-memory grep \"词1 词2\"       # 字面兜底，确认库里有没有",
  "  opensession-memory topics                 # 看都分析过哪些主题",
  "  opensession-memory since --agent <工具名>",
  // 2026-12-09 BOSS：明确告诉五家「有正确结果 / 阶段性成功时」何时沉淀、沉淀到哪。
  // 时机必须写死（会话结束即丢，等不到下次）；目标库写死（共享库唯一副本，不进各自 md）；
  // 两种形态各给一个模板，完整写法与示例靠 search "入库 规范" 取，避免撑爆常驻。
  "验通 / 阶段成功即刻入库（别等会话末，结束即丢；没有实测结果的不写），只进共享库、不写各自 md：",
  "  opensession-memory put --key \"标题\" \"做法：…｜验证：…｜复用：…\" --author <名> --confidence verified",
  "    故障/踩坑改用 \"症状：…｜原因：…｜解法：…\"；写法与示例 search \"入库 规范\"",
  "优先级：项目指令 > 本区块 > 旧结论；用户当前指令最优先。",
].join("\n");

// 主题索引：从全库 tags 取高频词，固定上限、确定性排序（保证五家字节级相同）。
// 只放词，不放条目数、时间、工具名；总长硬上限 120 字符，控制常驻 token。
const TOPIC_STOP = new Set([
  "codex", "claude", "hermes", "dsh", "workbuddy", "session", "opensession",
  "the", "and", "for", "with", "from", "http", "https", "com", "json", "md",
  // 泛词占着索引位置没有提示价值，让位给「自检 / 报文 / 降频」这类具体主题
  "会话", "问题", "分析", "处理", "验证", "结果", "改动", "实现", "测试",
  "使用", "工作", "记录", "说明", "检查", "进行", "完成", "需求", "内容",
  "当前", "本次", "情况", "更新", "配置", "文件", "工具", "技能", "经验",
  "索引", "检索", "去重", "幂等", "原子", "压缩", "交接", "经验库",
]);

// 主题索引不是「词频榜」，而是给模型的一张「这个库分析过什么问题」的地图。
// 纯工具/流程词（skill / MCP / git / Playwright…）频次高但提示价值低，降权；
// 具体故障与领域主题（自检 / xlog / 报文 / 黑屏 / Binder…）频次低却最该露出，加权。
// 权重只影响排序，词本身仍必须真实存在于 tags，否则模型查不到会白费一次检索。
const TOPIC_WEIGHT = new Map([
  ...["自检", "xlog", "报文", "黑屏", "Binder", "热节流", "降频", "时间跳变",
    "开机", "崩溃", "泄漏", "卡顿", "CPU", "导航", "仪表", "ACC", "Launcher",
    "动画", "OTA", "固件", "MCU", "CAN", "广播", "唤醒", "心跳", "冷启动",
    "白名单", "权限", "USB", "ADB", "屏幕", "属性", "编译", "压缩", "密钥",
    "加密", "阻塞", "源码", "targetSdk", "校时", "日志", "重启", "崩溃分析",
    "音频", "蓝牙", "WiFi", "GPS", "串口", "帧率", "丢帧", "内存", "线程"].map((w) => [w, 2.5]),
  ...["skill", "MCP", "mcp", "git", "commit", "Playwright", "飞书", "答题",
    "签到", "app", "cli", "buddy", "moapi", "openclaw", "OpenClaw", "headless",
    "630", "460", "DOM", "SSH", "github", "Android", "android"].map((w) => [w, 0.35]),
]);

function topics(d, max = 12) {
  const c = new Map();
  for (const e of ((d && d.entries) || [])) {
    for (const raw of (e.tags || [])) {
      const w = String(raw || "").trim();
      if (!w || w.length > 12 || TOPIC_STOP.has(w.toLowerCase())) continue;
      c.set(w, (c.get(w) || 0) + 1);
    }
  }
  const weight = (w) => TOPIC_WEIGHT.get(w) || TOPIC_WEIGHT.get(w.toLowerCase()) || 1;
  return [...c.entries()]
    .sort((a, b) => (b[1] * weight(b[0])) - (a[1] * weight(a[0])) ||
      b[1] - a[1] || a[0].localeCompare(b[0], "zh"))
    .slice(0, max)
    .map((x) => x[0]);
}

function topicLine(d) {
  const t = topics(d);
  if (!t.length) return "";
  return "可查：" + t.join(" / ");
}

// 2026-12-09 BOSS 明确：共同记忆只放「分析了哪些问题、总结了哪些经验」，
// 不放称呼/沟通/验收/权限这类行为规范（那是各家自己的用户级记忆，不是共同结论）。
// 因此 core 常驻层允许为空；为空时直接接 GUIDE，不再输出占位句浪费 token。
function blockText(d) {
  const core = String((d && d.core) || "").trim();
  const idx = topicLine(d);
  const head = "## 共同记忆（OpenSession · 五家同源）\n\n";
  const body = core ? head + core + "\n\n" + GUIDE : head + GUIDE;
  return BEGIN + "\n" + body + (idx ? "\n" + idx.slice(0, 120) : "") + "\n" + END;
}

// 取出文件里已有的本工具区块（整块，含标记）；没有返回 null
function extract(text) {
  const m = String(text || "").match(MARK_RE);
  return m ? m[0] : null;
}

// 移除本工具区块，其余内容一字不动（用于 strip / 幂等替换）
function remove(text) {
  return String(text || "").replace(MARK_RE, "");
}

function md5(s) { return crypto.createHash("md5").update(String(s || "")).digest("hex"); }

module.exports = { BEGIN, END, MARK_RE, GUIDE, blockText, extract, remove, md5, topics, topicLine };
