# OpenSession

**Open** + **Session**：把散落各处的 agent 会话**打开**看，再把旧会话**打开**接着聊。

聚合查看 / 恢复 **Codex CLI**、**Claude Code**、**Pi**、**DeepSeek Harness（dsh）**、**Hermes** 的历史会话。

**当前形态：纯网页版**（浏览器大窗口，窗口自由缩放）。**Linux / macOS / Windows 三平台支持。**

仓库地址：<https://github.com/1670295969/open-agent-session>

> 📖 **只是想用它？读 [使用文档](docs/USAGE.md)** —— 安装、界面、恢复、新建、删除、排错，按操作场景组织。
> 本 README 记录的是实现细节、跨平台差异和踩坑，面向要改代码的人。
> 架构分层与设计取舍（为什么这么设计）读 [设计文档](docs/DESIGN.md)。

## 功能总览

按能力域分组；实现细节见下文对应章节，操作步骤见 [使用文档](docs/USAGE.md)，设计决策见 [DESIGN.md](docs/DESIGN.md)。

| 能力域 | 一句话 | 实现位置 |
|---|---|---|
| 会话聚合查看 | 扫描五家 CLI（codex / claude / pi / dsh / hermes）的会话文件，统一列表 / 正文 / 思考 / 工具调用渲染 | `lib/scanners/`、`lib/parsers/` |
| 全文搜索 / 提问导航 | 跨会话搜正文+思考+命令；长会话按提问跳转 | `lib/search.js`、`public/js/outline.js` |
| 页面内恢复 / 新建 | 不弹终端，SSE 流式续聊；回合与连接解耦，断线不杀 agent、重连按 seq 续播；早期 created 秒级切页 + 切走现场挂回 + 输入草稿/排队跨切换与刷新保留；**回合失败常驻横幅**（CLI 异常退出/超时/续播断链的报错跨重载与刷新可见） | `lib/embed/`（含 `runs.js`） |
| 终端恢复 / 新建 | 拉起系统终端执行各家 resume / new 命令 | `lib/terminal*.js` |
| 会话移交 | 把任意会话压缩成自包含交接简报，跨工具续接 | `lib/handoff.js` |
| 占用检测 + 分身 | resume 前查同类进程是否持有会话文件或写锁（codex 认 thread-writer-locks）；**打开会话即预检**，被占时输入栏上锁+横幅引导接管/fork 分身（发了也看不到 → 提前告知） | `lib/occupancy.js`、`public/js/embed.js` |
| 关闭接管 | 会话关闭时一键「在其他 Agent / 群组里恢复」 | `lib/api/run.js`、`public/js/embed.js` |
| 未关闭会话统计 | ps/lsof/cwd 三路反扫「页面外还开着」的 agent 进程（含插件后台服务锁），逐条关闭防暴涨 | `lib/occupancy.js`、`public/js/opened.js` |
| 指挥看板 | 多会话卡片一屏指挥：运行状态 / 最近动作 / git / tokens 四层密度 | `lib/api/cockpit.js`、`public/js/cockpit.js` |
| 线程管理 | 会话置顶 📌 / 归档 🌙 / Snooze 定时唤醒（借鉴 T3 Code 线程管理） | `lib/threadmeta.js`、`public/js/threads.js` |
| Provider 配置 | 每个 CLI 的 bin / 附加参数 / 环境变量 / shadow home 多账号（借鉴 T3 Code） | `lib/providers.js`、`public/js/providers.js` |
| 群聊（多 Agent 会话室） | 一房多 agent，服务端串行泵调度，broadcast / mention 两模式，互@链式应答 | `lib/groupchat/` |
| 全局记忆库（黑板） | 跨房间、跨会话的 KV 长期记忆，按水位增量投喂 | `lib/board.js` |
| 共同记忆（五家同源） | 库存各家对话分析出的**问题结论与踩坑经验**；一份事实源 → 五家字节级相同的极简常驻区块（指引 + 领域加权主题索引；core 可空，行为规范不入库）+ 按 token 预算的按需检索（含最省 tk 的标题清单模式）/ 水位增量；**全文兜底** `grep` 子命令 + `~/.config/opensession/memory-full.md` 快照（多词 OR、随库自动重建，确认「库里有没有」/逐字核对用）；**入库形态**：故障「症状｜原因｜解法」/ 成功「做法｜验证｜复用」两种三段式 + 时机写死在区块（增量提示、存量不追改）；自动沉淀有门槛（B）：没有可复核结果或只是治理元记录的不入库，改写 `memory-pending.md`；历史结论增量导入 + 每天 09:00 定时自愈；**可信度三档**（已复核 / 未复核 / 推测，随检索结果标注）；**同步冻结开关**可让库照常更新但零写入五家并可核查 md5 基线；独立于 magpie | `lib/memory/`、`lib/api/memory.js`、`bin/opensession-memory.js`、`public/memory.html` |
| 飞书 / Lark 桥 | 长连接把一个飞书会话绑一个房间，在群里 @ 机器人即可驱动房间 | `lib/feishu/` |
| Worktree 隔离 | git worktree 任务沙箱：diff 审查 / 一键回流 / 删除保护 / fan-out 并行对比 / 生命周期清理（merged+不活跃判定、prune、定时巡检） | `lib/worktree.js`、`public/js/wt.js` |
| 本地 AI 网关 | 供应商池 + 四族协议翻译 + 多 key 轮换 + Agent 指向 + 一键拉取上游模型清单 | `lib/gateway/` |
| 跨设备对等协作 | 把别人机器上的 agent 加成房间成员；入站受控执行（配对令牌 + SSRF 防护） | `lib/peer/`、`lib/ssrf.js` |
| 写接口防护 | 同源校验 + 写请求强制 JSON + 终端参数白名单（回环挡不住浏览器，见「安全边界」） | `lib/api/helpers.js`、`lib/router.js`、`lib/terminal.js` |
| 回归测试 | 40 条断言覆盖 CSRF / 注入 / SSRF / 异常吞掉，零依赖 `node:test` | `test/security.test.js` |
| 文件预览 / 待办 / 用量 | 正文路径可点开预览；跨会话待办汇总；token 用量矩阵 | `lib/fileview.js`、`lib/todos.js`、`lib/usage.js` |
| 删除进回收站 | 三平台各自回收站，可还原，绝不物理删 | `lib/trash*.js` |

## 文档维护约定（必读）

**每次功能更新（提交）都必须同步更新这三份文档**，只改对应部分即可，不要求重写：

| 文档 | 更新什么 |
|---|---|
| `README.md` | 功能总览表加行；目录结构树补新文件；「HTTP 接口」表补新路由；新的坑记进「踩坑备忘」 |
| `docs/USAGE.md` | 面向使用者的操作步骤 / 界面说明 / 参数表 |
| `docs/DESIGN.md` | 架构分层、关键设计决策（背景→方案→取舍）、数据文件布局、安全边界 |

```bash
node opensession-server.js          # 默认 8347
OPENSESSION_PORT=9000 node opensession-server.js
OPENSESSION_NO_BROWSER=1 node opensession-server.js   # 不自动开浏览器（被常驻服务拉起时用）
```

几乎零依赖：核心功能只用 Node 内置模块；唯一例外是飞书/Lark 桥的官方 SDK（`@larksuiteoapi/node-sdk`，懒加载——不启桥就用不到，缺它其余功能全部正常）。

## 平台支持

同一套代码在 Linux / macOS / Windows 上跑，差异集中在 `lib/platform.js` 与三组 `*-linux.js` / `*-mac.js` / `*-win.js` 文件里，业务代码（扫描 / 解析 / 路由 / 前端）完全共用。

| 能力 | Linux | macOS | Windows |
|---|---|---|---|
| 会话扫描 / 正文解析 / 导出 | ✅ | ✅ | ✅ |
| Markdown 渲染 / 自适应宽度 / 刷新 | ✅ | ✅ | ✅ |
| 删除会话（进回收站，可还原） | ✅ freedesktop `~/.local/share/Trash` | ✅ `~/.Trash`（废纸篓） | ✅ 系统回收站（Shell API） |
| 页面内恢复（SSE 流式） | ✅ | ✅ | ✅ |
| 页面内新建会话（不弹终端） | ✅ codex / claude / pi | ✅ | ✅ |
| 终端恢复 / 新建会话 | ✅ gnome-terminal 等 | ✅ `.command` + 默认终端 | ✅ cmd.exe（Win11 可落到 Windows Terminal） |
| 开机自启 | ✅ systemd user unit + linger | ✅ launchd LaunchAgent | ✅ 启动文件夹快捷方式 |
| 桌面快捷方式 | ✅ `.desktop`（GNOME 需标记 trusted） | ✅ `.app` 包（内嵌 `.icns`） | ✅ `.lnk`（内嵌 `.ico` 图标） |
| 固定到左侧导航栏 / Dock | ✅ `gsettings favorite-apps` | ❌ 只能手动拖进 Dock | ❌ 无对应机制 |

**安装**

```bash
# Linux
./install.sh              # 服务 + 自启 + 桌面图标 + 左侧栏固定
./install.sh --status
./install.sh --uninstall

# macOS
./install-mac.sh          # LaunchAgent + 桌面 .app + 图标
./install-mac.sh --status
./install-mac.sh --uninstall

# Windows（PowerShell）
powershell -ExecutionPolicy Bypass -File .\install.ps1   # 桌面快捷 + 开机自启 + 立即启动
.\install.ps1 -Status
.\install.ps1 -Uninstall
.\install.ps1 -NoAutoStart     # 不设自启
.\install.ps1 -NoDesktop       # 不建桌面快捷
```

Windows 侧刻意不写系统目录、不改 HKLM、不注册系统服务：常驻靠当前用户的启动文件夹，卸载就是删两个 `.lnk` 加一个 `%USERPROFILE%\.opensession` 目录，用户也能在「任务管理器 → 启动」里自己关掉自启。

macOS 侧同样不写系统级目录：常驻是当前用户的 `~/Library/LaunchAgents`，卸载就是 `bootout` + 删两个 `.app` 和一个 plist，不留系统残留。

## 怎么打开

| 方式 | 命令 / 入口 |
|---|---|
| **左侧导航栏** | 点 dock 上的图标（已固定，与桌面图标同一入口）← 最快 |
| **桌面图标** | 双击桌面「OpenSession」 |
| 应用菜单 | 搜索 OpenSession |
| 命令行（独立窗口） | `opensession-open --app` |
| 命令行（普通标签页） | `opensession-open --tab` |
| 带筛选 | `opensession-open --app --tool=claude` / `--q=关键词` |
| 直接开浏览器 | `http://localhost:8347` |

`opensession-open` 会自动探活，服务没起就先拉起来（优先 `systemctl --user start`，失败则直接起进程）。

### 窗口尺寸

默认 **1900×1150** 的独立 window（无地址栏，类原生应用）。要改：

```bash
OPENSESSION_WIN_W=1600 OPENSESSION_WIN_H=900 opensession-open --app
```

## 服务常驻（Linux）

**一键安装 / 修复**（幂等，可重复跑；WorkBuddy 升级后 node 路径会变，重跑即可自动修好）：

```bash
./install.sh              # 装服务 + 自启 + 桌面图标 + 左侧栏固定
./install.sh --status     # 只看状态，不改动
./install.sh --uninstall  # 撤销（保留数据与脚本）
```

装完是三层保障：

| 层 | 机制 | 作用 |
|---|---|---|
| 开机自启 | `~/.config/systemd/user/opensession.service`（enabled 软链） | 登录即起 |
| 免登录自启 | `loginctl enable-linger $USER` | 无人登录也常驻 |
| 崩溃自愈 | `Restart=on-failure` + `RestartSec=3` | 挂掉 3 秒后自动换 PID |

日常运维：

```bash
systemctl --user status opensession     # 看状态
systemctl --user restart opensession    # 重启（改过代码后）
systemctl --user stop opensession       # 停
journalctl --user -u opensession -f     # 跟日志
```

**服务入口是 `bin/opensession-service` 而不是直接写 node**，原因有三个：

1. node 路径含版本号（`.../versions/22.22.2/bin/node`），WorkBuddy 升级后旧路径消失，
   unit 会 ExecStart 失败。wrapper 里按「显式指定 → 任意 managed 版本 → PATH」顺序探测。
2. `DISPLAY` / `XAUTHORITY` 在 X11 / Wayland / 换 DM 下都不一样，写死进 unit 换环境即挂。
3. wrapper 里设 `NODE_OPTIONS=--max-old-space-size=384` 压 V8 堆上限（见 DESIGN §3.15），
   unit 直接写 node 就漏了这层，重启预热会把堆撑到 1GB+ 不还 OS。

两个 wrapper 都会被复制到 `~/.local/bin` 供全局调用，所以**不能写死项目路径**：安装时把项目
目录记进 `~/.config/opensession/appdir`，脚本按「`OPENSESSION_HOME` → 自身相对位置 → 该记录」
三级回找。移动项目目录后重跑 `install.sh` 即可，或临时用 `OPENSESSION_HOME=/新路径` 覆盖。

## 桌面快捷方式

### Linux（`install.sh`）

`install.sh` 会装四样东西：

| 文件 | 作用 |
|---|---|
| `~/桌面/opensession.desktop` | 桌面图标（已打 `metadata::trusted`，双击即开） |
| `~/.local/share/applications/opensession.desktop` | 应用菜单里可搜索「OpenSession」 |
| `~/.local/share/icons/hicolor/scalable/apps/opensession.svg` | 自绘图标（渐变底 + 白色气泡，不依赖系统图标主题） |
| `org.gnome.shell favorite-apps` | 固定到左侧导航栏（Ubuntu dock 的收藏列表），排在 WorkBuddy 后面 |

取消固定：`./install.sh --uninstall` 会自动从导航栏摘掉；也可在图标上右键「从收藏夹中移除」。

> 坑：sandbox 里直接 `gsettings set` 会返回 0 但值不变（dconf 写入被拦，且 uid=0 写的不是当前用户的库）。
> 脚本走 `as_user` + 会话 bus 才真正落盘。另注意 `dock-position` 在 `XDG_CURRENT_DESKTOP` 为空/`Unity`
> 时会误读成 `BOTTOM`，只有 `ubuntu:GNOME` 才读到真实的 `LEFT`——判断方位前先对齐这个变量。

### Windows（`install.ps1`）

| 文件 | 作用 |
|---|---|
| 桌面 `OpenSession.lnk` | 桌面快捷方式，内嵌 `assets/opensession.ico`（7 种尺寸，小图标到大图标都清晰） |
| `%APPDATA%\...\Start Menu\Programs\Startup\OpenSession.lnk` | 开机自启（登录即起） |
| `%USERPROFILE%\.opensession\launch.vbs` | 隐藏窗口启动器：探活 → 起 node（无黑窗）→ 等就绪 → 开浏览器 |
| `%USERPROFILE%\.opensession\stop.vbs` | 停止后端（按命令行匹配 `opensession-server.js`，不误杀其它 node） |

另外 `bin/opensession-open.ps1` 是 Linux 版 `opensession-open` 的对应物：

```powershell
.\bin\opensession-open.ps1                 # 独立窗口
.\bin\opensession-open.ps1 -Tab            # 普通标签页
.\bin\opensession-open.ps1 -Tool claude    # 预置筛选
.\bin\opensession-open.ps1 -Q 关键词        # 预置搜索
.\bin\opensession-open.ps1 -Status         # 看状态
.\bin\opensession-open.ps1 -Stop           # 停后端
```

为什么用 `wscript` + `.vbs` 而不是 `.lnk` 直接指 `node.exe`：直接指 node 会弹一个常驻黑色控制台，
关掉它就杀掉服务。`.vbs` 里 `WScript.Shell.Run(cmd, 0, False)` 以隐藏窗口起 node，用户全程看不到控制台。

浏览器优先用 Chrome / Edge 的 `--app` 模式（无地址栏独立窗口，与 Linux 版一致）；
都找不到就退回默认浏览器标签页。

> 图标不是手画的：`tools/make-icon.py` 按 Linux 版 SVG 的同一套几何（渐变圆角底 + 白色气泡 + 两条粗横条）
> 用 PIL 重画，4× 超采样后逐级缩小做抗锯齿，最后把 16/24/32/48/64/128/256 打进一个 `.ico`。
> 要改配色改脚本里的常量重跑即可。**几何参数只在 `public/favicon.svg` 与 `make-icon.py` 两处**，
> 前者是唯一设计源，后者按同一套坐标重画位图；`install.sh` 直接 `cp` 那个 SVG，不再内嵌一份。
>
> 同一个脚本顺带导出 `public/icons/icon-{32,48,128,192,256,512}.png` 供 PWA 用。
> ⚠️ 这六张**只能由脚本生成**：它们曾被另一份代码用旧版几何（4 条细线 + 绿对勾 + 显示器底座）
> 画过一次，与桌面图标完全不是一张图，装成 App 后看到的是旧图。要改设计就改脚本重跑。

> 为什么 `install.ps1` 不注册系统服务：注册服务要管理员权限、写 HKLM，卸载容易留残留。
> 启动文件夹 + 一个 `.lnk` 已经够实现「登录即起」，而且用户能在「任务管理器 → 启动」里
> 自己关掉，卸载就是删两个 `.lnk` 加一个 `.opensession` 目录。

### macOS（`install-mac.sh`）

| 文件 | 作用 |
|---|---|
| 桌面 `OpenSession.app` | 桌面图标，内嵌 `assets/opensession.icns`（含 1024，Retina 大图标清晰） |
| `~/Applications/OpenSession.app` | 应用目录里的同一份，可在启动台/聚焦搜到 |
| `~/Library/LaunchAgents/com.opensession.viewer.plist` | 登录自启（`RunAtLoad`），崩溃 10 秒后重启（`KeepAlive.SuccessfulExit=false`） |
| `~/Library/Logs/opensession/opensession.err.log` | 服务日志（`tail -f` 可看） |
| `bin/opensession-service-mac` | 服务 wrapper：安装时生成，负责补 PATH、找 node、exec server |

`.app` 是**本机生成**的包（`Info.plist` + `MacOS/launch` + `Resources/opensession.icns`），
没有 quarantine 扩展属性，不需要签名或公证。`LSUIElement = true` 让启动器自己不在 Dock 留图标——
它的职责只是「探活 → 拉起 → 开浏览器 → 退出」，真正的窗口是 Chrome 的 `--app`。

为什么不把它做成 `install.sh` 的 Darwin 分支：两边的机制（systemd vs launchd、`.desktop` vs `.app`、
`gsettings` vs 无）几乎没有一行可共用，混在一个文件里只会更难读。`install.sh` 检测到 Darwin 时会直接
提示改用 `./install-mac.sh`。

> 图标同样不是手画的：`tools/make-icon.py` 现在同时产出 `.ico` / `.icns` / `.png`。
> `.icns` 是按 Apple 的容器格式手写的（`icns` magic + 若干 `OSType/长度/PNG` 块），
> 所以 Linux 上也能生成和校验，不必依赖只在 macOS 存在的 `iconutil`。

## 从另一台设备访问（SSH 隧道，2026-11-27）

服务入口写死 `server.listen(PORT, "127.0.0.1")`（`opensession-server.js:32`），这是**安全边界不是疏漏**：
`lib/router.js` 全链路没有任何鉴权，谁连上谁就能读全部会话、删会话、通过 `/api/embed` 在本机执行 CLI。

所以「另一台设备访问」的做法是**把端口借出去**，而不是把监听地址放宽：

```bash
# 客户端侧（另一台设备）
ssh -N -L 8347:127.0.0.1:8347 me@<服务端主机>
# 或者用仓库里的 tools/tunnel-client.sh，带参数校验和 keepalive
```

前端所有请求都是相对路径（`/api/...`、`js/*.js`，实测 `public/js/` 里没有硬编码 host），
所以隧道一透，整个界面就完整可用，**前端零改动**。反而比改监听更省事也更安全：浏览器看到的
仍是 `127.0.0.1`，属安全上下文，`navigator.clipboard` 与 `EventSource` 都不会降级
（`chat.js` 里那个 `fallbackCopy` 就是给非安全上下文兜底的）。

### 受限密钥：只给转发权，不给 shell

服务端可以在 `~/.ssh/authorized_keys` 里挂一条受限项：

```
restrict,port-forwarding,permitopen="127.0.0.1:8347",permitopen="localhost:8347",command="/bin/false" ssh-ed25519 AAAA... opensession-tunnel
```

几个**实测**出来的细节：

| 项 | 行为 |
|---|---|
| `restrict` 单独用 | 连端口转发一起禁掉。必须补 `port-forwarding` 才恢复转发，只恢复转发 |
| `permitopen` 匹配 | **字面**匹配，`localhost:8347` 与 `127.0.0.1:8347` 是两条，客户端写哪个都要能对上 |
| 越权转发 | 客户端侧**不会**报错（`-L` 是惰性建连），服务端在真正有连接进来时才回 `administratively prohibited: open failed` |
| `command="/bin/false"` | 带命令的 ssh 退出码 1、无输出 |
| `[::1]:8347` | 写了也不通——服务只监听 IPv4 回环，与配置无关 |

