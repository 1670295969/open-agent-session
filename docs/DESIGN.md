# OpenSession 设计文档

面向要理解 / 修改架构的人。操作说明见 [USAGE.md](USAGE.md)，实现细节与踩坑见 [README](../README.md)。

> **维护约定**：每次功能更新必须同步更新本文档——至少覆盖：受影响的架构分层、新增的设计决策（背景→方案→取舍）、新增数据文件、安全边界变化。与 README 的「功能总览」「HTTP 接口」表和 USAGE 的操作章节保持同一提交内更新。

---

## 1. 设计目标与总原则

1. **零依赖单进程**：核心只用 Node 内置模块。唯一例外是飞书桥的官方 SDK（`@larksuiteoapi/node-sdk`），懒加载、不启桥不需要。部署 = 拷目录 + `node opensession-server.js`。
2. **只读优先**：聚合查看五家 CLI 的历史会话，本身**不落新数据、不改已有文件**；所有写操作（恢复、发消息、删除）都明确对应用户动作，删除一律进系统回收站。
3. **本地即信任边界**：默认只监听 `127.0.0.1`。本机 UI 的请求视为已鉴权（信任级），不做登录体系——这是全部鉴权设计的基线，跨机能力（网关对外、对等协作）在此之上单独加门。
4. **回合与连接解耦**：agent 回合的生命周期不归 HTTP 连接管。连接断了只摘订阅，回合照常跑完、结果可续取。这条原则贯穿页面内会话、群聊、对等协作三处。
5. **「见过即抬水位」的增量哲学**：凡是要把历史上下文喂给 agent 的地方（群聊 gap、黑板 boardSeq、SSE attach 续播、远程回合重连），都用同一套 seq 水位机制——只补没见过的，绝不重发全量。

## 2. 架构分层

```
opensession-server.js          入口：HTTP 服务 + 监听地址（127.0.0.1 + OPENSESSION_BIND）+ 自动开浏览器
    │
lib/router.js                  路由总入口：只做「前缀 → 域模块」分发，无业务逻辑
    ├── api/sessions.js        会话浏览域（列表/正文/导出/模型/搜索/删除/回收站/线程注解）
    ├── api/run.js             会话执行域（新建/终端恢复/embed SSE/移交简报/占用查询/未关闭会话统计）
    ├── api/worktree.js        Worktree 域（审查/回流/删除保护/fan-out/生命周期清理）
    ├── api/cockpit.js         指挥看板聚合（单端点 GET /api/cockpit）
    ├── api/providers.js       Provider CLI 配置域（/api/providers*）
    ├── api/rooms.js           会话室域（群聊 + 黑板 + 飞书桥）
  ├── api/memory.js          共同记忆域（五家同源，独立于 magpie）
    ├── api/peer.js            对等协作域（入站 /api/peer/* + 管理 /api/peers/*）
    ├── api/misc.js            杂项（文件预览/目录/待办/用量）
    └── gateway/api.js+proxy   网关（/api/gw/* 管理 + /gw/v1/* 模型转发）

业务内核（被 api/* 调用，不直接碰 HTTP）：
  sessions.js + scanners/*     扫描五家会话目录 → 统一会话索引
  parsers/index.js             各家格式 → 统一消息结构 {role,time,text,tool,think,toolFull?}
  embed/                       页面内回合：index.js(runAgentTurn) + adapters/*(各家参数/输出) + runs.js(注册表)
  groupchat/                   房间 store + 串行泵 engine（成员回合 = 本地 embed 或远程 peer client）
  peer/ + ssrf.js              对等身份/配对/出站客户端 + 出站 URL 安全校验
  feishu/                      WSClient 长连接桥
  gateway/                     供应商池/翻译/转发/agent 指向
  board.js todos.js usage.js handoff.js occupancy.js worktree.js  单文件能力模块
  threadmeta.js providers.js   轻量注解/配置层（会话正文/CLI 启动各自的「我们自己的那份状态」）
  基础设施：config platform utils cwd static trash* terminal* models exporter fileview search zstd

public/                        前端（无框架、无构建，脚本平铺 <script src>）
  js/state.js 全局状态 + js/toolsdef.js 工具清单单一来源
  js/list|chat|search|del|peek|embed|newmodal|outline 主视图
  js/roomchat.js 群聊+对等面板  js/wt.js worktree  js/gateway.js 网关
  js/threads.js 线程注解菜单  js/providers.js Provider 配置页签  js/opened.js 未关闭面板  js/cockpit.js 看板
  js/palette.js Ctrl+K  js/navstack.js 手机导航栈  js/dirpicker.js 目录选择器（三入口复用）
```

**分域原则**：router 的链条顺序 = 调用频率，无功能耦合。每个 api 文件返回 `false` 表示「不是我的路由」，交给下一个域。

**前端原则**：无框架 → 每个视图域一个 js 文件，字符串拼 HTML + 事件委托；`toolsdef.js` 是「支持页面内运行的工具」唯一来源（后端对应 `config.js` 的 `EMBED_TOOLS`，两处同步改）。

## 3. 关键设计决策

### 3.1 会话模型：文件是真相源

- 会话数据永远是对端 CLI 自己写的 jsonl/zstd 文件；OpenSession **不建数据库、不复制正文**。列表 = 现场扫描（5 秒缓存），正文 = 现场解析（解析结果按 mtime+size 缓存供全文搜索）。
- 取舍：换来「你平时怎么用 CLI，这里就怎么显示」、删除还原走系统回收站、多实例天然一致；代价是扫描成本（用缓存 + 边读边断的 readLines 控制）与格式跟进成本（五家各一个 scanner，格式变动需跟）。

### 3.2 回合与连接解耦（`embed/runs.js` 注册表）

- **背景**：旧实现 SSE 断开即 SIGKILL agent 子进程 → 「回复到一半没了 / 新建会话不出现 / 切回来看不到进度」三连（手机端切后台、锁屏、VPN 抖动都触发）。
- **方案**：回合挂到进程级 `RUNS` Map，事件带自增 `seq` 进缓冲；连接只是订阅者。重连 `attach?runId=&since=` 先补发再续流；结束的回合保留 10 分钟供取结果；终止只有显式 `run/stop` 一条路。
- **取舍**：缓冲占内存（回合正文量级，可接受）；换来断线语义正确 + 「创建完成免刷新」。

### 3.2.1 早期 created：会话落盘即切页，不等回合终态

- **背景**（2026-12-08 BOSS 实报）：手机端「页内创建」的「创建中」要挂到首条消息整轮跑完（几分钟）才消失，像卡死。根因在后端——`created` 事件在 `finish()` 里才 `awaitSessionFile` + 发；而各家 CLI 的会话文件回合开始几秒内就落盘（claude `--session-id` 预定、pi `--session` 路径预定、codex `thread.started` 秒级回带、dsh `session` 事件秒级回带）。
- **方案**：`runAgentTurn` 对 create/fork 加 2s 间隔的 `adapter.locate` 轮询（实测单轮 0.04~0.06s，成本可忽略），**existsSync 验证文件真实存在**才发早期 created；finish 终态与 earlyCreated 比对去重。前端 `adoptCreated` 把草稿视图就地变形为真会话页。
- **取舍**：轮询 vs 各家事件语义不一（预定路径≠已落盘）→ 统一用 existsSync 收敛，宁晚不虚；**不用「id 一确定就发」**——创建最终失败时不能把不存在的会话 adopt 成带输入栏的死页。历史故意不预拉（`msgs=[]`）：落盘文件可能已含本轮部分消息，与 live 气泡重复，终态重载补齐。

### 3.2.2 liveCards：在途回合的前端现场登记

- **背景**（同上实报）：回合与连接已解耦，但气泡是 #main 的 DOM 节点，切会话时 `renderChat` 整体重建把在途气泡摘掉——回来没 ⏹/排队态，用户以为思考停了，做出「再发一条」的错误判断。
- **方案**：`state.liveCards`（Map）登记 {st, 节点 wraps, owner}；开流登记、回合终态销账；`renderChat` 尾部按当前会话 file 反查 `reattachLiveCards` 把节点原样放回并整体 repaint（st 里是累计全文，重刷即可，无需 diff）、恢复 curRunId 与 busy 态。owner 语义：恢复回合=会话 file、新建草稿=""（created 带回 file 后改挂真会话）。五个入口（send / create / fork / hoResume / restoreRun 续播）全接。
- **取舍**：DOM 节点托管（挂回的是原节点而非重画）→ 换来零信息丢失与滚动位置自然；代价是 `runEmbedStream` finally 必须统一 `setEmbedBusy(false)` 兜底，否则 reattach 置的排队态在流结束后永久残留（实测踩到）。

