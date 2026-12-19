import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** 可注入 WebSocket 面(测试零网络):窄结构,缺省 globalThis.WebSocket。 */
interface WSLike {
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
    { name: "DISCORD_BOT_TOKEN", scope: "private", required: true, secret: true, desc: "Bot Token(Gateway 连接与出站)" },
    { name: "DISCORD_PUBLIC_KEY", scope: "private", required: false, desc: "Developer Portal 应用公钥(interactions 验签,未配一律 401)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface DiscordConfig {
  /** 允许响应的 guild id 白名单;不配=全部 guild。 */
  guild_ids?: string[];
  /** 机器人用户 id(群聊 mention 判定 `<@bot_user_id>`)。 */
  bot_user_id?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  /** 注入的 WebSocket 工厂(测试用);缺省 url => new WebSocket(url)。 */
  ws_factory?: (url: string) => WSLike;
  fetch?: FetchLike;
}

interface DiscordMessage {
  author?: { id?: unknown; bot?: unknown };
  channel_id?: unknown;
  guild_id?: unknown;
  content?: unknown;
}

interface GatewayFrame {
  op?: number;
  s?: number;
  t?: string;
  d?: unknown;
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };
/** #25 footer 原料 → 一行小字;缺位字段不写,无原料返空串(= 不渲染 footer)。 */
function footerOf(c?: { model?: string; alias?: string; ticketId?: string; tokensIn?: number; tokensOut?: number; costCny?: number }): string {
  const seg: string[] = [];
  if (c?.model) seg.push(`模型 ${c.model}${c.alias ? ` (${c.alias})` : ""}`);
  else if (c?.alias) seg.push(`别名 ${c.alias}`);
  if (c?.ticketId) seg.push(`票 ${c.ticketId}`);
  if (c?.tokensIn != null || c?.tokensOut != null) seg.push(`上下 ${c.tokensIn ?? "?"}→${c.tokensOut ?? "?"}`);
  if (c?.costCny != null) seg.push(`¥${c.costCny.toFixed(4)}`);
  return seg.length ? `— ${seg.join(" · ")}` : "";
}

const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
/** GUILD_MESSAGES(1<<9) | DIRECT_MESSAGES(1<<12) | MESSAGE_CONTENT(1<<15) */
const INTENTS = (1 << 9) | (1 << 12) | (1 << 15);

/**
 * discord 渠道插件:Gateway WebSocket 入站(零 SDK,Node 全局 WebSocket)+ REST v10 出站。
 * 需在 Discord Developer Portal 开 Message Content Intent(1<<15),否则收不到消息正文。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/discord.ts", "name": "discord", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": ["long-connection", "local-process"], "min_core_version": "0.3.0",  // Gateway 长连接 + 常驻桥接进程(cospi#75 §2);市场清单 transport=long-connection
 *     "config": { "guild_ids": ["1234567890"], "bot_user_id": "9876543210",
 *                 "allow_users": ["111"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set discord:DISCORD_BOT_TOKEN <值>
 *   (interactions 验签再 set discord:DISCORD_PUBLIC_KEY);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - Gateway 协议手写:HELLO(op 10)→ 心跳(op 1 携带 d=seq,seq 记事件帧的 s)+ identify
 *   (op 2,intents=(1<<9)|(1<<12)|(1<<15),token 用裸 token;REST 才是 `Bot <token>`)。
 * - target 形态 `dm:<channel_id>` / `group:<channel_id>`(MESSAGE_CREATE 有 guild_id → group,
 *   否则 dm);resolveTarget 无状态前缀解析。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"discord", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏),guild_ids 白名单外忽略,仅 `<@bot_user_id>` mention
 *   或触发词命中才 ingest(剥 mention/触发词);author.bot 一律忽略。
 * - interactions(POST):public_key 未配一律 401;X-Signature-Ed25519 对 `${timestamp}${rawBody}`
 *   做 ed25519 验签(32 字节 hex 公钥包 SPKI DER),失败 401;type 1 PING → 200 {type:1}。
 * - 出站文本一律 api.redact 后再进网络 body;网络面/WebSocket 面可注入(cfg.fetch / cfg.ws_factory),
 *   全部出站超时 AbortSignal.timeout。
 * - 生命周期:心跳 interval、重连定时器、WS 全部在 api.onStop 清理(clearInterval/clearTimeout/
 *   ws.close/句柄置空),零悬空句柄;绑定缓存 Map ≤512(超出淘汰最早项)。
 */
export default function setup(api: PluginApi, config: DiscordConfig): void {
  const botToken = api.env.require("DISCORD_BOT_TOKEN"); // 私键 discord:DISCORD_BOT_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  const publicKey = api.env.get("DISCORD_PUBLIC_KEY");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const mkWs: (url: string) => WSLike = config.ws_factory ?? ((u) => new WebSocket(u) as unknown as WSLike);
  const triggerWords = config.trigger_words ?? ["/cospi"];

  // —— 陌生人拦截 + Pairing 认领(公共小段,四渠道插件内联同一份;对接内核 claim_code 认领流)——
  const bindCache = new Map<string, { bound: boolean; until: number }>();
  function daemonBase(): string {
    if (config.daemon_url) return config.daemon_url.replace(/\/+$/, "");
    let port = 3000;
    try {
      const gw = JSON.parse(readFileSync(join(api.stateDir, "gw.json"), "utf8")) as { port?: number };
      if (typeof gw.port === "number") port = gw.port;
    } catch {
      /* gw.json 缺失按默认端口 */
    }
    return `http://127.0.0.1:${port}`;
  }
  function daemonToken(): string {
    const fromEnv = api.env.get("COSPI_TOKEN"); // shared 键(显式声明才可读);缺省走同机 daemon.secret
    if (fromEnv) return fromEnv;
    try {
      return readFileSync(join(api.stateDir, "daemon.secret"), "utf8").trim();
    } catch {
      return "";
    }
  }
  async function identityOp(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await doFetch(`${daemonBase()}/v1/admin/identity`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemonToken()}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`identity ${body.op} → HTTP ${r.status}`);
    return (await r.json()) as Record<string, unknown>;
  }
  /** 私聊准入:返回 null=放行;返回字符串=拒绝并回该话术(fail-closed,绝不静默映射)。 */
  async function gate(provider: string, externalId: string): Promise<string | null> {
    if (config.allow_users?.includes(externalId)) return null;
    const key = `${provider}:${externalId}`;
    const hit = bindCache.get(key);
    let bound: boolean;
    if (hit && Date.now() < hit.until) {
      bound = hit.bound;
    } else {
      try {
        const data = await identityOp({ op: "list" });
        const ids = Array.isArray(data.identities) ? data.identities : [];
        bound = ids.some((row) => {
          const r = row as { provider?: unknown; external_id?: unknown; person_id?: unknown };
          return r?.provider === provider && r?.external_id === externalId && typeof r?.person_id === "string" && r.person_id !== "";
        });
      } catch (e) {
        api.log(`discord 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
        return "身份校验暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
      }
      bindCache.set(key, { bound, until: Date.now() + 60_000 });
      if (bindCache.size > 512) bindCache.delete(bindCache.keys().next().value as string);
    }
    if (bound) return null;
    try {
      const data = await identityOp({ op: "issue", provider, external_id: externalId });
      const code = String(data.code ?? "");
      const expiresTs = String(data.expiresTs ?? "");
      return `认领码 ${code}(一次性,至 ${expiresTs})。请本人在 WebApp/CLI 执行:cospi identity bind ${code} <person-id> 完成认领,然后重发消息`;
    } catch (e) {
      api.log(`discord 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
      return "身份未认领且认领服务暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
    }
  }
  // —— 公共小段结束 ——

  function header(req: RawReq, name: string): string {
    const want = name.toLowerCase();
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === want) return Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
    }
    return "";
  }
  async function readBody(req: RawReq): Promise<string> {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(typeof c === "string" ? Buffer.from(c) : c);
    return Buffer.concat(parts).toString("utf8");
  }
  function esc(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // —— 出站 ——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`discord: bad target "${target}" (want dm:<channel_id>|group:<channel_id>)`);
    const r = await doFetch(`https://discord.com/api/v10/channels/${id}/messages`, {
      method: "POST",
      headers: { authorization: `Bot ${botToken}`, "content-type": "application/json" },
      body: JSON.stringify({ content: api.redact(text).text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`discord send: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  同 (target,sessionKey) 的后续文档=同一张 live 文档整份替换:PATCH /channels/{cid}/messages/{mid} 就地替换;更新失败/无句柄即降级新消息。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const liveCards = new Map<string, { target: string; messageId: string }>();
  const reportSections = new Map<string, string[]>();

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,不静默。 */
  function renderDoc(doc: OutputDoc): string {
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
    const footer = footerOf(doc.context);
    if (footer) parts.push(footer);
    return api.redact(parts.join("\n\n")).text;
  }

  /** 整份文档出站:同 (target,sessionKey) 复用同一 message 就地替换(PATCH);更新失败/无句柄 → 降级新消息。 */
  async function deliverDoc(target: string, doc: OutputDoc, sessionKey?: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`discord: bad target "${target}" (want dm:<channel_id>|group:<channel_id>)`);
    const text = renderDoc(doc);
    const key = sessionKey ?? doc.sessionKey ?? target;
    const prev = liveCards.get(key);
    if (prev && prev.target === target) {
      const r = await doFetch(`https://discord.com/api/v10/channels/${id}/messages/${encodeURIComponent(prev.messageId)}`, {
        method: "PATCH",
        headers: { authorization: `Bot ${botToken}`, "content-type": "application/json" },
        body: JSON.stringify({ content: text }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) return; // 整份替换落定
    }
    const r = await doFetch(`https://discord.com/api/v10/channels/${id}/messages`, {
      method: "POST",
      headers: { authorization: `Bot ${botToken}`, "content-type": "application/json" },
      body: JSON.stringify({ content: text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`discord deliver: HTTP ${r.status}`);
    const raw: unknown = await r.json();
    let messageId: string | undefined;
    if (raw && typeof raw === "object" && "id" in raw) {
      const v: unknown = raw.id;
      if (typeof v === "string" && v) messageId = v;
    }
    if (messageId !== undefined) {
      liveCards.set(key, { target, messageId });
      if (liveCards.size > 256) liveCards.delete(liveCards.keys().next().value as string);
    }
  }

  /** api.channel 单形态 send:纯文本直发;整份 OutputDoc 走 deliverDoc(同会话 upsert)。 */
  async function sendOutput(
    target: string,
    output: OutputDoc | string,
    opts?: { sessionKey?: string; context?: { model?: string; alias?: string; ticketId?: string; tokensIn?: number; tokensOut?: number; costCny?: number } },
  ): Promise<void> {
    if (typeof output === "string") {
      const footer = footerOf(opts?.context);
      await deliverText(target, footer ? `${output}\n\n${footer}` : output);
      return;
    }
    await deliverDoc(target, output, opts?.sessionKey);
  }

  /** 实时面(#128/#129):只吃整份快照(核心已折叠+按节拍合并,这里不重造节流);每个快照整份替换同一 message。 */
  async function streamDocs(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string }): Promise<void> {
    for await (const doc of snapshots) await deliverDoc(target, doc, opts?.sessionKey);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "discord:";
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
    void deliverDoc(target, doc, ev.sessionKey).catch((e) => api.log(`discord worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "discord",
    resolveSender: (e) => {
      const id = (e.raw as { author?: { id?: unknown } } | undefined)?.author?.id;
      return id === undefined || id === null ? null : { provider: "discord", external_id: String(id) };
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: (at > 0 ? t.slice(0, at) : "") === "group" ? ("group" as const) : ("dm" as const), id: t.slice(at + 1) };
    },
    capabilities: ["dm", "group"],
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ stream 实时面(同会话整份替换)+ caps 能力位。
    manifest_version: 2,
    send: sendOutput,
    stream: streamDocs,
    caps: { stream: true, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  /** 剥 `<@bot_user_id>`/`<@!bot_user_id>` mention 与触发词(群聊命中后入库前的文本整理)。 */
  function strip(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    if (config.bot_user_id) out = out.replace(new RegExp(`<@!?${esc(config.bot_user_id)}>`, "g"), " ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 入站消息(Gateway MESSAGE_CREATE)——
  async function onMessage(m: DiscordMessage): Promise<void> {
    if (m.author?.bot) return;
    const authorIdRaw = m.author?.id;
    const channelIdRaw = m.channel_id;
    if (authorIdRaw === undefined || authorIdRaw === null || channelIdRaw === undefined || channelIdRaw === null) return;
    let text = typeof m.content === "string" ? m.content : "";
    if (!text.trim()) return;
    const externalId = String(authorIdRaw);
    const channelId = String(channelIdRaw);
    const guildId = m.guild_id === undefined || m.guild_id === null ? "" : String(m.guild_id);
    const raw = { author: { id: authorIdRaw }, channel_id: channelIdRaw, guild_id: m.guild_id };
    if (guildId) {
      if (config.guild_ids?.length && !config.guild_ids.includes(guildId)) return;
      const mentionHit = !!config.bot_user_id && new RegExp(`<@!?${esc(config.bot_user_id)}>`).test(text);
      const wordHit = triggerWords.some((w) => !!w && text.includes(w));
      if (!mentionHit && !wordHit) return;
      text = strip(text);
      if (!text) return;
      await ingest({ target: `group:${channelId}`, user: externalId, text, raw });
    } else {
      const deny = await gate("discord", externalId);
      if (deny) {
        await deliverText(`dm:${channelId}`, deny).catch((e) => api.log(`discord 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
      await ingest({ target: `dm:${channelId}`, user: externalId, text, raw });
    }
  }

  // —— Gateway 长连接(HELLO → 心跳 + identify;心跳/重连/WS 全在 onStop 清理)——
  let ws: WSLike | undefined;
  let lastSeq: number | undefined;
  let hbTimer: NodeJS.Timeout | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let backoff = 1000;
  let stopped = false;

  function stopHeartbeat(): void {
    clearInterval(hbTimer);
    hbTimer = undefined;
  }
  function scheduleReconnect(): void {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      backoff = Math.min(backoff * 2, 60_000);
      connect();
    }, backoff);
  }
  function connect(): void {
    if (stopped) return;
    const sock = mkWs(GATEWAY_URL);
    ws = sock;
    sock.onmessage = (ev) => {
      try {
        onFrame(sock, JSON.parse(String(ev.data)) as GatewayFrame);
      } catch (e) {
        api.log(`discord gateway frame: ${e instanceof Error ? e.message : e}`);
      }
    };
    sock.onclose = () => {
      stopHeartbeat();
      if (sock === ws) ws = undefined;
      scheduleReconnect();
    };
    sock.onerror = () => sock.close();
  }
  function onFrame(sock: WSLike, f: GatewayFrame): void {
    if (typeof f.s === "number") lastSeq = f.s;
    if (f.op === 10) {
      const interval = Number((f.d as { heartbeat_interval?: unknown } | undefined)?.heartbeat_interval ?? 41250);
      stopHeartbeat();
      sock.send(
        JSON.stringify({
          op: 2,
          d: { token: botToken, intents: INTENTS, properties: { os: "linux", browser: "cospi", device: "cospi" } },
        }),
      );
      hbTimer = setInterval(() => {
        sock.send(JSON.stringify({ op: 1, d: lastSeq ?? null }));
      }, interval);
    } else if (f.op === 0 && f.t === "MESSAGE_CREATE") {
      void onMessage(f.d as DiscordMessage).catch((e) => api.log(`discord ingest: ${e instanceof Error ? e.message : e}`));
    } else if (f.op === 7 || f.op === 9) {
      sock.close(); // Reconnect / Invalid Session:关闭后按退避重连,重新 identify
    }
  }
  connect();

  // —— interactions(签名验证 + PING/PONG)——
  /** ed25519 验签:32 字节 hex 公钥包 SPKI DER,对 `${timestamp}${rawBody}` 验 X-Signature-Ed25519。 */
  function verifyEd25519(pubHex: string, message: string, sigHex: string): boolean {
    try {
      const raw = Buffer.from(pubHex, "hex");
      if (raw.length !== 32) return false;
      const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
      const key = createPublicKey({ key: der, format: "der", type: "spki" });
      const sig = Buffer.from(sigHex, "hex");
      if (sig.length !== 64) return false;
      return verify(null, Buffer.from(message, "utf8"), key, sig);
    } catch {
      return false;
    }
  }
  api.http({
    method: "POST",
    path: "interactions",
    handler: async (req, res) => {
      const rawReq = req as unknown as RawReq;
      const rawBody = await readBody(rawReq);
      const ts = header(rawReq, "x-signature-timestamp");
      const sig = header(rawReq, "x-signature-ed25519");
      if (!publicKey || !verifyEd25519(publicKey, `${ts}${rawBody}`, sig)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid request signature" }));
        return true;
      }
      let body: { type?: number };
      try {
        body = JSON.parse(rawBody) as { type?: number };
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid JSON body" }));
        return true;
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (body.type === 1) res.end(JSON.stringify({ type: 1 }));
      else res.end("{}");
      return true;
    },
  });

  api.onStop(() => {
    stopped = true;
    stopHeartbeat();
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    ws?.close();
    ws = undefined;
    lastSeq = undefined;
    bindCache.clear();
  });
}
