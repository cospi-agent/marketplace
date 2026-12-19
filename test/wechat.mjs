// plugins/wechat.ts 测试:回调 msg_signature 验签 + AES 加解密(自造同规则 fixture)、GET echostr、
// 入站 ingest/MsgId 去重、陌生人 claim_code 配对认领(fail-closed)、被动回复/客服消息双出站、
// access_token 缓存、errcode 45015、全链脱敏、onStop。零网络,`node test/wechat.mjs` 从仓库根跑。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/wechat.ts");

const SECRET = "wx-secret-0x"; // 出站脱敏探针
const APP_ID = "wx-app-123";
const CB_TOKEN = "wechat-cb-tok";
const AES_KEY_B64 = randomBytes(32).toString("base64").replace(/=+$/, ""); // 43 字节 EncodingAESKey

// —— 与插件同一套规则的独立 fixture:16B 随机 + 4B 网络序长度 + msg + appid,pkcs7 补齐 32 字节块,AES-256-CBC(iv=key 前 16 字节)——
function encryptMsg(msg, appid, padByte) {
  const keyBuf = Buffer.from(`${AES_KEY_B64}=`, "base64");
  const msgBuf = Buffer.from(msg, "utf8");
  const plain = Buffer.concat([randomBytes(16), Buffer.alloc(4), msgBuf, Buffer.from(appid, "utf8")]);
  plain.writeUInt32BE(msgBuf.length, 16);
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, padByte ?? pad)]);
  const cipher = createCipheriv("aes-256-cbc", keyBuf, keyBuf.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}
function decryptMsg(encB64) {
  const keyBuf = Buffer.from(`${AES_KEY_B64}=`, "base64");
  const d = createDecipheriv("aes-256-cbc", keyBuf, keyBuf.subarray(0, 16));
  d.setAutoPadding(false);
  const plain = Buffer.concat([d.update(Buffer.from(encB64, "base64")), d.final()]);
  const body = plain.subarray(0, plain.length - plain[plain.length - 1]);
  const msgLen = body.readUInt32BE(16);
  return { msg: body.subarray(20, 20 + msgLen).toString("utf8"), appid: body.subarray(20 + msgLen).toString("utf8") };
}
const sign = (ts, nonce, enc) => createHash("sha1").update([CB_TOKEN, ts, nonce, enc].sort().join("")).digest("hex");

const textXml = (from, content, msgId) =>
  `<xml><ToUserName><![CDATA[${APP_ID}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName>` +
  `<CreateTime>1348831860</CreateTime><MsgType><![CDATA[text]]></MsgType>` +
  `<Content><![CDATA[${content}]]></Content><MsgId>${msgId}</MsgId></xml>`;
const eventXml = (from, event, msgId = 999) =>
  `<xml><ToUserName><![CDATA[${APP_ID}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName>` +
  `<CreateTime>1348831860</CreateTime><MsgType><![CDATA[event]]></MsgType>` +
  `<Event><![CDATA[${event}]]></Event><MsgId>${msgId}</MsgId></xml>`;
const otherXml = (from, msgType, msgId) =>
  `<xml><ToUserName><![CDATA[${APP_ID}]]></ToUserName><FromUserName><![CDATA[${from}]]></FromUserName>` +
  `<CreateTime>1348831860</CreateTime><MsgType><![CDATA[${msgType}]]></MsgType><MsgId>${msgId}</MsgId></xml>`;

// —— 注入 fetch:微信 API(token/客服消息)+ daemon 认领面 ——
const state = { identities: [], listFail: false, customErrcode: 0, issueCode: "CODE123" };
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  if (call.url.includes("/cgi-bin/token")) {
    return res(200, { access_token: "AT-1", expires_in: 7200 });
  }
  if (call.url.includes("/cgi-bin/message/custom/send")) {
    return res(200, { errcode: state.customErrcode, errmsg: state.customErrcode ? "out of date limit" : "ok" });
  }
  if (call.url.includes("/v1/admin/identity")) {
    const body = JSON.parse(call.body);
    if (body.op === "list") {
      if (state.listFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, identities: state.identities });
    }
    return res(200, { ok: true, code: state.issueCode, expiresTs: "2026-12-16T12:00:00.000Z" });
  }
  return res(200, {});
});
const tokCalls = () => fcalls.filter((c) => c.url.includes("/cgi-bin/token")).length;
const customCalls = () => fcalls.filter((c) => c.url.includes("message/custom/send"));
const idCalls = () => fcalls.filter((c) => c.url.includes("/v1/admin/identity")).length;

