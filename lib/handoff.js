// 会话移交（借鉴 Antumi 的「会话导入/续接」）：
// 把任意 Agent 的会话压缩成一份**自包含**交接简报，配合目标 CLI 的新会话命令，
// 实现 Claude Code ↔ Codex ↔ Pi ↔ Hermes ↔ dsh 跨工具续接。
// 简报是纯文本：目标 Agent 不需要能读源会话文件，粘贴即可继续。
const path = require("path");
const { parseSession } = require("./parsers");
const { NEW_CMDS } = require("./terminal");

// 单轮正文最多留多少字：交接要看的是「说了什么、做到哪」，不是全文回放。
// 实测单条消息最长 2 万字（parsers 已截），12 轮全留会让简报没法读。
const TURN_TEXT_CHARS = 900;
// 默认取最近几轮（一问一答算一轮）
const DEFAULT_TURNS = 12;
// 涉及文件最多列多少个
const MAX_FILES = 30;

/* 从消息正文 / 工具 chip 里抓文件路径。
   toolHint 的摘要本身带 file_path / 命令原文（70 字），正文里 Agent 也常提到路径，
   两路都扫。只认「像路径」的串：以 / ~ ./ 开头且含 /，或 xxx.ext 形式的相对路径。
   不做存在性校验——交接简报里列的是「会话中提到过的」，原机器外可能已不存在。 */
// 中段不允许空格：否则 "in /home/liu/foo dir" 会把后面那个英文词一起吞进来。
// 带空格的目录名极少出现在会话正文里，宁可漏抓不可错抓。
const ABS_RE = /(?:~|\.{1,2})?\/[\w.@+-]+(?:\/[\w.@+\-]*[\w.@+-])?/g;
const EXT_RE = /[\w.-]+\.(?:js|ts|tsx|jsx|py|go|rs|java|kt|c|h|cpp|md|json|ya?ml|toml|sh|css|html|sql|proto)\b/g;

const NOISE = [
  /^\/proc\b/, /^\/sys\b/, /^\/dev\b/, /^\/tmp\b/,
  /node_modules/, /\.git\//, /^\.$/, /^\.\.$/, /^\/+$/,
];

function collectFiles(msgs) {
  const seen = new Map(); // 归一后路径 → 出现次数（次数高的更可能是核心文件）
  const push = (raw) => {
    let p = String(raw || "").trim().replace(/[,;:)（）】\]`'"]+$/, "");
    if (!p || p.length > 240) return;
    if (NOISE.some((re) => re.test(p))) return;
    // 去掉行号尾巴（src/foo.js:44 → src/foo.js）
    p = p.replace(/:\d+(?::\d+)?$/, "");
    if (!/[\/.]/.test(p)) return;
    seen.set(p, (seen.get(p) || 0) + 1);
  };
  for (const m of msgs) {
    if (m.text) for (const mt of m.text.match(ABS_RE) || []) push(mt);
    if (m.tool) for (const mt of m.tool.match(ABS_RE) || []) push(mt);
    if (Array.isArray(m.toolFull)) {
      for (const f of m.toolFull) {
        if (!f || typeof f.body !== "string") continue;
        // 工具原文首行往往就是路径本身（Read/Edit 单参数）
        push(f.body.split("\n")[0].trim());
        for (const mt of f.body.match(EXT_RE) || []) push(mt);
      }
    }
  }
  return Array.from(seen.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_FILES)
    .map(([p]) => p);
}

/* 按轮次切分：一条 user 开一轮，其后所有 assistant 归入该轮。
   取最近 N 轮——交接关心「最近在干什么」，早期寒暄没有信息量。 */
function recentTurns(msgs, n) {
  const turns = [];
  let cur = null;
  for (const m of msgs) {
    if (m.sidechain) continue; // 子代理旁路不进简报
    if (m.role === "user") {
      cur = { user: m.text || "", assts: [] };
      turns.push(cur);
    } else if (cur) {
      if (m.text) cur.assts.push(m.text);
      else if (m.tool) cur.assts.push("（执行了 " + m.tool + "）");
    }
  }
  return turns.slice(-n);
}

function clip(s, n) {
  s = String(s || "").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/* 组装简报：头部（项目/进度定位）+ 最近对话 + 关键文件 + 续接说明。
   自包含原则（见对话交接指南）：接手者看不到本会话，所有关键约束必须写进来。 */
async function buildHandoff({ file, tool, title, cwd, id, turns }) {
  const msgs = await parseSession(file, tool);
  const t = recentTurns(msgs, Math.min(40, Math.max(1, turns || DEFAULT_TURNS)));
  const files = collectFiles(msgs);

  const L = [];
  L.push("# 会话交接简报");
  L.push("");
  L.push(`- 来源工具：${tool}${id ? "（会话 " + String(id).slice(0, 12) + "…）" : ""}`);
  L.push(`- 项目目录：${cwd || "(未知)"}`);
  if (title) L.push(`- 会话标题：${clip(title, 100)}`);
  const first = msgs[0] && msgs[0].time, last = msgs[msgs.length - 1] && msgs[msgs.length - 1].time;
  if (first && last) L.push(`- 活跃时间：${String(first).slice(0, 16)} → ${String(last).slice(0, 16)}`);
  L.push(`- 原文存档：${file}`);
  L.push("");
  L.push("## 最近在做什么（最后 " + t.length + " 轮）");
  L.push("");
  for (const [i, turn] of t.entries()) {
    L.push(`### 轮 ${i + 1} — 用户`);
    L.push(clip(turn.user, TURN_TEXT_CHARS) || "（无文字）");
    if (turn.assts.length) {
      L.push("");
      L.push("**助手**：" + clip(turn.assts.join("\n\n"), TURN_TEXT_CHARS * 2));
    }
    L.push("");
  }
  if (files.length) {
    L.push("## 会话中涉及的文件（按提及频次）");
    L.push("");
    for (const f of files) L.push("- " + f);
    L.push("");
  }
  L.push("## 续接要求");
  L.push("");
  L.push("1. 先复述你理解的任务目标与当前进度，再等我确认。");
  L.push("2. 上面的「关键文件」请先读再动手，不要凭摘要臆测实现。");
  L.push("3. 本简报之外的历史细节无法迁移；遇到不确定的约束，直接问我。");

  const briefing = L.join("\n");

  // 各目标工具的启动命令（同一 cwd 新会话，简报粘贴为首条消息）
  const commands = {};
  for (const [t2, cmd] of Object.entries(NEW_CMDS)) {
    if (t2 === tool) continue;
    commands[t2] = {
      cmd,
      cwd: cwd || "",
      label: cmd + "   # 进入后粘贴下面的简报",
    };
  }

  return {
    ok: true,
    briefing,
    commands,
    meta: {
      source: tool, turns: t.length, files: files.length,
      chars: briefing.length, msgCount: msgs.length,
      sessionName: title || path.basename(file),
    },
  };
}

module.exports = { buildHandoff };
