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
const { execFileSync } = require("child_process");

const IS_POSIX = process.platform !== "win32";

// 返回占用者列表 [{pid, cmd}]（已剔除自身与不相关进程）；
// null = 无法判定（非 POSIX / lsof 缺失 / 执行出错）
function fileHolders(file, tool) {
  if (!IS_POSIX || !file || !tool) return null;
  let out;
  try {
    out = execFileSync("lsof", ["-F", "pc", "--", file], {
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

// 有同类 agent 占用时返回给用户看的说明，否则返回 ""
function occupancyNotice(tool, file) {
  let hs;
  try { hs = fileHolders(file, tool); } catch { return ""; }
  if (!hs || !hs.length) return "";
  const who = hs.map((h) => h.cmd + "（pid " + h.pid + "）").join("、");
  return "该会话文件正被另一个 " + tool + " 进程占用：" + who +
    "——通常是 VSCode 插件或另一个终端还开着它。在它释放之前，" +
    "页面内继续对话的消息不会写入会话（发了也看不到）。" +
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

module.exports = { fileHolders, occupancyNotice, killHolders };
