// plugins/sms.ts 测试:X-Twilio-Signature 验签、form 载荷 ingest、MessageSid 幂等、
// 陌生人 Pairing 认领、REST 出站脱敏、onStop 生命周期。零网络(fetch 注入)。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/sms.ts");

const SECRET = "sms-hush-7"; // 出站脱敏探针
const AUTH_TOKEN = "twilio-auth-secret";
const ACCOUNT = "AC123";
const FROM = "+15550001111";
const HOOK = "https://hook.example.com/sms";

// 独立复算 Twilio 签名:base64(HMAC-SHA1(auth_token, 完整 URL + 按参数名字典序拼接 K+V))
function twilioSig(fullUrl, params, token) {
  let material = fullUrl;
  const entries = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [k, v] of entries) material += k + v;
  return createHmac("sha1", token).update(material, "utf8").digest("base64");
}

// —— 注入 fetch:daemon 认领面 + Twilio Messages.json 出站 ——
const state = { identities: [], listFail: false };
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  if (call.url.includes("/v1/admin/identity")) {
    const body = call.body ? JSON.parse(call.body) : {};
    if (body.op === "list") {
      if (state.listFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, identities: state.identities });
    }
    return res(200, { ok: true, code: "CODE123", expiresTs: "2026-12-16T12:00:00.000Z" });
  }
  return res(200, { ok: true, sid: "SMOUT" });
});