// A = custom 模式(allow_users 直通);B = passive 模式(被动回复)
// env map 键=manifest 同名集合(issue#22):值 undefined=已声明未供给;键缺席=未声明会抛
const baseEnv = {
  WECHAT_APP_ID: APP_ID,
  WECHAT_APP_SECRET: "wx-app-secret",
  WECHAT_CALLBACK_TOKEN: CB_TOKEN,
  WECHAT_AES_KEY: AES_KEY_B64,
  COSPI_TOKEN: undefined,
};
const A = makeApi({ secrets: [SECRET], env: baseEnv });
setup(A.api, {
  reply_mode: "custom",
  allow_users: ["openid-1"],
  fetch: fakeFetch,
});
const B = makeApi({ secrets: [SECRET], env: baseEnv });
setup(B.api, {
  reply_mode: "passive",
  fetch: fakeFetch,
});
// C = 独立 custom 实例(干净 access_token 缓存,专测出站 token 缓存语义)
const C = makeApi({ secrets: [SECRET], env: baseEnv });
setup(C.api, {
  reply_mode: "custom",
  fetch: fakeFetch,
});
// D = trigger_words 实例(配置后命中才 ingest,剥词后入库)
const D = makeApi({ secrets: [SECRET], env: baseEnv });
setup(D.api, {
  reply_mode: "custom",
  allow_users: ["openid-1"],
  trigger_words: ["/cospi"],
  fetch: fakeFetch,
});
const getH = (c) => c.calls.http.find((h) => h.method === "GET" && h.path === "callback");
const postH = (c) => c.calls.http.find((h) => h.method === "POST" && h.path === "callback");
ok(!!getH(A) && !!postH(A) && !!getH(B) && !!postH(B), "挂出 GET/POST callback 路由");

async function firePost(c, inner, { appid = APP_ID, sigOverride, padByte } = {}) {
  const enc = encryptMsg(inner, appid, padByte);
  const ts = "1700000000";
  const nonce = "n1";
  const sig = sigOverride ?? sign(ts, nonce, enc);
  const body = `<xml><ToUserName><![CDATA[gh_wechat]]></ToUserName><Encrypt><![CDATA[${enc}]]></Encrypt></xml>`;
  const { req, res: r, url, sent } = makeReqRes({
    method: "POST",
    url: `/callback?timestamp=${ts}&nonce=${nonce}&msg_signature=${sig}`,
    body,
  });
  await postH(c).handler(req, r, url);
  return sent;
}
async function fireGet(c, echoMsg, { appid = APP_ID, sigOverride } = {}) {
  const enc = encryptMsg(echoMsg, appid);
  const ts = "1700000000";
  const nonce = "n1";
  const sig = sigOverride ?? sign(ts, nonce, enc);
  const { req, res: r, url, sent } = makeReqRes({
    method: "GET",
    url: `/callback?timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(enc)}&msg_signature=${sig}`,
  });
  await getH(c).handler(req, r, url);
  return sent;
}
function envelope(body) {
  const pick = (re) => re.exec(body)?.[1] ?? "";
  return {
    enc: pick(/<Encrypt><!\[CDATA\[([\s\S]*?)\]\]><\/Encrypt>/),
    sig: pick(/<MsgSignature><!\[CDATA\[([\s\S]*?)\]\]><\/MsgSignature>/),
    ts: pick(/<TimeStamp>(\d+)<\/TimeStamp>/),
    nonce: pick(/<Nonce><!\[CDATA\[([\s\S]*?)\]\]><\/Nonce>/),
  };
}

// ① GET URL 验证:验签失败 401;验签成功 AES 解密 echostr 明文原样回显;appid 不符 401
ok((await fireGet(A, "echo-abc", { sigOverride: "deadbeef" })).status === 401, "①GET 错 msg_signature → 401");
{
  const sent = await fireGet(A, "echo-xyz");
  ok(sent.status === 200 && sent.body === "echo-xyz", "①GET 验签成功 → 200 解密明文原样回显");
}
ok((await fireGet(A, "echo-xyz", { appid: "wx-other" })).status === 401, "①GET 明文尾部 appid 不符 → 401");
ok(A.calls.ingest.length === 0 && B.calls.ingest.length === 0, "①GET 全程零 ingest");

