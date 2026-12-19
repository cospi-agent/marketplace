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
    { name: "WHATSAPP_TOKEN", scope: "private", required: true, secret: true, desc: "Cloud API 凭据(token,出站)" },
    { name: "WHATSAPP_VERIFY_TOKEN", scope: "private", required: true, secret: true, desc: "webhook 校验令牌(verify_token)" },
    { name: "WHATSAPP_APP_SECRET", scope: "private", required: false, secret: true, desc: "webhook 验签 App Secret" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface WhatsAppConfig {
  /** WhatsApp Business 电话号码 id(发消息路径段,登记写明文 id)。 */
  phone_number_id: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface WaText {
  body?: string;
}

interface WaContext {
  group?: { id?: string };
}

interface WaMessage {
  id?: string;
  from?: string;
  type?: string;
  timestamp?: string;
  text?: WaText;
  context?: WaContext;
}

interface WaValue {
  messages?: WaMessage[];
  statuses?: unknown[];
}

interface WaEntry {
  changes?: { value?: WaValue }[];
}

interface WaPayload {
  entry?: WaEntry[];
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * WhatsApp 渠道插件:官方 WhatsApp Business Cloud API 入站(webhook)+ /messages 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/whatsapp.ts", "name": "whatsapp", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(Cloud API webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "phone_number_id": "1234567890",
 *                 "allow_users": ["8613800000000"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set whatsapp:WHATSAPP_TOKEN <值>
 *   (webhook 校验再 set whatsapp:WHATSAPP_VERIFY_TOKEN,验签可选 whatsapp:WHATSAPP_APP_SECRET);
 *   私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - target 形态 `dm:<wa_id>` / `group:<group_id>`:群聊按 Cloud API 消息上下文的群 id
 *   (messages[].context.group.id)取 group,否则按发信人 wa_id 取 dm;resolveTarget 无状态前缀解析。
 * - 入站 webhook 双路由:GET "webhook" 为官方校验回显(hub.mode=subscribe 且 hub.verify_token
 *   等于 verify_token → 200 原样回 hub.challenge;否则 403,fail-closed);POST "webhook" 收事件。
 * - 验签:配置 app_secret 时必须带 X-Hub-Signature-256 = `sha256=<hex(hmac_sha256(app_secret, rawBody))>`,
 *   timingSafeEqual 恒时比较,缺失/不符一律 401。
 * - 幂等:同 message id 只 ingest 一次(Map ≤512,超出淘汰最早项);status 回执(value.statuses)忽略。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"whatsapp", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏),仅触发词命中才 ingest(剥词后入库)。
 * - 出站:POST graph.facebook.com/v19.0/<phone_number_id>/messages,authorization `Bearer <token>`;
 *   文本一律 api.redact 后再进网络 body;网络面可注入(cfg.fetch 缺省 globalThis.fetch),
 *   出站超时 AbortSignal.timeout。
 * - 与 OpenClaw 同类实现的差异:OpenClaw 的 whatsapp 渠道走 Baileys 多设备私有协议(登录即账号
 *   本体、需常驻 WebSocket);本插件受零重依赖约束,走官方 Cloud API(企业号 + 电话号码 id),
 *   只做 HTTP webhook 收发,无 SDK、无私有协议。
 */
export default function setup(api: PluginApi, config: WhatsAppConfig): void {
  const token = api.env.require("WHATSAPP_TOKEN"); // 私键 whatsapp:WHATSAPP_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  const verifyToken = api.env.require("WHATSAPP_VERIFY_TOKEN");
  const appSecret = api.env.get("WHATSAPP_APP_SECRET");
  if (!config?.phone_number_id) {
    throw new Error("whatsapp: phone_number_id 必填");
  }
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
        api.log(`whatsapp 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`whatsapp 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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

  // —— 出站 ——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`whatsapp: bad target "${target}" (want dm:<wa_id>|group:<group_id>)`);
    const r = await doFetch(`https://graph.facebook.com/v19.0/${config.phone_number_id}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ to: id, type: "text", text: { body: api.redact(text).text } }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`whatsapp send: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  Graph API 文本消息无编辑端点 → 整份文档渲染后发新消息(同 (target,sessionKey) 后续快照=新消息承载最新整份文档)。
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

  /** 整份文档出站:无编辑面 → 渲染后发新消息(HTTP 失败原样抛=投递未确认)。 */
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
    const prefix = "whatsapp:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`whatsapp worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "whatsapp",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;Graph API 无编辑端点 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const raw: unknown = e.raw;
      if (raw && typeof raw === "object" && "from" in raw && typeof raw.from === "string" && raw.from) {
        return { provider: "whatsapp", external_id: raw.from };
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

  // —— 幂等去重:message id(Map ≤512,淘汰最早)——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  async function dispatch(msg: WaMessage): Promise<void> {
    const from = typeof msg.from === "string" ? msg.from : "";
    const body = msg.text?.body;
    if (!from || typeof body !== "string" || !body.trim()) return;
    let text = body;
    const groupId = typeof msg.context?.group?.id === "string" ? msg.context.group.id : "";
    const target = groupId ? `group:${groupId}` : `dm:${from}`;
    if (groupId) {
      // 群聊:不发配对码(防刷屏);仅触发词命中才 ingest
      const wordHit = triggerWords.some((w) => !!w && text.includes(w));
      if (!wordHit) return;
      text = stripTriggers(text);
      if (!text) return;
    } else {
      const deny = await gate("whatsapp", from);
      if (deny) {
        await deliverText(target, deny).catch((e) => api.log(`whatsapp 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
    }
    await ingest({
      target,
      user: from,
      text,
      raw: { from, group_id: groupId },
    });
  }

  api.http({
    method: "GET",
    path: "webhook",
    handler: async (req, res, url) => {
      const mode = url.searchParams.get("hub.mode") ?? "";
      const verify = url.searchParams.get("hub.verify_token") ?? "";
      const challenge = url.searchParams.get("hub.challenge") ?? "";
      if (mode === "subscribe" && verify === verifyToken) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(challenge);
        return true;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "forbidden" }));
      return true;
    },
  });

  api.http({
    method: "POST",
    path: "webhook",
    handler: async (req, res) => {
      const rawBody = await readBody(req as unknown as RawReq);
      if (appSecret) {
        const got = header(req as unknown as RawReq, "x-hub-signature-256");
        const expected = `sha256=${createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex")}`;
        const a = Buffer.from(got, "utf8");
        const b = Buffer.from(expected, "utf8");
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
          return true;
        }
      }
      let payload: WaPayload;
      try {
        payload = JSON.parse(rawBody) as WaPayload;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid payload" }));
        return true;
      }
      for (const entry of payload.entry ?? []) {
        for (const change of entry.changes ?? []) {
          const value = change.value;
          if (!value) continue;
          if (Array.isArray(value.statuses) && value.statuses.length > 0) continue; // status 回执忽略
          for (const m of value.messages ?? []) {
            const key = m.id ?? `${m.from}|${m.timestamp}|${m.text?.body}`;
            if (!markSeen(key)) continue; // 重放不重复 ingest
            await dispatch(m).catch((e) => api.log(`whatsapp dispatch: ${e instanceof Error ? e.message : e}`));
          }
        }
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
