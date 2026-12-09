/* Worktree 全功能域（借鉴 Orca）：总览页签 + diff 审查抽屉 + 一键回流 + 删除保护 + fan-out 对比。
   数据接口全部在 /api/worktree/*、/api/fanout*（后端见 lib/api/worktree.js → lib/worktree.js）。
   tools.js 的增强面板只留页签骨架，worktree 页签内容由本文件 renderWt() 接管。 */
"use strict";

/* ===================== 总览页签（增强面板 worktree tab） ===================== */
function renderWt() {
  const head = '<div class="gwcard"><h3>🌳 Worktree 隔离任务 <span class="sub">恢复会话 / fan-out 时创建的独立工作副本</span></h3>' +
    '<div class="wt-help">每个 worktree 是会话仓库的独立副本（分支 <code>os/&lt;编号&gt;</code>），agent 在里面改，主工作区零污染。' +
    '跑完点「审查」看逐行 diff，满意点「⇦ 回流」带回主工作区，再「🗑」清理。<b>有未提交改动时删除会被拦下</b>。</div>' +
    '<div class="wt-actions"><button class="primary" onclick="fanOpen()">⚡ Fan-out 并行对比（同需求多 agent 挑最好）</button></div>' +
    '</div>';
  // lifecycle 带 merged/活跃时间，prune-config 带自动清理开关——并行拉，任一失败不拖垮另一路
  Promise.all([
    toolsFetch("/api/worktree/lifecycle").catch(() => ({ worktrees: [] })),
    toolsFetch("/api/worktree/prune-config").catch(() => ({})),
  ]).then(([d, cfg]) => {
    const list = d.worktrees || [];
    wtPruneCfg = cfg.settings || {};
    wtLastPrune = cfg.lastPrune || null;
    tools.wtRows = [];
    const body = list.length
      ? list.map(wtRowHtml).join("")
      : '<div class="tools-empty">还没有 worktree。<br>打开任意会话 → 顶栏「⋯」→「🌳 在新 worktree 恢复」，或点上方 Fan-out。</div>';
    page(head + wtPruneCardHtml(list) + body);
  }).catch((e) => toolsErr("worktree 加载失败：" + e.message));
}

/* 行数据缓存：onclick 里嵌路径字符串会撞 HTML 引号，统一走索引 */
function wtRowHtml(w, i) {
  tools.wtRows = tools.wtRows || []; tools.wtRows[i] = w;
  const idleDays = Math.floor((Date.now() - (w.activeAt || w.mtime || 0)) / 86400000);
  const stateTag = w.merged
    ? '<span class="wt-flag merged" title="分支提交已全部并入主线（git cherry 按 patch-id 比对）">✅ 已并入</span>'
    : w.ahead
      ? '<span class="wt-flag ahead" title="有 ' + w.ahead + ' 个未并入主线的提交">⎇ +' + w.ahead + ' 提交</span>'
      : "";
  const idleTag = idleDays >= 3
    ? '<span class="wt-flag idle" title="最后一次活动是 ' + idleDays + ' 天前">💤 ' + (idleDays >= 30 ? Math.floor(idleDays / 30) + " 个月" : idleDays + " 天") + '未动</span>'
    : "";
  return '<div class="wt-row">' +
    '<span class="wt-branch">⎇ ' + esc(w.branch || w.name) + '</span>' +
    (w.tag ? '<span class="wt-tag">' + esc(w.tag) + '</span>' : '') +
    '<span class="wt-flag ' + (w.dirty ? "dirty" : "clean") + '">' +
      (w.dirty ? "● 有改动" : "○ 干净") +
      (w.changed ? " " + w.changed + "文件" : "") + '</span>' +
    stateTag + idleTag +
    '<span class="wt-path">' + esc(w.path) + '</span>' +
    '<button class="todo-btn" onclick="wtOpenDiff(tools.wtRows[' + i + '].path)" title="审查改动">🔍</button>' +
    '<button class="todo-btn" onclick="wtRemove(tools.wtRows[' + i + '].path,false,false)" title="删除（脏改动会拦截）">🗑</button>' +
    '<button class="todo-btn" onclick="copyText(tools.wtRows[' + i + '].path,\'已复制路径\')" title="复制路径">⧉</button>' +
  '</div>';
}

/* ===================== 清理区（借鉴 T3 的 worktree 清理策略） ===================== */
let wtPruneCfg = {};
let wtLastPrune = null;

