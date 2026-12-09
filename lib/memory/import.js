// OpenSession 共同记忆 · 历史分析结论导入
//
// 共同记忆的主体是「各家对话里分析出了什么问题、总结了什么经验」，不是行为规矩。
// 本模块把两份历史沉淀抽成结构化条目，增量导入 memory.json：
//
//   A. WorkBuddy 工作区日志  <workspace>/.workbuddy/memory/*.md
//      这些日志本身就是每轮对话结束后写下的结论，按 ## 章节聚合，只抽
//      「🔴 坑 / 根因 / 结论 / 实测 / 限制 / 必须 / 不要」等信息行。
//   B. 五家 CLI 的分析类会话
//      用 OpenSession 自己的 scanners + parsers 离线解析（不依赖 HTTP 服务），
//      取助手最后一条实质性结论消息，剥掉证据链接与代码块。
//
// 增量：memory-import.json 记录每个来源文件的 mtime，重跑只处理新增/变更文件，
// 且 put() 自身按 key+text 去重。导入后自动 sync（常驻主题索引会随库变化）。
//
// 只写 OpenSession 自己的库；不读 magpie，不改任何原始会话文件。
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const STATE_FILE = path.join(CONFIG_DIR, "memory-import.json");

// 入库时给可信度：有具体证据（命令/路径/报错/数字/版本）记 reported（有据但未复核），
// 带推测措辞或全无证据记 unverified。verified 只能由人/复核流程显式标，导入永不自动给。
const CONF_HEDGE = /可能|也许|大概|推测|疑似|未核实|待确认|不确定|估计|应该是|似乎/;
const CONF_EVID = /[A-Za-z_\/][\w\.\-\/]{6,}|\b\d+(\.\d+)?\s*(ms|秒|s|%|MB|KB|条|帧|次)\b|ERROR|Exception|exit code|--[a-z-]{3,}|V\d+\.\d/;
function confOfText(t) {
  const s = String(t || "");
  if (CONF_HEDGE.test(s)) return "unverified";
  return CONF_EVID.test(s) ? "reported" : "unverified";
}
const LOG_ROOTS = (process.env.OPENSESSION_LOG_ROOTS || "").split(":").filter(Boolean);
const ROOTS = LOG_ROOTS.length ? LOG_ROOTS : [
  path.join(HOME, "WorkBuddy"),
  "/media/liu/source/WorkBuddy",
];

// 领域词：既是检索标签，也是常驻主题索引的候选词。手工收敛，避免中文 bigram
// 产生「检为」「因是」这类无意义组合。
const DOMAIN_WORDS = [
  "自检", "开机", "重启", "关机", "ACC", "心跳", "灰屏", "黑屏", "闪屏", "动画",
  "壁纸", "Launcher", "报文", "丢帧", "丢包", "转发", "CAN", "MINF", "一供",
  "Binder", "蓝牙", "广播", "崩溃", "ANR", "卡顿", "掉帧", "降频", "温度", "性能",
  "xlog", "证书", "SAN", "属性", "persist", "targetSdk", "编译", "gradle", "jar",
  "Jenkins", "git", "SSH", "网盘", "夸克", "飞书", "签到", "答题", "DOM",
  "Playwright", "MCP", "headless", "无头", "OAuth", "OpenClaw", "Hermes",
  "codex", "claude", "hermes", "dsh", "skill", "AGENTS", "CLAUDE", "回收站",
  "白名单", "权限", "沙箱", "密钥", "加密", "解密", "CRC32", "OTA", "固件",
  "USB", "ADB", "scrcpy", "屏幕", "触摸", "车速", "转速", "仪表", "导航",
  "经验库", "交接", "会话", "索引", "检索", "去重", "幂等", "原子", "压缩",
  // 车机排查同义词 / 具体组件：让「降频」「热节流」这类不同说法都能互相提示
  "热节流", "降频", "CPU", "GPU", "OOM", "泄漏", "阻塞", "IPC", "帧率",
  "HQPropertyService", "SpeedTextView", "SurfaceFlinger", "AMS", "WMS",
  "LT9211", "hqlogd", "logd", "AVSync", "TLS", "MCU", "watchdog", "wdtk",
  "校时", "停机", "热启动", "冷启动", "唤醒", "休眠", "队列", "J1939", "JNI",
  "630", "460", "608", "612", "c02", "hq460", "hq630",
];

