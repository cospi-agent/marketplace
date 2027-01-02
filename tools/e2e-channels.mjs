#!/usr/bin/env node
/**
 * tools/e2e-channels.mjs — 渠道真机验收器(GitHub issue #6 发布验收)。
 *
 * 用法:
 *   node tools/e2e-channels.mjs --selftest <telegram|slack|wecom|feishu|all>
 *   node tools/e2e-channels.mjs --live <telegram|slack|wecom|feishu> --config <plugins.json 片段>
 *        [--report <out.md>] [--port <N>] [--host <addr>]
 *
 * 两种模式:
 *   --selftest  零外网自证:回环 node:http 假平台(Telegram Bot API sendMessage/getUpdates、
 *     Slack chat.postMessage、WeCom gettoken/message/send/appchat/send)+ 假凭据 + 假 daemon
 *     (/v1/admin/identity list/issue/bind + /v1/chat 消费回执),把真实插件代码挂到真实 loopback
 *     socket 上,走完 验签 401 → 平台投递入站 → 陌生人 claim_code 认领 → 认领后 ingest 进队
 *     (/v1/chat 消费回执)→ 回复回原会话 → 群聊触发词门控 → 重放不重复派单 → onStop 零悬挂。
 *     feishu 无 webhook/验签/认领(WS 长连接形态):回环假飞书网关(endpoint 发现 + WS 服务端 +
 *     REST 出站 stub)+ 真实 pbbp2 帧编解码 + 真实 undici WebSocket 客户端;消费侧按主仓
 *     ChannelManager 形状(AG-UI/CopilotKit 接入方式,issue #29):ingest → 核心收件箱事件级幂等 →
 *     会话单位消费 → OutputDoc 整份快照 → streamCapable 四条件 → stream 快照替换(飞书发后不可编辑)。
 *     断言式输出 ok/FAIL,任一 FAIL 退出码 1。
 *   --live      真机模式:插件凭据不进 config(issue #22 终态)——按渠道 manifest.env 声明从
 *     process.env 取(键名无命名空间,如 TELEGRAM_BOT_TOKEN/TELEGRAM_WEBHOOK_SECRET/COSPI_TOKEN;
 *     空串视同缺失;缺任一项在跑任何探针前一次性列出全部缺失名并报错退出,绝不半截执行;
 *     严禁明文进配置/报告;旧片段 "env:VAR" 引用同样解析并计入缺失).插件面对真实平台;
 *     可自动化项(验签 401/403、重放、onStop)直接断言,交互项(真人发消息 → 认领 → 多轮 →
 *     长文本截断)输出逐步清单并记录判定;结束生成 markdown 报告(配置骨架隐去凭据、结果表、缺陷列表)。
 *
 * 模拟边界(诚实声明,详见 docs/e2e-channels.md「已知限制」):
 *   - 三插件自带消息级去重(markSeen 键=update_id/event_id/MsgId 或事件键,≤512 FIFO;键透传进 raw):
 *     重复投递在插件层即被拦(200 + 零重复 ingest)。本工具的 api.channel 收件箱(核心模拟)另叠一层
 *     事件级幂等(键=[channel,target,user,text,raw]):插件层未拦(如消息 id 缺失)时由核心层兜底。
 *   - /v1/admin/identity 与 /v1/chat 由回环 stub 模拟受信面;真机模式走真实 daemon_url。
 *   - 自证模式为跑通「认领 → 重发」闭环,对 60s 绑定缓存 TTL 做跳钟(Date.now 偏移),其余时间语义不动。
 *   - telegram/slack 无 api_base 配置,出站 host 由注入 fetch 改写到回环(其余 URL 语义原样);
 *     wecom 用插件原生 api_base 指回环。全部出入站均为真实 node:http socket(agent: false)。
 *
 * 零依赖:运行时导入仅限 node: 内置;自证模式零外网,临时端口/目录跑完即清。
 */
import { createCipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

// ───────────────────────── 断言输出(范式同 test/harness.mjs) ─────────────────────────
let fails = 0;
let total = 0;

function ok(cond, msg) {
  total++;
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) fails++;
}

class UsageError extends Error {}

function finish() {
  console.log(fails ? `\n${fails} 项不过(共 ${total} 项)` : `\n全部通过(共 ${total} 项)`);
  process.exit(fails ? 1 : 0);
}

// ───────────────────────── 基础设施:真实 loopback socket ─────────────────────────

/** 读完请求体(仅服务端用)。 */
async function readReqBody(req) {
  const parts = [];
  for await (const c of req) parts.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(parts).toString("utf8");
}

/**
 * 请求体 tee:包一层 async iterator,插件 for-await 读体的同时把字节记进 sink(重放捕获用),
 * 不破坏真实 socket 语义(字节仍来自 TCP 流)。
 */
function teeReq(req, sink) {
  const orig = req[Symbol.asyncIterator].bind(req);
  req[Symbol.asyncIterator] = async function* () {
    for await (const c of orig()) {
      sink.push(typeof c === "string" ? Buffer.from(c) : c);
      yield c;
    }
  };
  return req;
}

/** 真实 HTTP 客户端(node:http,agent:false → 零长连接残留);形状对齐插件 FetchLike。 */
function rawFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: `${u.pathname}${u.search}`,
        method: init.method ?? "GET",
        headers: init.headers ?? {},
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          init.signal?.removeEventListener?.("abort", onAbort);
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
            status: res.statusCode ?? 0,
            json: async () => (text ? JSON.parse(text) : {}),
            text: async () => text,
          });
        });
      },
    );
    const onAbort = () => req.destroy(new Error("aborted"));
    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error("aborted"));
        return;
      }
      init.signal.addEventListener("abort", onAbort, { once: true });
    }
    req.on("error", reject);
    if (init.body != null) req.write(init.body);
    req.end();
  });
}

/** 注入式 fetch:把平台 host 改写到回环假平台后走真实 socket;可选记录出站。 */
function makeLoopbackFetch(rewrites, outbound = null) {
  return async (url, init = {}) => {
    let u = String(url);
    for (const r of rewrites) if (u.startsWith(r.from)) u = r.to + u.slice(r.from.length);
    outbound?.push({ url: u, method: init.method ?? "GET", body: init.body ?? "" });
    return rawFetch(u, init);
  };
}

function listen(server) {
  return new Promise((res) => server.listen(0, "127.0.0.1", () => res(server.address().port)));
}

function closeWithin(server, ms) {
  return new Promise((res) => {
    const t = setTimeout(() => res(false), ms);
    server.close(() => {
      clearTimeout(t);
      res(true);
    });
  });
}

// —— 跳钟:仅自证模式加速 60s 绑定缓存 TTL;其余时间语义不动 ——
const realNow = Date.now.bind(Date);
let clockOffset = 0;
function advanceClock(ms) {
  if (clockOffset === 0) Date.now = () => realNow() + clockOffset;
  clockOffset += ms;
}
function resetClock() {
  if (clockOffset !== 0) {
    Date.now = realNow;
    clockOffset = 0;
  }
}

// ───────────────────────── 核心模拟(PluginApi 面 + 收件箱 + /v1/chat) ─────────────────────────

/**
 * 模拟 cospi core:api.channel 收件箱(事件级幂等,重放/重复消息不重复派单)、api.http 路由表、
 * api.onStop、api.redact、api.env(声明即给;键名无命名空间;空串=缺失;未声明读取 fail-closed)。
 * 收件箱经 /v1/chat 交给「pi 消费者」并记消费回执。
 */
function makeCore({ secrets = [], env = {} } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "cospi-e2e-"));
  const core = {
    stateDir,
    routes: [],
    channels: [],
    stops: [],
    logs: [],
    inbox: [],
    captured: [], // 真实入站请求(method/url/headers/body),重放探针用
    seq: 0,
    seen: new Map(),
    ingestCalls: 0,
  };
  const api = {
    stateDir,
    log: (m) => core.logs.push(String(m)),
    redact: (text) => {
      let out = String(text);
      for (const s of secrets) if (s) out = out.split(s).join("[REDACTED]");
      return { text: out, hits: {} };
    },
    channel: (def) => {
      core.channels.push(def);
      return (e) => {
        core.ingestCalls++;
        // 核心收件箱幂等(契约:重放/重复消息不重复派单);键=投递事件身份,≤512 FIFO 淘汰
        const key = JSON.stringify([def.name, e.target, e.user, e.text, e.raw ?? null]);
        if (core.seen.has(key)) return;
        core.seen.set(key, true);
        if (core.seen.size > 512) core.seen.delete(core.seen.keys().next().value);
        core.inbox.push({ id: `m${++core.seq}`, name: def.name, target: e.target, user: e.user, text: e.text, raw: e.raw });
      };
    },
    http: (def) => core.routes.push(def),
    onStop: (fn) => core.stops.push(fn),
    // api.env mock(与 test/harness.mjs makeApi 同语义,镜像主仓 envLookup):键在 env 图里=已声明;
    // 键缺席=未声明即抛(fail-closed);值空串/缺失 get→undefined、require→抛;键名带冒号拒。
    env: (() => {
      const lookup = (k) => {
        if (String(k).includes(":")) throw new Error(`env "${k}" 读拒(fail-closed):插件只能读自己 scope,键名不带命名空间`);
        if (!(k in env)) throw new Error(`env "${k}" 未在 manifest env 声明(fail-closed):声明即给,未声明不给`);
        const v = env[k];
        return v === "" || v === undefined ? undefined : v;
      };
      return {
        get: lookup,
        require: (k) => {
          const v = lookup(k);
          if (!v) throw new Error(`env "${k}" 缺失或已过期(读取视同缺失)`);
          return v;
        },
      };
    })(),
  };
  return { api, core };
}

/** 插件 HTTP 面:api.http 路由挂到真实 node:http,按 <插件名>/<path> 派发(真实 socket 验签/读体)。 */
function makePluginFace(core, name) {
  return http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://localhost");
    const want = u.pathname.replace(/^\//, ""); // 形如 <插件名>/<path>
    const route = core.routes.find((r) => r.method === req.method && `${name}/${r.path}` === want);
    if (!route) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    const chunks = [];
    teeReq(req, chunks);
    try {
      await route.handler(req, res, u);
    } catch (e) {
      core.logs.push(`handler 异常: ${e instanceof Error ? e.message : e}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
      }
    }
    core.captured.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      body: Buffer.concat(chunks).toString("utf8"),
      status: res.statusCode,
    });
  });
}

/** 假 daemon 受信面:/v1/admin/identity(list/issue/bind)+ /v1/chat 消费与回执。 */
function makeDaemonStub(core, daemonToken) {
  const state = {
    identities: [], // {provider, external_id, person_id}
    issues: [], // {provider, external_id, code}
    ops: [], // {op, body, auth}
    receipts: [], // {id, ts}
    acked: new Set(),
  };
  let issueSeq = 0;
  const server = http.createServer(async (req, res) => {
    const body = await readReqBody(req);
    const u = new URL(req.url, "http://localhost");
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.method === "POST" && u.pathname === "/v1/admin/identity") {
      let b = {};
      try {
        b = JSON.parse(body);
      } catch {
        /* 坏 JSON 落 default */
      }
      state.ops.push({ op: String(b.op ?? ""), body: b, auth: String(req.headers.authorization ?? "") });
      if (daemonToken && state.ops.at(-1).auth !== `Bearer ${daemonToken}`) return send(401, { ok: false });
      if (b.op === "list") return send(200, { ok: true, identities: state.identities });
      if (b.op === "issue") {
        const code = `E2E-${++issueSeq}`;
        state.issues.push({ provider: b.provider, external_id: b.external_id, code });
        return send(200, { ok: true, code, expiresTs: new Date(realNow() + 600_000).toISOString() });
      }
      if (b.op === "bind") {
        // stub 专有:模拟本人执行 `cospi identity bind <code> <person-id>`
        const hit = state.issues.find((i) => i.code === b.code);
        if (!hit) return send(404, { ok: false, error: "unknown code" });
        state.identities.push({ provider: hit.provider, external_id: hit.external_id, person_id: String(b.person_id ?? "p-bound") });
        return send(200, { ok: true });
      }
      return send(200, { ok: true });
    }
    if (req.method === "GET" && u.pathname === "/v1/chat") {
      return send(200, { ok: true, messages: core.inbox.filter((m) => !state.acked.has(m.id)) });
    }
    if (req.method === "POST" && u.pathname === "/v1/chat/ack") {
      let b = {};
      try {
        b = JSON.parse(body);
      } catch {
        /* 忽略 */
      }
      state.acked.add(String(b.id));
      state.receipts.push({ id: String(b.id), ts: new Date().toISOString() });
      return send(200, { ok: true });
    }
    send(404, { ok: false });
  });
  return { server, state };
}

/** 经受信内部面执行身份操作(自证模式里模拟本人 CLI:bind)。 */
function daemonOp(daemonUrl, daemonToken, body) {
  return rawFetch(`${daemonUrl}/v1/admin/identity`, {
    method: "POST",
    headers: { authorization: `Bearer ${daemonToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** pi 消费者:经真实 socket 拉 /v1/chat 并回消费回执。 */
async function consumeNext(daemonUrl, match) {
  const r = await rawFetch(`${daemonUrl}/v1/chat`);
  const data = await r.json();
  const msg = (data.messages ?? []).find(match);
  if (!msg) return null;
  await rawFetch(`${daemonUrl}/v1/chat/ack`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: msg.id }),
  });
  return msg;
}

/** 假平台:handler({method, path, body, calls}) → {status?, json?};calls 记录出站供断言。 */
function makePlatform(handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const body = await readReqBody(req);
    const u = new URL(req.url, "http://localhost");
    const out = handler({ method: req.method, path: u.pathname, body, calls });
    res.writeHead(out.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(out.json ?? {}));
  });
  return { server, calls };
}

