// plugins/slack.ts 测试:签名验真(错签/过期时间戳 401)、url_verification、私聊/群聊入站过滤、
// 陌生人 Pairing 认领、脱敏、onStop。零网络。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/slack.ts");

const SECRET = "huntr2-beef"; // 出站脱敏探针
const SIGNING = "slack-sign-sec";
const BOT_TOKEN = "xoxb-secret";

const signSlack = (ts, rawBody) => `v0=${createHmac("sha256", SIGNING).update(`v0:${ts}:${rawBody}`).digest("hex")}`;

// —— 注入 fetch:slack API + daemon 认领面 ——
const state = { identities: [], listFail: false };
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  const body = call.body ? JSON.parse(call.body) : {};
  if (call.url.includes("/v1/admin/identity")) {
    if (body.op === "list") {
      if (state.listFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, identities: state.identities });
    }
    return res(200, { ok: true, code: "CODE123", expiresTs: "2026-12-16T12:00:00.000Z" });
  }
  return res(200, { ok: true, ok2: true });
});

const { api, calls } = makeApi({
  secrets: [SECRET],
  env: { SLACK_BOT_TOKEN: BOT_TOKEN, SLACK_SIGNING_SECRET: SIGNING, COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  allow_users: ["U-ALLOW"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const ev = calls.http.find((h) => h.path === "events");
ok(ev?.method === "POST", "挂出 POST events 路由");

async function fire(payload, { ts, sig } = {}) {
  const rawBody = JSON.stringify(payload);
  const t = ts ?? String(Math.floor(Date.now() / 1000));
  const { req, res: r, url, sent } = makeReqRes({
    method: "POST",
    url: "/events",
    body: rawBody,
    headers: { "x-slack-request-timestamp": t, "x-slack-signature": sig ?? signSlack(t, rawBody) },
  });
  await ev.handler(req, r, url);
  return sent;
}

// ① 验签失败 401:错签名 / 过期时间戳(签名对但 |now-ts|>300s)/ 缺签名头
{
  ok((await fire({ type: "event_callback", event: {} }, { sig: "v0=deadbeef" })).status === 401, "①错 X-Slack-Signature → 401");
  const stale = String(Math.floor(Date.now() / 1000) - 400);
  const rawBody = JSON.stringify({ type: "event_callback", event: {} });
  ok(
    (await fire(JSON.parse(rawBody), { ts: stale, sig: signSlack(stale, rawBody) })).status === 401,
    "①时间戳过期(>300s)→ 401(即使签名正确)",
  );
  {
    const rawBody2 = JSON.stringify({ type: "event_callback", event: {} });
    const t = String(Math.floor(Date.now() / 1000));
    const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/events", body: rawBody2, headers: { "x-slack-request-timestamp": t } });
    await ev.handler(req, r, url);
    ok(sent.status === 401, "①缺签名头 → 401");
  }
  ok(calls.ingest.length === 0, "①验签失败不 ingest");
}

// url_verification challenge 回显
{
  const sent = await fire({ type: "url_verification", challenge: "ch-123" });
  ok(sent.status === 200 && sent.body === '{"challenge":"ch-123"}', "url_verification → 200 {challenge}");
}

// ② 私聊(channel_type "im")→ ingest dm:<channel>
{
  const sent = await fire({
    type: "event_callback",
    event: { type: "message", user: "U-ALLOW", channel: "D1", channel_type: "im", text: "hello" },
  });
  ok(sent.status === 200 && sent.body === "{}", "②event_callback 处理完 200 {}");
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:D1" && ing.user === "U-ALLOW" && ing.text === "hello", "②私聊 message → ingest dm:<channel>");
}

// 陌生人私聊 → 不 ingest + 一次性认领码话术
{
  const before = calls.ingest.length;
  await fire({ type: "event_callback", event: { type: "message", user: "U-STRANGER", channel: "D2", channel_type: "im", text: "hi" } });
  ok(calls.ingest.length === before, "陌生人私聊绝不 ingest");
  const out = fcalls.find((c) => c.url.includes("chat.postMessage") && c.body?.includes('"D2"'));
  const msg = out ? JSON.parse(out.body).text : "";
  ok(msg.includes("认领码 CODE123") && msg.includes("cospi identity bind CODE123"), "陌生人回认领码话术(含 code/bind 命令)");
  ok(calls.submit.length === 0, "陌生人不静默映射/派单(submit 零调用)");
}

// 绑定后 → 放行 ingest
{
  state.identities = [{ provider: "slack", external_id: "U-BOUND", person_id: "p1" }];
  await fire({ type: "event_callback", event: { type: "message", user: "U-BOUND", channel: "D3", channel_type: "im", text: "bound says" } });
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:D3" && ing.text === "bound says", "绑定后放行 ingest");
}

// daemon 失败 → fail-closed
{
  state.listFail = true;
  const before = calls.ingest.length;
  await fire({ type: "event_callback", event: { type: "message", user: "U-FAIL", channel: "D4", channel_type: "im", text: "help" } });
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const out = fcalls.filter((c) => c.url.includes("chat.postMessage") && c.body?.includes('"D4"')).at(-1);
  const msg = out ? JSON.parse(out.body).text : "";
  ok(msg.includes("拒绝") && msg.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// 群聊过滤:无触发忽略、app_mention/触发词命中才 ingest(剥词);bot_id 忽略
{
  const before = calls.ingest.length;
  await fire({ type: "event_callback", event: { type: "message", user: "U1", channel: "C1", channel_type: "channel", text: "纯闲聊" } });
  ok(calls.ingest.length === before, "群聊无触发不 ingest");

  await fire({
    type: "event_callback",
    event: { type: "message", user: "U1", channel: "C1", channel_type: "channel", subtype: "app_mention", text: "帮忙看下" },
  });
  const ing1 = calls.ingest.at(-1);
  ok(ing1?.target === "group:C1" && ing1.text === "帮忙看下", "群聊 app_mention → ingest group:<channel>");

  await fire({ type: "event_callback", event: { type: "message", user: "U1", channel: "C1", channel_type: "channel", text: "/cospi 干活" } });
  const ing2 = calls.ingest.at(-1);
  ok(ing2?.target === "group:C1" && ing2.text === "干活", "群聊触发词命中 → ingest 且剥词");

  await fire({
    type: "event_callback",
    event: { type: "message", user: "BOT1", channel: "C1", channel_type: "channel", subtype: "app_mention", bot_id: "B1", text: "机器人消息" },
  });
  ok(calls.ingest.at(-1) === ing2, "bot_id 存在忽略不 ingest");
}

// —— 消息级去重(markSeen):同投递字节级重放 → 零重复 ingest、应答语义不变 ——
{
  const before = calls.ingest.length;
  const payload = { type: "event_callback", event_id: "Ev-DEDUP-1", event: { type: "message", user: "U-ALLOW", channel: "D9", channel_type: "im", text: "重放探针" } };
  const t = String(Math.floor(Date.now() / 1000));
  const sig = signSlack(t, JSON.stringify(payload));
  const sent1 = await fire(payload, { ts: t, sig });
  ok(sent1.status === 200 && sent1.body === "{}" && calls.ingest.length === before + 1, "带 event_id 投递正常 200 {} 且 ingest");
  ok(calls.ingest.at(-1)?.raw?.event_id === "Ev-DEDUP-1", "去重键 event_id 透传进 raw.event_id");
  const sent2 = await fire(payload, { ts: t, sig });
  ok(sent2.status === 200 && sent2.body === "{}", "同投递字节级重放仍 200 {}(应答语义不变)");
  ok(calls.ingest.length === before + 1, "同投递字节级重放零重复 ingest");
}

// 去重键退化:event_id 缺失 → event_ts+ts 兜底(同样透传 raw.event_id)
{
  const before = calls.ingest.length;
  const payload = {
    type: "event_callback",
    event: { type: "message", user: "U-ALLOW", channel: "D10", channel_type: "im", text: "退化键探针", event_ts: "1700000000.000100", ts: "1700000000.000200" },
  };
  const t = String(Math.floor(Date.now() / 1000));
  const sig = signSlack(t, JSON.stringify(payload));
  await fire(payload, { ts: t, sig });
  ok(calls.ingest.length === before + 1 && calls.ingest.at(-1)?.raw?.event_id === "1700000000.000100+1700000000.000200", "event_id 缺失退化 event_ts+ts 并透传 raw.event_id");
  const sent = await fire(payload, { ts: t, sig });
  ok(sent.status === 200, "退化键重放仍 200(应答语义不变)");
  ok(calls.ingest.length === before + 1, "退化键重放同样零重复 ingest");
}

// seen 表 Map ≤512 淘汰最早:最早键逐出后重放视为新投递,最新键仍去重(上限契约)
{
  const before = calls.ingest.length;
  for (let i = 0; i < 513; i++) {
    await fire({ type: "event_callback", event_id: `Ev-BATCH-${i}`, event: { type: "message", user: "U-ALLOW", channel: "D-B", channel_type: "im", text: `批量-${i}` } });
  }
  ok(calls.ingest.length === before + 513, "513 条不同键投递全部 ingest(键互不相同)");
  await fire({ type: "event_callback", event_id: "Ev-BATCH-0", event: { type: "message", user: "U-ALLOW", channel: "D-B", channel_type: "im", text: "批量-0" } });
  ok(calls.ingest.length === before + 514, "淘汰最早键后重放视为新投递(seen 表 ≤512 淘汰最早)");
  await fire({ type: "event_callback", event_id: "Ev-BATCH-512", event: { type: "message", user: "U-ALLOW", channel: "D-B", channel_type: "im", text: "批量-512" } });
  ok(calls.ingest.length === before + 514, "最新键重放仍零重复 ingest(淘汰不破上限且不误伤新键)");
}

// ③ resolveSender / resolveTarget 无状态翻译
{
  const def = calls.channels[0];
  ok(def.name === "slack", "③channel name=slack");
  const s = def.resolveSender({ target: "dm:D1", user: "U-ALLOW", text: "x", raw: { user: "U-ALLOW" } });
  ok(s?.provider === "slack" && s?.external_id === "U-ALLOW", "③resolveSender: raw.user → provider=slack");
  ok(JSON.stringify(def.resolveTarget("dm:5")) === JSON.stringify({ kind: "dm", id: "5" }), "③resolveTarget dm:<id>");
  ok(JSON.stringify(def.resolveTarget("group:9")) === JSON.stringify({ kind: "group", id: "9" }), "③resolveTarget group:<id>");
}

// ④ 出站脱敏零泄漏
{
  await calls.channels[0].send("group:C1", `leak ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.includes("chat.postMessage")).at(-1);
  ok(out.headers.authorization === `Bearer ${BOT_TOKEN}`, "send 用 `Bearer <bot_token>` 鉴权头");
  const parsed = JSON.parse(out.body);
  ok(parsed.channel === "C1" && parsed.text === "leak [REDACTED]!", "④send 文本经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
}

// ⑤ onStop 干净退出
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛(句柄已清,无定时器/WS)");
}


// ⑥-⑨ issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string) / 同会话整份替换(chat.update) / worker 报告并卡 / 错误态
{
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const cardApi = makeApi({ secrets: [], env: { SLACK_BOT_TOKEN: BOT_TOKEN, SLACK_SIGNING_SECRET: SIGNING, COSPI_TOKEN: undefined } });
  let failUpdate = false;
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.url.includes("chat.postMessage")) return res(200, { ok: true, ts: "111.222" });
    if (failUpdate) return res(500, { ok: false });
    return res(200, { ok: true });
  });
  setup(cardApi.api, { fetch: cf });
  const ch = cardApi.calls.channels[0];
  const key = "slack:dm:C300";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === true && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false && typeof ch.stream === "function", `⑥caps 能力位显式声明 + stream 实现在位:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:C300", {
    version: 1,
    format: "report",
    docId: "d1",
    sessionKey: key,
    final: true,
    blocks: [
      { type: "Text", id: "body", text: "干完了" },
      { type: "KeyValue", id: "kv", items: [{ key: "状态", value: "ready" }] },
      { type: "ToolTrace", id: "tt", entries: [{ tool: "shell", ok: true, durationMs: 123 }, { tool: "web", ok: false, durationMs: null }] },
    ],
  }, { sessionKey: key });
  const first = ccalls.find((c) => c.url.includes("chat.postMessage"))?.body ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 同 (target,sessionKey) 后续快照=整份替换(chat.update 就地替换,不发散卡);更新失败→降级新消息
  await ch.send("dm:C300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  const edits = ccalls.filter((c) => c.url.includes("chat.update"));
  ok(edits.length === 1 && edits[0].body.includes("改主意了") && edits[0].body.includes("111.222"), "⑦同 sessionKey 后续快照=chat.update 整份替换(ts 就地替换)");
  ok(ccalls.filter((c) => c.url.includes("chat.postMessage")).length === 1, "⑦整份替换不散发卡(无第二条 postMessage)");
  failUpdate = true;
  await ch.send("dm:C300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "降级新消息" }] }, { sessionKey: key });
  const degraded = ccalls.filter((c) => c.url.includes("chat.postMessage")).at(-1)?.body ?? "";
  ok(ccalls.filter((c) => c.url.includes("chat.postMessage")).length === 2 && degraded.includes("降级新消息"), "⑦chat.update 失败→降级新消息(不吞错不失联)");
  failUpdate = false;
  // ⑧ worker 报告并卡:两份同 sessionKey → 整份替换含两段(不再散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await settle();
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await settle();
  const merged = ccalls.filter((c) => c.url.includes("chat.update")).at(-1)?.body ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并入同一 live 文档(整份替换含两段)");
  // ⑨ 错误态:doc.error 显式渲染(不空文档)
  await ch.send("dm:C301", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "slack:dm:C301",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = ccalls.filter((c) => c.url.includes("chat.postMessage")).at(-1)?.body ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
  // ⑩ stream 实时面:整份快照逐个 upsert 到同一消息(不逐 delta)
  const updateBefore = ccalls.filter((c) => c.url.includes("chat.update")).length;
  const snap = (text) => ({ version: 1, format: "report", docId: "live1", sessionKey: key, blocks: [{ type: "Text", id: "body", text }], final: false });
  await ch.stream("dm:C300", (async function* () { yield snap("流1"); yield snap("流2"); })(), { sessionKey: key });
  const streamedUpdates = ccalls.filter((c) => c.url.includes("chat.update"));
  ok(streamedUpdates.length === updateBefore + 2 && streamedUpdates.at(-1).body.includes("流2"), "⑩stream 整份快照逐个 upsert 到同一消息");
  // ⑪ #25 footer:doc.context 五事实进同一条消息正文末行(同一次 redact);无 context 不渲染空 footer;纯文本 opts.context 同渲染
  const fctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send("dm:C302", { version: 1, format: "report", docId: "f1", sessionKey: "slack:dm:C302", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx });
  const withFooter = JSON.parse(ccalls.filter((c) => c.url.includes("chat.postMessage") && c.body.includes('"C302"')).at(-1).body).text;
  ok(
    withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥"),
    "⑪渠道 footer:doc.context 五事实(模型/别名/票/上下文/花费)在正文末行且不单独成条",
  );
  await ch.send("dm:C303", { version: 1, format: "report", docId: "f2", sessionKey: "slack:dm:C303", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] });
  await ch.send("dm:C303", "纯文本无 context", { sessionKey: "slack:dm:C303" });
  const noFooter = ccalls.filter((c) => c.url.includes("chat.postMessage") && c.body.includes('"C303"')).map((c) => JSON.parse(c.body).text);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ")), "⑪无 context(doc/纯文本)→ 不渲染 footer(无 `— 模型 ` 段)");
  await ch.send("dm:C304", "纯文本带 context", { sessionKey: "slack:dm:C304", context: fctx });
  const textFooter = JSON.parse(ccalls.filter((c) => c.url.includes("chat.postMessage") && c.body.includes('"C304"')).at(-1).body).text;
  ok(textFooter.endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪纯文本支路:opts.context → 同一行 footer 接在回复末尾");
  // stream 面:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer
  await ch.stream("dm:C305", (async function* () {
    yield { version: 1, format: "report", docId: "live2", sessionKey: "slack:dm:C305", final: false, blocks: [{ type: "Text", id: "body", text: "中间快照" }] };
    yield { version: 1, format: "report", docId: "live2", sessionKey: "slack:dm:C305", final: true, blocks: [{ type: "Text", id: "body", text: "终稿快照" }], context: fctx };
  })(), { sessionKey: "slack:dm:C305" });
  const streamPayloads = ccalls.filter((c) => (c.url.includes("chat.postMessage") || c.url.includes("chat.update")) && c.body.includes('"C305"')).map((c) => JSON.parse(c.body).text);
  ok(streamPayloads.length === 2 && !streamPayloads[0].includes("— 模型 ") && streamPayloads[1].endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪stream:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer");
}

finish();
