// 入站对等 API —— 本机「被别人加成员」时对外暴露的受保护接口。
// 全部挂在 /api/peer/* 下，先过 peerAuth.check（配对令牌），高危回合再查 allowLocalTurn。
//
//   GET  /api/peer/hello         配对握手：回本机 peerId / 支持的工具 / 版本（免令牌，让前端能先探活再决定配对；仅暴露非敏感标识）
//   GET  /api/peer/sessions      本机可用会话列表（供对端挑要绑定的会话）—— 令牌
//   POST /api/peer/embed         驱动本机 agent 跑一回合（SSE 流）—— 令牌 + allowLocalTurn
//   POST /api/peer/run/attach    断线续播某 runId 的事件（SSE）—— 令牌
//   GET  /api/peer/run/status    回合状态 —— 令牌
//   POST /api/peer/run/stop      终止本机某回合 —— 令牌
//
// embed / attach 复用本地 embedRun 与 runs 注册表：回合与连接解耦那套（断线不杀进程、
// 缓冲补发）在这里同样成立 —— 对端 SSE 断了，本机 agent 继续跑，事件进缓冲等重连。
const { json, readJsonBody } = require("./helpers");
const peerAuth = require("../peer/auth");
const peerStore = require("../peer/store");
const ssrf = require("../ssrf");
const { embedRun } = require("../embed");
const runs = require("../embed/runs");
const { SUPPORTED_TOOLS, CREATABLE_TOOLS } = require("../embed");
const { getAllSessions } = require("../sessions");

// 出站小工具：受 SSRF 保护的 JSON 请求（配对/浏览远端会话用）。
// pinnedLookup 在 safeRequest 内部完成 —— 校验与连接同一批 IP。
function remoteJson(pr, path, method, body, timeout, cb) {
  ssrf.safeRequest(pr.url.replace(/\/+$/, "") + path, {
    method, timeout,
    headers: Object.assign({ "Content-Type": "application/json" }, peerStore.authHeaders(pr.url)),
    body: body ? JSON.stringify(body) : undefined,
  }, (e, res) => {
    if (e) return cb(e);
    let buf = "";
    res.on("data", (c) => { buf += c; if (buf.length > 4e6) res.destroy(); });
    res.on("end", () => {
      if (res.statusCode !== 200) {
        let msg = "HTTP " + res.statusCode;
        try { msg = (JSON.parse(buf).error) || msg; } catch {}
        return cb(new Error(msg));
      }
      try { cb(null, JSON.parse(buf)); } catch (err) { cb(err); }
    });
    res.on("error", cb);
  });
}

function helloRemote(chk, hdrs, cb) {
  // chk.url 是 URL 对象，字符串化带尾斜杠 —— 直接拼 path 会出双斜杠 404，
  // 用 href 去尾斜杠再拼。
  ssrf.safeRequest(chk.url.href.replace(/\/+$/, "") + "/api/peer/hello", { method: "GET", timeout: 8000, headers: hdrs }, (e, res) => {
    if (e) return cb(e);
    let buf = "";
    res.on("data", (c) => (buf += c));
    res.on("end", () => {
      if (res.statusCode !== 200) {
        let msg = "HTTP " + res.statusCode;
        try { msg = (JSON.parse(buf).error) || msg; } catch {}
        return cb(new Error(msg));
      }
      try { cb(null, JSON.parse(buf)); } catch (err) { cb(err); }
    });
    res.on("error", cb);
  });
}

function sseHead(res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
}

