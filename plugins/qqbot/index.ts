import type { OutputDoc, PluginApi } from "@cospi/plugin";

/**
 * QQ 机器人渠道插件(官方 OpenAPI v2,自 cospi 5de9b5c 迁入)。
 * 入站:网关 WebSocket —— C2C_MESSAGE_CREATE 私聊 / GROUP_AT_MESSAGE_CREATE 群@,
 *      两个事件同属公域 intent GROUP_AND_C2C_EVENT(1<<25)。
 * 出站:OpenAPI 文本消息;入站 60 分钟内挂 msg_id 被动回复(msg_seq 递增),超窗转主动。
 * 平台侧:QQ 开放平台建机器人,拿 AppID+AppSecret,开通消息能力(可先用沙箱)。
 * token_url/api_base/ws_url 可覆盖——CI 用回环 mock 验证完整协议,无需真实账号。
 *
 * 能力表(声明=使用,装载时硬闸):api.channel → "channel";api.log/api.redact/api.onStop 不需声明。
 * 市场侧适配(issue#9):出站文本一律 api.redact 脱敏后再进网络 body;网络面/WS 面可注入
 * (cfg.fetch / cfg.ws_factory)保零网络单测;Map≤512 与 onStop 收口不变。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/qqbot.ts", "name": "qqbot", "enabled": true,
 *     "permissions": ["channel"],
 *     "requires_host": ["long-connection", "local-process"], "min_core_version": "0.3.0",  // QQ 网关长连接 + 常驻桥接进程(cospi#75 §2,桥接口径见 README);市场清单 transport=long-connection
 *     "config": { "sandbox": true, "default_user": "qq-user" } }
 *   凭据不进 config(issue#22 终态):cospi env set qqbot:QQBOT_APP_ID <值> /
 *   qqbot:QQBOT_APP_SECRET <值>(可选 qqbot:BRIDGE_AUTH,桥接形态验签头);私键 `<插件名>:<KEY>`,api.env 读取。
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

/** 可注入 WebSocket 面(测试零网络):窄结构,缺省 globalThis.WebSocket。 */
interface WSLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onmessage?: ((ev: { data: unknown }) => void) | null;
  onclose?: (() => void) | null;
  onerror?: ((e: unknown) => void) | null;
}

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "QQBOT_APP_ID", scope: "private", required: true, desc: "机器人应用 ID(app_id,取 access token)" },
    { name: "QQBOT_APP_SECRET", scope: "private", required: true, secret: true, desc: "机器人应用 Secret(app_secret)" },
    { name: "BRIDGE_AUTH", scope: "private", required: false, secret: true, desc: "远端桥接鉴权签名值(RemoteChannelAdapter auth;不用桥接可不配)" },
  ],
};

interface QqbotConfig {
  sandbox?: boolean;
  api_base?: string;
  ws_url?: string;
  token_url?: string;
  intents?: number;
  /** user_openid -> 审计用户名;未映射回退 default_user。 */
  users?: Record<string, string>;
  default_user?: string;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
  /** 注入的 WebSocket 工厂(测试用);缺省 url => new WebSocket(url)。 */
  ws_factory?: (url: string) => WSLike;
}

interface GatewayFrame {
  op: number;
  d?: unknown;
  s?: number;
  t?: string;
}

const TEXT_CHUNK = 1800; // QQ 文本消息有上限,长报告先切块
const PASSIVE_MS = 55 * 60_000; // 被动回复窗口 60min,留 5min 余量

