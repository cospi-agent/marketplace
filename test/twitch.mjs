// plugins/twitch.ts 测试:IRC 注册序列、PRIVMSG/WHISPER 入站、触发词门控、陌生人 Pairing 认领、
// PING/PONG、send 脱敏与匿名拒绝、onStop 生命周期。零网络(ws_factory + fetch 注入)。
import { makeApi, mockFetch, res, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/twitch.ts");

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

const SECRET = "tw-hush-9"; // 出站脱敏探针
const OAUTH = "oauth:tw-secret";

// —— 注入 fetch:daemon 认领面 ——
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

// —— 注入 WS:记录 send(原始 IRC 帧字符串)/close ——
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
      this.sent.push(data);
    },
    close() {
      this.closeCount++;
      this.onclose?.();
    },
  };
  sockets.push(ws);
  return ws;
};

const { api, calls } = makeApi({ secrets: [SECRET], env: { TWITCH_OAUTH: OAUTH, COSPI_TOKEN: "daemon-tok" } });
setup(api, {
  channels: ["MyChan"],
  nick: "cospi_bot",
  allow_users: ["u-allow"],
  trigger_words: ["!cospi"],
  daemon_url: "http://127.0.0.1:3999",
  ws_factory,
  fetch: fakeFetch,
});

const sock = sockets[0];
ok(!!sock && sock.url === "wss://irc-ws.chat.twitch.tv:443", "WS 工厂被调用,连 Twitch IRC-over-WebSocket 端点");
ok(
  JSON.stringify(sock.sent) ===
    JSON.stringify([`PASS ${OAUTH}`, "NICK cospi_bot", "JOIN #mychan", "CAP REQ :twitch.tv/tags"]),
  "①注册序列 PASS/NICK/JOIN/CAP 正确(实名,PASS 先于 NICK)",
);

// 匿名连接:无 PASS,NICK justinfan12345;匿名发消息抛明确错误
{
  const anon = makeApi({ secrets: [], env: { TWITCH_OAUTH: undefined, COSPI_TOKEN: undefined } });
  setup(anon.api, { channels: ["a", "b"], ws_factory, fetch: fakeFetch });
  const s = sockets.at(-1);
  ok(
    JSON.stringify(s.sent) === JSON.stringify(["NICK justinfan12345", "JOIN #a,#b", "CAP REQ :twitch.tv/tags"]),
    "①匿名注册:无 PASS、NICK justinfan12345",
  );
  let errMsg = "";
  try {
    await anon.calls.channels[0].send("group:#a", "hi");
  } catch (e) {
    errMsg = String(e?.message ?? e);
  }
  ok(/TWITCH_OAUTH/.test(errMsg), "匿名(未配 TWITCH_OAUTH)发消息抛明确错误");
  for (const fn of anon.calls.stops) await fn();
}

function privmsg(user, text, channel = "#mychan", tags = "") {
  return `${tags ? `@${tags} ` : ""}:${user}!${user}@${user}.tmi.twitch.tv PRIVMSG ${channel} :${text}`;
}
function whisper(user, text) {
  return `:${user}!${user}@${user}.tmi.twitch.tv WHISPER cospi_bot :${text}`;
}

// ② 合法 PRIVMSG(触发词命中)→ ingest group:<#channel>(user/text 正确)
sock.onmessage({ data: privmsg("alice", "!cospi hello there", "#mychan", "display-name=Alice") });
await delay(5);
{
  const ing = calls.ingest.at(-1);
  ok(
    ing?.target === "group:#mychan" && ing.user === "alice" && ing.text === "hello there",
    "②PRIVMSG → ingest group:<#channel>(user/text 正确)",
  );
  ok(ing?.raw?.display_name === "Alice" && ing?.raw?.login === "alice", "②raw 携带 login/display-name 标签");
}

// ③ 频道门控:无触发词不 ingest,命中剥词 ingest
{
  const before = calls.ingest.length;
  sock.onmessage({ data: privmsg("bob", "纯闲聊") });
  await delay(5);
  ok(calls.ingest.length === before, "③频道内无触发词不 ingest");
  sock.onmessage({ data: privmsg("bob", "!cospi 干活") });
  await delay(5);
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "group:#mychan" && ing.text === "干活", "③触发词命中 → ingest 且剥词");
}

