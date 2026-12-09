// OpenSession 共同记忆 · 全文快照
//
// 目的：`search` 是「关键词打分 + token 预算裁剪」，适合"我知道该查什么"的场景；
// 但五家 agent 有时需要确认「库里到底有没有写过这件事」，或按原文逐字核对某段
// 结论。为此把全库正文导出成一份**固定路径的纯文本**，用 grep 零依赖兜底：
//
//   grep -n -A10 "关键词" ~/.config/opensession/memory-full.md
//
// 设计约束：
//   1. 固定路径，绝不按 agent 分叉（五家区块字节级一致，路径也必须一致）。
//   2. 每次 store.save 后自动重建；内容哈希未变则跳过写盘，避免无谓 IO。
//   3. 纯文本、按 seq 升序、每条标题行以 "## #seq" 开头，grep 直接可定位。
//   4. 本模块**不 require store / render**，避免循环依赖；只接收库对象。
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const CONFIG_DIR = path.join(os.homedir(), ".config", "opensession");
const FILE = path.join(CONFIG_DIR, "memory-full.md");

const CONF_TAG = { verified: "[已复核]", reported: "[未复核]", unverified: "[推测]" };
const CONF = ["verified", "reported", "unverified"];

function confOf(e) {
  const c = e && e.confidence;
  return CONF.includes(c) ? c : "unverified";
}

function stamp(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 正文里若有 markdown 标题行（# 开头），加两个空格缩进，防止 grep 定位时和条目头混淆。
function safeBody(text) {
  return String(text || "").replace(/\r\n?/g, "\n").split("\n")
    .map((ln) => (/^#{1,6}\s/.test(ln) ? "  " + ln : ln))
    .join("\n").trim();
}

function render(d) {
  const entries = ((d && d.entries) || []).slice()
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  const cnt = { verified: 0, reported: 0, unverified: 0 };
  for (const e of entries) cnt[confOf(e)]++;

  const out = [];
  out.push("<!-- 自动生成，勿手改；源头 ~/.config/opensession/memory.json · 由 opensession-memory 维护 -->");
  out.push("# 共同记忆 · 全文快照");
  out.push("");
  out.push(`生成 ${stamp(Date.now())} · 库更新 ${stamp(d && d.updated)} · ${entries.length} 条`);
  out.push("常驻注入只有 core + 主题索引，正文不进 prompt；本文件是 search 的兜底，按原文核对时才用，别整份读。");
  out.push(`可信度：[已复核] 当场验过 ${cnt.verified} · [未复核] 有证据未当场验 ${cnt.reported} · [推测] 需先验证 ${cnt.unverified}`);
  out.push("");
  out.push("用法：grep -n -B3 -A10 \"关键词\" ~/.config/opensession/memory-full.md");
  out.push("");
  for (const e of entries) {
    // 标题行与来源行紧挨着（中间不空行）：正文命中时 -B3 就能带回「哪一条」，
    // 否则 grep 只能看到一段裸正文，不知道是哪个 seq。
    const meta = [`来源：${e.author || "-"}`];
    if ((e.tags || []).length) meta.push(`标签：${e.tags.join("/")}`);
    meta.push(`${String(e.text || "").length} 字`);
    out.push(`## #${e.seq} ${CONF_TAG[confOf(e)]} ${String(e.key || "").trim()}`);
    out.push(meta.join(" · "));
    out.push("");
    out.push(safeBody(e.text));
    out.push("");
  }
  return out.join("\n");
}

let lastHash = "";

// 写盘（内容不变则跳过）。返回 {path,bytes,items,chars,written}
function write(d, { force = false } = {}) {
  const md = render(d);
  const hash = crypto.createHash("md5").update(md).digest("hex");
  if (!force && hash === lastHash) {
    return { path: FILE, bytes: 0, items: ((d && d.entries) || []).length, chars: md.length, written: false };
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, md, { mode: 0o644 });
  fs.renameSync(tmp, FILE);
  lastHash = hash;
  return { path: FILE, bytes: Buffer.byteLength(md), items: ((d && d.entries) || []).length, chars: md.length, written: true };
}

function status() {
  try {
    const st = fs.statSync(FILE);
    const head = fs.readFileSync(FILE, "utf8").split("\n").slice(0, 6).join("\n");
    return { exists: true, path: FILE, bytes: st.size, mtime: st.mtimeMs, head };
  } catch {
    return { exists: false, path: FILE };
  }
}

module.exports = { FILE, CONFIG_DIR, render, write, status, confOf, CONF_TAG };
