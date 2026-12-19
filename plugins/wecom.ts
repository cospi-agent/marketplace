import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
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
    { name: "WECOM_CORP_ID", scope: "private", required: true, desc: "企业 ID(corp_id)" },
    { name: "WECOM_SECRET", scope: "private", required: true, secret: true, desc: "企业应用 Secret(取 access token)" },
    { name: "WECOM_CALLBACK_TOKEN", scope: "private", required: true, secret: true, desc: "回调验签 token" },
    { name: "WECOM_AES_KEY", scope: "private", required: true, secret: true, desc: "回调消息体 AES 解密密钥(encoding_aes_key)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface WecomConfig {
  /** 自建应用 AgentId(收发消息用)。 */
  agent_id: string;
  /** 预授权外部账号 id 白名单(绕过认领,直接放行私聊)。 */
  allow_users?: string[];
  /** 群聊触发词(命中才 ingest,剥词后入库);默认 ["/cospi"]。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  /** 企业微信 API 基址;缺省 https://qyapi.weixin.qq.com(可指向回环 mock)。 */
  api_base?: string;
  fetch?: FetchLike;
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * 企业微信渠道插件:回调加解密入站(手写 AES-256-CBC,零 SDK 依赖)+ message/appchat 出站。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/wecom.ts", "name": "wecom", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(回调 webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "agent_id": "1000002", "allow_users": ["zhangsan"],
 *                 "trigger_words": ["/cospi"], "api_base": "https://qyapi.weixin.qq.com",
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set wecom:WECOM_CORP_ID <值> /
 *   wecom:WECOM_SECRET <值> / wecom:WECOM_CALLBACK_TOKEN <值> / wecom:WECOM_AES_KEY <值>;
 *   私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 回调解密(纯 node:crypto):EncodingAESKey 补 "=" base64 解码 32 字节为 key,AES-256-CBC,
 *   iv=key 前 16 字节,pkcs7 去填充;明文=16B 随机 + 4B 网络序长度 + msg + receiveid(尾部),
 *   receiveid 必须等于 corp_id,否则 401(防串租户)。
 * - 验签:msg_signature=sha1([token,timestamp,nonce,encrypt].sort().join("")),timingSafeEqual
 *   恒时比较,失败一律 401。GET callback=URL 验证(验签 + 解密 echostr,明文 msg 段原样 200 回显)。
 * - POST callback 只认 <MsgType>text</MsgType>(手写极简 XML 取标签,支持 CDATA):<ChatId> 非空 →
 *   `group:<ChatId>`(群聊仅触发词命中才 ingest,剥触发词),否则 `dm:<FromUserName>`(陌生人走配对);
 *   处理完回 200 空 body(可回 "")。resolveTarget 无状态前缀解析。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"wecom", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术;daemon 不可达
 *   fail-closed 拒绝。群聊不发配对码(防刷屏)。
 * - 出站:access_token 按 expires_in 缓存、提前 5min 重取(qqbot 风格);dm → /cgi-bin/message/send,
 *   group → /cgi-bin/appchat/send;文本一律 api.redact 后再进网络 body;出站超时 AbortSignal.timeout。
 * - 消息级去重(markSeen 幂等):去重键取稳定唯一者——MsgId;事件消息(无 MsgId)退化事件键
 *   Event+EventKey+FromUserName+CreateTime;键透传进 raw.MsgId。seen 表 Map ≤512(淘汰最早);
 *   已见过的键重放 → 正常 200 空 body 应答但零重复 ingest(幂等在 ingest 前拦,验签解密之后)。
 * - 绑定缓存 Map ≤512(超出淘汰最早项);onStop 清缓存,零悬空句柄。
 */
export default function setup(api: PluginApi, config: WecomConfig): void {
  if (!config?.agent_id) throw new Error("wecom: agent_id 必填");
  const corpId = api.env.require("WECOM_CORP_ID"); // 私键 wecom:WECOM_CORP_ID(缺=装载闸先拦,require 兜底 fail-loud)
  const appSecret = api.env.require("WECOM_SECRET");
  const callbackToken = api.env.require("WECOM_CALLBACK_TOKEN");
  const encodingAesKey = api.env.require("WECOM_AES_KEY");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const apiBase = (config.api_base ?? "https://qyapi.weixin.qq.com").replace(/\/+$/, "");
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
        api.log(`wecom 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`wecom 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
      return "身份未认领且认领服务暂不可用,本次消息已拒绝(fail-closed),请稍后重试或联系管理员。";
    }
  }
  // —— 公共小段结束 ——

  function xmlTag(xml: string, tag: string): string {
    const m = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`).exec(xml);
    return m ? (m[1] ?? m[2] ?? "") : "";
  }
  async function readBody(req: RawReq): Promise<string> {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(typeof c === "string" ? Buffer.from(c) : c);
    return Buffer.concat(parts).toString("utf8");
  }

  // —— 回调加解密(纯 node:crypto,零 SDK)——
  function decryptMsg(encryptB64: string): { msg: string; receiveid: string } {
    const key = Buffer.from(`${encodingAesKey}=`, "base64"); // 补 "=" 解码 32 字节
    if (key.length !== 32) throw new Error("wecom: encoding_aes_key base64 解码须为 32 字节");
    const data = Buffer.from(encryptB64, "base64");
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16)); // iv=key 前 16 字节
    decipher.setAutoPadding(false);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    const pad = plain[plain.length - 1]; // pkcs7 去填充(WeChat 以 32 字节块补齐)
    if (pad < 1 || pad > 32 || pad > plain.length) throw new Error("wecom: bad pkcs7 padding");
    const body = plain.subarray(0, plain.length - pad);
    if (body.length < 20) throw new Error("wecom: 明文过短");
    const msgLen = body.readUInt32BE(16); // 4B 网络序长度
    return {
      msg: body.subarray(20, 20 + msgLen).toString("utf8"),
      receiveid: body.subarray(20 + msgLen).toString("utf8"), // 尾部 receiveid
    };
  }
  /** msg_signature=sha1([token,timestamp,nonce,encrypt].sort().join("")),timingSafeEqual 恒时比较。 */
  function checkSignature(msgSignature: string, parts: [string, string, string, string]): boolean {
    const want = Buffer.from(createHash("sha1").update([...parts].sort().join("")).digest("hex"), "utf8");
    const got = Buffer.from(msgSignature, "utf8");
    return want.length === got.length && timingSafeEqual(want, got);
  }

  // —— 出站(access_token 按 expires_in 缓存,提前 5min 重取)——
  let token: { value: string; until: number } | undefined;
  async function accessToken(): Promise<string> {
    if (token && Date.now() < token.until) return token.value;
    const r = await doFetch(
      `${apiBase}/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(appSecret)}`,
      { signal: AbortSignal.timeout(30_000) },
    );
    const data = (await r.json()) as { access_token?: string; expires_in?: string | number };
    if (!data.access_token) throw new Error(`wecom gettoken: HTTP ${r.status}`);
    const ttl = Number(data.expires_in ?? 7200) * 1000 - 300_000;
    token = { value: data.access_token, until: Date.now() + Math.max(60_000, ttl) };
    return token.value;
  }

  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const kind = at > 0 ? target.slice(0, at) : "";
    const id = target.slice(at + 1);
    if (!id || (kind !== "dm" && kind !== "group")) {
      throw new Error(`wecom: bad target "${target}" (want dm:<userid>|group:<chatid>)`);
    }
    const tok = await accessToken();
    const pathname = kind === "group" ? "/cgi-bin/appchat/send" : "/cgi-bin/message/send";
    const body =
      kind === "group"
        ? { chatid: id, msgtype: "text", text: { content: api.redact(text).text } }
        : { touser: id, agentid: config.agent_id, msgtype: "text", text: { content: api.redact(text).text } };
    const r = await doFetch(`${apiBase}${pathname}?access_token=${encodeURIComponent(tok)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await r.json()) as { errcode?: number; errmsg?: string };
    if (!r.ok || (typeof data?.errcode === "number" && data.errcode !== 0)) {
      throw new Error(`wecom send: HTTP ${r.status} errcode=${data?.errcode ?? "?"}`);
    }
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  企业微信应用消息发后不可编辑 → 整份文档渲染后发新消息(同 (target,sessionKey) 后续快照=新消息承载最新整份文档)。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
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

  /** 整份文档出站:无编辑面 → 渲染后发新消息(HTTP 失败原样抛=投递未确认)。 */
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
    const prefix = "wecom:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`wecom worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "wecom",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;应用消息无编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const id = (e.raw as { FromUserName?: unknown } | undefined)?.FromUserName;
      return id === undefined || id === null || id === "" ? null : { provider: "wecom", external_id: String(id) };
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

  /** 剥触发词(群聊命中后入库前的文本整理)。 */
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  // —— 消息级去重(markSeen):键=MsgId,事件消息无 MsgId 退化事件键;Map ≤512 淘汰最早 ——
  const seenIds = new Map<string, number>();
  function markSeen(key: string): boolean {
    if (seenIds.has(key)) return false;
    seenIds.set(key, Date.now());
    if (seenIds.size > 512) seenIds.delete(seenIds.keys().next().value as string);
    return true;
  }

  // —— 入站回调(GET=URL 验证,POST=密文消息)——
  api.http({
    method: "GET",
    path: "callback",
    handler: (req, res, url) => {
      const q = url.searchParams;
      const ts = q.get("timestamp") ?? "";
      const nonce = q.get("nonce") ?? "";
      const echostr = q.get("echostr") ?? "";
      const sig = q.get("msg_signature") ?? "";
      if (!checkSignature(sig, [callbackToken, ts, nonce, echostr])) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("");
        return true;
      }
      try {
        const { msg, receiveid } = decryptMsg(echostr);
        if (receiveid !== corpId) {
          res.writeHead(401, { "content-type": "text/plain" });
          res.end("");
          return true;
        }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(msg); // URL 验证:明文 msg 段原样回显
      } catch (e) {
        api.log(`wecom echostr 解密失败: ${e instanceof Error ? e.message : e}`);
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("");
      }
      return true;
    },
  });

  api.http({
    method: "POST",
    path: "callback",
    handler: async (req, res, url) => {
      const rawBody = await readBody(req as unknown as RawReq);
      const q = url.searchParams;
      const ts = q.get("timestamp") ?? "";
      const nonce = q.get("nonce") ?? "";
      const sig = q.get("msg_signature") ?? "";
      const encrypt = xmlTag(rawBody, "Encrypt");
      const reject = (): true => {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("");
        return true;
      };
      if (!encrypt || !checkSignature(sig, [callbackToken, ts, nonce, encrypt])) return reject();
      let msgXml: string;
      try {
        const { msg, receiveid } = decryptMsg(encrypt);
        if (receiveid !== corpId) return reject(); // receiveid 不符 → 401(防串租户)
        msgXml = msg;
      } catch (e) {
        api.log(`wecom 回调解密失败: ${e instanceof Error ? e.message : e}`);
        return reject();
      }
      // 去重键=MsgId,事件消息(无 MsgId)退化事件键 Event+EventKey+FromUserName+CreateTime;
      // 已见键重放:200 空 body 照回、零重复 ingest(幂等在 ingest 前拦)
      const msgId = xmlTag(msgXml, "MsgId");
      let dedupKey = msgId;
      if (!dedupKey && xmlTag(msgXml, "MsgType") === "event") {
        dedupKey = `${xmlTag(msgXml, "Event")}+${xmlTag(msgXml, "EventKey")}+${xmlTag(msgXml, "FromUserName")}+${xmlTag(msgXml, "CreateTime")}`;
      }
      if (dedupKey && !markSeen(dedupKey)) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("");
        return true;
      }
      if (xmlTag(msgXml, "MsgType") !== "text") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("");
        return true;
      }
      const fromUser = xmlTag(msgXml, "FromUserName");
      const chatId = xmlTag(msgXml, "ChatId");
      const agentId = xmlTag(msgXml, "AgentID");
      let text = xmlTag(msgXml, "Content");
      if (!fromUser || !text.trim()) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("");
        return true;
      }
      const raw = { MsgId: dedupKey, FromUserName: fromUser, ChatId: chatId, AgentID: agentId };
      if (chatId) {
        // 群聊:不发配对码(防刷屏);仅触发词命中才 ingest(剥触发词)
        if (!triggerWords.some((w) => !!w && text.includes(w))) {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("");
          return true;
        }
        text = stripTriggers(text);
        if (!text) {
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("");
          return true;
        }
        await ingest({ target: `group:${chatId}`, user: fromUser, text, raw });
      } else {
        const deny = await gate("wecom", fromUser);
        if (deny) {
          await deliverText(`dm:${fromUser}`, deny).catch((e) => api.log(`wecom 拒绝话术发送失败: ${e instanceof Error ? e.message : e}`));
        } else {
          await ingest({ target: `dm:${fromUser}`, user: fromUser, text, raw });
        }
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("");
      return true;
    },
  });

  api.onStop(() => {
    token = undefined;
    seenIds.clear();
    bindCache.clear();
  });
}
