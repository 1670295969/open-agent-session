// 桥：把飞书 / Lark（国际版）群聊或私聊接到 OpenSession 群聊房间
//
// 一路平台 = 一个独立 WSClient 连接。两路互不干扰：一路凭据错/掉线，
// 另一路照常收发。
//
// 连接方式：官方 SDK 的 WSClient 长连接（@larksuiteoapi/node-sdk）。
//   选它而不是 webhook 回调：OpenSession 是本地服务，没有公网 URL，
//   长连接模式由飞书/Lark 侧反向建连，本机不需要暴露任何端口。
//   飞书用 Domain.Feishu（open.feishu.cn），Lark 用 Domain.Lark（open.larksuite.com），
//   靠 SDK 的 domain 参数切换，代码完全复用。
//
// 入站：im.message.receive_v1 → 按 chat_id 找该平台上绑定的房间 → engine.enqueue。
//   群聊里飞书/Lark 默认只把 @机器人 的消息推给应用，正文带 @_user_N 占位符，先剥掉。
//   房间里的 user 消息打 src:平台名 标记 —— 出站钩子据此跳过回显，防回环。
//
// 配对：在群里对机器人发「配对 <房间id>」→ 把 chat_id 写进房间档对应平台字段；
//   加后缀「配对 <房间id> lark」可显式指定平台，默认路由到收到消息的那一路。
//   发「解绑」移除当前平台的绑定。
//
// 接管（botmux 式，来自 Orca 社区玩法但做成内置）：发「接管 <会话id>」——
//   按 id（支持前缀）在已扫描的 agent 会话里找，命中唯一则新建一个单成员
//   takeover 房间并绑定当前会话。之后这个飞书/Lark 对话就是原 CLI 会话的
//   遥控器：消息原话 resume，回复纯文本回显，没有群聊那套角色包装。
//   发「解除接管」删除该接管房间（仅限 takeover 房，不误删配对群聊房）。
//
// 出站：engine.appendMsg 后调 onRoomMsg（软依赖，见 engine.notifyBridge），
//   把 user（非桥来源）/ member / sys 消息以文本发回该房间在各平台绑定的 chat。
//   agent 回答是异步长任务，出站只能等定稿整条发（飞书/Lark 无流式打字机 API，
//   卡片更新 API 本期不用）。
const store = require("./store");
const gcStore = require("../groupchat/store");

let Lark = null;   // lazy：SDK 没装时本模块仍可 require（start 时才报错）
function loadSdk() {
  if (!Lark) Lark = require("@larksuiteoapi/node-sdk");
  return Lark;
}

const PLATS = ["feishu", "lark"];

// 每路一份独立状态：{ client, api, status, lastError, startedAt }
function blankST() { return { client: null, api: null, status: "off", lastError: "", startedAt: 0 }; }
const ST = { feishu: blankST(), lark: blankST() };

const MAX_SEND = 3800;   // 文本消息上限宽裕，但刷屏内容截断更好读

// 房间档里各平台对应的字段名
function chatField(plat) { return plat === "lark" ? "larkChatId" : "feishuChatId"; }

function validPlat(plat) { return PLATS.includes(plat); }

function active(plat) {
  const s = ST[plat];
  return !!s && (s.status === "open" || s.status === "reconnecting");
}

function sdkDomain(sdk, plat) {
  // SDK 导出 Domain = { Feishu: 0, Lark: 1 }
  return plat === "lark" ? (sdk.Domain ? sdk.Domain.Lark : "https://open.larksuite.com")
                         : (sdk.Domain ? sdk.Domain.Feishu : "https://open.feishu.cn");
}

