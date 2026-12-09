/* 未关闭会话面板 —— 「一个地方统计并列出来」
 * ----------------------------------------------------------------------------
 * 背景：agent CLI（codex/claude/pi/hermes/dsh）开着的会话进程在页面外也活着，
 * 用户返回原页面时看不见它们，日积月累导致未关闭会话暴涨（占内存、锁文件、
 * 接管冲突）。后端 /api/session/opened 三路信号（ps 命令行 / lsof fd / cwd 时间窗）
 * 反扫出这些进程，本面板负责展示统计 + 逐条关闭。
 *
 * 关闭分派（按行的 how 置信度）：
 *   - cmdline / lsof / bare / cwd → 外部进程：
 *       有 file（识别到具体会话）→ POST /api/session/close（lsof 路线连同页面内回合一起停）
 *       无 file（识别不到）→ POST /api/session/kill-pid（按 pid 直杀，前端须确认）
 *   - daemon → VSCode 插件 app-server 守护，一行 = 它锁住的一个会话（后端按
 *       thread-writer-locks 锁文件展开）。关闭走 kill-pid 直杀守护（杀一次释放
 *       它全部锁），接管同样先杀守护再本页打开。
 *   - self → 本页面体系（可能另一设备）在跑的 embedded 回合：POST /api/run/stop {runId}
 *
 * 顶栏 ☰ 菜单入口带未关闭数徽标：boot 拉一次 + 60s 轮询（document.hidden 跳过），
 * 面板开着时轮询同样刷新列表（用户对着列表操作时数据不能是几分钟前的）。
 */
"use strict";

const opened = { timer: 0, data: null, busy: false };
const OPENED_POLL_MS = 60000;

// ---- 数据 ----

async function fetchOpened(force) {
  if (opened.busy) return opened.data;
  opened.busy = true;
  try {
    const r = await fetch("/api/session/opened" + (force ? "?force=1" : ""));
    const d = await r.json();
    if (d && !d.error) {
      opened.data = d;
      paintOpenedBadge();
      // 计数危险提示（防暴涨）：首次越过阈值 toast 一次，回落后可再提醒
      maybeWarnOpened(d.total || 0);
      return d;
    }
    return opened.data;
  } catch {
    return opened.data; // 网络抖动沿用旧数据，不清空面板
  } finally {
    opened.busy = false;
  }
}

function maybeWarnOpened(total) {
  const WARN_AT = 8;
  let wasWarned = false;
  try { wasWarned = localStorage.getItem("opensession.openedWarned") === "1"; } catch {}
  if (total >= WARN_AT && !wasWarned) {
    try { localStorage.setItem("opensession.openedWarned", "1"); } catch {}
    toast("⚠ 未关闭会话已达 " + total + " 个，建议清理（☰ → 未关闭会话）");
  } else if (total < WARN_AT && wasWarned) {
    try { localStorage.setItem("opensession.openedWarned", "0"); } catch {}
  }
}

// ---- ☰ 菜单徽标 ----

function paintOpenedBadge() {
  const b = document.getElementById("opened-badge");
  if (!b) return;
  const n = opened.data && opened.data.total || 0;
  b.textContent = n > 99 ? "99+" : String(n);
  b.style.display = n > 0 ? "inline-block" : "none";
  b.classList.toggle("hot", n >= 8); // 暴涨预警：超过阈值变警示色
}

// ---- 面板 ----

function openOpened() {
  const m = document.getElementById("openedmodal");
  m.classList.add("show");
  m.innerHTML =
    '<div class="om-box"><h3>🔓 未关闭会话</h3>' +
    '<div class="om-body" id="om-body">' +
      '<div class="om-loading">正在扫描 agent 进程…</div>' +
    "</div>" +
    '<div class="ho-foot"><button onclick="closeOpened()">关闭</button>' +
    '<button class="primary" onclick="refreshOpened()">↻ 重新扫描</button></div></div>';
  renderOpened();
  fetchOpened(true).then(() => renderOpened());
}

function closeOpened() {
  const m = document.getElementById("openedmodal");
  m.classList.remove("show");
  m.innerHTML = "";
}

function refreshOpened() {
  const b = document.getElementById("om-body");
  if (b) b.innerHTML = '<div class="om-loading">正在扫描 agent 进程…</div>';
  fetchOpened(true).then(() => renderOpened());
}

