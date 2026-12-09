/* 共同记忆管理页 —— 全部走 /api/memory/*，与 CLI 共用同一内核 */
"use strict";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// 与后端 estimateTokens 同一套启发式（CJK 1 字 1 token，ASCII 4 字符 1 token）
function tokens(s) {
  let cjk = 0, ascii = 0;
  for (const ch of String(s || "")) {
    const c = ch.codePointAt(0);
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    else ascii++;
  }
  return Math.ceil(cjk + ascii / 4);
}

async function api(path, body) {
  const opt = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  };
  const r = await fetch(path, opt);
  const d = await r.json().catch(() => ({ error: "响应不是 JSON" }));
  if (!r.ok || d.error) throw new Error(d.error || ("HTTP " + r.status));
  return d;
}

function banner(msg, kind) {
  const b = $("banner");
  b.textContent = msg;
  b.className = "banner" + (kind ? " " + kind : "");
}

function renderStats(s) {
  const saved = s.savedVsNaive;
  const cf = s.confidence || { verified: 0, reported: 0, unverified: 0 };
  const snap = s.snapshot || { exists: false, kb: 0 };
  const cells = [
    ["常驻注入", s.residentTokens + " tk", "每会话一次，固定；不随条目增长", "hi"],
    ["按需召回上限", s.recallBudgetTokens + " tk", "命中才花，平时 0", ""],
    ["朴素全量注入", s.naiveTokens + " tk", "把整库塞进 prompt", ""],
    ["常驻层相对全量", (saved >= 0 ? "省 " : "多 ") + Math.abs(saved) + "%", "每增 100 条，朴素方案约 +" + s.naiveGrowthPer100 + " tk/会话", saved >= 0 ? "hi" : ""],
    ["可信度", "已复核 " + cf.verified, "未复核(有证据) " + cf.reported + " · 推测待验 " + cf.unverified, cf.unverified ? "" : "hi"],
    // 全文快照：给五家的字面兜底通道，随库自动重建；不进 prompt，只有调用时才读
    ["全文兜底", snap.exists ? snap.kb + " KB" : "未生成",
      "memory-full.md · grep 子命令 · 随库自动重建", snap.exists ? "" : "bad"],
  ];
  $("stats").innerHTML = cells.map((c) =>
    `<div class="stat ${c[3]}"><div class="k">${esc(c[0])}</div><div class="v">${esc(c[1])}</div><div class="d">${esc(c[2])}</div></div>`).join("");
}

function renderVerify(v) {
  $("hash-tag").textContent = "指纹 " + v.expectedHash.slice(0, 10);
  $("agents").innerHTML = `<table><thead><tr><th>工具</th><th>区块</th><th>指纹</th><th>路径</th></tr></thead><tbody>` +
    v.rows.map((r) => `<tr>
      <td>${esc(r.label)}</td>
      <td class="${r.match ? "ok" : "bad"}">${r.match ? "一致" : (r.hasBlock ? "已改动" : "缺区块")}</td>
      <td class="mono">${esc(r.hash ? r.hash.slice(0, 10) : "—")}</td>
      <td class="mono">${esc(r.file)}</td></tr>`).join("") + "</tbody></table>";
  return v.allMatch && v.identical;
}

