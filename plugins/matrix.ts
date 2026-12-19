import { readFileSync, writeFileSync } from "node:fs";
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
    { name: "MATRIX_ACCESS_TOKEN", scope: "private", required: true, secret: true, desc: "访问令牌(access_token,/sync 与发送鉴权)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface MatrixConfig {
  /** homeserver 基址,如 https://matrix.example.com(登记可写死或 env 引用)。 */
  homeserver: string;
  /** 机器人自己的 MXID,如 @cospi:example.com(自身消息过滤 + 群聊 mention 判定)。 */
  user_id: string;
  /** 仅处理这些房间(缺省全部);白名单外房间直接忽略。 */
  filter_room_ids?: string[];
  /** /sync 长轮询 timeout 秒数(默认 2;服务端按此挂住长轮询)。 */
  sync_interval_s?: number;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  fetch?: FetchLike;
}

interface MatrixEvent {
  type?: string;
  sender?: string;
  event_id?: string;
  content?: { msgtype?: string; body?: unknown };
}

interface SyncRoom {
  timeline?: { events?: MatrixEvent[] };
  summary?: { "m.joined_member_count"?: number };
}

interface SyncResp {
  next_batch?: string;
  rooms?: { join?: Record<string, SyncRoom> };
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
 * matrix 渠道插件:Matrix Client-Server API 零 SDK 入站(GET /sync 长轮询)+ 房间发消息出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/matrix.ts", "name": "matrix", "enabled": true,
 *     "permissions": ["channel"],
 *     "requires_host": ["long-connection", "local-process"], "min_core_version": "0.3.0",  // /sync 挂起长轮询需常驻宿主 + 常驻桥接进程(cospi#75 §2);市场清单 transport=long-connection
 *     "config": { "homeserver": "https://matrix.example.com",
 *                 "user_id": "@cospi:example.com",
 *                 "filter_room_ids": ["!abc:example.com"], "sync_interval_s": 2,
 *                 "allow_users": ["@alice:example.com"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set matrix:MATRIX_ACCESS_TOKEN <值>;
 *   私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 入站=GET /_matrix/client/v3/sync?since=&timeout=<sync_interval_s*1000> 长轮询(AbortSignal,
 *   超时=服务端 timeout + 余量),只处理 rooms.join 时间线里的 m.room.message 且 sender != user_id;
 *   since(next_batch)推进并持久化到 <stateDir>/matrix-since.json,重启从上次位置续拉、不重拉历史。
 * - target 形态 `dm:<room_id>` / `group:<room_id>`:raw.room_member_count(来自 sync 的
 *   summary["m.joined_member_count"])已知且 ≤2 → dm,其余(>2 或未知,保守)→ group;
 *   resolveTarget 无状态前缀解析,输出侧不反查网络。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"matrix", external_id} 的 person_id 非空;
 *   结果 60s TTL 内存缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏),仅触发词或 mention(@user_id 全量或 @localpart)
 *   命中才 ingest(剥词后入库)。
 * - external_id=完整 MXID(@user:server 原样,不做截断):与 resolveSender 输出一致,allow_users
 *   与身份绑定表都按完整 MXID 对齐。
 * - 出站:PUT /_matrix/client/v3/rooms/<room_id>/send/m.room.message/<txnId>(CS API 规范端点,
 *   事务 id 保证幂等;任务书简写的 POST 无 txnId 形式非规范端点)body {msgtype:"m.text", body: redact},
 *   authorization `Bearer <access_token>`,出站超时 AbortSignal.timeout。
 * - 生命周期:sync 长轮询循环在 api.onStop 内 abort 并 await 退出,零悬空句柄;绑定缓存 Map ≤512
 *   (超出淘汰最早项)。
 *
 * 与 OpenClaw 同类实现的差异:OpenClaw 的 matrix 扩展基于 matrix-js-sdk 全量 SDK;本插件零 SDK,
 * 仅用 fetch 直连 CS API(/sync 长轮询 + /send),不做 E2EE/房间成员管理/已读回执。
 */
export default function setup(api: PluginApi, config: MatrixConfig): void {
  const accessToken = api.env.require("MATRIX_ACCESS_TOKEN"); // 私键 matrix:MATRIX_ACCESS_TOKEN(缺=装载闸先拦,require 兜底 fail-loud)
  if (!config?.homeserver || !config.user_id) {
    throw new Error("matrix: homeserver/user_id 必填");
  }
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const homeserver = config.homeserver.replace(/\/+$/, "");
  const triggerWords = config.trigger_words ?? ["/cospi"];
  const syncTimeoutMs = Math.max(1, config.sync_interval_s ?? 2) * 1000;
  const filterRooms = config.filter_room_ids && config.filter_room_ids.length > 0 ? new Set(config.filter_room_ids) : null;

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
        api.log(`matrix 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`matrix 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
      return "身份未认领且认领服务暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
    }
  }
  // —— 公共小段结束 ——