// how → 展示标签 + title 解释（置信度语义直接摊给用户，别让用户猜）
const HOW_TAG = {
  cmdline: ["命令行确认", "进程命令行里带 resume/会话 id，确定占着这个会话"],
  lsof: ["持有文件锁", "进程打开着该会话文件（lsof 实测）"],
  cwd: ["疑似", "裸交互进程：工作目录 + 会话出生时间窗推断，非百分百确定"],
  bare: ["疑似", "裸交互进程：未能对应到具体会话文件"],
  daemon: ["后台服务", "agent 常驻守护进程（如 VSCode Codex 插件宿主 app-server）"],
  self: ["本页面", "本页面体系（可能另一台设备）正在跑的回合"],
};

function renderOpened() {
  const b = document.getElementById("om-body");
  if (!b) return;
  const d = opened.data;
  if (!d) { b.innerHTML = '<div class="om-loading">扫描失败，点「重新扫描」重试</div>'; return; }
  const items = d.items || [];
  const ext = items.filter((x) => !x.self).length;
  const self = items.filter((x) => x.self).length;

  let stats = '<div class="om-stats">' +
    '<span class="om-num">' + items.length + "</span> 个未关闭" +
    (ext ? "（外部进程 " + ext + "）" : "") +
    (self ? "（页面内回合 " + self + "）" : "");
  if (!d.lsofOk) stats += '<span class="om-warn" title="lsof 不可用，只能靠命令行/cwd 匹配，可能有漏网">⚠ lsof 不可用，结果可能不全</span>';
  if (d.unsupported) stats += '<span class="om-warn">当前平台不支持进程扫描</span>';
  stats += "</div>";

  if (!items.length) {
    b.innerHTML = stats + '<div class="om-empty">✓ 没有未关闭的 agent 会话，干干净净。</div>';
    return;
  }
  b.innerHTML = stats + '<div class="om-list">' + items.map(omRow).join("") + "</div>";
}

function omRow(it, i) {
  let tag = HOW_TAG[it.how] || [it.how, ""];
  // daemon 锁展开行常并入 cwd/cmdline 行（rank 更高）——加「插件锁定」标记，
  // 否则用户看不出这行背后还有 VSCode app-server 持锁（接管必须先杀守护）。
  if (it.lockedByDaemon) {
    tag = [tag[0] + " 🔒插件锁定", (tag[1] ? tag[1] + "；" : "") + "VSCode Codex 插件的后台服务正持有该会话写锁，接管会先结束该服务"];
  }
  const badge = it.tool
    ? '<span class="badge b-' + escAttr(it.tool) + '">' + esc(TOOL_LABELS[it.tool] || it.tool) + "</span>"
    : "";
  const title = it.title || (it.file ? it.file.split("/").pop() : "(未知会话 " + (it.pid || "") + ")");
  const sub = [it.cwd, it.id ? "id " + String(it.id).slice(0, 8) : ""]
    .filter(Boolean).map((x) => esc(x)).join(" · ");
  const pidTxt = it.pids && it.pids.length > 1
    ? "pids " + it.pids.join(",")
    : (it.pid ? "pid " + it.pid : "");
  // 操作按钮：关闭路径按 how 分派；daemon/self 语义特殊
  let acts = "";
  if (it.how === "self") {
    acts += '<button class="om-kill" onclick="omStop(' + i + ')">⏹ 停止回合</button>';
  } else {
    acts += '<button class="om-kill" onclick="omKill(' + i + ')">⚡ 关闭</button>';
  }
  if (it.file) {
    acts += '<button onclick="omOpen(' + i + ')">打开</button>';
    if (it.how !== "self") {
      acts += '<button class="om-takeover" onclick="omTakeover(' + i + ')">接管</button>';
    }
  }
  return '<div class="om-item">' +
    '<div class="om-main">' +
      '<div class="om-title">' + badge +
        '<span class="om-how" title="' + escAttr(tag[1]) + '">' + esc(tag[0]) + "</span>" +
        '<span class="om-name">' + esc(title) + "</span>" +
      "</div>" +
      '<div class="om-meta">' + esc(fmtDur(it.etimes || 0)) + (pidTxt ? " · " + pidTxt : "") +
        (sub ? " · " + sub : "") + "</div>" +
    "</div>" +
    '<div class="om-acts">' + acts + "</div>" +
  "</div>";
}

function omItem(i) {
  return opened.data && opened.data.items && opened.data.items[i];
}

// ---- 行操作 ----

// 打开：关掉面板后按 file 找回会话打开（和接管后的落点一致）
function omOpen(i) {
  const it = omItem(i);
  if (!it || !it.file) return;
  const s = (state.sessions || []).find((x) => x.file === it.file);
  closeOpened();
  if (s) return openSession(s);
  toast("该会话不在当前列表里（可能刚被重命名），先 ↻ 刷新列表再试");
}

