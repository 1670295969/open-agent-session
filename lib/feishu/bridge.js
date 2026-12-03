// 飞书桥：把飞书群/私聊接到 OpenSession 群聊房间（一群 ↔ 一房间）
//
// 连接方式：官方 SDK 的 WSClient 长连接（@larksuiteoapi/node-sdk）。
//   选它而不是 webhook 回调：OpenSession 是本地服务，没有公网 URL，
//   长连接模式由飞书侧反向建连，本机不需要暴露任何端口。
//
// 入站：im.message.receive_v1 → 按 chat_id 找绑定的房间 → engine.enqueue。
//   群聊里飞书默认只把 @机器人 的消息推给应用，正文带 @_user_N 占位符，先剥掉。
//   房间里的 user 消息打 src:"feishu" 标记 —— 出站钩子据此跳过回显，防回环。
//
// 配对：在飞书群里对机器人发「配对 <房间id>」→ 把 chat_id 写进房间档；
//   发「解绑」移除。房间 id 在网页房间标题栏的 📱 按钮里能复制。
//
// 出站：engine.appendMsg 后调 onRoomMsg（软依赖，见 engine.notifyBridge），
//   把 user（非飞书来源）/ member / sys 消息以文本发回绑定的 chat。
//   agent 回答是异步长任务，出站只能等定稿整条发（飞书无流式打字机 API，
//   卡片更新 API 本期不用）。
const store = require("./store");
const gcStore = require("../groupchat/store");

let Lark = null;   // lazy：SDK 没装时本模块仍可 require（start 时才报错）
function loadSdk() {
  if (!Lark) Lark = require("@larksuiteoapi/node-sdk");
  return Lark;
}

// { client, api, status, lastError, startedAt }
const ST = { client: null, api: null, status: "off", lastError: "", startedAt: 0 };

const MAX_SEND = 3800;   // 飞书文本消息上限宽裕，但刷屏内容截断更好读

function active() { return ST.status === "open" || ST.status === "reconnecting"; }

async function start(cfg) {
  if (ST.client) stop();
  if (!cfg.appId || !cfg.appSecret) throw new Error("请先填写 App ID / App Secret");
  const sdk = loadSdk();
  ST.lastError = "";
  ST.status = "connecting";
  ST.startedAt = Date.now();

  ST.api = new sdk.Client({ appId: cfg.appId, appSecret: cfg.appSecret });
  // SDK 的连接失败（invalid appId / token 过期等）很多只走 logger 不进 onError，
  // 注入一个薄 logger 把 error 行抄进 lastError，前端状态栏才看得到真因。
  const logger = {
    error: (...m) => { const t = m.map(String).join(" "); if (/\[ws\]|invalid|error|fail/i.test(t)) { ST.lastError = t.slice(0, 200); ST.status = "error"; } },
    warn: () => {}, info: () => {}, debug: () => {}, trace: () => {},
  };
  ST.client = new sdk.WSClient({
    appId: cfg.appId,
    appSecret: cfg.appSecret,
    logger,
    loggerLevel: sdk.LoggerLevel?.error ?? 0,
    onReady: () => { ST.status = "open"; ST.lastError = ""; },
    onError: (e) => { ST.status = "error"; ST.lastError = String((e && e.message) || e); },
    onReconnecting: () => { if (ST.status !== "error") ST.status = "reconnecting"; },
    onReconnected: () => { ST.status = "open"; },
  });

  try {
    // EventDispatcher 构造只接配置，事件处理器必须走 .register()。
    // 事件键 = 飞书事件名；处理器收到的 data 形如 { event: { message, sender, ... }, header }
    const disp = new sdk.EventDispatcher({});
    disp.register({
      "im.message.receive_v1": (data) => onFeishuMessage(data).catch((e) => { ST.lastError = String(e.message || e); }),
    });
    await ST.client.start({ eventDispatcher: disp });
  } catch (e) {
    try { ST.client.close({ force: true }); } catch {}
    ST.client = null; ST.api = null; ST.status = "error";
    ST.lastError = String((e && e.message) || e);
    throw e;
  }
  return ST.status;
}