export default function setup(api: PluginApi, config: QqbotConfig): void {
  const appId = api.env.require("QQBOT_APP_ID"); // 私键 qqbot:QQBOT_APP_ID(缺=装载闸先拦,require 兜底 fail-loud)
  const appSecret = api.env.require("QQBOT_APP_SECRET");
  const apiBase = (config.api_base ?? (config.sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com")).replace(/\/+$/, "");
  const wsUrl = config.ws_url ?? `${apiBase}/wss`;
  const tokenUrl = config.token_url ?? "https://bots.qq.com/app/getAppAccessToken";
  const intents = config.intents ?? 1 << 25; // GROUP_AND_C2C_EVENT:私聊 + 群@
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const mkWs: (url: string) => WSLike = config.ws_factory ?? ((u) => new WebSocket(u) as unknown as WSLike);
  /** 市场侧出口脱敏(issue#9):出站文本一律过引擎凭据名单后再出门。 */
  const scrub = (t: string): string => api.redact(t).text;

  // —— access token 缓存(expires_in 秒,提前 5min 重取)——
  let token: { value: string; until: number } | undefined;
  async function getToken(): Promise<string> {
    if (token && Date.now() < token.until) return token.value;
    const res = await doFetch(tokenUrl, {
      signal: AbortSignal.timeout(30_000),
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appId, clientSecret: appSecret }),
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: string | number };
    if (!data.access_token) throw new Error(`qqbot token: ${res.status} ${JSON.stringify(data).slice(0, 200)}`);
    const ttl = Number(data.expires_in ?? 7200) * 1000 - 300_000;
    token = { value: data.access_token, until: Date.now() + Math.max(60_000, ttl) };
    return token.value;
  }

  // —— 出站 ——
  /** target -> 最近入站消息 id + 时刻,决定被动回复窗口 */
  const lastInbound = new Map<string, { msgId: string; at: number }>();
  /** target -> 当前 msg_id 已用 msg_seq(同一被动上下文内递增)*/
  const msgSeq = new Map<string, number>();

  /** 出站:被动回复优先(60min 窗口挂 msg_id,msg_seq 递增),超窗转主动;纯文本/整份文档渲染后共用同一出站面。 */
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    if (at <= 0) throw new Error(`qqbot: bad target "${target}" (want c2c:<openid>|group:<gid>)`);
    const kind = target.slice(0, at);
    const id = target.slice(at + 1);
    const path = kind === "group" ? `/v2/groups/${id}/messages` : `/v2/users/${id}/messages`;
    const out = scrub(text);
    const chunks: string[] = [];
    // 从尾往前切:footer(#25)是正文最后一行,这样它完整落在最后一片正文里,不会被切成孤零零的尾消息或拦腰切断
    for (let end = out.length; end > 0; end -= TEXT_CHUNK) chunks.unshift(out.slice(Math.max(0, end - TEXT_CHUNK), end));
    if (chunks.length === 0) chunks.push("");
    const inb = lastInbound.get(target);
    const passive = inb !== undefined && Date.now() - inb.at < PASSIVE_MS;
    const baseSeq = passive ? (msgSeq.get(target) ?? 0) : 0;
    for (let i = 0; i < chunks.length; i++) {
      const body: Record<string, unknown> = { content: chunks[i], msg_type: 0, msg_seq: baseSeq + i + 1 };
      if (inb !== undefined && passive) body.msg_id = inb.msgId;
      await post(path, body);
    }
    if (passive) {
      msgSeq.set(target, baseSeq + chunks.length);
      if (msgSeq.size > 512) msgSeq.delete(msgSeq.keys().next().value as string); // issue#9 P3:Map 上限
    }
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  被动回复/主动消息发后不可编辑 → 整份文档渲染后发新消息(同 (target,sessionKey) 后续快照=新消息承载最新整份文档)。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const reportSections = new Map<string, string[]>();

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,footer(#25)作末行进同一次 redact,不静默。 */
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
          parts.push("———");
          break;
      }
    }
    if (doc.error) parts.push(`错误(${doc.error.kind}): ${doc.error.message}`);
    const footer = footerOf(doc.context ?? ctx); // #25:footer 原料取 doc.context,缺省回退 opts.context;无原料不渲染
    if (footer) parts.push(footer);
    return api.redact(parts.join("\n\n")).text;
  }

  /** 整份文档出站:无编辑面 → 渲染后交既有 deliverText,HTTP 失败原样抛(投递未确认)。 */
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

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "qqbot:";
    const target = ev.sessionKey.startsWith(prefix) ? ev.sessionKey.slice(prefix.length) : "";
    if (!target) return; // 无归属不派发=退回独立卡(宿主侧既有行为,不回归)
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
    void deliverDoc(target, doc).catch((e) => api.log(`qqbot worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "qqbot",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;被动回复/主动消息无编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    // openid 是 QQ 唯一人称(c2c/群同一人);翻译结果交中心映射,昵称只做展示归 user 字段。
    resolveSender: (e) => {
      const raw: unknown = e.raw;
      const openid = raw !== null && typeof raw === "object" && "openid" in raw ? String(raw.openid ?? "") : "";
      return openid ? { provider: "qq", external_id: openid } : null;
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: t.slice(0, at) === "group" ? "group" : "dm", id: t.slice(at + 1) };
    },
    capabilities: ["dm", "group"],
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  async function post(pathname: string, body: Record<string, unknown>, retried = false): Promise<void> {
    const tok = await getToken();
    const res = await doFetch(apiBase + pathname, {
      signal: AbortSignal.timeout(30_000),
      method: "POST",
      headers: { authorization: `QQBot ${tok}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if ((res.status === 401 || res.status === 403) && !retried) {
      token = undefined; // token 失效:弃缓存重试一次
      return post(pathname, body, true);
    }
    if (!res.ok) throw new Error(`qqbot send ${pathname}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }

  // —— 入站网关 ——
  let ws: WSLike | undefined;
  let sessionId: string | undefined;
  let lastSeq: number | undefined;
  let hbTimer: NodeJS.Timeout | undefined;
  let backoff = 1000;
  let stopped = false;

  function connect(): void {
    if (stopped) return;
    void (async () => {
      try {
        const tok = await getToken();
        const sock = mkWs(wsUrl);
        ws = sock;
        sock.onmessage = (ev) => {
          try {
            onFrame(sock, tok, JSON.parse(String(ev.data)) as GatewayFrame);
          } catch (e) {
            console.error("qqbot frame:", e);
          }
        };
        sock.onclose = () => {
          stopHeartbeat();
          scheduleReconnect();
        };
        sock.onerror = () => sock.close();
      } catch (e) {
        console.error("qqbot connect:", e);
        scheduleReconnect();
      }
    })();
  }
  function scheduleReconnect(): void {
    if (stopped) return;
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 60_000); // 1s→2s→…→60s
  }
  function stopHeartbeat(): void {
    clearInterval(hbTimer);
    hbTimer = undefined;
  }
  function startHeartbeat(sock: WSLike, intervalMs: number): void {
    stopHeartbeat();
    hbTimer = setInterval(() => {
      if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ op: 1, d: lastSeq ?? null }));
    }, intervalMs);
  }
  function identifyOrResume(sock: WSLike, tok: string): void {
    const d = sessionId
      ? { token: `QQBot ${tok}`, session_id: sessionId, seq: lastSeq ?? 0 }
      : { token: `QQBot ${tok}`, intents, shard: [0, 1] };
    sock.send(JSON.stringify({ op: 2, d }));
  }
  function onFrame(sock: WSLike, tok: string, f: GatewayFrame): void {
    const fd = f.d !== null && typeof f.d === "object" ? (f.d as Record<string, unknown>) : {};
    if (typeof f.s === "number") lastSeq = f.s;
    if (f.op === 11) {
      // Hello:按官方节奏心跳 + Identify/Resume
      startHeartbeat(sock, Number(fd.heartbeat_interval ?? 41250));
      identifyOrResume(sock, tok);
    } else if (f.op === 0 && f.t === "READY") {
      sessionId = typeof fd.session_id === "string" ? fd.session_id : undefined;
      backoff = 1000;
      api.log(`gateway ready (session ${sessionId ?? "?"})`);
    } else if (f.op === 0 && (f.t === "C2C_MESSAGE_CREATE" || f.t === "GROUP_AT_MESSAGE_CREATE")) {
      void onMessage(f.t, fd);
    } else if (f.op === 7) {
      api.log("gateway asked reconnect");
      sock.close();
    } else if (f.op === 9) {
      token = undefined; // Invalid Session:须重新鉴权
      sessionId = undefined;
      sock.close();
    }
  }

  async function onMessage(kind: string, d: Record<string, unknown>): Promise<void> {
    const author = d.author !== null && typeof d.author === "object" ? (d.author as Record<string, unknown>) : {};
    const openid = String(author.user_openid ?? "");
    const raw = String(d.content ?? "");
    const text = (kind === "GROUP_AT_MESSAGE_CREATE" ? raw.replace(/<@!\d+>/g, "") : raw).trim();
    if (!openid || !text) return;
    const target = kind === "GROUP_AT_MESSAGE_CREATE" ? `group:${String(d.group_openid ?? "")}` : `c2c:${openid}`;
    if (target.endsWith(":")) return; // 群事件缺 group_openid:无法回复,丢弃
    lastInbound.set(target, { msgId: String(d.id ?? ""), at: Date.now() });
    if (lastInbound.size > 512) lastInbound.delete(lastInbound.keys().next().value as string); // issue#9 P3:Map 上限
    msgSeq.delete(target); // 新被动上下文
    const user = config.users?.[openid] ?? config.default_user ?? "qq-user";
    await ingest({ target, user, text, raw: { openid } }).catch((e) => console.error("qqbot ingest:", e));
  }

  connect();
  api.onStop(() => {
    stopped = true;
    stopHeartbeat();
    ws?.close();
  });
}