function wtPruneCardHtml(list) {
  const mergedN = list.filter((w) => w.merged && !w.changed && !w.dirty).length;
  const idleN = list.filter((w) => (Date.now() - (w.activeAt || w.mtime || 0)) > 14 * 86400000).length;
  const c = wtPruneCfg;
  const lastLine = wtLastPrune && wtLastPrune.deleted
    ? '<div class="wt-lastprune">上次自动清理 ' + fmtTime(wtLastPrune.ts) + ' · 删除 ' + wtLastPrune.deleted.length + ' 个' +
      (wtLastPrune.deleted.some((x) => x.patch) ? '（含补丁存档，见 prune-log.jsonl）' : '') + '</div>'
    : "";
  return '<div class="gwcard wt-prune"><h3>🧹 批量清理 <span class="sub">已并入主线 / 长期未动的副本成堆时一键回收</span></h3>' +
    '<div class="wp-opts">' +
      '<label class="wp-ck"><input type="checkbox" id="wp-merged" ' + (mergedN ? "" : "disabled ") + '>删「已并入主线且干净」<b class="' + (mergedN ? "hot" : "") + '">' + mergedN + '</b></label>' +
      '<label class="wp-ck"><input type="checkbox" id="wp-idle">删不活跃 <input type="number" id="wp-days" class="wp-num" min="1" max="365" value="14"> 天<b class="' + (idleN ? "hot" : "") + '">' + idleN + '</b></label>' +
      '<label class="wp-ck"><input type="checkbox" id="wp-force">有独有改动也强删（删前自动导出补丁存档）</label>' +
    '</div>' +
    '<div class="wp-acts">' +
      '<button onclick="wtPruneRun(true)">🔎 预览要删哪些</button>' +
      '<button class="primary" onclick="wtPruneRun(false)">🧹 执行清理</button>' +
      '<span class="grow"></span>' +
      '<label class="wp-ck"><input type="checkbox" id="wp-auto" ' + (c.enabled ? "checked" : "") + ' onchange="wtPruneSaveCfg()">自动巡检' +
      '<input type="number" id="wp-interval" class="wp-num" min="1" max="168" value="' + (Number(c.intervalHours) || 6) + '" onchange="wtPruneSaveCfg()">h/次</label>' +
    '</div>' +
    '<div id="wp-result"></div>' + lastLine +
    '</div>';
}

function wtPruneRun(dryRun) {
  const body = {
    merged: document.getElementById("wp-merged").checked,
    inactiveDays: document.getElementById("wp-idle").checked
      ? Math.min(365, Math.max(1, Number(document.getElementById("wp-days").value) || 14)) : 0,
    force: document.getElementById("wp-force").checked,
    dryRun: !!dryRun,
  };
  if (!body.merged && !body.inactiveDays) { toast("先勾选至少一条清理策略"); return; }
  toolsFetch("/api/worktree/prune", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => {
    const el = document.getElementById("wp-result");
    if (!r.deleted.length) {
      if (el) el.innerHTML = '<div class="wp-hit none">' + (dryRun ? "预览：没有符合策略的 worktree" : "没有可删的") + '</div>';
      return;
    }
    const rows = r.deleted.map((w) =>
      '<div class="wp-hit">' + esc(w.branch || w.name) +
      (w.risky ? ' <span class="wp-risk">⚠ 有风险改动' + (w.patch ? '，已存档补丁' : '，补丁存档失败') + '</span>' : "") +
      (dryRun ? "" : (w.error ? ' <span class="wp-risk">删除失败：' + esc(w.error) + '</span>' : ' <span class="wp-ok">已删</span>')) +
      '</div>').join("");
    if (el) el.innerHTML = '<div class="wp-sum">' + (dryRun ? "预览：将删除 " : "已删除 ") + r.deleted.length +
      " 个，保留 " + r.kept + " 个</div>" + rows;
    if (!dryRun) loadTab("worktree");
  }).catch((e) => toast("清理失败：" + e.message));
}

function wtPruneSaveCfg() {
  const body = {
    enabled: document.getElementById("wp-auto").checked,
    merged: document.getElementById("wp-merged") ? document.getElementById("wp-merged").checked : true,
    inactiveDays: Math.min(365, Math.max(0, Number(document.getElementById("wp-days").value) || 14)),
    intervalHours: Math.min(168, Math.max(1, Number(document.getElementById("wp-interval").value) || 6)),
  };
  toolsFetch("/api/worktree/prune-config", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(() => toast(body.enabled
    ? "已开启自动清理（每 " + body.intervalHours + " 小时巡检一次；手动勾选的策略即时生效）"
    : "自动巡检已关闭")).catch((e) => toast("保存失败：" + e.message));
}

/* ===================== 在新 worktree 恢复（会话「⋯」菜单入口） ===================== */
function resumeInWorktree() {
  const s = state.active;
  if (!s) { toast("先打开一个会话"); return; }
  if (!s.cwd) { toast("该会话没有工作目录，无法定位 git 仓库"); return; }
  toast("正在创建 worktree…");
  toolsFetch("/api/resume-worktree", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: s.tool, id: s.id, file: s.file, cwd: s.cwd }),
  }).then((r) => {
    toast("已在新 worktree 恢复：" + r.branch + " → " + r.worktree);
    if (tools.open && tools.tab === "worktree") renderWt();
  }).catch((e) => toast("worktree 恢复失败：" + e.message));
}

