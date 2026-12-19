// plugins/signal.ts 测试:JSON-RPC stdio 收发、dm/group 区分、触发词剥词、陌生人 Pairing 认领(fail-closed)、
// 出站脱敏、onStop 杀进程干净退出、子进程异常退出不崩插件。零网络、零外部进程。
import { makeApi, mockFetch, res, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/signal.ts");

function delay(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

const SECRET = "huntr4-dada";

// —— 假 signal-cli:内存管道模拟 stdio JSON-RPC(一行一条 JSON)——
function makeFakeChild() {
  const child = {
    writes: [],
    stdinEnded: false,
    killSignals: [],
    exited: false,
    exitHandlers: [],
    errorHandlers: [],
    dataHandlers: [],
    stdin: {
      write(d) {
        child.writes.push(d);
        try {
          const req = JSON.parse(d);
          if (req.id !== undefined) {
            // 自动应答 JSON-RPC 请求(失败用例先同步推 error,后到的应答被忽略)
            queueMicrotask(() => child.push({ jsonrpc: "2.0", id: req.id, result: { timestamp: 1 } }));
          }
        } catch {
          /* 非 JSON 不应答 */
        }
        return true;
      },
      end() {
        child.stdinEnded = true;
      },
    },
    stdout: {
      on(ev, cb) {
        if (ev === "data") child.dataHandlers.push(cb);
      },
    },
    stderr: {
      on() {},
    },
    kill(sig) {
      child.killSignals.push(sig ?? "SIGTERM");
      child.emitExit(0);
      return true;
    },
    on(ev, cb) {
      if (ev === "exit") child.exitHandlers.push(cb);
      if (ev === "error") child.errorHandlers.push(cb);
    },
    push(obj) {
      for (const cb of [...child.dataHandlers]) cb(JSON.stringify(obj) + "\n");
    },
    emitExit(code) {
      if (child.exited) return;
      child.exited = true;
      for (const cb of [...child.exitHandlers]) cb(code);
    },
  };
  return child;
}

// —— 注入 fetch:daemon 认领面 ——
const state = { identities: [], listFail: false, issueFail: false };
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
  return res(200, {});
});

// ① 配置校验失败不启动
{
  let threw = false;
  try {
    setup(makeApi({ env: { COSPI_TOKEN: undefined } }).api, { command: "signal-cli" });
  } catch {
    threw = true;
  }
  ok(threw, "①缺 account → setup 抛错(校验失败不启动)");
}

// —— 实例 ——
state.identities = [{ provider: "signal", external_id: "+15550001", person_id: "p1" }];
const child = makeFakeChild();
const spawnCalls = [];
const { api, calls } = makeApi({ secrets: [SECRET], env: { COSPI_TOKEN: "daemon-tok" } });
setup(api, {
  command: "signal-cli",
  account: "+8613800138000",
  allow_users: ["+15550009"],
  daemon_url: "http://127.0.0.1:3999",
  spawn: (cmd, args) => {
    spawnCalls.push({ cmd, args });
    return child;
  },
  fetch: fakeFetch,
});

ok(spawnCalls.length === 1 && spawnCalls[0].cmd === "signal-cli", "启动只 spawn 一次 signal-cli");
ok(
  JSON.stringify(spawnCalls[0].args) === JSON.stringify(["-a", "+8613800138000", "jsonRpc"]),
  "spawn 参数 = [-a <account> jsonRpc]",
);

// ② 合法入站私聊 → ingest
{
  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: {
      account: "+8613800138000",
      envelope: { sourceNumber: "+15550001", sourceUuid: "u-1", sourceDevice: 1, dataMessage: { message: "hello" } },
    },
  });
  await delay(10);
  const ing = calls.ingest.at(-1);
  ok(ing?.target === "dm:+15550001" && ing.user === "+15550001" && ing.text === "hello", "②③私聊 ingest target=dm:<sourceNumber> user=sender text 原文");
}

// ③ 群聊门控:无触发词忽略、触发词命中剥词后 ingest
{
  const before = calls.ingest.length;
  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: {
      account: "+8613800138000",
      envelope: { sourceNumber: "+15550002", dataMessage: { message: "纯闲聊", groupInfo: { groupId: "grp1", groupType: "GROUP" } } },
    },
  });
  await delay(10);
  ok(calls.ingest.length === before, "③群聊无触发词不 ingest");

  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: {
      account: "+8613800138000",
      envelope: { sourceNumber: "+15550002", dataMessage: { message: "/cospi 帮我看看", groupInfo: { groupId: "grp1", groupType: "GROUP" } } },
    },
  });
  await delay(10);
  const g = calls.ingest.at(-1);
  ok(g?.target === "group:grp1" && g.user === "+15550002" && g.text === "帮我看看", "③群聊触发词命中 → ingest target=group:<groupId> 且剥词");

  // 非文本信封(回执/打字)忽略
  const before2 = calls.ingest.length;
  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: { account: "+8613800138000", envelope: { sourceNumber: "+15550002", dataMessage: { groupInfo: { groupId: "grp1" } } } },
  });
  await delay(10);
  ok(calls.ingest.length === before2, "无 dataMessage.message 的信封(回执/打字/附件)忽略");
}

