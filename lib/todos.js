// 待办提取（借鉴 Antumi 的「会话里的待办」）：
// 启发式扫描各会话 assistant 正文里的「要你之后处理的事」，跨会话汇总成清单。
// 勾选状态持久化到 ~/.config/opensession/todos.json（只存状态，条目每次重扫生成，
// 用「会话文件+命中位置哈希」做稳定键，源会话删了条目自然消失）。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { getAllSessions } = require("./sessions");
const { loadMsgs } = require("./search");
const { HOME } = require("./config");

const TODO_FILE = path.join(HOME, ".config", "opensession", "todos.json");

/* 待办信号词。两类：
   1. 明确指向用户的动作请求（需要你确认 / 请你 / 等你…）
   2. 后续事项陈述（待你验证 / 建议后续 / 下一步需要 / 上线前要…）
   误报可接受——清单本身可勾选/忽略，宁多勿漏。但必须**短**：命中长句时只留包含关键词
   的那一行，而不是整段。 */
const SIGNALS = [
  /需要(你|您)(来|去)?(确认|决定|提供|补充|检查|验证|处理|拍板|审批)/,
  /请(你|您)(确认|检查|验证|提供|补充|审阅|过目|决定)/,
  /等(你|您)(确认|回复|提供|验证|拍板)/,
  /待(你|您)(验证|确认|测试|检查)/,
  /建议(你|您|后续|稍后)/,
  /下一步(需要|建议|是)/,
  /(上线|发布|合并|交付)前(需要|要|得|必须)/,
  /还(需|需要|要)(你|您)/,
  /你(需要|要|得)(先|确认|检查|提供|验证)/,
  /\bTODO\b(?!\s*[:：]\s*$)/,
  /⚠️?\s*(需要|待|未)\s*(人工|手动|用户)/,
];

/* 从一条消息里抽出所有命中的「行」。
   assistant 正文常是长 markdown，整段塞进清单没法用 —— 按行切，
   只保留命中信号词的行（含列表项 `- xxx`），单条最长 160 字。 */
function extractLines(text) {
  const out = [];
  for (const raw of String(text || "").split("\n")) {
    const line = raw.replace(/^[\s>*\-+#\d.、:：]+/, "").trim();
    if (!line || line.length > 400) continue;
    if (SIGNALS.some((re) => re.test(line))) {
      out.push(line.length > 160 ? line.slice(0, 160) + "…" : line);
    }
  }
  return out;
}

// 稳定键：文件路径 + 消息序号 + 文本哈希（截断后取 10 位）
function todoKey(file, i, text) {
  return crypto.createHash("sha1")
    .update(file + "\u0000" + i + "\u0000" + text).digest("hex").slice(0, 10);
}

function loadStates() {
  try {
    return JSON.parse(fs.readFileSync(TODO_FILE, "utf8"));
  } catch { return {}; }
}

function saveStates(map) {
  try {
    fs.mkdirSync(path.dirname(TODO_FILE), { recursive: true });
    fs.writeFileSync(TODO_FILE, JSON.stringify(map));
  } catch { /* 写失败不阻塞查询：状态丢了可以重新勾 */ }
}

/* 主扫描。done 的条目默认不返回（已完成就从清单消失），
   加 withDone=1 可看全量。ignore 状态（用户手动忽略）同样过滤。
   慢点全在逐会话 loadMsgs（解析正文）：命中 search.js 的 (mtime,size) 缓存时零成本，
   未命中时走 4 并发池（与 cockpit/usage 同一套路）——原先串行，
   数百会话首扫要 6s+，并发后压到亚秒级。超过 limit 的 3 倍即停止领新任务。 */
async function scanTodos({ withDone = false, tool = "all", limit = 300 } = {}) {
  const states = loadStates();
  const all = await getAllSessions(false);
  const pick = tool === "all" ? all : all.filter((s) => s.tool === tool);
  const perSession = new Array(pick.length);
  let cursor = 0;
  let seen = 0; // 已产出的候选条目数（含将被过滤的 done/ignored）
  async function worker() {
    for (;;) {
      if (seen >= limit * 3) return; // 够了就别再解析新会话
      const i = cursor++;
      if (i >= pick.length) return;
      const s = pick[i];
      let msgs;
      try { msgs = await loadMsgs(s); } catch { continue; }
      const found = [];
      for (let j = 0; j < msgs.length; j++) {
        const m = msgs[j];
        if (m.role !== "assistant" || !m.text) continue;
        for (const line of extractLines(m.text)) {
          found.push({ s, j, line, time: m.time || "" });
          seen++;
        }
      }
      perSession[i] = found;
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);

  const items = [];
  for (const found of perSession) {
    if (!found) continue;
    for (const f of found) {
      const k = todoKey(f.s.file, f.j, f.line);
      const st = states[k];
      if (st && !withDone && (st.done || st.ignored)) continue;
      items.push({
        key: k, text: f.line,
        session: { file: f.s.file, tool: f.s.tool, id: f.s.id, title: f.s.title, cwd: f.s.cwd },
        msgIndex: f.j, time: f.time,
        done: !!(st && st.done), ignored: !!(st && st.ignored),
        doneAt: (st && st.doneAt) || "",
      });
    }
  }
  // 未完成在前，其余按会话时间倒序
  items.sort((a, b) => (a.done - b.done) || String(b.time).localeCompare(String(a.time)));
  const truncated = items.length > limit;
  return { items: items.slice(0, limit), total: items.length, truncated };
}

/* 改状态。键可能因会话文件被删/重写而失效——找不到就静默创建条目状态，
   下次扫描该键若不再命中，状态自然成为孤儿（todos.json 里留着无害，量小）。 */
function setTodoState(key, patch) {
  if (!key || key.length > 40) throw new Error("bad key");
  const states = loadStates();
  const cur = states[key] || {};
  if (typeof patch.done === "boolean") {
    cur.done = patch.done;
    cur.doneAt = patch.done ? new Date().toISOString() : "";
  }
  if (typeof patch.ignored === "boolean") cur.ignored = patch.ignored;
  states[key] = cur;
  saveStates(states);
  return { ok: true, state: cur };
}

module.exports = { scanTodos, setTodoState };