// SSE 客户端断开只摘订阅（embedRun / attach 内部已如此），回合不受影响。
// 这里统一记录来源 peerId 供排障。
async function handle(req, res, u) {
  const p = u.pathname;

  // —— 本机管理域（本地 UI 用，与 /api/feishu/config 同级信任；局域网单用户前提）——
  if (p === "/api/peers/config" && req.method === "GET") {
    const cfg = peerStore.load();
    return json(res, 200, {
      peerId: cfg.peerId, inboundToken: cfg.inboundToken,
      enabled: cfg.enabled, allowLocalTurn: cfg.allowLocalTurn,
      peers: peerStore.listPeers(),
    });
  }
  if (p === "/api/peers/config" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const cfg = peerStore.load();
    if (body.enabled !== undefined) cfg.enabled = !!body.enabled;
    if (body.allowLocalTurn !== undefined) cfg.allowLocalTurn = !!body.allowLocalTurn;
    if (body.rotToken) cfg.inboundToken = peerStore.newToken(); // 换令牌=踢掉所有旧配对
    peerStore.save(cfg);
    return json(res, 200, { ok: true, inboundToken: cfg.inboundToken, enabled: cfg.enabled });
  }
  // 添加对端：先过 SSRF + hello 验令牌，通过才入库（避免存个坏配对）
  if (p === "/api/peers/add" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const url = String(body.url || "").trim().replace(/\/+$/, "");
    const token = String(body.token || "").trim();
    if (!url || !token) return json(res, 400, { error: "缺少对端地址或配对令牌" });
    const chk = await ssrf.assertSafeUrl(url);
    if (!chk.ok) return json(res, 400, { error: "地址校验未通过：" + chk.error });
    const hdrs = { "X-Peer-Token": token, "X-From-Peer": peerStore.self().peerId };
    helloRemote(chk, hdrs, (e, info) => {
      if (e) return json(res, 400, { error: "连接对端失败：" + String(e.message || e) });
      peerStore.upsertPeer({ url, name: String(body.name || info.peerId || "").slice(0, 40),
        peerId: info.peerId, token, ok: true });
      return json(res, 200, { ok: true, peerId: info.peerId, tools: info.tools });
    });
    return;
  }
  // 重测一个已配对的对端
  if (p === "/api/peers/ping" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const pr = peerStore.getPeer(body.url);
    if (!pr) return json(res, 404, { error: "未配对" });
    const chk = await ssrf.assertSafeUrl(pr.url);
    if (!chk.ok) return json(res, 400, { error: "地址校验未通过：" + chk.error });
    helloRemote(chk, peerStore.authHeaders(pr.url), (e, info) => {
      if (e) { peerStore.upsertPeer({ url: pr.url, ok: false }); return json(res, 200, { ok: false, error: String(e.message || e) }); }
      peerStore.upsertPeer({ url: pr.url, peerId: info.peerId, ok: true });
      return json(res, 200, { ok: true, peerId: info.peerId, tools: info.tools });
    });
    return;
  }
  if (p === "/api/peers/del" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    return json(res, 200, { ok: true, left: peerStore.removePeer(body.url) });
  }
  // 浏览远端会话（带 SSRF + 令牌，给加成员弹窗用）
  if (p === "/api/peers/sessions" && req.method === "GET") {
    const url0 = String(u.searchParams.get("url") || "");
    const pr = peerStore.getPeer(url0);
    if (!pr) return json(res, 404, { error: "未配对" });
    if (!pr.ok) return json(res, 400, { error: "该对端上次校验失败，请先重测连接" });
    remoteJson(pr, "/api/peer/sessions", "GET", null, 20000, (e, d) => {
      if (e) return json(res, 502, { error: "远端会话读取失败：" + String(e.message || e) });
      return json(res, 200, d);
    });
    return;
  }

  if (!p.startsWith("/api/peer/")) return false;

  // —— 握手：验证令牌后回本机标识。带令牌才校验（配对时前端已持完整邀请码含令牌），
  // 无令牌探测 → 401，不泄露机器信息。这样「错令牌配对」会在 add 阶段直接失败。
  if (p === "/api/peer/hello" && req.method === "GET") {
    const a = peerAuth.check(req, false);
    if (!a.ok) return json(res, a.code, { error: a.error });
    const cfg = a.cfg;
    return json(res, 200, {
      peerId: cfg.peerId,
      tools: CREATABLE_TOOLS,
      supported: SUPPORTED_TOOLS,
      allowLocalTurn: cfg.allowLocalTurn,
      version: "1",
    });
  }

  // —— 以下都要令牌 ——
  const turn = p === "/api/peer/embed";
  const a = peerAuth.check(req, turn);
  if (!a.ok) return json(res, a.code, { error: a.error });

  if (p === "/api/peer/sessions" && req.method === "GET") {
    const list = await getAllSessions(u.searchParams.get("force") === "1");
    // 只回成员绑定所需字段，瘦身跨网络传输
    const slim = (Array.isArray(list) ? list : []).map((s) => ({
      tool: s.tool, id: s.id, fullId: s.fullId, file: s.file,
      cwd: s.cwd, title: (s.title || "").slice(0, 120), mtime: s.mtime,
    }));
    return json(res, 200, { sessions: slim, peerId: a.cfg.peerId });
  }

  if (p === "/api/peer/embed" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    // 安全：对端只能驱动本机真实存在的工具会话；cwd 交由 embed 层校验（resolveCwd）
    if (!CREATABLE_TOOLS.includes(body.tool)) return json(res, 400, { error: "不支持的工具" });
    // 🔴 不能先 sseHead —— embedRun 自己 writeHead，双写头会抛
    // ERR_HTTP_HEADERS_SENT 把连接挂死（实测踩过）
    return embedRun(body, res);
  }

  if (p === "/api/peer/run/attach" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { body = {}; }
    const runId = String(body.runId || "");
    const since = Number(body.since) || 0;
    const run = runs.get(runId);
    sseHead(res);
    const send = (o) => { try { res.write("data: " + JSON.stringify(o) + "\n\n"); } catch {} };
    if (!run) { send({ t: "err", s: "run 不存在或已过期" }); send({ t: "done" }); return res.end(); }
    let ended = false;
    for (const ev of runs.eventsSince(runId, since)) { send(ev); if (ev.t === "done") ended = true; }
    if (ended) return res.end();
    const unsub = runs.subscribe(runId, (ev) => { send(ev); if (ev.t === "done") { try { res.end(); } catch {} } });
    res.on("close", () => { if (unsub) unsub(); });
    return;
  }

  if (p === "/api/peer/run/status" && req.method === "GET") {
    return json(res, 200, runs.status(u.searchParams.get("runId") || ""));
  }

  if (p === "/api/peer/run/stop" && req.method === "POST") {
    let body = {};
    try { body = await readJsonBody(req); } catch {}
    return json(res, 200, { ok: runs.stop(String(body.runId || "")) });
  }

  return json(res, 404, { error: "peer 路由不存在" });
}

module.exports = { handle };