/* ===================== diff 审查抽屉 ===================== */
const wtd = { path: "", data: null, sel: -1 };

function wtOpenDiff(path) {
  wtd.path = path; wtd.data = null; wtd.sel = -1;
  const m = document.getElementById("wtdrawer");
  m.classList.add("show");
  m.innerHTML = '<div class="wd-head"><b>🔍 审查改动</b><span class="wd-sub">加载中…</span>' +
    '<span class="grow"></span><button onclick="wtCloseDiff()">✕</button></div>' +
    '<div class="wd-body"><div class="tools-loading">正在生成 diff…</div></div>';
  toolsFetch("/api/worktree/diff?path=" + encodeURIComponent(path))
    .then((d) => { wtd.data = d; wtRenderDiff(); })
    .catch((e) => {
      const b = m.querySelector(".wd-body");
      if (b) b.innerHTML = '<div class="tools-empty">⚠ ' + esc(e.message) + "</div>";
      const s = m.querySelector(".wd-sub");
      if (s) s.textContent = "";
    });
}
function wtCloseDiff() {
  const m = document.getElementById("wtdrawer");
  m.classList.remove("show"); m.innerHTML = "";
  wtd.data = null;
}

function wtRenderDiff() {
  const m = document.getElementById("wtdrawer");
  const d = wtd.data;
  if (!d) return;
  const files = d.files;
  if (wtd.sel >= files.length) wtd.sel = -1;
  const list = files.length
    ? files.map((f, i) => {
        const tagc = f.status === "A" ? "wa" : f.status === "D" ? "wd" : f.status === "R" ? "wr" : "wm";
        return '<button class="wdf ' + (i === wtd.sel ? "on" : "") + '" onclick="wtPick(' + i + ')">' +
          '<span class="' + tagc + '">' + f.status + "</span>" +
          '<span class="wdf-n">' + esc(f.file) + "</span>" +
          '<span class="wdf-c">' + (f.add ? "+" + f.add : "") + (f.del ? " -" + f.del : "") +
          (f.skipped || f.truncated ? " ⋯" : "") + "</span></button>";
      }).join("")
    : '<div class="wdf-empty">没有改动</div>';
  const cur = wtd.sel >= 0 ? files[wtd.sel] : null;
  m.innerHTML =
    '<div class="wd-head"><b>🔍 审查改动</b>' +
      '<span class="wd-sub">⎇ ' + esc(d.branch || "?") + " · " + files.length + " 个文件" +
      (d.commits.length ? " · " + d.commits.length + " 个提交" : "") +
      (d.truncated ? " · 有超大文件已截断" : "") + "</span>" +
      '<span class="grow"></span>' +
      '<button class="primary" onclick="wtMergeBack(\'auto\')" ' +
        (files.length ? "" : "disabled ") + 'title="把 worktree 的改动带回主工作区">⇦ 回流主工作区</button>' +
      '<button onclick="wtClean()" title="回流完成后删除这个 worktree">🗑 清理</button>' +
      '<button onclick="wtCloseDiff()">✕</button></div>' +
    '<div class="wd-body">' +
      '<div class="wd-files">' + list + "</div>" +
      '<div class="wd-diff">' + (cur ? wtDiffHtml(cur) :
        '<div class="wd-blank">← 选择左侧文件查看逐行改动</div>') + "</div>" +
    "</div>";
}

function wtPick(i) { wtd.sel = i; wtRenderDiff(); }