// 这些章节标题没有信息量，或只是流程小节，不能当条目标题
const SECTION_SKIP = new Set([
  "验证", "验证结果", "实现", "结果", "改动", "执行", "结论", "其它", "待办",
  "产物", "前端", "背景", "需求", "概览", "进度", "状态", "备注", "附录",
  "已确认", "未完成", "下一步", "本次改动", "文件清单", "测试", "小结",
]);

const ANALYSIS_KW = [
  "分析", "为什么", "原因", "崩溃", "失败", "重启", "自检", "丢", "优化", "排查",
  "连接不上", "不更新", "计算", "灰屏", "黑屏", "闪", "证书", "心跳", "时间",
  "根因", "核对", "查一下", "看看", "验证", "编译", "报错",
];
const TITLE_SKIP = [
  "hello", "只回复", "回复", "1+1", "say ok", "回答", "测试", "连通性",
  "Greeting", "权限确认", "Subagent", "空会话", "OK", "好了", "说三个字",
];
// 群聊/能力探针类任务虽然含「分析」字样，但不是问题分析，不能进经验库
const NOISE_TITLE = [
  /^你现在是/, /^请使用你/, /^请用中文/, /^请给出/, /^请用一句话/,
  /^围绕/, /协作规程/, /介绍你自己/, /列出你能做/, /输出.*理由/,
  /^请用中文完成/, /^用中文仔细想/, /健康检查/, /Connectivity test/,
  // 记忆库自身的治理过程属元记录（"记了我是怎么整理记忆的"），不是可复用结论。
  // 2026-12-09：timer 曾把治理日志反复沉淀成 #706/#708/#709，形成自我污染循环。
  // 注意：只挡「共同记忆/记忆库」开头的**元标题**，别挡具体动作（如 #706「从五家移除」
  // 正文含「污染有两处、只删文件会复活」的真根因，属有效结论，必须留）。
  // 2026-12-09 二次踩坑：原来写成 /^(追加：)?(共同记忆|记忆库)/，把「共同记忆入库规范
  // （成功 / 故障两种三段式）」也当成噪音硬删——规范条目是区块 search 的落点，必须精确。
  // 现在要求「共同记忆」后面紧跟空白 / 冒号 / 括注 / 分隔符 / 条数，才算元标题。
  /^(追加：)?(共同记忆|记忆库|记忆内容)\s*($|[：:（(·\-—]|\d+\s*条|库\s*[·\-—])/,
  /三家交叉审查|独立盲审/,
];
function isNoiseTitle(t) {
  const s = String(t || "").trim();
  return TITLE_SKIP.some((k) => s.includes(k)) || NOISE_TITLE.some((r) => r.test(s));
}

function logRoots() {
  const out = [];
  const seen = new Set();
  for (const root of ROOTS) {
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const de of dirs) {
      if (!de.isDirectory()) continue;
      const dir = path.join(root, de.name, ".workbuddy", "memory");
      let files = [];
      try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")); } catch { continue; }
      for (const f of files) {
        const p = path.join(dir, f);
        let rp = p;
        try { rp = fs.realpathSync(p); } catch {}
        if (seen.has(rp)) continue;   // 两个根常指向同一份数据，按 inode 去重
        seen.add(rp);
        out.push({ path: p, key: "log:" + rp, mtime: Math.round(fs.statSync(p).mtimeMs) });
      }
    }
  }
  return out;
}

