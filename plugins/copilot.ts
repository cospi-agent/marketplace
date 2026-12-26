import { createHash } from "node:crypto";
import type { ContentPart, PluginApi } from "@cospi/plugin";

/**
 * copilot.ts —— 会话显示抽象层(market 内部共享模块;webapp/console/custom-bridge 三继承,
 * 一实现不逐 adapter 复制)。真折叠没有第二套(真折叠链=主仓 core + custom-bridge,本层只反序列化)。
 * 形态钉住(引用前先反查;清单不在文档抄):sessionKey=`<channel>:<target>` 两段整段等值(不剥前缀);
 * `deliver:`/`session:`=会话单位幂等前缀(1 deliver=1 conversation=1 new message,无 doc.replace/edit 面);
 * turn_ref=`session:<会话键>:<sha256[:16]>` 整段 ≤40(反查=右切 digest16,>40=desync ⇒ 400 ⇒ 客户端重发整份文档=重同步非逐 delta);
 * callId=`c.<actionRef>:<callId>` 复用(主名=provider 名+`:`+完整目标串);subagentRunId 只作归属/审计(⊥ 审批,不自动 accept);
 * 429 只看整条文本(Retry-After/retry_after/after 秒,只延不推;缺/坏/≤0=无退避);0 字符与 error 非静默(⊥ action.error 400)。
 * 无 `@copilotkit/channels`/`@copilotkit/*`/`@ag-ui/*` import,无主名 import(market 插件 import 边界=只 `@cospi/plugin` 类型/导出)。
 */

export const SESSION_REF_PREFIX = "session:";
export const DELIVER_PREFIX = "deliver:";
export const TURN_REF_WIDTH = 40;
export const DIGEST_WIDTH = 16;
export const AGUI_KEYS = ["sessionKey", "docId", "turnRef", "callId", "subagentRunId"] as const;

export function digest16(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, DIGEST_WIDTH);
}
/** 会话键 2 段形制(整段等值,非剥前缀)。 */
export function sessionKeyOf(name: string, target: string): string {
  return `${name}:${target}`;
}
/** 投递幂等键(整段;会话单位)。 */
export function deliverKeyOf(convKey: string, text: string): string {
  return `${DELIVER_PREFIX}${convKey}:${digest16(text)}`;
}
/** 回合幂等键(整段 ≤40 ⇒ 可反查)。 */
export function turnRefOf(convKey: string, text: string): string {
  return `${SESSION_REF_PREFIX}${convKey}:${digest16(text)}`;
}
export function isTurnRef(ref: string): boolean {
  return ref.length <= TURN_REF_WIDTH && ref.startsWith(SESSION_REF_PREFIX) && /^[0-9a-f]{16}$/.test(ref.slice(ref.lastIndexOf(":") + 1));
}
/** turn_ref 反查(右切,不是剥 channel 前缀);形制不合 ⇒ undefined(= 键无效 ⇒ 400 非静默)。 */
export function parseTurnRef(ref: string): { convKey: string; digest: string } | undefined {
  if (!isTurnRef(ref)) return undefined;
  const digest = ref.slice(ref.length - DIGEST_WIDTH);
  const convKey = ref.slice(SESSION_REF_PREFIX.length, ref.length - DIGEST_WIDTH - 1);
  return convKey.length > 0 ? { convKey, digest } : undefined;
}
/** 429 退避:只认数字秒(HTTP-date 亦拒=非静默);缺失/非数/≤0 ⇒ undefined(无退避,只延不推)。 */
export function retryAfterSeconds(res: { status: number; headers?: Record<string, string> }): number | undefined {
  if (res.status !== 429) return undefined;
  const raw = res.headers?.["retry-after"] ?? res.headers?.["after"];
  if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw) > 0 ? Number(raw) : undefined;
  return undefined;
}

/** 主键形制 `c.<actionRef>:<callId>`(整段等值 ≠ 主键剥前缀);turn_ref 同理整段等值。 */
export function callIdOf(actionRef: string, callId: string): string {
  return `c.${actionRef}:${callId}`;
}

/** 主仓形状引用面(⊥ 会话式):`stream:` 前缀 + 4 kind(delta/upsert/remove/final=主仓折叠链)。 */
export function hasStreamKind(text: string): boolean {
  return /(^|\s)(stream:|session:|deliver:)(delta|upsert|remove|final)?\b/.test(text);
}

/** 反序列化(薄翻译,不是第二套折叠):会话 envelope 数组 → 内部 ContentPart[];非数组 ⇒ null(主形分支)。 */
export function streamToChannelMessage(body: unknown): { content: ContentPart[]; error?: { kind: string; message: string }; subagentRunId?: string } | null {
  if (!Array.isArray(body) || body.length === 0 || !body.every((e) => e !== null && typeof e === "object" && typeof (e as Record<string, unknown>).type === "string")) return null;
  const content: ContentPart[] = [];
  let error: { kind: string; message: string } | undefined;
  let subagentRunId: string | undefined;
  for (const e of body) {
    const x = e as Record<string, unknown>;
    const text = ["text", "content", "message", "delta"].map((k) => x[k]).find((v) => typeof v === "string" && (v as string).length > 0) as string | undefined;
    if (typeof x.subagentRunId === "string") subagentRunId = x.subagentRunId;
    if (x.type === "ToolCallStart" || x.type === "tool-start") {
      content.push({ type: "ToolCall", id: String(x.toolCallId ?? callIdOf(String(x.actionRef ?? "action"), String(x.callId ?? digest16(JSON.stringify(x))))), name: String(x.toolName ?? x.name ?? x.type), args: (x.args ?? x.argsText ?? "") as Record<string, unknown> | string, status: "running" });
    } else if (typeof text === "string") {
      content.push({ type: "Text", id: `copilot:${digest16(JSON.stringify(x))}`, text: text });
    }
    if (x.type === "RunError" || x.type === "error" || x.error !== undefined) error = { kind: String(x.errorKind ?? x.error?.kind ?? "copilot"), message: String(x.error?.message ?? x.error ?? x.message ?? "无错误文本") };
  }
  return { content, ...(error === undefined ? {} : { error }), ...(subagentRunId === undefined ? {} : { subagentRunId }) };
}

/** 0 字符/错误/降级 三因 ≠ 静默;反查失败/非形状 ⇒ 400 显式(≠ 静默跳过)。 */
export function envelopeIsSilent(doc: Record<string, unknown> | string): boolean {
  const t = typeof doc === "string" ? doc : String((doc as Record<string, unknown>).text ?? "");
  return t.trim().length === 0;
}

/** 基类装载入口(最小面:抽象层单例;真消费=webapp/console/custom-bridge import 以上函数)。 */
export default function setup(_api: PluginApi, _config: unknown): void {
  _api.log("copilot: 抽象层装载(单例); 真消费面=webapp(TUI 同形) 与 custom-bridge 会话转发(1 deliver=1 conversation=1 new message)");
}
