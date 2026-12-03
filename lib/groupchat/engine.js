// 群聊引擎：一个房间多个 agent，服务端进程池
//
// 模式：
//   broadcast —— 用户一条消息，全部成员按列表顺序依次作答（互相能看到前手回答，
//                因为答复也进房间时间线，后手的 gap 上下文里就带着前手）
//   mention   —— 只有被 @名字 点到的成员作答；谁也没@时给系统提示
//
// 成员与 agent 会话的绑定：每个成员背后是一个真实 agent 会话。
//   首次发言 = create 模式跑第一条消息（persona + 群聊说明 + 当前时间线），
//   created 事件回带 {id, file} 写回 member.session 并落盘 ——
//   之后每次发言都是 resume，agent 自己记得它说过的话，
//   gap 上下文只需补「它没见过的房间消息」（seq > lastSeq）。
//   这比每轮重发全量历史省 token，而且各工具的历史管理（压缩等）由 CLI 自己做。
//
// 并发控制：每房间一条串行队列（同一时刻只有一个成员进程在跑）。
//   理由：agent CLI 并发跑同一 cwd 会互相踩工作区文件；串行也让
//   「后手看到前手」的时间线语义是确定的。房间之间互不影响。
//
// SSE 事件（前端 groupchat.js 消费，/api/room/events?id=）：
//   {t:"msg", m}                    消息定稿（user / member / sys）
//   {t:"mstart", mid, name, tool}   某成员开始作答
//   {t:"mdelta"|"mthink", mid, s}   流式增量（正文/思考，两通道不混）
//   {t:"mdone", mid, err?}          作答结束（err=失败原因，正文可能为空）
//   {t:"queue", n}                  待处理消息数
//   {t:"room", room}                房间结构变了（新会话绑定、成员增删）
//   {t:"done"}                      本轮队列清空
const { runAgentTurn, CREATABLE_TOOLS } = require("../embed");
const store = require("./store");
const { resolveCwd } = require("../cwd");

// rid -> { queue: [], running: false, handle: null, curMid: "", subs: Set<res>, killing: false }
const RT = new Map();

function rt(rid) {
  let r = RT.get(rid);
  if (!r) { r = { queue: [], running: false, handle: null, curMid: "", subs: new Set(), killing: false }; RT.set(rid, r); }
  return r;
}

// 飞书桥软依赖：SDK/桥模块没装（比如没跑过 npm install）时不能拖垮群聊本身，
// 所以每次用到都 try-require，失败就当没这个功能。
function notifyBridge(rid, m) {
  try { require("../feishu/bridge").onRoomMsg(rid, m); } catch {}
}

function broadcast(rid, obj) {
  const r = RT.get(rid);
  if (!r) return;
  const s = "data: " + JSON.stringify(obj) + "\n\n";
  for (const res of r.subs) { try { res.write(s); } catch {} }
}

// ---- 消息编号与落盘 ----
// 所有对 msgs 的写入走这里：重新 load 再按 seq 合并，防止长 await（agent 运行）
// 期间的成员增删/改名被整档覆盖。seq 由房间自增水位保证唯一。
function appendMsg(rid, msg) {
  const room = store.loadRoom(rid);
  if (!room) return null;
  room.seq += 1;
  const m = { seq: room.seq, ts: Date.now(), ...msg };
  // seq 是主键：room 刚从盘上读的不可能冲突，直接 push
  room.msgs.push(m);
  // 同步 member.lastSeq（谁发言谁的水位到自己这条）
  if (m.from === "member") {
    const mb = room.members.find((x) => x.mid === m.mid);
    if (mb) mb.lastSeq = m.seq;
  }
  try { store.saveRoom(room); } catch {}
  broadcast(rid, { t: "msg", m });
  notifyBridge(rid, m);
  return m;
}

function touchRoom(rid, fn) {
  const room = store.loadRoom(rid);
  if (!room) return null;
  const out = fn(room);
  try { store.saveRoom(room); } catch {}
  broadcast(rid, { t: "room", room });
  return out === undefined ? room : out;
}