> 测试这一条要**真发一次 HTTP 请求**才触发建连，光看 `ssh` 进程活着判断不出是否被 `permitopen` 拦了。

NAT 之后的机器没有公网入口时，这条隧道**建立不起来**——这是网络条件，不是代码问题。
需要公网可达入口（端口映射或公网跳板机），或者换一条自带穿透的通道。

## 启动浏览器的三个坑（2026-11-22 实测）

1. **uid 必须是 1000**：WorkBuddy sandbox 在 user namespace 里把 uid 映射成 0，Chrome 直接报
   `Running as root without --no-sandbox is not supported` 起不来。`opensession-open` 检测到 uid 0 时
   自动套一层 `unshare --user --map-user=1000 --map-group=1000`。
2. **必须独立 user-data-dir**：用默认 profile 启 `--app` 会被已运行的 Chrome 实例吞掉，
   退化成普通标签页（静默，无报错）。脚本固定用 `~/.cache/opensession-chrome`。
3. **必须 `--disable-gpu`**：容器/root 环境 GPU 初始化崩（`exit_code=8704`、`MESA: Failed to query drm device`），
   不加会导致进程活着但没有窗口。

> 另外：从 WorkBuddy 的 Bash 会话里启动的 GUI 进程会随命令返回被清理掉。
> 日常请点**左侧导航栏图标**或**桌面图标**，那是在你自己的桌面会话里跑，不受这个限制。

## 重写历史为什么删不干净（2026-11-27 实测）

`git filter-branch` 改完作者信息、force push 之后，从远端仍能 `git fetch <旧SHA>` 拿到旧提交。
根因不在分支，而在 **GitHub 给已合并 PR 永久保留的 `refs/pull/N/head`**。

实测结论：

| 尝试 | 结果 |
|---|---|
| `git push origin --delete refs/pull/1/head` | `deny updating a hidden ref` |
| REST `DELETE /repos/…/pulls/1` | 404（**GitHub 没有删除 PR 的端点**） |
| GraphQL | 只有 `closePullRequest`，没有 `deletePullRequest` |
| 等 GitHub 自动 GC | 无效，只要 PR 在，ref 就一直在 |

**只要有一个提交是某个已合并 PR 的祖先，整条旧链就被这个 ref 撑着，永远可被匿名下载**——
包括 `GET /commit/<sha>.patch`，它会把 `From: 真实姓名 <公司邮箱>` 原样吐出来，不需要登录。

唯一的彻底解法是**删库重建**（`tools/rebuild-remote-repo.sh`）：

1. 网页 Settings → Danger Zone → Delete this repository
2. 新建同名空库（**不要**勾 README / .gitignore / license，否则多一个初始提交）
3. `bash tools/rebuild-remote-repo.sh <owner/repo>`

代价：star 数、创建时间、PR/issue 记录清零。所以**发布前先想清楚**——
一旦推了带真实邮箱的提交并开了 PR，再改就只剩删库这条路。

> 顺带两个坑：① 细粒度 PAT 不能建个人仓库、也改不了仓库设置（403），
> 删库建库这类操作必须用经典 token（勾 `repo` + `delete_repo`）或网页手动做；
> ② 删库前务必确认能建回来——`POST /user/repos` 先用一次性库试，别删完才发现没权限。

## 目录结构

```
opensession/
├── opensession-server.js   入口：起 HTTP 服务 + 自动开浏览器
├── opensession-cli.py      早期 Python 原型（已废弃，不被任何代码引用，仅作历史留存）
├── opensession-web.py      同上：Python 原型时代的 Web 版
├── install.sh              Linux 安装（systemd + .desktop + 左侧栏固定）
├── install-mac.sh          macOS 安装（launchd LaunchAgent + .app + .icns）
├── install.ps1             Windows 安装（启动文件夹 + .lnk + 隐藏窗口启动器）
├── push-to-github.sh       一键推送（自动选 SSH(443)/HTTPS，见文件头注释）
├── LICENSE                 MIT
├── assets/
│   ├── opensession.ico         Windows 图标（16→256 七种尺寸）
│   ├── opensession.icns        macOS 图标（icp4…ic10，含 1024）
│   └── opensession-256.png     文档用大图
├── tools/
│   ├── make-icon.py            从零生成 ico / icns / png（PIL，4× 超采样抗锯齿）
│   ├── tunnel-client.sh        客户端侧 SSH 隧道脚本（另一台设备访问本机用，见下节）
│   ├── import-magpie.js        从 magpie 导入供应商与模型（幂等，可反复跑）
│   ├── codex-untie-provider.py 解绑 codex 会话钉死的 provider，改跟随配置默认
│   └── rebuild-remote-repo.sh  删库重建后重推干净历史（发布前体检 + 远端复查）
├── bin/
│   ├── opensession-service     服务 wrapper：探测 node、补 PATH 与运行时环境、exec server
│   ├── opensession-open        开窗口：探活 → 拉起 → Chrome 独立大窗口（Linux）
│   └── opensession-open.ps1    同上，Windows 版（Chrome/Edge --app）
├── lib/
│   ├── config.js               常量（端口、缓存时长、超时、注入前缀、CONFIG_DIR）
│   ├── platform.js             平台差异层：命令定位（PATHEXT）、.cmd 转发、开 URL
│   ├── utils.js                通用工具（walk / readLines / forEachLine 流式逐行 / 文本提取 / 标题清洗）
│   ├── cwd.js                  工作目录归一化（`~` / 相对路径 / 尾斜杠）+ 存在性校验
│   ├── static.js               静态资源服务（public/ 下的 html、css、js，ETag 304 协商）
│   ├── router.js               HTTP 路由总入口（按域分发到 api/*，见「HTTP 接口」）
│   ├── api/                    路由按域拆分
│   │   ├── sessions.js             会话浏览（列表/正文/导出/模型/搜索/删除/回收站/线程注解 /api/threads/*）
│   │   ├── run.js                  会话执行（新建/终端恢复/嵌入对话 SSE/移交简报/占用查询/关闭接管/未关闭会话统计）
│   │   ├── worktree.js             Worktree 隔离（审查/回流/删除保护/fan-out/生命周期清理）
│   │   ├── cockpit.js              指挥看板聚合数据（GET /api/cockpit，四层信息密度卡片）
│   │   ├── providers.js            Provider CLI 配置（/api/providers*）
│   │   ├── rooms.js                会话室（群聊）+ 黑板 + 飞书/Lark 桥
│   │   ├── peer.js                 对等协作：入站 /api/peer/* + 本机管理域 /api/peers/*
│   │   ├── misc.js                 杂项（文件预览/目录浏览/待办/用量）
│   │   └── helpers.js              json / body 解析（强制 JSON）/ 来源同源校验 / 会话文件校验
│   ├── sessions.js             会话聚合 + 5 秒缓存
│   ├── search.js               全文搜索：跨会话搜正文 + 思考，按 mtime+size 缓存解析结果
│   ├── trash.js                删除：路径白名单校验（跨平台共用）+ 平台分派
│   ├── trash-linux.js          freedesktop 回收站实现
│   ├── trash-mac.js            macOS 废纸篓（~/.Trash）实现
│   ├── trash-win.js            Windows 系统回收站实现（Shell API）
│   ├── models.js               模型 / 思考强度目录（10 分钟缓存）
│   ├── exporter.js             Markdown 导出
│   ├── handoff.js              会话移交：任意会话 → 自包含交接简报（跨工具续接）
│   ├── occupancy.js            resume 前占用检测（lsof 查会话文件/写锁句柄）+ 未关闭会话三路反扫（ps/lsof/cwd，含插件锁展开）
│   ├── threadmeta.js           线程元数据：置顶 / 归档 / Snooze 定时唤醒（threads.json，文件是真相源，只存注解）
│   ├── providers.js            Provider CLI 配置：bin/args/env + shadow home 多账号（两处消费点：embed spawn / terminal cmd）
│   ├── board.js                全局共享记忆库（黑板）：跨房间 KV，seq 水位增量投喂
│   ├── todos.js                跨会话待办提取（启发式扫描 assistant 正文）
│   ├── usage.js                token 用量矩阵（会话文件 usage 行 + 网关用量两路聚合）
│   ├── worktree.js             git worktree 生命周期 + diff 审查 + 回流 + fan-out + merged/不活跃判定与清理（prune + 定时巡检）
│   ├── fileview.js             本地文件预览：路径解析（含 :行号）、按行取窗口、编辑器定位
│   ├── terminal.js             终端启动统一入口（命令模板 + 平台选择）
│   ├── terminal-linux.js       Linux：终端候选 + sandbox DBus 修复 + /proc 探环境
│   ├── terminal-mac.js         macOS：写 .command + open（跟随默认终端）
│   ├── terminal-win.js         Windows：start + 临时 .cmd（绕开引号转义）
│   ├── ssrf.js                 URL/IP 安全校验（协议/凭据/元数据段永拒/DNS 重绑定钉 IP）——对等协作出站防线
│   ├── scanners/                五处会话目录扫描
│   │   ├── claude.js               ~/.claude/projects/**/*.jsonl
│   │   ├── codex.js                ~/.codex/sessions/**/*.jsonl
│   │   ├── pi.js                   ~/.pi/agent/sessions/**/*.jsonl
│   │   ├── dsh.js                  ~/.dsh/sessions/**/session.v4.jsonl.zstd（多帧 zstd）
│   │   └── hermes.js               ~/.hermes/webui/sessions + ~/.hermes/sessions
│   ├── zstd.js                  多帧 zstd 解压（Node 内置只解第一帧，见下文）
│   ├── parsers/
│   │   └── index.js                正文解析 → 统一消息结构 {role,time,text,tool,think,toolFull?}
│   ├── embed/                   页面内会话（恢复 / 新建，SSE 流式）
│   │   ├── index.js                SSE 骨架 + 子进程生命周期（runAgentTurn）
│   │   ├── runs.js                 回合注册表：回合与连接解耦，事件带 seq 进缓冲，断线 attach 续播
│   │   └── adapters/            各工具的参数拼装与输出解析
│   │       ├── claude.js               stream-json 逐行解析 text 块
│   │       ├── codex.js                prompt 走 stdin（`-`），stdout 直接转发
│   │       ├── pi.js                   按行流式（防 UTF-8 截断）
│   │       └── dsh.js                  NDJSON：session / text / status / final，消息走 stdin（`-`）
│   ├── groupchat/               多 Agent 会话室（群聊）
│   │   ├── store.js                房间落盘 ~/.config/opensession/rooms/<id>.json（600）
│   │   └── engine.js               串行泵调度 + 成员回合（本地 runAgentTurn / 远程 peerClient）+ 互@链式
│   ├── feishu/                  飞书 / Lark 群聊桥
│   │   ├── bridge.js               WSClient 长连接收发 + 绑定路由 + 防回环
│   │   └── store.js                凭据与绑定关系 ~/.config/opensession/feishu.json（600）
│   ├── peer/                    跨设备对等协作
│   │   ├── store.js                本机身份 + 入站令牌 + 已配对对端 ~/.config/opensession/peer.json（600）
│   │   ├── auth.js                 恒定时间令牌比较 + allowLocalTurn 开关
│   │   └── client.js               出站 SSE 回合客户端（断线查 status → attach 续播）
│   └── gateway/                 本地 AI 网关（供应商池 + 协议翻译，见「网关」一节）
│       ├── store.js                供应商 / 路由组 / 设置 / 用量；按 mtime 重读
│       ├── translate.js            canonical(OpenAI Chat) ⇄ chat / responses / anthropic
│       ├── proxy.js                转发 + 流式状态机（幂等收尾、usage 合并、SSE 分帧）
│       ├── agents.js               写 claude / codex / pi / dsh / hermes 配置（备份 + 形状校验 + 还原）
│       ├── yamlEdit.js             零依赖 YAML 行编辑（保注释与缩进）
│       └── api.js                  /api/gw/* 管理接口
├── test/
│   └── security.test.js        安全回归测试（40 条断言，node:test 零依赖；npm test）
└── public/                      前端
    ├── index.html               骨架
    ├── app.css                  样式
    ├── room.css                 群聊/会话室/对等协作视图样式
    ├── tools.css                会话增强面板（worktree / 待办 / 用量页签）样式
    ├── gateway.css              网关全屏视图样式（桌面/900/640 三档）
    ├── favicon.svg              图标的唯一设计源（桌面/ICO/ICNS/PWA 全从这里派生）
    ├── manifest.webmanifest     PWA 清单：装成独立 App 时用
    ├── sw.js                    service worker，不缓存任何内容（只为满足可安装条件）
    ├── icons/                   icon-{32,48,128,192,256,512}.png，由 tools/make-icon.py 生成
    └── js/
        ├── state.js             全局状态 + 格式化工具（含平台相关文案）
        ├── toolsdef.js          工具清单单一来源（新增/下线工具只改这里）
        ├── tools.js             会话增强面板骨架（worktree 页签内容由 wt.js 接管，provider 页签由 providers.js 接管）
        ├── wt.js                Worktree 全功能域：总览 / diff 抽屉 / 回流 / fan-out / 批量清理卡片
        ├── providers.js         Provider 配置页签：bin / args / env / shadow home 克隆与移除
        ├── threads.js           线程管理：置顶 / 归档 / Snooze 弹层菜单、唤醒回执
        ├── opened.js            未关闭会话面板：统计、逐条关闭、☰ 菜单徽标轮询
        ├── cockpit.js           指挥看板：多会话卡片流（状态 / 最近动作 / git / tokens）
        ├── gateway.js           网关五个页签：供应商（含获取模型勾选面板）/ 路由组 / Agent 指向 / 用量 / 接入
        ├── roomchat.js          群聊前端：房间列表 / 时间线 / 成员（含远程成员）/ 黑板 / 飞书桥 / 对等协作面板
        ├── md.js                轻量 Markdown 渲染（零依赖，先转义再解析）
        ├── list.js              左侧列表：筛选、统一分页、分组渲染、全局刷新
        ├── search.js            全文搜索：模式切换、防抖、结果片段、命中定位
        ├── del.js               删除：确认弹窗、多选批量、回收站交互
        ├── chat.js              右侧正文：Markdown 消息渲染（全文不分页）、顶部操作
        ├── peek.js              文件预览弹窗：文本 / 图片 / 目录、行号定位、编辑器打开
        ├── embed.js             页面内会话：输入栏、自绘下拉、SSE 收发、断线 attach 续播、早期 created 自动切页、liveCards 切走现场挂回、drafts 草稿保留、占用预检横幅+锁发送、turnErrs 回合失败常驻横幅、关闭接管弹窗
        ├── outline.js           提问导航（大纲）：只列用户提问，点击/Alt+↑↓ 跳转
        ├── newmodal.js          新建会话弹窗（终端 / 页面内两条路径）
        ├── dirpicker.js         工作目录选择器（/api/browse 列子目录；openDirPicker(inputId) 泛化，新建会话 / Fan-out / 新建群聊三处复用）
        ├── palette.js           Ctrl+K 命令面板（模糊搜会话，Enter 打开 / Alt+Enter 分屏）
        ├── navstack.js          手机档导航栈（History API 哨兵，返回键逐级关层）
        └── main.js              入口装配（含 ?tool=&q=&full= 预置筛选、平台信息拉取）
```

## 响应式：手机 / 平板（2026-11-27）

原先侧栏写死 `width: 400px; min-width: 280px`，CSS 里**一个尺寸断点都没有**。
实测 390px 手机上 `#side` 直接吃满整屏，`#main` 被挤到 `width: 0`，
且 `scrollWidth 417 > clientWidth 390` 出现横向滚动条 —— 正文完全不可见。

三档设计（`public/app.css` 末尾）：

| 断点 | 做法 |
|---|---|
| `≥901px` | 原样不动（桌面零回归是硬要求） |
| `641–900px` | 侧栏 `400→280`，`#stats` 降两列，顶栏按钮降为图标 |
| `≤640px` | 抽屉式：列表全屏，`#main` `position:fixed` + `translateX(100%)`，选中会话时 `html.m-view` 让它滑入 |

几个必须知道的点：

- **`html.m-view` 挂在根节点**，理由和 `.side-collapsed` 一样：`#main` 内容反复整体重绘，
  状态类放在比它高的节点才不会被冲掉。
- **手机档复用已有的折叠机制**：`html.side-collapsed` 在 `≤640px` 下被强制复位
  （`margin-left: 0`），否则桌面留下的折叠偏好会让列表也不可见。
- **跨档缩放两个方向都要处理**，只做一边会留 bug：
  手机→桌面若不 `applyMobileView(false)`，`translateX(0)` 残留但 CSS 已不 `fixed`，正文盖住列表；
  桌面→手机若不回落到列表态，`#main` 立刻被推出屏外，用户看到「点了会话正文不见了」（实测 `mainLeft=390`）。
- **`code.ic` 加 `overflow-wrap:anywhere`**：`white-space:break-spaces` 只管空格，
  长命令 `adb logcat -v threadtime -s WakeFirstFrame...` 实测撑到 447px 被裁。
- **🔴 表格千万别加 `display:block`**：那会打回块级布局，单元格失去宽度约束，
  配上 `anywhere` 后 `first_window_frame_after_display_on` 被折成每行 5 个字符。
  正确做法是 `.tablewrap` 已有的 `overflow-x:auto` + 单元格 `nowrap`。
- **`#backbtn` 只在 `≤640px` 且 `m-view` 时 `display:inline-block`**，
  桌面/平板的 DOM 里有这个节点但 `display:none`，不影响顶栏按钮换行节奏。
- `body { height: 100dvh }` 兜 iOS 地址栏吃高度；`-webkit-overflow-scrolling:touch` 给抽屉滑动加惯性。

### 筛选区折叠（手机档）

手机上「统计三行 + 工具 chip 两行 + 时间 chip 一行」合计近 200px，
`#list` 在 390×844 上只剩 3 条可见。改成默认收起，只留一行 `#fbtn`：

- 状态挂 **`html.f-open`**（同理，列表会重绘，状态类必须在更高层）；默认收起且**不写 localStorage**
  —— 每次进来都是收起态，符合「筛选是低频操作」。
- **`#filters` 桌面端是 `display:contents`**：三个子块（`#statsrow` / `#typebar` / `#timebar`）
  照旧作为 `#side` 的 flex 项参与排布，加这层外壳等于没加，桌面布局逐像素不变
  （实测 901/1024/1280/1440/1600/1920 六档 `top` 全部与改前一致）。
  只有「`≤900px` 且高度 `≤480px`」的横屏矮屏才把外壳变成真盒子：`max-height:40dvh` + 内部滚动。
- **摘要 `#fbtsum` 在一次 `renderList()` 里统一刷新**（类型 / 时间 / 搜索词三条路径全覆盖），
  不在每个 setter 里各补一行 —— 漏一处就会出现「列表变了、按钮没变」。
- **展开时 `#statsrow` 才换行**：否则 `#fbtn` 的 `flex:1` 会把统计挤到 120px，
  网格里的 `DeepSeek 21` 被 ellipsis 成 `DeepSee…`，等于白展开。
- **🔴 横屏矮屏必须封顶筛选区高度**：640×360 实测展开后 `#list` 高度被压到 **0**，
  列表整片消失（`#filters` 换 `display:block` 后保住 120px）。

交互实测（390px）：选 7 天 → 摘要 `7 天`；搜索 `hello` → `7 天 · "hello"`；清空回落；
多选与折叠互不干扰；进正文后 `Esc` 回列表，`f-open` 保留；390→700→390 双向无损；刷新后回到收起态。

验证覆盖 360 / 390 / 414 / 768 / 834 / 1024 / 1280 / 1440 / 1920 九档：
全部 `scrollWidth === clientWidth`（无横滚）、0 控制台错误、返回键显隐符合预期。

## 顶栏与菜单收拢（2026-11-27）

功能一路加下来，会话正文顶栏平铺了 **7 个按钮**（命令 / Markdown / 刷新 / 复制命令 /
导出 MD / 页面内恢复 / 终端恢复），合计 `697px`。实测 1024px 窗口正文只有 `624px`，
`info` 被压到 `256px`——路径截成 `/media/liu/source/download/0179...`，恢复命令也看不全，
顶栏还被挤成 **4 行 112px**。

现在收成「两个高频开关 + 一个溢出菜单 + 一个主操作」：

| 位置 | 内容 |
|---|---|
| 常驻 | `⚙ 命令N`（工具调用开关，带数量）、`M↓ Markdown`、`⋯`、`▶ 终端恢复会话` |
| `⋯` 菜单 | 刷新本会话 / 复制恢复命令 / 导出 Markdown / 页面内继续对话 |

按钮合计降到 `270px`，1024px 下 `info` 回到 `328px`，顶栏稳定一行 `65px`。

几个必须知道的点：

- **三段式文案降级**：`#mdbtn` / `#resumebtn` 内部是 `.btnlong` + `.btnhalf` 两个 span。
  `btnhalf` **默认必须 `display:none`** —— 两个 span 同时存在会渲染成
  「▶ 恢复 终端恢复会话」（1500px 实测过）。断点：`<1280` 丢全称留「恢复」，
  `<1000` 只留图标，完整含义靠 `title` / `aria-label` 兜住。
