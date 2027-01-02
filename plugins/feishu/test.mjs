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
  const cardContent = body.msg_type === "interactive" ? JSON.parse(body.content).body?.elements?.[0]?.content : JSON.parse(body.content).text;
  ok(cardContent === "回复 [REDACTED]", "出站脱敏(原文零泄漏)");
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

// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡(既有出站函数无编辑面=降级新消息)/ worker 报告并卡 / turn 错误态
{
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const { fetch: cf, calls: ccalls } = mockFetch((call) => {
    if (call.url.endsWith("/callback/ws/endpoint")) return res(200, { code: 0, data: { URL: WS_URL, ClientConfig: { PingInterval: 120, ReconnectInterval: 120, ReconnectNonce: 0 } } });
    if (call.url.endsWith("/tenant_access_token/internal")) return res(200, { code: 0, tenant_access_token: "tt-3", expire: 7200 });
    return res(200, { code: 0, msg: "ok", data: {} });
  });
  const { factory: fw } = makeFakeWs();
  const cardApi = makeApi({ secrets: [SECRET], env: { FEISHU_APP_ID: "aid", FEISHU_APP_SECRET: "asec", BRIDGE_AUTH: undefined } });
  setup(cardApi.api, { fetch: cf, ws_factory: fw });
  await flush();
  const ch = cardApi.calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url.includes("/open-apis/im/v1/messages")).map((c) => { const b = JSON.parse(c.body); if (b.msg_type === "interactive") { const card = JSON.parse(b.content); return card.body?.elements?.[0]?.content ?? ""; } return JSON.parse(b.content).text; });
  const key = "feishu:oc-card";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === true && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false && typeof ch.stream === "function", `⑥caps 能力位显式声明 + stream 实现在位:${JSON.stringify(ch.caps)}`);
  await ch.send("oc-card", {
    version: 1,
    format: "report",
    docId: "d1",
    sessionKey: key,
    final: true,
    blocks: [
      { type: "Text", id: "body", text: `干完了 ${SECRET}` },
      { type: "KeyValue", id: "kv", items: [{ key: "状态", value: "ready" }] },
      { type: "ToolTrace", id: "tt", entries: [{ tool: "shell", ok: true, durationMs: 123 }, { tool: "web", ok: false, durationMs: null }] },
    ],
  }, { sessionKey: key });
  const first = texts().at(-1) ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  ok(first.includes("[REDACTED]") && !first.includes(SECRET), "⑥整份文档过 api.redact(零明文泄漏)");
  // ⑦ 发后不可编辑 → 同 sessionKey 后续快照=新消息承载整份文档
  await ch.send("oc-card", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(texts().length === 2, "⑦同 sessionKey 后续快照=新消息承载整份文档(无编辑面仍出站)");
  ok((texts().at(-1) ?? "").includes("改主意了"), "⑦第二份文档含新正文");
  // ⑧ worker 报告并卡:两份同 sessionKey → 降级型最后一张新消息含全部报告段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: "feishu:oc-card", ok: true });
  await settle();
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: "feishu:oc-card", ok: true });
  await settle();
  ok(texts().length === 4, "⑧两份报告各走出站一条(第一份不吞,降级型逐条投递)");
  const merged = texts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告:最后一张消息含全部两段");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("oc-err", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "feishu:oc-err",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = texts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("StreamProviderError") && errDoc.includes("boom"), "⑨错误态显式渲染(不空文档)");
  ok(errDoc.includes("**错误**(StreamProviderError): boom"), "⑨错误行显式 kind: message(不静默)");
  // ⑩ stream 实时面:整份快照 upsert(发后不可编辑 → 有变快照各发新消息,同文跳过)
  const snap = (text, final = false) => ({ version: 1, format: "report", docId: "live1", sessionKey: "feishu:oc-stream", final, blocks: [{ type: "Text", id: "body", text }] });
  const beforeStream = texts().length;
  await ch.stream(
    "oc-stream",
    (async function* () {
      yield snap("第一版");
      yield snap("第一版");
      yield snap("第二版");
      yield snap("终稿", true);
    })(),
    { sessionKey: "feishu:oc-stream" },
  );
  const streamed = texts().slice(beforeStream);
  ok(streamed.length === 3 && streamed[0].includes("第一版") && streamed[1].includes("第二版") && streamed[2].includes("终稿"), `⑩stream 整份快照逐变投递(同文跳过):${streamed.length} 条`);
}