### 3.2.3 drafts：输入草稿与排队消息的跨切换/跨刷新保留

- **背景**（2026-12-08）：liveCards 只救「已发出的回合」；用户打在输入框里**还没发送**的半截话同样会被 renderChat 重建 #main 扔掉（切走再回来白打），整页刷新/手机杀后台更是全丢。队列（`state.queue`）虽在内存里不丢，但重绘后的 `#embed-queue` 是新节点没人画它，且刷新即清零。
- **方案**：`state.drafts`（Map，key=归属会话 file / 草稿视图=""）+ localStorage 持久化（drafts 与 queue 各一键，boot 时读回）。三处配合：① `bindEmbedInput` 时把归属键**写死在节点上**（`ta._draftKey`）——openSession 有「loading 骨架帧时 active 仍是旧会话」的两帧时序，按当下 active 现猜会把草稿串进别的会话（实测踩到）；② 重建入口显式 `stashDraft()`，不能只靠 blur（切会话时旧节点被直接替换、不派发 blur）；③ renderChat 尾部 `renderQueue()` 重绘队列条 + 空闲时补 `drainQueue()`（切走期间回合跑完，排着的消息回来即发）。
- **取舍**：草稿按会话各存一份（切走再回来仍在各输入框，宁多勿漏）；**不删只沉**语义同停用模型——localStorage 是缓冲不是档案，会话被删时 pruneDrafts 连带清其草稿/排队，不留孤儿键。发送路径按 `fromBox` 分叉：队列自动出队带 presetText，**不碰输入框、不动草稿**（旧实现出队写 ta.value 再走发送清理，顺手抹了用户正在写的草稿——实测复现后重构）。

### 3.2.4 等待期思考可见性：预建呼吸占位块（2026-12-09）

- **背景**（BOSS 实报「对话思考中怎么没有提示了」）：思考块旧行为是「收到 think 增量才懒建」；2026-12-09 起 codex 各家供应商（codex-for-me/muze/rsu 同步）把 reasoning 改成加密推理——rollout 里 `"summary":[], "encrypted_content":"gAAAA…"`，`-c model_reasoning_summary=detailed` 也救不回来。恢复回合全程只剩一行静态「思考中…」，肉眼无法区分「在想但看不到」和「功能坏了」。排查定责方法：`grep -c '"summary":\[{' ~/.codex/sessions/<日期>/*.jsonl` 对比新旧。
- **方案**：`runEmbedStream()` 对恢复回合开场即 `ensureThinkBox(bubble, "", "（推理中…）")` 预建带呼吸「进行中」标记的展开块（复用既有 `.think.live` CSS）；真收到增量照常覆盖；终态 `st.think` 为空则 `settleThink()` 按 `dataset.placeholder` 摘掉占位块。codex adapter 的 token 数兜底（`reasoning_output_tokens` → emitThink）在预建块之后到达，两者天然衔接。
- **取舍**：① 新建/分身**不预建**——那条路径占位语义是「创建中」（多卡在 CLI 启动/落盘，不是模型思考），预建反而误导；② 终态无增量时**摘掉而非留说明文案**——「模型进行了推理但未导出」只有 token 兜底事件能证实，没有事件就下这句是谎称，宁缺毋滥；③ 不动 adapter 懒建默认值、只在恢复入口显式传 placeholder——pi/dsh/claude 路径行为零变化。
- **占位块动画（fe3eff8 补强）**：等待是静态文本时「活着」的感觉仍不足，加五项纯 CSS 动效——`.think.live` 边框呼吸辉光（走 box-shadow 不走 border，改 border 宽度会抖布局）+ 一次性入场淡入；💭 摇摆（须包 `<span class="temoji">`，emoji 文本节点无法单独选中）；`[data-placeholder]` 占位文字流光（background-clip:text + color:transparent，与真实内容互斥——增量到达即 `delete dataset.placeholder`，consumeStream/repaintLive/settleThink 三处同步摘）；展开态末尾闪烁光标（codex 增量整段到达不逐字，靠光标补「还在写」的连续感）。取舍：全部 CSS animation 零 JS 定时器，去 `live` 类即全停；`prefers-reduced-motion` 全局豁免早已就位。验证坑：Chrome 下流光生效时 `computedStyle.color` 仍读回原色，要看 `-webkit-text-fill-color`。

### 3.3 群聊：串行泵 + resume 成员

- **成员 = 真实 agent 会话**：首次发言 create，`created` 回带 `{id,file}` 绑定进房间文件；之后全部 resume，房间只补投 `seq > lastSeq` 的 gap + 黑板增量。**不重发全量历史**——省 token，且各家 CLI 自己的历史压缩机制继续生效。
- **每房间一条串行队列**：并发跑同一 cwd 会互相踩工作区文件；串行保证「后手看到前手」的时间线语义确定。房间之间并行互不影响。
- **互@链式**：成员回复里 @ 其他成员触发链式应答，链深设上限防环。
- **killing 标志必须在每轮 pump 开头清除**（曾挂在最后一个成员后吞掉下一条用户消息）。

### 3.4 跨设备对等协作：双向对等 + 单一共享令牌

- **为什么不是「中心服务器」**：项目定位本地自托管，每台机器各跑一个 OpenSession，天然对等。配对码（地址+令牌）双方各粘一次即可互通，无需第三台机器。
- **单一共享令牌**（同一份码双方使用）而非密钥交换协议：局域网/VPN 场景下实现代价最小；泄露时「更换配对令牌」一键踢全部。恒定时间比较（`timingSafeEqual`）防计时侧信道。
- **`allowLocalTurn` 开关**：把「浏览我的会话列表」和「在我机器上跑 agent」分成两级授权，后者默认开但可一键关闭。
- **入站 hello 也需令牌**：免令牌的 hello 会让「验证并配对」在错误令牌下也成功（曾实测踩中），且泄露工具/版本信息。
- **远程成员的 resume 语义**：`created`/`session.file`/`session.cwd` 一律存**对端路径**，本机绝不顶替（`room.cwd` 在对端不存在）。断线重连复用 3.2 的机制、经 `/api/peer/run/attach` 打到对端。
- **出站 SSRF 校验（`lib/ssrf.js`）是唯一的地址入口**：所有出站 URL（配对、hello、sessions 代理、embed、stop、**网关三条**）都过 `assertSafeUrl` + `pinnedLookup` + 重定向逐跳复查（≤3 跳）。

### 3.5 SSRF 防护的分级策略

| 层 | 规则 |
|---|---|
| URL 形态 | 仅 http/https；拒绝内嵌凭据（`user:pass@`） |
| IP 永拒段 | `169.254.0.0/16`（云元数据）、`0.0.0.0/8`、`100.100.100.200/32`、IPv6 `fe80::/10`、`ff00::/8`、`fec0::/10`、`::` |
| 主机名黑名单 | `metadata.google.internal` / `metadata.goog` / `metadata` |
| 私有/回环段 | **默认放行**（P2P LAN 刚需）；`OPENSESSION_PEER_STRICT=1` 收紧 |
| DNS 重绑定 | 解析出的全部 A/AAAA 逐一校验后**钉进 lookup**，连接只允许命中预批准 IP |
| 重定向 | 每一跳重新全量校验 |

- **实现坑（必须知道）**：CIDR base 要 `ip4ToInt` 转整数（`Number("169.254.0.0")=NaN` → `NaN & x === 0` → 规则静默失效）；WHATWG URL 把 `::ffff:169.254.169.254` 规范化成 `::ffff:a9fe:a9fe`，IPv6 分支必须还原两种尾段；fake-ip 代理段（198.18/15）不是元数据段，封它会误拦所有经代理的域名。

