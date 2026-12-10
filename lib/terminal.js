// 终端启动：恢复 / 新建会话 —— 统一入口，按平台分派
//
// 真正干活的三份实现在 terminal-linux.js / terminal-win.js / terminal-mac.js，
// 本文件只负责：命令模板、平台选择、对外 API 保持稳定。
// 这样路由层（router.js）与前端完全不用关心跑在哪个系统上。
const { IS_WIN, IS_MAC } = require("./platform");
const { resolveCwd } = require("./cwd");
const { readSessionProvider, resumeCommand } = require("./codex-resume");
const impl = IS_WIN
  ? require("./terminal-win")
  : IS_MAC
    ? require("./terminal-mac")
    : require("./terminal-linux");

// 各工具的执行命令行（用于恢复与展示）。
// 三个平台的 CLI 参数一致，所以模板共用；路径类参数统一加双引号——
// 各平台的分派实现会把它转成自己需要的安全形式（Windows 批处理 / macOS POSIX 引用）。
// 加引号不只是为了空格：中文、括号、`$`、`%` 都在实际会话路径里出现过。
const RESUME_CMDS = {
  codex: (s) => resumeCommand(s.id, s.modelProvider),
  claude: (s) => `claude --resume ${s.id}`,
  pi: (s) => `pi --session ${sq(s.file)}`,
  hermes: (s) => `hermes -r ${s.id}`,
  // dsh 恢复必须站在会话记录的 cwd 下，否则报
  //   session "…" was recorded in "<x>", not "<y>"
  // openTerminal 已经会用 s.cwd 作为工作目录，这里不需要再 cd。
  dsh: (s) => `dsh --profile headless --session-id ${s.id}`,
};

// POSIX 单引号包裹 —— shell 里唯一没有二次展开的形式（双引号内 `$`/反引号/`\`
// 仍会被解释）。用在会话路径这类「来自页面、可能含任意字符」的参数上。
//
// 🔴 为什么不能只在入口校验就算了：校验是白名单（下面 assertToken），但
// 路径类参数（pi 的 file）本身可能合法地含空格/中文，白名单挡不住；这类
// 参数必须走引用。id 类参数是严格的机器 id，走白名单 + 不引用更清晰。
function sq(s) {
  return "'" + String(s == null ? "" : s).replace(/'/g, "'\\''") + "'";
}

// 新建会话：命令模板固定、无外部参数拼入（cwd 只作为工作目录传给 spawn），
// 所以无需校验，也不经 shell 引号处理。
const NEW_CMDS = {
  codex: "codex --no-daemon",
  claude: "claude",
  pi: "pi",
  hermes: "hermes",
  dsh: "dsh --profile headless",
};

// 会话 id 白名单：只放行「不会被 shell 解释」的字符集。
//
// 🔴 这是命令注入的第二道闸（第一道是 origin+JSON 闸门）。两者缺一不可：
//   闸门挡外部网站，白名单挡「合法调用方传恶意 id」——比如页面被 XSS 后
//   以正常身份发请求、或用户自己手改请求体里的 id。
//   实测攻击串：id = "y; id > /tmp/PROOF.txt" → 进 bash -lc 直接执行。
// 允许：字母数字 + . _ - : @ /（覆盖 UUID、hermes/dsh 的路径式 id）。
// 明确排除：引号、反引号、$、; | & < > ( ) { } [ ] * ? ~ ! # \ 与空白/换行。
const SAFE_ID = /^[\w.:@/-]{1,256}$/;

function assertToken(kind, val) {
  if (typeof val !== "string" || !SAFE_ID.test(val)) {
    throw new Error(kind + " 含非法字符（只允许字母数字与 . _ - : @ /）：" + String(val).slice(0, 80));
  }
}

// 路径类参数（pi 的会话文件）：不做字符白名单——合法路径可能含空格、中文、
// 括号，一刀切会误伤。改为「禁控制字符（含换行/制表）+ 单引号包裹」：
// sq() 之后 shell 不再对内容做任何展开，换行也被包在引号里不构成新命令。
// eslint-disable-next-line no-control-regex
const CTRL_CHARS = /[\u0000-\u001f\u007f]/;

function assertPath(val) {
  if (typeof val !== "string" || CTRL_CHARS.test(val)) {
    throw new Error("会话文件路径含控制字符");
  }
}

// 恢复类请求的入参体检 —— 单点定义，多处复用。
//
// 🔴 为什么要导出：命令拼装不止一处。/api/resume 走 terminal.resumeSession，
//   而 /api/resume-worktree 走 worktree.createAndResume，后者自己调
//   RESUME_CMDS[tool] 拼命令，绕过了 resumeSession 的校验。若只在一处加锁，
//   换个接口就能重新注入 —— 这类「同一攻击面多个入口」是审查里最容易漏的。
//   两处都调它，才叫收口。
function assertResumeArgs(id, file) {
  assertToken("会话 id", id);
  if (file !== undefined && file !== null && file !== "") assertPath(file);
}

function resumeSession({ tool, id, file, cwd }) {
  const make = RESUME_CMDS[tool];
  if (!make) throw new Error("unknown tool: " + tool);
  // id / file 进 shell 前必检：两者都直接来自页面请求体。
  assertResumeArgs(id, file);
  // 恢复时目录可能已被删，归一化后仍不存在就交给 openTerminal 退回 HOME
  // （终端里至少能起来，总比什么都不开好）。
  const r = resolveCwd(cwd);
  // provider 配置（lib/providers.js）：自定义 binary / 附加参数 / shadow home env
  const providers = require("./providers");
  const modelProvider = tool === "codex"
    ? readSessionProvider(id, file, providers.applyToSpawn(tool).env?.CODEX_HOME)
    : "";
  const cmd = providers.applyToCmd(tool, make({ id, file, modelProvider }));
  return impl.openTerminal(cmd, r.ok ? r.cwd : cwd);
}
function newSession({ tool, cwd }) {
  const cmd = NEW_CMDS[tool];
  if (!cmd) throw new Error("unknown tool: " + tool);
  // （目录可能已被删），但新建时等于「用户写的目录被偷偷换掉」，在错误的位置
  // 起了新会话。这里统一拦下，让前端把原因显示出来。
  // `~` / 相对路径 / 尾斜杠都先归一化再校验（见 lib/cwd.js）。
  const r = resolveCwd(cwd);
  if (!r.ok) throw new Error(r.error);
  return impl.openTerminal(require("./providers").applyToCmd(tool, cmd), r.cwd);
}

module.exports = {
  openTerminal: impl.openTerminal,
  resumeSession, newSession,
  detectTerminal: impl.detectTerminal,
  RESUME_CMDS, NEW_CMDS,
  // worktree.createAndResume 等「另一条拼命令的路」必须调用它做同一套校验
  assertResumeArgs,
  // 兼容旧调用：sandbox 判定只在 Linux 有意义
  inSandbox: impl.inSandbox || (() => false),
  detectGuiEnv: impl.detectGuiEnv || (() => ({})),
};
