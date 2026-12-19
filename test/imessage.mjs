// plugins/imessage.ts 测试(注入假 DB 查询 + 假 spawn):首拍水位、ROWID 增量游标、重启不重拉、
// 群聊触发词门控、陌生人 Pairing 认领(fail-closed)、spawn 出站脱敏、onStop 停轮询。零网络零真库。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, mockFetch, res, ok, finish } from "./harness.mjs";

// 游标落 <stateDir>/imessage-cursor.json(插件用文件持久化,不占 knowledge 权限面)
const cursorOf = (stateDir) => {
  try {
    return Number(JSON.parse(readFileSync(join(stateDir, "imessage-cursor.json"), "utf8")));
  } catch {
    return 0;
  }
};

const { default: setup } = await import("../plugins/imessage.ts");

const SECRET = "im-probe-SECRET"; // 出站脱敏探针(出现在待发文本里)

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

// —— 假 DB 查询:队列喂行,记录 SQL/参数,可注入失败 ——
const state = { queue: [], queries: [], failQuery: false, spawnFail: false, identities: [], listFail: false };
const fakeQuery = (sql, params = []) => {
  state.queries.push({ sql, params });
  if (state.failQuery) throw new Error("SQLITE_READONLY");
  return state.queue.length ? state.queue.shift() : [];
};

// —— 假 spawn:记录命令/参数,下一微任务回 close(exitCode) ——
const spawns = [];
function fakeSpawn(command, args) {
  const rec = { command, args, kills: [], handlers: {} };
  spawns.push(rec);
  queueMicrotask(() => rec.handlers.close?.(state.spawnFail ? 1 : 0));
  return {
    on(ev, cb) {
      rec.handlers[ev] = cb;
    },
    kill(sig) {
      rec.kills.push(sig);
    },
  };
}

// —— 注入 fetch:daemon 认领面 ——
const { fetch: fakeFetch, calls: fcalls } = mockFetch(async (call) => {
  const body = call.body ? JSON.parse(call.body) : {};
  if (call.url.includes("/v1/admin/identity")) {
    if (body.op === "list") {
      if (state.listFail) throw new Error("ECONNREFUSED");
      return res(200, { ok: true, identities: state.identities });
    }
    if (body.op === "issue") return res(200, { ok: true, code: "CODE123", expiresTs: "2026-12-16T12:00:00.000Z" });
  }
  return res(200, { ok: true });
});

const row = (rowid, text, handle, chat_guid, is_group) => ({ rowid, text, handle, chat_guid, is_group });

