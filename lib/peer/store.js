// 对等互联（跨设备 agent 协作）的身份与配对存储
// ~/.config/opensession/peer.json（0600，含入站令牌）
//
// 模型：每台 opensession 都是一个「对等节点」，双向可连：
//   - 别人把我加成员（入站）：对端携 X-Peer-Token 调我的 /api/peer/*，
//     与我本机 inboundToken 恒定时间比较通过才放行。
//   - 我把别人加成员（出站）：knownPeers 里存对端 url + 它的 inboundToken，
//     请求头带 X-Peer-Token: 对端token；同时带 X-From-Peer: 我的 peerId。
//
// 配对令牌=单一共享密钥（同一份配对码双方粘贴，入出站用同一个值最省事，
// 也符合「两个 BOSS 之间事先见过面」的信任前提）。令牌足够长(32B)且随机，
// 无用户名/密码可猜空间。
//
// 结构：
//   { peerId: "本机稳定标识(32hex)",
//     inboundToken: "本机入站密钥(base64url)",
//     enabled: true,                      // 总开关（关掉=不接任何对等请求，出站仍可关）
//     allowLocalTurn: true,               // 入站是否允许对方驱动本机 agent 跑回合（高危项，默认开，可关）
//     peers: [{ url, name, peerId, token, addedAt, lastSeen, ok }] }
//   peers[].ok=false 表示上次 hello 校验失败（令牌错/不可达），加成员时拒绝选它。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { HOME } = require("../config");

const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const FILE = path.join(CONFIG_DIR, "peer.json");

function newToken() { return crypto.randomBytes(24).toString("base64url"); } // 32 字符
function newId() { return crypto.randomBytes(16).toString("hex"); }          // 32 hex

function normPeer(p) {
  return {
    url: String(p.url || "").replace(/\/+$/, ""),
    name: String(p.name || "").slice(0, 40),
    peerId: String(p.peerId || ""),
    token: String(p.token || ""),
    addedAt: p.addedAt || Date.now(),
    lastSeen: p.lastSeen || 0,
    ok: !!p.ok,
  };
}

function blank() {
  return {
    peerId: newId(),
    inboundToken: newToken(),
    enabled: true,
    allowLocalTurn: true,
    peers: [],
  };
}

function norm(c) {
  const b = blank();
  return {
    peerId: String((c && c.peerId) || b.peerId),
    inboundToken: String((c && c.inboundToken) || b.inboundToken),
    enabled: c && c.enabled !== undefined ? !!c.enabled : true,
    allowLocalTurn: c && c.allowLocalTurn !== undefined ? !!c.allowLocalTurn : true,
    peers: Array.isArray(c && c.peers) ? c.peers.map(normPeer) : [],
  };
}

function load() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { raw = null; }
  const cfg = norm(raw);
  // 首次生成落盘，保证 peerId / inboundToken 稳定
  if (!raw) save(cfg);
  return cfg;
}

function save(cfg) {
  try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); } catch {}
  fs.writeFileSync(FILE, JSON.stringify(norm(cfg), null, 2), { mode: 0o600 });
  return cfg;
}

// 本机对外身份（hello 回给对端）
function self() {
  const c = load();
  return { peerId: c.peerId, enabled: c.enabled };
}

// 邀请码文本：对端粘贴这个即可把我加为成员。含 url 由前端补（服务端不一定知道
// 对端能访问的地址），这里给出本机可分享标识与令牌；前端拼完整 URL。
function inviteText() {
  const c = load();
  return { peerId: c.peerId, token: c.inboundToken, enabled: c.enabled };
}

// —— 出站：配对一个对端。验证 hello 成功后入库（幂等，按 url 覆盖）。——
function upsertPeer({ url, name, peerId, token, ok, lastSeen }) {
  const c = load();
  const np = normPeer({ url, name, peerId, token, ok, lastSeen: lastSeen || Date.now() });
  const i = c.peers.findIndex((p) => p.url === np.url);
  if (i >= 0) c.peers[i] = Object.assign({}, c.peers[i], np);
  else c.peers.push(np);
  save(c);
  return np;
}

function removePeer(url) {
  const c = load();
  c.peers = c.peers.filter((p) => p.url !== String(url).replace(/\/+$/, ""));
  save(c);
  return c.peers.length;
}

function getPeer(url) {
  const key = String(url || "").replace(/\/+$/, "");
  return load().peers.find((p) => p.url === key) || null;
}

function listPeers() {
  return load().peers.map((p) => ({
    url: p.url, name: p.name, peerId: p.peerId,
    addedAt: p.addedAt, lastSeen: p.lastSeen, ok: p.ok,
    // 不回传 token 原文，前端若要重发配对走后端
  }));
}

// 打给对端用的鉴权头
function authHeaders(url) {
  const p = getPeer(url);
  const c = load();
  if (!p) throw new Error("未配对该对端: " + url);
  return { "X-Peer-Token": p.token, "X-From-Peer": c.peerId };
}

module.exports = {
  load, save, self, inviteText, upsertPeer, removePeer, getPeer, listPeers, authHeaders,
  newToken, FILE,
};