// ---- 提示词组装 ----
// gap = 该成员没见过（lastSeq < seq <= gapEnd）的房间消息。
// 🔴 绝不能重发全量时间线：成员是 resume 模式，它自己说过什么、之前看过什么
// 都在 agent 会话记忆里，重发一遍等于同一段话在上下文里出现两次，
// 白烧 token 还会让模型以为时间线重复。首条消息（create）lastSeq=0，自然全量。
function transcriptLines(room, upto, member) {
  const lines = [];
  for (const m of room.msgs) {
    if (m.seq <= member.lastSeq || m.seq > upto) continue;
    if (m.from === "sys") continue;
    if (m.from === "user") lines.push("【主人】" + m.text);
    else if (m.mid === member.mid) lines.push("【你】" + m.text);
    else lines.push("【" + m.name + "·" + (m.tool || "") + "】" + m.text);
  }
  return lines;
}

function buildPrompt(room, member, gapEnd) {
  const who = "你在这个多 Agent 群聊中的代号是「" + member.name + "」，工具是 " + member.tool + "。";
  const rules = [
    "群聊规则：",
    "- 参与者是一个主人（用户）和若干 AI 成员，你的发言对所有成员可见。",
    "- 直接说话，不要重复别人的内容；同意可以简短附和，不同意要给出理由。",
    "- 需要动手（查文件/跑命令）就用你的工具，用事实说话。",
    "- 用简体中文发言，长度克制，别刷屏。",
  ].join("\n");
  const persona = member.persona ? "\n你的人设与分工：\n" + member.persona : "";
  const head = who + "\n" + rules + persona;
  const body = transcriptLines(room, gapEnd, member);
  const ctx = body.length
    ? "\n\n以下是当前群聊时间线（你的视角）：\n" + body.join("\n\n") +
      "\n\n请针对最后一条【主人】的消息（或时间线中向你提出的问题）作答。"
    : "\n\n（群聊刚开始，还没有历史消息。等待主人的第一条指令，可简短自我介绍你的分工。）";
  return head + ctx;
}

// ---- 单个成员跑一轮 ----
function runMember(rid, mid, gapEnd) {
  return new Promise((resolve) => {
    const room0 = store.loadRoom(rid);
    const member = room0 && room0.members.find((m) => m.mid === mid);
    if (!member) return resolve();
    const R = rt(rid);
    R.curMid = mid;

    const room = room0;
    const prompt = buildPrompt(room, member, gapEnd);
    const hasSession = !!(member.session && (member.session.id || member.session.file));
    let live = "", thinkLen = 0, errText = "";
    const tool = member.tool;
    const sess = member.session || {};

    broadcast(rid, { t: "mstart", mid, name: member.name, tool });

    const handle = runAgentTurn({
      tool,
      create: !hasSession,
      id: sess.id, file: sess.file, cwd: sess.cwd || room.cwd,
      model: member.model || "", effort: "",
      message: prompt,
      onDelta: (s) => { live += s; broadcast(rid, { t: "mdelta", mid, s }); },
      onThink: (s) => { thinkLen += s.length; broadcast(rid, { t: "mthink", mid, s }); },
      onErr: (s) => { errText += (errText ? "\n" : "") + s; },
      onCreated: (c) => {
        // 新会话绑定写回盘上（rename 等并发写不影响 session 字段——load 后仅改此成员）
        touchRoom(rid, (r) => {
          const mb = r.members.find((x) => x.mid === mid);
          if (mb) mb.session = { tool: c.tool, id: c.id, file: c.file, cwd: r.cwd };
        });
      },
      onEnd: () => {
        R.handle = null;
        R.curMid = "";
        const text = live.trim() || (errText ? "" : "（本轮没有产出正文）");
        appendMsg(rid, {
          from: "member", mid, name: member.name, tool,
          text: errText && !live ? "⚠ " + errText : text,
          think: thinkLen || 0,
        });
        broadcast(rid, { t: "mdone", mid, err: errText || undefined });
        resolve();
      },
    });
    // 早退场景（quickFail）的 onEnd 已经同步跑完，不能再把死 handle 挂上去
    if (!handle.done) R.handle = handle;
  });
}

