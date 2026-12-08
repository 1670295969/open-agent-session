// 出站执行客户端：把一回合交给**对等机器**上的 opensession 跑（远程 agent 成员）。
//
// 与本地 runAgentTurn 同构的回调接口（onDelta/onThink/onErr/onCreated/onEnd + kill），
// 群引擎 runMember 里两条通道可以共用同一套收尾逻辑。
//
// 链路：POST <peer>/api/peer/embed（SSRF 校验 + X-Peer-Token）→ SSE 事件流。
// 断线语义沿用本机「回合与连接解耦」的设计：流断了先查对端 /api/peer/run/status，
// 回合还在跑就带 runId+since 重连 /api/peer/run/attach 续播，不重不漏；
// 对端 agent 进程**绝不会**因为我这边断线被杀。重连机会 ATTACH_TRY 次，
// 仍失败按终态收尾（正文可能缺一截，但 onEnd 一定恰好触发一次，群聊不挂死）。
const ssrf = require("../ssrf");
const peerStore = require("./store");

const ATTACH_TRY = 3;

// o: { url, tool, create, fork, id, file, cwd, message }
// cb: { onDelta, onThink, onErr, onCreated, onEnd }
// 返回 { kill(reason), done }
function runRemoteTurn(o, cb) {
  let ended = false;
  let runId = "";
  let lastSeq = 0;
  let errText = "";
  let killReq = null;      // 当前活动请求的 destroy
  let attachTries = 0;
  const out = {
    kill(reason) {
      // 先通知对端显式终止（远端 /api/peer/run/stop），再断本地流。
      // 断流本身不杀远端回合——那是对方服务的语义，必须由 stop 触发。
      // ended 后不再补发 stop：runId 可能早已过期，避免误伤对端后续回合。
      if (!ended && runId) {
        try {
          ssrf.safeRequest(o.url.replace(/\/+$/, "") + "/api/peer/run/stop", {
            method: "POST", timeout: 5000,
            headers: Object.assign({ "Content-Type": "application/json" }, peerStore.authHeaders(o.url)),
            body: JSON.stringify({ runId }),
          }, (e, res) => { if (res) res.resume(); });
        } catch {}
      }
      if (killReq) { try { killReq.destroy(); } catch {} }
      finish("远程回合已被终止：" + (reason || ""));
    },
    get done() { return ended; },
  };

  const finish = (extraErr) => {
    if (ended) return;
    ended = true;
    if (extraErr) cb.onErr(extraErr);
    try { cb.onEnd(); } catch {}
  };

  const handleEvent = (ev) => {
    if (typeof ev.seq === "number") lastSeq = ev.seq;
    if (ev.t === "run") { runId = ev.runId; return; }
    if (ev.t === "delta") return cb.onDelta(ev.s || "");
    if (ev.t === "think") return cb.onThink(ev.s || "");
    if (ev.t === "err") { errText += (errText ? "\n" : "") + String(ev.s || ""); return cb.onErr(ev.s || ""); }
    if (ev.t === "created") {
      const remoteFile = String(ev.file || "");
      if (cb.onCreated) cb.onCreated({ tool: ev.tool || o.tool, id: String(ev.id || ""), file: remoteFile });
      return;
    }
    if (ev.t === "done") return finish("");
  };

  // SSE 帧解析器：跨 chunk 的半截行留在 buf 里等下一块
  const makeParser = () => {
    let buf = "";
    return (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          try { handleEvent(JSON.parse(line.slice(6))); } catch {}
        }
      }
    };
  };

  const streamTo = (path, body) => {
    ssrf.safeRequest(o.url.replace(/\/+$/, "") + path, {
      method: "POST", timeout: 0,
      headers: Object.assign({ "Content-Type": "application/json" }, peerStore.authHeaders(o.url)),
      body: JSON.stringify(body),
    }, (e, res) => {
      if (ended) { if (res) res.resume(); return; }
      if (e) return onStreamBroken(String(e.message || e));
      if (res.statusCode !== 200) {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => {
          let msg = "远端 HTTP " + res.statusCode;
          try { msg = JSON.parse(b).error || msg; } catch {}
          finish(msg);
        });
        return;
      }
      killReq = res;
      const feed = makeParser();
      res.setEncoding("utf8");
      res.on("data", feed);
      res.on("end", () => { if (!ended) onStreamBroken("远端事件流提前结束"); });
      res.on("error", () => { if (!ended) onStreamBroken("远端事件流错误"); });
    });
  };

  // 断线 → 查状态 → 还在跑就 attach 续播
  const onStreamBroken = (why) => {
    if (ended) return;
    if (!runId || attachTries >= ATTACH_TRY) return finish("与对端断连（" + why + "）");
    attachTries += 1;
    ssrf.safeRequest(o.url.replace(/\/+$/, "") + "/api/peer/run/status", {
      method: "GET", timeout: 8000,
      headers: peerStore.authHeaders(o.url),
    }, (e, res) => {
      if (ended) { if (res) res.resume(); return; }
      let b = "";
      if (res) {
        res.on("data", (c) => (b += c));
        res.on("end", () => {
          if (ended) return;
          let st = null;
          try { st = JSON.parse(b); } catch {}
          if (st && st.state === "done") return finish("");   // 已终态，缓冲不重连
          streamTo("/api/peer/run/attach", { runId, since: lastSeq });
        });
        res.on("error", () => onStreamBroken("status 读取失败"));
      } else {
        // status 都拿不到 → 直接试一次 attach，失败自然耗尽重试
        streamTo("/api/peer/run/attach", { runId, since: lastSeq });
      }
    });
  };

  streamTo("/api/peer/embed", {
    create: !!o.create, fork: !!o.fork, tool: o.tool,
    id: o.id || "", file: o.file || "", cwd: o.cwd || "",
    message: o.message || "", model: o.model || "",
  });
  return out;
}

// 探活/列远端会话（加成员弹窗用）
function remoteSessions(url, cb) {
  const pr = peerStore.getPeer(url);
  const auth = pr ? peerStore.authHeaders(url) : {};
  ssrf.safeRequest(url.replace(/\/+$/, "") + "/api/peer/sessions", { method: "GET", timeout: 20000, headers: auth }, (e, res) => {
    if (e) return cb(e);
    let b = "";
    res.on("data", (c) => (b += c));
    res.on("end", () => {
      if (res.statusCode !== 200) {
        let msg = "HTTP " + res.statusCode;
        try { msg = JSON.parse(b).error || msg; } catch {}
        return cb(new Error(msg));
      }
      try { cb(null, JSON.parse(b)); } catch (err) { cb(err); }
    });
    res.on("error", cb);
  });
}

module.exports = { runRemoteTurn, remoteSessions };