async function start(plat, cfg) {
  if (!validPlat(plat)) throw new Error("未知平台: " + plat);
  if (ST[plat].client) stop(plat);
  if (!cfg.appId || !cfg.appSecret) throw new Error("请先填写 App ID / App Secret");
  const sdk = loadSdk();
  const s = ST[plat];
  s.lastError = "";
  s.status = "connecting";
  s.startedAt = Date.now();

  const domain = sdkDomain(sdk, plat);
  s.api = new sdk.Client({ appId: cfg.appId, appSecret: cfg.appSecret, domain });
  // SDK 的连接失败（invalid appId / token 过期等）很多只走 logger 不进 onError，
  // 注入一个薄 logger 把 error 行抄进 lastError，前端状态栏才看得到真因。
  const logger = {
    error: (...m) => { const t = m.map(String).join(" "); if (/\[ws\]|invalid|error|fail/i.test(t)) { s.lastError = t.slice(0, 200); s.status = "error"; } },
    warn: () => {}, info: () => {}, debug: () => {}, trace: () => {},
  };
  s.client = new sdk.WSClient({
    appId: cfg.appId,
    appSecret: cfg.appSecret,
    domain,
    logger,
    loggerLevel: sdk.LoggerLevel?.error ?? 0,
    onReady: () => { s.status = "open"; s.lastError = ""; },
    onError: (e) => { s.status = "error"; s.lastError = String((e && e.message) || e); },
    onReconnecting: () => { if (s.status !== "error") s.status = "reconnecting"; },
    onReconnected: () => { s.status = "open"; },
  });

  try {
    // EventDispatcher 构造只接配置，事件处理器必须走 .register()。
    // 闭包捕获 plat：哪一路收到的消息，就按哪一路处理。
    const disp = new sdk.EventDispatcher({});
    disp.register({
      "im.message.receive_v1": (data) => onBridgeMessage(plat, data).catch((e) => { s.lastError = String(e.message || e); }),
    });
    await s.client.start({ eventDispatcher: disp });
  } catch (e) {
    try { s.client.close({ force: true }); } catch {}
    s.client = null; s.api = null; s.status = "error";
    s.lastError = String((e && e.message) || e);
    throw e;
  }
  return s.status;
}

// stop(plat) 断一路；不传 plat 断全部
function stop(plat) {
  const list = plat ? [plat] : PLATS;
  for (const p of list) {
    if (!validPlat(p)) continue;
    try { if (ST[p].client) ST[p].client.close({ force: true }); } catch {}
    ST[p] = blankST();
  }
}

// 前端总览：两路状态 + 全局绑定列表
function status() {
  const one = (p) => ({ status: ST[p].status, lastError: ST[p].lastError, startedAt: ST[p].startedAt });
  return { platforms: { feishu: one("feishu"), lark: one("lark") }, bindings: listBindings() };
}

function isAnyActive() { return PLATS.some(active); }

// ---- 绑定 ----
function findRoomByChat(plat, chatId) {
  if (!chatId) return null;
  const field = chatField(plat);
  for (const r of gcStore.listRooms()) {
    if (r[field] === chatId) return gcStore.loadRoom(r.id);
  }
  return null;
}

function listBindings() {
  const out = [];
  for (const r of gcStore.listRooms()) {
    if (r.feishuChatId) out.push({ roomId: r.id, roomTitle: r.title, plat: "feishu", chatId: r.feishuChatId });
    if (r.larkChatId) out.push({ roomId: r.id, roomTitle: r.title, plat: "lark", chatId: r.larkChatId });
  }
  return out;
}

// plat 指定要绑哪一路；chatId 空串=解绑该平台
function bindRoom(roomId, chatId, plat) {
  plat = plat || "feishu";
  if (!validPlat(plat)) throw new Error("未知平台: " + plat);
  const room = gcStore.loadRoom(roomId);
  if (!room) throw new Error("房间不存在");
  const field = chatField(plat);
  if (chatId) {
    const other = findRoomByChat(plat, chatId);
    if (other && other.id !== roomId) throw new Error("该会话已在此平台绑定房间「" + other.title + "」，先解绑");
  }
  room[field] = chatId || "";
  gcStore.saveRoom(room);
  return room;
}