// resolveSender / resolveTarget
{
  const def = calls.channels[0];
  ok(def.name === "signal", "channel name=signal");
  const s = def.resolveSender({ target: "dm:+15550001", user: "+15550001", text: "x", raw: { envelope: { sourceNumber: "+15550001", sourceUuid: "u-1" } } });
  ok(s?.provider === "signal" && s.external_id === "+15550001", "resolveSender: sourceNumber → provider=signal");
  ok(JSON.stringify(def.resolveTarget("dm:+15550001")) === JSON.stringify({ kind: "dm", id: "+15550001" }), "resolveTarget dm:<number|uuid>");
  ok(JSON.stringify(def.resolveTarget("group:grp1")) === JSON.stringify({ kind: "group", id: "grp1" }), "resolveTarget group:<groupId>");
}

// ⑥ 陌生人私聊 → 不 ingest + 一次性认领码话术(无 sourceNumber 用 sourceUuid)
{
  const before = calls.ingest.length;
  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: { account: "+8613800138000", envelope: { sourceUuid: "uuid-9", dataMessage: { message: "hi" } } },
  });
  await delay(10);
  ok(calls.ingest.length === before, "⑥陌生人私聊绝不 ingest");
  const claim = child.writes
    .map((w) => JSON.parse(w))
    .find((r) => r.method === "send" && JSON.stringify(r.params).includes("认领码"));
  ok(
    !!claim &&
      claim.params.message.includes("认领码 CODE123") &&
      claim.params.message.includes("cospi identity bind CODE123") &&
      claim.params.message.includes("2026-12-16T12:00:00.000Z"),
    "⑥陌生人回认领码话术(JSON-RPC send,含 code/到期/bind 命令)",
  );
  ok(claim?.params.recipient?.[0] === "uuid-9", "⑥认领话术发回 sourceUuid(dm: recipient 数组)");
  ok(calls.submit.length === 0, "⑥陌生人不静默映射/派单(submit 零调用)");
}

// daemon 失败 → fail-closed 拒绝
{
  state.listFail = true;
  const before = calls.ingest.length;
  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: { account: "+8613800138000", envelope: { sourceNumber: "+15550007", dataMessage: { message: "help" } } },
  });
  await delay(10);
  ok(calls.ingest.length === before, "daemon 不可达 fail-closed 不 ingest");
  const deny = child.writes.map((w) => JSON.parse(w)).filter((r) => r.method === "send").at(-1);
  ok(deny?.params.message.includes("拒绝") && deny.params.message.includes("fail-closed"), "daemon 失败回拒绝话术(fail-closed)");
  state.listFail = false;
}

// allow_users 直接放行(不查 daemon)
{
  const before = calls.ingest.length;
  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: { account: "+8613800138000", envelope: { sourceNumber: "+15550009", dataMessage: { message: "allow me" } } },
  });
  await delay(10);
  ok(calls.ingest.length === before + 1 && calls.ingest.at(-1).text === "allow me", "allow_users 放行 ingest");
  const daemonCalls = fcalls.filter((c) => c.body?.includes("+15550009"));
  ok(daemonCalls.length === 0, "allow_users 不打 daemon 认领面");
}

// ④ 出站脱敏零泄漏(JSON-RPC send,group → groupId)
{
  const def = calls.channels[0];
  const p = def.send("group:grp1", `password is ${SECRET}!`);
  const raw = child.writes.at(-1);
  const req = JSON.parse(raw);
  ok(req.method === "send" && req.params.groupId === "grp1" && req.params.account === "+8613800138000", "send 走 JSON-RPC send(group → groupId)");
  ok(req.params.message === "password is [REDACTED]!", "④send 文本经 api.redact");
  ok(!raw.includes(SECRET), "④出站不含明文密钥");
  await p;
}

// send 失败(JSON-RPC error)抛错
{
  const def = calls.channels[0];
  const p = def.send("dm:+15550001", "x");
  const req = JSON.parse(child.writes.at(-1));
  child.push({ jsonrpc: "2.0", id: req.id, error: { code: -1, message: "boom" } });
  let threw = false;
  try {
    await p;
  } catch {
    threw = true;
  }
  ok(threw, "send RPC 失败抛错(不吞)");
}

// ⑤ onStop 杀进程干净退出
{
  let threw = false;
  try {
    for (const fn of calls.stops) await fn();
  } catch {
    threw = true;
  }
  ok(!threw, "⑤onStop 不抛");
  ok(child.killSignals.includes("SIGTERM") && child.stdinEnded, "⑤onStop 杀子进程(SIGTERM)+ 关 stdin,await 退出");
  const before = calls.ingest.length;
  child.push({
    jsonrpc: "2.0",
    method: "receive",
    params: { account: "+8613800138000", envelope: { sourceNumber: "+15550001", dataMessage: { message: "after stop" } } },
  });
  await delay(10);
  ok(calls.ingest.length === before, "⑤onStop 后在飞行数据不再 ingest");
}