function clean(s) {
  return String(s || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\(<[^>]*>\)/g, "$1")   // [文字](<长路径>)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<https?:\/\/[^>]+>/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[#*`>|]/g, "")
    .replace(/^[-+\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

// 正文里 set/time/from/wall 这类通用英文词一旦进 tags，会挤掉主题索引里
// 真正有用的词，还会拉低 search 打分质量（tags 权重 3）。所以英文词只从标题抽。
const EN_STOP = new Set([
  "the", "and", "for", "with", "from", "into", "this", "that", "boss", "set",
  "time", "from", "wall", "unix", "get", "put", "new", "use", "using", "all",
  "add", "del", "log", "logs", "src", "dst", "http", "https", "com", "www",
  "true", "false", "null", "ok", "err", "via", "one", "two", "not", "out",
]);

function tagsOf(key, text) {
  const hay = String(key || ""), body = String(text || "");
  const out = new Set();
  // 同义/异名桥接词**先加**：tags 上限 8，后加会被领域词挤掉（实测踩过）
  if (/热节流|1125MHz|109°C/.test(body)) out.add("降频");
  if (/Binder.*阻塞|主线程.*阻塞/.test(body)) out.add("卡顿");
  if (/校时|Set Time/.test(body)) out.add("时间跳变");
  for (const w of DOMAIN_WORDS) if (hay.includes(w) || body.includes(w)) out.add(w);
  for (const m of hay.matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}/g)) {
    const w = m[0].toLowerCase();
    if (!EN_STOP.has(w)) out.add(w);
  }
  return [...out].slice(0, 8);
}

function isFinding(s) {
  const t = clean(s);
  if (t.length < 16 || t.length > 1200) return false;
  if (/^🔴/.test(s.trim())) return true;
  return /(根因|结论|原因是|实测|必须|不要|不能|坑|注意|失效|限制|边界|导致|因为|所以|唯一|已确认|推翻|误判|避免|缺失|漏|超时|阻塞|降级|不生效|不支持|只支持|别再|无法)/.test(t);
}

// ---- 入库门槛（2026-12-09 BOSS 选 B，并明确「没有结果就不要沉淀」）----
// 自动沉淀扫的是会话结论段与工作区日志小节，其中大量是「我做了什么」的动作记录。
// 实测全历史 329 条去重候选：43% 含具体证据、28% 同时含证据 + 结论。
// 门槛：必须有可复核的「结果」（命令/路径/数字/版本/报错原文），且带结论或成功动作；
// 不达标的**不进库**，改写进 memory-pending.md 供人工挑；水位照推，避免每天重扫同一批。
const EVID = /`[^`]+`|\s--[a-z][\w-]*|\/[\w.\-/]{4,}|~\/[\w.\-/]{2,}|\b\d+(\.\d+)?\s*(ms|秒|s|%|MB|KB|条|次|帧|行|分)\b|V\d+\.\d|exit code|ERROR|Exception|denied|refused|timeout|Traceback|\b(python3?|node|git|npm|adb|systemctl|curl|grep|sed|jq|docker|kubectl)\b|断言|返回\s*0|退出码/i;
const CONCL = /(根因|结论|原因|导致|因为|所以|必须|不能|不要|坑|注意|失效|误判|避免|限制|边界|只支持|不支持|唯一|推翻|缺失|漏|阻塞|降级|不生效)/;
const SUCCESS = /(修复|解决|验证|实测|跑通|通过|生效|成功|已确认)/;

// 元记录：讲「我们怎么治理记忆库」的过程（改区块、改门槛、入库规范、同步五家），
// 不是可复用技术结论。2026-12-09 实测：工作日志里这类小节带时间戳标题，绕过了
// NOISE_TITLE 的 ^ 锚，一晚就能把库灌成治理流水账。只在带 key（日志来源）时判定。
const META_RECORD = /(沉淀|入库|记忆库|共享库|常驻区块|五家区块|五家|pending|归档|防复活|可信度)/;
const STAMP_TITLE = /^\d{1,2}:\d{2}/;

function isWorthImport(text, key) {
  const t = String(text || "").trim();
  if (t.length < 50) return false;          // 太短，装不下「做了什么 + 结果」
  // 治理元记录不进库（源日志还在，需要时从 pending 捞）。
  // 判定连标题一起看：日志小节里「沉淀/入库/五家」这类词常只出现在标题。
  // 不给「有代码就放行」的例外——实测 #726-#728 就是靠「/claude/pi」「store.lintEntry(」
  // 这类词被误放行的，那只是工具名列举，不是技术结论。
  if (key) {
    const title = String(key).trim();
    if (STAMP_TITLE.test(title) && META_RECORD.test(title + " " + t)) return false;
  }
  if (!EVID.test(t)) return false;          // 没有可复核结果 → 不沉淀（BOSS：没有结果就不要沉淀）
  return CONCL.test(t) || SUCCESS.test(t);  // 有结果还得有结论/成功动作，否则只是流水
}

const PENDING_FILE = path.join(CONFIG_DIR, "memory-pending.md");
const MAX_PENDING_BYTES = 800 * 1024;

// 未达标候选写进 pending 清单：按正文 md5 去重，超限只留尾部，避免无限膨胀。
function appendPending(list) {
  if (!list.length) return 0;
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  let cur = "";
  try { cur = fs.readFileSync(PENDING_FILE, "utf8"); } catch {}
  const seen = new Set([...cur.matchAll(/<!-- p:([0-9a-f]{8}) -->/g)].map((m) => m[1]));
  const blocks = [];
  for (const c of list) {
    const h = crypto.createHash("md5").update(String(c.text).replace(/\s+/g, "")).digest("hex").slice(0, 8);
    if (seen.has(h)) continue;
    seen.add(h);
    const kind = String(c.srcKey).startsWith("session:") ? "会话" : "日志";
    blocks.push([
      `<!-- p:${h} -->`,
      `### ${c.key || "(无标题)"}`,
      `来源 ${kind} · ${String(c.text).length} 字 · ${new Date().toISOString().slice(0, 10)}`,
      "",
      `> ${String(c.text).slice(0, 400).replace(/\n/g, "\n> ")}`,
      "",
    ].join("\n"));
  }
  if (!blocks.length) return 0;
  if (cur.length > MAX_PENDING_BYTES) cur = cur.slice(-MAX_PENDING_BYTES);
  const head = cur ? "" : "# 待沉淀候选（自动筛选未通过，**未入库**）\n\n多为「我做了什么」的动作记录，没有可复核结果。需要时人工挑出来，按三段式重新 put。\n\n";
  fs.writeFileSync(PENDING_FILE, head + cur + "\n" + blocks.join("\n"), { mode: 0o600 });
  return blocks.length;
}

