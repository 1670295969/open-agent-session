#!/usr/bin/env node
// OpenSession — 聚合查看/恢复 Codex CLI、Claude Code、Pi、Hermes 的历史会话
// 用法: node opensession-server.js  然后浏览器打开 http://localhost:8347
//
// 代码结构：
//   lib/config.js           常量与路径
//   lib/utils.js            通用工具函数
//   lib/scanners/*.js       四家会话目录扫描
//   lib/parsers/index.js    会话正文解析（统一消息结构）
//   lib/sessions.js         聚合 + 缓存
//   lib/terminal.js         终端启动（恢复 / 新建，含 sandbox DBus 修复）
//   lib/embed/              页面内恢复（SSE + 各工具适配器）
//   lib/models.js           模型 / 思考强度目录
//   lib/exporter.js         Markdown 导出
//   lib/router.js           HTTP 路由总入口（只做前缀→域分发）
//   lib/api/                路由域模块：sessions / run / worktree / rooms / misc / helpers
//   lib/static.js           静态资源服务
//   public/                 前端（index.html / app.css / js/*）
//   public/js/toolsdef.js   前端工具清单与显示名单一来源
const http = require("http");
const { PORT } = require("./lib/config");
const { handle } = require("./lib/router");
const { openUrl } = require("./lib/platform");

// 尝试自动打开浏览器（平台差异收在 platform.openUrl 里）
// OPENSESSION_NO_BROWSER=1 时不弹窗——被 systemd / 启动项常驻拉起时用，用户自己点图标打开
function openBrowser() {
  if (process.env.OPENSESSION_NO_BROWSER === "1") return;
  openUrl(`http://localhost:${PORT}`);
}

// 监听地址：默认仅本机回环；OPENSESSION_BIND 可加绑其它地址（如 EasyTier 虚拟 IP），
// 逗号分隔。服务无鉴权，只应绑定受信接口，不要直接绑 0.0.0.0 暴露到局域网/公网。
// 注意：同一 http.Server 多次 listen 行为不可靠，每个地址各建一个实例、共用 handle。
const BINDS = ["127.0.0.1"].concat(
  (process.env.OPENSESSION_BIND || "").split(",").map((s) => s.trim()).filter(Boolean)
);

const servers = BINDS.map((host) => {
  const s = http.createServer(handle);
  s.listen(PORT, host, () => console.log(`OpenSession listening on http://${host}:${PORT}`));
  return s;
});
const server = servers[0];

// 主监听（回环）就绪后：预热会话缓存 + 开浏览器 + 飞书/Lark 桥自动重连
server.once("listening", () => {
  // 缓存预热 + 后台保活：让首屏点开即秒出（配合前端 SWR，列表数据已在内存）。
  // 定时器 unref，不阻止进程退出；失败静默，首个真实请求自会兜底重扫。
  try { require("./lib/sessions").startKeepWarm(); } catch {}
  openBrowser();
  // 桥：上次是开着的平台就尝试自动重连（飞书 / Lark 各自独立，凭据在配置里，
  // 长连接由平台侧发起）。失败不影响主服务——只是桥没连上，面板里能手动重试。
  try {
    const fsStore = require("./lib/feishu/store");
    const fsBridge = require("./lib/feishu/bridge");
    const cfg = fsStore.load();
    for (const plat of fsBridge.PLATS) {
      const c = cfg[plat];
      if (c && c.enabled && c.appId && c.appSecret) {
        fsBridge.start(plat, c).catch((e) => console.log(plat + " 桥自动重连失败:", e.message || e));
      }
    }
  } catch {}
});
