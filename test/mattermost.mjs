// plugins/mattermost.ts 测试:Outgoing Webhook token 校验、form 载荷解析、群/私 target 判定(team_id 旁证)、
// post_id 去重、陌生人 Pairing 认领(fail-closed)、出站脱敏、onStop。零网络。
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/mattermost.ts");

const SECRET = "mm-probe-SECRET"; // 出站脱敏探针(出现在待发文本里)
const BOT_TOKEN = "mm-bot-XYZ";
const OUT_TOKEN = "mm-out-TOK";

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}
function form(obj) {
  return new URLSearchParams(obj).toString();
}

// —— 注入 fetch:Mattermost REST 出站 + daemon 认领面 ——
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
  return res(200, { ok: true, id: "post1" });
});

state.identities = [{ provider: "mattermost", external_id: "U2", person_id: "pU2" }];
const { api, calls } = makeApi({
  secrets: [SECRET],
  env: { MM_BOT_TOKEN: BOT_TOKEN, MM_OUTGOING_TOKEN: OUT_TOKEN, COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  server_url: "https://mm.example.com/",
  team_id: "t1",
  allow_users: ["U200"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const postWh = calls.http.find((h) => h.path === "webhook" && h.method === "POST");
ok(!!postWh, "挂出 POST webhook 路由");

async function fire(fields) {
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/webhook", body: form(fields) });
  await postWh.handler(req, r, url);
  return sent;
}
const base = { token: OUT_TOKEN, team_id: "t1", team_domain: "acme", user_name: "u1" };

// —— ① token 校验失败 401(绝不裸奔)——
{
  const before = calls.ingest.length;
  const sent = await fire({ ...base, channel_id: "C1", user_id: "U1", post_id: "P0", text: "hi", token: "WRONG" });
  ok(sent.status === 401, "①token 不匹配 → 401");
  const sent2 = await fire({ ...base, token: "", channel_id: "C1", user_id: "U1", post_id: "P0", text: "hi" });
  ok(sent2.status === 401, "①缺 token 字段 → 401");
  ok(calls.ingest.length === before, "①token 校验失败不 ingest");
}
{
  // 未配置 outgoing_token 一律 401(不裸奔)
  const bare = makeApi({ secrets: [], env: { MM_BOT_TOKEN: undefined, MM_OUTGOING_TOKEN: undefined, COSPI_TOKEN: undefined } });
  setup(bare.api, { server_url: "https://mm.example.com", fetch: fakeFetch });
  const h = bare.calls.http.find((x) => x.path === "webhook");
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/webhook", body: form({ ...base, channel_id: "C1", user_id: "U1", text: "hi" }) });
  await h.handler(req, r, url);
  ok(sent.status === 401, "①未配 outgoing_token → 一律 401");
}

// —— ② 合法入站(频道)→ ingest group:<channel_id>,触发词剥除 ——
{
  const sent = await fire({ ...base, channel_id: "C1", channel_type: "O", user_id: "U1", post_id: "P1", text: "/cospi 帮我看看" });
  ok(sent.status === 200 && sent.body === "{}", "②合法载荷 → 200 {}");
  const ing = calls.ingest.at(-1);
  ok(!!ing && ing.target === "group:C1" && ing.user === "U1" && ing.text === "帮我看看", "②频道 ingest target=group:<channel_id> user=user_id 且剥触发词");
}

// —— ③ resolveSender/resolveTarget + 群/私区分(channel_type / team_id 旁证)——
{
  const def = calls.channels[0];
  ok(def.name === "mattermost", "③channel name=mattermost");
  const s = def.resolveSender({ target: "dm:C2", user: "U2", text: "x", raw: { user_id: "U2" } });
  ok(s?.provider === "mattermost" && s?.external_id === "U2", "③resolveSender: raw.user_id → provider=mattermost");
  ok(JSON.stringify(def.resolveTarget("dm:4")) === JSON.stringify({ kind: "dm", id: "4" }), "③resolveTarget dm:<id>");
  ok(JSON.stringify(def.resolveTarget("group:6")) === JSON.stringify({ kind: "group", id: "6" }), "③resolveTarget group:<id>");

  const before = calls.ingest.length;
  const sent = await fire({ ...base, channel_id: "C2", channel_type: "D", user_id: "U2", post_id: "P2", text: "hello dm" });
  const ing = calls.ingest.at(-1);
  ok(sent.status === 200 && calls.ingest.length === before + 1 && ing.target === "dm:C2" && ing.text === "hello dm", "③channel_type=D → 私聊 dm:<channel_id>");

  // channel_type 缺失:config.team_id 旁证;无旁证一律 group:<channel_id>
  const before2 = calls.ingest.length;
  const sent2 = await fire({ ...base, channel_id: "C3", user_id: "U2", post_id: "P3", text: "/cospi no type" });
  ok(sent2.status === 200 && calls.ingest.length === before2 + 1 && calls.ingest.at(-1).target === "group:C3", "③无 channel_type 且 team_id 旁证成立 → 一律 group:<channel_id>");

  const before3 = calls.ingest.length;
  const sent3 = await fire({ ...base, channel_id: "C9", team_id: "t2", user_id: "U2", post_id: "P9", text: "cross team" });
  ok(sent3.status === 403 && calls.ingest.length === before3, "③team_id 旁证不成立(串团队)→ 403 拒绝");
}

// —— ⑦ post_id 重放不重复 ingest ——
{
  const before = calls.ingest.length;
  await fire({ ...base, channel_id: "C1", channel_type: "O", user_id: "U1", post_id: "P1", text: "/cospi 帮我看看" });
  ok(calls.ingest.length === before, "⑦同 post_id 重放不重复 ingest");
}

// —— ⑥ 陌生人私聊:不 ingest + bot 发帖认领码;allow_users 直通;daemon 失败 fail-closed ——
{
  const before = calls.ingest.length;
  await fire({ ...base, channel_id: "CD1", channel_type: "D", user_id: "999", post_id: "P10", text: "hi stranger" });
  ok(calls.ingest.length === before, "⑥陌生人私聊绝不 ingest");
  const out = fcalls.find((c) => c.url.endsWith("/api/v4/posts") && c.body?.includes("认领码 CODE123"));
  const msg = out ? JSON.parse(out.body).message : "";
  ok(msg.includes("认领码 CODE123") && msg.includes("cospi identity bind CODE123") && msg.includes("2026-12-16T12:00:00.000Z"), "⑥陌生人回认领码话术(含 code/到期/bind 命令)");
  ok(out && JSON.parse(out.body).channel_id === "CD1", "⑥认领话术回到同一 dm 频道");
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");
}
{
  const before = calls.ingest.length;
  await fire({ ...base, channel_id: "CD2", channel_type: "D", user_id: "U200", post_id: "P11", text: "allow me" });
  const ing = calls.ingest.at(-1);
  ok(calls.ingest.length === before + 1 && ing.target === "dm:CD2" && ing.text === "allow me", "⑥allow_users 直接放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes('"U200"'));
  ok(daemonCalls.length === 0, "⑥allow_users 不打 daemon 认领面");
}
{
  state.listFail = true;
  const before = calls.ingest.length;
  await fire({ ...base, channel_id: "CD3", channel_type: "D", user_id: "400", post_id: "P12", text: "help" });
  ok(calls.ingest.length === before, "⑥daemon 不可达 fail-closed 不 ingest");
  const out = fcalls.filter((c) => c.url.endsWith("/api/v4/posts")).at(-1);
  const msg = out ? JSON.parse(out.body).message : "";
  ok(msg.includes("拒绝") && msg.includes("fail-closed"), "⑥daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// —— ④ 出站脱敏零泄漏 ——
{
  await calls.channels[0].send("group:C1", `password is ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.endsWith("/api/v4/posts")).at(-1);
  ok(out.url === "https://mm.example.com/api/v4/posts", "④出站 POST <server_url>/api/v4/posts(尾斜杠归一)");
  const parsed = JSON.parse(out.body);
  ok(parsed.channel_id === "C1" && parsed.message === "password is [REDACTED]!", "④send 文本经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
  ok(out.headers.authorization === `Bearer ${BOT_TOKEN}`, "④出站 authorization 用 Bearer <bot_token>");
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


// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡更新帧(PUT /api/v4/posts/{id})/ worker 报告并卡 / turn 错误态
{
  const cardApi = makeApi({ secrets: [], env: { MM_BOT_TOKEN: BOT_TOKEN, MM_OUTGOING_TOKEN: undefined, COSPI_TOKEN: undefined } });
  let failUpdate = false;
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.method === "POST") return res(200, { id: "post9" });
    if (failUpdate) return res(500, {});
    return res(200, { id: "post9" });
  });
  setup(cardApi.api, { server_url: "https://mm.example.com/", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const key = "mattermost:dm:C300";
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
  const first = ccalls.find((c) => c.method === "POST")?.body ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 同 (target,sessionKey) 后续快照=整份替换(PUT /api/v4/posts/{id} 整帖替换,不发散卡);更新失败→降级新消息
  await ch.send("dm:C300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  const edits = ccalls.filter((c) => c.method === "PUT");
  ok(edits.length === 1 && edits[0].url === "https://mm.example.com/api/v4/posts/post9" && edits[0].body.includes("改主意了") && edits[0].body.includes("post9"), "⑦同 sessionKey 后续快照=PUT /api/v4/posts/{id} 整份替换(post_id 就地替换)");
  ok(ccalls.filter((c) => c.method === "POST").length === 1, "⑦整份替换不发散卡(无第二条 create post)");
  failUpdate = true;
  await ch.send("dm:C300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "降级新消息" }] }, { sessionKey: key });
  const posts = ccalls.filter((c) => c.method === "POST");
  ok(posts.length === 2 && posts.at(-1).body.includes("降级新消息"), "⑦更新失败→降级新消息(不吞错不失联)");
  failUpdate = false;
  // ⑧ worker 报告并卡:两份同 sessionKey → 整份替换含两段(不再散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await delay(5);
  const merged = ccalls.filter((c) => c.method === "PUT").at(-1)?.body ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并入同一 live 文档(整份替换含两段)");
  // ⑨ 错误态:doc.error 显式渲染(不空文档)
  await ch.send("dm:C301", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "mattermost:dm:C301",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = ccalls.filter((c) => c.method === "POST").at(-1)?.body ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
  // ⑩ stream 实时面:整份快照逐个 upsert 到同一 post(不逐 delta)
  const putBefore = ccalls.filter((c) => c.method === "PUT").length;
  const snap = (text) => ({ version: 1, format: "report", docId: "live1", sessionKey: key, blocks: [{ type: "Text", id: "body", text }], final: false });
  await ch.stream("dm:C300", (async function* () { yield snap("流1"); yield snap("流2"); })(), { sessionKey: key });
  const streamedPut = ccalls.filter((c) => c.method === "PUT");
  ok(streamedPut.length === putBefore + 2 && streamedPut.at(-1).body.includes("流2"), "⑩stream 整份快照逐个 upsert 到同一 post");
}

// ⑪ issue#25 footer:doc.context / opts.context → 正文末行(模型/路由/票/上下文/花费);无原料一行不出
{
  const { fetch: ff, calls: ffcalls } = mockFetch(async () => res(200, { id: "postF" }));
  const fApi = makeApi({ secrets: [], env: { MM_BOT_TOKEN: BOT_TOKEN, MM_OUTGOING_TOKEN: undefined, COSPI_TOKEN: undefined } });
  setup(fApi.api, { server_url: "https://mm.example.com/", fetch: ff });
  const ch = fApi.calls.channels[0];
  const lastMsg = () => (ffcalls.at(-1) ? JSON.parse(ffcalls.at(-1).body).message : "");
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const footerLine = "— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020";
  const doc = (over = {}) => ({ version: 1, format: "report", docId: "f1", sessionKey: "mattermost:group:C400", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer 的正文" }], ...over });
  await ch.send("group:C400", doc({ context: ctx }));
  const withFooter = lastMsg();
  ok(
    withFooter.includes("带 footer 的正文") && withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥"),
    "⑪doc.context → payload 同时含模型 id/(router)/票/150→30/¥",
  );
  ok(withFooter.endsWith(`\n\n${footerLine}`), "⑪footer 整行接在正文之后(\\n\\n 分栏,同一次 redact)");
  await ch.send("group:C401", "纯文本回复", { context: ctx });
  ok(lastMsg() === `纯文本回复\n\n${footerLine}`, "⑪纯文本回复走 opts.context 同样出 footer");
  // 无 context:doc 与纯文本都不出 footer(无原料不渲染)
  await ch.send("group:C402", doc({ docId: "f2", sessionKey: "mattermost:group:C402" }));
  const docNoCtx = lastMsg();
  await ch.send("group:C402", "无 footer 纯文本");
  const textNoCtx = lastMsg();
  ok(docNoCtx.includes("带 footer 的正文") && !docNoCtx.includes("— 模型 ") && textNoCtx === "无 footer 纯文本", "⑪无 context → 不出 footer(doc 与纯文本均无 — 模型 )");
  // stream:footer 随终稿快照的 doc.context 在渲染器里出,恰一份(不在 stream 路径重复拼)
  const snap = (over = {}) => ({ version: 1, format: "report", docId: "liveF", sessionKey: "mattermost:group:C403", blocks: [{ type: "Text", id: "body", text: "流式正文" }], final: false, ...over });
  await ch.stream("group:C403", (async function* () { yield snap(); yield snap({ final: true, context: ctx }); })(), { sessionKey: "mattermost:group:C403" });
  const streamOut = lastMsg();
  ok(streamOut.endsWith(footerLine) && streamOut.split("— 模型 ").length === 2, "⑪stream 终稿快照带 context → footer 恰出现一次(不重复拼)");
}

finish();
