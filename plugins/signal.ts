import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类(只用于 daemon 认领面)。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** 可注入子进程面(测试零外部进程):窄结构,覆盖 node:child_process spawn 返回面的用到的子集。 */
interface ChildLike {
  stdin: { write(data: string): unknown; end?: () => void };
  stdout: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown };
  stderr?: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown };
  kill(signal?: string): boolean;
  on(event: "exit", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
}

type SpawnLike = (command: string, args: string[]) => ChildLike;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.7",
  env: [
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface SignalConfig {
  /** signal-cli 可执行(缺省 "signal-cli";可给绝对路径或测试假进程的假命令)。 */
  command?: string;
  /** 追加参数(排在 -a <account> jsonRpc 之前,如 ["--trust-new-identities", "on"])。 */
  args?: string[];
  /** 本机注册号码(如 +8613800138000)。 */
  account: string;
  /** 单次 JSON-RPC 请求超时毫秒(默认 30000)。 */
  send_timeout_ms?: number;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  /** 可注入子进程面(测试零外部进程);缺省 node:child_process spawn。 */
  spawn?: SpawnLike;
  /** 可注入网络面(只用于 daemon 认领面 HTTP;测试零网络);缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

interface SignalGroupInfo {
  groupId?: unknown;
  groupType?: unknown;
}

interface SignalDataMessage {
  message?: unknown;
  groupInfo?: SignalGroupInfo;
}

interface SignalEnvelope {
  source?: unknown;
  sourceNumber?: unknown;
  sourceUuid?: unknown;
  sourceDevice?: unknown;
  timestamp?: unknown;
  dataMessage?: SignalDataMessage;
}

interface RpcLine {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { envelope?: SignalEnvelope; account?: unknown };
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

/**
 * signal 渠道插件:signal-cli JSON-RPC stdio 子进程收发(一行一条 JSON,零 SDK)。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/signal.ts", "name": "signal", "enabled": true,
 *     "permissions": ["channel"],
 *     "requires_host": ["long-connection", "local-process", "stdio"], "min_core_version": "0.3.0",  // signal-cli 常驻 stdio JSON-RPC 流 + 本机进程;市场清单 transport=long-connection
 *     "config": { "command": "signal-cli", "account": "+8613800138000",
 *                 "args": ["--trust-new-identities", "on"], "send_timeout_ms": 30000,
 *                 "allow_users": ["+8613900139000"], "trigger_words": ["/cospi"],
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set signal:COSPI_TOKEN <值>
 *   (shared 键,daemon 受信面令牌;不配读 <stateDir>/daemon.secret);api.env 读取。
 *
 * 关键设计与不变量:
 * - 入站=spawn signal-cli [-a <account>] jsonRpc 的 stdio JSON-RPC 2.0 流:一行一条 JSON;
 *   入站消息是 method:"receive" 通知,params.envelope 形如
 *   {source, sourceNumber, sourceUuid, sourceDevice, dataMessage:{message, groupInfo:{groupId, groupType}}};
 *   只认带非空 dataMessage.message 文本的信封(回执/打字/附件等直接忽略)。
 * - target 形态 `dm:<sourceNumber ?? sourceUuid>` / `group:<groupId>`(dataMessage.groupInfo.groupId
 *   非空 → group,否则 dm);resolveTarget 无状态前缀解析。resolveSender 与认领门用同一 external_id
 *   (sourceNumber ?? sourceUuid ?? source),保证绑定表对齐。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"signal", external_id} 的 person_id 非空;
 *   结果 60s TTL 内存缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏),仅触发词命中才 ingest(剥词后入库)。
 * - 出站:JSON-RPC send 请求(dm: params {message: redact, recipient:[<id>]};group: params
 *   {message: redact, groupId:<id>}),按 id 配对响应,超时 send_timeout_ms 抛错;失败抛错不吞。
 * - 生命周期:子进程启动即接管 stdout 行拆分/stderr/exit;api.onStop 杀子进程(SIGTERM)并
 *   await exit(限时兜底),清空在途 RPC 定时器并拒绝在途请求,零悬空句柄。子进程异常退出只
 *   api.log 不崩插件、不静默重启;绑定缓存 Map ≤512(超出淘汰最早项)。
 *
 * 与 OpenClaw 同类实现的差异:OpenClaw 的 signal 扩展直连 signal-cli daemon(Unix socket 多客户端、
 * 会话/回执/表情回应全量管理);本插件只做单子进程 stdio JSON-RPC 的最小收发面(文本消息、send),
 * 不做回执、打字、附件与多客户端握手。
 */
export default function setup(api: PluginApi, config: SignalConfig): void {
  if (!config?.account) throw new Error("signal: account 必填");
  const command = config.command ?? "signal-cli";
  const sendTimeoutMs = config.send_timeout_ms ?? 30_000;
  const triggerWords = config.trigger_words ?? ["/cospi"];
  const spawnImpl: SpawnLike = config.spawn ?? ((cmd, args) => nodeSpawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] }) as unknown as ChildLike);
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));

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
        api.log(`signal 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`signal 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
      return "身份未认领且认领服务暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
    }
  }
  // —— 公共小段结束 ——

  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— JSON-RPC 通道(stdio,一行一条)——
  let childProc: ChildLike | undefined;
  let rpcSeq = 0;
  interface PendingRpc {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    /** 取消本请求的超时定时器(闭包封装句柄,不外泄定时器类型)。 */
    cancelTimer: () => void;
  }
  const pending = new Map<number, PendingRpc>();

  function rpcRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const child = childProc;
    if (!child) return Promise.reject(new Error("signal: signal-cli 未运行"));
    const id = ++rpcSeq;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`signal ${method} 超时(${sendTimeoutMs}ms)`));
    }, sendTimeoutMs);
    pending.set(id, { resolve, reject, cancelTimer: () => clearTimeout(timer) });
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
    return promise;
  }

  /** 出站:JSON-RPC send(dm: recipient 数组;group: groupId),文本经 api.redact;失败抛错。 */
  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const kind = at > 0 ? target.slice(0, at) : "";
    const id = at > 0 ? target.slice(at + 1) : "";
    if (!id) throw new Error(`signal: bad target "${target}" (want dm:<number|uuid>|group:<groupId>)`);
    const params: Record<string, unknown> = { message: api.redact(text).text, account: config.account };
    if (kind === "group") params.groupId = id;
    else params.recipient = [id];
    await rpcRequest("send", params);
  }

  // —— 富卡片(issue#23/cospi#86):toolTrace 结构化渲染(旧字符串行渲染取消)+ live 卡语义
  //  (同 (target,sessionKey) 后续卡=更新帧)。本平台(signal-cli JSON-RPC 出站)无消息更新 API → 更新帧降级发新消息(不就地替换)。
  //  worker 报告按 sessionKey 归户并卡(同 sessionKey 多份报告=一张卡多段,不散卡);turn 错误态显式渲染不空卡;
  //  出站失败必抛=投递未确认,claim 释放重试(im_notify delivered 确认后落,防重复投递)。——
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

  /** OutputDoc → 纯文本:8 块词表全渲染,错误态显式呈现,不静默(渲染归渠道自己)。 */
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
    const prefix = "signal:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`signal worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "signal",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;无消息编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const env = (e.raw as { envelope?: SignalEnvelope } | undefined)?.envelope;
      const id = senderOf(env);
      return id ? { provider: "signal", external_id: id } : null;
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: (at > 0 ? t.slice(0, at) : "") === "group" ? ("group" as const) : ("dm" as const), id: t.slice(at + 1) };
    },
    capabilities: ["dm", "group"],
    // 无消息编辑面(signal-cli 无消息更新面)→ 不实现 stream;整份文档按纯文本 send 降级。
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  function senderOf(env: SignalEnvelope | undefined): string {
    const s = env?.sourceNumber ?? env?.sourceUuid ?? env?.source;
    return s === undefined || s === null || s === "" ? "" : String(s);
  }

  // —— 入站:receive 通知 → 认领/触发词门控 → ingest ——
  async function dispatch(envelope: SignalEnvelope): Promise<void> {
    const textRaw = envelope?.dataMessage?.message;
    if (typeof textRaw !== "string" || !textRaw.trim()) return; // 只认文本消息(回执/打字/附件忽略)
    const externalId = senderOf(envelope);
    if (!externalId) return;
    const groupId = envelope.dataMessage?.groupInfo?.groupId;
    const isGroup = groupId !== undefined && groupId !== null && groupId !== "";
    const target = isGroup ? `group:${String(groupId)}` : `dm:${externalId}`;
    let text = textRaw;
    if (!isGroup) {
      const deny = await gate("signal", externalId);
      if (deny) {
        await deliverText(target, deny).catch((e) => api.log(`signal 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        return;
      }
    } else {
      const hit = triggerWords.some((w) => !!w && text.includes(w));
      if (!hit) return;
      text = stripTriggers(text);
      if (!text) return;
    }
    await ingest({ target, user: externalId, text, raw: { envelope } });
  }

  function handleLine(line: string): void {
    if (stopped) return; // 停止后不再处理在飞行数据
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: RpcLine;
    try {
      msg = JSON.parse(trimmed) as RpcLine;
    } catch {
      api.log(`signal: 非 JSON 行已忽略: ${trimmed.slice(0, 120)}`);
      return;
    }
    if (msg.id !== undefined && msg.id !== null && pending.has(Number(msg.id))) {
      const p = pending.get(Number(msg.id))!;
      pending.delete(Number(msg.id));
      p.cancelTimer();
      if (msg.error) p.reject(new Error(`signal rpc error ${msg.error.code ?? ""}: ${msg.error.message ?? ""}`));
      else p.resolve(msg.result);
      return;
    }
    const envelope = msg.params?.envelope;
    if (envelope) {
      void dispatch(envelope).catch((e) => api.log(`signal dispatch: ${e instanceof Error ? e.message : e}`));
    }
  }

  function startChild(): void {
    const child = spawnImpl(command, [...(config.args ?? []), "-a", config.account, "jsonRpc"]);
    childProc = child;
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });
    child.stderr?.on("data", (chunk) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (s.trim()) api.log(`signal-cli stderr: ${s.trim().slice(0, 200)}`);
    });
    child.on("error", (err) => {
      api.log(`signal: signal-cli 进程错误(不崩插件): ${err.message}`);
    });
    child.on("exit", (code) => {
      if (childProc === child) childProc = undefined;
      if (!stopped) api.log(`signal: signal-cli 异常退出(code=${code}),仅记录不重启`);
      for (const [id, p] of pending) {
        p.cancelTimer();
        p.reject(new Error("signal: signal-cli 已退出"));
        pending.delete(id);
      }
    });
    api.log(`signal 启动: ${command} -a <account> jsonRpc`);
  }

  function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  let stopped = false;
  startChild();

  api.onStop(async () => {
    stopped = true;
    const child = childProc;
    childProc = undefined;
    if (child) {
      try {
        child.stdin.end?.();
      } catch {
        /* stdin 已关 */
      }
      const exitedRes = Promise.withResolvers<void>();
      child.on("exit", () => exitedRes.resolve());
      try {
        child.kill("SIGTERM");
      } catch {
        /* 进程已退 */
      }
      await Promise.race([exitedRes.promise, sleep(2000)]);
    }
    for (const [id, p] of pending) {
      p.cancelTimer();
      p.reject(new Error("signal: 插件已停止"));
      pending.delete(id);
    }
    bindCache.clear();
  });
}
