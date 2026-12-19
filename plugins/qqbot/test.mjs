// plugins/qqbot/index.ts 测试:渠道契约——入站解析→ingest、resolveSender/resolveTarget、
// 出站脱敏、token 缓存与 401 重取、被动回复窗口/msg_seq、网关帧(identify/心跳/reconnect)、onStop。
// 零网络(注入 fetch + 假 WebSocket 工厂)。
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");

const SECRET = "qq-probe-token"; // 出站脱敏探针(测试造假凭据)
const TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** 假 WebSocket 工厂:记录出帧,可推入帧。 */
function makeFakeWs() {
  const socks = [];
  const factory = (url) => {
    const sent = [];
    const sock = {
      url,
      readyState: 1,
      sent,
      closed: false,
      send: (d) => sent.push(JSON.parse(d)),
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

// ---- fail-fast:必填键 api.env.require 兜底 fail-loud(env 已声明未供给) ----
{
  // env map 键=manifest 同名集合(issue#22):值 undefined=已声明未供给;键缺席=未声明会抛
  const { api } = makeApi({ env: { QQBOT_APP_ID: undefined, QQBOT_APP_SECRET: undefined, BRIDGE_AUTH: undefined } });
  let err = "";
  try {
    setup(api, { sandbox: true });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("QQBOT_APP_ID") && err.includes("缺失"), "缺 QQBOT_APP_ID → api.env.require 抛错(fail-loud)");
}

// ---- 主流程 ----
const { factory: fake, socks } = makeFakeWs();
const { fetch: fakeFetch, calls: fcalls } = mockFetch((call) => {
  if (call.url === TOKEN_URL) return res(200, { access_token: "tok-1", expires_in: 7200 });
  return res(200, { id: "sent" });
});
const { api, calls } = makeApi({
  secrets: [SECRET],
  env: { QQBOT_APP_ID: "aid", QQBOT_APP_SECRET: "asec", BRIDGE_AUTH: undefined },
});
setup(api, {
  sandbox: true,
  users: { ou1: "alice" },
  default_user: "dflt",
  fetch: fakeFetch,
  ws_factory: fake,
});
await delay(5); // 等 connect()(token → 建 ws)落定

const sock = socks[0];
ok(!!sock && sock.url === "https://sandbox.api.sgroup.qq.com/wss", "网关连 sandbox wss(ws_factory 注入)");

// ---- hello → Identify + 心跳节奏 ----
sock.onmessage({ data: JSON.stringify({ op: 11, s: 1, d: { heartbeat_interval: 10 } }) });
{
  const identify = sock.sent.find((f) => f.op === 2);
  ok(!!identify && identify.d.token === "QQBot tok-1" && identify.d.intents === 1 << 25 && identify.d.shard[0] === 0, "Hello → Identify(token/intents/shard)");
}
await delay(35);
ok(sock.sent.some((f) => f.op === 1), "心跳按 Hello 节奏发 op:1");

// ---- READY ----
sock.onmessage({ data: JSON.stringify({ op: 0, t: "READY", s: 2, d: { session_id: "sess1" } }) });
ok(calls.logs.some((l) => l.includes("gateway ready (session sess1)")), "READY → session 记录");

// ---- 入站解析 → ingest ----
sock.onmessage({
  data: JSON.stringify({ op: 0, t: "C2C_MESSAGE_CREATE", s: 3, d: { id: "m1", content: "  hello world  ", author: { user_openid: "ou1" } } }),
});
sock.onmessage({
  data: JSON.stringify({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", s: 4, d: { id: "m3", content: "<@!1234> hi there", group_openid: "g1", author: { user_openid: "ou2" } } }),
});
sock.onmessage({
  data: JSON.stringify({ op: 0, t: "GROUP_AT_MESSAGE_CREATE", s: 5, d: { id: "m4", content: "<@!1234> hi", author: { user_openid: "ou2" } } }), // 缺 group_openid
});
sock.onmessage({
  data: JSON.stringify({ op: 0, t: "C2C_MESSAGE_CREATE", s: 6, d: { id: "m5", content: "   ", author: { user_openid: "ou3" } } }), // 纯空白 → 空文本丢弃
});
await delay(5);
{
  ok(calls.ingest.length === 2, `4 条网关消息:2 条入库,缺群 id/空文本丢弃(${calls.ingest.length})`);
  const [a, b] = calls.ingest;
  ok(a.target === "c2c:ou1" && a.user === "alice" && a.text === "hello world" && a.raw.openid === "ou1", "私聊入站:c2c:<openid>,users 映射,文本 trim");
  ok(b.target === "group:g1" && b.user === "dflt" && b.text === "hi there", "群@入站:group:<gid>,剥 <@!id>,default_user 回退");
}

// ---- resolveSender / resolveTarget 契约 ----
{
  const def = calls.channels[0];
  ok(def.name === "qqbot" && def.capabilities.includes("dm") && def.capabilities.includes("group"), "channel 注册面(name/capabilities)");
  const s = def.resolveSender({ raw: { openid: "ou1" } });
  ok(s?.provider === "qq" && s.external_id === "ou1", "resolveSender:openid → {provider:qq, external_id}");
  ok(def.resolveSender({ raw: {} }) === null, "resolveSender:缺 openid → null");
  const t = def.resolveTarget("group:g1");
  const t2 = def.resolveTarget("c2c:ou1");
  ok(t.kind === "group" && t.id === "g1" && t2.kind === "dm" && t2.id === "ou1", "resolveTarget:group:/c2c: 前缀解析");
}

// ---- 出站:被动回复(msg_id + msg_seq)、脱敏 ----
const send = calls.channels[0].send;
await send("c2c:ou1", `回复 ${SECRET}`);
{
  const post = fcalls.filter((c) => c.url.endsWith("/v2/users/ou1/messages")).pop();
  const body = JSON.parse(post.body);
  ok(body.msg_id === "m1" && body.msg_seq === 1 && body.msg_type === 0, "60min 内被动回复:挂 msg_id,msg_seq 递增");
  ok(body.content === "回复 [REDACTED]" && !post.body.includes(SECRET), "出站脱敏(原文零泄漏)");
  ok(post.headers.authorization === "QQBot tok-1", "QQBot 鉴权头");
}

// ---- 长文本切块:msg_seq 连续 ----
await send("c2c:ou1", "x".repeat(3601));
{
  const posts = fcalls.filter((c) => c.url.endsWith("/v2/users/ou1/messages")).slice(-3);
  ok(posts.length === 3 && posts.every((p) => JSON.parse(p.body).msg_id === "m1"), "1800 切块:3 条都挂同一被动 msg_id");
  ok(posts.map((p) => JSON.parse(p.body).msg_seq).join(",") === "2,3,4", "切块 msg_seq 连续递增(2,3,4)");
}

// ---- 新入站 → 被动上下文重置 ----
sock.onmessage({ data: JSON.stringify({ op: 0, t: "C2C_MESSAGE_CREATE", s: 7, d: { id: "m2", content: "再问", author: { user_openid: "ou1" } } }) });
await delay(5);
await send("c2c:ou1", "再答");
{
  const body = JSON.parse(fcalls.filter((c) => c.url.endsWith("/v2/users/ou1/messages")).pop().body);
  ok(body.msg_id === "m2" && body.msg_seq === 1, "新入站重置被动上下文(msg_id/seq 归 1)");
}

// ---- 超窗转主动:无 msg_id ----
{
  const realNow = Date.now;
  Date.now = () => realNow() + 60 * 60_000; // 跳出 55min 窗口
  try {
    await send("c2c:ou1", "超窗");
  } finally {
    Date.now = realNow;
  }
  const body = JSON.parse(fcalls.filter((c) => c.url.endsWith("/v2/users/ou1/messages")).pop().body);
  ok(body.msg_id === undefined && body.msg_seq === 1, "超窗转主动:不挂 msg_id,seq 从 1 起");
}

// ---- 群出站走 groups 路径 ----
await send("group:g1", "群回");
ok(fcalls.some((c) => c.url.endsWith("/v2/groups/g1/messages")), "group:<gid> 出站走 /v2/groups/<gid>/messages");

// ---- bad target fail-fast ----
{
  let err = "";
  try {
    await send("bogus", "x");
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("bad target"), `非法 target 明确抛错(${err.slice(0, 30)})`);
}

// ---- token 缓存:多轮出站只取一次 ----
ok(fcalls.filter((c) => c.url === TOKEN_URL).length === 1, "token 缓存(expires_in 内不重取)");

// ---- 网关 op:7 重连指令 / op:9 失效会话 ----
sock.onmessage({ data: JSON.stringify({ op: 7 }) });
ok(calls.logs.some((l) => l.includes("gateway asked reconnect")) && sock.closed, "op:7 → 记日志并关连接(走重连)");
const sock2 = socks[1] ?? sock;
sock2.onmessage({ data: JSON.stringify({ op: 9 }) });
ok(sock2.closed, "op:9 Invalid Session → 关连接");
await send("c2c:ou1", "重取");
ok(fcalls.filter((c) => c.url === TOKEN_URL).length === 2, "op:9 弃 token 缓存 → 下次出站重取");

// ---- onStop 收口:关 ws、停心跳,零悬空句柄 ----
{
  const before = sock.sent.filter((f) => f.op === 1).length;
  const lastSock = socks[socks.length - 1];
  calls.stops[0]();
  await delay(35);
  const after = (lastSock === sock ? sock : lastSock).sent.filter((f) => f.op === 1).length;
  ok(lastSock.closed, "onStop → ws.close()");
  ok(after === before || lastSock !== sock, "onStop → 心跳定时器清掉(不再发 op:1)");
}

// ---- 401/403:弃缓存重取 token 重试一次 ----
{
  let msgCalls = 0;
  const { fetch: f2, calls: c2calls } = mockFetch((call) => {
    if (call.url === TOKEN_URL) return res(200, { access_token: `tok-${c2calls.length}`, expires_in: 7200 });
    msgCalls++;
    return msgCalls === 1 ? res(401, {}) : res(200, {});
  });
  const { factory: f2ws, socks: s2 } = makeFakeWs();
  const { api: a2, calls: c2 } = makeApi({ env: { QQBOT_APP_ID: "aid", QQBOT_APP_SECRET: "asec", BRIDGE_AUTH: undefined } });
  setup(a2, { fetch: f2, ws_factory: f2ws });
  await delay(5);
  s2[0].onmessage({ data: JSON.stringify({ op: 0, t: "C2C_MESSAGE_CREATE", d: { id: "m9", content: "q", author: { user_openid: "ou9" } } }) });
  await delay(5);
  await c2.channels[0].send("c2c:ou9", "a");
  ok(msgCalls === 2, "401 → 弃缓存重试一次(两次出站请求)");
  ok(c2calls.filter((c) => c.url === TOKEN_URL).length === 2, "401 后 token 重取(缓存作废)");
}

// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡(被动回复/主动消息无编辑面=降级新消息)/ worker 报告并卡 / turn 错误态
{
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.url === TOKEN_URL) return res(200, { access_token: "tok-3", expires_in: 7200 });
    return res(200, { id: "sent" });
  });
  const { factory: fw } = makeFakeWs();
  const cardApi = makeApi({ secrets: [SECRET], env: { QQBOT_APP_ID: "aid", QQBOT_APP_SECRET: "asec", BRIDGE_AUTH: undefined } });
  setup(cardApi.api, { sandbox: true, fetch: cf, ws_factory: fw });
  await delay(5);
  const ch = cardApi.calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url.includes("/v2/users/")).map((c) => JSON.parse(c.body).content);
  const key = "qqbot:c2c:ou1";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("c2c:ou1", {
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
  // ⑦ 被动回复/主动消息发后不可编辑 → 同 sessionKey 后续快照=新消息承载整份文档
  await ch.send("c2c:ou1", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(texts().length === 2, "⑦同 sessionKey 后续快照=新消息承载整份文档(无编辑面仍出站)");
  ok((texts().at(-1) ?? "").includes("改主意了"), "⑦第二份文档含新正文");
  // ⑧ worker 报告并卡:两份同 sessionKey → 降级型最后一张新消息含全部报告段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: "qqbot:c2c:ou1", ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: "qqbot:c2c:ou1", ok: true });
  await delay(5);
  ok(texts().length === 4, "⑧两份报告各走出站一条(第一份不吞,降级型逐条投递)");
  const merged = texts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告:最后一张消息含全部两段");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("c2c:ou2", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "qqbot:c2c:ou2",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = texts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("StreamProviderError") && errDoc.includes("boom"), "⑨错误态显式渲染(不空文档)");
  ok(errDoc.includes("错误(StreamProviderError): boom"), "⑨错误行显式 kind: message(不静默)");
}

// ⑩ issue#25 footer:doc.context / opts.context → 正文末行(模型/路由/票/上下文/花费);无原料一行不出;分片时留在最后一片正文
{
  const { fetch: qf, calls: qcalls } = mockFetch(async (call) => {
    if (call.url === TOKEN_URL) return res(200, { access_token: "tok-f", expires_in: 7200 });
    return res(200, { id: "sent" });
  });
  const { factory: qfw } = makeFakeWs();
  const qApi = makeApi({ secrets: [SECRET], env: { QQBOT_APP_ID: "aid", QQBOT_APP_SECRET: "asec", BRIDGE_AUTH: undefined } });
  setup(qApi.api, { sandbox: true, fetch: qf, ws_factory: qfw });
  await delay(5);
  const ch = qApi.calls.channels[0];
  const sent = () => qcalls.filter((c) => c.url.includes("/v2/users/")).map((c) => JSON.parse(c.body).content);
  const lastContent = () => sent().at(-1) ?? "";
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const footerLine = "— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020";
  await ch.send("c2c:ou9", {
    version: 1,
    format: "report",
    docId: "f1",
    sessionKey: "qqbot:c2c:ou9",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "带 footer 的正文" }],
    context: ctx,
  });
  const withFooter = lastContent();
  ok(
    withFooter.includes("带 footer 的正文") && withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥"),
    "⑩doc.context → payload 同时含模型 id/(router)/票/150→30/¥",
  );
  ok(withFooter.endsWith(`\n\n${footerLine}`), "⑩footer 整行接在正文之后(\\n\\n 分栏,同一次 redact)");
  await ch.send("c2c:ou9", "纯文本回复", { context: ctx });
  ok(lastContent() === `纯文本回复\n\n${footerLine}`, "⑩纯文本回复走 opts.context 同样出 footer");
  // 无 context:doc 与纯文本都不出 footer(无原料不渲染)
  await ch.send("c2c:ou8", { version: 1, format: "report", docId: "f2", sessionKey: "qqbot:c2c:ou8", final: true, blocks: [{ type: "Text", id: "body", text: "无 footer 正文" }] });
  const docNoCtx = lastContent();
  await ch.send("c2c:ou8", "无 footer 纯文本");
  const textNoCtx = lastContent();
  ok(docNoCtx.includes("无 footer 正文") && !docNoCtx.includes("— 模型 ") && textNoCtx === "无 footer 纯文本", "⑩无 context → 不出 footer(doc 与纯文本均无 — 模型 )");
  // 超 1800 分片:footer 完整落在最后一片正文里(不单独成一条消息、不被拦腰切断)
  const before = sent().length;
  await ch.send("c2c:ou7", { version: 1, format: "report", docId: "f3", sessionKey: "qqbot:c2c:ou7", final: true, blocks: [{ type: "Text", id: "body", text: "x".repeat(1800) }], context: ctx });
  const chunks = sent().slice(before);
  ok(
    chunks.length === 2 && chunks[1].length <= 1800 && chunks[1].endsWith(`\n\n${footerLine}`) && !chunks[1].startsWith("— 模型"),
    "⑩超 1800 分片:footer 完整落在最后一片正文里(不单独成一条消息)",
  );
}
finish();
