// plugins/telegram.ts 测试:webhook 验签、私聊/群聊入站、陌生人 Pairing 认领、脱敏、长轮询生命周期。零网络。
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/telegram.ts");

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

const SECRET = "huntr2-beef"; // 出站脱敏探针
const BOT_TOKEN = "tg-tok-XYZ";

// —— 注入 fetch:telegram sendMessage + daemon 认领面 + getUpdates ——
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
  if (call.url.includes("getUpdates")) {
    await delay(5); // 模拟网络往返,避免微任务饥饿
    return res(200, { ok: true, result: [] });
  }
  return res(200, { ok: true, result: {} });
});

const { api, calls } = makeApi({
  secrets: [SECRET],
  env: { TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: "hook-sec", COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  mode: "webhook",
  bot_username: "MyCospiBot",
  allow_users: ["200"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const wh = calls.http.find((h) => h.path === "webhook");
ok(!!wh && wh.method === "POST", "webhook 模式挂出 POST webhook 路由");

async function fire(update, secret) {
  const { req, res: r, url, sent } = makeReqRes({
    method: "POST",
    url: "/webhook",
    body: update,
    headers: secret !== undefined ? { "x-telegram-bot-api-secret-token": secret } : {},
  });
  await wh.handler(req, r, url);
  return sent;
}

// ① 验签失败 401
{
  const sent = await fire({ message: {} }, "wrong-secret");
  ok(sent.status === 401, "①错 webhook secret → 401");
  const sent2 = await fire({ message: {} }, undefined);
  ok(sent2.status === 401, "①缺 secret 头 → 401");
}
{
  // 未配 webhook_secret 一律 401(不裸奔)
  const bare = makeApi({ secrets: [], env: { TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: undefined, COSPI_TOKEN: undefined } });
  setup(bare.api, { mode: "webhook", fetch: fakeFetch });
  const h = bare.calls.http.find((x) => x.path === "webhook");
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/webhook", body: {}, headers: { "x-telegram-bot-api-secret-token": "anything" } });
  await h.handler(req, r, url);
  ok(sent.status === 401, "①未配 webhook_secret → 一律 401");
}
ok(calls.ingest.length === 0, "①验签失败不 ingest");

// ② 合法私聊 webhook → ingest(绑定用户)
state.identities = [{ provider: "telegram", external_id: "100", person_id: "p100" }];
{
  const sent = await fire({ message: { from: { id: 100 }, chat: { id: 100, type: "private" }, text: "hello" } }, "hook-sec");
  ok(sent.status === 200 && sent.body === "{}", "②合法 update → 200 {}");
  const ing = calls.ingest.at(-1);
  ok(!!ing && ing.target === "dm:100" && ing.user === "100" && ing.text === "hello", "②私聊 ingest target=dm:<chat_id> user=from.id text 原文");
}

// ② 绑定判定:person_id 非空 → 放行(上面已验);resolveSender/resolveTarget 无状态翻译
{
  const def = calls.channels[0];
  ok(def.name === "telegram", "③channel name=telegram");
  const s = def.resolveSender({ target: "dm:100", user: "100", text: "x", raw: { from: { id: 100 } } });
  ok(s?.provider === "telegram" && s?.external_id === "100", "③resolveSender: raw.from.id → provider=telegram");
  ok(JSON.stringify(def.resolveTarget("dm:5")) === JSON.stringify({ kind: "dm", id: "5" }), "③resolveTarget dm:<id>");
  ok(JSON.stringify(def.resolveTarget("group:9")) === JSON.stringify({ kind: "group", id: "9" }), "③resolveTarget group:<id>");
}

// 陌生人私聊 → 不 ingest + 一次性认领码话术
{
  const before = calls.ingest.length;
  const sent = await fire({ message: { from: { id: 300 }, chat: { id: 300, type: "private" }, text: "hi" } }, "hook-sec");
  ok(sent.status === 200, "陌生人 update 仍回 200(已处理=拒绝)");
  ok(calls.ingest.length === before, "陌生人私聊绝不 ingest");
  const out = fcalls.find((c) => c.url.includes("sendMessage") && c.body?.includes("300"));
  const msg = out ? JSON.parse(out.body).text : "";
  ok(msg.includes("认领码 CODE123") && msg.includes("cospi identity bind CODE123") && msg.includes("2026-12-16T12:00:00.000Z"), "陌生人回认领码话术(含 code/到期/bind 命令)");
  ok(calls.submit.length === 0, "陌生人不静默映射/派单(submit 零调用)");
}

// allow_users 直接放行(不查 daemon)
{
  const before = calls.ingest.length;
  await fire({ message: { from: { id: 200 }, chat: { id: 200, type: "private" }, text: "allow me" } }, "hook-sec");
  const ing = calls.ingest.at(-1);
  ok(calls.ingest.length === before + 1 && ing.target === "dm:200" && ing.text === "allow me", "allow_users 放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes('"200"'));
  ok(daemonCalls.length === 0, "allow_users 不打 daemon 认领面");
}

// daemon 失败 → fail-closed 拒绝
{
  state.listFail = true;
  const before = calls.ingest.length;
  await fire({ message: { from: { id: 400 }, chat: { id: 400, type: "private" }, text: "help" } }, "hook-sec");
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const out = fcalls.filter((c) => c.url.includes("sendMessage")).at(-1);
  const msg = out ? JSON.parse(out.body).text : "";
  ok(msg.includes("拒绝") && msg.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// 群聊过滤:无触发词忽略、触发词/mention 命中剥词后 ingest;不发配对码
{
  const before = calls.ingest.length;
  await fire({ message: { from: { id: 500 }, chat: { id: -100123, type: "supergroup" }, text: "纯闲聊" } }, "hook-sec");
  ok(calls.ingest.length === before, "群聊无触发词不 ingest");

  await fire({ message: { from: { id: 500 }, chat: { id: -100123, type: "supergroup" }, text: "/cospi 帮我看看" } }, "hook-sec");
  const ing1 = calls.ingest.at(-1);
  ok(ing1?.target === "group:-100123" && ing1.text === "帮我看看", "群聊触发词命中 → ingest target=group:<id> 且剥词");

  await fire(
    {
      message: {
        from: { id: 500 },
        chat: { id: -100123, type: "supergroup" },
        text: "@MyCospiBot 请分析",
        entities: [{ type: "mention", offset: 0, length: 11 }],
      },
    },
    "hook-sec",
  );
  const ing2 = calls.ingest.at(-1);
  ok(ing2?.target === "group:-100123" && ing2.text === "请分析", "群聊 @bot mention 命中 → ingest 且剥 mention");
  const claimMsg = fcalls.filter((c) => c.url.includes("sendMessage") && c.body?.includes("认领码"));
  ok(claimMsg.length === 1, "群聊不发配对码(防刷屏,认领码话术仍只有一条)");
}

// —— 消息级去重(markSeen):同投递字节级重放 → 零重复 ingest、应答语义不变 ——
{
  const before = calls.ingest.length;
  const upd = { update_id: 9001, message: { message_id: 77, from: { id: 200 }, chat: { id: 200, type: "private" }, text: "重放探针" } };
  const sent1 = await fire(upd, "hook-sec");
  ok(sent1.status === 200 && sent1.body === "{}" && calls.ingest.length === before + 1, "带 update_id 投递正常 200 {} 且 ingest");
  ok(calls.ingest.at(-1)?.raw?.update_id === 9001, "去重键 update_id 透传进 raw.update_id");
  const sent2 = await fire(upd, "hook-sec");
  ok(sent2.status === 200 && sent2.body === "{}", "同投递字节级重放仍 200 {}(应答语义不变)");
  ok(calls.ingest.length === before + 1, "同投递字节级重放零重复 ingest");
}

// 去重键退化:update_id 缺失 → message.message_id 兜底(同样透传 raw.update_id)
{
  const before = calls.ingest.length;
  const upd = { message: { message_id: 4242, from: { id: 200 }, chat: { id: 200, type: "private" }, text: "退化键探针" } };
  await fire(upd, "hook-sec");
  ok(calls.ingest.length === before + 1 && calls.ingest.at(-1)?.raw?.update_id === 4242, "update_id 缺失退化 message.message_id 兜底并透传 raw.update_id");
  const sent = await fire(upd, "hook-sec");
  ok(sent.status === 200, "退化键重放仍 200(应答语义不变)");
  ok(calls.ingest.length === before + 1, "退化键重放同样零重复 ingest");
}

// seen 表 Map ≤512 淘汰最早:最早键逐出后重放视为新投递,最新键仍去重(上限契约)
{
  const before = calls.ingest.length;
  for (let i = 0; i < 513; i++) {
    await fire({ update_id: 20000 + i, message: { from: { id: 200 }, chat: { id: 200, type: "private" }, text: `批量-${i}` } }, "hook-sec");
  }
  ok(calls.ingest.length === before + 513, "513 条不同键投递全部 ingest(键互不相同)");
  await fire({ update_id: 20000, message: { from: { id: 200 }, chat: { id: 200, type: "private" }, text: "批量-0" } }, "hook-sec");
  ok(calls.ingest.length === before + 514, "淘汰最早键后重放视为新投递(seen 表 ≤512 淘汰最早)");
  await fire({ update_id: 20512, message: { from: { id: 200 }, chat: { id: 200, type: "private" }, text: "批量-512" } }, "hook-sec");
  ok(calls.ingest.length === before + 514, "最新键重放仍零重复 ingest(淘汰不破上限且不误伤新键)");
}

// ④ 出站脱敏零泄漏
{
  await calls.channels[0].send("dm:5", `password is ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.includes("sendMessage")).at(-1);
  const parsed = JSON.parse(out.body);
  ok(parsed.chat_id === "5", "send 出站 chat_id 取 target 前缀后 id");
  ok(parsed.text === "password is [REDACTED]!", "④send 文本经 api.redact");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
}

// ⑤ onStop 干净退出
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤webhook 实例 onStop 不抛");
}

// ⑥-⑨ issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string) / 同会话整份替换(editMessageText) / worker 报告并卡 / 错误态
{
  const cardApi = makeApi({ secrets: [], env: { TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: undefined, COSPI_TOKEN: undefined } });
  const { fetch: cf, calls: ccalls } = mockFetch(async () => res(200, { ok: true, result: { message_id: 42 } }));
  setup(cardApi.api, { mode: "webhook", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const key = "telegram:dm:300";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === true && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false && typeof ch.stream === "function", `⑥caps 能力位显式声明 + stream 实现在位:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:300", {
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
  const first = ccalls.find((c) => c.url.includes("sendMessage"))?.body ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 同 (target,sessionKey) 后续快照=整份替换(editMessageText 就地替换,不发散卡)
  await ch.send("dm:300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  const edits = ccalls.filter((c) => c.url.includes("editMessageText"));
  ok(edits.length === 1 && edits[0].body.includes("改主意了") && edits[0].body.includes("42"), "⑦同 sessionKey 后续快照=editMessageText 整份替换(message_id 就地替换)");
  // ⑧ worker 报告并卡:两份同 sessionKey → 整份替换含两段(不再散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await delay(5);
  const merged = ccalls.filter((c) => c.url.includes("editMessageText")).at(-1)?.body ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并入同一 live 文档(整份替换含两段)");
  // ⑨ 错误态:doc.error 显式渲染(不空文档)
  await ch.send("dm:301", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "telegram:dm:301",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = ccalls.filter((c) => c.url.includes("sendMessage")).at(-1)?.body ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
  // ⑩ stream 实时面:整份快照逐个 upsert 到同一消息(不逐 delta)
  const editBefore = ccalls.filter((c) => c.url.includes("editMessageText")).length;
  const snap = (text) => ({ version: 1, format: "report", docId: "live1", sessionKey: key, blocks: [{ type: "Text", id: "body", text }], final: false });
  await ch.stream("dm:300", (async function* () { yield snap("流1"); yield snap("流2"); })(), { sessionKey: key });
  const streamedEdits = ccalls.filter((c) => c.url.includes("editMessageText"));
  ok(streamedEdits.length === editBefore + 2 && streamedEdits.at(-1).body.includes("流2"), "⑩stream 整份快照逐个 upsert 到同一消息");
  // ⑪ #25 footer:doc.context 五事实进同一条消息正文末行(同一次 redact);无 context 不渲染空 footer;纯文本 opts.context 同渲染
  const fctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send("dm:302", { version: 1, format: "report", docId: "f1", sessionKey: "telegram:dm:302", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx });
  const withFooter = JSON.parse(ccalls.filter((c) => c.url.includes("sendMessage") && c.body.includes('"302"')).at(-1).body).text;
  ok(
    withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥"),
    "⑪渠道 footer:doc.context 五事实(模型/别名/票/上下文/花费)在正文末行且不单独成条",
  );
  await ch.send("dm:303", { version: 1, format: "report", docId: "f2", sessionKey: "telegram:dm:303", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] });
  await ch.send("dm:303", "纯文本无 context", { sessionKey: "telegram:dm:303" });
  const noFooter = ccalls.filter((c) => c.url.includes("sendMessage") && c.body.includes('"303"')).map((c) => JSON.parse(c.body).text);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ")), "⑪无 context(doc/纯文本)→ 不渲染 footer(无 `— 模型 ` 段)");
  await ch.send("dm:304", "纯文本带 context", { sessionKey: "telegram:dm:304", context: fctx });
  const textFooter = JSON.parse(ccalls.filter((c) => c.url.includes("sendMessage") && c.body.includes('"304"')).at(-1).body).text;
  ok(textFooter.endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪纯文本支路:opts.context → 同一行 footer 接在回复末尾");
  // stream 面:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer
  await ch.stream("dm:305", (async function* () {
    yield { version: 1, format: "report", docId: "live2", sessionKey: "telegram:dm:305", final: false, blocks: [{ type: "Text", id: "body", text: "中间快照" }] };
    yield { version: 1, format: "report", docId: "live2", sessionKey: "telegram:dm:305", final: true, blocks: [{ type: "Text", id: "body", text: "终稿快照" }], context: fctx };
  })(), { sessionKey: "telegram:dm:305" });
  const streamPayloads = ccalls.filter((c) => (c.url.includes("sendMessage") || c.url.includes("editMessageText")) && c.body.includes('"305"')).map((c) => JSON.parse(c.body).text);
  ok(streamPayloads.length === 2 && !streamPayloads[0].includes("— 模型 ") && streamPayloads[1].endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪stream:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer");
}

// polling 模式:长轮询 + onStop 后循环退出
{
  const pollApi = makeApi({ secrets: [], env: { TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: undefined, COSPI_TOKEN: undefined } });
  const { fetch: pf, calls: pcalls } = mockFetch(async (call) => {
    await delay(5);
    return res(200, { ok: true, result: [] });
  });
  setup(pollApi.api, { mode: "polling", fetch: pf });
  await delay(20);
  const ups = pcalls.filter((c) => c.url.includes("getUpdates"));
  ok(ups.length > 0 && ups[0].url.includes("timeout=50") && ups[0].url.includes("offset="), "polling 起 getUpdates 长轮询(timeout=50,offset 推进)");
  let threw = false;
  try {
    for (const fn of pollApi.calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤polling 实例 onStop 不抛(abort + await 循环退出)");
  const n = pcalls.length;
  await delay(30);
  ok(pcalls.length === n, "⑤onStop 后轮询循环退出,fetch 不再被调");
}

finish();