function renderEntries(items) {
  $("entry-tag").textContent = items.length + " 条";
  if (!items.length) { $("entries").innerHTML = '<p class="hint">（共享库为空）</p>'; return; }
  // 库已到几百条，全量渲染会拖垮页面；只铺最近 40 条，其余交给检索
  const shown = items.slice().reverse().slice(0, 40);
  $("entries").innerHTML = (items.length > 40
    ? `<p class="hint">共 ${items.length} 条，下面只列最近 40 条；用「按需检索」查其余。</p>` : "") +
    shown.map((e) => `<div class="entry">
    <span class="seq">#${esc(e.seq)}</span>
    <div class="body">
      <div class="k">${esc(e.key || "(无标题)")}</div>
      <div class="t">${esc(e.text.length > 180 ? e.text.slice(0, 180) + "…" : e.text)}</div>
    </div>
    <span class="conf ${esc(e.confidence || "unverified")}" title="已复核=当场用命令/日志/配置验过；未复核=会话里有证据但我没复核；推测=正文带推断措辞，读到先验证">${esc({ verified: "已复核", reported: "未复核", unverified: "推测" }[e.confidence] || "推测")}</span>
    <span class="meta">${esc(e.author)}${(e.tags || []).length ? " · " + esc(e.tags.join(",")) : ""}</span>
    <button class="mini" data-del="${esc(e.id || e.seq)}" title="删除">删除</button>
  </div>`).join("");
  $("entries").querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("删除这条共享记忆？")) return;
    // 老条目没有 id 字段，只能按 seq 删；两个都带上，后端按 id 优先。
    try { await api("/api/memory/del", { ref: b.dataset.del }); await load(); banner("已删除", "ok"); }
    catch (e) { banner("删除失败：" + e.message, "bad"); }
  }));
}

function renderTopics(list) {
  $("topics").innerHTML = (list || []).length
    ? list.map((t) => `<span class="chip">${esc(t)}</span>`).join("")
    : '<span class="hint">（库为空，暂无主题）</span>';
}

function fmtTime(ts) {
  if (!ts) return "尚未运行";
  const d = new Date(ts);
  return d.toLocaleString("zh-CN", { hour12: false });
}

function renderAuto(heal, imp, entriesCount) {
  const h = heal || {}, i = imp || {}, last = h.last || {};
  const before = last.before || {}, after = last.after || {};
  $("auto-state").innerHTML = `
    <div class="auto-row"><span class="auto-k">定时自愈</span>
      <span>${esc(h.schedule || "定时")}（systemd user timer）· 累计运行 ${esc(h.runs || 0)} 次 / 修复 ${esc(h.fixes || 0)} 家次 · 上次 ${esc(fmtTime(h.lastTs))}</span></div>
    <div class="auto-row"><span class="auto-k">上次自愈结果</span>
      <span class="${after.allMatch ? "ok" : "bad"}">${last.fixed && last.fixed.length
        ? "修复 " + esc(last.fixed.join("、")) + "，校验后一致" : (before.allMatch === false ? "未修复（需排查）" : "五家已一致，无需写入")}</span></div>
    <div class="auto-row"><span class="auto-k">历史分析导入</span>
      <span>累计 ${esc(i.runs || 0)} 次 · 上次 ${esc(fmtTime(i.lastRun))} · 已跟踪来源 ${esc(i.sourceCount || 0)} 个 · 库内 ${esc(entriesCount)} 条</span></div>
    <div class="auto-row"><span class="auto-k">上次导入</span>
      <span>新增 ${esc((i.lastResult || {}).added || 0)} 条 · 已存在 ${esc((i.lastResult || {}).already || 0)} 条 · 重算标签 ${esc((i.lastResult || {}).retagged || 0)} 条</span></div>`;
}

