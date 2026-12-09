// 线程元数据（借鉴 T3 Code 的 Settled/Working/Pinned/Snooze 线程管理）：
// opensession 是「文件是真相源」——会话正文永远来自各家 CLI 的原始文件，
// 这里只存**我们自己的轻量注解**：置顶、归档（含定时唤醒 snooze）。
// 落盘 ~/.config/opensession/threads.json（600，含用户整理意图，不含凭据）：
//   { "<session file>": { pinned: true, archivedUntil: 0 | epochMs, ts } }
// 键选 file 而非 id：file 是列表/去重的主键且跨工具唯一；同一会话换 id 的
// 场景（fork）下注解不串位。
//
// 语义约定（对齐 T3，但落在只读聚合的模型上）：
//   pinned        列表里恒排最前（Pinned 段），不参与归档自动隐藏。
//   archivedUntil 未到期 → 列表默认隐藏（归档）；0/缺省 → 未归档。
//                 到期后由 requeueDue() 清零并打上 woken 标记（「定时唤醒」：
//                 到点自动回到列表可见，对应 T3 的 usage 限额到点自动续跑）。
//   woken         刚被唤醒的回执标记，列表渲染读一次即由前端提示，
//                 下次任何写操作清除。
const fs = require("fs");
const path = require("path");
const { HOME } = require("./config");

const THREADS_FILE = path.join(HOME, ".config", "opensession", "threads.json");

let cache = null;
let cacheMtime = 0;

function load() {
  let mt = 0;
  try { mt = fs.statSync(THREADS_FILE).mtimeMs; } catch { /* 无文件 */ }
  if (cache && mt === cacheMtime) return cache;
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(THREADS_FILE, "utf8")) || {}; } catch { raw = {}; }
  cache = normalize(raw);
  cacheMtime = mt;
  return cache;
}

function normalize(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw && typeof raw === "object" ? raw : {})) {
    if (!k || !v || typeof v !== "object") continue;
    const rec = {};
    if (v.pinned === true) rec.pinned = true;
    const au = Number(v.archivedUntil);
    if (Number.isFinite(au) && au > 0) rec.archivedUntil = au;
    if (v.woken === true) rec.woken = true;
    if (Object.keys(rec).length) out[k] = rec;
  }
  return out;
}

function save(map) {
  try { fs.mkdirSync(path.dirname(THREADS_FILE), { recursive: true, mode: 0o700 }); } catch {}
  const tmp = THREADS_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 1), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, THREADS_FILE);
  cache = map;
  try { cacheMtime = fs.statSync(THREADS_FILE).mtimeMs; } catch {}
  return map;
}

// 给会话数组原地注解 + 稳定重排（在 sessions.getAllSessions 的排序之后调用）。
// 🔴 必须保持数组形状与「全量可见」——getAllSessions 有 9 处数组契约消费者
// （搜索/用量/待办/cockpit/peer…），任何过滤或改形都会静默弄丢它们的数据。
// 因此这里只加字段、只重排：
//   pinned / snoozed / wakeAt / woken 四个字段；
//   pinned 且未 snooze 的组前置，其余保持原 mtime 倒序（sort 稳定）。
// 「归档未到期默认隐藏、唤醒带回」的可见性逻辑由前端列表按字段分流。
function decorate(sessions) {
  const map = load();
  const now = Date.now();
  let anyWoken = false;
  for (const s of sessions) {
    const m = map[s.file];
    s.pinned = !!(m && m.pinned);
    const until = m && m.archivedUntil ? Number(m.archivedUntil) : 0;
    s.snoozed = !!(until && until > now);
    s.archived = !!until;
    s.wakeAt = s.snoozed ? until : 0;
    if (m && m.woken) { s.woken = true; anyWoken = true; }
  }
  sessions.sort((a, b) => (b.pinned && !b.snoozed ? 1 : 0) - (a.pinned && !a.snoozed ? 1 : 0)
    || b.mtime - a.mtime);
  return { anyWoken };
}

/* ---------- 写操作（全部走 file 键） ---------- */
function setPinned(file, on) {
  const map = load();
  const rec = map[file] || (map[file] = {});
  if (on) rec.pinned = true; else delete rec.pinned;
  touch(rec);
  prune(map, file);
  return save(map);
}

// 归档：until=0 立即归档（无限期）；until>0 为 snooze，到期自动回列表。
// 注意与 pinned 的取舍：snooze 是「暂时别看」，pinned 是「恒在最前」，语义冲突。
// 这里 snooze 不清 pinned —— 置顶会话被 snooze 时按 snoozed 排到尾部并保留
// 置顶标，唤醒后自动回到置顶段，符合「定时唤醒」预期。
function archive(file, until) {
  const map = load();
  const rec = map[file] || (map[file] = {});
  const u = Number(until) || 0;
  if (u > 0) rec.archivedUntil = u; else delete rec.archivedUntil;
  touch(rec);
  prune(map, file);
  return save(map);
}

function unarchive(file) {
  const map = load();
  if (map[file]) { delete map[file].archivedUntil; delete map[file].woken; touch(map[file]); prune(map, file); }
  return save(map);
}

// 清除 woken 回执（前端拉取列表并提示后调用，避免反复弹「已唤醒」）。
function clearWoken() {
  const map = load();
  let dirty = false;
  for (const k of Object.keys(map)) {
    if (map[k].woken) { delete map[k].woken; dirty = true; }
  }
  if (dirty) save(map);
  return { ok: true };
}

function touch(rec) { rec.ts = Date.now(); }

// 空记录即删，防止 threads.json 无限增长。
function prune(map, file) {
  if (map[file] && !Object.keys(map[file]).some((k) => k !== "ts")) delete map[file];
}

/* ---------- 定时唤醒巡检（列表请求时顺带触发，无独立定时器） ----------
   到点的 snooze 记录：archivedUntil 清零 + woken=true，下次列表请求即带回。
   惰性检查足够——没人打开页面时唤醒无意义。 */
function requeueDue() {
  const map = load();
  const now = Date.now();
  let woke = 0;
  for (const k of Object.keys(map)) {
    const m = map[k];
    if (m.archivedUntil && Number(m.archivedUntil) > 0 && Number(m.archivedUntil) <= now) {
      delete m.archivedUntil;
      m.woken = true;
      touch(m);
      prune(map, k);
      woke++;
    }
  }
  if (woke) save(map);
  return woke;
}

module.exports = { load, decorate, setPinned, archive, unarchive, clearWoken, requeueDue };
