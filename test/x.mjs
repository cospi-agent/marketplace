// plugins/x.ts 测试:Account Activity CRC 挑战、webhook 验签、DM event ingest、自身消息忽略、
// event id 幂等、陌生人 Pairing 认领、DM 出站脱敏、onStop 生命周期。零网络(fetch 注入)。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/x.ts");

const SECRET = "x-hush-5"; // 出站脱敏探针
const BEARER = "x-bearer-secret";
const WEBHOOK_SECRET = "x-webhook-secret";
const ACCOUNT_ID = "90001";

// —— 注入 fetch:daemon 认领面 + X DM 出站 ——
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
  return res(200, { ok: true });
});

const { api, calls } = makeApi({ secrets: [SECRET], env: { X_BEARER_TOKEN: BEARER, X_WEBHOOK_AUTH_TOKEN: WEBHOOK_SECRET, COSPI_TOKEN: "daemon-tok" } });
setup(api, {
  account_id: ACCOUNT_ID,
  allow_users: ["1001"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const getDef = calls.http.find((h) => h.path === "webhook" && h.method === "GET");
const postDef = calls.http.find((h) => h.path === "webhook" && h.method === "POST");
ok(getDef && postDef, "挂出 GET/POST webhook 两条路由");

const evBody = (id, sender, text, type = "message_create") =>
  JSON.stringify({ direct_message_events: [{ id, type, message_create: { sender_id: sender, message_data: { text } } }] });

async function postEvent(body, sig) {
  const headers = { "content-type": "application/json" };
  if (sig !== undefined) headers["x-twitter-webhooks-signature"] = sig;
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/webhook", body, headers });
  await postDef.handler(req, r, url);
  return sent;
}
const signBody = (rawBody) => `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(rawBody, "utf8").digest("hex")}`;

// ① CRC 挑战:response_token 可独立复算
{
  const { req, res: r, url, sent } = makeReqRes({ method: "GET", url: "/webhook?crc_token=nonce123" });
  await getDef.handler(req, r, url);
  const want = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update("nonce123", "utf8").digest("base64")}`;
  const got = JSON.parse(sent.body);
  ok(sent.status === 200 && got.response_token === want, "①CRC 挑战 response_token = sha256=+base64(HMAC-SHA256) 可独立复算");
}

// ① 验签失败/缺失 → 401 零 ingest
{
  const before = calls.ingest.length;
  ok((await postEvent(evBody("e1", "1002", "hi"), "sha256=deadbeef")).status === 401, "①错 X-Twitter-Webhooks-Signature → 401");
  ok((await postEvent(evBody("e1", "1002", "hi"), undefined)).status === 401, "①缺签名头 → 401");
  ok(calls.ingest.length === before, "①验签失败零 ingest");
}

// ② 合法 DM event → ingest dm:<sender_id>(发信人已绑定 person_id → 放行)
{
  state.identities = [{ provider: "x", external_id: "1002", person_id: "p1" }];
  const raw = evBody("e2", "1002", "hello cospi");
  const sent = await postEvent(raw, signBody(raw));
  const ing = calls.ingest.at(-1);
  ok(sent.status === 200 && sent.body === "{}", "②合法 event → 200");
  ok(
    ing?.target === "dm:1002" && ing.user === "1002" && ing.text === "hello cospi",
    "②ingest dm:<sender_id>(user/text 正确)",
  );
}

// 自身(account_id)消息忽略
{
  const before = calls.ingest.length;
  const raw = evBody("e3", ACCOUNT_ID, "我自己发的");
  await postEvent(raw, signBody(raw));
  ok(calls.ingest.length === before, "自身(account_id)消息忽略不 ingest");
}

// ⑦ event id 重放不重复 ingest
{
  const before = calls.ingest.length;
  const raw = evBody("e2", "1002", "hello cospi");
  const sent = await postEvent(raw, signBody(raw));
  ok(sent.status === 200 && calls.ingest.length === before, "⑦同 event id 重放不重复 ingest");
}

// ⑥ 陌生人:零 ingest + 认领码话术(经 send 出站)+ fail-closed
{
  const before = calls.ingest.length;
  const raw = evBody("e4", "1003", "hi stranger");
  await postEvent(raw, signBody(raw));
  ok(calls.ingest.length === before, "⑥陌生人私信绝不 ingest");
  const out = fcalls.find((c) => c.url.includes("/dm_conversations/with/1003/messages"));
  const text = out ? JSON.parse(out.body).text : "";
  ok(
    text.includes("认领码 CODE123") && text.includes("cospi identity bind CODE123"),
    "⑥陌生人回认领码话术(经 DM 出站,含 code/bind 命令)",
  );
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");

  state.listFail = true;
  const raw2 = evBody("e5", "1004", "help");
  await postEvent(raw2, signBody(raw2));
  ok(calls.ingest.length === before, "⑥daemon 不可达 fail-closed 不 ingest");
  const out2 = fcalls.filter((c) => c.url.includes("/dm_conversations/with/1004/messages")).at(-1);
  const text2 = out2 ? JSON.parse(out2.body).text : "";
  ok(text2.includes("拒绝") && text2.includes("fail-closed"), "⑥daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;

  // 绑定后放行
  state.identities = [{ provider: "x", external_id: "1005", person_id: "p1" }];
  const raw3 = evBody("e6", "1005", "bound says");
  await postEvent(raw3, signBody(raw3));
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:1005" && ing.text === "bound says", "⑥绑定后放行 ingest");

  // allow_users 直通
  const raw4 = evBody("e7", "1001", "allowed");
  await postEvent(raw4, signBody(raw4));
  const ing2 = calls.ingest.at(-1);
  ok(ing2?.target === "dm:1001" && ing2.text === "allowed", "⑥allow_users 放行 → ingest");
}

// ④ send:端点/载荷正确 + 文本 redact,零明文
{
  await calls.channels[0].send("dm:2002", `leak ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.includes("/dm_conversations/with/2002/messages")).at(-1);
  ok(out.url === "https://api.x.com/2/dm_conversations/with/2002/messages", "④send POST <api_base>/dm_conversations/with/<id>/messages");
  ok(out.headers.authorization === `Bearer ${BEARER}`, "④send 用 Bearer 鉴权");
  ok(JSON.parse(out.body).text === "leak [REDACTED]!", "④载荷 {text} 经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
}

// resolveSender / resolveTarget / capabilities
{
  const def = calls.channels[0];
  ok(def.name === "x", "channel name=x");
  ok(JSON.stringify(def.capabilities) === JSON.stringify(["dm"]), "capabilities = [dm]");
  const s = def.resolveSender({ target: "dm:1002", user: "1002", text: "x", raw: { sender_id: "1002" } });
  ok(s?.provider === "x" && s?.external_id === "1002", "resolveSender: raw.sender_id → provider=x");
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

finish();