// ---- A. 工作区日志 ----
function collectLogs(state, changedOnly = true) {
  const out = [];
  for (const f of logRoots()) {
    if (changedOnly && state.sources[f.key] === f.mtime) continue;
    let lines = [];
    try { lines = fs.readFileSync(f.path, "utf8").split("\n"); } catch { continue; }
    let section = "", buf = [];
    const flush = () => {
      if (!section || !buf.length) { section = ""; buf = []; return; }
      const key = section.replace(/[（(]\d{2}:\d{2}[^）)]*[）)]/g, "").trim().slice(0, 60);
      if (key && !SECTION_SKIP.has(key) && !NOISE_TITLE.some((r) => r.test(key))) {
        const uniq = [...new Set(buf.map((x) => clean(x)))].filter(Boolean);
        const text = uniq.slice(0, 6).map((x) => x.slice(0, 170)).join("；").slice(0, 900);
        if (text.length >= 30) {
          out.push({ srcKey: f.key, mtime: f.mtime, key, text,
            author: "workbuddy", tags: tagsOf(key, text) });
        }
      }
      section = ""; buf = [];
    };
    for (const ln of lines) {
      if (/^#{2,3}\s/.test(ln)) { flush(); section = ln.replace(/^#{2,3}\s*/, "").trim(); continue; }
      if (section && isFinding(ln)) buf.push(ln);
    }
    flush();
  }
  return out;
}

function shortTitle(t) {
  let s = String(t || "").replace(/\s+/g, " ").trim();
  const noPath = s.replace(/^(~\/|\/)[^\s]*\s*/, "").trim();
  if (noPath.length >= 8) s = noPath;
  return s.slice(0, 60);
}

