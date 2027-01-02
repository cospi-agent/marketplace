#!/usr/bin/env node
// tools/output-consume-test.mjs — 市场侧输出契约消费面验收(#127/#128/#130)。
//   ① 仓内契约段(始终运行,零依赖/零网络):加载真插件(line=无 stream 方法 / feishu=stream 实现在位),
//      断言 api.channel def v2 声明面(manifest_version=2、单形态 send、仅 v2 声明面键=无旧卡片中间形、caps 逐键、
//      capabilities、caps.stream 与 stream 方法在位一致)、send(OutputDoc|string) 渲染、feishu stream 整份快照 upsert。
//   ② 主仓消费段(检出同级 ../cospi 或 COSPI_REPO 时运行):用主仓真 ChannelManager 驱动真插件适配器,跑四段降级
//      并断言 output.degraded 真的 emit 出且 reason 取到值:
//      a) stream:undefined(无 stream 方法)→ 核心折叠后整份 send,reason=channel-no-stream
//      b) caps.stream:false(stream 实现在位但能力位关)→ 折叠后整份 send,reason=channel-no-stream
//      c) stream() 中途失败(error 帧)→ stream 收 error 快照(显式错误正文),reason=stream-error,degradeTo=stream
//      d) stream 缺 error 收口(适配器无 stream 方法)→ send 兜底错误文档,reason=stream-error,degradeTo=send
// 用法: node tools/output-consume-test.mjs
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeApi, mockFetch, res, ok, finish } from "../test/harness.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const doc = (text, over = {}) => ({
  version: 1,
  format: "report",
  docId: "doc-1",
  final: true,
  blocks: [{ type: "Text", id: "body", text }],
  ...over,
});

// —— 真插件装载(line 无 stream 方法;feishu stream 实现在位)——
async function loadLine() {
  const { default: setup } = await import(pathToFileURL(join(root, "plugins/line.ts")).href);
  const { fetch: cf, calls: ccalls } = mockFetch(() => res(200, { ok: true }));
  const { api, calls } = makeApi({
    secrets: [],
    env: { LINE_CHANNEL_SECRET: "line-channel-secret", LINE_CHANNEL_ACCESS_TOKEN: "line-access-token", COSPI_TOKEN: undefined },
  });
  setup(api, { fetch: cf });
  const ch = calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url.includes("/v2/bot/message/")).map((c) => JSON.parse(c.body).messages[0].text);
  return { ch, texts, stop: calls.stops };
}

async function loadFeishu() {
  const { default: setup } = await import(pathToFileURL(join(root, "plugins/feishu/index.ts")).href);
  const { fetch: cf, calls: ccalls } = mockFetch((call) => {
    if (call.url.endsWith("/callback/ws/endpoint")) {
      return res(200, { code: 0, msg: "ok", data: { URL: "wss://fake-gw.example/ws?device_id=d1&service_id=42", ClientConfig: { PingInterval: 120, ReconnectInterval: 120, ReconnectNonce: 0 } } });
    }
    if (call.url.endsWith("/tenant_access_token/internal")) return res(200, { code: 0, tenant_access_token: "tt-1", expire: 7200 });
    return res(200, { code: 0, msg: "ok", data: {} });
  });
  const ws_factory = () => ({ readyState: 1, send() {}, close() {}, onmessage: null, onclose: null, onerror: null });
  const { api, calls } = makeApi({ secrets: [], env: { FEISHU_APP_ID: "aid", FEISHU_APP_SECRET: "asec", BRIDGE_AUTH: undefined } });
  setup(api, { fetch: cf, ws_factory });
  await new Promise((r) => setTimeout(r, 0));
  const ch = calls.channels[0];
  const texts = () => ccalls.filter((c) => c.url.includes("/open-apis/im/v1/messages")).map((c) => { const b = JSON.parse(c.body); if (b.msg_type === "interactive") { const card = JSON.parse(b.content); return card.body?.elements?.[0]?.content ?? ""; } return JSON.parse(b.content).text; });
  return { ch, texts, stop: calls.stops };
}

const line = await loadLine();
const feishu = await loadFeishu();
let stopped = false;
async function stopAll() {
  if (stopped) return;
  stopped = true;
  for (const fn of [...line.stop, ...feishu.stop]) await fn();
}