### 3.5.1 浏览器侧信任边界（2026-12 审查后补：CSRF / 命令注入 / XSS）

**背景**：原先的设计假设是「绑 127.0.0.1 = 只有我能访问」。这个假设不成立——**回环挡不住浏览器**。任意网页都能向 `127.0.0.1:8347` 发「CORS simple request」：`Content-Type: text/plain` 的 POST 不触发预检，前端照常收到响应，用户只需在恶意页面停留期间服务在跑。审查实测打穿成命令执行（服务账号在 `sudo` 组且 NOPASSWD），同一手法可打全部 30 个写接口。

**四层收紧（缺一层都不闭环）**：

| 层 | 位置 | 挡什么 |
|---|---|---|
| ① 来源同源 | `helpers.isSameOrigin` + `router.handleApi` 入口 | 跨站请求（Origin/Referer 与 Host 比对）。`/api/peer/*` 无 Origin，走「非浏览器放行」分支不受影响 |
| ② 媒体类型 | `helpers.readJsonBody` + 同上 | 有载荷的写请求必须 `application/json`；`text/plain`/`x-www-form-urlencoded` 一律 415 |
| ③ 参数白名单 | `terminal.assertResumeArgs` | `id` 只允许 `[\w.:@/-]`；`file` 禁控制字符。**两条拼命令的路共用**（`resumeSession` 与 `worktree.createAndResume`） |
| ④ 结构化引用 | `terminal.sq` / `codex-resume.sq` / `providers.shellQuote` | 路径类参数一律 POSIX 单引号包裹；`applyToCmd` 的 `bin` 按平台选引用语法 |

**为什么 ① 和 ② 都要**：单靠 ②，若将来加了 multipart 上传就得开例外（历史上真踩过「强制 JSON 打死上传」）；单靠 ①，Origin 头在非常规客户端可伪造，且判定逻辑总会有边界。两条独立规则同时成立才叫纵深。

**为什么 ③ 和 ④ 都要**：③ 是白名单（我方规则），④ 是引用（shell 规则）。路径类参数（pi 的 `file`）合法地含空格/中文，白名单会误伤，只能靠引用；`id` 是严格机器格式，白名单更清晰，但仍包一层引号——不依赖单一假设。

**取舍**：
- **不在 `readJsonBody` 加 multipart 白名单**：本服务没有上传接口，加了就是无人验证的死代码。将来要加，必须同时放行并补测试（记忆库 #788 记着这个坑）。
- **回环地址不封**：`ssrf.checkIp("127.0.0.1")` 仍返回空（放行）。本地模型服务（Ollama / LM Studio）是合法用法，P2P 也需要 LAN 互通。真正的防线是 ①②，不是把本机地址全封死。`OPENSESSION_PEER_STRICT=1` 保留给「不想让服务碰内网」的场景。
- **XSS 改 DOM API 而不是加强 escape**：`onclick="fn('${escAttr(x)}')"` 里的 `escAttr` 转 HTML 实体是无效的——浏览器先解码实体再当 JS 解析，`&#39;` 解码回来就是单引号。HTML 转义与 JS 字符串转义是两套规则，不存在「转得够彻底」的写法。唯一正确解是不拼事件属性：`createElement` + `addEventListener` + `textContent`。
- **`forEachLine` 的 `rl.close()` 会同步派发 `close`**（实测）：`done(reject)` 必须在 `rl.close()` **之前**，否则 `close` 处理器已经 resolve 掉 Promise，reject 静默失效，解析异常被当成「成功读了 N 行」缓存下去。

**回归测试**：`test/security.test.js`（`npm test`，40 条断言，零依赖 `node:test`）。覆盖：text/plain 被拒、跨站 Origin 被拒、11 种 shell 注入串全拦、worktree 旁门也拦、元数据段被拒、`forEachLine` 抛错/缺文件必须 reject。测试用 `OPENSESSION_CONFIG_DIR` 重定向到临时目录——**这条必须守住**，否则跑一次测试就写坏真实的 `gateway.json` / `memory.json`。

### 3.6 网关（`lib/gateway/`）

- canonical 中间格式（OpenAI Chat）⇄ chat/responses/anthropic 三族翻译，一个端点喂所有 agent。
- 多 key 轮换 + 只重试可重试错误；用量只记量纲不记正文。
- **codex 会话钉 provider 问题**：会话文件里记录 provider 基址，切网关后老会话全打不开 → 提供解绑工具（改 `.jsonl` 与 `.jsonl.zst` 归档，`--stuck` 兜底只解 sqlite 的漏）。
- **停用供应商模型沉底**（`lib/models.js` `sortDisabledLast`）：下拉里 `enabled:false` 供应商的模型排到最后 + `disabled` 标记（前端置灰标注），而不是直接删。取舍：删除最干净，但停用是可逆开关，用户会找不到自己的模型；全量隐藏会让「为什么少了三个」变成新问题。前缀解析认 `provider/model` 与 magpie 的 `magpie/provider/model`；`auto/…` 路由组与池子里查无此家的外部前缀都不动——宁可少沉一个，不可错沉一片。

### 3.7 飞书桥

- WSClient 长连接（反向建连，本机零暴露）优于 webhook；`src:平台名` 标记 + 出站跳过回显防回环；一个飞书 chat 绑一个房间。

### 3.8 占用检测与移交

