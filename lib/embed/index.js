// 单次 agent 运行：以回调形式吐出增量（页面内会话 SSE 与群聊引擎共用）
//
// 三种模式：
//   resume（默认）—— 接着已有会话跑一条消息，agent 去 adapters/ 里按工具分派
//   create        —— 跑完第一条消息后把新会话的 id / 文件路径交给 onCreated
//   fork          —— 从已有会话分叉出一个**新**会话再跑第一条消息：
//                     claude --fork-session / codex exec fork / pi --fork
//                     原会话一个字节都不动（实测三家都会生成新 id）。
//                     与 create 一样通过 onCreated 把新 id/file 交回去。
//                     dsh 没有 fork 能力，外层直接拦掉。
//
// 各工具的差异全在 adapters/：
//   claude: --resume <id> / --session-id <uuid>，-p --output-format stream-json
//   codex:  exec resume <id> - / exec --json -（都从 stdin 读 prompt）
//   pi:     --session <file> -p（新建时由服务端指定会话文件路径）
//   dsh:    --profile headless --json [--session-id <id>] -（消息走 stdin，
//           且必须在会话记录的 cwd 下执行，否则 dsh 会拒绝恢复）
//   hermes: 会话为只读存储，不支持运行，两个调用方都在外层拦掉
//
// 回调协议（调用方各自翻译成 SSE / 广播事件）：
//   onDelta(s) / onThink(s)   正文与思考增量 —— 两条通道绝不能混，
//                             思考会被前端塞进折叠块
//   onErr(s)                  错误（含超时终止、CLI 不存在等早退场景）
//   onCreated({tool,id,file}) 仅 create 模式；等落盘后带回真实路径
//   onEnd()                   一切终态后的收尾信号（恰好一次）
//
// 思考通道各家能给的东西差很多（2026-11-23 全部实测）：
//   claude —— 完整明文。assistant.message.content[].{type:"thinking",thinking}
//   dsh    —— 完整明文。{"type":"thinking","text":"…"}
//   codex  —— 只有一句摘要标题，需显式 -c model_reasoning_summary=detailed；
//             完整推理链在模型侧，CLI 不吐（见 adapters/codex.js）
//   pi     —— 拿不到。thinking 字段恒为空串，真内容封在
//             thinkingSignature.encrypted_content 里，需 provider 密钥才能解
//
// 跨平台：进程启动统一走 platform.spawnTool，它负责把 claude/codex 这类
// Windows 上的 .cmd shim 经 cmd.exe 转发（Node 18.20+ 直接 spawn .cmd 会 EINVAL）。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { HOME, EMBED_TIMEOUT_MS } = require("../config");
const { spawnTool, resolveCommand } = require("../platform");
const { invalidateSessions } = require("../sessions");
const { resolveCwd } = require("../cwd");
const { occupancyNotice } = require("../occupancy");
const { readSessionProvider } = require("../codex-resume");

const ADAPTERS = {
  claude: require("./adapters/claude"),
  codex: require("./adapters/codex"),
  pi: require("./adapters/pi"),
  dsh: require("./adapters/dsh"),
};

// 新建会话支持的工具（hermes 只读，排除）
const CREATABLE_TOOLS = ["claude", "codex", "pi", "dsh"];

// 落盘探测：CLI 退出和文件写完之间有延迟。
//
// 🔴 原来只等 2.5s（25×100ms），实测偏短：claude 新建会话偶尔要 3–5s 才把
// .jsonl 落盘，于是这里返回 `file: ""`，前端按路径匹配必然落空，页面就卡在
// 「已落盘 xxx」的草稿态 —— 没有输入栏、也打不开发送，看起来就是「新建后
// 发消息报错」。现在放到约 10s，前端还有一轮补偿重试（见 newmodal.js 的 afterCreate）。
//
// 间隔用递增退避而不是固定 100ms：codex / claude 的 locate() 是 walk 整个
// sessions 目录（实测几千个文件），每 100ms 扫一遍纯属浪费 CPU。
// 前几拍快（大概率立即命中），之后逐步拉长，总时长不变但扫描次数降到 1/4。
//
// 等不到也照常返回（id 已经有了），不把整个请求算失败。
function awaitSessionFile(adapter, state) {
  const GAPS = [100, 150, 250, 400, 600, 800];   // 累计约 10s（6 组跑满 22 拍）
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => {
      let hit = null;
      try { hit = adapter.locate(state); } catch { hit = null; }
      if (hit && hit.file && fs.existsSync(hit.file)) return resolve(hit);
      if (i >= 22) return resolve(hit || (state.id ? { id: state.id, file: "" } : null));
      const gap = GAPS[Math.min(Math.floor(i / 4), GAPS.length - 1)];
      i++;
      setTimeout(tick, gap);
    };
    tick();
  });
}

