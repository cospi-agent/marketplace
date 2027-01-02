import type { OutputDoc, PluginApi } from "@cospi/plugin";

/**
 * 飞书渠道插件(自 cospi 5de9b5c 迁入):WebSocket 长连接(无需公网回调地址)。
 * 应用后台:事件订阅选"长连接",订阅 im.message.receive_v1,
 * 权限 im:message(读)+ im:message:send_as_bot(发)。
 *
 * 市场侧适配(issue#9):SDK-free——主仓依赖 @larksuiteoapi/node-sdk,市场插件运行时导入仅限
 * node: 内置,故原生长连接协议自实现(帧编解码 pbbp2 与 SDK 同一线格式,导出 encodeFrame/decodeFrame
 * 供单测钉死 wire format):
 *   ① 端点发现 POST <domain>/callback/ws/endpoint {AppID,AppSecret} → {code,data:{URL,ClientConfig}};
 *   ② WS 二进制帧 pbbp2.Frame;心跳 control 帧(type=ping),pong 帧携带 PingInterval 等参数;
 *   ③ 事件 data 帧(type=event)按 message_id/sum/seq 分片重组 → JSON 信封 → 同名 handler;
 *   ④ 处理完回 ACK 帧(同帧 + biz_rt 头,payload={code,data:base64(JSON(result))})。
 * 出站走 REST:tenant_access_token 缓存 + im/v1/messages(回复挂线程,失败回退 chat 发)。
 * 出站文本一律 api.redact;网络面/WS 面可注入(cfg.fetch / cfg.ws_factory)保零网络;onStop 清句柄。
 *
 * 能力表(声明=使用,装载时硬闸):api.channel → "channel";api.log/api.redact/api.onStop 不需声明。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/feishu.ts", "name": "feishu", "enabled": true,
 *     "permissions": ["channel"],
 *     "requires_host": ["long-connection", "local-process"], "min_core_version": "0.3.0",  // 飞书长连接 + 常驻桥接进程(cospi#75 §2,桥接口径见 README);市场清单 transport=long-connection
 *     "config": { "default_user": "im-user" } }
 *   凭据不进 config(issue#22 终态):cospi env set feishu:FEISHU_APP_ID <值> /
 *   feishu:FEISHU_APP_SECRET <值>(可选 feishu:BRIDGE_AUTH,桥接形态验签头);私键 `<插件名>:<KEY>`,api.env 读取。
 */

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

/** #25 footer 原料(OutputDoc.context / ChatTurnContext 同词表);缺位字段=没这条事实,不编数。 */
type FooterCtx = { model?: string; alias?: string; ticketId?: string; tokensIn?: number; tokensOut?: number; costCny?: number };

/** #25 footer 原料 → 一行小字；缺位字段不写，无原料返空串（= 不渲染 footer）。 */
function footerOf(c?: FooterCtx): string {
  const seg: string[] = [];
  if (c?.model) seg.push(`模型 ${c.model}${c.alias ? ` (${c.alias})` : ""}`);
  else if (c?.alias) seg.push(`别名 ${c.alias}`);
  if (c?.ticketId) seg.push(`票 ${c.ticketId}`);
  if (c?.tokensIn != null || c?.tokensOut != null) seg.push(`上下 ${c.tokensIn ?? "?"}→${c.tokensOut ?? "?"}`);
  if (c?.costCny != null) seg.push(`¥${c.costCny.toFixed(4)}`);
  return seg.length ? `— ${seg.join(" · ")}` : "";
}

/** 可注入 WebSocket 面(测试零网络):窄结构,缺省 globalThis.WebSocket(二进制帧)。 */
interface WSLike {
  readyState: number;
  binaryType?: string;
  send(data: Uint8Array): void;
  close(): void;
  onmessage?: ((ev: { data: unknown }) => void) | null;
  onclose?: (() => void) | null;
  onerror?: ((e: unknown) => void) | null;
}

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.8",
  env: [
    { name: "FEISHU_APP_ID", scope: "private", required: true, desc: "自建应用 ID(app_id,取 tenant_access_token)" },
    { name: "FEISHU_APP_SECRET", scope: "private", required: true, secret: true, desc: "自建应用 Secret(app_secret)" },
    { name: "BRIDGE_AUTH", scope: "private", required: false, secret: true, desc: "远端桥接鉴权签名值(RemoteChannelAdapter auth;不用桥接可不配)" },
  ],
};

