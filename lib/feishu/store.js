// 飞书桥配置存储：~/.config/opensession/feishu.json（0600，含 appSecret）
//
// 结构：{ appId, appSecret, enabled }
//   enabled 只是「上次是否开着」的意图标记；真正连没连上以 bridge.status() 为准。
// 群 ↔ 房间 的绑定不在这，存在房间档里（room.feishuChatId），
// 这样删房间绑定自然消失，也不会出现指向已删房间的孤儿绑定。
const fs = require("fs");
const path = require("path");
const { HOME } = require("../config");

const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const CONFIG_FILE = path.join(CONFIG_DIR, "feishu.json");

function load() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return { appId: String(c.appId || ""), appSecret: String(c.appSecret || ""), enabled: !!c.enabled };
  } catch {
    return { appId: "", appSecret: "", enabled: false };
  }
}

function save(c) {
  try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); } catch {}
  const out = {
    appId: String(c.appId || "").trim(),
    appSecret: String(c.appSecret || "").trim(),
    enabled: !!c.enabled,
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(out), { mode: 0o600 });
  return out;
}

// 给前端回显：绝不把 appSecret 原文发出去，只给「设过没有 + 打码」
function redact(c) {
  return {
    appId: c.appId,
    hasSecret: !!c.appSecret,
    secretMask: c.appSecret ? c.appSecret.slice(0, 3) + "****" + c.appSecret.slice(-2) : "",
    enabled: c.enabled,
  };
}

module.exports = { load, save, redact, CONFIG_FILE };
