import { createPublicKey, verify as cryptoVerify, type JsonWebKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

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

/** 可注入 JWT 验签面(测试零网络/零密钥):返回 {ok, appid}。 */
type TeamsJwtVerifier = (token: string) => Promise<{ ok: boolean; appid?: string }> | { ok: boolean; appid?: string };

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "TEAMS_APP_ID", scope: "private", required: true, desc: "应用(机器人)ID(app_id,验签 aud 与 OAuth client_id)" },
    { name: "TEAMS_APP_PASSWORD", scope: "private", required: true, secret: true, desc: "应用密码(OAuth client_credentials)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface MsTeamsConfig {
  /** 租户(缺省 "botframework" 多租户;可给具体 tenant guid)。 */
  tenant_id?: string;
  /** 可注入 JWT 验签面(测试零密钥);缺省拉 Bot Framework OpenID 公钥集验 RS256 + aud=app_id。 */
  verify_jwt?: TeamsJwtVerifier;
  /** Connector API 基址;缺省 https://smba.trafficmanager.net(可换 https://api.botframework.com)。 */
  api_base?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface TeamsConversation {
  id?: unknown;
  conversationType?: unknown;
  isGroup?: unknown;
  name?: unknown;
}

interface TeamsActivity {
  type?: unknown;
  id?: unknown;
  text?: unknown;
  from?: { id?: unknown; name?: unknown };
  conversation?: TeamsConversation;
  serviceUrl?: unknown;
}

interface TokenCache {
  token: string;
  until: number;
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * msteams 渠道插件:Bot Framework connector(POST /api/messages 入站,JWT 验签面可注入)+
 * OAuth client_credentials + connector REST 出站,零 SDK。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/msteams.ts", "name": "msteams", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(Activity 短请求入站);市场清单 transport=webhook
 *     "config": { "tenant_id": "botframework", "api_base": "https://smba.trafficmanager.net",
 *                 "allow_users": ["29:abc"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set msteams:TEAMS_APP_ID <值>
 *   (应用密码再 set msteams:TEAMS_APP_PASSWORD);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 验签:入站 activity 必须带 Authorization: Bearer <JWT>(可注入 config.verify_jwt;缺省拉
 *   Bot Framework OpenID 公钥集用 node:crypto 验 RS256 + exp + aud=app_id);验签失败/缺失 → 401
 *   (fail-closed,不裸奔)。webhook 重放按去重键 activity.id 幂等(处理即记录,重放不重复处理、
 *   不重复回话术;Map ≤512 淘汰最早)。
 * - 入站只认 activity.type === "message"(from.id、conversation.id、text);其余 activity 只回执
 *   200 {} 不 ingest。target 形态 `dm:<conversation.id>` / `group:<conversation.id>`:
 *   conversation.conversationType === "personal"(缺省回退 isGroup === false)→ dm,groupChat/channel
 *   → group;resolveTarget 无状态前缀解析。external_id=from.id,与 resolveSender 输出一致。
 * - 群聊门控:mention(`<at>…</at>` 标签,剥词)或触发词命中才 ingest(剥词后入库);私聊(DM 会话)
 *   走陌生人拦截 + Pairing 认领(公共小段:allow_users 直通,或 daemon 受信面 /v1/admin/identity
 *   {op:"list"} 里该 {provider:"msteams", external_id} 的 person_id 非空;60s TTL 缓存)。未绑定者
 *   绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达 fail-closed 拒绝。群聊不发配对码。
 * - 出站:先取 OAuth token(client_credentials:POST login.microsoftonline.com/<tenant>/oauth2/v2.0/token,
 *   scope https://api.botframework.com/.default;按 expires_in 缓存、提前 5min 重取),再
 *   POST <api_base>/v3/conversations/<id>/activities {type:"message", text: redact};文本一律
 *   api.redact 后再进网络 body;出站超时 AbortSignal.timeout。
 * - 生命周期:onStop 中止在途 fetch(AbortController)、清 token 缓存与去重/绑定缓存,零悬空句柄。
 *
 * 与 OpenClaw 同类实现的差异:OpenClaw 的 msteams 扩展基于 Bot Framework SDK/全量 connector 面
 * (卡片、附件、会议、频道治理);本插件零 SDK,手写 OAuth + connector REST 最小收发面(纯文本),
 * JWT 验签面可注入以便零密钥测试。
 */
export default function setup(api: PluginApi, config: MsTeamsConfig): void {
  const appId = api.env.require("TEAMS_APP_ID"); // 私键 msteams:TEAMS_APP_ID(缺=装载闸先拦,require 兜底 fail-loud)
  const appPassword = api.env.require("TEAMS_APP_PASSWORD");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const apiBase = (config.api_base ?? "https://smba.trafficmanager.net").replace(/\/+$/, "");
  const tenant = config.tenant_id ?? "botframework";
  const triggerWords = config.trigger_words ?? ["/cospi"];

  // —— 陌生人拦截 + Pairing 认领(公共小段,渠道插件内联同一份;对接内核 claim_code 认领流)——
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
        api.log(`msteams 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`msteams 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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

  const stopCtrl = new AbortController(); // onStop 中止在途 fetch
  function outSignal(ms: number): AbortSignal {
    return AbortSignal.any([stopCtrl.signal, AbortSignal.timeout(ms)]);
  }

  // —— JWT 验签(缺省实现:Bot Framework OpenID 公钥集 RS256 + aud=app_id;可注入 verify_jwt 覆盖)——
  function decodePart(part: string): Record<string, unknown> | null {
    try {
      const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
      return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  async function verifyBotFrameworkJwt(token: string): Promise<{ ok: boolean; appid?: string }> {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return { ok: false };
      const headerJson = decodePart(parts[0]);
      const payload = decodePart(parts[1]);
      if (!headerJson || !payload || headerJson.alg !== "RS256") return { ok: false };
      const meta = await doFetch("https://login.botframework.com/v1/.well-known/openidconfiguration", {
        signal: outSignal(10_000),
      });
      if (!meta.ok) return { ok: false };
      const metaJson = (await meta.json()) as { jwks_uri?: unknown };
      const jwksUri = typeof metaJson.jwks_uri === "string" ? metaJson.jwks_uri : "";
      if (!jwksUri) return { ok: false };
      const r = await doFetch(jwksUri, { signal: outSignal(10_000) });
      if (!r.ok) return { ok: false };
      const data = (await r.json()) as { keys?: Array<Record<string, unknown>> };
      const jwk = (Array.isArray(data.keys) ? data.keys : []).find((k) => !headerJson.kid || k.kid === headerJson.kid);
      if (!jwk) return { ok: false };
      const pub = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
      const sigOk = cryptoVerify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), pub, Buffer.from(parts[2], "base64url"));
      if (!sigOk) return { ok: false };
      const exp = typeof payload.exp === "number" ? payload.exp : 0;
      if (exp && Date.now() / 1000 > exp) return { ok: false };
      const aud = String(payload.aud ?? "").replace(/^api:\/\//, "");
      if (aud !== appId) return { ok: false };
      return { ok: true, appid: String(payload.appid ?? payload.azp ?? aud) };
    } catch {
      return { ok: false };
    }
  }

  function stripTriggers(t: string): string {
    let out = t.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, " "); // mention 标签剥词
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 出站:OAuth client_credentials(expires_in 缓存,提前 5min 重取)+ connector REST ——
  let tokenCache: TokenCache | null = null;
  async function getToken(): Promise<string> {
    if (tokenCache && Date.now() < tokenCache.until) return tokenCache.token;
    const r = await doFetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: appId,
        client_secret: appPassword,
        grant_type: "client_credentials",
        scope: "https://api.botframework.com/.default",
      }).toString(),
      signal: outSignal(15_000),
    });
    if (!r.ok) throw new Error(`msteams OAuth: HTTP ${r.status}`);
    const data = (await r.json()) as { access_token?: unknown; expires_in?: unknown };
    const token = typeof data.access_token === "string" ? data.access_token : "";
    if (!token) throw new Error("msteams OAuth: 缺 access_token");
    const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
    tokenCache = { token, until: Date.now() + Math.max(0, expiresIn - 300) * 1000 };
    return token;
  }

  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const convId = at > 0 ? target.slice(at + 1) : "";
    if (!convId) throw new Error(`msteams: bad target "${target}" (want dm:<conversation.id>|group:<conversation.id>)`);
    const token = await getToken();
    const r = await doFetch(`${apiBase}/v3/conversations/${encodeURIComponent(convId)}/activities`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "message", text: api.redact(text).text }),
      signal: outSignal(30_000),
    });
    if (!r.ok) throw new Error(`msteams activities: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  同 (target,sessionKey) 的后续文档=同一张 live 文档整份替换:Bot Framework activity update
  //  (PUT /v3/conversations/{conv}/activities/{activity})就地替换;更新失败/无句柄即降级新消息。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const liveCards = new Map<string, { target: string; convId: string; activityId: string }>();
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

  /** 整份文档出站:同 (target,sessionKey) 复用同一 activity 就地替换(PUT);更新失败/无句柄 → 降级新消息。 */
  async function deliverDoc(target: string, doc: OutputDoc, sessionKey?: string, ctx?: FooterCtx): Promise<void> {
    const at = target.indexOf(":");
    const convId = at > 0 ? target.slice(at + 1) : "";
    if (!convId) throw new Error(`msteams: bad target "${target}" (want dm:<conversation.id>|group:<conversation.id>)`);
    const text = renderDoc(doc, ctx);
    const key = sessionKey ?? doc.sessionKey ?? target;
    const prev = liveCards.get(key);
    const token = await getToken();
    if (prev && prev.target === target) {
      const r = await doFetch(
        `${apiBase}/v3/conversations/${encodeURIComponent(prev.convId)}/activities/${encodeURIComponent(prev.activityId)}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ type: "message", text }),
          signal: outSignal(30_000),
        },
      );
      if (r.ok) return; // 整份替换落定
    }
    const r = await doFetch(`${apiBase}/v3/conversations/${encodeURIComponent(convId)}/activities`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ type: "message", text }),
      signal: outSignal(30_000),
    });
    if (!r.ok) throw new Error(`msteams deliver: HTTP ${r.status}`);
    const raw: unknown = await r.json();
    let activityId: string | undefined;
    if (raw && typeof raw === "object" && "id" in raw) {
      const v: unknown = raw.id;
      if (typeof v === "string" && v) activityId = v;
    }
    if (activityId !== undefined) {
      liveCards.set(key, { target, convId, activityId });
      if (liveCards.size > 256) liveCards.delete(liveCards.keys().next().value as string);
    }
  }

  /** api.channel 单形态 send:纯文本直发(补 footer);整份 OutputDoc 走 deliverDoc(同会话 upsert)。 */
  async function sendOutput(target: string, output: OutputDoc | string, opts?: { sessionKey?: string; context?: FooterCtx }): Promise<void> {
    if (typeof output === "string") {
      const footer = footerOf(opts?.context); // #25:纯文本回复的 footer 原料只可能来自 opts.context
      await deliverText(target, footer ? `${output}\n\n${footer}` : output);
      return;
    }
    await deliverDoc(target, output, opts?.sessionKey, opts?.context);
  }

  /** 实时面(#128/#129):只吃整份快照(核心已折叠+按节拍合并,这里不重造节流);每个快照整份替换同一 activity。
   *  footer(#25)随快照自身 doc.context 在 renderDoc 里出(终稿快照才带 context),这里不再另拼一份。 */
  async function streamDocs(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string; context?: FooterCtx }): Promise<void> {
    for await (const doc of snapshots) await deliverDoc(target, doc, opts?.sessionKey);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "msteams:";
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
    void deliverDoc(target, doc, ev.sessionKey).catch((e) => api.log(`msteams worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "msteams",
    resolveSender: (e) => {
      const id = (e.raw as { activity?: TeamsActivity } | undefined)?.activity?.from?.id;
      return id === undefined || id === null || id === "" ? null : { provider: "msteams", external_id: String(id) };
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

  // —— 入站处理 ——
  const seen = new Map<string, number>(); // 去重键 activity.id(重放幂等),≤512 淘汰最早
  async function dispatch(activity: TeamsActivity): Promise<void> {
    const actId = typeof activity.id === "string" ? activity.id : "";
    if (actId) {
      if (seen.has(actId)) return; // 重放:不重复处理
      seen.set(actId, Date.now());
      if (seen.size > 512) seen.delete(seen.keys().next().value as string);
    }
    if (String(activity.type ?? "") !== "message") return; // 非 message 只回执不 ingest
    const externalId = activity.from?.id;
    const convId = activity.conversation?.id;
    const text = typeof activity.text === "string" ? activity.text.trim() : "";
    if (externalId === undefined || externalId === null || externalId === "") return;
    if (convId === undefined || convId === null || convId === "") return;
    if (!text) return;
    const conv = activity.conversation;
    const convType = typeof conv?.conversationType === "string" ? conv.conversationType : conv?.isGroup === false ? "personal" : "group";
    const isDm = convType === "personal";
    const target = `${isDm ? "dm" : "group"}:${String(convId)}`;
    let body = text;
    if (isDm) {
      const deny = await gate("msteams", String(externalId));
      if (deny) {
        await deliverText(target, deny).catch((e) => api.log(`msteams 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
    } else {
      const mentionHit = /<at\b/i.test(body);
      const wordHit = triggerWords.some((w) => !!w && body.includes(w));
      if (!mentionHit && !wordHit) return;
      body = stripTriggers(body);
      if (!body) return;
    }
    await ingest({
      target,
      user: String(externalId),
      text: body,
      raw: { activity },
    });
  }

  api.http({
    method: "POST",
    path: "messages",
    handler: async (req, res) => {
      let activity: TeamsActivity;
      try {
        activity = JSON.parse(await readBody(req as unknown as RawReq)) as TeamsActivity;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid activity" }));
        return true;
      }
      const auth = header(req as unknown as RawReq, "authorization");
      const m = /^bearer\s+(.+)$/i.exec(auth);
      let authed = false;
      if (m) {
        try {
          const v = await (config.verify_jwt ?? verifyBotFrameworkJwt)(m[1].trim());
          authed = !!v?.ok;
        } catch {
          authed = false;
        }
      }
      if (!authed) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return true;
      }
      await dispatch(activity).catch((e) => api.log(`msteams dispatch: ${e instanceof Error ? e.message : e}`));
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return true;
    },
  });

  api.onStop(async () => {
    stopCtrl.abort(); // 中止在途 fetch
    tokenCache = null;
    seen.clear();
    bindCache.clear();
  });
}