// unified diff → 行级着色 HTML。文件级展开，组内 >400 行只显前 400。
function wtDiffHtml(f) {
  const head = '<div class="wdd-head"><span>' + esc(f.file) + "</span>" +
    '<button class="todo-btn" onclick="copyText(' + JSON.stringify(f.diff || "") +
    ",\"已复制该文件 diff\")\">⧉</button></div>";
  if (f.skipped) return head + '<div class="wd-blank">二进制 / 超大文件，内容省略。</div>';
  const lines = (f.diff || "").split("\n");
  let shown = 0, body = "", overflow = 0;
  for (const l of lines) {
    let cls = "";
    if (l.startsWith("@@")) cls = "h";
    else if (l.startsWith("+")) cls = "a";
    else if (l.startsWith("-")) cls = "d";
    else if (l.startsWith("diff ") || l.startsWith("index ") ||
             l.startsWith("new file") || l.startsWith("deleted file")) cls = "meta";
    if (cls === "a" || cls === "d" || cls === "h") {
      if (shown >= 400) { overflow++; continue; }
      shown++;
    }
    body += '<div class="dl ' + cls + '">' + esc(l || " ") + "</div>";
  }
  if (overflow) body += '<div class="wd-blank">…还有 ' + overflow + " 行改动未显示</div>";
  return head + '<div class="wdd">' + body + "</div>";
}

/* ===================== 一键回流 ===================== */
function wtMergeBack(mode, force, patch) {
  const d = wtd.data;
  if (!d) return;
  toolsFetch("/api/worktree/mergeback", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wtPath: wtd.path, mode, force: !!force, patch }),
  }).then((r) => {
    if (r.need === "patch") {
      if (!confirm("主工作区有未提交改动。\n继续将以三方合并(git apply --3way)方式叠加，冲突时整包拒绝。\n\n确认继续？")) return;
      return wtMergeBack("patch", true, r.patch);
    }
    if (r.need === "cherry") {
      if (!confirm(r.error + "\n\n确认改用「仅应用改动(patch)」回流？")) return;
      return wtMergeBack("patch", true, null);
    }
    toast(r.note || ("已回流：" + (r.via === "patch" ? r.applied + " 行改动 → " : r.commits + " 个提交 → ") + r.main));
    wtOpenDiff(wtd.path); // 重查（回流后主工作区变了，worktree 相对新基线可能已干净）
  }).catch((e) => toast("回流失败：" + e.message));
}

/* ===================== 清理（删除保护） ===================== */
function wtClean() { wtRemove(wtd.path, false, true); }

function wtRemove(p, force, fromDrawer) {
  toolsFetch("/api/worktree/remove", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wtPath: p, force: !!force, deleteBranch: true }),
  }).then((r) => {
    toast("已删除 " + (r.branch || "") );
    if (fromDrawer || document.getElementById("wtdrawer").classList.contains("show")) wtCloseDiff();
    if (window.tools && tools.open && tools.tab === "worktree") loadTab("worktree");
  }).catch((e) => {
    let g = (e && e.body && e.body.guarded) ? e.body : null;
    if (!g) { try { g = JSON.parse(e.message); } catch {} }
    if (g && g.guarded) {
      const preview = (g.files || []).slice(0, 8).map((f) => "  " + f).join("\n");
      if (confirm("⚠ " + g.msg + (g.ahead ? "（" + g.ahead + " 个未合并提交）" : "") +
        "\n\n" + preview + ((g.files || []).length > 8 ? "\n  …共 " + g.files.length + " 项" : "") +
        "\n\n先回流再删；或确认放弃这些改动强制删除？")) {
        wtRemove(p, true, fromDrawer);
      }
      return;
    }
    toast("删除失败：" + e.message);
  });
}

/* ===================== fan-out 对比 ===================== */
const fan = { gid: "", timer: 0, sel: "", data: null };

function fanOpen() {
  const s = state.active;
  const m = document.getElementById("fanmodal");
  m.classList.add("show");
  m.innerHTML =
    '<div class="fm-box"><h3>⚡ Fan-out 并行对比</h3>' +
    '<div class="ho-sub">同一需求同时派多个 agent，各占一个隔离 worktree 独立执行，跑完并排 diff 挑最好的回流。</div>' +
    '<label class="fm-lb">工作目录（git 仓库）</label>' +
    '<div class="cwd-line"><input id="fan-cwd" class="fm-in" value="' + escAttr(s && s.cwd || "") + '">' +
    '<button type="button" class="cwd-browse-btn" title="从文件夹选择" onclick="openDirPicker(\'fan-cwd\')">📁</button></div>' +
    '<label class="fm-lb">需求（自动带上当前会话的交接简报，让各家 agent 无缝续接）</label>' +
    '<textarea id="fan-msg" class="fm-ta" rows="5" placeholder="例：修复列表滚动卡顿，保持现有 API 不变"></textarea>' +
    '<label class="fm-lb">目标 agent</label>' +
    '<div class="fm-tools" id="fan-tools">' +
      EMBED_TOOLS.map((t,i) =>
        '<label class="fm-ck"><input type="checkbox" value="' + t + '"' + (i < 2 ? " checked" : "") + '> ' +
        esc(TOOL_LABELS[t] || t) + "</label>").join("") +
    "</div>" +
    '<div class="fm-body" id="fan-body"></div>' +
    '<div class="ho-foot"><button onclick="fanClose()">关闭</button>' +
    '<button class="primary" id="fan-go" onclick="fanStart()">开跑</button></div></div>';
  if (s) fanPrefillBriefing(s);
}