// ② POST 验签/解密/校验失败:错签名 401、解密失败 401、appid 不符 401,零 ingest
ok((await firePost(A, textXml("u1", "hi", 1), { sigOverride: "deadbeef" })).status === 401, "②POST 错 msg_signature → 401");
ok((await firePost(A, textXml("u1", "hi", 1), { padByte: 0 })).status === 401, "②POST 解密失败(坏填充)→ 401");
ok((await firePost(A, textXml("u1", "hi", 1), { appid: "wx-other" })).status === 401, "②POST 明文尾部 appid 不符 → 401(防串租户)");
ok(A.calls.ingest.length === 0 && B.calls.ingest.length === 0, "②验签/解密/校验失败均零 ingest");

// ③ 合法文本消息 → ingest dm:<openid>(target/user/text 正确)
{
  const sent = await firePost(A, textXml("openid-1", "hello 世界", 555));
  ok(sent.status === 200 && sent.body === "success", "③合法文本 → 200 success");
  const ing = A.calls.ingest.at(-1);
  ok(!!ing && ing.name === "wechat" && ing.target === "dm:openid-1" && ing.user === "openid-1" && ing.text === "hello 世界", "③ingest target/user/text 正确");
  ok(ing?.raw?.FromUserName === "openid-1" && ing?.raw?.MsgId === "555", "③raw 携带 FromUserName/MsgId");
  const def = A.calls.channels[0];
  ok(JSON.stringify(def.capabilities) === JSON.stringify(["dm"]), "③capabilities 只声明 [\"dm\"](公众号无群聊)");
  const s = def.resolveSender({ raw: { FromUserName: "openid-9" } });
  ok(s?.provider === "wechat" && s?.external_id === "openid-9", "③resolveSender: FromUserName → provider=wechat");
  ok(JSON.stringify(def.resolveTarget("dm:openid-9")) === JSON.stringify({ kind: "dm", id: "openid-9" }), "③resolveTarget dm:<openid>");
}

// ④ 同 MsgId 重放不重复 ingest(微信回调失败会重发,幂等)
{
  const before = A.calls.ingest.length;
  ok((await firePost(A, textXml("openid-1", "hello 世界", 555))).status === 200, "④重放同 MsgId → 200");
  ok(A.calls.ingest.length === before, "④同 MsgId 重放不重复 ingest");
  await firePost(A, textXml("openid-1", "second", 556));
  ok(A.calls.ingest.length === before + 1, "④不同 MsgId 正常 ingest");
}

// ⑤ subscribe(B/passive):陌生人 → 被动回复含认领码话术,零 ingest;已绑定 → 欢迎语,零 ingest
{
  const before = B.calls.ingest.length;
  const sent = await firePost(B, eventXml("openid-9", "subscribe"));
  ok(sent.status === 200 && sent.body.includes("<Encrypt>"), "⑤subscribe 陌生人 → 200 加密 XML 被动回复");
  const env = envelope(sent.body);
  ok(env.sig === sign(env.ts, env.nonce, env.enc), "⑤被动回复信封 MsgSignature 合法");
  const { msg, appid } = decryptMsg(env.enc);
  ok(appid === APP_ID, "⑤被动回复密文尾部 appid=AppID");
  ok(msg.includes("认领码 CODE123") && msg.includes("cospi identity bind CODE123") && msg.includes("2026-12-16T12:00:00.000Z"), "⑤subscribe 陌生人回认领码话术(含 code/到期/bind 命令)");
  ok(B.calls.ingest.length === before, "⑤subscribe 陌生人零 ingest");
  state.identities = [{ provider: "wechat", external_id: "openid-2", person_id: "p2" }];
  const sent2 = await firePost(B, eventXml("openid-2", "subscribe"));
  const { msg: msg2 } = decryptMsg(envelope(sent2.body).enc);
  ok(msg2.includes("欢迎") && msg2.includes("助手"), "⑤subscribe 已绑定 → 一句欢迎语");
  ok(B.calls.ingest.length === before, "⑤subscribe 已绑定也零 ingest");
}