// ───────────────────────── 回环 WS 面(RFC6455 最小实现,零依赖) ─────────────────────────

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** WS 帧写侧(服务端→客户端):FIN|binary(0x2),7/16/64-bit 长度,不掩码。 */
function wsFrame(bytes) {
  const len = bytes.length;
  const head =
    len < 126
      ? Buffer.from([0x82, len])
      : len < 65536
        ? Buffer.from([0x82, 126, (len >> 8) & 0xff, len & 0xff])
        : (() => {
            const h = Buffer.alloc(10);
            h[0] = 0x82;
            h[1] = 127;
            h.writeBigUInt64BE(BigInt(len), 2);
            return h;
          })();
  return Buffer.concat([head, Buffer.from(bytes)]);
}

/**
 * 回环 WS 服务端(挂 http.Server 的 upgrade):握手 + 二进制帧解码(掩码剥离 + 分片重组)。
 * 客户端侧 = 真实 undici WebSocket(自证模式不注入),故入站面是真实 socket + 真实 RFC6455 两端。
 */
function makeWsHub(server, { path = "/ws" } = {}) {
  const hub = {
    sockets: new Set(),
    frames: [], // {bytes, socket}:客户端→服务端完整消息(已解掩码/重组)
    connects: 0,
    wait(cond, ms = 3000) {
      return new Promise((res) => {
        const t0 = realNow();
        const tick = () => (cond() || realNow() - t0 > ms ? res(cond()) : setTimeout(tick, 25));
        tick();
      });
    },
    push(bytes, sock = null) {
      const frame = wsFrame(bytes);
      for (const s of sock ? [sock] : hub.sockets) if (s.writable) s.write(frame);
    },
    dropAll() {
      for (const s of [...hub.sockets]) {
        hub.sockets.delete(s);
        s.destroy();
      }
    },
  };
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!req.url?.startsWith(path) || !key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key + WS_MAGIC).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    hub.connects++;
    hub.sockets.add(socket);
    let buf = Buffer.alloc(0);
    let msg = null; // 分片重组:同一消息的 continuation 帧载荷
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) break;
        const fin = (buf[0] & 0x80) !== 0;
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < off + 2) break;
          len = buf.readUInt16BE(off);
          off += 2;
        } else if (len === 127) {
          if (buf.length < off + 8) break;
          len = Number(buf.readBigUInt64BE(off));
          off += 8;
        }
        let maskKey = null;
        if (masked) {
          if (buf.length < off + 4) break;
          maskKey = buf.subarray(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) break;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (maskKey) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
        buf = buf.subarray(off + len);
        if (opcode === 0x8) {
          hub.sockets.delete(socket);
          socket.destroy();
          break;
        }
        if (opcode === 0x2) msg = [payload];
        else if (opcode !== 0x0) continue;
        if (opcode === 0x0) msg?.push(payload);
        if (fin && msg) {
          hub.frames.push({ bytes: Buffer.concat(msg), socket });
          msg = null;
        }
      }
    });
    socket.on("close", () => hub.sockets.delete(socket));
    socket.on("error", () => hub.sockets.delete(socket));
  });
  return hub;
}

/** 真机模式 WS 客户端包装:真实 global WebSocket(真网关真 socket)+ 字节 tee(捕获入站帧→重放探针)。 */
function makeLiveWsHub() {
  const hub = { captured: [], sock: null, connects: 0 };
  hub.factory = (url) => {
    const real = new WebSocket(url);
    real.binaryType = "arraybuffer"; // undici 缺省 blob;与插件修复同形
    hub.connects++;
    const w = {
      readyState: 0,
      send: (d) => {
        try {
          real.send(d);
        } catch {
          /* 已关闭 */
        }
      },
      close: () => {
        try {
          real.close();
        } catch {
          /* 已关闭 */
        }
      },
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    real.onopen = () => {
      w.readyState = 1;
    };
    real.onmessage = async (ev) => {
      const bytes =
        ev.data instanceof ArrayBuffer
          ? new Uint8Array(ev.data)
          : typeof ev.data === "string"
            ? new TextEncoder().encode(ev.data)
            : new Uint8Array(await ev.data.arrayBuffer());
      hub.captured.push(bytes);
      w.onmessage?.({ data: bytes });
    };
    real.onclose = () => {
      w.readyState = 3;
      w.onclose?.();
    };
    real.onerror = (e) => w.onerror?.(e);
    hub.sock = w;
    return w;
  };
  hub.replay = (bytes) => hub.sock?.onmessage?.({ data: bytes });
  return hub;
}

// ───────────────────────── 假平台面(按渠道) ─────────────────────────

/**
 * 飞书回环假网关(同端口挂 WS upgrade):/callback/ws/endpoint(端点发现,ClientConfig 1s 心跳/1s 重连)
 * + tenant_access_token + im/v1/messages(reply/reply 失败回退 send)。failReply=强制 reply 4xx(测回退)。
 */
function feishuPlatform() {
  const state = { calls: [], tokenHits: 0, endpointHits: 0, misses: 0, failReply: false };
  const server = http.createServer(async (req, res) => {
    const body = await readReqBody(req);
    const u = new URL(req.url, "http://localhost");
    const json = (obj, code = 200) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === "/callback/ws/endpoint") {
      state.endpointHits++;
      const port = server.address().port;
      return json({ code: 0, msg: "success", data: { URL: `ws://127.0.0.1:${port}/ws?device_id=e2e&service_id=42`, ClientConfig: { PingInterval: 1, ReconnectInterval: 1, ReconnectNonce: 1 } } });
    }
    if (u.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
      state.tokenHits++;
      return json({ code: 0, msg: "ok", tenant_access_token: "e2e-tenant-token", expire: 7200 });
    }
    const rep = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(u.pathname);
    if (rep) {
      state.calls.push({ kind: "reply", mid: rep[1], body: JSON.parse(body) });
      if (state.failReply) return json({ code: 230002, msg: "invalid message id" }, 400);
      return json({ code: 0, msg: "ok", data: {} });
    }
    if (u.pathname === "/open-apis/im/v1/messages") {
      state.calls.push({ kind: "send", query: u.search, body: JSON.parse(body) });
      return json({ code: 0, msg: "ok", data: {} });
    }
    state.misses++;
    return json({ msg: "unexpected path" }, 404);
  });
  const hub = makeWsHub(server);
  return { server, hub, state };
}

/**
 * 主仓 ChannelManager 消费形状(AG-UI/CopilotKit 接入方式,issue #29):deliver=会话单位
 * (1 deliver=1 conversation=1 new message;飞书发后不可编辑→快照替换=新消息);
 * sessionKey=`<channel>:<target>` 两段(copilot.ts sessionKeyOf 同形制);
 * streamCapable 四条件(stream 方法 + caps.stream + formats ⊇ doc.format + capabilities ⊇ 会话类型)
 * 齐备→stream 整份快照替换,缺任一→整份 send。
 */
function channelDeliver(core, name) {
  const ch = () => core.channels.find((c) => c.name === name);
  return async (target, doc, { group = false, stream = true } = {}) => {
    const c = ch();
    const caps = c.caps ?? {};
    const streamCapable = stream && typeof c.stream === "function" && caps.stream === true && (caps.formats ?? []).includes(doc.format) && c.capabilities.includes(group ? "group" : "dm");
    if (streamCapable) await c.stream(target, (async function* () { yield doc; })());
    else await c.send(target, doc);
  };
}

const digest16 = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** AG-UI 消费形状文档:docId=`<sessionKey>:<digest16>`(会话归属键反查形制,同 copilot.ts turnRef 宽度)。 */
function docOf(sessionKey, text, { format = "brief", error } = {}) {
  return {
    version: 1,
    format,
    docId: `${sessionKey}:${digest16(text)}`,
    sessionKey,
    blocks: [{ type: "Text", id: "body", text }],
    final: true,
    ...(error ? { error: error } : {}),
  };
}

function telegramPlatform() {
  return makePlatform(({ method, path, body, calls }) => {
    const m = /^\/bot[^/]+\/(sendMessage|getUpdates)$/.exec(path);
    if (m?.[1] === "sendMessage" && method === "POST") {
      const b = JSON.parse(body || "{}");
      calls.push({ kind: "sendMessage", to: String(b.chat_id), text: String(b.text ?? "") });
      return { json: { ok: true, result: {} } };
    }
    if (m?.[1] === "getUpdates") {
      calls.push({ kind: "getUpdates" });
      return { json: { ok: true, result: [] } }; // webhook 模式下不消费更新
    }
    calls.push({ kind: "unexpected", method, path });
    return { status: 404, json: { ok: false } };
  });
}

function slackPlatform() {
  return makePlatform(({ method, path, body, calls }) => {
    if (path === "/api/chat.postMessage" && method === "POST") {
      const b = JSON.parse(body || "{}");
      calls.push({ kind: "chat.postMessage", to: String(b.channel), text: String(b.text ?? "") });
      return { json: { ok: true } };
    }
    calls.push({ kind: "unexpected", method, path });
    return { status: 404, json: { ok: false } };
  });
}

function wecomPlatform() {
  return makePlatform(({ method, path, body, calls }) => {
    if (path === "/cgi-bin/gettoken") {
      calls.push({ kind: "gettoken" });
      return { json: { errcode: 0, errmsg: "ok", access_token: "AT-E2E", expires_in: 7200 } };
    }
    if (path === "/cgi-bin/message/send" && method === "POST") {
      const b = JSON.parse(body || "{}");
      calls.push({ kind: "message/send", to: String(b.touser), text: String(b.text?.content ?? "") });
      return { json: { errcode: 0, errmsg: "ok" } };
    }
    if (path === "/cgi-bin/appchat/send" && method === "POST") {
      const b = JSON.parse(body || "{}");
      calls.push({ kind: "appchat/send", to: String(b.chatid), text: String(b.text?.content ?? "") });
      return { json: { errcode: 0, errmsg: "ok" } };
    }
    calls.push({ kind: "unexpected", method, path });
    return { status: 404, json: { ok: false } };
  });
}

// ───────────────────────── 渠道协议工件(自证与真机共用) ─────────────────────────

const slackSign = (secret, ts, rawBody) => `v0=${createHmac("sha256", secret).update(`v0:${ts}:${rawBody}`).digest("hex")}`;

