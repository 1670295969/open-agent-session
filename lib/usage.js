// 额度/用量可视化（借鉴 Antumi 的多账号额度视图）：
// 聚合两个数据源 ——
//   A. 各家会话文件里的 token 字段（claude assistant.usage / codex token_count / pi message.usage）
//   B. OpenSession 网关自身记录的 gateway-usage.jsonl（走网关的每次请求）
// 输出「按 Agent × 按日」矩阵，供前端画柱状 + 汇总卡。
// 与 search.js 不同：这里读的是**原始 jsonl 的 usage 行**，不走 parseSession
//（usage 挂在元数据行，parsers 只提对话正文，两者取字段的路径不一样）。
const fs = require("fs");
const path = require("path");
const { HOME } = require("./config");
const { forEachLine, tryJson } = require("./utils");
const { getAllSessions } = require("./sessions");

const GW_USAGE = path.join(HOME, ".config", "opensession", "gateway-usage.jsonl");

// 只统计近 N 天，再早的会话基本不看了，扫全量纯浪费 IO
const LOOKBACK_DAYS = 30;
// 单文件最多读多少行（防超长会话把扫描拖死；token 事件通常密集分布）
const MAX_LINES_PER_FILE = 20000;

function dayOf(ts) {
  // ts 可能是 ISO 串或毫秒数，统一成 YYYY-MM-DD（本地时区）
  let d;
  if (typeof ts === "number") d = new Date(ts);
  else if (typeof ts === "string") d = new Date(ts.replace(" ", "T"));
  else return "";
  if (isNaN(d)) return "";
  return d.getFullYear() + "-" +
    String(d.getMonth() + 1).padStart(2, "0") + "-" +
    String(d.getDate()).padStart(2, "0");
}

/* 从单个会话文件累加 token。返回 {in,out,cacheRead,cacheWrite,cost}
   各家字段名不同，逐工具适配：
   claude: message.usage{input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens}
           —— 每条 assistant 独立计数，直接累加。
   codex:  payload{type:token_count}.info.total_token_usage —— 是**累计快照**，
           同会话只取最后一条（最大的那个），不能累加否则翻几十倍。
   pi:     message.usage{input,output,cacheRead,cacheWrite,totalTokens,cost.total}
           —— 每条 assistant 独立，累加。 */
async function tokensFromFile(file, tool) {
  const acc = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  let codexLast = null; // codex 累计值单独留最后一条
  let n = 0;
  // 流式逐行 + 上限截断（返回 false 中止）：不再整文件攒行数组
  try { await forEachLine(file, (l) => {
    if (++n > MAX_LINES_PER_FILE) return false;
    if (!l || l[0] !== "{") return;
    const o = tryJson(l);
    if (!o) return;
    if (tool === "claude") {
      const u = o.type === "assistant" && o.message && o.message.usage;
      if (!u) return;
      acc.in += u.input_tokens || 0;
      acc.out += u.output_tokens || 0;
      acc.cacheRead += u.cache_read_input_tokens || 0;
      acc.cacheWrite += u.cache_creation_input_tokens || 0;
    } else if (tool === "codex") {
      const p = o.payload || {};
      if (p.type !== "token_count") return;
      const t = (p.info || {}).total_token_usage;
      if (t) codexLast = t;
    } else if (tool === "pi") {
      const u = (o.message || {}).usage;
      if (!u) return;
      acc.in += u.input || 0;
      acc.out += u.output || 0;
      acc.cacheRead += u.cacheRead || 0;
      acc.cacheWrite += u.cacheWrite || 0;
      acc.cost += ((u.cost || {}).total) || 0;
    }
  }); } catch { /* 读失败/超限中止：用已累加的 partial 结果 */ }
  if (tool === "codex" && codexLast) {
    acc.in = codexLast.input_tokens || 0;
    acc.out = (codexLast.output_tokens || 0) + (codexLast.reasoning_output_tokens || 0);
    acc.cacheRead = codexLast.cached_input_tokens || 0;
    acc.cacheWrite = codexLast.cache_write_input_tokens || 0;
  }
  return acc;
}