// 拉当前会话的交接简报做需求底稿（没有会话/拉不到就留空占位）
function fanPrefillBriefing(s) {
  if (!s.file) return;
  const url = "/api/handoff?file=" + encodeURIComponent(s.file) +
    "&tool=" + encodeURIComponent(s.tool) +
    "&title=" + encodeURIComponent(s.title || "") +
    "&id=" + encodeURIComponent(s.id || "") +
    "&cwd=" + encodeURIComponent(s.cwd || "");
  toolsFetch(url).then((d) => {
    const ta = document.getElementById("fan-msg");
    if (ta && !ta.value) {
      ta.placeholder = "已生成简报底稿，可继续补充。简报摘要：\n" +
        (d.briefing || "").slice(0, 300).replace(/\n/g, " ") + "…";
      ta.dataset.briefing = d.briefing || "";
    }
  }).catch(() => {});
}

function fanClose() {
  const m = document.getElementById("fanmodal");
  m.classList.remove("show"); m.innerHTML = "";
  if (fan.timer) { clearInterval(fan.timer); fan.timer = 0; }
  fan.gid = ""; fan.data = null;
  if (window.tools && tools.open && tools.tab === "worktree") loadTab("worktree");
}

function fanStart() {
  const cwd = (document.getElementById("fan-cwd").value || "").trim();
  const msg0 = (document.getElementById("fan-msg").value || "").trim();
  const ta = document.getElementById("fan-msg");
  const briefing = ta.dataset.briefing || "";
  const message = briefing && msg0 !== briefing
    ? "上下文交接简报：\n" + briefing + "\n\n本次任务：" + (msg0 || "按简报继续完成任务。")
    : (msg0 || briefing);
  if (!cwd || !message) { toast("工作目录和需求都不能为空"); return; }
  const toolsSel = [...document.querySelectorAll("#fan-tools input:checked")].map((x) => x.value);
  if (toolsSel.length < 2) { toast("至少勾选 2 个 agent 才叫对比"); return; }
  document.getElementById("fan-go").disabled = true;
  toolsFetch("/api/fanout/start", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, message, tools: toolsSel }),
  }).then((r) => {
    fan.gid = r.gid;
    fanPoll();
    fan.timer = setInterval(fanPoll, 3000);
  }).catch((e) => {
    toast("fan-out 启动失败：" + e.message);
    document.getElementById("fan-go").disabled = false;
  });
}

function fanPoll() {
  if (!fan.gid) return;
  toolsFetch("/api/fanout?gid=" + fan.gid).then((d) => {
    fan.data = d;
    fanRender();
    if (d.tasks.every((t) => t.state !== "running")) {
      clearInterval(fan.timer); fan.timer = 0;
      const b = document.getElementById("fan-go");
      if (b) b.disabled = false;
    }
  }).catch(() => {});
}

function fanRender() {
  const el = document.getElementById("fan-body");
  if (!el || !fan.data) return;
  const stIcon = { queued: "⏳", running: "🏃", done: "✅", error: "❌", killed: "⏹" };
  el.innerHTML = '<div class="fan-grid">' + fan.data.tasks.map((t, i) =>
    '<div class="fan-card ' + t.state + '">' +
      '<div class="fan-top"><b>' + esc(TOOL_LABELS[t.tool] || t.tool) + "</b>" +
        '<span>' + stIcon[t.state] + " " + t.state + "</span></div>" +
      '<div class="fan-branch">⎇ ' + esc(t.branch || "-") + "</div>" +
      (t.err ? '<div class="fan-err">' + esc(t.err.slice(0, 200)) + "</div>" : "") +
      (t.preview ? '<div class="fan-prev">' + esc(t.preview) + "</div>" :
        t.state === "running" ? '<div class="fan-prev dim">正在执行…跑完这里会出现摘要</div>' : "") +
      '<div class="fan-foot">' +
        (t.state === "done" || t.state === "error" || t.state === "killed"
          ? '<button class="primary" onclick="fanDiff(' + i + ')">审查 diff</button>'
          : "") +
      "</div></div>").join("") + "</div>";
}

function fanDiff(i) {
  const t = fan.data && fan.data.tasks[i];
  if (!t || !t.worktree) return;
  wtOpenDiff(t.worktree);
}
