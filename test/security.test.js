// 安全回归测试 —— 锁住 2026-12 审查发现并已修复的四类问题。
//
// 为什么这些必须进测试：它们都是「错了也不会报错」的类型。
// 命令注入修好之后，任何一次重构把 `sq()` 去掉，功能照常、测试照过，
// 只有被人打进来才知道。安全修复不配回归测试等于没修。
//
// 跑法：npm test   （零依赖，Node 自带 node:test）
const { test, describe, before } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// 测试隔离：必须在 require 业务模块**之前**设置，否则 config.js 已经把
// 真实目录算进模块常量了（Node 模块缓存后改 env 无效）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "opensession-test-"));
process.env.OPENSESSION_CONFIG_DIR = TMP;

const { readJsonBody, isSameOrigin } = require("../lib/api/helpers");
const terminal = require("../lib/terminal");
const ssrf = require("../lib/ssrf");
const { forEachLine } = require("../lib/utils");

/* ============ 1. CSRF：写请求的媒体类型与来源 ============ */

// 造一个最小的 req（EventEmitter 形态），只喂本测试关心的头与 body。
function fakeReq({ headers = {}, body = "" } = {}) {
  const { Readable } = require("stream");
  const r = new Readable({ read() {} });
  r.headers = headers;
  if (body) r.push(body);
  r.push(null);
  return r;
}

describe("readJsonBody —— CSRF 第一道闸", () => {
  test("text/plain 被拒（CORS simple request 的经典载体）", async () => {
    const req = fakeReq({
      headers: { "content-type": "text/plain" },
      body: '{"tool":"codex","id":"x"}',
    });
    await assert.rejects(readJsonBody(req), (e) => {
      assert.equal(e.statusCode, 415);
      assert.match(e.message, /application\/json/);
      return true;
    });
  });

  test("application/x-www-form-urlencoded 被拒", async () => {
    const req = fakeReq({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "tool=codex",
    });
    await assert.rejects(readJsonBody(req), (e) => e.statusCode === 415);
  });

  test("application/json 正常解析", async () => {
    const req = fakeReq({
      headers: { "content-type": "application/json" },
      body: '{"a":1}',
    });
    assert.deepEqual(await readJsonBody(req), { a: 1 });
  });

  test("带 charset 的 application/json 也放行", async () => {
    const req = fakeReq({
      headers: { "content-type": "application/json; charset=utf-8" },
      body: '{"a":2}',
    });
    assert.deepEqual(await readJsonBody(req), { a: 2 });
  });

  test("空 body 无 Content-Type：放行并按 {} 处理（如 /api/board/clear）", async () => {
    const req = fakeReq({ headers: {} });
    assert.deepEqual(await readJsonBody(req), {});
  });
});

describe("isSameOrigin —— CSRF 第二道闸", () => {
  const mk = (headers) => ({ headers });

  test("无 Origin 无 Referer：非浏览器客户端放行", () => {
    assert.equal(isSameOrigin(mk({ host: "127.0.0.1:8347" })), true);
  });

  test("Origin 与 Host 一致：放行", () => {
    assert.equal(isSameOrigin(mk({
      host: "127.0.0.1:8347", origin: "http://127.0.0.1:8347",
    })), true);
  });

  test("恶意 Origin：拒绝", () => {
    assert.equal(isSameOrigin(mk({
      host: "127.0.0.1:8347", origin: "https://attacker.example",
    })), false);
  });

  test("Origin 为 null（sandboxed iframe / file://）：拒绝", () => {
    assert.equal(isSameOrigin(mk({ host: "127.0.0.1:8347", origin: "null" })), false);
  });

  test("端口不同即不同源：拒绝", () => {
    assert.equal(isSameOrigin(mk({
      host: "127.0.0.1:8347", origin: "http://127.0.0.1:9999",
    })), false);
  });

  test("localhost 与 127.0.0.1 互认（同一服务两种写法）", () => {
    assert.equal(isSameOrigin(mk({
      host: "127.0.0.1:8347", origin: "http://localhost:8347",
    })), true);
  });

  test("只有 Referer 时按它判定", () => {
    assert.equal(isSameOrigin(mk({
      host: "127.0.0.1:8347", referer: "https://evil.example/x.html",
    })), false);
    assert.equal(isSameOrigin(mk({
      host: "127.0.0.1:8347", referer: "http://127.0.0.1:8347/index.html",
    })), true);
  });
});

/* ============ 2. 命令注入：会话 id 白名单 ============ */