- resume 前 `lsof -F pc` 查同类进程句柄，只认「命令行名含当前工具名」的进程（tail/编辑器不算）；Windows 无 lsof 等价物 → 返回「无法检测」静默放行（误报阻塞比漏报更糟）。
- 移交简报是自包含纯文本（最近 12 轮 × 900 字 + 文件清单），跨工具续接不依赖对方能读源文件。
- **codex 的互斥单位是锁文件不是 rollout**（`lib/occupancy.js` `codexLockFile()`）。背景：页内会话明明关了，Codex TUI 仍提示 "This conversation is open in another app"——真正持锁的是 VSCode Codex 插件的后台服务 `codex app-server --managed-daemon`，它对每个在 IDE 里开过的会话持有 `~/.codex/thread-writer-locks/<uuid>.lock`（flock），而 rollout 文件句柄可能同时开着也可能不开，只 lsof rollout 必然漏判。方案：rollout 文件名尾段 uuid 直接映射锁路径，`fileHolders()` 同时探测 `[rollout, lock]` 两个目标；「未关闭会话」扫描在会话目录之外追加 `thread-writer-locks/` 根，daemon 进程按锁逐把展开成行并入更高置信行（`lockedByDaemon` 标记 + pids 归并）。取舍：接管 daemon 行走 `kill-pid` 直杀守护（一次释放它全部锁）而不是 `close`——close 语义是「停页面内回合」，会连带误停正在跑的 embed run，而插件杀了会自动重启并重新拿锁，所以面板文案同时给出根治路径（去 VSCode 关对应会话标签）。
- **lsof 探测的两个实测坑**：① `lsof -- <dir>` 不递归目录（4.95 实测空输出），递归必须 `+D <dir>`（~0.9s/次，可接受）；② 多个 `+D` 时只要任一目录无打开文件，lsof 整体退出码 1、`execFileSync` 抛错——但其它目录的命中全在 `e.stdout` 里，必须 `status===1` 时捡回 stdout 继续 parse，否则常态下（总有空目录）整段信号静默丢失。
- **占用前移到「打开即预检」+ 输入栏上锁（2026-12-09）**：
  - **背景**：占用检测原本只在后端 `runAgentTurn` 起跑时做一次（`occupancyNotice` → `quickFail`）。用户对着被占的会话打完一整段话、按下发送，才被一句报错拒掉——半截字白打，且没有任何提前告知。BOSS 实报「被占用的会话还能输入，输入了也没用」。
  - **方案**：检测信号源不变（`GET /api/session/holders`，与后端同源判据），消费点前移到前端 `openSession`——与消息拉取并行发起 `probeOccupancy()`，不阻塞渲染。占用成立时 `applyOccLock()` 做三件事：输入栏上方常驻 `#occhint` 横幅（占用者 pid/cmd + 接管/分身/重检三入口）、发送键 `disabled`、`body.occ-locked` 置灰。**输入框不锁**——草稿照常写，锁的只是「发出去」这个无效动作。自愈：占用中 15s 复探一次（`_occTimer`），空闲不轮询；`_occSeq` 序号丢弃切会话后在途的旧探测回包，防横幅贴错会话。`sendEmbed`/`drainQueue` 各留一道竞态兜底（探测与点击之间才启动的占用者），命中占用时**保留输入框文本 + 写回 drafts**，不清空。`/api/session/holders` 补 `daemon` 字段（抽自 occupancyNotice 同判据），横幅据此对 VSCode 插件场景说明「接管会先结束该服务、重启后不再锁本会话」。
  - **取舍**：① 锁发送而不锁输入——锁输入等于把草稿也禁了，用户没法提前写好，体验更差；发送是唯一真正无效的动作，只禁它。② 前端预检 + 后端仍保留 `occupancyNotice`——预检是尽力而为的 UX 层（lsof 有毫秒级竞态窗口），后端那道是最终真相闸，不能因为前端拦了就把后端拆掉。③ 15s 轮询而非 WebSocket 推送——占用释放是低频事件，短轮询足够自愈，起推送通道违背零依赖单进程纪律。④ 横幅独立于嵌入开关常显——即使没点开输入栏（`embedOpen=false`），用户也该在进会话第一眼就看到「这个会话现在动不了」，接管/分身入口不该藏在要展开输入栏之后。
  - **🔴 自己不算占用（2026-12-10 BOSS 实报「新建页内会话一进去就提示被占用」）**：
    - **根因**：`/api/session/holders` 原本只按 `file` / `id` 匹配 `runs` 里的自身回合来剔除（`selfRuns`）。但 **create 模式的回合 `meta.file` 是空字符串**——新会话文件路径要等 CLI 落盘后才知道；`meta.id` 也只是服务端预生成的 uuid，而前端此刻拿到的 id 是 CLI 自己生成的那个，两边对不上。于是刚创建的新会话**恰好被我们自己起的 codex 子进程**持着 rollout 文件，`fileHolders` 的 lsof 命中它，`selfRuns` 却算出 0 → 前端判成外部占用，进页面就弹横幅锁发送。【实测】lsof 输出 `p3004998 ccodex`，holders 返回 `[{pid:3004998,cmd:"codex"}], selfRuns:0`。
    - **方案**：给回合补一个可靠的身份锚——**子进程 pid**。`runAgentTurn` 的 handle 返回 `pid`（`spawnTool` 的 `child.pid`），`runs.startRun` 存进 `run.pid`。新增 `runs.selfPids()`（只收 `state==="running"` 的 pid，避免回合结束后 pid 被系统复用误伤他人）与 `selfPidMap()`（pid→runId）。三个消费点改用它：① `/api/session/holders` 把 `hs` 里 `ownPids` 中的进程过滤掉再返回，`daemon` 判据也改用过滤后的集合；② `runAgentTurn` 恢复模式下调 `occupancyNotice(tool, file, selfPids)` —— 新增第三参 `excludePids`，避免「页内同一会话跑第二条消息」时把自己判成占用；③ `/api/session/opened` 面板把 pid 命中的行标 `self:true` + 带 `runId`（关闭方式=停回合，不是杀进程），并用 `claimed` 集合防重复（否则同一回合会出现「有 file 的行」+「file 空的自补行」两行）。
    - **取舍**：① **pid 而不是让 create 回合提前填 `meta.file`**——early-created 轮询 2s 一次、要等 CLI 真落盘才有路径，中间有最长数十秒的空窗，正是 bug 复现窗口；pid 在 `spawn` 返回那一刻就有，零延迟。② **只认 running 的 pid**——`RUNS` 里 done 状态保留 10 分钟，pid 早已退出并被系统回收，继续用来过滤会漏放真外部占用（更糟的错误方向）。③ `/api/session/close` 的 `killHolders` **不改**——它只在用户明确点「接管」时调用，杀的对象由 `/holders` 决定，而接管的场景本就是「有外部占用」，自己人已被 holders 过滤在外面，无需二次防护。④ `openAgentSessions` 的反扫**保留 pid 原始命中**、只在 API 层贴 `self` 标记——面板要如实展示「这个进程现在持有这个文件」（这是事实），只是告诉用户「它是本页在跑的，不是我该杀的野进程」。

### 3.8a codex 直连下的跨供应商点名（`native/<provider>/<model>`）

- **背景**：codex 不走网关（直连 `~/.codex/config.toml`）时，下拉只能列当前 `model_provider` 一家的模型；用户想「不动全局配置、这一次用别家」。
- **方案**：`lib/models.js` 直连分支扫 config 里所有 `[model_providers.X]` 段，额外产出 `native/<X>/<model>` 选项；`lib/embed/adapters/codex.js build()` 解析前缀翻译成 `-c model_provider=X -m <model>`（exec / resume 均实测吃 `-c`）。`-c` 是逐次覆盖，config.toml 一个字节不动。跳过规则：当前家（已列裸名）、base 指向本网关或 :3425 的段（避免与网关寻址串义）、网关池中 `enabled:false` 的家（native 也跑不通）；未进池的家兜底列顶层 `model=` 一个选项标「原生(未登记)」。
- **取舍**：放弃路线一「把 codex 指到网关」（要改全局配置、且网关得替别家做转发）与路线三「shadow home 换账号」（适合整组切换，不适合单次点名）；`native/` 前缀只存在于 opensession 的下拉值里，CLI 层永远收到的是标准 `-c` 参数，复制命令到终端可复现。

### 3.9 视觉重设计 v2：令牌驱动 + 末尾追加覆盖

- **背景**：界面观感呆板，需要现代化（深空底色、渐变、玻璃、动效），但前端与 DOM/JS 钩子耦合深（`renderChat` 全量重绘、`classList` 状态机、内联样式），大改样式表风险高。
- **方案**：只改样式、零 DOM/JS 改动。① `:root` 设计令牌整体重写（`--bg/--panel/--accent` + 新增 `--grad-accent/--glass/--sh-1..3/--ease`），全文件既有的 `var()` 引用自动跟随；② 新观感集中写在 `app.css` 文件末尾「视觉重设计 v2」追加块，靠同特异性后写覆盖既有规则；③ 强调色全局替换（`#5b9dff→#6ea8ff`）同步进 `room.css`、`tools.js` 的 `AGENT_COLORS`、`index.html` theme-color、manifest。
- **取舍**：追加块策略的代价是层叠陷阱多（详见 README 踩坑备忘「视觉重设计」条目）——`backdrop-filter` 造堆叠上下文、hover 部分属性覆写漏底、后加载 CSS 覆盖失效，全部经子 agent 审查 + Playwright 实测逐条修复。位移型 hover 统一收进 `@media (hover:hover) and (min-width:641px)`；`prefers-reduced-motion` 兜底块（`!important`）拦住全部新动画且 to 帧均为终态，不会留下隐形元素。不给 `renderChat` 重绘的消息区加逐条入场动画（会整屏闪 + 干扰 hitflash 定位）。

### 3.10 线程管理：注解层而非第二数据源（`threadmeta.js`）

- **背景**：T3 Code 的线程管理（Pinned / Archived / Snooze 定时唤醒）体验好，但它的线程归它所有；opensession 的会话正文散在五家 CLI 的文件里（§3.1 文件是真相源），不可能把会话「移动」到归档库。
- **方案**：只存注解。`threads.json` 以会话文件路径为键存 `{pinned, archivedUntil, woken, ts}`，`decorate(list)` 在聚合结果上原地加字段 + 稳定重排（置顶段提前）。「归档隐藏」由前端视图 chips（活跃/置顶/归档）按 `archived` 字段路由实现，后端列表接口永远返回全量——9 个数组契约消费方零改动。Snooze 唤醒用**惰性 requeueDue()**：每次列表刷新清掉到期项并打 `woken` 回执，不起定时器。
- **取舍**：键选 `file` 不选 `id`——file 是列表去重主键且跨工具唯一，fork 场景下（id 变、file 也变）注解自然不串位；不引入定时器是零依赖单进程纪律的延续，代价是「唤醒时刻准点性」取决于列表刷新频率（移动端 15s 轮询，足够）。decorate 挂点必须覆盖 getAllSessions 的缓存路径（`annotate()`），这是 SWR 与派生状态的经典冲突点。

