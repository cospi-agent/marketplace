import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** 可注入 WebSocket 面(测试零网络):窄结构,缺省 globalThis.WebSocket。 */
interface WSLike {
  send(data: string): void;
  close(): void;
  onmessage?: ((ev: { data: unknown }) => void) | null;
  onclose?: (() => void) | null;
  onerror?: ((e: unknown) => void) | null;
}

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "TWITCH_OAUTH", scope: "private", required: false, secret: true, desc: "IRC OAuth 令牌(oauth:xxx;发消息必需,匿名只读可不配)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface TwitchConfig {
  /** 监听频道列表(登记写频道名,可带可不带 #,入库统一小写);必填。 */
  channels: string[];
  /** 登录名;缺省匿名 justinfan12345(只读不发言)。 */
  nick?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私信)。 */
  allow_users?: string[];
  /** 频道触发词(命中才 ingest,剥词后入库);默认 ["!cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  /** 注入的 WebSocket 工厂(测试用);缺省 url => new WebSocket(url)。 */
  ws_factory?: (url: string) => WSLike;
  /** 入站之外的出站 HTTP 面(认领面 daemon 调用);测试注入用。 */
  fetch?: FetchLike;
  /** 断线重连退避上限(秒);缺省 60。 */
  reconnect_max_s?: number;
}

interface IrcMessage {
  tags: Record<string, string>;
  prefix: string;
  command: string;
  params: string[];
  text: string;
}

/**
 * twitch 渠道插件:官方 IRC-over-WebSocket 聊天入站(WSS irc-ws.chat.twitch.tv:443)+ PRIVMSG 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/twitch.ts", "name": "twitch", "enabled": true,
 *     "permissions": ["channel"],
 *     "requires_host": ["long-connection", "local-process"], "min_core_version": "0.3.0",  // IRC-over-WSS 长连接 + 常驻桥接进程(cospi#75 §2);市场清单 transport=long-connection
 *     "config": { "channels": ["mychan"], "nick": "cospi_bot",
 *                 "allow_users": ["someuser"], "trigger_words": ["!cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set twitch:TWITCH_OAUTH <值>
 *   (daemon 受信面再 set twitch:COSPI_TOKEN,不配读 <stateDir>/daemon.secret);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 注册序列:实名 `PASS oauth:<token>` + `NICK <nick>`,匿名只发 `NICK justinfan12345`;
 *   然后 `JOIN #频道` 与 `CAP REQ :twitch.tv/tags`(tags 带 display-name 等元数据)。
 *   PASS 必须先于 NICK(否则服务端 NOTICE Improperly formatted auth)。
 * - 解析 IRC 行:@tags 前缀(display-name)、:user!user@user.tmi.twitch.tv 前缀(login 小写)、
 *   PRIVMSG 首参 #channel、WHISPER 首参为收信 nick;服务端 `PING :…` 回 `PONG :…`。
 * - target 形态 `group:<#channel>`(PRIVMSG)/ `dm:<login>`(WHISPER);resolveTarget 无状态前缀解析。
 * - 门控:频道聊天不发配对码(防刷屏),仅 trigger_words 命中才 ingest(剥词后入库);
 *   WHISPER 私信过 Pairing 门控。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"twitch", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。
 * - 出站:统一 `PRIVMSG <target> :<redact 文本>`;匿名(未配 TWITCH_OAUTH)发消息抛明确错误;
 *   文本一律 api.redact 后再进 WS 帧;网络面/WS 面可注入(cfg.fetch / cfg.ws_factory)。
 * - 生命周期:断线指数退避重连(上限 reconnect_max_s,缺省 60s);onStop 置 stopped、清重连定时器、
 *   ws.close 并 await 退出,零悬空句柄;绑定缓存 Map ≤512(超出淘汰最早项)。
 *
 * 边界说明:只做聊天(PRIVMSG/WHISPER),不做 Helix 管理面(封禁/房管等)与 EventSub;
 * 出站按契约统一走 IRC PRIVMSG 帧,whisper 场景投递到对方 login 目标。
 */
