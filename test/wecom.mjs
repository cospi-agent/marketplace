// plugins/wecom.ts 测试:回调验签/加解密(自造同规则 AES fixture)、echostr 回显、私聊/群聊入站、
// 陌生人 Pairing 认领、access_token 缓存、脱敏、onStop。零网络。
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/wecom.ts");

const SECRET = "huntr2-beef"; // 出站脱敏探针
const CORP_ID = "ww-corp-123";
const CB_TOKEN = "wecom-cb-tok";
const AES_KEY_B64 = randomBytes(32).toString("base64").replace(/=+$/, ""); // 43 字节 EncodingAESKey

// 与插件同一套规则造加密 fixture:16B 随机 + 4B 网络序长度 + msg + receiveid,pkcs7 补齐 32 字节块,AES-256-CBC(iv=key 前 16 字节)
function encryptMsg(msg, receiveid) {
  const keyBuf = Buffer.from(`${AES_KEY_B64}=`, "base64");
  const msgBuf = Buffer.from(msg, "utf8");
  const plain = Buffer.concat([randomBytes(16), Buffer.alloc(4), msgBuf, Buffer.from(receiveid, "utf8")]);
  plain.writeUInt32BE(msgBuf.length, 16);
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv("aes-256-cbc", keyBuf, keyBuf.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}
const sign = (ts, nonce, encrypt) => createHash("sha1").update([CB_TOKEN, ts, nonce, encrypt].sort().join("")).digest("hex");

const msgXml = (from, content, opts = {}) =>
  `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName>` +
  `<CreateTime>1348831860</CreateTime><MsgType><![CDATA[${opts.msgType ?? "text"}]]></MsgType>` +
  `<Content><![CDATA[${content}]]></Content>` +
  (opts.chatId ? `<ChatId><![CDATA[${opts.chatId}]]></ChatId>` : "") +
  (opts.msgId ? `<MsgId>${opts.msgId}</MsgId>` : "") +
  `<AgentID>1000002</AgentID></xml>`;

// —— 注入 fetch:企业微信 API + daemon 认领面 ——
const state = { identities: [], listFail: false };
let tokenFetches = 0;
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  if (call.url.includes("/cgi-bin/gettoken")) {
    tokenFetches++;
    return res(200, { errcode: 0, errmsg: "ok", access_token: "AT-1", expires_in: 7200 });
  }
  if (call.url.includes("/v1/admin/identity")) {
    const body = JSON.parse(call.body);
    if (body.op === "list") {
      if (state.listFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, identities: state.identities });
    }
    return res(200, { ok: true, code: "CODE123", expiresTs: "2026-12-16T12:00:00.000Z" });
  }
  return res(200, { errcode: 0, errmsg: "ok" });
});

