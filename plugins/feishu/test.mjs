// plugins/feishu/index.ts 测试:SDK-free 长连接契约——pbbp2 帧编解码(golden bytes 钉线格式)、
// 端点发现/心跳、事件分片重组→ingest、ACK 回执、resolveSender、出站回复/回退/脱敏、token 缓存、onStop。
// 零网络(注入 fetch + 假 WebSocket 工厂)。
import { makeApi, mockFetch, res, ok, finish, flush } from "../../test/harness.mjs";

const { default: setup, encodeFrame, decodeFrame } = await import("./index.ts");

const SECRET = "feishu-probe-secret"; // 出站脱敏探针(测试造假凭据)
const enc = new TextEncoder();

// ---- pbbp2 线格式:golden bytes 钉死(与飞书长连接协议一致) ----
{
  const ping = { SeqID: 0, LogID: 0, service: 0, method: 0, headers: [{ key: "type", value: "ping" }] };
  const bytes = encodeFrame(ping);
  const want = "08001000180020002a0c0a0474797065120470696e67";
  ok(Buffer.from(bytes).toString("hex") === want, `encodeFrame golden bytes(${Buffer.from(bytes).toString("hex")})`);
  const back = decodeFrame(bytes);
  ok(back.SeqID === 0 && back.method === 0 && back.headers[0].key === "type" && back.headers[0].value === "ping", "decodeFrame 还原帧头");
  const evt = { SeqID: 7, LogID: 9, service: 42, method: 1, headers: [{ key: "type", value: "event" }, { key: "sum", value: "1" }], payload: enc.encode("{\"a\":1}") };
  const rt = decodeFrame(encodeFrame(evt));
  ok(rt.SeqID === 7 && rt.service === 42 && rt.method === 1 && rt.headers[1].value === "1" && new TextDecoder().decode(rt.payload) === "{\"a\":1}", "encode/decode 往返(SeqID/service/headers/payload)");
}

