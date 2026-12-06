// HTTP 层公共辅助：response 编码、body 解析、会话文件合法性校验
// （业务路由不放这里，按域拆分在同级 sessions.js / worktree.js / rooms.js / misc.js）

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

module.exports = { json, readJsonBody, validSessionFile };