- **`<1280` 同时套平板档的紧凑规格**（`padding:5px 10px; font-size:12.5px`）。
  只降文案不降内边距的话，901–1100 这一段（正文只剩 500–700px）仍会撑成 4 行。
- **菜单要夹进视口**：默认右对齐到 `⋯`，但手机上 `⋯` 不在行末（后面还有终端恢复），
  右对齐会让 `178px` 的菜单左侧探出（390px 实测 `left=-22`）。`clampBarMenu()`
  打开时实测一次矩形，越界就翻到另一侧、两侧都放不下就贴边并限宽。
  测量前**必须先清掉上次的 `left/right`**，否则量到的是被挤压后的样子，越修越偏。
- **菜单用 document 级监听关闭**：`#bar` 每次重绘都会重建菜单节点，
  监听挂在 `document` 上用 `closest("#bmwrap")` 判断，重绘后依然有效，不依赖元素引用。
- **侧栏标题栏同步收拢**：`834` 平板档侧栏收窄到 280 后，标题 39px 被压成竖排
  （`h1` 高 50px，「OpenSession」一个字母一行）。品牌名包 `.brand`（可 ellipsis）、
  平板档把「新建会话」降成 `＋`、图标按钮内边距收到 `4/7`，标题拿回 121px；
  `<900` 再把 📜 图标整块丢掉。手机档侧栏铺满整屏，反而把「新建会话」文字放回来。
- **手机档 `#backbtn` 与 `info` 同行**：原来是 `info{flex:1 1 100%}`，
  返回键自己白占一行，顶栏 132px。改成 `html.m-view #bar .info{flex:1 1 calc(100% - 64px)}`
  后 97px，正文多出一整段。

九档尺寸（360/390/414/640/768/834/1024/1280/1500/1920）全部 `scrollWidth === clientWidth`，
0 控制台错误。菜单四项逐一点击验证：刷新提示「已刷新 · N 条消息」、复制提示「已复制」、
页面内继续能开能关且菜单文案跟着变、点别处与 Esc 都能收起。

## 正文渲染与刷新

**Markdown**：正文默认走 `public/js/md.js` 渲染（零依赖，不引 CDN，断网可用）。支持标题、粗体 / 斜体 / 删除线、行内代码、围栏代码块（右上角带复制按钮）、有序 / 无序列表（可嵌套）、引用、表格（含列对齐）、分隔线、链接。

安全做法是**先整体转义 HTML，再解析 Markdown 语法**，且链接只放行 `http(s)` / `mailto`，所以会话正文里的 `<script>`、`onerror=`、`javascript:` 都只会当文本显示。代码块与链接的 HTML 用占位符暂存，避免 `target="_blank"` 里的下划线被斜体规则误伤。

顶栏的 `M↓ Markdown` 按钮可一键切回纯文本（保留原始换行缩进），方便看被误解析的原始内容。
窄窗口下按钮只显示 `M↓`，完整含义在 `title` / `aria-label` 里（见上一节「顶栏与菜单收拢」）。

顶栏的 `⚙ 命令` 按钮控制正文里是否铺出工具调用（默认关闭，按钮上的数字是调用次数）。工具调用默认不渲染是 2026-11-25 的改动，原因与实现见下面「工具调用折叠」。

**刷新**：两处。

| 位置 | 作用 |
|---|---|
| 左上标题栏 `↻` | 重取会话列表，同时重读当前打开的会话；会话若已被外部删除会提示并回到空白页 |
| 正文顶栏 `⋯ → ↻ 刷新本会话` | 只重读当前会话文件，保留所在页码 |

## 新建会话：两条路径

弹窗（`＋ 新建会话`）里有三个字段：工具、工作目录、第一条消息。底部两个按钮对应两种创建方式：

| 按钮 | 行为 | 适用 |
|---|---|---|
| **⚡ 页面内创建** | 不弹终端，本页里直接跑第一条消息；跑完自动把这个新会话接进列表并打开，可以接着在输入栏里继续聊 | codex / claude / pi / dsh |
| **启动终端** | 打开系统终端跑交互式 CLI，之后的对话在终端里进行 | 五家都行（含 hermes） |

页面内创建时「第一条消息」必填——CLI 的 `-p` / `exec` 是一次性调用，没有 prompt 起不来。终端方式会忽略该字段。

hermes 会话是只读存储，没有页面内适配器，选中它时「页面内创建」自动禁用并给出原因。

### 三家 CLI 各自的「新建」方式

都是实测确认的，差异不小：

| 工具 | 命令 | 怎么拿到新会话 id |
|---|---|---|
| claude | `claude -p --output-format stream-json --verbose --session-id <uuid>` | uuid 由服务端生成后显式传入；`system/init` 事件也会回带，用作兜底 |
| codex | `codex exec --json --skip-git-repo-check -` | 必须加 `--json`：纯文本模式没有 id；JSONL 首行 `thread.started.thread_id` 就是 |
| pi | `pi --session <指定文件路径> -p` | 文件路径自己指定，id 从文件名尾部 uuid 取 |

落盘后按 id 反查文件：claude 在 `~/.claude/projects/**/` 找 `<uuid>.jsonl`；codex 在 `~/.codex/sessions/**/` 找文件名含 thread_id 的 `rollout-*.jsonl`；pi 路径本来就是自己给的。CLI 退出与文件写完之间有延迟，所以轮询约 10 秒（间隔递增退避，不是固定 100ms —— codex/claude 的 `locate()` 是 walk 整个 sessions 目录，定频扫纯属浪费）。等不到也照常把 id 返回，前端会再补偿重试一轮，最后给出「已创建但列表待同步」的可操作收尾。

### 工作目录校验（两种创建方式一致）

- **新建**：目录必须真实存在且是目录，否则直接报「工作目录不存在或不是目录：xxx」，**不会**退回 `$HOME` 静默建会话。目录打错却毫无提示、把会话建到用户没指定的地方，比报错更糟。
- **恢复**：目录可能已被外部删除，此时退回 `$HOME`，让 CLI 至少能起来。

**📁 文件夹选择器（三处入口，2026-12-09）**：新建会话、Fan-out 并行对比、新建群聊的「工作目录」输入框旁都有 📁 按钮，点开目录浏览器（`public/js/dirpicker.js`，后端 `/api/browse` 只列子目录），逐级进入后「选择此目录」回填输入框——不用手敲路径。`openDirPicker(inputId)` 接受目标输入框 id（缺省 `new-cwd`），`dirState.target` 记住回填目标，三处共用一个 `#dirmodal`。🔴 `#dirmodal` 的 z-index 必须高于宿主弹窗（`#fanmodal` 55 / `#roommodal` 60 → 提到 70），否则从 Fan-out / 群聊里唤起会被压在下面看不见。

路径统一先过 `lib/cwd.js` 的 `normalizeCwd()` 再校验。**`~` 是最容易踩的坑**：Node 的 `fs.statSync("~")` 不做 shell 展开，`~` 只是一个普通文件名，于是「填 `~` → 报目录不存在」看起来就像新建失败了。所以这里显式处理：

| 输入 | 解析成 |
|---|---|
| `~` / `~/` / `  ~  ` | `$HOME` |
| `~/work` | `$HOME/work` |
| `opensession` / `./docs`（相对路径） | `$HOME/opensession`（按**主目录**解析，不按进程 cwd —— 后者用户看不见） |
| `/a/b/` / `/a//b` | `/a/b`（尾斜杠与重复分隔符收敛；dsh 的会话目录名是 cwd 转义来的，`/a/b/` 与 `/a/b` 会得到两个不同目录） |
| `"/a/b"`（带引号） | `/a/b`（从终端复制路径常带引号） |
| `C:\Users\x` / `\\wsl\x` | 原样保留（非 POSIX 路径，交给存在性校验报错） |

解析后仍不存在时，错误提示会把「原写法 → 实际解析路径」一起回显，否则用户看到 `/home/you/opensession` 完全猜不到是我们按主目录展开了相对路径。

### 页面内创建的失败与并发行为

- 创建失败（CLI 报错 / 没回 id）时：徽标变红显示「未创建」，聊天区给出失败原因和下一步建议，不会留在「新建会话中」的假状态。
- 一次只允许一个创建流；重复点击提示「上一个会话还在创建中」。
- 创建期间如果用户点开了别的会话，跑完**不会**把他强行拽到新会话，只 toast 提示「已创建，可在左侧列表点开」。
- 页面内恢复同理：流没跑完就切走，回复仍写入原会话文件，但不会覆盖当前正在看的会话。

**pi 的会话目录名**不要按「非字母数字全换 `-`」去猜。实测规则是去掉首尾分隔符、把中间分隔符换成 `-` 再包一对 `--`：

```
/home/you/proj/x                                  → --home-you-proj-x--
/home/you/a/b.c/.tmp/pi-test                      → --home-you-a-b.c-.tmp-pi-test--
```

注意 `.` 原样保留（上面第二例的 `b.c` 没被换成 `b-c`）。按「非字母数字全换 `-`」算会
得到 `---home-you--a--...--` 这种多出前缀横线的目录，pi 自己以后扫不到。

### 为什么 codex 新建用 `--json`

`--json` 输出是事件流，粒度是「整条消息」而不是逐字增量：

```jsonl
{"type":"thread.started","thread_id":"01a20658-..."}
{"type":"item.completed","item":{"type":"error","message":"Codex is ignoring 1 unrecognized configuration setting..."}}
{"type":"item.completed","item":{"type":"agent_message","text":"你好"}}
{"type":"turn.completed","usage":{...}}
```

比恢复模式粗（恢复模式是纯文本逐字流），但能拿到 id，且边跑边显示。`item.type==="error"` 里有一类是配置告警（`Codex is ignoring ...`，本机 `~/.codex/config.toml` 里 `disable_response_storage` 已废弃就会连报两条），不影响本次回答，会以 `⚠` 抖在正文前面误导人，所以按前缀过滤掉了。

## DeepSeek Harness（dsh）

### 会话存储

```
~/.dsh/sessions/--<cwd 转义>--/session-<uuid>/session.v4.jsonl.zstd
                                              session.lock
```

一个会话是**一个目录**、里面两个文件：`session.v4.jsonl.zstd`（正文）和 `session.lock`。
目录级回收站就是为它加的（见「删除会话」）。

### 多帧 zstd：Node 内置只解第一帧

这是接 dsh 时最大的坑。dsh 每追加一批事件就往文件尾**压一个新帧**拼上去，所以一个
143KB 的文件里可能有 6 个独立帧。而 Node 的 `zlib.zstdDecompressSync` **只输出第一帧**：

```js
zlib.zstdDecompressSync(fs.readFileSync(f))   // 143768 B → 169 B（丢 99.9%）
zstd -dc f                                     // 143768 B → 718562 B（正确）
```

`decompressStream` 也一样，只吐第一帧就 end。所以 `lib/zstd.js` 自己按 RFC 8878 解析帧边界，
逐帧解压再 `Buffer.concat`。

帧头解析要点（按顺序读）：

| 字段 | 长度 | 说明 |
|---|---|---|
| Magic | 4 | `28 B5 2F FD`；`50 2A 4D 18`–`5F 2A 4D 18` 是可跳过帧（skippable frame） |
| Frame_Header_Descriptor | 1 | bit7-6 FCS 长度标志、bit5 singleSegment、bit2 是否带 checksum、bit1-0 字典 ID 长度 |
| Window_Descriptor | 0/1 | singleSegment=1 时不存在 |
| Dictionary_ID | 0/1/2/4 | 由 FHD bit1-0 决定，本场景恒为 0 |
| Frame_Content_Size | 0/1/2/4/8 | 由 FHD bit7-6 与 singleSegment 组合决定 |
| Block 循环 | — | 每块 3 字节小端头：bit0 last、bit1-2 type、bit3-23 size |

**Block 的 RLE 例外**：`type=1` 时 `Block_Size` 是**解压后**长度，但块内实际只有 **1 字节**数据。
指针按 `size` 前进会立刻跑到帧外，表现为「第二帧 magic 对不上」。正确前进量是 `type===1 ? 1 : size`。
这个 bug 一开始让我以为多帧解析失败，实际是 RLE 块算错。

**尾巴容错**：会话是追加写的，末尾常留半个帧。解析失败就停在最后一个成功位置，
已解出的内容照常返回——不能因为尾巴不完整就让整条会话读不出来。

验证方式：把 `decompressAll` 的结果与 `zstd -dc` 的输出做 `Buffer.equals` 比对，29/29 逐字节一致。

### 思考过程（thinking / reasoning）

统一消息结构里的 `think` 字段。各家存法不同，提取位置也不同：

| 工具 | 位置 | 备注 |
|---|---|---|
| claude | `message.content[].type === "thinking"` → `.thinking` | 最完整 |
| pi | 同上 | 历史会话完整；**实时流拿不到**（见下节） |
| hermes | `message.reasoning_content` | 推理模型才有 |
| codex | `payload.reasoning.summary[].text` | `content` 是加密的（`encrypted_content`），实测 2160 条 reasoning 里 0 条可读 content；`summary` 只有要点，中位数 35 字 |
| dsh | `message.content[].type === "reasoning"` → `.text` | 明文完整。**2026-11-23 更正**：早前记为「dsh 没有」是错的，那次只抽查了没开思考强度的会话 |
| claude（旧版） | 正文里的 `<think>…</think>` 标签 | 早期 CLI 把思考直接写进 text 块，新版本不再这样写，但老会话不会重写。见下方第 0 条 |

四个实现点：

0. **内联 `<think>` 标签要先剥**（`stripInlineThink`）。不剥的话页面上会直接显示
   `<think>` 字样，那一大段英文推理被当成正文，把真正的回答挤到下面。
   🔴 **标签会跨消息**：实测 58 条含标签的消息里只有 8 条成对闭合，其余是
   「这条结尾开、下一条才关」，所以状态必须跨消息携带（`state.inThink`），
   不能逐条独立判定。也有孤立 `</think>` 自成一条消息的情况，直接丢弃整条。
   标签名有 `<think>` / `<thinking>` 两种写法。
1. **纯思考消息要合并**。claude / pi 常把「只想不答」的 assistant 写成独立一行
   （实测 claude 1436 条含 thinking 的消息里有 871 条没有 text 也没有 tool）。
   直接铺开就是一堆空壳卡片，所以 `mergeThink()` 把它们攒起来并到**后面第一条**
   有正文或工具的 assistant 上（时序上思考在前、回答在后）。后面紧跟用户提问因而
   并不过去的，才留作独立的折叠卡片，内容不丢。
2. **前端用原生 `<details>`**，默认没有 `open` 属性 = 默认折叠。不用自绘，
   键盘和读屏天然可用，展开状态也不用自己维护。
3. **思考单独限长**（`MAX_THINK_CHARS = 20000`，与正文同档）。实测单块最长
   56290 字符、单会话累计 774KB；不做上限会让 `/api/session` 响应过大。

⚠️ 折叠时内容仍在 DOM 里，但浏览器内查找（`window.find`）**搜不到**，
必须展开后才能命中——注释里别写成「Ctrl+F 能搜到」，这是实测否掉的。

### 页面内实时思考（2026-11-23）

历史会话的思考是折叠的；**页面内实时对话时反过来 —— 思考块边收边写、默认展开，
流结束后自动收起成一行摘要**。这个差异是有意的：等待期间用户需要看见"它在想什么"。

后端多一条 SSE 通道 `{t:"think", s}`，与正文的 `{t:"delta", s}` 严格分开。
混在一条通道里，思考内容就会被当成正式回答渲染出来，所以各 adapter 都走
`ctx.emitThink()`，绝不能用 `ctx.emit()`。

四家实时能给的东西差别很大（2026-11-23 全部实测，`node` 直接跑 adapter 验证）：

| 工具 | 实时思考 | 细节 |
|---|---|---|
| claude | ✅ 完整明文 | `assistant.message.content[]` 里 `{type:"thinking",thinking:"…"}`，无需额外参数 |
| dsh | ✅ 完整明文 | `{"type":"thinking","text":"…"}` 一行一增量 |
| codex | ❌ 摘要已停导（2026-12-09 起） | 历史上加 `-c model_reasoning_summary=detailed` 能给一句摘要标题；**现上游各家（codex-for-me / muze / rsu 同步生效）把 reasoning 改成 `"summary":[], "encrypted_content":"gAAAA…"`**——模型仍在推理（`reasoning_output_tokens` 几百），但明文摘要恒空，CLI 参数救不回来。终态兜底发「思考了 N 个推理 token」一句 |
| pi | ❌ 拿不到 | 有 `thinking_start/end` 事件，但 `thinking` 恒为空串，真内容在 `thinkingSignature.encrypted_content` 里（加密）。代码已接住非空值，换 provider 可能就是明文 |

🔴 **codex 恢复模式从纯文本改成了 `--json`**。原先是纯文本直通、正文逐字流式；
但纯文本模式完全不吐 reasoning，codex 会话就永远没有思考。实测
`codex exec resume --json <id> -` 回带的 thread_id 与原会话一致，可以安全切换。
代价是正文按 `item.completed` 整段到达、不再逐字出现 —— 别误判成"流式坏了"。

🔴 **2026-12-09 上游变更实录**：`~/.codex/sessions` 全量扫描，12-08 及以前的
rollout 每条 reasoning 都带非空 `summary`，12-09 10:01 起全部为 0 条——不是
opensession 回归，VSCode 插件那边同样看不到。排查方法：`grep -c
'"summary":\[{' rollout文件`。若日后某家恢复导出，无需改代码，think 通道照常直播。

🔴 **等待期占位改为预建呼吸块（2026-12-09，BOSS 实报「思考过程没了」）**：
摘要停导后，恢复回合全程只剩一行静态「思考中…」，肉眼无法区分「在想但看不到」
和「功能坏了」。现在 `runEmbedStream()` 对**恢复回合**开场即调
`ensureThinkBox(bubble, "", "（推理中…）")` 预建带呼吸「进行中」标记的折叠块：
真收到增量照常覆盖；终态一条增量都没有则 `settleThink()` 摘掉占位块
（`dataset.placeholder` 识别，不能谎称推理过）。新建/分身**不预建**——那条路径
占位语义是「创建中」，多半卡在 CLI 启动/落盘而不是模型思考。

**占位块动画**（`public/app.css`，均为 CSS animation，JS 只加类/标记）：
`.think.live` 边框呼吸辉光 `thinkGlow`（走 box-shadow 不走 border，避免布局抖动）
+ 一次性入场 `thinkIn`；summary 里 💭 包 `<span class="temoji">` 做摇摆 `thinkFloat`
（必须包 span，emoji 文本节点无法单独选中）；`[data-placeholder] .tbody` 文字流光
`thinkShimmer`（background-clip:text，`color:transparent`——Chrome 下读
`computedStyle.color` 仍是原色，要看 `-webkit-text-fill-color`）；`.live[open] .tbody::after`
闪烁光标 `thinkCaret` 制造「还在写」的连续感（codex 增量整段到达不逐字）。
**增量到达即 `delete dataset.placeholder`**（consumeStream / repaintLive / settleThink
三处同步摘），流光与真实内容互斥；终态去 `live` 类后全部动画自然停止。
`prefers-reduced-motion` 全局开关在文件里已有，动效自动豁免。

前端实现（`public/js/embed.js`）：

- `ensureThinkBox()` 默认**懒建**：真收到 think 增量才插 `<details>`，
  所以 pi 这种拿不到明文的工具不会多出一个空框；恢复回合例外——开场预建占位（见上）。
- 收到 think 时**不能清空正文气泡**（`ensureThinkBox(bubble, live)` 传 live 进去）。
  实测 codex 会先到 `agent_message` 再到 reasoning，无脑清空会让已显示的正文闪没。
- `settleThink()` 收尾：一次性转 Markdown（流式期间是纯文本，边打字边解析会闪）、
  写字数、去掉 `live` 类、折叠。用户中途手动点过（`dataset.touched`）就不再自动折叠，
  尊重他的选择。
- `markSettled()` 必须同时摘掉**卡片**和**思考块**上的 `live` 类：
  卡片 `live` 是绿边框，思考块 `live` 是「· 进行中」的呼吸标记。漏摘会一直显示"正在跑"。
- 只有思考、没有正文时（模型想了但没答）：摘掉空正文气泡、**保留思考块**；
  两者都没有才删整张卡片。

### 正文解析

事件流是 JSONL，只取两类：

| 事件 | 取什么 |
|---|---|
| `user/message` | `data.content`，套 `dshStrip()` 去掉注入前缀；纯注入则丢弃 |
| `assistant/message` | `data.message.content` 里的 text 块与 `tool-call` 块 |

`step/start`、`turn/*`、`system/message`、独立的 `tool/call` 都是控制流或重复信息，跳过。

**注入前缀**（`DSH_INJECT_PATTERNS`，5 条）会被剥掉，否则每条用户消息开头都挂一段
`[Workspace::v1:…]` / `[OUT-OF-BAND…]`：

