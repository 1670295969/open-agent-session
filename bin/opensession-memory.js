#!/usr/bin/env node
// opensession-memory —— 五家 agent 共用的共同记忆 CLI
//
// 独立运行、不需要 OpenSession 服务在跑、不依赖 magpie。
// 供各 CLI 在会话中按需检索/写入；常驻 core 已同步进各自全局指令文件，
// 所以平时**不需要调用本命令**，只有要查细节时才用（这就是省 token 的关键）。
//
// 用法见 --help。
const path = require("path");
const M = require(path.join(__dirname, "..", "lib", "memory"));

// agent 经常用 `opensession-memory search ... | head -3` 截断输出，管道被提前
// 关闭时 Node 的 stdout.write 会抛未处理 EPIPE 并把进程打崩（2026-12-09 实测）。
// 这不是错误，安静退出即可。
process.stdout.on("error", (e) => { if (e && e.code === "EPIPE") process.exit(0); else throw e; });
process.stderr.on("error", () => {});

const HELP = `opensession-memory — OpenSession 共同记忆（五家同源，按需检索）

  show                              输出常驻区块正文（区块已自动加载，一般不用）
  core [--show | "文本"]             查看 / 设置常驻核心记忆（设置后自动同步五家）
  put "标题：内容" [--author 工具名] [--tags a,b]
                                    记一条结论进共享库（不进常驻 prompt）
  put --key 标题 "症状：…｜原因：…｜解法：…" [--author 工具名]
                                    推荐形态；只有按「症状｜原因｜解法」写，以后才能按报错搜到
  search "关键词" [--budget 600] [--limit 3] [--list] [--json]
  grep "词1 词2" [--list] [--budget N] [--limit N] [--json]
                                    字面兜底：任一命中即列出（不打分排序），用于确认库里有没有
                                    按关键词召回；--list 只给命中标题，最省 token
  since --agent <工具名> [--budget 600] [--no-advance] [--json]
                                    只取没读过的新增条目，默认自动推进水位
  topics [--json]                   一行看清库里都分析过哪些主题（省 token）
  list [--json]                     列出全部条目（仅管理用，别喂给模型）
  del <id|seq>                      删除条目（老条目没有 id，用 seq）
  sync [--verify | --dry]           同步 / 校验 / 预演五家指令文件
  heal [--dry] [--json]             校验并修复五家一致性（定时任务用）
  import-history [--dry] [--full] [--limit N] [--json]
                                    把历史对话里的分析结论增量导入共享库
  strip                             从五家指令文件移除本工具区块（回滚）
  freeze [on|off|status] [--reason 文本]
                                    冻结/解冻五家同步；冻结期库照常更新，但一个字节都不写五家
  stats [--json]                    token 占用与省量统计
  fullmd [--json]                   重建全库正文快照（五家用 grep 兜底，固定路径）
  conf [<seq|id> <verified|reported|unverified>] [--json]
                                    查看/标注条目可信度（不标的条目视为未复核）
  restore <seq[,seq...]|all>        从归档恢复条目（同时解除防复活指纹）
  reset-watermark <工具名>          重置某家的增量水位
  align-watermarks                  五家水位对齐到当前 seq（大批量导入后用）

库里存的是各家对话分析出的「问题结论 / 踩坑经验」，不是规则条文；
分析出结论后请 put 入库，别只留在当前对话里。
工具名：codex / claude / pi / dsh / hermes
`;

function argv() {
  const a = process.argv.slice(2);
  const cmd = a[0] || "stats";
  const pos = [], opt = {};
  for (let i = 1; i < a.length; i++) {
    const s = a[i];
    if (s.startsWith("--")) {
      const key = s.slice(2);
      const eq = key.indexOf("=");
      if (eq > 0) opt[key.slice(0, eq)] = key.slice(eq + 1);
      else if (a[i + 1] && !a[i + 1].startsWith("--")) opt[key] = a[++i];
      else opt[key] = true;
    } else pos.push(s);
  }
  return { cmd, pos, opt };
}

