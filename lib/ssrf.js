// SSRF 防护：对「用户/对端提供的 URL」发起出站请求前的统一校验。
//
// 威胁模型（本项目的对等互联场景）：
//   - 成员表单里填的对端 URL 由页面提交，服务端会主动向它发 SSE/POST。
//     不校验的话，一个恶意/手滑的 URL 就能让服务器替你探测内网、
//     拉取云元数据接口（169.254.169.254 偷 IAM 临时凭证是 SSRF 的头号目标）。
//   - DNS 重绑定：先解析出一个公网 IP 骗过校验，真正发请求时再解析到
//     127.0.0.1 或元数据地址 —— 所以「校验用的 IP」和「连接用的 IP」
//     必须是同一个，用 pinnedLookup 把已校验 IP 钉死传给 http/https。
//
// 策略（P2P 场景 LAN 互通是刚需，不能一刀切 RFC1918）：
//   - 协议：只允许 http/https。
//   - 永拒：0.0.0.0/8、169.254.0.0/16（云元数据/链路本地）、fec0::/10、
//     ff00::/8（多播）、::（unspecified）、IPv4 映射的上述地址。
//   - 默认放行：loopback（本机多实例测试需要）、RFC1918/CGNAT（局域网对等）、
//     公网。strict 模式（环境变量 OPENSESSION_PEER_STRICT=1）把 loopback
//     与私有段也拒掉，只留公网对端。
const http = require("http");
const https = require("https");
const net = require("net");
const dns = require("dns");

const STRICT = process.env.OPENSESSION_PEER_STRICT === "1";

// ipv4 字符串 → 32 位整数；非法返回 null
function ip4ToInt(ip) {
  const p = String(ip).split(".");
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s) || Number(s) > 255) return null;
    n = (n << 8) | Number(s);
  }
  return n >>> 0;
}

function inRange(ipInt, cidr) {
  // cidr 形如 "169.254.0.0/16"：base 是 IP 字符串必须转整数，
  // 直接 Number("169.254.0.0") 得 NaN —— 全部段比较静默失效（致命 bug，已踩）
  const [baseIp, bits] = cidr.split("/");
  const base = ip4ToInt(baseIp);
  if (base === null) return false;
  const b = Number(bits);
  const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

// 永拒段（任何模式）。注意 198.18.0.0/15 不封：本机代理是 fake-ip 模式，
// 公网域名普遍解析到该段、由 TUN 转发真实目标，封了会误杀合法公网对端。
// 云厂商元数据真实地址（169.254.169.254 / 100.100.100.200）都在上面两条里。
const ALWAYS_DENY_V4 = ["169.254.0.0/16", "0.0.0.0/8", "100.100.100.200/32"];
// 主机名黑名单：元数据服务的规范主机名。真 GCP 解析到 169.254.169.254 本就命中
// IP 段规则，这里防的是 hosts/内网 DNS 把它们指到别的可达地址。
const DENY_HOSTS = ["metadata.google.internal", "metadata.goog", "metadata"];
// 私有/本地段：默认允许（P2P 刚需），strict 拒
const PRIVATE_V4 = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"];

function checkIp(ip) {
  if (net.isIPv4(ip)) {
    const n = ip4ToInt(ip);
    if (n === null) return "非法 IPv4";
    for (const c of ALWAYS_DENY_V4) if (inRange(n, c)) return "云元数据/保留段被禁止: " + ip;
    if (STRICT) for (const c of PRIVATE_V4) if (inRange(n, c)) return "strict 模式禁止私有/回环地址: " + ip;
    return "";
  }
  if (net.isIPv6(ip)) {
    let s = ip.toLowerCase().replace(/^\[|\]$/g, "");
    if (s === "::" || s === "::1") {
      if (s === "::") return "IPv6 unspecified 被禁止";
      if (STRICT) return "strict 模式禁止回环地址";
      return "";
    }
    // IPv4 映射 ::ffff:x.x.x.x —— WHATWG URL 会规范化成十六进制尾段
    // （169.254.169.254 → ::ffff:a9fe:a9fe），点分/十六进制两种写法都要还原
    if (s.startsWith("::ffff:")) {
      const tail = s.slice(7);
      if (net.isIPv4(tail)) return checkIp(tail);
      const parts = tail.split(":");
      if (parts.length === 2 && /^[0-9a-f]{1,4}$/.test(parts[0]) && /^[0-9a-f]{1,4}$/.test(parts[1])) {
        const d = [parseInt(parts[0].slice(0, 2) || "0", 16), parseInt(parts[0].slice(2) || "0", 16),
          parseInt(parts[1].slice(0, 2) || "0", 16), parseInt(parts[1].slice(2) || "0", 16)];
        if (d.every((x) => Number.isFinite(x))) return checkIp(d.join("."));
      }
    }
    if (/^fe[89ab]/.test(s)) return "IPv6 链路本地(fe80::/10)被禁止";
    if (/^ff/.test(s)) return "IPv6 多播(ff00::/8)被禁止";
    if (/^fec0/.test(s)) return "IPv6 站点本地(fec0::/10)被禁止";
    return "";
  }
  return "不是合法 IP";
}

// 校验一个 URL 是否允许出站访问。返回 { ok, url, host, ips } 或 { ok:false, error }
async function assertSafeUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return { ok: false, error: "URL 无法解析" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: "只允许 http/https 协议" };
  }
  if (u.username || u.password) return { ok: false, error: "URL 不得携带内嵌凭据（用配对令牌头传）" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) return { ok: false, error: "URL 缺主机名" };
  if (DENY_HOSTS.includes(host.toLowerCase())) {
    return { ok: false, error: "元数据服务主机名被禁止: " + host };
  }
  // 字面 IP 直接查；域名解析所有 A/AAAA 记录，任一命中危险段即拒
  if (net.isIP(host)) {
    const err = checkIp(host);
    return err ? { ok: false, error: err } : { ok: true, url: u, host, ips: [host] };
  }
  let recs;
  try {
    recs = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (e) {
    return { ok: false, error: "域名解析失败: " + host + " (" + (e.code || e.message) + ")" };
  }
  if (!recs.length) return { ok: false, error: "域名无解析结果: " + host };
  for (const r of recs) {
    const err = checkIp(r.address);
    if (err) return { ok: false, error: host + " → " + r.address + ": " + err };
  }
  return { ok: true, url: u, host, ips: recs.map((r) => r.address) };
}

