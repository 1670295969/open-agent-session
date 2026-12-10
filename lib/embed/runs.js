// 页面内回合注册表：把「agent 回合」和「HTTP 连接」解耦。
//
// 背景（2026-12-07 手机端实测）：旧实现里 SSE 连接一断（手机切后台、锁屏、
// VPN 抖动、用户刷新页面）就 SIGKILL agent 子进程 —— 表现三连：
//   ① 回复到一半没了（进程死在中途，实测 rollout 文件停在 tool_output 之后）；
//   ② 新建的会话不出现（created 事件发给了已死的连接，前端不知道新 id，
//      只能手动刷新才在列表里看到）；
//   ③ 切回来看不到进度，界面停在「思考中…」。
// 现在：连接断开只摘订阅，回合照常跑；所有事件带 seq 进缓冲，
// 前端重连时 GET /api/run/attach?runId=&since= 先补发漏掉的再续流，不重不漏。
// 这与群聊 lastSeq / 黑板 boardSeq 是同一套「见过即抬水位」哲学。
//
// 生命周期：running → done（恰好一次 done 事件）。
// 已结束的回合保留 KEEP_DONE_MS 供断线方回来取结果（created 等），之后清除。
// 显式终止只有一条路：POST /api/run/stop（用户点 ⏹），不再有「断线即杀」。
const { runAgentTurn } = require("./index");

const RUNS = new Map();
let seqId = 0;

const KEEP_DONE_MS = 10 * 60 * 1000;   // 结束后保留 10 分钟（与单回合超时同量级）
const MAX_BUF_CHARS = 2 * 1024 * 1024; // 事件缓冲上限：超长正文也只占几百 KB，兜底用
const MAX_RUNS = 50;                   // 注册表容量：满了先清最老的已终结条目
const TOMB_KEEP_MS = 60 * 60 * 1000;   // 身后卷宗保留 1 小时
const TOMB_MAX = 20;
// 身后卷宗：run 被清除后仍留一条最小记录（meta/created）。手机杀页重开、
// 或 10 分钟缓冲过期后再来查 status，仍能拿到「这条回合建出了哪个会话」，
// 前端据此直接打开新会话，而不是让用户刷新列表自己找。
const TOMB = [];

function bury(run) {
  TOMB.unshift({
    runId: run.runId, state: run.state, seq: run.seq,
    meta: run.meta, created: run.created, errs: run.errs,
    startedAt: run.startedAt, finishedAt: run.finishedAt,
  });
  if (TOMB.length > TOMB_MAX) TOMB.pop();
}

function findTomb(runId) {
  return TOMB.find((t) => t.runId === runId) || null;
}

function makeId() {
  seqId += 1;
  return Date.now().toString(36) + "-" + seqId;
}

// meta：前端重连/重启后重建界面所需的最小信息（工具/模式/目标会话/首条消息）。
// turnOpts：原样传给 runAgentTurn 的请求体。
function startRun(meta, turnOpts) {
  const run = {
    runId: makeId(),
    meta: {
      tool: String(meta.tool || ""),
      create: !!meta.create,
      fork: !!meta.fork,
      file: String(meta.file || ""),
      id: String(meta.id || ""),
      cwd: String(meta.cwd || ""),
      message: String(meta.message || "").slice(0, 4000),
    },
    state: "running",
    seq: 0,
    events: [],
    bufChars: 0,
    truncated: false,
    subs: new Set(),
    created: null,
    errs: [],
    startedAt: Date.now(),
    finishedAt: 0,
    kill: () => {},
    pid: 0,
  };

  const push = (o) => {
    run.seq += 1;
    const ev = { seq: run.seq, ...o };
    // 缓冲满时只丢 delta/think 增量（重连方最多缺一截流式过程，最终会
    // 从会话文件重载正文）；err/created/done 必须永远进缓冲 —— 丢了 done，
    // 重连方会一直等终态信号，SSE 挂死。
    const droppable = o.t === "delta" || o.t === "think";
    if (droppable && run.bufChars >= MAX_BUF_CHARS) {
      run.truncated = true;
    } else {
      run.events.push(ev);
      run.bufChars += JSON.stringify(ev).length;
    }
    for (const send of run.subs) {
      try { send(ev); } catch {}
    }
  };

  const handle = runAgentTurn({
    ...turnOpts,
    onDelta: (s) => push({ t: "delta", s }),
    onThink: (s) => push({ t: "think", s }),
    onErr: (s) => { run.errs.push(String(s)); push({ t: "err", s: String(s) }); },
    onCreated: (c) => { run.created = c; push({ t: "created", ...c }); },
    onEnd: () => {
      run.state = "done";
      run.finishedAt = Date.now();
      push({ t: "done" });
      // done 已入缓冲；在线订阅者收到后自行收尾（res.end），这里不关连接
    },
  });
  run.kill = (why) => handle.kill(why);
  // 子进程 pid：create 模式时 meta.file 还是空的（新文件路径要等落盘才知道），
  // 只按 file/id 匹配认不出「这个占用者是自己」。pid 与 file 双路匹配才可靠。
  run.pid = handle.pid || 0;

  // 满了先腾地方：清最老的已终结条目（running 的绝不动）
  if (RUNS.size >= MAX_RUNS) {
    let oldest = null;
    for (const r of RUNS.values()) {
      if (r.state !== "running" && (!oldest || r.finishedAt < oldest.finishedAt)) oldest = r;
    }
    if (oldest) { RUNS.delete(oldest.runId); bury(oldest); }
  }

  RUNS.set(run.runId, run);
  return run;
}

