// Codex CLI 会话扫描：~/.codex/sessions/**/*.jsonl
// 命名索引 ~/.codex/session_index.jsonl: id -> 最近 thread_name
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { HOME, EMPTY_TITLE } = require("../config");
const { walk, readLines, tryJson, textFromContent, isInject, cleanTitle } = require("../utils");
const { providerFromMeta, readIndexedProviders, resumeCommand } = require("../codex-resume");

const CODEX_NAMES = (() => {
  const m = {};
  // 主 home + providers 影子 home（多账号隔离，见 lib/providers.js）的索引合并
  let homes;
  try { homes = require("../providers").homeDirs("codex"); } catch { homes = [path.join(HOME, ".codex")]; }
  for (const h of homes) {
    try {
      const idx = path.join(h, "session_index.jsonl");
      for (const l of fs.readFileSync(idx, "utf8").split("\n")) {
        const o = tryJson(l);
        if (o && o.id && o.thread_name) m[o.id] = o.thread_name;
      }
    } catch {}
  }
  return m;
})();

// 扫描时最多读这么多行来找 id / 标题 / 是否有正文
const SCAN_MAX_LINES = 400;
// 并发读文件的上限（兜底：无标题的空壳文件要读满 SCAN_MAX_LINES 才能定性）
const SCAN_CONCURRENCY = 8;

// 边读边判定：id + 标题通常在头几行，命中立即断流，不再把 400 行（单行可达
// 数 MB）全读出来才解析。🔴 之前 readLines(file, 400) 先攒满再解析 + for 循环
// 的 break 只跳出内存数组 —— 实测 173 个文件白读 191MB，列表接口 2.3s 的大头。
function scanCodexHead(file) {
  return new Promise((resolve) => {
    const h = { id: "", cwd: "", title: "", hasBody: false, isSub: false, truncated: false };
    const stream = fs.createReadStream(file, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let n = 0, done = false;
    const finish = () => {
      if (done) return;
      done = true;
      rl.close();
      stream.destroy();
      resolve(h);
    };
    rl.on("line", (l) => {
      // 读满上限 → 后续内容未知，不能断定「无对话」；该行本身也照常解析
      if (++n >= SCAN_MAX_LINES) h.truncated = true;
      const o = tryJson(l);
      if (o) {
        // 🔴 只认第一条 session_meta。codex 0.171 起派生 subagent/fork 时，会把自己那条
        // session_meta 写在最前面（payload.id = 自己的 thread id，payload.session_id = 父会话），
        // 紧接着再把父会话的 session_meta 抄一遍。原来每遇一次就赋值 → 最后一条（父 id）胜出，
        // 18 个子代理文件全被标成父会话，列表里同一个 id 冒出十几条重复。
        if (o.type === "session_meta" && o.payload && !h.metaSeen) {
          h.metaSeen = true;
          const pl = o.payload;
          h.id = pl.id || pl.session_id || "";
          h.cwd = pl.cwd || "";
          h.modelProvider = providerFromMeta(pl);
          // source.subagent = 主代理派出去干活的分身，内容已经在父会话的工具调用里，
          // 单独列出来只会把列表刷满同名条目，默认不展示。
          // 只有 forked_from_id / parent_thread_id（用户主动 /fork 出来的真会话）不算子代理。
          if (pl.source && pl.source.subagent) h.isSub = true;
        }
        if (o.type === "response_item" && o.payload && o.payload.type === "message") {
          const role = o.payload.role;
          if (role === "user" || role === "assistant") {
            const t = textFromContent(o.payload.content);
            if (t && (role === "assistant" || !isInject(t))) {
              h.hasBody = true;
              if (!h.title && role === "user") h.title = t;
            }
          }
        }
      }
      if (h.id && h.title) return finish();
      if (h.truncated) return finish();
    });
    rl.on("close", finish); // EOF（不足上限就读完）
    rl.on("error", finish);
  });
}

// 解析单个文件 → 会话条目（解析不出 id 返回 null）
async function scanOne(file, providers) {
  const h = await scanCodexHead(file);
  if (!h.id) return null;
  const st = fs.statSync(file);
  // 没有任何正文且没读满上限 → 这是个空壳会话（常见于 codex exec 启动后立刻被中断）
  const empty = !h.hasBody && !h.truncated;
  return {
    tool: "codex", id: h.id, file, cwd: h.cwd || "",
    title: cleanTitle(
      h.title,
      CODEX_NAMES[h.id] || (empty ? EMPTY_TITLE : path.basename(file))
    ),
    empty, sub: h.isSub,
    mtime: st.mtimeMs, size: st.size,
    resumeCmd: resumeCommand(h.id, providers.get(h.id) || h.modelProvider),
  };
}

async function scanCodex() {
  // 主 home + 影子 home（多账号）的 sessions 全扫；每次现取，shadow home
  // 增删后无需重启服务
  let homes;
  try { homes = require("../providers").homeDirs("codex"); } catch { homes = [path.join(HOME, ".codex")]; }
  const files = homes.flatMap((h) => {
    const providers = readIndexedProviders(h);
    return walk(path.join(h, "sessions")).map((file) => ({ file, providers }));
  });
  const sessions = [];
  // 受控并发：SCAN_CONCURRENCY 个 worker 从共享游取任务，
  // 结果顺序无关紧要（聚合层统一按 mtime 排序）。
  let cursor = 0;
  async function worker() {
    while (cursor < files.length) {
      const { file, providers } = files[cursor++];
      try {
        const s = await scanOne(file, providers);
        if (s) sessions.push(s);
      } catch {}
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(SCAN_CONCURRENCY, files.length) }, worker)
  );
  return sessions;
}

module.exports = { scanCodex, CODEX_NAMES };
