import { createHmac, timingSafeEqual } from "node:crypto";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

/**
 * custom-channel-bridge —— 企业自有渠道标准化桥接(issue #2 团队向治理)。
 * 把企业自有 IM/消息系统(HTTP POST 进、HTTP POST 出)翻译成标准渠道:入站验签后经 ingest
 * 进 Router,出站把回复投递回企业 Webhook。字段名/超时全部可配,不绑任何平台协议。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/custom-channel-bridge.ts", "name": "custom-channel-bridge",
 *     "enabled": true, "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(企业 Webhook 短请求入站);市场清单 transport=webhook
 *     "config": {
 *       "name": "acme-im",
 *       "user_field": "user", "text_field": "text",
 *       "target_field": "target", "group_field": "group",
 *       "timeout_ms": 10000
 *     } }
 *   凭据不进 config(issue#22 终态):cospi env set custom-channel-bridge:BRIDGE_INBOUND_SECRET <值>
 *   (出站投递再 set custom-channel-bridge:BRIDGE_OUTBOUND_URL;BRIDGE_OUTBOUND_TOKEN 可选,
 *   配了才带 authorization);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 能力面对账:channel=api.channel 注册标准渠道(ingest 入 Router、send 回企业),
 *   http=POST inbound 入站网关;两项声明与实际使用严格一致。
 * - 入站防伪造:X-Cospi-Timestamp/X-Cospi-Signature = hex(hmac_sha256(inbound_secret,
 *   `${ts}.${rawBody}`)),|now-ts| <= 300s 防重放,失败 401(timingSafeEqual,绝不 ===);
 *   缺必填字段(user/text/target 或 group)→ 400。
 * - 群聊隔离:group 字段非空 → target=`group:<group>`(群消息只回该群,私密报告不外泄),
 *   否则 target=`dm:<target>`;resolveTarget 按 `group:`/`dm:` 前缀翻译成 kind,id 剥前缀。
 * - 出站零外泄:send 文本先 api.redact 再进 body;outbound_token 只进 body 的 authorization
 *   字段(企业侧网关校验),不落日志。失败 throw 交渠道重试。
 * - 网络面可注入:cfg.fetch 缺省 globalThis.fetch;出站 AbortSignal.timeout(timeout_ms,
 *   缺省 10000)并随 onStop 中止(在途投递不悬空)。
 * - 字段映射 user_field/text_field/target_field/group_field(缺省 user/text/target/group),
 *   企业侧消息形状不改即可接入。
 */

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
    { name: "BRIDGE_INBOUND_SECRET", scope: "private", required: true, secret: true, desc: "入站 HMAC 验签密钥(inbound_secret)" },
    { name: "BRIDGE_OUTBOUND_URL", scope: "private", required: true, secret: true, desc: "出站投递地址(outbound_url,泄露即等于投递权)" },
    { name: "BRIDGE_OUTBOUND_TOKEN", scope: "private", required: false, secret: true, desc: "出站令牌(配了才带 authorization 头)" },
  ],
};

