// HTTP 路由总入口 —— 只做「前缀 → 域模块」的分发，不写业务逻辑。
// 业务按域拆分在同级目录：
//   api/sessions.js  会话浏览（列表/正文/导出/模型/搜索/删除/回收站）
//   api/run.js       会话执行（新建/终端恢复/嵌入对话 SSE/移交简报）
//   api/worktree.js  Worktree 隔离（审查/回流/删除保护/fan-out/生命周期清理）
//   api/rooms.js     会话室 + 飞书/Lark 桥
//   api/providers.js Agent 配置（CLI binary/args/env + shadow home 多账号）
//   api/misc.js      杂项（文件预览/目录/待办/用量）
//   api/helpers.js   json / body 解析 / 会话文件校验
//   gateway/api.js   网关管理接口（/api/gw/*）
//   gateway/proxy.js 模型转发（/gw/v1/*）
const { serveStatic } = require("./static");
const gwApi = require("./gateway/api");
const gwProxy = require("./gateway/proxy");
const apiSessions = require("./api/sessions");
const apiCockpit = require("./api/cockpit");
const apiRun = require("./api/run");
const apiWorktree = require("./api/worktree");
const apiRooms = require("./api/rooms");
const apiPeer = require("./api/peer");
const apiProviders = require("./api/providers");
const apiMisc = require("./api/misc");
const apiMemory = require("./api/memory");   // 共同记忆（五家同源，独立于 magpie）
const { json, isSameOrigin } = require("./api/helpers");

const isReadMethod = (m) => m === "GET" || m === "HEAD" || m === "OPTIONS";
// 有载荷才有伪造空间：Content-Length > 0 或 transfer-encoding 分块
const hasPayload = (req) =>
  Number(req.headers["content-length"] || 0) > 0 || /chunked/i.test(req.headers["transfer-encoding"] || "");
const isJsonType = (req) =>
  /^application\/(json|[\w.+-]*\+json)\s*(;|$)/.test(String(req.headers["content-type"] || "").toLowerCase());

// 会话域里的 /api/ 处理链：按域依次尝试，第一个命中（返回非 false）即结束。
// 分发顺序 = 调用频率，无功能耦合。
async function handleApi(req, res, u) {
  const p = u.pathname;

  // 🔴 CSRF 总闸：写请求先验来源与媒体类型，再进业务。
  //
  // 背景（实测）：服务只绑回环，但**回环挡不住浏览器**。任意网页都能向
  // 127.0.0.1:8347 发「CORS simple request」——text/plain 的 POST 不触发预检，
  // 一条 fetch 即可打穿 /api/resume（id 拼进 bash -lc，服务账号有 NOPASSWD sudo）。
  // 两处收紧，缺一不可：
  //   ① 来源同源（Origin/Referer 与 Host 比对）——挡跨站，非浏览器客户端放行；
  //   ② 有载荷的写请求必须是 application/json——text/plain 这类 simple request
  //      的载体类型直接 415，浏览器要发 JSON 就必须预检，预检又过不了①。
  // 放在分发之前而不是各 handler 里：30 多个写接口一次覆盖，不会漏新增的。
  // 例外：/api/peer/* 由别的 opensession 实例直连（带 X-Peer-Token），
  // 无 Origin，走①的「非浏览器放行」分支，不受影响。
  if (!isReadMethod(req.method)) {
    if (!isSameOrigin(req)) {
      return json(res, 403, { error: "跨站请求被拒绝（来源与 Host 不同源）" });
    }
    if (hasPayload(req) && !isJsonType(req)) {
      return json(res, 415, {
        error: "写请求必须使用 application/json（收到：" +
          (req.headers["content-type"] || "空") + "）",
      });
    }
  }

  // 网关管理接口单独分文件：供应商 / 路由组 / agent 指向 / 用量
  if (p.startsWith("/api/gw/")) {
    try { return await gwApi.handle(req, res, u); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  const chains = [apiCockpit, apiSessions, apiRun, apiWorktree, apiRooms, apiPeer, apiProviders, apiMisc, apiMemory];
  for (const m of chains) {
    const r = await m.handle(req, res, u);
    if (r !== false) return r;
  }
  return json(res, 404, { error: "not found" });
}

// 模型转发入口。三条路径对应三族协议：
//   /gw/v1/chat/completions  OpenAI Chat
//   /gw/v1/responses         OpenAI Responses
//   /gw/v1/messages          Anthropic Messages
// 另加 /gw/v1/models 让 agent 能列出可用模型（协议之间零成本互检）。
async function handleGateway(req, res, u) {
  const p = u.pathname.replace(/\/+$/, "") || "/gw";

  if (p === "/gw/v1/models" || p === "/gw/models") {
    if (!gwProxy.checkToken(req)) return gwProxy.json(res, 401, { error: { type: "unauthorized", message: "网关口令无效" } });
    const list = require("./gateway/store").allModels();
    return gwProxy.json(res, 200, { object: "list", data: list });
  }

  if (p === "/gw/health") {
    const store = require("./gateway/store");
    const cfg = store.load();
    return gwProxy.json(res, 200, {
      ok: true, enabled: cfg.enabled,
      providers: cfg.providers.length, groups: cfg.groups.length,
    });
  }

  if (req.method !== "POST") {
    return gwProxy.json(res, 405, { error: { type: "method_not_allowed", message: "只接受 POST" } });
  }

  const protocol = gwProxy.parseClientProtocol(p);
  if (!["chat", "responses", "anthropic"].includes(protocol)) {
    return gwProxy.json(res, 404, { error: { type: "not_found", message: "未知端点: " + p } });
  }
  return gwProxy.forward(req, res, { protocol, apiPath: p });
}

async function handle(req, res, u) {
  const u2 = new URL(req.url, "http://localhost");
  try {
    // 模型接口（给 agent 用）：/gw/v1/*  —— 与 /api/ 鉴权边界不同，放在静态之前
    if (u2.pathname.startsWith("/gw/")) return await handleGateway(req, res, u2);
    if (u2.pathname.startsWith("/api/")) return await handleApi(req, res, u2);
    if (serveStatic(u2.pathname, res, req)) return;
    res.writeHead(404);
    res.end("not found");
  } catch (e) {
    try { json(res, 500, { error: String(e) }); } catch {}
  }
}

module.exports = { handle };