const isJson = (o) => !!(o.json || o.j);
const out = (s) => process.stdout.write(String(s) + "\n");
const die = (s) => { process.stderr.write(String(s) + "\n"); process.exit(1); };

function printSync(r) {
  out(`区块指纹: ${r.expectedHash}`);
  for (const t of r.targets) {
    out(`  ${t.tool.padEnd(7)} ${t.written ? "已写入" : t.pending ? "待同步(冻结)" : t.changed ? "待写入" : "已一致"}  ${t.file}`);
  }
  out(`本次写入 ${r.synced} 家 / 共 ${r.targets.length} 家`);
  if (r.frozen) out(`同步已冻结：以下 ${r.pending.length} 家待同步（${r.pending.join(", ") || "无"}），五家文件未改动。解冻：opensession-memory freeze off`);
}

function printFreeze(st) {
  out(`同步冻结: ${st.frozen ? "已冻结 ❄" : "未冻结"}`);
  if (st.frozen) {
    out(`  起始: ${new Date(st.since).toLocaleString("zh-CN", { hour12: false })}`);
    if (st.reason) out(`  原因: ${st.reason}`);
  }
  const c = st.check || {};
  out(`  五家文件基线: ${c.hasBaseline ? (c.unchanged ? "与冻结时逐字节一致 ✓" : "已发生改动 ✗ " + (c.diffs || []).join(",")) : "（未拍基线）"}`);
  const v = M.verify();
  out(`  当前待同步: ${v.pending.length ? v.pending.join(", ") : "无"}（期望指纹 ${v.expectedHash.slice(0, 10)}）`);
  if (st.frozen) out(`  放行命令: opensession-memory freeze off && opensession-memory sync`);
}

function printVerify(v) {
  out(`期望指纹: ${v.expectedHash}`);
  for (const r of v.rows) {
    // 冻结期 canonical 会变、五家保持旧区块，这是刻意状态，别显示成 ERR 误导排查
    const label = r.match ? "一致 OK"
      : v.frozen ? (r.hasBlock ? "待同步(冻结)" : "缺区块(冻结)")
        : (r.hasBlock ? "已改动 ERR" : "缺区块 ERR");
    out(`  ${r.tool.padEnd(7)} ${label}  ${r.file}`);
  }
  out(`五家完全一致: ${v.allMatch && v.identical ? "是" : "否"}${v.frozen ? "（同步已冻结，差异为预期；放行后 sync 即可）" : ""}`);
}