// ───────────────────────── ① 仓内契约段:声明面 + 单形态 send 渲染 + stream 整份快照 ─────────────────────────
{
  for (const [name, ch] of [["line", line.ch], ["feishu", feishu.ch]]) {
    ok(ch.manifest_version === 2, `①${name}: api.channel def 声明 manifest_version=2(装载闸读 def)`);
    ok(typeof ch.send === "function" && Object.keys(ch).every((k) => ["name", "manifest_version", "resolveSender", "resolveTarget", "capabilities", "send", "stream", "caps", "onWorkerReport"].includes(k)), `①${name}: 单形态 send 在位、仅 v2 声明面键`);
    ok(
      Array.isArray(ch.caps?.formats) &&
        ch.caps.formats.join(",") === "report,approval,brief" &&
        typeof ch.caps.stream === "boolean" &&
        typeof ch.caps.callbacks === "boolean",
      `①${name}: caps 逐键显式(${JSON.stringify(ch.caps)})`,
    );
    ok(Array.isArray(ch.capabilities) && ch.capabilities.includes("dm"), `①${name}: capabilities 含 dm`);
    ok(ch.caps.stream === (typeof ch.stream === "function"), `①${name}: caps.stream 与 stream 方法在位一致`);
  }
  ok(typeof line.ch.stream === "undefined" && line.ch.caps.stream === false, "①line: 无 stream 方法 + caps.stream=false(核心整份 send 降级)");
  ok(typeof feishu.ch.stream === "function" && feishu.ch.caps.stream === true, "①feishu: stream 实现在位 + caps.stream=true");

  // send(OutputDoc):块词表渲染(Text/ToolTrace) 与 send(string) 纯文本直通
  const beforeLine = line.texts().length;
  await line.ch.send("dm:U1", doc("line 文档", { sessionKey: "line:dm:U1", blocks: [{ type: "Text", id: "b", text: "line 文档" }, { type: "ToolTrace", id: "t", entries: [{ tool: "shell", ok: true, durationMs: 5 }] }] }));
  ok(line.texts().length === beforeLine + 1 && (line.texts().at(-1) ?? "").includes("line 文档") && (line.texts().at(-1) ?? "").includes("✓ shell (5ms)"), "①line.send(OutputDoc) 块词表渲染(Text + ToolTrace)");
  await line.ch.send("dm:U1", "纯文本直通");
  ok(line.texts().at(-1) === "纯文本直通", "①line.send(string) 纯文本直通");

  // feishu stream:整个快照逐个投递(同文跳过,不逐 delta)
  const snap = (text) => doc(text, { docId: "live-1", sessionKey: "feishu:oc-live", final: false });
  const beforeStream = feishu.texts().length;
  await feishu.ch.stream("oc-live", (async function* () {
    yield snap("第一版");
    yield snap("第一版");
    yield snap("第二版");
  })());
  const streamed = feishu.texts().slice(beforeStream);
  ok(streamed.length === 2 && streamed[0].includes("第一版") && streamed[1].includes("第二版"), `①feishu.stream 整份快照 upsert(同文跳过,得 ${streamed.length} 条)`);

  // footer(marketplace#25 / 主仓 #144/#145):doc.context 五事实进正文末行;无 context 不渲染;stream 中间快照不出 footer
  const fctx = { model: "deepseek/deepseek-c", alias: "router", ticketId: "tkt-42", tokensIn: 150, tokensOut: 30, costCny: 0.002 };
  const wantFooter = "— 模型 deepseek/deepseek-c (router) · 票 tkt-42 · 上下 150→30 · ¥0.0020";
  await line.ch.send("dm:U1", doc("带上下文", { sessionKey: "line:dm:U1", context: fctx }));
  ok((line.texts().at(-1) ?? "").includes("带上下文") && (line.texts().at(-1) ?? "").endsWith(wantFooter), `①line.send(doc.context)→ footer 落正文末行:${line.texts().at(-1)}`);
  await line.ch.send("dm:U1", doc("无上下文", { sessionKey: "line:dm:U1" }));
  ok(!(line.texts().at(-1) ?? "").includes("— 模型 "), "①line:无 context 不渲染 footer");
  const beforeF = feishu.texts().length;
  await feishu.ch.stream("oc-footer", (async function* () {
    yield snap("中间快照");
    yield doc("终稿", { docId: "live-f", sessionKey: "feishu:oc-footer", final: true, context: fctx });
  })());
  const fStreams = feishu.texts().slice(beforeF);
  ok(fStreams.length === 2 && !fStreams[0].includes("— 模型 ") && fStreams[1].endsWith(wantFooter), `①feishu.stream:中间快照无 footer,带 context 终稿快照末行出 footer:${JSON.stringify(fStreams)}`);
}

