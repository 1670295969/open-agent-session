/* Provider（CLI 供应商）配置面板（借鉴 T3 Code 的 Providers 设置页）。
   数据接口 /api/providers*（后端 lib/api/providers.js → lib/providers.js）。
   每个 agent 工具一张卡：自定义 binary / 附加参数 / 附加环境变量 / shadow home 多账号。
   配置对「页面内跑」和「终端里跑」两条链路同时生效（消费点见 providers.js 顶部注释）。 */
"use strict";

let pvData = null; // view() 缓存：{ tools: {codex:{bin,binResolved,args,env,homeEnvKey,homeDir,shadowHome,shadowExists}}, homesDir }

function renderProviders() {
  toolsFetch("/api/providers")
    .then((d) => { pvData = d; page(pvShellHtml()); })
    .catch((e) => toolsErr("provider 配置加载失败：" + e.message));
}

function pvShellHtml() {
  const head = '<div class="gwcard"><h3>⚙️ Agent 启动配置 <span class="sub">binary / 附加参数 / 环境变量 / 影子 home 多账号</span></h3>' +
    '<div class="wt-help">留空即用默认命令（PATH 里的 <code>codex</code>、<code>claude</code>…）。' +
    '配置同时作用于<b>页面内运行</b>与<b>终端恢复</b>两条链路。' +
    '「影子 home」把主 home 顶层的登录/配置文件复制一份到 <code>' + esc(pvData.homesDir) + '</code> 并让 CLI 指过去——' +
    '同一台机器多个账号互不登出，影子会话也会正常出现在列表里。</div></div>';
  return head + Object.entries(pvData.tools).map(([tool, t]) => pvCardHtml(tool, t)).join("");
}

function pvCardHtml(tool, t) {
  const envRows = Object.entries(t.env || {}).map(([k, v]) => pvEnvRowHtml(tool, k, v)).join("") || "";
  const argsStr = (t.args || []).join(" ");
  const ok = t.binResolved ? "" : " miss";
  return '<div class="gwcard pv-card">' +
    '<h3>' + esc(tool) +
      '<span class="pv-resolved' + ok + '" title="' + escAttr(t.binResolved || ("PATH 中找不到 " + tool)) + '">' +
      (t.binResolved ? "→ " + esc(t.binResolved) : "⚠ 未找到可执行文件") + '</span>' +
      (t.shadowHome ? '<span class="pv-shadow-tag" title="影子 home（多账号）">🏷 影子</span>' : "") +
    '</h3>' +
    '<div class="pv-grid">' +
      '<label class="pv-f"><span>程序路径</span><input id="pv-bin-' + tool + '" value="' + escAttr(t.bin) + '" placeholder="默认：' + esc(tool) + '（PATH 查找）"></label>' +
      '<label class="pv-f"><span>附加参数</span><input id="pv-args-' + tool + '" value="' + escAttr(argsStr) + '" placeholder="空格分隔，插在子命令之前"></label>' +
    '</div>' +
    '<div class="pv-envwrap"><span class="pv-envtitle">环境变量</span>' +
      '<div id="pv-env-' + tool + '" class="pv-env">' + envRows + '</div>' +
      '<button class="todo-btn" onclick="pvAddEnv(\'' + tool + '\')">＋ 加一行</button>' +
    '</div>' +
    (t.homeEnvKey ? pvHomeHtml(tool, t) : '<div class="pv-nohome">该工具无官方 home 覆盖机制，仅支持 bin/args/env。</div>') +
    '<div class="pv-acts">' +
      '<button class="primary" onclick="pvSave(\'' + tool + '\')">💾 保存</button>' +
      '<button onclick="renderProviders()">↩ 放弃修改</button>' +
    '</div>' +
  '</div>';
}

function pvEnvRowHtml(tool, k, v) {
  return '<div class="pv-envrow">' +
    '<input class="pv-k" value="' + escAttr(k) + '" placeholder="KEY">' +
    '<input class="pv-v" value="' + escAttr(v) + '" placeholder="值（支持 ~ 开头路径）">' +
    '<button class="todo-btn" title="删除" onclick="this.parentNode.remove()">✕</button>' +
  '</div>';
}

function pvHomeHtml(tool, t) {
  const cur = t.shadowHome
    ? '当前指向<b class="' + (t.shadowExists ? "hot" : "cold") + '">影子 home</b>：' + esc(t.shadowHome) +
      (t.shadowExists ? "" : "（目录已丢失）") +
      ' <button class="todo-btn" onclick="pvRemoveHome(\'' + tool + '\')" title="删除影子 home 并恢复主 home">✕ 移除</button>'
    : '当前用主 home：<code>' + esc(t.homeDir) + '</code>';
  return '<div class="pv-home">' + cur +
    '<span class="grow"></span>' +
    '<input id="pv-home-name-' + tool + '" class="pv-homename" placeholder="新账号名，如 acct2">' +
    '<button onclick="pvCloneHome(\'' + tool + '\')" title="复制主 home 顶层配置文件为影子 home（' + esc(t.homeEnvKey) + '）">🏠 克隆影子 home</button>' +
  '</div>';
}

/* ---------- 交互 ---------- */

function pvAddEnv(tool) {
  const wrap = document.getElementById("pv-env-" + tool);
  if (wrap) wrap.insertAdjacentHTML("beforeend", pvEnvRowHtml(tool, "", ""));
}

function pvCollect(tool) {
  const env = {};
  document.querySelectorAll("#pv-env-" + tool + " .pv-envrow").forEach((r) => {
    const k = r.querySelector(".pv-k").value.trim();
    const v = r.querySelector(".pv-v").value.trim();
    if (k && v) env[k] = v;
  });
  return {
    tool,
    bin: document.getElementById("pv-bin-" + tool).value.trim(),
    args: document.getElementById("pv-args-" + tool).value.trim().split(/\s+/).filter(Boolean),
    env,
  };
}

function pvSave(tool) {
  const body = pvCollect(tool);
  if (Object.keys(body.env).some((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) {
    toast("环境变量名只能是字母/数字/下划线，且不能以数字开头"); return;
  }
  toolsFetch("/api/providers/set", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then((d) => { pvData = d; page(pvShellHtml()); toast(tool + " 配置已保存（新开的运行立即生效）"); })
    .catch((e) => toast("保存失败：" + e.message));
}

function pvCloneHome(tool) {
  const name = document.getElementById("pv-home-name-" + tool).value.trim();
  if (!name) { toast("先填一个账号名"); return; }
  toolsFetch("/api/providers/clone-home", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool, name }),
  }).then((d) => {
    toast("已克隆 " + (d.copied || []).length + " 个配置文件 → " + d.home);
    return renderProviders();
  }).catch((e) => toast("克隆失败：" + e.message));
}

function pvRemoveHome(tool) {
  const t = pvData.tools[tool];
  // cloneHome 目录命名是 <tool>-<safe>，取文件名再剥掉 tool- 前缀还原账号名
  const base = t.shadowHome ? t.shadowHome.split(/[\\/]/).pop() : "";
  const name = base.replace(new RegExp("^" + tool + "-"), "");
  if (!confirm("删除影子 home？\n" + t.shadowHome + "\n目录连同里面的登录配置一并删除，不可恢复。")) return;
  // removeHome 按「tool + 当初克隆时的账号名」定位目录；这里直接传整段后缀名
  toolsFetch("/api/providers/remove-home", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool, name: name || base }),
  }).then(() => { toast("影子 home 已移除，恢复主 home"); renderProviders(); })
    .catch((e) => toast("移除失败：" + e.message));
}