async function main() {
  const { cmd, pos, opt } = argv();
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return out(HELP);

  if (cmd === "show") return out(M.blockText(M.load()));

  if (cmd === "core") {
    if (opt.show || !pos.length) return out(M.getCore());
    try { M.setCore(pos.join(" ")); } catch (e) { return die(e.message); }
    const r = M.sync();
    out(`core 已更新（${M.getCore().length} 字符），同步结果：`);
    return printSync(r);
  }

  if (cmd === "put") {
    const raw = pos.join(" ").trim();
    if (!raw) return die('用法: put "标题：内容" 或 put --key 标题 "症状：…｜原因：…｜解法：…" [--author 工具名]');
    // 「症状｜原因｜解法」形态的正文以段名开头，不能把「症状」当成标题；
    // 显式 --key 优先，其次才从「标题：内容」里切。
    const SEG = /^(症状|现象|报错|错误|原因|根因|解法|做法|解决|结论|背景|影响|证据|方案)$/;
    let key = opt.key ? String(opt.key).trim() : "";
    let text = raw;
    if (!key) {
      const m = raw.match(/^([^\n：:]{1,40})[：:]\s*([\s\S]+)$/);
      if (m && !SEG.test(m[1].trim())) { key = m[1].trim(); text = m[2].trim(); }
    }
    const { item, dup, warnings } = M.put({ key, text, author: opt.author, tags: opt.tags,
      confidence: opt.confidence });
    if (!item) return die("内容不能为空");
    if (isJson(opt)) return out(JSON.stringify({ item, dup, warnings }, null, 2));
    out(dup ? `已存在，未重复写入：#${item.seq} ${item.key || "(无标题)"}`
      : `已入库：#${item.seq} ${item.key || "(无标题)"}  [${item.author}]\n五家按需检索同一份库；常驻区块无需改动。`);
    // 形态提示：存量不追改，但新条目最好能按「症状」被搜到（BOSS 2026-12-09）
    if (!dup && warnings && warnings.length) {
      out("");
      out("入库形态建议（按「症状｜原因｜解法」写，以后才能按报错搜到）：");
      for (const w of warnings) out("  · " + w);
    }
    return;
  }

  if (cmd === "search") {
    if (opt.list) {
      const l = M.searchList(pos.join(" "), { budget: Number(opt.budget) || undefined, limit: Number(opt.limit) || undefined });
      if (isJson(opt)) return out(JSON.stringify(l, null, 2));
      if (!l.text) return out(`未命中（共 ${l.total} 条）。`);
      out(`命中 ${l.matched} 条，标题清单列出 ${l.items.length} 条，约 ${l.tokens} tokens：`);
      out(l.text);
      if (l.truncated) out("（还有更多命中；换更窄的关键词或调大 --budget / --limit）");
      return;
    }
    const r = M.search(pos.join(" "), { budget: Number(opt.budget) || undefined, limit: Number(opt.limit) || undefined });
    if (isJson(opt)) return out(JSON.stringify(r, null, 2));
    if (!r.text) return out(`未命中（共 ${r.total} 条）。`);
    out(`命中 ${r.matched} 条，按预算返回 ${r.items.length} 条，约 ${r.tokens} tokens：`);
    out(r.text);
    if (r.truncated) out("（已按 token 预算截断，剩余结果请缩小关键词或调大 --budget）");
    return;
  }

  if (cmd === "grep") {
    const q = pos.join(" ").trim();
    if (!q) return die("需要关键词（多个词用空格分隔，任一命中即返回）");
    const r = M.grepAll(q, {
      budget: Number(opt.budget) || undefined,
      limit: Number(opt.limit) || undefined,
      list: !!opt.list,
    });
    if (isJson(opt)) return out(JSON.stringify(r, null, 2));
    if (!r.text) return out(`未命中（共 ${r.total} 条）。换更短或更通用的词，或看 opensession-memory topics。`);
    out(`字面命中 ${r.matched} 条（词：${r.terms.join(" | ")}），返回 ${r.items.length} 条，约 ${r.tokens} tokens：`);
    out(r.text);
    if (r.truncated) out("（还有命中未列出；加词缩小范围，或调大 --budget / --limit）");
    out(`全文快照：${require("../lib/memory/snapshot").FILE}（需要逐字核对原文时直接 grep 这个文件）`);
    return;
  }

  if (cmd === "since") {
    const agent = opt.agent || pos[0];
    if (!agent) return die("需要 --agent <工具名>");
    const r = M.since(agent, {
      budget: Number(opt.budget) || undefined,
      advance: !opt["no-advance"],
    });
    if (isJson(opt)) return out(JSON.stringify(r, null, 2));
    if (!r.text) return out(`[${agent}] 没有新增记忆（水位 #${r.seenSeq}，共 ${M.list().length} 条）。`);
    out(`[${agent}] 新增 ${r.pending} 条，本次给 ${r.items.length} 条（约 ${r.tokens} tokens），水位 → #${r.seenSeq}：`);
    out(r.text);
    if (r.remaining) out(`（还有 ${r.remaining} 条，下次 since 继续给）`);
    return;
  }

  if (cmd === "list") {
    const items = M.list();
    if (isJson(opt)) return out(JSON.stringify(items, null, 2));
    if (!items.length) return out("（共享库为空）");
    for (const e of items) out(`#${String(e.seq).padStart(3)} [${e.id}] ${e.key || "(无标题)"} · ${e.author} · ${e.text.slice(0, 70)}`);
    return out(`共 ${items.length} 条`);
  }

  if (cmd === "del") {
    if (!pos[0]) return die("需要条目 id 或 seq");
    return out(M.del(pos[0]) ? "已删除" : "未找到该条目");
  }

  if (cmd === "sync") {
    if (opt.verify) return printVerify(M.verify());
    const r = M.sync({ dryRun: !!opt.dry, only: opt.only });
    return printSync(r);
  }

  if (cmd === "topics") {
    const d = M.load();
    const t = M.topics(d);
    const items = M.list(d);
    const recent = items.slice(-10).reverse().map((e) => "#" + e.seq + " " + (e.key || "(无标题)"));
    if (isJson(opt)) return out(JSON.stringify({ topics: t, total: items.length, recent }, null, 2));
    out("主题（" + t.length + "）：" + (t.join(" / ") || "（库为空）"));
    out("共 " + items.length + " 条分析结论；最近入库：");
    for (const r of recent) out("  " + r);
    return;
  }

  if (cmd === "heal") {
    const r = M.heal({ dryRun: !!opt.dry });
    if (isJson(opt)) return out(JSON.stringify(r, null, 2));
    if (r.frozen) {
      out(`同步已冻结：本次只校验、未写入五家文件；待同步 ${r.pending.length} 家（${r.pending.join(", ") || "无"}）。`);
      return;
    }
    out(`校验前一致: ${r.before.allMatch ? "是" : "否"} | 期望指纹 ${r.expectedHash}`);
    out(r.fixed.length ? `已修复: ${r.fixed.join(", ")}（写入 ${r.synced} 家）` : "五家已一致，无需写入");
    if (r.after) out(`校验后一致: ${r.after.allMatch && r.after.identical ? "是" : "否"}`);
    return;
  }

  if (cmd === "import-history") {
    const r = await M.importHistory({
      dryRun: !!opt.dry, full: !!opt.full, limit: Number(opt.limit) || 0,
    });
    if (isJson(opt)) return out(JSON.stringify(r, null, 2));
    out(`${r.dryRun ? "[预演] " : ""}日志扫描 ${r.scannedLogs} 份 / 会话扫描 ${r.scannedSessions} 条 / 候选 ${r.candidates} 条`);
    out(`新增 ${r.added} 条 · 已存在 ${r.already} 条 · 清理误入 ${r.pruned} 条 · 重算标签 ${r.retagged} 条 · 清洗标题 ${r.renamed || 0} 条 · 库内共 ${r.entries} 条`);
    if (r.lintWarn) out(`形态提示：新增里 ${r.lintWarn} 条不是「症状｜原因｜解法」三段式（导入的是历史会话/日志原文，按既定口径不追改；今后自动沉淀走同样口径）`);
    if (r.pending) out(`未过门槛 ${r.pending} 条 → 写入 ${r.pendingFile}（没有可复核结果，不入库；需要时人工挑出来按三段式再 put）`);
    if (!r.dryRun) out(M.freezeMod.isFrozen()
      ? "同步已冻结：库已更新，五家全局指令文件未改动。"
      : "已自动重同步五家（常驻主题索引已更新）");
    return;
  }

  if (cmd === "freeze") {
    const a = String(pos[0] || "status").toLowerCase();
    if (a === "on" || a === "true" || a === "1") {
      const st = M.setFrozen(true, String(opt.reason || pos.slice(1).join(" ") || ""));
      if (isJson(opt)) return out(JSON.stringify(st, null, 2));
      out("已冻结五家同步：库/页面/定时任务照常运行，但不会写入五家的全局指令文件。");
      return printFreeze(st);
    }
    if (a === "off" || a === "false" || a === "0") {
      const st = M.setFrozen(false, String(opt.reason || ""));
      if (isJson(opt)) return out(JSON.stringify(st, null, 2));
      out("已解冻。**尚未同步**；确认内容后执行：opensession-memory sync");
      return printFreeze(st);
    }
    const st = M.freezeStatus();
    if (isJson(opt)) return out(JSON.stringify(st, null, 2));
    return printFreeze(st);
  }

  if (cmd === "strip") {
    for (const r of M.strip()) out(`  ${r.tool.padEnd(7)} ${r.removed ? "已移除" : "无区块"}`);
    return;
  }

  if (cmd === "stats") {
    const s = M.stats();
    if (isJson(opt)) return out(JSON.stringify(s, null, 2));
    out(`共享库: ${s.file}`);
    out(`条目 ${s.entries} 条 · 最新 seq #${s.seq} · core ${s.coreChars} 字符`);
    out(`常驻注入   ≈ ${s.residentTokens} tokens（五家各一次，固定、不随条目增长）`);
    out(`按需召回   ≤ ${s.recallBudgetTokens} tokens（命中才花，平时 0）`);
    out(`含一次检索 ≈ ${s.withRecallTokens} tokens（上限）`);
    out(`朴素全量   ≈ ${s.naiveTokens} tokens（把整库塞进 prompt）`);
    out(`常驻层相对全量: ${s.savedVsNaive >= 0 ? "省 " : "多 "}${Math.abs(s.savedVsNaive)}%`);
    out(`朴素方案每增 100 条 ≈ +${s.naiveGrowthPer100} tokens/会话；本方案 +0`);
    return;
  }

  if (cmd === "fullmd") {
    const snap = require("../lib/memory/snapshot");
    const r = snap.write(M.load(), { force: !!opt.force });
    const s = snap.status();
    if (isJson(opt)) return out(JSON.stringify({ ...r, file: s }, null, 2));
    out(`全文快照: ${r.path}`);
    out(`条目 ${r.items} 条 · ${Math.round(r.bytes / 1024)} KB(${r.chars} 字符) · ${r.written ? "已重建" : "内容未变，跳过写盘"}`);
    out(`五家用法: grep -n -B3 -A10 "关键词" ${r.path}`);
    return;
  }

  if (cmd === "conf") {
    if (!pos[0]) {
      const c = M.confCounts();
      if (isJson(opt)) return out(JSON.stringify(c, null, 2));
      return out(`可信度：已复核 ${c.verified} · 未复核(有证据) ${c.reported} · 推测待验 ${c.unverified}`);
    }
    if (!pos[1]) return die("用法: conf <seq|id> <verified|reported|unverified>");
    const e = M.setConfidence(pos[0], pos[1]);
    if (!e) return die(`未找到条目: ${pos[0]}`);
    if (isJson(opt)) return out(JSON.stringify({ seq: e.seq, confidence: e.confidence }, null, 2));
    return out(`#${e.seq} 可信度 → ${e.confidence}`);
  }

  if (cmd === "restore") {
    if (!pos[0]) return die("用法: restore <seq[,seq...]|all>");
    const refs = pos[0] === "all" ? "all" : pos.join(",").split(",").map(Number).filter(Boolean);
    const items = M.restoreArchived(refs);
    if (!items.length) return out("没有可恢复的归档条目");
    const d = M.load();
    let n = 0;
    for (const it of items) {
      if (d.entries.some((e) => e.seq === it.seq)) continue;
      d.entries.push({
        id: require("crypto").randomBytes(5).toString("hex"),
        seq: it.seq, key: it.key, text: it.text, tags: it.tags || [],
        author: it.author || "user",
        confidence: it.confidence || "unverified",
        ts: it.ts || Date.now(),
      });
      n++;
    }
    d.entries.sort((a, b) => a.seq - b.seq);
    M.save(d);
    M.sync({ d });
    return out(`已从归档恢复 ${n} 条（seq: ${items.map((i) => i.seq).join(", ")}），指纹已解除，可再次 put`);
  }

  if (cmd === "reset-watermark") {
    if (!pos[0]) return die("需要工具名");
    M.resetWatermark(pos[0]);
    return out(`[${pos[0]}] 水位已重置为 0`);
  }

  if (cmd === "align-watermarks") {
    const r = M.alignWatermarks();
    if (isJson(opt)) return out(JSON.stringify(r, null, 2));
    return out(`五家水位已对齐到 #${r.seq}（历史存量不再被 since 逐批重发；查历史用 search）`);
  }

  return die("未知命令: " + cmd + "\n\n" + HELP);
}

Promise.resolve().then(main).catch((e) => die("错误: " + (e.stack || e.message || e)));
