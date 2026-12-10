const fs = require("fs");
const path = require("path");
const { HOME } = require("./config");
const { tryJson, walk } = require("./utils");

const defaultCodexHome = process.env.CODEX_HOME || path.join(HOME, ".codex");

function readState(codexHome, sql, ...params) {
  let db;
  try {
    const file = fs.readdirSync(codexHome)
      .filter((name) => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => Number(b.slice(6, -7)) - Number(a.slice(6, -7)))[0];
    if (!file) return [];
    // Older Node releases can still recover the provider from the rollout.
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(path.join(codexHome, file), { readOnly: true });
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  } finally {
    if (db) db.close();
  }
}

function readIndexedProviders(codexHome) {
  return new Map(readState(codexHome, "SELECT id, model_provider FROM threads")
    .filter((row) => row.model_provider)
    .map((row) => [row.id, row.model_provider]));
}

function providerFromMeta(meta) {
  const provider = meta && meta.model_provider;
  return typeof provider === "string" ? provider : "";
}

function readProvider(file, id) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    if (!fs.fstatSync(fd).isFile()) return "";
    // Codex writes session_meta first, including for forks. Bound the read
    // because subsequent lines can contain large tool outputs.
    const buf = Buffer.alloc(256 * 1024);
    const bytes = fs.readSync(fd, buf);
    const newline = buf.subarray(0, bytes).indexOf(10);
    if (newline < 0 && bytes === buf.length) return "";
    const item = tryJson(buf.toString("utf8", 0, newline < 0 ? bytes : newline));
    if (item && item.type === "session_meta" && item.payload &&
        (item.payload.id || item.payload.session_id) === id) {
      return providerFromMeta(item.payload);
    }
  } catch {
    // Missing rollout or older metadata: Codex can still try its default.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return "";
}

function readSessionProvider(id, file, codexHome = defaultCodexHome) {
  if (typeof id !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return "";
  // Codex checks indexed thread metadata before the rollout on resume.
  const [row] = readState(codexHome, "SELECT model_provider FROM threads WHERE id = ?", id);
  if (row?.model_provider) return row.model_provider;
  const matchesId = (p) => path.basename(p).endsWith("-" + id + ".jsonl");
  if (typeof file === "string" && matchesId(file)) {
    const provider = readProvider(file, id);
    if (provider) return provider;
  }
  // Some callers retain the ID before the rollout path is available.
  for (const dir of ["sessions", "archived_sessions"]) {
    const found = walk(path.join(codexHome, dir)).find(matchesId);
    if (found && found !== file) {
      const provider = readProvider(found, id);
      if (provider) return provider;
    }
  }
  return "";
}

function resumeCommand(id, provider) {
  // provider 名来自 codex 自己的会话元数据/state 库，正常是 [\w.-]，只在那时
  // 追加 -c 参数（异常值宁可不传，也不要拼进 shell）。
  const flag = /^[\w.-]+$/.test(provider || "") ? " -c model_provider=" + provider : "";
  // id 已在 terminal.js 过白名单，这里再单引号包裹一层：白名单是我方规则，
  // 引用是 shell 的规则，两道都上才不依赖单一假设（尾随空格、全角字符等
  // 白名单之外的边界由引用兜住）。
  return "codex resume --no-daemon" + flag + " " + sq(id);
}

// POSIX 单引号包裹（本文件只产出 linux/mac 命令串；Windows 由 terminal-win 另拼 .cmd）
function sq(s) {
  return "'" + String(s == null ? "" : s).replace(/'/g, "'\\''") + "'";
}

module.exports = { providerFromMeta, readIndexedProviders, readSessionProvider, resumeCommand };
