// 入站对等请求鉴权：所有 /api/peer/* 必须先过这里。
//
// 校验链：
//   1. 总开关 peer.enabled 关掉 → 一律 403（可临时停掉对外协作而不删配对）。
//   2. 恒定时间比较 X-Peer-Token == 本机 inboundToken（防时序侧信道猜令牌）。
//   3. 高危动作（驱动本机 agent 跑回合）额外要求 allowLocalTurn。
//
// 令牌泄露 = 对端可驱动本机 agent，等同本机 CLI 权限，故 allowLocalTurn
// 是独立开关：只想「把本机作为只读对端被查看」时可关掉跑回合。
const crypto = require("crypto");
const store = require("./store");

function timingSafeEq(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// 返回 { ok } 或 { ok:false, code, error }。route 里据此早返回。
function check(req, needTurn) {
  const cfg = store.load();
  if (!cfg.enabled) return { ok: false, code: 403, error: "本机未开启对等协作" };
  const tok = req.headers["x-peer-token"];
  if (!tok || !timingSafeEq(tok, cfg.inboundToken)) {
    return { ok: false, code: 401, error: "配对令牌无效" };
  }
  if (needTurn && !cfg.allowLocalTurn) {
    return { ok: false, code: 403, error: "本机已关闭「允许对端驱动 agent」" };
  }
  const from = String(req.headers["x-from-peer"] || "").slice(0, 64);
  return { ok: true, from, cfg };
}

module.exports = { check, timingSafeEq };
