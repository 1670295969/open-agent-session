// 杂项工具域路由：文件预览(peek/raw/编辑器) / 目录浏览 / 待办 / 用量
const { peek, serveRaw, openInEditor } = require("../fileview");
const { browseDir } = require("../cwd");
const { scanTodos, setTodoState } = require("../todos");
const { usageSummary } = require("../usage");
const { json, readJsonBody } = require("./helpers");

async function handle(req, res, u) {
  const p = u.pathname;

  // 本地文件预览：正文里点的路径（可带行号）读成一个文本窗口。cwd 由前端带上。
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
    return json(res, 200, browseDir(u.searchParams.get("path") || "", { all: u.searchParams.get("all") === "1" }));
  }

  // 原样字节：图片预览 / 下载用
  if (p === "/api/raw") {
    return serveRaw(u.searchParams.get("path") || "", u.searchParams.get("cwd") || "", res);
  }

  // 在编辑器里打开并定位到行
  if (p === "/api/open" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, openInEditor(String(body.path || ""), Number(body.line) || 0)); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 待办：跨会话扫描 / 勾选状态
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

  // 用量可视化
  if (p === "/api/usage") {
    const days = Math.min(365, Number(u.searchParams.get("days")) || 30);
    try { return json(res, 200, await usageSummary({ days })); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  return false;
}

module.exports = { handle };
