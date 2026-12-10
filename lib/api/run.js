// 会话执行域路由：新建 / 恢复（终端）/ 页面内嵌入对话（SSE）/ 跨 Agent 移交简报
const { resumeSession, newSession } = require("../terminal");
const { getAllSessions } = require("../sessions");
const { embedRun } = require("../embed");
const { buildHandoff } = require("../handoff");
const { json, validSessionFile, readJsonBody } = require("./helpers");

async function handle(req, res, u) {
  const p = u.pathname;

  if (p === "/api/new" && req.method === "POST") {
    try { return json(res, 200, newSession(await readJsonBody(req))); }
    // 取 e.message：校验类错误（目录不存在等）要原样给用户看，
    // String(e) 会带上 "Error: " 前缀
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  if (p === "/api/resume" && req.method === "POST") {
    try { return json(res, 200, resumeSession(await readJsonBody(req))); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // 页面内对话（SSE 流）：embedRun 直接接管 res，不走 json 封装
  if (p === "/api/embed" && req.method === "POST") {
    try { return embedRun(await readJsonBody(req), res); }
    catch (e) { return json(res, 500, { error: String(e) }); }
  }

  // ---- 断线重连四件套（回合与连接解耦，见 lib/embed/runs.js）----
  // attach：续播 SSE。since = 客户端已消费到的 seq，服务端先补发缓冲里的
  // 增量（seq 去重不重发），再挂实时订阅；回合已结束则发完直接收尾。
  if (p === "/api/run/attach") {
    const runs = require("../embed/runs");
    const runId = u.searchParams.get("runId") || "";
    const since = Number(u.searchParams.get("since")) || 0;
    const run = runs.get(runId);
    if (!run) return json(res, 404, { error: "run 不存在或已过期" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const send = (o) => { try { res.write("data: " + JSON.stringify(o) + "\n\n"); } catch {} };
    let ended = false;
    for (const ev of runs.eventsSince(runId, since)) {
      send(ev);
      if (ev.t === "done") ended = true;
    }
    if (ended) return res.end();
    // 补发与订阅之间无异步窗口（本函数同步跑完），不会漏事件
    const unsub = runs.subscribe(runId, (ev) => {
      send(ev);
      if (ev.t === "done") { try { res.end(); } catch {} }
    });
    res.on("close", () => { if (unsub) unsub(); });
    return;
  }

  // status / list：前端 boot 时查有没有在跑的回合（刷新页面后恢复现场）
  if (p === "/api/run/status") {
    const runs = require("../embed/runs");
    return json(res, 200, runs.status(u.searchParams.get("runId") || ""));
  }
  if (p === "/api/run/list") {
    const runs = require("../embed/runs");
    return json(res, 200, { runs: runs.list() });
  }
  // stop：唯一的显式终止入口（旧「断线即杀」没有这个语义问题——用户点 ⏹ 才是杀）
  if (p === "/api/run/stop" && req.method === "POST") {
    const runs = require("../embed/runs");
    let body = {};
    try { body = await readJsonBody(req); } catch {}
    return json(res, 200, { ok: runs.stop(String(body.runId || "")) });
  }

  // 会话移交：生成跨 Agent 续接简报
  if (p === "/api/handoff") {
    const file = u.searchParams.get("file");
    const tool = u.searchParams.get("tool") || "";
    const title = u.searchParams.get("title") || "";
    const cwd = u.searchParams.get("cwd") || "";
    const id = u.searchParams.get("id") || "";
    const turns = Number(u.searchParams.get("turns")) || 0;
    if (!validSessionFile(file, tool)) return json(res, 400, { error: "bad file" });
    try { return json(res, 200, await buildHandoff({ file, tool, title, cwd, id, turns })); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
  }

  // ---- 关闭原有对话（接管前清场）----
  // holders：恢复前查这个会话文件被哪些同类 agent 进程占着（前端据此弹
  // 「关闭原会话并接管 / 分身继续」的选择，而不是等 runAgentTurn 报错）。
  if (p === "/api/session/holders") {
    const { fileHolders, holdersDaemon } = require("../occupancy");
    const file = u.searchParams.get("file") || "";
    const tool = u.searchParams.get("tool") || "";
    if (!validSessionFile(file, tool)) return json(res, 400, { error: "bad file" });
    const hs = fileHolders(file, tool);
    // 本服务自己的回合不算「外部占用」：embedded run 是本页面体系在跑它，
    // 接管时走 stopForSession 一起停，不走 kill 外部进程那条路。
    const runs = require("../embed/runs");
    const mine = new Set();
    for (const r of runs.list()) {
      if (r.state === "running" && ((file && r.meta.file === file) || (u.searchParams.get("id") && r.meta.id === u.searchParams.get("id")))) mine.add(r.runId);
    }
    // 🔴 按 pid 再剔一道（2026-12-10 BOSS 实报「新建会话一进去就提示被占用」）：
    // create 模式回合的 meta.file 是空的（新路径要等落盘），meta.id 是预生成
    // uuid，上面按 file/id 的匹配一条都命不中 —— 而刚创建的会话正是被我们
    // 自己的 codex 子进程持着，于是「自己占用自己」。selfPids 把它们摘掉。
    const ownPids = runs.selfPids();
    const external = (hs || []).filter((h) => !ownPids.has(h.pid));
    // daemon：占用者是否含 VSCode 插件宿主（app-server）。前端占用横幅
    // 据此把文案改成「杀了它 VSCode 会重启，但重启后不再锁本会话」，
    // 否则用户会纳闷「接管了怎么又被锁上」。
    return json(res, 200, {
      holders: external,
      unknown: hs === null,
      selfRuns: mine.size,
      daemon: holdersDaemon(tool, external),
    });
  }

  // close：结束占用该会话的外部 agent 进程 + 停掉本页面体系在跑的该会话回合。
  // 破坏性操作，前端必须经用户明确确认才调用。
  if (p === "/api/session/close" && req.method === "POST") {
    const { killHolders } = require("../occupancy");
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const file = String(body.file || "");
    const tool = String(body.tool || "");
    if (!validSessionFile(file, tool)) return json(res, 400, { error: "bad file" });
    const runs = require("../embed/runs");
    const stoppedRuns = runs.stopForSession({ file, id: String(body.id || "") });
    let r = { killed: [] };
    try { r = await killHolders(file, tool); } catch (e) { return json(res, 500, { error: String(e.message || e) }); }
    OPENED_CACHE.items = null;
    return json(res, 200, { ok: !r.error, killed: r.killed || [], stoppedRuns, error: r.error || "" });
  }

  // opened：批量列出「现在还开着」的会话——有活的 agent 进程持有（外部 CLI/插件）
  // 或本页面体系在跑的回合。用于防止未关闭会话堆积。扫描 ~1s，加 15s 缓存，
  // force=1 绕过（面板手动刷新时用）。
  if (p === "/api/session/opened") {
    const { openAgentSessions } = require("../occupancy");
    const runs = require("../embed/runs");
    const force = u.searchParams.get("force") === "1";
    if (!force && OPENED_CACHE.items && Date.now() - OPENED_CACHE.ts < OPENED_CACHE_MS) {
      return json(res, 200, OPENED_CACHE.items);
    }
    const sessions = await getAllSessions(false);
    let r;
    try { r = openAgentSessions(sessions); }
    catch (e) { return json(res, 500, { error: String(e.message || e) }); }
    // 合并本页面在跑的 embedded 回合（它们也是「未关闭」，关闭方式是 stop 而非 kill）
    const selfRunning = runs.list().filter((x) => x.state === "running");
    const items = (r.items || []).map((it) => ({ ...it, self: false }));
    // 按 pid 先标一遍「自己人」：create 模式回合 meta.file 为空，下面按 file
    // 匹配同样命不中，会把自己的子进程当成外部占用列在面板里（2026-12-10）。
    const pidMap = runs.selfPidMap();
    const claimed = new Set();   // 已被 pid 认领的 runId：下面别再补一行空 file 的
    for (const it of items) {
      const pids = it.pids && it.pids.length ? it.pids : (it.pid ? [it.pid] : []);
      for (const pid of pids) {
        const rid = pidMap.get(pid);
        if (rid) { it.self = true; it.runId = rid; claimed.add(rid); break; }
      }
    }
    for (const run of selfRunning) {
      if (claimed.has(run.runId)) continue;   // 已由 pid 认领，不重复列
      const m = run.meta || {};
      const exist = m.file && items.find((x) => x.file === m.file);
      if (exist) { exist.self = true; exist.runId = run.runId; continue; }
      items.push({
        tool: m.tool || "", pid: 0, pids: [], etimes: Math.round((Date.now() - run.startedAt) / 1000),
        how: "self", id: m.id || "", file: m.file || "", title: "", cwd: m.cwd || "", empty: false,
        self: true, runId: run.runId,
      });
    }
    // 补全 self 行标题（embedded run 的 meta 没带 title）
    for (const it of items) {
      if (it.title || !it.file) continue;
      const s = sessions.find((x) => x.file === it.file);
      if (s) { it.title = s.title; it.empty = !!s.empty; if (!it.cwd) it.cwd = s.cwd; }
    }
    const payload = { unsupported: !!r.unsupported, lsofOk: r.lsofOk !== false,
      total: items.length, items };
    OPENED_CACHE.items = payload; OPENED_CACHE.ts = Date.now();
    return json(res, 200, payload);
  }

  // kill-pid：结束面板里指定的某个外部 agent 进程（裸 resume 进程不持会话 fd，
  // /api/session/close 的 lsof 路线杀不到它，故需按 pid 直杀）。破坏性，前端须确认。
  if (p === "/api/session/kill-pid" && req.method === "POST") {
    const { killByPid } = require("../occupancy");
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const tool = String(body.tool || "");
    const r = await killByPid(body.pid, tool);
    OPENED_CACHE.items = null; // 杀完立刻让下次扫描反映真实状态
    return json(res, 200, r);
  }

  return false;
}

// /api/session/opened 的结果缓存（扫描成本高，短 TTL 足够防暴涨统计用）
const OPENED_CACHE_MS = 15000;
const OPENED_CACHE = { items: null, ts: 0 };

module.exports = { handle };
