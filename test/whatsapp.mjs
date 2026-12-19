// plugins/whatsapp.ts 测试:GET 校验回显、X-Hub-Signature-256 验签、消息去重、status 回执忽略、
// 群聊触发词门控、陌生人 Pairing 认领(fail-closed)、出站脱敏、onStop。零网络。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/whatsapp.ts");

const SECRET = "wa-probe-SECRET"; // 出站脱敏探针(出现在待发文本里)
const TOKEN = "wa-tok-XYZ";
const APP_SECRET = "app-sec-ABC";

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}
function sign(raw) {
  return `sha256=${createHmac("sha256", APP_SECRET).update(raw, "utf8").digest("hex")}`;
}

// —— 注入 fetch:WhatsApp graph 出站 + daemon 认领面 ——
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
  return res(200, { ok: true, messaging_product: "whatsapp" });
});

const { api, calls } = makeApi({
  secrets: [SECRET],
  env: { WHATSAPP_TOKEN: TOKEN, WHATSAPP_VERIFY_TOKEN: "verify-tok", WHATSAPP_APP_SECRET: APP_SECRET, COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  phone_number_id: "PNID777",
  allow_users: ["200"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const getWh = calls.http.find((h) => h.path === "webhook" && h.method === "GET");
const postWh = calls.http.find((h) => h.path === "webhook" && h.method === "POST");
ok(!!getWh && !!postWh, "挂出 GET + POST webhook 两路由");

// —— ① GET 校验回显 ——
{
  const { req, res: r, url, sent } = makeReqRes({
    method: "GET",
    url: "/webhook?hub.mode=subscribe&hub.verify_token=verify-tok&hub.challenge=CHAL123",
  });
  await getWh.handler(req, r, url);
  ok(sent.status === 200 && sent.body === "CHAL123", "①verify_token 匹配 → 200 原样回显 hub.challenge");
}
{
  const { req, res: r, url, sent } = makeReqRes({
    method: "GET",
    url: "/webhook?hub.mode=subscribe&hub.verify_token=WRONG&hub.challenge=CHAL123",
  });
  await getWh.handler(req, r, url);
  ok(sent.status === 403, "①verify_token 不匹配 → 403");
}
{
  const { req, res: r, url, sent } = makeReqRes({
    method: "GET",
    url: "/webhook?hub.mode=unsubscribe&hub.verify_token=verify-tok&hub.challenge=CHAL123",
  });
  await getWh.handler(req, r, url);
  ok(sent.status === 403, "①hub.mode 非 subscribe → 403");
}

// —— POST 帮手:raw body 原样送验签 ——
async function fire(payload, sig) {
  const raw = JSON.stringify(payload);
  const { req, res: r, url, sent } = makeReqRes({
    method: "POST",
    url: "/webhook",
    body: raw,
    headers: sig !== undefined ? { "x-hub-signature-256": sig } : {},
  });
  await postWh.handler(req, r, url);
  return sent;
}
const msgPayload = (id, from, text, extra = {}) => ({
  entry: [{ changes: [{ value: { messages: [{ id, from, type: "text", timestamp: "1700000000", text: { body: text }, ...extra }] } }] }],
});

// —— ① POST 验签失败 401 ——
{
  const before = calls.ingest.length;
  const sent = await fire(msgPayload("wamid.1", "15551234", "hi"), "sha256=deadbeef");
  ok(sent.status === 401, "①错 X-Hub-Signature-256 → 401");
  const sent2 = await fire(msgPayload("wamid.1", "15551234", "hi"), undefined);
  ok(sent2.status === 401, "①缺签名头 → 401");
  ok(calls.ingest.length === before, "①验签失败不 ingest");
}

// —— ② 合法入站 → ingest dm:<wa_id>(已绑定用户)——
state.identities = [{ provider: "whatsapp", external_id: "15551234", person_id: "p1" }];
{
  const sent = await fire(msgPayload("wamid.2", "15551234", "hello"), sign(JSON.stringify(msgPayload("wamid.2", "15551234", "hello"))));
  ok(sent.status === 200 && sent.body === "{}", "②合法事件 → 200 {}");
  const ing = calls.ingest.at(-1);
  ok(!!ing && ing.target === "dm:15551234" && ing.user === "15551234" && ing.text === "hello", "②入站 ingest target=dm:<wa_id> user=from text 原文");
}

// —— ⑦ message id 重放不重复 ingest ——
{
  const before = calls.ingest.length;
  await fire(msgPayload("wamid.2", "15551234", "hello"), sign(JSON.stringify(msgPayload("wamid.2", "15551234", "hello"))));
  ok(calls.ingest.length === before, "⑦同 message id 重放不重复 ingest");
}

// —— status 回执忽略 ——
{
  const before = calls.ingest.length;
  const payload = { entry: [{ changes: [{ value: { statuses: [{ id: "wamid.s1", status: "delivered" }] } }] }] };
  await fire(payload, sign(JSON.stringify(payload)));
  ok(calls.ingest.length === before, "status 回执(value.statuses)忽略,零 ingest");
}

// —— ③ resolveSender/resolveTarget 无状态翻译 ——
{
  const def = calls.channels[0];
  ok(def.name === "whatsapp", "③channel name=whatsapp");
  const s = def.resolveSender({ target: "dm:15551234", user: "15551234", text: "x", raw: { from: "15551234" } });
  ok(s?.provider === "whatsapp" && s?.external_id === "15551234", "③resolveSender: raw.from → provider=whatsapp");
  ok(JSON.stringify(def.resolveTarget("dm:5")) === JSON.stringify({ kind: "dm", id: "5" }), "③resolveTarget dm:<id>");
  ok(JSON.stringify(def.resolveTarget("group:9")) === JSON.stringify({ kind: "group", id: "9" }), "③resolveTarget group:<id>");
}

// —— ③ 群聊:触发词门控 + 剥词 ——
{
  const before = calls.ingest.length;
  await fire(
    msgPayload("wamid.3", "15551234", "纯闲聊", { context: { group: { id: "GID1" } } }),
    sign(JSON.stringify(msgPayload("wamid.3", "15551234", "纯闲聊", { context: { group: { id: "GID1" } } }))),
  );
  ok(calls.ingest.length === before, "③群聊无触发词不 ingest");

  const p = msgPayload("wamid.4", "15551234", "/cospi 帮我看看", { context: { group: { id: "GID1" } } });
  await fire(p, sign(JSON.stringify(p)));
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "group:GID1" && ing.text === "帮我看看", "③群聊触发词命中 → ingest target=group:<group_id> 且剥词");
}

// —— ⑥ 陌生人私聊:不 ingest + 认领码话术;allow_users 直通;daemon 失败 fail-closed ——
{
  const before = calls.ingest.length;
  const p = msgPayload("wamid.5", "999", "hi stranger");
  await fire(p, sign(JSON.stringify(p)));
  ok(calls.ingest.length === before, "⑥陌生人私聊绝不 ingest");
  const out = fcalls.find((c) => c.url.includes("/messages") && c.body?.includes("认领码 CODE123"));
  const text = out ? JSON.parse(out.body).text.body : "";
  ok(text.includes("认领码 CODE123") && text.includes("cospi identity bind CODE123") && text.includes("2026-12-16T12:00:00.000Z"), "⑥陌生人回认领码话术(含 code/到期/bind 命令)");
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");
}
{
  const before = calls.ingest.length;
  const p = msgPayload("wamid.6", "200", "allow me");
  await fire(p, sign(JSON.stringify(p)));
  const ing = calls.ingest.at(-1);
  ok(calls.ingest.length === before + 1 && ing.target === "dm:200" && ing.text === "allow me", "⑥allow_users 直接放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes('"200"'));
  ok(daemonCalls.length === 0, "⑥allow_users 不打 daemon 认领面");
}
{
  state.listFail = true;
  const before = calls.ingest.length;
  const p = msgPayload("wamid.7", "400", "help");
  await fire(p, sign(JSON.stringify(p)));
  ok(calls.ingest.length === before, "⑥daemon 不可达 fail-closed 不 ingest");
  const out = fcalls.filter((c) => c.url.includes("/messages")).at(-1);
  const text = out ? JSON.parse(out.body).text.body : "";
  ok(text.includes("拒绝") && text.includes("fail-closed"), "⑥daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// —— ④ 出站脱敏零泄漏 ——
{
  await calls.channels[0].send("dm:5", `password is ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.includes("/messages")).at(-1);
  ok(out.url.includes("/v19.0/PNID777/messages"), "④出站走 graph /<phone_number_id>/messages");
  const parsed = JSON.parse(out.body);
  ok(parsed.to === "5" && parsed.type === "text" && parsed.text.body === "password is [REDACTED]!", "④send 文本经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
  ok(out.headers.authorization === `Bearer ${TOKEN}`, "④出站 authorization 用 Bearer <token>");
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

// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡(Graph API 无编辑=降级新消息)/ worker 报告并卡 / turn 错误态
{
  const cardApi = makeApi({
    secrets: [SECRET],
    env: { WHATSAPP_TOKEN: TOKEN, WHATSAPP_VERIFY_TOKEN: "verify-tok", WHATSAPP_APP_SECRET: APP_SECRET, COSPI_TOKEN: undefined },
  });
  const { fetch: cf, calls: ccalls } = mockFetch(async () => res(200, { messaging_product: "whatsapp" }));
  setup(cardApi.api, { phone_number_id: "PNID777", daemon_url: "http://127.0.0.1:3999", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url.includes("/messages")).map((c) => JSON.parse(c.body).text.body);
  const key = "whatsapp:dm:5";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:5", {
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
  // ⑦ Graph API 无编辑端点 → 同 sessionKey 后续快照=新消息承载整份文档
  await ch.send("dm:5", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(texts().length === 2, "⑦同 sessionKey 后续快照=新消息承载整份文档(无编辑面仍出站)");
  ok((texts().at(-1) ?? "").includes("改主意了"), "⑦第二份文档含新正文");
  // ⑧ worker 报告并卡:两份同 sessionKey → 降级型最后一张新消息含全部报告段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: "whatsapp:dm:5", ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: "whatsapp:dm:5", ok: true });
  await delay(5);
  ok(texts().length === 4, "⑧两份报告各走出站一条(第一份不吞,降级型逐条投递)");
  const merged = texts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告:最后一张消息含全部两段");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("dm:6", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "whatsapp:dm:6",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = texts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("StreamProviderError") && errDoc.includes("boom"), "⑨错误态显式渲染(不空文档)");
  ok(errDoc.includes("错误(StreamProviderError): boom"), "⑨错误行显式 kind: message(不静默)");
  // ⑩ #25 footer:doc.context 五事实(模型/别名/票/上下文/花费)进正文末行;无 context 不渲染空 footer;纯文本 opts.context 同渲染
  const fctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const wantFooter = "— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020";
  await ch.send("dm:77", { version: 1, format: "report", docId: "f1", sessionKey: "whatsapp:dm:77", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx }, { sessionKey: "whatsapp:dm:77" });
  const withFooter = texts().at(-1) ?? "";
  ok(withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥") && withFooter.endsWith(wantFooter), "⑩渠道 footer:doc.context 五事实在正文末行(不单独成条)");
  await ch.send("dm:78", { version: 1, format: "report", docId: "f2", sessionKey: "whatsapp:dm:78", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] }, { sessionKey: "whatsapp:dm:78" });
  await ch.send("dm:78", "纯文本无 context", { sessionKey: "whatsapp:dm:78" });
  const noFooter = texts().slice(-2);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ") && !t.includes(wantFooter)), "⑩无 context(doc/纯文本)→ 不渲染 footer");
  await ch.send("dm:79", "纯文本带 context", { sessionKey: "whatsapp:dm:79", context: fctx });
  ok((texts().at(-1) ?? "").endsWith(`\n\n${wantFooter}`), "⑩纯文本支路:opts.context → 同一行 footer 接在回复末尾");
}
finish();