```
[Workspace::v1: /home/you/work]
[OUT-OF-BAND USER MESSAGE]
[CONTEXT COMPACTION …]
[PRIOR CONTEXT …]
[IMPORTANT: Background process …]
```

### 恢复与新建

| 场景 | 命令 |
|---|---|
| 终端恢复 | `cd <会话 cwd> && dsh --profile headless --session-id <session-uuid>` |
| 页面内恢复 | 同上，由 `lib/embed/adapters/dsh.js` 拉起，消息走 **stdin（`-`）** |
| 页面内新建 | `dsh --profile headless --json -`，从 `{type:"session",sessionId}` 拿 id |

**消息必须走 stdin，不能拼到命令行参数里**（2026-11-24 修正）。dsh headless 的位置参数就是任务文本，`-` 是它自己的 stdin 约定（`--help` 写着 "`-` reads stdin"）。原来把 message 直接 push 进 args，长消息撞内核单进程参数上限：实测 240KB 请求体 → `spawn E2BIG`，前端只看到「⚠ spawn E2BIG」。改走 stdin 后长度只受内存限制，和 claude/codex/pi 的传法也统一了。新建与 `--session-id` 恢复两条路径都实测支持 `-`。

**`cd` 不能省**：`dsh --session-id` 会校验会话记录的 cwd，不在原目录执行直接报
`session "…" was recorded in "<x>", not "<y>"`。所以扫描时 cwd 必须从首行 `session` 事件里读**原文**——
目录名 `--home-you-work--` 是转义过的，反解不回原路径（且 `/` → `-` 不可逆）。

**目录名转义规则**（与 pi 不同，别照抄）：cwd 去掉首尾 `/`，把中间的 `/` 换成 `-`，两头各加 `--`。
`/home/you/work` → `--home-you-work--`。`.` 原样保留。

新建参数不能和另三家互换：claude 用 `--session-id <uuid>`（服务端造）；codex 必须 `--json` 才有
`thread.started.thread_id`；pi 用 `--session <自定路径>`；dsh 用 `--session-id <已有 id>`，
新建时**不传**该参数、靠 `--json` 首行回带。

### 模型下拉为空 / 选了模型又变回默认

先说结论：这两件事一个是**没数据**，一个是**数据被重置**，症状都是「模型改不了」。

**1. 下拉里只有「默认」——没数据。**

`lib/models.js` 给四家各找一个数据源，任何一家取不到就会只剩「默认」：

| 工具 | 来源 | 取不到时的兜底 |
|---|---|---|
| claude | `~/.claude/settings.json` 的 `modelPicker.options` | 无（该文件由 agent 自己维护） |
| codex | `~/.codex/magpie-models.json` | 网关供应商清单（见下） |
| pi | `pi --list-models`（输出走 stderr） | 无（工具不在 PATH 时就是空） |
| dsh | `~/.dsh/profiles/headless/cordis.patch.yml` | 无（文件不在就没有） |

清单出缓存前统一过 `sortDisabledLast`：**网关里 `enabled:false` 的供应商，它的模型排到最后**
并带 `disabled:true`（前端置灰 + 「（已停用）」后缀）。id 首段是供应商前缀；pi 经 magpie 时
多套一层（`magpie/provider/model` 取第二段）；`auto/…` 是路由组不动；前缀在网关池子里
找不到对应供应商的（外部家）按可用对待——宁可少沉一个，不可错沉一片。不删只沉底：
停用是可逆开关，删了用户会找不见自己的模型。

🔴 **codex 那格是坑最多的一处**。`magpie-models.json` 只在 magpie 托管 codex 时存在
（还要求 `config.toml` 里有 `model_catalog_json` 指向它）。magpie 一旦不托管、或用户换回自己的
中转站配置，文件就没了 —— codex 下拉直接变空。所以加了按 `config.toml` 反查的兜底：
读顶层 `model_provider`，找到那家的 `base_url`，然后

- 指向本网关（`127.0.0.1:8347`）或 magpie（`:3425`）→ 列 `<provider>/<model>` 与 `group/<name>`；
- 直连某家上游 → 列**当前这家**的裸模型名（`-m` 直接能跑），再追加一批
  `native/<providerKey>/<model>`（2026-12-09）——providerKey 是 `config.toml` 的
  `[model_providers.X]` 段名，`adapters/codex.js build()` 把它翻译成
  `-c model_provider=X -m Y` 逐次覆盖供应商，**不动用户全局配置就能这一次用别家模型**
  （实测 codex exec / exec resume 都吃 `-c`，端到端跑通）。模型清单按该家 base_url
  反查网关池取；指向本网关/magpie 的段跳过（避免和网关寻址串义），网关已停用的家不列。

**2. 选完又回「默认」——数据被重置。**

`fillEmbedSelectors()` 原来无条件把 `state.selModel` 清空。而 `openSession()` 每次重绘都会调它，
**发完一条消息也会**，于是「选好 → 发送 → 回默认」。现在按工具各记一份
（`localStorage["opensession.pick.model.<tool>"]`），同一工具重绘保留、换工具才换另一套。
跨工具绝不能串：claude 的模型 id 塞给 codex，CLI 直接报错。

记录里留着一个已下线 / 被删掉的模型时会自动退回默认，不会显示一个不存在的名字。

**3. dsh 只能用 `--patch` 换模型，没有 `-m`。**

实测 `dsh --profile headless -m x` → `{"type":"error","message":"unknown option '-m'"}`；
`--reasoning` 同样没有。dsh headless 只认 profile 里的 `agent-default-model`。
唯一办法是启动器的 `--patch <覆盖层>`：

```bash
dsh --patch model.yml --profile headless --json -   # --patch 必须在 --profile 之前
```

所以选 dsh 的模型 = 生成一个只写 `model:` 的临时 patch 文件，跑完即删（`embed/index.js` 的
`dropPatch()`）。**不要带 `reasoningEffort`**：各家模型支持的档位不同，实测 `GLM-5.3-Flash`
收到 `high` 直接报 `UNSUPPORTED_REASONING_EFFORT`，不指定就沿用 profile 自己的默认。

dsh 的模型清单从 profile 里扫出来（`providers → <name> → models → - id:`）。
零依赖，用缩进锁定做浅解析：文件末尾还有 `- insert:` 段的 `- id: magpie-mcp-*` 长得一模一样，
不锁缩进就会把 MCP 服务器名当成模型列出来。

**4. 窄屏下弹层被裁掉左边。**

下拉是 `right:0` 定位的固定宽度（桌面 460px 起）。手机上按钮离左边近、弹层又远宽于视口，
左边缘就被推出屏幕，正好把模型名开头裁掉（360 宽实测 `x` 起点 `-122`）。
宽度靠 CSS 收窄到 `calc(100vw - 24px)`，横向位置由 `embed.js` 的 `clampDD()` 在打开时按实测
矩形夹进视口 —— 纯 CSS 夹不住，因为模型下拉在输入栏左侧、强度下拉在右侧，同一个 `left/right`
值对两者效果不同。

## 空会话（只有元数据、没有对话）

有些会话点开后一片空白，这不是解析 bug，文件里确实没有对话内容。典型例子：

```
codex resume --no-daemon 01a200f5-aaac-7f70-82a1-b25059212597
```

这个文件只有 4 行：

| 行 | 类型 | 内容 |
|---|---|---|
| 1 | `session_meta` | 会话元数据（cwd、模型、20KB 系统提示词） |
| 2 | `event_msg / task_started` | 任务开始 |
| 3 | `response_item / message (developer)` | `<turn_aborted>` 中断通知 |
| 4 | `event_msg / turn_aborted` | 中断原因 `interrupted`，持续 699ms |

**成因**：`codex exec` 启动后 0.7 秒就被中断，用户提问还没落盘。文件有 23KB 是因为 `session_meta` 里塞了 20KB 系统提示词，不是对话内容。

**识别方式**：扫描器在扫描时就地判断——读到 `user`/`assistant` 的非注入正文才算有内容；读满行数上限（400 行）还不确定时不标记为空，避免误判大文件。命中后：

- 列表标题显示 `(空会话 · 无对话内容)`，meta 行加虚框「空」标签
- 正文区显示解释卡片，说明原因和可选项（恢复会话 / 删除）

**验证**：129 条会话中标记 3 条为空，与实际解析结果逐条交叉比对，0 条误标。

注意 `claude` 扫描器的一个坑：`summary` 类型单独就能给出标题，所以提前退出条件必须是 `id && cwd && title && hasBody`。只判断前三个的话，"仅有 summary、无正文"的会话会被漏标成有内容。

## 列表去重：子代理转录与重复文件（2026-11-25）

现象：列表里同一个标题（如「你从哪判断的 acc 抖动」）连着出现三四条，时间不同、大小不同。

**根因有两个，都必须处理**：

### 1. 子代理转录被当成独立会话

| 工具 | 落盘位置 | 文件里的会话 id |
|---|---|---|
| claude | `~/.claude/projects/<proj>/<sessionId>/subagents/agent-*.jsonl` | 每行都带**父会话**的 `sessionId` |
| codex | `~/.codex/sessions/**/rollout-*.jsonl`，首条 `session_meta.payload.source.subagent` | `payload.session_id` = 父会话，`payload.id` = 自己 |

这些是主代理用 Agent 工具派出去干活的分身，产出本来就在父会话的工具结果里。单独列出来只会变成同 id 的重复条目（实测 25 条冗余里，claude 7 个文件、codex 18 个）。

- claude：扫描器打 `sub: isSub` 标记（路径含 `/subagents/`）
- codex：只认**第一条** `session_meta`，看 `source.subagent` 打标记
- 用户主动 `/fork` 的真会话带 `forked_from_id` / `parent_thread_id` 但**没有** `source.subagent`，正常保留

🔴 **codex 必须只认第一条 `session_meta`**：0.171 起派生文件的写法是「先写自己那条（`id`=自己，`session_id`=父），紧接着把父会话的 `session_meta` 原样抄一遍」。原代码每遇一次就 `id = payload.id`，于是最后一条（父 id）胜出 —— 18 个文件全被标成父会话 id。

### 2. 同一 (tool,id) 仍有多个文件

codex 老版本 rollout 会被复制、会话中断重开后留下半截文件。`lib/sessions.js` 的 `dedupe()` 按 `(tool, id)` 收敛，保留**体积最大**的那个（最可能是完整转录），体积相同取 mtime 更新的。

聚合层统一做，不让各家扫描器各删各的：去重规则只有一套，加新工具时只要保证 `id` 语义一致就自动生效。

**验证**：168 条原始扫描 → 143 条唯一会话（去 25 条），`(tool,id)` 重复键 0；抽查 claude 三个受影响 id 均保留了主文件（`subagents/` 之外的 `<sessionId>.jsonl`）。

## 全文搜索与导航（2026-11-24）

### 搜索：标题 vs 全文

左侧搜索框有两种模式，右上角按钮切换（默认「标题」）：

| 模式 | 实现 | 速度 | 搜什么 |
|---|---|---|---|
| 标题 | 前端过滤已加载列表 | 即时 | 标题 + cwd |
| 全文 | `GET /api/search` → `lib/search.js` | 首次 2–4s，之后 10–20ms | 消息正文 + 思考内容 + 工具命令 |

默认标题模式不是偷懒，是**性能边界**：全文要把全部会话文件解析一遍。实测 171 个会话、原始 225MB、正文约 7MB，冷启动 3.2s（同步串行解析 9513 条消息）。每敲一个字符触发一次会让输入明显发卡，所以：

- 全文模式走 320ms 防抖 + 请求序号（`state.searchSeq`）丢弃过期响应——连打关键字时先发的慢请求可能后到，不丢序号会用它盖掉新结果；
- `lib/search.js` 按 `file` 缓存解析结果，失效条件是 `mtime + size` 都变了（会话被追加或被外部改写）；
- 首次搜索是**异步流式解析**，不阻塞事件循环：实测搜索进行中并发请求 `/api/trash` 只需 14ms。

片段安全：后端只返回 `{pre, hit, post}` 三段**纯文本**，前端 `esc()` 之后再拼 `<mark>`。后端不产出任何标签，所以会话正文里的尖括号永远进不了标签位置。

搜思考内容时命中项标 `field:"think"`，点进去会**先展开那个折叠块**再滚动——否则滚过去只看到一行摘要，用户会以为没定位到。命令命中同理解开 `details.toolcall`（`field:"tool"`）。

片段来源在 `fieldLabel` 里（`思考` / `命令`，正文为空），前端渲染成小标签。不标的话，搜到命令里的片段时用户会以为那是助手说的话。

### 为什么不用倒排索引

串行 `indexOf` 走 6361 条消息本身就在几十毫秒内（缓存命中后 10–20ms）。建倒排索引要额外处理增量更新、失效、落盘，复杂度远大于收益。等会话量涨到几千个再考虑。

### 提问导航（`public/js/outline.js`）

会话动辄上百条消息（实测最长 199 条），想回到「刚才问的那个问题」只能靠滚动。右下角悬浮按钮打开大纲，**只列用户提问**——回答太长且连续，列出来就是第二个正文，而人记话题时记得的是自己问过什么。

少于 2 个提问时按钮自动隐藏（`display:none`），给一个只有一条的列表不如不给。

快捷键 `Alt+↑` / `Alt+↓` 跳上/下一条提问。

🔴 **坐标换算是这里最容易写错的地方**。`#chat` 是 `position:static`，`.msg` 的 `offsetParent` 会一路找到 `body`，`offsetTop` 里混进了 `#bar` 高度和页面偏移，与 `scrollTop` 不同量纲。直接拿 `offsetTop` 和 `scrollTop` 比较，结果是「按键完全没反应」（实测 `scrollTop` 恒为 14 不动）。正确做法是相对 `#chat` 的矩形差值再加回 `scrollTop`：

```js
function chatTopOf(el, chat) {
  return el.getBoundingClientRect().top - chat.getBoundingClientRect().top + chat.scrollTop;
}
```

另外要留 8px 容差：滚到某条提问时它的 top 正好等于 `scrollTop`，不设容差不按方向判定会原地不动。

### 另外两处配套

- **消息复制**：悬停消息右上角出现 `⧉`，复制正文 + 工具调用（不含思考，思考是旁注）。用事件委托绑定，不给每条消息挂监听——长会话有几百条，逐个绑会泄漏。
- **时间筛选 + 会话规模**：`不限 / 今天 / 7 天 / 30 天` 按 mtime 过滤；顶栏显示「N 条 · 跨 X 小时」，跨度用首末消息时间算，不是「耗时」（中间可能隔几天没用，说耗时是错的）。

🔴 **筛选 chip 必须带 `[data-t]` 选择器**。页面上有两组 `.tchip`（工具筛选 `#typebar` + 时间筛选 `#timebar`），`bindTypeChips` 原来用裸 `.tchip`，会把时间 chip 一起绑上，点击时 `dataset.t` 是 `undefined`，`state.typeFilter` 被写成 `undefined` → 所有会话都匹配不上，列表整片变空，而且切回标题模式也救不回来。`setTypeFilter` 里另加了 `if (!tool) return` 兜底。

## 工具调用折叠（2026-11-25）

🔴 **默认整块不渲染**，顶栏 `⚙ 命令N` 打开才铺出来。打开后每条只显示一行 chip，再点开才看完整命令原文。

### 为什么默认隐藏（2026-11-25 追加）

一次回答背后常挂十几个 `exec_command` / `write_stdin`。实测某 codex 会话 1233 条消息里 **927 条是工具调用**——铺在正文里等于把答案整个淹掉，用户翻半天不见人话。BOSS 原话：「这种指令就直接去掉不显示了」。

实现要点：

- `state.toolOff` 默认 `true`；`toolHtml()` 第一行 `if (state.toolOff) return ""`。
- 偏好写 `localStorage["opensession.toolOff"]`（`main.js` 的 `initToolPref()` 读回），和侧栏折叠同一套做法。存 `"0"` 才显示。
- 🔴 **必须先滤掉空消息再分组**：隐藏后「只有工具调用、没有正文/思考」的消息会只剩一个角色行，白占一张卡片。`msgEmpty()` 的判断必须和 `msgHtml()` 实际渲染的三部分（text / think / tool）严格对齐；过滤后 `data-i` 仍用**原始序号**，否则搜索定位全错位。实测全库 9546 条消息里 7319 条含工具调用，其中 **3915 条除了工具调用什么都没有**——不过滤的话正文会插满 3915 张空卡片，比不隐藏还糟。
- 顶栏条数按**看得见的**算：显示「66 条」而不是原始 139 条，否则用户以为渲染漏了。原始条数放进 `title` 悬停可查。
- 整段会话只有工具调用时保留一条空态提示（指路 `⚙ 命令`）。当前 165 个会话里**没有**这种（实测 `emptySessions: 0`），属于防御性分支：解析规则一改、或某个工具开始只写工具调用，就会走到这里，留个说明总比白屏好。
- 全文搜索命中 `field==="tool"` 时自动 `toolOff=false` 再渲染一次。🔴 重绘后 `#chat` 是新节点，必须重新取引用——拿旧的 `el` 去 `scrollIntoView` 无声无息什么都不做。

### 为什么必须另存 `toolFull`，而不是放宽 chip 的截断上限

`toolHint()` 用 `firstText(JSON.stringify(hint), 70)` 生成摘要。这个函数做两件事：**把 `\s+` 压成单空格**、截到 70 字。所以直接在 `m.tool` 上放宽上限是错的：

1. 压缩空白把多行 shell 脚本压成一行乱麻，展开后看到的仍然不是原命令；
2. `m.tool` 是既有契约——chip 摘要、全文搜索命中、导出 MD、单条复制都在读它。把长命令塞进去会让列表 chip 撑爆、搜索片段被大段脚本淹没。

新增 `toolFull: [{name, body}]` 与之并列，只在「摘要装不下」时写入（`withFull()` 会过滤掉 null 并跳过空数组）。实测 7869 次调用里 6487 条需要折叠。

### 判定「要不要给折叠入口」

```js
const need = isCmd ? (s.includes("\n") || s.length > 60) : s.length > 120;
```

- 有 `cmd` / `command` 字段 → 命令原文（保住换行），多行或超 60 字才折叠；
- 只有单个 `file_path` → 摘要已经完整，返回 null，不折叠；
- 其他（子代理参数、多字段编辑）→ 整个参数对象的 `JSON.stringify(a, null, 2)`，超 120 字才折叠。

实测 6888/7869 条摘要不足 200 字，大多一眼能看全。给这些也加折叠箭头只是多一次点击。

单个调用上限 `MAX_TOOL_CHARS = 8000`。实测 7869 次调用含换行的 878 条、超 8000 字的 0 条，全库增量约 1.8MB，单会话最大 296KB（`解析一下xlog`）。

### 布局约束

🔴 **展开区必须限高**。实测一条命令 50 行 / 1100px，不限高展开后整段正文被顶出屏幕。`max-height: 42vh` + 内部纵向滚动，与思考块 `.tbody` 的 46vh 同一套做法。

横向不能出滚动条（会变成第二层滚动，与「正文整页滚动」冲突），用 `white-space: pre-wrap` + `overflow-wrap: anywhere` 折行。

单条命令时块头**不重复函数名**——summary 那行 chip 已经写了 `exec_command("…")`，展开后再顶一遍同名标题纯属重复占位。此时块头只剩贴右的「⧉ 复制命令」。

### 事件委托的先后顺序

命令块的复制按钮 `.tfcopy` 必须**先于** `.msgcopy` 判断，否则会被当成「复制整条消息」。另外要点 `preventDefault()` + `stopPropagation()`：按钮在 `<details>` 里，不拦的话点复制会顺手把折叠块收起来，复制完内容就看不见了。

## 本地文件预览与链接（2026-11-27）

正文里出现的路径（`/home/x/a.kt:44`、`~/b.log#L96`、`out/report.md`）和网络链接
现在都可点：网络链接新标签打开，本地路径在弹窗里预览，还能一键送进编辑器定位到行。

三块代码：

| 位置 | 职责 |
|---|---|
| `public/js/md.js` | 渲染时识别路径，产出 `<a class="filelink" data-file data-line>` |
| `public/js/peek.js` | 弹窗：文本 / 图片 / 目录 / 二进制；翻页；Esc 关闭 |
| `lib/fileview.js` | 路径解析、按行取窗口、`/api/raw`、编辑器打开 |

### 🔴 为什么必须在渲染层判断，后端不做

一条路径在会话文件里就是一串普通文本，和「TCP/IP」「24/7」长得一样。后端解析消息时
没有上下文，判不出用户是不是想点它。只有渲染时才看得见反引号、markdown 链接这些信号。

### 🔴 路径识别的三条硬规则（都是实测踩出来的）

全库 3085 条正文里出现过 2882 处路径，靠自然语言猜的代价很高。三条规则：

1. **反引号里的内容要单独判**。agent 写路径的主流形式是 `` `/home/x/a.kt:44` ``。
   行内代码如果一律当纯代码，最该点的那些一个都点不了。所以 `mdInline` 的第 1 步
   先判断「这段代码是不是路径 / URL」，是就渲染成带等宽样式的链接。
