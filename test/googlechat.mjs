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

finish();