function renderFreeze(st, v, heal) {
  const card = $("freeze-card");
  const f = st || {}, c = f.check || {}, pending = (v && v.pending) || [];
  card.className = "card freeze" + (f.frozen ? "" : " off");
  const rows = [
    ["五家文件", c.hasBaseline
      ? `<span class="${c.unchanged ? "ok" : "bad"}">${c.unchanged ? "与冻结基线逐字节一致 ✓" : "已发生改动 ✗ " + esc((c.diffs || []).join("、"))}</span>`
      : "（未拍基线）"],
    ["待同步", `${pending.length} 家${pending.length ? "（" + esc(pending.join("、")) + "）" : ""} · 期望指纹 <span class="mono">${esc((v.expectedHash || "").slice(0, 10))}</span>`],
  ];
  if (f.frozen) {
    rows.unshift(["冻结起始", `${esc(fmtTime(f.since))}${f.reason ? " · " + esc(f.reason) : ""}`]);
    rows.push(["定时自愈", `冻结期已跳过 ${esc((heal || {}).frozenRuns || 0)} 次修复（只校验、不写入）`]);
    rows.push(["放行命令", "<code>opensession-memory freeze off &amp;&amp; opensession-memory sync</code>"]);
  }
  $("freeze-state").innerHTML = `
    <div class="fh"><span class="badge">${f.frozen ? "❄ 同步已冻结" : "✓ 同步通道正常"}</span>
      <span>${f.frozen ? "库 / 页面 / 定时任务照常更新，但一个字节都不写进五家的全局指令文件" : "改动会按既有规则同步到五家"}</span></div>
    <div class="frows">${rows.map((r) => `<div class="frow"><span class="fk">${esc(r[0])}</span><span>${r[1]}</span></div>`).join("")}</div>`;
  // 冻结期禁止任何可能写五家文件的按钮，避免误点
  for (const id of ["btn-sync", "btn-heal", "btn-strip"]) $(id).disabled = !!f.frozen;
  $("btn-core").textContent = f.frozen ? "保存（冻结中，不写五家）" : "保存并同步五家";
}

function coreCount() {
  const t = $("core").value;
  $("core-count").textContent = t.length + " 字符 / 约 " + tokens(t) + " tk（上限 600 字符）";
}

async function load() {
  try {
    const d = await api("/api/memory/state");
    $("core").value = d.core || "";
    coreCount();
    renderStats(d.stats);
    const ok = renderVerify(d.verify);
    renderEntries(d.entries);
    renderTopics(d.topics);
    renderAuto(d.heal, d.importState, d.entries.length);
    renderFreeze(d.freeze, d.verify, d.heal);
    $("block").textContent = d.block;
    if (d.freeze && d.freeze.frozen) {
      banner(`同步已冻结：库内 ${d.entries.length} 条分析结论照常维护，五家保持原有区块（待同步 ${(d.verify.pending || []).length} 家）。审阅通过后再解冻放行。`, "");
    } else {
      banner(ok
        ? "五家已加载同一份共同记忆（区块字节级一致）。库内 " + d.entries.length + " 条分析结论按需检索。"
        : "有工具未同步或区块被外部改动，点「立即同步」或「立即自愈五家」修复。", ok ? "ok" : "bad");
    }
  } catch (e) { banner("读取失败：" + e.message + "（服务是否已重启？）", "bad"); }
}

$("core").addEventListener("input", coreCount);
$("btn-refresh").addEventListener("click", load);

$("btn-core").addEventListener("click", async () => {
  const b = $("btn-core"); b.disabled = true;
  try {
    const d = await api("/api/memory/core", { text: $("core").value });
    $("core-note").textContent = d.sync.frozen
      ? "已保存；同步已冻结，五家文件未改动"
      : d.sync.synced ? "已保存并同步 " + d.sync.synced + " 家"
        : "内容未变，五家已一致（幂等，无需重写）";
    await load();
    if (d.sync.frozen) banner("常驻核心记忆已更新；同步已冻结，五家仍保持原有区块。", "");
    else banner("常驻核心记忆已更新，五家区块保持一致。", "ok");
  } catch (e) { banner("保存失败：" + e.message, "bad"); }
  finally { b.disabled = false; }
});

$("btn-sync").addEventListener("click", async () => {
  try {
    const d = await api("/api/memory/sync", {});
    await load(); banner(d.frozen ? "同步已冻结：未写入五家文件，待同步 " + (d.pending || []).length + " 家。" : "同步完成，本次写入 " + d.synced + " 家。", "ok");
  } catch (e) { banner("同步失败：" + e.message, "bad"); }
});