### 3.11 Worktree 清理：判定成本分级 + 危险操作留补丁（`worktree.js`）

- **背景**：fan-out / worktree 恢复用得多了，`~/.config/opensession/worktrees/` 里堆死副本。需要一个「哪些能安全删」的判定 + 批量回收。
- **方案**：`wtLifecycle()` 三级判定——`merged`（先 `merge-base --is-ancestor` 认常规合并血缘，`git cherry` patch-id 兜 rebase/squash）、`ahead`（相对创建基线 merge-base 的独有提交）、`activeAt`（目录 mtime 与 git 提交时间取大）。prune 分 dryRun 预览（返回候选+risky，前端与真实删除同一渲染路径）与实删；risky 项只有 `force` 才删，且删前 `format-patch`/`diff` 存进 `prune-log.jsonl`。定时巡检 setInterval `.unref()`，默认关闭。
- **取舍**：`--is-ancestor` 先行而不是只跑 cherry——实测 `merge --no-ff` 后 merge-base 恰为分支 tip，cherry 单独用没问题但「ahead>0 才检查」的短路会漏判（踩坑）；基线用 merge-base 而非 main HEAD——worktree 建立后主线继续前进，相对 main 的 ahead 会把「主线的新提交」误算成副本的独有工作。补丁存档不自动回放：影子分支可能早已删，回放语义复杂，留人工通道。

### 3.12 Provider 配置：两个消费点的一致性（`providers.js`）

- **背景**：T3 Code 的 Providers 页让你改 CLI 的启动方式（换 binary、加参数、多账号）。opensession 有两条跑 agent 的路——页面内 spawn（embed）和终端命令串（terminal），配置必须同时作用于两条路，否则「面板里改了，终端里没变」是最糟的漂移。
- **方案**：`applyToSpawn()`（对象语义：env 合并进 spawn env）与 `applyToCmd()`（字符串语义：bin 替换行首命令名、args 插在命令名后、env 用 `env K=V` 前缀）成对实现，同源于 `providers.json`。shadow home 克隆主 home 顶层配置文件并挂到 `CODEX_HOME`/`CLAUDE_CONFIG_DIR`；扫描根经 `homeDirs()` 扩展，影子会话可见。
- **取舍**：`applyToCmd` 的字符串手术只替换**行首**命令名（模板都是 `codex resume …`），不做全句解析——过度工程且易误伤引号内容；Windows 终端路径不带 env 前缀（cmd.exe 语法不同），shadow home 在「Windows + 终端恢复」这一格降级不支持，页面内路径不受影响。cloneHome 只拷顶层配置文件、不拷会话目录——影子 home 的使命是换账号登录态，不是搬历史。

### 3.13 目录选择器泛化：一个 #dirmodal 服务所有目录输入框（`dirpicker.js`）

- **背景**：📁 文件夹选择器最初只服务新建会话弹窗，`openDirPicker`/`dirPickCurrent` 写死 `#new-cwd`。Fan-out 并行对比和新建群聊的「工作目录」还是裸输入框，BOSS 实报「要手敲路径」——而这三处填的是同一种东西（会话 cwd），后端归一规则（`lib/cwd.js normalizeCwd`）与 `/api/browse` 列目录也完全相同，值得复用而不是复制一份 UI。
- **方案**：`openDirPicker(inputId)` 接受目标输入框 id，`dirState.target` 记住回填目标，`dirPickCurrent` 按 target 回填并派发 input/change 事件（兼容 new-cwd 的历史下拉与实时解析提示）。三处宿主各放一个 `.cwd-browse-btn`（原 `#cwd-browse-btn` 的 id 选择器升级为 class，样式共用）。层级：`#dirmodal` 从 11 提到 70——它现在会从 `#fanmodal`(55)/`#roommodal`(60) 内部唤起，必须压过宿主弹窗，但仍低于 toast(99)/命令面板(120)。
- **取舍**：不引入浏览器原生 `<input type="file" webkitdirectory>`——它只能拿到 File 列表拿不到目录绝对路径，且各浏览器行为不一；自研浏览器的路径归一与后端校验同源，「选择器里看到什么，填进去就是什么」。不做每宿主各挂一个 modal 的方案：单例 `#dirmodal` + target 指针最省，代价是同一时刻只能有一个选择器在开（可接受，弹窗本身就是互斥场景）。

### 3.14 待办/用量秒开：内容级缓存 + 并发池 + 启动预热（`todos.js` / `usage.js`）

- **背景**：BOSS 实报增强面板的待办、用量每次要转好几秒。实测 `/api/todos` 冷扫 6.6s、`/api/usage` 6.0s。根因：会话列表有 5s 缓存 + keep-warm，但**内容级**解析没有——待办逐会话 `loadMsgs`（正文解析）、用量逐文件 `tokensFromFile`（读 jsonl 找 usage 行），且两者都是**串行 for 循环**，394MB 会话文件一遍扫下来全卡在 IO 等待上。
- **方案**：三层叠加。① usage.js 新增 `fileTokens(s)` 文件级缓存（key=file，mtime+size 命中即零 IO），与 search/cockpit 的缓存约定同源；cockpit 的 `fileStat` 改调 `fileTokens`——指挥看板扫过的文件用量页直接白拿，反之亦然。② 两个聚合都改成 4 并发 worker 池（与 cockpit 卡片 IO 同套路：纯串行被磁盘延迟支配，并发 4 是实测甜点，再高对小文件也没增益）。③ 服务启动 2s 后后台跑一遍 `usageSummary` + `scanTodos`（结果丢弃只留缓存，unref 不阻塞退出）——重启后用户点开也已是热的。效果：todos 6.6s→0.02~0.16s、usage 6.0s→0.05s（重启预热后首查）。
- **取舍**：预热用默认参数跑**全量**而非 limit=1——limit 只解析头部几个会话就停，预热不到其余文件（首版踩了这个坑，重启后首查仍 12s）。`scanTodos` 的提前停止从「按条数 break 出串行循环」改为 worker 里查 `seen >= limit*3` 就不再领新任务——并发下没有天然的"中途退出"点。缓存不做落盘持久化：进程重启扫一遍不到 4s（并发后），不值得为省这 4s 引入序列化失效逻辑。

### 3.15 内存压峰：流式逐行解析 + 预热串行 + V8 堆上限（`utils.js` / `parsers` / `usage.js` / wrapper）

- **背景**：§3.14 让接口秒开了，但 BOSS 追问「为什么常驻 175MB、重启瞬间冲到 1.2GB」。拆 cgroup 内存：真实工作集只有 ~123MB（缓存稳态需求），其余是文件页缓存（可回收）+ V8 堆。**峰值 1.2GB 的元凶有两个叠加**：① `readLines` 把整个 jsonl 的**行字符串数组**一次性攒进内存再返回——单个会话最大 99MB，`parseSession` / `tokensFromFile` 全量解析时「行数组 + 每行 JSON 对象」双份驻留；② 启动预热用 `Promise.all([usage, todos])`，两个聚合各有 4 并发池，等于同一刻 8 个大 jsonl 同时在解析，堆被瞬时撑高。V8 一旦扩堆，GC 并不主动把内存还给 OS，于是稳态 RSS 也停在高位下不来。
- **方案**：① utils.js 新增 `forEachLine(file, cb)`——流式逐行回调、**不攒行数组**，每行处理完立即可被 GC 回收；`parseSession`（jsonl 分支）与 `tokensFromFile` 改走它，`readLines` 重写成基于 `forEachLine` 的薄封装（保留给只需头部 N 行的 scanners / cockpit 头扫），`maxLines` 截断语义用回调返回 `false` 提前中止。② 预热的两个聚合从 `Promise.all` 并发改成 `.then()` **串行**——同一时刻只有一批 4 文件在飞。③ wrapper `bin/opensession-service` 设 `NODE_OPTIONS=--max-old-space-size=384`（缓存稳态 ~123MB，3 倍余量）：堆逼近上限时 V8 会先完整 GC 回收流式解析的临时对象，把内存曲线压回真实工作集。
- **效果**（重启实测）：VmHWM 峰值 **1.2GB→207MB**、稳态 VmRSS **175MB→142MB**；todos/usage 首开仍 0.15~0.28s，search 首扫 1.09s、二次 0.029s（命中率不变），sessions 0.018s，数据全对（usage 三 agent 总量、todos 26 条、search 8 结果），Playwright 打开大会话 0 报错。
- **取舍**：① **不砍缓存容量**（search MAX_CACHE=400、token MAX=500）——它们存的是解析后的 msgs 对象，实测全部会话正文才 3.2M 字符、堆占用远低于行数组的瞬时峰值，是「空间换时间」的正向投资；真正失控的是**整文件行数组**这种一次性垃圾，流式化才是对症。② 堆上限设 384MB 而非更小——预热全量时仍要装得下并发 4 文件的临时对象 + 累积缓存，压太狠会触发频繁 GC 甚至 OOM。③ 流式化后 `parseSession` 不再能拿到"总行数"元数据（原 `lines.length`）——实测无消费方依赖，若将来需要可另计数。④ dsh（zstd 多帧）与 hermes（整份 JSON）仍走 `readFileSync`：前者非普通文本、后者本就整读，且 cockpit 侧 dsh 有 6MB 解压上限兜底，不改。

