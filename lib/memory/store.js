// OpenSession 共同记忆 · 数据层（单一事实源）
//
// 设计目标：五家 CLI（codex / claude / pi / dsh / hermes）看到**同一份**记忆，
// 且尽量少占 token。做法是把记忆分成两层：
//
//   core     —— 极短的常驻约定，渲染进五家各自的全局指令文件，启动时加载一次。
//               默认上限 600 字符。
//   entries  —— **库的主体**：各家对话里分析出的问题结论与踩坑经验。
//               正文绝不进常驻 prompt，按需 search / since 检索。
//   topics   —— 从 entries 的 tags 自动生成的一行常驻主题索引，让模型知道
//               「都分析过哪些问题」，不随条目数线性增长（硬上限 120 字符）。
//
// 省 token 的四个机制：
//   1. 常驻层只有 core + 一行固定上限的主题索引，不含条目正文、计数、时间戳。
//   2. 检索有 token 预算：逐条累加估算 tokens，超预算即停，单条正文还会截断。
//   3. 水位增量：每个 agent 记 seenSeq，since 只回 seq > seenSeq 的条目；
//      被预算截断时只推进到「实际返回」的最后一条，剩余的下次再给，不丢。
//   4. 写入去重：同 key+text 不重复入库；删除/变更用 seq 单调推进。
//
// 落盘 ~/.config/opensession/memory.json，原子替换（tmp + rename）。
// 本模块**不依赖 magpie，也不依赖 HTTP 服务**：CLI 与 API 共用同一份实现，
// agent 离线也能读写。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const HOME = os.homedir();
// CONFIG_DIR 统一走 lib/config.js（OPENSESSION_CONFIG_DIR 可覆盖，测试隔离用）
const { CONFIG_DIR } = require("../config");
const MEMORY_FILE = path.join(CONFIG_DIR, "memory.json");
const BACKUP_DIR = path.join(CONFIG_DIR, "memory-backups");
const AGENTS = ["codex", "claude", "pi", "dsh", "hermes"];

const DEFAULTS = {
  version: 1,
  seq: 0,
  core: "",
  entries: [],
  agents: {},           // { codex: { seenSeq, updated } }
  settings: {
    coreMaxChars: 600,
    entryMaxChars: 1200,
    recallChars: 280,   // 召回时单条正文上限
    recallBudgetTokens: 600,
    recallLimit: 3,
  },
  updated: 0,
};

function blank() {
  return JSON.parse(JSON.stringify(DEFAULTS));
}

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf8"));
    if (!d || typeof d !== "object" || !Array.isArray(d.entries)) return blank();
    return {
      ...blank(), ...d,
      settings: { ...DEFAULTS.settings, ...(d.settings || {}) },
      agents: d.agents && typeof d.agents === "object" ? d.agents : {},
    };
  } catch { return blank(); }
}

function save(d) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  d.updated = Date.now();
  const tmp = MEMORY_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, MEMORY_FILE);
  // 全库正文快照（五家的 grep 兜底通道）随每次落盘重建；内容未变则内部跳过写盘。
  // 延迟 require：snapshot 只接收库对象、不反向依赖本模块，但顶部 require 会撞循环。
  try { require("./snapshot").write(d); } catch (err) { /* 快照失败不影响主流程 */ }
  return d;
}

// token 估算（不是精确计数，用于预算裁剪与省量对比）：
// CJK 约 1 字 1 token，ASCII 约 4 字符 1 token。
function estimateTokens(s) {
  const t = String(s || "");
  let cjk = 0, ascii = 0;
  for (const ch of t) {
    const c = ch.codePointAt(0);
    if ((c >= 0x4e00 && c <= 0x9fff) ||
        (c >= 0x3000 && c <= 0x303f) ||
        (c >= 0xff00 && c <= 0xffef)) cjk++;
    else ascii++;
  }
  return Math.ceil(cjk + ascii / 4);
}

function normalize(s) {
  return String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
}

// ---- 可信度（2026-12-09 BOSS 选 C）----
// 这库里的条目是「某次会话的结论快照」，不是经过技术复核的事实。
// 三轮审查审的都是「该不该留」，从未逐条验过对错（368 条里 365 条没做过对错判定）。
// 与其假装都正确，不如把可信度显式标注，让模型知道该不该先去现场核实。
//
//   verified   已复核：当场用命令/日志/配置/源码验过（本轮真验的）
//   reported   未复核：会话里有具体证据（命令、报错、版本、数字），但我没复核 —— 默认档
//   unverified 推测：正文带"可能/推测/未核实"，或缺任何具体证据，读到必须先验证
//
// 标签直接进检索结果行，靠中文自解释，不额外占常驻区块 token。
const CONF = ["verified", "reported", "unverified"];
const CONF_TAG = { verified: "[已复核]", reported: "[未复核]", unverified: "[推测]" };

