// 指挥看板（cockpit）后端 —— 借鉴 All Agents in One 的「卡片式多会话指挥」范式。
// 单一端点 GET /api/cockpit?hours=N，每卡片聚合四层信息密度：
//   ① 运行状态：embed runs 注册表里是否有该会话的 running 回合（含 startedAt 计时）
//   ② 最近动作：tail 会话文件尾部 ~96KB，解析最后几条工具调用/回复（codex/claude/pi/dsh）
//   ③ git：cwd 的分支 + 脏文件数（15s TTL 缓存，execFileSync 免注入）
//   ④ tokens/模型：整文件 usage 统计按 (mtime,size) 缓存，文件没变零成本
// 发送/停止复用既有 /api/embed、/api/run/stop，这里不重复造轮子。
// 「完成待查看」水印在 localStorage（前端 cockpit.js），后端只标 lastKind 供判定。
const fs = require("fs");
const fsp = fs.promises;
const { execFileSync } = require("child_process");
const { getAllSessions } = require("../sessions");
const { tryJson, firstText, readLines } = require("../utils");
const { fileTokens } = require("../usage");
const { decompressAll } = require("../zstd");
const { json } = require("./helpers");

const TAIL_BYTES = 96 * 1024;   // 覆盖尾部几条大 tool_result / 长正文
const MAX_CARDS = 24;           // 一屏卡片上限（再多也没人看，纯耗 IO）
const DEFAULT_HOURS = 24;
const GIT_TTL_MS = 15000;
const DSH_DECOMP_MAX = 6 * 1024 * 1024; // 超过 6MB 的 dsh 包不整体解压
const STAT_MAX = 300;

// ---- 文件级统计缓存（tokens + model）：key=file，mtime/size 变了才重算 ----
const STAT = new Map();
async function fileStat(s) {
  const hit = STAT.get(s.file);
  if (hit && hit.mtime === s.mtime && hit.size === s.size) return hit;
  let tokens = null, model = "";
  if (["claude", "codex", "pi"].includes(s.tool)) {
    // 走 usage.js 的文件级 token 缓存：与用量页共用，谁先扫过另一个就零成本
    try { tokens = await fileTokens(s); } catch {}
  }
  try {
    const head = await readLines(s.file, 120);
    for (const l of head) {
      const o = tryJson(l);
      if (!o) continue;
      if (s.tool === "codex" && o.type === "session_meta" && o.payload && o.payload.model) {
        model = String(o.payload.model); break;
      }
      if (s.tool === "claude" && o.message && o.message.model) {
        model = String(o.message.model); break;
      }
      if (s.tool === "pi" && o.message && o.message.model) {
        model = String(o.message.model); break;
      }
    }
  } catch {}
  const cur = { mtime: s.mtime, size: s.size, tokens, model };
  if (STAT.size >= STAT_MAX) STAT.delete(STAT.keys().next().value);
  STAT.set(s.file, cur);
  return cur;
}

// ---- git 信息缓存 ----
const GITC = new Map(); // cwd -> { ts, val }
function gitInfo(cwd) {
  if (!cwd) return null;
  try { if (!fs.statSync(cwd).isDirectory()) return null; } catch { return null; }
  const c = GITC.get(cwd);
  if (c && Date.now() - c.ts < GIT_TTL_MS) return c.val;
  let val = null;
  try {
    const opt = { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] };
    const branch = execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], opt).trim();
    const st = execFileSync("git", ["-C", cwd, "status", "--porcelain"], opt);
    const dirty = st ? st.split("\n").filter(Boolean).length : 0;
    if (branch) val = { branch: branch.slice(0, 40), dirty };
  } catch {} // 非 git 仓库 / git 缺失：静默 null
  if (GITC.size > 60) GITC.delete(GITC.keys().next().value);
  GITC.set(cwd, { ts: Date.now(), val });
  return val;
}

// ---- 尾部读取：普通 jsonl 直接 seek 尾块；dsh 多帧 zstd 整体解压取尾 ----
async function tailText(s) {
  if (s.tool === "hermes") return "";
  try {
    if (s.tool === "dsh") {
      if (s.size > DSH_DECOMP_MAX) return "";
      const buf = decompressAll(await fsp.readFile(s.file));
      return buf.toString("utf8").slice(-TAIL_BYTES);
    }
    const fh = await fsp.open(s.file, "r");
    try {
      const len = Math.min(TAIL_BYTES, s.size);
      if (len <= 0) return "";
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, s.size - len);
      let text = buf.toString("utf8");
      if (s.size > len) text = text.slice(text.indexOf("\n") + 1); // 掐掉被截断的首行
      return text;
    } finally { await fh.close().catch(() => {}); }
  } catch { return ""; }
}