// DNS 重绑定防护：把已校验的 IP 集合钉进 lookup —— 连接时只允许命中
// 校验过的那批 IP，Node 拿到的是「预批准」结果，压根不再走 DNS。
function pinnedLookup(ips) {
  const set = new Set(ips);
  return (hostname, opts, cb) => {
    const family = opts && opts.all ? undefined : opts && opts.family;
    const list = family ? ips.filter((ip) => (family === 4 ? net.isIPv4(ip) : net.isIPv6(ip))) : ips;
    const pick = list.filter((ip) => set.has(ip));
    if (!pick.length) return cb(new Error("DNS 重绑定拦截: " + hostname + " 解析结果不在预批准集合"));
    if (opts && opts.all) {
      return cb(null, pick.map((address) => ({ address, family: net.isIPv4(address) ? 4 : 6 })));
    }
    const a = pick[0];
    return cb(null, a, net.isIPv4(a) ? 4 : 6);
  };
}

// 受 SSRF 保护的请求（回调式，内部消化 lookup 钉定）。
// 跟随重定向时**每一跳**重新全量校验 + 重新钉 IP，杜绝 302 → 元数据。
function safeRequest(rawUrl, opts = {}, onRes) {
  const finish = (err, res) => { if (err) return onRes(err); onRes(null, res); };
  assertSafeUrl(rawUrl).then((chk) => {
    if (!chk.ok) return onRes(new Error(chk.error));
    const u = chk.url;
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(u, {
      method: opts.method || "GET",
      headers: opts.headers || {},
      lookup: pinnedLookup(chk.ips),
      servername: net.isIP(chk.host) ? undefined : chk.host, // https SNI 用原域名
      timeout: opts.timeout || 0,
    }, (res) => {
      const loc = res.headers && res.headers.location;
      const redir = [301, 302, 303, 307, 308].includes(res.statusCode);
      if (redir && loc && opts.redirects !== 0) {
        res.resume(); // 丢掉 body，防旧连接继续占资源
        const left = (opts._jumps || 0) + 1;
        if (left > 3) return onRes(new Error("重定向次数过多"));
        return safeRequest(new URL(loc, u).href, { ...opts, _jumps: left }, onRes);
      }
      finish(null, res);
    });
    req.on("error", (e) => onRes(e));
    if (opts.timeout) req.setTimeout(opts.timeout, () => req.destroy(new Error("请求超时")));
    if (opts.body) req.write(opts.body);
    req.end();
  }, (e) => onRes(e));
}

module.exports = { assertSafeUrl, checkIp, pinnedLookup, safeRequest, fetchSafe, STRICT };

// 一次性收取响应的便利封装：返回 Promise<{ status, headers, text }>。
//
// 给网关那三条出站用（testProvider / fetchModels / 模型转发）。它们原本各自
// `mod.request` 直连，绕开了全部 SSRF 校验 —— 实测：把供应商 URL 填成
// http://127.0.0.1:8347 再点「获取模型」，就能把本机其他端口的响应体回读出来，
// 等于给任意网页一个内网探测器（配合 CSRF 更糟）。
// 统一走这里，改一处覆盖三处；再出现新的出站调用也包它，不要各自造轮子。
//
// maxText 默认 2 MiB：与原来 fetchModels 的截断阈值一致，防止恶意上游
// 返回超大体把内存撑爆（原实现 `text.length < 2000000` 只限长度不限总量，
// 这里补真上限）。
function fetchSafe(url, { method = "GET", headers = {}, body = null, timeout = 30000, maxText = 2 * 1024 * 1024, redirects } = {}) {
  return new Promise((resolve, reject) => {
    safeRequest(url, { method, headers, body, timeout, redirects }, (err, res) => {
      if (err) return reject(err);
      let text = "";
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > maxText) {
          res.destroy();
          return reject(new Error("上游响应体超过上限（" + maxText + " 字节）"));
        }
        text += c.toString("utf8");
      });
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers || {}, text }));
      res.on("error", (e) => reject(e));
    });
  });
}
