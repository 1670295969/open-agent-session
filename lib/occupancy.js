// 会话文件占用检测：resume 之前先确认没有**同类 agent 进程**（VSCode 插件的
// app-server、另一个终端里的 CLI）还持有这个文件。
//
// 背景（2026-12-07 实测）：mater-org 会话在 VSCode Codex 插件里开着，
// app-server 对 rollout-*.jsonl 持有打开句柄（lsof 命中 cmd=codex）；
// 此时页面内 exec resume 虽然进程能起，但 on-request 审批被非交互模式
// 直接 reject，新消息根本不落盘 —— 前端重读磁盘后把本地回显覆盖，
// 用户看到的就是「发了消息但对话不显示」。与其让他对着幽灵会话纳闷，
// 不如在起跑前明确报出占用者进程，并引导用 fork 分身。
//
// 检测手段用 lsof：`lsof -F pc -- <file>` 精确输出持有进程
// （`p3405208` + `ccodex` 两行）。
//
// 误报控制：只认「命令行名包含当前工具名」的进程
// （codex 会话只被 codex 类进程挡）。tail -f / grep / 编辑器缓冲之类
// 恰好打开了文件的进程不算占用——它们不影响恢复。
//
// 平台边界：Windows 没有可用的 lsof 等价物（openfiles 需管理员且难解析），
// 返回 "" 表示「无法检测」，调用方静默放行——误报阻塞比漏报更糟。
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const IS_POSIX = process.platform !== "win32";

// codex 真正的互斥单位不是 rollout 文件，而是 `~/.codex/thread-writer-locks/<id>.lock`
// ——VSCode Codex 插件的 app-server 守护进程会长期持有它在 VSCode 里打开过的每个
// 会话的写锁（flock）。此时 rollout 文件本身没有进程打开（codex 追加即关），
// 只 lsof rollout 会漏判：opensession 报「没占用」，而 codex TUI 自己弹
// 「This conversation is open in another app」——这正是 BOSS 遇到的错位。
// 从 rollout 文件名尾部取 thread uuid（rollout-<时间>-<uuid>.jsonl），映射到锁文件。
function codexLockFile(file) {
  const base = path.basename(String(file || ""));
  const m = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
  if (!m) return "";
  const p = path.join(os.homedir(), ".codex", "thread-writer-locks", m[1] + ".lock");
  try { return fs.existsSync(p) ? p : ""; } catch { return ""; }
}