  // —— mention 判定/剥词(@user_id 全量 MXID 或 @localpart)——
  const localpart =
    config.user_id.startsWith("@") && config.user_id.includes(":") ? config.user_id.slice(1, config.user_id.indexOf(":")) : "";
  function mentionHit(text: string): boolean {
    return text.includes(config.user_id) || (!!localpart && text.includes(`@${localpart}`));
  }
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    out = out.split(config.user_id).join(" ");
    if (localpart) {
      const esc = localpart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`@${esc}\\b`, "g"), " ");
    }
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 出站 ——
  let txnSeq = 0;
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const roomId = at > 0 ? target.slice(at + 1) : "";
    if (!roomId) throw new Error(`matrix: bad target "${target}" (want dm:<room_id>|group:<room_id>)`);
    const txn = `cospi-${Date.now().toString(36)}-${++txnSeq}`;
    const r = await doFetch(
      `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txn)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ msgtype: "m.text", body: api.redact(text).text }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!r.ok) throw new Error(`matrix send: HTTP ${r.status}`);
  }

  // —— 富卡片(issue#23/cospi#86):toolTrace 结构化渲染(旧字符串行渲染取消)+ live 卡
  //  (同 (target,sessionKey) 后续卡=更新帧,同 txnId 二次 PUT /rooms/{r}/send/{txn}:同 txn 幂等 upsert、
  //  不重复落事件;matrix 无原生整卡改写面,m.replace 编辑不在本契约)。更新失败/无句柄即降级新 txn 发新消息。
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告=一张卡多段,不散卡);turn 错误态显式渲染不空卡;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。——
  const liveCards = new Map<string, { target: string; roomId: string; txn: string }>();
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

  /** 整份文档出站:同 (target,sessionKey) 复用同一 txnId 二次 PUT(同 txn upsert、不重复落事件);失败/无句柄 → 降级新 txn 发新消息。 */
  async function deliverDoc(target: string, doc: OutputDoc, sessionKey?: string): Promise<void> {
    const at = target.indexOf(":");
    const roomId = at > 0 ? target.slice(at + 1) : "";
    if (!roomId) throw new Error(`matrix: bad target "${target}" (want dm:<room_id>|group:<room_id>)`);
    const text = renderDoc(doc);
    const key = sessionKey ?? doc.sessionKey ?? target;
    const prev = liveCards.get(key);
    if (prev && prev.target === target) {
      const r = await doFetch(
        `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(prev.roomId)}/send/m.room.message/${encodeURIComponent(prev.txn)}`,
        {
          method: "PUT",
          headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
          body: JSON.stringify({ msgtype: "m.text", body: text }),
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (r.ok) return; // 整份替换落定(同 txn upsert)
    }
    const txn = `cospi-${Date.now().toString(36)}-${++txnSeq}`;
    const r = await doFetch(
      `${homeserver}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txn)}`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ msgtype: "m.text", body: text }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!r.ok) throw new Error(`matrix deliver: HTTP ${r.status}`);
    liveCards.set(key, { target, roomId, txn });
    if (liveCards.size > 256) liveCards.delete(liveCards.keys().next().value as string);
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

  /** 实时面(#128/#129):只吃整份快照(核心已折叠+按节拍合并,这里不重造节流);每个快照整份替换同一条 live 事件。 */
  async function streamDocs(target: string, snapshots: AsyncIterable<OutputDoc>, opts?: { sessionKey?: string }): Promise<void> {
    for await (const doc of snapshots) await deliverDoc(target, doc, opts?.sessionKey);
  }

  function onWorkerReport(ev: { ticketId: string; assignmentId: string | null; body: string; sessionKey: string; ok: boolean; error?: { kind: string; message: string } }): void {
    const prefix = "matrix:";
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
    void deliverDoc(target, doc, ev.sessionKey).catch((e) => api.log(`matrix worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "matrix",
    resolveSender: (e) => {
      const sender = (e.raw as { sender?: unknown } | undefined)?.sender;
      return sender === undefined || sender === null || sender === "" ? null : { provider: "matrix", external_id: String(sender) };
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

  // —— 入站:sync 长轮询,since 推进并持久化(重启不重拉)——
  let since = "";
  try {
    const saved = JSON.parse(readFileSync(join(api.stateDir, "matrix-since.json"), "utf8")) as { since?: string };
    if (typeof saved.since === "string") since = saved.since;
  } catch {
    /* 无持久化 since:首次从当前批次开始 */
  }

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

  async function dispatchRoom(roomId: string, room: SyncRoom): Promise<void> {
    if (filterRooms && !filterRooms.has(roomId)) return;
    const memberCount = room.summary?.["m.joined_member_count"];
    for (const ev of room.timeline?.events ?? []) {
      if (ev?.type !== "m.room.message" || ev.sender === config.user_id) continue;
      const body = ev.content?.body;
      if (typeof body !== "string" || !body.trim()) continue;
      const externalId = String(ev.sender ?? "");
      if (!externalId) continue;
      const isDm = typeof memberCount === "number" && memberCount <= 2;
      const target = isDm ? `dm:${roomId}` : `group:${roomId}`;
      let text = body;
      if (isDm) {
        const deny = await gate("matrix", externalId);
        if (deny) {
          await deliverText(target, deny).catch((e) => api.log(`matrix 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
          continue;
        }
      } else {
        const hit = mentionHit(text) || triggerWords.some((w) => !!w && text.includes(w));
        if (!hit) continue;
        text = stripTriggers(text);
        if (!text) continue;
      }
      await ingest({
        target,
        user: externalId,
        text,
        raw: { sender: ev.sender, room_id: roomId, event_id: ev.event_id, room_member_count: memberCount },
      });
    }
  }

  let stopped = false;
  const syncAbort = new AbortController();
  const syncDone = (async () => {
    while (!stopped) {
      try {
        const url = `${homeserver}/_matrix/client/v3/sync?timeout=${syncTimeoutMs}${since ? `&since=${encodeURIComponent(since)}` : ""}`;
        const r = await doFetch(url, {
          headers: { authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.any([syncAbort.signal, AbortSignal.timeout(syncTimeoutMs + 15_000)]),
        });
        const data = (await r.json()) as SyncResp;
        if (typeof data.next_batch === "string" && data.next_batch) {
          since = data.next_batch;
          try {
            writeFileSync(join(api.stateDir, "matrix-since.json"), JSON.stringify({ since }), "utf8");
          } catch (e) {
            api.log(`matrix since 持久化失败: ${e instanceof Error ? e.message : e}`);
          }
        }
        for (const [roomId, room] of Object.entries(data.rooms?.join ?? {})) {
          await dispatchRoom(roomId, room).catch((e) => api.log(`matrix dispatch: ${e instanceof Error ? e.message : e}`));
        }
      } catch (e) {
        if (stopped || syncAbort.signal.aborted) break;
        api.log(`matrix sync: ${e instanceof Error ? e.message : e}`);
        await sleep(1000, syncAbort.signal);
      }
    }
  })();
  api.log(`matrix sync 启动(since=${since || "(初始)"},timeout ${syncTimeoutMs}ms)`);

  api.onStop(async () => {
    stopped = true;
    syncAbort.abort();
    await syncDone.catch(() => undefined);
    bindCache.clear();
  });
}