interface ChannelBridgeConfig {
  /** 渠道段名(入 Router 的渠道名,亦作 resolveSender 的 provider)。 */
  name: string;
  /** 入站字段映射,缺省 user/text/target/group。 */
  user_field?: string;
  text_field?: string;
  target_field?: string;
  group_field?: string;
  /** 出站超时(毫秒),缺省 10000。 */
  timeout_ms?: number;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

const MAX_ENTRIES = 512; // 无界表上限:超出淘汰最早项

export default function setup(api: PluginApi, config: ChannelBridgeConfig): void {
  if (!config?.name) throw new Error("custom-channel-bridge: name 必填(渠道段名)");
  const inboundSecret = api.env.require("BRIDGE_INBOUND_SECRET"); // 私键 custom-channel-bridge:BRIDGE_INBOUND_SECRET(缺=装载闸先拦,require 兜底 fail-loud)
  const outboundUrl = api.env.require("BRIDGE_OUTBOUND_URL"); // 私键 custom-channel-bridge:BRIDGE_OUTBOUND_URL(缺=装载闸先拦,require 兜底 fail-loud)
  const outboundToken = api.env.get("BRIDGE_OUTBOUND_TOKEN");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const userField = config.user_field ?? "user";
  const textField = config.text_field ?? "text";
  const targetField = config.target_field ?? "target";
  const groupField = config.group_field ?? "group";
  const timeoutMs = config.timeout_ms ?? 10_000;
  const shutdown = new AbortController(); // 停机时中止在途出站
  api.onStop(() => shutdown.abort());

  /** 出站:把回复投递回企业 Webhook;失败 throw 交渠道重试。 */
  async function deliverText(target: string, text: string): Promise<void> {
    const out: Record<string, string> = { target, text: api.redact(text).text };
    if (outboundToken) out.authorization = `Bearer ${outboundToken}`;
    const res = await doFetch(outboundUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(out),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), shutdown.signal]),
    });
    if (!res.ok) throw new Error(`custom-channel-bridge: send ${res.status}`);
    api.log(`custom-channel-bridge: 已投递 ${target}`);
  }

  // —— 输出契约 v2(issue#128):单形态 send(OutputDoc|string),渲染归渠道自己 ——
  //  出站回调企业 Webhook(无消息编辑面):OutputDoc 渲染后 POST,每个整份文档=一条新消息(不就地替换);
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
    const prefix = `${config.name}:`;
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
    void deliverDoc(target, doc).catch((e) => api.log(`custom-channel-bridge(${config.name}) worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: config.name,
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;本平台无消息编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => ({ provider: config.name, external_id: e.user }),
    resolveTarget: (t) => (t.startsWith("group:") ? { kind: "group", id: t.slice(6) } : { kind: "dm", id: t.replace(/^dm:/, "") }),
    capabilities: ["dm", "group"],
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  const sendJson = (
    res: { writeHead(code: number, headers: Record<string, string>): unknown; end(chunk?: string): unknown },
    code: number,
    obj: Record<string, unknown>,
  ): true => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
    return true;
  };
  const readRaw = async (req: { [Symbol.asyncIterator](): AsyncIterator<unknown> }): Promise<string> => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    return raw;
  };
  const pick = (o: Record<string, unknown>, key: string): string => {
    const v = o[key];
    return typeof v === "string" ? v : "";
  };
  /** 入站验签:hex(hmac_sha256(secret, `${ts}.${rawBody}`)) 常数时间比较,绝不 ===。 */
  function signatureOk(secret: string, sig: string, ts: number, raw: string): boolean {
    if (!sig || !Number.isFinite(ts)) return false;
    const got = Buffer.from(sig, "hex");
    const want = Buffer.from(createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex"), "hex");
    return got.length > 0 && got.length === want.length && timingSafeEqual(got, want);
  }

  // http:入站网关 POST inbound(企业侧消息 → 标准渠道 ingest)
  api.http({
    method: "POST",
    path: "inbound",
    handler: async (req, res) => {
      const raw = await readRaw(req);
      const ts = Number(req.headers["x-cospi-timestamp"]);
      const sig = String(req.headers["x-cospi-signature"] ?? "");
      if (!signatureOk(inboundSecret, sig, ts, raw)) return sendJson(res, 401, { error: "bad signature" });
      if (Math.abs(Date.now() / 1000 - ts) > 300) return sendJson(res, 401, { error: "stale timestamp" }); // 防重放
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { error: "bad json" });
      }
      const user = pick(body, userField);
      const text = pick(body, textField);
      const targetVal = pick(body, targetField);
      const groupVal = pick(body, groupField);
      if (!user || !text) return sendJson(res, 400, { error: `missing ${userField}/${textField}` });
      if (!targetVal && !groupVal) return sendJson(res, 400, { error: `missing ${targetField}/${groupField}` });
      // 群聊隔离:群消息只回该群 target,私聊 dm:<target>
      const target = groupVal ? `group:${groupVal}` : `dm:${targetVal}`;
      sendJson(res, 202, { accepted: true });
      await ingest({ target, user, text, raw: body }).catch((e) => api.log(`custom-channel-bridge: ingest 失败 ${e}`));
      return true;
    },
  });
  api.log(`custom-channel-bridge ready(${config.name}): POST /v1/plugin/custom-channel-bridge/inbound`);
}