// 订阅实时事件；返回退订函数。调用方负责先订阅、再按 since 补历史（seq 去重）。
function subscribe(runId, send) {
  const run = RUNS.get(runId);
  if (!run) return null;
  run.subs.add(send);
  return () => run.subs.delete(send);
}

function eventsSince(runId, since) {
  const run = RUNS.get(runId);
  if (!run) return null;
  return run.events.filter((e) => e.seq > (since || 0));
}

function get(runId) {
  return RUNS.get(runId) || null;
}

function status(runId) {
  const run = RUNS.get(runId);
  if (run) {
    return {
      runId: run.runId, state: run.state, seq: run.seq,
      meta: run.meta, created: run.created, errs: run.errs,
      startedAt: run.startedAt, finishedAt: run.finishedAt,
    };
  }
  // 缓冲已过期：查身后卷宗，create/fork 回合的 created 结果照样能取到
  const t = findTomb(runId);
  if (t) return { ...t, tomb: true };
  return { gone: true };
}

function list() {
  const out = [];
  for (const run of RUNS.values()) {
    out.push({
      runId: run.runId, state: run.state, seq: run.seq,
      meta: run.meta, created: run.created,
      startedAt: run.startedAt, finishedAt: run.finishedAt,
    });
  }
  // 新的在前：boot 恢复只关心最近一个
  out.sort((a, b) => b.startedAt - a.startedAt);
  return out;
}

function stop(runId) {
  const run = RUNS.get(runId);
  if (!run) return false;
  if (run.state === "running") run.kill("用户手动停止");
  return true;
}

// 按会话终止在跑回合：「关闭原会话并接管」时，另一台设备（手机）在本页
// 跑的同一会话回合也在服务端持有子进程句柄，不一起停掉的话接管方发消息
// 会和它互相踩会话文件。按 meta 的 file（主键，跨设备一致）与 id 匹配。
function stopForSession({ file, id }) {
  let n = 0;
  for (const run of RUNS.values()) {
    if (run.state !== "running") continue;
    const hit = (file && run.meta.file === file) || (id && run.meta.id === id);
    if (hit) { run.kill("该会话已在别处关闭并接管"); n += 1; }
  }
  return n;
}

// 定期清除过期条目；unref 不阻止进程退出
let purgeTimer = null;
function startPurge() {
  if (purgeTimer) return;
  purgeTimer = setInterval(() => {
    const cut = Date.now() - KEEP_DONE_MS;
    for (const [id, run] of RUNS) {
      if (run.state === "done" && run.finishedAt < cut) { RUNS.delete(id); bury(run); }
    }
    const tcut = Date.now() - TOMB_KEEP_MS;
    while (TOMB.length && TOMB[TOMB.length - 1].startedAt < tcut) TOMB.pop();
  }, 60000);
  if (purgeTimer.unref) purgeTimer.unref();
}
startPurge();

// 「这个占用者是不是我们自己」——按 pid 判断本服务起的回合子进程。
//
// 🔴 为什么必须按 pid 而不能只按 file/id（2026-12-10 BOSS 实报）：
// create 模式的回合，meta.file 是空的（新会话文件路径要等 CLI 落盘才知道），
// meta.id 也只是我们预生成的 uuid（前端此时还不知道）。于是刚创建的会话立刻
// 被自己这个 codex 子进程持着文件，/api/session/holders 把它当「外部占用」
// 返回，前端一进页面就弹「被占用」横幅 —— 用户打的字明明能发出去。
// 有了 pid，就能把这批「自己人」从占用者里摘掉。
function selfPids() {
  const out = new Set();
  for (const run of RUNS.values()) {
    // 只收 running：已结束回合的子进程已退出，pid 可能被系统复用，
    // 继续拿它过滤会把别人的进程误判成自己人。
    if (run.pid && run.state === "running") out.add(run.pid);
  }
  return out;
}

// pid → runId（「未关闭会话」面板要把自己的进程标成「本页在跑」而不是
// 「外部占用」，并给出关闭方式=停止回合）。只收 running 的回合。
function selfPidMap() {
  const out = new Map();
  for (const run of RUNS.values()) {
    if (run.pid && run.state === "running") out.set(run.pid, run.runId);
  }
  return out;
}

// 占位说明：给定 file/id，返回本服务在为它跑的回合数（与原 selfRuns 同口径，
// 但另外可用 pid 兜住 create 模式）。
function selfRunsFor({ file, id }) {
  let n = 0;
  for (const run of RUNS.values()) {
    if (run.state !== "running") continue;
    const m = run.meta || {};
    if ((file && m.file === file) || (id && m.id === id)) n += 1;
  }
  return n;
}

module.exports = {
  startRun, subscribe, eventsSince, get, status, list, stop, stopForSession,
  selfPids, selfPidMap, selfRunsFor,
};
