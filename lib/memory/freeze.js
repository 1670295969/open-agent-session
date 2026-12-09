// OpenSession 共同记忆 · 五家同步冻结开关
//
// 用途：库/代码继续改动，但**一个字节都不写进五家的全局指令文件**，等审阅通过
// 再显式解冻 + 同步。冻结是唯一真相，所有写入路径（put/del/core 自动同步、
// 批量导入、heal 自愈、API、CLI、页面按钮）都在这里被统一拦截，避免漏网。
//
// 冻结时仍会：读写 memory.json、增量导入历史分析、检索、页面预览、timer 运行。
// 冻结时不会：sync() / strip() / heal() 写五家文件。
//
// 可核查：setFrozen(true) 会拍下五家文件的 md5 快照，check() 随时对比，
// 用来证明「冻结期间五家文件确实没被动过」。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const FREEZE_FILE = path.join(CONFIG_DIR, "memory-sync.json");

function read() {
  try {
    const s = JSON.parse(fs.readFileSync(FREEZE_FILE, "utf8"));
    if (s && typeof s === "object") return s;
  } catch {}
  return { version: 1, frozen: false, since: 0, reason: "", baseline: {}, history: [] };
}

function write(s) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = FREEZE_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FREEZE_FILE);
}

const md5 = (s) => crypto.createHash("md5").update(s).digest("hex");

// 延迟 require 避免与 sync.js 形成顶层循环依赖
function targetFiles() {
  const { TARGETS } = require("./sync");
  return TARGETS.map((t) => ({ tool: t.tool, file: t.file }));
}

function snapshot() {
  const out = {};
  for (const t of targetFiles()) {
    try { out[t.tool] = md5(fs.readFileSync(t.file)); }
    catch { out[t.tool] = "(missing)"; }
  }
  return out;
}

function isFrozen() { return !!read().frozen; }

function setFrozen(frozen, reason = "") {
  const s = read();
  const now = Date.now();
  s.version = 1;
  s.frozen = !!frozen;
  s.reason = String(reason || "");
  s.since = frozen ? now : 0;
  s.history = (s.history || []).concat([{ ts: now, action: frozen ? "freeze" : "unfreeze", reason: s.reason }]).slice(-20);
  // 开启冻结时重拍基线；解冻时保留基线，方便事后核对冻结期是否有越权写入
  if (frozen) s.baseline = snapshot();
  s.lastCheck = checkAgainst(s.baseline || {});
  write(s);
  return status();
}

// 对比当前五家文件 md5 与冻结基线
function checkAgainst(baseline) {
  const cur = snapshot();
  const diffs = Object.keys(cur).filter((k) => baseline[k] && cur[k] !== baseline[k]);
  return {
    ts: Date.now(),
    hasBaseline: Object.keys(baseline || {}).length > 0,
    unchanged: Object.keys(baseline || {}).length > 0 && diffs.length === 0,
    diffs,
    current: cur,
  };
}

function status() {
  const s = read();
  const chk = checkAgainst(s.baseline || {});
  return {
    frozen: !!s.frozen,
    since: s.since || 0,
    reason: s.reason || "",
    baseline: s.baseline || {},
    check: chk,
    history: s.history || [],
    file: FREEZE_FILE,
  };
}

module.exports = {
  FREEZE_FILE, isFrozen, setFrozen, status, checkAgainst, snapshot, read,
};