// 返回占用者列表 [{pid, cmd}]（已剔除自身与不相关进程）；
// null = 无法判定（非 POSIX / lsof 缺失 / 执行出错）
function fileHolders(file, tool) {
  if (!IS_POSIX || !file || !tool) return null;
  // codex：把写锁文件一并纳入探测（锁持有者才是真占用者）。
  const probe = [file];
  if (tool === "codex") { const lk = codexLockFile(file); if (lk) probe.push(lk); }
  let out;
  try {
    out = execFileSync("lsof", ["-F", "pc", "--", ...probe], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (e) {
    // lsof 退出码 1 = 没有进程打开该文件（正常空结果）；
    // 其它失败（未安装、超时）一律视为无法检测，不能因此阻塞恢复。
    if (e && e.status === 1) return [];
    return null;
  }
  const holders = [];
  let cur = null;
  for (const line of String(out).split("\n")) {
    // lsof -F 每行一条记录：`p<pid>` 开新组，紧跟的 `c<cmd>` 属于该组。
    if (line.startsWith("p")) { cur = { pid: Number(line.slice(1)), cmd: "" }; continue; }
    if (line.startsWith("c") && cur) {
      cur.cmd = line.slice(1);
      // 同类 agent 才算占用（codex 的 app-server 命令名也是 codex）；
      // 同一进程开多个 fd 时 lsof 会重复 p/c 组，按 pid 去重。
      if (cur.cmd && cur.pid && cur.pid !== process.pid && cur.cmd.includes(tool) &&
          !holders.some((h) => h.pid === cur.pid)) {
        holders.push(cur);
      }
      cur = null;
    }
  }
  return holders;
}

// 占用者里是否有 codex 常驻 app-server（VSCode 插件宿主）：它持有写锁，
// 即使关掉本页会话窗口，只要 VSCode 里还开着这个对话，锁就一直在。
// 前端据此给「接管会先结束该服务」的专门说明（与 occupancyNotice 同判据）。
function holdersDaemon(tool, holders) {
  if (tool !== "codex" || !Array.isArray(holders)) return false;
  return holders.some((h) => {
    try { return fs.readFileSync(`/proc/${h.pid}/cmdline`, "utf8").includes("app-server"); } catch { return false; }
  });
}

// 有同类 agent 占用时返回给用户看的说明，否则返回 ""
// excludePids：这些 pid 不算占用者（调用方传本服务自己回合的子进程 pid ——
// 页面内跑同一会话时，那个 agent 进程是我们自己起的，不是「外部占用」）。
function occupancyNotice(tool, file, excludePids) {
  let hs;
  try { hs = fileHolders(file, tool); } catch { return ""; }
  if (hs && excludePids && excludePids.size) hs = hs.filter((h) => !excludePids.has(h.pid));
  if (!hs || !hs.length) return "";
  const who = hs.map((h) => h.cmd + "（pid " + h.pid + "）").join("、");
  const daemon = holdersDaemon(tool, hs);
  const daemonNote = daemon
    ? "\n占用者是 Codex 后台服务（VSCode 插件宿主）：它持有该会话的写锁，" +
      "即使你关掉了本页的会话窗口，只要 VSCode 里还开着这个对话，锁就一直在。" +
      "接管会先结束该服务进程（VSCode 插件会自动重启它，但重启后不再锁本会话）；" +
      "或在 VSCode 里关掉对应会话标签后按 r 重试。\n"
    : "";
  return "该会话正被另一个 " + tool + " 进程占用：" + who +
    daemonNote +
    "——在它释放之前，页面内继续对话的消息不会写入会话（发了也看不到）。" +
    "可直接点顶栏「恢复 → ⚡ 关闭原会话并接管」结束那边的进程再接续；" +
    "或点「⋯ → 🍴 分身继续」——从当前进度分叉一个新会话，两边互不影响。";
}

// ps 现查进程当前命令行（comm 是截断名，完整 cmdline 能识别 VSCode 插件宿主
// 之类 comm 不含工具名的情况）。读不到返回 ""（进程已退出 / 无权限）。
function procCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch { return ""; }
}

/* 关闭原有对话：把占用该会话文件的同类 agent 进程结束掉。
   「关闭原会话再接管」是用户在前端明确确认后的动作，不是自动策略，
   所以这里允许 kill —— 但分寸仍然收紧：
   ① 只杀 fileHolders 认出来的同类 agent（lsof 持句柄 + 命令名匹配），
      顺带的窗口进程（gnome-terminal 宿主）不动，只结束 CLI 本体；
   ② kill 前用 ps/cmdline 复核命令名仍含工具名 —— PID 复用是真实风险，
      1.5 秒里原进程可能已退出、号被别的程序领走；
   ③ 先 SIGTERM 给它落盘/收尾的机会，等 ~1.6s 复查仍存活才 SIGKILL。
   返回 [{pid, cmd, how}]，how: "term" | "kill" | "gone"（已自己退出） | "skip"（复核不符） */
async function killHolders(file, tool) {
  const hs = fileHolders(file, tool);
  if (!hs) return { error: "无法检测占用进程（平台不支持或 lsof 不可用）", killed: [] };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const results = [];
  for (const h of hs) {
    let cmdNow = procCmdline(h.pid);
    if (!cmdNow) { results.push({ pid: h.pid, cmd: h.cmd, how: "gone" }); continue; }
    if (!cmdNow.includes(tool) && !h.cmd.includes(tool)) {
      results.push({ pid: h.pid, cmd: h.cmd, how: "skip" }); continue;
    }
    try { process.kill(h.pid, "SIGTERM"); } catch { results.push({ pid: h.pid, cmd: h.cmd, how: "gone" }); continue; }
    await sleep(1200);
    cmdNow = procCmdline(h.pid);
    const alive = cmdNow && (cmdNow.includes(tool) || h.cmd.includes(tool));
    if (!alive) { results.push({ pid: h.pid, cmd: h.cmd, how: "term" }); continue; }
    try { process.kill(h.pid, "SIGKILL"); } catch {}
    await sleep(400);
    results.push({ pid: h.pid, cmd: h.cmd, how: procCmdline(h.pid) ? "stuck" : "kill" });
  }
  return { killed: results };
}

module.exports = { fileHolders, occupancyNotice, holdersDaemon, killHolders, openAgentSessions, killByPid };

// ==================== 未关闭会话批量反扫 ====================
// 背景：会话恢复后 CLI 进程挂在终端/插件里不退出，时间一长堆积大量
// 「还开着」的会话——它们持着文件句柄或随时可能追加写，新恢复会互相踩。
// 需要一个总览：哪些会话现在有活着的 agent 进程持有，在哪、开了多久。
//
// 三路信号（成本从低到高，合并去重）：
//  ① ps 命令行：`codex resume --no-daemon <id>` / `claude --resume <id>` /
//     `pi --session "<file>"` / `dsh --session-id <id>` / `hermes -r <id>`
//     ——直接命中会话 id，零歧义。
//  ② lsof 目录递归：一次调用覆盖五家根目录（实测 ~1.1s），命中 fd 锁
//     持有者（VSCode 插件 app-server 场景；codex CLI 是追加即关不持句柄，
//     靠①③补）。注意：codex 裸进程实测只持 logs_2.sqlite 不持 rollout。
//  ③ 裸进程启发式：无 resume 参数的交互进程（直接 `codex` 启动），
//     用 /proc/pid/cwd + 进程启动时刻 ≈ 会话文件 mtime 时间窗匹配推断，
//     标 how:"cwd"（置信度低，UI 显示「疑似」）。
// 另外合并本页面体系在跑的 embedded run（runs.list state=running），
// 它们也是「未关闭」，但关闭方式是 runs.stop 而非 kill。
//
// 平台边界：Windows 无 ps/lsof/proc → 返回 { unsupported:true }，前端降级提示。

const TOOL_PROCS = { codex: "codex", claude: "claude", pi: "pi", hermes: "hermes", dsh: "dsh" };

// 会话根目录（与 scanners 保持一致；pi 支持环境变量覆盖）
function sessionRoots() {
  const HOME = os.homedir();
  const dirs = [
    path.join(HOME, ".claude", "projects"),
    path.join(HOME, ".codex", "sessions"),
    // codex 写锁目录：VSCode 插件 app-server 只持锁文件不持 rollout 句柄，
    // 不扫这里的话「未关闭会话」面板会漏掉它（2026-12-09 误报事故根因）。
    path.join(HOME, ".codex", "thread-writer-locks"),
    process.env.PI_CODING_AGENT_SESSION_DIR || path.join(HOME, ".pi", "agent", "sessions"),
    path.join(HOME, ".hermes", "sessions"),
    path.join(HOME, ".hermes", "webui", "sessions"),
    path.join(HOME, ".dsh", "sessions"),
  ];
  return dirs;
}

// 从进程命令行提取目标会话（命中返回 {id|file}，否则 null）
function parseSessionArg(cmdline) {
  let m = cmdline.match(/codex\s+resume\s+(?:--\S+\s+)*([0-9a-f]{8}-[0-9a-f-]{27,})/i);
  if (m) return { id: m[1] };
  m = cmdline.match(/--resume\s+([0-9a-f-]{36})/i);
  if (m) return { id: m[1] };
  m = cmdline.match(/--session(?:-id)?\s+"?([^"\s]+\.jsonl(?:\.zstd)?)"?/i);
  if (m) return { file: m[1] };
  m = cmdline.match(/--session-id\s+(\S+)/i);
  if (m) return { id: m[1] };
  m = cmdline.match(/hermes\s+-r\s+(\S+)/i);
  if (m) return { id: m[1] };
  return null;
}

