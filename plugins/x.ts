import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChannelCard, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.5",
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
  async function send(target: string, text: string): Promise<void> {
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

  // —— 富卡片(issue#23/cospi#86):toolTrace 结构化渲染(旧字符串行渲染取消)+ live 卡语义
  //  (同 (target,sessionKey) 后续卡=更新帧)。本平台(X DM REST 出站)无消息更新 API → 更新帧降级发新消息(不就地替换)。
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告=一张卡多段,不散卡);turn 错误态显式渲染不空卡;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。——
  const reportSections = new Map<string, string[]>();

  function renderCard(card: ChannelCard): string {
    const head = card.kind === "error" ? "[执行出错]" : card.kind === "final" ? "[任务完成]" : "[任务进行中]";
    const lines = [`${head}${card.footer ? ` ${card.footer}` : ""}`];
    if (card.body) lines.push(card.body);
    for (const l of card.progressLines ?? []) lines.push(`· ${l}`);
    // 结构化遍历(旧正则反解析作废);durationMs=null 不伪 0(未知时长不显示毫秒)。
    for (const t of card.toolTrace ?? []) lines.push(`${t.ok ? "✓" : "✗"} ${t.tool}${t.durationMs === null ? "" : ` ${t.durationMs}ms`}`);
    if (card.error) lines.push(`⚠ ${card.error.kind}: ${card.error.message}`);
    return api.redact(lines.join("\n")).text;
  }

  /** 富卡片出站:渲染后经既有 send 投递;本平台无消息更新 API → live 卡更新帧降级=新消息(不就地替换)。失败抛错交渠道重试。 */
  async function sendCardTo(target: string, card: ChannelCard): Promise<void> {
    await send(target, renderCard(card));
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "x:";
    const target = ev.sessionKey.startsWith(prefix) ? ev.sessionKey.slice(prefix.length) : "";
    if (!target) return; // 无归属不派发=退回独立卡(宿主侧既有行为,不回归)
    const sections = reportSections.get(ev.sessionKey) ?? [];
    sections.push(ev.body);
    reportSections.set(ev.sessionKey, sections);
    if (reportSections.size > 256) reportSections.delete(reportSections.keys().next().value as string);
    void sendCardTo(target, {
      kind: ev.ok ? "final" : "error",
      body: sections.join("\n\n"),
      sessionKey: ev.sessionKey,
      progressLines: [],
      toolTrace: [],
      ...(ev.error ? { error: ev.error } : {}),
      footer: ev.ticketId,
    }).catch((e) => api.log(`x worker-report 并卡失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "x",
    resolveSender: (e) => {
      const id = (e.raw as { sender_id?: unknown } | undefined)?.sender_id;
      return id === undefined || id === null ? null : { provider: "x", external_id: String(id) };
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: "dm" as const, id: at > 0 ? t.slice(at + 1) : t };
    },
    capabilities: ["dm"],
    send,
    sendCard: sendCardTo,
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
          await send(`dm:${sender}`, deny).catch((e) => api.log(`x 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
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
