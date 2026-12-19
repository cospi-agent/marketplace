// plugins/msteams.ts 测试:JWT 验签失败 401、message ingest、conversation 群/私区分 + mention 剥词、
// 陌生人 Pairing 认领(fail-closed)、出站脱敏 + OAuth token 缓存、重放幂等、onStop 不抛。零网络。
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/msteams.ts");

const SECRET = "huntr6-beef";

// —— 注入 fetch:daemon 认领面 + OAuth token + connector activities ——
const state = { identities: [], listFail: false, issueFail: false };
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  let body = {};
  if (call.body) {
    try {
      body = JSON.parse(call.body);
    } catch {
      body = Object.fromEntries(new URLSearchParams(call.body)); // OAuth 表单编码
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
  if (call.url.includes("/oauth2/v2.0/token")) {
    return res(200, { access_token: "tok-1", expires_in: 3600 });
  }
  return res(200, {});
});

state.identities = [{ provider: "msteams", external_id: "29:user1", person_id: "p1" }];
const { api, calls } = makeApi({
  secrets: [SECRET],
  env: { TEAMS_APP_ID: "app-123", TEAMS_APP_PASSWORD: "pw-456", COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  allow_users: ["29:allow"],
  daemon_url: "http://127.0.0.1:3999",
  verify_jwt: async (tok) => (tok === "good-jwt" ? { ok: true, appid: "app-123" } : { ok: false }),
  fetch: fakeFetch,
});

const wh = calls.http.find((h) => h.path === "messages");
ok(!!wh && wh.method === "POST", "挂出 POST messages 路由");

async function fire(body, headers = {}) {
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/messages", body, headers });
  await wh.handler(req, r, url);
  return sent;
}

function act({ id, text, from = "29:user1", convId = "conv1", convType = "personal", type = "message" }) {
  return { type, id, from: { id: from }, conversation: { id: convId, conversationType: convType }, text };
}

// ① JWT 验签失败 / 无凭据 → 401 且不 ingest
{
  const sent = await fire(act({ id: "a0", text: "hello" }));
  ok(sent.status === 401, "①无 Authorization Bearer → 401");
  const sent2 = await fire(act({ id: "a0b", text: "hello" }), { authorization: "Bearer bad-jwt" });
  ok(sent2.status === 401, "①JWT 验签失败(注入 verify_jwt)→ 401");
  ok(calls.ingest.length === 0, "①验签失败不 ingest");
}

// ② 合法 message → ingest(personalConversation → dm)
{
  const sent = await fire(act({ id: "a1", text: "hello" }), { authorization: "Bearer good-jwt" });
  ok(sent.status === 200 && sent.body === "{}", "②合法 message → 200 {}");
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:conv1" && ing.user === "29:user1" && ing.text === "hello", "②③personal conversation → ingest target=dm:<conversation.id> user=from.id text 原文");
}

// ③ 群/私区分 + mention 剥词 + 触发词门控
{
  const before = calls.ingest.length;
  await fire(act({ id: "a2", text: "纯闲聊", convId: "conv2", convType: "groupChat" }), { authorization: "Bearer good-jwt" });
  ok(calls.ingest.length === before, "③群聊无触发词/mention 不 ingest");

  await fire(act({ id: "a3", text: "/cospi 帮我看看", convId: "conv2", convType: "groupChat" }), { authorization: "Bearer good-jwt" });
  const g1 = calls.ingest.at(-1);
  ok(g1?.target === "group:conv2" && g1.text === "帮我看看", "③群聊触发词命中 → ingest target=group:<conversation.id> 且剥词");

  await fire(act({ id: "a4", text: "<at>Bot</at> 请分析", convId: "conv2", convType: "groupChat" }), { authorization: "Bearer good-jwt" });
  const g2 = calls.ingest.at(-1);
  ok(g2?.target === "group:conv2" && g2.text === "请分析", "③群聊 <at> mention 命中 → ingest 且剥 mention 标签");

  await fire(act({ id: "a9", text: "非消息", convId: "conv2", convType: "groupChat", type: "conversationUpdate" }), { authorization: "Bearer good-jwt" });
  ok(calls.ingest.length === before + 2, "非 message activity 只回执不 ingest");
}

// ④ 出站脱敏零泄漏 + OAuth token 缓存(两次 send 只取一次 token)
{
  const def = calls.channels[0];
  ok(def.name === "msteams", "channel name=msteams");
  await def.send("dm:conv1", `password is ${SECRET}!`);
  await def.send("group:conv2", `again ${SECRET}!`);
  const acts = fcalls.filter((c) => c.url.includes("/activities"));
  const toks = fcalls.filter((c) => c.url.includes("/oauth2/v2.0/token"));
  ok(acts.length === 2 && toks.length === 1, "④两次 send 只取一次 OAuth token(expires_in 缓存、提前 5min 重取)");
  const last = JSON.parse(acts.at(-1).body);
  ok(acts.at(-1).method === "POST" && acts.at(-1).url.includes("/v3/conversations/conv2/activities"), "send POST <api_base>/v3/conversations/<id>/activities");
  ok(acts.at(-1).headers.authorization === "Bearer tok-1", "send 带 Bearer OAuth token");
  ok(last.type === "message" && last.text === "again [REDACTED]!", "④send 文本经 api.redact");
  ok(!acts.at(-1).body.includes(SECRET), "④出站 body 不含明文密钥");
  const first = JSON.parse(acts.at(0).body);
  ok(first.text === "password is [REDACTED]!", "④第一条 send 文本也经 api.redact");
  ok(toks[0].body.includes("client_id=app-123") && toks[0].body.includes("grant_type=client_credentials"), "OAuth 走 client_credentials");
}

// ⑥ 陌生人 DM → 不 ingest + 认领码话术;daemon 失败 fail-closed;allow_users 直通
{
  const before = calls.ingest.length;
  await fire(act({ id: "a5", text: "hi", from: "29:stranger", convId: "convS" }), { authorization: "Bearer good-jwt" });
  ok(calls.ingest.length === before, "⑥陌生人 DM 绝不 ingest");
  const claim = fcalls.filter((c) => c.url.includes("/activities") && c.body?.includes("认领码")).at(-1);
  const claimText = claim ? JSON.parse(claim.body).text : "";
  ok(
    claimText.includes("认领码 CODE123") && claimText.includes("cospi identity bind CODE123") && claimText.includes("2026-12-16T12:00:00.000Z"),
    "⑥陌生人回认领码话术(含 code/到期/bind 命令,发到该会话)",
  );
  ok(claim?.url.includes("/v3/conversations/convS/activities"), "⑥认领话术回原 conversation");
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");

  state.listFail = true;
  await fire(act({ id: "a6", text: "help", from: "29:stranger2", convId: "convS2" }), { authorization: "Bearer good-jwt" });
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const deny = fcalls.filter((c) => c.url.includes("/activities")).at(-1);
  const denyText = deny ? JSON.parse(deny.body).text : "";
  ok(denyText.includes("拒绝") && denyText.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;

  await fire(act({ id: "a7", text: "allow me", from: "29:allow", convId: "convA" }), { authorization: "Bearer good-jwt" });
  const ing = calls.ingest.at(-1);
  ok(calls.ingest.length === before + 1 && ing.text === "allow me", "allow_users 放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes("29:allow"));
  ok(daemonCalls.length === 0, "allow_users 不打 daemon 认领面");
}

// ⑦ webhook 重放不重复 ingest(去重键 activity.id)
{
  const before = calls.ingest.length;
  await fire(act({ id: "a8", text: "/cospi 重放", convId: "conv2", convType: "groupChat" }), { authorization: "Bearer good-jwt" });
  await fire(act({ id: "a8", text: "/cospi 重放", convId: "conv2", convType: "groupChat" }), { authorization: "Bearer good-jwt" });
  ok(calls.ingest.length === before + 1, "⑦webhook 重放不重复 ingest(去重键 activity.id)");
}

// resolveSender / resolveTarget
{
  const def = calls.channels[0];
  const s = def.resolveSender({ target: "dm:conv1", user: "29:user1", text: "x", raw: { activity: { from: { id: "29:user1" } } } });
  ok(s?.provider === "msteams" && s.external_id === "29:user1", "resolveSender: activity.from.id → provider=msteams");
  ok(JSON.stringify(def.resolveTarget("dm:conv1")) === JSON.stringify({ kind: "dm", id: "conv1" }), "resolveTarget dm:<conversation.id>");
  ok(JSON.stringify(def.resolveTarget("group:conv2")) === JSON.stringify({ kind: "group", id: "conv2" }), "resolveTarget group:<conversation.id>");
}

// ⑤ onStop 不抛(清 token 缓存、中止在途 fetch)
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛");
}


// ⑥-⑨ issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string) / 同会话整份替换(PUT activity) / worker 报告并卡 / 错误态
{
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const cardApi = makeApi({ secrets: [], env: { TEAMS_APP_ID: "app-123", TEAMS_APP_PASSWORD: "pw-456", COSPI_TOKEN: undefined } });
  let failUpdate = false;
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.url.includes("/oauth2/v2.0/token")) return res(200, { access_token: "tok-1", expires_in: 3600 });
    if (call.method === "POST" && call.url.includes("/activities")) return res(200, { id: "act9" });
    if (failUpdate) return res(500, {});
    return res(200, { id: "act9" });
  });
  setup(cardApi.api, { fetch: cf });
  const ch = cardApi.calls.channels[0];
  const key = "msteams:dm:conv300";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === true && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false && typeof ch.stream === "function", `⑥caps 能力位显式声明 + stream 实现在位:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:conv300", {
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
  const first = ccalls.find((c) => c.method === "POST" && c.url.includes("/v3/conversations/conv300/activities"))?.body ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 同 (target,sessionKey) 后续快照=整份替换(PUT activities/{activityId} 就地替换,不发散卡);更新失败→降级新消息
  await ch.send("dm:conv300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  const edits = ccalls.filter((c) => c.method === "PUT");
  ok(edits.length === 1 && edits[0].url.includes("/v3/conversations/conv300/activities/act9") && edits[0].body.includes("改主意了"), "⑦同 sessionKey 后续快照=Bot Framework activity update 整份替换(activity id 就地替换)");
  ok(ccalls.filter((c) => c.method === "POST" && c.url.includes("/activities")).length === 1, "⑦整份替换不散发卡(无第二条 POST activity)");
  failUpdate = true;
  await ch.send("dm:conv300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "降级新消息" }] }, { sessionKey: key });
  const posts = ccalls.filter((c) => c.method === "POST" && c.url.includes("/activities"));
  ok(posts.length === 2 && posts.at(-1).body.includes("降级新消息"), "⑦更新失败→降级新消息(不吞错不失联)");
  failUpdate = false;
  // ⑧ worker 报告并卡:两份同 sessionKey → 整份替换含两段(不再散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await settle();
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await settle();
  const merged = ccalls.filter((c) => c.method === "PUT").at(-1)?.body ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并入同一 live 文档(整份替换含两段)");
  // ⑨ 错误态:doc.error 显式渲染(不空文档)
  await ch.send("dm:conv301", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "msteams:dm:conv301",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = ccalls.filter((c) => c.method === "POST" && c.url.includes("/activities")).at(-1)?.body ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
  // ⑩ stream 实时面:整份快照逐个 upsert 到同一 activity(不逐 delta)
  const putBefore = ccalls.filter((c) => c.method === "PUT").length;
  const snap = (text) => ({ version: 1, format: "report", docId: "live1", sessionKey: key, blocks: [{ type: "Text", id: "body", text }], final: false });
  await ch.stream("dm:conv300", (async function* () { yield snap("流1"); yield snap("流2"); })(), { sessionKey: key });
  const streamedPut = ccalls.filter((c) => c.method === "PUT");
  ok(streamedPut.length === putBefore + 2 && streamedPut.at(-1).body.includes("流2"), "⑩stream 整份快照逐个 upsert 到同一 activity");
}

// ⑪ issue#25 footer:doc.context / opts.context → 正文末行(模型/路由/票/上下文/花费);无原料一行不出
{
  const { fetch: ff, calls: ffcalls } = mockFetch(async (call) => {
    if (call.url.includes("/oauth2/v2.0/token")) return res(200, { access_token: "tok-f", expires_in: 3600 });
    return res(200, { id: "actF" });
  });
  const fApi = makeApi({ secrets: [], env: { TEAMS_APP_ID: "app-123", TEAMS_APP_PASSWORD: "pw-456", COSPI_TOKEN: undefined } });
  setup(fApi.api, { fetch: ff });
  const ch = fApi.calls.channels[0];
  const lastText = () => (ffcalls.at(-1) ? JSON.parse(ffcalls.at(-1).body).text : "");
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const footerLine = "— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020";
  const doc = (over = {}) => ({ version: 1, format: "report", docId: "f1", sessionKey: "msteams:dm:conv400", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer 的正文" }], ...over });
  await ch.send("dm:conv400", doc({ context: ctx }));
  const withFooter = lastText();
  ok(
    withFooter.includes("带 footer 的正文") && withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥"),
    "⑪doc.context → payload 同时含模型 id/(router)/票/150→30/¥",
  );
  ok(withFooter.endsWith(`\n\n${footerLine}`), "⑪footer 整行接在正文之后(\\n\\n 分栏,同一次 redact)");
  await ch.send("dm:conv401", "纯文本回复", { context: ctx });
  ok(lastText() === `纯文本回复\n\n${footerLine}`, "⑪纯文本回复走 opts.context 同样出 footer");
  // 无 context:doc 与纯文本都不出 footer(无原料不渲染)
  await ch.send("dm:conv402", doc({ docId: "f2", sessionKey: "msteams:dm:conv402" }));
  const docNoCtx = lastText();
  await ch.send("dm:conv402", "无 footer 纯文本");
  const textNoCtx = lastText();
  ok(docNoCtx.includes("带 footer 的正文") && !docNoCtx.includes("— 模型 ") && textNoCtx === "无 footer 纯文本", "⑪无 context → 不出 footer(doc 与纯文本均无 — 模型 )");
  // stream:footer 随终稿快照的 doc.context 在渲染器里出,恰一份(不在 stream 路径重复拼)
  const snap = (over = {}) => ({ version: 1, format: "report", docId: "liveF", sessionKey: "msteams:dm:conv403", blocks: [{ type: "Text", id: "body", text: "流式正文" }], final: false, ...over });
  await ch.stream("dm:conv403", (async function* () { yield snap(); yield snap({ final: true, context: ctx }); })(), { sessionKey: "msteams:dm:conv403" });
  const streamOut = lastText();
  ok(streamOut.endsWith(footerLine) && streamOut.split("— 模型 ").length === 2, "⑪stream 终稿快照带 context → footer 恰出现一次(不重复拼)");
}

finish();