function stop() {
  try { if (ST.client) ST.client.close({ force: true }); } catch {}
  ST.client = null; ST.api = null; ST.status = "off";
}

function status() {
  return { status: ST.status, lastError: ST.lastError, startedAt: ST.startedAt, bindings: listBindings() };
}

// ---- 绑定 ----
function findRoomByChat(chatId) {
  if (!chatId) return null;
  for (const r of gcStore.listRooms()) {
    if (r.feishuChatId === chatId) return gcStore.loadRoom(r.id);
  }
  return null;
}

function listBindings() {
  const out = [];
  for (const r of gcStore.listRooms()) {
    if (r.feishuChatId) out.push({ roomId: r.id, roomTitle: r.title, chatId: r.feishuChatId });
  }
  return out;
}

function bindRoom(roomId, chatId) {
  const room = gcStore.loadRoom(roomId);
  if (!room) throw new Error("房间不存在");
  if (chatId) {
    const other = findRoomByChat(chatId);
    if (other && other.id !== roomId) throw new Error("该飞书会话已绑定房间「" + other.title + "」，先解绑");
  }
  room.feishuChatId = chatId || "";
  gcStore.saveRoom(room);
  return room;
}

// ---- 入站 ----
// SDK 长连接模式把事件扁平化：处理器收到的 data 里 message / sender 是顶层
// 字段（不是 data.event.message —— 那是原始 webhook 结构）。
async function onFeishuMessage(data) {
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

  // 配对指令优先：任何绑定/换绑都用它，不要求先有绑定
  let m;
  if ((m = text.match(/^配对\s+([0-9a-f-]{6,64})$/i))) {
    try {
      const room = bindRoom(m[1], chatId);
      await sendToChat(chatId, "✅ 已绑定 OpenSession 房间「" + room.title + "」。\n直接发消息就是给房间发指令；发「解绑」断开。");
    } catch (e) {
      await sendToChat(chatId, "❌ 配对失败：" + e.message);
    }
    return;
  }
  if (/^解绑$/.test(text)) {
    const room = findRoomByChat(chatId);
    if (room) {
      bindRoom(room.id, "");
      await sendToChat(chatId, "已解绑房间「" + room.title + "」。");
    } else {
      await sendToChat(chatId, "这个会话没有绑定任何房间。");
    }
    return;
  }

  const room = findRoomByChat(chatId);
  if (!room) {
    await sendToChat(chatId, "（未绑定房间）在网页房间标题栏点 📱 复制配对码，然后发：配对 <房间id>");
    return;
  }
  if (!text) {
    if (mtype !== "text") await sendToChat(chatId, "目前只转发文本消息。");
    return;
  }
  const engine = require("../groupchat/engine");
  engine.enqueue(room.id, text, "feishu");
}

// ---- 出站 ----
async function sendToChat(chatId, text) {
  if (!ST.api || !chatId) return;
  const body = text.length > MAX_SEND ? text.slice(0, MAX_SEND) + "\n…（已截断）" : text;
  try {
    await ST.api.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text: body }) },
    });
  } catch (e) {
    ST.lastError = "发送失败: " + String(e.message || e);
  }
}

// engine.appendMsg 的钩子：房间定稿消息 → 飞书。
// src==="feishu" 的 user 消息是飞书自己进来的，不回显（防回环）。
function onRoomMsg(roomId, m) {
  if (!active()) return;
  const room = gcStore.loadRoom(roomId);
  if (!room || !room.feishuChatId) return;
  if (m.from === "user" && m.src === "feishu") return;
  let text = "";
  if (m.from === "user") text = "👤 " + m.text;
  else if (m.from === "member") text = "【" + m.name + "·" + (m.tool || "") + "】\n" + m.text;
  else if (m.from === "sys") text = "ℹ " + m.text;
  else return;
  sendToChat(room.feishuChatId, text);   // 自己吞错，不阻塞泵
}

module.exports = { start, stop, status, active, bindRoom, findRoomByChat, onRoomMsg, listBindings };