// 运行一次 agent 回合。返回 handle：{ kill(reason) }。
// 所有早退错误（消息为空 / 未知工具 / 目录非法 / CLI 缺失）统一走
// onErr + onEnd，调用方不需要 try/catch，也不会泄漏进程。
function runAgentTurn(o) {
  const tool = o.tool;
  const message = String(o.message || "");
  const create = !!o.create;
  const fork = !!o.fork;
  const onDelta = o.onDelta || (() => {});
  const onThink = o.onThink || (() => {});
  const onErr = o.onErr || (() => {});

  let ended = false;
  // 早期落盘通知（2026-12-08）：create/fork 回合过去只在回合结束（finish）
  // 才发 created —— 首轮动辄几分钟，期间侧栏一直挂「创建中」占位、页面切不
  // 进新会话，用户以为卡死。实测各家 CLI 在回合开始几秒内就把会话文件写出
  // 来（claude/codex/pi/dsh 都在 init/首条消息时落盘），所以进程存活后每 2s
  // 轻量 locate 一次，文件真实出现就立刻 onCreated + 失效会话缓存；回合结束
  // finish 再补一拍（内容一致则去重）。等不到就安静停掉，语义与旧版一致。
  let earlyTimer = null;
  let earlyCreated = null;
  const finish = async (extraErrText) => {
    if (ended) return;
    ended = true;
    if (earlyTimer) clearInterval(earlyTimer);
    if (extraErrText) onErr(extraErrText);
    if (adapter && adapter.finalize) adapter.finalize(state, ctx);
    // stderr 兜底只在全程零输出且调用方没给过终态文案时报——close 的异常退出
    // 分支已把 stderr 拼进 extraErrText，再走这里会重复报一条。
    if (!extraErrText && !gotAny && errBuf) onErr(errBuf.slice(0, 2000));

    // 新建/分叉：把新会话的 id/文件交回去，调用方据此切到真实会话
    if ((create || fork) && (state.id || state.forkOf)) {
      let loc = null;
      try { loc = await awaitSessionFile(adapter, state); } catch {}
      invalidateSessions();
      // 文件没等到也照发 created（file 为空）：会话确实建出来了。
      // 若这里改发 err，界面会显示「没有创建成功」，与事实相反。
      // 例外是 pi fork —— 它的新 id 只能从落盘文件反查（流里没有），
      // loc 为空时连 id 都没有，发出去只会让前端拿空串去列表里乱匹配。
      const nid = (loc && loc.id) || state.id;
      const nfile = (loc && loc.file) || "";
      // 早期轮询已发过同一结果（id/file 都没变）就不再重发：
      // 消费方（runs 事件缓冲 / 群引擎绑定 / fanout 快照）虽然幂等，
      // 但重复的 created 事件会让前端徽标闪烁、白跑一次 afterCreate。
      const dup = earlyCreated && earlyCreated.id === nid && earlyCreated.file === nfile;
      if (o.onCreated && (nid || nfile) && !dup) {
        o.onCreated({ tool, id: nid, file: nfile });
      }
    }
    if (o.onEnd) o.onEnd();
  };

  // 尚未确定 adapter 时 finish 里不能用 —— 给局部兜底
  var adapter = null;
  var state = { buf: "", id: "", file: "", json: false, wrote: false };
  var gotAny = false;
  var errBuf = "";
  const ctx = {
    emit: (s) => { if (s) { gotAny = true; onDelta(s); } },
    emitErr: (s) => { onErr(s); },
    emitThink: (s) => { if (s) onThink(s); },
  };

  const quickFail = (msg) => {
    if (ended) return { kill() {}, done: true };
    ended = true;
    onErr(msg);
    if (o.onEnd) o.onEnd();
    return { kill() {}, done: true };
  };

  if (!message.trim()) return quickFail("消息为空");
  if (tool === "hermes") return quickFail("hermes 会话是只读存储，不支持程序化运行");
  if (!CREATABLE_TOOLS.includes(tool)) return quickFail("unknown tool: " + tool);
  adapter = ADAPTERS[tool];

  // fork 只在「接着已有会话」时成立，且 dsh 没有 fork 能力
  if (fork && create) return quickFail("fork 与 create 互斥");
  if (fork && tool === "dsh") {
    return quickFail("dsh 命令行没有分叉（fork）能力，无法分身继续；" +
      "可以在终端恢复该会话，或等 dsh 支持后再用");
  }

  // resume 需要定位凭据：claude/codex/dsh 靠 id，pi 靠 file
  if (!create && (tool === "claude" || tool === "codex" || tool === "dsh") && !o.id) {
    return quickFail("该会话缺少 id，无法恢复");
  }
  if (!create && tool === "pi" && !o.file) {
    return quickFail("该会话缺少文件路径，无法恢复");
  }

  // 占用检测（仅恢复模式）：会话文件被另一个同类 agent 进程打开时，
  // 那边的独占 + 审批策略会让本次 exec resume 的消息根本落不了盘
  // （2026-12-07 mater-org 实测）。提前报出占用者并引导分身继续，
  // 比让用户对着「发了不显示」的会话瞎猜好。检测不了（Windows /
  // 无 lsof）时返回空串放行。
  if (!create && !fork && o.file) {
    // 排除本服务自己回合的子进程：多设备/多标签页在同一会话上跑时，占用者
    // 里会包含我们自己起的 agent 进程，误判成外部占用会把正常请求拒掉。
    let selfPids = null;
    try { selfPids = require("./runs").selfPids(); } catch {}
    const occ = occupancyNotice(tool, o.file, selfPids);
    if (occ) return quickFail(occ);
  }

  // 目录校验分开处理：
  //   新建 —— 必须是真实目录。以前不存在就静默退回 HOME，等于在用户没指定的
  //          地方造出一个会话（目录打错也毫无提示），对新会话是错的默认。
  //   恢复 —— 目录可能已被删，退回 HOME 让 CLI 至少能起来。
  //           例外是 dsh：它按 cwd 校验会话归属，退回 HOME 必然报
  //           "was recorded in X, not Y"，所以宁可早报错让用户知道目录没了。
  // 两种模式都先做路径归一化：`~`、相对路径、尾斜杠都要能识别（见 lib/cwd.js）。
  const chk = resolveCwd(o.cwd);
  let cwd = chk.cwd || "";
  if (create) {
    if (!chk.ok) return quickFail(chk.error);
  } else if (!chk.ok) {
    if (tool === "dsh") {
      return quickFail("该会话的工作目录已不存在（" + (cwd || "空") + "），dsh 只能在原目录下恢复");
    }
    cwd = HOME;
  }
  const sessionId = create ? (o.sessionId || crypto.randomUUID()) : o.id;
  const prov = require("../providers").applyToSpawn(tool);
  const resumeProvider = tool === "codex" && !create && !fork
    ? readSessionProvider(o.id, o.file, prov.env?.CODEX_HOME)
    : "";

  let built;
  try {
    built = adapter.build({
      id: o.id, file: o.file, message,
      model: String(o.model || "").trim(),
      effort: String(o.effort || "").trim(),
      create, fork, cwd, sessionId, resumeProvider,
    });
  } catch (e) { return quickFail(String(e.message || e)); }

  // CLI 不存在时给明确提示，而不是让用户看 ENOENT 堆栈
  // provider 配置（lib/providers.js）：面板给该工具配了自定义 binary 时，
  // 以自定义路径为准判存在与启动；配的自定义路径不存在则回退 PATH 查找。
  const bin = prov.bin && resolveCommand(prov.bin) ? prov.bin : tool;
  if (!resolveCommand(bin)) {
    return quickFail("未找到命令 `" + bin + "`，请确认它已安装并在 PATH 中（或修正「Agent 配置」里的 binary 路径）");
  }

  const env = { ...process.env };
  delete env.TERM; // pi 等在 TERM=dumb 下行为异常
  if (prov.env) Object.assign(env, prov.env); // shadow home / 自定义 base url 等

  let child;
  const args = [...built.args, ...(prov.args || [])];
  if (resumeProvider) args.push("-c", "model_provider=" + JSON.stringify(resumeProvider));
  try { child = spawnTool(bin, args, { cwd, env }); }
  catch (e) { return quickFail(String(e.message || e)); }

  state = {
    buf: "",
    id: create ? sessionId : "",
    file: built.file || "",
    json: !!built.json,
    wrote: false,
    // fork 定位凭据（pi 专用，见 adapters/pi.js locate）：pi 的 fork 输出是
    // 纯文本，流里没有新会话 id，只能按「新文件的头行 parentSession 指向
    // 原文件」去目录里认。
    forkOf: built.forkOf || "",
    forkDir: built.forkDir || "",
  };
  let killedBy = "";

  const timer = setTimeout(() => {
    try { child.kill("SIGKILL"); } catch {}
    // 静默杀掉的话，界面上正文会停在一半、转圈结束，用户不知道发生了什么
    finish("运行超过 " + Math.round(EMBED_TIMEOUT_MS / 60000) + " 分钟，已终止");
  }, EMBED_TIMEOUT_MS);

  // 早期 created 轮询（见 finish 上方注释）：每 2s locate 一次，**只有拿到
  // 真实文件路径且文件确实在磁盘上**才通知调用方——pi 的 locate 会直接回
  // 预定路径（文件可能还没写），existsSync 统一挡掉这类假阳性。
  // 最多盯 60s：首条消息都跑不出文件的话，交给回合结束时 finish 的完整等待。
  if ((create || fork) && o.onCreated && adapter.locate) {
    let ticks = 0;
    earlyTimer = setInterval(() => {
      if (ended) return clearInterval(earlyTimer);
      if (++ticks > 30) return clearInterval(earlyTimer);
      let loc = null;
      try { loc = adapter.locate(state); } catch { return; }
      if (!loc || !loc.file) return;
      try { if (!fs.existsSync(loc.file)) return; } catch { return; }
      clearInterval(earlyTimer); earlyTimer = null;
      earlyCreated = { id: loc.id || state.id, file: loc.file };
      invalidateSessions();
      try { o.onCreated({ tool, id: earlyCreated.id, file: earlyCreated.file }); } catch {}
    }, 2000);
    if (earlyTimer.unref) earlyTimer.unref();
  }

  child.stdout.on("data", (d) => adapter.stream(d.toString(), state, ctx));
  child.stderr.on("data", (d) => { errBuf += d.toString(); });
  /* dsh 选模型靠一个临时 patch 文件（它没有 -m），进程结束后必须删掉：
     这类文件每次请求都会生一个，不清理会在 tmp 里越堆越多，
     而且里面只写着模型名 —— 删掉也没有任何损失。 */
  const dropPatch = () => {
    if (!built.patchFile) return;
    try { fs.unlinkSync(built.patchFile); } catch {}
  };
  child.on("error", (e) => { clearTimeout(timer); dropPatch(); finish(String(e)); });
  child.on("close", (code) => {
    clearTimeout(timer);
    dropPatch();
    if (killedBy) return finish(killedBy);
    // 非零退出码一律报（2026-12-09）：旧条件是「零输出且无 stderr」才报，
    // 于是「跑到一半 CLI 崩了」这条回合界面上只剩半截正文安静停住，
    // 用户完全不知道回合已经失败。带上 stderr 尾巴一起说清楚。
    if (code !== 0) {
      finish(tool + " 进程异常退出（码 " + code + "）" + (errBuf ? "\n" + errBuf.slice(-1200) : ""));
    } else finish();
  });

  if (built.useStdin) {
    // 子进程可能还没读就退出（如 id 不存在），此时 write 会 EPIPE。
    // 不接 error 事件会让整个 Node 进程抛未捕获异常，服务直接挂掉。
    child.stdin.on("error", () => {});
    child.stdin.write(message + "\n");
    child.stdin.end();
  }

  return {
    // 子进程 pid：占用检测要把它从「外部占用者」里剔除 —— 这个进程是**我们
    // 自己**起的回合，用户看到的「被占用」其实是自己（见 runs.selfPidsFor）。
    pid: child.pid || 0,
    kill(reason) {
      killedBy = reason || "已手动终止";
      try { child.kill("SIGKILL"); } catch {}
      // close 事件会兜底 finish；进程已退时 ended 保护重复调用
    },
  };
}

