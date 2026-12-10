// Worktree 任务隔离（借鉴 Orca 的 worktree + diff review + merge back 闭环）：
//   1. 恢复会话时可选在独立 git worktree 里开，不污染当前工作区；
//   2. 审查：列出 worktree 相对基线的改动（文件清单 + unified diff）；
//   3. 回流：把改动 apply / cherry-pick 回主工作区，完成隔离 → 审查 → 回流闭环；
//   4. 删除保护：有未提交改动或独有提交时拒绝删除，必须带 force；
//   5. fan-out：同一需求并行开多个 worktree+agent，各自跑完后并排 diff 挑最优。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { RESUME_CMDS } = require("./terminal");
const { EMBED_TOOLS, PORT } = require("./config");

// worktree 集中放哪儿：默认 ~/.config/opensession/worktrees/<repo>-<n>
const WT_ROOT = path.join(fs.realpathSync(require("os").homedir()),
  ".config", "opensession", "worktrees");

// diff 体积上限：单文件 512KB、整包 4MB，防止拿二进制或巨型文件把页面拖死
const MAX_FILE_DIFF = 512 * 1024;
const MAX_TOTAL_DIFF = 4 * 1024 * 1024;

function git(repo, args) {
  // execFileSync 免 shell 注入；stdio pipe 拿 stdout
  return execFileSync("git", ["-C", repo, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// 不 trim 的原始输出：porcelain 状态行的首列是「未暂存标记」，
// 整体 trim 会把第一行的前导空格削掉导致列错位。
function gitRaw(repo, args) {
  return execFileSync("git", ["-C", repo, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// git 命令的字节级输出（diff 内容可能含各种编码，交给调用方转 utf8）
function gitBuf(repo, args, max) {
  return execFileSync("git", ["-C", repo, ...args],
    { encoding: "buffer", stdio: ["ignore", "pipe", "pipe"], maxBuffer: (max || 8) * 1024 * 1024 });
}

// 这个目录是不是一个 git 工作区（含子目录属于某仓库的情况）
function repoRootOf(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return "";
  try { return git(cwd, ["rev-parse", "--show-toplevel"]) || ""; }
  catch { return ""; }
}

// worktree 路径 → { repo, branch, mergeBase }。所有跨目录 git 操作的安全前提。
function inspectWt(wtPath) {
  const real = path.resolve(wtPath || "");
  if (!real.startsWith(WT_ROOT + path.sep) && real !== WT_ROOT) {
    throw new Error("非法的 worktree 路径（只能操作 opensession 创建的隔离区）");
  }
  if (!fs.existsSync(real)) throw new Error("worktree 不存在：" + real);
  let repo;
  try { repo = git(real, ["rev-parse", "--path-format=absolute", "--git-common-dir"]); }
  catch { throw new Error("该目录不是 git 工作树：" + real); }
  repo = path.dirname(repo); // common-dir 是 <repo>/.git
  let branch = "";
  try { branch = git(real, ["rev-parse", "--abbrev-ref", "HEAD"]); } catch {}
  let mergeBase = "";
  try { mergeBase = git(real, ["merge-base", "HEAD", "main"]) || ""; } catch {}
  if (!mergeBase) { try { mergeBase = git(real, ["merge-base", "HEAD", "master"]) || ""; } catch {} }
  return { path: real, repo, branch, mergeBase };
}

// 基线 = worktree 被创建时所在的主线提交（merge-base），diff 只算 agent 的改动，
// 不掺杂主线自己后来的演进。找不到主线时分叉点退到 HEAD 自身（= 只看未提交改动）。
function baseRefOf(info) {
  return info.mergeBase || git(info.path, ["rev-parse", "HEAD"]);
}

// 仓库当前已存在的 os/* 分支，用于算下一个编号
function nextSeq(repo) {
  let out = "";
  try { out = git(repo, ["branch", "--list", "os/*", "--format=%(refname:short)"]); }
  catch { return 1; }
  let max = 0;
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^os\/(\d+)/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/* 建 worktree（不自动跑命令，交给调用方决定终端/嵌入方式）。
   tag：分支名后缀（fan-out 用 codex/claude 之类标识）。 */
function createWt(repo, seq, tag) {
  const branch = `os/${seq}${tag ? "-" + tag : ""}`;
  const repoName = path.basename(repo).replace(/[^\w.-]/g, "_");
  const worktree = path.join(WT_ROOT, `${repoName}-${seq}${tag ? "-" + tag : ""}`);
  fs.mkdirSync(WT_ROOT, { recursive: true });
  if (fs.existsSync(worktree)) throw new Error("worktree 目录已存在：" + worktree);
  git(repo, ["worktree", "add", "-b", branch, worktree, "HEAD"]);
  return { worktree, branch };
}

/* 建 worktree 并在其中执行恢复命令。返回 { ok, worktree, branch, cmd, repo } */
function createAndResume({ tool, id, file, cwd }) {
  const make = RESUME_CMDS[tool];
  if (!make) throw new Error("unknown tool: " + tool);
  // 与 /api/resume 同一套入参校验：本函数自己拼命令、不经过 terminal.resumeSession，
  // 漏了这一步就等于给同一条攻击链留了个旁门（实测 id 可注入 shell）。
  require("./terminal").assertResumeArgs(id, file);
  const repo = repoRootOf(cwd);
  if (!repo) throw new Error("会话目录不是 git 仓库，无法用 worktree 隔离：" + (cwd || "(空)"));
  const seq = nextSeq(repo);
  const r = createWt(repo, seq);
  // 与 terminal.js 同源的 provider 配置消费（自定义 binary / env / 附加参数）
  const cmd = require("./providers").applyToCmd(tool, make({ id, file }));
  return { ok: true, worktree: r.worktree, branch: r.branch, cmd, repo };
}

/* ---------- diff 审查 ----------
   一次 git 调用拿全量 unified diff，按文件切分；status 行给增删改计数。 */
function wtDiff(wtPath) {
  const info = inspectWt(wtPath);
  const base = baseRefOf(info);
  const stOut = gitRaw(info.path, ["status", "--porcelain=v1", "--untracked-files=all"]);
  // dirty = 有未提交改动（删除保护语义）；已提交改动通过 commits/base diff 呈现
  // fan-out 心跳文件不算改动（它是 opensession 自己写的进度快照）
  const dirty = stOut.split("\n").some((l) => l.trim() && l.trim() !== "?? .opensession-fanout.json");
  // 文件清单来自「工作区相对 base」的完整 diff（含已提交+未提交），
  // status --porcelain 看不到已提交的文件，不能当清单用。
  const nsOut = gitRaw(info.path, ["diff", "--name-status", "-M", base]);
  const entries = [];
  const seen = new Set();
  for (const line of nsOut.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    let code = parts[0][0];
    const file = parts[parts.length - 1]; // R/C 行格式: R100\told\tnew
    if (seen.has(file)) continue;
    seen.add(file);
    entries.push({ file, status: code, add: 0, del: 0 });
  }
  // 未跟踪新文件不在 diff 里，从 status 补（fan-out 心跳文件除外，不是 agent 的产出）
  for (const line of stOut.split("\n")) {
    if (!line.startsWith("?? ")) continue;
    const file = line.slice(3).replace(/^"(.*)"$/, "$1").trim();
    if (file === ".opensession-fanout.json") continue;
    if (seen.has(file)) continue;
    seen.add(file);
    entries.push({ file, status: "A", add: 0, del: 0 });
  }
  // 基线以来的已提交改动（agent 若自行 commit 也算进来）
  let logOut = "";
  try { logOut = git(info.path, ["log", base + "..HEAD", "--oneline"]); } catch {}
  const commits = logOut ? logOut.split("\n").filter(Boolean) : [];

  // 追踪文件的 diff（工作区 + 暂存区相对 base）一次拿到；未跟踪文件单独补
  let total = 0;
  let truncated = false;
  let buf = "";
  try {
    buf = gitBuf(info.path, ["diff", "--unified=3", "--no-color", base], 8).toString("utf8");
  } catch (e) { buf = ""; }
  const perFile = splitDiff(buf);

  // 未跟踪的新文件不在 git diff 里：逐个 read 合成 + 行 diff
  for (const en of entries) {
    if (en.status !== "A" || perFile.has(en.file)) continue;
    try {
      const abs = path.join(info.path, en.file);
      const st = fs.statSync(abs);
      if (st.size > MAX_FILE_DIFF) {
        perFile.set(en.file, { chunk: `--- /dev/null\n+++ b/${en.file}\n@@ 文件过大(${(st.size / 1024 / 1024).toFixed(1)}MB) 省略内容 @@\n`, skipped: true });
      } else {
        const txt = fs.readFileSync(abs, "utf8");
        if (txt.includes("\u0000")) {
          perFile.set(en.file, { chunk: `--- /dev/null\n+++ b/${en.file}\n@@ 二进制文件，不展示内容 @@\n`, skipped: true });
        } else {
          const lines = txt.replace(/\n$/, "").split("\n");
          let c = `--- /dev/null\n+++ b/${en.file}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => "+" + l).join("\n") + "\n";
          perFile.set(en.file, { chunk: c });
        }
      }
    } catch { perFile.set(en.file, { chunk: "", skipped: true }); }
  }

  for (const en of entries) {
    const d = perFile.get(en.file);
    if (!d || d.skipped || !d.chunk) { if (d && d.skipped) en.skipped = true; continue; }
    for (const l of d.chunk.split("\n")) {
      if (l.startsWith("+") && !l.startsWith("+++")) en.add++;
      else if (l.startsWith("-") && !l.startsWith("---")) en.del++;
    }
    const sz = Buffer.byteLength(d.chunk);
    if (total + sz > MAX_TOTAL_DIFF) { en.truncated = true; truncated = true; }
    else total += sz;
  }

  const files = entries.map((en) => ({
    ...en,
    diff: (perFile.get(en.file) || {}).chunk || "",
  }));
  return { repo: info.repo, branch: info.branch, base, dirty, commits, files, truncated };
}

// "diff --git a/x b/x" 段切分
function splitDiff(text) {
  const map = new Map();
  const parts = text.split(/^diff --git /m).slice(1);
  for (const p of parts) {
    const m = p.match(/^a\/(\S+) b\/(\S+)/);
    if (!m) continue;
    const body = "diff --git " + p;
    if (body.length > MAX_FILE_DIFF) {
      map.set(m[2], { chunk: body.slice(0, MAX_FILE_DIFF) + "\n@@ 内容过长已截断 @@\n", skipped: true });
    } else map.set(m[2], { chunk: body });
  }
  return map;
}

/* ---------- 一键回流 ----------
   mode=auto：
     worktree 相对 base 有新提交 → cherry-pick 到主仓库当前分支（需主仓库干净）；
     只有未提交改动 → 导出 patch（含未跟踪新文件）git apply 到主工作区。
   applyPatch：主仓库已有未提交改动时返回 need，前端确认后以 patch 文本 + force 重发。 */
function mergeBack({ wtPath, mode, patch, force }) {
  const info = inspectWt(wtPath);
  const base = baseRefOf(info);
  const mainDirty = !!git(info.repo, ["status", "--porcelain"]);

  let logOut = "";
  try { logOut = git(info.path, ["log", base + "..HEAD", "--reverse", "--format=%H"]); } catch {}
  const hashes = logOut ? logOut.split("\n").filter(Boolean) : [];

  if (mode === "patch" || (mode !== "cherry" && !hashes.length)) {
    // patch 通道：工作区改动 + 未跟踪文件合成一个补丁
    const patchText = patch || exportPatch(info.path, base);
    if (!patchText.trim()) return { ok: true, applied: 0, note: "worktree 没有改动，无需回流" };
    if (mainDirty && !force) {
      return { ok: false, need: "patch", patch: patchText,
        error: "主工作区有未提交改动。可选择继续（git apply --3way 合并，冲突会拒绝整包），确认后强制回流。" };
    }
    // stdin 喂 patch：git() 的 stdio[0]=ignore 用不了，单独走 execFileSync input
    execFileSync("git", ["-C", info.repo, "apply", "--3way", "--index", "-"],
      { input: patchText, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
    return { ok: true, via: "patch", applied: countPlus(patchText), main: info.repo };
  }

  // cherry-pick 通道
  if (mainDirty && !force) {
    return { ok: false, need: "cherry",
      error: "主仓库当前分支有未提交改动，cherry-pick 会失败。请先提交或 stash，或改用「仅应用改动(patch)」回流。" };
  }
  const curBranch = git(info.repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  try {
    for (const h of hashes) git(info.repo, ["cherry-pick", h]);
  } catch (e) {
    try { git(info.repo, ["cherry-pick", "--abort"]); } catch {}
    throw new Error("cherry-pick 冲突已中止：" + String(e.message || e).split("\n")[0]);
  }
  return { ok: true, via: "cherry-pick", commits: hashes.length, main: info.repo, branch: curBranch };
}

// worktree 全部改动（相对 base + 未跟踪）合成一份可 apply 的 patch
function exportPatch(wtPath, base) {
  let p = "";
  try { p = gitBuf(wtPath, ["diff", "--binary", base], 16).toString("utf8"); } catch {}
  const untracked = gitRaw(wtPath, ["status", "--porcelain", "--untracked-files=all"])
    .split("\n").filter((l) => l.startsWith("??")).map((l) => l.slice(3).trim())
    .filter((f) => f !== ".opensession-fanout.json"); // 心跳文件不是 agent 产出，不回流入主仓
  for (const f of untracked) {
    let txt;
    try {
      const abs = path.join(wtPath, f);
      const st = fs.statSync(abs);
      if (st.size > MAX_FILE_DIFF) continue;
      txt = fs.readFileSync(abs, "utf8");
      if (txt.includes("\u0000")) continue; // 二进制新文件不进 patch
    } catch { continue; }
    const lines = txt.replace(/\n$/, "").split("\n");
    p += `diff --git a/${f} b/${f}\nnew file mode 100644\n--- /dev/null\n+++ b/${f}\n@@ -0,0 +1,${lines.length} @@\n` +
      lines.map((l) => "+" + l).join("\n") + "\n\\ No newline at end of file\n";
    // 注：原文件若无尾换行，git apply 容忍度取决于内容；简单起见统一按有换行处理，
    // 少数尾换行差异 apply 时 --3way 会兜底。
  }
  return p;
}

function countPlus(patch) {
  return patch.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
}

/* ---------- 删除（带保护） ---------- */
function removeWt({ wtPath, force, deleteBranch }) {
  const info = inspectWt(wtPath);
  if (!force) {
    // 心跳文件不算未提交改动（同 wtDiff）
    const dirtyFiles = gitRaw(info.path, ["status", "--porcelain", "--untracked-files=all"])
      .split("\n").filter((l) => l.trim() && l.trim() !== "?? .opensession-fanout.json");
    const dirty = !!dirtyFiles.length;
    let ahead = 0;
    if (info.mergeBase) {
      try { ahead = Number(git(info.path, ["rev-list", "--count", info.mergeBase + "..HEAD"])) || 0; } catch {}
    }
    if (dirty || ahead) {
      const files = dirtyFiles.map((l) => l.trim()).slice(0, 50);
      throw new Error(JSON.stringify({ guarded: true,
        msg: dirty ? "worktree 有未提交改动" : "worktree 有未合并提交",
        files, ahead }));
    }
  }
  git(info.repo, ["worktree", "remove", "--force", info.path]);
  let branchDel = false;
  if (deleteBranch && info.branch && info.branch.startsWith("os/")) {
    try { git(info.repo, ["branch", "-D", info.branch]); branchDel = true; } catch {}
  }
  return { ok: true, removed: info.path, branch: info.branch, branchDeleted: branchDel };
}

/* ---------- 编排总览（worktree ps） ---------- */
function wtStatus() {
  const list = listWorktrees();
  return list.map((w) => {
    let ahead = 0, changed = 0;
    try {
      const info = inspectWt(w.path);
      const base = baseRefOf(info);
      try { ahead = Number(git(info.path, ["rev-list", "--count", base + "..HEAD"])) || 0; } catch {}
      try { changed = git(info.path, ["status", "--porcelain", "--untracked-files=all"])
        .split("\n").filter((l) => l.trim() && l.trim() !== "?? .opensession-fanout.json").length; } catch {}
      // 从分支名尾巴推断工具（fan-out 建的 os/N-codex）
      const tag = (info.branch || "").replace(/^os\/\d+-?/, "");
      return { ...w, ahead, changed, tag };
    } catch { return w; }
  });
}

// 列出本机由本功能建出的 worktree
function listWorktrees() {
  try {
    if (!fs.existsSync(WT_ROOT)) return [];
    return fs.readdirSync(WT_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== "_tmp")
      .map((e) => {
        const p = path.join(WT_ROOT, e.name);
        let branch = "", dirty = false;
        try { branch = git(p, ["rev-parse", "--abbrev-ref", "HEAD"]); } catch {}
        try { dirty = !!git(p, ["status", "--porcelain"]); } catch {}
        let mtime = 0;
        try { mtime = fs.statSync(p).mtimeMs; } catch {}
        return { name: e.name, path: p, branch, dirty, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch { return []; }
}

/* ---------- 生命周期（借鉴 T3 Code 的 worktree 自动清理策略） ----------
   每个 worktree 判定三个状态：
     merged   相对基线的提交已全部并入主线（分支已合进 main/master，
              或 `git cherry` 无未并入提交）→ 可安全删；
     clean    无未提交改动且无未合并提交 → 可删；
     activeAt 最近活动时间 = max(目录mtime, HEAD提交时间)。目录 mtime 只在
              增删文件时变，agent 改老文件不碰它，所以叠加提交时间兜底。
   pruneWorktrees 按策略删除：dryRun 先报告；非 dryRun 删除前把
   {path,branch,exported patch?} 记入删除日志（prune-log.jsonl），
   patch 只在「有未提交改动且 force」时导出——防止误删丢工作。 */

const PRUNE_LOG = path.join(WT_ROOT, "..", "prune-log.jsonl");

function wtLifecycle() {
  const list = listWorktrees();
  return list.map((w) => {
    let extra = { merged: false, ahead: 0, changed: 0, activeAt: w.mtime, protected: false };
    try {
      const info = inspectWt(w.path);
      const base = baseRefOf(info);
      // merged 判定用「主线引用」而非 mergeBase 做基准：merge-base 是动态值，
      // squash/rebase 合并后会移动到主线新顶端，`mergeBase..HEAD` 变负 →
      // ahead 假性为 0，已合并的会被当成「有独有提交」。
      // ahead 本身仍相对创建基线（mergeBase）：diff 审查里「领先提交数」的语义
      // 是 agent 做了多少工作，不是距主线多远。
      const main = mainRefOf(info);
      let merged = false;
      if (main && main !== info.branch) {
        try {
          // 普通 merge：分支提交是 main 的祖先 → 全部并入
          git(info.repo, ["merge-base", "--is-ancestor", info.branch, main]);
          merged = true;
        } catch {
          // squash/rebase 合并：无祖先关系，用 cherry 按 patch-id 比对
          try {
            const c = git(info.path, ["cherry", main, info.branch]);
            merged = !!c && !c.split("\n").some((l) => l.startsWith("+"));
          } catch {}
        }
      }
      extra.merged = merged;
      try { extra.ahead = merged ? 0 : (Number(git(info.path, ["rev-list", "--count", base + "..HEAD"])) || 0); } catch {}
      try { extra.changed = git(info.path, ["status", "--porcelain", "--untracked-files=all"])
        .split("\n").filter((l) => l.trim() && l.trim() !== "?? .opensession-fanout.json").length; } catch {}
      // HEAD 提交时间兜底 agent 只改老文件的场景
      try { extra.activeAt = Math.max(w.mtime, (Number(git(info.path, ["log", "-1", "--format=%ct"])) || 0) * 1000); } catch {}
      extra.tag = (info.branch || "").replace(/^os\/\d+-?/, "");
    } catch { /* 非 git 工作树等异常按裸状态返回 */ }
    return { ...w, ...extra };
  });
}

// 主线引用：main 优先，退回 master；都没有则空串（merged 判定自动降级）
function mainRefOf(info) {
  for (const cand of ["main", "master"]) {
    try { git(info.repo, ["rev-parse", "--verify", "--quiet", cand + "^{commit}"]); return cand; } catch {}
  }
  return "";
}

/* 按策略清理。opts:
   merged=true      删「已合并且干净」的
   inactiveDays=N   删「N 天无活动且干净」的（无论是否合并——未合并但有
                    独有提交的不删，除非 force）
   force=true       连「脏 / 有未合并提交」的一并删（删前导出 patch 存档）
   dryRun=true      只报告不删 */
function pruneWorktrees({ merged = false, inactiveDays = 0, force = false, dryRun = false } = {}) {
  if (!merged && !inactiveDays) throw new Error("未勾选任何清理策略");
  const now = Date.now();
  const rows = wtLifecycle();
  const willDel = [];
  for (const w of rows) {
    let hit = false;
    if (merged && w.merged && !w.changed && !w.dirty) hit = true;
    if (inactiveDays > 0 && now - w.activeAt > inactiveDays * 86400e3) {
      // 不活跃但仍有未合并提交/未提交改动 → 只有 force 才动
      const risky = w.dirty || w.changed > 0 || (w.ahead > 0 && !w.merged);
      if (!risky || force) hit = true;
    }
    if (!hit) continue;
    const risky = w.dirty || w.changed > 0 || (w.ahead > 0 && !w.merged);
    willDel.push({ ...w, risky });
  }
  // dryRun：把「将删清单」原样放进 deleted（前端预览同一渲染路径），不真删
  if (dryRun) return { ok: true, dryRun: true, deleted: willDel, kept: rows.length - willDel.length };
  if (!willDel.length) return { ok: true, dryRun: false, deleted: [], kept: rows.length };

  const deleted = [];
  for (const w of willDel) {
    const rec = { ts: now, path: w.path, branch: w.branch, risky: w.risky, patch: "" };
    try {
      if (w.risky) rec.patch = exportPatch(inspectWt(w.path).path, baseRefOf(inspectWt(w.path)));
      removeWt({ wtPath: w.path, force: true, deleteBranch: true });
    } catch (e) {
      rec.error = String(e.message || e);
    }
    try {
      fs.mkdirSync(path.dirname(PRUNE_LOG), { recursive: true });
      fs.appendFileSync(PRUNE_LOG, JSON.stringify(rec) + "\n", { mode: 0o600 });
    } catch {}
    deleted.push(rec);
  }
  return { ok: true, dryRun: false, deleted, kept: rows.length - deleted.length };
}

/* ---------- 自动巡检（服务启动挂定时器） ----------
   开关持久化在 ~/.config/opensession/settings.json：
     { wtPrune: { enabled, merged, inactiveDays, intervalHours } }
   默认关闭——自动删 git 对象必须用户显式开启。 */
const SETTINGS_FILE = path.join(WT_ROOT, "..", "settings.json");

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) || {}; } catch { return {}; }
}
function writeSettings(patch) {
  const cur = readSettings();
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && cur[k] && typeof cur[k] === "object") cur[k] = { ...cur[k], ...v };
    else cur[k] = v;
  }
  try { fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true, mode: 0o700 }); } catch {}
  const tmp = SETTINGS_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE);
  return cur;
}

let pruneTimer = null;
function lastPruneReport() { return lastPrune; }
let lastPrune = null;

function schedulePrune() {
  const cfg = (readSettings().wtPrune) || {};
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
  if (!cfg.enabled) return;
  const hours = Math.max(1, Number(cfg.intervalHours) || 6);
  pruneTimer = setInterval(() => {
    try {
      lastPrune = { ts: Date.now(), ...pruneWorktrees({
        merged: !!cfg.merged, inactiveDays: Number(cfg.inactiveDays) || 0,
      }) };
      if (lastPrune.deleted && lastPrune.deleted.length) {
        console.log("[wt-prune] 自动清理 " + lastPrune.deleted.length + " 个 worktree");
      }
    } catch (e) { console.error("[wt-prune] 失败:", e.message || e); }
  }, hours * 3600e3);
  pruneTimer.unref && pruneTimer.unref();
}

function getPruneConfig() {
  return { settings: readSettings().wtPrune || { enabled: false, merged: true, inactiveDays: 14 }, lastPrune };
}

/* ---------- fan-out：同需求并行开多个隔离 agent ----------
   立即返回任务句柄，后台跑；前端轮询 /api/fanout。
   每个任务：建 worktree(os/N-tool) → runAgentTurn(create) → 流文本落盘。
   注意：codex exec 与 codex resume 互斥（同 daemon 锁），并行任务必须都用
   create 新会话——本函数只走 create 模式，天然规避。 */
const fanJobs = new Map();
const FAN_KEEP_MS = 3 * 3600 * 1000;
const fanTimers = new Map();

function sweepFan() {
  const now = Date.now();
  for (const [gid, job] of fanJobs) {
    if (job.tasks.every((t) => t.state !== "running") && now - job.created > FAN_KEEP_MS) {
      fanJobs.delete(gid);
      const tm = fanTimers.get(gid);
      if (tm) { clearInterval(tm); fanTimers.delete(gid); }
    }
  }
}

function fanoutStart({ cwd, message, tools: toolList }) {
  const repo = repoRootOf(cwd);
  if (!repo) throw new Error("工作目录不是 git 仓库，无法 fan-out：" + (cwd || "(空)"));
  if (!String(message || "").trim()) throw new Error("需求描述为空");
  const list = (Array.isArray(toolList) && toolList.length ? toolList : ["codex", "claude"])
    .filter((t) => EMBED_TOOLS.includes(t)).slice(0, 4);
  if (!list.length) throw new Error("没有可用的目标工具");

  const gid = crypto.randomUUID().slice(0, 8);
  const seq0 = nextSeq(repo);
  const job = { gid, created: Date.now(), repo, tasks: [] };
  // 先注册再启动 agent：协作提示让 agent 立刻 curl 黑板，任务未注册会 404
  fanJobs.set(gid, job);

  // 第一遍：串行建 worktree（nextSeq 读同一分支表，并发会撞编号）。
  // 先全部建好再启动 agent —— 协作提示需要完整的兄弟任务清单。
  list.forEach((tool, i) => {
    const t = { tid: crypto.randomUUID().slice(0, 6), tool, state: "queued",
      worktree: "", branch: "", text: "", thinkLen: 0, err: "", session: null, handle: null };
    job.tasks.push(t);
    try {
      const r = createWt(repo, seq0 + i, tool);
      t.worktree = r.worktree; t.branch = r.branch;
    } catch (e) {
      t.state = "error"; t.err = String(e.message || e);
    }
  });

  // 第二遍：并行启动 agent，prompt 追加实时黑板协作段
  const running = job.tasks.filter((t) => t.state === "queued");
  running.forEach((t) => {
    t.state = "running";
    const peers = job.tasks.filter((x) => x !== t && x.state !== "error");
    const hint = fanCollabHint(PORT, gid, t.tid, peers);
    const { runAgentTurn } = require("./embed");
    t._textFile = path.join(t.worktree, ".opensession-fanout.json");
    let acc = "";
    let lastBeat = 0;
    t.handle = runAgentTurn({
      create: true, tool: t.tool, cwd: t.worktree, message: String(message) + hint,
      onDelta: (s) => {
        acc += s;
        // 心跳落盘（2s 节流）：运行中前端也能看到进度摘要
        const now = Date.now();
        if (now - lastBeat > 2000) { lastBeat = now; persistFan(t, acc); }
      },
      onThink: () => {},
      onErr: (s) => { t.err = (t.err ? t.err + "\n" : "") + String(s); },
      onCreated: (c) => { t.session = c; persistFan(t, acc); },
      onEnd: () => {
        t.text = acc;
        if (t.state === "running") t.state = t.err && !acc ? "error" : "done";
        persistFan(t, acc);
      },
    });
  });

  if (!fanTimers.has(gid)) fanTimers.set(gid, setInterval(sweepFan, 60 * 1000));
  return fanView(job);
}

function persistFan(t, acc) {
  try { fs.writeFileSync(t._textFile, JSON.stringify({ text: acc, session: t.session || null })); } catch {}
}

// fan-out 实时黑板：同一 job 里各任务的当前进度摘要（供并行 agent 互相查看）。
// 每个 agent 的完整回答都在它自己 worktree 的 .opensession-fanout.json 心跳文件里，
// 这里汇总所有兄弟任务的状态 + 摘要。excludeTid 用于 agent 查看「除我以外」的进度。
function fanBoard(gid, excludeTid) {
  const job = fanJobs.get(gid);
  if (!job) throw new Error("fan-out 任务不存在或已过期");
  const peers = [];
  for (const t of job.tasks) {
    if (excludeTid && t.tid === excludeTid) continue;
    let full = t.text || "";
    // 运行中的从心跳文件补最新（和 fanStatus 同理）
    if (t.state === "running" && t._textFile) {
      try {
        const d = JSON.parse(fs.readFileSync(t._textFile, "utf8"));
        if (d.text && d.text.length > full.length) full = d.text;
      } catch {}
    }
    peers.push({
      tid: t.tid, tool: t.tool, state: t.state, branch: t.branch,
      worktree: t.worktree, chars: full.length,
      // 摘要取尾部（结论通常在末尾）——头部往往是复述需求，信息量低
      summary: full ? full.slice(-1500) : "",
      err: t.err || "",
    });
  }
  return { gid: job.gid, repo: job.repo, peers };
}

// 给每个 fan 任务的 prompt 追加「并行协作」引导：告诉它同需求还有别家 agent
// 在跑，可通过本地黑板端点互相看进度、借鉴方案。
function fanCollabHint(port, gid, tid, peers) {
  if (!peers.length) return "";
  const list = peers.map((p) => "- " + p.tool + "（分支 " + p.branch + "）").join("\n");
  return "\n\n【并行协作】这个需求同时还有 " + peers.length + " 个其他 agent 在各自的 git worktree 里独立实现：\n" +
    list + "\n" +
    "它们和你互不干扰，但你可以通过本地黑板实时查看它们的进度以借鉴或差异化：\n" +
    "  curl -s http://127.0.0.1:" + port + "/api/fanout/board?gid=" + gid + "&tid=" + tid + "\n" +
    "（返回 JSON，peers[] 里每项有 tool/state/branch/worktree/summary=对方目前的产出尾部。）\n" +
    "建议：开工前先 curl 看一眼有没有人已经做了同样的事，避免方案雷同；你做完后也可再看一眼对比。不要修改别人 worktree 的文件。";
}

function fanView(job) {
  return {
    gid: job.gid, repo: job.repo,
    tasks: job.tasks.map((t) => ({
      tid: t.tid, tool: t.tool, state: t.state, branch: t.branch,
      worktree: t.worktree, err: t.err, session: t.session,
      preview: (t.text || "").slice(0, 120),
      chars: (t.text || "").length,
    })),
  };
}

function fanStatus(gid) {
  const job = fanJobs.get(gid);
  if (!job) throw new Error("fan-out 任务不存在或已过期");
  // 运行中的任务从落盘快照补 preview（onCreated 起每拍 persist 一次）
  for (const t of job.tasks) {
    if (t.state === "running" && t._textFile) {
      try {
        const d = JSON.parse(fs.readFileSync(t._textFile, "utf8"));
        if (d.text && d.text.length > (t.text || "").length) t.text = d.text;
      } catch {}
    }
  }
  return fanView(job);
}

function fanKill(gid) {
  const job = fanJobs.get(gid);
  if (!job) return { ok: false };
  for (const t of job.tasks) {
    if (t.state === "running" && t.handle) { try { t.handle.kill("用户终止"); } catch {} t.state = "killed"; }
  }
  return { ok: true };
}

module.exports = {
  createAndResume, listWorktrees, repoRootOf, WT_ROOT,
  inspectWt, wtDiff, mergeBack, removeWt, wtStatus,
  fanoutStart, fanStatus, fanKill, fanBoard, createWt, exportPatch,
  wtLifecycle, pruneWorktrees, schedulePrune, getPruneConfig,
  readSettings, writeSettings,
};
