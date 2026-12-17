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

// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡(cards v1 更新面复杂=降级新消息)/ worker 报告并卡 / turn 错误态
{
  const cardApi = makeApi({ secrets: [SECRET], env: { GCAM_VERIFY_TOKEN: "vtoken", COSPI_TOKEN: undefined } });
  const { fetch: cf, calls: ccalls } = mockFetch(async () => res(200, {}));
  setup(cardApi.api, { webhook_url: WEBHOOK, daemon_url: "http://127.0.0.1:3999", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url === WEBHOOK).map((c) => JSON.parse(c.body).text);
  await ch.sendCard("dm:spaces/dm-XYZ", {
    kind: "final",
    body: `干完了 ${SECRET}`,
    sessionKey: "googlechat:dm:spaces/dm-XYZ",
    progressLines: ["ready: ok"],
    toolTrace: [
      { tool: "shell", ok: true, durationMs: 123 },
      { tool: "web", ok: false, durationMs: null },
    ],
    footer: "tkt-1 · ready",
  });
  const first = texts().at(-1) ?? "";
  ok(first.includes("✓ shell 123ms"), "⑥toolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web"), "⑥toolTrace 结构化:失败工具行渲染");
  ok(!/✗ web \d/.test(first) && !first.includes("✗ web 0ms"), "⑥durationMs=null 不伪 0(未知时长不显示毫秒)");
  ok(first.includes("· ready: ok") && first.includes("干完了") && first.includes("tkt-1"), "⑥正文/进度行/页脚不丢(工具行零丢失)");
  ok(first.includes("[REDACTED]") && !first.includes(SECRET), "⑥整卡过 api.redact(零明文泄漏)");
  // ⑦ live 卡:incoming webhook 无编辑面 → 降级新消息(同 sessionKey 第二卡仍走出站,含新 body)
  await ch.sendCard("dm:spaces/dm-XYZ", { kind: "progress", body: "改主意了", sessionKey: "googlechat:dm:spaces/dm-XYZ", progressLines: [], toolTrace: [], footer: "tkt-1" });
  ok(texts().length === 2, "⑦同 sessionKey 第二卡=降级新消息(仍走出站,无更新面不静默丢卡)");
  ok((texts().at(-1) ?? "").includes("改主意了"), "⑦第二卡含新 body");
  // ⑧ worker 报告并卡:两份同 sessionKey → 降级型最后一张新消息含全部报告段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: "googlechat:dm:spaces/dm-XYZ", ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: "googlechat:dm:spaces/dm-XYZ", ok: true });
  await delay(5);
  ok(texts().length === 4, "⑧两份报告各走出站一条(第一份不吞,降级型逐条投递)");
  const merged = texts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告:最后一张消息含全部两段");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.sendCard("dm:spaces/AAA", {
    kind: "error",
    body: "执行出错(StreamProviderError): boom",
    sessionKey: "googlechat:dm:spaces/AAA",
    progressLines: [],
    toolTrace: [],
    error: { kind: "StreamProviderError", message: "boom" },
    footer: "tkt-2 · failed",
  });
  const errCard = texts().at(-1) ?? "";
  ok(errCard.includes("执行出错") && errCard.includes("StreamProviderError") && errCard.includes("boom"), "⑨turn 错误态显式渲染(不空卡)");
  ok(errCard.includes("⚠ StreamProviderError: boom"), "⑨错误行显式 kind: message(不静默)");
}
finish();
