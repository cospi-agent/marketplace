// plugins/line.ts 测试:X-Line-Signature 验签、被动 reply 优先/超窗 push、消息去重、群/房间触发词门控、
// 陌生人 Pairing 认领(fail-closed)、出站脱敏、onStop。零网络。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/line.ts");

const SECRET = "line-probe-SECRET"; // 出站脱敏探针(出现在待发文本里)
const CH_ACCESS = "ch-access-XYZ";
const CH_SECRET = "ch-secret-ABC";

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}
function sign(raw) {
  return createHmac("sha256", CH_SECRET).update(raw, "utf8").digest("base64");
}

// —— 注入 fetch:LINE reply/push 出站 + daemon 认领面 ——
const state = { identities: [], listFail: false, issueFail: false };
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  const body = call.body ? JSON.parse(call.body) : {};
  if (call.url.includes("/v1/admin/identity")) {
    if (body.op === "list") {
      if (state.listFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, identities: state.identities });
    }
    if (body.op === "issue") {
      if (state.issueFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, code: "CODE123", expiresTs: "2026-12-16T12:00:00.000Z" });
    }
  }
  return res(200, { ok: true });
});

const { api, calls } = makeApi({
  secrets: [SECRET],
  // env map 键=manifest 同名集合(issue#22):值 undefined=已声明未供给;键缺席=未声明会抛
  env: {
    LINE_CHANNEL_SECRET: CH_SECRET,
    LINE_CHANNEL_ACCESS_TOKEN: CH_ACCESS,
    COSPI_TOKEN: "daemon-tok",
  },
});
setup(api, {
  allow_users: ["U200"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const wh = calls.http.find((h) => h.path === "webhook" && h.method === "POST");
ok(!!wh, "挂出 POST webhook 路由");

async function fire(payload, sig) {
  const raw = JSON.stringify(payload);
  const { req, res: r, url, sent } = makeReqRes({
    method: "POST",
    url: "/webhook",
    body: raw,
    headers: sig !== undefined ? { "x-line-signature": sig } : {},
  });
  await wh.handler(req, r, url);
  return sent;
}
const ev = (id, userId, text, replyToken, sourceExtra = {}) => ({
  type: "message",
  replyToken,
  timestamp: 1700000000000,
  message: { id, type: "text", text },
  source: { userId, ...sourceExtra },
});

// —— ① 验签失败 401 ——
{
  const before = calls.ingest.length;
  const sent = await fire({ events: [ev("m0", "U1", "hi", "rt0")] }, "aGVsbG8=");
  ok(sent.status === 401, "①错 X-Line-Signature → 401");
  const sent2 = await fire({ events: [ev("m0", "U1", "hi", "rt0")] }, undefined);
  ok(sent2.status === 401, "①缺签名头 → 401");
  ok(calls.ingest.length === before, "①验签失败不 ingest");
}

// —— ② 合法私聊入站 → ingest + 被动 reply(replyToken 用上)——
state.identities = [{ provider: "line", external_id: "U1", person_id: "pU1" }];
{
  const p = { events: [ev("m1", "U1", "hello", "rt1")] };
  const sent = await fire(p, sign(JSON.stringify(p)));
  ok(sent.status === 200 && sent.body === "{}", "②合法事件 → 200 {}");
  const ing = calls.ingest.at(-1);
  ok(!!ing && ing.target === "dm:U1" && ing.user === "U1" && ing.text === "hello", "②入站 ingest target=dm:<userId> user=userId text 原文");
}
{
  await calls.channels[0].send("dm:U1", "收到");
  const out = fcalls.find((c) => c.url.endsWith("/message/reply"));
  const parsed = out ? JSON.parse(out.body) : {};
  ok(parsed.replyToken === "rt1" && parsed.messages?.[0]?.text === "收到", "②被动回复:60s 窗口内走 replyMessage 且用上 replyToken");
  // replyToken 一次性:同 target 再发(无新事件)→ push
  await calls.channels[0].send("dm:U1", "再收一条");
  const pushed = fcalls.filter((c) => c.url.endsWith("/message/push")).at(-1);
  ok(!!pushed && JSON.parse(pushed.body).to === "U1", "②replyToken 一次性,用后同 target 回落 push");
}

// —— ⑦ message id 重放不重复 ingest ——
{
  const before = calls.ingest.length;
  const p = { events: [ev("m1", "U1", "hello", "rt1")] };
  await fire(p, sign(JSON.stringify(p)));
  ok(calls.ingest.length === before, "⑦同 message id 重放不重复 ingest");
}

// —— 超过被动回复窗口 → push ——
{
  const p = { events: [ev("m2", "U2", "ping", "rt2")] };
  await fire(p, sign(JSON.stringify(p)));
  const realNow = Date.now;
  Date.now = () => realNow() + 70_000;
  try {
    await calls.channels[0].send("dm:U2", "pong");
  } finally {
    Date.now = realNow;
  }
  const out = fcalls.filter((c) => c.url.endsWith("/message/push")).at(-1);
  const parsed = out ? JSON.parse(out.body) : {};
  ok(parsed.to === "U2" && parsed.messages?.[0]?.text === "pong" && !("replyToken" in parsed), "超过 60s 被动窗口改走 pushMessage");
}

// —— ③ resolveSender/resolveTarget + 群/房间触发词门控 ——
{
  const def = calls.channels[0];
  ok(def.name === "line", "③channel name=line");
  const s = def.resolveSender({ target: "dm:U1", user: "U1", text: "x", raw: { userId: "U1" } });
  ok(s?.provider === "line" && s?.external_id === "U1", "③resolveSender: raw.userId → provider=line");
  ok(JSON.stringify(def.resolveTarget("dm:7")) === JSON.stringify({ kind: "dm", id: "7" }), "③resolveTarget dm:<id>");
  ok(JSON.stringify(def.resolveTarget("group:8")) === JSON.stringify({ kind: "group", id: "8" }), "③resolveTarget group:<id>");
}
{
  const before = calls.ingest.length;
  const p = { events: [ev("m3", "U3", "纯闲聊", "rt3", { groupId: "G1" })] };
  await fire(p, sign(JSON.stringify(p)));
  ok(calls.ingest.length === before, "③群聊无触发词不 ingest");

  const p2 = { events: [ev("m4", "U3", "/cospi 分析一下", "rt4", { groupId: "G1" })] };
  await fire(p2, sign(JSON.stringify(p2)));
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "group:G1" && ing.text === "分析一下", "③群聊触发词命中 → ingest target=group:<groupId> 且剥词");

  const p3 = { events: [ev("m5", "U3", "/cospi 请看房间", "rt5", { roomId: "R1" })] };
  await fire(p3, sign(JSON.stringify(p3)));
  const ing2 = calls.ingest.at(-1);
  ok(ing2?.target === "group:R1" && ing2.text === "请看房间", "③房间 roomId → target=group:<roomId>");
}

// —— ⑥ 陌生人私聊:不 ingest + 被动回认领码;allow_users 直通;daemon 失败 fail-closed ——
{
  const before = calls.ingest.length;
  const p = { events: [ev("m6", "999", "hi stranger", "rt6")] };
  await fire(p, sign(JSON.stringify(p)));
  ok(calls.ingest.length === before, "⑥陌生人私聊绝不 ingest");
  const out = fcalls.filter((c) => c.url.endsWith("/message/reply") && c.body?.includes("认领码 CODE123"))[0];
  const parsed = out ? JSON.parse(out.body) : {};
  const text = parsed.messages?.[0]?.text ?? "";
  ok(text.includes("认领码 CODE123") && text.includes("cospi identity bind CODE123") && text.includes("2026-12-16T12:00:00.000Z"), "⑥陌生人回认领码话术(被动 reply,含 code/到期/bind 命令)");
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");
}
{
  const before = calls.ingest.length;
  const p = { events: [ev("m7", "U200", "allow me", "rt7")] };
  await fire(p, sign(JSON.stringify(p)));
  const ing = calls.ingest.at(-1);
  ok(calls.ingest.length === before + 1 && ing.target === "dm:U200" && ing.text === "allow me", "⑥allow_users 直接放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes('"U200"'));
  ok(daemonCalls.length === 0, "⑥allow_users 不打 daemon 认领面");
}
{
  state.listFail = true;
  const before = calls.ingest.length;
  const p = { events: [ev("m8", "400", "help", "rt8")] };
  await fire(p, sign(JSON.stringify(p)));
  ok(calls.ingest.length === before, "⑥daemon 不可达 fail-closed 不 ingest");
  const out = fcalls.filter((c) => c.url.endsWith("/message/reply") || c.url.endsWith("/message/push")).at(-1);
  const parsed = out ? JSON.parse(out.body) : {};
  const text = parsed.messages?.[0]?.text ?? "";
  ok(text.includes("拒绝") && text.includes("fail-closed"), "⑥daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// —— ④ 出站脱敏零泄漏 ——
{
  await calls.channels[0].send("dm:5", `password is ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.endsWith("/message/reply") || c.url.endsWith("/message/push")).at(-1);
  const parsed = JSON.parse(out.body);
  const text = parsed.messages?.[0]?.text ?? "";
  ok(text === "password is [REDACTED]!", "④send 文本经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
  ok(out.headers.authorization === `Bearer ${CH_ACCESS}`, "④出站 authorization 用 Bearer <channel_access_token>");
  ok(!JSON.stringify(out.headers).includes(SECRET), "④出站头不含脱敏探针明文");
}

// —— ⑤ onStop 干净退出 ——
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛");
}


// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡(line 无更新 API=降级新消息)/ worker 报告并卡 / turn 错误态
{
  const cardApi = makeApi({ secrets: [], env: { LINE_CHANNEL_SECRET: CH_SECRET, LINE_CHANNEL_ACCESS_TOKEN: CH_ACCESS, COSPI_TOKEN: undefined } });
  const { fetch: cf, calls: ccalls } = mockFetch(async () => res(200, {}));
  setup(cardApi.api, { fetch: cf });
  const ch = cardApi.calls.channels[0];
  const msgs = () => ccalls.filter((c) => c.url.includes("/v2/bot/message/"));
  const key = "line:dm:U300";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:U300", {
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
  const first = msgs().at(-1)?.body ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ line 无消息编辑面 → 同 sessionKey 后续快照=新消息承载整份文档(不改旧消息)
  await ch.send("dm:U300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(msgs().length === 2 && msgs().at(-1).body.includes("改主意了"), "⑦line 无编辑 API→同 sessionKey 后续快照=新消息承载整份文档(不改旧消息)");
  // ⑧ worker 报告并卡:两份同 sessionKey → 一张卡两段(降级型=最后一张新消息含全部段,不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: "line:dm:U300", ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: "line:dm:U300", ok: true });
  await delay(5);
  const merged = msgs().at(-1)?.body ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并成一张卡两段(最后一张新消息含全部段)");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("dm:U301", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "line:dm:U301",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = msgs().at(-1)?.body ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
}

// ⑩ #25 footer:doc.context / opts.context → 正文末行一行小字;无原料不渲染
{
  const footerApi = makeApi({ secrets: [], env: { LINE_CHANNEL_SECRET: CH_SECRET, LINE_CHANNEL_ACCESS_TOKEN: CH_ACCESS, COSPI_TOKEN: undefined } });
  const { fetch: ff, calls: ffcalls } = mockFetch(async () => res(200, {}));
  setup(footerApi.api, { fetch: ff });
  const ch = footerApi.calls.channels[0];
  const outTexts = () => ffcalls.filter((c) => c.url.includes("/v2/bot/message/")).map((c) => JSON.parse(c.body).messages?.[0]?.text ?? "");
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send(
    "dm:U400",
    { version: 1, format: "brief", docId: "f1", sessionKey: "line:dm:U400", final: true, blocks: [{ type: "Text", id: "body", text: "带上下文的回复" }], context: ctx },
    { sessionKey: "line:dm:U400" },
  );
  const withCtx = outTexts().at(-1) ?? "";
  ok(
    withCtx.includes("模型 deepseek/deepseek-c") &&
      withCtx.includes("(router)") &&
      withCtx.includes("票 tkt-42") &&
      withCtx.includes("150→30") &&
      withCtx.includes("¥0.0020") &&
      withCtx.indexOf("— 模型 ") > withCtx.indexOf("带上下文的回复"),
    "⑩带 context 的 doc → 正文末行 footer(模型/(router)/票/150→30/¥)",
  );
  await ch.send(
    "dm:U400",
    { version: 1, format: "brief", docId: "f2", sessionKey: "line:dm:U400", final: true, blocks: [{ type: "Text", id: "body", text: "无 context 文档" }] },
    { sessionKey: "line:dm:U400" },
  );
  const noCtx = outTexts().at(-1) ?? "";
  await ch.send("dm:U400", "纯文本无 footer");
  const plain = outTexts().at(-1) ?? "";
  ok(!noCtx.includes("— 模型 ") && plain === "纯文本无 footer", "⑩无 context 的 doc/纯文本 → 不出 footer 段");
  await ch.send("dm:U400", "纯文本带 context", { context: ctx });
  const plainCtx = outTexts().at(-1) ?? "";
  ok(
    plainCtx === "纯文本带 context\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020" && outTexts().length === 4,
    "⑩纯文本 + opts.context → 同一行 footer(仍一条消息)",
  );
}

finish();
