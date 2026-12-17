// custom-channel-bridge 测试:零网络。覆盖 ①错签名/过期时间戳 401 ②合法入站 ingest 一次且
// target/user/text 正确 ③群聊/私聊隔离与 resolveTarget 区分 ④出站脱敏零明文 ⑤出站带 AbortSignal
// ⑥缺字段 400 ⑦onStop 干净退出(中止在途出站)+ 自定义字段映射。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/custom-channel-bridge.ts");

const SECRET = "bridge-hmac-s3cr3t";
const TOKEN = "outbound-tok-1";
const INJECT = "leak-hush-s3cr3t"; // 注入密钥:出站 body 必须无明文

/** 入站请求:X-Cospi-Timestamp/X-Cospi-Signature = hex(hmac_sha256(secret, `${ts}.${rawBody}`))。 */
function inboundReq(bodyObj, opts = {}) {
  const secret = opts.secret ?? SECRET;
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  const raw = JSON.stringify(bodyObj);
  const sig = opts.sig ?? createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex");
  return makeReqRes({
    method: "POST",
    url: "/inbound",
    body: raw,
    headers: { "x-cospi-timestamp": String(ts), "x-cospi-signature": sig },
  });
}

async function postInbound(handler, bodyObj, opts) {
  const { req, res: r, url, sent } = inboundReq(bodyObj, opts);
  const ret = await handler(req, r, url);
  return { ret, sent };
}

// ——— 1. 验签失败 401 / 过期时间戳 401 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(api, { name: "acme-im", fetch: fakeFetch });
  const handler = calls.http.find((h) => h.path === "inbound").handler;
  ok(calls.http[0].method === "POST", "网关挂 POST /inbound");
  ok((await postInbound(handler, { user: "u1", text: "hi", target: "t1" }, { sig: "0".repeat(64) })).sent.status === 401, "错签名 401");
  ok((await postInbound(handler, { user: "u1", text: "hi", target: "t1" }, { secret: "wrong-secret" })).sent.status === 401, "别家密钥签名 401");
  const stale = Math.floor(Date.now() / 1000) - 1000;
  ok((await postInbound(handler, { user: "u1", text: "hi", target: "t1" }, { ts: stale })).sent.status === 401, "过期时间戳 401(防重放)");
  ok(calls.ingest.length === 0, "401 不 ingest");
}

// ——— 2. 合法入站 → ingest 一次且 target/user/text 正确 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(api, { name: "acme-im", fetch: fakeFetch });
  const handler = calls.http.find((h) => h.path === "inbound").handler;
  const { sent } = await postInbound(handler, { user: "u1", text: "hello", target: "t1" });
  ok(sent.status === 202 && JSON.parse(sent.body).accepted === true, "校验通过 202 {accepted:true}");
  ok(calls.ingest.length === 1, "ingest 恰一次");
  const msg = calls.ingest[0];
  ok(msg.name === "acme-im" && msg.target === "dm:t1" && msg.user === "u1" && msg.text === "hello", "target/user/text 正确(私聊 dm: 前缀)");
  ok(msg.raw && msg.raw.target === "t1", "raw 带原始 body");
}

// ——— 3. 群聊隔离 + resolveTarget/resolveSender 区分 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(api, { name: "acme-im", fetch: fakeFetch });
  const def = calls.channels[0];
  const handler = calls.http.find((h) => h.path === "inbound").handler;
  await postInbound(handler, { user: "u2", text: "hi all", target: "t2", group: "g1" });
  ok(calls.ingest[0].target === "group:g1", "group 字段有值 → target=group:<group>(群消息只回该群)");
  await postInbound(handler, { user: "u3", text: "psst", target: "t3", group: "" });
  ok(calls.ingest[1].target === "dm:t3", "group 空 → target=dm:<target>(私聊)");
  ok(JSON.stringify(def.resolveTarget("group:g1")) === '{"kind":"group","id":"g1"}', "resolveTarget 群 kind=group");
  ok(JSON.stringify(def.resolveTarget("dm:u9")) === '{"kind":"dm","id":"u9"}', "resolveTarget 私聊 kind=dm");
  ok(JSON.stringify(def.resolveSender({ target: "dm:t3", user: "u3", text: "x" })) === '{"provider":"acme-im","external_id":"u3"}', "resolveSender 映射渠道身份");
  ok(JSON.stringify(def.capabilities) === '["dm","group"]', "capabilities=dm/group");
}