// ⑥ WHISPER 陌生人:零 ingest + 认领码话术 + fail-closed
{
  const before = calls.ingest.length;
  sock.onmessage({ data: whisper("stranger", "hi") });
  await delay(5);
  ok(calls.ingest.length === before, "⑥陌生人 WHISPER 绝不 ingest");
  const out = sock.sent.find((s) => s.startsWith("PRIVMSG stranger :"));
  ok(
    !!out && out.includes("认领码 CODE123") && out.includes("cospi identity bind CODE123"),
    "⑥陌生人回认领码话术(含 code/bind 命令)",
  );
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");

  state.listFail = true;
  sock.onmessage({ data: whisper("stranger2", "help") });
  await delay(5);
  ok(calls.ingest.length === before, "⑥daemon 不可达 fail-closed 不 ingest");
  const out2 = sock.sent.filter((s) => s.startsWith("PRIVMSG stranger2 :")).at(-1);
  ok(!!out2 && out2.includes("拒绝") && out2.includes("fail-closed"), "⑥daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;

  // 绑定后(person_id 非空)→ 放行 ingest
  state.identities = [{ provider: "twitch", external_id: "u-bound", person_id: "p1" }];
  sock.onmessage({ data: whisper("u-bound", "bound says") });
  await delay(5);
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:u-bound" && ing.user === "u-bound" && ing.text === "bound says", "⑥绑定后放行私信 ingest");

  // allow_users 直通
  sock.onmessage({ data: whisper("u-allow", "allowed") });
  await delay(5);
  const ing2 = calls.ingest.at(-1);
  ok(ing2?.target === "dm:u-allow" && ing2.text === "allowed", "⑥allow_users 放行 WHISPER → ingest dm:<login>");
}

// ④ send:PRIVMSG 文本经 redact,零明文
{
  await calls.channels[0].send("group:#mychan", `leak ${SECRET}!`);
  const out = sock.sent.at(-1);
  ok(out === `PRIVMSG #mychan :leak [REDACTED]!`, "④send 发 PRIVMSG <target> :<redact 文本>");
  ok(!out.includes(SECRET), "④出站帧不含明文密钥");
}

// PING/PONG
{
  const before = sock.sent.length;
  sock.onmessage({ data: "PING :tmi.twitch.tv" });
  ok(sock.sent.length === before + 1 && sock.sent.at(-1) === "PONG :tmi.twitch.tv", "服务端 PING → PONG 原样回");
}

// resolveSender / resolveTarget / capabilities
{
  const def = calls.channels[0];
  ok(def.name === "twitch", "channel name=twitch");
  ok(JSON.stringify(def.capabilities) === JSON.stringify(["dm", "group"]), "capabilities = [dm, group]");
  const s = def.resolveSender({ target: "dm:alice", user: "alice", text: "x", raw: { login: "alice" } });
  ok(s?.provider === "twitch" && s?.external_id === "alice", "resolveSender: raw.login → provider=twitch");
  ok(JSON.stringify(def.resolveTarget("group:#mychan")) === JSON.stringify({ kind: "group", id: "#mychan" }), "resolveTarget group:<#channel>");
  ok(JSON.stringify(def.resolveTarget("dm:alice")) === JSON.stringify({ kind: "dm", id: "alice" }), "resolveTarget dm:<login>");
}

// ⑤ onStop:ws.close + 清定时器 + 无重连
{
  const socketCount = sockets.length;
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛");
  ok(sock.closeCount === 1, "⑤onStop 后 ws.close 被调");
  await delay(30);
  ok(sockets.length === socketCount, "⑤onStop 后无重连(句柄已清)");
}

// ⑥-⑨ issue#23 channel 契约(降级新消息型):结构化 toolTrace / live 卡降级发新消息 / worker 报告并卡 / turn 错误态
{
  const cardApi = makeApi({ secrets: [], env: { TWITCH_OAUTH: OAUTH, COSPI_TOKEN: "daemon-tok" } });
  setup(cardApi.api, { channels: ["MyChan"], nick: "cospi_bot", daemon_url: "http://127.0.0.1:3999", ws_factory, fetch: fakeFetch });
  const sock = sockets.at(-1);
  const ch = cardApi.calls.channels[0];
  const outTexts = () => sock.sent.filter((s) => s.startsWith("PRIVMSG"));
  const key = "twitch:group:#mychan";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("group:#mychan", {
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
  const first = outTexts().at(-1) ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 无编辑面(IRC PRIVMSG):同 sessionKey 后续快照=新消息承载整份文档(仍出站,不就地替换)
  const before = outTexts().length;
  await ch.send("group:#mychan", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  const second = outTexts().at(-1) ?? "";
  ok(outTexts().length === before + 1 && second.includes("改主意了") && !second.includes("干完了"), "⑦同 sessionKey 后续快照=第二条新消息(仍出站)");
  // ⑧ worker 报告并卡:两份同 sessionKey → 最后一张含两段(不散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await delay(5);
  const merged = outTexts().at(-1) ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并成一张卡两段(最后一张含两段)");
  // ⑨ turn 错误态:错误卡显式渲染(不空卡)
  await ch.send("dm:bob", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "twitch:dm:bob",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = outTexts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
  // ⑩ #25 footer:doc.context 五事实(模型/别名/票/上下文/花费)进正文末行;无 context 不渲染空 footer;纯文本 opts.context 同渲染
  const fctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const wantFooter = "— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020";
  await ch.send("dm:bob", { version: 1, format: "report", docId: "f1", sessionKey: "twitch:dm:bob", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx }, { sessionKey: "twitch:dm:bob" });
  const withFooter = outTexts().at(-1) ?? "";
  ok(withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥") && withFooter.endsWith(wantFooter), "⑩渠道 footer:doc.context 五事实在正文末行(不单独成条)");
  await ch.send("dm:bob", { version: 1, format: "report", docId: "f2", sessionKey: "twitch:dm:bob", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] }, { sessionKey: "twitch:dm:bob" });
  await ch.send("dm:bob", "纯文本无 context", { sessionKey: "twitch:dm:bob" });
  const noFooter = outTexts().slice(-2);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ") && !t.includes(wantFooter)), "⑩无 context(doc/纯文本)→ 不渲染 footer");
  await ch.send("dm:bob", "纯文本带 context", { sessionKey: "twitch:dm:bob", context: fctx });
  ok((outTexts().at(-1) ?? "").endsWith(`\n\n${wantFooter}`), "⑩纯文本支路:opts.context → 同一行 footer 接在回复末尾");
}
finish();
