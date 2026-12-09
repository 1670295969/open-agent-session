// OpenSession 共同记忆 · 归档与防复活
//
// 背景：2026-12-09 把 670 条压到 300 条（去重 / 去错误结论 / 去无信息条目）。
// 单纯从 memory.json 里删不够：定时任务会 import-history（现为每天 09:00，
// 原为每 10 分钟），源日志文件 mtime 一变（例如当天日志被追加）就会重新抽取并 put 回来。
//
// 做法：归档条目同时记「key+text 指纹」到黑名单，put() 命中黑名单直接拒绝。
// 指纹用与 store.normalize 同口径的归一化（去空白、转小写、截 400 字），
// 保证同一份来源重扫出来的文本能稳定命中。
//
// 可逆：CLI `restore <seq|all>` 会把条目搬回 memory.json 并解除黑名单。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const ARCHIVE_DIR = path.join(CONFIG_DIR, "archive");
const FILE = path.join(CONFIG_DIR, "memory-archived.json");

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 400);

function fp(key, text) {
  return crypto.createHash("md5").update(norm(key) + "\u0000" + norm(text)).digest("hex");
}

function read() {
  try {
    const s = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (s && typeof s === "object") return s;
  } catch {}
  return { version: 1, archivedAt: 0, items: [], hashes: {} };
}

function write(s) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  const tmp = FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

// 归档一批条目：items 需含 seq/key/text/author/tags，reason 由调用方给
function add(list, reason) {
  const s = read();
  const ts = Date.now();
  let added = 0;
  for (const e of list || []) {
    const h = fp(e.key, e.text);
    if (s.hashes[h]) continue;
    s.hashes[h] = { seq: e.seq, reason: String(reason || ""), ts };
    s.items.push({
      seq: e.seq, key: e.key, text: e.text, author: e.author,
      tags: e.tags, ts: e.ts, reason: String(reason || ""), archivedAt: ts,
    });
    added++;
  }
  s.archivedAt = ts;
  write(s);
  return { added, total: s.items.length };
}

// 只登记指纹、不搬条目：用于「条目正文后来被改过（例如并入复核注释）」的情况。
// 原始抽取文本的指纹必须一起登记，否则定时导入按原文重扫会重新入库（2026-12-09 踩坑）。
function mark(key, text, reason) {
  const s = read();
  const h = fp(key, text);
  if (s.hashes[h]) return { added: 0 };
  s.hashes[h] = { seq: null, reason: String(reason || ""), ts: Date.now() };
  s.archivedAt = Date.now();
  write(s);
  return { added: 1 };
}

function has(key, text) {
  try { return !!read().hashes[fp(key, text)]; } catch { return false; }
}

// 整条 key 拉黑：原文被重新抽取成不同长度/措辞时，指纹对不上，靠 key 兜底。
// 只用于「结论已被实测推翻」的标题；新结论要复用同标题时先 restore 解除。
const KEY_SENTINEL = "\u0000opensession:key-blocked";

function blockKey(key, reason) { return mark(key, KEY_SENTINEL, reason); }

function keyBlocked(key) { return has(key, KEY_SENTINEL); }

function status() {
  const s = read();
  const by = {};
  for (const it of s.items) by[it.reason || "unknown"] = (by[it.reason || "unknown"] || 0) + 1;
  return { total: s.items.length, byReason: by, archivedAt: s.archivedAt, file: FILE };
}

// 恢复：按 seq 列表或全部。返回被恢复的条目数组（调用方负责写回 memory.json）
function restore(seqs) {
  const s = read();
  const want = seqs === "all" ? null : new Set((seqs || []).map(Number));
  const out = [];
  s.items = s.items.filter((it) => {
    if (want && !want.has(Number(it.seq))) return true;
    delete s.hashes[fp(it.key, it.text)];
    // key 级拉黑也要一并解除，否则恢复回来的条目下次 put 又被拒（2026-12-09）
    delete s.hashes[fp(it.key, KEY_SENTINEL)];
    out.push(it);
    return false;
  });
  write(s);
  return out;
}

module.exports = { add, mark, has, blockKey, keyBlocked, status, restore, fp, FILE, ARCHIVE_DIR };