// 会话标题常混进粘贴内容标签（<pasted_content id="…">）、整段用户原话、
// 换行和 URL，直接当条目标题会污染主题索引和检索结果。
// 抽取端与「已有条目清洗端」必须用**同一个函数**，否则 --full 重跑会把同一条
// 会话当成新条目重复入库（实测踩过：清洗条件比抽取条件宽导致反复导入→清理）。
function cleanKey(t, text) {
  let s = String(t || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  s = shortTitle(s);
  if (!s || s === "(无标题)" || s.length < 4) {
    // 兜底标题本身也必须干净且幂等：正文里可能还带 <pasted_content> 之类标签，
    // 不去掉会导致每次重跑都把标题再改一次（实测踩过，引发重复导入）。
    s = String(text || "")
      .replace(/<[^>]*>/g, " ").replace(/https?:\/\/\S+/g, "")
      .replace(/[#*`>|]/g, "").replace(/\s+/g, " ").trim().slice(0, 26) || "未命名结论";
  }
  return s;
}

// 只修明显脏的标题（含标签 / 超长 / 无标题），干净标题一个字不动，
// 以免破坏 collectLogs 的章节名与 prunable 判定口径。
function normalizeKeys(d) {
  let n = 0;
  for (const e of d.entries) {
    const k = String(e.key || "");
    if (!/[<>]/.test(k) && k.length <= 60 && k.length >= 4 && k !== "(无标题)") continue;
    const fixed = cleanKey(k, e.text);
    // 只接受「清洗后已收敛」的结果，保证下一次重跑不会再改一次。
    if (fixed !== k && cleanKey(fixed, e.text) === fixed) { e.key = fixed; n++; }
  }
  return n;
}

function pickConclusion(msgs) {
  const asst = (msgs || []).filter((m) =>
    /assistant|ai|model/i.test(String(m.role || "")) && typeof m.text === "string");
  const isPlan = (t) => /^(我会|我先|好的|正在|我需要|让我|接下来|收到|明白|我先去|稍等)/.test(t);
  const good = asst.filter((m) => {
    const t = m.text.trim();
    return t.length >= 120 && !isPlan(t);
  });
  const pool = good.length ? good : asst.filter((m) => m.text.trim().length >= 80);
  if (!pool.length) return "";
  return clean(pool[pool.length - 1].text).slice(0, 900);
}

// ---- B. 五家 CLI 会话 ----
async function collectSessions(state, changedOnly = true) {
  const { getAllSessions } = require("../sessions");
  const { parseSession } = require("../parsers");
  let all = [];
  try { all = await getAllSessions(true); } catch { return []; }
  const cand = all.filter((x) => {
    const t = String(x.title || "");
    return ANALYSIS_KW.some((k) => t.includes(k)) && !isNoiseTitle(t) && !x.empty;
  });
  const out = [];
  for (const x of cand) {
    const key = "session:" + x.file;
    const mtime = Math.round(x.mtime || 0);
    if (changedOnly && state.sources[key] === mtime) continue;
    let msgs = [];
    try { msgs = await parseSession(x.file, x.tool); } catch { continue; }
    const text = pickConclusion(msgs);
    if (text.length < 60) { state.sources[key] = mtime; continue; }
    const title = cleanKey(x.title, text);
    out.push({ srcKey: key, mtime, key: title, text,
      author: x.tool, tags: tagsOf(title, text) });
  }
  return out;
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s && s.sources && typeof s.sources === "object") return s;
  } catch {}
  return { version: 1, sources: {}, lastRun: 0, runs: 0 };
}

function saveState(s) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = STATE_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

// 导入主流程。dryRun 只统计不写库、不推进增量状态。
async function importAll({ dryRun = false, full = false, limit = 0 } = {}) {
  const { put, load, stats, lintEntry } = require("./store");
  const state = loadState();
  const changedOnly = !full;
  const logs = collectLogs(state, changedOnly);
  const sessions = await collectSessions(state, changedOnly);
  const candidates = [...logs, ...sessions];

  // 同一批次里同 key 只留信息量最大的一条，避免日志与会话标题撞车
  const best = new Map();
  for (const c of candidates) {
    const k = c.key.replace(/\s+/g, "").toLowerCase();
    const prev = best.get(k);
    if (!prev || c.text.length > prev.text.length) best.set(k, c);
  }
  const picked = [...best.values()];

  let added = 0, dup = 0, skipped = 0, pruned = 0, already = 0, retagged = 0, renamed = 0;
  // 2026-12-09：定时沉淀导入的是历史会话/日志原文，形态上不会满足「症状｜原因｜解法」。
  // 存量不追改（BOSS 决定），但要能看见每天新增了多少条不合规——否则规范等于只写在文档里。
  let lintWarn = 0;
  // BOSS 2026-12-09 选 B：自动导入必须过门槛，不过的不进库，改写 pending 清单。
  const pending = [];
  const d = load();
  // 领域词表/同义桥接扩充后，重算已有条目的 tags（不动正文、不动 seq）；
  // 同时清洗历史脏标题，且与 collectSessions 用同一 cleanKey 保证 --full 幂等。
  if (!dryRun) {
    renamed = normalizeKeys(d);
    for (const e of d.entries) {
      const t = tagsOf(e.key, e.text);
      if (t.join("|") !== (e.tags || []).join("|")) { e.tags = t; retagged++; }
    }
    if (retagged || renamed) require("./store").save(d);
  }
  // 过滤规则收紧后，把之前误入库的非分析条目清掉（同一个 d，最后统一落盘+同步）
  if (!dryRun) {
    // 必须与 collectLogs 的过滤口径完全一致，否则会「每次导入又被删」反复抖动。
    // 不能用 isNoiseTitle（它含会话用的 TITLE_SKIP，会误伤日志里含「测试」的章节）。
    const isPrunable = (k) => {
      const s = String(k || "").trim();
      return SECTION_SKIP.has(s) || NOISE_TITLE.some((r) => r.test(s));
    };
    const noiseIds = d.entries.filter((e) => isPrunable(e.key)).map((e) => e.id);
    for (const id of noiseIds) {
      if (require("./store").del(id, d, { sync: false })) pruned++;
    }
  }
  // 🔴 按**正文**判重，而不是标题（2026-12-09 实测踩坑）：标题会被清洗/截断，
  // 同一份结论只要 key 漂了，按标题判重就会每次 --full 又插一条，越跑越肥。
  // 正文才是结论本身；同一结论出现在日志与会话里也只留最早的一条。
  const normKey = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();
  const seenKeys = new Set(d.entries.map((e) => normKey(e.text)));
  for (const c of picked) {
    const k = normKey(c.text);
    if (seenKeys.has(k)) { already++; state.sources[c.srcKey] = c.mtime; continue; }
    if (limit && added >= limit) { skipped++; continue; }
    seenKeys.add(k);
    // 名额用完前先过门槛：没有可复核结果、或只是动作流水的候选，写 pending 不入库。
    if (!isWorthImport(c.text, c.key)) { pending.push(c); state.sources[c.srcKey] = c.mtime; continue; }
    if (!dryRun) {
      const r = put({ key: c.key, text: c.text, author: c.author, tags: c.tags,
        confidence: confOfText(c.text) }, d, { sync: false });
      if (r.dup) dup++; else if (r.item) { added++; if ((r.warnings || []).length) lintWarn++; }
      state.sources[c.srcKey] = c.mtime;
    } else { added++; if (lintEntry(c.text).length) lintWarn++; } // 预演也算形态数，好在真跑前就知道比例
  }
  if (!dryRun) {
    state.lastRun = Date.now();
    state.runs = (state.runs || 0) + 1;
    state.lastResult = { added, dup, pruned, already, pending: pending.length, scannedLogs: logs.length, scannedSessions: sessions.length };
    saveState(state);
    appendPending(pending);
    // 常驻主题索引随条目变化，必须重同步五家
    require("./sync").sync({ d });
  }
  return {
    dryRun, full, scannedLogs: logs.length, scannedSessions: sessions.length,
    candidates: picked.length, added, dup, pruned, already, retagged, renamed, skipped, lintWarn,
    pending: pending.length, pendingFile: PENDING_FILE,
    entries: stats().entries, stateFile: STATE_FILE,
  };
}

function state() {
  const s = loadState();
  return { ...s, sourceCount: Object.keys(s.sources || {}).length };
}

module.exports = { importAll, state, collectLogs, collectSessions, tagsOf, clean, cleanKey, normalizeKeys, isWorthImport, appendPending, STATE_FILE, PENDING_FILE, DOMAIN_WORDS, confOfText };
