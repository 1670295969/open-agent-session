// Worktree 隔离域路由：审查 diff / 一键回流 / 删除保护 / fan-out 并行对比 / 会话内恢复
// 业务实现全在 lib/worktree.js，本文件只做 HTTP ↔ 函数 的映射与错误归类。
const termImpl = require("../terminal");
const {
  createAndResume, wtDiff, mergeBack, removeWt, wtStatus,
  fanoutStart, fanStatus, fanKill, fanBoard,
  wtLifecycle, pruneWorktrees, getPruneConfig, schedulePrune, readSettings, writeSettings,
} = require("../worktree");
const { json, readJsonBody } = require("./helpers");

async function handle(req, res, u) {
  const p = u.pathname;

  // 总览：每个 worktree 的分支 / 脏状态 / 领先提交数 / fan-out tag
  if (p === "/api/worktree/status") {
    try { return json(res, 200, { worktrees: wtStatus() }); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 生命周期视图：merged / ahead / changed / activeAt（面板状态列 + 清理预览用）
  if (p === "/api/worktree/lifecycle") {
    try { return json(res, 200, { worktrees: wtLifecycle() }); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 按策略清理：dryRun 只报告；force 连有独有改动的一并删（删前导出 patch 存档）
  if (p === "/api/worktree/prune" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      return json(res, 200, pruneWorktrees({
        merged: !!body.merged,
        inactiveDays: Math.min(365, Number(body.inactiveDays) || 0),
        force: !!body.force,
        dryRun: !!body.dryRun,
      }));
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 自动清理开关（settings.json 的 wtPrune 段）
  if (p === "/api/worktree/prune-config" && req.method === "GET") {
    try { return json(res, 200, getPruneConfig()); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/worktree/prune-config" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      // wtPrune 全量替换（四个键每次都写齐，readSettings/writeSettings 的
      // 浅合并会把旧键混进来，这里语义是「面板保存 = 最终状态」）
      const s = readSettings();
      s.wtPrune = {
        enabled: !!body.enabled,
        merged: body.merged !== false,
        inactiveDays: Math.min(365, Math.max(0, Number(body.inactiveDays) || 0)),
        intervalHours: Math.min(168, Math.max(1, Number(body.intervalHours) || 6)),
      };
      writeSettings(s);
      schedulePrune();
      return json(res, 200, getPruneConfig());
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/worktree/diff" && req.method === "GET") {
    try { return json(res, 200, wtDiff(u.searchParams.get("path"))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/worktree/mergeback" && req.method === "POST") {
    try { return json(res, 200, mergeBack(await readJsonBody(req))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 删除（带保护）：脏 / 有未合并提交时 removeWt 抛结构化 JSON → 回 409 让前端弹确认
  if (p === "/api/worktree/remove" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { return json(res, 200, removeWt(body)); }
    catch (e) {
      const msg = String(e.message || e);
      if (msg.startsWith("{")) {
        try {
          const g = JSON.parse(msg);
          // 兼容 toolsFetch 的错误抽取（读 e.body.error）：补 error 字段 = msg
          return json(res, 409, { ...g, error: g.msg || msg });
        } catch {}
      }
      return json(res, 500, { error: msg });
    }
  }

  // 在新 worktree 恢复会话（终端）
  if (p === "/api/resume-worktree" && req.method === "POST") {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      const r = createAndResume({
        tool: body.tool, id: body.id, file: body.file,
        cwd: body.cwd, baseRef: body.baseRef,
      });
      const t = termImpl.openTerminal(r.cmd, r.worktree);
      return json(res, 200, { ...r, terminal: t });
    } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // ---- fan-out：同需求多 agent 并行对比 ----
  if (p === "/api/fanout/start" && req.method === "POST") {
    try { return json(res, 200, fanoutStart(await readJsonBody(req))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }
  if (p === "/api/fanout" && req.method === "GET") {
    try { return json(res, 200, fanStatus(u.searchParams.get("gid"))); }
    catch (e) { return json(res, 404, { error: String(e.message || e) }); }
  }
  // 实时黑板：并行 agent 用 curl 查看兄弟任务进度（tid 排除自己）
  if (p === "/api/fanout/board" && req.method === "GET") {
    try {
      return json(res, 200, fanBoard(u.searchParams.get("gid"), u.searchParams.get("tid") || ""));
    } catch (e) { return json(res, 404, { error: String(e.message || e) }); }
  }
  if (p === "/api/fanout/kill" && req.method === "POST") {
    try { return json(res, 200, fanKill((await readJsonBody(req)).gid)); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  return false;
}

module.exports = { handle };