function confOf(e) {
  const c = e && e.confidence;
  return CONF.includes(c) ? c : "unverified";
}

function confTag(e) { return CONF_TAG[confOf(e)]; }

// ---- core ----
function getCore(d = load()) { return d.core || ""; }

function setCore(text, d = load()) {
  const max = d.settings.coreMaxChars;
  const t = String(text || "").trim();
  if (t.length > max) throw new Error(`core 超过 ${max} 字符（当前 ${t.length}），请精简后再存`);
  d.core = t;
  save(d);
  return d.core;
}

// 条目变化会改变常驻主题索引 → 默认自动重同步五家，保证「尽可能一样」。
// 批量导入用 {sync:false} 关掉逐条同步，最后统一 sync 一次，避免 N×5 次写盘。
function autoSync(d, opts) {
  if (opts && opts.sync === false) return null;
  try { return require("./sync").sync({ d }); } catch { return null; }
}

// ---- entries ----
// 入库形态检查（2026-12-09 BOSS：「后面再存要知道怎么解」）。
// 存量 365 条不改；**新增**条目要能按「症状」被搜到，而不只是按任务名。
// 只给提示、不拦截：入库格式不完美也好过丢掉一条真实结论。
// 两种入库形态（2026-12-09 BOSS 要求覆盖「有正确结果/阶段成功」）：
//   故障型「症状｜原因｜解法」、成功型「做法｜验证｜复用」。
// 成功型只在写了「做法/改动/方案：」段名时才判定，避免把普通结论误判成成功型。
function lintEntry(text) {
  const t = String(text || "");
  const cmd = /`[^`]+`|\bsudo\b|\badb\b|\bgit\b|\bnode\b|\bpython3?\b|\bcurl\b|\bsystemctl\b|\bgrep\b|\bsed\b|opensession(-\w+)?|\s--[a-z][\w-]*/.test(t);
  const path = /\/[\w.\-/]{4,}|~\/[\w.\-/]{2,}/.test(t);
  const isSuccess = /(做法|改动|方案)[:：]/.test(t);
  const warn = [];

  if (isSuccess) {
    if (!/(做法|改动|方案|步骤|操作)[:：]/.test(t)) warn.push("缺「做法」：没写这次到底改了什么，别人无法重复");
    if (!/(验证|实测|确认|跑通|结果)[:：]|验证|实测|跑通/.test(t)) warn.push("缺「验证」：没写怎么确认成功（结果数字/输出），无法判断是否还成立");
    if (!cmd && !path) warn.push("缺「复用」：没给可复制的命令/参数/路径，下次还得重推一遍");
    return warn;
  }

  const sym = /症状|现象|报错|错误|异常|失败|不生效|打不开|连不上|卡在|无法|报错原文|Exception|Error|error|denied|EPERM|EACCES|ENOENT|refused|timeout|4\d\d|5\d\d/.test(t);
  const cause = /原因|根因|因为|由于|问题出在|问题在|root cause/.test(t);
  const fix = /解法|做法|解决|改成|改为|替换|加上|去掉|执行|运行|设置|安装|配置|改用|修正|→|=>|`[^`]+`/.test(t);
  if (!sym) warn.push("缺「症状」：没写报错原文或现象，以后别人按报错搜不到这条");
  if (!fix) warn.push("缺「解法」：没写怎么做，读到的只有描述没有可执行动作");
  if (!cmd && !path && fix) warn.push("解法没有具体命令/路径，复用时会猜");
  if (!cause) warn.push("缺「原因」：不知道为什么，下次换场景还会踩");
  return warn;
}

