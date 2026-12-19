import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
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
    { name: "WECHAT_APP_ID", scope: "private", required: true, desc: "应用 ID(app_id,取 access token)" },
    { name: "WECHAT_APP_SECRET", scope: "private", required: true, secret: true, desc: "应用 Secret(取 access token)" },
    { name: "WECHAT_CALLBACK_TOKEN", scope: "private", required: true, secret: true, desc: "回调验签 token" },
    { name: "WECHAT_AES_KEY", scope: "private", required: true, secret: true, desc: "回调消息体 AES 解密密钥(encoding_aes_key)" },
    { name: "COSPI_TOKEN", scope: "shared", required: false, secret: true, desc: "daemon 受信面令牌(不配读 <stateDir>/daemon.secret)" },
  ],
};

interface WechatConfig {
  /** 出站模式:custom(默认,客服消息接口)或 passive(回调请求内被动回复);api.channel send() 恒走 custom。 */
  reply_mode?: "custom" | "passive";
  /** 预授权外部账号(openid)白名单(绕过认领,直接放行)。 */
  allow_users?: string[];
  /** 触发词(可选保留:配置后命中才 ingest,剥词后入库);缺省不设防,全部文本入库。 */
  trigger_words?: string[];
  /** cospi daemon 地址(认领面);缺省读 <stateDir>/gw.json 的 port。 */
  daemon_url?: string;
  /** 微信 API 基址;缺省 https://api.weixin.qq.com(可指向回环 mock)。 */
  api_base?: string;
  fetch?: FetchLike;
}

type RawReq = { headers: Record<string, unknown>; [Symbol.asyncIterator](): AsyncIterator<Buffer | string> };

/**
 * 微信公众号/服务号会话消息渠道:公众平台回调验签 + AES-256-CBC 加解密入站(手写,零 SDK 依赖)
 * + 被动回复/客服消息双模式出站。
 *
 * 范围决策(已定):「微信 message」= 微信公众平台(订阅号/服务号)会话消息通道——个人微信用户向
 * 公众号发消息,机器人经被动回复/客服消息接口回话。个人微信私聊/群聊无官方机器人 API(hook/协议栈
 * 方案属第三方非官方,非目标,不做);微信客服(kf.weixin.qq.com)为另一官方面,留作后续扩展,本插件
 * 不做。会话语义:公众号只有单聊(用户 openid ↔ 公众号),无群聊 → capabilities 只声明 ["dm"]。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/wechat.ts", "name": "wechat", "enabled": true,
 *     "permissions": ["channel", "http"],
 *     "requires_host": [], "min_core_version": "0.3.0",  // 无宿主依赖(回调 webhook 短请求入站);市场清单 transport=webhook
 *     "config": { "reply_mode": "custom", "allow_users": ["openid-xxx"], "trigger_words": [],
 *                 "api_base": "https://api.weixin.qq.com",
 *                 "daemon_url": "http://127.0.0.1:3000" } }
 *   凭据不进 config(issue#22 终态):cospi env set wechat:WECHAT_APP_ID <值> /
 *   wechat:WECHAT_APP_SECRET <值> / wechat:WECHAT_CALLBACK_TOKEN <值> / wechat:WECHAT_AES_KEY <值>;
 *   私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 回调验签(公众平台 msg_signature,SHA1):msg_signature=sha1([token,timestamp,nonce,encrypt]
 *   .sort().join("")),timingSafeEqual 恒时比较,失败一律 401,绝不 ingest。
 * - 回调解密(纯 node:crypto):EncodingAESKey 补 "=" base64 解码 32 字节为 key,AES-256-CBC,
 *   iv=key 前 16 字节,pkcs7 去填充(32 字节块补齐);明文=16B 随机 + 4B 网络序长度 + msg + appid
 *   (尾部),appid 必须等于应用 AppID(env 供给),否则 401(防串租户)。GET callback=URL 验证:验签 +
 *   解密 echostr,明文 msg 段原样 200 回显。
 * - 入站 MsgType=text:MsgId 去重(微信回调失败会重发,Map≤512 超出淘汰最早项)→ 触发词(可选)
 *   → 陌生人配对门控 → `dm:<openid>` ingest;MsgType 非 text/未知与非 subscribe/unsubscribe 事件
 *   只 log 登记,不 ingest;Event=subscribe 陌生人 → 认领码话术、已绑定 → 一句欢迎语,均不 ingest;
 *   Event=unsubscribe 只 log。
 * - 陌生人拦截 + Pairing 认领(公共小段):私聊先过绑定判定(allow_users 直通,或 daemon 受信面
 *   /v1/admin/identity {op:"list"} 里该 {provider:"wechat", external_id} 的 person_id 非空;
 *   结果 60s TTL 缓存)。未绑定者绝不 ingest、绝不静默映射,发一次性认领码话术(claim_code,本人到
 *   WebApp/CLI 执行 cospi identity bind);daemon 不可达/出错 fail-closed 拒绝。公众号无群聊,
 *   无群聊触发词面。
 * - 出站双模式(config.reply_mode,默认 "custom"):passive → 回调请求内直接回加密 XML 被动回复
 *   (5 秒窗口语义:处理完 ingest/门控后立即在响应体回加密回复文本);custom → 客服消息接口
 *   POST /cgi-bin/message/custom/send。api.channel send() 恒走 custom(passive 模式下 send 也走
 *   custom:被动回复只能搭回调响应,主动回话别无他路);errcode=45015(48 小时会话窗口超限)抛明确
 *   错误 + api.log,不静默吞。无回复需求一律 200 回纯文本 "success"(官方约定的空回复;空响应会被
 *   微信按失败重发,回 "success" 保持幂等)。
 * - 出站文本一律 api.redact 后再进网络 body/响应体;access_token 按 expires_in 缓存、提前 5min
 *   重取,token/发送/认领面全部 AbortSignal.timeout 超时;网络面可注入(cfg.fetch 缺省
 *   globalThis.fetch)。
 * - 生命周期:零轮询零定时器(无句柄);MsgId 去重表与绑定缓存 Map ≤512;onStop 清 token 与全部
 *   缓存,零悬空句柄。
 */
