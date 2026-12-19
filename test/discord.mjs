// plugins/discord.ts 测试:Gateway 握手/心跳/seq、MESSAGE_CREATE 入站过滤、陌生人 Pairing 认领、
// interactions ed25519 验签、脱敏、onStop 生命周期。零网络(ws_factory + fetch 注入)。
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish, flush } from "./harness.mjs";

const { default: setup } = await import("../plugins/discord.ts");

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

const SECRET = "huntr2-beef"; // 出站脱敏探针
const BOT_TOKEN = "disc-secret";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pubHex = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const sign = (ts, rawBody) => cryptoSign(null, Buffer.from(`${ts}${rawBody}`, "utf8"), privateKey).toString("hex");

// —— 注入 fetch:discord REST + daemon 认领面 ——
const state = { identities: [], listFail: false };
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  const body = call.body ? JSON.parse(call.body) : {};
  if (call.url.includes("/v1/admin/identity")) {
    if (body.op === "list") {
      if (state.listFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, identities: state.identities });
    }
    return res(200, { ok: true, code: "CODE123", expiresTs: "2026-12-16T12:00:00.000Z" });
  }
  return res(200, { ok: true });
});

// —— 注入 WS:记录 send/close ——
const sockets = [];
const ws_factory = (url) => {
  const ws = {
    url,
    sent: [],
    closeCount: 0,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      this.sent.push(JSON.parse(data));
    },
    close() {
      this.closeCount++;
      this.onclose?.();
    },
  };
  sockets.push(ws);
  return ws;
};

const { api, calls } = makeApi({
  secrets: [SECRET],
  env: { DISCORD_BOT_TOKEN: BOT_TOKEN, DISCORD_PUBLIC_KEY: pubHex, COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  guild_ids: ["g1"],
  bot_user_id: "999",
  allow_users: ["u-allow"],
  daemon_url: "http://127.0.0.1:3999",
  ws_factory,
  fetch: fakeFetch,
});

const sock = sockets[0];
ok(!!sock, "Gateway 工厂被调用,WS 已建");

// 握手:HELLO(op 10)→ identify(op 2)+ 心跳定时器
sock.onmessage({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30 } }) });
const identify = sock.sent[0];
ok(identify?.op === 2 && identify.d.intents === 512 + 4096 + 32768, "①HELLO → identify intents=(1<<9)|(1<<12)|(1<<15)");
ok(identify?.d.token === BOT_TOKEN && !!identify.d.properties, "①identify 携带裸 token + properties");

function drive(frame) {
  sock.onmessage({ data: JSON.stringify(frame) });
}

// 私聊(allow_users 直通)→ ingest dm:<channel_id>
drive({ op: 0, s: 5, t: "MESSAGE_CREATE", d: { author: { id: "u-allow" }, channel_id: "c1", content: "hello" } });
await delay(5);
{
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:c1" && ing.user === "u-allow" && ing.text === "hello", "②私聊 MESSAGE_CREATE → ingest dm:<channel_id>");
}

// 陌生人私聊 → 不 ingest + 一次性认领码话术
{
  const before = calls.ingest.length;
  drive({ op: 0, s: 6, t: "MESSAGE_CREATE", d: { author: { id: "u-stranger" }, channel_id: "c2", content: "hi" } });
  await delay(5);
  ok(calls.ingest.length === before, "陌生人私聊绝不 ingest");
  const out = fcalls.find((c) => c.url.includes("/channels/c2/messages"));
  const content = out ? JSON.parse(out.body).content : "";
  ok(content.includes("认领码 CODE123") && content.includes("cospi identity bind CODE123"), "陌生人回认领码话术(含 code/bind 命令)");
  ok(calls.submit.length === 0, "陌生人不静默映射/派单(submit 零调用)");
}

// 绑定后(person_id 非空)→ 放行 ingest
{
  state.identities = [{ provider: "discord", external_id: "u-bound", person_id: "p1" }];
  drive({ op: 0, s: 7, t: "MESSAGE_CREATE", d: { author: { id: "u-bound" }, channel_id: "c3", content: "bound says" } });
  await delay(5);
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:c3" && ing.text === "bound says", "绑定后放行 ingest");
}

