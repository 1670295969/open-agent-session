// 桥配置存储：~/.config/opensession/feishu.json（0600，含 appSecret）
//
// 结构（v2）：{ feishu: { appId, appSecret, enabled }, lark: { appId, appSecret, enabled } }
//   飞书与 Lark（国际版）是两套独立应用，凭据互不相通，各自一个连接。
//   enabled 只是「上次是否开着」的意图标记；真正连没连上以 bridge.status() 为准。
// 会话 ↔ 房间 的绑定不在这里，存在房间档里（room.feishuChatId / room.larkChatId），
//   这样删房间绑定自然消失，也不会出现指向已删房间的孤儿绑定。
//
// 兼容：读到 v1 顶层结构（{ appId, appSecret, enabled }）时自动迁移进 feishu 路。
const fs = require("fs");
const path = require("path");
const { HOME } = require("../config");

const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const CONFIG_FILE = path.join(CONFIG_DIR, "feishu.json");

const PLATS = ["feishu", "lark"];

function blank() { return { appId: "", appSecret: "", enabled: false }; }

function norm(c) {
  return {
    appId: String((c && c.appId) || "").trim(),
    appSecret: String((c && c.appSecret) || "").trim(),
    enabled: !!(c && c.enabled),
  };
}

function load() {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); } catch { raw = null; }
  if (!raw) return { feishu: blank(), lark: blank() };
  // v1 → v2 迁移：顶层直接是 appId 的旧文件归入 feishu 路
  if (raw.appId !== undefined || raw.appSecret !== undefined) {
    return { feishu: norm(raw), lark: blank() };
  }
  const out = { feishu: blank(), lark: blank() };
  for (const p of PLATS) out[p] = norm(raw[p]);
  return out;
}

function save(cfg) {
  try { fs.mkdirSync(CONFIG_DIR, { recursive: true }); } catch {}
  const out = { feishu: norm(cfg.feishu), lark: norm(cfg.lark) };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(out), { mode: 0o600 });
  return out;
}

// 只改一路；secret 传空串表示「保持不变」（前端不回显原文）
function savePlatform(plat, patch) {
  if (!PLATS.includes(plat)) throw new Error("未知平台: " + plat);
  const cur = load();
  const old = cur[plat];
  cur[plat] = {
    appId: patch.appId !== undefined ? String(patch.appId).trim() : old.appId,
    appSecret: patch.appSecret ? String(patch.appSecret).trim() : old.appSecret,
    enabled: patch.enabled !== undefined ? !!patch.enabled : old.enabled,
  };
  return save(cur);
}

// 给前端回显：绝不把 appSecret 原文发出去，只给「设过没有 + 打码」
function redact(c) {
  const one = (p) => ({
    appId: p.appId,
    hasSecret: !!p.appSecret,
    secretMask: p.appSecret ? p.appSecret.slice(0, 3) + "****" + p.appSecret.slice(-2) : "",
    enabled: p.enabled,
  });
  return { feishu: one(c.feishu), lark: one(c.lark) };
}

module.exports = { load, save, savePlatform, redact, PLATS, CONFIG_FILE };