// ⑥ allow_users 直通不打 daemon;daemon 失败 fail-closed;陌生人 text → 认领码话术(custom 出站)
{
  const daemonBefore = idCalls();
  const ingBefore = A.calls.ingest.length;
  await firePost(A, textXml("openid-1", "allow me", 600));
  ok(A.calls.ingest.length === ingBefore + 1, "⑥allow_users 放行 ingest");
  ok(idCalls() === daemonBefore, "⑥allow_users 不打 daemon 认领面");

  const ingBefore2 = A.calls.ingest.length;
  await firePost(A, textXml("openid-3", "hi stranger", 800));
  ok(A.calls.ingest.length === ingBefore2, "⑥陌生人 text 绝不 ingest");
  const claim = customCalls().at(-1);
  const claimBody = claim ? JSON.parse(claim.body) : {};
  ok(claimBody.touser === "openid-3" && (claimBody.text?.content ?? "").includes("认领码 CODE123"), "⑥陌生人回认领码话术(custom 客服消息出站)");

  state.listFail = true;
  const ingBefore3 = A.calls.ingest.length;
  await firePost(A, textXml("openid-7", "hi", 700));
  ok(A.calls.ingest.length === ingBefore3, "⑥daemon 失败 fail-closed:零 ingest");
  const deny = customCalls().at(-1);
  const denyBody = deny ? JSON.parse(deny.body) : {};
  ok((denyBody.text?.content ?? "").includes("fail-closed"), "⑥fail-closed 拒绝话术出站");
  ok(A.calls.logs.some((l) => l.includes("fail-closed")), "⑥fail-closed 登记 api.log");
  state.listFail = false;
}

// ⑦ 出站 custom:message/custom/send + access_token 缓存(两次 send 一次 token)+ 文本 redact 零明文
{
  const tokBefore = tokCalls();
  const custBefore = customCalls().length;
  const chan = C.calls.channels[0];
  await chan.send("dm:openid-1", `hi ${SECRET}`);
  await chan.send("dm:openid-1", `again ${SECRET}`);
  ok(customCalls().length === custBefore + 2, "⑦两次 send → 两次 message/custom/send");
  ok(tokCalls() === tokBefore + 1, `⑦access_token 按 expires_in 缓存,两次 send 只取一次 token(新增 ${tokCalls() - tokBefore} 次)`);
  const wants = ["hi [REDACTED]", "again [REDACTED]"];
  customCalls().slice(-2).forEach((c, i) => {
    ok(c.url.includes("/cgi-bin/message/custom/send?access_token=AT-1"), "⑦send 走 message/custom/send?access_token");
    ok(c.headers["content-type"] === "application/json" && !!c.signal, "⑦出站带 content-type 与超时 AbortSignal");
    ok(!c.body.includes(SECRET), "⑦出站 body 零明文");
    const b = JSON.parse(c.body);
    ok(b.touser === "openid-1" && b.msgtype === "text" && b.text.content === wants[i], "⑦body touser/msgtype/text 正确且文本 redact");
  });
  ok(customCalls().some((c) => JSON.parse(c.body).text.content.includes("[REDACTED]")), "⑦redact 替换命中脱敏探针");
}

// ⑧ errcode 45015(48h 会话窗口超限)抛明确错误 + api.log;bad target 也拒绝
{
  state.customErrcode = 45015;
  const chan = C.calls.channels[0];
  let err;
  await chan.send("dm:openid-1", "late").catch((e) => (err = e));
  ok(!!err && err.message.includes("45015"), "⑧errcode 45015 → 抛明确错误");
  ok(C.calls.logs.some((l) => l.includes("45015")), "⑧errcode 45015 → api.log 登记(不静默吞)");
  state.customErrcode = 0;
  let err2;
  await chan.send("group:123", "x").catch((e) => (err2 = e));
  ok(!!err2 && err2.message.includes("dm:<openid>"), "⑧非 dm 目标 → 抛错(公众号无群聊)");
}

