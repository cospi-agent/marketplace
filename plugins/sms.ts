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
    { name: "SMS_AUTH_TOKEN", scope: "private", required: true, secret: true, desc: "Twilio Auth Token(验签与 REST 鉴权)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface SmsConfig {
  /** Twilio Account SID(发消息路径段与 Basic 鉴权用户名,登记写明文 id)。 */
  account_sid: string;
  /** 出站短信主叫号码(登记写明文号码)。 */
  from_number: string;
  /** Twilio 兼容 REST 根;缺省 https://api.twilio.com/2010-04-01。 */
  api_base?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私信)。 */
  allow_users?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * sms 渠道插件:Twilio 兼容短信入站(webhook form 载荷 + X-Twilio-Signature 验签)+ Messages.json 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/sms.ts", "name": "sms", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(Twilio 兼容 webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "account_sid": "ACxxxx", "from_number": "+15550001111",
 *                 "allow_users": ["+15550002222"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set sms:SMS_AUTH_TOKEN <值>
 *   (daemon 受信面再 set sms:COSPI_TOKEN,不配读 <stateDir>/daemon.secret);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 验签:X-Twilio-Signature 必须等于 base64(hmac_sha1(auth_token, <完整请求 URL> +
 *   按参数名字典序拼接的 POST 参数 K+V)),timingSafeEqual 恒时比较,缺失/不符一律 401;
 *   完整请求 URL 由入站 req 的 URL 原样取(daemon 转发须保留原始公网 URL,否则验签不匹配)。
 * - 幂等:同 MessageSid 只 ingest 一次(Map ≤512,超出淘汰最早项);webhook 重发不重复入库。
 * - target 形态仅 `dm:<From>`(短信无群聊,capabilities ["dm"]);resolveTarget 无状态前缀解析。
 * - 陌生人拦截 + Pairing 认领(公共小段):先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"sms", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。
 * - 入站应答一律 200 空 TwiML(`<Response></Response>`,text/xml);出站回复一律走 REST
 *   (Messages.json)而不是 TwiML `<Message>`——TwiML 回复只随 webhook 生效、无法主动触达,
 *   统一 REST 出站便于脱敏与重试。
 * - 出站:POST <api_base>/<account_sid>/Messages.json,Basic 鉴权 account_sid:auth_token,
 *   form 载荷 To/From/Body,Body 一律 api.redact 后再进网络 body;超时 AbortSignal.timeout(10s)。
 * - 生命周期:onStop 清幂等/绑定缓存,零悬空句柄。
 *
 * 边界说明:只做 Twilio 兼容短信收发(MMS/状态回执/彩信不处理);不做 TwiML 语音与号码购买面。
 */
export default function setup(api: PluginApi, config: SmsConfig): void {
  if (!config?.account_sid || !config?.from_number) {
    throw new Error("sms: account_sid/from_number 必填");
  }
  const authToken = api.env.require("SMS_AUTH_TOKEN"); // 私键 sms:SMS_AUTH_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const apiBase = (config.api_base ?? "https://api.twilio.com/2010-04-01").replace(/\/+$/, "");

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
        api.log(`sms 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`sms 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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

  /** Twilio 签名材料:完整请求 URL + POST 参数按名字典序拼接 K+V。 */
  function twilioSignature(fullUrl: string, params: URLSearchParams): string {
    let material = fullUrl;
    const entries = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [k, v] of entries) material += k + v;
    return createHmac("sha1", authToken).update(material, "utf8").digest("base64");
  }
  function sigOk(got: string, want: string): boolean {
    const a = Buffer.from(got, "utf8");
    const b = Buffer.from(want, "utf8");
    return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  }

  // —— 出站:REST Messages.json(不用 TwiML 回复)——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`sms: bad target "${target}" (want dm:<phone>)`);
    const auth = Buffer.from(`${config.account_sid}:${authToken}`, "utf8").toString("base64");
    const r = await doFetch(`${apiBase}/${config.account_sid}/Messages.json`, {
      method: "POST",
      headers: { authorization: `Basic ${auth}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: id, From: config.from_number, Body: api.redact(text).text }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`sms Messages.json: HTTP ${r.status}`);
  }

  // —— 富卡片(issue#23/cospi#86):toolTrace 结构化渲染(旧字符串行渲染取消)+ live 卡语义
  //  (同 (target,sessionKey) 后续卡=更新帧)。本平台(Twilio Messages REST 出站)无消息更新 API → 更新帧降级发新消息(不就地替换)。
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告=一张卡多段,不散卡);turn 错误态显式渲染不空卡;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。——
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

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,不静默(渲染归渠道自己)。 */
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
    // #25 footer:正文最后一行(错误行之后),走同一次 api.redact;无原料不渲染。
    const footer = footerOf(doc.context ?? ctx);
    if (footer) parts.push(footer);
    return api.redact(parts.join("\n\n")).text;
  }

  /** 整份文档出站:本平台无消息编辑面 → 渲染后发新消息(不就地替换)。失败抛错交渠道重试。 */
  async function deliverDoc(target: string, doc: OutputDoc, ctx?: FooterCtx): Promise<void> {
    await deliverText(target, renderDoc(doc, ctx));
  }

  /** api.channel 单形态 send:纯文本直发;整份 OutputDoc 渲染后发(核心已折叠+合并,这里不重造节流)。 */
  async function sendOutput(target: string, output: OutputDoc | string, opts?: { sessionKey?: string; context?: FooterCtx }): Promise<void> {
    if (typeof output === "string") {
      const footer = footerOf(opts?.context);
      await deliverText(target, footer ? `${output}\n\n${footer}` : output);
      return;
    }
    await deliverDoc(target, output, opts?.context);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "sms:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`sms worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "sms",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;无消息编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const from = (e.raw as { from?: unknown } | undefined)?.from;
      return typeof from === "string" && from ? { provider: "sms", external_id: from } : null;
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: "dm" as const, id: at > 0 ? t.slice(at + 1) : t };
    },
    capabilities: ["dm"],
    // 无消息编辑面(Twilio 无消息更新面)→ 不实现 stream;整份文档按纯文本 send 降级。
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  // —— 幂等去重:MessageSid(Map ≤512,淘汰最早)——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  api.http({
    method: "POST",
    path: "sms",
    handler: async (req, res, url) => {
      const rawReq = req as unknown as RawReq;
      const rawBody = await readBody(rawReq);
      const params = new URLSearchParams(rawBody);
      const got = header(rawReq, "x-twilio-signature");
      const expected = twilioSignature(url.href, params);
      if (!sigOk(got, expected)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return true;
      }
      const from = params.get("From") ?? "";
      const body = params.get("Body") ?? "";
      const sid = params.get("MessageSid") ?? "";
      if (!from || !body.trim()) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid payload" }));
        return true;
      }
      if (!markSeen(sid || `${from}|${body}`)) {
        // webhook 重发:不重复 ingest,仍按契约回空 TwiML
        res.writeHead(200, { "content-type": "text/xml" });
        res.end("<Response></Response>");
        return true;
      }
      const deny = await gate("sms", from);
      if (deny) {
        await deliverText(`dm:${from}`, deny).catch((e) => api.log(`sms 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
      } else {
        await ingest({ target: `dm:${from}`, user: from, text: body, raw: { from, message_sid: sid } });
      }
      res.writeHead(200, { "content-type": "text/xml" });
      res.end("<Response></Response>");
      return true;
    },
  });

  api.onStop(async () => {
    seenIds.clear();
    bindCache.clear();
  });
}
