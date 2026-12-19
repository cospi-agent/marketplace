import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,只用于 daemon 认领面。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** 查询结果行(chat.db 列名 → 值);注入面与 node:sqlite 查询共用同一形状。 */
type DbRow = Record<string, unknown>;
/** 可注入查询面(测试零真库):窄结构,返回行数组。 */
type DbQuery = (sql: string, params?: unknown[]) => DbRow[];

/** 可注入执行体(测试零子进程):node child_process.spawn 的窄结构。 */
interface ChildLike {
  on(event: "error", cb: (err: Error) => void): void;
  on(event: "close", cb: (code: number | null) => void): void;
  kill?(signal?: string): void;
}
type SpawnLike = (command: string, args: string[], opts?: { signal?: AbortSignal }) => ChildLike;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface IMessageConfig {
  /** Messages 数据库路径;缺省 ~/Library/Messages/chat.db(只读打开)。 */
  db_path?: string;
  /** 轮询间隔秒;缺省 2。 */
  outbox_interval_s?: number;
  /** 自定义出站命令前缀(如 "imsg send");缺省 osascript -e 'tell application "Messages" to send …'。 */
  send_command?: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  /** 可注入查询面(测试假 DB);缺省 node:sqlite 只读查询 chat.db。 */
  db_query?: DbQuery;
  /** 可注入执行体(测试假 spawn);缺省 node:child_process.spawn。 */
  spawn?: SpawnLike;
  /** daemon 认领面走 HTTP,注入 fetch 保测试零外网(配对小段用)。 */
  fetch?: FetchLike;
}