// ⑨ passive:响应体为加密 XML(可解回原文,含 redact 后文本);非 text 消息只回 success
{
  state.issueCode = `CODE-${SECRET}`;
  const before = B.calls.ingest.length;
  const sent = await firePost(B, textXml("openid-11", "hi", 900));
  ok(sent.status === 200 && sent.body.includes("<Encrypt>"), "⑨passive 陌生人话术 → 加密 XML 响应体");
  const env = envelope(sent.body);
  ok(env.sig === sign(env.ts, env.nonce, env.enc), "⑨响应信封 MsgSignature 合法");
  const { msg } = decryptMsg(env.enc);
  ok(msg.includes("[REDACTED]") && !msg.includes(SECRET), "⑨解密原文含 redact 后文本,零明文泄漏");
  ok(msg.includes("认领码"), "⑨解密原文为认领码话术(可解回原文)");
  ok(B.calls.ingest.length === before, "⑨passive 陌生人零 ingest");
  state.issueCode = "CODE123";

  const sent2 = await firePost(B, otherXml("openid-2", "image", 901));
  ok(sent2.status === 200 && sent2.body === "success", "⑨非 text 消息只回 success");
  ok(B.calls.ingest.length === before, "⑨非 text 零 ingest");

  const sent3 = await firePost(B, textXml("openid-2", "accepted", 950));
  ok(sent3.status === 200 && sent3.body === "success", "⑨passive 已绑定文本无同步话术 → success");
  const ing = B.calls.ingest.at(-1);
  ok(!!ing && ing.target === "dm:openid-2" && ing.text === "accepted", "⑨passive 已绑定文本正常 ingest");
}

// ⑪ 非 text/未知 MsgType 与未知事件:只 log 登记,不 ingest
{
  const before = A.calls.ingest.length;
  ok((await firePost(A, otherXml("openid-1", "image", 1000))).body === "success", "⑪MsgType=image → 200 success");
  ok((await firePost(A, otherXml("openid-1", "foo", 1001))).body === "success", "⑪未知 MsgType → 200 success");
  ok(A.calls.ingest.length === before, "⑪非 text/未知 MsgType 零 ingest");
  ok(A.calls.logs.some((l) => l.includes("登记") && l.includes("MsgType=image")) && A.calls.logs.some((l) => l.includes("MsgType=foo")), "⑪非 text/未知 MsgType log 登记");
  ok((await firePost(A, eventXml("openid-1", "CLICK", 1002))).body === "success", "⑪未知事件 → 200 success");
  ok((await firePost(A, eventXml("openid-1", "unsubscribe", 1003))).body === "success", "⑪unsubscribe → 200 success");
  ok(A.calls.ingest.length === before, "⑪未知事件/unsubscribe 零 ingest");
  ok(A.calls.logs.some((l) => l.includes("unsubscribe 登记")) && A.calls.logs.some((l) => l.includes("事件登记")), "⑪未知事件/unsubscribe log 登记");
}

// ⑥补 trigger_words(可选保留):配置后命中才 ingest,剥词后入库;不命中零 ingest
{
  const before = D.calls.ingest.length;
  ok((await firePost(D, textXml("openid-1", "please /cospi do thing", 980))).status === 200, "trigger_words 命中 → 200");
  const ing = D.calls.ingest.at(-1);
  ok(D.calls.ingest.length === before + 1 && ing.text === "please do thing", "trigger_words 命中才 ingest,剥词后入库");
  ok((await firePost(D, textXml("openid-1", "just chatting", 981))).status === 200, "trigger_words 不命中 → 200 success");
  ok(D.calls.ingest.length === before + 1, "trigger_words 不命中零 ingest");
}

