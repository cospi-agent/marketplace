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

finish();
