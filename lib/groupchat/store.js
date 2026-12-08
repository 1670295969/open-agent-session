// 群聊/会话室存储：~/.config/opensession/rooms/<id>.json，一房一文件
//
// 房间结构：
//   { id, title, mode: "broadcast"|"mention", cwd, createdAt,
//     members: [{ mid, name, tool, persona, lastSeq,
//                 session: { tool, id, file, cwd } }],   // 绑定的真实 agent 会话
//     seq,                                               // 自增消息号
//     msgs: [{ seq, from: "user"|"member"|"sys", mid?, name?, tool?,
//              text, ts }] }
//
// 与网关不同，这里没有密钥，不用单独 600 文件；但房间 JSON 里含对话内容，
// 权限同样收紧到 600（和 gateway.json 一致）。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { HOME } = require("../config");

const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const ROOMS_DIR = path.join(CONFIG_DIR, "rooms");

// 单房间落盘的消息上限：本地工具场景下够长了，再老的消息裁剪掉防止文件膨胀。
const KEEP_MSGS = 1000;

function ensureDir() {
  try { fs.mkdirSync(ROOMS_DIR, { recursive: true }); } catch {}
}

function roomFile(id) {
  // id 只允许 hex/短横——防路径穿越，loadRoom/saveRoom 都经这里
  if (!/^[0-9a-f-]{6,64}$/i.test(String(id))) throw new Error("bad room id");
  return path.join(ROOMS_DIR, id + ".json");
}

function newRoom({ title, mode, cwd, members, kind, board }) {
  const now = Date.now();
  return {
    id: crypto.randomBytes(8).toString("hex"),
    title: String(title || "未命名群聊").slice(0, 60),
    mode: mode === "mention" ? "mention" : "broadcast",
    // board = 接通全局共享记忆库：成员发言时注入新黑板条目、回复里的
    // <mem>…</mem> 抽取入库。默认关，避免误污染全局记忆。
    board: !!board,
    // kind: "" = 普通群聊；"takeover" = 飞书/Lark 接管单会话的投影房间（botmux 式）
    kind: kind === "takeover" ? "takeover" : "",
    cwd: String(cwd || HOME),
    createdAt: now,
    members: (members || []).map((m) => mkMember(m)),
    seq: 0,
    msgs: [],
  };
}

function mkMember(m) {
  return {
    mid: crypto.randomBytes(6).toString("hex"),
    name: String(m.name || m.tool || "agent").slice(0, 24),
    tool: String(m.tool || "claude"),
    persona: String(m.persona || "").slice(0, 500),
    // solo = 接管模式成员：不走群聊规则头，用户的原话直接说给会话听
    solo: !!m.solo,
    lastSeq: 0,
    // boardSeq = 全局共享记忆库水位：只注入 seq > boardSeq 的新黑板条目，
    // 发言定稿后抬到当前最新 seq（与 lastSeq 同一套增量哲学，不重发）。
    boardSeq: 0,
    session: m.session ? { ...m.session } : {},
    // remote = 对等机器上的成员：{ url }。非空时发言走 /api/peer/embed
    // 出站通道，agent 进程与会话文件都在对端（跨设备协作）。
    remote: m.remote && m.remote.url ? { url: String(m.remote.url).replace(/\/+$/, "") } : null,
    // 远端工作目录（成员在对端机器上跑 agent 的 cwd）。空 = 对端自己兜底 HOME；
    // 本机 room.cwd 在对端多半不存在，绝不能拿本机路径去顶。
    remoteDir: String(m.remoteDir || "").slice(0, 500),
  };
}

function loadRoom(id) {
  try {
    const r = JSON.parse(fs.readFileSync(roomFile(id), "utf8"));
    if (!r || !r.id) return null;
    r.msgs = r.msgs || [];
    r.members = r.members || [];
    return r;
  } catch { return null; }
}

function saveRoom(room) {
  ensureDir();
  if (room.msgs.length > KEEP_MSGS) {
    // 裁剪时把 seq 水位抬到被裁位置，lastSeq 语义不受影响（只新不旧）
    room.msgs = room.msgs.slice(-KEEP_MSGS);
  }
  fs.writeFileSync(roomFile(room.id), JSON.stringify(room), { mode: 0o600 });
}

function listRooms() {
  ensureDir();
  let files;
  try { files = fs.readdirSync(ROOMS_DIR).filter((f) => f.endsWith(".json")); }
  catch { return []; }
  const out = [];
  for (const f of files) {
    let r;
    try { r = JSON.parse(fs.readFileSync(path.join(ROOMS_DIR, f), "utf8")); }
    catch { continue; }
    out.push({
      id: r.id, title: r.title, mode: r.mode, cwd: r.cwd,
      kind: r.kind || "",
      board: !!r.board,
      createdAt: r.createdAt,
      feishuChatId: r.feishuChatId || "",
      larkChatId: r.larkChatId || "",
      members: (r.members || []).map((m) => ({
        mid: m.mid, name: m.name, tool: m.tool, persona: m.persona,
        bound: !!(m.session && m.session.id),
        remote: m.remote ? m.remote.url : "",
      })),
      lastMsg: (r.msgs && r.msgs.length)
        ? { text: String(r.msgs[r.msgs.length - 1].text || "").slice(0, 60), ts: r.msgs[r.msgs.length - 1].ts }
        : null,
    });
  }
  // 最近有动静的排前面（用最后一条消息时间，没发过消息按创建时间）
  out.sort((a, b) => ((b.lastMsg && b.lastMsg.ts) || b.createdAt) - ((a.lastMsg && a.lastMsg.ts) || a.createdAt));
  return out;
}

function deleteRoom(id) {
  try { fs.unlinkSync(roomFile(id)); return true; } catch { return false; }
}

module.exports = { newRoom, mkMember, loadRoom, saveRoom, listRooms, deleteRoom, ROOMS_DIR };
