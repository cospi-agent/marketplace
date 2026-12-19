// plugins/googlechat.ts 测试:验签(JWT 失败 401 / verification_token 兜底 / 无凭据 401)、MESSAGE ingest、
// space 白名单、dm/group 区分、陌生人 Pairing 认领(fail-closed)、重放幂等、出站脱敏、onStop 不抛。零网络。
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/googlechat.ts");

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

const SECRET = "huntr5-beef";
const WEBHOOK = "https://chat.googleapis.com/v1/spaces/AAA/messages?key=k&token=t";

// —— 注入 fetch:daemon 认领面 + 出站 webhook ——
const state = { identities: [], listFail: false, issueFail: false };
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  let body = {};
  if (call.body) {
    try {
      body = JSON.parse(call.body);
    } catch {
      /* 非 JSON body */
    }
  }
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
  return res(200, {});
});

state.identities = [{ provider: "googlechat", external_id: "users/100", person_id: "p1" }];
const { api, calls } = makeApi({
  secrets: [SECRET],
  // env map 键=manifest 同名集合(issue#22):值 undefined=已声明未供给;键缺席=未声明会抛
  env: { GCAM_VERIFY_TOKEN: "vtoken", COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  webhook_url: WEBHOOK,
  space_ids: ["spaces/AAA", "spaces/dm-XYZ"],
  allow_users: ["users/allow"],
  daemon_url: "http://127.0.0.1:3999",
  verify_jwt: async (tok) => (tok === "good-jwt" ? { ok: true, sub: "users/jwt" } : { ok: false }),
  fetch: fakeFetch,
});

const wh = calls.http.find((h) => h.path === "events");
ok(!!wh && wh.method === "POST", "挂出 POST events 路由");

async function fire(body, headers = {}) {
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/events", body, headers });
  await wh.handler(req, r, url);
  return sent;
}

function msgEvent({ name, text, sender = "users/100", space = "spaces/AAA", type = "MESSAGE", token }) {
  const e = {
    type,
    message: { name, text, sender: { name: sender } },
    space: { name: space, type: space.includes("dm-") ? "DM" : "ROOM" },
  };
  if (token !== undefined) e.token = token;
  return e;
}

// ① 无凭据 / JWT 验签失败 → 401 且不 ingest
{
  const sent = await fire(msgEvent({ name: "spaces/AAA/messages/m0", text: "hello" }));
  ok(sent.status === 401, "①无凭据(无 Bearer、token 不符)→ 401");
  const sent2 = await fire(msgEvent({ name: "spaces/AAA/messages/m0b", text: "hello" }), { authorization: "Bearer bad-jwt" });
  ok(sent2.status === 401, "①JWT 验签失败(注入 verify_jwt)→ 401");
  ok(calls.ingest.length === 0, "①验签失败不 ingest");
}

// ② verification_token 兜底放行 + ⑥ DM → target=dm:<space.name>
{
  const sent = await fire(msgEvent({ name: "spaces/dm-XYZ/messages/m1", text: "hello", sender: "users/100", space: "spaces/dm-XYZ", token: "vtoken" }));
  ok(sent.status === 200 && sent.body === "{}", "②verification_token 兜底放行 → 200 {}");
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:spaces/dm-XYZ" && ing.user === "users/100" && ing.text === "hello", "②⑥DM space → ingest target=dm:<space.name> user=sender.name text 原文");
}

// ③ JWT 验签通过 + 群聊触发词门控(剥词)+ 群/私区分
{
  const before = calls.ingest.length;
  await fire(msgEvent({ name: "spaces/AAA/messages/m2a", text: "纯闲聊", sender: "users/200" }), { authorization: "Bearer good-jwt" });
  ok(calls.ingest.length === before, "③群聊无触发词不 ingest");

  const sent = await fire(msgEvent({ name: "spaces/AAA/messages/m2", text: "/cospi 帮我看看", sender: "users/200" }), { authorization: "Bearer good-jwt" });
  ok(sent.status === 200, "③JWT 验签通过 → 200 {}");
  const g = calls.ingest.at(-1);
  ok(g?.target === "group:spaces/AAA" && g.user === "users/200" && g.text === "帮我看看", "③⑥群 space → ingest target=group:<space.name> 且剥词");
}

// space 白名单过滤
{
  const before = calls.ingest.length;
  await fire(msgEvent({ name: "spaces/OTHER/messages/m3", text: "/cospi 不该进来", space: "spaces/OTHER", token: "vtoken" }));
  ok(calls.ingest.length === before, "space_ids 白名单外的 space 忽略");
}

// ADDED_TO_SPACE 只回执不 ingest
{
  const before = calls.ingest.length;
  const sent = await fire({ type: "ADDED_TO_SPACE", space: { name: "spaces/AAA" }, message: { name: "spaces/AAA/messages/m7", sender: { name: "users/100" } }, token: "vtoken" });
  ok(sent.status === 200 && calls.ingest.length === before, "ADDED_TO_SPACE 只回执 200 不 ingest");
}

// ⑥ 陌生人 DM → 不 ingest + 认领码话术;daemon 失败 fail-closed;allow_users 直通
{
  const before = calls.ingest.length;
  await fire(msgEvent({ name: "spaces/dm-XYZ/messages/m4", text: "hi", sender: "users/999", space: "spaces/dm-XYZ", token: "vtoken" }));
  ok(calls.ingest.length === before, "⑥陌生人 DM 绝不 ingest");
  const claim = fcalls.filter((c) => c.url === WEBHOOK && c.body?.includes("认领码")).at(-1);
  const claimText = claim ? JSON.parse(claim.body).text : "";
  ok(
    claimText.includes("认领码 CODE123") && claimText.includes("cospi identity bind CODE123") && claimText.includes("2026-12-16T12:00:00.000Z"),
    "⑥陌生人回认领码话术(含 code/到期/bind 命令)",
  );
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");

  state.listFail = true;
  await fire(msgEvent({ name: "spaces/dm-XYZ/messages/m5", text: "help", sender: "users/998", space: "spaces/dm-XYZ", token: "vtoken" }));
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const deny = fcalls.filter((c) => c.url === WEBHOOK).at(-1);
  const denyText = deny ? JSON.parse(deny.body).text : "";
  ok(denyText.includes("拒绝") && denyText.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;

  await fire(msgEvent({ name: "spaces/dm-XYZ/messages/m6", text: "allow me", sender: "users/allow", space: "spaces/dm-XYZ", token: "vtoken" }));
  const ing = calls.ingest.at(-1);
  ok(calls.ingest.length === before + 1 && ing.text === "allow me", "allow_users 放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes("users/allow"));
  ok(daemonCalls.length === 0, "allow_users 不打 daemon 认领面");
}

// ⑦ webhook 重放不重复 ingest(去重键 message.name)
{
  const before = calls.ingest.length;
  await fire(msgEvent({ name: "spaces/AAA/messages/m8", text: "/cospi 重放", token: "vtoken" }));
  await fire(msgEvent({ name: "spaces/AAA/messages/m8", text: "/cospi 重放", token: "vtoken" }));
  ok(calls.ingest.length === before + 1, "⑦webhook 重放不重复 ingest(去重键 message.name)");
}

// ④ 出站脱敏零泄漏(incoming webhook {text})
{
  const def = calls.channels[0];
  ok(def.name === "googlechat", "channel name=googlechat");
  const s = def.resolveSender({ target: "dm:spaces/dm-XYZ", user: "users/100", text: "x", raw: { sender: { name: "users/100" } } });
  ok(s?.provider === "googlechat" && s.external_id === "users/100", "resolveSender: sender.name → provider=googlechat");
  ok(JSON.stringify(def.resolveTarget("dm:spaces/dm-XYZ")) === JSON.stringify({ kind: "dm", id: "spaces/dm-XYZ" }), "resolveTarget dm:<space.name>");
  ok(JSON.stringify(def.resolveTarget("group:spaces/AAA")) === JSON.stringify({ kind: "group", id: "spaces/AAA" }), "resolveTarget group:<space.name>");

  await def.send("dm:spaces/dm-XYZ", `password is ${SECRET}!`);
  const out = fcalls.filter((c) => c.url === WEBHOOK).at(-1);
  const parsed = JSON.parse(out.body);
  ok(parsed.text === "password is [REDACTED]!", "④send 文本经 api.redact(webhook {text})");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
}

// ⑤ onStop 不抛(清缓存,零悬空句柄)
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛");
}

// GCAM_VERIFY_TOKEN 未供给(env 已声明未供给)时兜底不放行(不裸奔)
{
  const bare = makeApi({ secrets: [], env: { GCAM_VERIFY_TOKEN: undefined, COSPI_TOKEN: undefined } });
  setup(bare.api, { webhook_url: WEBHOOK, verify_jwt: async () => ({ ok: false }), fetch: fakeFetch });
  const h = bare.calls.http.find((x) => x.path === "events");
  const { req, res: r, url, sent } = makeReqRes({
    method: "POST",
    url: "/events",
    body: msgEvent({ name: "spaces/AAA/messages/m9", text: "hello", token: "vtoken" }),
  });
  await h.handler(req, r, url);
  ok(sent.status === 401 && bare.calls.ingest.length === 0, "GCAM_VERIFY_TOKEN 未供给 → 常量 token 不放行,401");
}

// ⑥-⑨ issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string) / 块词表渲染 / worker 报告并卡 / 错误态显式
{
  const cardApi = makeApi({ secrets: [SECRET], env: { GCAM_VERIFY_TOKEN: "vtoken", COSPI_TOKEN: undefined } });
  const { fetch: cf, calls: ccalls } = mockFetch(async () => res(200, {}));
  setup(cardApi.api, { webhook_url: WEBHOOK, daemon_url: "http://127.0.0.1:3999", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url === WEBHOOK).map((c) => JSON.parse(c.body).text);
  const key = "googlechat:dm:spaces/dm-XYZ";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:spaces/dm-XYZ", {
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
  // ⑦ incoming webhook 无编辑面 → 同 sessionKey 后续快照=新消息承载整份文档
  await ch.send("dm:spaces/dm-XYZ", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(texts().length === 2, "⑦同 sessionKey 后续快照=新消息承载整份文档(无编辑面仍出站)");
  ok((texts().at(-1) ?? "").includes("改主意了"), "⑦第二份文档含新正文");
  // ⑧ worker 报告并卡:两份同 sessionKey → 最后一次新消息含全部报告段
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await delay(5);
  ok(texts().length === 4, "⑧两份报告各走出站一条(第一份不吞,无编辑面逐条投递)");
  const merged = texts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告:最后一张消息含全部两段");
  // ⑨ 错误态:doc.error 显式渲染(不空文档)
  await ch.send("dm:spaces/AAA", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "googlechat:dm:spaces/AAA",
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
  await ch.send("dm:77", { version: 1, format: "report", docId: "f1", sessionKey: "googlechat:dm:77", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx }, { sessionKey: "googlechat:dm:77" });
  const withFooter = texts().at(-1) ?? "";
  ok(withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥") && withFooter.endsWith(wantFooter), "⑩渠道 footer:doc.context 五事实在正文末行(不单独成条)");
  await ch.send("dm:78", { version: 1, format: "report", docId: "f2", sessionKey: "googlechat:dm:78", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] }, { sessionKey: "googlechat:dm:78" });
  await ch.send("dm:78", "纯文本无 context", { sessionKey: "googlechat:dm:78" });
  const noFooter = texts().slice(-2);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ") && !t.includes(wantFooter)), "⑩无 context(doc/纯文本)→ 不渲染 footer");
  await ch.send("dm:79", "纯文本带 context", { sessionKey: "googlechat:dm:79", context: fctx });
  ok((texts().at(-1) ?? "").endsWith(`\n\n${wantFooter}`), "⑩纯文本支路:opts.context → 同一行 footer 接在回复末尾");
}
finish();
