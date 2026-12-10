// Provider CLI 配置（借鉴 T3 Code 的 Providers 设置页）：
// 每个 agent 工具一份「本机启动配置」——自定义 binary、附加命令行参数、
// 附加环境变量，以及 shadow home（影子家目录）多账号隔离。
//
// 落盘 ~/.config/opensession/providers.json（600，可能含指向凭据的路径）：
//   { tools: {
//       codex:  { bin: "", args: [], env: { CODEX_HOME: "..." } },
//       claude: { bin: "", args: [], env: { CLAUDE_CONFIG_DIR: "..." } }, ...
//     } }
//
// shadow home：把主 home 顶层的登录/配置文件（auth.json / .credentials.json /
// settings.json…）复制一份到 ~/.config/opensession/homes/<name>/<tool>/，
// 再把对应 env（CODEX_HOME / CLAUDE_CONFIG_DIR）指过去 —— 同一台机器上
// A 账号用主 home、B 账号用影子 home，互不登出。会话数据落在影子 home 里，
// 扫描器通过 homeDirs() 把它们一并纳入扫描根，影子会话在列表里不失踪。
//
// 消费点只有两处（务必保持行为一致，否则「页面内跑」和「终端里跑」配置漂移）：
//   lib/embed/index.js   spawn 前 applyToSpawn()
//   lib/terminal.js      命令字符串 applyToCmd()
const fs = require("fs");
const path = require("path");
const { HOME } = require("./config");

const CFG_FILE = path.join(HOME, ".config", "opensession", "providers.json");
const HOMES_DIR = path.join(HOME, ".config", "opensession", "homes");

// 各工具的「家目录环境变量」——shadow home 靠它生效，扫描器靠它找会话。
// 值为空串表示该工具没有官方 home 覆盖机制，只支持 bin/args。
const HOME_ENV = {
  codex: "CODEX_HOME",
  claude: "CLAUDE_CONFIG_DIR",
  pi: "", // pi 只有会话目录覆盖（PI_CODING_AGENT_SESSION_DIR，扫描器已支持），无整体 home 机制
  dsh: "", // dsh 未见 home 覆盖参数，先只支持 bin/args
  hermes: "",
};
const DEFAULT_HOME = {
  codex: path.join(HOME, ".codex"),
  claude: path.join(HOME, ".claude"),
  pi: path.join(HOME, ".pi", "agent"),
  dsh: path.join(HOME, ".dsh"),
  hermes: path.join(HOME, ".hermes"),
};

let cache = null;
let cacheMtime = 0;

function load() {
  let mt = 0;
  try { mt = fs.statSync(CFG_FILE).mtimeMs; } catch {}
  if (cache && mt === cacheMtime) return cache;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(CFG_FILE, "utf8")); } catch {}
  cache = normalize(raw);
  cacheMtime = mt;
  return cache;
}

function normalize(raw) {
  const out = { tools: {} };
  const src = raw && typeof raw === "object" && raw.tools && typeof raw.tools === "object" ? raw.tools : {};
  for (const [tool, t] of Object.entries(src)) {
    if (!t || typeof t !== "object") continue;
    const rec = {};
    if (typeof t.bin === "string" && t.bin.trim()) rec.bin = path.expandHome(t.bin);
    if (Array.isArray(t.args)) rec.args = t.args.map(String).slice(0, 32);
    if (t.env && typeof t.env === "object" && !Array.isArray(t.env)) {
      const env = {};
      for (const [k, v] of Object.entries(t.env)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && v) {
          env[k] = path.expandHome(v);
        }
      }
      if (Object.keys(env).length) rec.env = env;
    }
    if (Object.keys(rec).length) out.tools[tool] = rec;
  }
  return out;
}

// `~` / `~/x` 展开（配置里手写路径常见）
path.expandHome = function (p) {
  if (p === "~") return HOME;
  if (p.startsWith("~/")) return path.join(HOME, p.slice(2));
  return p;
};

function save(cfg) {
  const dir = path.dirname(CFG_FILE);
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  const tmp = CFG_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, CFG_FILE);
  cache = cfg;
  try { cacheMtime = fs.statSync(CFG_FILE).mtimeMs; } catch {}
  return cfg;
}

