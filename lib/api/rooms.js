// 多 Agent 会话室 + 全局共享记忆库 + 飞书/Lark 桥域路由
const roomApi = require("../groupchat/engine");
const board = require("../board");
const fsBridge = require("../feishu/bridge");
const fsStore = require("../feishu/store");
const { json, readJsonBody } = require("./helpers");

async function handle(req, res, u) {
  const p = u.pathname;
  const isPost = req.method === "POST";

  // ---- 会话室 ----
  if (p === "/api/rooms") return json(res, 200, roomApi.listRooms());

  if (p === "/api/room") {
    const st = roomApi.roomState(u.searchParams.get("id"));
    return st ? json(res, 200, st) : json(res, 404, { error: "房间不存在" });
  }

  // SSE 订阅：直接接管 res
  if (p === "/api/room/events") return roomApi.subscribe(u.searchParams.get("id"), res);

  if (p === "/api/room/create" && isPost) {
    try { return json(res, 200, roomApi.createRoom(await readJsonBody(req))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/room/send" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const text = String(body.text || "").trim();
    if (!text) return json(res, 400, { error: "消息为空" });
    if (!roomApi.loadRoom(body.id)) return json(res, 404, { error: "房间不存在" });
    return json(res, 200, { ok: true, queued: roomApi.enqueue(body.id, text) });
  }

  if (p === "/api/room/stop" && isPost) {
    try { roomApi.stopRoom((await readJsonBody(req)).id); return json(res, 200, { ok: true }); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/room/member" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      if (body.act === "add") return json(res, 200, roomApi.addMember(body.id, body));
      if (body.act === "del") { roomApi.delMember(body.id, body.mid); return json(res, 200, { ok: true }); }
      return json(res, 400, { error: "bad act" });
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/room/delete" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    roomApi.stopRoom(body.id);
    return json(res, 200, { ok: roomApi.deleteRoom(body.id) });
  }

  // ---- 飞书 / Lark 桥 ----
  if (p === "/api/feishu/config" && req.method === "GET") {
    return json(res, 200, fsStore.redact(fsStore.load()));
  }
  if (p === "/api/feishu/config" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const plat = body.plat || "feishu";
    if (!fsStore.PLATS.includes(plat)) return json(res, 400, { error: "未知平台: " + plat });
    try {
      const saved = fsStore.savePlatform(plat, {
        appId: body.appId,
        // appSecret 留空 = 不改（前端回显是打码的）
        appSecret: body.appSecret,
        enabled: body.enabled,
      });
      return json(res, 200, fsStore.redact(saved));
    } catch (e) { return json(res, 400, { error: String(e.message || e) }); }
  }
  if (p === "/api/feishu/status") {
    try { return json(res, 200, fsBridge.status()); }
    catch (e) {
      return json(res, 200, {
        platforms: {
          feishu: { status: "error", lastError: String(e.message || e) },
          lark: { status: "error", lastError: String(e.message || e) },
        },
        bindings: [],
      });
    }
  }
  if (p === "/api/feishu/start" && isPost) {
    let body = {};
    try { body = (await readJsonBody(req)) || {}; } catch { body = {}; }
    const plat = body.plat || "feishu";
    if (!fsBridge.PLATS.includes(plat)) return json(res, 400, { error: "未知平台: " + plat });
    const cfg = fsStore.load()[plat];
    if (!cfg.appId || !cfg.appSecret) return json(res, 400, { error: "缺少该平台的 App ID / App Secret" });
    try {
      const status = await fsBridge.start(plat, cfg);
      fsStore.savePlatform(plat, { enabled: true });
      return json(res, 200, { ok: true, status });
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/feishu/stop" && isPost) {
    let body = {};
    try { body = (await readJsonBody(req)) || {}; } catch { body = {}; }
    const plat = body.plat;   // 不传 = 全断
    fsBridge.stop(plat);
    if (plat && fsStore.PLATS.includes(plat)) fsStore.savePlatform(plat, { enabled: false });
    else if (!plat) { const all = fsStore.load(); all.feishu.enabled = false; all.lark.enabled = false; fsStore.save(all); }
    return json(res, 200, { ok: true });
  }
  if (p === "/api/feishu/bind" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      const room = fsBridge.bindRoom(body.roomId, body.chatId || "", body.plat || "feishu");
      return json(res, 200, { ok: true, feishuChatId: room.feishuChatId || "", larkChatId: room.larkChatId || "" });
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // ---- 全局共享记忆库（黑板）----
  if (p === "/api/board" && req.method === "GET") {
    const sinceSeq = Number(u.searchParams.get("since") || 0);
    return json(res, 200, { items: sinceSeq ? board.since(sinceSeq) : board.list(), count: board.list().length });
  }
  if (p === "/api/board/put" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const it = board.put({ key: body.key, text: body.text, author: body.author || "user" });
    return it ? json(res, 200, { ok: true, item: it }) : json(res, 400, { error: "text 不能为空" });
  }
  if (p === "/api/board/del" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    return json(res, 200, { ok: board.del(body.bid) });
  }
  if (p === "/api/board/clear" && isPost) {
    return json(res, 200, { ok: board.clear() });
  }

  // 房间接/断全局记忆库
  if (p === "/api/room/board" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, { ok: true, board: roomApi.setBoard(body.id, body.on) }); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  return false;
}

module.exports = { handle };