export default function setup(api: PluginApi, config: TwitchConfig): void {
  if (!config?.channels?.length) throw new Error("twitch: channels 必填");
  const oauthToken = api.env.get("TWITCH_OAUTH"); // 私键 twitch:TWITCH_OAUTH(发消息必需,匿名只读可不配)
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const mkWs: (url: string) => WSLike = config.ws_factory ?? ((u) => new WebSocket(u) as unknown as WSLike);
  const triggerWords = config.trigger_words ?? ["!cospi"];
  const nick = config.nick ?? "justinfan12345";
  const channelNames = config.channels.map((c) => c.replace(/^#/, "").toLowerCase());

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
        api.log(`twitch 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`twitch 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
      return "身份未认领且认领服务暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
    }
  }
  // —— 公共小段结束 ——

  /** 解析一行 IRC 消息(tags 前缀、:prefix、command、位置参数、:trailing)。 */
  function parseIrc(line: string): IrcMessage {
    let rest = line.trim();
    const tags: Record<string, string> = {};
    if (rest.startsWith("@")) {
      const sp = rest.indexOf(" ");
      const tagStr = sp < 0 ? rest.slice(1) : rest.slice(1, sp);
      rest = sp < 0 ? "" : rest.slice(sp + 1);
      for (const kv of tagStr.split(";")) {
        if (!kv) continue;
        const eq = kv.indexOf("=");
        if (eq >= 0) tags[kv.slice(0, eq)] = kv.slice(eq + 1).replace(/\\s/g, " ");
        else tags[kv] = "";
      }
    }
    let prefix = "";
    if (rest.startsWith(":")) {
      const sp = rest.indexOf(" ");
      prefix = sp < 0 ? rest.slice(1) : rest.slice(1, sp);
      rest = sp < 0 ? "" : rest.slice(sp + 1);
    }
    let text = "";
    const colon = rest.indexOf(" :");
    if (colon >= 0) {
      text = rest.slice(colon + 2);
      rest = rest.slice(0, colon);
    }
    const parts = rest.split(/\s+/).filter(Boolean);
    const command = (parts.shift() ?? "").toUpperCase();
    return { tags, prefix, command, params: parts, text };
  }

  /** 剥触发词(频道命中后入库前的文本整理)。 */
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 出站 ——
  async function deliverText(target: string, text: string): Promise<void> {
    if (!oauthToken) throw new Error("twitch: 匿名连接不能发消息(需配置 TWITCH_OAUTH)");
    const at = target.indexOf(":");
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`twitch: bad target "${target}" (want dm:<login>|group:<#channel>)`);
    const sock = ws;
    if (!sock) throw new Error("twitch: 未连接,消息未发送");
    sock.send(`PRIVMSG ${id} :${api.redact(text).text}`);
  }

  // —— 富卡片(issue#23/cospi#86):toolTrace 结构化渲染(旧字符串行渲染取消)+ live 卡语义
  //  (同 (target,sessionKey) 后续卡=更新帧)。本平台(IRC PRIVMSG 出站)无消息更新 API → 更新帧降级发新消息(不就地替换)。
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告=一张卡多段,不散卡);turn 错误态显式渲染不空卡;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。——
  const reportSections = new Map<string, string[]>();

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,不静默(渲染归渠道自己)。 */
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
    const prefix = "twitch:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`twitch worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "twitch",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;IRC 无消息编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const login = (e.raw as { login?: unknown } | undefined)?.login;
      return typeof login === "string" && login ? { provider: "twitch", external_id: login } : null;
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: (at > 0 ? t.slice(0, at) : "") === "group" ? ("group" as const) : ("dm" as const), id: t.slice(at + 1) };
    },
    capabilities: ["dm", "group"],
    // 无消息编辑面(Twitch IRC 无消息更新面)→ 不实现 stream;整份文档按纯文本 send 降级。
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  // —— 入站处理(一行 IRC 消息)——
  async function onLine(line: string): Promise<void> {
    const msg = parseIrc(line);
    if (msg.command === "PING") {
      ws?.send(`PONG :${msg.text || msg.params[0] || "tmi.twitch.tv"}`);
      return;
    }
    if (msg.command !== "PRIVMSG" && msg.command !== "WHISPER") return;
    const login = msg.prefix.split("!")[0].toLowerCase();
    const text = msg.text;
    if (!login || !text.trim()) return;
    const displayName = msg.tags["display-name"] || login;
    if (msg.command === "WHISPER") {
      const deny = await gate("twitch", login);
      if (deny) {
        await deliverText(`dm:${login}`, deny).catch((e) => api.log(`twitch 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
      await ingest({
        target: `dm:${login}`,
        user: login,
        text,
        raw: { login, display_name: displayName, kind: "whisper" },
      });
      return;
    }
    // 频道聊天:不发配对码(防刷屏),仅触发词命中才 ingest(剥词)
    const channel = msg.params[0] ?? "";
    const wordHit = triggerWords.some((w) => !!w && text.includes(w));
    if (!wordHit) return;
    const stripped = stripTriggers(text);
    if (!stripped) return;
    await ingest({
      target: `group:${channel}`,
      user: login,
      text: stripped,
      raw: { login, display_name: displayName, kind: "chat", channel },
    });
  }

  // —— IRC-over-WebSocket 长连接(注册序列 + 断线指数退避重连;全部在 onStop 清理)——
  let ws: WSLike | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let backoff = 1000;
  let stopped = false;

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer) return;
    const wait = backoff;
    backoff = Math.min(backoff * 2, (config.reconnect_max_s ?? 60) * 1000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, wait);
  }
  function connect(): void {
    if (stopped) return;
    const sock = mkWs("wss://irc-ws.chat.twitch.tv:443");
    ws = sock;
    // 注册序列:实名 PASS 先于 NICK;匿名只发 NICK。随后 JOIN + CAP REQ twitch.tv/tags。
    if (oauthToken) sock.send(`PASS ${oauthToken}`);
    sock.send(`NICK ${nick}`);
    sock.send(`JOIN ${channelNames.map((c) => `#${c}`).join(",")}`);
    sock.send("CAP REQ :twitch.tv/tags");
    sock.onmessage = (ev) => {
      for (const line of String(ev.data).split("\r\n")) {
        if (!line.trim()) continue;
        void onLine(line).catch((e) => api.log(`twitch 消息处理: ${e instanceof Error ? e.message : e}`));
      }
    };
    sock.onclose = () => {
      if (sock === ws) ws = undefined;
      scheduleReconnect();
    };
    sock.onerror = () => sock.close();
  }
  connect();

  api.onStop(async () => {
    stopped = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    ws?.close();
    ws = undefined;
    backoff = 1000;
    bindCache.clear();
  });
}