$("btn-verify").addEventListener("click", async () => {
  try {
    const v = await api("/api/memory/verify");
    renderVerify(v);
    if (v.allMatch && v.identical) banner("校验通过：五家完全一致。", "ok");
    // 冻结期库在改、五家刻意保持原状，指纹不一致是预期状态，不是故障。
    else if (v.frozen) banner("冻结期：五家保持原有区块，与最新指纹不一致属预期；审阅放行同步后即一致。", "");
    else banner("校验未通过：见下表。", "bad");
  } catch (e) { banner("校验失败：" + e.message, "bad"); }
});

$("btn-strip").addEventListener("click", async () => {
  if (!confirm("从五家全局指令文件移除共同记忆区块？原文件已有备份，可用 CLI 的 sync 恢复。")) return;
  try {
    const d = await api("/api/memory/strip", {});
    await load();
    banner((d.rows || []).some((r) => r.frozen) ? "同步已冻结：未移除，五家文件未改动。" : "已移除共同记忆区块（其余内容未动）。", "bad");
  }
  catch (e) { banner("移除失败：" + e.message, "bad"); }
});

$("btn-search").addEventListener("click", async () => {
  const q = $("q").value.trim();
  if (!q) { $("search-out").textContent = "请输入关键词"; return; }
  try {
    const listMode = $("list-mode").checked;
    const d = await api("/api/memory/search?q=" + encodeURIComponent(q) + (listMode ? "&mode=list" : ""));
    $("search-out").textContent = d.text || "未命中（共 " + d.total + " 条）。";
    $("search-note").textContent = "命中 " + d.matched + " 条 / " + (listMode ? "标题清单" : "正文") + "列出 " + d.items.length + " 条 / 约 " + d.tokens + " tk" + (d.truncated ? "（预算截断）" : "");
  } catch (e) { banner("检索失败：" + e.message, "bad"); }
});
$("q").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btn-search").click(); });

$("btn-import").addEventListener("click", async () => {
  const b = $("btn-import"); b.disabled = true;
  $("auto-note").textContent = "正在扫描历史日志与会话，约几秒…";
  try {
    const d = await api("/api/memory/import-history", {});
    $("auto-note").textContent = `新增 ${d.added} 条 / 已存在 ${d.already} 条 / 清理 ${d.pruned} 条 / 重算标签 ${d.retagged} 条`;
    await load();
    banner("历史分析结论导入完成，库内已更新" + (d.verify && d.verify.frozen ? "；同步已冻结，五家文件未改动。" : "，五家常驻主题索引已同步。"), "ok");
  } catch (e) { $("auto-note").textContent = ""; banner("导入失败：" + e.message, "bad"); }
  finally { b.disabled = false; }
});

$("btn-heal").addEventListener("click", async () => {
  try {
    const d = await api("/api/memory/heal", {});
    await load();
    banner(d.frozen ? "同步已冻结：本次只校验、未写入五家文件。" : d.fixed.length ? "已自愈修复：" + d.fixed.join("、") : "五家已一致，无需写入。", "ok");
  } catch (e) { banner("自愈失败：" + e.message, "bad"); }
});

$("btn-put").addEventListener("click", async () => {
  const text = $("new-text").value.trim();
  if (!text) { banner("内容不能为空", "bad"); return; }
  try {
    const d = await api("/api/memory/put", {
      key: $("new-key").value.trim(), text,
      author: $("new-author").value.trim() || "user",
    });
    $("new-key").value = ""; $("new-text").value = "";
    await load();
    const w = d.warnings || [];
    if (d.dup) banner("内容已存在，未重复写入。", "ok");
    else if (w.length) banner(`已入库 #${d.item.seq}，但形态不全：${w[0]}${w.length > 1 ? `（共 ${w.length} 项）` : ""} · 按「症状｜原因｜解法」写，以后才能按报错搜到`, "warn");
    else banner("已入库 #" + d.item.seq + "，五家按需检索同一份库。", "ok");
  } catch (e) { banner("入库失败：" + e.message, "bad"); }
});

load();