describe("会话 id 白名单 —— 命令注入闸", () => {
  // 这些串进 bash -lc 都能执行任意命令；必须全部被拒
  const INJECTIONS = [
    "y; id > /tmp/pwn.txt",     // 审查实测用的原始攻击串
    "a$(whoami)",               // 命令替换
    "a`id`",                    // 反引号替换
    "a|cat /etc/passwd",         // 管道
    "a&& whoami",               // 逻辑与
    "a b",                      // 空格可拆参数
    "a\nid",                    // 换行注入新命令
    "a'b",                      // 引号逃逸
    "a<b",                      // 重定向
    "a>b",
    "abc;rm -rf /",
  ];

  for (const bad of INJECTIONS) {
    test(`拒绝注入串：${JSON.stringify(bad)}`, () => {
      assert.throws(
        () => terminal.resumeSession({ tool: "codex", id: bad, cwd: "/tmp" }),
        /非法字符/,
      );
    });
  }

  test("合法 UUID 通过", () => {
    const r = terminal.RESUME_CMDS.codex({
      id: "01a26074-ed04-74e1-b0ba-7005611d938e",
    });
    assert.match(r, /^codex resume --no-daemon '[0-9a-f-]+'$/);
  });

  test("worktree 那条路也走同一套校验（同一攻击面多入口）", () => {
    const wt = require("../lib/worktree");
    assert.throws(
      () => wt.createAndResume({
        tool: "codex", id: "y; id > /tmp/pwn.txt",
        file: "/tmp/x.jsonl", cwd: "/tmp",
      }),
      /非法字符/,
    );
  });
});

describe("路径参数引用 —— 合法路径不被误伤", () => {
  test("pi 的会话路径含空格时用单引号包裹", () => {
    const cmd = terminal.RESUME_CMDS.pi({ file: "/a/b/My Session.jsonl" });
    assert.equal(cmd, "pi --session '/a/b/My Session.jsonl'");
  });

  test("路径里的单引号按 POSIX 规则转义（不是直接拼）", () => {
    const cmd = terminal.RESUME_CMDS.pi({ file: "/a/it's.jsonl" });
    // sq() 的产物形如 '/a/it'\''s.jsonl'
    assert.ok(cmd.includes("'\\''"), "单引号必须被转义，否则逃逸：" + cmd);
  });

  test("路径含控制字符被拒", () => {
    assert.throws(
      () => terminal.resumeSession({
        tool: "pi", id: "ok", file: "/a/\u0000evil.jsonl", cwd: "/tmp",
      }),
      /控制字符/,
    );
  });
});

/* ============ 3. SSRF：元数据段必须拦 ============ */

describe("SSRF 校验 —— 网关出站收口", () => {
  test("云元数据地址被拒", () => {
    assert.match(ssrf.checkIp("169.254.169.254"), /禁止/);
  });

  test("阿里云元数据地址被拒", () => {
    assert.match(ssrf.checkIp("100.100.100.200"), /禁止/);
  });

  test("IPv4 映射形态也能还原后拒掉（::ffff: 两种写法）", () => {
    assert.match(ssrf.checkIp("::ffff:169.254.169.254"), /禁止/);
    assert.match(ssrf.checkIp("::ffff:a9fe:a9fe"), /禁止/);
  });

  test("公网地址放行", () => {
    assert.equal(ssrf.checkIp("8.8.8.8"), "");
  });

  test("回环放行 —— 本地模型服务（Ollama 等）是合法用法", () => {
    // 这是有意取舍：LAN/本机互通是 P2P 场景刚需，default 模式不封私有段。
    // 真正的防线是 CSRF 闸门（外部网页发不进来），不是把本机地址全封死。
    assert.equal(ssrf.checkIp("127.0.0.1"), "");
  });

  test("只有 http/https 协议可出站", async () => {
    const r = await ssrf.assertSafeUrl("file:///etc/passwd");
    assert.equal(r.ok, false);
  });

  test("URL 内嵌凭据被拒", async () => {
    const r = await ssrf.assertSafeUrl("http://user:pass@example.com/");
    assert.equal(r.ok, false);
  });
});

/* ============ 4. forEachLine：错误不能被吞 ============ */

describe("forEachLine —— 异常必须传播", () => {
  const file = path.join(TMP, "lines.txt");
  before(() => {
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(file, "a\nb\nc\n");
  });

  test("正常读完返回行数", async () => {
    assert.equal(await forEachLine(file, () => {}), 3);
  });

  test("回调抛错必须 reject（曾因 rl.close 竞态被当成「成功读了 N 行」）", async () => {
    await assert.rejects(
      forEachLine(file, (l) => { if (l === "b") throw new Error("boom"); }),
      /boom/,
    );
  });

  test("文件不存在必须 reject（曾 resolve(0)）", async () => {
    await assert.rejects(forEachLine(path.join(TMP, "nope.txt"), () => {}));
  });

  test("回调返回 false 提前中止，返回已读行数", async () => {
    let n = 0;
    const got = await forEachLine(file, () => { n++; return n < 2 ? undefined : false; });
    assert.equal(got, 2);
  });
});

/* ============ 收尾 ============ */

test("测试不污染真实数据目录", () => {
  const realDir = path.join(os.homedir(), ".config", "opensession");
  assert.notEqual(require("../lib/config").CONFIG_DIR, realDir,
    "CONFIG_DIR 必须被 OPENSESSION_CONFIG_DIR 重定向，否则测试会写真实凭据");
});