2. **相对路径必须带已知扩展名**（`.md`/`.kt`/`.log`…）。`24/7`、`TCP/IP`、`和/或`
   都是常见写法，放行纯目录相对路径会让正文变成蓝色乱麻。
3. **绝对路径要通过可信度校验**（`isRealAbsPath`），不能「以 / 开头就算路径」：
   - 顶层目录必须是常见系统根（`/home` `/data` `/tmp` `/media` `/ota` …），
     挡住 `/v1/chat/completions`、`/api/pricing` 这类 API 路径（实测 21 处）；
   - 或末段带扩展名（兜住非常规根）；
   - 且至少一段含 ASCII 字母数字 —— 中文行文里 `判定/理由/错在哪`、`版本/写成方`
     这类并列结构极多，放宽前导后一下冒出 11 处假链接。
4. **glob 不链接**：`decoded/*.log`、`/data/anr/trace_*` 点了必然「文件不存在」，
   连结束位置紧跟 `* ? { [ <` 的候选一并跳过。

审计脚本对全库跑过一遍：2695 个链接里假链接 0 处（剩下 5 处「可疑」是带中文文件名的
真路径，审计脚本按「含中文」误报）。

### 🔴 文本窗口：50MB 文件不能整读

日志类文件实测 90 万行 / 50MB。`fs.readFileSync` 后 `split("\n")` 会把服务撑爆。
`readWindow()` 用 `readline` 流式过一遍，只留目标行前 120 行起、共 400 行的窗口，
总行数顺路数出来（「共 N 行」这个信息定位日志全靠它）。

两个边界：

- **行号超出文件末尾**（旧文件里的行号，日志被轮转截短了）：一行动作都没有时
  退回「最后 400 行」，并标 `clamped: true`。留白页比给错位的信息更糟。
- **行号要在前端单独传**：`data-file` 已经把 `:44` 剥掉了，路径本身不带行号。
  这就要求 `/api/peek` 除了从路径里解析行号，还要接受 `line` 参数（第一版漏了，
  命中行不高亮）。

### 🔴 行号用 CSS counter，起点必须是 `from - 1`

`counter-reset: pkln N` 写在 `<pre>` 的行内样式上。翻到第 2280 行时若仍从 1 数起，
读日志会彻底错位。

### 视觉上的两个决定

- 本地链接用**青绿色虚下划线 + 等宽字体**，和网络链接（蓝色实线）区分开：
  一个是在弹窗里预览，一个是离开本页。
- 目录预览的 size 是 inode 大小（4096 这种），写出来只会让人困惑，改成「N 项」。

## 网关：供应商池与协议翻译（2026-11-27）

