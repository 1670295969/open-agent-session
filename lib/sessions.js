// 会话聚合服务：合并各家扫描结果 + 按 mtime 排序 + 短时缓存 + 线程元数据注解
const { SESSION_CACHE_MS } = require("./config");
const { scanClaude } = require("./scanners/claude");
const { scanCodex } = require("./scanners/codex");
const { scanPi } = require("./scanners/pi");
const { scanHermes } = require("./scanners/hermes");
const { scanDsh } = require("./scanners/dsh");
const threadmeta = require("./threadmeta");

const CACHE = { sessions: [], ts: 0 };

/* 归一：去掉子代理转录 + 同一会话的重复文件。
   🔴 为什么必须在聚合层做而不是各家扫描器里各删各的：
   1. 子代理（claude 的 subagents/agent-*.jsonl、codex 的 source.subagent）里的会话 id
      写的都是**父会话 id**，单独列出来就是列表里同名重复条目。它们的产出本来就在
      父会话的 tool_result 里，不需要重复展示。
   2. 同一 (tool,id) 出现多个文件的情况确实存在（codex 老版本 rollouts 会被复制、
      会话被中断重开后留下半截文件）。保留**体积最大**的那个 —— 它最可能是完整转录；
      体积相同则取 mtime 更新的。
   返回顺序保持 mtime 倒序不变。 */
function dedupe(all) {
  const best = new Map();
  for (const s of all) {
    if (s.sub) continue;
    const k = s.tool + "\u0000" + s.id;
    const cur = best.get(k);
    if (!cur) { best.set(k, s); continue; }
    const bigger = s.size > cur.size || (s.size === cur.size && s.mtime > cur.mtime);
    if (bigger) best.set(k, s);
  }
  return Array.from(best.values());
}

// 线程注解必须每次请求都做（不只 refresh 时）：pin/archive 之后 15s 缓存窗口内
// 直接回缓存的话注解不到。decorate 是原地注解 + 稳定重排，且 threadmeta.load
// 有 mtime 缓存，代价可忽略；requeueDue 到期唤醒同理走这里。
function annotate(list) {
  try { threadmeta.requeueDue(); } catch {}
  try { threadmeta.decorate(list); } catch {}
  return list;
}

async function getAllSessions(force = false) {
  if (!force && CACHE.sessions.length && Date.now() - CACHE.ts < SESSION_CACHE_MS) {
    return annotate(CACHE.sessions);
  }
  // stale-while-revalidate：缓存过期但有过旧数据 → 立刻回旧数据，
  // 后台刷新供下次请求用。首屏 /api/sessions 从「等全量扫描 ~0.8s」变成 0ms；
  // 列表最坏只旧 SESSION_CACHE_MS 一个周期，且删除/新建路径都主动 invalidate，
  // 不会出现操作后列表不更新。
  if (!force && CACHE.sessions.length) {
    refreshInBackground();
    return annotate(CACHE.sessions);
  }
  return await refresh();
}

// 并发去重：多个请求同时撞见冷缓存时只扫一遍（force 轮询 + 页面并发很常见）
let refreshing = null;
function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const all = (await Promise.all([
        scanClaude(), scanCodex(), scanPi(), scanHermes(), scanDsh(),
      ])).flat();
      const uniq = dedupe(all);
      uniq.sort((a, b) => b.mtime - a.mtime);
      // 线程元数据（置顶/归档snooze）：原地注解 + 稳定重排，见 lib/threadmeta.js。
      // 先做一轮到期唤醒（惰性巡检，无独立定时器）再注解。
      try { threadmeta.requeueDue(); } catch {}
      try { threadmeta.decorate(uniq); } catch {}
      CACHE.sessions = uniq;
      CACHE.ts = Date.now();
      return uniq;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// 后台刷新：失败只留日志，不能让 unhandled rejection 崩服务；
// 旧数据继续顶着，下次请求再试。
function refreshInBackground() {
  refresh().catch((e) => console.error("[sessions] 后台刷新失败:", e.message || e));
}

// 服务启动预热：进程一起来就把缓存捂热，用户点图标时首查即中（配合 SWR
// 首屏基本 0ms）。失败无所谓 —— 首个真实请求会自己触发扫描。
function warmSessions() {
  refreshInBackground();
}

// 后台保活刷新：空闲时也让缓存持续变新，消除「19h 没打开、点开看到的是
// 上次的数据」这种长空窗 stale。unref 让定时器不阻止进程退出（CLI 等短进程用）。
// 间隔取 60s：扫描是 IO 主导且秒级断流，成本很低；配合 SWR，任意时刻缓存最多旧 60s，
// 且点开瞬间还会再触发一次后台刷新。
const KEEP_WARM_MS = 60000;
let warmTimer = null;
function startKeepWarm() {
  if (warmTimer) return;
  warmSessions();
  warmTimer = setInterval(refreshInBackground, KEEP_WARM_MS);
  if (warmTimer.unref) warmTimer.unref();
}

// 删除文件后立即让缓存失效，避免列表里还残留已删条目
function invalidateSessions() {
  CACHE.sessions = [];
  CACHE.ts = 0;
}

module.exports = { getAllSessions, invalidateSessions, warmSessions, startKeepWarm };