interface FeishuConfig {
  /** open_id -> audit username; unmapped senders fall back to default_user. */
  users?: Record<string, string>;
  default_user?: string;
  /** 开放平台域名,缺省 https://open.feishu.cn(国际版可指 https://open.larksuite.com)。 */
  domain?: string;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
  /** 注入的 WebSocket 工厂(测试用);缺省 url => new WebSocket(url)。 */
  ws_factory?: (url: string) => WSLike;
}

/** Structural subset of the im.message.receive_v1 payload we consume. */
interface ReceivePayload {
  sender?: { sender_type?: string; sender_id?: { open_id?: string } };
  message?: { message_id: string; chat_id: string; message_type: string; content: string };
}

// —— pbbp2 帧(飞书长连接协议线格式,与 @larksuiteoapi/node-sdk 内嵌 pbbp2 一致)——
// Header{ key:1 string, value:2 string };
// Frame{ SeqID:1 uint64, LogID:2 uint64, service:3 int32, method:4 int32, headers:5 repeated Header,
//        payloadEncoding:6 string, payloadType:7 string, payload:8 bytes, LogIDNew:9 string }。
// method:0=control(心跳),1=data(事件);headers 里 type=ping|pong|event,事件分片在
// message_id/sum/seq/trace_id。发送侧按 SDK 同序写 1-4 必出字段;接收侧对缺字段宽容按 0/空。
interface FrameHeader {
  key: string;
  value: string;
}
interface Frame {
  SeqID: number;
  LogID: number;
  service: number;
  method: number;
  headers: FrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  LogIDNew?: string;
}