// ───────────────────────── ② 主仓消费段:真 ChannelManager 四段降级 + output.degraded ─────────────────────────
const cospiRoot = process.env.COSPI_REPO ? resolve(process.env.COSPI_REPO) : resolve(root, "..", "cospi");
const channelSrc = join(cospiRoot, "packages", "channel", "src", "index.ts");
if (!existsSync(channelSrc)) {
  console.log(`skip 主仓消费段:未检出 ${channelSrc}(CI 单仓检出只跑仓内契约段)`);
} else {
  const core = await import(pathToFileURL(join(cospiRoot, "packages", "core", "src", "index.ts")).href);
  const { ChannelManager } = await import(pathToFileURL(channelSrc).href);
  const box = mkdtempSync(join(tmpdir(), "mkt-output-consume-"));
  const db = core.openDb(join(box, "cospi.db"));
  const degraded = [];
  const channels = new ChannelManager({
    baseUrl: "http://127.0.0.1:1/v1",
    db,
    coalesceMs: 0,
    emit: (type, subject, data) => {
      if (type === "output.degraded") degraded.push({ subject, ...data });
    },
  });
  // 真插件适配器注册:line(无 stream)、feishu(stream 在位)、feishu-off(stream 在位但 caps.stream=false)
  channels.register(line.ch);
  channels.register(feishu.ch);
  channels.register({ ...feishu.ch, name: "feishu-off", caps: { ...feishu.ch.caps, stream: false } });
  const frames = (list) => (async function* () { for (const f of list) yield f; })();
  const okFrames = [
    { t: "start", seq: 0, doc: doc("v1", { sessionKey: "line:dm:U9" }) },
    { t: "update", seq: 1, doc: doc("v2", { sessionKey: "line:dm:U9" }) },
    { t: "final", seq: 2, doc: doc("终稿 v3", { sessionKey: "line:dm:U9" }) },
  ];
  const errFrames = [
    { t: "start", seq: 0, doc: doc("半程快照", { sessionKey: "x:dm:1" }) },
    { t: "error", seq: 1, error: { kind: "stream_timeout", message: "timeout waiting provider" } },
  ];
  try {
    // a) stream:undefined(适配器无 stream 方法)→ 核心折叠后整份 send
    degraded.length = 0;
    const beforeA = line.texts().length;
    await channels.deliverOutput("line", "dm:U9", frames(okFrames), { sessionKey: "line:dm:U9", subject: "ticket:a" });
    const dA = degraded.at(-1);
    ok(line.texts().length === beforeA + 1 && (line.texts().at(-1) ?? "").includes("终稿 v3"), "②a stream:undefined → 核心折叠后整份 send(终稿)");
    ok(dA?.reason === "channel-no-stream" && dA?.degradeTo === "send" && typeof dA?.at === "string", `②a output.degraded 真 emit{reason:channel-no-stream, degradeTo:send}:${JSON.stringify(dA)}`);

    // b) caps.stream:false(stream 实现在位但能力位关)→ 折叠后整份 send
    degraded.length = 0;
    const beforeB = feishu.texts().length;
    const okFramesOff = okFrames.map((f) => ({ ...f, doc: f.doc ? { ...f.doc, sessionKey: "feishu-off:oc-off" } : f.doc }));
    await channels.deliverOutput("feishu-off", "oc-off", frames(okFramesOff), { sessionKey: "feishu-off:oc-off", subject: "ticket:b" });
    const dB = degraded.at(-1);
    ok(feishu.texts().length === beforeB + 1 && (feishu.texts().at(-1) ?? "").includes("终稿 v3"), "②b caps.stream:false → 不走 stream,折叠后整份 send(终稿)");
    ok(dB?.reason === "channel-no-stream" && dB?.degradeTo === "send", `②b output.degraded 真 emit{reason:channel-no-stream, degradeTo:send}:${JSON.stringify(dB)}`);

    // c) stream() 中途失败(error 帧)→ stream 收 error 快照(显式错误正文,不空不静默)
    degraded.length = 0;
    const beforeC = feishu.texts().length;
    await channels.deliverOutput("feishu", "oc-stream", frames(errFrames), { sessionKey: "feishu:oc-stream", subject: "ticket:c" });
    const sentC = feishu.texts().slice(beforeC).join("\n");
    const dC = degraded.at(-1);
    ok(sentC.includes("执行出错(stream_timeout)") && sentC.includes("**错误**(stream_timeout):"), `②c stream() 中途失败 → 经 stream 收 error 快照(显式错误正文):${sentC.slice(0, 120)}`);
    ok(dC?.reason === "stream-error" && dC?.degradeTo === "stream", `②c output.degraded 真 emit{reason:stream-error, degradeTo:stream}:${JSON.stringify(dC)}`);

    // d) stream 缺 error 收口(适配器无 stream 方法)→ send 兜底错误文档
    degraded.length = 0;
    const beforeD = line.texts().length;
    await channels.deliverOutput("line", "dm:U8", frames(errFrames), { sessionKey: "line:dm:U8", subject: "ticket:d" });
    const sentD = line.texts().at(-1) ?? "";
    const dD = degraded.at(-1);
    ok(line.texts().length === beforeD + 1 && sentD.includes("执行出错(stream_timeout)") && sentD.includes("错误(stream_timeout):"), "②d stream 缺 error 收口(无 stream 方法)→ send 兜底错误文档");
    ok(dD?.reason === "stream-error" && dD?.degradeTo === "send", `②d output.degraded 真 emit{reason:stream-error, degradeTo:send}:${JSON.stringify(dD)}`);
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
}

await stopAll();
finish();