// ---- 房间串行泵 ----
// job: { text }  一条用户消息触发的完整回合（@解析 → 依次作答）
async function pump(rid) {
  const R = rt(rid);
  if (R.running) return;
  R.running = true;
  try {
    while (R.queue.length) {
      const job = R.queue.shift();
      broadcast(rid, { t: "queue", n: R.queue.length });
      if (job.killAll) break;

      const userMsg = appendMsg(rid, { from: "user", text: job.text, src: job.src || "web" });
      if (!userMsg) break;

      const room = store.loadRoom(rid);
      if (!room) break;

      // @ 解析：正文里 @成员名（名字不含空格）。mention 模式没点到人则提示；
      // broadcast 模式全员应答（被 @ 的排到队首，先答）。
      const named = [];
      for (const mb of room.members) {
        if (job.text.includes("@" + mb.name)) named.push(mb);
      }
      let responders;
      if (room.mode === "mention") {
        if (!named.length) {
          appendMsg(rid, { from: "sys", text: "（mention 模式：消息里 @成员名 才会有人应答，本次未点名）" });
          continue;
        }
        responders = named;
      } else {
        responders = named.length
          ? [...named, ...room.members.filter((m) => !named.includes(m))]
          : room.members.slice();
        if (!responders.length) {
          appendMsg(rid, { from: "sys", text: "（房间里还没有成员）" });
          continue;
        }
      }

      for (const mb of responders) {
        const R2 = rt(rid);
        if (R2.killing) { R2.killing = false; break; }
        // gapEnd 每次现取：前手成员刚写入的回答 seq 在此之内，
        // 后手的提示词因此天然带着前手 —— 这就是「互相看得到」。
        const cur = store.loadRoom(rid);
        const gapEnd = cur ? cur.seq : userMsg.seq;
        await runMember(rid, mb.mid, gapEnd);
      }
    }
  } finally {
    R.running = false;
    broadcast(rid, { t: "queue", n: 0 });
    broadcast(rid, { t: "done" });
  }
}

function enqueue(rid, text, src) {
  const R = rt(rid);
  R.queue.push({ text, src: src || "web" });
  setImmediate(() => pump(rid));
  return R.queue.length;
}

function stopRoom(rid) {
  const R = rt(rid);
  R.queue.length = 0;
  R.killing = true;
  if (R.handle) { R.handle.kill("已在页面停止"); R.handle = null; }
  appendMsg(rid, { from: "sys", text: "（已停止本轮运行）" });
}

// ---- API 层（router 挂 /api/room*） ----
function createRoom(body) {
  const members = Array.isArray(body.members) ? body.members : [];
  for (const m of members) {
    if (!CREATABLE_TOOLS.includes(m.tool)) throw new Error("不支持的工具: " + m.tool);
  }
  if (!members.length) throw new Error("至少添加一个成员");
  const chk = resolveCwd(body.cwd);
  if (!chk.ok) throw new Error(chk.error);
  const room = store.newRoom({
    title: body.title, mode: body.mode, cwd: chk.cwd,
    members: members.map((m) => ({ name: m.name, tool: m.tool, persona: m.persona })),
  });
  store.saveRoom(room);
  appendMsg(room.id, { from: "sys", text: "房间「" + room.title + "」已创建，成员：" +
    room.members.map((m) => m.name + "(" + m.tool + ")").join("、") });
  return room;
}

function roomState(id) {
  const room = store.loadRoom(id);
  if (!room) return null;
  const R = rt(id);
  return { room, queue: R.queue.length, running: R.running, busyMid: R.handle ? (R.curMid || "") : "" };
}

// 成员增删：删成员要连它的 agent 会话记录一起说明（不删会话文件本身，
// 那是原始记录，用户可从列表删）
function addMember(id, m) {
  if (!CREATABLE_TOOLS.includes(m.tool)) throw new Error("不支持的工具: " + m.tool);
  let member = null;
  touchRoom(id, (r) => {
    if (r.members.some((x) => x.name === m.name)) throw new Error("已有同名成员");
    member = store.mkMember(m);
    r.members.push(member);
  });
  appendMsg(id, { from: "sys", text: "成员 +" + member.name + "(" + member.tool + ")" });
  return member;
}

function delMember(id, mid) {
  let name = "";
  touchRoom(id, (r) => {
    const i = r.members.findIndex((x) => x.mid === mid);
    if (i < 0) throw new Error("成员不存在");
    name = r.members[i].name;
    r.members.splice(i, 1);
  });
  appendMsg(id, { from: "sys", text: "成员 −" + name });
}

// SSE 长连接：房间事件流。res 由 router 直接交出。
function subscribe(id, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const R = rt(id);
  R.subs.add(res);
  try { res.write("data: " + JSON.stringify({ t: "hello", queue: R.queue.length, running: R.running }) + "\n\n"); } catch {}
  res.on("close", () => R.subs.delete(res));
}

module.exports = {
  createRoom, roomState, listRooms: store.listRooms, deleteRoom: store.deleteRoom,
  loadRoom: store.loadRoom, saveRoom: store.saveRoom,
  enqueue, stopRoom, addMember, delMember, subscribe,
};