// ---- 入站 ----
// SDK 长连接模式把事件扁平化：处理器收到的 data 里 message / sender 是顶层
// 字段（不是 data.event.message —— 那是原始 webhook 结构）。
// 接管指令：「接管 <id>」或「接管 <tool>:<id>」—— id 允许前缀，但必须全局
// 唯一命中；hermes 只读存储，嵌不进可恢复会话，单独拦。
async function doTakeover(plat, chatId, toolArg, idArg) {
  const { getAllSessions } = require("../sessions");
  const engine = require("../groupchat/engine");
  // 一个 chat 同时只能投影一个会话：已有绑定先挡住，避免叠出多个孤儿房间
  const cur = findRoomByChat(plat, chatId);
  if (cur) {
    return sendToChat(plat, chatId, "⚠️ 这个会话已" + (cur.kind === "takeover" ? "接管" : "绑定") +
      "房间「" + cur.title + "」。先发「" + (cur.kind === "takeover" ? "解除接管" : "解绑") + "」再接新的。");
  }
  let all;
  try { all = await getAllSessions(); } catch (e) { all = []; }
  const wantTool = toolArg ? String(toolArg).toLowerCase() : "";
  if (wantTool === "hermes") return sendToChat(plat, chatId, "❌ hermes 会话是只读存储，无法接管。");
  const key = idArg.toLowerCase();
  const hits = all.filter((s) =>
    (!wantTool || s.tool === wantTool) &&
    (String(s.id || "").toLowerCase().startsWith(key) ||
     String(s.file || "").toLowerCase().includes(key)));
  if (!hits.length) return sendToChat(plat, chatId, "❌ 没找到会话 " + idArg + "（列表有缓存，刚结束的会话稍后再试）。");
  if (hits.length > 1) {
    const lines = hits.slice(0, 5).map((s) => "· " + s.tool + ":" + String(s.id).slice(0, 12) + "… 「" + String(s.title || "").slice(0, 24) + "」");
    return sendToChat(plat, chatId, "⚠️ 前缀 " + idArg + " 命中 " + hits.length + " 个会话，请用完整 id：\n" + lines.join("\n") + (hits.length > 5 ? "\n…（只列前 5）" : ""));
  }
  const s = hits[0];
  let room;
  try {
    room = engine.createTakeoverRoom({
      tool: s.tool, id: s.id, file: s.file, cwd: s.cwd,
      title: (s.title || s.tool + " 会话").slice(0, 50),
      feishuChatId: plat === "feishu" ? chatId : "",
      larkChatId: plat === "lark" ? chatId : "",
    });
  } catch (e) { return sendToChat(plat, chatId, "❌ 接管失败：" + e.message); }
  await sendToChat(plat, chatId, "✅ 已接管 " + s.tool + " 会话「" + String(s.title || "").slice(0, 40) + "」。\n"
    + "这里发的每一句都会 resume 原会话，agent 记得全部历史。\n"
    + "⚠️ 若原 CLI 窗口还开着，两边会各拿一份上下文，建议关掉原窗口。\n"
    + "发「解除接管」断开（房间 id=" + room.id + "）。");
}