// ⑪ issue#25 footer:doc.context / opts.context → 文本卡正文末行(模型/路由/票/上下文/花费),8000 截断之前;无原料一行不出
{
  const { fetch: ff, calls: ffcalls } = mockFetch((call) => {
    if (call.url.endsWith("/callback/ws/endpoint")) return res(200, { code: 0, data: { URL: WS_URL, ClientConfig: { PingInterval: 120, ReconnectInterval: 120, ReconnectNonce: 0 } } });
    if (call.url.endsWith("/tenant_access_token/internal")) return res(200, { code: 0, tenant_access_token: "tt-f", expire: 7200 });
    return res(200, { code: 0, msg: "ok", data: {} });
  });
  const { factory: fws } = makeFakeWs();
  const fApi = makeApi({ secrets: [SECRET], env: { FEISHU_APP_ID: "aid", FEISHU_APP_SECRET: "asec", BRIDGE_AUTH: undefined } });
  setup(fApi.api, { fetch: ff, ws_factory: fws });
  await flush();
  const ch = fApi.calls.channels[0];
  const lastCard = () => {
    const c = ffcalls.filter((x) => x.url.includes("/open-apis/im/v1/messages")).at(-1);
    if (!c) return "";
    const b = JSON.parse(c.body);
    if (b.msg_type === "interactive") { const card = JSON.parse(b.content); return card.body?.elements?.[0]?.content ?? ""; }
    return JSON.parse(b.content).text;
  };
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const footerLine = "— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020";
  await ch.send("oc-footer", {
    version: 1,
    format: "report",
    docId: "f1",
    sessionKey: "feishu:oc-footer",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "带 footer 的正文" }],
    context: ctx,
  });
  const card = lastCard();
  ok(
    card.includes("带 footer 的正文") && card.includes("deepseek/deepseek-c") && card.includes("(router)") && card.includes("票 tkt-42") && card.includes("150→30") && card.includes("¥"),
    "⑪doc.context → 文本卡正文同时含模型 id/(router)/票/150→30/¥",
  );
  ok(card.endsWith(`\n\n${footerLine}`), "⑪footer 是卡片正文末行(8000 截断之前入正文,同一次 redact)");
  await ch.send("oc-footer", "纯文本回复", { context: ctx });
  ok(lastCard() === `纯文本回复\n\n${footerLine}`, "⑪纯文本回复走 opts.context 同样出 footer");
  // 无 context:doc 与纯文本都不出 footer(无原料不渲染)
  await ch.send("oc-footer", { version: 1, format: "report", docId: "f2", sessionKey: "feishu:oc-footer", final: true, blocks: [{ type: "Text", id: "body", text: "无 footer 正文" }] });
  const docNoCtx = lastCard();
  await ch.send("oc-footer", "无 footer 纯文本");
  const textNoCtx = lastCard();
  ok(docNoCtx.includes("无 footer 正文") && !docNoCtx.includes("— 模型 ") && textNoCtx === "无 footer 纯文本", "⑪无 context → 不出 footer(doc 与纯文本均无 — 模型 )");
  // 超 28000:footer 已在正文末行,截断沿用 28000 上限并带显式 … 标记(不静默;飞书卡片 30KB 限制)
  await ch.send("oc-long", { version: 1, format: "report", docId: "f3", sessionKey: "feishu:oc-long", final: true, blocks: [{ type: "Text", id: "body", text: "长".repeat(30000) }], context: ctx });
  const longCard = lastCard();
  ok(longCard.length === 28000 && longCard.endsWith("…"), "⑪超 28000 截断带显式 … 标记(非静默截断)");
}
finish();