function put({ key, text, author, tags, confidence }, d = load(), opts = {}) {
  const t = String(text || "").trim();
  if (!t) return { item: null, dup: false };
  const k = String(key || "").trim().slice(0, 60);
  // 已归档（2026-12-09 治理判定为重复/错误/无信息）的条目不因定时导入复活。
  // 用延迟 require 避免 archive → store 的循环依赖。
  const arch = require("./archive");
  if (arch.has(k, t) || arch.keyBlocked(k)) return { item: null, dup: false, archived: true };
  const normKey = normalize(k), normText = normalize(t);
  const dup = d.entries.find((e) => e.status !== "deleted" &&
    normalize(e.key) === normKey && normalize(e.text) === normText);
  if (dup) return { item: dup, dup: true };

  d.seq += 1;
  const item = {
    id: crypto.randomBytes(5).toString("hex"),
    seq: d.seq,
    key: k,
    text: t.slice(0, d.settings.entryMaxChars),
    tags: (Array.isArray(tags) ? tags : String(tags || "").split(/[,，\s]+/))
      .map((x) => String(x).trim()).filter(Boolean).slice(0, 8),
    author: String(author || "user").slice(0, 40),
    // 默认 unverified：新入库的结论一律先当未核实，除非调用方明确说已复核。
    confidence: CONF.includes(confidence) ? confidence : "unverified",
    ts: Date.now(),
  };
  d.entries.push(item);
  save(d);
  autoSync(d, opts);
  // 形态提示只对**新增**条目给；import 批量导入不打印（历史数据不追改）
  return { item, dup: false, warnings: lintEntry(item.text) };
}

// 删除条目：ref 可以是 id，也可以是 seq（老数据没有 id 字段，只能按 seq 删）。
// 2026-12-09 事故：调用方传了 undefined，旧实现 `e.id !== id` 变成「删掉所有无 id 条目」，
// 一次误删 89 条。现在空值直接拒绝，且不匹配时不动库。
function del(ref, d = load(), opts = {}) {
  const k = String(ref == null ? "" : ref).trim();
  if (!k) return false;
  const n = d.entries.length;
  d.entries = d.entries.filter((e) => !(e.id === k || String(e.seq) === k));
  if (d.entries.length === n) return false;
  save(d);
  autoSync(d, opts);
  return true;
}

function list(d = load()) { return d.entries.slice(); }

// 按 seq 或 id 改可信度。批量回填用 {sync:false}，末尾统一 sync 一次。
function setConfidence(ref, level, d = load(), opts = {}) {
  if (!CONF.includes(level)) throw new Error(`confidence 必须是 ${CONF.join(" / ")}`);
  const key = String(ref);
  const e = d.entries.find((x) => String(x.seq) === key || x.id === key);
  if (!e) return null;
  if (e.confidence === level) return e;
  e.confidence = level;
  e.verifiedTs = level === "verified" ? Date.now() : undefined;
  save(d);
  autoSync(d, opts);
  return e;
}

function confCounts(d = load()) {
  const o = { verified: 0, reported: 0, unverified: 0 };
  for (const e of d.entries) o[confOf(e)] += 1;
  return o;
}

// ---- 检索 ----
function terms(q) {
  const s = String(q || "").toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9_-]{2,}/g)) out.add(m[0]);
  for (const seg of (s.match(/[\u4e00-\u9fff]+/g) || [])) {
    if (seg.length === 1) out.add(seg);
    for (let i = 0; i < seg.length - 1; i++) out.add(seg.slice(i, i + 2));
  }
  return [...out];
}

function score(item, ts) {
  if (!ts.length) return 0;
  const key = normalize(item.key), text = normalize(item.text), tags = normalize((item.tags || []).join(" "));
  let s = 0;
  for (const t of ts) {
    if (key.includes(t)) s += 4;
    if (tags.includes(t)) s += 3;
    if (text.includes(t)) s += 1;
  }
  return s;
}

function formatItem(item, recallChars) {
  const t = String(item.text || "");
  const clipped = t.length > recallChars ? t.slice(0, recallChars) + "…" : t;
  return "- " + confTag(item) + " " + (item.key ? "「" + item.key + "」 " : "") + clipped +
    "  [" + (item.author || "user") + " · #" + item.seq + "]";
}

// 按预算裁剪：逐条加入，超预算即停。返回 {items, text, tokens, truncated}
//
// 🔴 防饿死（2026-12-09 实测）：预算小于「单条格式化开销」时，若第一条就 break，
// 会一条都不返回、水位永远不推进，agent 反复调用也拿不到任何东西。所以第一条
// 无条件给，正文按剩余预算压缩；后续条目才严格按预算停。
function pack(items, budgetTokens, d) {
  const limit = Math.max(1, Number(budgetTokens) || d.settings.recallBudgetTokens);
  const recallChars = d.settings.recallChars;
  const picked = [], lines = [];
  let tokens = 0, truncated = false;
  for (const it of items) {
    let line = formatItem(it, recallChars);
    let cost = estimateTokens(line) + 1;
    if (!picked.length && cost > limit) {
      const shell = "- " + confTag(it) + " " + (it.key ? "「" + it.key + "」 " : "") +
        "  [" + (it.author || "user") + " · #" + it.seq + "]";
      const room = Math.max(20, limit - estimateTokens(shell) - 2);
      line = formatItem({ ...it, text: String(it.text).slice(0, room) + "…" }, room);
      cost = estimateTokens(line) + 1;
    }
    if (picked.length && tokens + cost > limit) { truncated = true; break; }
    picked.push(it); lines.push(line); tokens += cost;
  }
  if (picked.length < items.length) truncated = true;
  return { items: picked, text: lines.join("\n"), tokens, truncated };
}

