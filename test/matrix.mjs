// plugins/matrix.ts 测试:sync 长轮询 since 推进/重启不重拉、dm/group 区分、触发词/mention 门控、
// 陌生人 Pairing 认领(fail-closed)、出站脱敏、onStop 干净退出。零网络。
import { makeApi, mockFetch, res, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/matrix.ts");

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

const SECRET = "huntr3-cafe";
const ACCESS = "syt-matrix-tok";
const USER_ID = "@cospi:example.com";
const HS = "https://matrix.example.com";

// —— 注入 fetch:daemon 认领面 + /sync 长轮询 + 房间发消息 ——
const state = { identities: [], listFail: false, issueFail: false };
const syncQueue = [];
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
  if (call.url.includes("/_matrix/client/v3/sync")) {
    await delay(5); // 模拟长轮询,避免微任务饥饿
    return res(200, syncQueue.length ? syncQueue.shift() : { next_batch: "B1", rooms: {} });
  }
  return res(200, {});
});

// ① 配置校验失败不启动(必填 env 缺失:api.env.require 抛错)
{
  let err = null;
  try {
    setup(makeApi({ env: { MATRIX_ACCESS_TOKEN: undefined, COSPI_TOKEN: undefined } }).api, { homeserver: HS, user_id: USER_ID });
  } catch (e) {
    err = e;
  }
  ok(!!err && String(err.message).includes("MATRIX_ACCESS_TOKEN"), "①缺 MATRIX_ACCESS_TOKEN → api.env.require 抛错(setup 不启动)");
}

