// plugins/webapp.ts 测试(零网络,确定性):控制页即渠道——入站走 api.channel ingest(→ Router 对话,工单渠道 `web:<session>`),
// 出站 send/stream 落回该 session 的 SSE 流(doc.replace 整份替换帧),api.http 只有两条自有路由(GET events + POST inbound)。
// 覆盖:①注册面(恰两条自有路由 + `/v1/plugin/webapp/*` 挂载前缀 + 渠道契约 v2 声明面形状 + 会话即身份源)
//       ②SSE 帧协议(会话形状闸 400 / hello 帧带不带 live 文档 / 多路订阅 / 按 target 投递互不串台 / close 后摘除订阅)
//       ③出站单形态 send(纯文本=message 帧,OutputDoc=doc.replace 整份替换帧)与实时面 stream(一快照一帧整份文档)
//       ④worker 报告并入会话 live 文档(无归属不派发 + 同帧不重发 + docs→text 降级 + 错误态显式)
//       ⑤入站 POST /inbound(400/202、text 裁剪、ref 形状收口、principalOf 票面身份优先于 config.user)
//       ⑥onStop(在途 SSE 全部 end + 清 subs/live)
// 装载桥接与 tools/output-consume-test.mjs 同口径(cospi#175 决定 1:不拆 import 面):插件源运行时导入
// `@cospi/plugin`(BUILTIN_OUTPUT_FORMATS/principalOf 是真值导入,类型擦除不掉),测试侧用 resolve 钩子把
// "@cospi/plugin"/"@cospi/core" 指到主仓真源(COSPI_REPO 或同级 ../cospi 检出);检不出=显式失败,不内联假件、不伪绿。
import { existsSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cospiRoot = process.env.COSPI_REPO ? resolve(process.env.COSPI_REPO) : resolve(root, "..", "cospi");
const pluginSrc = join(cospiRoot, "packages", "plugin", "src", "index.ts");
const coreSrc = join(cospiRoot, "packages", "core", "src", "index.ts");
if (existsSync(pluginSrc) && existsSync(coreSrc)) {
  const hookSrc = `export function resolve(specifier, context, next) {
  if (specifier === "@cospi/plugin") return { url: ${JSON.stringify(pathToFileURL(pluginSrc).href)}, shortCircuit: true };
  if (specifier === "@cospi/core") return { url: ${JSON.stringify(pathToFileURL(coreSrc).href)}, shortCircuit: true };
  return next(specifier, context);
}`;
  register(`data:text/javascript,${encodeURIComponent(hookSrc)}`, import.meta.url);
} else {
  console.error(`FAIL 无法解析 "@cospi/plugin"(插件源是运行时真值导入):未检出主仓源(${pluginSrc})。`);
  console.error("     用 COSPI_REPO=<主仓检出目录> 前缀重跑(缺省找同级 ../cospi);不内联渲染器,保持单一真源。");
  process.exit(1);
}

const { makeApi, makeReqRes, ok, finish } = await import("./harness.mjs");
const { default: setup, provides } = await import("../plugins/webapp.ts");
const { BUILTIN_OUTPUT_FORMATS } = await import("@cospi/plugin"); // 与插件源同一实现(同一模块实例,非复刻)
const { setPrincipal } = await import("@cospi/core"); // 已验证凭证身份的挂载/读取面(与主仓鉴权闸同一张 WeakMap)

/** 把 SSE 响应体拆成帧:`data: {...}\n\n`(`: ka\n\n` 是心跳注释,不是帧)。 */
function frames(sent) {
  return sent.body
    .split("\n\n")
    .filter((f) => f.startsWith("data: "))
    .map((f) => JSON.parse(f.slice("data: ".length)));
}

/** 订阅某会话的 SSE 流(跑 GET events handler):返回 makeReqRes 的 {req,res,url,sent}。 */
async function subscribe(calls, session) {
  const sub = makeReqRes({ method: "GET", url: `/events?session=${encodeURIComponent(session)}` });
  const handler = calls.http.find((h) => h.path === "events").handler;
  await handler(sub.req, sub.res, sub.url);
  return sub;
}

const doc = (over = {}) => ({
  version: 1,
  format: "brief",
  docId: "d-1",
  final: true,
  blocks: [{ type: "Text", id: "body", text: "原始回复" }],
  ...over,
});

// ——— ① 注册面:两条自有路由 + 渠道契约 v2 声明面 ———
{
  const { api, calls } = makeApi();
  setup(api, {});
  const routes = calls.http.map((h) => `${h.method} ${h.path}`);
  ok(JSON.stringify(routes) === '["GET events","POST inbound"]', `①api.http 恰两条自有路由(协议细节不出插件):${JSON.stringify(routes)}`);
  const log = calls.logs.at(-1) ?? "";
  ok(
    calls.http.length === 2 && calls.http.every((h) => log.includes(`/v1/plugin/webapp/${h.path}`)),
    `①log 面两条全路由都在 /v1/plugin/webapp/ 前缀下(与 api.http 注册的 path 逐一对齐):${log}`
  );
  ok(JSON.stringify(provides()) === '{"kind":"channel","adapter":"web"}', "①provides()={kind:channel, adapter:web}(渠道面 provider,不是 http 门面)");

  const def = calls.channels[0];
  ok(calls.channels.length === 1 && def.name === "web" && def.manifest_version === 2, `①只注册一个渠道 def{name:web, manifest_version:2}:${def.name}/${def.manifest_version}`);
  ok(typeof def.send === "function" && !("sendCard" in def), "①单形态 send 挂载(def 内无 sendCard 中间形)");
  ok(def.caps?.stream === true && typeof def.stream === "function", `①caps.stream 与 stream 实现在位一致(声明 ${def.caps?.stream},实现在位 ${typeof def.stream === "function"})`);
  ok(JSON.stringify(def.capabilities) === '["dm","group","media"]', `①capabilities 显式声明(缺项=该形态回退整份 send):${JSON.stringify(def.capabilities)}`);
  const hostFormats = BUILTIN_OUTPUT_FORMATS.map((f) => f.id);
  ok(
    hostFormats.length > 0 && JSON.stringify(def.caps?.formats) === JSON.stringify(hostFormats),
    `①caps.formats 整包派生自宿主 BUILTIN_OUTPUT_FORMATS(不是手写子集;宿主加长版式时不脱管):${JSON.stringify(def.caps?.formats)}`
  );
  ok(def.caps?.callbacks === true, `①caps.callbacks:true(可交互动作回执面开着):${def.caps?.callbacks}`);
  ok(JSON.stringify(def.resolveSender({ target: "s-1", user: "u", text: "x" })) === '{"provider":"webapp","external_id":"s-1"}', "①resolveSender:会话即身份源 → provider=webapp + external_id=session(§33.4)");
  ok(JSON.stringify(def.resolveTarget("s-1")) === '{"kind":"dm","id":"s-1"}', `①resolveTarget 恒 dm 且 id=会话(会话之间互不串台):${JSON.stringify(def.resolveTarget("s-1"))}`);
}

// ——— ② SSE 帧协议:会话形状闸 400 / hello 帧 / 断线重连补齐 / 按 target 投递 / close 后摘除 ———
{
  const { api, calls } = makeApi();
  setup(api, {});
  const events = calls.http.find((h) => h.path === "events").handler;
  const def = calls.channels[0];

  const noSession = makeReqRes({ method: "GET", url: "/events" });
  ok((await events(noSession.req, noSession.res, noSession.url)) === true && noSession.sent.status === 400, `②缺 session 参→400(没有会话=没有归属,不建订阅):${noSession.sent.body}`);
  const badSession = makeReqRes({ method: "GET", url: "/events?session=../../etc/passwd" });
  await events(badSession.req, badSession.res, badSession.url);
  ok(badSession.sent.status === 400 && !badSession.sent.body.includes("passwd"), `②非法会话名(不过 SESSION_RE)→400 且不回显入参:${badSession.sent.body}`);

  const s1 = await subscribe(calls, "s-1");
  ok(
    s1.sent.status === 200 && s1.sent.headers["content-type"] === "text/event-stream" && s1.sent.headers["cache-control"] === "no-cache" && s1.sent.headers.connection === "keep-alive",
    `②合法会话→200 + text/event-stream + no-cache + keep-alive(真流式,不缓冲整份):${JSON.stringify(s1.sent.headers)}`
  );
  ok(frames(s1.sent).length === 1 && frames(s1.sent)[0].kind === "hello" && frames(s1.sent)[0].target === "s-1" && frames(s1.sent)[0].doc === undefined, `②新会话首帧=hello{target},且无 live 文档时不带 doc(空会话不塞空文档):${JSON.stringify(frames(s1.sent))}`);

  // 断线重连:投递时无人订阅也要记进 live 表,重连的 hello 要整份补齐
  await def.send("s-2", doc({ sessionKey: "web:s-2" }));
  const back = await subscribe(calls, "s-2");
  ok(frames(back.sent).length === 1 && frames(back.sent)[0].doc?.docId === "d-1", `②重订阅的 hello 带该会话当前 live 文档(断线重连补整份,不丢最后一屏):${JSON.stringify(frames(back.sent))}`);

  // 多路订阅同一会话都收帧;不同会话互不串台
  const s1b = await subscribe(calls, "s-1");
  const s2 = await subscribe(calls, "s-2");
  const before = { s1: frames(s1.sent).length, s1b: frames(s1b.sent).length, s2: frames(s2.sent).length };
  await def.send("s-2", "只发给 s-2 的一刀");
  ok(
    frames(s2.sent).at(-1)?.text === "只发给 s-2 的一刀" && frames(s1.sent).length === before.s1 && frames(s1b.sent).length === before.s1b && frames(s2.sent).length === before.s2 + 1,
    `②帧只落在被投递会话的订阅上(s-2 两路各 +1 帧,s-1 两路都 0 新增):s-2 +${frames(s2.sent).length - before.s2},s-1 +${frames(s1.sent).length - before.s1}/${frames(s1b.sent).length - before.s1b}`
  );
  s2.req._onClose(); // 面板关页 → req "close":摘除订阅并清心跳定时器
  const closed = frames(s2.sent).length;
  await def.send("s-2", "关流之后");
  ok(frames(s2.sent).length === closed, "②req close 后从订阅表摘除(断线客户端不再收帧,也不拖 20s 心跳定时器)");
}

// ——— ③ 出站:send(纯文本|OutputDoc) 单形态 + stream 整份快照 ———
{
  const { api, calls } = makeApi();
  setup(api, {});
  const def = calls.channels[0];
  const s1 = await subscribe(calls, "s-1");
  const s3 = await subscribe(calls, "s-3");

  await def.send("s-1", "纯文本回复");
  ok(frames(s1.sent).at(-1)?.kind === "message" && frames(s1.sent).at(-1).text === "纯文本回复", `③send(纯文本)→{kind:message, text} 原文透传(不套 doc.replace,不经渲染器):${JSON.stringify(frames(s1.sent).at(-1))}`);
  const n1 = frames(s1.sent).length;
  const n3 = frames(s3.sent).length;
  await def.send("s-9", "无人订阅的会话");
  ok(frames(s1.sent).length === n1 && frames(s3.sent).length === n3, "③无人订阅的 target:不抛,也不误写别的会话(subs 按 target 取,缺键=静默丢弃)");

  await def.send("s-3", doc({ sessionKey: "worker:t1:a1" }));
  const f = frames(s3.sent).at(-1);
  ok(f?.kind === "doc.replace" && f.sessionKey === "worker:t1:a1" && f.doc?.blocks?.[0]?.text === "原始回复", `③send(OutputDoc)→doc.replace 整份替换帧,doc.sessionKey 原样带出(主仓带归属时不被改写成 web:<target>):${JSON.stringify(f)}`);

  const s4 = await subscribe(calls, "s-4");
  async function* snapshots() {
    yield doc({ docId: "d-a", blocks: [{ type: "Text", id: "body", text: "快照一" }] });
    yield doc({ docId: "d-b", blocks: [{ type: "Text", id: "body", text: "快照二" }] });
  }
  await def.stream("s-4", snapshots());
  const out = frames(s4.sent);
  ok(out.length === 3 && out.slice(1).every((x) => x.kind === "doc.replace"), `③stream 实时面:两份整份快照=两帧(加订阅期 1 帧 hello),一快照一帧、整份替换不增量:共 ${out.length} 帧`);
  ok(out.at(-1).doc.docId === "d-b" && out.at(-1).sessionKey === "web:s-4", `③末帧是最新那份完整文档且 sessionKey 缺省=web:<target>(会话即归属):${JSON.stringify(out.at(-1))}`);
}

// ——— ④ worker 报告(issue#86 #2):并入该会话 live 文档 / 无归属不派发 / 同帧幂等 ———
{
  const { api, calls } = makeApi();
  setup(api, {});
  const def = calls.channels[0];
  const s1 = await subscribe(calls, "s-1");
  def.onWorkerReport({ ticketId: "t1", sessionKey: "im:oc-1", ok: true, body: "别的渠道的会话" });
  ok(frames(s1.sent).length === 1, `④sessionKey 不以 'web:' 开头 → 不派发(别家会话的报告不灌进本会话,退回独立投递):${JSON.stringify(frames(s1.sent).map((f) => f.kind))}`);

  def.onWorkerReport({ ticketId: "t1", assignmentId: "a1", sessionKey: "web:s-1", ok: true, body: "worker 报告一段" });
  const rep = frames(s1.sent).at(-1);
  ok(
    rep?.kind === "doc.replace" && rep.sessionKey === "web:s-1" && rep.doc.docId === "worker:t1:a1" && rep.doc.final === true && rep.doc.blocks[0].text === "worker 报告一段",
    `④报告自带正文 → 新建该会话的 live 文档(docId=worker:<ticket>:<assignment>,final:true):${JSON.stringify(rep?.doc?.docId)}`
  );
  const before = frames(s1.sent).length;
  def.onWorkerReport({ ticketId: "t1", assignmentId: "a1", sessionKey: "web:s-1", ok: true, body: "worker 报告一段" });
  ok(frames(s1.sent).length === before, "④同一报告重放 → 同帧不重发(幂等,重放不糊屏)");

  // 已有 live 文档:报告并入同一份文档(沿用 docId),缺正文时降级取该文档首个 Text 块
  const s2 = await subscribe(calls, "s-2");
  await def.send("s-2", doc({ sessionKey: "web:s-2" }));
  def.onWorkerReport({ ticketId: "t2", assignmentId: "a2", sessionKey: "web:s-2", ok: true, body: "" });
  const merged = frames(s2.sent).at(-1);
  ok(
    merged?.doc?.docId === "d-1" && merged.doc.blocks?.[0]?.text === "原始回复",
    `④缺正文的报告降级取 live 文档首个 Text 块(不派发空文档,也不新起一份文档):${JSON.stringify(merged?.doc)}`
  );

  const s3 = await subscribe(calls, "s-3");
  def.onWorkerReport({ ticketId: "t3", sessionKey: "web:s-3", ok: false, error: { kind: "stream_timeout", message: "timeout waiting provider" } });
  const err = frames(s3.sent).at(-1);
  ok(
    err?.doc?.blocks?.[0]?.text === "执行出错(stream_timeout): timeout waiting provider" && err.doc.error?.kind === "stream_timeout",
    `④失败报告显式成文:正文含 kind+message 且 doc.error 原样带出(不空文档、不静默):${JSON.stringify(err?.doc?.blocks?.[0]?.text)}`
  );
  const s4 = await subscribe(calls, "s-4");
  def.onWorkerReport({ ticketId: "t4", sessionKey: "web:s-4", ok: false, body: "没带 error 对象" });
  const err2 = frames(s4.sent).at(-1);
  ok(err2?.doc?.blocks?.[0]?.text === "执行出错(turn_error): 没带 error 对象" && err2.doc.error === undefined, `④缺 error 对象退到 turn_error + 正文(仍成文可渲染,不吞错):${JSON.stringify(err2?.doc)}`);
}

// ——— ⑤ 入站 POST /inbound:400/202、text 裁剪、ref 收口、归属优先级 ———
{
  const { api, calls } = makeApi();
  setup(api, {});
  const inbound = calls.http.find((h) => h.path === "inbound").handler;
  const post = async (body, principal) => {
    const rr = makeReqRes({ method: "POST", url: "/inbound", body });
    if (principal) setPrincipal(rr.req, principal);
    await inbound(rr.req, rr.res, rr.url);
    return rr;
  };

  ok((await post("{not-json")).sent.status === 400, "⑤非 JSON 体→400 {error:json body required}(不把坏体当对话文本喂进 Router)");
  ok((await post({ session: "s-1", text: "   " })).sent.status === 400, "⑤text 裁剪后为空→400");
  ok((await post({ text: "hi" })).sent.status === 400, "⑤缺 session→400");
  ok((await post({ session: "s/1", text: "hi" })).sent.status === 400, "⑤会话名不过 SESSION_RE→400");
  ok(calls.ingest.length === 0, `⑤400 分支一条都不 ingest(会话/正文不合法就没有归属):${calls.ingest.length} 条`);

  const ok1 = await post({ session: "s-1", text: "  带首尾空格的正文  " });
  ok(ok1.sent.status === 202 && JSON.parse(ok1.sent.body).accepted === true, `⑤合法入站→202 {accepted:true}(不等 Router 回执):${ok1.sent.body}`);
  const msg = calls.ingest.at(-1);
  ok(
    msg.name === "web" && msg.target === "s-1" && msg.user === "webuser" && msg.text === "带首尾空格的正文" && !("ref" in msg),
    `⑤ingest{target:session, user:配置归属, text:裁剪后原文}(缺 ref 就不带该键):${JSON.stringify(msg)}`
  );

  const withRef = await post({ session: "s-4", text: "同意", ref: "act-42" });
  ok(calls.ingest.at(-1).ref === "act-42" && withRef.sent.status === 202, "⑤合法 ref 随 ingest 透传(回执链:按钮被点 → 核心引用反查,不在插件面当文本消费)");
  await post({ session: "s-5", text: "x", ref: "r".repeat(65) });
  ok(!("ref" in calls.ingest.at(-1)), "⑤ref 超 64 字符 → 丢弃(形状收口在插件面,不当普通文本透给模型)");
  await post({ session: "s-6", text: "y", ref: "" });
  ok(!("ref" in calls.ingest.at(-1)), "⑤ref 空串 → 丢弃(空引用不进对话口)");
}

// ——— ⑤b 归属优先级:principalOf 票面身份 > config.user(M9 归因与鉴权同源)———
{
  const { api, calls } = makeApi();
  setup(api, { user: "ops" });
  const inbound = calls.http.find((h) => h.path === "inbound").handler;
  const plain = makeReqRes({ method: "POST", url: "/inbound", body: { session: "s-2", text: "配置归属" } });
  await inbound(plain.req, plain.res, plain.url);
  ok(calls.ingest.at(-1)?.user === "ops", `⑤b 未挂凭证的入站退到 config.user(配置声明值):${JSON.stringify(calls.ingest.at(-1)?.user)}`);
  const ticket = makeReqRes({ method: "POST", url: "/inbound", body: { session: "s-3", text: "票面归属" } });
  setPrincipal(ticket.req, { user: "boss", scope: "chat", assignment: "a-7" }); // 主仓鉴权闸挂上去的已验证身份
  await inbound(ticket.req, ticket.res, ticket.url);
  ok(calls.ingest.at(-1)?.user === "boss", `⑤b 已登录浏览器按票面身份归因,盖过 config.user(自报 header 换不了账):${JSON.stringify(calls.ingest.at(-1)?.user)}`);
  ok(calls.ingest.at(-1)?.target === "s-3", `⑤b 归属只换 user,target 仍是会话(投递面不因此改道):${JSON.stringify(calls.ingest.at(-1)?.target)}`);
}

// ——— ⑥ onStop:在途 SSE 全部 end + 清 subs/live ———
{
  const { api, calls } = makeApi();
  setup(api, {});
  const def = calls.channels[0];
  await def.send("s-1", doc({ sessionKey: "web:s-1" })); // 先给 s-1 存一份 live 文档
  const s1 = await subscribe(calls, "s-1");
  const s2 = await subscribe(calls, "s-2");
  ok(
    frames(s1.sent)[0].doc?.docId === "d-1" && frames(s2.sent)[0].doc === undefined,
    `⑥停机前:每个订阅只拿到自己会话的 live 文档(s-2 不从 s-1 的文档抄东西):s-1 ${JSON.stringify(frames(s1.sent)[0]?.doc?.docId)} / s-2 ${JSON.stringify(frames(s2.sent)[0]?.doc ?? null)}`
  );
  for (const fn of calls.stops) fn();
  ok(
    s1.sent.ended && s2.sent.ended && frames(s1.sent).length === 1 && frames(s2.sent).length === 1,
    `⑥onStop 把在途 SSE 全部 end 且 end 时不补写内容(订阅端立刻收流尾,没有半截 JSON 帧)`
  );

  // 对照面:同一会话在 onStop 前后各投一次——停机前那两条订阅(在途 + 新订阅)都收得到,停机后都收不到
  const { api: api2, calls: calls2 } = makeApi();
  setup(api2, {});
  const def2 = calls2.channels[0];
  await def2.send("s-1", doc({ sessionKey: "web:s-1" }));
  const before = await subscribe(calls2, "s-1");
  ok(frames(before.sent).at(-1)?.doc?.docId === "d-1", "⑥对照:未停机时重订阅会带该会话的 live 文档(证明下面的 clear 是真清表)");
  for (const fn of calls2.stops) fn();
  const n = frames(before.sent).length;
  await def2.send("s-1", "停机后");
  ok(frames(before.sent).length === n, `⑥onStop 清订阅表:停机后的投递不再写任何流(在途那条已 end,也不往它身上补写):${frames(before.sent).length - n} 帧`);
  const after = await subscribe(calls2, "s-1");
  ok(frames(after.sent).length === 1 && frames(after.sent)[0].doc === undefined, `⑥onStop 清 live 表:停机后新订阅既拿不到旧 live 文档,之后的投递也不再回流:${JSON.stringify(frames(after.sent))}`);
}

finish();
