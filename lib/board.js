// 全局共享记忆库（黑板）：跨房间、跨会话的 KV 记忆，所有 agent 都能读写。
//
// 落盘：~/.config/opensession/board.json —— { seq, items:[{bid,seq,key,text,author,ts}] }
//
// 与群聊房间时间线的区别：房间时间线只在单个房间内共享、随房删除；
// 黑板是全局长期记忆，一个 agent 在这里记下的结论，别的房间、别的会话
// 下次发言时能看到。用于「项目约定 / 踩过的坑 / 已确认事实」这类跨会话上下文。
//
// 增量投递（和群聊 gap 同一套哲学）：每个成员带 boardSeq 水位，
// 只把「它没读过」（seq > boardSeq）的条目拼进 prompt，绝不重发全量 ——
// 成员是 resume 模式，读过的已在自己的会话记忆里。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { HOME } = require("./config");

const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const BOARD_FILE = path.join(CONFIG_DIR, "board.json");
const KEEP_ITEMS = 300; // 超出裁剪最旧的，防文件膨胀

function load() {
  try {
    const b = JSON.parse(fs.readFileSync(BOARD_FILE, "utf8"));
    if (!b || !Array.isArray(b.items)) return { seq: 0, items: [] };
    return b;
  } catch { return { seq: 0, items: [] }; }
}

function save(b) {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    if (b.items.length > KEEP_ITEMS) b.items = b.items.slice(-KEEP_ITEMS);
    fs.writeFileSync(BOARD_FILE, JSON.stringify(b), { mode: 0o600 });
    return true;
  } catch { return false; }
}

// 写一条记忆。key 可空（纯便签）；text 必填。返回新条目。
function put({ key, text, author }) {
  const t = String(text || "").trim();
  if (!t) return null;
  const b = load();
  b.seq += 1;
  const item = {
    bid: crypto.randomBytes(5).toString("hex"),
    seq: b.seq,
    key: String(key || "").trim().slice(0, 60),
    text: t.slice(0, 4000),
    author: String(author || "user").slice(0, 40),
    ts: Date.now(),
  };
  b.items.push(item);
  save(b);
  return item;
}

// since 之后（seq > since）的条目 —— 供增量注入
function since(sinceSeq) {
  const s = Number(sinceSeq) || 0;
  return load().items.filter((it) => it.seq > s);
}

function list() { return load().items.slice(); }

function del(bid) {
  const b = load();
  const n = b.items.length;
  b.items = b.items.filter((it) => it.bid !== bid);
  save(b);
  return b.items.length < n;
}

function clear() {
  const b = load();
  b.items = [];
  // seq 水位保留：防止复用旧 seq 导致某成员 boardSeq 误判「已读过新条目」
  save(b);
  return true;
}

// 从一段文本里抽取 <mem>…</mem> 标签内容入库（agent 用它主动记长期记忆）。
// 兼容全角冒号后的自由正文；去重（同 key+text 不重复写）。返回入库条数。
function extractMems(text, author) {
  if (!text) return 0;
  const b = load();
  const seen = new Set(b.items.map((it) => it.key + "\u0000" + it.text));
  let n = 0;
  const re = /<mem>([\s\S]*?)<\/mem>/gi;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    let body = m[1].trim();
    if (!body) continue;
    // 约定：第一行可选做 key（「标题：正文」或单行），拆出来当 key
    let key = "";
    const colon = body.match(/^([^\n：:]{1,40})[：:]\s*([\s\S]+)$/);
    if (colon) { key = colon[1].trim(); body = colon[2].trim(); }
    if (seen.has(key + "\u0000" + body)) continue; // 去重
    seen.add(key + "\u0000" + body);
    b.seq += 1;
    b.items.push({
      bid: crypto.randomBytes(5).toString("hex"),
      seq: b.seq, key, text: body.slice(0, 4000),
      author: String(author || "agent").slice(0, 40), ts: Date.now(),
    });
    n++;
  }
  if (n) save(b);
  return n;
}

// 拼进 prompt 的小节（无新条目返回空串）。带当前 seq，供调用方回写水位。
function promptBlock(items) {
  if (!items || !items.length) return "";
  const lines = items.map((it) =>
    "- " + (it.key ? "「" + it.key + "」 " : "") + it.text + "  (by " + it.author + ")");
  return "\n\n【全局共享记忆库·新增】以下是其他会话/房间最近记下的长期结论，供参考（与当前任务无关可忽略）：\n" +
    lines.join("\n") +
    "\n（要新增长期记忆，在你回复里单独用 <mem>标题：内容</mem> 标注，会被所有 agent 看到。）";
}

module.exports = { load, put, since, list, del, clear, extractMems, promptBlock, BOARD_FILE };