// 网关用量：每行一次请求，字段已在写盘时归一
function readGateway(days) {
  const cut = Date.now() - days * 86400000;
  const byDay = {}; // day -> {in,out,reqs,models:{}}
  let raw = "";
  try { raw = fs.readFileSync(GW_USAGE, "utf8"); } catch { return byDay; }
  for (const l of raw.split("\n")) {
    if (!l || l[0] !== "{") continue;
    const o = tryJson(l);
    if (!o) continue;
    const t = o.t ? new Date(o.t).getTime() : 0;
    if (t && t < cut) continue;
    const d = dayOf(o.t);
    if (!d) continue;
    const b = byDay[d] || (byDay[d] = { in: 0, out: 0, reqs: 0, models: {} });
    b.in += o.in || 0;
    b.out += o.out || 0;
    b.reqs += 1;
    const m = o.model || "未知";
    const mm = b.models[m] || (b.models[m] = { in: 0, out: 0, reqs: 0 });
    mm.in += o.in || 0; mm.out += o.out || 0; mm.reqs += 1;
  }
  return byDay;
}

/* 文件级 token 缓存：key=file，命中条件 mtime+size 都没变（与 search.js / cockpit 同一套约定）。
   会话文件只追加不改写，这两个字段足以判定「内容没变」。
   usageSummary 和 cockpit 的 fileStat 共用这一份缓存——指挥看板扫过的文件，
   用量页零成本命中，反之亦然。 */
const TOKEN_CACHE = new Map();
const TOKEN_CACHE_MAX = 500;
async function fileTokens(s) {
  const hit = TOKEN_CACHE.get(s.file);
  if (hit && hit.mtime === s.mtime && hit.size === s.size) return hit.acc;
  let acc;
  try {
    acc = await tokensFromFile(s.file, s.tool);
  } catch {
    acc = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  }
  if (TOKEN_CACHE.size >= TOKEN_CACHE_MAX) {
    TOKEN_CACHE.delete(TOKEN_CACHE.keys().next().value);
  }
  TOKEN_CACHE.set(s.file, { mtime: s.mtime, size: s.size, acc });
  return acc;
}

/* 主入口。返回：
   { days:[...], agents:{claude:{total,days:{d:{in,out}}},...}, gateway:{...}, generatedAt }
   前端按这个画「Agent × 日期」热力和网关趋势。
   慢点全在逐文件读 jsonl：缓存命中的文件零 IO，未命中的走 4 并发池（与 cockpit 一致），
   首扫从秒级降到亚秒，后续打开只处理改过的几个文件。 */
async function usageSummary({ days = LOOKBACK_DAYS } = {}) {
  const cut = Date.now() - days * 86400000;
  const all = await getAllSessions(false);
  const agents = {};
  const dayKeys = new Set();

  const pick = all.filter((s) => s.mtime >= cut && ["claude", "codex", "pi"].includes(s.tool));
  const results = new Array(pick.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= pick.length) return;
      results[i] = await fileTokens(pick[i]);
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);

  for (let i = 0; i < pick.length; i++) {
    const s = pick[i];
    const acc = results[i];
    const tot = acc.in + acc.out + acc.cacheRead + acc.cacheWrite;
    if (!tot) continue;
    const d = dayOf(s.mtime); // 归到会话最后活跃日（近似：无逐条时戳成本更低）
    if (!d) continue;
    dayKeys.add(d);
    const a = agents[s.tool] || (agents[s.tool] = { total: 0, in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0, days: {} });
    a.in += acc.in; a.out += acc.out;
    a.cacheRead += acc.cacheRead; a.cacheWrite += acc.cacheWrite;
    a.cost += acc.cost;
    a.total += tot;
    const dd = a.days[d] || (a.days[d] = { in: 0, out: 0, total: 0 });
    dd.in += acc.in; dd.out += acc.out; dd.total += tot;
  }

  const gateway = readGateway(days);
  for (const d of Object.keys(gateway)) dayKeys.add(d);

  return {
    days: Array.from(dayKeys).sort(),
    agents,
    gateway,
    window: days,
    generatedAt: new Date().toISOString(),
  };
}

module.exports = { usageSummary, tokensFromFile, fileTokens };