export default function setup(api: PluginApi, config: WechatConfig): void {
  const appId = api.env.require("WECHAT_APP_ID"); // 私键 wechat:WECHAT_APP_ID(缺=装载闸先拦,require 兜底 fail-loud)
  const appSecret = api.env.require("WECHAT_APP_SECRET");
  const callbackToken = api.env.require("WECHAT_CALLBACK_TOKEN");
  const encodingAesKey = api.env.require("WECHAT_AES_KEY");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const apiBase = (config.api_base ?? "https://api.weixin.qq.com").replace(/\/+$/, "");
  const replyMode = config.reply_mode ?? "custom";
  const triggerWords = config.trigger_words ?? [];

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
        api.log(`wechat 身份校验失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
      api.log(`wechat 认领码签发失败(fail-closed): ${e instanceof Error ? e.message : e}`);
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
  function aesKey(): Buffer {
    const key = Buffer.from(`${encodingAesKey}=`, "base64"); // 补 "=" 解码 32 字节
    if (key.length !== 32) throw new Error("wechat: encoding_aes_key base64 解码须为 32 字节");
    return key;
  }
  function decryptMsg(encryptB64: string): { msg: string; appid: string } {
    const key = aesKey();
    const data = Buffer.from(encryptB64, "base64");
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16)); // iv=key 前 16 字节
    decipher.setAutoPadding(false);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    const pad = plain[plain.length - 1]; // pkcs7 去填充(32 字节块补齐)
    if (pad < 1 || pad > 32 || pad > plain.length) throw new Error("wechat: bad pkcs7 padding");
    const body = plain.subarray(0, plain.length - pad);
    if (body.length < 20) throw new Error("wechat: 明文过短");
    const msgLen = body.readUInt32BE(16); // 4B 网络序长度
    return {
      msg: body.subarray(20, 20 + msgLen).toString("utf8"),
      appid: body.subarray(20 + msgLen).toString("utf8"), // 尾部 appid
    };
  }
  function encryptMsg(msgXml: string): string {
    const key = aesKey();
    const msgBuf = Buffer.from(msgXml, "utf8");
    const plain = Buffer.concat([randomBytes(16), Buffer.alloc(4), msgBuf, Buffer.from(appId, "utf8")]);
    plain.writeUInt32BE(msgBuf.length, 16);
    const pad = 32 - (plain.length % 32);
    const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
    const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
  }
  /** msg_signature=sha1([token,timestamp,nonce,encrypt].sort().join("")),timingSafeEqual 恒时比较。 */
  function checkSignature(msgSignature: string, parts: [string, string, string, string]): boolean {
    const want = Buffer.from(createHash("sha1").update([...parts].sort().join("")).digest("hex"), "utf8");
    const got = Buffer.from(msgSignature, "utf8");
    return want.length === got.length && timingSafeEqual(want, got);
  }
  /** 被动回复响应体:加密 XML 信封(<Encrypt/>+<MsgSignature/>+<TimeStamp/>+<Nonce/>),明文为回复消息 XML。 */
  function passiveReply(toUser: string, content: string): string {
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(8).toString("hex");
    const msg =
      `<xml><ToUserName><![CDATA[${toUser}]]></ToUserName><FromUserName><![CDATA[${appId}]]></FromUserName>` +
      `<CreateTime>${ts}</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${content}]]></Content></xml>`;
    const enc = encryptMsg(msg);
    const sig = createHash("sha1").update([callbackToken, ts, nonce, enc].sort().join("")).digest("hex");
    return (
      `<xml><Encrypt><![CDATA[${enc}]]></Encrypt><MsgSignature><![CDATA[${sig}]]></MsgSignature>` +
      `<TimeStamp>${ts}</TimeStamp><Nonce><![CDATA[${nonce}]]></Nonce></xml>`
    );
  }

  // —— 出站(access_token 按 expires_in 缓存,提前 5min 重取;send 恒走客服消息接口)——
  let token: { value: string; until: number } | undefined;
  async function accessToken(): Promise<string> {
    if (token && Date.now() < token.until) return token.value;
    const r = await doFetch(
      `${apiBase}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`,
      { signal: AbortSignal.timeout(10_000) },
    );
    const data = (await r.json()) as { access_token?: string; expires_in?: string | number; errcode?: number; errmsg?: string };
    if (!data.access_token) throw new Error(`wechat token: HTTP ${r.status} errcode=${data.errcode ?? "?"} errmsg=${data.errmsg ?? ""}`);
    const ttl = Number(data.expires_in ?? 7200) * 1000 - 300_000; // 提前 5min 刷新
    token = { value: data.access_token, until: Date.now() + Math.max(60_000, ttl) };
    return token.value;
  }

  async function deliverText(target: string, text: string): Promise<void> {
    const at = target.indexOf(":");
    const kind = at > 0 ? target.slice(0, at) : "";
    const id = target.slice(at + 1);
    if (!id || kind !== "dm") {
      throw new Error(`wechat: bad target "${target}" (want dm:<openid>)`);
    }
    const tok = await accessToken();
    const r = await doFetch(`${apiBase}/cgi-bin/message/custom/send?access_token=${encodeURIComponent(tok)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ touser: id, msgtype: "text", text: { content: api.redact(text).text } }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await r.json()) as { errcode?: number; errmsg?: string };
    if (data?.errcode === 45015) {
      // 48 小时会话窗口超限:明确抛错 + 登记,不静默吞
      api.log(`wechat 客服消息会话窗口超限(errcode=45015,48h)touser=${id}`);
      throw new Error(`wechat custom/send: errcode=45015 会话窗口超限(48h),touser=${id}`);
    }
    if (!r.ok || (typeof data?.errcode === "number" && data.errcode !== 0)) {
      throw new Error(`wechat custom/send: HTTP ${r.status} errcode=${data?.errcode ?? "?"} errmsg=${data?.errmsg ?? ""}`);
    }
  }

  // —— 输出契约 v2(#128):一条消息=一张可寻址文档,单形态 send(OutputDoc|string);渲染归渠道自己 ——
  //  被动回复/客服消息发后不可编辑 → 整份文档渲染后发新消息(恒走客服消息;同 (target,sessionKey) 后续快照=新消息承载最新整份文档)。
  //  worker 报告按 sessionKey 归户并入同一 live 文档(不散发);turn 错误态显式渲染不空文档;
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

  /** 整份文档出站:无编辑面 → 渲染后交既有 deliverText(恒走客服消息),HTTP 失败原样抛(投递未确认)。 */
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
    const prefix = "wechat:";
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
    void deliverDoc(target, doc).catch((e) => api.log(`wechat worker-report 投递失败: ${e instanceof Error ? e.message : e}`));
  }

  const ingest = api.channel({
    name: "wechat",
    // issue#128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位;客服消息/被动回复无编辑面 → 不实现 stream(核心降级整份 send)。
    manifest_version: 2,
    resolveSender: (e) => {
      const id = (e.raw as { FromUserName?: unknown } | undefined)?.FromUserName;
      return id === undefined || id === null || id === "" ? null : { provider: "wechat", external_id: String(id) };
    },
    resolveTarget: (t) => {
      const at = t.indexOf(":");
      return { kind: "dm" as const, id: at > 0 ? t.slice(at + 1) : t };
    },
    capabilities: ["dm"],
    send: sendOutput,
    caps: { stream: false, formats: ["report", "approval", "brief"], callbacks: false },
    onWorkerReport,
  });

  /** 剥触发词(命中后入库前的文本整理)。 */
  function stripTriggers(t: string): string {
    let out = t;
    for (const w of triggerWords) if (w) out = out.split(w).join(" ");
    return out.replace(/\s+/g, " ").trim();
  }

  /** MsgId 去重表(微信回调失败会重发;≤512 超出淘汰最早项)。 */
  const seen = new Map<string, number>();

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
        const { msg, appid } = decryptMsg(echostr);
        if (appid !== appId) {
          res.writeHead(401, { "content-type": "text/plain" });
          res.end("");
          return true;
        }
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(msg); // URL 验证:明文 msg 段原样回显
      } catch (e) {
        api.log(`wechat echostr 解密失败: ${e instanceof Error ? e.message : e}`);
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
      const done = (body: string, contentType = "text/plain; charset=utf-8"): true => {
        res.writeHead(200, { "content-type": contentType });
        res.end(body);
        return true;
      };
      if (!encrypt || !checkSignature(sig, [callbackToken, ts, nonce, encrypt])) return reject();
      let msgXml: string;
      try {
        const { msg, appid } = decryptMsg(encrypt);
        if (appid !== appId) return reject(); // appid 不符 → 401(防串租户)
        msgXml = msg;
      } catch (e) {
        api.log(`wechat 回调解密失败: ${e instanceof Error ? e.message : e}`);
        return reject();
      }
      const fromUser = xmlTag(msgXml, "FromUserName");
      const msgType = xmlTag(msgXml, "MsgType");
      const raw = {
        ToUserName: xmlTag(msgXml, "ToUserName"),
        FromUserName: fromUser,
        MsgType: msgType,
        MsgId: xmlTag(msgXml, "MsgId"),
        Event: xmlTag(msgXml, "Event"),
      };
      let reply: string | undefined; // 同步话术:passive → 加密响应体;custom → 客服消息
      if (msgType === "text") {
        const msgId = raw.MsgId;
        let text = xmlTag(msgXml, "Content");
        if (fromUser && text.trim()) {
          if (msgId && seen.has(msgId)) {
            api.log(`wechat MsgId=${msgId} 重放去重,不重复 ingest`);
          } else {
            if (msgId) {
              seen.set(msgId, Date.now());
              if (seen.size > 512) seen.delete(seen.keys().next().value as string);
            }
            const words = triggerWords.filter((w) => !!w);
            if (words.length === 0 || words.some((w) => text.includes(w))) {
              if (words.length) text = stripTriggers(text);
              if (text) {
                const deny = await gate("wechat", fromUser);
                if (deny) reply = deny;
                else await ingest({ target: `dm:${fromUser}`, user: fromUser, text, raw });
              }
            }
          }
        }
      } else if (msgType === "event") {
        const event = raw.Event.toLowerCase();
        if (event === "subscribe" && fromUser) {
          const deny = await gate("wechat", fromUser);
          reply = deny ?? "欢迎关注,直接发消息即可与助手对话。"; // 已绑定 → 一句欢迎语,不 ingest
        } else if (event === "unsubscribe") {
          api.log(`wechat unsubscribe 登记: ${fromUser}(不 ingest)`);
        } else {
          api.log(`wechat 事件登记(不 ingest): Event=${event || "?"} FromUserName=${fromUser}`);
        }
      } else {
        api.log(`wechat 非 text 消息登记(不 ingest): MsgType=${msgType || "?"} MsgId=${raw.MsgId}`);
      }
      // —— 响应:passive 有话术回加密 XML;其余一律 200 "success"(官方空回复约定,防重发)——
      if (reply && replyMode === "passive" && fromUser) {
        return done(passiveReply(fromUser, api.redact(reply).text), "text/xml; charset=utf-8");
      }
      if (reply && fromUser) {
        await deliverText(`dm:${fromUser}`, reply).catch((e) => api.log(`wechat 话术发送失败: ${e instanceof Error ? e.message : e}`));
      }
      return done("success");
    },
  });

  api.onStop(() => {
    token = undefined;
    bindCache.clear();
    seen.clear();
  });
}