async function onBridgeMessage(plat, data) {
  const msg = data && data.message;
  const chatId = msg && msg.chat_id;
  if (!chatId) return;
  // 防回环：机器人自己发的消息（sender_type=app）不回灌房间
  if (data.sender && data.sender.sender_type === "app") return;
  const mtype = msg.message_type;
  let text = "";
  try { text = mtype === "text" ? String(JSON.parse(msg.content).text || "") : ""; } catch { text = ""; }
  // 剥 @ 占位符（群聊里推给机器人的消息正文带 @_user_1 之类）
  text = text.replace(/@_user_\d+/g, "").replace(/@\S*user\S*/g, "").trim();
  const label = plat === "lark" ? "Lark" : "飞书";

  // 配对指令优先：任何绑定/换绑都用它，不要求先有绑定。
  // 「配对 <id>」默认绑到当前平台；「配对 <id> feishu|lark」显式指定。
  let m;
  if ((m = text.match(/^配对\s+([0-9a-f-]{6,64})(?:\s+(feishu|lark))?$/i))) {
    const target = (m[2] || plat).toLowerCase();
    try {
      const room = bindRoom(m[1], chatId, target);
      const fld = chatField(target);
      await sendToChat(plat, chatId, "✅ 已绑定 OpenSession 房间「" + room.title + "」"
        + (target !== plat ? "（注意：绑到了 " + (target === "lark" ? "Lark" : "飞书") + "，非本条消息来源）" : "") + "。\n"
        + "直接发消息就是给房间发指令；发「解绑」断开。房间 id=" + room.id + "，" + label + "会话 id=" + (room[fld] || "") + "。");
    } catch (e) {
      await sendToChat(plat, chatId, "❌ 配对失败：" + e.message);
    }
    return;
  }
  if (/^解绑$/.test(text)) {
    const room = findRoomByChat(plat, chatId);
    if (room) {
      bindRoom(room.id, "", plat);
      await sendToChat(plat, chatId, "已解绑" + label + "侧房间「" + room.title + "」。");
    } else {
      await sendToChat(plat, chatId, "这个" + label + "会话没有绑定任何房间。");
    }
    return;
  }

  // 接管指令：「接管 <id>」或「接管 <tool>:<id>」—— id 允许前缀，但必须全局
  // 唯一命中。形状：claude/codex/pi 是纯 hex；dsh 是 session-<uuid>（扫描器 id
  // 带目录名前缀，且 embed 恢复用的就是这个 fullId）；hermes 只读，单独拦。
  if ((m = text.match(/^接管\s+(?:(claude|codex|pi|dsh|hermes):)?((?:session-)?[0-9a-f][0-9a-f-]{5,70})$/i))) {
    await doTakeover(plat, chatId, (m[1] || "").toLowerCase(), m[2]);
    return;
  }
  if (/^解除接管$/.test(text)) {
    const room = findRoomByChat(plat, chatId);
    const gcStore = require("../groupchat/store");
    if (room && room.kind === "takeover") {
      gcStore.deleteRoom(room.id);
      await sendToChat(plat, chatId, "已解除接管，投影房间「" + room.title + "」已删除（原会话文件未动）。再发「接管 <id>」可重新接回。");
    } else if (room) {
      await sendToChat(plat, chatId, "当前绑定的是群聊房「" + room.title + "」，不是接管房。要断开请发「解绑」。");
    } else {
      await sendToChat(plat, chatId, "这个" + label + "会话没有绑定任何房间，无需解除。");
    }
    return;
  }

  const room = findRoomByChat(plat, chatId);
  if (!room) {
    await sendToChat(plat, chatId, "（未绑定房间）在网页房间标题栏点 📱 复制配对码，然后发：配对 <房间id>");
    return;
  }
  if (!text) {
    if (mtype !== "text") await sendToChat(plat, chatId, "目前只转发文本消息。");
    return;
  }
  const engine = require("../groupchat/engine");
  engine.enqueue(room.id, text, plat);
}

// ---- 出站 ----
// plat 决定用哪一路 api 发。chatId 是目标会话。
async function sendToChat(plat, chatId, text) {
  const s = ST[plat];
  if (!s || !s.api || !chatId) return;
  const body = text.length > MAX_SEND ? text.slice(0, MAX_SEND) + "\n…（已截断）" : text;
  try {
    await s.api.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: body }) },
    });
  } catch (e) {
    s.lastError = "发送失败: " + String(e.message || e);
  }
}

// 定稿消息 → 回平台的文本；返回 null 表示这条不该外发。
// takeover 房间是「主人 ↔ 自己的 agent」私聊投影：agent 回复发纯正文
// （带【名·工具】前缀就出戏了），主人自己的话也不用回显（谁发的谁看见）。
function outgoingText(room, m) {
  const solo = room.kind === "takeover";
  if (m.from === "user") return solo ? null : "👤 " + m.text;
  if (m.from === "member") return solo ? m.text : "【" + m.name + "·" + (m.tool || "") + "】\n" + m.text;
  if (m.from === "sys") return "ℹ " + m.text;
  return null;
}

// engine.appendMsg 的钩子：房间定稿消息 → 各平台。
// user 消息若 src 是某平台（该平台进来的），不回显该平台（防回环），
// 但其它平台仍应收到（A 群发的话要转发到 B 群）。
function onRoomMsg(roomId, m) {
  const room = gcStore.loadRoom(roomId);
  if (!room) return;
  const text = outgoingText(room, m);
  if (text == null) return;

  for (const plat of PLATS) {
    const chatId = room[chatField(plat)];
    if (!chatId || !active(plat)) continue;
    if (m.from === "user" && m.src === plat) continue;   // 该平台自己进来的，不回显
    sendToChat(plat, chatId, text);   // 自己吞错，不阻塞泵
  }
}

module.exports = {
  start, stop, status, active, isAnyActive, bindRoom, findRoomByChat, onRoomMsg, listBindings,
  onBridgeMessage,   // 入站主处理：WSClient 事件与（将来）webhook 模式共用，也供回归测试直接喂事件
  PLATS, chatField,
};
