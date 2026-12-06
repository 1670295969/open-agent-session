// HTTP 路由表
const { getAllSessions, invalidateSessions } = require("./sessions");
const { parseSession } = require("./parsers");
const { exportMarkdown, exportFilename } = require("./exporter");
const { resumeSession, newSession } = require("./terminal");
const { embedRun } = require("./embed");
const { modelCatalog } = require("./models");
const { serveStatic } = require("./static");
const { moveToTrash, resolveDeletable, trashDir } = require("./trash");
const { platformName, IS_WIN, IS_MAC } = require("./platform");
const { search, invalidateSearch } = require("./search");
const { peek, serveRaw, openInEditor } = require("./fileview");
const { browseDir } = require("./cwd");
const gwApi = require("./gateway/api");
const gwProxy = require("./gateway/proxy");
const { buildHandoff } = require("./handoff");
const { scanTodos, setTodoState } = require("./todos");
const { usageSummary } = require("./usage");
const { createAndResume, listWorktrees, wtDiff, mergeBack, removeWt, wtStatus,
  fanoutStart, fanStatus, fanKill } = require("./worktree");
const termImpl = require("./terminal");
const roomApi = require("./groupchat/engine");
const fsBridge = require("./feishu/bridge");
const fsStore = require("./feishu/store");

function json(res, code, obj, extraHeaders = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(obj));
}