/** AppleScript 字符串字面量转义(反斜杠与双引号)。 */
function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function str(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

/**
 * iMessage 渠道插件(macOS 本地):只读轮询 Messages chat.db 入站 + osascript/自定义命令出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/imessage.ts", "name": "imessage", "enabled": true,
 *     "permissions": ["channel"],
 *     "requires_host": ["local-process"], "min_core_version": "0.3.0",  // 本机 Messages 库短读轮询 + osascript 出站;市场清单 transport=webhook(非长连接入站)
 *     "config": { "db_path": "~/Library/Messages/chat.db", "outbox_interval_s": 2,
 *                 "allow_users": ["+8613800000000"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set imessage:COSPI_TOKEN <值>
 *   (shared 键,daemon 受信面令牌;不配读 <stateDir>/daemon.secret);api.env 读取。
 *
 * 关键设计与不变量:
 * - permissions 只有 ["channel"]:无 http 入站(本地轮询,不起端口)。
 * - 入站=只读轮询 chat.db(message LEFT JOIN handle/chat_message_join/chat):ROWID 游标增量取
 *   非本人发出(is_from_me=0)文本;无游标时首拍只取最新一条(不回灌历史刷屏),之后按游标增量。
 *   chat 表无 is_group 物理列,由 chat.guid 形态派生(含 ";+;" 即群聊),SQL 里别名 is_group。
 *   游标落 <stateDir>/imessage-cursor.json 持久化(不用 api.knowledge——那是 knowledge 权限面,
 *   本插件只声明 channel),重启不重拉。
 * - target 形态 `dm:<handle>` / `group:<chat_guid>`;resolveTarget 无状态前缀解析。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"imessage", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏),仅触发词命中才 ingest(剥词后入库)。
 * - 出站:spawn osascript -e 'tell application "Messages" to send …'(群聊按 chat id,私聊按
 *   participant handle);或 config.send_command 前缀拼参(<cmd…> <target-id> <text>)。文本先
 *   api.redact;退出码非 0 / error 事件抛错。网络面(仅 daemon 认领面)可注入 cfg.fetch。
 * - 生命周期:轮询 setTimeout 链、在途查询/发送 Promise、子进程句柄全部在 api.onStop 内清停并
 *   await 收尾,零悬空句柄;读不到 chat.db 只 log 警告不抛(Full Disk Access 授予后重启生效)。
 * - 与 OpenClaw 同类实现的差异:OpenClaw 走 imsg 私有 API CLI + chat.db 独立 worker 通道;本插件
 *   零重依赖,只读 chat.db 轮询 + osascript 原生出站,不触碰私有 API,不常驻 WebSocket。
 */
export default function setup(api: PluginApi, config: IMessageConfig): void {
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const triggerWords = config.trigger_words ?? ["/cospi"];
  const intervalMs = Math.max(1, Math.round((config.outbox_interval_s ?? 2) * 1000));
  const doSpawn: SpawnLike =
    config.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts ?? {}) as unknown as ChildLike);
  const dbPath = (() => {
    const p = config.db_path ?? join(homedir(), "Library", "Messages", "chat.db");
    return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
  })();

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
        api.log(`imessage 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`imessage 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
      return "身份未认领且认领服务暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
    }
  }
  // —— 公共小段结束 ——

  /** 剥触发词(群聊命中后入库前的文本整理)。 */
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— chat.db 只读查询:注入 db_query 优先;缺省 node:sqlite 只读打开,读不到只 log 警告不抛 ——
  interface SqliteStatement {
    all(...params: unknown[]): DbRow[];
  }
  interface SqliteDb {
    prepare(sql: string): SqliteStatement;
    close(): void;
  }
  let db: SqliteDb | undefined;
  let dbWarned = false;
  function defaultQuery(sql: string, params: unknown[] = []): DbRow[] {
    if (!db) {
      try {
        // node:sqlite 行返回 unknown[],在存储边界统一成窄结构行类型
        db = new DatabaseSync(dbPath, { readOnly: true }) as unknown as SqliteDb;
      } catch (e) {
        if (!dbWarned) {
          dbWarned = true;
          api.log(`imessage: 打不开 ${dbPath}(只读),本轮起不采集(${e instanceof Error ? e.message : e});需 Full Disk Access,授予后重启生效`);
        }
        return [];
      }
    }
    try {
      return db.prepare(sql).all(...params);
    } catch (e) {
      if (!dbWarned) {
        dbWarned = true;
        api.log(`imessage: chat.db 查询失败(${dbPath}): ${e instanceof Error ? e.message : e}`);
      }
      return [];
    }
  }
  const query: DbQuery = config.db_query ?? defaultQuery;

  // —— 出站:spawn(osascript 或 send_command 前缀拼参);文本先 redact,失败抛错 ——
  const children = new Set<ChildLike>();
  const inFlight = new Set<Promise<unknown>>();
  function track<T>(p: Promise<T>): Promise<T> {
    inFlight.add(p);
    const done = (): void => {
      inFlight.delete(p);
    };
    void p.then(done, done);
    return p;
  }
  function runChild(command: string, args: string[]): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let settled = false;
    let child: ChildLike | undefined;
    const settle = (fn: () => void): void => {
      if (!settled) {
        settled = true;
        if (child) children.delete(child);
        fn();
      }
    };
    try {
      child = doSpawn(command, args, { signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      settle(() => reject(e instanceof Error ? e : new Error(String(e))));
    }
    if (child) {
      children.add(child);
      child.on("error", (err) => settle(() => reject(err instanceof Error ? err : new Error(String(err)))));
      child.on("close", (code) =>
        settle(() => (code === 0 ? resolve() : reject(new Error(`imessage: ${command} 退出码 ${String(code)}`)))),
      );
    }
    return track(promise);
  }

  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const prefix = at > 0 ? target.slice(0, at) : "";
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`imessage: bad target "${target}" (want dm:<handle>|group:<chat_guid>)`);
    const out = api.redact(text).text;
    if (config.send_command) {
      const parts = config.send_command.trim().split(/\s+/);
      await runChild(parts[0], [...parts.slice(1), id, out]);
      return;
    }
    const script =
      prefix === "group"
        ? `tell application "Messages" to send "${esc(out)}" to chat id "${esc(id)}"`
        : `tell application "Messages" to send "${esc(out)}" to buddy "${esc(id)}" of (service 1 whose service type is iMessage)`;
    await runChild("osascript", ["-e", script]);
  }

  // —— 输出契约 v2(issue#128):单形态 send(OutputDoc|string),渲染归渠道自己 ——
  //  本平台(osascript 出站)无消息编辑面 → OutputDoc 整份渲染后发新消息(同 (target,sessionKey) 后续文档=新消息承载整份文档);
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告并入同一 live 文档);错误态显式渲染不空卡;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。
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

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,不静默。 */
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

  /** 整份文档出站:无消息编辑面 → 渲染后发新消息(失败抛错交渠道重试)。 */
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
    const prefix = "imessage:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`imessage worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "imessage",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;osascript 出站无消息编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const raw: unknown = e.raw;
      if (raw && typeof raw === "object" && "handle" in raw && typeof raw.handle === "string" && raw.handle) {
        return { provider: "imessage", external_id: raw.handle };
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

  // —— ROWID 游标(落 <stateDir>/imessage-cursor.json,重启不重拉;不用 api.knowledge——
  // 那是 knowledge 权限面,本插件只声明 channel,越权调用在真实 PluginHost 直接抛)——
  const cursorFile = join(api.stateDir, "imessage-cursor.json");
  function readCursor(): number {
    try {
      const n = Number(JSON.parse(readFileSync(cursorFile, "utf8")));
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }
  function writeCursor(rowid: number): void {
    writeFileSync(cursorFile, JSON.stringify(rowid));
  }

  const COLS =
    "m.ROWID AS rowid, m.text AS text, h.id AS handle, c.guid AS chat_guid, CASE WHEN c.guid LIKE '%;+;%' THEN 1 ELSE 0 END AS is_group";
  const FROM =
    "FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id " +
    "LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID LEFT JOIN chat c ON c.ROWID = cmj.chat_id";
  const WHERE = "m.is_from_me = 0 AND m.text IS NOT NULL AND m.text != '' AND m.item_type = 0 AND m.associated_message_guid IS NULL";

  async function handleRow(row: DbRow): Promise<void> {
    const handle = str(row.handle);
    const text = typeof row.text === "string" ? row.text.trim() : "";
    if (!handle || !text) return;
    const chatGuid = str(row.chat_guid);
    const isGroup = row.is_group === 1 || row.is_group === true || str(row.is_group) === "1";
    const target = isGroup && chatGuid ? `group:${chatGuid}` : `dm:${handle}`;
    if (isGroup) {
      // 群聊:不发配对码(防刷屏);仅触发词命中才 ingest
      const wordHit = triggerWords.some((w) => !!w && text.includes(w));
      if (!wordHit) return;
      const stripped = stripTriggers(text);
      if (!stripped) return;
      await ingest({ target, user: handle, text: stripped, raw: { handle, chat_guid: chatGuid, is_group: isGroup } });
      return;
    }
    const deny = await gate("imessage", handle);
    if (deny) {
      await deliverText(target, deny).catch((e) => api.log(`imessage 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
      return;
    }
    await ingest({ target, user: handle, text, raw: { handle, chat_guid: chatGuid, is_group: isGroup } });
  }

  async function pollOnce(): Promise<void> {
    const cursor = readCursor();
    const rows =
      cursor > 0
        ? await query(`SELECT ${COLS} ${FROM} WHERE ${WHERE} AND m.ROWID > ? ORDER BY m.ROWID ASC`, [cursor])
        : // 无游标:首拍只取最新一条,不回灌历史
          await query(`SELECT ${COLS} ${FROM} WHERE ${WHERE} ORDER BY m.ROWID DESC LIMIT 1`);
    const list = cursor > 0 ? rows : rows.slice(0, 1);
    for (const row of list) {
      const rowid = Number(str(row.rowid));
      await handleRow(row);
      if (Number.isFinite(rowid) && rowid > 0) writeCursor(rowid);
    }
  }

  // —— 轮询循环:setTimeout 链,首拍等一个间隔;onStop 清定时器 + await 在途收尾 ——
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await track(pollOnce());
    } catch (e) {
      api.log(`imessage 轮询失败: ${e instanceof Error ? e.message : e}`);
    }
    if (!stopped) timer = setTimeout(() => void tick(), intervalMs);
  }
  timer = setTimeout(() => void tick(), intervalMs);
  api.log(`imessage 轮询启动(间隔 ${config.outbox_interval_s ?? 2}s,库 ${dbPath})`);

  api.onStop(async () => {
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    for (const c of children) c.kill?.("SIGTERM");
    await Promise.allSettled([...inFlight]);
    children.clear();
    inFlight.clear();
    bindCache.clear();
  });
}
