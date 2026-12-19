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
    { name: "X_BEARER_TOKEN", scope: "private", required: true, secret: true, desc: "OAuth2 user context Bearer 令牌(dm.read/dm.write)" },
    { name: "X_WEBHOOK_AUTH_TOKEN", scope: "private", required: true, secret: true, desc: "Account Activity webhook 验签令牌" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface XConfig {
  /** X API v2 根;缺省 https://api.x.com/2。 */
  api_base?: string;
  /** 本机账号 id;自己发出的 DM 事件忽略不 ingest。 */
  account_id?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私信)。 */
  allow_users?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface XMessageCreate {
  sender_id?: unknown;
  message_data?: { text?: unknown };
}

interface XEvent {
  id?: unknown;
  type?: unknown;
  message_create?: XMessageCreate;
}

interface XPayload {
  direct_message_events?: XEvent[];
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * x 渠道插件:X/Twitter 官方 API v2 私信(Account Activity webhook 入站 + DM REST 出站)。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/x.ts", "name": "x", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(Account Activity webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "account_id": "90001", "allow_users": ["1001"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set x:X_BEARER_TOKEN <值>
 *   (webhook 验签再 set x:X_WEBHOOK_AUTH_TOKEN;daemon 受信面再 set x:COSPI_TOKEN,不配读 <stateDir>/daemon.secret);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - CRC 挑战(GET):响应 {response_token: `sha256=` + base64(hmac_sha256(webhook_auth_token, crc_token))},
 *   按官方 Account Activity CRC 规范。
 * - 验签(POST):X-Twitter-Webhooks-Signature 必须等于 `sha256=` + hex(hmac_sha256(webhook_auth_token, rawBody)),
 *   timingSafeEqual 恒时比较,缺失/不符一律 401。
 * - 解析 direct_message_events[](仅 type=message_create):message_create.message_data.text 正文、
 *   message_create.sender_id 发信人;account_id(本机账号)发出的事件一律忽略;event id 去重幂等
 *   (Map ≤512,超出淘汰最早项),webhook 重发不重复入库。
 * - target 形态仅 `dm:<sender_id>`(私信,capabilities ["dm"]);resolveTarget 无状态前缀解析。
 * - 陌生人拦截 + Pairing 认领(公共小段):先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"x", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术(经 send 出站);
 *   daemon 不可达 fail-closed 拒绝。
 * - 出站:POST <api_base>/dm_conversations/with/<participant_id>/messages,body {text: api.redact(text).text},
 *   authorization `Bearer <bearer_token>`,超时 AbortSignal.timeout。
 * - 生命周期:onStop 清幂等/绑定缓存,零悬空句柄。
 *
 * 边界说明:只做私信收发(DM),不做推文/时间线/关注面;入站依赖 Account Activity webhook,
 * CRC 挑战与验签密钥均来自开发者门户的 webhook 配置。
 */
export default function setup(api: PluginApi, config: XConfig): void {
  const bearerToken = api.env.require("X_BEARER_TOKEN"); // 私键 x:X_BEARER_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  const webhookAuthToken = api.env.require("X_WEBHOOK_AUTH_TOKEN"); // 私键 x:X_WEBHOOK_AUTH_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const apiBase = (config.api_base ?? "https://api.x.com/2").replace(/\/+$/, "");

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
        api.log(`x 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`x 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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

  /** Account Activity 验签:`sha256=` + hex(hmac_sha256(webhook_auth_token, rawBody)),恒时比较。 */
  function sigOk(got: string, rawBody: string): boolean {
    const want = `sha256=${createHmac("sha256", webhookAuthToken).update(rawBody, "utf8").digest("hex")}`;
    const a = Buffer.from(got, "utf8");
    const b = Buffer.from(want, "utf8");
    return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  }

  // —— 出站:DM REST ——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`x: bad target "${target}" (want dm:<user_id>)`);
    const r = await doFetch(`${apiBase}/dm_conversations/with/${id}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: api.redact(text).text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`x send: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  本平台(X DM REST 出站)无消息编辑面 → 整份文档渲染后发新消息(同 (target,sessionKey) 后续快照=新消息承载最新整份文档)。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const reportSections = new Map<string, string[]>();

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,不静默。 */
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

  /** 整份文档出站:无编辑面 → 渲染后发新消息(投递未确认即抛,交渠道重试)。 */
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
    const prefix = "x:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`x worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "x",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;X DM REST 无编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const id = (e.raw as { sender_id?: unknown } | undefined)?.sender_id;
      return id === undefined || id === null ? null : { provider: "x", external_id: String(id) };
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: "dm" as const, id: at > 0 ? t.slice(at + 1) : t };
    },
    capabilities: ["dm"],
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  // —— 幂等去重:event id(Map ≤512,淘汰最早)——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  api.http({
    method: "GET",
    path: "webhook",
    handler: async (_req, res, url) => {
      const crc = url.searchParams.get("crc_token") ?? "";
      const response_token = `sha256=${createHmac("sha256", webhookAuthToken).update(crc, "utf8").digest("base64")}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ response_token }));
      return true;
    },
  });

  api.http({
    method: "POST",
    path: "webhook",
    handler: async (req, res) => {
      const rawReq = req as unknown as RawReq;
      const rawBody = await readBody(rawReq);
      const got = header(rawReq, "x-twitter-webhooks-signature");
      if (!sigOk(got, rawBody)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return true;
      }
      let payload: XPayload;
      try {
        payload = JSON.parse(rawBody) as XPayload;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid payload" }));
        return true;
      }
      for (const ev of payload.direct_message_events ?? []) {
        if (ev.type !== "message_create") continue;
        const mc = ev.message_create;
        const sender = mc?.sender_id === undefined || mc?.sender_id === null ? "" : String(mc.sender_id);
        const text = typeof mc?.message_data?.text === "string" ? mc.message_data.text : "";
        if (!sender || !text.trim()) continue;
        if (config.account_id && sender === config.account_id) continue; // 本机账号自己发的忽略
        if (!markSeen(String(ev.id ?? `${sender}|${text}`))) continue; // 重放不重复 ingest
        const deny = await gate("x", sender);
        if (deny) {
          await deliverText(`dm:${sender}`, deny).catch((e) => api.log(`x 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
          continue;
        }
        await ingest({ target: `dm:${sender}`, user: sender, text, raw: { sender_id: sender, event_id: ev.id } });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return true;
    },
  });

  api.onStop(async () => {
    seenIds.clear();
    bindCache.clear();
  });
}