/* ---------- 读取当前配置的展示视图（面板用） ---------- */
function view() {
  const cfg = load();
  const { resolveCommand } = require("./platform");
  const tools = {};
  for (const tool of Object.keys(DEFAULT_HOME)) {
    const t = cfg.tools[tool] || {};
    const envKey = HOME_ENV[tool];
    const shadowHome = envKey && t.env && t.env[envKey] ? t.env[envKey] : "";
    tools[tool] = {
      bin: t.bin || "",
      binResolved: resolveCommand(t.bin || tool) || "", // 实际会跑到的可执行文件
      args: t.args || [],
      env: t.env || {},
      homeEnvKey: envKey,
      homeDir: shadowHome || DEFAULT_HOME[tool],
      shadowHome,
      shadowExists: shadowHome ? fs.existsSync(shadowHome) : false,
    };
  }
  return { tools, homesDir: HOMES_DIR };
}

/* ---------- 写入单工具配置（面板保存） ----------
   body: { tool, bin, args, env } —— bin/args/env 全量覆盖；env 里
   home 变量之外的键允许（如 OPENAI_BASE_URL），由网关场景自行使用。 */
function setTool(body) {
  const tool = String(body.tool || "");
  if (!DEFAULT_HOME[tool]) throw new Error("unknown tool: " + tool);
  const cfg = load();
  const rec = {};
  const bin = String(body.bin || "").trim();
  if (bin) rec.bin = path.expandHome(bin);
  const args = Array.isArray(body.args) ? body.args.map((a) => String(a)).filter((a) => a.length) : [];
  if (args.length) rec.args = args.slice(0, 32);
  const env = {};
  if (body.env && typeof body.env === "object") {
    for (const [k, v] of Object.entries(body.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && v.trim()) {
        env[k] = path.expandHome(v.trim());
      }
    }
  }
  if (Object.keys(env).length) rec.env = env;
  if (Object.keys(rec).length) cfg.tools[tool] = rec;
  else delete cfg.tools[tool];
  save(cfg);
  return view();
}

/* ---------- 进程 spawn 消费点（页面内运行） ---------- */
// 返回 { bin, args, env } 覆盖片段，调用方合并。
function applyToSpawn(tool) {
  const t = load().tools[tool];
  if (!t) return {};
  return { bin: t.bin || "", args: (t.args || []).slice(), env: { ...(t.env || {}) } };
}

/* ---------- 命令字符串消费点（终端恢复 / 新建） ----------
   终端里跑的是一条 shell 命令串，bin 直接替换开头命令名，args 插在
   命令名之后，env 用 `env K=V ...` 前缀（linux/mac 的 shell 均认）。
   Windows 终端命令不经 env 前缀（cmd.exe 语法不同），只换 bin/args——
   shadow home 在 Windows 终端路径降级为「不支持」，页面内运行路径不受影响。 */