function writeVarint(out: number[], n: number): void {
  let v = Math.max(0, Math.floor(n));
  while (v > 127) {
    out.push((v & 127) | 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
}

function writeTag(out: number[], field: number, wire: number): void {
  writeVarint(out, field * 8 + wire);
}

function writeString(out: number[], field: number, s: string): void {
  const bytes = new TextEncoder().encode(s);
  writeTag(out, field, 2);
  writeVarint(out, bytes.length);
  for (const b of bytes) out.push(b);
}

/** 帧 → pbbp2 线格式字节(测试用 golden bytes 钉死 wire format)。 */
export function encodeFrame(f: Frame): Uint8Array {
  const out: number[] = [];
  writeTag(out, 1, 0);
  writeVarint(out, f.SeqID);
  writeTag(out, 2, 0);
  writeVarint(out, f.LogID);
  writeTag(out, 3, 0);
  writeVarint(out, f.service);
  writeTag(out, 4, 0);
  writeVarint(out, f.method);
  for (const h of f.headers ?? []) {
    const inner: number[] = [];
    writeString(inner, 1, h.key);
    writeString(inner, 2, h.value);
    writeTag(out, 5, 2);
    writeVarint(out, inner.length);
    for (const b of inner) out.push(b);
  }
  if (f.payloadEncoding !== undefined) writeString(out, 6, f.payloadEncoding);
  if (f.payloadType !== undefined) writeString(out, 7, f.payloadType);
  if (f.payload !== undefined) {
    writeTag(out, 8, 2);
    writeVarint(out, f.payload.length);
    for (const b of f.payload) out.push(b);
  }
  if (f.LogIDNew !== undefined) writeString(out, 9, f.LogIDNew);
  return Uint8Array.from(out);
}

/** pbbp2 线格式字节 → 帧。 */
export function decodeFrame(buf: Uint8Array): Frame {
  const f: Frame = { SeqID: 0, LogID: 0, service: 0, method: 0, headers: [] };
  let pos = 0;
  const u8 = buf;
  const readVarint = (): number => {
    let v = 0;
    let shift = 1;
    for (;;) {
      const b = u8[pos++];
      v += (b & 127) * shift;
      if ((b & 128) === 0) return v;
      shift *= 128;
    }
  };
  while (pos < u8.length) {
    const tag = readVarint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      const v = readVarint();
      if (field === 1) f.SeqID = v;
      else if (field === 2) f.LogID = v;
      else if (field === 3) f.service = v;
      else if (field === 4) f.method = v;
    } else if (wire === 2) {
      const len = readVarint();
      const bytes = u8.subarray(pos, pos + len);
      pos += len;
      if (field === 5) {
        f.headers.push(decodeHeader(bytes));
      } else if (field === 6) f.payloadEncoding = new TextDecoder().decode(bytes);
      else if (field === 7) f.payloadType = new TextDecoder().decode(bytes);
      else if (field === 8) f.payload = bytes.slice();
      else if (field === 9) f.LogIDNew = new TextDecoder().decode(bytes);
    } else {
      return f; // 未知 wire 类型:停止解析(协议仅用 0/2)
    }
  }
  return f;
}

function decodeHeader(bytes: Uint8Array): FrameHeader {
  const h: FrameHeader = { key: "", value: "" };
  let pos = 0;
  while (pos < bytes.length) {
    const tag = bytes[pos++];
    const field = Math.floor(tag / 8);
    let len = 0;
    let shift = 1;
    for (;;) {
      const b = bytes[pos++];
      len += (b & 127) * shift;
      if ((b & 128) === 0) break;
      shift *= 128;
    }
    const val = new TextDecoder().decode(bytes.subarray(pos, pos + len));
    pos += len;
    if (field === 1) h.key = val;
    else if (field === 2) h.value = val;
  }
  return h;
}

const headerOf = (f: Frame, key: string): string | undefined => f.headers.find((h) => h.key === key)?.value;

/** WS 入帧数据 → 字节(ArrayBuffer/TypedArray/字符串都吃)。 */
function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new TextEncoder().encode(String(data));
}

const NO_HANDLE = (type: string): string => `no ${type} event handle`;