// —— 实例 A ——
state.identities = [{ provider: "matrix", external_id: "@alice:example.com", person_id: "p1" }];
const { api, calls, stateDir } = makeApi({
  secrets: [SECRET],
  env: { MATRIX_ACCESS_TOKEN: ACCESS, COSPI_TOKEN: "daemon-tok" },
});
setup(api, {
  homeserver: HS,
  user_id: USER_ID,
  filter_room_ids: ["!dm:example.com", "!grp:example.com"],
  allow_users: ["@allowed:example.com"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

const batch1 = {
  next_batch: "B1",
  rooms: {
    join: {
      "!dm:example.com": {
        summary: { "m.joined_member_count": 2 },
        timeline: {
          events: [
            { type: "m.room.message", sender: "@alice:example.com", event_id: "$1", content: { body: "hello" } },
            { type: "m.room.message", sender: USER_ID, event_id: "$2", content: { body: "自己发的" } },
            { type: "m.room.typing", sender: "@alice:example.com" },
          ],
        },
      },
      "!grp:example.com": {
        summary: { "m.joined_member_count": 8 },
        timeline: {
          events: [
            { type: "m.room.message", sender: "@bob:example.com", event_id: "$3", content: { body: "纯闲聊" } },
            { type: "m.room.message", sender: "@bob:example.com", event_id: "$4", content: { body: "/cospi 帮我看看" } },
            { type: "m.room.message", sender: "@bob:example.com", event_id: "$5", content: { body: "@cospi 请分析" } },
          ],
        },
      },
      "!other:example.com": {
        summary: { "m.joined_member_count": 2 },
        timeline: {
          events: [{ type: "m.room.message", sender: "@alice:example.com", event_id: "$6", content: { body: "/cospi 不该进来" } }],
        },
      },
    },
  },
};

syncQueue.push(batch1);
await delay(50);

// ② 合法入站 ingest + ③ dm/group 区分 + 触发词/mention 门控
{
  const ing = calls.ingest;
  ok(ing.length === 3, "batch1 恰好 3 条 ingest(自身消息/无触发词/白名单外房间被过滤)");
  const dm = ing.find((x) => x.target.startsWith("dm:"));
  ok(
    dm?.target === "dm:!dm:example.com" && dm.user === "@alice:example.com" && dm.text === "hello",
    "②③私聊 ingest target=dm:<room_id>(成员≤2) user=sender text 原文",
  );
  const g1 = ing.find((x) => x.text === "帮我看看");
  ok(g1?.target === "group:!grp:example.com" && g1.user === "@bob:example.com", "③群聊触发词命中 → ingest target=group:<room_id> 且剥词");
  const g2 = ing.find((x) => x.text === "请分析");
  ok(g2?.target === "group:!grp:example.com", "③群聊 @localpart mention 命中 → ingest 且剥 mention");
  ok(!ing.some((x) => x.target.includes("!other")), "filter_room_ids 白名单外房间忽略");
  ok(ing.every((x) => x.user !== USER_ID), "自己(sender==user_id)的消息不 ingest");
}

// since 推进
{
  const syncs = fcalls.filter((c) => c.url.includes("/_matrix/client/v3/sync"));
  ok(syncs.length >= 2 && !syncs[0].url.includes("since="), "首拉不带 since(初始 sync)");
  ok(syncs[1].url.includes("since=B1"), "since 推进:二拉 since=B1(next_batch 前进)");
}

// resolveSender / resolveTarget
{
  const def = calls.channels[0];
  ok(def.name === "matrix", "channel name=matrix");
  const s = def.resolveSender({ target: "dm:!dm:example.com", user: "@alice:example.com", text: "x", raw: { sender: "@alice:example.com" } });
  ok(s?.provider === "matrix" && s.external_id === "@alice:example.com", "resolveSender: raw.sender → provider=matrix(完整 MXID)");
  ok(JSON.stringify(def.resolveTarget("dm:!a:example.com")) === JSON.stringify({ kind: "dm", id: "!a:example.com" }), "resolveTarget dm:<room_id>");
  ok(JSON.stringify(def.resolveTarget("group:!b:example.com")) === JSON.stringify({ kind: "group", id: "!b:example.com" }), "resolveTarget group:<room_id>");
}

// ⑥ 陌生人私聊 → 不 ingest + 一次性认领码话术
{
  const before = calls.ingest.length;
  syncQueue.push({
    next_batch: "B1",
    rooms: {
      join: {
        "!dm:example.com": {
          summary: { "m.joined_member_count": 2 },
          timeline: {
            events: [{ type: "m.room.message", sender: "@stranger:example.com", event_id: "$7", content: { body: "hi" } }],
          },
        },
      },
    },
  });
  await delay(50);
  ok(calls.ingest.length === before, "⑥陌生人私聊绝不 ingest");
  const claim = fcalls.filter((c) => c.url.includes("send/m.room.message") && c.body?.includes("认领码")).at(-1);
  const claimBody = claim ? JSON.parse(claim.body).body : "";
  ok(
    claimBody.includes("认领码 CODE123") && claimBody.includes("cospi identity bind CODE123") && claimBody.includes("2026-12-16T12:00:00.000Z"),
    "⑥陌生人回认领码话术(含 code/到期/bind 命令)",
  );
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");
}

// daemon 失败 → fail-closed 拒绝
{
  state.listFail = true;
  const before = calls.ingest.length;
  syncQueue.push({
    next_batch: "B1",
    rooms: {
      join: {
        "!dm:example.com": {
          summary: { "m.joined_member_count": 2 },
          timeline: {
            events: [{ type: "m.room.message", sender: "@stranger2:example.com", event_id: "$8", content: { body: "help" } }],
          },
        },
      },
    },
  });
  await delay(50);
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const deny = fcalls.filter((c) => c.url.includes("send/m.room.message")).at(-1);
  const denyBody = deny ? JSON.parse(deny.body).body : "";
  ok(denyBody.includes("拒绝") && denyBody.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// allow_users 直接放行(不查 daemon)
{
  const before = calls.ingest.length;
  syncQueue.push({
    next_batch: "B1",
    rooms: {
      join: {
        "!dm:example.com": {
          summary: { "m.joined_member_count": 2 },
          timeline: {
            events: [{ type: "m.room.message", sender: "@allowed:example.com", event_id: "$9", content: { body: "allow me" } }],
          },
        },
      },
    },
  });
  await delay(50);
  const ing = calls.ingest.at(-1);
  ok(calls.ingest.length === before + 1 && ing.target === "dm:!dm:example.com" && ing.text === "allow me", "allow_users 放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes("@allowed"));
  ok(daemonCalls.length === 0, "allow_users 不打 daemon 认领面");
}

// ④ 出站脱敏零泄漏
{
  const def = calls.channels[0];
  await def.send("dm:!dm:example.com", `password is ${SECRET}!`);
  const out = fcalls.filter((c) => c.url.includes("send/m.room.message")).at(-1);
  const parsed = JSON.parse(out.body);
  ok(out.method === "PUT" && out.url.includes("/rooms/") && out.url.includes("/send/m.room.message/"), "send 走 PUT /rooms/<id>/send/m.room.message/<txnId>");
  ok(out.headers.authorization === `Bearer ${ACCESS}`, "send 带 Bearer access_token");
  ok(parsed.msgtype === "m.text" && parsed.body === "password is [REDACTED]!", "④send 文本经 api.redact(msgtype=m.text)");
  ok(!out.body.includes(SECRET), "④出站 body 不含明文密钥");
}

// ⑤ onStop 干净退出 + 重启不重拉(新实例首拉即带持久化 since)
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤实例 A onStop 不抛(abort + await 循环退出)");

  const instB = makeApi({ secrets: [SECRET], env: { MATRIX_ACCESS_TOKEN: ACCESS, COSPI_TOKEN: "daemon-tok" } });
  instB.api.stateDir = stateDir; // 同一 stateDir → 续用持久化 since
  const { fetch: f2, calls: c2 } = mockFetch(async (call) => {
    if (call.url.includes("/_matrix/client/v3/sync")) {
      await delay(5);
      return res(200, { next_batch: "B1", rooms: {} });
    }
    return res(200, {});
  });
  setup(instB.api, {
    homeserver: HS,
    user_id: USER_ID,
    daemon_url: "http://127.0.0.1:3999",
    fetch: f2,
  });
  await delay(20);
  const firstSync = c2.find((c) => c.url.includes("/_matrix/client/v3/sync"));
  ok(!!firstSync && firstSync.url.includes("since=B1"), "重启不重拉:新实例首拉即带持久化 since=B1");

  const syncCount = c2.filter((c) => c.url.includes("/sync")).length;
  let threw2 = false;
  try {
    for (const fn of instB.calls.stops) await fn();
  } catch {
    threw2 = true;
  }
  ok(!threw2, "⑤实例 B onStop 不抛");
  await delay(30);
  ok(
    c2.filter((c) => c.url.includes("/sync")).length === syncCount,
    "⑤onStop 后 sync 循环退出,不再发 sync",
  );
}


// ⑥-⑨ issue#23 channel 契约:结构化 toolTrace / live 卡更新帧(同 txnId 二次 PUT)/ worker 报告并卡 / turn 错误态
{
  const cardApi = makeApi({ secrets: [], env: { MATRIX_ACCESS_TOKEN: ACCESS, COSPI_TOKEN: undefined } });
  let failUpdate = false;
  let updateUrl = ""; // 首个发送 txn 的 URL=live 卡更新面(降级新 txn 不在此列)
  const { fetch: cf, calls: ccalls } = mockFetch(async (call) => {
    if (call.url.includes("/_matrix/client/v3/sync")) {
      await delay(5);
      return res(200, { next_batch: "B1", rooms: {} });
    }
    if (call.method === "PUT" && call.url.includes("/send/m.room.message/") && !updateUrl) updateUrl = call.url;
    if (failUpdate && call.url === updateUrl) return res(500, {});
    return res(200, { event_id: "$evt1" });
  });
  setup(cardApi.api, { homeserver: HS, user_id: USER_ID, fetch: cf });
  const ch = cardApi.calls.channels[0];
  const sends = () => ccalls.filter((c) => c.url.includes("/send/m.room.message/"));
  const key = "matrix:dm:!r1:example.com";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === true && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false && typeof ch.stream === "function", `⑥caps 能力位显式声明 + stream 实现在位:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:!r1:example.com", {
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
  const first = sends()[0]?.body ?? "";
  ok(first.includes("✓ shell (123ms)"), "⑥ToolTrace 结构化:带时长工具行渲染");
  ok(first.includes("✗ web") && !first.includes("(0ms)") && !/✗ web \d/.test(first), "⑥ToolTrace 失败行渲染且 durationMs=null 不伪 0");
  ok(first.includes("干完了") && first.includes("状态: ready"), "⑥OutputDoc 块渲染:Text + KeyValue");
  // ⑦ 同 (target,sessionKey) 后续快照=整份替换(同 txnId 二次 PUT,幂等不落新事件);更新失败→降级新 txn 发新消息
  await ch.send("dm:!r1:example.com", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
  ok(sends().length === 2 && sends()[1].url === sends()[0].url && sends()[1].body.includes("改主意了"), "⑦同 sessionKey 后续快照=同 txnId 二次 PUT 整份替换(不落新事件)");
  failUpdate = true;
  await ch.send("dm:!r1:example.com", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "降级新消息" }] }, { sessionKey: key });
  ok(sends().length === 4 && sends().at(-1).url !== sends()[0].url && sends().at(-1).body.includes("降级新消息"), "⑦更新失败→降级新 txn 发新消息(不吞错不失联)");
  failUpdate = false;
  // ⑧ worker 报告并卡:两份同 sessionKey → 整份替换含两段(不再散卡)
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a1", body: "报告一段", sessionKey: key, ok: true });
  await delay(5);
  ch.onWorkerReport({ ticketId: "t1", assignmentId: "a2", body: "报告二段", sessionKey: key, ok: true });
  await delay(5);
  const merged = sends().at(-1)?.body ?? "";
  ok(merged.includes("报告一段") && merged.includes("报告二段"), "⑧同 sessionKey 两份报告并入同一 live 文档(整份替换含两段)");
  // ⑨ 错误态:doc.error 显式渲染(不空文档)
  await ch.send("dm:!r2:example.com", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "matrix:dm:!r2:example.com",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = sends().at(-1)?.body ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
  // ⑩ stream 实时面:整份快照逐个 upsert(同 txnId 二次 PUT)
  const beforeStream = sends().length;
  const snap = (text) => ({ version: 1, format: "report", docId: "live1", sessionKey: key, blocks: [{ type: "Text", id: "body", text }], final: false });
  await ch.stream("dm:!r1:example.com", (async function* () { yield snap("流1"); yield snap("流2"); })(), { sessionKey: key });
  const streamUrls = sends().slice(beforeStream).map((s) => s.url);
  ok(sends().length === beforeStream + 2 && streamUrls[0] === streamUrls[1] && sends().at(-1).body.includes("流2"), "⑩stream 整份快照逐个 upsert(同 txnId)");
  // ⑪ #25 footer:doc.context 五事实进同一条消息正文末行(同一次 redact);无 context 不渲染空 footer;纯文本 opts.context 同渲染
  const fctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const roomSend = (id) => `/_matrix/client/v3/rooms/${encodeURIComponent(id)}/send/m.room.message/`;
  await ch.send("dm:!f1:example.com", { version: 1, format: "report", docId: "f1", sessionKey: "matrix:dm:!f1:example.com", final: true, blocks: [{ type: "Text", id: "body", text: "带 footer" }], context: fctx });
  const withFooter = JSON.parse(ccalls.filter((c) => c.url.includes(roomSend("!f1:example.com"))).at(-1).body).body;
  ok(
    withFooter.includes("deepseek/deepseek-c") && withFooter.includes("(router)") && withFooter.includes("票 tkt-42") && withFooter.includes("150→30") && withFooter.includes("¥"),
    "⑪渠道 footer:doc.context 五事实(模型/别名/票/上下文/花费)在正文末行且不单独成条",
  );
  await ch.send("dm:!f2:example.com", { version: 1, format: "report", docId: "f2", sessionKey: "matrix:dm:!f2:example.com", final: true, blocks: [{ type: "Text", id: "body", text: "无原料" }] });
  await ch.send("dm:!f2:example.com", "纯文本无 context", { sessionKey: "matrix:dm:!f2:example.com" });
  const noFooter = ccalls.filter((c) => c.url.includes(roomSend("!f2:example.com"))).map((c) => JSON.parse(c.body).body);
  ok(noFooter.length === 2 && noFooter.every((t) => !t.includes("— 模型 ")), "⑪无 context(doc/纯文本)→ 不渲染 footer(无 `— 模型 ` 段)");
  await ch.send("dm:!f3:example.com", "纯文本带 context", { sessionKey: "matrix:dm:!f3:example.com", context: fctx });
  const textFooter = JSON.parse(ccalls.filter((c) => c.url.includes(roomSend("!f3:example.com"))).at(-1).body).body;
  ok(textFooter.endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪纯文本支路:opts.context → 同一行 footer 接在回复末尾");
  // stream 面:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer
  await ch.stream("dm:!f4:example.com", (async function* () {
    yield { version: 1, format: "report", docId: "live2", sessionKey: "matrix:dm:!f4:example.com", final: false, blocks: [{ type: "Text", id: "body", text: "中间快照" }] };
    yield { version: 1, format: "report", docId: "live2", sessionKey: "matrix:dm:!f4:example.com", final: true, blocks: [{ type: "Text", id: "body", text: "终稿快照" }], context: fctx };
  })(), { sessionKey: "matrix:dm:!f4:example.com" });
  const streamPayloads = ccalls.filter((c) => c.url.includes(roomSend("!f4:example.com"))).map((c) => JSON.parse(c.body).body);
  ok(streamPayloads.length === 2 && !streamPayloads[0].includes("— 模型 ") && streamPayloads[1].endsWith("\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020"), "⑪stream:无 context 的中间快照不出 footer,带 context 的终稿快照整卡替换带 footer");
}

finish();