// 命令行首段（可执行路径）判断属于哪家工具；只认 basename 精确匹配，
// 避免把 node xxx.js、grep codex 之类误算。
function toolOfArgs(args) {
  const first = args.trim().split(/\s+/)[0] || "";
  const base = path.basename(first);
  for (const [tool, name] of Object.entries(TOOL_PROCS)) {
    if (base === name) return tool;
  }
  return null;
}

// 会话「出生时刻」估计（裸进程时间窗匹配用）：
// codex 文件名自带创建时间 rollout-2026-12-08T18-52-33-<id>.jsonl，比 mtime 可靠
// （mtime 是最后写入，长会话会漂出窗口）；其它工具没有出生信息，退回 mtime。
function sessionBirth(s) {
  if (s.tool === "codex") {
    const m = String(s.file || "").match(/rollout-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/);
    if (m) { const t = Date.parse(m[1] + "T" + m[2] + ":" + m[3] + ":" + m[4]); if (!Number.isNaN(t)) return t; }
  }
  return s.mtime;
}

// 批量反扫主入口。sessions 传 getAllSessions() 结果，用于把进程关联回会话条目。
function openAgentSessions(sessions) {
  if (process.platform === "win32") return { unsupported: true, items: [] };
  const now = Math.floor(Date.now() / 1000);
  const procs = new Map(); // pid -> { tool, pid, etimes, how, id, file, cwd }

  // —— 信号①③：ps 全量进程表 ——
  let psOut = "";
  try {
    psOut = execFileSync("ps", ["-eo", "pid=,etimes=,args="], {
      encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
    });
  } catch { /* ps 不可用：退化为只有 lsof 信号 */ }
  for (const line of psOut.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]), etimes = Number(m[2]), args = m[3];
    if (pid === process.pid) continue;
    const tool = toolOfArgs(args);
    if (!tool) continue;
    // 僵尸进程（<defunct>）不算：已死，只是没人收尸
    if (args.includes("<defunct>")) continue;
    const hit = parseSessionArg(args);
    // codex app-server 常驻守护（VSCode 插件宿主）：它不专属某个会话，
    // 归为「后台服务」单独分组，不参与 cwd 时间窗匹配，避免噪声。
    const isDaemon = tool === "codex" && /\bapp-server\b/.test(args);
    procs.set(pid, {
      tool, pid, etimes, start: now - etimes,
      how: isDaemon ? "daemon" : hit ? "cmdline" : "bare", id: hit ? (hit.id || "") : "", file: hit ? (hit.file || "") : "",
    });
  }

  // —— 信号②：lsof 一次递归五家根目录（fd 锁持有者）——
  const roots = sessionRoots().filter((d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
  let lsofOk = true;
  if (roots.length) {
    try {
      // ⚠️ 递归必须用 +D（lsof 4.95 实测：`-- <dir>` 不递归目录、裸 dir 参数
      // 甚至可能挂住），`+D <dir>` 递归找目录下被打开的文件（~0.9s/两次）。
      // -F pcn：pid/cmd/name 三字段；p 行开新组，后续 c/n 行属于该组，
      // 同一 pid 多 fd 时 lsof 不重复 p 行 → 按当前组累积文件。
      const args = ["-F", "pcn"];
      for (const d of roots) args.push("+D", d);
      // ⚠️ 多 +D 时只要有任一目录无打开文件 lsof 就退出码 1（execFileSync 抛错），
      // 但其它目录的命中全在 e.stdout 里——必须捡回来，不能当「无结果」丢掉。
      let out = "";
      try {
        out = execFileSync("lsof", args, {
          encoding: "utf8", timeout: 8000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
        });
      } catch (e) {
        if (e && e.status === 1) out = String(e.stdout || "");
        else { lsofOk = false; out = ""; } // 其它失败（未安装、超时）= lsof 不可用
      }
      let cur = null;
      const flush = () => {
        if (!cur || !cur.pid || cur.pid === process.pid) return;
        const tool = Object.keys(TOOL_PROCS).find((t) => (cur.cmd || "").includes(t));
        if (!tool) return;
        // thread-writer-locks/<uuid>.lock 不是会话文件，反查成 uuid 才能关联回
        // 会话条目（daemon 只持锁不持 rollout 句柄，这是它唯一的归属信号）。
        // 一个 daemon 可同时持多把锁（VSCode 里开过多个会话）——逐把收集，
        // 关联阶段按锁展开成多行，不能只记最后一个。
        const lockIds = [];
        let plain = "";
        for (const f of cur.files) {
          const lm = f.match(/thread-writer-locks[\\/]+([0-9a-f-]{36})\.lock$/i);
          if (lm) lockIds.push(lm[1]);
          else if (!plain) plain = f;
        }
        const p = procs.get(cur.pid);
        if (p) {
          // 已在进程表里：lsof 信息补位（cmdline 没给文件但 fd 给了）
          if (!p.file && (plain || lockIds.length)) {
            p.file = plain;
            if (lockIds.length) p.lockIds = lockIds;
            if (p.how === "bare") p.how = "lsof";
          }
        } else {
          procs.set(cur.pid, {
            tool, pid: cur.pid, etimes: 0, start: 0, how: "lsof",
            id: lockIds[0] || "", file: plain, lockIds,
          });
        }
      };
      for (const line of out.split("\n")) {
        if (line.startsWith("p")) { flush(); cur = { pid: Number(line.slice(1)), cmd: "", files: [] }; continue; }
        if (!cur) continue;
        if (line.startsWith("c")) cur.cmd = line.slice(1);
        else if (line.startsWith("n") && cur.files.length < 64) cur.files.push(line.slice(1));
      }
      flush();
    } catch (e) {
      if (!e || e.status !== 1) lsofOk = false; // 退出码 1 = 无命中，正常；其它 = 不可用
    }
  }

  // —— 信号③：裸进程 cwd+时间窗匹配（置信度低，标「疑似」）——
  // 会话出生时刻（codex 取文件名时间戳，其余取 mtime）落在
  // [进程启动-30s, 启动+300s] 且 cwd 一致 → 取最接近启动时刻的一个。
  for (const p of procs.values()) {
    if (p.how !== "bare") continue;
    let best = null, bestGap = Infinity;
    try {
      const procCwd = fs.realpathSync(`/proc/${p.pid}/cwd`);
      const lo = (p.start - 30) * 1000, hi = (p.start + 300) * 1000;
      for (const s of sessions) {
        if (s.tool !== p.tool || !s.cwd) continue;
        let scwd; try { scwd = fs.realpathSync(s.cwd); } catch { scwd = s.cwd; }
        if (scwd !== procCwd) continue;
        const birth = sessionBirth(s);
        if (birth < lo || birth > hi) continue;
        const gap = Math.abs(birth - p.start * 1000);
        if (gap < bestGap) { best = s; bestGap = gap; }
      }
      if (!best) p.cwd = procCwd; // 匹配不到会话：退而展示进程工作目录
    } catch { /* 进程已退出 / 无权限 */ }
    if (best) { p.how = "cwd"; p.id = best.id; p.file = best.file; }
  }

  // —— 关联会话元信息（标题/文件）+ 同会话多进程合并 ——
  // daemon（VSCode 插件 app-server）可同时锁多个会话：按锁展开成多行，
  // 每行是「这个 daemon 正锁着的那个会话」，用户才能逐个接管/关闭。
  const byKey = new Map(); // 会话文件（或 pid 兑底）-> 行
  const addRow = (key, cur) => {
    const row = byKey.get(key);
    if (!row) { byKey.set(key, cur); return; }
    if (!row.pids.includes(cur.pid)) row.pids.push(cur.pid);
    // daemon 锁行并入更高置信行时保留「被插件锁住」标记（close/接管都要杀守护）
    if (cur.lockedByDaemon) row.lockedByDaemon = true;
    // 同会话多进程：保留置信度高的 how（cmdline > lsof > cwd > bare）与更全的元信息
    const rank = { cmdline: 4, lsof: 3, cwd: 2, bare: 1, daemon: 0 };
    if (rank[cur.how] > rank[row.how]) { row.how = cur.how; row.etimes = cur.etimes || row.etimes; }
    if (!row.title && cur.title) Object.assign(row, { title: cur.title, cwd: cur.cwd || row.cwd, empty: cur.empty });
  };
  for (const p of procs.values()) {
    // 多锁 daemon：逐锁关联回各自会话，各成一行。
    if (p.how === "daemon" && p.lockIds && p.lockIds.length) {
      for (const lid of p.lockIds) {
        const s = sessions.find((x) => x.tool === "codex" && (x.id === lid || x.fullId === lid));
        const key = (s && s.file) || ("codex#lock" + lid);
        addRow(key, {
          tool: "codex", pid: p.pid, pids: [p.pid], etimes: p.etimes, how: "daemon",
          file: s ? s.file : "", id: s ? s.id : lid,
          title: s ? s.title : "", cwd: s ? s.cwd : "", empty: s ? !!s.empty : false,
          lockedByDaemon: true,
        });
      }
      continue;
    }
    let s = null;
    if (p.file) s = sessions.find((x) => x.file === p.file);
    if (!s && p.id) s = sessions.find((x) => x.tool === p.tool && (x.id === p.id || x.fullId === p.id));
    const key = (s && s.file) || p.file || (p.tool + "#pid" + p.pid);
    addRow(key, {
      tool: p.tool, pid: p.pid, pids: [p.pid], etimes: p.etimes, how: p.how,
      file: s ? s.file : (p.file || ""), id: s ? s.id : (p.id || ""),
      title: s ? s.title : "", cwd: s ? s.cwd : (p.cwd || ""), empty: s ? !!s.empty : false,
    });
  }
  const out = Array.from(byKey.values()).sort((a, b) => b.etimes - a.etimes);
  return { unsupported: false, lsofOk, items: out };
}

// 按 pid 直杀（裸 resume 进程不持会话文件 fd，killHolders 的 lsof 路线杀不到）。
// 分寸与 killHolders 一致：kill 前复核 /proc/pid/cmdline 仍含工具名（防 PID 复用），
// SIGTERM 给落盘机会，1.2s 后仍存活才 SIGKILL。
async function killByPid(pid, tool) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  pid = Number(pid);
  if (!pid || !TOOL_PROCS[tool]) return { ok: false, error: "参数不合法" };
  let cmdNow = procCmdline(pid);
  if (!cmdNow) return { ok: true, how: "gone" };
  if (!cmdNow.includes(tool)) return { ok: false, error: "进程已不是 " + tool + "（PID 可能已被复用），未执行" };
  try { process.kill(pid, "SIGTERM"); } catch { return { ok: true, how: "gone" }; }
  await sleep(1200);
  cmdNow = procCmdline(pid);
  if (!cmdNow || !cmdNow.includes(tool)) return { ok: true, how: "term" };
  try { process.kill(pid, "SIGKILL"); } catch {}
  await sleep(400);
  return { ok: true, how: procCmdline(pid) ? "stuck" : "kill" };
}
