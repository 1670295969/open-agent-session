/* 文件夹选择器：任意「工作目录」输入框旁 📁 按钮打开（openDirPicker(inputId)）。
   后端 /api/browse 只列子目录（lib/cwd.js browseDir），路径归一规则与
   新建会话完全一致 —— 选择器里看到什么，填进输入框就是什么。
   复用方：#new-cwd（新建会话）、#fan-cwd（Fan-out）、#rm-cwd（新建群聊）。 */
"use strict";

const dirState = { path: "", parent: "", showHidden: false, target: "new-cwd" };

async function loadDir(path) {
  let j;
  try {
    const q = "?path=" + encodeURIComponent(path || "") +
      (dirState.showHidden ? "&all=1" : "");
    j = await (await fetch("/api/browse" + q)).json();
  } catch (e) {
    toast("目录加载失败: " + e);
    return;
  }
  if (!j.ok) { toast(j.error || "目录无法访问"); return; }
  dirState.path = j.path;
  dirState.parent = j.parent || "";
  renderDir(j);
}

function renderDir(j) {
  const pathEl = document.getElementById("dir-path");
  if (pathEl) pathEl.value = j.path;
  const up = document.getElementById("dir-up");
  if (up) up.disabled = !j.parent;

  const box = document.getElementById("dirlist");
  if (!box) return;
  if (!j.dirs.length) {
    box.innerHTML = '<div class="dir-empty">（没有子目录' +
      (j.hiddenCount ? '，有 ' + j.hiddenCount + ' 个隐藏目录可点 👁 显示' : '') + '）</div>';
  } else {
    // 目录名放进 data-name 而非拼进 onclick：带引号/反斜杠的目录名不会破坏语法
    box.innerHTML = j.dirs.map((d) =>
      '<div class="dir-item" data-name="' + escAttr(d) + '">📂 ' + esc(d) + '</div>'
    ).join("") +
      (j.more ? '<div class="dir-empty">…还有 ' + j.more + ' 个未显示，进入更深的子目录查看</div>' : "");
  }
  const info = document.getElementById("dir-info");
  if (info) info.textContent = j.dirs.length + " 个子目录" +
    (j.hiddenCount ? " · " + j.hiddenCount + " 个隐藏" : "");
}

function dirEnter(name) {
  const base = dirState.path === "/" ? "" : dirState.path;
  loadDir(base + "/" + name);
}
function dirUp() {
  if (dirState.parent) loadDir(dirState.parent);
}
function dirHome() {
  loadDir("~");
}
function dirToggleHidden() {
  dirState.showHidden = !dirState.showHidden;
  const btn = document.getElementById("dir-hidden-btn");
  if (btn) btn.classList.toggle("on", dirState.showHidden);
  loadDir(dirState.path);
}

function dirPickCurrent() {
  const el = document.getElementById(dirState.target || "new-cwd");
  if (el) {
    el.value = dirState.path;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  closeDirPicker();
}

function openDirPicker(inputId) {
  dirState.target = inputId || "new-cwd";
  const el = document.getElementById(dirState.target);
  const cur = el ? (el.value || "").trim() : "";
  document.getElementById("dirmodal").classList.add("show");
  // 输入框已有内容 → 从它定位；为空 → 后端缺省落 HOME
  loadDir(cur);
}

function closeDirPicker() {
  const m = document.getElementById("dirmodal");
  if (m) m.classList.remove("show");
}

function bindDirPicker() {
  const pathEl = document.getElementById("dir-path");
  if (pathEl) pathEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); loadDir(pathEl.value.trim()); }
  });
  const box = document.getElementById("dirlist");
  if (box) box.addEventListener("click", (e) => {
    const it = e.target.closest(".dir-item");
    if (it && it.dataset.name != null) dirEnter(it.dataset.name);
  });
  document.addEventListener("keydown", (e) => {
    const m = document.getElementById("dirmodal");
    if (m && m.classList.contains("show") && e.key === "Escape") {
      e.stopPropagation();
      closeDirPicker();
    }
  }, true);
}
bindDirPicker();
