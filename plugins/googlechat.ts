import { createPublicKey, verify as cryptoVerify, type JsonWebKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** 可注入 JWT 验签面(测试零网络/零密钥):返回 {ok, sub}。 */
type JwtVerifier = (token: string) => Promise<{ ok: boolean; sub?: string }> | { ok: boolean; sub?: string };

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "GCAM_VERIFY_TOKEN", scope: "private", required: false, secret: true, desc: "兜底校验令牌(JWT 验签失败后比对 payload.token)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface GoogleChatConfig {
  /** 出站 incoming webhook 地址(最简出站实现);未配置则 send 抛错。 */
  webhook_url?: string;
  /** 验签用 JWKS 地址;缺省 Google 公钥集(chat@system.gserviceaccount.com)。 */
  jwks_url?: string;
  /** space 白名单(缺省全部);白名单外的 space 直接忽略。 */
  space_ids?: string[];
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  /** 可注入 JWT 验签面(测试零密钥);缺省拉 jwks_url 验 RS256 + exp。 */
  verify_jwt?: JwtVerifier;
  fetch?: FetchLike;
}

interface GcSender {
  name?: unknown;
  userId?: unknown;
  displayName?: unknown;
}

interface GcMessage {
  name?: unknown;
  text?: unknown;
  sender?: GcSender;
  createTime?: unknown;
}

interface GcSpace {
  name?: unknown;
  displayName?: unknown;
  type?: unknown;
}

interface GcEvent {
  type?: unknown;
  token?: unknown;
  message?: GcMessage;
  space?: GcSpace;
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * googlechat 渠道插件:Google Chat HTTP app(POST events 入站,JWT 验签可注入)+ incoming webhook 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/googlechat.ts", "name": "googlechat", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(HTTP app events 短请求入站);市场清单 transport=webhook
 *     "config": { "webhook_url": "https://chat.googleapis.com/v1/spaces/AAA/messages?key=…&token=…",
 *                 "space_ids": ["spaces/AAA"], "allow_users": ["users/1234"],
 *                 "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set googlechat:GCAM_VERIFY_TOKEN <值>(可选兜底令牌);
 *   私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 验签:优先 Authorization: Bearer <JWT>(可注入 config.verify_jwt,缺省拉 jwks_url 用
 *   node:crypto 验 RS256 + exp,返回 {ok, sub});验签不可用/失败再比对 payload.token ===
 *   verification_token;两者皆无 → 401(不裸奔)。webhook 重放按去重键 message.name 幂等
 *   (处理即记录,重放不重复处理、不重复回话术;Map ≤512 淘汰最早)。
 * - 入站只认 type: MESSAGE(text、sender.name/userId、space.name);ADDED_TO_SPACE /
 *   REMOVED_FROM_SPACE 只回执不 ingest;其余类型忽略。space_ids 白名单外直接忽略。
 * - target 形态 `dm:<space.name>` / `group:<space.name>`:Google Chat 无纯私聊,DM 空间判定=
 *   space.name 含 `/spaces/dm-` 或 space.type === "DM" → dm,否则 group;resolveTarget 无状态
 *   前缀解析。external_id=sender.name(users/<id> 资源名,缺省回退 sender.userId),与
 *   resolveSender 输出一致,allow_users 与身份绑定表按它对齐。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊(DM 空间)先过绑定判定(allow_users 直通,或 daemon
 *   受信面 /v1/admin/identity {op:"list"} 里该 {provider:"googlechat", external_id} 的 person_id
 *   非空;60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏),仅触发词命中才 ingest(剥词后入库)。
 * - 出站:POST config.webhook_url {text: redact}(incoming webhook,最简实现,投递到该 webhook
 *   绑定的固定空间,不区分 target);未配 webhook_url 则 send 抛错。出站超时 AbortSignal.timeout。
 * - 生命周期:无轮询/定时器/长连接;onStop 只清去重与绑定缓存,不抛、零悬空句柄。
 *
 * 与 OpenClaw 同类实现的差异:OpenClaw 的 googlechat 扩展走 Google Chat API + 服务账号全量 REST
 * (空间/成员/消息 CRUD);本插件零 SDK,入站只做事件验签 + 文本 ingest,出站走 incoming webhook
 * 最简面(REST spaces.messages 出站留待后续),验签面可注入以便零密钥测试。
 */
export default function setup(api: PluginApi, config: GoogleChatConfig): void {
  const verificationToken = api.env.get("GCAM_VERIFY_TOKEN"); // 私键 googlechat:GCAM_VERIFY_TOKEN(可选兜底,缺省只走 JWT)
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const triggerWords = config.trigger_words ?? ["/cospi"];
  const spaceIds = config.space_ids && config.space_ids.length > 0 ? new Set(config.space_ids) : null;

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
        api.log(`googlechat 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`googlechat 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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

  // —— JWT 验签(缺省实现:RS256 + exp,node:crypto 直验 JWKS;可注入 verify_jwt 覆盖)——
  function decodePart(part: string): Record<string, unknown> | null {
    try {
      const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
      return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  async function verifyGoogleJwt(token: string): Promise<{ ok: boolean; sub?: string }> {
    try {
      const parts = token.split(".");
      if (parts.length !== 3) return { ok: false };
      const headerJson = decodePart(parts[0]);
      const payload = decodePart(parts[1]);
      if (!headerJson || !payload || headerJson.alg !== "RS256") return { ok: false };
      const jwksUrl = config.jwks_url ?? "https://www.googleapis.com/service_accounts/v1/jwk/chat@system.gserviceaccount.com";
      const r = await doFetch(jwksUrl, { signal: AbortSignal.timeout(10_000) });
      if (!r.ok) return { ok: false };
      const data = (await r.json()) as { keys?: Array<Record<string, unknown>> };
      const jwk = (Array.isArray(data.keys) ? data.keys : []).find((k) => !headerJson.kid || k.kid === headerJson.kid);
      if (!jwk) return { ok: false };
      const pub = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
      const sigOk = cryptoVerify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), pub, Buffer.from(parts[2], "base64url"));
      if (!sigOk) return { ok: false };
      const exp = typeof payload.exp === "number" ? payload.exp : 0;
      if (exp && Date.now() / 1000 > exp) return { ok: false };
      return { ok: true, sub: typeof payload.sub === "string" ? payload.sub : undefined };
    } catch {
      return { ok: false };
    }
  }

  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 出站:incoming webhook(最简实现,投递到 webhook 绑定的固定空间)——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`googlechat: bad target "${target}" (want dm:<space.name>|group:<space.name>)`);
    if (!config.webhook_url) throw new Error("googlechat: 未配置 webhook_url,无法出站");
    const r = await doFetch(config.webhook_url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: api.redact(text).text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`googlechat webhook: HTTP ${r.status}`);
  }

  function senderIdOf(sender: GcSender | undefined): string {
    const s = sender?.name ?? sender?.userId;
    return s === undefined || s === null || s === "" ? "" : String(s);
  }

  // —— 输出契约 v2(issue#128):单形态 send(OutputDoc|string),渲染归渠道自己 ——
  //  incoming webhook 无编辑面 → OutputDoc 整份渲染后发新消息(同 (target,sessionKey) 后续文档=新消息承载整份文档);
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告并入同一 live 文档);错误态显式渲染不空卡;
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

