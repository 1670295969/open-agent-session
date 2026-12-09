// OpenSession 共同记忆 · 五家一致性自愈
//
// 挂 systemd user timer 每天 09:00 跑一次 opensession-memory heal
// （原为每 10 分钟，因沉淀过快于 2026-12-09 改为 24 小时）：
// 校验五家指令文件里的共同记忆区块 → 不一致/缺失就重同步修复 → 记账。
//
// 为什么要自愈：五家各自会改自己的 AGENTS.md / CLAUDE.md（升级、手工编辑、
// magpie 注入等），常驻区块可能被覆盖。共用的事实源没变，但模型看到的会分叉。
// sync 本身幂等，一致时一个字节都不写，所以定时跑代价极低。
const fs = require("fs");
const path = require("path");
const os = require("os");

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, ".config", "opensession");
const STATE_FILE = path.join(CONFIG_DIR, "memory-heal.json");
const TIMER_FILE = path.join(HOME, ".config", "systemd", "user", "opensession-memory-heal.timer");

// 页面文案里的周期直接读真实 timer 配置，改周期后不会漂。
// 例：OnCalendar=*-*-* 09:00:00 → "每天 09:00"；OnUnitActiveSec=10min → "每 10min"。
function scheduleText() {
  try {
    const t = fs.readFileSync(TIMER_FILE, "utf8");
    const cal = t.match(/^\s*OnCalendar\s*=\s*(.+)$/m);
    if (cal) {
      const raw = cal[1].trim();
      const daily = raw.match(/^\*-\*-\*\s+(\d{1,2}):(\d{2})/);
      if (daily) return `每天 ${daily[1].padStart(2, "0")}:${daily[2]}`;
      return raw;
    }
    const iv = t.match(/^\s*OnUnitActiveSec\s*=\s*(.+)$/m);
    if (iv) return `每 ${iv[1].trim()}`;
  } catch {}
  return "";
}

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s && typeof s === "object") return s;
  } catch {}
  return { version: 1, runs: 0, fixes: 0, lastTs: 0, last: null };
}

function writeState(s) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = STATE_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}

function state() { return { ...readState(), stateFile: STATE_FILE, schedule: scheduleText() }; }

function brief(v) {
  return {
    allMatch: !!v.allMatch,
    identical: !!v.identical,
    expectedHash: v.expectedHash,
    rows: (v.rows || []).map((r) => ({ tool: r.tool, ok: !!(r.match && r.hasBlock), file: r.file })),
  };
}

// dryRun 只报告不修、不记账（供页面预览）。
// 冻结期：只校验、不修、不写五家文件，并单独记账（不算修复失败）。
function heal({ dryRun = false, d = null, force = false } = {}) {
  const { verify, sync } = require("./sync");
  const { load } = require("./store");
  const freeze = require("./freeze");
  // 🔴 不能把 null 传给 verify/sync：解构默认值只对 undefined 生效，
  // null 会让 blockText 按空 core 渲染，算出错误的期望指纹（假不一致）。
  const data = d || load();

  if (freeze.isFrozen() && !force && !dryRun) {
    const before = brief(verify({ d: data }));
    const pending = before.rows.filter((r) => !r.ok).map((r) => r.tool);
    const s = readState();
    s.runs = (s.runs || 0) + 1;
    s.frozenRuns = (s.frozenRuns || 0) + 1;
    s.lastFrozenTs = Date.now();
    s.lastSkipped = { before, pending };
    writeState(s);
    return {
      dryRun, frozen: true, skipped: true, before, fixed: [], pending,
      after: null, synced: 0, expectedHash: before.expectedHash,
      ok: before.allMatch, stateFile: STATE_FILE,
      note: "同步已冻结，本次只校验未写入五家文件",
    };
  }

  const before = brief(verify({ d: data }));
  const r = sync({ d: data, dryRun });
  const fixed = (r.targets || []).filter((t) => t.changed).map((t) => t.tool);
  const after = dryRun ? null : brief(verify({ d: data }));

  if (!dryRun) {
    const s = readState();
    s.runs = (s.runs || 0) + 1;
    s.fixes = (s.fixes || 0) + fixed.length;
    s.lastTs = Date.now();
    s.last = { before, fixed, after };
    writeState(s);
  }
  return {
    dryRun, before, fixed, after,
    synced: r.synced, expectedHash: r.expectedHash,
    ok: dryRun ? before.allMatch : !!(after && after.allMatch && after.identical),
    stateFile: STATE_FILE,
  };
}

module.exports = { heal, state, STATE_FILE };
