/* Ctrl+K 命令面板（借鉴 Orca Jump Anywhere）
 *
 * 一屏直达任意会话：模糊搜 标题 / cwd / 工具名，↑↓ 选，Enter 主栏打开，
 * Alt+Enter 右栏分屏对照打开。原来 Ctrl+K 只是聚焦侧栏搜索框——折叠侧栏
 * 或列表分页很深时，聚焦搜索框并不能直达目标，面板效率高一截。
 *
 * 挂 body + fixed（同 #peek 的理由）：#main 每次 renderChat 整体重建。
 * 数据源就是已加载的 state.sessions，不再走后端：列表本身就在内存里。 */
"use strict";

const PAL = { open: false, seq: 0, items: [], sel: 0, el: null };

function palEl() {
  if (PAL.el && document.body.contains(PAL.el)) return PAL.el;
  const box = document.createElement("div");
  box.id = "palwrap";
  box.innerHTML =
    '<div class="pal">' +
      '<input class="palq" placeholder="跳转到会话…（标题 / 路径 / 工具）" spellcheck="false" autocomplete="off">' +
      '<div class="pallist"></div>' +
      '<div class="palfoot">' +
        '<span>↑↓ 选择</span><span>Enter 打开</span><span>Alt+Enter 右栏对照</span><span>Esc 关闭</span>' +
      '</div>' +
    '</div>';
  document.body.appendChild(box);
  const inp = box.querySelector(".palq");
  inp.addEventListener("input", () => palQuery(inp.value));
  box.addEventListener("mousedown", (e) => {
    const it = e.target.closest(".palitem");
    if (it) {
      e.preventDefault();   // 别让输入框先失焦
      palActivate(Number(it.dataset.k), e.altKey);
      return;
    }
    if (e.target === box) closePalette();
  });
  PAL.el = box;
  return box;
}

/* 模糊匹配：先整段子串（强命中），再字符顺序子序列（弱命中）。
   打分 = 命中位置 + 密度惩罚：标题越靠前命中排越前，跳字越多扣分越多。
   工具名也算进 haystack——敲 "claude" 能筛出 Claude 会话。 */
function palScore(s, q) {
  const hay = (String(s.title || "") + " " + String(s.cwd || "") + " " +
    (TOOL_LABELS[s.tool] || s.tool)).toLowerCase();
  const direct = hay.indexOf(q);
  if (direct >= 0) return 1000 - Math.min(500, direct) - (hay.length - q.length) * 0.01;
  let hi = 0, gaps = 0, first = -1;
  for (let qi = 0; qi < q.length; qi++) {
    const c = q[qi];
    let found = -1;
    for (let k = hi; k < hay.length; k++) { if (hay[k] === c) { found = k; break; } }
    if (found < 0) return -1;
    if (first < 0) first = found;
    gaps += found - hi;
    hi = found + 1;
  }
  return 300 - gaps * 0.5 - first * 0.2;
}

function palQuery(qRaw) {
  const q = qRaw.toLowerCase().trim();
  let list = state.sessions.map((s) => ({ s, score: q ? palScore(s, q) : s.mtime / 1e9 }))
    .filter((x) => x.score >= 0);
  list.sort((a, b) => b.score - a.score || b.s.mtime - a.s.mtime);
  PAL.items = list.slice(0, 30).map((x) => x.s);
  PAL.sel = 0;
  palRender();
}

function palRender() {
  const box = palEl();
  const lv = box.querySelector(".pallist");
  if (!PAL.items.length) {
    lv.innerHTML = '<div class="palempty">没有匹配的会话</div>';
    return;
  }
  lv.innerHTML = PAL.items.map((s, k) =>
    '<div class="palitem' + (k === PAL.sel ? " sel" : "") + '" data-k="' + k + '">' +
      '<span class="badge b-' + esc(s.tool) + '">' + esc(TOOL_LABELS[s.tool] || s.tool) + '</span>' +
      '<span class="palt">' + esc(s.title) + '</span>' +
      '<span class="palcwd">' + esc(shortCwd(s.cwd || "")) + '</span>' +
      '<span class="paltime" title="' + esc(fmtTime(s.mtime)) + '">' + fmtRelTime(s.mtime) + '</span>' +
    '</div>').join("");
  const cur = lv.querySelector(".palitem.sel");
  if (cur) cur.scrollIntoView({ block: "nearest" });
}

function palActivate(k, right) {
  const s = PAL.items[k];
  if (!s) return;
  closePalette();
  if (right) openSplitRight(s);
  else openSession(s);
}

function openPalette() {
  PAL.open = true;
  const box = palEl();
  box.classList.add("show");
  const inp = box.querySelector(".palq");
  inp.value = "";
  palQuery("");
  inp.focus();
}

function closePalette() {
  if (!PAL.open) return;
  PAL.open = false;
  if (PAL.el) PAL.el.classList.remove("show");
}

document.addEventListener("keydown", (e) => {
  if (!PAL.open) return;
  // Esc 由这里吃掉，别冒到 closeSplit / closePeek 那边连环关三层
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePalette(); return; }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    if (PAL.items.length) { PAL.sel = (PAL.sel + 1) % PAL.items.length; palRender(); }
    return;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    if (PAL.items.length) { PAL.sel = (PAL.sel - 1 + PAL.items.length) % PAL.items.length; palRender(); }
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    palActivate(PAL.sel, e.altKey);
  }
}, true);   // capture：抢在其它 Esc 委托之前
