// 静态资源服务：public/ 下的 html/css/js
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

// 安全解析：禁止路径穿越到 public 之外
function resolveStatic(urlPath) {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const full = path.join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR)) return null;
  return full;
}

// 可压缩的文本类资源（远程/EasyTier 中继访问时体积决定加载速度）
const COMPRESSIBLE = new Set([".html", ".css", ".js", ".json", ".svg", ".webmanifest"]);

// 返回 true 表示已处理
function serveStatic(urlPath, res, req) {
  const file = resolveStatic(urlPath);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  const ext = path.extname(file).toLowerCase();
  let body = fs.readFileSync(file);
  const headers = {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-cache",
  };
  const enc = (req && req.headers["accept-encoding"]) || "";
  if (COMPRESSIBLE.has(ext) && body.length > 1024 && /\bgzip\b/.test(enc)) {
    body = zlib.gzipSync(body);
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
  }
  headers["Content-Length"] = body.length;
  res.writeHead(200, headers);
  res.end(body);
  return true;
}

module.exports = { serveStatic, PUBLIC_DIR };
