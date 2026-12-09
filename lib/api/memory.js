// /api/memory/* —— 共同记忆 HTTP 接口（网页管理用；CLI 走同一内核，可离线）
const M = require("../memory");
const { json, readJsonBody } = require("./helpers");

async function handle(req, res, u) {
  const p = u.pathname;
  if (!p.startsWith("/api/memory/")) return false;
  const isPost = req.method === "POST";

  if (p === "/api/memory/state" && req.method === "GET") {
    const d = M.load();
    return json(res, 200, {
      core: M.getCore(), entries: M.list(), stats: M.stats(), verify: M.verify(),
      block: M.blockText(d), topics: M.topics(d),
      heal: M.healState(), importState: M.importState(), freeze: M.freezeStatus(),
    });
  }

  if (p === "/api/memory/topics" && req.method === "GET") {
    const d = M.load();
    return json(res, 200, { topics: M.topics(d), total: M.list(d).length,
      recent: M.list(d).slice(-10).reverse().map((e) => ({ seq: e.seq, key: e.key })) });
  }

  if (p === "/api/memory/heal-state" && req.method === "GET") {
    return json(res, 200, M.healState());
  }

  if (p === "/api/memory/import-state" && req.method === "GET") {
    return json(res, 200, M.importState());
  }

  if (p === "/api/memory/freeze-state" && req.method === "GET") {
    return json(res, 200, M.freezeStatus());
  }

  // 只切换开关，**绝不自动同步**：解冻后仍需显式调 /api/memory/sync（或 CLI sync）。
  if (p === "/api/memory/freeze" && isPost) {
    let body = {};
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    if (typeof body.frozen !== "boolean") return json(res, 400, { error: "需要 frozen: true|false" });
    const st = M.setFrozen(body.frozen, body.reason || "");
    return json(res, 200, { ok: true, ...st, verify: M.verify() });
  }

  if (p === "/api/memory/block" && req.method === "GET") {
    return json(res, 200, { block: M.blockText(M.load()) });
  }

  if (p === "/api/memory/stats" && req.method === "GET") {
    return json(res, 200, M.stats());
  }

  if (p === "/api/memory/verify" && req.method === "GET") {
    return json(res, 200, M.verify());
  }

  if (p === "/api/memory/search" && req.method === "GET") {
    const q = u.searchParams.get("q") || "";
    const budget = Number(u.searchParams.get("budget")) || undefined;
    const limit = Number(u.searchParams.get("limit")) || undefined;
    if (u.searchParams.get("mode") === "list") {
      return json(res, 200, M.searchList(q, { budget, limit }));
    }
    return json(res, 200, M.search(q, { budget, limit }));
  }

  if (p === "/api/memory/since" && req.method === "GET") {
    const agent = u.searchParams.get("agent") || "unknown";
    return json(res, 200, M.since(agent, {
      budget: Number(u.searchParams.get("budget")) || undefined,
      advance: u.searchParams.get("advance") !== "0",
    }));
  }

  if (p === "/api/memory/core" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try { M.setCore(body.text || ""); }
    catch (e) { return json(res, 400, { error: e.message }); }
    // 改 core 立即重同步，保证五家永远看到同一份（冻结时只算不写）
    const r = M.sync();
    return json(res, 200, { ok: true, core: M.getCore(),
      sync: { synced: r.synced, expectedHash: r.expectedHash, frozen: r.frozen, pending: r.pending },
      verify: M.verify() });
  }

  if (p === "/api/memory/put" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    const { item, dup, warnings } = M.put({ key: body.key, text: body.text, author: body.author, tags: body.tags,
      confidence: body.confidence });
    if (!item) return json(res, 400, { error: "text 不能为空" });
    // warnings 必须回给页面：CLI 会打印形态建议，但页面新增这条路以前把它丢了（2026-12-09 补）。
    return json(res, 200, { ok: true, item, dup, warnings: warnings || [], entries: M.list().length });
  }

  if (p === "/api/memory/confidence" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    try {
      const e = M.setConfidence(body.seq ?? body.id, body.confidence);
      if (!e) return json(res, 404, { error: "未找到条目" });
      return json(res, 200, { ok: true, seq: e.seq, confidence: e.confidence, counts: M.confCounts() });
    } catch (err) { return json(res, 400, { error: err.message }); }
  }

  if (p === "/api/memory/del" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    // ref 兼容 id / seq；老数据没有 id 字段（2026-12-09 误删 89 条事故的修复）
    const ref = body.ref != null ? body.ref : (body.id != null ? body.id : body.seq);
    return json(res, 200, { ok: M.del(ref) });
  }

  if (p === "/api/memory/sync" && isPost) {
    let body = {};
    try { body = await readJsonBody(req); } catch {}
    const r = M.sync({ dryRun: !!body.dry, only: body.only });
    return json(res, 200, { ok: true, ...r, verify: M.verify() });
  }

  if (p === "/api/memory/heal" && isPost) {
    let body = {};
    try { body = await readJsonBody(req); } catch {}
    return json(res, 200, M.heal({ dryRun: !!body.dry }));
  }

  if (p === "/api/memory/import-history" && isPost) {
    let body = {};
    try { body = await readJsonBody(req); } catch {}
    const r = await M.importHistory({ dryRun: !!body.dry, full: !!body.full, limit: Number(body.limit) || 0 });
    return json(res, 200, { ok: true, ...r, verify: M.verify() });
  }

  if (p === "/api/memory/strip" && isPost) {
    return json(res, 200, { ok: true, rows: M.strip(), verify: M.verify() });
  }

  if (p === "/api/memory/reset-watermark" && isPost) {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: "bad json" }); }
    return json(res, 200, { ok: true, agent: body.agent, ...M.resetWatermark(body.agent) });
  }

  return json(res, 404, { error: "unknown memory endpoint" });
}

module.exports = { handle };
