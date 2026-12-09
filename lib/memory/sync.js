// OpenSession 共同记忆 · 五家指令文件同步
//
// 五家 CLI 启动时都会自动加载自己的全局指令/记忆文件，把同一份区块写进去，
// 就等于让它们「拥有一样的记忆」，而且是一次性随指令加载，不需要 MCP 往返、
// 不需要每轮调用。这是比工具调用更省 token 的注入方式。
//
// 【实测】路径来自本机 2026-12-09 检查；解析注入前缀见 lib/config.js：
//   codex  ~/.codex/AGENTS.md            (# AGENTS.md instructions)
//   claude ~/.claude/CLAUDE.md
//   pi     ~/.pi/agent/AGENTS.md
//   dsh    ~/.dsh/AGENTS.md
//   hermes ~/.hermes/memories/MEMORY.md
//
// 安全边界：
//   - 只增删本工具自己的 <!-- opensession:memory:* --> 区块，其余内容（包括
//     magpie 写入的区块）一字不动。
//   - 首次修改前把原文件备份到 ~/.config/opensession/memory-backups/<tool>.original
//   - 幂等：区块一致时不重写，不改动文件 mtime。
//   - 原子替换 + 保留原文件权限。
const fs = require("fs");
const path = require("path");
const freeze = require("./freeze");
const { HOME, BACKUP_DIR, load } = require("./store");
const { blockText, extract, remove, md5 } = require("./render");

const TARGETS = [
  { tool: "codex", label: "Codex CLI", file: path.join(HOME, ".codex", "AGENTS.md") },
  { tool: "claude", label: "Claude Code", file: path.join(HOME, ".claude", "CLAUDE.md") },
  { tool: "pi", label: "Pi", file: path.join(HOME, ".pi", "agent", "AGENTS.md") },
  { tool: "dsh", label: "DeepSeek Harness", file: path.join(HOME, ".dsh", "AGENTS.md") },
  { tool: "hermes", label: "Hermes", file: path.join(HOME, ".hermes", "memories", "MEMORY.md") },
];

function atomicWrite(file, content, mode) {
  const tmp = file + ".opensession-tmp-" + process.pid;
  fs.writeFileSync(tmp, content, { mode: mode || 0o600 });
  try { fs.chmodSync(tmp, mode || 0o600); } catch {}
  fs.renameSync(tmp, file);
}

function backupOnce(t, original) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const dest = path.join(BACKUP_DIR, t.tool + ".original");
  if (!fs.existsSync(dest) && original) fs.writeFileSync(dest, original, { mode: 0o600 });
  return dest;
}

function buildFile(original, block) {
  const rest = remove(original).replace(/\s+$/, "");
  return (rest ? rest + "\n\n" : "") + block + "\n";
}

// 执行同步。dryRun=true 只算不写（供 UI 预览 / 校验）。
// 冻结时（force=false）一律不写五家文件，但仍算出「哪些家待同步」供预览。
// 这样 put/del/core/导入/heal/API/CLI 的所有自动同步都被一处拦住，不会漏网。
function sync({ d = load(), dryRun = false, only = null, force = false } = {}) {
  const frozen = freeze.isFrozen() && !force && !dryRun;
  const block = blockText(d);
  const expected = md5(block);
  const out = [];
  for (const t of TARGETS) {
    if (only && !String(only).split(",").includes(t.tool)) continue;
    let original = null, exists = fs.existsSync(t.file), mode = 0o600;
    if (exists) {
      original = fs.readFileSync(t.file, "utf8");
      try { mode = fs.statSync(t.file).mode & 0o777; } catch {}
    }
    const cur = extract(original);
    const changed = cur !== block;
    const next = buildFile(original || "", block);
    const doWrite = !dryRun && !frozen && changed;
    if (doWrite) {
      fs.mkdirSync(path.dirname(t.file), { recursive: true });
      backupOnce(t, original);
      atomicWrite(t.file, next, mode);
    }
    out.push({
      tool: t.tool, label: t.label, file: t.file,
      exists, hadBlock: !!cur, changed,
      written: doWrite,
      pending: frozen && changed,
      bytes: Buffer.byteLength(next),
    });
  }
  return {
    block, expectedHash: expected, targets: out,
    synced: out.filter((x) => x.written).length,
    frozen, skipped: frozen,
    pending: out.filter((x) => x.pending).map((x) => x.tool),
    freezeState: frozen ? freeze.status() : null,
  };
}

// 校验：五家区块是否都存在、是否与 canonical 完全一致
function verify({ d = load() } = {}) {
  const block = blockText(d);
  const expected = md5(block);
  const rows = TARGETS.map((t) => {
    let text = "", exists = false;
    try { text = fs.readFileSync(t.file, "utf8"); exists = true; } catch {}
    const cur = extract(text);
    const hash = cur ? md5(cur) : "";
    return {
      tool: t.tool, label: t.label, file: t.file, exists,
      hasBlock: !!cur, hash,
      match: !!cur && hash === expected,
      fileBytes: Buffer.byteLength(text),
    };
  });
  return {
    expectedHash: expected,
    allMatch: rows.every((r) => r.match),
    identical: new Set(rows.filter((r) => r.hasBlock).map((r) => r.hash)).size <= 1,
    rows,
    frozen: freeze.isFrozen(),
    pending: rows.filter((r) => !r.match).map((r) => r.tool),
  };
}

// 移除本工具区块（保留其它内容），用于回滚。冻结时同样拒绝写入。
function strip({ force = false } = {}) {
  if (freeze.isFrozen() && !force) {
    return TARGETS.map((t) => ({ tool: t.tool, removed: false, frozen: true }));
  }
  const out = [];
  for (const t of TARGETS) {
    if (!fs.existsSync(t.file)) { out.push({ tool: t.tool, removed: false }); continue; }
    const original = fs.readFileSync(t.file, "utf8");
    if (!extract(original)) { out.push({ tool: t.tool, removed: false }); continue; }
    const mode = fs.statSync(t.file).mode & 0o777;
    atomicWrite(t.file, remove(original).replace(/\s+$/, "") + "\n", mode);
    out.push({ tool: t.tool, removed: true });
  }
  return out;
}

module.exports = { TARGETS, sync, verify, strip, buildFile, backupOnce };