const { api, calls } = makeApi({
  secrets: [SECRET],
  // env map 键=manifest 同名集合(issue#22):值 undefined=已声明未供给;键缺席=未声明会抛
  env: {
    WECOM_CORP_ID: CORP_ID,
    WECOM_SECRET: "wecom-app-secret",
    WECOM_CALLBACK_TOKEN: CB_TOKEN,
    WECOM_AES_KEY: AES_KEY_B64,
    COSPI_TOKEN: "daemon-tok",
  },
});
setup(api, {
  agent_id: "1000002",
  allow_users: ["zhangsan"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const getH = calls.http.find((h) => h.method === "GET" && h.path === "callback");
const postH = calls.http.find((h) => h.method === "POST" && h.path === "callback");
ok(!!getH && !!postH, "挂出 GET/POST callback 路由");

async function firePost(xml, { receiveid = CORP_ID, sigOverride, enc: fixedEnc, ts: fixedTs } = {}) {
  const enc = fixedEnc ?? encryptMsg(xml, receiveid);
  const ts = fixedTs ?? String(Math.floor(Date.now() / 1000));
  const nonce = "n0nce";
  const { req, res: r, url, sent } = makeReqRes({
    method: "POST",
    url: `/callback?msg_signature=${sigOverride ?? sign(ts, nonce, enc)}&timestamp=${ts}&nonce=${nonce}`,
    body: `<xml><ToUserName><![CDATA[ww-corp-123]]></ToUserName><Encrypt><![CDATA[${enc}]]></Encrypt></xml>`,
  });
  await postH.handler(req, r, url);
  return sent;
}

async function fireGet(echoText, { receiveid = CORP_ID, sigOverride } = {}) {
  const enc = encryptMsg(echoText, receiveid);
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = "n0nce";
  const { req, res: r, url, sent } = makeReqRes({
    method: "GET",
    url: `/callback?msg_signature=${sigOverride ?? sign(ts, nonce, enc)}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(enc)}`,
  });
  await getH.handler(req, r, url);
  return sent;
}

// ① GET URL 验证:错签名 401;合法 echostr 明文原样回显;receiveid 不符 401
ok((await fireGet("echo-abc", { sigOverride: "deadbeef" })).status === 401, "①GET 错 msg_signature → 401");
{
  const sent = await fireGet("echo-abc");
  ok(sent.status === 200 && sent.body === "echo-abc", "GET echostr 验证:解密明文原样 200 回显");
}
ok((await fireGet("echo-xyz", { receiveid: "ww-other" })).status === 401, "①GET receiveid 不符 corp_id → 401");

// ① POST 验签/校验失败:错签名 401、receiveid 不符 401
ok((await firePost(msgXml("u1", "hi"), { sigOverride: "deadbeef" })).status === 401, "①POST 错 msg_signature → 401");
ok((await firePost(msgXml("u1", "hi"), { receiveid: "ww-other" })).status === 401, "①POST receiveid 不符 corp_id → 401(防串租户)");
ok(calls.ingest.length === 0, "①验签/校验失败不 ingest");

// ② 合法加密私聊消息 → ingest dm:<FromUserName>
{
  const sent = await firePost(msgXml("zhangsan", "hello"));
  ok(sent.status === 200 && sent.body === "", "②合法密文 POST → 200 空 body");
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:zhangsan" && ing.user === "zhangsan" && ing.text === "hello", "②私聊 → ingest dm:<FromUserName>");
}

// 只认 text:非 text MsgType 忽略
{
  const before = calls.ingest.length;
  await firePost(msgXml("zhangsan", "evt", { msgType: "event" }));
  ok(calls.ingest.length === before, "非 text MsgType 忽略不 ingest");
}

// 陌生人私聊 → 不 ingest + 一次性认领码话术
{
  const before = calls.ingest.length;
  await firePost(msgXml("stranger", "hi"));
  ok(calls.ingest.length === before, "陌生人私聊绝不 ingest");
  const out = fcalls.find((c) => c.url.includes("/cgi-bin/message/send") && c.body?.includes("stranger"));
  const content = out ? JSON.parse(out.body).text.content : "";
  ok(content.includes("认领码 CODE123") && content.includes("cospi identity bind CODE123"), "陌生人回认领码话术(含 code/bind 命令)");
  ok(calls.submit.length === 0, "陌生人不静默映射/派单(submit 零调用)");
}

// 绑定后 → 放行 ingest
{
  state.identities = [{ provider: "wecom", external_id: "lisi", person_id: "p1" }];
  await firePost(msgXml("lisi", "bound says"));
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:lisi" && ing.text === "bound says", "绑定后放行 ingest");
}

// daemon 失败 → fail-closed
{
  state.listFail = true;
  const before = calls.ingest.length;
  await firePost(msgXml("wangwu", "help"));
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const out = fcalls.filter((c) => c.url.includes("/cgi-bin/message/send") && c.body?.includes("wangwu")).at(-1);
  const content = out ? JSON.parse(out.body).text.content : "";
  ok(content.includes("拒绝") && content.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// ③ 群聊:ChatId 非空 → group 区分 + 触发词过滤(剥词);不发配对码
{
  const before = calls.ingest.length;
  await firePost(msgXml("u1", "纯闲聊", { chatId: "chat1" }));
  ok(calls.ingest.length === before, "群聊无触发词不 ingest");

  await firePost(msgXml("u1", "/cospi 干活", { chatId: "chat1" }));
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "group:chat1" && ing.user === "u1" && ing.text === "干活", "③群聊 ChatId → ingest group:<ChatId> 且剥词");

  const claimMsgs = fcalls.filter((c) => c.url.includes("message/send") && c.body?.includes("认领码"));
  ok(claimMsgs.length === 1, "群聊不发配对码(认领码话术只有一条)");
}

// —— 消息级去重(markSeen):同投递字节级重放 → 零重复 ingest、应答语义不变 ——
{
  const before = calls.ingest.length;
  const xml = msgXml("zhangsan", "重放探针", { msgId: "MSG-DEDUP-1" });
  const enc = encryptMsg(xml, CORP_ID);
  const ts = String(Math.floor(Date.now() / 1000));
  const sent1 = await firePost(xml, { enc, ts });
  ok(sent1.status === 200 && sent1.body === "" && calls.ingest.length === before + 1, "带 MsgId 投递正常 200 空 body 且 ingest");
  ok(calls.ingest.at(-1)?.raw?.MsgId === "MSG-DEDUP-1", "去重键 MsgId 透传进 raw.MsgId");
  const sent2 = await firePost(xml, { enc, ts });
  ok(sent2.status === 200 && sent2.body === "", "同投递字节级重放(同密文同签名)仍 200 空 body(应答语义不变)");
  ok(calls.ingest.length === before + 1, "同投递字节级重放零重复 ingest");
}

// 去重只认键:同文不同 MsgId 各自 ingest(不按内容误伤)
{
  const before = calls.ingest.length;
  await firePost(msgXml("zhangsan", "同文消息", { msgId: "MSG-DEDUP-2A" }));
  await firePost(msgXml("zhangsan", "同文消息", { msgId: "MSG-DEDUP-2B" }));
  ok(calls.ingest.length === before + 2, "同文不同 MsgId 各自 ingest(去重只认键,不按内容误伤)");
}

// 事件消息(无 MsgId)去重键退化事件键 Event+EventKey+FromUserName+CreateTime:重放应答语义不变
{
  const xml =
    `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><FromUserName><![CDATA[zhangsan]]></FromUserName>` +
    `<CreateTime>1348831860</CreateTime><MsgType><![CDATA[event]]></MsgType>` +
    `<Event><![CDATA[enter_agent]]></Event><EventKey><![CDATA[KEY-9001]]></EventKey></xml>`;
  const enc = encryptMsg(xml, CORP_ID);
  const ts = String(Math.floor(Date.now() / 1000));
  const before = calls.ingest.length;
  const sent1 = await firePost(xml, { enc, ts });
  const sent2 = await firePost(xml, { enc, ts });
  ok(sent1.status === 200 && sent2.status === 200 && sent2.body === "", "事件消息(无 MsgId)重放仍 200 空 body(应答语义不变)");
  ok(calls.ingest.length === before, "事件消息零 ingest(事件键去重,行为不变)");
}

// seen 表 Map ≤512 淘汰最早:最早键逐出后重放视为新投递,最新键仍去重(上限契约)
{
  const before = calls.ingest.length;
  for (let i = 0; i < 513; i++) {
    await firePost(msgXml("zhangsan", `批量-${i}`, { msgId: `MSG-B-${i}` }));
  }
  ok(calls.ingest.length === before + 513, "513 条不同键投递全部 ingest(键互不相同)");
  await firePost(msgXml("zhangsan", "批量-0", { msgId: "MSG-B-0" }));
  ok(calls.ingest.length === before + 514, "淘汰最早键后重放视为新投递(seen 表 ≤512 淘汰最早)");
  await firePost(msgXml("zhangsan", "批量-512", { msgId: "MSG-B-512" }));
  ok(calls.ingest.length === before + 514, "最新键重放仍零重复 ingest(淘汰不破上限且不误伤新键)");
}

// ③ resolveSender / resolveTarget 无状态翻译
{
  const def = calls.channels[0];
  ok(def.name === "wecom", "③channel name=wecom");
  const s = def.resolveSender({ target: "dm:u1", user: "u1", text: "x", raw: { FromUserName: "u1" } });
  ok(s?.provider === "wecom" && s?.external_id === "u1", "③resolveSender: raw.FromUserName → provider=wecom");
  ok(JSON.stringify(def.resolveTarget("dm:5")) === JSON.stringify({ kind: "dm", id: "5" }), "③resolveTarget dm:<id>");
  ok(JSON.stringify(def.resolveTarget("group:9")) === JSON.stringify({ kind: "group", id: "9" }), "③resolveTarget group:<id>");
}

// ④ 出站脱敏零泄漏(dm → message/send,group → appchat/send)
{
  await calls.channels[0].send("dm:u1", `leak ${SECRET}!`);
  const dmOut = fcalls.filter((c) => c.url.includes("/cgi-bin/message/send")).at(-1);
  ok(dmOut.url.includes("access_token=AT-1"), "send 带 access_token");
  ok(JSON.parse(dmOut.body).text.content === "leak [REDACTED]!", "④dm 出站 text.content 经 api.redact");
  ok(!dmOut.body.includes(SECRET), "④出站 body 不含明文密钥");

  await calls.channels[0].send("group:chat1", `group ${SECRET}`);
  const gOut = fcalls.filter((c) => c.url.includes("/cgi-bin/appchat/send")).at(-1);
  const gBody = JSON.parse(gOut.body);
  ok(gBody.chatid === "chat1" && gBody.text.content === "group [REDACTED]", "④group 出站走 appchat/send 且脱敏");
}

// access_token 缓存:全部 send 只取一次 token
ok(tokenFetches === 1, `access_token 按 expires_in 缓存,多轮 send 只取一次 token(实际 ${tokenFetches} 次)`);

// ⑤ onStop 干净退出
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛(无定时器/WS,句柄已清)");
}

// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡(无消息更新 API=降级新消息)/ worker 报告并卡 / turn 错误态
{
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const cardApi = makeApi({
    secrets: [SECRET],
    env: { WECOM_CORP_ID: CORP_ID, WECOM_SECRET: "wecom-app-secret", WECOM_CALLBACK_TOKEN: CB_TOKEN, WECOM_AES_KEY: AES_KEY_B64, COSPI_TOKEN: undefined },
  });
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.url.includes("/cgi-bin/gettoken")) return res(200, { errcode: 0, errmsg: "ok", access_token: "AT-2", expires_in: 7200 });
    return res(200, { errcode: 0, errmsg: "ok" });
  });
  setup(cardApi.api, { agent_id: "1000002", daemon_url: "http://127.0.0.1:3999", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url.includes("/cgi-bin/message/send")).map((c) => JSON.parse(c.body).text.content);
  const key = "wecom:dm:300";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:300", {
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
  // ⑦ 无编辑面(企业微信):同 sessionKey 后续快照=新消息承载整份文档(仍出站,不就地替换)
  await ch.send("dm:300", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(texts().length === 2, "⑦同 sessionKey 后续快照=新消息承载整份文档(无编辑面仍出站)");
  ok((texts().at(-1) ?? "").includes("改主意了"), "⑦第二份文档含新正文");
  // ⑧ worker 报告并卡:两份同 sessionKey → 降级型最后一张新消息含全部报告段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: "wecom:dm:300", ok: true });
  await settle();
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: "wecom:dm:300", ok: true });
  await settle();
  ok(texts().length === 4, "⑧两份报告各走出站一条(第一份不吞,降级型逐条投递)");
  const merged = texts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告:最后一张消息含全部两段");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("dm:301", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "wecom:dm:301",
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
  await ch.send("dm:77", { version: 1, format: "report", docId: "f1", sessionKey: "wecom:dm:77", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx }, { sessionKey: "wecom:dm:77" });
  const withFooter = texts().at(-1) ?? "";
  ok(withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥") && withFooter.endsWith(wantFooter), "⑩渠道 footer:doc.context 五事实在正文末行(不单独成条)");
  await ch.send("dm:78", { version: 1, format: "report", docId: "f2", sessionKey: "wecom:dm:78", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] }, { sessionKey: "wecom:dm:78" });
  await ch.send("dm:78", "纯文本无 context", { sessionKey: "wecom:dm:78" });
  const noFooter = texts().slice(-2);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ") && !t.includes(wantFooter)), "⑩无 context(doc/纯文本)→ 不渲染 footer");
  await ch.send("dm:79", "纯文本带 context", { sessionKey: "wecom:dm:79", context: fctx });
  ok((texts().at(-1) ?? "").endsWith(`\n\n${wantFooter}`), "⑩纯文本支路:opts.context → 同一行 footer 接在回复末尾");
}
finish();
