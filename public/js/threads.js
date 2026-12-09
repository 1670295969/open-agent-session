/* 线程管理（借鉴 T3 的 Pinned / Snooze）：置顶、归档、定时唤醒的前端操作层。
   元数据落在后端 ~/.config/opensession/threads.json（键 = 会话 file），
   列表接口 /api/sessions 里每条带 pinned / snoozed / wakeAt / woken 注解。 */
"use strict";

async function threadApi(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || ("HTTP " + r.status));
  return j;
}

// 列表行「操作」钮（⋯）与详情页菜单共用的入口
async function togglePin(file, on) {
  try {
    await threadApi("/api/threads/pin", { file, on });
    toast(on ? "📌 已置顶" : "已取消置顶");
    await loadSessions();
  } catch (e) { toast("置顶失败: " + e.message); }
}

async function archiveThread(file) {
  try {
    await threadApi("/api/threads/archive", { file, until: 0 });
    toast("🌙 已归档（可在「归档」筛选里找回）");
    await loadSessions();
  } catch (e) { toast("归档失败: " + e.message); }
}

async function unarchiveThread(file) {
  try {
    await threadApi("/api/threads/unarchive", { file });
    toast("已回到列表");
    await loadSessions();
  } catch (e) { toast("还原失败: " + e.message); }
}

/* snooze 时长：对齐 T3 的 1h / 3h / 明早，另加今晚。
   下一个整点时刻：todayAt(18) = 今天 18:00，已过则顺延到明天 18:00。 */
function nextAt(hour) {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

const SNOOZE_OPTS = [
  { label: "⏲ 1 小时", at: () => Date.now() + 3600000 },
  { label: "⏲ 3 小时", at: () => Date.now() + 3 * 3600000 },
  { label: "🌆 今晚 18 点后", at: () => nextAt(18) },
  { label: "☀️ 明早 8 点", at: () => nextAt(8) },
];

async function snoozeThread(file, until) {
  try {
    await threadApi("/api/threads/archive", { file, until });
    toast("🌙 小睡中，到点自动回列表");
    await loadSessions();
  } catch (e) { toast("小睡失败: " + e.message); }
}

/* ---- 行内操作弹层：挂在 body + fixed（#list 有 overflow 会裁） ---- */
function closeThreadPop() {
  const pop = document.getElementById("threadpop");
  if (pop) pop.remove();
}

function threadPop(el, s) {
  closeThreadPop();
  const pop = document.createElement("div");
  pop.id = "threadpop";
  const items = [];
  items.push(s.pinned
    ? '<button data-a="unpin">📌 取消置顶</button>'
    : '<button data-a="pin">📌 置顶</button>');
  if (s.archived) items.push('<button data-a="unarchive">☀️ 取消归档</button>');
  else {
    items.push('<button data-a="archive">🌙 归档</button>');
    items.push('<div class="tp-sep"></div>');
    for (const o of SNOOZE_OPTS) {
      items.push('<button data-a="snooze" data-h="' + SNOOZE_OPTS.indexOf(o) + '">' + o.label + '</button>');
    }
  }
  pop.innerHTML = items.join("");
  document.body.appendChild(pop);
  const r = el.getBoundingClientRect();
  pop.style.top = (r.bottom + 4) + "px";
  // 右缘对齐按钮，越界则贴视口左边距
  let left = r.right - pop.offsetWidth;
  if (left < 8) left = 8;
  if (left + pop.offsetWidth > window.innerWidth - 8) left = window.innerWidth - 8 - pop.offsetWidth;
  pop.style.left = left + "px";
  pop.onclick = (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    ev.stopPropagation();
    closeThreadPop();
    const a = b.dataset.a;
    if (a === "pin") return togglePin(s.file, true);
    if (a === "unpin") return togglePin(s.file, false);
    if (a === "archive") return archiveThread(s.file);
    if (a === "unarchive") return unarchiveThread(s.file);
    if (a === "snooze") return snoozeThread(s.file, SNOOZE_OPTS[Number(b.dataset.h)].at());
  };
}

document.addEventListener("click", (e) => {
  if (!e.target.closest("#threadpop") && !e.target.closest(".threadbtn")) closeThreadPop();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeThreadPop(); });

/* 唤醒回执：列表刷新后如果带着刚唤醒的会话，提示一次并清标记
   （woken 由后端 requeueDue 打上，clearWoken 消费一次即清）。 */
async function notifyWoken(list) {
  const woke = (list || []).filter((s) => s.woken);
  if (!woke.length) return;
  toast("☀️ " + woke.length + " 个归档会话已定时唤醒回列表");
  try { await threadApi("/api/threads/woken-clear", {}); } catch {}
}