  /** 整份文档出站:incoming webhook 无编辑面 → 渲染后发新消息,HTTP 失败原样抛(投递未确认)。 */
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
    const prefix = "googlechat:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`googlechat worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "googlechat",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;本平台无消息编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const sender = (e.raw as { sender?: GcSender } | undefined)?.sender;
      const id = senderIdOf(sender);
      return id ? { provider: "googlechat", external_id: id } : null;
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

  // —— 入站处理 ——
  const seen = new Map<string, number>(); // 去重键 message.name(重放幂等),≤512 淘汰最早
  async function dispatch(event: GcEvent): Promise<void> {
    const msgName = typeof event.message?.name === "string" ? event.message.name : "";
    if (msgName) {
      if (seen.has(msgName)) return; // 重放:不重复处理
      seen.set(msgName, Date.now());
      if (seen.size > 512) seen.delete(seen.keys().next().value as string);
    }
    const type = String(event.type ?? "");
    if (type === "ADDED_TO_SPACE" || type === "REMOVED_FROM_SPACE") return; // 只回执不 ingest
    if (type !== "MESSAGE") return;
    const text = typeof event.message?.text === "string" ? event.message.text.trim() : "";
    const spaceName = typeof event.space?.name === "string" ? event.space.name : "";
    const externalId = senderIdOf(event.message?.sender);
    if (!text || !spaceName || !externalId) return;
    if (spaceIds && !spaceIds.has(spaceName)) return; // space 白名单外忽略
    const isDm = spaceName.includes("/spaces/dm-") || event.space?.type === "DM";
    const target = isDm ? `dm:${spaceName}` : `group:${spaceName}`;
    let body = text;
    if (isDm) {
      const deny = await gate("googlechat", externalId);
      if (deny) {
        await deliverText(target, deny).catch((e) => api.log(`googlechat 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
    } else {
      const hit = triggerWords.some((w) => !!w && body.includes(w));
      if (!hit) return;
      body = stripTriggers(body);
      if (!body) return;
    }
    await ingest({
      target,
      user: externalId,
      text: body,
      raw: { message: event.message, space: event.space, sender: event.message?.sender },
    });
  }

  api.http({
    method: "POST",
    path: "events",
    handler: async (req, res) => {
      let event: GcEvent;
      try {
        event = JSON.parse(await readBody(req as unknown as RawReq)) as GcEvent;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid event" }));
        return true;
      }
      // 认证:优先 Bearer JWT(可注入验签面),验签不可用/失败再回落 verification_token;两者皆无 → 401
      let authed = false;
      const auth = header(req as unknown as RawReq, "authorization");
      const m = /^bearer\s+(.+)$/i.exec(auth);
      if (m) {
        try {
          const v = await (config.verify_jwt ?? verifyGoogleJwt)(m[1].trim());
          authed = !!v?.ok;
        } catch {
          authed = false;
        }
      }
      if (!authed) {
        authed =
          typeof verificationToken === "string" &&
          verificationToken !== "" &&
          event.token === verificationToken;
      }
      if (!authed) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return true;
      }
      await dispatch(event).catch((e) => api.log(`googlechat dispatch: ${e instanceof Error ? e.message : e}`));
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return true;
    },
  });

  api.onStop(async () => {
    seen.clear();
    bindCache.clear();
  });
}
