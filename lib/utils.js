// 通用工具函数（无业务语义）
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { INJECT_PREFIXES, MAX_TITLE_CHARS } = require("./config");

// 递归收集目录下的 .jsonl 文件（限深 6 层）
function walk(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out, depth + 1);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

// 逐行读取文本文件，最多 maxLines 行
// 🔴 必须显式 destroy 输入流：rl.close() 只关行解析器，底层 createReadStream
// 会继续把整个文件读到 EOF。codex 会话文件平均 4MB，扫 400 行头部元数据
// 却读完 675MB —— 列表接口 2.3s 里的 1.6s 都是这个白读的开销。
function readLines(file, maxLines = Infinity) {
  return new Promise((resolve) => {
    const lines = [];
    forEachLine(file, (l) => { lines.push(l); return lines.length < maxLines; })
      .then(() => resolve(lines))
      .catch(() => resolve(lines));
  });
}

// 流式逐行回调（同 readLines 的 destroy 纪律），但**不攒行数组**。
// 全量解析（parseSession/tokensFromFile）必须走这里：readLines 会把几百 MB
// 会话的整行字符串同时攥在内存里（行数组 + 每行 JSON 双份驻留），
// 预热并发扫 700MB jsonl 时堆直接冲到 1.2GB 峰值。逐行回调让每行
// 处理完立即可回收，峰值只剩单个最大行 + 累积的 msgs。
// cb 返回 false 提前中止（等价 readLines 的 maxLines 截断）。
// 返回已读行数。
function forEachLine(file, cb) {
  return new Promise((resolve, reject) => {
    let count = 0, stop = false, settled = false;
    const stream = fs.createReadStream(file, { encoding: "utf8" });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    // 🔴 settled 是必须的：rl.close() 会同步派发 "close"，那时下面的
    //    rl.on("close", resolve) 已经把 Promise 落成 resolve(count)，
    //    随后 reject(e) 静默失效。症状特别隐蔽——解析器抛错却报「成功读了 N 行」，
    //    搜索/待办就把**残缺结果当正常数据缓存**下去（实测：回调在第二行抛错，
    //    结果为 RESOLVED count=2）。
    //    所以先标记 settled 再收尾：谁先到谁作数，后到的直接丢掉。
    const done = (fn, v) => { if (settled) return; settled = true; fn(v); };

    rl.on("line", (l) => {
      if (stop) return;
      count++;
      let keep;
      try { keep = cb(l); }
      catch (e) {
        // 🔴 settle 必须在 rl.close() **之前**：rl.close() 是同步派发 "close" 的
        //    （实测：调用即刻触发），那时 close 处理器已经把 Promise
        //    resolve(count) 掉，后面再 reject 静默失效 —— 这正是审查里
        //    「抛错被当成成功读 N 行」的根因。先 done(reject) 再收尾。
        stop = true;
        done(reject, e);
        rl.close();
        stream.destroy();
        return;
      }
      if (keep === false) { stop = true; rl.close(); stream.destroy(); }
    });
    // 正常结束 / 主动 close 都走这里；若已因错误 settle，done 内会忽略
    rl.on("close", () => done(resolve, count));
    // 读流错误（文件被删、权限不足、zstd 截断）必须 reject 而不是当成功：
    // 旧实现 resolve(count) 让调用方以为「读完了」，实际只读了一半。
    rl.on("error", (e) => done(reject, e));
    stream.on("error", (e) => { stop = true; rl.close(); done(reject, e); });
  });
}

function tryJson(s) { try { return JSON.parse(s); } catch { return null; } }

function readJsonFile(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

// 压缩空白并截断到 n 字符
function firstText(s, n = 90) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  return s.slice(0, n) + (s.length > n ? "…" : "");
}

// 从 content（字符串或 OpenAI 风格块数组）提取纯文本
function textFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && ["text", "input_text", "output_text"].includes(b.type) && b.text)
      .map((b) => b.text)
      .join("\n")
      .trim();
  }
  return "";
}

// 是否为 codex/CLI 注入的非真人消息
function isInject(t) {
  return INJECT_PREFIXES.some((p) => t.startsWith(p));
}

// pi 时间戳可能是毫秒数或 ISO 字符串，统一转 ISO
function isoTs(ts) {
  if (ts == null) return "";
  if (typeof ts === "string") return ts;
  const n = Number(ts);
  if (!isFinite(n)) return "";
  return new Date(n).toISOString();
}

// 标题清洗：去空白、截断
function cleanTitle(s, fallback = "") {
  const t = String(s || fallback).replace(/\s+/g, " ").trim();
  return t.slice(0, MAX_TITLE_CHARS);
}

module.exports = {
  walk, readLines, forEachLine, tryJson, readJsonFile, firstText,
  textFromContent, isInject, isoTs, cleanTitle,
};