// 关闭：结束该行对应的占用（外部进程 → close 路线优先，认不到会话退 kill-pid）
async function omKill(i) {
  const it = omItem(i);
  if (!it) return;
  const who = (it.title || it.pid) + "（" + (TOOL_LABELS[it.tool] || it.tool) +
    (it.pid ? ", pid " + it.pid : "") + "）";
  if (!confirm("确认关闭 " + who + "？\n\n那边未保存的上下文会丢失（会话文件本身不动）。")) return;
  await doOmKill(it, who);
}

async function doOmKill(it, who) {
  let r;
  try {
    if (it.file && it.how !== "daemon") {
      r = await (await fetch("/api/session/close", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: it.file, tool: it.tool, id: it.id }),
      })).json();
      if (!r.ok) return toast("关闭失败: " + (r.error || "未知错误"));
      const stuck = (r.killed || []).filter((k) => k.how === "stuck");
      let msg = (r.killed || []).length + " 个占用进程已结束";
      if (r.stoppedRuns) msg += "，" + r.stoppedRuns + " 个页面内回合已停止";
      if (stuck.length) msg += "；杀不掉: " + stuck.map((k) => k.pid).join("、");
      toast(msg);
    } else {
      // daemon / 认不到会话文件 → 按 pid 直杀。daemon 行现已带具体会话 file（锁展开），
      // 但它代表的是常驻 app-server 进程本身——杀守护进程才能一次性释放它持有的全部写锁；
      // close 路线的 killHolders 虽也能经锁文件命中同一 pid，但会连带停掉该会话的页面内回合，
      // 语义不对（守护进程不是本会话独占），故仍走 kill-pid 直杀守护。
      r = await (await fetch("/api/session/kill-pid", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pid: it.pid, tool: it.tool }),
      })).json();
      if (!r.ok) return toast("结束失败: " + (r.error || "未知错误"));
      toast(who + " 已" + (r.how === "stuck" ? "发过信号但没退（杀不掉，可能权限不足）" : "结束"));
    }
  } catch (e) {
    return toast("关闭失败: " + (e.message || e));
  }
  await afterOmChange();
}

// 停止本页面体系在跑的回合（可能是另一台设备发起的）
async function omStop(i) {
  const it = omItem(i);
  if (!it) return;
  if (!confirm("确认停止该页面内回合？（可能是另一台设备在跑）")) return;
  try {
    if (it.runId) {
      await (await fetch("/api/run/stop", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runId: it.runId }),
      })).json();
      toast("回合已停止");
    } else if (it.file) {
      // 兜底：拿不到 runId 时走 close（其内部 stopForSession 会按会话停）
      await fetch("/api/session/close", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: it.file, tool: it.tool, id: it.id }),
      });
      toast("该会话的页面内回合已停止");
    }
  } catch (e) {
    return toast("停止失败: " + (e.message || e));
  }
  await afterOmChange();
}

// 接管：关闭占用后在本页打开该会话并落输入栏（复用 resumeTakeover 的收尾语义）
async function omTakeover(i) {
  const it = omItem(i);
  if (!it || !it.file) return;
  if (!confirm("关闭该会话的原进程并在本页接管？\n\n那边未保存的上下文会丢失（会话文件本身不动）。")) return;
  await doOmKill(it, it.title || it.pid);
  // doOmKill 已重扫列表 + 刷新面板；这里只负责跳转打开
  const s = (state.sessions || []).find((x) => x.file === it.file);
  if (!s) return toast("接管失败：会话不在列表里，先 ↻ 刷新再试");
  closeOpened();
  state.embedOpen = true;
  await openSession(s);
  const ta = document.getElementById("embed-input");
  if (ta) ta.focus();
}

// 关闭后刷新：重扫 opened（force 绕缓存）+ 重扫会话列表（进程退出前可能有新写入）
async function afterOmChange() {
  try {
    state.sessions = await (await fetch("/api/sessions?force=1")).json();
    renderList();
    updateStats();
  } catch {}
  await fetchOpened(true);
  renderOpened();
}

// ---- 轮询 ----

function startOpenedWatch() {
  fetchOpened(false); // 首拉：点亮徽标（缓存路径，不冷扫）
  if (opened.timer) clearInterval(opened.timer);
  opened.timer = setInterval(() => {
    if (document.hidden) return;
    fetchOpened(false).then(() => {
      // 面板开着 → 顺带刷新列表（数据最多旧 60s，且 force 冷扫只在打开面板时做）
      const m = document.getElementById("openedmodal");
      if (m && m.classList.contains("show")) renderOpened();
    });
  }, OPENED_POLL_MS);
}