// ⑩ onStop 不抛、无句柄;onStop 清 access_token 缓存
ok(A.calls.stops.length >= 1 && B.calls.stops.length >= 1, "⑩onStop 已注册");
{
  let threw = false;
  try {
    for (const fn of [...A.calls.stops, ...B.calls.stops, ...C.calls.stops, ...D.calls.stops]) fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑩onStop 全部执行不抛");
  ok([A, B, C, D].every((x) => x.calls.every.length === 0), "⑩零定时器/轮询句柄(未注册 api.every)");
  const tokBefore = tokCalls();
  await A.calls.channels[0].send("dm:openid-1", "after stop");
  ok(tokCalls() === tokBefore + 1, "⑩onStop 清 access_token 缓存(停后 send 重取 token)");
}

// ⑫ 权限对账:只用 channel/http(外加无闸的 log/redact/onStop/stateDir),其余能力面零调用
{
  const c = [A.calls, B.calls, C.calls, D.calls];
  const zero = (x) => x === 0;
  ok(
    c.every((k) => zero(k.submit.length) && zero(k.effect.length) && zero(k.trigger.length) && zero(k.every.length) && zero(k.execs.length) && zero(k.piExtensions.length) && zero(k.knowledge.upserts.length)),
    "⑫权限对账:submit/effect/trigger/every/exec/knowledge 全零(仅 channel+http)",
  );
  ok(c.every((k) => k.channels.length === 1 && k.http.length === 2), "⑫能力面恰好 channel×1 + http×2(permissions=[channel,http])");
}

// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡(被动回复/客服消息无编辑面=降级新消息)/ worker 报告并卡 / turn 错误态
{
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const cardApi = makeApi({ secrets: [SECRET], env: baseEnv });
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.url.includes("/cgi-bin/token")) return res(200, { access_token: "AT-9", expires_in: 7200 });
    return res(200, { errcode: 0, errmsg: "ok" });
  });
  setup(cardApi.api, { reply_mode: "custom", daemon_url: "http://127.0.0.1:3999", fetch: cf });
  const ch = cardApi.calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url.includes("/cgi-bin/message/custom/send")).map((c) => JSON.parse(c.body).text.content);
  const key = "wechat:dm:openid-1";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:openid-1", {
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
  // ⑦ 客服消息/被动回复无编辑面 → 同 sessionKey 后续快照=新消息承载整份文档
  await ch.send("dm:openid-1", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(texts().length === 2, "⑦同 sessionKey 后续快照=新消息承载整份文档(无编辑面仍出站)");
  ok((texts().at(-1) ?? "").includes("改主意了"), "⑦第二份文档含新正文");
  // ⑧ worker 报告并卡:两份同 sessionKey → 降级型最后一张新消息含全部报告段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: "wechat:dm:openid-1", ok: true });
  await settle();
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: "wechat:dm:openid-1", ok: true });
  await settle();
  ok(texts().length === 4, "⑧两份报告各走出站一条(第一份不吞,降级型逐条投递)");
  const merged = texts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告:最后一张消息含全部两段");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("dm:openid-2", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "wechat:dm:openid-2",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = texts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("StreamProviderError") && errDoc.includes("boom"), "⑨错误态显式渲染(不空文档)");
  ok(errDoc.includes("错误(StreamProviderError): boom"), "⑨错误行显式 kind: message(不静默)");
}
// ⑩ #25 footer:doc.context / opts.context → 正文末行一行小字;无原料不渲染
{
  const footerApi = makeApi({ secrets: [], env: baseEnv });
  const { fetch: ff, calls: ffcalls } = mockFetch(async (call) => {
    if (call.url.includes("/cgi-bin/token")) return res(200, { access_token: "AT-F", expires_in: 7200 });
    return res(200, { errcode: 0, errmsg: "ok" });
  });
  setup(footerApi.api, { reply_mode: "custom", daemon_url: "http://127.0.0.1:3999", fetch: ff });
  const ch = footerApi.calls.channels[0];
  const texts = () => ffcalls.filter((c) => c.url.includes("/cgi-bin/message/custom/send")).map((c) => JSON.parse(c.body).text.content);
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send(
    "dm:openid-1",
    { version: 1, format: "brief", docId: "f1", sessionKey: "wechat:dm:openid-1", final: true, blocks: [{ type: "Text", id: "body", text: "带上下文的回复" }], context: ctx },
    { sessionKey: "wechat:dm:openid-1" },
  );
  const withCtx = texts().at(-1) ?? "";
  ok(
    withCtx.includes("模型 deepseek/deepseek-c") &&
      withCtx.includes("(router)") &&
      withCtx.includes("票 tkt-42") &&
      withCtx.includes("150→30") &&
      withCtx.includes("¥0.0020") &&
      withCtx.indexOf("— 模型 ") > withCtx.indexOf("带上下文的回复"),
    "⑩带 context 的 doc → 正文末行 footer(模型/(router)/票/150→30/¥)",
  );
  await ch.send(
    "dm:openid-1",
    { version: 1, format: "brief", docId: "f2", sessionKey: "wechat:dm:openid-1", final: true, blocks: [{ type: "Text", id: "body", text: "无 context 文档" }] },
    { sessionKey: "wechat:dm:openid-1" },
  );
  const noCtx = texts().at(-1) ?? "";
  await ch.send("dm:openid-1", "纯文本无 footer");
  const plain = texts().at(-1) ?? "";
  ok(!noCtx.includes("— 模型 ") && plain === "纯文本无 footer", "⑩无 context 的 doc/纯文本 → 不出 footer 段");
  await ch.send("dm:openid-1", "纯文本带 context", { context: ctx });
  const plainCtx = texts().at(-1) ?? "";
  ok(
    plainCtx === "纯文本带 context\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020" && texts().length === 4,
    "⑩纯文本 + opts.context → 同一行 footer(仍一条消息)",
  );
}

finish();
