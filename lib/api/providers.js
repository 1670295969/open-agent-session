// Agent（CLI 供应商）配置域路由：/api/providers*
// 业务实现全在 lib/providers.js，本文件只做 HTTP ↔ 函数 映射。
const { view, setTool, cloneHome, removeHome } = require("../providers");
const { json, readJsonBody } = require("./helpers");

async function handle(req, res, u) {
  const p = u.pathname;

  if (p === "/api/providers" && req.method === "GET") {
    try { return json(res, 200, view()); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 保存单工具配置（bin/args/env 全量覆盖，见 providers.setTool）
  if (p === "/api/providers/set" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, setTool(body)); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 克隆 shadow home（多账号隔离）
  if (p === "/api/providers/clone-home" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, cloneHome(String(body.tool || ""), String(body.name || ""))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/providers/remove-home" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, removeHome(String(body.tool || ""), String(body.name || ""))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  return false;
}

module.exports = { handle };