// ——— 4. 出站脱敏零明文 + outbound_token 进 body ———
{
  const { fetch: fakeFetch, calls: fc } = mockFetch(() => res(200, { ok: true }));
  const { api, calls } = makeApi({ secrets: [INJECT], env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: TOKEN } });
  setup(api, { name: "acme-im", fetch: fakeFetch });
  const def = calls.channels[0];
  await def.send("dm:t1", `运维报告:发现 ${INJECT} 明文凭据,请轮换`);
  ok(fc.length === 1 && fc[0].url === "https://im.example/out" && fc[0].method === "POST", "send POST outbound_url");
  const body = JSON.parse(fc[0].body);
  ok(body.target === "dm:t1", "body 含 target");
  ok(!fc[0].body.includes(INJECT) && fc[0].body.includes("[REDACTED]"), "出站 body 脱敏零明文(注入 secret)");
  ok(body.authorization === `Bearer ${TOKEN}`, "outbound_token 带 authorization 字段");
}

// ——— 5. 出站超时:fetch 收到 AbortSignal;onStop 中止在途出站 ———
{
  const block = mockFetch(
    (call) =>
      new Promise((_, reject) => {
        if (call.signal?.aborted) reject(new Error("aborted"));
        else call.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const { api, calls } = makeApi({ env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(api, { name: "acme-im", fetch: block.fetch });
  const def = calls.channels[0];
  const inflight = def.send("group:g1", "停机前的最后一条").then(() => false, () => true);
  ok(block.calls[0].signal instanceof AbortSignal, "fetch 收到 AbortSignal(timeout+停机)");
  for (const fn of calls.stops) fn();
  ok(await inflight, "onStop 中止在途出站(交渠道重试)");
  ok(true, "onStop 调用不抛");
  const { fetch: fakeFetch, calls: fc } = mockFetch(() => res(200, {}));
  const boot2 = makeApi({ env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(boot2.api, { name: "acme-im", fetch: fakeFetch });
  await boot2.calls.channels[0].send("dm:t1", "no token");
  ok(JSON.parse(fc[0].body).authorization === undefined, "未配 outbound_token 不带 authorization");
}

// ——— 6. 缺字段 400 / 坏 JSON 400 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(api, { name: "acme-im", fetch: fakeFetch });
  const handler = calls.http.find((h) => h.path === "inbound").handler;
  ok((await postInbound(handler, { user: "u1", target: "t1" })).sent.status === 400, "缺 text 400");
  ok((await postInbound(handler, { user: "u1", text: "hi" })).sent.status === 400, "缺 target/group 400");
  ok((await postInbound(handler, { text: "hi", target: "t1" })).sent.status === 400, "缺 user 400");
  const ts = Math.floor(Date.now() / 1000);
  const raw = "{not-json";
  const bad = makeReqRes({ method: "POST", url: "/inbound", body: raw, headers: { "x-cospi-timestamp": String(ts), "x-cospi-signature": createHmac("sha256", SECRET).update(`${ts}.${raw}`).digest("hex") } });
  await handler(bad.req, bad.res, bad.url);
  ok(bad.sent.status === 400, "坏 JSON 400");
  ok(calls.ingest.length === 0, "400 不 ingest");
}

// ——— 7. 自定义字段映射(user_field/text_field/target_field/group_field)———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(api, {
    name: "acme-im",
    user_field: "sender",
    text_field: "message",
    target_field: "to",
    group_field: "room",
    timeout_ms: 5000,
    fetch: fakeFetch,
  });
  const handler = calls.http.find((h) => h.path === "inbound").handler;
  await postInbound(handler, { sender: "u9", message: "yo", to: "t9", room: "r1" });
  ok(calls.ingest.length === 1 && calls.ingest[0].target === "group:r1" && calls.ingest[0].user === "u9" && calls.ingest[0].text === "yo", "字段映射生效(group→group:r1)");
  await postInbound(handler, { sender: "u9", message: "dm!", to: "t9", room: "" });
  ok(calls.ingest[1].target === "dm:t9", "字段映射生效(dm→dm:t9)");
  ok((await postInbound(handler, { sender: "u9", to: "t9" })).sent.status === 400, "映射后缺 message 仍 400");
}

// ⑥-⑨ issue#23 channel 契约(降级新消息型):结构化 toolTrace / live 卡更新帧也 POST(带累积段) / worker 报告并卡 / turn 错误态
{
  const { fetch: cf, calls: ccalls } = mockFetch(() => res(200, { ok: true }));
  const cardApi = makeApi({ secrets: [], env: { BRIDGE_INBOUND_SECRET: SECRET, BRIDGE_OUTBOUND_URL: "https://im.example/out", BRIDGE_OUTBOUND_TOKEN: undefined } });
  setup(cardApi.api, { name: "acme-im", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const outTexts = () => ccalls.filter((c) => c.url === "https://im.example/out").map((c) => JSON.parse(c.body).text ?? "");
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const key = "acme-im:dm:t1";
  await ch.sendCard("dm:t1", {
    kind: "final",
    body: "干完了",
    sessionKey: key,
    progressLines: ["ready: ok"],
    toolTrace: [
      { tool: "shell", ok: true, durationMs: 123 },
      { tool: "web", ok: false, durationMs: null },
    ],
    footer: "tkt-1 · ready",
  });
  const first = outTexts().at(-1) ?? "";
  ok(first.includes("[任务完成]") && first.includes("tkt-1"), "⑥kind=final 头部 [任务完成]+footer");
  ok(first.includes("✓ shell 123ms"), "⑥toolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web"), "⑥toolTrace 结构化:失败工具行渲染");
  ok(!/✗ web \d/.test(first) && !first.includes("✗ web 0ms"), "⑥durationMs=null 不伪 0(未知时长不显示毫秒)");
  ok(first.includes("· ready: ok") && first.includes("干完了"), "⑥正文/进度行不丢(工具行零丢失)");
  // ⑦ live 卡更新帧(同 sessionKey)→ 企业 Webhook 无更新 API,降级=再 POST 一条新消息(仍出站,不就地替换)
  const before = outTexts().length;
  await ch.sendCard("dm:t1", { kind: "progress", body: "改主意了", sessionKey: key, progressLines: [], toolTrace: [], footer: "tkt-1" });
  const second = outTexts().at(-1) ?? "";
  ok(outTexts().length === before + 1 && second.includes("改主意了") && !second.includes("干完了"), "⑦同 sessionKey 后续卡降级=第二条新消息(仍出站)");
  // ⑧ worker 报告并卡:两份同 sessionKey → 最后一张含两段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await settle();
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await settle();
  const merged = outTexts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并成一张卡两段(最后一张含两段)");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.sendCard("dm:t2", {
    kind: "error",
    body: "执行出错(StreamProviderError): boom",
    sessionKey: "acme-im:dm:t2",
    progressLines: [],
    toolTrace: [],
    error: { kind: "StreamProviderError", message: "boom" },
    footer: "tkt-2 · failed",
  });
  const errCard = outTexts().at(-1) ?? "";
  ok(errCard.includes("[执行出错]") && errCard.includes("⚠ StreamProviderError: boom"), "⑨turn 错误态显式渲染(不空卡)");
}
finish();
