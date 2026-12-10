// HTTP 层公共辅助：response 编码、body 解析、来源校验、会话文件合法性校验
// （业务路由不放这里，按域拆分在同级 sessions.js / worktree.js / rooms.js / misc.js）

function json(res, code, obj, extraHeaders = {}) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(JSON.stringify(obj));
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;

// 读取 POST body 并解析 JSON。
//
// 🔴 Content-Type 必须显式是 application/json —— 这不是洁癖，是 CSRF 的第一道闸门。
//   浏览器对「跨站 + 非 JSON Content-Type」的 POST 走 simple request，**不发预检**，
//   于是任意网页都能往 127.0.0.1:8347 发 `Content-Type: text/plain` 的请求。
//   旧实现不看 Content-Type 就 JSON.parse，等于把全部写接口白送给任意网页
//   （实测：一条 fetch 即可驱动 /api/resume 执行任意命令）。
//   反过来，跨站要发 application/json 就必须先预检，预检又由 isSameOrigin 挡掉。
//
// 例外：不带 body 的写请求（如 /api/board/clear）前端不设 Content-Type，
//   此时 body 为空，按 {} 处理 —— 没有载荷就没有可伪造的内容，无风险。
//   本服务没有 multipart 上传接口，不需要媒体类型白名单（若将来加，须在此放行）。
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const ctype = String(req.headers["content-type"] || "").toLowerCase();
    let body = "";
    let size = 0;
    let rejected = false;
    const fail = (msg, code) => {
      if (rejected) return;
      rejected = true;
      const err = new Error(msg);
      err.statusCode = code;
      reject(err);
    };
    // 有载荷就要求 JSON：text/plain / x-www-form-urlencoded 是 CSRF 的经典载体，
    // 一律 415。
    req.on("data", (c) => {
      if (rejected) return;
      if (size === 0 && !/^application\/(json|[\w.+-]*\+json)\s*(;|$)/.test(ctype)) {
        fail("写请求必须使用 application/json（收到：" + (ctype || "空") + "）", 415);
        return;
      }
      size += c.length;
      if (size > MAX_BODY_BYTES) { fail("请求体过大", 413); return; }
      body += c;
    });
    req.on("end", () => {
      if (rejected) return;
      // 零字节 body：允许（仅当客户端完全没声明类型时；声明了非 JSON 类型说明
      // 客户端在试探，上面 data 分支已拒，此处只兜「Content-Length: 0」）
      try { resolve(JSON.parse(body || "{}")); }
      catch (e) { fail("JSON 解析失败：" + (e.message || e), 400); }
    });
    req.on("error", reject);
  });
}

// 来源校验（CSRF 第二道闸门）：只放行同源与「非浏览器客户端」。
//
// 为什么在 JSON 闸门之外还要它：JSON 闸门挡 text/plain 那条路；预检是第二关，
// 但预检结果取决于我们的实现——显式判定同源比依赖「CORS 默认不放行」更可靠。
//
// 判定：Origin（缺则退化 Referer）的 host 必须等于请求 Host。
//   - Origin 与 Referer 都没有：curl / CLI / agent —— 放行。
//   - Origin 为 "null"（sandboxed iframe、file://）：拒绝。
//   - 端口不同即不同源（127.0.0.1:8347 vs :9999）。
//   - localhost 与 127.0.0.1 互相视为同源（同一服务两种访问写法）。
// 读请求不校验：浏览器跨站读不到响应体，本服务 GET 无副作用。
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (origin === "null" || origin === "") return false;
    return sameHostAsRequest(origin, req);
  }
  const ref = req.headers.referer;
  if (ref === undefined) return true;
  return sameHostAsRequest(ref, req);
}

function sameHostAsRequest(urlStr, req) {
  let h;
  try { h = new URL(urlStr); } catch { return false; }
  const reqHost = String(req.headers.host || "").toLowerCase();
  if (!reqHost) return false;
  const norm = (hostname, port, proto) =>
    hostname.toLowerCase() + ":" + (port || (proto === "https:" ? "443" : "80"));
  const a = norm(h.hostname, h.port, h.protocol);
  const b = norm(reqHost.split(":")[0], reqHost.split(":")[1], "");
  if (a === b) return true;
  const [an, ap] = a.split(":");
  const [bn, bp] = b.split(":");
  if (ap !== bp) return false;
  const alias = { localhost: "127.0.0.1", "127.0.0.1": "localhost", "[::1]": "127.0.0.1" };
  return alias[an] === bn || an === bn;
}

// 会话文件合法性：jsonl，hermes 的 json，dsh 的多帧 zstd
function validSessionFile(file, tool) {
  if (!file) return false;
  if (tool === "hermes") return file.endsWith(".json");
  if (tool === "dsh") return file.endsWith(".jsonl.zstd");
  return file.endsWith(".jsonl");
}

module.exports = { json, readJsonBody, isSameOrigin, validSessionFile };