### 3.16 回合失败横幅：终态错误登记为会话状态（`lib/embed/index.js` / `public/js/embed.js`）

- **背景**：BOSS 实报「客户端有报错，但页面内恢复的对话没有任何反馈」——用户不知道这条消息到底发没发出去、agent 是死了还是还在跑。排查确认错误在两层被吞：后端 `close` 分支条件 `code!==0 && !gotAny && !errBuf` 过严，CLI 跑到一半崩（有部分输出）时一个 `err` 事件都不推；前端即时气泡虽然收到了 err，但 `sendEmbed` 收尾必调 `openSession` 重载正文，`renderChat` innerHTML 整体重建 #main，**错误气泡连节点一起被冲掉**——刷新页面后对话区干净如常，报错彻底无痕。
- **方案**：把「回合终态失败」从一次性 DOM 提示升级为**会话级状态**。① 后端补齐兜底：非零退出码一律报（附 stderr 末 1200 字），stderr 兜底加 `!extraErrText` 守卫防重复推两条。② 前端 `state.turnErrs = Map<file, {text, at}>`，五个失败入口（sendEmbed err/请求异常、restoreRun 续播 err/attach 失败、createInPage/forkInPage created 落盘后中途失败）统一 `recordTurnErr` 登记；随 drafts/queue 一起持久化到 localStorage（`opensession.turnerrs`），复用 `pruneDrafts` 的孤儿清理（会话被删即丢记录）。③ `renderChat` 尾部 `renderTurnErrBanner()` 按当前会话 file 重画常驻红色横幅（结构对齐 msgHtml 消息卡片，带「✕ 知道了」）。④ 生命周期：该会话下一次成功回复（live 或 think 非空）自动清除——错误横幅不该在对话恢复正常后继续吓人；「知道了」手动清除。
- **取舍**：① **按会话 file 记账而非按 run id**——用户的疑问是「这个对话现在什么状态」，run id 是瞬时的、刷新后就对不上；file 是稳定标识，与草稿/排队同一套键体系。② **占用拒收不计入** turnErrs——占用有专门的横幅+放回输入框路径（§3.13 占用预检），再叠一条红横幅是重复报警；按文案 `/占用/` 在登记前排除。③ 持久化选 localStorage 而非后端落盘——这是**每个浏览器视角的提醒**（谁看到的错谁背），后端共享状态反而会让 A 设备的失败横幅骚扰 B 设备；且 create/fork 中途失败时新会话 file 可能还没进后端列表，本地登记最稳。④ 横幅只留**最后一条**错误（Map 按 file 覆盖）——历史失败已被正文里的部分输出证明，堆多条只会稀释最新状态。

### 3.17 获取模型：从上游 /models 拉清单回填供应商池（`lib/gateway/api.js` / `public/js/gateway.js`）

- **背景**：供应商的模型清单靠手敲，容易拼错，也跟不上上游改名/下架（测连通踩过的坑——codex-for-me 三个模型已下线但清单还挂着）。magpie 有一句话列出某家可选模型的能力（`magpie models`），OpenSession 的供应商页缺对应入口。
- **方案**：`/api/gw/provider` 新增 `action:fetchModels`——按 chat > responses > anthropic 挑基址，补 `/v1` 后 GET `/models`，复用 `proxy.upstreamHeaders` 带 key 与供应商自定义头；解析兼容 `{data}` / 裸数组 / `{models}` 三形态，去重排序后返回 `{url, count, models:[{id,label}]}`。前端供应商卡片与编辑表单各一个入口，弹勾选面板（筛选/全选/清空/反选只作用可见项，已在清单的默认勾选+「已添加」标记），提交走已有 `action:update` 的 `models` 字段，合并或替换两种语义；保存后 `gwRefreshModelCatalog()` 强刷目录缓存。
- **取舍**：① **走已有 update 通道写回，不开专用 action**——models 字段本来就是 update 的一部分（store.updateProvider 已处理数组归一），新 action 只会多一处校验点。② **基址优先 chat**——`/models` 是 OpenAI 兼容端点，chat 基址最可能原样支持；anthropic 官方域名的 `/v1/models` 语义不同（要 x-api-key 且返回格式偏）。三家都试意义不大，失败信息里带上实际请求的 url 让用户能自查。③ **勾选面板而不是拉完直接覆盖**——上游清单常含 embedding/审核等不能对话的模型（moapi 16 个里有 Doubao-embedding），全量替换会把池子搞脏；「已添加」标记让增量补录一眼可辨。④ **拉取走 ssrf.fetchSafe**（2026-12 审查后改，原为直连）——基址虽是用户自己填的供应商配置，但**填它的动作可以由任意网页触发**（CSRF），直连就等于给外部一个内网探测器；实测把 URL 填成 `http://127.0.0.1:8347` 能回读本机响应体。现在统一过 `assertSafeUrl` + 钉 IP，并限制响应体 2 MiB。⑤ 空清单/非 JSON 都算失败并带原文截断——「上游返回了空」和「这个基址不支持 /models」要能分清，前者是配置问题后者是协议问题。

### 3.x 共同记忆：为什么写指令文件，而不是再做一个 MCP 记忆服务

**背景**：五家 CLI（codex / claude / pi / dsh / hermes）各自只会读自己的全局指令文件，
彼此的会话格式互不相通；已存在的 `magpie-memory` 是另一套依赖，本能力要求零依赖它。

**方案**：单一事实源 `memory.json` → 渲染成一段**字节级相同**的受控区块
（`<!-- opensession:memory:begin/end -->`）→ 幂等写进五家各自的
`AGENTS.md` / `CLAUDE.md` / `~/.hermes/memories/MEMORY.md`。`verify()` 用区块 md5 校验
五家是否仍然一致。

**库的主体是「对话里分析出的问题结论与踩坑经验」，不是行为规矩**（BOSS 2026-12-09 明确）：
- `core` 常驻层**当前为空**：称呼、沟通格式、验收纪律、个人目录边界、外部动作确认这类
  行为规范属于各家自己的用户级记忆，不进共同记忆库。2026-12-09 18:05 BOSS 授权把它们
  从五家全局指令文件里移除，同时清空 `memory.json` 的 `core`，避免放行同步/定时自愈时复活。
  `blockText()` 在 core 为空时直接接 GUIDE，不再输出占位句。
- `entries[]` 只存分析结果，正文**绝不进常驻 prompt**。
- `import-history` 从两份历史沉淀抽取：① WorkBuddy 工作区日志
  `<workspace>/.workbuddy/memory/*.md`，按 `##` 章节聚合「🔴 坑 / 根因 / 结论 / 实测」
  信息行；② 五家 CLI 的分析类会话，用项目自己的 `scanners + parsers` 离线解析，
  取助手最后一条实质性结论，剥掉证据链接与代码块。
- 增量记账在 `memory-import.json`（按源文件 mtime），**按正文判重**（不是标题）、
  重跑幂等；标题清洗 `cleanKey` 必须幂等且抽取端/清洗端共用，否则每次 `--full`
  都会因 key 漂移重复插条目（2026-12-09 实测踩到并修复，清掉 16 条重复）。
  领域词表 + 同义桥接（热节流 ↔ 降频）生成 `tags`，供检索加权与主题索引。