// ---- 各家 jsonl 尾部 → 最近动作行（时间正序，最新在最后）----
function argHint(a) {
  if (!a || typeof a !== "object") return "";
  const v = a.cmd || a.command || a.file_path || a.path || a.pattern || a.url || a.notebook_path || "";
  if (v) return firstText(String(v), 64);
  try { return firstText(JSON.stringify(a), 64); } catch { return ""; }
}
function contentBlocks(content, out, push) {
  if (!Array.isArray(content)) return;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "tool_use") push(out, "tool", `${b.name || "?"}(${argHint(b.input || b.arguments)})`);
    else if (b.type === "text" && b.text) push(out, "say", firstText(b.text, 90));
    else if (b.type === "output_text" && b.text) push(out, "say", firstText(b.text, 90));
    else if (b.type === "thinking" && b.thinking) push(out, "think", firstText(b.thinking, 80));
    else if (b.type === "reasoning" && b.text) push(out, "think", firstText(b.text, 80));
  }
}
const pushLine = (out, k, s) => { if (s) out.push({ k, s }); };

function tailActions(tool, text, max = 8) {
  if (!text) return [];
  const lines = text.split("\n");
  const out = []; // 倒序收集，最后反转回时间正序
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const l = lines[i];
    if (!l || l[0] !== "{") continue;
    const o = tryJson(l);
    if (!o) continue;
    const m = o.message;
    if (tool === "codex") {
      const p = o.payload || {};
      // codex 的 wait（cell 轮询）是纯噪声，不展示
      if (p.type === "function_call" && p.name !== "wait") pushLine(out, "tool", `${p.name || "?"}(${argHint(tryJson(p.arguments) || {})})`);
      else if ((p.type === "message" || p.type === "response_item") && p.role === "assistant") contentBlocks(p.content, out, pushLine);
      else if (p.type === "reasoning" && Array.isArray(p.summary)) { for (const sv of p.summary) pushLine(out, "think", firstText(sv.text || sv, 80)); }
    } else if (m && (m.content || m.role)) {
      if (m.role === "assistant") {
        if (typeof m.content === "string") pushLine(out, "say", firstText(m.content, 90));
        else contentBlocks(m.content, out, pushLine);
        if (m.thinking) pushLine(out, "think", firstText(m.thinking, 80));
      } else if (m.role === "user" && typeof m.content === "string" && !/^\s*[<{[]/.test(m.content)) {
        pushLine(out, "ask", firstText(m.content, 70));
      } else if (m.role === "user" && Array.isArray(m.content)) {
        for (const b of m.content) if (b && b.type === "text") pushLine(out, "ask", firstText(b.text || "", 70));
      }
      if (out.length < max && o.type === "tool_use") pushLine(out, "tool", `${o.name || "?"}(${argHint(o.input || o.arguments)})`);
    } else if (o.type === "tool_use") pushLine(out, "tool", `${o.name || "?"}(${argHint(o.input || o.arguments)})`);
    else if (o.type === "thinking" && o.text) pushLine(out, "think", firstText(o.text, 80));
    else if (o.role === "user" && typeof o.content === "string") pushLine(out, "ask", firstText(o.content, 70));
    else if (o.role === "assistant" && typeof o.content === "string") pushLine(out, "say", firstText(o.content, 90));
  }
  return out.reverse();
}

// ---- 组装 ----
async function build(hours) {
  const all = await getAllSessions(false);
  const runs = require("../embed/runs");
  // running 索引：file 优先（跨设备一致），id 兜底
  const running = new Map();
  for (const r of runs.list()) {
    if (r.state !== "running") continue;
    if (r.meta.file && !running.has(r.meta.file)) running.set(r.meta.file, r);
    if (r.meta.id && !running.has("id:" + r.meta.id)) running.set("id:" + r.meta.id, r);
  }
  const runOf = (s) => running.get(s.file) || (s.id ? running.get("id:" + s.id) : null) || null;

  const cut = Date.now() - hours * 3600000;
  let pick = all.filter((s) => s.mtime >= cut || runOf(s));
  pick.sort((a, b) => (runOf(b) ? 1 : 0) - (runOf(a) ? 1 : 0) || b.mtime - a.mtime);
  pick = pick.slice(0, MAX_CARDS);

  // 简单并发池：卡片 IO（tail + 整文件 usage）并发 4，避免大列表首刷卡顿
  const cards = new Array(pick.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= pick.length) return;
      const s = pick[i];
      const run = runOf(s);
      const text = await tailText(s);
      const actions = tailActions(s.tool, text);
      const st = await fileStat(s);
      cards[i] = {
        tool: s.tool, id: s.id, file: s.file, cwd: s.cwd || "", title: s.title || "",
        mtime: s.mtime, size: s.size,
        status: run ? "running" : (Date.now() - s.mtime < 5 * 60000 ? "active" : "idle"),
        runId: run ? run.runId : "",
        startedAt: run ? run.startedAt : 0,
        actions,
        lastKind: actions.length ? actions[actions.length - 1].k : "",
        tokens: st.tokens && (st.tokens.in + st.tokens.out) ? st.tokens : null,
        model: st.model || "",
        git: gitInfo(s.cwd),
      };
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  const runningN = cards.filter((c) => c && c.status === "running").length;
  return { generatedAt: Date.now(), hours, cards: cards.filter(Boolean), running: runningN };
}

async function handle(req, res, u) {
  if (u.pathname !== "/api/cockpit") return false;
  const hours = Number(u.searchParams.get("hours")) || DEFAULT_HOURS;
  try { return json(res, 200, await build(Math.min(Math.max(hours, 1), 720))); }
  catch (e) { return json(res, 500, { error: String(e.message || e) }); }
}

module.exports = { handle };
