// Worktree 任务隔离恢复（借鉴 Antumi 的「一键建 worktree + 分支」）：
// 恢复会话时可选在独立 git worktree 里开，不污染当前工作区。
// 在会话 cwd 所在仓库执行 git worktree add，生成带编号的分支，
// 再把恢复命令的工作目录切到 worktree。仅本机 git 仓库有意义。
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { RESUME_CMDS } = require("./terminal");

// worktree 集中放哪儿：默认 ~/.config/opensession/worktrees/<repo>-<n>
const WT_ROOT = path.join(fs.realpathSync(require("os").homedir()),
  ".config", "opensession", "worktrees");

function git(repo, args) {
  // execFileSync 免 shell 注入；stdio pipe 拿 stdout
  return execFileSync("git", ["-C", repo, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

// 这个目录是不是一个 git 工作区（含子目录属于某仓库的情况）
function repoRootOf(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return "";
  try { return git(cwd, ["rev-parse", "--show-toplevel"]) || ""; }
  catch { return ""; }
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

/* 建 worktree 并在其中执行恢复命令。返回 { ok, worktree, branch, cmd, cwd }
   baseRef：从哪个 ref 开分支，默认 HEAD（当前所在分支）。
   复用已有 worktree 目录会失败——编号永远递增避免撞车。 */
function createAndResume({ tool, id, file, cwd, baseRef }) {
  const make = RESUME_CMDS[tool];
  if (!make) throw new Error("unknown tool: " + tool);
  const repo = repoRootOf(cwd);
  if (!repo) throw new Error("会话目录不是 git 仓库，无法用 worktree 隔离：" + (cwd || "(空)"));

  const seq = nextSeq(repo);
  const branch = `os/${seq}-${(id || "s").slice(0, 6)}`;
  const repoName = path.basename(repo).replace(/[^\w.-]/g, "_");
  const worktree = path.join(WT_ROOT, `${repoName}-${seq}`);
  fs.mkdirSync(WT_ROOT, { recursive: true });
  if (fs.existsSync(worktree)) throw new Error("worktree 目录已存在：" + worktree);

  const base = baseRef && /^[\w./-]+$/.test(baseRef) ? baseRef : "HEAD";
  // -b 新分支；git worktree add 会 checkout 到新分支
  git(repo, ["worktree", "add", "-b", branch, worktree, base]);

  const cmd = make({ id, file });
  return { ok: true, worktree, branch, cmd, repo, base };
}

// 列出本机由本功能建出的 worktree（供前端「清理已合并的 worktree」）
function listWorktrees() {
  try {
    if (!fs.existsSync(WT_ROOT)) return [];
    return fs.readdirSync(WT_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory())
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

module.exports = { createAndResume, listWorktrees, repoRootOf, WT_ROOT };
