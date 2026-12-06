/* 工具清单单一来源：所有「支持页面内运行」的 agent 列表与显示名都从这里取。
   新增/下线工具只改本文件（后端对应 lib/config.js 的 EMBED_TOOLS）。 */
"use strict";

// 全部工具（含仅可查看的 hermes）——列表分组 / 筛选维度用
const ALL_TOOLS = ["codex", "claude", "pi", "dsh", "hermes"];

// 支持页面内对话 / fan-out / 页面内新建的工具子集（hermes 仅可查看，暂不支持嵌入）
const EMBED_TOOLS = ["codex", "claude", "pi", "dsh"];

const TOOL_LABELS = { codex: "Codex", claude: "Claude", pi: "Pi", dsh: "DeepSeek", hermes: "Hermes" };