参照 [`yetone/magpie`](https://github.com/yetone/magpie) 实现的本地 AI 网关。目标只有一句话：
**把所有供应商收进一个池子，让 claude / codex / pi / dsh / hermes 通过同一个本地端点用上它们，改配置不改 key。**

magpie 迭代很快（0.1.4539 → 0.1.4940 只隔两周），所以**不寄生它的 `~/.config/magpie` 私有格式**，
mtime 一变就可能读崩。OpenSession 自己存一份，语义对齐但格式独立。

### 三个必须保留的设计

这几条是这套东西真正好用的原因，砍掉任何一个都会退化成「又一个 base_url 转发器」：

1. **一家供应商可同时挂多种协议基址** —— 不是「选一个协议」。moapi 这种中转站同时给 chat 和
   anthropic，cctq3 只给 responses。**按传入端点选基址，缺的那种再翻译**。
2. **多密钥** —— 同一家的多把 key / 多个账号按顺序故障转移，额度用完自动换下一个，
    agent 看不到错误。所以「换账号」和「换供应商」是同一套遍历。
3. **路由组 `group/<name>`** —— 把几家几个模型当成一个名字给 agent，按 routing 模式挑成员。
   比「改 agent 配置」灵活得多，换模型不用碰 agent。

### 四条线路的翻译矩阵

对外同时讲四族协议，内部统一用 **OpenAI Chat 作 canonical 格式**。这样 N 个协议只需 2N 个
转换函数，而不是 N²：

```
            入站（客户端说的）        出站（上游说的）
  chat      ──────────────┐    ┌────────────── chat
  responses ──────────────┤    ├────────────── responses
  anthropic ──────────────┘    └────────────── anthropic
                    canonical (OpenAI Chat)
```

| 上游基址字段 | 协议 |
|---|---|
| `url` | OpenAI Chat |
| `anthropic` | Anthropic Messages |
| `responses` | OpenAI Responses |

**同协议整块透传**（最保真，未建模字段不会丢），**异协议才逐事件翻译**。

### 🔴 流式的三处差异（都是实测踩出来的）

| 协议 | usage 给在哪 | 坑 |
|---|---|---|
| Anthropic | `input_tokens` 只在 `message_start`、`output_tokens` 只在 `message_delta` | **分两处、都是完整值不是增量** → 必须 `mergeUsage` 合并，整体覆盖会把 input 抹成 0。**非流式正常，所以极难发现** |
| Responses | `response.completed` 给全量 | — |
| Chat | 流式默认不给 | 需请求侧带 `stream_options.include_usage` |

`makeStreamState()` 里的 `finish()` 必须**幂等**：`[DONE]` / `message_stop` 触发一次后，
`stream end` 还会再触发一次，不去重就会把收尾事件发两遍。

SSE 按 `\n\n` 分帧缓冲——一个事件可能跨 TCP chunk，逐 chunk 解析会在边界处丢事件。

### 只重试可重试的错误

429 / 408 / 5xx 才换下一把 key；**401 / 403 / 400 直接透传上游原话**。
否则用户等半天看到的是「超时」，而不是「密钥无效」——这是最难排查的一类问题。

### 模型寻址

| 写法 | 含义 |
|---|---|
| `provider/model` | 指定某家的某个模型 |
| `group/<name>` | 走路由组，按 routing 模式挑成员 |
| 裸 `model` | 用默认供应商；若其他家也声明了同名模型，**同时纳入故障转移** |

### 获取模型（对齐 magpie 获取模型，2026-12-10）

手动敲模型名容易拼错、也跟不上上游改名/下架。供应商卡片和编辑表单各有一个
「获取模型 / ↓ 从上游获取」按钮：后端 `fetchModels(id)` 直接 GET 这家基址的
`/v1/models`（OpenAI 兼容形态），弹勾选面板，选中后**合并**或**替换**进清单。

- 基址优先级 chat > responses > anthropic（chat 最通用）；结尾不是 `/v1` 才补
  `/v1`（和 `buildUrl` 同款规则，中转站写 `https://host` 还是 `https://host/v1` 都能对上）
- 走 `proxy.upstreamHeaders` 带 key + 供应商自定义头——实测 cctq3 裸请求 403，
  网关头（含 UA 之类）就放行，清单 14 个全拉回来
- 解析兼容 `{data:[...]}` / 裸数组 / `{models:[...]}` 三种形态，`display_name` 有则留作 label
- 面板里已在清单的默认勾选 + 打「已添加」标签；筛选后全选/清空/反选只作用可见项
- 写回复用 `action:update` 的 `models` 字段，保存后 `gwRefreshModelCatalog()` 强刷
  后端 10 分钟目录缓存，页内下拉立刻可见

### 🔴 测连通不能只测第一个模型

`testProvider` 最初只打 `models[0]`，代价是**把一家能用的供应商误判成挂了**：
实测 `codex-for-me` 有 13 个模型，其中 `codex-auto-review` / `gpt-5.6` / `gpt-6`
三个已在上游下线（503），而 `models[0]` 恰好是 `codex-auto-review` ——
整家红着，另外 10 个可用模型完全没被看到。

现在失败就换下一个（最多 3 个），**只要有一个通就算这家没问题**，
并把 `attempts[]`（试过哪些模型、各自状态码）一起返回，让界面能区分
「这家整站不通」与「只是这个模型下线了」。

`401 / 403` 不往下试 —— 那是密钥问题，换模型一样错，白打。

### 从 magpie 导入

`tools/import-magpie.js`：把 magpie 的供应商与模型搬进我们自己的配置。
magpie 两周迭代 400 个版本，跟着它读等于把命交给上游；所以**搬一次，之后独立演进**，
它变了自己再跑一遍同步。

三个数据来源有优先级，因为单看 `providers.json` 会漏模型：

| 来源 | 用途 |
|---|---|
| `providers.json` | 供应商基址、密钥、官方声明的模型 |
| `stash.json` | magpie 写进 pi 的模型表 —— `codex-for-me` 在 `providers.json` 里 `models` 是空的，模型名只存在这里 |
| `usage.jsonl` | 最后兜底：真被调用过的模型名 |

`off: true` 且没有密钥的（`copilot`）跳过 —— 那是空壳占位。
同名模型被 ≥2 家提供时生成 `group/auto-<模型>` 路由组，等价于 magpie 的 `auto/<model>`。

幂等设计有两处必须当心：

- **密钥按内容去重**：`cctq3` 的 `key` 与 `keys[0]` 是两把不同的 key（同名站点两个账号），
  都要留住；而重复跑不能变成四把。
- 🔴 **默认供应商要在 `addProvider` 之前算**：`addProvider` 有副作用 ——
  加第一家时会把 `defaultProvider` 设成它自己。加完再判断「原来有没有默认」
  就永远判成「已有」，于是脚本报 `rsu`、落盘却是第一家（当场踩过）。

routing 模式 `smart` / `pace` 依赖配额窗口探测（magpie 自己探测余额与重置时刻），
OpenSession **不探测余额**，所以这两种**降级为 order / usage 并在界面上如实标注 `degraded`**，
而不是假装支持。

### Agent 指向与还原

改任何 agent 配置前**强制备份**到 `~/.config/opensession/agent-backups/`。

界面上每行一个开关（裸滑块，照 magpie 的 Agents 页）：开着时该 CLI 的请求走本网关，
旁边那个按钮选它用哪个模型。五行之间用分隔线而不是各自一张卡片 ——
它们本来就是同一张映射表的五行。

| Agent | 改动方式 | 基址 | 说明 |
|---|---|---|---|
| claude | 逐键改 `settings.json` | `http://127.0.0.1:8347/gw` | **不带 `/v1`**（Anthropic SDK 自己拼 `/v1/messages`） |
| codex | **TOML 外科手术** | `http://127.0.0.1:8347/gw/v1` | 不引 TOML 解析器（零依赖），只替换顶层 `model` / `model_provider` 两个赋值 + 重写自己的 `[model_providers.opensession]` 段，保住 129 个 `[projects.*]` 段与注释 |
| pi | 改 `models.json` + settings | `http://127.0.0.1:8347/gw/v1` | 注入 `opensession` 供应商，不动原有的 magpie |
| dsh | **YAML 行编辑** | `http://127.0.0.1:8347/gw/v1` | 往 `llm-pi-ai.config.providers` 注入入口 + 改 `agent-default-model`。🔴 **web 与 headless 两份 profile 一起改** |
| hermes | **YAML 行编辑** | `http://127.0.0.1:8347/gw/v1` | 顶层 `providers.<id>` 加入口 + `model.provider/default` 指向。🔴 **不要动 `model.base_url`** |

**YAML 怎么改的**（`lib/gateway/yamlEdit.js`）：不引 js-yaml，也不做 JSON 往返。
这两份配置是人写的 —— 有注释、有 `!!js` 表达式、有对齐的缩进、有 `- insert:` 这类
loader 指令。读成对象再吐出去，注释全丢、`off:`（null）会变成 `off: null`，
用户的文件就不再是他写的那个文件了。所以只做「按行定位 → 改那一行」，
其余行一个字节都不碰。能力刻意做得极窄：顶层键、`- id:` 数组项、块内标量读写、插入、删块。

**🔴 dsh 必须两份 profile 一起改**：`profiles/web` 与 `profiles/headless` 是各自独立的
补丁层。只改一份的话，`dsh web` 走网关而终端里 `dsh headless "跑测试"` 还是旧供应商。
状态行会把这个不一致显式报出来（`split`），不只显示「已接入」。
另：`apiKeyEnv` 只是**凭据引用名**，值要写进 `~/.dsh/.env`，否则 dsh 启动报「凭据找不到」。

**🔴 hermes 不要改 `model.base_url`**：第一版改过，结果是「配置看着对、请求打去上游」。
magpie 的做法是 `model.provider` 换名字、`model.default` 换模型名，
但 `model.base_url` **保留原来上游的地址**，网关地址只写在 `providers.<id>.base_url`。
实测这个结构下 hermes 的请求真会打到网关（用量日志 `wire: chat` + 网关模型名）。
所以「走没走网关」的判定看 `providers.<id>.base_url`，不看 `model.base_url`。

**🔴 基址必须带 `/gw`**。网关的转发路由是 `/gw/v1/{chat/completions,responses,messages}`
（见上面的端点表），根下的 `/v1/*` 什么都不接 —— 【实测】`POST /v1/messages` 返回 404，
`POST /gw/v1/messages` 返回 400（说明路由命中、只是请求体不合法）。
早先版本写的是 `:8347` 和 `:8347/v1`，两家表面上「已指向网关」，
实际每条请求都 404 —— 比不知道更糟，因为界面还打着勾。

所以 `viaGateway` 的判定**不能只看 provider 名或端口**：`isOurBase()` 要求
主机是本机、且路径正好是 `/gw` 或 `/gw/v1`。端口对而路径不对的旧配置单独识别为
`brokenBase`，界面给一句「关掉再开即可修正」，而不是含糊的「未接入」。

**「关闭」和「还原」是两件事**：

| 动作 | 回到 | 实现 |
|---|---|---|
| 开关关闭 | **你推开这扇门之前**那一刻 | 定版快照 `<agent>.orig.<ext>`，只在「关 → 开」瞬间写一次，关闭时读它回填并删除 |
| 「还原」按钮 | **上一次改动之前**（含开启后改模型那一次） | 时间戳备份，`listBackups()` 取最新 |

不能拿「最新备份」当关闭用：开关只要来回拨过一次，最新那份备份里装的就已经是网关配置，
拿它还原等于没关 —— 这是实测踩到的。

`listBackups()` 还要排除 `-original` / `-undo` / `-restore` 三类自己写的文件，
它们同样以 `tag-` 开头，不排除会被 `sort().reverse()` 当成「最新备份」。

**🔴 其中 `-restore` 后果最重**：`codex-restore-*` 按字符串倒序永远排在 `codex-2026-*`
之前（`"r" > "2"`），漏排除就等于**每次点「还原」都拿上一轮 restore 的当前快照覆盖配置**，
还原永远停留在原地。实测 3 个 `codex-restore-*` 全部排在真备份前面，正则已改为
`-(original|undo|restore)-?`。

**模型是按工具分开的，不存在「全局一个模型」**。`gateway.json` 里存
`agentModels: { claude, codex, pi }`，`applyTo(agent, model)` 写完配置后顺手记下
这一家用的模型；`detectAll()` 把它带回前端，每行各自回填。

- **为什么不能共用一个**：四家 CLI 认的模型名不是同一套 —— claude 走 Anthropic 协议、
  codex 只认 Responses、pi 的清单是网关注入的、dsh 连 `-m` 都没有。
  共用一个值 = 「改成 A 家的模型，B 家一启动就报模型不存在」。
- **模型字段是按钮不是输入框**：点开一个按供应商分组、带搜索的浮层。
  不用 `<input list=...>` 的 datalist —— Chrome 里不能分组、不能搜索、
  30+ 个模型平铺下来只能靠记名字去猜。选定只写隐藏输入，拨开关那一刻才落盘。
- **回填要取「实际生效值」**：claude 真正生效的是 `env` 里四档
  `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL` / `ANTHROPIC_SMALL_FAST_MODEL`，
  不是配置顶层的 `model`。只显示顶层 → 用户改完无法确认是否生效。
- **清单外的值不能预填**：现有模型可能是别家中转站的（`sonnet`、`gpt-6.2-sol` 都属于这种），
  预填进去用户不改直接拨开关就撞校验。现在清单外留空 + 一句提示。
- **重绘要保住草稿**：`gwRenderAgents()` 每次重绘前先收集各行的值。
  不收集的话，用户填好三行只动其中一个，另外两行会被「已保存值」覆盖成空。

**🔴 备份查找必须用精确前缀**：`listBackups("pi")` 若用 `startsWith("pi-")`，
会把 `pi-settings-*.json` 也算成 pi 的备份，倒序后 settings 成了「最新」，
还原时拿 settings 的内容去覆盖 `models.json` → **providers 键整个消失**。
所以是 `tag + "-"` 精确前缀 + 扩展名正则，并加**形状校验**（`looksLikePiModels()` 等），
对不上就跳过并报告 `skipped`，绝不硬写。

### 🔴🔴 codex 会话会钉住 provider，关网关后老会话全打不开

关掉网关并还原配置后，resume 老会话报
`unexpected status 404 Not Found: not found, url: http://127.0.0.1:8347/v1/responses`。
这**不是**网关本身的问题 —— 会话把自己的 provider 写进了历史，还原配置并没有解开它。

| 报错 | 含义 |
|---|---|
| `Cannot change this thread's model provider from X to Y` | 会话钉的是 X，配置默认是 Y |
| `This chat uses model provider "X", which is no longer configured` | 会话钉的 X 在 config.toml 里已被删掉 |

**sqlite 是主，rollout 是回退**（codex-cli 0.172.0 实测）：
`~/.codex/state_5.sqlite` → `threads.model_provider` 是 resume 校验的主要字段，
只改 rollout 不改 sqlite → 仍报 `Cannot change`。该列是 `TEXT NOT NULL`，
所以只能用空字符串 `''` 表示解绑，不能置 NULL。

但反过来也不行：**sqlite 置空后 codex 会回退去读 rollout 的 session_meta**，
那里不定还钉着旧值。所以两边都要改，`--stuck` 就是兜这个的（见下）。

**正确做法是「解绑」而不是「改指某个 provider」**：改成 `rsu` 只是把「此刻的默认」写死，
下次换默认或再关网关同样报错。置空后 codex 回落到 `config.toml` 的当前默认。
决定性验证：解绑后把默认改成 `muze`（异于原值）→ 会话正常跑通，无报错。

工具：`tools/codex-untie-provider.py`

```
--list                       # 看 provider 分布（标注「跟随默认」/「僵尸」）
--ids <a,b,c>                # 精确指定会话，不误伤同名 provider
--only <names>               # 按 provider 名批量
--all-zombie                 # 配置里已不存在的 provider
--fix-rollouts               # 只补 rollout，不碰 sqlite
--stuck                      # 扫并修「sqlite 已空、rollout 仍钉着失效 provider」
--dry                        # 先看命中范围
```

### 🔴🔴 只解绑 sqlite 不够：rollout 也要改

`threads.model_provider` 置空后，codex **会回退去读 rollout 里 `session_meta.model_provider`**。
那里若还钉着已删除的 provider，照样报
`This chat uses model provider "X", which is no longer configured`（实测）。

所以 sqlite 和 rollout 必须**两边都改**。`--stuck` 就是用来兜这个漏的：
它扫全库，找出「sqlite 已空、但 rollout 仍钉失效 provider」的会话并修复。
本次实测漏了 **54 个 `.jsonl.zst` 归档会话**，全部卡在 `codexzh`。

自带备份到 `~/.cache/codex-untie-<时间戳>/`。三个已踩的坑（工具已加护栏，别回退）：

- **rollout 绝对路径会越界**：sqlite 的 `rollout_path` 是绝对路径，指向创建时的真实目录。
  把 `CODEX_HOME` 指向副本做测试时若直接采信，会写到真实 `~/.codex/sessions`
  （实际误改 87 个真实文件，靠工具备份恢复）。现在要求路径必须在 `realpath(CODEX_HOME)`
  之下，否则改按 id 在副本内找。
- **`.jsonl.zst` 必须真正改写，不能跳过**：早先版本按文本改会 `UnicodeDecodeError`，
  于是直接跳过 —— 结果正是上面那 54 个卡死的会话。现在走
  `zstd -dc` 解压 → 改字段 → `zstd -19` 重压 → **解回来比对行数自检** → 原子替换。
  本机这些归档都是单帧（实测 magic 只出现 1 次），系统 `zstd` 即可，不需要 `lib/zstd.js`。
- **`turn_context` 里也会记 provider**，老版本会话有；现在一并清掉。

### 供应商页的排版取舍

**列表不铺密钥掩码。** 早先每把 key 单独一行（`#1` + `clp…4f41` + ✕），一家两把就多出两行，
六家看下来整片都是这种东西 —— 它既不能判断哪把有效，也不该在这一层动手删。
现在 `gwProviderRow()` 只在 `.meta` 末尾加一个「密钥 N 把」，**逐把的掩码与删除挪进
`gwProviderForm()` 的密钥字段下方**（点「编辑」才出现）。删密钥的路没断，只是回到了
它该在的地方：要改密钥的人本来就在编辑表单里。

**字号整体比会话界面大一档。** 网关页的字号档位自成一套
（`11 / 12.5 / 13.5 / 14.5 / 15.5`，统计数字 21，顶栏 17），比正文（13.5）高，
因为它读的是**配置**而不是对话：配置项要逐个核对字符，看不轻就会去点错行。
层级差保留，不是一刀切放大 —— 元信息最小、名次之、操作与正文最大。

**🔴 手机档 `.gwprov .top` 要让 `.grow` 撑满整行**（`flex: 1 1 100%; height: 0`）。
字号放大后，340px 左右的可用宽度装不下「名称 + 协议标签 + id + 四个按钮」：
按钮会散着换行，第一行只落一个「测连通」，下面三个另起一行，看着像两组不同性质的操作。
把 `grow` 压成 0 高的整行占位，按钮组整体落到第二行、四个一排，也顺带把名称行让出来。
`.gwprov .top button` 再加 `flex: 0 0 auto`，避免按钮被压扁成两行字。

### 端点

| 路径 | 协议 |
|---|---|
| `/gw/v1/chat/completions` | OpenAI Chat |
| `/gw/v1/responses` | OpenAI Responses |
| `/gw/v1/messages` | Anthropic Messages |
| `/gw/v1/models` | 合并后的模型列表 |

管理接口在 `/api/gw/*`（`state` / `provider` / `group` / `settings` / `agents` / `usage`）。

### 安全边界

- 只监听 `127.0.0.1`，与主服务同口（8347），**不额外开端口**。
- 密钥单独存 `~/.config/opensession/gateway-keys.json`（600），与配置分离，便于单独备份/销毁。
- 用量只记**量纲**（token / 延迟 / 状态码 / 走了哪家哪把 key），**不记请求与响应正文**。
- 网关未启用时 `/gw/*` 一律 503，不做任何上游连接。

## 群聊：多 Agent 会话室（2026-12-05 起）

一个房间多个 agent 成员，服务端串行泵调度。实现在 `lib/groupchat/`（engine + store），前端 `public/js/roomchat.js`。

**核心机制**：

- **成员 = 真实 agent 会话**。成员首次发言走 create 模式（persona + 群聊说明 + 当前时间线拼进 prompt），`created` 事件回带 `{id, file}` 写回 `member.session` 落盘；之后每次发言都是 resume——agent 自己记得它说过的话，房间只需补投「它没见过的消息」（`seq > member.lastSeq` 的 gap）。这与黑板 `boardSeq`、回合 `attach?since=` 是同一套「见过即抬水位」哲学，比每轮重发全量历史省 token。
- **两种模式**：`broadcast`（用户一条消息全成员按列表顺序依次作答，后手的 gap 上下文天然带着前手的回答）与 `mention`（只有被 `@名字` 点到的成员应答；成员回复里 @ 其他成员会触发链式应答，互@有防环上限）。
- **每房间一条串行队列**：同一时刻只有一个成员进程在跑。agent CLI 并发跑同一 cwd 会互相踩工作区文件；串行也让「后手看到前手」的时间线语义确定。房间之间互不影响。
- **SSE 事件**（`/api/room/events?id=`）：`msg`（定稿）/ `mstart`（某成员开始作答，带 `remote` 字段标注远程成员）/ `mdelta` / `mthink`（流式增量，正文与思考两通道不混）/ `mdone` / `queue`（待处理数）/ `room`（结构变化：成员增删、新会话绑定）。
- 房间落盘 `~/.config/opensession/rooms/<id>.json`（600，含对话内容）。

**踩过的坑**：

- **killing 挂旗吞消息**（2026-12-08 修）：旧实现 `stopRoom` 置 `killing=true` 后只在「下一个应答者」前消费该标志。若停的恰是循环里最后一个成员，标志一直挂到下一轮，把用户下一条消息**无声吞掉**（running=False 但无回复）。修复：pump 每轮开头 `R.killing = false`——新一轮主人消息本身就是「继续干活」的意愿。本地路径同样受益。

## 全局记忆库（黑板，2026-12-06）

`lib/board.js` —— 跨房间、跨会话的 KV 长期记忆（`~/.config/opensession/board.json`，`{seq, items[]}`，超 300 条裁剪最旧）。与房间时间线的区别：房间时间线只在单房间内共享、随房删除；黑板是全局记忆，一个 agent 记下的结论，别的房间、别的会话下次发言时能看到。用于「项目约定 / 踩过的坑 / 已确认事实」这类跨会话上下文。

增量投递与群聊 gap 同一套哲学：每个成员带 `boardSeq` 水位，只把 `seq > boardSeq` 的条目拼进 prompt，绝不重发全量（成员是 resume 模式，读过的已在自己的会话记忆里）。

## 飞书 / Lark 群聊桥（2026-12-05）

`lib/feishu/` —— 把一个飞书会话绑定一个房间，群里 @ 机器人即等于在房间发言。

- **选 WSClient 长连接而不是 webhook**：OpenSession 是本地服务没有公网 URL，长连接由飞书侧反向建连，本机不暴露任何端口。飞书用 `Domain.Feishu`、Lark 用 `Domain.Lark`，靠 SDK 参数切换，代码完全复用；一路凭据错/掉线不影响另一路。
- **防回环**：入站消息按 `chat_id` 找绑定房间后 `engine.enqueue`，房间里的 user 消息打 `src:平台名` 标记，出站钩子据此跳过回显。飞书群默认只推 @机器人 的消息，正文里的 `@_user_N` 占位符先剥掉。

## 断线重连：回合与连接解耦（2026-12-07）

`lib/embed/runs.js` 回合注册表。旧实现 SSE 连接一断就 SIGKILL agent 子进程——手机端表现为「回复到一半没了」「新建会话不出现」「切回来看不到进度」三连。现在：

- 连接断开只摘订阅，回合照常跑；所有事件带 `seq` 进缓冲。
- 前端重连 `GET /api/run/attach?runId=&since=` 先补发漏掉的再续流，**不重不漏**。
- 已结束回合保留 10 分钟（`KEEP_DONE_MS`）供断线方回来取 `created` 等结果。
- 显式终止只有一条路：`POST /api/run/stop`（用户点 ⏹），不再有「断线即杀」。

## 早期 created + 在途现场挂回（2026-12-08）

手机端两个实报问题的修复，一后端一前端：

**1. 「创建中」挂太久**——旧实现 `created` 事件要等整条首条消息回合跑完（`finish()` 里才 `awaitSessionFile`）才发，首轮动辄几分钟。现在 `runAgentTurn` 在 create/fork 且调用方带 `onCreated` 时，spawn 后每 2s 调一次 `adapter.locate(state)` 轮询（最多 30 拍 60s），**必须 `fs.existsSync(loc.file)` 验证文件真实落盘**才发早期 created + `invalidateSessions()`。实测 pi 建会话 8 秒即收到 created（回合本身 31 秒）。pi 的 locate 在非 fork 分支直接回预定路径，文件可能还没写——existsSync 统一挡掉这种假阳性。finish 终态补一拍与 `earlyCreated` 比对 `{id,file}` 去重，避免重复 created 让前端徽标闪、白跑 afterCreate。前端收到带 file 的早期 created → `adoptCreated` 把「创建中」草稿视图**就地变形**为真会话页（强扫列表找到会话、`state.active=hit / msgs=[] / embedOpen=true` 后直接 `renderChat()`——不走 openSession，它置 `msgs=null` 会让 renderChat 早返回不画输入栏），「思考中」气泡经现场登记无缝搬入，回合终态 `settleCreated` 再 openSession 重载补齐完整正文。

**2. 切走再回来「思考中」消失**——回合与连接早已解耦（runs.js），但前端气泡是 #main 的 DOM 节点，`renderChat` 整体 innerHTML 重建把在途气泡摘掉，回来没 ⏹/排队态，用户误判回合已停。现在 `state.liveCards = Map`：开流时 `beginLiveCard(st, owner, bubbles)` 登记节点外层 wrap 与累计状态 st（consumeStream 的 `isConnected` 守卫下，节点游离时 st 照攒），切回归属会话时 `renderChat` 尾部 `reattachLiveCards(file)` 把节点原样 append 回 #chat 并整体 repaint（live/think 是累计全文，无需 diff）+ 恢复 `state.curRunId` + `setEmbedBusy(true)` 复活排队态与 ⏹。owner 语义：恢复回合=会话 file；新建草稿=""，created 带回 file 后改挂真会话（用户切去点新会话也能挂回）。四个回合入口（sendEmbed / createInPage / forkInPage / hoResumeInPage）+ restoreRun 续播全部登记；`runEmbedStream` 的 finally 统一 `endLiveCard` 销账 + `setEmbedBusy(false)` 兜底（reattach 置的 busy 若无人清会永久残留「排队」态——实测踩到）。

**踩过的坑**：

- 🔴 早期 created 用「文件真实存在」而非「id 一确定就发」：创建最终失败时不能把不存在的会话 adopt 成带输入栏的死页面，草稿视图的「未创建」收尾更诚实。
- 🔴 adoptCreated 不能走 openSession：它置 `state.msgs=null` → renderChat 的 `!state.msgs` 分支早返回，输入栏和挂接钩子都不执行，气泡也没处挂。
- 🔴 runEmbedStream 收尾必须清 embedBusy：createInPage/forkInPage/hoResume 自己不管 busy 标志，回合跑完输入栏还停在「排队」就是 bug。

## 输入草稿与排队消息的现场保留（2026-12-08）

liveCards 保住了「已发出去、正在生成」的回合，但**还没发出去的字**同样会因 renderChat 重建 #main 而丢失——切会话时 textarea 连同用户打了一半的草稿一起被 innerHTML 扔掉，回来发现白打了；整页刷新（手机切后台被系统回收高频）更是全丢。补 `state.drafts`（Map，key=归属会话 file，草稿视图="")：

- **绑定时记死归属**（`ta._draftKey`）：openSession 是「先 renderChat(loading 骨架，此时 active 仍是旧会话) → 拉数据 → 换 active 再 renderChat」两帧，若 stash 时按「当前 state.active」现猜 owner，中间骨架帧会把新会话的草稿错记到旧会话头上，导致草稿串进别的输入框（实测复现）。归属必须在 bindEmbedInput 时按当时 active 写死到节点，stash/删除都读 `_draftKey`。
- **显式 stash 而非只靠 blur**：renderChat 各重建入口统一 `stashDraft()`。切会话是点击列表直接换 DOM，旧 textarea 消失前不派发 blur 事件，光靠 onblur 会漏存。
- **跨刷新持久化**：`persistDrafts()` 把 drafts + queue 写 localStorage（`opensession.drafts` / `opensession.queue`），boot 在 loadSessions 之后、restoreRun 之前 `loadDrafts()` 读回（顺序关键：pruneDrafts 要按现有会话列表清掉已删会话的孤儿键）。删除会话时 del.js 调 pruneDrafts 同步清其草稿与排队项。
- **renderChat 尾部重绘队列条**：`#embed-queue` 是新节点，`state.queue` 存量必须 `renderQueue()` 重画，否则切回来看不到排队条（数据在但界面空）。

**关键 bug 修复（drainQueue 抹草稿）**：旧 `drainQueue` 把排队消息塞进 `ta.value` 再调 `sendEmbed()` 走发送路径——发送路径会 `ta.value=""` + `drafts.delete(owner)`，等于「自动发一条排队消息」顺手删掉了用户此刻正在输入框里写的另一份草稿（实测：B 会话草稿因此整段消失）。重构为 `sendEmbed(presetText?)`：队列出队传 `m.text` 作 presetText（`fromBox=false`），既不覆盖输入框也不动草稿；只有用户手点发送（不传参）才清框删草稿。发送与草稿两件事解耦。

## 回合失败横幅：报错跨重载可见（2026-12-09）

BOSS 实报：「客户端有报错，页面内恢复的对话并没有反馈报错信息」——排查发现错误在**两个层面**被吞：

**后端吞**（`lib/embed/index.js`）：旧 `close` 分支只在「零输出且无 stderr」时才报退出码；CLI 跑到一半崩（有部分输出）或 stderr 有内容时 `finish()` 不带任何文案，SSE 只收到一个裸 `done`——前端连 err 事件都收不到。现在：**非零退出码一律报**，附 stderr 尾巴（`进程异常退出（码 N）\n<stderr 末 1200 字>`）；stderr 兜底加 `!extraErrText` 守卫防与 close 分支重复报两条。

**前端冲**（`public/js/embed.js` / `chat.js`）：err 事件到达时 `appendLiveMsg` 贴的即时气泡在 #chat 里，但 `sendEmbed` 收尾必调 `openSession` 重载正文 → `renderChat` 整体 innerHTML 重建 #main，**错误气泡连节点一起被冲掉**；刷新页面更是一片空白。现在 `state.turnErrs = Map`（key=会话 file，值 `{text, at}`）：回合带错结束就 `recordTurnErr` 登记（存 localStorage `opensession.turnerrs`，与 drafts/queue 同生命周期、同 pruneDrafts 孤儿清理），`renderChat` 尾部 `renderTurnErrBanner()` 按当前会话重画**常驻红色横幅**（结构对齐 msgHtml 卡片，带「✕ 知道了」）。五个入口全覆盖：sendEmbed（err/请求失败）、restoreRun（续播 err/attach 失败）、createInPage / forkInPage（created 已落盘但回合中途失败→错记到新会话 file 上）。清除时机：该会话下一次成功回复（live 或 think 非空）自动 `clearTurnErr`；占用拒收**不算**回合失败（有专门的占用横幅+放回输入框路径，按文案 `/占用/` 排除）。

**验证**：假 id 的 codex resume 实测——后端 SSE 吐 `err: codex 进程异常退出（码 1）…no rollout found…`；前端横幅显示完整报错；整页刷新后 `loadDrafts` 恢复记录、openSession 重画横幅；「知道了」清除 DOM 与存储。Playwright 控制台 0 报错。

## 占用检测 + 对话分身（2026-12-07）

resume 之前先确认没有**同类 agent 进程**还持有这个会话文件（`lib/occupancy.js`）。背景实测：会话在 VSCode Codex 插件里开着时 app-server 对 rollout 文件持有句柄，页面内 resume 进程能起但审批被非交互模式直接 reject，新消息不落盘——用户看到「发了消息但对话不显示」。

- 检测手段 `lsof -F pc -- <file>`；**误报控制**：只认命令行名包含当前工具名的进程（codex 会话只被 codex 类进程挡），`tail -f` / 编辑器缓冲不算占用。
- 🔴 **codex 真正的互斥单位不是 rollout 文件**（2026-12-09 修正）：是 `~/.codex/thread-writer-locks/<uuid>.lock`（flock）。VSCode 插件的 app-server 守护**只持锁文件、不持 rollout 句柄**（codex 追加即关 rollout），只 lsof rollout 会漏判——opensession 报「没占用」，codex TUI 自己却弹 "This conversation is open in another app"。`fileHolders()` 对 codex 会话把 rollout + 锁文件一起探测（`codexLockFile()` 从文件名尾取 uuid 映射锁路径）。
- Windows 无可用 lsof 等价物 → 返回空表示「无法检测」，静默放行——误报阻塞比漏报更糟。
- 被占用时引导 **fork 分身**：从当前文件分叉一份新会话继续，原会话不受影响。占用者是 app-server 守护时提示单独说明：杀守护可释放锁，但 VSCode 插件会自动重启它（重启后不再锁本会话），根治要在 VSCode 里关掉对应会话标签。

### 打开即预检 + 输入栏上锁（2026-12-09，BOSS 实报「被占用的会话还能白打字」）

旧痛点：占用检测只在后端 `runAgentTurn` 起跑时做一次，用户对着被占的会话打完一整段话按下发送才被拒——**半截字白打**。现在把检测前移到前端「打开会话」这一刻：

- `openSession` 与消息拉取**并行**调 `probeOccupancy()`（`GET /api/session/holders`，lsof 轻查询，与后端 occupancyNotice 同源判据）。
- 占用成立 → 输入栏上方常驻琥珀横幅 `#occhint`（列占用者 pid/cmd + `⚡ 接管`/`🍴 分身继续`/`↻ 重检` 三按钮），同时 `applyOccLock()` 锁住发送键（`disabled` + `body.occ-locked` 置灰）。**输入框不锁**——草稿照常能写，占用解除后半截话直接能发。
- `sendEmbed` 入口再拦一道（竞态兜底：探测与点击之间才启动的占用者），命中占用**不清空输入框、不删草稿**，toast 引导 + 复探刷新横幅。`drainQueue` 占用期不出队（否则消息已 splice 出队又被拒 = 丢话）。
- 自愈：占用中每 15s 复探一次（`_occTimer`），对面一关进程横幅自动消失、发送恢复；空闲时不轮询。`_occSeq` 序号防切会话后旧探测回包把横幅贴错会话。
- 接管成功（`resumeTakeover`）先本地 `state.occ=null` + `_occSeq++` 立即解锁，不等探测回包。
- `/api/session/holders` 新增 `daemon` 字段（`holdersDaemon()` 抽自 occupancyNotice 同判据），横幅据此对 VSCode 插件场景追加「接管会先结束该服务、重启后不再锁本会话」说明。
- **自己不算占用（2026-12-10 修）**：新创建会话一进去就提示被占用，其实占用者是**我们自己起的 agent 子进程**。根因是 create 回合的 `meta.file` 为空（新路径要等落盘）、`meta.id` 与前端拿到的 id 也不同，`selfRuns` 按 file/id 匹配一条都命不中。修法是给回合记 **子进程 pid**（`runAgentTurn` handle 返回 → `runs.startRun` 存 `run.pid`），`runs.selfPids()` 只收 running 的 pid（防回合结束后 pid 复用误伤），`/api/session/holders` 与 `occupancyNotice(tool, file, excludePids)` 都按它剔除；`/api/session/opened` 面板按 pid 标 `self:true`+`runId`（关闭方式=停回合），并用 `claimed` 去重防同一回合列两行。

## 关闭原会话一键接管（2026-12-08）

页面内会话点「关闭」时弹窗给三条路：直接关闭 / 在其他 Agent 里恢复（自动带移交简报，见 `lib/handoff.js`）/ 加进群组继续。跨 agent 续接靠的是**自包含简报**——目标 agent 不需要能读源会话文件，纯文本粘贴即可继续（单轮正文截 900 字、默认取最近 12 轮、涉及文件最多列 30 个）。

## 未关闭会话统计与关闭（2026-12-08）

agent CLI 在页面外（终端、IDE 插件）开着的会话进程不会随页面关闭而死，日积月累导致「未关闭会话暴涨」（占内存、锁文件、resume 冲突）。`lib/occupancy.js` 的 `listOpenedSessions()` 三路反扫出一张「还开着」清单：

- **ps 命令行**：`ps -eo pid,args` 匹配各家 CLI 的 `resume`/交互进程特征；
- **lsof fd**：`lsof -F pcn +D <dir>` 找持有会话文件的进程（覆盖命令行特征认不出的插件进程）。🔴 递归**必须用 `+D`**——`lsof -- <目录>` 只匹配目录本身、不递归（实测退出码 1 空输出），早期版本误用 `--` 导致这一路信号一直全漏；多 `+D` 时**任一目录无命中 lsof 就整体退出码 1**，execFileSync 抛错但命中数据在 `e.stdout` 里，必须捡回来，不能当「无结果」丢掉。
- **cwd 时间窗**：进程工作目录 + 启动时间粗筛兜底（标 `how:"cwd"`，置信度最低，直杀前必须确认）。

**daemon 锁展开（2026-12-09）**：codex app-server 守护（VSCode 插件宿主）可同时持多把 `thread-writer-locks/<uuid>.lock`——lsof 解析时逐把收集 uuid，关联阶段把 daemon 展开成**每把锁一行**（该行 = 守护正锁住的那个具体会话），面板才能逐个接管/关闭；展开行并入更高置信行时保留 `lockedByDaemon:true` 标记（前端加「🔒插件锁定」角标）。关闭 daemon 行走 kill-pid 直杀守护（杀一次释放它全部锁），不走 close——close 会连带停掉该会话的页面内回合，而守护不是本会话独占的。

每行 `{tool, pid, file?, how}`；`file` 识别到具体会话的走行级关闭，认不到的（daemon 之类）按 pid 直杀（`POST /api/session/kill-pid`，前端二次确认）。页面内回合（`how:"self"`）不混进来——那是 `/api/run/list` 的职责，面板合并展示为「本页面体系」。入口：☰ 菜单带未关闭数徽标（boot 拉一次 + 60s 轮询，`document.hidden` 跳过；短 TTL 缓存防统计接口被打爆）。

## 指挥看板 cockpit（2026-12-08）

一屏卡片流同时指挥多个会话（借鉴 All Agents in One）。单端点 `GET /api/cockpit?hours=N`（默认 24），每卡四层信息密度，全部是**读取聚合**，发送/停止复用既有 `/api/embed`、`/api/run/stop`：

1. **运行状态**：embed runs 注册表里该会话有无 running 回合（含 startedAt 计时）；
2. **最近动作**：tail 会话文件尾部 ~96KB 解析最后几条工具调用/回复（不整读大文件）；
3. **git**：cwd 分支 + 脏文件数（15s TTL 缓存，`execFileSync` 免注入）；
4. **tokens/模型**：整文件 usage 统计按 (mtime,size) 缓存，文件没变零成本。

卡片上限 24（再多没人看，纯耗 IO）；「完成待查看」水印在前端 localStorage，后端只标 `lastKind` 供判定。

## 线程管理：置顶 / 归档 / Snooze（2026-12-09，借鉴 T3 Code）

T3 Code 的线程有 Settled / Working / Pinned / Snooze 四态；opensession「文件是真相源」，正文不归我们管，所以只做**轻量注解层** `lib/threadmeta.js`（`threads.json`，键 = 会话文件路径）：

- `pinned`：列表恒排最前 + 📌 徽标；
- `archivedUntil`：未到期 → 「活跃」视图隐藏（归档视图可见，🌙 + 唤醒时刻）；0 = 未归档；
- **Snooze 定时唤醒**：`archive(file, until)` 带到期时间戳。不做独立定时器——`requeueDue()` 在每次列表刷新时惰性清掉到期项并打 `woken` 回执（前端提示一次后 `woken-clear`），对单进程零依赖架构是明显的取舍；
- 🔴 **decorate 契约**：`getAllSessions` 有 9 个数组契约消费方，decorate 只做**原地注解**（加字段 + 稳定重排），绝不 reduce 数组——「归档隐藏」由前端按 `archived` 字段路由视图实现。另外 `/api/sessions` 走 15s SWR 缓存，注解必须在**每个返回路径**上应用（`annotate()`），只挂在 refresh() 里会导致置顶/归档操作 15 秒不可见（实测踩坑）。

前端 `public/js/threads.js`：列表行 🧷 按钮弹菜单（置顶/归档/1h/3h/今晚18点/明早8点 Snooze）+ 顶栏「活跃 / 📌 置顶 / 🌙 归档」视图 chips（归档 chip 带计数）；会话页顶栏「⋯」菜单同入口。

## Provider CLI 配置（2026-12-09，借鉴 T3 Code）

`lib/providers.js` + `public/js/providers.js`（增强面板 ⚙️ 页签）：每个 agent 工具一份本机启动配置——自定义 binary、附加命令行参数、附加环境变量，外加 **shadow home 多账号**：

- 落盘 `providers.json`（600，值支持 `~` 展开，env 键名白名单正则校验，args ≤32 个）；
- **shadow home**：`cloneHome(tool,name)` 把主 home **顶层**登录/配置文件（≤2MB，跳过目录与 `.lock/.sock/.tmp/.log`）复制到 `homes/<tool>-<name>/`、chmod 600，并把 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 指过去——同机多账号互不登出。只有 codex/claude 有官方 home 覆盖机制；其余工具仅支持 bin/args/env。空克隆回滚（登录态没带过来的影子 home 是废目录）；
- **两处消费点**必须保持一致，否则「页面内跑」与「终端里跑」配置漂移：`lib/embed/index.js` spawn 前 `applyToSpawn()`、`lib/terminal.js` 命令串 `applyToCmd()`（bin 换行首命令名、args 插命令名后、env 走 `env K=V` 前缀——Windows cmd.exe 语法不同，终端路径降级只换 bin/args）；
- 扫描根经 `homeDirs(tool)` 扩展（主 home + env 指过去的影子 home），影子会话在列表里不失踪。

## Worktree 任务隔离（2026-12-03，借鉴 Orca）

`lib/worktree.js` + `lib/api/worktree.js` + `public/js/wt.js`：

1. 恢复会话时可选在独立 git worktree 里开，不污染当前工作区；
2. 审查：列出 worktree 相对基线的改动（文件清单 + unified diff 抽屉）；
3. 回流：cherry-pick / patch 双通道 apply 回主工作区，完成「隔离 → 审查 → 回流」闭环；
4. 删除保护：有未提交改动或独有提交时 `removeWt` 抛结构化 JSON → HTTP 409 → 前端弹确认，必须带 `force`；
5. fan-out：同一需求并行开多个 worktree+agent，各自跑完后并排 diff 挑最优。

**生命周期清理（2026-12-09，借鉴 T3 Code）**——`wtLifecycle()` 给每个 worktree 补三个判定：

- `merged`：分支提交是否已全部并入主线。🔴 先 `git merge-base --is-ancestor branch main`（认常规 `merge --no-ff`——这种情况 merge-base 就是分支 tip，`mergeBase..HEAD` 恒空，只靠 ahead 计数会漏判），再 `git cherry main branch` 兜底（按 patch-id，认 rebase/squash 合并）；merged 时 ahead 置 0。
- `ahead`：相对**创建基线**（merge-base）的独有提交数；`changed`：未提交改动文件数。
- `activeAt`：目录 mtime 与 git log 最后提交时间取大 → 前端 💤 N天未动 标签。

`POST /api/worktree/prune {merged, inactiveDays, force, dryRun}`：dryRun 返回**候选清单**（含 risky 标记）供前端预览，与真实删除同一条渲染路径；risky（有独有提交/脏改动）默认保留，`force` 才删且删前把补丁导出到 `prune-log.jsonl` 留手恢复的后路。定时巡检 `schedulePrune()` 由 `settings.json` 的 `wtPrune` 控制（默认关，`enabled/merged/inactiveDays/intervalHours`），setInterval 不吊住进程退出。

## 跨设备对等协作（远程 agent 成员，2026-12-08）

让**别人电脑上跑的 agent** 加进本机房间当成员。每台 opensession 都是对等节点：别人拿「本机配对码」把我加成员（入站 `/api/peer/*`），或我拿对方的配对码加对方（出站 `lib/peer/client.js`）。实现见 `lib/peer/`（store/auth/client）+ `lib/api/peer.js` + `lib/ssrf.js`。

**双向模型**：

- **入站**（别人驱动我的 agent）：每个请求带 `X-Peer-Token`，`timingSafeEqual` 恒定时间比较；`allowLocalTurn` 关掉后对端只能浏览会话列表、不能驱动回合。`/api/peer/hello` 也**需要令牌**——否则错令牌也能通过 add 流程探测对端信息并配对成功。
- **出站**（我把远端 agent 加成员）：成员 `remote.url` 非空时 `runMember` 改走 `peerClient.runRemoteTurn`（POST `/api/peer/embed` SSE），回调接口与本地 `runAgentTurn` 同构，群引擎其余逻辑零改动。断线不杀远端回合：查 `/api/peer/run/status`，未完成则 attach 续播（`ATTACH_TRY=3`）。`created` 回带的 `file`/`id` 是**对端路径**，`bindCreated` 原样写回 `member.session`——resume 语义天然成立。cwd 用 `remoteDir`/`sess.cwd`，本机 `room.cwd` 在对端不存在，绝不顶。

**SSRF 防护（`lib/ssrf.js`）**——出站 URL 全部先过 `assertSafeUrl`：

- 协议仅 http/https；拒绝 URL 内嵌凭据；域名解析出的**所有** A/AAAA 记录逐一校验。
- 永拒段：`169.254.0.0/16`（云元数据）、`0.0.0.0/8`、`100.100.100.200/32`、IPv6 `fe80::/10`、`ff00::/8`、`fec0::/10`、`::`；主机名黑名单 `metadata.google.internal` / `metadata.goog` / `metadata`。
- 私有/回环段**默认放行**（P2P 局域网是刚需）；`OPENSESSION_PEER_STRICT=1` 时私有段也拒。
- **DNS 重绑定防护**：`pinnedLookup(ips)` 把已校验的 IP 集合钉进 http/https 的 `lookup` 选项，连接只允许命中预批准 IP；`safeRequest` 跟随重定向时**每一跳重新全量校验**（最多 3 跳）。
- 🔴 IPv4 映射形态：WHATWG URL 把 `[::ffff:169.254.169.254]` 规范化成 `::ffff:a9fe:a9fe`，点分和十六进制两种尾段都要还原成 IPv4 再复查——只认点分的正则会漏。
- 🔴 `inRange` 的 base 必须 `ip4ToInt` 转整数：`Number("169.254.0.0")` 是 NaN，`NaN & x` 恒为 0，**整条规则静默失效**（首轮单测才暴露）。
- 本机 fake-ip 代理（198.18.0.0/15）曾把 example.com 误拦——该段不是元数据段，撤销，改用主机名黑名单兜真实 GCP。

**配对与数据**：`~/.config/opensession/peer.json`（600）存本机 peerId / inboundToken / 对端列表（token 不回传前端列表原文）。配对码 = 本机地址 + inboundToken 两行；换令牌立刻踢掉所有旧配对。

**真实跨机部署提醒**：服务默认只绑 `127.0.0.1`，对端连不到——需 `OPENSESSION_BIND=<可路由IP>` 加绑（服务无登录鉴权，务必只绑局域网/VPN 网段）。

**踩过的坑**：

- `/api/peer/embed` 连接挂死：路由里先 `sseHead(res)` writeHead，`embedRun` 内部**又** writeHead → ERR_HTTP_HEADERS_SENT，SSE 空返回、群回合永远 running。修复：embed 分支不能先写头（attach 分支自己 writeHead 所以保留）。
- `/api/peers/add` 404：`chk.url` 是 URL 对象，字符串化带尾斜杠，再拼路径成双斜杠。所有拼接前 `url.replace(/\/+$/,"")`。
- 改代码后**两个实例都要重启**——B 实例跑旧代码曾让「错令牌配对应失败」的测试假通过。

## HTTP 接口

> **所有写请求（非 GET/HEAD）的通用前置校验**（2026-12 审查后加，见「踩坑备忘」第一条）：
> ① 来源同源——`Origin`/`Referer` 的 host 必须等于请求 `Host`，无两者视为非浏览器客户端放行；
> ② 有载荷必须 `Content-Type: application/json`，`text/plain` 等一律 415。
> 违反时返回 `403`（跨站）或 `415`（媒体类型），**不会进入业务逻辑**。
> `/api/peer/*` 由别的 opensession 实例直连、无 Origin，走「非浏览器放行」分支。
> curl 手工调写接口必须带 `-H 'Content-Type: application/json'`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/sessions?force=1` | 五家会话列表（按 mtime 倒序） |
| GET | `/api/session?file=&tool=` | 单会话消息数组，每项 `{role,time,text,tool,think,toolFull?}`（`think` 为思考过程，可能为空串/缺失；`toolFull` 为完整命令，仅摘要装不下时存在） |
| GET | `/api/models` | 模型目录 + 思考强度档位 |
| GET | `/api/search?q=&tool=&since=` | 全文搜索（正文 + 思考 + 命令）。返回 `{q,took,total,truncated,results[]}`，每条结果含 `count` 与最多 6 个 `hits[{i,role,field,fieldLabel,pre,hit,post}]`；`field` 为 `text`/`think`/`tool`，`since` 为毫秒时间戳 |
| GET | `/api/peek?path=&cwd=&line=&from=` | 本地文件预览。`kind` 为 `text`（含 `lines[]`/`from`/`to`/`totalLines`）/`image`/`dir`/`binary`；路径可带 `:44` 或 `#L96`；`cwd` 用于解析相对路径；`from` 翻页取窗口 |
| GET | `/api/raw?path=&cwd=` | 原样字节（图片预览 / 下载） |
| POST | `/api/open` | 用编辑器打开并定位到行（`{path, line}` → `{ok, via}`）；依次尝试 code / codium / cursor / subl / idea，最后退回系统默认程序 |
| GET | `/api/export?file=&tool=&title=&id=&cwd=` | 导出 Markdown |
| POST | `/api/resume` | 在终端恢复会话 |
| POST | `/api/new` | 在终端新建会话 |
| POST | `/api/embed` | 页面内会话（SSE 流）。`create:true` 时新建，其余字段为 `tool/cwd/message`；事件有 `{t:"delta",s}`（正文）、`{t:"think",s}`（思考）、`{t:"err",s}`，结束后回 `{t:"created",tool,id,file}` 与 `{t:"done"}` |
| POST | `/api/delete` | 删除单个会话（移入回收站） |
| POST | `/api/delete-batch` | 批量删除，逐条校验，非法项跳过 |
| GET | `/api/trash` | 回收站位置 + 当前平台（`{dir, platform, isWin, isMac}`，前端据此切换文案） |
| GET | `/api/gw/state` | 网关全量状态（供应商含掩码后的 key、路由组、模型表、用量统计、routing 模式与降级标注、端点表） |
| POST | `/api/gw/provider` | 新增 / 修改 / 删除供应商、改密钥、测连通、拉上游模型清单（`action: add\|update\|remove\|removeKey\|setKeys\|test\|fetchModels`） |
| POST | `/api/gw/group` | 新增 / 修改 / 删除路由组 |
| PUT | `/api/gw/settings` | 开关网关、默认供应商、重试次数、故障转移开关 |
| GET / POST | `/api/gw/agents` | GET 探测三家 CLI 的现状（含 `viaGateway` / `brokenBase`）；POST 带 `action: apply\|off\|restore` 与 `agent`：`apply` 接入（顺带记模型、存定版快照）、`off` 回到开启之前、`restore` 退回上一次改动前 |
| GET | `/api/gw/usage` | 用量明细（`?since=&limit=`，倒序）。**必须先判 DELETE**：GET 分支若不带方法校验，`DELETE` 会被它接走，返回 `{rows:[]}` 却一行没删 |
| DELETE | `/api/gw/usage` | 清空用量记录（配置不受影响） |
| POST | `/gw/v1/chat/completions`<br>`/gw/v1/responses`<br>`/gw/v1/messages` | 网关转发入口（未启用时 503） |
| GET | `/api/browse?path=` | 列子目录（目录选择器用，`lib/cwd.js browseDir`，规则与新建会话一致） |
| GET | `/api/handoff?file=&tool=&turns=` | 会话移交简报（自包含纯文本，跨工具续接用） |
| GET | `/api/session/holders?file=&tool=` | resume 前占用检测（lsof 查会话文件+codex 写锁，返回持有进程 + `daemon` 标记；无法检测的平台返回空）；前端打开会话即调它做输入栏预检 |
| GET | `/api/session/opened` | 未关闭会话清单（ps/lsof/cwd 三路反扫 + 页面内回合合并，每行 `{tool,pid,file?,how}`，短 TTL 缓存） |
| POST | `/api/session/kill-pid` | 按 pid 直杀识别不到会话的进程（前端须二次确认） |
| POST | `/api/session/close` | 页面内会话关闭钩子（前端据此弹「接管 / 群组恢复」引导） |
| GET | `/api/cockpit?hours=` | 指挥看板聚合数据：运行状态 + 尾部最近动作 + git 分支/脏数 + tokens/模型（卡片 ≤24） |
| GET | `/api/threads/*` | 线程注解见下（`lib/threadmeta.js`，decorate 只原地加字段不动数组契约） |
| POST | `/api/threads/pin` | `{file,on}` 置顶开关 |
| POST | `/api/threads/archive` | `{file,until}`；`until>0` = Snooze 定时唤醒（epoch ms），0/缺省 = 无限期归档 |
| POST | `/api/threads/unarchive` / `/api/threads/woken-clear` | 取消归档 / 清除唤醒回执（前端提示一次后调） |
| GET | `/api/todos` / POST `/api/todos/toggle` | 跨会话待办清单 / 勾选状态（状态存 `todos.json`，条目每次重扫生成；正文解析走 search 缓存 + 4 并发池，秒开） |
| GET | `/api/usage?days=` | token 用量矩阵（会话 usage 行 + 网关用量两路聚合，按 Agent × 按日；文件级 (mtime,size) token 缓存与 cockpit 共用，启动 2s 后后台预热） |
| GET | `/api/run/list` `/api/run/status?runId=` / POST `/api/run/attach` `/api/run/stop` | 回合注册表（`lib/embed/runs.js`）：列出进行中/刚结束的回合、查状态、按 `since` 断线续播（SSE）、显式终止 |
| GET | `/api/worktree/status` / `/api/worktree/diff?path=` | worktree 总览（分支/脏状态/领先提交数/fan-out tag）/ 相对基线 diff |
| GET | `/api/worktree/lifecycle` | 带清理判定的总览：`merged`（is-ancestor + cherry 兜底）/ `ahead` / `changed` / `activeAt` / `protected` |
| POST | `/api/worktree/prune` | `{merged,inactiveDays,force,dryRun}` 批量清理；dryRun 返回候选（含 risky）供预览；risky+force 删前补丁存档 `prune-log.jsonl` |
| GET / POST | `/api/worktree/prune-config` | 自动巡检配置（settings.wtPrune：enabled/merged/inactiveDays/intervalHours）+ lastPrune |
| POST | `/api/worktree/mergeback` / `/api/worktree/remove` | 一键回流（cherry / patch）/ 删除（脏或有独有提交 → 409 + 结构化 JSON，需 `force`） |
| POST | `/api/resume-worktree` | 在独立 worktree 里恢复会话 |
| POST / GET | `/api/fanout/start` / `/api/fanout` `/api/fanout/board` `/api/fanout/kill` | fan-out 并行对比：起多路 worktree+agent / 状态 / 共享板 / 终止 |
| GET | `/api/providers` | 五个工具的启动配置视图（bin/binResolved/args/env/homeEnvKey/homeDir/shadowHome/shadowExists） |
| POST | `/api/providers/set` | `{tool,bin,args,env}` 全量覆盖单工具配置（env 键名正则白名单，值支持 `~`） |
| POST | `/api/providers/clone-home` / `/api/providers/remove-home` | 克隆影子 home（`{tool,name}`，仅 codex/claude）/ 删除并把 home env 指回主 home |
| GET | `/api/rooms` / `/api/room?id=` / `/api/room/events?id=` | 房间摘要列表 / 单房间全量 / 房间 SSE 事件流（`msg`/`mstart`/`mdelta`/`mthink`/`mdone`/`queue`/`room`） |
| POST | `/api/room/create` `/api/room/send` `/api/room/stop` `/api/room/member` `/api/room/delete` `/api/room/board` | 建房 / 发言入队（`@名字` 可点名）/ 停当前回合 / 成员增删（`act:add` 支持 `remote:{url}`+`remoteDir`+`session` 续接）/ 删房 / 房间读写黑板 |
| GET / POST | `/api/board` `/api/board/put` `/api/board/del` `/api/board/clear` | 全局记忆库（黑板）：KV 读 / 写 / 删 / 清空（`lib/board.js`） |
| GET / POST | `/api/memory/state` `/stats` `/verify` `/search`（`?mode=list` 标题清单）`/since` `/core` `/put` `/del` `/sync` `/strip` `/reset-watermark` `/block` `/topics` `/heal` `/heal-state` `/import-history` `/import-state` `/freeze` `/freeze-state` | 共同记忆：状态 / token 统计 / 五家一致性 / 预算检索 / 水位增量 / 设 core / 增删条目（自动同步，冻结期只算不写）/ 同步 / 回滚 / 重置水位 / 主题索引 / 自愈及记账 / 历史分析结论导入及记账 / 同步冻结开关与 md5 基线（`lib/memory/`） |
| GET / POST | `/api/feishu/config` / `/api/feishu/start` `/api/feishu/stop` `/api/feishu/bind` / `/api/feishu/status` | 飞书/Lark 桥凭据、启停、会话↔房间绑定、连接状态 |
| GET / POST | `/api/peers/config` | 本机对等身份 + 入站令牌 + 对端列表（token 不回传原文）/ 改开关 `enabled` `allowLocalTurn` 或 `rotToken` 换令牌 |
| POST | `/api/peers/add` `/api/peers/ping` `/api/peers/del` | 配对新机器（先过 SSRF 校验再 hello 验令牌，通过才入库）/ 重测对端 / 解除配对 |
| GET | `/api/peers/sessions?url=` | 代理浏览对端会话列表（要求该对端 `ok:true`） |
| GET | `/api/peer/hello` `/api/peer/sessions` | **入站**（需 `X-Peer-Token`）：自报家门（peerId / 工具清单 / 版本）/ slim 会话列表 |
| POST | `/api/peer/embed` | **入站**：对端请求在本机跑一个回合（SSE 流，事件同 `/api/embed`；受 `allowLocalTurn` 控制）。🔴 不能先 `sseHead`——`embedRun` 自己 writeHead |
| POST / GET | `/api/peer/run/attach` / `/api/peer/run/status` | **入站**：断线续播 / 回合状态查询 |
| POST | `/api/peer/run/stop` | **入站**：显式终止本机回合（kill 只经这条路传递，断线不杀） |

## 删除会话

两种入口，都是**移入回收站**，不是物理删除：

| 方式 | 操作 |
|---|---|
| 单条 | 鼠标移到会话条目 → 右侧出现垃圾桶图标 → 点击 → 确认 |
| 批量 | 点筛选栏右侧「☑ 多选」→ 勾选多条（或「全选本页」）→「删除选中」 |

删除后文件进回收站，可还原：

| 平台 | 去向 | 还原方式 |
|---|---|---|
| Linux | `~/.local/share/Trash/{files,info}` | 文件管理器「回收站」 |
| macOS | `~/.Trash`（即 Finder 的「废纸篓」） | Finder 废纸篓，可拖出还原 |
| Windows | `$Recycle.Bin` | 桌面回收站 |

### 安全边界（`lib/trash.js`）

会话文件全在你的个人目录里，所以删除做了三层收窄，**不要为了省事改成 `fs.unlink`**：

1. **路径白名单**：`realpath` 解析后必须落在五家工具的会话目录内，`~/.claude/projects/../../.ssh/id_rsa`
   这类穿越会被拒（403），符号链接逃逸同理。Windows 下比较路径会折叠大小写
   （`C:\Users\Alice` 与 `c:\users\alice` 视为同一目录），否则真实路径会被误判越界。
2. **文件名白名单**：只允许 `.jsonl`（dsh 额外认 `.jsonl.zstd`）；hermes 只认 `session_*.json`，索引 `_index.json`、
   诊断用的 `request_dump_*.json` 一律拒绝。
3. **dsh 按目录删**：dsh 会话是一个目录（正文 + `session.lock`），只搬走 `.zstd` 会留孤儿目录。
   所以 `resolveDeletable` 会返回 `trashTarget`（指向父目录），三个平台的回收站实现都支持目录。
   **目录内容必须刚好是 `session.v4.jsonl.zstd` + `session.lock`**，多一个文件就拒删——
   防止把用户自己塞进会话目录的东西一起搬走。
4. **回收站而非删除**：
   - Linux 按 freedesktop 规范写 `files/` + `info/*.trashinfo`，重名自动加 `.1`、`.2` 不覆盖。
   - macOS 直接 `rename` 进 `~/.Trash`，重名按系统习惯变成 `name 2.jsonl`（编号在扩展名前）。
     默认不走 Finder（`osascript`）——那需要 Automation 权限，无人值守时会被 TCC 静默拒绝；
     想用 Finder 删（换取「放回原处」菜单）可 `OPENSESSION_MAC_TRASH=finder`，失败自动退回。
   - Windows 走 Shell API（`Microsoft.VisualBasic.FileIO.FileSystem.DeleteFile` +
     `SendToRecycleBin`），与在资源管理器按 Delete 等效。**不能用 `fs.unlink`** —— 那是真删，
     进不了回收站。

> 批量删除是逐条校验的：一批里混进非法路径，合法的照删，非法的单独报错返回，不会整批失败。

## 跨平台改造（2026-11-23）

原来只有 Linux 实现。改造的思路是**只抽差一层，其余零改动**：

```
lib/platform.js          平台差异集中层：命令定位 / .cmd 转发 / 开 URL / 回收站位置
lib/terminal.js          统一入口（命令模板 + 按平台 require 实现）
lib/terminal-linux.js    Linux：终端候选 + sandbox DBus + /proc 探 GUI 环境
lib/terminal-mac.js      macOS：写 .command + open（跟随用户默认终端）
lib/terminal-win.js      Windows：start + 临时 .cmd
lib/trash.js             统一入口（路径白名单校验，三平台完全共用）
lib/trash-linux.js       freedesktop 回收站
lib/trash-mac.js         macOS 废纸篓 ~/.Trash
lib/trash-win.js         系统回收站（Shell API）
```

**刻意共用的部分**（不要重复实现）：会话扫描、正文解析、Markdown 渲染、路径白名单校验、
前端所有交互。这些与操作系统无关，分叉只会引入不一致。

**不得不分叉的部分**：终端启动、回收站搬运、开机自启、桌面快捷方式。

几个 Windows 特有的坑（都已处理，细节见「踩坑备忘」）：

- `PATH` 分隔符是 `;`，可执行后缀不固定（`PATHEXT`），`claude` 实际是 `claude.cmd`
- Node 18.20+ 直接 spawn `.cmd` 会 EINVAL，必须经 `cmd.exe` 转发
- `start` 的第一个带引号参数会被当窗口标题吞掉 → `start "" <目标>`
- 批处理里 `%` 是变量展开符，字面量要写 `%%`
- 回收站只能用 Shell API，`fs.unlink` 是真删

macOS 侧的三个要点：

- **终端**：没有 DBus activation、也没有 `start`。可用机制是 `.command` 文件——可执行的
  shell 脚本，双击即由系统默认终端在新窗口执行。所以写 `.command` 再 `open` 它，
  Terminal / iTerm / Warp 用户各自生效，我们不硬编码终端名。
- **引号**：`.command` 是 bash 脚本，命令串直接落盘会被 `$`、反引号、`;` 展开
  （会话目录是用户自己取的名，这些字符都合法）。所以先分词、再按 POSIX 规则逐词单引号引用，
  单引号内部的 `'` 写成 `'\''`。
- **废纸篓**：`~/.Trash` 就是 Finder 那个废纸篓，`rename` 进去即"可还原的删除"，
  不需要 Automation 权限。走 Finder（`osascript`）虽然能拿到「放回原处」元数据，
  但要 TCC 授权、无人值守时会被静默拒绝，所以只作可选、且失败自动退回。

**验证边界**：代码在 Linux 上实测通过（会话列表、解析、页面内恢复、**页面内新建
codex / claude / pi 三端到端跑通**、删除进回收站、Playwright 端到端、前端平台分支切换）。Windows 侧做了静态验证——用 PowerShell 7 的
`Parser::ParseFile` 校验 `install.ps1` 语法，并抽出 `New-Launcher` 函数实跑、
检查生成的 VBS 无残留占位符、引号拼接正确、UTF-16LE+BOM 编码正确。
macOS 侧做了三项可做得的验证：伪造 `process.platform = "darwin"` 确认模块分派
（`trash-mac` / `terminal-mac` 被加载、`trash-linux` 完全未加载）、用假 `uname` + 隔离
`HOME` 跑通 `install-mac.sh` 的安装/状态/卸载三档（产物用 `plistlib` 解析校验、`.command`
与 `launch` 用 `bash -n` 校验、`.icns` 逐块校验 PNG 头与尺寸）、把 `requote()` 的产物交给
真实 bash 解析，确认 `$HOME`、反引号、`$(...)`、`;`、`&&`、单引号全部原样成为参数而不被执行。
**三个平台都没有实机之外的第二台机器**：Windows 与 macOS 的最终确认仍需在真机上各跑一遍。

macOS 首次上机请重点看：双击桌面 `.app` 能否打开、终端恢复是否按你的默认终端弹窗、
删除是否真的进了 Finder 废纸篓。

## 踩坑备忘

- **回环 ≠ 只有我能访问（2026-12 审查最大发现）**：绑 `127.0.0.1` 只挡得住「别的机器」，挡不住「本机浏览器里的任意网页」。`Content-Type: text/plain` 的跨站 POST 属于 CORS simple request，**不触发预检**，前端连响应都读得到。实测一条 `fetch` 打 `/api/resume` 即以服务账号执行任意命令（本机 `liu` 在 sudo 组且 NOPASSWD）。修法是三道独立闸门：来源同源 → 有载荷必须 JSON → 参数白名单，缺一层都不闭环。
- **`escAttr` 放进 `onclick` 里是无效防护**：浏览器先把属性里的 HTML 实体**解码**，再把结果当 JS 解析。`escAttr("x');alert(1);//")` 产出 `x&#39;);alert(1);//`，解码回来就是可执行的 `x');alert(1);//`。HTML 转义与 JS 字符串转义是两套规则，不存在「转得够彻底」的写法。不可信字符串一律 `createElement` + `textContent` + `addEventListener`，别拼事件属性。
- **`rl.close()` 是同步派发 `close` 事件的**（实测）：`forEachLine` 里 `rl.close(); reject(e)` 的顺序等于白写——`close` 处理器已经把 Promise resolve 成「成功读了 N 行」，后面的 reject 静默失效。必须先 settle 再 close。症状极隐蔽：解析器抛错却报成功，调用方把**残缺结果当正常数据缓存**。
- **同一个攻击面往往不止一个入口**：`/api/resume` 走 `terminal.resumeSession` 有校验，`/api/resume-worktree` 走 `worktree.createAndResume` 自己拼命令——只堵前一个，换个接口照样注入。校验必须抽成 `assertResumeArgs` 供两处共用，而不是复制粘贴。
- **POSIX 单引号是唯一无二次展开的形式**：双引号内 `$`、反引号、`\` 仍会被 shell 解释。`providers.applyToCmd` 原来用 `'"' + bin.replace(/"/g,'""') + '"'` —— 那是 cmd.exe 的转义规则，放进 bash 里遇到 `"` 直接语法错。必须按平台分：Windows 用双引号加倍，POSIX 用 `shellQuote`。
- **`terminal-mac.requote` 只认双引号是隐患**：命令模板改成单引号后，它会把单引号当普通字符、整段再套一层引号，传给 CLI 的路径凭空多两个单引号（静默跑错会话）。引号解析必须单双都认。
- **测试必须先解决隔离**：`~/.config/opensession/` 是硬编码的，单元测试一跑就会写真实的 `gateway.json`（含密钥）和 `memory.json`（含对话）。加 `OPENSESSION_CONFIG_DIR` 环境变量覆盖是加测试的**前置条件**，不是可选项。且必须在 `require` 业务模块**之前**设置——模块常量在首次 require 时就固化了。
- **sandbox DBus**：WorkBuddy 的 user namespace 把内部 uid 0 映射宿主 1000，gnome-terminal 发 EXTERNAL 认证用 `getuid()=0` 的凭据 → 永远被拒。解法是包一层 `unshare --user --map-user=1000 --map-group=1000`。
- **DISPLAY 不能写死**：服务由 `Linger` 在登录前就起来了，此刻还没有桌面，`DISPLAY` 是空的。
  `lib/terminal.js` 的 `detectGuiEnv()` 在每次点「恢复会话」时扫 `/proc/*/environ` 现取
  gnome-shell / gnome-session 的 `DISPLAY`、`XAUTHORITY`、`DBUS_SESSION_BUS_ADDRESS`
  （60 秒缓存，**探测失败不缓存**），所以开机自启、换会话、X11/Wayland 切换都不受影响。
- **`StartLimitIntervalSec` 属于 `[Unit]`**：写进 `[Service]` 会被 systemd 249 静默忽略，只打一行
  `Unknown key name` 警告，退避策略实际不生效。
- **busctl 的 `--address=` 不能用变量**：`--address="$VAR"` 报
  `Failed to create bus message: Invalid argument`，必须把 `unix:path=...` 字面量直接拼上。
- **sandbox 里 `systemctl --user` 连不上总线**（uid 0 与 bus 期望的 1000 不符）：要么
  `unshare --map-user=1000 --map-group=1000` 后调，要么改用 `busctl --address=unix:path=/run/user/1000/bus`。
- **`gio set metadata::trusted`**：GNOME 信任标记存在 dconf 里，**必须带会话 bus**
  （`DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus`）才写得进去，只 unshare 不够。
- **pi --list-models**：表格输出走 **stderr**。原来用 `execSync("pi --list-models 2>&1")` 靠 shell 重定向，
  Windows 的 cmd 下语义不同，已改为 `spawnSync` 分别读两个流再拼接（`lib/platform.runToolSync`）。
- **Node 18.20+ 不能直接 spawn `.cmd`**：CVE-2024-27980 修复后对 `.cmd`/`.bat` 抛 EINVAL。
  Windows 上 `claude` / `codex` 都是 npm 装的 `.cmd` shim，必须经 `cmd.exe /d /s /c ""exe" args"` 转发
  （`lib/platform.spawnTool` 统一处理）。
- **cmd.exe 的引号有两套规则**：`/c` 后接引号串时，加不加 `/S` 的剥离方式不同，目标命令自己还可能带引号。
  「拼一层再转义」在路径含空格时必崩。Windows 终端恢复改成把命令写进临时 `.cmd`，
  只让 `start "" <file>` 去跑文件，彻底绕开转义。
- **`start` 的第一个带引号参数是窗口标题**：写成 `start "C:\path\x.cmd"` 会把路径当标题吞掉，
  必须 `start "" "C:\path\x.cmd"`，那个空标题占位不能省。
- **systemd 用户服务的 PATH 只有 `/usr/bin:/bin`**：codex / claude / pi 装在 `~/.npm-global/bin`
  这类用户目录里，不补 PATH 会导致页面内恢复报「未找到命令」、`pi --list-models` 返回空。
  `bin/opensession-service` 已把常见用户 bin 追加到 PATH 末尾（不覆盖系统路径优先级）。
- **pi --session**：cwd 必须与会话原目录一致，否则只打印提示不执行。
- **占用拦截不能清输入框**：`sendEmbed` 在占用竞态下拒消息时，若沿用正常发送路径的「清空 textarea + 删草稿」，用户半截话直接蒸发。必须保留文本、写回 drafts，并 toast「已放回输入框」。同理 `drainQueue` 自动出队要先查占用再 splice——先出队再被拒等于丢话。
- **嵌套弹窗的 z-index 要按「谁唤起谁」排**：`#dirmodal` 最初 11（只嵌在 `#modal` 9 之上），后来 Fan-out(55)、群聊(60) 也复用它，不改层级就会被宿主弹窗盖住——表现为「点了 📁 没反应」。复用型浮层（目录选择器、命令面板）应统一高于所有宿主弹窗。
- **待办/用量首开 6s 的锅在「串行 + 无内容缓存」**：列表有缓存不代表点开就快——待办要逐会话 `loadMsgs`、用量要逐文件读 usage 行，原代码都是串行 for，394MB 全卡在磁盘等待。改法见 DESIGN §3.14：文件级 (mtime,size) 缓存 + 4 并发池 + 启动预热。**预热坑**：`scanTodos({limit:1})` 只解析头部几个会话就 break，等于没预热，重启后首查仍 12s；预热必须跑默认全量、丢弃结果。
- **常驻内存别盯着缓存砍，先看整文件行数组**：稳态 RSS 175MB、重启瞬间 VmHWM 冲到 1.2GB。缓存（search 400 条 / token 500 条）存的是解析后正文，实测全部才 3.2M 字符——是正向投资，砍它只会变慢。真正失控的是 `readLines` 把整个 jsonl（单文件最大 99MB）**整行数组**攒进内存再解析，「行数组 + 每行 JSON」双份驻留；叠加预热 `Promise.all([usage,todos])` = 同一刻 8 个大文件并发，堆被撑高后 V8 不主动还 OS。改法见 DESIGN §3.15：流式 `forEachLine`（parseSession/tokensFromFile 逐行不攒数组）+ 预热改串行 `.then()` + wrapper `--max-old-space-size=384`。实测峰值 1.2GB→207MB、稳态 175MB→142MB，接口仍秒开。
- **`renderChat` 整体重建会把即时气泡冲掉**：`sendEmbed` 收尾必调 `openSession` → `renderChat` innerHTML 重画 #main，`appendLiveMsg` 贴的错误气泡连带节点一起蒸发，刷新后更是什么都不剩。凡是「回合终态要留下可见痕迹」的信息，必须登记到会话级 Map（`state.turnErrs`）+ localStorage，由 `renderChat` 尾部统一重画——不能只靠即时 DOM。
- **后端错误兜底条件过严会静默**：`close` 分支原来是 `code!==0 && !gotAny && !errBuf` 才报——CLI 跑到一半崩（有部分输出、stderr 有字）时一个 `err` 事件都不发，前端只收到裸 `done`。改成非零退出码一律报（附 stderr 尾巴），同时给 stderr 兜底加 `!extraErrText` 守卫，防止同一次失败推两条重复报错。
- **占用拒收 ≠ 回合失败**：`r.errs` 里混着占用文案（走「放回输入框+刷新占用横幅」的专门路径），`recordTurnErr` 前必须按 `/占用/` 排除，否则同一件事出现两条红横幅。
- **前端不再内嵌在 Node 模板字符串里**：拆分后 HTML/CSS/JS 是独立文件，不存在模板转义问题。
- **列表按钮不要用内联 `onclick` 拼路径**：会话路径含中文、括号、单引号时会打断属性。
  `delbtn` 改成 DOM API + `addEventListener` 绑定（实测 `SP_TEST_(3).jsonl` 这类括号路径能正常删）。
- **WorkBuddy sandbox 会拦截删除**：`CODEBUDDY_SAFE_DELETE_ENABLED=1` + `NODE_OPTIONS` 注入的
  `node-language-shim.cjs` 会把 `unlink` 变成「移入沙箱回收站」，在**同一进程内连续删同名文件会
  不断产生 `.1.2.2` 这样的副本**。清理测试文件时要 `env -u NODE_OPTIONS -u CODEBUDDY_SAFE_DELETE_ENABLED`
  才删得干净（服务本身跑在 systemd 里，不受这个影响）。
- **Markdown 行内解析必须先占位再替换**：`target="_blank"` 里的下划线会被 `_斜体_` 规则吃成
  `target="<em>blank"`，链接与行内代码必须先换成占位符、等强调规则跑完再还原。
- **嵌套列表的 `<ul>` 必须在父 `<li>` 内部**：直接往闭合标签后追加会生成
  `<ul><li>a</li><ul>…</ul></ul>` 这种非法结构。做法是插入子列表前先去掉父项的 `</li>`。
- **「思考过程没了」先查上游再查自己**（2026-12-09）：codex 各家供应商同日改成
  加密推理（`summary:[]` + `encrypted_content`），CLI 参数救不回来。用
  `grep -c '"summary":\[{' ~/.codex/sessions/<日期>/*.jsonl` 对比新旧 rollout 即可定责。
  前端处置：恢复回合预建「（推理中…）」呼吸占位块，终态无增量则摘掉，不谎称推理过。
- **气泡去掉 `pre-wrap` 后连带影响流式消息**：`embed.js` 的 `appendLiveMsg` 原来靠 `pre-wrap`
  保留换行，现在改 Markdown 后要显式加 `.raw`，并且流式结束后一次性 `mdToHtml()` 转换
  （边打字边解析会闪烁）。
- **视觉重设计（v2）只改样式不动 DOM/JS**：新观感全部靠 `:root` 令牌重写 + 文件末尾追加块层叠覆盖实现，
  不新增 JS 生成的 class、不碰 `renderChat`。几个 CSS 层叠/合成的坑（子 agent 审查逐条核实后修复）：
  - **`backdrop-filter` 会凭空造堆叠上下文**：给 `#inputbar` 加毛玻璃后它变成 `z:auto` 上下文，
    内部 `.ddlist`（`z:60`）被困住、反被 `#navfab`/`#outline`（`z:8`）压住 → 补 `z-index:9` 复原层序。
  - **同特异性 hover 只覆写部分属性会「漏底」**：`button.primary:hover` 若只写 `filter` 不写 `background`，
    旧深蓝渐变仍生效，新深字压上去对比度跌到 3.8:1（不达 WCAG AA）→ hover 必须把 `background` 一起重写。
  - **位移型 hover 要收进 `@media (hover:hover) and (min-width:641px)`**：小米类自报 hover 的触屏
    同时满足 `hover:hover` 与窄屏，否则点一下列表行会右跳 2px、按压残影复活。
  - **`renderChat` 每次全量重绘消息 DOM**：不能给 `.msg` 加逐条入场动画（整屏反复闪 + 干扰
    `.msg.hitflash` 定位闪烁）；入场感只保留在一次性挂载的弹窗/全屏视图上。
  - **「末尾追加覆盖」策略对后加载的 CSS 失效**：`gateway.css`/`tools.css`/`room.css` 在 `index.html`
    排在 `app.css` 之后，同名规则后表获胜 → 跨文件的新样式（tab 渐变、bar 玻璃）必须搬进各自 CSS 末尾。
  - **手机档 `#side` 是全屏抽屉**：追加块的右缘 1px 亮线 + 辉光 + `backdrop-filter` 要限定
    `@media (min-width:641px)`，否则违背「列表铺满无边框」且低端安卓折叠动画逐帧合成开销大。
- **SWR 缓存路径不吃 decorate**：`/api/sessions` 命中 15s 缓存时直接回缓存数组，注解只挂在 `refresh()` 里会导致置顶/归档操作最长 15 秒不可见 → `annotate()`（requeueDue + decorate）挂在 **getAllSessions 的每个返回路径**上；threadmeta.load 有 mtime 缓存，每次调用近乎零成本。
- **`git merge --no-ff` 让 merged 判定漏报**：合并后 merge-base 恰好等于分支 tip，`mergeBase..HEAD` 计数恒 0，旧代码「ahead>0 才跑 cherry」直接跳过判定 → 先 `merge-base --is-ancestor branch main`（认常规合并的血缘），`git cherry`（patch-id）只兜 rebase/squash。
- **prune dryRun 不能返回空数组**：预览与真实删除必须走同一条渲染路径（返回候选+ risky 标记），否则前端「预览要删哪些」永远显示空表，用户第一眼看不到会删什么。
- **future 时间别用 fmtRelTime**：它按「x 前」格式化过去时刻，Snooze 唤醒时间直接 `toLocaleTimeString` 取时:分。

## 许可证

[MIT](LICENSE) © 2026 1670295969


