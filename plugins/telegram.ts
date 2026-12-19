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
    { name: "TELEGRAM_BOT_TOKEN", scope: "private", required: true, secret: true, desc: "Bot API 令牌(BotFather 签发)" },
    { name: "TELEGRAM_WEBHOOK_SECRET", scope: "private", required: false, secret: true, desc: "webhook 验签密钥(未配一律 401;polling 模式不用)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface TelegramConfig {
  /** 入站模式:webhook(默认)或 polling(getUpdates 长轮询)。 */
  mode?: "webhook" | "polling";
  /** 机器人 @用户名(群聊 mention 判定用,大小写不敏感)。 */
  bot_username?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface TgUser {
  id: number | string;
}

interface TgChat {
  id: number | string;
  type?: string;
}

interface TgEntity {
  type?: string;
  offset?: number;
  length?: number;
}

interface TgMessage {
  message_id?: number | string;
  from?: TgUser;
  chat?: TgChat;
  text?: string;
  entities?: TgEntity[];
}

interface TgUpdate {
  update_id?: number;
  message?: TgMessage;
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
 * telegram 渠道插件:Bot API 入站(webhook 或 getUpdates 长轮询)+ sendMessage 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/telegram.ts", "name": "telegram", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(webhook 短请求入站;getUpdates 长轮询变体需常驻 Node 宿主);市场清单 transport=webhook
 *     "config": { "mode": "webhook", "bot_username": "my_cospi_bot",
 *                 "allow_users": ["12345"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set telegram:TELEGRAM_BOT_TOKEN <值>
 *   (webhook 模式再 set telegram:TELEGRAM_WEBHOOK_SECRET);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - target 形态 `dm:<chat_id>` / `group:<chat_id>`:chat.type==="private" → dm,group/supergroup → group;
 *   resolveTarget 无状态前缀解析,输出侧不反查网络。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"telegram", external_id} 的 person_id 非空;
 *   结果 60s TTL 内存缓存)。未绑定者绝不 ingest、绝不静默映射到管理员/默认用户,发一次性认领码
 *   话术(claim_code,本人到 WebApp/CLI 执行 cospi identity bind);daemon 不可达/出错 fail-closed
 *   拒绝。群聊不发配对码(防刷屏),仅 @bot(mention 实体命中 bot_username)或触发词命中才 ingest。
 * - 验签:webhook 必须带 X-Telegram-Bot-Api-Secret-Token === webhook_secret;未配 secret 一律 401。
 * - 出站文本一律 api.redact 后再进网络 body;网络面可注入(cfg.fetch 缺省 globalThis.fetch),
 *   全部出站超时 AbortSignal.timeout。
 * - 消息级去重(markSeen 幂等,webhook 与 polling 共用):去重键取稳定唯一者——update_id(全局唯一、
 *   平台重投不变),缺失退化 message.message_id(仅会话内唯一,兜底);键透传进 raw.update_id。
 *   seen 表 Map ≤512(淘汰最早);已见过的键重放 → 正常 200 应答但零重复 ingest(幂等在 ingest 前拦)。
 * - 生命周期:长轮询循环 + 退避定时器全部在 api.onStop 内 abort 并 await 退出,零悬空句柄;
 *   绑定缓存 Map ≤512(超出淘汰最早项)。
 */
export default function setup(api: PluginApi, config: TelegramConfig): void {
  const botToken = api.env.require("TELEGRAM_BOT_TOKEN"); // 私键 telegram:TELEGRAM_BOT_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  const webhookSecret = api.env.get("TELEGRAM_WEBHOOK_SECRET");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const mode = config.mode ?? "webhook";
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
        api.log(`telegram 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`telegram 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
    if (!id) throw new Error(`telegram: bad target "${target}" (want dm:<chat_id>|group:<chat_id>)`);
    const r = await doFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: id, text: api.redact(text).text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`telegram sendMessage: HTTP ${r.status}`);
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  同 (target,sessionKey) 的后续文档=同一张 live 文档整份替换:editMessageText 就地替换;平台不支持即降级新消息。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
  const liveCards = new Map<string, { target: string; messageId: number | string }>();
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

  /** 整份文档出站:同 (target,sessionKey) 复用同一消息就地替换(editMessageText);失败/无句柄 → 降级新消息。 */
  async function deliverDoc(target: string, doc: OutputDoc, sessionKey?: string): Promise<void> {
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`telegram: bad target "${target}" (want dm:<chat_id>|group:<chat_id>)`);
    const text = renderDoc(doc);
    const key = sessionKey ?? doc.sessionKey ?? target;
    const prev = liveCards.get(key);
    if (prev && prev.target === target) {
      const r = await doFetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: id, message_id: prev.messageId, text }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.ok) return; // 整份替换落定
    }
    const r = await doFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: id, text }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`telegram deliver: HTTP ${r.status}`);
    const raw: unknown = await r.json();
    let messageId: number | string | undefined;
    if (raw && typeof raw === "object" && "result" in raw) {
      const result: unknown = raw.result;
      if (result && typeof result === "object" && "message_id" in result) {
        const id = result.message_id;
        if (typeof id === "number" || typeof id === "string") messageId = id;
      }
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

  /** 实时面(#128/#129):只吃整份快照(核心已折叠+按节拍合并,这里不重造节流);每个快照整份替换同一消息。 */
  async function streamDocs(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string }): Promise<void> {
    for await (const doc of snapshots) await deliverDoc(target, doc, opts?.sessionKey);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "telegram:";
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
    void deliverDoc(target, doc, ev.sessionKey).catch((e) => api.log(`telegram worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "telegram",
    resolveSender: (e) => {
      const id = (e.raw as { from?: { id?: unknown } } | undefined)?.from?.id;
      return id === undefined || id === null ? null : { provider: "telegram", external_id: String(id) };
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

  /** 剥 @bot mention 与触发词(群聊命中后入库前的文本整理)。 */
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    if (config.bot_username) {
      const esc = config.bot_username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`@${esc}\\b`, "gi"), " ");
    }
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 消息级去重(markSeen):键=update_id(稳定唯一),缺失退化 message.message_id;Map ≤512 淘汰最早 ——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  // —— 入站处理(webhook 与 polling 共用)——
  async function dispatch(update: TgUpdate): Promise<void> {
    const m = update?.message;
    // 去重键透传 raw.update_id;已见过的键重放:应答语义不变、零重复 ingest(幂等在 ingest 前拦)
    const keyVal = update?.update_id ?? m?.message_id;
    if (keyVal !== undefined && keyVal !== null && !markSeen(String(keyVal))) return;
    const fromId = m?.from?.id;
    const chatId = m?.chat?.id;
    if (fromId === undefined || fromId === null || chatId === undefined || chatId === null) return;
    let text = typeof m.text === "string" ? m.text : "";
    if (!text.trim()) return;
    const externalId = String(fromId);
    const isPrivate = m.chat?.type === "private";
    const target = isPrivate ? `dm:${chatId}` : `group:${chatId}`;
    if (isPrivate) {
      const deny = await gate("telegram", externalId);
      if (deny) {
        await deliverText(target, deny).catch((e) => api.log(`telegram 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
    } else {
      // 群聊:不发配对码(防刷屏);仅 @bot(mention 实体命中 bot_username)或触发词命中才 ingest
      const mentionHit = (m.entities ?? []).some((ent) => {
        if (ent.type !== "mention" || !config.bot_username) return false;
        const off = ent.offset ?? 0;
        return text.slice(off, off + (ent.length ?? 0)).toLowerCase() === `@${config.bot_username.toLowerCase()}`;
      });
      const wordHit = triggerWords.some((w) => !!w && text.includes(w));
      if (!mentionHit && !wordHit) return;
      text = stripTriggers(text);
      if (!text) return;
    }
    await ingest({
      target,
      user: externalId,
      text,
      raw: { update_id: keyVal, from: { id: fromId }, chat: { id: chatId, type: m.chat?.type } },
    });
  }

  if (mode === "webhook") {
    api.http({
      method: "POST",
      path: "webhook",
      handler: async (req, res) => {
        const secret = webhookSecret;
        const got = header(req as unknown as RawReq, "x-telegram-bot-api-secret-token");
        if (!secret || got !== secret) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
          return true;
        }
        let update: TgUpdate;
        try {
          update = JSON.parse(await readBody(req as unknown as RawReq)) as TgUpdate;
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "invalid update" }));
          return true;
        }
        await dispatch(update).catch((e) => api.log(`telegram dispatch: ${e instanceof Error ? e.message : e}`));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return true;
      },
    });
  }

  // —— 长轮询(polling 模式):getUpdates offset 推进,onStop abort + await 退出,零悬空句柄 ——
  let stopped = false;
  let pollAbort: AbortController | undefined;
  let pollDone: Promise<void> | undefined;

  function sleep(ms: number, signal: AbortSignal): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    if (signal.aborted) {
      resolve();
      return promise;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    return promise;
  }

  if (mode === "polling") {
    pollAbort = new AbortController();
    const ctrl = pollAbort;
    pollDone = (async () => {
      let offset = 0;
      while (!stopped) {
        try {
          const r = await doFetch(`https://api.telegram.org/bot${botToken}/getUpdates?offset=${offset}&timeout=50`, {
            signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(65_000)]),
          });
          const data = (await r.json()) as { result?: TgUpdate[] };
          const list = Array.isArray(data.result) ? data.result : [];
          for (const u of list) {
            if (typeof u.update_id === "number") offset = Math.max(offset, u.update_id + 1);
          }
          for (const u of list) {
            await dispatch(u).catch((e) => api.log(`telegram dispatch: ${e instanceof Error ? e.message : e}`));
          }
        } catch (e) {
          if (stopped || ctrl.signal.aborted) break;
          api.log(`telegram getUpdates: ${e instanceof Error ? e.message : e}`);
          await sleep(1000, ctrl.signal);
        }
      }
    })();
    api.log(`telegram polling 启动(offset 推进,timeout 50s)`);
  }

  api.onStop(async () => {
    stopped = true;
    pollAbort?.abort();
    await pollDone?.catch(() => undefined);
    pollAbort = undefined;
    pollDone = undefined;
    seenIds.clear();
    bindCache.clear();
  });
}