export default function setup(api: PluginApi, config: FeishuConfig): void {
  const appId = api.env.require("FEISHU_APP_ID"); // 私键 feishu:FEISHU_APP_ID(缺=装载闸先拦,require 兜底 fail-loud)
  const appSecret = api.env.require("FEISHU_APP_SECRET");
  const domain = (config.domain ?? "https://open.feishu.cn").replace(/\/+$/, "");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const mkWs: (url: string) => WSLike = config.ws_factory ?? ((u) => new WebSocket(u) as unknown as WSLike);
  /** 市场侧出口脱敏(issue#9):出站文本一律过引擎凭据名单后再出门。 */
  const scrub = (t: string): string => api.redact(t).text;

  // —— tenant_access_token 缓存(expire 秒,过期重取)——
  let token: { value: string; until: number } | undefined;
  async function getToken(): Promise<string> {
    if (token && Date.now() < token.until) return token.value;
    const res = await doFetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json()) as { code?: number; tenant_access_token?: string; expire?: number; msg?: string };
    if (!data.tenant_access_token) throw new Error(`feishu token: ${res.status} ${String(data.msg ?? "").slice(0, 120)}`);
    const ttl = Number(data.expire ?? 7200) * 1000 - 300_000;
    token = { value: data.tenant_access_token, until: Date.now() + Math.max(60_000, ttl) };
    return token.value;
  }

  /** chat_id -> latest inbound message_id, so replies thread under it. */
  const lastMsg = new Map<string, string>();

  /** 出站:优先挂线程回复,失败回退 chat 发。
   *  使用 interactive card + markdown 组件渲染(支持标题/加粗/表格/代码块等),而非纯文本。
   *  footer(#25)已是卡片正文末行,进正文后再按 28000 字符截断(卡片限制 30KB);超限给显式 … 标记,不静默。 */
  async function deliverText(target: string, text: string): Promise<void> {
    const tok = await getToken();
    const scrubbed = scrub(text);
    // 飞书卡片整体限制 30KB;markdown content 留余量给 JSON 结构开销
    const clipped = scrubbed.length > 28000 ? `${scrubbed.slice(0, 27999)}…` : scrubbed;
    const card = JSON.stringify({
      schema: "2.0",
      body: {
        elements: [
          { tag: "markdown", content: clipped },
        ],
      },
    });
    const mid = lastMsg.get(target);
    if (mid) {
      try {
        await post(`/open-apis/im/v1/messages/${mid}/reply`, tok, { msg_type: "interactive", content: card });
        return;
      } catch (e) {
        console.error("feishu card reply failed, falling back to chat send:", e);
      }
    }
    await post(`/open-apis/im/v1/messages?receive_id_type=chat_id`, tok, { receive_id: target, msg_type: "interactive", content: card });
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  线程回复/直发均发后不可编辑(无消息更新 API)→ 同 (target,sessionKey) 的后续快照=新消息承载最新整份文档;
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const reportSections = new Map<string, string[]>();

  /** OutputDoc → Markdown:8 块词表全渲染(飞书 interactive card markdown 组件消费),错误态显式呈现,footer(#25)作末行进同一次 redact,不静默。 */
  function renderDoc(doc: OutputDoc, ctx?: FooterCtx): string {
    const parts: string[] = [];
    for (const b of doc.blocks) {
      switch (b.type) {
        case "Text":
          parts.push(b.text);
          break;
        case "Table": {
          const lines: string[] = [];
          if (b.caption) lines.push(b.caption);
          lines.push(b.columns.join(" | "));
          lines.push(b.columns.map(() => "---").join(" | "));
          for (const r of b.rows) lines.push(r.join(" | "));
          parts.push(lines.join("\n"));
          break;
        }
        case "KeyValue": {
          const lines: string[] = [];
          if (b.title) lines.push(b.title);
          for (const it of b.items) lines.push(`${it.label ?? it.key}: ${it.value}`);
          parts.push(lines.join("\n"));
          break;
        }
        case "ToolTrace":
          parts.push(b.entries.map((e) => `${e.ok ? "✓" : "✗"} ${e.tool}${e.durationMs === null ? "" : ` (${e.durationMs}ms)`}`).join("\n"));
          break;
        case "FourLine":
          parts.push([`卡点: ${b.lines.blocker}`, `已尝试: ${b.lines.tried}`, `推荐动作: ${b.lines.suggested}`, `需要你提供: ${b.lines.need}`].join("\n"));
          break;
        case "Approval": {
          const lines: string[] = [];
          if (b.title) lines.push(b.title);
          lines.push(b.text);
          lines.push(b.actions.map((a) => `[${a.label}](${a.actionId})`).join(" / "));
          parts.push(lines.join("\n"));
          break;
        }
        case "Form": {
          const lines: string[] = [];
          if (b.title) lines.push(b.title);
          for (const f of b.fields) lines.push(`- ${f.label}${f.required ? "*" : ""}(${f.kind}${f.options?.length ? `: ${f.options.join("/")}` : ""})`);
          lines.push(`[${b.submitLabel ?? "提交"}]`);
          parts.push(lines.join("\n"));
          break;
        }
        case "Divider":
          parts.push("---");
          break;
      }
    }
    if (doc.error) parts.push(`**错误**(${doc.error.kind}): ${doc.error.message}`);
    const footer = footerOf(doc.context ?? ctx); // #25:footer 原料取 doc.context,缺省回退 opts.context;无原料不渲染
    if (footer) parts.push(footer);
    return api.redact(parts.join("\n\n")).text;
  }

  /** 整份文档出站:无编辑面 → 渲染后交 deliverText,HTTP/业务码失败原样抛(投递未确认)。 */
  async function deliverDoc(target: string, doc: OutputDoc, ctx?: FooterCtx): Promise<void> {
    await deliverText(target, renderDoc(doc, ctx));
  }

  /** api.channel 单形态 send:纯文本直发(补 footer);整份 OutputDoc 渲染后发(核心已折叠+合并,这里不重造节流)。 */
  async function sendOutput(target: string, output: OutputDoc | string, opts?: { sessionKey?: string; context?: FooterCtx }): Promise<void> {
    if (typeof output === "string") {
      const footer = footerOf(opts?.context); // #25:纯文本回复的 footer 原料只可能来自 opts.context
      await deliverText(target, footer ? `${output}\n\n${footer}` : output);
      return;
    }
    await deliverDoc(target, output, opts?.context);
  }

  /** 实时面(#128/#129,可选):只吃整份快照(核心已折叠+按节拍合并,这里不重造节流);发后不可编辑 → 渲染有变的快照各发一条新消息承载最新整份文档(同文跳过)。
   *  footer(#25)随快照自身 doc.context 在 renderDoc 里出(终稿快照才带 context),这里不再另拼一份。 */
  async function streamDocs(target: string, snapshots: AsyncIterable<OutputDoc>): Promise<void> {
    let prev = "";
    for await (const doc of snapshots) {
      const text = renderDoc(doc);
      if (text === prev) continue;
      prev = text;
      await deliverText(target, text);
    }
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "feishu:";
    const target = ev.sessionKey.startsWith(prefix) ? ev.sessionKey.slice(prefix.length) : "";
    if (!target) return; // 无归属不派发=退回独立通知(宿主侧既有行为,不回归)
    const sections = reportSections.get(ev.sessionKey) ?? [];
    sections.push(ev.body);
    reportSections.set(ev.sessionKey, sections);
    if (reportSections.size > 256) reportSections.delete(reportSections.keys().next().value as string);
    const doc: OutputDoc = {
      version: 1,
      format: "brief",
      docId: `worker:${ev.ticketId}:${ev.assignmentId ?? "-"}`,
      sessionKey: ev.sessionKey,
      blocks: [{ type: "Text", id: "body", text: sections.join("\n\n") }],
      final: true,
      ...(ev.error ? { error: ev.error } : {}),
    };
    void deliverDoc(target, doc).catch((e) => api.log(`feishu worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "feishu",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ stream 实时面(整份快照,发后不可编辑→新消息承载最新文档)+ caps 能力位。
    manifest_version: 2,
    resolveSender: (e) => {
      const raw: unknown = e.raw;
      const id = raw !== null && typeof raw === "object" && "open_id" in raw && typeof raw.open_id === "string" ? raw.open_id : undefined;
      return id ? { provider: "feishu", external_id: id } : null;
    },
    capabilities: ["dm", "group"],
    send: sendOutput,
    stream: streamDocs,
    caps: { stream: true, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  /** REST 出站:非 2xx 或业务 code!=0 均视为失败(SDK 路径只在 HTTP 层抛错,市场侧收紧让回退语义真正生效)。 */
  async function post(pathname: string, tok: string, body: Record<string, unknown>): Promise<void> {
    const res = await doFetch(`${domain}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await res.json().catch(() => ({}))) as { code?: number; msg?: string };
    if (!res.ok || (data.code !== undefined && data.code !== 0)) {
      throw new Error(`feishu send ${res.status}${data.msg ? `: ${data.msg}` : ""}`);
    }
  }

  async function receive(data: ReceivePayload): Promise<void> {
    if (data.sender?.sender_type !== "user") return;
    const msg = data.message;
    if (!msg || msg.message_type !== "text") return;
    let text = "";
    try {
      text = String(JSON.parse(msg.content)?.text ?? "");
    } catch {
      return;
    }
    text = text.replace(/@_user_\d+/g, "").trim();
    if (!text) return;
    lastMsg.set(msg.chat_id, msg.message_id);
    if (lastMsg.size > 512) lastMsg.delete(lastMsg.keys().next().value as string); // issue#9 P3:Map 上限
    const openId = data.sender.sender_id?.open_id ?? "";
    const user = config.users?.[openId] ?? config.default_user ?? "im-user";
    await ingest({ target: msg.chat_id, user, text, raw: { open_id: openId } });
  }

  /** 事件分片重组:sum 片到齐合并;坏分片元数据整条丢(防稀疏数组污染)。 */
  const frags = new Map<string, { parts: (Uint8Array | undefined)[]; sum: number }>();
  function mergeFragment(h: Record<string, string>, payload: Uint8Array): Uint8Array | null {
    const messageId = h.message_id ?? "";
    const sum = Number(h.sum);
    const seq = Number(h.seq);
    if (!Number.isInteger(sum) || sum <= 0 || !Number.isInteger(seq) || seq < 0 || seq >= sum) return null;
    let entry = frags.get(messageId);
    if (!entry) {
      entry = { parts: new Array(sum).fill(undefined), sum };
      frags.set(messageId, entry);
      if (frags.size > 512) frags.delete(frags.keys().next().value as string); // issue#9 P3:Map 上限
    }
    if (sum !== entry.sum) return null;
    entry.parts[seq] = payload;
    if (!entry.parts.every(Boolean)) return null;
    frags.delete(messageId);
    const total = entry.parts.reduce((n, p) => n + p.length, 0);
    const merged = new Uint8Array(total);
    let at = 0;
    for (const p of entry.parts) {
      merged.set(p, at);
      at += p.length;
    }
    return merged;
  }

  /** 事件信封 → 同名 handler(v2 schema:{...rest,...header,...event};v1:{...event,...rest}),形状同 SDK EventDispatcher。 */
  function dispatchEvent(envelope: Record<string, unknown>): unknown {
    const header = (envelope.header ?? {}) as Record<string, unknown>;
    const event = (envelope.event ?? {}) as Record<string, unknown>;
    const { header: _h, event: _e, ...rest } = envelope;
    const v1type = event.type;
    const type = String(header.event_type ?? (typeof v1type === "string" ? v1type : ""));
    const parsed = "schema" in envelope ? { ...rest, ...header, ...event } : { ...event, ...rest };
    const handler = handlers.get(type);
    if (handler) return handler(parsed);
    return NO_HANDLE(type);
  }

  // —— 长连接生命周期 ——
  type EventHandler = (data: Record<string, unknown>) => unknown;
  const handlers = new Map<string, EventHandler>();
  handlers.set("im.message.receive_v1", (data) => {
    const payload = data as unknown as ReceivePayload; // 事件体按 ReceivePayload 形状消费(信封 event 展开,与主仓 handler 同口径)
    return receive(payload);
  });

  let ws: WSLike | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let stopped = false;
  let serviceId = 0;
  // ClientConfig(pong 可更新):PingInterval 秒级心跳,ReconnectInterval/Nonce 秒级退避抖动。
  let pingIntervalMs = 120_000;
  let reconnectIntervalMs = 120_000;
  let reconnectNonceMs = 30_000;

  function sendFrame(f: Frame): void {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(encodeFrame(f));
  }

  function startPing(): void {
    clearTimeout(pingTimer);
    const tick = (): void => {
      sendFrame({ SeqID: 0, LogID: 0, service: serviceId, method: 0, headers: [{ key: "type", value: "ping" }] });
      pingTimer = setTimeout(tick, pingIntervalMs);
    };
    pingTimer = setTimeout(tick, pingIntervalMs);
  }

  function onControlFrame(f: Frame): void {
    const type = headerOf(f, "type");
    if (type === "ping") return;
    if (type === "pong" && f.payload) {
      try {
        const pong = JSON.parse(new TextDecoder().decode(f.payload)) as { PingInterval?: number; ReconnectInterval?: number; ReconnectNonce?: number };
        if (pong.PingInterval) pingIntervalMs = pong.PingInterval * 1000;
        if (pong.ReconnectInterval) reconnectIntervalMs = pong.ReconnectInterval * 1000;
        if (pong.ReconnectNonce) reconnectNonceMs = pong.ReconnectNonce * 1000;
      } catch {
        /* 坏 pong 不致命 */
      }
    }
  }

  async function onDataFrame(f: Frame): Promise<void> {
    const h: Record<string, string> = {};
    for (const { key, value } of f.headers) h[key] = value;
    if (h.type !== "event") return;
    const payload = f.payload ?? new Uint8Array(0);
    const merged = mergeFragment(h, payload);
    if (!merged) return;
    const started = Date.now();
    const resp: Record<string, unknown> = { code: 200 };
    try {
      const result = dispatchEvent(JSON.parse(new TextDecoder().decode(merged)) as Record<string, unknown>);
      if (result) resp.data = Buffer.from(JSON.stringify(result), "utf8").toString("base64");
    } catch (e) {
      resp.code = 500;
      api.log(`feishu event failed: ${String(e).slice(0, 120)}`);
    }
    sendFrame({
      ...f,
      headers: [...f.headers, { key: "biz_rt", value: String(started - Date.now()) }],
      payload: new TextEncoder().encode(JSON.stringify(resp)),
    });
  }

  function onFrame(raw: Uint8Array): void {
    const f = decodeFrame(raw);
    if (f.method === 0) onControlFrame(f);
    if (f.method === 1) void onDataFrame(f);
  }

  /** 端点发现:POST /callback/ws/endpoint → WS URL + ClientConfig。 */
  async function pullConnectConfig(): Promise<string> {
    const res = await doFetch(`${domain}/callback/ws/endpoint`, {
      method: "POST",
      headers: { "content-type": "application/json", locale: "zh" },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json()) as {
      code?: number;
      msg?: string;
      data?: { URL?: string; ClientConfig?: { PingInterval?: number; ReconnectInterval?: number; ReconnectNonce?: number } };
    };
    const url = body.data?.URL;
    if (body.code !== 0 || !url) throw new Error(`feishu ws endpoint: ${res.status} ${String(body.msg ?? "").slice(0, 120)}`);
    const cc = body.data.ClientConfig;
    if (cc?.PingInterval) pingIntervalMs = cc.PingInterval * 1000;
    if (cc?.ReconnectInterval) reconnectIntervalMs = cc.ReconnectInterval * 1000;
    if (cc?.ReconnectNonce) reconnectNonceMs = cc.ReconnectNonce * 1000;
    serviceId = Number(new URL(url).searchParams.get("service_id") ?? 0) || 0;
    return url;
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    try {
      const url = await pullConnectConfig();
      if (stopped) return;
      const sock = mkWs(url);
      // Node≥21 全局 WebSocket(undici)binaryType 缺省 "blob"→ev.data=Blob,toBytes 不认按字符串化→事件帧全丢。
      // 钉死 arraybuffer(undici/ws 均支持);注入的假工厂(纯对象)赋值无害。e2e 自证抓到,2026-12-26。
      sock.binaryType = "arraybuffer";
      ws = sock;
      sock.onmessage = (ev) => {
        try {
          onFrame(toBytes(ev.data));
        } catch (e) {
          api.log(`feishu frame failed: ${String(e).slice(0, 120)}`);
        }
      };
      sock.onerror = () => sock.close();
      sock.onclose = () => {
        if (sock === ws) ws = undefined;
        clearTimeout(pingTimer);
        scheduleReconnect();
      };
      startPing();
    } catch (e) {
      api.log(`feishu ws connect failed: ${String(e).slice(0, 120)}`);
      scheduleReconnect();
    }
  }

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer) return;
    const wait = reconnectIntervalMs + Math.floor(reconnectNonceMs * Math.random());
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void connect();
    }, wait);
  }

  void connect();
  api.onStop(() => {
    stopped = true;
    clearTimeout(pingTimer);
    clearTimeout(reconnectTimer);
    pingTimer = undefined;
    reconnectTimer = undefined;
    ws?.close();
    ws = undefined;
  });
}