const A = makeApi({ secrets: [SECRET], env: { COSPI_TOKEN: "daemon-tok" } });
setup(A.api, {
  outbox_interval_s: 0.02,
  db_query: fakeQuery,
  spawn: fakeSpawn,
  allow_users: ["+1555000200"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});

{
  const def = A.calls.channels[0];
  ok(def.name === "imessage", "channel name=imessage");
  const s = def.resolveSender({ target: "dm:+1555", user: "+1555", text: "x", raw: { handle: "+1555" } });
  ok(s?.provider === "imessage" && s?.external_id === "+1555", "resolveSender: raw.handle → provider=imessage");
  ok(JSON.stringify(def.resolveTarget("dm:7")) === JSON.stringify({ kind: "dm", id: "7" }), "resolveTarget dm:<handle>");
  ok(JSON.stringify(def.resolveTarget("group:9")) === JSON.stringify({ kind: "group", id: "9" }), "resolveTarget group:<chat_guid>");
}

// —— ① 查询失败只 log 警告,不抛不崩 ——
state.failQuery = true;
await delay(80);
ok(A.calls.ingest.length === 0, "①chat.db 查询失败不 ingest 不抛");
ok(A.calls.logs.some((l) => l.includes("轮询失败")), "①查询失败仅 log 警告(启动只警告不抛)");
state.failQuery = false;

// —— ② 无游标首拍只取最新一条(不回灌历史),游标推进 ——
state.identities = [{ provider: "imessage", external_id: "+15551234", person_id: "p1" }];
state.queue.push([row(8, "hello", "+15551234", "iMessage;-;+15551234", 0), row(5, "旧的1", "+15551234", "iMessage;-;+15551234", 0), row(3, "旧的2", "+15551234", "iMessage;-;+15551234", 0)]);
await delay(80);
ok(A.calls.ingest.length === 1, "②无游标首拍只处理最新一条,不全量刷屏");
{
  const ing = A.calls.ingest[0];
  ok(ing.target === "dm:+15551234" && ing.user === "+15551234" && ing.text === "hello", "②合法入站 ingest dm:<handle>(text 原文)");
}
ok(cursorOf(A.stateDir) === 8, "②游标推进到首拍最新 ROWID=8");

// —— ③ 增量:ROWID > 游标,逐条推进 ——
state.queue.push([row(9, "second", "+15551234", "iMessage;-;+15551234", 0)]);
await delay(80);
ok(A.calls.ingest.length === 2 && A.calls.ingest[1].text === "second", "③增量只取游标后新消息");
const incr = state.queries.filter((q) => q.sql.includes("m.ROWID >") && q.params[0] === 8);
ok(incr.length > 0, "③增量查询带 ROWID > 上一游标参数");
ok(cursorOf(A.stateDir) === 9, "③游标推进到 ROWID=9");

// —— ④ 重启不重拉(游标落 <stateDir> 文件持久化)——
for (const fn of A.calls.stops) await fn();
state.queries.length = 0;
const B = makeApi({ secrets: [SECRET], env: { COSPI_TOKEN: "daemon-tok" } });
writeFileSync(join(B.stateDir, "imessage-cursor.json"), "9"); // 模拟重启后从持久化游标续跑
setup(B.api, {
  outbox_interval_s: 0.02,
  db_query: fakeQuery,
  spawn: fakeSpawn,
  allow_users: ["+1555000200"],
  daemon_url: "http://127.0.0.1:3999",
  fetch: fakeFetch,
});
state.queue.push([row(10, "third", "+15551234", "iMessage;-;+15551234", 0)]);
await delay(80);
ok(B.calls.ingest.length === 1 && B.calls.ingest[0].text === "third", "④重启后只拉游标后的新消息");
ok(!state.queries.some((q) => q.sql.includes("DESC LIMIT 1")), "④重启不重拉历史(不再走首拍最新一条)");
const firstIncr = state.queries.find((q) => q.sql.includes("m.ROWID >"));
ok(!!firstIncr && firstIncr.params[0] === 9, "④重启后查询从持久化游标 9 续跑");

// —— ⑤ 群聊触发词门控(chat.guid 含 ';+;' → 群)——
{
  const before = B.calls.ingest.length;
  state.queue.push([row(11, "纯闲聊", "+15550009", "iMessage;+;chat999", 1)]);
  await delay(80);
  ok(B.calls.ingest.length === before, "⑤群聊无触发词不 ingest");

  state.queue.push([row(12, "/cospi 分析一下", "+15550009", "iMessage;+;chat999", 1)]);
  await delay(80);
  const ing = B.calls.ingest.at(-1);
  ok(ing?.target === "group:iMessage;+;chat999" && ing.user === "+15550009" && ing.text === "分析一下", "⑤群聊触发词命中 → ingest target=group:<chat_guid> 且剥词");
}

// —— ⑥ 陌生人私聊:不 ingest + spawn 回认领码;allow_users 直通;daemon 失败 fail-closed ——
{
  const before = B.calls.ingest.length;
  state.queue.push([row(13, "hi stranger", "+1555000999", "iMessage;-;+1555000999", 0)]);
  await delay(80);
  ok(B.calls.ingest.length === before, "⑥陌生人私聊绝不 ingest");
  const claim = spawns.find((s) => s.args.some((a) => typeof a === "string" && a.includes("认领码 CODE123")));
  const claimText = claim ? claim.args.join(" ") : "";
  ok(claimText.includes("认领码 CODE123") && claimText.includes("cospi identity bind CODE123") && claimText.includes("2026-12-16T12:00:00.000Z"), "⑥陌生人回认领码话术(含 code/到期/bind 命令)");
  ok(B.calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");
}
{
  const before = B.calls.ingest.length;
  state.queue.push([row(14, "allow me", "+1555000200", "iMessage;-;+1555000200", 0)]);
  await delay(80);
  const ing = B.calls.ingest.at(-1);
  ok(B.calls.ingest.length === before + 1 && ing.target === "dm:+1555000200" && ing.text === "allow me", "⑥allow_users 直接放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.url.includes("/v1/admin/identity") && c.body?.includes("+1555000200"));
  ok(daemonCalls.length === 0, "⑥allow_users 不打 daemon 认领面");
}
{
  state.listFail = true;
  const before = B.calls.ingest.length;
  state.queue.push([row(15, "help", "+1555000400", "iMessage;-;+1555000400", 0)]);
  await delay(80);
  ok(B.calls.ingest.length === before, "⑥daemon 不可达 fail-closed 不 ingest");
  const deny = spawns.filter((s) => s.args.some((a) => typeof a === "string" && a.includes("fail-closed"))).at(-1);
  ok(!!deny && deny.args.join(" ").includes("拒绝"), "⑥daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// —— ④b spawn 出站:osascript/自定义命令 + 文本脱敏 ——
{
  await B.calls.channels[0].send("dm:+1555", `password is ${SECRET}!`);
  const out = spawns.at(-1);
  ok(out.command === "osascript" && out.args[0] === "-e", "send 经 spawn 执行 osascript -e");
  ok(out.args[1].includes('to buddy "+1555"') && out.args[1].includes("password is [REDACTED]!"), "④send 文本经 api.redact 进 osascript 脚本");
  ok(!JSON.stringify(out.args).includes(SECRET), "④出站参数零明文密钥");
}
{
  state.spawnFail = true;
  let threw = false;
  try {
    await B.calls.channels[0].send("dm:+1555", "boom");
  } catch {
    threw = true;
  }
  ok(threw, "spawn 退出码非 0 → send 抛错");
  state.spawnFail = false;
}
{
  // send_command 前缀拼参:<cmd…> <target-id> <redacted text>
  const C = makeApi({ secrets: [SECRET], env: { COSPI_TOKEN: "daemon-tok" } });
  setup(C.api, {
    outbox_interval_s: 0.02,
    db_query: fakeQuery,
    spawn: fakeSpawn,
    send_command: "imsg send --db /tmp/c.db",
    daemon_url: "http://127.0.0.1:3999",
    fetch: fakeFetch,
  });
  await C.calls.channels[0].send("group:chatX", `password is ${SECRET}!`);
  const out = spawns.at(-1);
  ok(out.command === "imsg" && JSON.stringify(out.args) === JSON.stringify(["send", "--db", "/tmp/c.db", "chatX", "password is [REDACTED]!"]), "send_command 前缀拼参且文本脱敏");
  for (const fn of C.calls.stops) await fn();
}

// —— ⑤b onStop:停轮询,零悬空句柄 ——
{
  let threw = false;
  try {
    for (const fn of B.calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛");
  const n = state.queries.length;
  await delay(120);
  ok(state.queries.length === n, "⑤onStop 后不再轮询(查询计数冻结)");
}

// ⑥-⑨ issue#23 channel 契约(降级新消息型):结构化 toolTrace / live 卡降级发新消息 / worker 报告并卡 / turn 错误态
{
  const cardSpawns = [];
  function cardSpawn(command, args) {
    const rec = { command, args, handlers: {} };
    cardSpawns.push(rec);
    queueMicrotask(() => rec.handlers.close?.(0));
    return { on(ev, cb) { rec.handlers[ev] = cb; }, kill() {} };
  }
  const cardApi = makeApi({ secrets: [], env: { COSPI_TOKEN: "daemon-tok" } });
  setup(cardApi.api, { outbox_interval_s: 10, db_query: () => [], spawn: cardSpawn, daemon_url: "http://127.0.0.1:3999", fetch: fakeFetch });
  const ch = cardApi.calls.channels[0];
  const outTexts = () => cardSpawns.map((s) => s.args[1] ?? "");
  const key = "imessage:dm:+1555";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:+1555", {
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
  // ⑦ 无编辑面:同 sessionKey 后续快照=新消息承载整份文档(仍出站,不就地替换)
  const before = outTexts().length;
  await ch.send("dm:+1555", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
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
  await ch.send("dm:+1556", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "imessage:dm:+1556",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = outTexts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
}

// ⑩ #25 footer:doc.context / opts.context → 正文末行一行小字;无原料不渲染
{
  const footerSpawns = [];
  function footerSpawn(command, args) {
    const rec = { command, args, handlers: {} };
    footerSpawns.push(rec);
    queueMicrotask(() => rec.handlers.close?.(0));
    return { on(ev, cb) { rec.handlers[ev] = cb; }, kill() {} };
  }
  const footerApi = makeApi({ secrets: [], env: { COSPI_TOKEN: "daemon-tok" } });
  setup(footerApi.api, { outbox_interval_s: 10, db_query: () => [], spawn: footerSpawn, daemon_url: "http://127.0.0.1:3999", fetch: fakeFetch });
  const ch = footerApi.calls.channels[0];
  const outTexts = () => footerSpawns.map((s) => s.args[1] ?? "");
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send(
    "dm:+1555",
    { version: 1, format: "brief", docId: "f1", sessionKey: "imessage:dm:+1555", final: true, blocks: [{ type: "Text", id: "body", text: "带上下文的回复" }], context: ctx },
    { sessionKey: "imessage:dm:+1555" },
  );
  const withCtx = outTexts().at(-1) ?? "";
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
    "dm:+1555",
    { version: 1, format: "brief", docId: "f2", sessionKey: "imessage:dm:+1555", final: true, blocks: [{ type: "Text", id: "body", text: "无 context 文档" }] },
    { sessionKey: "imessage:dm:+1555" },
  );
  const noCtx = outTexts().at(-1) ?? "";
  await ch.send("dm:+1555", "纯文本无 footer");
  const plain = outTexts().at(-1) ?? "";
  ok(!noCtx.includes("— 模型 ") && plain.includes('"纯文本无 footer"'), "⑩无 context 的 doc/纯文本 → 不出 footer 段");
  await ch.send("dm:+1555", "纯文本带 context", { context: ctx });
  const plainCtx = outTexts().at(-1) ?? "";
  ok(
    plainCtx.includes("纯文本带 context\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020") && outTexts().length === 4,
    "⑩纯文本 + opts.context → 同一行 footer(仍一条消息)",
  );
}

finish();