function search(q, { budget, limit, d = load() } = {}) {
  const ts = terms(q);
  let hits = d.entries
    .map((e) => ({ e, s: score(e, ts) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || b.e.seq - a.e.seq)
    .map((x) => x.e);
  const cap = Number(limit) || d.settings.recallLimit;
  const capped = hits.slice(0, cap);
  const packed = pack(capped, budget, d);
  return { ...packed, matched: hits.length, total: d.entries.length, q: String(q || "") };
}

// 标题清单模式：只给「命中了哪些结论」的标题行，不给正文。
// 关键词宽泛时（例如「自检」命中 25 条），正文模式 600 tk 只够 1~2 条，
// 标题模式同样预算能列十几条，模型先看清全貌再决定要不要按更窄的词取正文。
// 这是纯省 token 的入口：单行 ≈ 12~18 tk，且不改水位。
function titleLine(item) {
  const raw = item.key || "(无标题)";
  // 标题最长 60 字，清单模式再压到 34 字：模型只需认出是哪条，细节靠正文模式取。
  // 实测「自检」在 300 tk 下从 1 条正文 → 7~10 条标题，省下来的就是选择空间。
  const k = raw.length > 36 ? raw.slice(0, 34) + "…" : raw;
  const tg = (item.tags || []).slice(0, 2);
  return "- " + confTag(item) + " 「" + k + "」 [" + (item.author || "user") + " · #" + item.seq + "]" +
    (tg.length ? " {" + tg.join(",") + "}" : "");
}

function searchList(q, { budget = 200, limit = 40, d = load() } = {}) {
  const ts = terms(q);
  const hits = d.entries
    .map((e) => ({ e, s: score(e, ts) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || b.e.seq - a.e.seq)
    .map((x) => x.e);
  const cap = Math.max(1, Number(limit) || 40);
  const lim = Math.max(1, Number(budget) || 200);
  const picked = [], lines = [];
  let tokens = 0;
  for (const e of hits) {
    if (picked.length >= cap) break;
    const line = titleLine(e), cost = estimateTokens(line) + 1;
    if (picked.length && tokens + cost > lim) break;
    picked.push(e); lines.push(line); tokens += cost;
  }
  return {
    mode: "list", q: String(q || ""), matched: hits.length, total: d.entries.length,
    items: picked, text: lines.join("\n"), tokens,
    truncated: picked.length < hits.length,
  };
}

// 全文兜底检索（对应 memory-full.md 的 grep）：**字面子串 OR 匹配，不打分、不排序**。
// 与 search 的分工：search 是「我知道该查什么，给我最相关的」，grep 是
// 「库里到底有没有写过这件事，把命中的原句都摆出来」。两者都不读整份文件。
function grepTerms(q) {
  const all = String(q || "").split(/[\s,，、]+/).map((w) => w.trim()).filter(Boolean);
  // 单字词（「坑」「坑」这类）子串命中过宽，几百条里全是；只在用户只给了单字时才用它。
  const long = all.filter((w) => w.length >= 2);
  return (long.length ? long : all).map((w) => w.toLowerCase());
}

function grepAll(q, { budget = 400, limit = 20, list = false, d = load() } = {}) {
  const ts = grepTerms(q);
  if (!ts.length) return { q: "", matched: 0, total: d.entries.length, items: [], text: "", tokens: 0, truncated: false };
  const hits = [];
  for (const e of d.entries) {
    const hay = (String(e.key || "") + "\n" + String(e.text || "") + "\n" + (e.tags || []).join(" ")).toLowerCase();
    if (!ts.some((t) => hay.includes(t))) continue;
    // 命中片段：取第一个命中词在正文里的位置，往前 20 字、往后 100 字
    const body = String(e.text || "");
    const low = body.toLowerCase();
    let at = -1;
    for (const t of ts) { const i = low.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
    const snip = at < 0 ? "" : (at > 20 ? "…" : "") + body.slice(Math.max(0, at - 20), at + 100).replace(/\s+/g, " ");
    hits.push({ seq: Number(e.seq), e, snip });
  }
  hits.sort((a, b) => a.seq - b.seq);   // 按 seq 升序：稳定、可复现，方便对照 #号
  const cap = Math.max(1, Number(limit) || 20);
  const lim = Math.max(1, Number(budget) || 400);
  const picked = [], lines = [];
  let tokens = 0;
  for (const h of hits) {
    if (picked.length >= cap) break;
    const head = titleLine(h.e);
    const line = list || !h.snip ? head : head + " → " + h.snip;
    const cost = estimateTokens(line) + 1;
    if (picked.length && tokens + cost > lim) break;
    picked.push(h.e); lines.push(line); tokens += cost;
  }
  return {
    mode: "grep", q: String(q || ""), terms: ts, matched: hits.length, total: d.entries.length,
    items: picked, text: lines.join("\n"), tokens,
    truncated: picked.length < hits.length,
  };
}

// 增量水位：只回没读过的。advance 时把水位推进到**实际返回**的最后一条 seq。
function since(agent, { budget, advance = true, d = load() } = {}) {
  const a = String(agent || "unknown").slice(0, 40);
  const cur = d.agents[a] || { seenSeq: 0 };
  const pending = d.entries
    .filter((e) => e.seq > (cur.seenSeq || 0))
    .sort((x, y) => x.seq - y.seq);
  const packed = pack(pending, budget, d);
  if (advance && packed.items.length) {
    const last = packed.items[packed.items.length - 1].seq;
    d.agents[a] = { seenSeq: last, updated: Date.now() };
    save(d);
  }
  return {
    ...packed, agent: a,
    seenSeq: advance && packed.items.length ? d.agents[a].seenSeq : (cur.seenSeq || 0),
    pending: pending.length,
    remaining: pending.length - packed.items.length,
  };
}

function resetWatermark(agent, d = load()) {
  d.agents[agent] = { seenSeq: 0, updated: Date.now() };
  save(d);
  return d.agents[agent];
}

// ---- 统计：朴素全量注入 vs 本方案 ----
function stats(d = load()) {
  const block = require("./render").blockText(d);
  const allText = d.entries.map((e) => formatItem(e, d.settings.entryMaxChars)).join("\n");
  const naive = estimateTokens(d.core + "\n" + allText);
  const resident = estimateTokens(block);
  const recall = d.settings.recallBudgetTokens;
  const avgEntry = d.entries.length
    ? Math.round(naive / d.entries.length) : 0;
  return {
    entries: d.entries.length,
    seq: d.seq,
    coreChars: (d.core || "").length,
    residentTokens: resident,
    naiveTokens: naive,
    recallBudgetTokens: recall,
    withRecallTokens: resident + recall,
    confidence: confCounts(d),
    // 常驻层是每会话固定成本，不随条目增长；朴素方案线性增长。
    // 条目很少时 resident 可能反而更大，如实给负数，不粉饰。
    // 保留一位小数：整库远大于常驻时 Math.round 会得到 100%，被读成「零开销」而不准。
    savedVsNaive: naive > 0 ? Math.round((1 - resident / naive) * 1000) / 10 : 0,
    naiveGrowthPer100: avgEntry * 100,
    // 全文快照（五家的 grep 兜底通道）：只报体积与条数，不读内容
    snapshot: (() => {
      try {
        const s = require("./snapshot").status();
        return { exists: s.exists, path: s.path, bytes: s.bytes || 0, kb: Math.round((s.bytes || 0) / 1024) };
      } catch { return { exists: false, path: "", bytes: 0, kb: 0 }; }
    })(),
    agents: d.agents,
    settings: d.settings,
    updated: d.updated,
    file: MEMORY_FILE,
  };
}

// 历史大批量导入后，把五家水位对齐到当前 seq。
// 否则 600+ 条「存量」会被 since 当成新增，逐批灌给模型，反而烧 token；
// 历史结论靠 search 查，水位只负责之后真正的新增。
function alignWatermarks(d = load()) {
  const now = Date.now();
  const out = {};
  for (const a of AGENTS) out[a] = { seenSeq: d.seq, updated: now };
  d.agents = out;
  save(d);
  return { seq: d.seq, agents: out };
}

module.exports = {
  HOME, CONFIG_DIR, MEMORY_FILE, BACKUP_DIR, AGENTS,
  CONF, CONF_TAG, confOf, confTag, setConfidence, confCounts,
  load, save, blank, estimateTokens, normalize, lintEntry,
  getCore, setCore, put, del, list, search, searchList, grepAll, grepTerms, since, resetWatermark, alignWatermarks,
  terms, score, formatItem, titleLine, pack, stats,
};