// ⑦ 子进程异常退出只 log 不崩插件
{
  const child2 = makeFakeChild();
  const inst2 = makeApi({ secrets: [], env: { COSPI_TOKEN: "daemon-tok" } });
  setup(inst2.api, {
    account: "+8613800138000",
    daemon_url: "http://127.0.0.1:3999",
    spawn: () => child2,
    fetch: fakeFetch,
  });
  child2.emitExit(1);
  await delay(5);
  ok(inst2.calls.logs.some((l) => l.includes("异常退出")), "⑦子进程异常退出只 log 不崩插件");
  let threw = false;
  try {
    await inst2.calls.channels[0].send("dm:+1999", "x");
  } catch {
    threw = true;
  }
  ok(threw, "⑦进程退出后 send 抛错(不静默)");
  for (const fn of inst2.calls.stops) await fn();
}

// ⑥-⑨ issue#23 channel 契约(降级新消息型):结构化 toolTrace / live 卡降级发新消息 / worker 报告并卡 / turn 错误态
{
  const cardChild = makeFakeChild();
  const cardApi = makeApi({ secrets: [], env: { COSPI_TOKEN: "daemon-tok" } });
  setup(cardApi.api, { command: "signal-cli", account: "+8613800138000", daemon_url: "http://127.0.0.1:3999", spawn: () => cardChild, fetch: fakeFetch });
  const ch = cardApi.calls.channels[0];
  const outTexts = () => cardChild.writes.map((w) => JSON.parse(w)).filter((m) => m.method === "send").map((m) => m.params?.message ?? "");
  const key = "signal:dm:+15550001";
  ok(ch.manifest_version === 2 && typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), "⑥渠道输出契约 v2:manifest_version=2 + 单形态 send(仅 v2 声明面键)");
  ok(ch.caps?.stream === false && ch.caps?.formats?.join(",") === "report,approval,brief" && ch.caps?.callbacks === false, `⑥caps 能力位显式声明:${JSON.stringify(ch.caps)}`);
  await ch.send("dm:+15550001", {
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
  // ⑦ 无编辑面(signal-cli):同 sessionKey 后续快照=新消息承载整份文档(仍出站,不就地替换)
  const before = outTexts().length;
  await ch.send("dm:+15550001", { version: 1, format: "report", docId: "d1", sessionKey: key, final: true, blocks: [{ type: "Text", id: "body", text: "改主意了" }] }, { sessionKey: key });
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
  await ch.send("dm:+15550002", {
    version: 1,
    format: "brief",
    docId: "d2",
    sessionKey: "signal:dm:+15550002",
    final: true,
    blocks: [{ type: "Text", id: "body", text: "执行出错(StreamProviderError): boom" }],
    error: { kind: "StreamProviderError", message: "boom" },
  });
  const errDoc = outTexts().at(-1) ?? "";
  ok(errDoc.includes("执行出错") && errDoc.includes("错误(StreamProviderError): boom"), "⑨错误态显式渲染(kind: message,不空不静默)");
}
// ⑩ #25 footer:doc.context / opts.context → 正文末行一行小字;无原料不渲染
{
  const footerChild = makeFakeChild();
  const footerApi = makeApi({ secrets: [], env: { COSPI_TOKEN: "daemon-tok" } });
  setup(footerApi.api, { command: "signal-cli", account: "+8613800138000", daemon_url: "http://127.0.0.1:3999", spawn: () => footerChild, fetch: fakeFetch });
  const ch = footerApi.calls.channels[0];
  const outTexts = () => footerChild.writes.map((w) => JSON.parse(w)).filter((m) => m.method === "send").map((m) => m.params?.message ?? "");
  const ctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  await ch.send(
    "dm:+15550001",
    { version: 1, format: "brief", docId: "f1", sessionKey: "signal:dm:+15550001", final: true, blocks: [{ type: "Text", id: "body", text: "带上下文的回复" }], context: ctx },
    { sessionKey: "signal:dm:+15550001" },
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
    "dm:+15550001",
    { version: 1, format: "brief", docId: "f2", sessionKey: "signal:dm:+15550001", final: true, blocks: [{ type: "Text", id: "body", text: "无 context 文档" }] },
    { sessionKey: "signal:dm:+15550001" },
  );
  const noCtx = outTexts().at(-1) ?? "";
  await ch.send("dm:+15550001", "纯文本无 footer");
  const plain = outTexts().at(-1) ?? "";
  ok(!noCtx.includes("— 模型 ") && plain === "纯文本无 footer", "⑩无 context 的 doc/纯文本 → 不出 footer 段");
  await ch.send("dm:+15550001", "纯文本带 context", { context: ctx });
  const plainCtx = outTexts().at(-1) ?? "";
  ok(
    plainCtx === "纯文本带 context\n\n— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020" && outTexts().length === 4,
    "⑩纯文本 + opts.context → 同一行 footer(仍一条消息)",
  );
}

finish();