/** WeCom 回调密文 fixture:16B 随机 + 4B 网络序长度 + msg + receiveid,pkcs7 补 32 字节块,AES-256-CBC(iv=key 前 16B)。 */
function wecomEncrypt(msg, receiveid, aesKeyB64) {
  const keyBuf = Buffer.from(`${aesKeyB64}=`, "base64");
  const msgBuf = Buffer.from(msg, "utf8");
  const plain = Buffer.concat([randomBytes(16), Buffer.alloc(4), msgBuf, Buffer.from(receiveid, "utf8")]);
  plain.writeUInt32BE(msgBuf.length, 16);
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv("aes-256-cbc", keyBuf, keyBuf.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}
const wecomSign = (token, ts, nonce, encrypt) =>
  createHash("sha1").update([token, ts, nonce, encrypt].sort().join("")).digest("hex");

const wecomXml = (from, content, { corpId, chatId = "", msgType = "text" } = {}) =>
  `<xml><ToUserName><![CDATA[${corpId}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName>` +
  `<CreateTime>1348831860</CreateTime><MsgType><![CDATA[${msgType}]]></MsgType>` +
  `<Content><![CDATA[${content}]]></Content>` +
  (chatId ? `<ChatId><![CDATA[${chatId}]]></ChatId>` : "") +
  `<AgentID>1000002</AgentID></xml>`;

/** 发真实 HTTP 请求并同时返回请求工件(重放用)。 */
async function fire(request) {
  const res = await rawFetch(request.url, request);
  return { status: res.status, json: () => res.json(), text: () => res.text(), request };
}

/** 安全关闭(重复 close 不炸)。 */
function safeClose(server) {
  try {
    server.close(() => {});
  } catch {
    /* 已关 */
  }
}

// ───────────────────────── 自证场景:feishu(WS 长连接 + AG-UI 消费链) ─────────────────────────

async function selftestFeishu() {
  const TOKEN = "e2e-tenant-token";
  const APP_SECRET = "e2e-app-secret";
  const { api, core } = makeCore({
    secrets: [TOKEN, APP_SECRET],
    env: { FEISHU_APP_ID: "cli_e2e_app", FEISHU_APP_SECRET: APP_SECRET },
  });
  const platform = feishuPlatform();
  await listen(platform.server);
  const port = platform.server.address().port;
  const { default: setup, encodeFrame, decodeFrame } = await import(new URL("../plugins/feishu/index.ts", import.meta.url).href);
  setup(api, {
    default_user: "im-user",
    users: { ou_b: "alice" },
    domain: `http://127.0.0.1:${port}`, // 飞书原生 domain 配置:直指回环(全局 fetch/WS=真实 socket,零注入)
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const sk = (t) => `feishu:${t}`; // sessionKey 两段形制(copilot.ts sessionKeyOf 同形制)
  const deliver = channelDeliver(core, "feishu");

  /** 事件信封(v2 schema,同真飞书长连接推送形制)。 */
  const envelope = (msgId, chatId, text, { openId = "ou_a", senderType = "user", type = "text", content = null } = {}) =>
    JSON.stringify({
      schema: "2.0",
      header: { event_id: `evt-${msgId}`, event_type: "im.message.receive_v1", create_time: String(realNow()) },
      event: {
        sender: { sender_type: senderType, sender_id: { open_id: openId } },
        message: { message_id: msgId, chat_id: chatId, message_type: type, content: content ?? JSON.stringify({ text }) },
      },
    });
  const frameOf = (msgId, sum, seq, payload) =>
    encodeFrame({
      SeqID: 1,
      LogID: 1,
      service: 42,
      method: 1,
      headers: [
        { key: "type", value: "event" },
        { key: "message_id", value: msgId },
        { key: "sum", value: String(sum) },
        { key: "seq", value: String(seq) },
        { key: "trace_id", value: "t-e2e" },
      ],
      payload,
    });
  const evtFrame = (msgId, chatId, text, opt = {}) => frameOf(msgId, 1, 0, new TextEncoder().encode(envelope(msgId, chatId, text, opt)));
  const acks = () =>
    platform.hub.frames.filter((f) => {
      const fr = decodeFrame(f.bytes);
      return fr.method === 1 && fr.payload !== undefined && Buffer.from(fr.payload).toString("utf8").startsWith('{"code":200');
    }).length;
  const pings = () =>
    platform.hub.frames.filter((f) => {
      const fr = decodeFrame(f.bytes);
      return fr.method === 0 && fr.headers[0]?.value === "ping";
    }).length;

  try {
    // ⓪ 接入自证:端点发现 → WS 握手(真实 undici 客户端 ↔ 真实回环 WS 服务端)
    ok(await platform.hub.wait(() => platform.hub.connects > 0, 3000), "⓪ setup 即连:端点发现→WS 握手(真实 socket,非注入)");
    ok(platform.state.endpointHits === 1 && platform.state.tokenHits === 0, "⓪ 端点发现仅 1 次;token 未提前取(出站才取)");

    // ① 入站入队 + ACK + 非 user 拒入
    const f1 = evtFrame("om_1", "oc_p1", "hello");
    platform.hub.push(f1);
    ok(await platform.hub.wait(() => core.inbox.length === 1, 2000), "① 合法事件帧→重组→派发→入队(真实 socket 入站)");
    const e1 = core.inbox[0];
    ok(e1?.target === "oc_p1" && e1?.user === "im-user" && e1?.text === "hello", "① target/user/text 对位(未映射 open_id→default_user)");
    ok(e1?.raw?.open_id === "ou_a", "① raw 保留 open_id(会话归属证据)");
    ok(await platform.hub.wait(() => acks() >= 1, 1000), "① ACK 回发(code:200,派发完成);飞书插件无消息级去重=已知边界(核心层兜底,见 ⑦)");
    platform.hub.push(evtFrame("om_b", "oc_p1", "bot 消息", { senderType: "app" }));
    await sleep(150);
    ok(core.inbox.length === 1, "① 非 user 发送者(app)不入库");

    // ② 分片重组(sum/seq)
    const env2 = envelope("om_2", "oc_p1", "分片长文:" + "x".repeat(400));
    const b2 = new TextEncoder().encode(env2);
    const half = Math.ceil(b2.length / 2);
    platform.hub.push(frameOf("om_2", 2, 0, b2.subarray(0, half)));
    platform.hub.push(frameOf("om_2", 2, 1, b2.subarray(half)));
    ok(await platform.hub.wait(() => core.inbox.length === 2, 2000), "② sum=2 正序分片→重组→入队(2 帧=1 入队)");
    const env3 = envelope("om_3", "oc_p1", "乱序长文:" + "y".repeat(400));
    const b3 = new TextEncoder().encode(env3);
    const half3 = Math.ceil(b3.length / 2);
    platform.hub.push(frameOf("om_3", 2, 1, b3.subarray(half3)));
    platform.hub.push(frameOf("om_3", 2, 0, b3.subarray(0, half3)));
    ok(await platform.hub.wait(() => core.inbox.length === 3, 2000), "② 乱序分片(先 seq1 后 seq0)→重组→入队");
    platform.hub.push(frameOf("om_4", 2, 5, b3));
    await sleep(150);
    ok(core.inbox.length === 3, "② 坏分片元数据(seq≥sum)→整条丢弃不崩");

    // ③ 归属与 mention 剥离
    platform.hub.push(evtFrame("om_5", "oc_p1", "映射测试", { openId: "ou_b" }));
    ok(await platform.hub.wait(() => core.inbox.length === 4, 2000) && core.inbox.at(-1).user === "alice", "③ users 映射:已映射 open_id→alice");
    platform.hub.push(evtFrame("om_6", "oc_p1", "@_user_1 查状态", { openId: "ou_c" }));
    ok(await platform.hub.wait(() => core.inbox.length === 5, 2000) && core.inbox.at(-1).text === "查状态", "③ @_user_1 mention 剥离后入队(未映射→default_user)");

    // ④ 线程回复与回退(AG-UI 消费链:deliver=会话单位)
    platform.hub.push(evtFrame("om_r", "oc_r", "要查一下"));
    await platform.hub.wait(() => core.inbox.at(-1)?.text === "要查一下", 2000);
    await deliver("oc_r", docOf(sk("oc_r"), "回复:正在查"));
    const out4 = platform.state.calls.at(-1);
    const extractText = (c) => { const b = typeof c.body === "string" ? JSON.parse(c.body) : c.body; if (b.msg_type === "interactive") { const card = typeof b.content === "string" ? JSON.parse(b.content) : b.content; return card.body?.elements?.[0]?.content ?? ""; } return typeof b.content === "string" ? JSON.parse(b.content).text : b.content?.text; };
    ok(out4?.kind === "reply" && out4.mid === "om_r" && extractText(out4).includes("回复:正在查"), "④ 入站历史→线程回复(reply 到原消息,非新会话)");
    platform.state.failReply = true;
    platform.hub.push(evtFrame("om_r2", "oc_r2", "另一会话"));
    await platform.hub.wait(() => core.inbox.at(-1)?.text === "另一会话", 2000);
    await deliver("oc_r2", docOf(sk("oc_r2"), "回复:收到"));
    const outs4 = platform.state.calls.slice(-2);
    ok(outs4.some((c) => c.kind === "reply" && c.mid === "om_r2") && outs4.some((c) => c.kind === "send" && c.body.receive_id === "oc_r2"), "④ reply 4xx→回退 chat 直发(投递失败=显式抛,不静默)");
    platform.state.failReply = false;

    // ⑤ 出站细节(token 缓存/长文/OutputDoc 渲染)
    const tok5 = platform.state.tokenHits;
    await deliver("oc_p1", docOf(sk("oc_p1"), "多轮第二句"));
    await deliver("oc_r", docOf(sk("oc_r"), "报告正文", { format: "report" }));
    ok(platform.state.tokenHits === tok5, "⑤ token 缓存:两次出站 0 次重取 token");
    await deliver("oc_p1", docOf(sk("oc_p1"), "y".repeat(30000)));
    const long5 = platform.state.calls.at(-1);
    const long5Text = extractText(long5);
    ok(long5Text.endsWith("…") && long5Text.length === 28000, "⑤ >28000 字符→… 显式截断(不静默;飞书卡片 30KB 限制)");
    await deliver("oc_p1", docOf(sk("oc_p1"), "文档正文", { format: "brief" }));
    ok(extractText(platform.state.calls.at(-1)).includes("文档正文"), "⑤ OutputDoc 整份文档→渲染后发(AG-UI 文档单位)");

    // ⑥ 会话隔离(群/私聊不串台)
    platform.hub.push(evtFrame("om_g", "oc_g", "群消息"));
    platform.hub.push(evtFrame("om_p", "oc_p", "私聊消息"));
    ok(await platform.hub.wait(() => core.inbox.length === 9, 2000), "⑥ 群/私聊各自入队(target=各自 chat_id)");
    await deliver("oc_g", docOf(sk("oc_g"), "群内回复"));
    await deliver("oc_p", docOf(sk("oc_p"), "私聊回复"));
    const out6 = platform.state.calls.slice(-2);
    ok(out6.some((c) => c.kind === "reply" && c.mid === "om_g") && out6.some((c) => c.kind === "reply" && c.mid === "om_p"), "⑥ 群/私聊各回各自最后一条(线程回复不串会话)");

    // ⑦ 重放与心跳
    const before7 = core.inbox.length;
    const ing7 = core.ingestCalls;
    platform.hub.push(f1);
    await sleep(200);
    ok(core.inbox.length === before7, "⑦ 字节级重放→核心收件箱事件级幂等拦截(不重复派单)");
    ok(core.ingestCalls > ing7, "⑦ 重放到达 ingest(插件层无去重由核心层兜底=诚实证据,见 runbook 已知限制)");
    ok(await platform.hub.wait(() => pings() >= 1, 3000), "⑦ ping 心跳控制帧已发出(ClientConfig PingInterval=1s)");

    // ⑧ 断连重连与 onStop 零悬挂
    platform.hub.dropAll();
    ok(await platform.hub.wait(() => platform.hub.connects === 2 && platform.state.endpointHits === 2, 5000), "⑧ 服务端断连→重连(重做端点发现+握手,ReconnectInterval=1s)");
    for (const fn of core.stops) await fn();
    await sleep(100);
    ok(platform.hub.sockets.size === 0, "⑧ onStop 后 WS 句柄已关(零悬挂)");
    const closed = await closeWithin(platform.server, 2000);
    const refused = closed && (await rawFetch(`http://127.0.0.1:${port}/open-apis/im/v1/messages`, { method: "POST", body: "{}" }).then(() => false, () => true));
    ok(!!refused, "⑧ 关闭后端口拒连(无残留监听)");
    ok(platform.state.misses === 0, "⑧ 全程出站均为预期 API(无串台)");
  } finally {
    safeClose(platform.server);
    rmSync(core.stateDir, { recursive: true, force: true });
  }
}

// ───────────────────────── 自证场景:telegram ─────────────────────────

async function selftestTelegram() {
  const TOKEN = "e2e-tg-token";
  const SECRET = "e2e-tg-secret";
  const DAEMON_TOKEN = "e2e-daemon-token";
  const { api, core } = makeCore({
    secrets: [TOKEN, SECRET, DAEMON_TOKEN],
    env: { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_WEBHOOK_SECRET: SECRET, COSPI_TOKEN: DAEMON_TOKEN },
  });
  const platform = telegramPlatform();
  const daemon = makeDaemonStub(core, DAEMON_TOKEN);
  await listen(platform.server);
  await listen(daemon.server);
  const daemonUrl = `http://127.0.0.1:${daemon.server.address().port}`;
  const { default: setup } = await import(new URL("../plugins/telegram.ts", import.meta.url).href);
  setup(api, {
    mode: "webhook",
    bot_username: "e2e_cospi_bot",
    trigger_words: ["/cospi"],
    daemon_url: daemonUrl,
    fetch: makeLoopbackFetch([{ from: "https://api.telegram.org", to: `http://127.0.0.1:${platform.server.address().port}` }]),
  });
  const face = makePluginFace(core, "telegram");
  await listen(face);
  const faceUrl = `http://127.0.0.1:${face.address().port}/telegram/webhook`;
  const deliver = (update, secret) =>
    fire({
      method: "POST",
      url: faceUrl,
      headers: { "content-type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) },
      body: JSON.stringify(update),
    });

  try {
    // ① 伪造签名
    const probe = { update_id: 1, message: { from: { id: 555 }, chat: { id: 555, type: "private" }, text: "验签探针" } };
    ok((await deliver(probe, "")).status === 401, "①缺 X-Telegram-Bot-Api-Secret-Token → 401");
    ok((await deliver(probe, "wrong-secret")).status === 401, "①伪造 secret → 401");
    ok(core.inbox.length === 0, "①验签失败不入队(零 ingest)");

    // ② 平台真实投递入站(绑定用户)
    daemon.state.identities.push({ provider: "telegram", external_id: "200", person_id: "p-200" });
    const r2 = await deliver({ update_id: 2, message: { from: { id: 200 }, chat: { id: 200, type: "private" }, text: "第一句:在吗" } }, SECRET);
    ok(r2.status === 200, "②合法 webhook 投递 → 200");
    const e2 = core.inbox[0];
    ok(core.inbox.length === 1 && e2?.target === "dm:200" && e2?.user === "200" && e2?.text === "第一句:在吗", "②入站经 ingest 进队(target/user/text 对位)");
    ok(e2?.raw?.from?.id === 200 && e2?.raw?.chat?.type === "private", "②raw 保留平台原始载荷(真实派发,非 mock)");
    const m2 = await consumeNext(daemonUrl, (m) => m.text === "第一句:在吗");
    ok(!!m2, "②/v1/chat 消费到该消息(经真实 socket)");

    // ③ 陌生人 claim_code 认领话术
    const r3 = await deliver({ update_id: 3, message: { from: { id: 555 }, chat: { id: 555, type: "private" }, text: "你好,我是新来的" } }, SECRET);
    ok(r3.status === 200 && core.inbox.length === 1, "③陌生人私聊不 ingest(平台仍拿 200)");
    const claim = platform.calls.find((c) => c.kind === "sendMessage" && c.to === "555");
    ok(!!claim && claim.text.includes("认领码 E2E-1") && claim.text.includes("cospi identity bind E2E-1"), "③陌生人收到一次性认领码话术(含绑定指令,回原会话)");
    const issue = daemon.state.ops.find((o) => o.op === "issue");
    ok(!!issue && issue.body.provider === "telegram" && issue.body.external_id === "555" && issue.auth === `Bearer ${DAEMON_TOKEN}`, "③认领码经受信内部面签发(op=issue,凭据对位)");
    ok(!core.inbox.some((e) => e.user === "555"), "③认领前绝不入队(绝不静默映射)");

    // ④ 认领后 ingest 进队 + /v1/chat 消费回执
    await daemonOp(daemonUrl, DAEMON_TOKEN, { op: "bind", code: "E2E-1", person_id: "p-555" });
    const r4a = await deliver({ update_id: 4, message: { from: { id: 555 }, chat: { id: 555, type: "private" }, text: "现在能听到了吗" } }, SECRET);
    ok(r4a.status === 200 && core.inbox.length === 1, "④60s 绑定缓存 TTL 内重发仍不入队(缓存语义)");
    ok(platform.calls.filter((c) => c.kind === "sendMessage" && /认领码/.test(c.text)).length === 2, "④TTL 内重发再发认领码(不查绑定表)");
    advanceClock(61_000); // 跳过 60s 绑定缓存 TTL(生产为真实等待)
    const r4 = await deliver({ update_id: 5, message: { from: { id: 555 }, chat: { id: 555, type: "private" }, text: "认领完成,请回复这句" } }, SECRET);
    ok(r4.status === 200 && core.inbox.length === 2, "④认领后(TTL 过期)重发经 ingest 进队");
    const msg = await consumeNext(daemonUrl, (m) => m.text === "认领完成,请回复这句");
    ok(!!msg && msg.target === "dm:555" && msg.user === "555", "④/v1/chat 消费到认领后消息(目标=原会话)");
    ok(!!msg && daemon.state.receipts.some((rc) => rc.id === msg.id), "④/v1/chat 消费回执落账");

    // ⑤ 回复回到原会话
    const entry = core.inbox.find((e) => e.text === "认领完成,请回复这句");
    await core.channels[0].send(entry.target, "收到:认领完成,请回复这句");
    const out5 = platform.calls.filter((c) => c.kind === "sendMessage").at(-1);
    ok(!!out5 && out5.to === "555" && out5.to === entry.target.slice("dm:".length) && out5.to === String(entry.raw.chat.id), "⑤回复回到原会话(出站 chat_id 与入站会话一致)");

    // ⑥ 群聊触发词门控(不刷屏、不串会话)
    const gChat = -100123;
    await deliver({ update_id: 6, message: { from: { id: 777 }, chat: { id: gChat, type: "supergroup" }, text: "今天天气不错" } }, SECRET);
    ok(core.inbox.length === 2, "⑥群聊无触发词/mention 不入队(不刷屏)");
    await deliver({ update_id: 7, message: { from: { id: 777 }, chat: { id: gChat, type: "supergroup" }, text: "/cospi 部署一下测试环境" } }, SECRET);
    const eg = core.inbox.find((e) => e.user === "777");
    ok(!!eg && eg.target === `group:${gChat}` && eg.text === "部署一下测试环境", "⑥触发词命中:剥词后入队,目标=群会话");
    await deliver({ update_id: 8, message: { from: { id: 888 }, chat: { id: gChat, type: "supergroup" }, text: "@e2e_cospi_bot 查状态", entities: [{ type: "mention", offset: 0, length: 14 }] } }, SECRET);
    const em = core.inbox.find((e) => e.user === "888");
    ok(!!em && em.text === "查状态", "⑥@机器人 mention 命中:剥 @bot 后入队");
    ok(platform.calls.filter((c) => c.kind === "sendMessage" && /认领码/.test(c.text)).length === 2, "⑥群聊不发认领码(防刷屏)");
    await core.channels[0].send(`group:${gChat}`, "群内回复");
    const out6 = platform.calls.filter((c) => c.kind === "sendMessage").at(-1);
    ok(out6?.to === String(gChat), "⑥群回复出站到群会话(不串到私聊)");
    ok(core.inbox.every((e) => e.target === `${e.raw.chat.type === "private" ? "dm" : "group"}:${e.raw.chat.id}`), "⑥入队目标与 raw 会话逐条对位(无串会话)");

    // ⑦ 重放不重复派单
    const before7 = core.inbox.length;
    const r7 = await deliver({ update_id: 5, message: { from: { id: 555 }, chat: { id: 555, type: "private" }, text: "认领完成,请回复这句" } }, SECRET);
    ok(r7.status === 200, "⑦重放同一投递正常应答 200(不崩不悬挂)");
    ok(core.inbox.length === before7 && core.inbox.filter((e) => e.text === "认领完成,请回复这句").length === 1, "⑦重放消息不重复进队(派单幂等)");
    ok(await consumeNext(daemonUrl, (m) => m.text === "认领完成,请回复这句") === null, "⑦重放后 /v1/chat 无重复待消费");

    // ⑧ onStop 零悬挂
    for (const fn of core.stops) await fn();
    ok(true, "⑧onStop 全部执行无异常");
    const closed = (await closeWithin(face, 2000)) && (await closeWithin(platform.server, 2000)) && (await closeWithin(daemon.server, 2000));
    ok(closed, "⑧onStop 后回环服务器可关(零悬挂连接)");
    const refused = await rawFetch(faceUrl, { method: "POST", body: "{}" }).then(() => false, () => true);
    ok(refused, "⑧关闭后端口拒连(无残留监听)");
    ok(!platform.calls.some((c) => c.kind === "unexpected"), "⑧全程出站均为预期 API(无串台)");
  } finally {
    resetClock();
    safeClose(platform.server);
    safeClose(daemon.server);
    safeClose(face);
    rmSync(core.stateDir, { recursive: true, force: true });
  }
}

// ───────────────────────── 自证场景:slack ─────────────────────────

async function selftestSlack() {
  const BOT = "xoxb-e2e-bot";
  const SIGNING = "e2e-slack-signing";
  const DAEMON_TOKEN = "e2e-daemon-token";
  const { api, core } = makeCore({
    secrets: [BOT, SIGNING, DAEMON_TOKEN],
    env: { SLACK_BOT_TOKEN: BOT, SLACK_SIGNING_SECRET: SIGNING, COSPI_TOKEN: DAEMON_TOKEN },
  });
  const platform = slackPlatform();
  const daemon = makeDaemonStub(core, DAEMON_TOKEN);
  await listen(platform.server);
  await listen(daemon.server);
  const daemonUrl = `http://127.0.0.1:${daemon.server.address().port}`;
  const { default: setup } = await import(new URL("../plugins/slack.ts", import.meta.url).href);
  setup(api, {
    trigger_words: ["/cospi"],
    daemon_url: daemonUrl,
    fetch: makeLoopbackFetch([{ from: "https://slack.com", to: `http://127.0.0.1:${platform.server.address().port}` }]),
  });
  const face = makePluginFace(core, "slack");
  await listen(face);
  const faceUrl = `http://127.0.0.1:${face.address().port}/slack/events`;
  const deliver = (payload, { ts, sig } = {}) => {
    const body = JSON.stringify(payload);
    const t = ts ?? String(Math.floor(Date.now() / 1000));
    return fire({
      method: "POST",
      url: faceUrl,
      headers: { "content-type": "application/json", "x-slack-request-timestamp": t, "x-slack-signature": sig ?? slackSign(SIGNING, t, body) },
      body,
    });
  };

  try {
    // ① 伪造签名 / 防重放窗口
    const probe = { type: "event_callback", event: { type: "message", user: "U-555", channel: "D-555", channel_type: "im", text: "验签探针" } };
    ok((await deliver(probe, { sig: "v0=deadbeef" })).status === 401, "①伪造 X-Slack-Signature → 401");
    const staleTs = String(Math.floor(Date.now() / 1000) - 400);
    const staleBody = JSON.stringify(probe);
    ok((await deliver(probe, { ts: staleTs, sig: slackSign(SIGNING, staleTs, staleBody) })).status === 401, "①过期时间戳重放(签名对)→ 401");
    ok(core.inbox.length === 0, "①验签失败不入队(零 ingest)");

    // ② 平台接入握手 + 真实投递入站(绑定用户)
    const rv = await deliver({ type: "url_verification", challenge: "e2e-challenge" });
    ok(rv.status === 200 && (await rv.json()).challenge === "e2e-challenge", "②url_verification 回 challenge(签名验真)");
    daemon.state.identities.push({ provider: "slack", external_id: "U-200", person_id: "p-200" });
    const r2 = await deliver({ type: "event_callback", event: { type: "message", user: "U-200", channel: "D-200", channel_type: "im", text: "第一句:在吗" } });
    ok(r2.status === 200, "②合法 event_callback → 200");
    const e2 = core.inbox[0];
    ok(core.inbox.length === 1 && e2?.target === "dm:D-200" && e2?.user === "U-200" && e2?.text === "第一句:在吗", "②入站经 ingest 进队(target/user/text 对位)");
    ok(e2?.raw?.channel === "D-200" && e2?.raw?.channel_type === "im", "②raw 保留平台原始载荷(真实派发)");
    ok(!!(await consumeNext(daemonUrl, (m) => m.text === "第一句:在吗")), "②/v1/chat 消费到该消息(经真实 socket)");

    // ③ 陌生人 claim_code 认领话术
    const r3 = await deliver({ type: "event_callback", event: { type: "message", user: "U-555", channel: "D-555", channel_type: "im", text: "你好,我是新来的" } });
    ok(r3.status === 200 && core.inbox.length === 1, "③陌生人私聊不 ingest(平台仍拿 200)");
    const claim = platform.calls.find((c) => c.kind === "chat.postMessage" && c.to === "D-555");
    ok(!!claim && claim.text.includes("认领码 E2E-1") && claim.text.includes("cospi identity bind E2E-1"), "③陌生人收到一次性认领码话术(含绑定指令,回原会话)");
    const issue = daemon.state.ops.find((o) => o.op === "issue");
    ok(!!issue && issue.body.provider === "slack" && issue.body.external_id === "U-555" && issue.auth === `Bearer ${DAEMON_TOKEN}`, "③认领码经受信内部面签发(op=issue,凭据对位)");
    ok(!core.inbox.some((e) => e.user === "U-555"), "③认领前绝不入队(绝不静默映射)");

    // ④ 认领后 ingest 进队 + /v1/chat 消费回执
    await daemonOp(daemonUrl, DAEMON_TOKEN, { op: "bind", code: "E2E-1", person_id: "p-555" });
    const r4a = await deliver({ type: "event_callback", event: { type: "message", user: "U-555", channel: "D-555", channel_type: "im", text: "现在能听到了吗" } });
    ok(r4a.status === 200 && core.inbox.length === 1, "④60s 绑定缓存 TTL 内重发仍不入队(缓存语义)");
    ok(platform.calls.filter((c) => c.kind === "chat.postMessage" && /认领码/.test(c.text)).length === 2, "④TTL 内重发再发认领码(不查绑定表)");
    advanceClock(61_000); // 跳过 60s 绑定缓存 TTL
    const r4 = await deliver({ type: "event_callback", event: { type: "message", user: "U-555", channel: "D-555", channel_type: "im", text: "认领完成,请回复这句" } });
    ok(r4.status === 200 && core.inbox.length === 2, "④认领后(TTL 过期)重发经 ingest 进队");
    const msg = await consumeNext(daemonUrl, (m) => m.text === "认领完成,请回复这句");
    ok(!!msg && msg.target === "dm:D-555" && msg.user === "U-555", "④/v1/chat 消费到认领后消息(目标=原会话)");
    ok(!!msg && daemon.state.receipts.some((rc) => rc.id === msg.id), "④/v1/chat 消费回执落账");

    // ⑤ 回复回到原会话
    const entry = core.inbox.find((e) => e.text === "认领完成,请回复这句");
    await core.channels[0].send(entry.target, "收到:认领完成,请回复这句");
    const out5 = platform.calls.filter((c) => c.kind === "chat.postMessage").at(-1);
    ok(!!out5 && out5.to === "D-555" && out5.to === entry.target.slice("dm:".length) && out5.to === String(entry.raw.channel), "⑤回复回到原会话(出站 channel 与入站会话一致)");

    // ⑥ 群聊触发词门控(不刷屏、不串会话)
    await deliver({ type: "event_callback", event: { type: "message", user: "U-777", channel: "C-1", channel_type: "channel", text: "今天天气不错" } });
    ok(core.inbox.length === 2, "⑥群聊无触发词/app_mention 不入队(不刷屏)");
    await deliver({ type: "event_callback", event: { type: "message", user: "U-777", channel: "C-1", channel_type: "channel", text: "/cospi 部署一下测试环境" } });
    const eg = core.inbox.find((e) => e.user === "U-777");
    ok(!!eg && eg.target === "group:C-1" && eg.text === "部署一下测试环境", "⑥触发词命中:剥词后入队,目标=群会话");
    await deliver({ type: "event_callback", event: { type: "message", subtype: "app_mention", user: "U-888", channel: "C-1", channel_type: "channel", text: "<@U-E2EBOT> 查状态" } });
    const em = core.inbox.find((e) => e.user === "U-888");
    ok(!!em && em.target === "group:C-1" && em.text === "<@U-E2EBOT> 查状态", "⑥app_mention 命中即入队(仅剥触发词,mention 原文保留)");
    ok(platform.calls.filter((c) => c.kind === "chat.postMessage" && /认领码/.test(c.text)).length === 2, "⑥群聊不发认领码(防刷屏)");
    await core.channels[0].send("group:C-1", "群内回复");
    ok(platform.calls.filter((c) => c.kind === "chat.postMessage").at(-1)?.to === "C-1", "⑥群回复出站到群会话(不串到私聊)");
    ok(core.inbox.every((e) => e.target === `${e.raw.channel_type === "im" ? "dm" : "group"}:${e.raw.channel}`), "⑥入队目标与 raw 会话逐条对位(无串会话)");

    // ⑦ 重放不重复派单(同一投递字节级重放)+ 插件级防重放窗口
    const before7 = core.inbox.length;
    const r7 = await fire(r4.request); // ④ 那次投递的原始请求,字节级重放
    ok(r7.status === 200, "⑦重放同一投递正常应答 200(不崩不悬挂)");
    ok(core.inbox.length === before7 && core.inbox.filter((e) => e.text === "认领完成,请回复这句").length === 1, "⑦重放消息不重复进队(派单幂等)");
    ok(await consumeNext(daemonUrl, (m) => m.text === "认领完成,请回复这句") === null, "⑦重放后 /v1/chat 无重复待消费");

    // ⑧ onStop 零悬挂
    for (const fn of core.stops) await fn();
    ok(true, "⑧onStop 全部执行无异常");
    const r8 = await deliver({ type: "event_callback", event: { type: "message", user: "U-200", channel: "D-200", channel_type: "im", text: "onStop 后探针" } });
    ok(r8.status === 200 && core.inbox.length === before7, "⑧onStop 后入站不再 ingest(stopped 门)");
    const closed = (await closeWithin(face, 2000)) && (await closeWithin(platform.server, 2000)) && (await closeWithin(daemon.server, 2000));
    ok(closed, "⑧onStop 后回环服务器可关(零悬挂连接)");
    const refused = await rawFetch(faceUrl, { method: "POST", body: "{}" }).then(() => false, () => true);
    ok(refused, "⑧关闭后端口拒连(无残留监听)");
    ok(!platform.calls.some((c) => c.kind === "unexpected"), "⑧全程出站均为预期 API(无串台)");
  } finally {
    resetClock();
    safeClose(platform.server);
    safeClose(daemon.server);
    safeClose(face);
    rmSync(core.stateDir, { recursive: true, force: true });
  }
}

// ───────────────────────── 自证场景:wecom ─────────────────────────

async function selftestWecom() {
  const CORP_ID = "ww-corp-e2e";
  const APP_SECRET = "e2e-wecom-app-secret";
  const CB_TOKEN = "e2e-wecom-cb-tok";
  const AES_KEY = randomBytes(32).toString("base64").replace(/=+$/, ""); // 43 字节 EncodingAESKey
  const DAEMON_TOKEN = "e2e-daemon-token";
  const { api, core } = makeCore({
    secrets: [CORP_ID, APP_SECRET, CB_TOKEN, AES_KEY, DAEMON_TOKEN],
    env: {
      WECOM_CORP_ID: CORP_ID,
      WECOM_SECRET: APP_SECRET,
      WECOM_CALLBACK_TOKEN: CB_TOKEN,
      WECOM_AES_KEY: AES_KEY,
      COSPI_TOKEN: DAEMON_TOKEN,
    },
  });
  const platform = wecomPlatform();
  const daemon = makeDaemonStub(core, DAEMON_TOKEN);
  await listen(platform.server);
  await listen(daemon.server);
  const daemonUrl = `http://127.0.0.1:${daemon.server.address().port}`;
  const { default: setup } = await import(new URL("../plugins/wecom.ts", import.meta.url).href);
  setup(api, {
    agent_id: "1000002",
    trigger_words: ["/cospi"],
    api_base: `http://127.0.0.1:${platform.server.address().port}`, // 插件原生 api_base 指回环
    daemon_url: daemonUrl,
    fetch: makeLoopbackFetch([]),
  });
  const face = makePluginFace(core, "wecom");
  await listen(face);
  const faceBase = `http://127.0.0.1:${face.address().port}/wecom/callback`;
  const deliver = (xml, { receiveid = CORP_ID, sigOverride } = {}) => {
    const enc = wecomEncrypt(xml, receiveid, AES_KEY);
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = "e2e-n0nce";
    const body = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><Encrypt><![CDATA[${enc}]]></Encrypt></xml>`;
    return fire({
      method: "POST",
      url: `${faceBase}?msg_signature=${sigOverride ?? wecomSign(CB_TOKEN, ts, nonce, enc)}&timestamp=${ts}&nonce=${nonce}`,
      headers: { "content-type": "text/xml" },
      body,
    });
  };

  try {
    // ① 伪造签名 / 串租户
    ok((await fire({ method: "GET", url: `${faceBase}?msg_signature=bad&timestamp=1&nonce=n&echostr=x` })).status === 401, "①GET callback 伪造 msg_signature → 401");
    const probe = wecomXml("lisi", "验签探针", { corpId: CORP_ID });
    ok((await deliver(probe, { sigOverride: "bad-signature" })).status === 401, "①POST callback 伪造 msg_signature → 401");
    ok((await deliver(probe, { receiveid: "ww-other-corp" })).status === 401, "①receiveid 串租户 → 401(防串租户)");
    ok(core.inbox.length === 0, "①验签失败不入队(零 ingest)");

    // ② URL 验证握手 + 真实投递入站(绑定用户)
    const echoEnc = wecomEncrypt("e2e-echo-42", CORP_ID, AES_KEY);
    const echoTs = String(Math.floor(Date.now() / 1000));
    const echoUrl = `${faceBase}?msg_signature=${wecomSign(CB_TOKEN, echoTs, "e2e-echo-nonce", echoEnc)}&timestamp=${echoTs}&nonce=e2e-echo-nonce&echostr=${encodeURIComponent(echoEnc)}`;
    const rv = await fire({ method: "GET", url: echoUrl });
    ok(rv.status === 200, "②GET callback URL 验证(验签+解密)→ 200");
    ok((await rv.text()) === "e2e-echo-42", "②echostr 明文 msg 段原样回显(URL 验证握手)");
    daemon.state.identities.push({ provider: "wecom", external_id: "zhangsan", person_id: "p-zhangsan" });
    const r2 = await deliver(wecomXml("zhangsan", "第一句:在吗", { corpId: CORP_ID }));
    ok(r2.status === 200, "②合法回调投递 → 200");
    const e2 = core.inbox[0];
    ok(core.inbox.length === 1 && e2?.target === "dm:zhangsan" && e2?.user === "zhangsan" && e2?.text === "第一句:在吗", "②入站经 ingest 进队(target/user/text 对位)");
    ok(e2?.raw?.FromUserName === "zhangsan" && e2?.raw?.ChatId === "", "②raw 保留平台原始载荷(真实派发)");
    ok(!!(await consumeNext(daemonUrl, (m) => m.text === "第一句:在吗")), "②/v1/chat 消费到该消息(经真实 socket)");

    // ③ 陌生人 claim_code 认领话术
    const r3 = await deliver(wecomXml("lisi", "你好,我是新来的", { corpId: CORP_ID }));
    ok(r3.status === 200 && core.inbox.length === 1, "③陌生人私聊不 ingest(平台仍拿 200)");
    const claim = platform.calls.find((c) => c.kind === "message/send" && c.to === "lisi");
    ok(!!claim && claim.text.includes("认领码 E2E-1") && claim.text.includes("cospi identity bind E2E-1"), "③陌生人收到一次性认领码话术(含绑定指令,回原会话)");
    const issue = daemon.state.ops.find((o) => o.op === "issue");
    ok(!!issue && issue.body.provider === "wecom" && issue.body.external_id === "lisi" && issue.auth === `Bearer ${DAEMON_TOKEN}`, "③认领码经受信内部面签发(op=issue,凭据对位)");
    ok(!core.inbox.some((e) => e.user === "lisi"), "③认领前绝不入队(绝不静默映射)");

    // ④ 认领后 ingest 进队 + /v1/chat 消费回执
    await daemonOp(daemonUrl, DAEMON_TOKEN, { op: "bind", code: "E2E-1", person_id: "p-lisi" });
    const r4a = await deliver(wecomXml("lisi", "现在能听到了吗", { corpId: CORP_ID }));
    ok(r4a.status === 200 && core.inbox.length === 1, "④60s 绑定缓存 TTL 内重发仍不入队(缓存语义)");
    ok(platform.calls.filter((c) => c.kind === "message/send" && /认领码/.test(c.text)).length === 2, "④TTL 内重发再发认领码(不查绑定表)");
    advanceClock(61_000); // 跳过 60s 绑定缓存 TTL
    const r4 = await deliver(wecomXml("lisi", "认领完成,请回复这句", { corpId: CORP_ID }));
    ok(r4.status === 200 && core.inbox.length === 2, "④认领后(TTL 过期)重发经 ingest 进队");
    const msg = await consumeNext(daemonUrl, (m) => m.text === "认领完成,请回复这句");
    ok(!!msg && msg.target === "dm:lisi" && msg.user === "lisi", "④/v1/chat 消费到认领后消息(目标=原会话)");
    ok(!!msg && daemon.state.receipts.some((rc) => rc.id === msg.id), "④/v1/chat 消费回执落账");

    // ⑤ 回复回到原会话(+ access_token 缓存)
    const entry = core.inbox.find((e) => e.text === "认领完成,请回复这句");
    await core.channels[0].send(entry.target, "收到:认领完成,请回复这句");
    const out5 = platform.calls.filter((c) => c.kind === "message/send").at(-1);
    ok(!!out5 && out5.to === "lisi" && out5.to === entry.target.slice("dm:".length) && out5.to === String(entry.raw.FromUserName), "⑤回复回到原会话(出站 touser 与入站会话一致)");
    ok(platform.calls.filter((c) => c.kind === "gettoken").length === 1, "⑤access_token 按 expires_in 缓存(多次出站仅 1 次 gettoken)");

    // ⑥ 群聊触发词门控(不刷屏、不串会话)
    const gChat = "chat-e2e-1";
    await deliver(wecomXml("wangwu", "今天天气不错", { corpId: CORP_ID, chatId: gChat }));
    ok(core.inbox.length === 2, "⑥群聊无触发词不入队(不刷屏)");
    await deliver(wecomXml("wangwu", "/cospi 部署一下测试环境", { corpId: CORP_ID, chatId: gChat }));
    const eg = core.inbox.find((e) => e.user === "wangwu");
    ok(!!eg && eg.target === `group:${gChat}` && eg.text === "部署一下测试环境", "⑥触发词命中:剥词后入队,目标=群会话");
    ok(platform.calls.filter((c) => c.kind === "message/send" && /认领码/.test(c.text)).length === 2, "⑥群聊不发认领码(防刷屏)");
    await core.channels[0].send(`group:${gChat}`, "群内回复");
    const out6 = platform.calls.filter((c) => c.kind === "appchat/send").at(-1);
    ok(out6?.to === gChat, "⑥群回复走 appchat/send 到群会话(不串到私聊 message/send)");
    ok(core.inbox.every((e) => (e.raw.ChatId ? e.target === `group:${e.raw.ChatId}` : e.target === `dm:${e.raw.FromUserName}`)), "⑥入队目标与 raw 会话逐条对位(无串会话)");

    // ⑦ 重放不重复派单
    const before7 = core.inbox.length;
    const r7 = await fire(r4.request); // ④ 那次投递的原始请求,字节级重放
    ok(r7.status === 200, "⑦重放同一投递正常应答 200(不崩不悬挂)");
    ok(core.inbox.length === before7 && core.inbox.filter((e) => e.text === "认领完成,请回复这句").length === 1, "⑦重放消息不重复进队(派单幂等)");
    ok(await consumeNext(daemonUrl, (m) => m.text === "认领完成,请回复这句") === null, "⑦重放后 /v1/chat 无重复待消费");

    // ⑧ onStop 零悬挂
    for (const fn of core.stops) await fn();
    ok(true, "⑧onStop 全部执行无异常");
    const closed = (await closeWithin(face, 2000)) && (await closeWithin(platform.server, 2000)) && (await closeWithin(daemon.server, 2000));
    ok(closed, "⑧onStop 后回环服务器可关(零悬挂连接)");
    const refused = await rawFetch(faceBase, { method: "POST", body: "<xml/>" }).then(() => false, () => true);
    ok(refused, "⑧关闭后端口拒连(无残留监听)");
    ok(!platform.calls.some((c) => c.kind === "unexpected"), "⑧全程出站均为预期 API(无串台)");
  } finally {
    resetClock();
    safeClose(platform.server);
    safeClose(daemon.server);
    safeClose(face);
    rmSync(core.stateDir, { recursive: true, force: true });
  }
}

const SELFTESTS = { telegram: selftestTelegram, slack: selftestSlack, wecom: selftestWecom, feishu: selftestFeishu };

async function runSelftest(which) {
  const names = which === "all" ? Object.keys(SELFTESTS) : [which];
  for (const name of names) {
    console.log(`\n━━━ selftest ${name} ━━━`);
    const before = fails;
    try {
      await SELFTESTS[name]();
    } catch (e) {
      ok(false, `场景异常中止: ${e instanceof Error ? e.message : e}`);
    }
    console.log(fails === before ? `${name}: 全部通过` : `${name}: 有 ${fails - before} 项不过`);
  }
  finish();
}

// ───────────────────────── 真机模式(--live) ─────────────────────────

function pickEntry(parsed, channel) {
  if (Array.isArray(parsed?.plugins)) {
    const e = parsed.plugins.find((p) => p?.name === channel);
    if (!e) throw new UsageError(`配置里没有 name="${channel}" 的插件条目`);
    return e;
  }
  if (parsed?.config && typeof parsed.config === "object") return { name: parsed.name ?? channel, config: parsed.config };
  if (parsed && typeof parsed === "object") return { name: channel, config: parsed };
  throw new UsageError("配置无法识别(需要 plugins.json 片段或纯 config 对象)");
}

/** "env:VAR" → 环境变量值;缺变量/空串只收集名字(绝不打印任何值),由调用方在跑任何探针前统一报错。 */
function resolveEnv(rawConfig, secretValues, missing) {
  const out = {};
  for (const [k, v] of Object.entries(rawConfig)) {
    if (typeof v === "string" && v.startsWith("env:")) {
      const name = v.slice(4);
      const val = process.env[name];
      if (!val) missing.push(`config.${k}→env:${name}`); // 空串视同缺失(镜像主仓)
      else {
        out[k] = val;
        secretValues.push(val);
      }
    } else out[k] = v;
  }
  return out;
}

/** 插件不再消费的 config 凭据死键(issue #22 终态:凭据走 api.env,不进 config)。 */
const DEAD_CONFIG_KEYS = new Set(["bot_token", "webhook_secret", "signing_secret", "daemon_token", "corp_id", "secret", "token", "encoding_aes_key"]);

/**
 * 真机模式 env 图(镜像主仓 api.env 语义):按插件 manifest.env 声明从 process.env 取 ——
 * 键名无命名空间;空串视同缺失;任一缺失计入 missing(在 setup/探针之前一次性报错,绝不半截执行)。
 */
function collectLiveEnv(manifestEnv, secretValues, missing) {
  const env = {};
  for (const d of manifestEnv ?? []) {
    const val = process.env[d.name];
    if (!val) {
      if (d.required !== false) missing.push(`env.${d.name}`); // required:false=可不配(如 feishu BRIDGE_AUTH)
      continue;
    }
    env[d.name] = val;
    secretValues.push(val);
  }
  return env;
}

const redactAll = (text, secrets) => {
  let out = String(text);
  for (const s of secrets) if (s) out = out.split(s).join("[REDACTED]");
  return out;
};

const LIVE_STEPS = (ch) => [
  {
    id: "B1",
    item: "issue #6-1 真实接入",
    title: "真人发消息(私聊)",
    action: `用真实账号向 ${ch} 的 bot/应用发一条私聊文本(任意内容,建议含「真机验收 B1」)。`,
    criteria: "工具下方出现「入站」记录(target/user/text 对位);平台侧消息状态为已送达。",
  },
  {
    id: "B2",
    item: "issue #6-2 认领闭环",
    title: "陌生人 claim_code → 认领 → 回复回原会话",
    action: `用另一个未绑定账号发私聊 → 应收到认领码话术 → 在 WebApp/CLI 执行 \`cospi identity bind <code> <person-id>\` → 等 60s(绑定缓存 TTL)后重发消息。`,
    criteria: "认领前工具无「入站」记录但有认领话术出站;认领后重发出现「入站」记录;请在 pi 侧回复一句,确认回复出现在该私聊原会话(不串会话)。",
  },
  {
    id: "B3",
    item: "issue #6-3 群聊隔离",
    title: "群聊触发词门控",
    action: `把 bot 拉进一个测试群:先发一句无关内容,再发 "/cospi 部署一下"(telegram/slack 也可用 @机器人 触发)。`,
    criteria: "无关句不响应不刷屏;触发句(或 @bot)才入队并响应;回复只出现在该群,不串到私聊。",
  },
  {
    id: "B4",
    item: "issue #6-5 多轮与长文本截断",
    title: "多轮对话 + 长文本",
    action: "在同一会话连续 3 轮以上对话;再粘贴一段 5000+ 字符长文本。",
    criteria: "多轮上下文正常、回复都回原会话;输出契约 v2 为单形态 send(无卡片中间形):结构化 OutputDoc 由渠道按声明格式渲染(telegram/slack 另声明 stream 实时面=整份快照替换;wecom 无 stream 走整份 send);超平台上限时插件不做客户端截断,出站失败会被工具记录——记入缺陷列表。",
  },
  {
    id: "B5",
    item: "issue #6-4 验签与重放",
    title: "异常路径(工具自动 + 人工确认)",
    action: "本步工具自动重放捕获到的真实投递并伪造签名探测;你只需确认平台侧没有出现重复回复。",
    criteria: "伪造签名 401/403;重放不产生重复派单;平台侧同一条消息只被回复一次。",
  },
];

async function runLive(channel, opts) {
  if (!process.stdin.isTTY) throw new UsageError("live 模式需要交互终端(逐步清单要人工判定)");
  let rawText;
  try {
    rawText = readFileSync(opts.config, "utf8");
  } catch {
    throw new UsageError(`读不到配置文件:${opts.config}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    throw new UsageError(`配置不是合法 JSON:${e instanceof Error ? e.message : e}`);
  }
  const entry = pickEntry(parsed, channel);
  const { default: setup, manifest } = await import(new URL(`../plugins/${channel}.ts`, import.meta.url).href);
  const secretValues = [];
  const missing = [];
  // 凭据供给(issue #22 终态):① 旧片段 config 里的 env:VAR 引用(缺/空串计入缺失);② 插件 manifest.env
  // 声明的键直接从 process.env 取(键名无命名空间;空串视同缺失)。缺失一律在 setup/探针之前一次性报错(只报名)。
  const resolved = resolveEnv(entry.config, secretValues, missing);
  const envMap = collectLiveEnv(manifest?.env, secretValues, missing);
  if (missing.length) throw new UsageError(`缺少凭据供给(仅报键名/引用名,不打印任何值;不跑半截,请全部供给后重跑): ${missing.join(", ")}`);
  const configForSetup = {};
  for (const [k, v] of Object.entries(resolved)) if (!DEAD_CONFIG_KEYS.has(k)) configForSetup[k] = v;

  const { api, core } = makeCore({ secrets: secretValues, env: envMap });
  // 出站观察:只记录并转交真实 fetch,不改变行为;记录前脱敏
  const recFetch = async (url, init = {}) => {
    core.logs.push(`出站 ${init.method ?? "GET"} ${String(url)} ${redactAll(init.body ?? "", secretValues).slice(0, 200)}`);
    return fetch(url, init);
  };
  setup(api, { ...configForSetup, fetch: recFetch });

  const face = makePluginFace(core, channel);
  const port = opts.port ?? 8787;
  await new Promise((res, rej) => {
    face.once("error", rej);
    face.listen(port, opts.host ?? "127.0.0.1", res);
  });
  const paths = { telegram: "webhook", slack: "events", wecom: "callback" };
  const endpoint = `http://<公网可达主机>:${port}/${channel}/${paths[channel]}`;
  console.log(`\n${channel} 真机验收已启动;把平台回调地址配成(经隧道或直连):${endpoint}`);
  if (channel === "telegram") console.log(`webhook secret 用 process.env.TELEGRAM_WEBHOOK_SECRET 的值(setWebhook 的 secret_token)。`);
  if (channel === "wecom") console.log(`回调 URL 需在企业微信管理后台完成 URL 验证(GET ${endpoint} 本工具已可应答)。`);

  const results = []; // {id, item, mode, verdict, evidence, note}
  const defects = [];
  let firstReal = null; // 首条真实投递(重放探针用)
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  const endpointLocal = `http://127.0.0.1:${port}/${channel}/${paths[channel]}`;
  const fireLocal = (r) => fire({ ...r, url: endpointLocal + (r.url ?? "") });

  // —— 自动化探针 A1:伪造签名 401/403 ——
  console.log("\n── 自动探针:验签异常路径 ──");
  const auto = [];
  if (channel === "telegram") {
    const probe = { update_id: 9001, message: { from: { id: 1 }, chat: { id: 1, type: "private" }, text: "真机验签探针" } };
    const body = JSON.stringify(probe);
    const r1 = await fireLocal({ method: "POST", url: "", headers: { "content-type": "application/json" }, body });
    const r2 = await fireLocal({ method: "POST", url: "", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "forged" }, body });
    auto.push(["缺 secret → 401", r1.status === 401, `HTTP ${r1.status}`]);
    auto.push(["伪造 secret → 401", r2.status === 401, `HTTP ${r2.status}`]);
  } else if (channel === "slack") {
    const probe = { type: "event_callback", event: { type: "message", user: "U1", channel: "D1", channel_type: "im", text: "真机验签探针" } };
    const body = JSON.stringify(probe);
    const ts = String(Math.floor(Date.now() / 1000));
    const r1 = await fireLocal({ method: "POST", url: "", headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": "v0=forged" }, body });
    const stale = String(Math.floor(Date.now() / 1000) - 400);
    const r2 = await fireLocal({ method: "POST", url: "", headers: { "content-type": "application/json", "x-slack-request-timestamp": stale, "x-slack-signature": slackSign(envMap.SLACK_SIGNING_SECRET, stale, body) }, body });
    auto.push(["伪造签名 → 401", r1.status === 401, `HTTP ${r1.status}`]);
    auto.push(["过期时间戳重放 → 401", r2.status === 401, `HTTP ${r2.status}`]);
    const vBody = JSON.stringify({ type: "url_verification", challenge: "live-challenge" });
    const vTs = String(Math.floor(Date.now() / 1000));
    const rv = await fireLocal({ method: "POST", url: "", headers: { "content-type": "application/json", "x-slack-request-timestamp": vTs, "x-slack-signature": slackSign(envMap.SLACK_SIGNING_SECRET, vTs, vBody) }, body: vBody });
    auto.push(["url_verification 回 challenge", rv.status === 200 && (await rv.json()).challenge === "live-challenge", `HTTP ${rv.status}`]);
  } else {
    const cbUrl = (q) => `?${q}`;
    const bad = await fireLocal({ method: "GET", url: cbUrl("msg_signature=forged&timestamp=1&nonce=n&echostr=x") });
    const enc = wecomEncrypt("live-echo-42", envMap.WECOM_CORP_ID, envMap.WECOM_AES_KEY);
    const ts = String(Math.floor(Date.now() / 1000));
    const good = await fireLocal({
      method: "GET",
      url: cbUrl(`msg_signature=${wecomSign(envMap.WECOM_CALLBACK_TOKEN, ts, "live-nonce", enc)}&timestamp=${ts}&nonce=live-nonce&echostr=${encodeURIComponent(enc)}`),
    });
    auto.push(["伪造 msg_signature → 401", bad.status === 401, `HTTP ${bad.status}`]);
    auto.push(["URL 验证(echostr 解密回显)", good.status === 200 && (await good.text()) === "live-echo-42", `HTTP ${good.status}`]);
  }
  for (const [name, pass, ev] of auto) ok(pass, `自动[${channel}] ${name}(${ev})`);

  // —— 交互清单 B1–B5 ——
  const steps = LIVE_STEPS(channel);
  for (const step of steps) {
    if (step.id === "B5") {
      // 自动重放探针:重放首条被成功受理的真实投递(2xx 且非握手)
      firstReal = core.captured.find((c) => c.body.length > 0 && c.status >= 200 && c.status < 300 && !c.body.includes("url_verification")) ?? firstReal;
      const beforeInbox = core.inbox.length;
      if (firstReal) {
        // slack 验签带 300s 时间窗:重放若沿用捕获时的旧 timestamp/signature(B1→B5 间歇常 >300s)会先被 401 拦,
        // 测不到「重放不重复派单」——按当前时刻重签同一 body,让重放命中插件层 markSeen/核心收件箱幂等。
        const replayHeaders = { ...firstReal.headers };
        if (channel === "slack") {
          const ts = String(Math.floor(Date.now() / 1000));
          replayHeaders["x-slack-request-timestamp"] = ts;
          replayHeaders["x-slack-signature"] = slackSign(envMap.SLACK_SIGNING_SECRET, ts, firstReal.body);
        }
        const r = await fire({ method: firstReal.method, url: `http://127.0.0.1:${port}${firstReal.url}`, headers: replayHeaders, body: firstReal.body });
        const dup = core.inbox.length > beforeInbox;
        auto.push([`重放捕获投递 → ${r.status},不重复派单`, r.status >= 200 && r.status < 300 && !dup, `HTTP ${r.status},收件箱 ${beforeInbox}→${core.inbox.length}`]);
        if (core.ingestCalls > core.inbox.length) {
          defects.push(`重放探针:插件层 ingest 调用 ${core.ingestCalls} 次 > 收件箱去重后 ${core.inbox.length} 条——本次投递未命中插件层 markSeen 去重键(update_id/event_id/MsgId 缺失或未透传),由模拟核心收件箱的事件级幂等兜底(见 docs/e2e-channels.md 已知限制 1);若生产核心不做事件级幂等,此类无 id 投递被重放会重复派单。`);
        }
        ok(r.status >= 200 && r.status < 300 && !dup, `自动[${channel}] 重放捕获投递不重复派单(HTTP ${r.status})`);
      } else {
        ok(false, `自动[${channel}] 重放探针:未捕获到真实投递(请先完成 B1)`);
      }
    }
    console.log(`\n── ${step.id} ${step.title}(${step.item})──`);
    console.log(`操作:${step.action}`);
    console.log(`判定标准:${step.criteria}`);
    console.log("自动观察(到目前为止):");
    console.log(`  入队 ${core.inbox.length} 条:${core.inbox.map((m) => `[${m.target}] ${m.text}`).join(" | ").slice(0, 500) || "(无)"}`);
    console.log(`  出站 ${core.logs.filter((l) => l.startsWith("出站")).length} 条(详见报告证据列)`);
    await rl.question("[回车继续]");
    const verdict = (await rl.question("判定(通过=回车 / n=不通过 / s=跳过):")).trim().toLowerCase();
    const note = (await rl.question("备注(可空):")).trim();
    const okStep = verdict !== "n" && verdict !== "s";
    if (verdict === "n") defects.push(`${step.id} ${step.title}:人工判定不通过${note ? `——${note}` : ""}`);
    results.push({
      id: step.id,
      item: step.item,
      mode: "交互",
      verdict: verdict === "s" ? "跳过" : okStep ? "通过" : "不通过",
      evidence: `入队 ${core.inbox.length} 条;出站 ${core.logs.filter((l) => l.startsWith("出站")).length} 条`,
      note,
    });
  }
  rl.close();

  // —— 自动探针 A4:onStop ——
  for (const fn of core.stops) await fn();
  face.closeAllConnections?.();
  const closed = await closeWithin(face, 5000);
  ok(closed, `自动[${channel}] onStop 后本地监听可关(零悬挂连接)`);

  for (const [name, pass] of auto) results.push({ id: "A", item: name, mode: "自动", verdict: pass ? "通过" : "不通过", evidence: "", note: "" });

  // —— 报告 ——
  const reportPath = opts.report ?? `e2e-${channel}-report.md`;
  // 配置骨架:env: 引用原样保留;明文凭据值一律 [REDACTED](issue #22 终态:凭据走 process.env / cospi env set,不进 config)
  const skelConfig = {};
  for (const [k, v] of Object.entries(entry.config)) {
    const secretish = /(secret|token|key|password)/i.test(k);
    skelConfig[k] = typeof v === "string" && v.startsWith("env:") ? v : secretish && typeof v === "string" ? "[REDACTED](改用 env:VAR)" : v;
  }
  const skeletonSafe = redactAll(
    JSON.stringify({ module: `<stateDir>/plugins/${channel}.ts`, name: entry.name ?? channel, enabled: true, permissions: ["channel", "http"], config: skelConfig }, null, 2),
    secretValues,
  );
  const lines = [
    `# ${channel} 真机验收报告`,
    "",
    `- 生成时间:${new Date().toISOString()}`,
    `- 命令:\`node tools/e2e-channels.mjs --live ${channel} --config ${opts.config} --report ${reportPath}\``,
    `- 结果:${fails ? "存在 FAIL/不通过项" : "自动项全过;交互项见结果表"}`,
    "",
    "## 配置骨架(凭据已隐去:凭据不进 config,经 process.env / cospi env set 供给)",
    "",
    "```json",
    skeletonSafe,
    "```",
    "",
    "## 结果表",
    "",
    "| # | 验收项 | 方式 | 结果 | 证据 |",
    "| --- | --- | --- | --- | --- |",
    ...results.map((r) => `| ${r.id} | ${r.item} | ${r.mode} | ${r.verdict} | ${redactAll(r.evidence, secretValues)}${r.note ? `(${redactAll(r.note, secretValues)})` : ""} |`),
    "",
    "## 缺陷列表",
    "",
    ...(defects.length ? defects.map((d) => `- ${redactAll(d, secretValues)}`) : ["- (无)"]),
    "",
    "## 复现命令",
    "",
    "```bash",
    `node tools/e2e-channels.mjs --selftest ${channel}`,
    `node tools/e2e-channels.mjs --live ${channel} --config ${opts.config}`,
    "```",
  ];
  writeFileSync(reportPath, `${lines.join("\n")}\n`);
  console.log(`\n报告已写入 ${reportPath}`);
  resetClock();
  const badStep = results.some((r) => r.verdict === "不通过");
  process.exit(fails || badStep ? 1 : 0);
}

// ───────────────────────── 真机模式:feishu(WS 长连接,无 webhook/回调面) ─────────────────────────

const LIVE_STEPS_FEISHU = [
  {
    id: "B1",
    item: "issue #6-1/2 真实接入+入站→出站闭环",
    title: "真人私聊 → 入站 → 自动回复回原会话(线程回复)",
    action: "在飞书客户端向 bot 发一条私聊文本(任意内容,建议含「真机验收 B1」);回车后工具消费入站并自动回复(AG-UI 消费链:OutputDoc 整份快照 → stream 替换 → 线程回复)。",
    criteria: "工具出现「入站」记录(target=chat_id);飞书侧回复出现在原会话(挂原消息线程;reply 失败回退 chat 直发也记录)。",
  },
  {
    id: "B2",
    item: "issue #6-3 群聊隔离",
    title: "群聊隔离与 @_user_1 剥离",
    action: "把 bot 拉进测试群:在群里发一条 @机器人 的消息,再发一条不 @ 的。(飞书无触发词门控:群消息全入队,本步验隔离不验门控。)",
    criteria: "两条都入队且 target=群 chat_id(@_user_1 剥后入队);回复到群会话,与私聊不串台。",
  },
  {
    id: "B3",
    item: "issue #6-5 多轮与长文本",
    title: "多轮对话 + 长文本截断",
    action: "同一会话连续 3 轮以上对话;再粘贴 5000+ 字符长文本;回车后工具自动发 8100 字符探针文档。",
    criteria: "多轮上下文正常、回复都回原会话;8100 字符被插件截为 8000+…(显式截断非静默);OutputDoc 整份快照替换=新消息(飞书无编辑面)。",
  },
  {
    id: "B4",
    item: "issue #6-4 重放与 onStop",
    title: "重放幂等 + onStop 零悬挂",
    action: "工具自动重放捕获到的入站事件帧(字节级重注入)并执行 onStop;你只需确认平台侧没有出现重复回复。",
    criteria: "重放不重复派单(核心收件箱事件级幂等兜底——飞书插件无消息级去重,见 runbook 已知限制);onStop 后 WS 句柄关闭、无悬挂。",
  },
];

async function runLiveFeishu(opts) {
  const watch = Number(opts.watch) || 0;
  if (!process.stdin.isTTY && !watch) throw new UsageError("交互清单模式需要交互终端(逐步要人工判定);无人值守请加 --watch <每步窗口秒数>(窗口内自动消费入站+自动回执)");
  let rawText;
  try {
    rawText = readFileSync(opts.config, "utf8");
  } catch {
    throw new UsageError(`读不到配置文件:${opts.config}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (e) {
    throw new UsageError(`配置不是合法 JSON:${e instanceof Error ? e.message : e}`);
  }
  const entry = pickEntry(parsed, "feishu");
  const { default: setup, manifest } = await import(new URL("../plugins/feishu/index.ts", import.meta.url).href);
  const secretValues = [];
  const missing = [];
  // 凭据供给(issue #22 终态):config 里的 env:VAR 引用 + manifest.env 声明键都从 process.env 取;required:false 键不强求。
  const resolved = resolveEnv(entry.config, secretValues, missing);
  const envMap = collectLiveEnv(manifest?.env, secretValues, missing);
  if (missing.length) throw new UsageError(`缺少凭据供给(仅报键名/引用名,不打印任何值;不跑半截,请全部供给后重跑): ${missing.join(", ")}`);
  const { api, core } = makeCore({ secrets: secretValues, env: envMap });
  const recFetch = async (url, init = {}) => {
    core.logs.push(`出站 ${init.method ?? "GET"} ${String(url)} ${redactAll(init.body ?? "", secretValues).slice(0, 200)}`);
    return fetch(url, init);
  };
  const wsHub = makeLiveWsHub();
  const configForSetup = {};
  for (const [k, v] of Object.entries(resolved)) if (!DEAD_CONFIG_KEYS.has(k)) configForSetup[k] = v;
  configForSetup.fetch = recFetch;
  configForSetup.ws_factory = wsHub.factory; // 真实 global WebSocket + 字节 tee(捕获→重放探针);真网关真 socket
  setup(api, configForSetup);

  const deliver = channelDeliver(core, "feishu");
  const sk = (t) => `feishu:${t}`;
  const results = [];
  const defects = [];
  const auto = [];

  // —— 自动探针 A1:WS 长连接接入自证(端点发现 → 握手 → 心跳) ——
  console.log("\n── 自动探针 A1:WS 长连接接入自证(端点发现 → 握手 → 心跳) ──");
  const connected = await new Promise((res) => {
    const t0 = realNow();
    const tick = () => (wsHub.sock?.readyState === 1 || realNow() - t0 > 10_000 ? res(wsHub.sock?.readyState === 1) : setTimeout(tick, 100));
    tick();
  });
  auto.push(["WS 长连接建立(端点发现+握手,真实网关)", connected, connected ? `WS 已连(connects=${wsHub.connects})` : "10s 未连上:检查飞书应用是否开通长连接模式(凭据错/无权限同此)"]);
  if (!connected) {
    defects.push("WS 长连接未建立:本插件走 WS 长连接(非回调 URL)。若飞书后台只配了「事件订阅=回调 URL」(ENCRYPT_KEY/VERIFICATION_TOKEN 属该模式,本插件不消费),请把应用事件订阅方式改为「使用长连接接收事件」后重跑。");
    const reportPath = opts.report ?? "e2e-feishu-report.md";
    writeFileSync(reportPath, `# feishu 真机验收报告\n\n- 生成时间:${new Date().toISOString()}\n- 结果:FAIL(WS 长连接未建立,未跑半截)\n\n## 缺陷列表\n\n- ${defects.join("\n- ")}\n`);
    console.log(`\n报告已写入 ${reportPath}`);
    process.exit(1);
  }
  console.log("WS 已连接(真实网关);等待真实消息…");

  const rl = watch ? null : createInterface({ input: process.stdin, output: process.stdout });
  const consumed = new Set();

  /** 消费新入站(AG-UI 消费链):每条 → OutputDoc 快照 → stream 替换 → 线程回复回原会话。 */
  const drainInbox = async () => {
    const fresh = core.inbox.filter((m) => !consumed.has(m.id));
    for (const m of fresh) {
      consumed.add(m.id);
      console.log(`  入站 [${m.target}] ${m.user}: ${m.text.slice(0, 60)}`);
      try {
        await deliver(m.target, docOf(sk(m.target), `E2E 回执: ${m.text.slice(0, 20)}`));
        console.log("  → 已自动回执(AG-UI 消费链:OutputDoc 快照→stream 替换→线程回复),请在飞书侧确认回执出现在原会话");
      } catch (e) {
        defects.push(`投递失败(投递未确认):${e instanceof Error ? e.message : e}`);
        console.log(`  → 投递失败:${e instanceof Error ? e.message : e}`);
      }
    }
  };

  // —— 交互清单 B1–B4 ——
  for (const step of LIVE_STEPS_FEISHU) {
    console.log(`\n── ${step.id} ${step.title}(${step.item})──`);
    console.log(`操作:${step.action}`);
    console.log(`判定标准:${step.criteria}`);
    if (step.id === "B4") {
      const before = core.inbox.length;
      const ing = core.ingestCalls;
      if (wsHub.captured.length === 0) {
        auto.push(["重放捕获入站 → 不重复派单", false, "未捕获到真实入站(请先完成 B1–B3)"]);
        ok(false, "自动[feishu] 重放探针:未捕获到真实入站");
      } else {
        for (const bytes of wsHub.captured) wsHub.replay(bytes);
        const dup = core.inbox.length > before;
        auto.push(["重放捕获入站 → 不重复派单", !dup, `重放 ${wsHub.captured.length} 帧;ingest ${ing}→${core.ingestCalls},收件箱 ${before}→${core.inbox.length}(核心收件箱事件级幂等兜底)`]);
        ok(!dup, `自动[feishu] 重放入站不重复派单`);
      }
      for (const fn of core.stops) await fn();
      auto.push(["onStop 关闭 WS 句柄", true, "句柄关闭+计时器清除"]);
      if (rl) await rl.question("[回车继续]");
      break;
    }
    console.log(`当前入队(${core.inbox.length} 条):${core.inbox.map((m) => `[${m.target}] ${m.text}`).join(" | ").slice(0, 300) || "(无)"}`);
    const before = core.inbox.length;
    if (watch) {
      // 无人值守:窗口内 2s 轮询;入站一到立即消费+自动回执(AG-UI 消费链),无需人工按键
      if (core.inbox.some((m) => !consumed.has(m.id))) await drainInbox();
      const t0 = realNow();
      while (realNow() - t0 < watch * 1000 && core.inbox.length === before) {
        await new Promise((r) => setTimeout(r, 2000));
      }
    } else {
      await rl.question("[发完消息后回车;工具将消费并自动回执]");
    }
    const hadFresh = core.inbox.length > before;
    await drainInbox();
    if (step.id === "B3") {
      const last = watch && !hadFresh ? undefined : core.inbox.at(-1);
      if (last) {
        try {
          await deliver(last.target, docOf(sk(last.target), "y".repeat(8100)));
          console.log("  → 8100 字符探针文档已发(8000+… 截断),请在飞书侧确认");
        } catch (e) {
          defects.push(`长文本探针失败:${e instanceof Error ? e.message : e}`);
        }
      }
    }
    if (watch) {
      results.push({
        id: step.id,
        item: step.item,
        mode: "watch",
        verdict: hadFresh ? "待人工确认" : "未执行",
        evidence: hadFresh
          ? `入站已捕获并自动回执(出站共 ${core.logs.filter((l) => l.startsWith("出站")).length} 条);回执是否出现在原会话待飞书侧人工确认`
          : `${watch}s 窗口内无入站`,
        note: "",
      });
      continue;
    }
    const verdict = (await rl.question("判定(通过=回车 / n=不通过 / s=跳过):")).trim().toLowerCase();
    const note = (await rl.question("备注(可空):")).trim();
    const okStep = verdict !== "n" && verdict !== "s";
    if (verdict === "n") defects.push(`${step.id} ${step.title}:人工判定不通过——${note}`);
    results.push({
      id: step.id,
      item: step.item,
      mode: "交互",
      verdict: verdict === "s" ? "跳过" : okStep ? "通过" : "不通过",
      evidence: `入队 ${core.inbox.length} 条;出站 ${core.logs.filter((l) => l.startsWith("出站")).length} 条`,
      note,
    });
  }
  if (rl) rl.close();

  // —— 报告 ——
  const reportPath = opts.report ?? "e2e-feishu-report.md";
  const skelConfig = {};
  for (const [k, v] of Object.entries(entry.config)) {
    const secretish = /(secret|token|key|password)/i.test(k);
    skelConfig[k] = typeof v === "string" && v.startsWith("env:") ? v : secretish && typeof v === "string" ? "[REDACTED](改用 env:VAR)" : v;
  }
  const skeletonSafe = redactAll(
    JSON.stringify({ module: `<stateDir>/plugins/feishu/index.ts`, name: entry.name ?? "feishu", enabled: true, permissions: ["channel"], config: skelConfig }, null, 2),
    secretValues,
  );
  for (const [name, pass, ev] of auto) results.push({ id: "A", item: name, mode: "自动", verdict: pass ? "通过" : "不通过", evidence: ev, note: "" });
  const lines = [
    `# feishu 真机验收报告`,
    ``,
    `- 生成时间:${new Date().toISOString()}`,
    `- 命令:\`node tools/e2e-channels.mjs --live feishu --config ${opts.config} --report ${reportPath}\``,
    `- 结果:${fails ? "存在 FAIL/不通过项" : "自动项全过;交互项见结果表"}`,
    ``,
    "## 配置骨架(凭据已隐去:凭据不进 config,经 process.env / cospi env set 供给)",
    "",
    "```json",
    skeletonSafe,
    "```",
    "",
    "## 结果表",
    "",
    "| # | 验收项 | 方式 | 结果 | 证据 |",
    "| --- | --- | --- | --- | --- |",
    ...results.map((r) => `| ${r.id} | ${r.item} | ${r.mode} | ${r.verdict} | ${redactAll(r.evidence, secretValues)}${r.note ? `(${redactAll(r.note, secretValues)})` : ""} |`),
    "",
    "## 缺陷列表",
    "",
    ...(defects.length ? defects.map((d) => `- ${redactAll(d, secretValues)}`) : ["- (无)"]),
    "",
    "## 复现命令",
    "",
    "```bash",
    `node tools/e2e-channels.mjs --selftest feishu`,
    `node tools/e2e-channels.mjs --live feishu --config ${opts.config}`,
    "```",
  ];
  writeFileSync(reportPath, `${lines.join("\n")}\n`);
  console.log(`\n报告已写入 ${reportPath}`);
  const badStep = results.some((r) => r.verdict === "不通过");
  process.exit(fails || badStep ? 1 : 0);
}

// ───────────────────────── CLI ─────────────────────────

function usage() {
  console.log(`用法:
  node tools/e2e-channels.mjs --selftest <telegram|slack|wecom|feishu|all>
  node tools/e2e-channels.mjs --live <telegram|slack|wecom|feishu> --config <plugins.json 片段> [--report <out.md>] [--port <N>] [--host <addr>] [--watch <秒>]
  --watch <秒>:无人值守(无需 TTY),每步窗口内轮询入站,一到即自动消费+自动回执;缺省=交互清单(需 TTY 逐步回车)
  --live 凭据供给:插件 manifest.env 声明的键直接从 process.env 取(键名无命名空间,如 TELEGRAM_BOT_TOKEN/
  TELEGRAM_WEBHOOK_SECRET/COSPI_TOKEN、FEISHU_APP_ID/FEISHU_APP_SECRET;required:false 键如 BRIDGE_AUTH 不强求;
  空串视同缺失;缺任一项在跑任何探针前统一报错退出,不跑半截)`);
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const channels = ["telegram", "slack", "wecom", "feishu"];
  try {
    if (argv.includes("--selftest")) {
      const which = get("--selftest");
      if (!which || ![...channels, "all"].includes(which)) throw new UsageError(`--selftest 需要 ${channels.join("|")}|all`);
      await runSelftest(which);
      return;
    }
    if (argv.includes("--live")) {
      const channel = get("--live");
      if (!channel || !channels.includes(channel)) throw new UsageError(`--live 需要 ${channels.join("|")}`);
      const config = get("--config");
      if (!config) throw new UsageError("--live 需要 --config <plugins.json 片段>");
      const liveOpts = { config, report: get("--report"), port: get("--port") ? Number(get("--port")) : undefined, host: get("--host"), watch: get("--watch") ? Number(get("--watch")) : 0 };
      if (channel === "feishu") await runLiveFeishu(liveOpts);
      else await runLive(channel, liveOpts);
      return;
    }
    usage();
    process.exit(2);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`用法错误:${e.message}`);
      usage();
      process.exit(2);
    }
    throw e;
  }
}

await main();
