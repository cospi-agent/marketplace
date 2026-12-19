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
    { name: "SLACK_BOT_TOKEN", scope: "private", required: true, secret: true, desc: "Bot Token(Events 订阅与出站)" },
    { name: "SLACK_SIGNING_SECRET", scope: "private", required: true, secret: true, desc: "请求签名密钥(signing_secret,验签)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface SlackConfig {
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface SlackEvent {
  type?: unknown;
  user?: unknown;
  channel?: unknown;
  channel_type?: unknown;
  text?: unknown;
  bot_id?: unknown;
  subtype?: unknown;
  ts?: unknown;
  event_ts?: unknown;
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

/**
 * slack 渠道插件:Events API(HTTP 入站)+ chat.postMessage 出站。
 * Socket Mode 明确非目标:只走公网 Events API URL(签名验真),不做 ws 长连接。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/slack.ts", "name": "slack", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(Events API webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "allow_users": ["U123"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set slack:SLACK_BOT_TOKEN <值>
 *   (验签再 set slack:SLACK_SIGNING_SECRET);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 验签:X-Slack-Signature 必须等于 v0=hex(hmac_sha256(signing_secret, `v0:${X-Slack-Request-Timestamp}:${rawBody}`)),
 *   timingSafeEqual 恒时比较,且 |now-ts| ≤ 300s,失败一律 401(防重放)。
 * - url_verification → 200 {challenge};event_callback 处理完 200 {}。
 * - target 形态 `dm:<channel>`(channel_type==="im")/ `group:<channel>`(其余);resolveTarget
 *   无状态前缀解析。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"slack", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏),仅 subtype=="app_mention" 或触发词命中才 ingest
 *   (剥触发词);bot_id 存在(机器人自己/他机器人)一律忽略。
 * - 出站文本一律 api.redact 后再进网络 body;网络面可注入(cfg.fetch),出站超时 AbortSignal.timeout。
 * - 消息级去重(markSeen 幂等):去重键取稳定唯一者——event_id,缺失退化 event_ts+ts(至少其一存在);
 *   键透传进 raw.event_id。seen 表 Map ≤512(淘汰最早);已见过的键重放 → 正常 200 {} 应答但零重复 ingest。
 * - 绑定缓存 Map ≤512(超出淘汰最早项);onStop 清缓存并停后续入站,零悬空句柄。
 */
export default function setup(api: PluginApi, config: SlackConfig): void {
  const botToken = api.env.require("SLACK_BOT_TOKEN"); // 私键 slack:SLACK_BOT_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  const signingSecret = api.env.require("SLACK_SIGNING_SECRET");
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
        api.log(`slack 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`slack 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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

  // —— 出站 ——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`slack: bad target "${target}" (want dm:<channel>|group:<channel>)`);
    const r = await doFetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: id, text: api.redact(text).text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`slack chat.postMessage: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  同 (target,sessionKey) 的后续文档=同一张 live 文档整份替换:chat.update 就地替换;更新失败/无句柄即降级新消息。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const liveCards = new Map<string, { target: string; ts: string }>();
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

  /** 整份文档出站:同 (target,sessionKey) 复用同一消息就地替换(chat.update);更新失败/无句柄 → 降级新消息。 */
  async function deliverDoc(target: string, doc: OutputDoc, sessionKey?: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`slack: bad target "${target}" (want dm:<channel>|group:<channel>)`);
    const text = renderDoc(doc);
    const key = sessionKey ?? doc.sessionKey ?? target;
    const prev = liveCards.get(key);
    if (prev && prev.target === target) {
      const r = await doFetch("https://slack.com/api/chat.update", {
        method: "POST",
        headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ channel: id, ts: prev.ts, text }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) return; // 整份替换落定
    }
    const r = await doFetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: id, text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`slack deliver: HTTP ${r.status}`);
    const raw: unknown = await r.json();
    let ts: string | undefined;
    if (raw && typeof raw === "object" && "ts" in raw) {
      const v: unknown = raw.ts;
      if (typeof v === "string" && v) ts = v;
    }
    if (ts !== undefined) {
      liveCards.set(key, { target, ts });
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

  /** 实时面(#128/#129):只吃整份快照(核心已折叠+按节拍合并,这里不重造节流);每个快照整份替换同一消息。 */
  async function streamDocs(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string }): Promise<void> {
    for await (const doc of snapshots) await deliverDoc(target, doc, opts?.sessionKey);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "slack:";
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
    void deliverDoc(target, doc, ev.sessionKey).catch((e) => api.log(`slack worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "slack",
    resolveSender: (e) => {
      const id = (e.raw as { user?: unknown } | undefined)?.user;
      return id === undefined || id === null ? null : { provider: "slack", external_id: String(id) };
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

  /** 剥触发词(群聊命中后入库前的文本整理)。 */
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 消息级去重(markSeen):键=event_id(稳定唯一),缺失退化 event_ts+ts;Map ≤512 淘汰最早 ——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  let stopped = false;

  // —— 入站(event_callback.message)——
  async function onEvent(event: SlackEvent, eventId: string): Promise<void> {
    if (stopped) return;
    if (event.type !== "message") return;
    if (event.bot_id !== undefined && event.bot_id !== null) return; // 机器人消息忽略
    const userRaw = event.user;
    const channelRaw = event.channel;
    if (userRaw === undefined || userRaw === null || channelRaw === undefined || channelRaw === null) return;
    let text = typeof event.text === "string" ? event.text : "";
    if (!text.trim()) return;
    const externalId = String(userRaw);
    const channel = String(channelRaw);
    const raw = { event_id: eventId, user: userRaw, channel: channelRaw, channel_type: event.channel_type, subtype: event.subtype };
    if (event.channel_type === "im") {
      const deny = await gate("slack", externalId);
      if (deny) {
        await deliverText(`dm:${channel}`, deny).catch((e) => api.log(`slack 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
      await ingest({ target: `dm:${channel}`, user: externalId, text, raw });
      return;
    }
    // 群聊:不发配对码(防刷屏);仅 app_mention 或触发词命中才 ingest(剥触发词)
    const wordHit = triggerWords.some((w) => !!w && text.includes(w));
    if (event.subtype !== "app_mention" && !wordHit) return;
    text = stripTriggers(text);
    if (!text) return;
    await ingest({ target: `group:${channel}`, user: externalId, text, raw });
  }

  api.http({
    method: "POST",
    path: "events",
    handler: async (req, res) => {
      const rawReq = req as unknown as RawReq;
      const rawBody = await readBody(rawReq);
      const ts = header(rawReq, "x-slack-request-timestamp");
      const sig = header(rawReq, "x-slack-signature");
      const computed = Buffer.from(`v0=${createHmac("sha256", signingSecret).update(`v0:${ts}:${rawBody}`).digest("hex")}`, "utf8");
      const got = Buffer.from(sig, "utf8");
      const tsNum = Number(ts);
      const fresh = Number.isFinite(tsNum) && Math.abs(Math.floor(Date.now() / 1000) - tsNum) <= 300;
      if (!fresh || computed.length !== got.length || !timingSafeEqual(computed, got)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid signature" }));
        return true;
      }
      let body: { type?: string; challenge?: unknown; event_id?: unknown; event?: SlackEvent };
      try {
        body = JSON.parse(rawBody) as { type?: string; challenge?: unknown; event_id?: unknown; event?: SlackEvent };
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid JSON body" }));
        return true;
      }
      if (body.type === "url_verification") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge: body.challenge ?? "" }));
        return true;
      }
      if (body.type === "event_callback" && body.event) {
        // 去重键=event_id,缺失退化 event_ts+ts;键透传 raw.event_id。已见键重放:200 {} 照回、零重复 ingest
        const ev = body.event;
        const a = ev.event_ts === undefined || ev.event_ts === null || ev.event_ts === "" ? "" : String(ev.event_ts);
        const b = ev.ts === undefined || ev.ts === null || ev.ts === "" ? "" : String(ev.ts);
        const fallback = a || b ? `${a}+${b}` : "";
        const key = body.event_id === undefined || body.event_id === null || body.event_id === "" ? fallback : String(body.event_id);
        if (!key || markSeen(key)) {
          await onEvent(body.event, key).catch((e) => api.log(`slack event: ${e instanceof Error ? e.message : e}`));
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return true;
    },
  });

  api.onStop(() => {
    stopped = true;
    seenIds.clear();
    bindCache.clear();
  });
}
