import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "LINE_CHANNEL_SECRET", scope: "private", required: true, secret: true, desc: "webhook 验签密钥(channel_secret)" },
    { name: "LINE_CHANNEL_ACCESS_TOKEN", scope: "private", required: true, secret: true, desc: "出站访问令牌(channel_access_token)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface LineConfig {
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface LineSource {
  userId?: string;
  groupId?: string;
  roomId?: string;
}

interface LineMessage {
  id?: string;
  type?: string;
  text?: string;
}

interface LineEvent {
  type?: string;
  replyToken?: string;
  timestamp?: number;
  message?: LineMessage;
  source?: LineSource;
}

interface LineWebhook {
  events?: LineEvent[];
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/** LINE 被动回复窗口:replyToken 约 60s 内有效,过期必须改走 pushMessage。 */
const REPLY_WINDOW_MS = 60_000;

/**
 * LINE 渠道插件:Messaging API webhook 入站 + reply/push message 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/line.ts", "name": "line", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(Messaging API webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "allow_users": ["U1234abcd"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set line:LINE_CHANNEL_SECRET <值> /
 *   line:LINE_CHANNEL_ACCESS_TOKEN <值>;私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 验签:X-Line-Signature 必须等于 base64(hmac_sha256(channel_secret, rawBody)),timingSafeEqual
 *   恒时比较,缺失/不符一律 401(不裸奔)。
 * - target 形态 `dm:<userId>` / `group:<groupId ?? roomId>`:source.groupId/roomId 非空即群/房间,
 *   否则私聊;resolveTarget 无状态前缀解析。
 * - 出站被动优先:入站事件带 replyToken,记录(target → {token, ts})供被动回复;send 时若该 target
 *   的 token 在 60s 窗口内 → POST /v2/bot/message/reply(replyToken 一次性,用后即删),否则 POST
 *   /v2/bot/message/push {to, messages}(Map ≤512,淘汰最早)。
 * - 幂等:同 event.message.id 只 ingest 一次(Map ≤512,淘汰最早)。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"line", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,回一次性认领码话术(被动 reply 优先);
 *   daemon 不可达 fail-closed 拒绝。群聊不发配对码(防刷屏),仅触发词命中才 ingest(剥词后入库)。
 * - 出站文本一律 api.redact 后再进网络 body;网络面可注入(cfg.fetch 缺省 globalThis.fetch),
 *   出站超时 AbortSignal.timeout。
 * - 与 OpenClaw 同类实现的差异:不引 LINE SDK/Bot 框架,直接验签 + 官方 REST(reply/push)收发,
 *   零重依赖;身份认领与 OpenClaw 一致走内核 claim_code 流,不落平台私有 id 映射。
 */
export default function setup(api: PluginApi, config: LineConfig): void {
  const channelSecret = api.env.require("LINE_CHANNEL_SECRET"); // 私键 line:LINE_CHANNEL_SECRET(缺=装载闸先拦,require 兜底 fail-loud)
  const channelAccessToken = api.env.require("LINE_CHANNEL_ACCESS_TOKEN");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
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
        api.log(`line 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`line 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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

  /** 剥触发词(群聊命中后入库前的文本整理)。 */
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 被动回复 token(target → {token, ts},Map ≤512,淘汰最早)——
  const replyTokens = new Map<string, { token: string; ts: number }>();
  function rememberReply(target: string, token: string): void {
    if (!token) return;
    replyTokens.set(target, { token, ts: Date.now() });
    if (replyTokens.size > 512) replyTokens.delete(replyTokens.keys().next().value as string);
  }

  // —— 出站:被动 reply 优先(60s 窗口),否则 push ——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`line: bad target "${target}" (want dm:<userId>|group:<groupId>)`);
    const out = api.redact(text).text;
    const pending = replyTokens.get(target);
    const fresh = pending !== undefined && Date.now() - pending.ts < REPLY_WINDOW_MS;
    const url = fresh ? "https://api.line.me/v2/bot/message/reply" : "https://api.line.me/v2/bot/message/push";
    const body =
      fresh && pending !== undefined
        ? { replyToken: pending.token, messages: [{ type: "text", text: out }] }
        : { to: id, messages: [{ type: "text", text: out }] };
    const r = await doFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${channelAccessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (fresh) replyTokens.delete(target); // replyToken 一次性
    if (!r.ok) throw new Error(`line message: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(issue#128):单形态 send(OutputDoc|string),渲染归渠道自己 ——
  //  line Messaging API 无消息编辑面(reply/push 都改不了已发消息)→ OutputDoc 整份渲染后发新消息
  //  (整份重发=无编辑面的既定降级路径:不存消息句柄、不改旧消息)。
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告并入同一 live 文档,不散发);
  //  turn 错误态显式渲染不空卡;出站失败必抛(复用 deliverText,不吞)=投递未确认,claim 释放重试防重复投递。
  const reportSections = new Map<string, string[]>();

  /** #25 footer 原料(OutputDoc.context / ChatTurnContext 同词表);缺位字段=这条事实不存在。 */
  type FooterCtx = { model?: string; alias?: string; ticketId?: string; tokensIn?: number; tokensOut?: number; costCny?: number };

  /** #25 footer 原料 → 一行小字;缺位字段不写,无原料返空串(= 不渲染 footer)。 */
  function footerOf(c?: FooterCtx): string {
    const seg: string[] = [];
    if (c?.model) seg.push(`模型 ${c.model}${c.alias ? ` (${c.alias})` : ""}`);
    else if (c?.alias) seg.push(`别名 ${c.alias}`);
    if (c?.ticketId) seg.push(`票 ${c.ticketId}`);
    if (c?.tokensIn != null || c?.tokensOut != null) seg.push(`上下 ${c.tokensIn ?? "?"}→${c.tokensOut ?? "?"}`);
    if (c?.costCny != null) seg.push(`¥${c.costCny.toFixed(4)}`);
    return seg.length ? `— ${seg.join(" · ")}` : "";
  }

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,不静默。 */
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
          for (const row of b.rows) lines.push(row.join(" | "));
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
    // #25 footer:正文最后一行(错误行之后),走同一次 api.redact;无原料不渲染。
    const footer = footerOf(doc.context ?? ctx);
    if (footer) parts.push(footer);
    return api.redact(parts.join("\n\n")).text;
  }

  /** 整份文档出站:无消息编辑面 → 渲染后发新消息(整份重发由 deliverText 抛出失败,不吞)。 */
  async function deliverDoc(target: string, doc: OutputDoc, ctx?: FooterCtx): Promise<void> {
    await deliverText(target, renderDoc(doc, ctx));
  }

  /** api.channel 单形态 send:纯文本直发;OutputDoc 走 deliverDoc。 */
  async function sendOutput(target: string, output: OutputDoc | string, opts?: { sessionKey?: string; context?: FooterCtx }): Promise<void> {
    if (typeof output === "string") {
      const footer = footerOf(opts?.context);
      await deliverText(target, footer ? `${output}\n\n${footer}` : output);
      return;
    }
    await deliverDoc(target, output, opts?.context);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "line:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`line worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "line",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;Messaging API 无消息编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const raw: unknown = e.raw;
      if (raw && typeof raw === "object" && "userId" in raw && typeof raw.userId === "string" && raw.userId) {
        return { provider: "line", external_id: raw.userId };
      }
      return null;
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: (at > 0 ? t.slice(0, at) : "") === "group" ? ("group" as const) : ("dm" as const), id: t.slice(at + 1) };
    },
    capabilities: ["dm", "group"],
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  // —— 幂等去重:event.message.id(Map ≤512,淘汰最早)——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  async function dispatch(ev: LineEvent): Promise<void> {
    if (ev.type !== "message" || ev.message?.type !== "text") return;
    const src = ev.source ?? {};
    const userId = typeof src.userId === "string" ? src.userId : "";
    const body = ev.message.text;
    if (!userId || typeof body !== "string" || !body.trim()) return;
    const groupId = typeof src.groupId === "string" && src.groupId ? src.groupId : typeof src.roomId === "string" ? src.roomId : "";
    const target = groupId ? `group:${groupId}` : `dm:${userId}`;
    rememberReply(target, typeof ev.replyToken === "string" ? ev.replyToken : "");
    let text = body;
    if (groupId) {
      // 群聊:不发配对码(防刷屏);仅触发词命中才 ingest
      const wordHit = triggerWords.some((w) => !!w && text.includes(w));
      if (!wordHit) return;
      text = stripTriggers(text);
      if (!text) return;
    } else {
      const deny = await gate("line", userId);
      if (deny) {
        await deliverText(target, deny).catch((e) => api.log(`line 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
    }
    await ingest({
      target,
      user: userId,
      text,
      raw: { userId, groupId, roomId: src.roomId ?? "" },
    });
  }

  api.http({
    method: "POST",
    path: "webhook",
    handler: async (req, res) => {
      const rawBody = await readBody(req as unknown as RawReq);
      const got = header(req as unknown as RawReq, "x-line-signature");
      const expected = createHmac("sha256", channelSecret).update(rawBody, "utf8").digest("base64");
      const a = Buffer.from(got, "utf8");
      const b = Buffer.from(expected, "utf8");
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return true;
      }
      let payload: LineWebhook;
      try {
        payload = JSON.parse(rawBody) as LineWebhook;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid payload" }));
        return true;
      }
      for (const ev of payload.events ?? []) {
        const id = ev.message?.id ?? `${ev.source?.userId}|${ev.timestamp}|${ev.message?.text}`;
        if (!markSeen(id)) continue; // 重放不重复 ingest
        await dispatch(ev).catch((e) => api.log(`line dispatch: ${e instanceof Error ? e.message : e}`));
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return true;
    },
  });

  api.onStop(async () => {
    seenIds.clear();
    replyTokens.clear();
    bindCache.clear();
  });
}