// 读取 POST body 并解析 JSON
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { resolve(JSON.parse(body || "{}")); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

// 会话文件合法性：jsonl，hermes 的 json，dsh 的多帧 zstd
function validSessionFile(file, tool) {
  if (!file) return false;
  if (tool === "hermes") return file.endsWith(".json");
  if (tool === "dsh") return file.endsWith(".jsonl.zstd");
  return file.endsWith(".jsonl");
}

async function handleApi(req, res, u) {
  const p = u.pathname;

  // 网关管理接口单独分文件：供应商 / 路由组 / agent 指向 / 用量
  if (p.startsWith("/api/gw/")) {
    try { return await gwApi.handle(req, res, u); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/sessions") {
    const s = await getAllSessions(u.searchParams.get("force") === "1");
    return json(res, 200, s);
  }

  if (p === "/api/session") {
    const file = u.searchParams.get("file");
    const tool = u.searchParams.get("tool") || "";
    if (!validSessionFile(file, tool)) return json(res, 400, { error: "bad file" });
    try { return json(res, 200, await parseSession(file, tool)); }
    catch (e) { return json(res, 500, { error: String(e) }); }
  }

  if (p === "/api/export") {
    const file = u.searchParams.get("file");
    const tool = u.searchParams.get("tool") || "";
    const title = u.searchParams.get("title") || "session";
    const id = u.searchParams.get("id") || "";
    const cwd = u.searchParams.get("cwd") || "";
    if (!validSessionFile(file, tool)) return json(res, 400, { error: "bad file" });
    try {
      const md = await exportMarkdown({ file, tool, title, id, cwd });
      const body = Buffer.from(md, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${exportFilename(title, tool)}"`,
        "Content-Length": body.length,
      });
      return res.end(body);
    } catch (e) { return json(res, 500, { error: String(e) }); }
  }

  // 本地文件预览：正文里点的路径（可带 :44 行号）在这里读成一个文本窗口。
  // cwd 由前端带上（会话的工作目录），相对路径按它解析。
  if (p === "/api/peek") {
    const target = u.searchParams.get("path") || "";
    const cwd = u.searchParams.get("cwd") || "";
    const from = Number(u.searchParams.get("from")) || 0;
    const line = Number(u.searchParams.get("line")) || 0;
    if (!target) return json(res, 400, { ok: false, error: "path 为空" });
    try { return json(res, 200, await peek(target, cwd, { from, line })); }
    catch (e) { return json(res, 500, { ok: false, error: String(e.message || e) }); }
  }

  // 目录浏览：新建会话的文件夹选择器用（只列子目录）
  if (p === "/api/browse") {
    return json(res, 200, browseDir(
      u.searchParams.get("path") || "",
      { all: u.searchParams.get("all") === "1" }
    ));
  }

  // 原样字节：图片预览 / 下载用
  if (p === "/api/raw") {
    return serveRaw(u.searchParams.get("path") || "", u.searchParams.get("cwd") || "", res);
  }

  // 在编辑器里打开并定位到行
  if (p === "/api/open" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); }
    catch { return json(res, 400, { error: "bad json" }); }
    try {
      return json(res, 200, openInEditor(
        String(body.path || ""), Number(body.line) || 0
      ));
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/models") {
    // force=1 跳过 10 分钟缓存：指向 / 还原 agent 后要立刻看到新清单。
    // 与 /api/sessions 的 force 参数保持同一套约定，前端不用记两套写法。
    return json(res, 200, modelCatalog(u.searchParams.get("force") === "1"));
  }

  // 全文搜索：跨会话搜消息正文 + 思考内容。
  // since 是毫秒时间戳，前端「最近 7 天」这类筛选直接传值，后端在扫描结果上先过滤。
  if (p === "/api/search") {
    const q = u.searchParams.get("q") || "";
    const tool = u.searchParams.get("tool") || "all";
    const since = Number(u.searchParams.get("since")) || 0;
    if (!q.trim()) return json(res, 200, { q: "", took: 0, total: 0, truncated: false, results: [] });
    try { return json(res, 200, await search(q, { tool, since })); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 删除会话：移入回收站（不是物理删除），可还原
  if (p === "/api/delete" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); }
    catch { return json(res, 400, { error: "bad json" }); }

    const chk = resolveDeletable(body.file);
    if (!chk.ok) return json(res, 403, { error: chk.error });

    try {
      // dsh 的会话要连目录一起进回收站（trashTarget），否则留下空目录和锁文件
      const r = moveToTrash(chk.trashTarget || chk.real);
      invalidateSessions();
      invalidateSearch();
      return json(res, 200, { ok: true, trashed: r.name, size: r.size });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  // 批量删除：逐条校验，任何一条不合法就跳过（不整批失败）
  if (p === "/api/delete-batch" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); }
    catch { return json(res, 400, { error: "bad json" }); }

    const files = Array.isArray(body.files) ? body.files : [];
    if (!files.length) return json(res, 400, { error: "files 为空" });

    const done = [], failed = [];
    for (const f of files) {
      const chk = resolveDeletable(f);
      if (!chk.ok) { failed.push({ file: f, error: chk.error }); continue; }
      try { const r = moveToTrash(chk.trashTarget || chk.real); done.push(r.name); }
      catch (e) { failed.push({ file: f, error: String(e.message || e) }); }
    }
    if (done.length) { invalidateSessions(); invalidateSearch(); }
    return json(res, 200, { ok: failed.length === 0, deleted: done.length, failed });
  }

  // 回收站位置 + 运行平台（前端提示文案按平台切换措辞）
  if (p === "/api/trash") {
    return json(res, 200, {
      dir: trashDir, platform: platformName(),
      isWin: IS_WIN, isMac: IS_MAC,
    });
  }

  if (p === "/api/new" && req.method === "POST") {
    try { return json(res, 200, newSession(await readJsonBody(req))); }
    // 取 e.message：校验类错误（目录不存在等）要原样给用户看，
    // String(e) 会带上 "Error: " 前缀，显示成「失败: Error: 工作目录…」
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/resume" && req.method === "POST") {
    try { return json(res, 200, resumeSession(await readJsonBody(req))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/embed" && req.method === "POST") {
    try { return embedRun(await readJsonBody(req), res); }
    catch (e) { return json(res, 500, { error: String(e) }); }
  }

  // ---- 会话移交：生成跨 Agent 续接简报 ----
  if (p === "/api/handoff") {
    const file = u.searchParams.get("file");
    const tool = u.searchParams.get("tool") || "";
    const title = u.searchParams.get("title") || "";
    const cwd = u.searchParams.get("cwd") || "";
    const id = u.searchParams.get("id") || "";
    const turns = Number(u.searchParams.get("turns")) || 0;
    if (!validSessionFile(file, tool)) return json(res, 400, { error: "bad file" });
    try { return json(res, 200, await buildHandoff({ file, tool, title, cwd, id, turns })); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // ---- 待办：跨会话扫描 / 勾选状态 ----
  if (p === "/api/todos" && req.method === "GET") {
    try {
      return json(res, 200, await scanTodos({
        withDone: u.searchParams.get("done") === "1",
        tool: u.searchParams.get("tool") || "all",
      }));
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/todos/toggle" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, setTodoState(String(body.key || ""), body)); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // ---- 用量可视化 ----
  if (p === "/api/usage") {
    const days = Math.min(365, Number(u.searchParams.get("days")) || 30);
    try { return json(res, 200, await usageSummary({ days })); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // ---- Worktree 隔离恢复 ----
  if (p === "/api/worktree" && req.method === "GET") {
    try { return json(res, 200, { worktrees: listWorktrees() }); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/resume-worktree" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      const r = createAndResume({
        tool: body.tool, id: body.id, file: body.file,
        cwd: body.cwd, baseRef: body.baseRef,
      });
      // worktree 建好后，在 worktree 目录里开终端跑恢复命令
      const t = termImpl.openTerminal(r.cmd, r.worktree);
      return json(res, 200, { ...r, terminal: t });
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  // ---- Worktree 审查 / 回流 / 删除保护 / fan-out（借鉴 Orca） ----
  if (p === "/api/worktree/status") {
    try { return json(res, 200, { worktrees: wtStatus() }); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/worktree/diff" && req.method === "GET") {
    try { return json(res, 200, wtDiff(u.searchParams.get("path"))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/worktree/mergeback" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, mergeBack(body)); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/worktree/remove" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, removeWt(body)); }
    catch (e) {
      const msg = String(e.message || e);
      // 删除保护：把结构化原因原样回给前端（脏文件列表），前端弹确认
      if (msg.startsWith("{")) {
        try { return json(res, 409, JSON.parse(msg)); } catch {}
      }
      return json(res, 500, { error: msg });
    }
  }
  if (p === "/api/fanout/start" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, fanoutStart(body)); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/fanout" && req.method === "GET") {
    try { return json(res, 200, fanStatus(u.searchParams.get("gid"))); }
    catch (e) { return json(res, 404, { error: String(e.message || e) }); }
  }
  if (p === "/api/fanout/kill" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, fanKill(body.gid)); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // ---- 群聊 / 多 agent 会话室 ----
  if (p === "/api/rooms" && req.method === "GET") {
    return json(res, 200, roomApi.listRooms());
  }
  if (p === "/api/room" && req.method === "GET") {
    const st = roomApi.roomState(u.searchParams.get("id"));
    return st ? json(res, 200, st) : json(res, 404, { error: "房间不存在" });
  }
  if (p === "/api/room/events" && req.method === "GET") {
    return roomApi.subscribe(u.searchParams.get("id"), res);
  }
  if (p === "/api/room/create" && req.method === "POST") {
    try { return json(res, 200, roomApi.createRoom(await readJsonBody(req))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/room/send" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const text = String(body.text || "").trim();
    if (!text) return json(res, 400, { error: "消息为空" });
    if (!roomApi.loadRoom(body.id)) return json(res, 404, { error: "房间不存在" });
    return json(res, 200, { ok: true, queued: roomApi.enqueue(body.id, text) });
  }
  if (p === "/api/room/stop" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    roomApi.stopRoom(body.id);
    return json(res, 200, { ok: true });
  }
  if (p === "/api/room/member" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      if (body.act === "add") return json(res, 200, roomApi.addMember(body.id, body));
      if (body.act === "del") { roomApi.delMember(body.id, body.mid); return json(res, 200, { ok: true }); }
      return json(res, 400, { error: "bad act" });
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/room/delete" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    roomApi.stopRoom(body.id);
    return json(res, 200, { ok: roomApi.deleteRoom(body.id) });
  }

  // ---- 桥（多 agent 群聊接入飞书 / Lark） ----
  if (p === "/api/feishu/config" && req.method === "GET") {
    return json(res, 200, fsStore.redact(fsStore.load()));
  }
  if (p === "/api/feishu/config" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const plat = body.plat || "feishu";
    if (!fsStore.PLATS.includes(plat)) return json(res, 400, { error: "未知平台: " + plat });
    try {
      const saved = fsStore.savePlatform(plat, {
        appId: body.appId,
        // appSecret 留空 = 不改（前端回显是打码的，没法原样回填）
        appSecret: body.appSecret,
        enabled: body.enabled,
      });
      return json(res, 200, fsStore.redact(saved));
    } catch (e) { return json(res, 400, { error: String(e.message || e) }); }
  }
  if (p === "/api/feishu/status" && req.method === "GET") {
    try { return json(res, 200, fsBridge.status()); }
    catch (e) { return json(res, 200, { platforms: { feishu: { status: "error", lastError: String(e.message || e) }, lark: { status: "error", lastError: String(e.message || e) } }, bindings: [] }); }
  }
  if (p === "/api/feishu/start" && req.method === "POST") {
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
  if (p === "/api/feishu/stop" && req.method === "POST") {
    let body = {};
    try { body = (await readJsonBody(req)) || {}; } catch { body = {}; }
    const plat = body.plat;   // 不传 = 全断
    fsBridge.stop(plat);
    if (plat && fsStore.PLATS.includes(plat)) fsStore.savePlatform(plat, { enabled: false });
    else if (!plat) { const all = fsStore.load(); all.feishu.enabled = false; all.lark.enabled = false; fsStore.save(all); }
    return json(res, 200, { ok: true });
  }
  if (p === "/api/feishu/bind" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      const room = fsBridge.bindRoom(body.roomId, body.chatId || "", body.plat || "feishu");
      return json(res, 200, { ok: true, feishuChatId: room.feishuChatId || "", larkChatId: room.larkChatId || "" });
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  return json(res, 404, { error: "not found" });
}

async function handle(req, res, u) {
  const u2 = new URL(req.url, "http://localhost");
  try {
    // 模型接口（给 agent 用）：/gw/v1/*
    // 放在静态路由之前，且与 /api/ 分开 —— 这两套的鉴权边界不同
    if (u2.pathname.startsWith("/gw/")) return await handleGateway(req, res, u2);
    if (u2.pathname.startsWith("/api/")) return await handleApi(req, res, u2);
    if (serveStatic(u2.pathname, res, req)) return;
    res.writeHead(404);
    res.end("not found");
  } catch (e) {
    try { json(res, 500, { error: String(e) }); } catch {}
  }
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

module.exports = { handle };