// daemon 失败 → fail-closed
{
  state.listFail = true;
  const before = calls.ingest.length;
  drive({ op: 0, s: 8, t: "MESSAGE_CREATE", d: { author: { id: "u-fail" }, channel_id: "c4", content: "help" } });
  await delay(5);
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const out = fcalls.filter((c) => c.url.includes("/channels/c4/messages")).at(-1);
  const content = out ? JSON.parse(out.body).content : "";
  ok(content.includes("拒绝") && content.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// 群聊:guild_ids 白名单、mention/触发词过滤、剥词
{
  const before = calls.ingest.length;
  drive({ op: 0, s: 9, t: "MESSAGE_CREATE", d: { author: { id: "u1" }, channel_id: "cg", guild_id: "g1", content: "纯闲聊" } });
  await delay(5);
  ok(calls.ingest.length === before, "群聊无 mention/触发词不 ingest");

  drive({ op: 0, s: 10, t: "MESSAGE_CREATE", d: { author: { id: "u1" }, channel_id: "cg", guild_id: "g1", content: "/cospi 干活" } });
  await delay(5);
  const ing1 = calls.ingest.at(-1);
  ok(ing1?.target === "group:cg" && ing1.text === "干活", "群聊触发词命中 → ingest group:<channel_id> 且剥词");

  drive({ op: 0, s: 11, t: "MESSAGE_CREATE", d: { author: { id: "u1" }, channel_id: "cg", guild_id: "g1", content: "<@999> 干活" } });
  await delay(5);
  const ing2 = calls.ingest.at(-1);
  ok(ing2?.target === "group:cg" && ing2.text === "干活", "群聊 <@bot_user_id> mention → ingest 且剥 mention");

  drive({ op: 0, s: 12, t: "MESSAGE_CREATE", d: { author: { id: "u1" }, channel_id: "cg2", guild_id: "g2", content: "/cospi 白名单外" } });
  await delay(5);
  ok(calls.ingest.at(-1) === ing2, "guild_ids 白名单外忽略不 ingest");

  drive({ op: 0, s: 12, t: "MESSAGE_CREATE", d: { author: { id: "b1", bot: true }, channel_id: "cg", guild_id: "g1", content: "/cospi bot" } });
  await delay(5);
  ok(calls.ingest.at(-1) === ing2, "author.bot 忽略不 ingest");
}

// 心跳:op 1 携带 d=seq(seq 记事件帧的 s)
{
  await delay(80);
  const hb = sock.sent.filter((f) => f.op === 1);
  ok(hb.length >= 2 && hb.every((f) => typeof f.d === "number") && hb.at(-1).d === 12, `心跳 op 1 携带 d=seq(=12,已发 ${hb.length} 次)`);
}

// resolveSender / resolveTarget 无状态翻译
{
  const def = calls.channels[0];
  ok(def.name === "discord", "③channel name=discord");
  const s = def.resolveSender({ target: "dm:c1", user: "u-allow", text: "x", raw: { author: { id: "u-allow" } } });
  ok(s?.provider === "discord" && s?.external_id === "u-allow", "③resolveSender: raw.author.id → provider=discord");
  ok(JSON.stringify(def.resolveTarget("dm:5")) === JSON.stringify({ kind: "dm", id: "5" }), "③resolveTarget dm:<id>");
  ok(JSON.stringify(def.resolveTarget("group:9")) === JSON.stringify({ kind: "group", id: "9" }), "③resolveTarget group:<id>");
}

// interactions:验签 + PING/PONG
{
  const ih = calls.http.find((h) => h.path === "interactions");
  ok(ih?.method === "POST", "挂出 POST interactions 路由");
  const rawBody = JSON.stringify({ type: 1, id: "1" });
  const ts = String(Math.floor(Date.now() / 1000));
  const fireI = async (headers) => {
    const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/interactions", body: rawBody, headers });
    await ih.handler(req, r, url);
    return sent;
  };
  ok((await fireI({ "x-signature-timestamp": ts, "x-signature-ed25519": "00".repeat(64) })).status === 401, "①错 ed25519 签名 → 401");
  ok((await fireI({ "x-signature-timestamp": ts })).status === 401, "①缺签名头 → 401");
  ok((await fireI({})).status === 401, "①缺 timestamp → 401");
  const sent = await fireI({ "x-signature-timestamp": ts, "x-signature-ed25519": sign(ts, rawBody) });
  ok(sent.status === 200 && sent.body === '{"type":1}', "PING(type 1)→ 200 {type:1} pong");
  // 未配 public_key 一律 401(不裸奔)
  const bare = makeApi({ secrets: [], env: { DISCORD_BOT_TOKEN: BOT_TOKEN, DISCORD_PUBLIC_KEY: undefined, COSPI_TOKEN: undefined } });
  setup(bare.api, {
    ws_factory: () => ({ sent: [], closeCount: 0, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
    fetch: fakeFetch,
  });
  const bh = bare.calls.http.find((h) => h.path === "interactions");
  const { req, res: r, url, sent: bsent } = makeReqRes({ method: "POST", url: "/interactions", body: rawBody, headers: { "x-signature-timestamp": ts, "x-signature-ed25519": sign(ts, rawBody) } });
  await bh.handler(req, r, url);
  ok(bsent.status === 401, "①未配 public_key → 一律 401");
  for (const fn of bare.calls.stops) await fn();
}

// ④ 出站脱敏零泄漏
{
  await calls.channels[0].send("dm:c1", `leak ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.includes("/channels/c1/messages")).at(-1);
  ok(out.headers.authorization === `Bot ${BOT_TOKEN}`, "send 用 `Bot <token>` 鉴权头");
  ok(JSON.parse(out.body).content === "leak [REDACTED]!", "④send 文本经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
}

// ⑤ onStop:ws.close + 心跳停 + 零悬空句柄
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛");
  ok(sock.closeCount === 1, "⑤onStop 后 ws.close 被调");
  const n = sock.sent.filter((f) => f.op === 1).length;
  await delay(80);
  ok(sock.sent.filter((f) => f.op === 1).length === n, "⑤onStop 后心跳不再触发");
  ok(sock.sent.filter((f) => f.op === 2).length === 1 && sockets.length === 1, "⑤onStop 后无重连(句柄已清)");
}


// ⑥-⑨ issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string) / 同会话整份替换(PATCH) / worker 报告并卡 / 错误态
{
  const cardApi = makeApi({ secrets: [], env: { DISCORD_BOT_TOKEN: BOT_TOKEN, DISCORD_PUBLIC_KEY: undefined, COSPI_TOKEN: undefined } });
  let failUpdate = false;
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.method === "POST") return res(200, { id: "777" });
    if (failUpdate) return res(500, {});
    return res(200, { id: "777" });
  });
  setup(cardApi.api, {
    ws_factory: () => ({ send() {}, close() {}, onmessage: null, onclose: null, onerror: null }),
    fetch: cf,
  });
  const ch = cardApi.calls.channels[0];
  const key = "discord:dm:C300";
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
  const first = ccalls.find((c) => c.method === "POST" && c.url.includes("/channels/C300/messages"))?.body ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 同 (target,sessionKey) 后续快照=整份替换(PATCH /channels/{cid}/messages/{mid} 就地替换,不发散卡);更新失败→降级新消息
  await ch.send("dm:C300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  const edits = ccalls.filter((c) => c.method === "PATCH");
  ok(edits.length === 1 && edits[0].url.includes("/channels/C300/messages/777") && edits[0].body.includes("改主意了"), "⑦同 sessionKey 后续快照=PATCH 整份替换(message_id 就地替换)");
  ok(ccalls.filter((c) => c.method === "POST" && c.url.includes("/messages")).length === 1, "⑦整份替换不散发卡(无第二条 POST message)");
  failUpdate = true;
  await ch.send("dm:C300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "降级新消息" }] }, { sessionKey: key });
  const posts = ccalls.filter((c) => c.method === "POST" && c.url.includes("/messages"));
  ok(posts.length === 2 && posts.at(-1).body.includes("降级新消息"), "⑦更新失败→降级新消息(不吞错不失联)");
  failUpdate = false;
  // ⑧ worker 报告并卡:两份同 sessionKey → 整份替换含两段(不再散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await delay(5);
  const merged = ccalls.filter((c) => c.method === "PATCH").at(-1)?.body ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并入同一 live 文档(整份替换含两段)");
  // ⑨ 错误态:doc.error 显式渲染(不空文档)
  await ch.send("dm:C301", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "discord:dm:C301",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = ccalls.filter((c) => c.method === "POST" && c.url.includes("/messages")).at(-1)?.body ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
  // ⑩ stream 实时面:整份快照逐个 upsert 到同一 message(不逐 delta)
  const patchBefore = ccalls.filter((c) => c.method === "PATCH").length;
  const snap = (text) => ({ version: 1, format: "report", docId: "live1", sessionKey: key, blocks: [{ type: "Text", id: "body", text }], final: false });
  await ch.stream("dm:C300", (async function* () { yield snap("流1"); yield snap("流2"); })(), { sessionKey: key });
  const streamedPatch = ccalls.filter((c) => c.method === "PATCH");
  ok(streamedPatch.length === patchBefore + 2 && streamedPatch.at(-1).body.includes("流2"), "⑩stream 整份快照逐个 upsert 到同一 message");
  // ⑪ #25 footer:doc.context 五事实进同一条消息正文末行(同一次 redact);无 context 不渲染空 footer;纯文本 opts.context 同渲染
  const fctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send("dm:C302", { version: 1, format: "report", docId: "f1", sessionKey: "discord:dm:C302", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx });
  const withFooter = JSON.parse(ccalls.filter((c) => c.method === "POST" && c.url.includes("/channels/C302/messages")).at(-1).body).content;
  ok(
    withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥"),
    "⑪渠道 footer:doc.context 五事实(模型/别名/票/上下文/花费)在正文末行且不单独成条",
  );
  await ch.send("dm:C303", { version: 1, format: "report", docId: "f2", sessionKey: "discord:dm:C303", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] });
  await ch.send("dm:C303", "纯文本无 context", { sessionKey: "discord:dm:C303" });
  const noFooter = ccalls.filter((c) => c.method === "POST" && c.url.includes("/channels/C303/messages")).map((c) => JSON.parse(c.body).content);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ")), "⑪无 context(doc/纯文本)→ 不渲染 footer(无 `— 模型 ` 段)");
  await ch.send("dm:C304", "纯文本带 context", { sessionKey: "discord:dm:C304", context: fctx });
  const textFooter = JSON.parse(ccalls.filter((c) => c.method === "POST" && c.url.includes("/channels/C304/messages")).at(-1).body).content;
  ok(textFooter.endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪纯文本支路:opts.context → 同一行 footer 接在回复末尾");
  // stream 面:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer
  await ch.stream("dm:C305", (async function* () {
    yield { version: 1, format: "report", docId: "live2", sessionKey: "discord:dm:C305", final: false, blocks: [{ type: "Text", id: "body", text: "中间快照" }] };
    yield { version: 1, format: "report", docId: "live2", sessionKey: "discord:dm:C305", final: true, blocks: [{ type: "Text", id: "body", text: "终稿快照" }], context: fctx };
  })(), { sessionKey: "discord:dm:C305" });
  const streamPayloads = ccalls.filter((c) => c.url.includes("/channels/C305/messages")).map((c) => JSON.parse(c.body).content);
  ok(streamPayloads.length === 2 && !streamPayloads[0].includes("— 模型 ") && streamPayloads[1].endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪stream:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer");
}

finish();