// ---- 假 WebSocket 工厂 ----
function makeFakeWs() {
  const socks = [];
  const factory = (url) => {
    const sent = [];
    const sock = {
      url,
      readyState: 1,
      sent,
      closed: false,
      send: (d) => sent.push(d),
      close: () => {
        sock.closed = true;
        sock.readyState = 3;
        sock.onclose?.();
      },
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    socks.push(sock);
    return sock;
  };
  return { factory, socks };
}

const WS_URL = "wss://fake-gw.example/ws?device_id=d1&service_id=42";
const { fetch: fakeFetch, calls: fcalls } = mockFetch((call) => {
  if (call.url.endsWith("/callback/ws/endpoint")) return res(200, { code: 0, msg: "ok", data: { URL: WS_URL, ClientConfig: { PingInterval: 0.02, ReconnectInterval: 120, ReconnectNonce: 0 } } });
  if (call.url.endsWith("/tenant_access_token/internal")) return res(200, { code: 0, tenant_access_token: "tt-1", expire: 7200 });
  return res(200, { code: 0, msg: "ok", data: {} });
});
const { factory: fakeWs, socks } = makeFakeWs();
const { api, calls } = makeApi({
  secrets: [SECRET],
  // env map 键=manifest 同名集合(issue#22):值 undefined=已声明未供给;键缺席=未声明会抛
  env: { FEISHU_APP_ID: "aid", FEISHU_APP_SECRET: "asec", BRIDGE_AUTH: undefined },
});
setup(api, {
  users: { ou1: "alice" },
  default_user: "dflt",
  fetch: fakeFetch,
  ws_factory: fakeWs,
});
await flush();

const sock = socks[0];
ok(!!sock && sock.url === WS_URL, "端点发现 → WS 连上 URL(ws_factory 注入)");
{
  const ep = fcalls.find((c) => c.url.endsWith("/callback/ws/endpoint"));
  ok(!!ep && JSON.parse(ep.body).AppID === "aid" && JSON.parse(ep.body).AppSecret === "asec", "端点发现带 AppID/AppSecret");
}
await new Promise((r) => setTimeout(r, 30));
{
  const pings = sock.sent.map((d) => decodeFrame(d)).filter((f) => f.method === 0 && f.headers[0]?.value === "ping");
  ok(pings.length >= 1 && pings.every((f) => f.service === 42), "心跳 control 帧按 ClientConfig 节奏发(service_id 从 URL 取)");
}

// ---- 事件 ingest:单片 + 分片重组 ----
const makeEventFrame = (seq, sum, messageId, envelope) => ({
  SeqID: seq,
  LogID: 0,
  service: 42,
  method: 1,
  headers: [
    { key: "type", value: "event" },
    { key: "message_id", value: messageId },
    { key: "sum", value: String(sum) },
    { key: "seq", value: String(seq) },
    { key: "trace_id", value: "tr1" },
  ],
  payload: enc.encode(envelope),
});
const goodEnvelope = JSON.stringify({
  schema: "2.0",
  header: { event_type: "im.message.receive_v1", event_id: "e1" },
  event: {
    sender: { sender_type: "user", sender_id: { open_id: "ou1" } },
    message: { message_id: "m1", chat_id: "oc1", message_type: "text", content: JSON.stringify({ text: " @_user_123  hi " }) },
  },
});

{
  sock.onmessage({ data: encodeFrame(makeEventFrame(0, 1, "evt1", goodEnvelope)) });
  await flush();
  const ing = calls.ingest[0];
  ok(!!ing && ing.target === "oc1" && ing.user === "alice" && ing.text === "hi" && ing.raw.open_id === "ou1", "入站解析→ingest(剥 @_user_NN、users 映射、raw.open_id)");
}
{
  // 分片:两片到齐才 ingest 一次
  const half = Math.ceil(goodEnvelope.length / 2);
  sock.onmessage({ data: encodeFrame(makeEventFrame(0, 2, "evt2", goodEnvelope.slice(0, half))) });
  sock.onmessage({ data: encodeFrame(makeEventFrame(1, 2, "evt2", goodEnvelope.slice(half))) });
  await flush();
  ok(calls.ingest.length === 2, `分片重组:两片合并只 ingest 一次(${calls.ingest.length})`);
}
{
  // ACK 回执:同帧 + biz_rt 头,payload {code:200}
  const acks = sock.sent.map((d) => decodeFrame(d)).filter((f) => f.method === 1);
  const ack = acks.at(-1);
  const body = JSON.parse(new TextDecoder().decode(ack.payload));
  ok(ack.headers.some((h) => h.key === "biz_rt") && body.code === 200, "处理完回 ACK 帧(biz_rt + code 200)");
  ok(ack.headers.some((h) => h.key === "message_id" && h.value === "evt2"), "ACK 复用原帧头(含 message_id)");
}

// ---- 丢弃路径:非 user / 非 text / 坏 JSON / 剥完为空 ----
{
  const n = calls.ingest.length;
  const mk = (over) =>
    JSON.stringify({
      schema: "2.0",
      header: { event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_type: "app", sender_id: { open_id: "ouX" } },
        message: { message_id: "m9", chat_id: "oc9", message_type: "text", content: JSON.stringify({ text: "bot 说话" }) },
        ...over,
      },
    });
  sock.onmessage({ data: encodeFrame(makeEventFrame(0, 1, "e3", mk({ sender: { sender_type: "app", sender_id: { open_id: "ouX" } } }))) });
  sock.onmessage({ data: encodeFrame(makeEventFrame(0, 1, "e4", mk({ sender: { sender_type: "user", sender_id: { open_id: "ou2" } }, message: { message_id: "m9", chat_id: "oc9", message_type: "post", content: "{}" } }))) });
  sock.onmessage({ data: encodeFrame(makeEventFrame(0, 1, "e5", mk({ sender: { sender_type: "user", sender_id: { open_id: "ou2" } }, message: { message_id: "m9", chat_id: "oc9", message_type: "text", content: "not-json" } }))) });
  sock.onmessage({ data: encodeFrame(makeEventFrame(0, 1, "e6", mk({ sender: { sender_type: "user", sender_id: { open_id: "ou2" } }, message: { message_id: "m9", chat_id: "oc9", message_type: "text", content: JSON.stringify({ text: " @_user_1 " }) } }))) });
  await flush();
  ok(calls.ingest.length === n, `非 user/非 text/坏 JSON/空文本四路都丢弃(${calls.ingest.length - n} 漏过)`);
}

