// 会话执行域路由：新建 / 恢复（终端）/ 页面内嵌入对话（SSE）/ 跨 Agent 移交简报
const { resumeSession, newSession } = require("../terminal");
const { embedRun } = require("../embed");
const { buildHandoff } = require("../handoff");
const { json, validSessionFile, readJsonBody } = require("./helpers");

async function handle(req, res, u) {
  const p = u.pathname;

  if (p === "/api/new" && req.method === "POST") {
    try { return json(res, 200, newSession(await readJsonBody(req))); }
    // 取 e.message：校验类错误（目录不存在等）要原样给用户看，
    // String(e) 会带上 "Error: " 前缀
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/resume" && req.method === "POST") {
    try { return json(res, 200, resumeSession(await readJsonBody(req))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 页面内对话（SSE 流）：embedRun 直接接管 res，不走 json 封装
  if (p === "/api/embed" && req.method === "POST") {
    try { return embedRun(await readJsonBody(req), res); }
    catch (e) { return json(res, 500, { error: String(e) }); }
  }

  // 会话移交：生成跨 Agent 续接简报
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

  return false;
}

module.exports = { handle };