function applyToCmd(tool, cmd) {
  const t = load().tools[tool];
  if (!t) return cmd;
  const win = process.platform.startsWith("win32");
  let out = String(cmd);
  if (t.bin) {
    // 只替换首个命令名（模板都是 `codex resume ...` 这种行首裸命令）。
    // 🔴 引用语法必须按平台分：POSIX 下双引号内 `$`/反引号/`\` 仍会展开，
    //   `""` 也不是转义引号的方式（那是 cmd.exe 的规则，写成 `"a""b"` 在 bash 里
    //   会变成拼接 a 与 b，遇到 `"` 直接语法错）。bin 来自页面提交的配置项，
    //   按 POSIX 规则用单引号包裹才是无二次展开的形式。
    const q = win
      ? (/[ \t&|<>^"']/.test(t.bin) ? '"' + t.bin.replace(/"/g, '""') + '"' : t.bin)
      : shellQuote(t.bin);
    out = out.replace(new RegExp("^" + tool + "(?=\\s|$)"), q);
  }
  if (t.args && t.args.length) {
    out = out.replace(/^(\S+)/, (m) => m + " " + t.args.map(shellQuote).join(" "));
  }
  const env = t.env || {};
  const keys = Object.keys(env);
  if (keys.length && !win) {
    out = "env " + keys.map((k) => k + "=" + shellQuote(env[k])).join(" ") + " " + out;
  }
  return out;
}

function shellQuote(s) {
  s = String(s);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/* ---------- shadow home：克隆 / 移除 ----------
   只复制顶层「登录与配置」文件（*.json / dotfile，≤2MB），跳过会话/项目
   数据目录——影子 home 的使命是换账号，不是搬历史。 */
function cloneHome(tool, name) {
  if (!HOME_ENV[tool]) throw new Error(tool + " 不支持 shadow home（无家目录环境变量）");
  const safe = String(name || "").trim().replace(/[^\w.-]/g, "_").slice(0, 40);
  if (!safe) throw new Error("账号名不能为空");
  const dest = path.join(HOMES_DIR, tool + "-" + safe);
  if (fs.existsSync(dest)) throw new Error("影子 home 已存在：" + dest);
  const src = DEFAULT_HOME[tool];
  if (!fs.existsSync(src)) throw new Error("主 home 不存在：" + src);
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  const copied = [];
  let entries;
  try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch (e) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw new Error("读取主 home 失败：" + e.message);
  }
  for (const e of entries) {
    if (!e.isFile()) continue; // 目录（sessions/projects/logs）一律不带
    if (/\.(lock|sock|tmp|log)$/i.test(e.name)) continue;
    const p = path.join(src, e.name);
    try {
      const st = fs.statSync(p);
      if (st.size > 2 * 1024 * 1024) continue; // 超大顶层文件（缓存之类）跳过
      fs.copyFileSync(p, path.join(dest, e.name));
      fs.chmodSync(path.join(dest, e.name), 0o600); // 凭据文件权限收紧
      copied.push(e.name);
    } catch { /* 单个文件失败不影响整体 */ }
  }
  if (!copied.length) {
    // 空壳影子 home 没有意义（登录态没带过来），回滚删除避免留下废目录
    fs.rmSync(dest, { recursive: true, force: true });
    throw new Error("主 home 顶层没有找到可复制的配置文件（" + src + "）");
  }
  // 自动挂到该工具的 home env 覆盖上
  const cfg = load();
  const rec = cfg.tools[tool] || (cfg.tools[tool] = {});
  rec.env = { ...(rec.env || {}), [HOME_ENV[tool]]: dest };
  save(cfg);
  return { ok: true, tool, name: safe, home: dest, copied };
}

function removeHome(tool, name) {
  const safe = String(name || "").trim().replace(/[^\w.-]/g, "_").slice(0, 40);
  const dest = path.join(HOMES_DIR, tool + "-" + safe);
  // 只删自己建的影子 home（路径必须落在 HOMES_DIR 内），不碰主 home
  if (!dest.startsWith(HOMES_DIR + path.sep)) throw new Error("非法影子 home 路径");
  const cfg = load();
  const envKey = HOME_ENV[tool];
  if (cfg.tools[tool] && cfg.tools[tool].env && envKey && cfg.tools[tool].env[envKey] === dest) {
    delete cfg.tools[tool].env[envKey];
    if (!Object.keys(cfg.tools[tool].env).length) delete cfg.tools[tool].env;
    if (!Object.keys(cfg.tools[tool]).length) delete cfg.tools[tool];
    save(cfg);
  }
  try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
  return { ok: true, removed: dest };
}

/* ---------- 扫描根扩展 ----------
   homeDirs(tool)：主 home + 该工具所有影子 home 里被 env 指过去的目录。
   扫描器用它把影子 home 的会话也纳入列表。 */
function homeDirs(tool) {
  const dirs = [DEFAULT_HOME[tool]].filter((d) => d && fs.existsSync(d));
  const envKey = HOME_ENV[tool];
  if (envKey) {
    for (const t of Object.values(load().tools)) {
      const v = t.env && t.env[envKey];
      if (v && fs.existsSync(v) && !dirs.includes(v)) dirs.push(v);
    }
  }
  return dirs;
}

module.exports = { view, setTool, applyToSpawn, applyToCmd, cloneHome, removeHome, homeDirs, DEFAULT_HOME, HOME_ENV, HOMES_DIR };
