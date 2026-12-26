// 会话显示抽象层 copilot.ts 自验(issue#29 讨论;`node test/copilot.mjs` 直接跑,零网络)。
//  断言的是形状事实:2 段会话键 / deliver:与session:整段等值幂等 / turn_ref ≤40 可反查(>40=400 ⇒ 整份重同步)
//  / 429 退避只延不推 / callId 复用 / subagentRunId 只归属(⊥审批) / 0字符与error非静默 / stream:前缀⊥幂等键 / 反序列化无第二套折叠。
import { createApi, MockFetch, makeReqRes } from "./harness.mjs";
import setup, { sessionKeyOf, deliverKeyOf, turnRefOf, isTurnRef, parseTurnRef, retryAfterSeconds, callIdOf, hasStreamKind, streamToChannelMessage, envelopeIsSilent, AGUI_KEYS } from "../plugins/copilot.ts";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails += 1; };
const finish = () => { if (fails) { console.log(`copilot: ${fails} FAILS`); process.exit(1); } console.log("全部通过"); };

// 1 会话键 2 段形制(整段等值)
ok(sessionKeyOf("custom-1", "77") === "custom-1:77" && sessionKeyOf("web", "u7") === "web:u7", "1会话键 <channel>:<target> 2段");
// 2 幂等键整段 ⊥ 会话键
const dk = deliverKeyOf("custom-1:77", "正文A");
const tr = turnRefOf("custom-1:77", "正文A");
ok(dk.startsWith("deliver:") && dk === deliverKeyOf("custom-1:77", "正文A") && dk !== deliverKeyOf("custom-1:77", "正文B"), "2deliver:幂等整段等值(重放=同键)");
ok(tr.startsWith("session:") && tr.length <= 40 && isTurnRef(tr) && parseTurnRef(tr)?.convKey === "custom-1:77" && parseTurnRef(tr)?.digest === tr.slice(tr.length - 16), "3turn_ref ≤40 可反查(右切digest16)");
ok(!isTurnRef("session:custom-1:77:0123456789abcdef0") && parseTurnRef("session:custom-1:77:0123456789abcdef0") === undefined, "4整段>40 ⇒ desync(400 要求整份重同步,非逐delta)");
// 5 429 退避:只延不推
ok(retryAfterSeconds({ status: 429, headers: { "retry-after": "7" } }) === 7, "5a Retry-After 秒");
ok(retryAfterSeconds({ status: 429, headers: { after: "3" } }) === 3, "5b after 秒");
ok(retryAfterSeconds({ status: 429, headers: { "retry-after": "Fri, 31 Dec 9999 23:59:59 GMT" } }) === undefined, "5c HTTP-date ⇒ 无退避(非静默)");
ok(retryAfterSeconds({ status: 429, headers: {} }) === undefined && retryAfterSeconds({ status: 200, headers: { "retry-after": "7" } }) === undefined, "5d 缺/200 ⇒ undefined");
// 6 callId 复用 + subagentRunId ⊥ 审批
ok(callIdOf("aref_5ba52c78900a4e239a458724b0420f23", "call_1") === "c.aref_5ba52c78900a4e239a458724b0420f23:call_1", "6 callId = c.<actionRef>:<callId>(复用,整段)");
// 7 stream: 前缀 ⊥ 幂等键
ok(hasStreamKind("运行过程如下: stream:delta x") && !hasStreamKind("普通运行过程: delta upsert"), "7 stream: 前缀识别(⊥ session:/deliver: 幂等键)");
// 8 反序列化:会话 envelope ⇒ 内部 ContentPart[](薄翻译,非折叠)
const envs = [{ type: "TextMessageContent", text: "第一句" }, { type: "ToolCallStart", toolCallId: "call_1", toolName: "web-search", args: { query: "x" } }];
const c1 = streamToChannelMessage(envs);
ok(c1 && c1.content.length === 2 && c1.content[0].type === "Text" && c1.content[0].text === "第一句" && c1.content[1].type === "ToolCall" && c1.content[1].id === "call_1" && c1.content[1].status === "running" && !c1.error && !c1.subagentRunId, "8a 数组反序列化(文本+工具运行中;无伪造归属)");
ok(streamToChannelMessage({ type: "TextMessageContent", text: "x" }) === null && streamToChannelMessage([]) === null && streamToChannelMessage([{ x: 1 }]) === null, "8b 非事件数组 ⇒ null(主形分支,400 由插件层=主仓语义)");
const errEnv = streamToChannelMessage([{ type: "error", message: "网关 429" }]);
ok(errEnv && errEnv.error && errEnv.error.kind && errEnv.error.message === "网关 429", "8c error ⇒ 显式 {kind,message}(非静默,⊥ domain_events 降级3因)");
ok(envelopeIsSilent({ text: "" }) && envelopeIsSilent("   ") && !envelopeIsSilent({ text: "有正文" }), "8d 0 字符判定(空正文非静默 ⇒ 0 字符降级)");
ok(AGUI_KEYS.join(",") === "sessionKey,docId,turnRef,callId,subagentRunId", "8e 键名 5 件登记");
// 9 copilot 适配器 = 基类挂载面(插件形状:channel 声明+http 路由可缺省=纯抽象库时仍合法)
const api = createApi({ env: {} });
setup(api, { name: "copilot" });
ok(api.logs.length === 1 && api.logs[0].includes("copilot: 抽象层装载"), "9 最小装载 ⇒ 显式告警(不静默);继承面=webapp/console/custom-bridge import 本模块");
finish();