const { api, calls } = makeApi({ secrets: [SECRET], env: { SMS_AUTH_TOKEN: AUTH_TOKEN, COSPI_TOKEN: "daemon-tok" } });
setup(api, {
  account_sid: ACCOUNT,
  from_number: FROM,
  allow_users: ["+15550002222"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const httpDef = calls.http.find((h) => h.path === "sms");
ok(httpDef?.method === "POST", "挂出 POST sms 路由");

async function postSms(body, sig) {
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  if (sig !== undefined) headers["x-twilio-signature"] = sig;
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: HOOK, body, headers });
  await httpDef.handler(req, r, url);
  return sent;
}
const form = (from, body, sid) =>
  new URLSearchParams({ From: from, Body: body, MessageSid: sid }).toString();

// ① 验签失败/缺失 → 401 零 ingest
{
  const before = calls.ingest.length;
  ok((await postSms(form("+15550003333", "hi", "SM001"), "bad-signature")).status === 401, "①错 X-Twilio-Signature → 401");
  ok((await postSms(form("+15550003333", "hi", "SM001"), undefined)).status === 401, "①缺签名头 → 401");
  ok(calls.ingest.length === before, "①验签失败零 ingest");
}

// ② 合法 form 载荷 → ingest dm:<From> + 200 空 TwiML(发信人已绑定 person_id → 放行)
{
  state.identities = [{ provider: "sms", external_id: "+15550003333", person_id: "p1" }];
  const body = form("+15550003333", "hello cospi", "SM002");
  const sig = twilioSig(HOOK, new URLSearchParams(body), AUTH_TOKEN);
  const sent = await postSms(body, sig);
  const ing = calls.ingest.at(-1);
  ok(
    sent.status === 200 && sent.body === "<Response></Response>" && sent.headers["content-type"] === "text/xml",
    "②合法载荷 → 200 空 TwiML",
  );
  ok(
    ing?.target === "dm:+15550003333" && ing.user === "+15550003333" && ing.text === "hello cospi",
    "②ingest dm:<From>(user/text 正确)",
  );
}

// ⑦ 同 MessageSid 重放不重复 ingest
{
  const before = calls.ingest.length;
  const body = form("+15550003333", "hello cospi", "SM002");
  const sig = twilioSig(HOOK, new URLSearchParams(body), AUTH_TOKEN);
  const sent = await postSms(body, sig);
  ok(sent.status === 200 && calls.ingest.length === before, "⑦同 MessageSid 重放不重复 ingest");
}

// ⑥ 陌生人:零 ingest + 认领码话术(经 REST send 出站)+ fail-closed
{
  const before = calls.ingest.length;
  const body = form("+15550004444", "hi stranger", "SM003");
  const sig = twilioSig(HOOK, new URLSearchParams(body), AUTH_TOKEN);
  const sent = await postSms(body, sig);
  ok(calls.ingest.length === before && sent.status === 200, "⑥陌生人零 ingest(仍回 200 TwiML)");
  const out = fcalls.find((c) => c.url.includes("Messages.json") && new URLSearchParams(c.body).get("To") === "+15550004444");
  const outBody = new URLSearchParams(out?.body ?? "");
  ok(
    outBody.get("To") === "+15550004444" &&
      outBody.get("Body")?.includes("认领码 CODE123") &&
      outBody.get("Body")?.includes("cospi identity bind CODE123"),
    "⑥陌生人回认领码话术(经 Messages.json 出站,含 code/bind 命令)",
  );
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");

  state.listFail = true;
  const body2 = form("+15550005555", "help", "SM004");
  const sig2 = twilioSig(HOOK, new URLSearchParams(body2), AUTH_TOKEN);
  await postSms(body2, sig2);
  ok(calls.ingest.length === before, "⑥daemon 不可达 fail-closed 不 ingest");
  const out2 = fcalls.filter((c) => c.url.includes("Messages.json")).at(-1);
  const out2Body = new URLSearchParams(out2?.body ?? "");
  ok(
    out2Body.get("Body")?.includes("拒绝") && out2Body.get("Body")?.includes("fail-closed"),
    "⑥daemon 失败回拒绝话术(fail-closed)",
  );
  state.listFail = false;

  // allow_users 直通
  const body3 = form("+15550002222", "allowed", "SM005");
  const sig3 = twilioSig(HOOK, new URLSearchParams(body3), AUTH_TOKEN);
  await postSms(body3, sig3);
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:+15550002222" && ing.text === "allowed", "⑥allow_users 放行 → ingest");

  // 绑定后(person_id 非空)放行走 daemon identity list 正向路径(② 已验)
  state.identities = [{ provider: "sms", external_id: "+15550007777", person_id: "p1" }];
  const body4 = form("+15550007777", "bound says", "SM006");
  const sig4 = twilioSig(HOOK, new URLSearchParams(body4), AUTH_TOKEN);
  await postSms(body4, sig4);
  const ingB = calls.ingest.at(-1);
  ok(ingB?.target === "dm:+15550007777" && ingB.text === "bound says", "⑥绑定后(person_id 非空)放行 ingest");
}

// ④ send:Basic 鉴权 + To/From/Body + 文本 redact,零明文
{
  await calls.channels[0].send("dm:+15550006666", `leak ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.includes("Messages.json")).at(-1);
  ok(out.url === `https://api.twilio.com/2010-04-01/${ACCOUNT}/Messages.json`, "④send POST <api_base>/<account_sid>/Messages.json");
  ok(
    out.headers.authorization === `Basic ${Buffer.from(`${ACCOUNT}:${AUTH_TOKEN}`).toString("base64")}`,
    "④send 用 Basic account_sid:auth_token 鉴权",
  );
  const body = new URLSearchParams(out.body);
  ok(body.get("To") === "+15550006666" && body.get("From") === FROM, "④form 载荷 To/From 正确");
  ok(body.get("Body") === "leak [REDACTED]!", "④Body 经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
}

// resolveSender / resolveTarget / capabilities(短信无群聊)
{
  const def = calls.channels[0];
  ok(def.name === "sms", "channel name=sms");
  ok(JSON.stringify(def.capabilities) === JSON.stringify(["dm"]), "capabilities = [dm]");
  const s = def.resolveSender({ target: "dm:+1555", user: "+1555", text: "x", raw: { from: "+1555" } });
  ok(s?.provider === "sms" && s?.external_id === "+1555", "resolveSender: raw.From → provider=sms");
  ok(JSON.stringify(def.resolveTarget("dm:5")) === JSON.stringify({ kind: "dm", id: "5" }), "resolveTarget 仅 dm:<id>");
}

// ⑤ onStop 干净退出
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛(缓存已清,无悬空句柄)");
}

// ⑥-⑨ issue#23 channel 契约(降级新消息型):结构化 toolTrace / live 卡降级发新消息 / worker 报告并卡 / turn 错误态
{
  const { fetch: cf, calls: ccalls } = mockFetch(async () => res(200, { ok: true, sid: "SMOUT" }));
  const cardApi = makeApi({ secrets: [], env: { SMS_AUTH_TOKEN: AUTH_TOKEN, COSPI_TOKEN: "daemon-tok" } });
  setup(cardApi.api, { account_sid: ACCOUNT, from_number: FROM, daemon_url: "http://127.0.0.1:3999", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const outTexts = () => ccalls.filter((c) => c.url.includes("Messages.json")).map((c) => new URLSearchParams(c.body).get("Body") ?? "");
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const key = "sms:dm:+15550006666";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:+15550006666", {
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
  const first = outTexts().at(-1) ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 无编辑面(Twilio):同 sessionKey 后续快照=新消息承载整份文档(仍出站,不就地替换)
  const before = outTexts().length;
  await ch.send("dm:+15550006666", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  const second = outTexts().at(-1) ?? "";
  ok(outTexts().length === before + 1 && second.includes("改主意了") && !second.includes("干完了"), "⑦同 sessionKey 后续快照=第二条新消息(仍出站)");
  // ⑧ worker 报告并卡:两份同 sessionKey → 最后一张含两段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await settle();
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await settle();
  const merged = outTexts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并成一张卡两段(最后一张含两段)");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("dm:+15550007777", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "sms:dm:+15550007777",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = outTexts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
}
// ⑩ #25 footer:doc.context / opts.context → Body 末行一行小字;无原料不渲染
{
  const { fetch: ff, calls: ffcalls } = mockFetch(async () => res(200, { ok: true, sid: "SMF" }));
  const footerApi = makeApi({ secrets: [], env: { SMS_AUTH_TOKEN: AUTH_TOKEN, COSPI_TOKEN: "daemon-tok" } });
  setup(footerApi.api, { account_sid: ACCOUNT, from_number: FROM, daemon_url: "http://127.0.0.1:3999", fetch: ff });
  const ch = footerApi.calls.channels[0];
  const outTexts = () => ffcalls.filter((c) => c.url.includes("Messages.json")).map((c) => new URLSearchParams(c.body).get("Body") ?? "");
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send(
    "dm:+15550008888",
    { version: 1, format: "brief", docId: "f1", sessionKey: "sms:dm:+15550008888", final: true, blocks: [{ type: "Text", id: "body", text: "带上下文的回复" }], context: ctx },
    { sessionKey: "sms:dm:+15550008888" },
  );
  const withCtx = outTexts().at(-1) ?? "";
  ok(
    withCtx.includes("模型 deepseek/deepseek-c") &&
      withCtx.includes("(router)") &&
      withCtx.includes("票 tkt-42") &&
      withCtx.includes("150→30") &&
      withCtx.includes("¥0.0020") &&
      withCtx.indexOf("— 模型 ") > withCtx.indexOf("带上下文的回复"),
    "⑩带 context 的 doc → 正文末行 footer(模型/(router)/票/150→30/¥,整条 Body 一趟发出)",
  );
  await ch.send(
    "dm:+15550008888",
    { version: 1, format: "brief", docId: "f2", sessionKey: "sms:dm:+15550008888", final: true, blocks: [{ type: "Text", id: "body", text: "无 context 文档" }] },
    { sessionKey: "sms:dm:+15550008888" },
  );
  const noCtx = outTexts().at(-1) ?? "";
  await ch.send("dm:+15550008888", "纯文本无 footer");
  const plain = outTexts().at(-1) ?? "";
  ok(!noCtx.includes("— 模型 ") && plain === "纯文本无 footer", "⑩无 context 的 doc/纯文本 → 不出 footer 段");
  await ch.send("dm:+15550008888", "纯文本带 context", { context: ctx });
  const plainCtx = outTexts().at(-1) ?? "";
  ok(
    plainCtx === "纯文本带 context\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020" && outTexts().length === 4,
    "⑩纯文本 + opts.context → 同一 Body 的末行 footer(不另起一条短信)",
  );
}

finish();
