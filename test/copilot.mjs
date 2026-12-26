// 会话显示抽象层 copilot.ts 自验(#29/#232 讨论;`node test/copilot.mjs` 直接跑,零网络)。
// 形状事实(引用前先反查;清单不在测试抄):会话键 2 段 <channel>:<target> / `session:`与`deliver:` 幂等前缀 ⊥ 会话键(整段等值不剥前缀) /
// turn_ref=`session:<会话键>:<digest16>` 整段 ≤40 可反查(>40 ⇒ 400 要求整份重同步,非逐 delta)/ 429 只看整条文本,只延不推 /
// callId=`c.<actionRef>:<callId>` 复用(≠ 自造 toolCallId)/ subagentRunId 只作归属(⊥ 自动审批)/ 0 字符与 error 非静默(⊥ action.error 400)。
import { makeApi, mockFetch, res, makeReqRes, ok, finish } from "./harness.mjs";
import setup, { sessionKeyOf, deliverKeyOf, turnRefOf, isTurnRef, parseTurnRef, retryAfterSeconds, callIdOf, hasStreamKind, streamToChannelMessage, envelopeIsSilent, AGUI_KEYS } from "../plugins/copilot.ts";

let fails = 0;
const okc = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails += 1; };

// 1 会话键 2 段形制(整段等值,⊥ 会话单位 deliver: 前缀)
okc(sessionKeyOf("custom-1", "77") === "custom-1:77" && sessionKeyOf("web", "u7") === "web:u7", "1 会话键 <channel>:<target> 2 段");
const dk = deliverKeyOf("custom-1:77", "正文A");
const tr = turnRefOf("custom-1:77", "正文A");
okc(dk.startsWith("deliver:") && dk === deliverKeyOf("custom-1:77", "正文A") && dk !== deliverKeyOf("custom-1:77", "正文B"), "2 deliver: 幂等整段等值(重放=同键;会话单位)");
okc(tr.startsWith("session:") && tr.length <= 40 && isTurnRef(tr) && parseTurnRef(tr)?.convKey === "custom-1:77" && parseTurnRef(tr)?.digest === tr.slice(tr.length - 16), "3 turn_ref ≤40 可反查(右切 digest16;非剥前缀)");
okc(!isTurnRef("session:custom-1:77:0123456789abcdef0") && parseTurnRef("session:custom-1:77:0123456789abcdef0") === undefined, "4 整段>40 ⇒ desync(400 ⇒ 整份重同步,非逐 delta 拼接)");
// 5 429 退避:只看整条文本 + 只延不推(缺/非数/≤0 ⇒ 无退避)
okc(retryAfterSeconds({ status: 429, headers: { "retry-after": "7" } }) === 7 && retryAfterSeconds({ status: 429, headers: { after: "3" } }) === 3, "5a Retry-After/after 秒");
okc(retryAfterSeconds({ status: 429, headers: { "retry-after": "Fri, 31 Dec 9999 23:59:59 GMT" } }) === undefined, "5b HTTP-date ⇒ undefined(非静默默认 30s 例外在 core)");
okc(retryAfterSeconds({ status: 429, headers: {} }) === undefined && retryAfterSeconds({ status: 200, headers: { "retry-after": "7" } }) === undefined, "5c 缺/200 ⇒ undefined(只延不推)");
// 6 callId 复用(主形 c.<actionRef>:<callId> 整段等值反查 ⊥ 会话键剥前缀)
okc(callIdOf("aref_5ba52c78900a4e239a458724b0420f23", "call_1") === "c.aref_5ba52c78900a4e239a458724b0420f23:call_1", "6 callId = c.<actionRef>:<callId> 复用");
// 7 stream:/session:/deliver: 前缀 ⊥(白名单只认 stream: 4 kind,主仓折叠链形状)
okc(hasStreamKind("运行过程如下: stream:delta x") && !hasStreamKind("普通运行过程: delta upsert"), "7 stream: 前缀识别(⊥ session:/deliver: 幂等键)");
// 8 反序列化:会话 envelope ⇒ 内部 ContentPart[](薄翻译;真折叠=core,无第二套 ⇒ 不在此)
const envs = [{ type: "TextMessageContent", text: "第一句" }, { type: "ToolCallStart", toolCallId: "call_1", toolName: "web-search", args: { query: "x" } }];
const c1 = streamToChannelMessage(envs);
okc(c1 && c1.content.length === 2 && c1.content[0].type === "Text" && c1.content[0].text === "第一句" && c1.content[1].type === "ToolCall" && c1.content[1].id === "call_1" && c1.content[1].status === "running" && !c1.error && !c1.subagentRunId, "8a 数组反序列化(文本+工具运行中;归属未知不猜)");
okc(streamToChannelMessage({ type: "TextMessageContent", text: "x" }) === null && streamToChannelMessage([]) === null && streamToChannelMessage([{ x: 1 }]) === null, "8b 非事件数组 ⇒ null(主形分支由消费链处理)");
const errEnv = streamToChannelMessage([{ type: "error", message: "网关 429" }]);
okc(errEnv && errEnv.error && errEnv.error.kind && errEnv.error.message === "网关 429", "8c error ⇒ 显式 {kind,message}(非静默;⊥ domain_events 降级 3 因)");
okc(envelopeIsSilent({ text: "" }) && envelopeIsSilent("   ") && !envelopeIsSilent({ text: "有正文" }), "8d 0 字符判定(⊥ action.error 400)");
okc(AGUI_KEYS.join(",") === "sessionKey,docId,turnRef,callId,subagentRunId", "8e 键名 5 件 = 主仓 envelope.ts AGUI_KEYS 同一形状");
finish();