- 本机实测导入 667 条，约 5 秒；连续两次 `--full` 均为「新增 0 / 清理 0」。
  之后定时任务持续增量沉淀，18:13 为 668 条。

**入库形态：两种三段式 + 明确沉淀时机（2026-12-09 BOSS 两次要求：先「后面再存要知道怎么解」，再「告诉 5 个 agent 有正确结果 / 阶段性成功时怎么沉淀、沉淀在哪」）**

存量不追改；**新增条目**要么能按报错搜到（故障），要么能直接复用（成功），否则库里只是流水账。
实测依据：6 组提问试检索，「gbk utf-8 乱码」命中 2 条全不对题（命中的是页面恢复、inf 加密），
因为条目里没有把报错/现象抽成可检索字段——`search` 打的是「提到某词的条目」，不是「这报错怎么解」。

| 形态 | 段名 | 触发 | 关键要求 |
|---|---|---|---|
| 故障型 | `症状：…｜原因：…｜解法：…` | 出错、踩坑、旧结论被测推翻 | 症状段放**报错原文/现象**（错误码、英文关键字）；解法段给**可执行命令或路径** |
| 成功型 | `做法：…｜验证：…｜复用：…` | 验证通过、阶段跑通、方案被采纳 | 验证段必须是**当场实测的结果**（数字/输出/返回码）；复用段给命令/参数/路径 |

- **时机**写死在区块里：立刻入库，**别等会话末**（会话结束即丢，没人回来补）。
- **位置**写死在区块里：唯一共享库 `~/.config/opensession/memory.json`，五家读同一份，
  页面与 `memory-full.md` 快照自动更新；**不写各自的 AGENTS.md / CLAUDE.md**——那是注入面，不是存储。
- 当场验过的加 `--confidence verified`；只有推理的不加（默认 `reported` / `unverified`）。
- `lintEntry()` 两种形态分别校验；成功型只在正文出现「做法/改动/方案：」段名时才判定，
  避免把普通结论误判成成功型。缺段只提示不拦截：格式不完美也好过丢掉一条真实结论。
  `--key` 单独给标题——否则「症状：」开头的正文会把「症状」当成标题（`put()` 里有段名词表挡这个）。
- **自动沉淀加门槛（2026-12-09 BOSS 选 B）**：不达标的候选**不进库**，改写
  `~/.config/opensession/memory-pending.md`（按正文 md5 去重、超 800KB 只留尾部），水位照推不重扫。
  门槛三条：① 长度 ≥ 50 字；② 有**可复核结果**（命令 / 路径 / 数字带单位 / 版本号 / 报错原文 / 常用命令词）；
  ③ 带结论词或成功动作（修复 / 实测 / 通过）。即 **没有结果就不沉淀**，只有计划与过程的候选一律拦。
- 另挡「治理元记录」：标题带时间戳（`19:24 沉淀周期改…`）+ 正文讲记忆库自身（沉淀 / 入库 / 五家 /
  pending / 归档）。实测一晚就能把库灌成治理流水账（#726–#730 就是这类，已从库移除并补进 pending）；
  不给「有代码就放行」的例外——它们在放行条件里靠 `/claude/pi`、`store.lintEntry(` 这类工具名
  蒙混过关。存量不追改。
- 实测今日：候选 23 → 已存在 5 / 过门槛 9 / 拦 8；再剔除 6 条元记录，真正留下 **2 条技术结论**
  （#723/#724 图表微调根因）。CLI 会打印「未过门槛 N 条 → 写入 pending」。
- 附带修掉一次误删：`NOISE_TITLE` 的 `^(追加：)?(共同记忆|记忆库)` 把「共同记忆入库规范（…）」
  当成元标题**硬删**（#715 是区块 `search "入库 规范"` 的落点）。已收紧为「共同记忆」后必须紧跟
  空白 / 冒号 / 括注 / 分隔符 / 条数才算元标题，并从备份恢复 #715。
- 规范本身入库（#715，`verified`），五家 `search "入库 规范"` 能查到完整写法与示例；
  常驻区块只留三行（303 → 361 tk）。

**可信度标注 `confidence`（2026-12-09 BOSS 选 C）**：库里的条目是「某次会话的结论快照」，
三轮审查（7 批子代理 + codex/claude/pi 盲审）审的都是「该不该留」，**从未逐条验过对错**
（实测 368 条里 365 条一次对错判定都没做过）。所以显式标三档，而不是默认它们是对的：

| 值 | 含义 | 检索里的标签 |
|---|---|---|
| `verified` | 当场用命令/日志/配置/源码验过 | `[已复核]` |
| `reported` | 会话里有具体证据（命令/报错/版本/数字），但没复核 —— **默认** | `[未复核]` |
| `unverified` | 正文带「可能/推测/疑似」或缺具体证据，读到必须先验证 | `[推测]` |

- 标签直接拼进 `formatItem` / `titleLine`（每条 ~2–4 tk），**不占常驻区块**；
  中文自解释，不需要额外图例行。
- `put()` 默认 `unverified`；`import-history` 用 `confOfText()` 判：有证据 → `reported`，
  有推测措辞/无证据 → `unverified`；`verified` **只能显式标**，导入永不自动给。
- `setConfidence(seq|id, level)` / `conf` CLI / `POST /api/memory/confidence` 可标注。
- 抽样复核（32 条高风险）：成立 2、与实测冲突 4、无法核 25、不可验 1。冲突的 4 条
  按 BOSS 2026-12-09「审查确定不通过的丢弃掉」**归档并从库删除**（#40 / #122 / #203 / #386），
  正文 + `｜原文：`片段 + 标题三种指纹归档、标题拉黑，`put()` 命中即拒（防定时导入复活）；
  要找回用 `opensession-memory restore <seq>`。25 条无法核 + 1 条不可验留库，仅标未复核。

**常驻层**：`core`（可空，当前空）+ 指引 + **一行主题索引**（从全库 `tags`
按领域权重取 12 词：具体故障主题 ×2.5、工具流程词 ×0.35，硬上限 120 字符，
确定性排序保证五家一致）。索引让模型知道「都分析过哪些问题」，才会去查。
因此**条目增删会自动重同步五家**；批量导入用 `{sync:false}` 关掉逐条同步，
末尾统一 sync 一次，避免 N×5 次写盘。

**全文快照 `memory-full.md` + `grep` 子命令（2026-12-09 BOSS 选 A）**：`search` 是打分 +
预算裁剪，适合「知道该查什么」；但核对「库里到底写没写过这件事」或逐字对齐某段结论时，
预算裁剪反而会截掉需要的那句。因此把全库正文导出成**固定路径纯文本**，并给一个子命令：

```
opensession-memory grep "词1 词2"          # 多词 OR，命中即列出 seq/标题/片段
grep -n -B3 -A10 "词" ~/.config/opensession/memory-full.md   # 要逐字看原文时
```

- 路径固定、不按 agent 分叉（区块要字节级一致，路径也必须一致）；
  `store.save()` 后自动重建，内容 md5 未变则跳过写盘；`fullmd` / `--force` 可手动重建。
- 每条头两行紧挨着：`## #seq [可信度] 标题` 紧跟 `来源/标签/字数`，所以正文命中时
  `-B3` 能把「是哪一条」带回；正文里若出现 markdown 标题行会缩进两格，避免污染 grep 定位。
- **给 CLI 而不是教模型拼 grep 参数**（2026-12-09 实测教训）：我先在区块里写
  `grep -n -A10 "整串词"`，codex 照做，把「答题 DOM 坑」当整串查，结果只捞到
  「正文提到过这串字」的别的条目，漏掉真正的 #4。改成子命令后内部做多词 OR、
  过滤单字噪音（「坑」单独命中 123 条）、带命中片段，一次 85 tk 就命中正确条目。
- 它**不进 prompt**，只在调用时读命中段落，常驻只多一行指引（+24 tk）。
  实测 365 条 / 128 KB，`grep` 全库与 `search` 均 30ms 级。