// ---- resolveSender 契约 ----
{
  const def = calls.channels[0];
  ok(def.name === "feishu", "channel 注册名 feishu");
  const s = def.resolveSender({ raw: { open_id: "ou1" } });
  ok(s?.provider === "feishu" && s.external_id === "ou1", "resolveSender:open_id → {provider:feishu, external_id}");
  ok(def.resolveSender({ raw: {} }) === null, "resolveSender:缺 open_id → null");
}

// ---- 出站:优先挂线程回复,失败回退 chat 发;脱敏 ----
const send = calls.channels[0].send;
await send("oc1", `回复 ${SECRET}`);
{
  const reply = fcalls.filter((c) => c.url.endsWith("/open-apis/im/v1/messages/m1/reply")).pop();
  ok(!!reply, "有入站线程 → 回复挂在 message_id 下");
  const body = JSON.parse(reply.body);
  ok(body.msg_type === "text" && body.content === JSON.stringify({ text: "回复 [REDACTED]" }), "出站脱敏(原文零泄漏)");
  ok(reply.headers.authorization === "Bearer tt-1", "tenant_access_token 鉴权头");
}
{
  const n = fcalls.filter((c) => c.url.includes("/tenant_access_token/internal")).length;
  await send("oc1", "第二条");
  ok(fcalls.filter((c) => c.url.includes("/tenant_access_token/internal")).length === n, "token 缓存(多轮出站只取一次)");
}
{
  await send("oc9", "无线程");
  ok(fcalls.some((c) => c.url.endsWith("/open-apis/im/v1/messages?receive_id_type=chat_id") && JSON.parse(c.body).receive_id === "oc9"), "无线程目标 → 直接 chat 发送");
}

// ---- 回复失败 → 回退 chat 发 ----
{
  let replyTried = false;
  const { fetch: f2, calls: c2f } = mockFetch((call) => {
    if (call.url.endsWith("/callback/ws/endpoint")) return res(200, { code: 0, data: { URL: WS_URL, ClientConfig: { PingInterval: 120, ReconnectInterval: 120, ReconnectNonce: 0 } } });
    if (call.url.endsWith("/tenant_access_token/internal")) return res(200, { code: 0, tenant_access_token: "tt-2", expire: 7200 });
    if (call.url.endsWith("/m1/reply")) {
      replyTried = true;
      return res(200, { code: 500, msg: "forbidden" });
    }
    return res(200, { code: 0, msg: "ok" });
  });
  const { factory: fw2, socks: s2 } = makeFakeWs();
  const { api: a2, calls: c2 } = makeApi({ env: { FEISHU_APP_ID: "aid", FEISHU_APP_SECRET: "asec", BRIDGE_AUTH: undefined } });
  setup(a2, { fetch: f2, ws_factory: fw2 });
  await flush();
  s2[0].onmessage({ data: encodeFrame(makeEventFrame(0, 1, "evt9", goodEnvelope)) });
  await flush();
  await c2.channels[0].send("oc1", "回退");
  ok(replyTried && c2f.some((c) => c.url.endsWith("/open-apis/im/v1/messages?receive_id_type=chat_id")), "回复失败 → 回退 chat 发送");
}

// ---- onStop:关 ws、清心跳,零悬空句柄 ----
{
  const before = sock.sent.length;
  calls.stops[0]();
  await new Promise((r) => setTimeout(r, 30));
  ok(sock.closed, "onStop → ws.close()");
  ok(sock.sent.length === before, "onStop → 心跳定时器清掉(不再发帧)");
}

finish();