// ---- 页面内会话（/api/embed）：runAgentTurn 的 SSE 适配层 ----
// 🔴 2026-12-07 手机端事故后重构：连接断开**不再杀子进程**。
// 手机切后台 / 锁屏 / VPN 抖动 / 刷新都会掐断 fetch 流，旧实现一律
// SIGKILL —— 表现是「回复到一半没了」「新建的会话不出现（created 发给了
// 死连接）」。现在回合注册进 runs.js 独立跑，事件带 seq 进缓冲；
// 断线只是摘订阅，前端回来用 /api/run/attach?runId=&since= 续播。
// 显式终止只走 /api/run/stop（用户点 ⏹）。
function embedRun(body, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const send = (o) => { try { res.write("data: " + JSON.stringify(o) + "\n\n"); } catch {} };

  const runs = require("./runs");
  const run = runs.startRun(body, body);
  // 首帧把 runId 带下去：前端存下来，断线重连 / 页面刷新后都能接回这个回合
  send({ t: "run", runId: run.runId });

  // 先补发缓冲：quickFail（消息为空 / 目录非法）会在 startRun 返回前就
  // 把 err+done 写进缓冲，只订阅新事件的话这条 SSE 永远等不到 done。
  // startRun 到这里是同步的，不存在「补发与订阅之间漏事件」的窗口。
  let ended = false;
  for (const ev of run.events) {
    send(ev);
    if (ev.t === "done") ended = true;
  }
  if (ended) { try { res.end(); } catch {} return; }

  const unsub = runs.subscribe(run.runId, (ev) => {
    send(ev);
    if (ev.t === "done") { try { res.end(); } catch {} }
  });
  // 客户端断开 → 只摘订阅。回合继续跑，完成后事件留在缓冲里等重连。
  res.on("close", () => { if (unsub) unsub(); });
}

module.exports = {
  runAgentTurn, embedRun,
  CREATABLE_TOOLS, SUPPORTED_TOOLS: Object.keys(ADAPTERS),
};
