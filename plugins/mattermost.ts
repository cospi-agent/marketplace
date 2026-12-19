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

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "MM_BOT_TOKEN", scope: "private", required: false, secret: true, desc: "Bot 账号令牌(出站发帖用)" },
    { name: "MM_OUTGOING_TOKEN", scope: "private", required: false, secret: true, desc: "Outgoing Webhook 验签 token(未配一律 401)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface MattermostConfig {
  /** Mattermost 服务地址(如 https://mm.example.com)。 */
  server_url: string;
  /** 团队 id 旁证:配置后校验载荷 team_id,不匹配拒绝(防串团队);无 channel_type 时辅助判定。 */
  team_id?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface MmPayload {
  token?: string;
  team_id?: string;
  channel_id?: string;
  channel_name?: string;
  channel_type?: string;
  user_id?: string;
  user_name?: string;
  post_id?: string;
  timestamp?: string;
  text?: string;
  trigger_word?: string;
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * Mattermost 渠道插件:Outgoing Webhook 入站(form 编码)+ REST /api/v4/posts 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/mattermost.ts", "name": "mattermost", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(Outgoing Webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "server_url": "https://mm.example.com", "team_id": "abcd1234",
 *                 "allow_users": ["xk9q1e0r5y"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set mattermost:MM_BOT_TOKEN <值>
 *   (验签再 set mattermost:MM_OUTGOING_TOKEN);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 入站为 Outgoing Webhook(form 编码,Content Type 保持默认):token 必须等于 outgoing_token,
 *   否则 401;未配置 outgoing_token 一律 401,绝不裸奔。
 * - target 形态 `dm:<channel_id>` / `group:<channel_id>`:载荷 channel_type "D"/"DM" → dm,
 *   其余非空 → group;channel_type 缺失时由 config.team_id 旁证(载荷 team_id 不匹配 → 403 拒绝),
 *   没有旁证一律 `group:<channel_id>`;resolveTarget 无状态前缀解析。
 * - 幂等:同 post_id 只 ingest 一次(缺 post_id 用 user|channel|timestamp|text 兜底键;Map ≤512)。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"mattermost", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,回一次性认领码话术(走 bot 发帖);
 *   daemon 不可达 fail-closed 拒绝。群聊不发配对码(防刷屏),仅触发词命中才 ingest(剥词后入库)。
 * - 出站:POST <server_url>/api/v4/posts {channel_id, message},authorization `Bearer <bot_token>`;
 *   文本一律 api.redact 后再进网络 body;网络面可注入(cfg.fetch 缺省 globalThis.fetch),
 *   出站超时 AbortSignal.timeout。
 * - 与 OpenClaw 同类实现的差异:不引 bot 框架/SDK,直接 Outgoing Webhook + 官方 REST v4 收发,
 *   零重依赖;不注册 Incoming Webhook 回调 URL(出站统一走 bot REST,方向单一)。
 */
export default function setup(api: PluginApi, config: MattermostConfig): void {
  const botToken = api.env.get("MM_BOT_TOKEN"); // 私键 mattermost:MM_BOT_TOKEN(可选,缺省禁出站)
  const outgoingToken = api.env.get("MM_OUTGOING_TOKEN"); // 未配一律 401,不裸奔
  if (!config?.server_url) throw new Error("mattermost: server_url 必填");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const serverUrl = config.server_url.replace(/\/+$/, "");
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
        api.log(`mattermost 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`mattermost 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
      return "身份未认领且认领服务暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
    }
  }
  // —— 公共小段结束 ——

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

  // —— 出站:bot 账号发帖 ——
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`mattermost: bad target "${target}" (want dm:<channel_id>|group:<channel_id>)`);
    if (!botToken) throw new Error("mattermost: MM_BOT_TOKEN 未配置,无法出站");
    const r = await doFetch(`${serverUrl}/api/v4/posts`, {
      method: "POST",
      headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json" },
      body: JSON.stringify({ channel_id: id, message: api.redact(text).text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`mattermost create post: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  同 (target,sessionKey) 的后续文档=同一张 live 文档整份替换:PUT /api/v4/posts/{id} 整帖替换;更新失败/无句柄即降级新消息。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const liveCards = new Map<string, { target: string; postId: string }>();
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

  /** 整份文档出站:同 (target,sessionKey) 复用同一 post 就地替换(PUT /posts/{id});更新失败/无句柄 → 降级新消息。 */
  async function deliverDoc(target: string, doc: OutputDoc, sessionKey?: string, ctx?: FooterCtx): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`mattermost: bad target "${target}" (want dm:<channel_id>|group:<channel_id>)`);
    if (!botToken) throw new Error("mattermost: MM_BOT_TOKEN 未配置,无法出站");
    const text = renderDoc(doc, ctx);
    const key = sessionKey ?? doc.sessionKey ?? target;
    const prev = liveCards.get(key);
    if (prev && prev.target === target) {
      const r = await doFetch(`${serverUrl}/api/v4/posts/${encodeURIComponent(prev.postId)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json" },
        body: JSON.stringify({ id: prev.postId, message: text }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) return; // 整份替换落定
    }
    const r = await doFetch(`${serverUrl}/api/v4/posts`, {
      method: "POST",
      headers: { authorization: `Bearer ${botToken}`, "content-type": "application/json" },
      body: JSON.stringify({ channel_id: id, message: text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`mattermost deliver: HTTP ${r.status}`);
    const raw: unknown = await r.json();
    let postId: string | undefined;
    if (raw && typeof raw === "object" && "id" in raw) {
      const v: unknown = raw.id;
      if (typeof v === "string" && v) postId = v;
    }
    if (postId !== undefined) {
      liveCards.set(key, { target, postId });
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

  /** 实时面(#128/#129):只吃整份快照(核心已折叠+按节拍合并,这里不重造节流);每个快照整份替换同一 post。
   *  footer(#25)随快照自身 doc.context 在 renderDoc 里出(终稿快照才带 context),这里不再另拼一份。 */
  async function streamDocs(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string; context?: FooterCtx }): Promise<void> {
    for await (const doc of snapshots) await deliverDoc(target, doc, opts?.sessionKey);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "mattermost:";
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
    void deliverDoc(target, doc, ev.sessionKey).catch((e) => api.log(`mattermost worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "mattermost",
    resolveSender: (e) => {
      const raw: unknown = e.raw;
      if (raw && typeof raw === "object" && "user_id" in raw && typeof raw.user_id === "string" && raw.user_id) {
        return { provider: "mattermost", external_id: raw.user_id };
      }
      return null;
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

  // —— 幂等去重:post_id 兜底 user|channel|timestamp|text(Map ≤512,淘汰最早)——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  /** target 判定:channel_type 优先,缺失时 config.team_id 旁证,无旁证一律按群。 */
  function targetFor(p: MmPayload): string | null {
    const channelId = typeof p.channel_id === "string" ? p.channel_id : "";
    if (!channelId) return null;
    const ct = typeof p.channel_type === "string" ? p.channel_type.trim().toUpperCase() : "";
    if (ct === "D" || ct === "DM") return `dm:${channelId}`;
    if (ct) return `group:${channelId}`;
    if (config.team_id) {
      const teamId = typeof p.team_id === "string" ? p.team_id : "";
      if (teamId && teamId !== config.team_id) return null; // team_id 旁证不成立(串团队)拒绝
    }
    return `group:${channelId}`;
  }

  async function dispatch(p: MmPayload): Promise<void> {
    const userId = typeof p.user_id === "string" ? p.user_id : "";
    const rawText = typeof p.text === "string" ? p.text : "";
    if (!userId || !rawText.trim()) return;
    const target = targetFor(p);
    if (!target) return;
    const isDm = target.startsWith("dm:");
    let text = rawText;
    if (!isDm) {
      // 群聊:不发配对码(防刷屏);仅触发词命中才 ingest
      const wordHit = triggerWords.some((w) => !!w && text.includes(w));
      if (!wordHit) return;
      text = stripTriggers(text);
      if (!text) return;
    } else {
      const deny = await gate("mattermost", userId);
      if (deny) {
        await deliverText(target, deny).catch((e) => api.log(`mattermost 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
    }
    await ingest({
      target,
      user: userId,
      text,
      raw: { user_id: userId, channel_id: p.channel_id ?? "", channel_type: p.channel_type ?? "" },
    });
  }

  api.http({
    method: "POST",
    path: "webhook",
    handler: async (req, res) => {
      // Outgoing Webhook 载荷为 form 编码(Content Type 保持 Mattermost 默认)
      const rawBody = await readBody(req as unknown as RawReq);
      const form = new URLSearchParams(rawBody);
      const got = form.get("token") ?? "";
      if (!outgoingToken || got !== outgoingToken) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return true;
      }
      const payload: MmPayload = {
        token: form.get("token") ?? "",
        team_id: form.get("team_id") ?? "",
        channel_id: form.get("channel_id") ?? "",
        channel_name: form.get("channel_name") ?? "",
        channel_type: form.get("channel_type") ?? "",
        user_id: form.get("user_id") ?? "",
        user_name: form.get("user_name") ?? "",
        post_id: form.get("post_id") ?? "",
        timestamp: form.get("timestamp") ?? "",
        text: form.get("text") ?? "",
        trigger_word: form.get("trigger_word") ?? "",
      };
      if (!targetFor(payload)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "team mismatch" }));
        return true;
      }
      const key = payload.post_id || `${payload.user_id}|${payload.channel_id}|${payload.timestamp}|${payload.text}`;
      if (markSeen(key)) {
        await dispatch(payload).catch((e) => api.log(`mattermost dispatch: ${e instanceof Error ? e.message : e}`));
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