- 与 `search` 的分工写进区块文案：「字面兜底，确认库里有没有」——整份读是 128KB，
  比朴素全量还浪费。

**取舍（省 token 是主线）**：
- 清空 core 后常驻 ≈ 361 tk（原 436 tk；含快照指引 +24、两种入库形态 +48、主题索引随新条目 +10）且**不随条目数增长**；朴素全量注入
  本机 369 条时 ≈ 62704 tk，每增 100 条约 +14600 tk/会话。
- 细节按需取：`search` 关键词召回 top-k、`since` 按 `seenSeq` 水位只给新增，
  两者都受 `recallBudgetTokens` 裁剪；预算过小时**保证至少返回一条并压缩正文**，
  否则水位饿死、agent 反复调用也拿不到东西（2026-12-09 实测踩到并修复）。
- `search --list` / `?mode=list` 只给命中标题（截 34 字 + 2 个 tag）：宽泛词
  「自检」命中 25 条时，300 tk 正文模式只够 1 条，标题模式能列 10 条，
  让模型先看清全貌再决定按哪个窄词取正文。
- 历史大批量导入后用 `align-watermarks` 把五家水位对齐到当前 `seq`：
  否则 600+ 条存量会被 `since` 当新增逐批灌给模型，反而烧 token；历史靠 `search` 查。
- 不用 MCP：少一次工具注册与每轮往返，也不与 magpie 的配置耦合。CLI
  `opensession-memory` 直读同一个文件，服务没起也能用。

**自动化（2026-12-09 A+B）**：`~/.config/systemd/user/opensession-memory-heal.timer`
**每天 09:00** 触发一次 oneshot service（原为每 10 分钟，BOSS 2026-12-09 判定沉淀太快，
改为 24 小时；`Persistent=true` 保证关机错过会在下次启动补跑一次）：
先 `import-history`（增量沉淀新会话结论），
再 `heal`（校验 → 不一致/缺失则重同步修复，记账到 `memory-heal.json`）。
`sync` 幂等，一致时一个字节都不写。实测人为污染 pi 区块 + 删除 hermes 区块后，
一次触发即修复两家，校验恢复全一致。常驻指引里写明 B 约定：
「分析出结论或踩坑后必须入库（别只留在对话里）」。

**同步冻结（2026-12-09）**：`~/.config/opensession/memory-sync.json` 的
`frozen` 是唯一真相。`lib/memory/freeze.js` 在开启时拍下五家文件 md5 基线，
`sync()` / `strip()` / `heal()` 统一拦截写入（仍算出待同步家数供预览），
于是 put / del / core / import / API / CLI / 页面按钮 / 定时任务全部自动生效，
不会漏网。冻结期库、页面、增量导入照常运行，只有「写五家」被挡；
`freeze status` 随时对比基线，用 md5 证明五家确实没被动过。
解冻只切开关、不自动同步，必须再显式 `sync`。页面冻结时禁用「立即同步 /
立即自愈 / 移除区块」三个写入按钮。

**边界**：只增删自己的区块，其它内容（含 magpie 区块）一字不动；首次修改前留
原文件备份；原子替换并保留原权限；`strip` 可完整回滚。区块冲突优先级写明
「项目指令 > 本区块 > 旧结论 > 用户当前指令最优先」。

## 4. 数据文件布局

全部在 `~/.config/opensession/`（`OPENSESSION_HOME` 无关，跟随 `$HOME`）：

| 文件 | 内容 | 权限 |
|---|---|---|
| `gateway.json` / `gateway-keys.json` | 网关配置（无密钥）/ 供应商密钥 | 600（keys 单独成文件便于备份销毁） |
| `gateway-usage.jsonl` | 网关用量（量纲，无正文） | 600 |
| `agent-backups/` | Agent 指向前的配置快照 | — |
| `rooms/<id>.json` | 群聊房间（成员、时间线、会话绑定） | 600（含对话内容） |
| `board.json` | 全局黑板 KV（`{seq, items[]}`，≤300 条） | 600 |
| `memory.json` | 共同记忆单一事实源（`{seq, core, entries[], agents{seenSeq}, settings}`） | 600 |
| `memory-import.json` | 历史分析结论导入的增量记账（源文件 mtime + 上次结果） | 600 |
| `memory-heal.json` | 定时自愈记账（运行次数 / 累计修复 / 冻结期跳过次数 / 上次前后校验） | 600 |
| `memory-sync.json` | 同步冻结开关 + 五家文件 md5 基线 + 开关历史（放行前可核查零写入） | 600 |
| `memory-backups/<tool>.original` | 同步进五家全局指令文件前的原文件快照（只存首次） | 600 |
| `feishu.json` | 桥凭据与绑定 | 600 |
| `peer.json` | 本机 peerId / inboundToken / 对端列表 | 600（token 不回传前端列表） |
| `todos.json` | 待办勾选状态（条目本身每次重扫生成） | — |
| `threads.json` | 线程注解（置顶/归档/唤醒回执，键 = 会话文件路径） | 600 |
| `providers.json` | 各 CLI 启动配置（bin/args/env，可含指向凭据的路径） | 600 |
| `homes/<tool>-<name>/` | shadow home（主 home 顶层配置文件的克隆，多账号） | 700 目录 / 600 文件 |
| `prune-log.jsonl` | worktree 强删前的补丁存档（人工恢复通道） | 600 |
| `worktrees/` | worktree 登记 | — |
| `appdir` | 安装时记录的项目路径 | — |

**约定**：任何含凭据或对话内容的新文件一律 600，且 gitignore 兜底。

## 5. 安全边界汇总

| 面 | 边界 |
|---|---|
| 监听 | 默认仅 `127.0.0.1`；`OPENSESSION_BIND` 是显式破例，文档强调只绑受信网段 |
| 本机 UI | 信任级，无登录（本地即身份） |
| 写接口入站 | 同源校验 + 有载荷必须 `application/json`（回环挡不住浏览器，见 §3.5.1） |
| 终端命令拼装 | `id` 白名单 + 路径类参数 POSIX 单引号 + `bin` 按平台引用；两条拼命令路径共用同一校验 |
| 删除 | 路径白名单（五家会话目录）→ 系统回收站，绝不物理删、绝不 rm -rf |
| 网关对外 | 口令（`checkToken`）；未启用一律 503 |
| 网关出站 | 与对等同一套 `lib/ssrf.js`（fetchModels / testProvider / 转发三条全覆盖） |
| 对等入站 | 配对令牌（恒定时间）+ `allowLocalTurn` + 回合只经 embed/attach/stop 三个受控口 |
| 对等出站 | SSRF 全量校验 + 钉 IP + 逐跳重定向复查 |
| 文件预览 | 只读；大文件按行窗口取，不整读 |
| 前端渲染 | 不可信字符串（模型名、上游返回内容）一律走 DOM API，不拼 `onclick` JS 字符串 |
| Provider 配置 | env 键名正则白名单（`^[A-Za-z_][A-Za-z0-9_]*$`）防注入；bin/args 只影响本机 spawn，不接网络输入；shadow home 删除路径必须落在 `homes/` 前缀内 |

## 6. 已知限制

- 服务无统一鉴权体系，「本机 UI = 信任」的假设在 `OPENSESSION_BIND` 破例后由「只绑受信网段」的运维纪律兜底（对等入站口除外，它有令牌）。
- Hermes 会话只读（存储格式不支持页面内恢复），按钮不出现。
- 群聊成员回合串行 = 房间吞吐低；换来工作区安全与时间线确定性，是刻意取舍。
- 对等协作要求两边都是 opensession 实例；纯 CLI 裸机不能直接加入房间。

---

## 7. 文档-代码对应表（改动导航）

| 改了什么 | 要动的文档 |
|---|---|
| 新能力 / 新工具接入 | README 功能总览 + 对应章节；USAGE 操作章节；本文 §2/§3 |
| 新 HTTP 路由 | README「HTTP 接口」表；涉及时加本文 §5 |
| 新数据文件 | 本文 §4；含凭据/对话加 §5 |
| 架构重构（拆域/合并） | 本文 §2 + README 目录结构树 |
| 踩到新坑 | README「踩坑备忘」+ 本文对应决策小节 |
