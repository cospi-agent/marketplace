import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * approval-im —— 审批效果消费与交互回执(issue #2 团队向治理)。
 * 把内核 create_approval 效果接成可交互的审批卡片发给审批渠道,再把外部审批系统的
 * approve/reject 决议验签后回写进引擎(trigger),形成「发起 → 审批 → 回写」闭环。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/approval-im.ts", "name": "approval-im", "enabled": true,
 *     "permissions": ["effect", "http", "events", "trigger"],
 *     "config": {
 *       "approvers": ["alice", "bob"],
 *       "timeout_s": 3600
 *     } }
 *   凭据不进 config(issue#22 终态):cospi env set approval-im:APPROVAL_WEBHOOK_SECRET <值>
 *   (外发卡片再 set approval-im:APPROVAL_CARD_WEBHOOK);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 能力面对账:effect=消费全局效果 create_approval(core engine.approvalCreate 产出,全局字不加
 *   前缀),http=POST decision 审批决议回调,events=approval.created(subject `apr:<ref>`)预登记
 *   ref(回调真实性锚),trigger=审批结果回写引擎(approval.decided,key=`approval:<ref>`)。
 *   四项声明与实际使用严格一致。
 * - 幂等两层:出站发卡前查 <stateDir>/approval-im.json 的 sent,同一 ref 重放绝不二次 POST
 *   (发送成功才记 sent;失败 throw 抛回效果队列退避重试,故失败后可重发);入站决议同 ref 只
 *   trigger 一次——本地已有决议或 trigger 返回 deduped 一律 200 {ok:true, deduped:true}。
 * - 防重放:决议验签 sig === hex(hmac_sha256(webhook_secret, `${ts}.${rawBody}`)) 且 |now-ts| <= 300s
 *   (失败 401,比较走 timingSafeEqual);签名材料里的 rawBody 为「sig 字段值置空」的原文
 *   (顶层 sig 键唯一;发送方先以 sig:"" 序列化并签名,再回填 64 位 hex——签名材料无循环)。
 * - 权限闸:approvers 非空时决议人必须在列(否则 403);decision 只认 approve/reject(400);
 *   ref 未登记(不在 pending/sent)或登记已超 timeout_s(缺省 3600s 审批窗口)→ 404。
 * - 出站零外泄:卡片 JSON 与决议文本一律 api.redact 后再发/再回写,fields 等敏感字段不留明文。
 * - 网络面可注入:cfg.fetch 缺省 globalThis.fetch;出站带 AbortSignal.timeout(10_000) 并随
 *   onStop 中止(在途发卡不悬空;中断的卡片由效果队列重试补发)。
 * - 状态文件 <stateDir>/approval-im.json:pending/sent=ref→登记时刻(ms),decided=ref→决议;
 *   各表上限 512,超出淘汰最早项。
 */

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.3",
  env: [
    { name: "APPROVAL_WEBHOOK_SECRET", scope: "private", required: true, secret: true, desc: "出站/入站共用 HMAC 签名密钥(webhook_secret)" },
    { name: "APPROVAL_CARD_WEBHOOK", scope: "private", required: false, secret: true, desc: "出站审批卡片的投递 Webhook 地址(不配只登记不外发)" },
  ],
};

interface ApprovalImConfig {
  /** 允许做决议的审批人白名单;空/缺省=不设限。 */
  approvers?: string[];
  /** 审批窗口(秒):登记超时的 ref 视为过期,detail 回 404;缺省 3600。 */
  timeout_s?: number;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

/** create_approval 效果载荷(core engine.approvalCreate 产出)。 */
interface ApprovalPayload {
  ref: string;
  template_id?: string;
  fields?: Record<string, unknown>;
  user?: string;
  channel?: string;
  person?: string;
}

/** 状态文件形状(pending/sent 值=登记时刻 ms;decided 值=决议)。 */
interface ApprovalState {
  pending: Record<string, number>;
  sent: Record<string, number>;
  decided: Record<string, string>;
}

const MAX_ENTRIES = 512; // 无界表上限:超出淘汰最早项

export default function setup(api: PluginApi, config: ApprovalImConfig): void {
  const webhookSecret = api.env.require("APPROVAL_WEBHOOK_SECRET"); // 私键 approval-im:APPROVAL_WEBHOOK_SECRET(缺=装载闸先拦,require 兜底 fail-loud)
  const targetChannel = api.env.get("APPROVAL_CARD_WEBHOOK");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const approvers = config.approvers ?? [];
  const timeoutMs = (config.timeout_s ?? 3600) * 1000;
  const stateFile = join(api.stateDir, "approval-im.json");
  const shutdown = new AbortController(); // 停机时中止在途出站
  api.onStop(() => shutdown.abort());

  // —— 状态(持久化;每次变更即落盘,重启后幂等锚不丢)——
  const load = (): ApprovalState => {
    let parsed: Partial<ApprovalState> = {};
    try {
      parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<ApprovalState>;
    } catch {
      // 无文件/坏文件=空态(重建,不吞业务错误)
    }
    return {
      pending: parsed.pending && typeof parsed.pending === "object" ? parsed.pending : {},
      sent: parsed.sent && typeof parsed.sent === "object" ? parsed.sent : {},
      decided: parsed.decided && typeof parsed.decided === "object" ? parsed.decided : {},
    };
  };
  const save = (st: ApprovalState): void => writeFileSync(stateFile, JSON.stringify(st));
  const setCap = (tab: Record<string, unknown>, key: string, value: unknown): void => {
    tab[key] = value;
    const keys = Object.keys(tab);
    if (keys.length > MAX_ENTRIES) delete tab[keys[0]]; // 插入序最早
  };

  // —— 签名(hex(hmac_sha256(secret, `${ts}.${body}`)),常数时间比较,绝不 ===)——
  const sign = (secret: string, ts: number, body: string): string =>
    createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
  function signatureOk(secret: string, sig: string, ts: number, body: string): boolean {
    if (!sig || !Number.isFinite(ts)) return false;
    const got = Buffer.from(sig, "hex");
    const want = Buffer.from(sign(secret, ts, body), "hex");
    return got.length > 0 && got.length === want.length && timingSafeEqual(got, want);
  }

  // events:审批单已建(core approval.created,subject `apr:<ref>`)→ 预登记,detail 据此验 ref 真实
  api.onEvent((e) => {
    if (e.type !== "approval.created") return;
    const subject = String(e.subject ?? "");
    if (!subject.startsWith("apr:")) return;
    const ref = subject.slice(4);
    if (!ref) return;
    const st = load();
    setCap(st.pending, ref, Date.now());
    save(st);
    api.log(`approval-im: 预登记 ${ref}`);
  });

  // effect:消费全局效果 create_approval → 发审批卡片(幂等:同 ref 不二次 POST)
  api.onEffect("create_approval", async (payload: Record<string, unknown>) => {
    const p = payload as ApprovalPayload;
    if (typeof p?.ref !== "string" || !p.ref) throw new Error("approval-im: create_approval 缺 ref(fail-fast 回效果队列)");
    const ref = p.ref;
    const template = typeof p.template_id === "string" ? p.template_id : "";
    const user = typeof p.user === "string" ? p.user : "";
    const person = typeof p.person === "string" ? p.person : "";
    const channel = typeof p.channel === "string" ? p.channel : "";
    const fields = p.fields && typeof p.fields === "object" ? Object.entries(p.fields as Record<string, unknown>) : [];
    const fieldSummary =
      fields.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(" ") || "(无)";
    // 摘要含 ref/模板/发起人/字段,全部文本过 api.redact
    const summary = api.redact(
      `审批 ${ref} · 模板 ${template} · 发起人 ${user}${person ? `/${person}` : ""} · 渠道 ${channel} · 字段 ${fieldSummary}`,
    ).text;
    const card = { ref, template_id: template, approver_actions: ["approve", "reject"], summary };

    const now = Date.now();
    if (!targetChannel) {
      const st = load();
      setCap(st.pending, ref, now); // 只登记不外发
      save(st);
      api.log(`approval-im: ${ref} 只登记(未配 target_channel)`);
      return;
    }
    const st = load();
    if (st.sent[ref]) {
      api.log(`approval-im: ${ref} 已发卡,重放跳过`);
      return;
    }
    const body = api.redact(JSON.stringify(card)).text; // 出站 body 脱敏,零明文
    const ts = Math.floor(now / 1000);
    const res = await doFetch(targetChannel, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Cospi-Timestamp": String(ts),
        "X-Cospi-Signature": sign(webhookSecret, ts, body),
      },
      body,
      signal: AbortSignal.any([AbortSignal.timeout(10_000), shutdown.signal]),
    });
    if (!res.ok) throw new Error(`approval-im: 发卡 ${res.status}`); // 抛回效果队列退避重试;sent 未记
    const st2 = load();
    setCap(st2.sent, ref, now); // 成功才记
    save(st2);
    api.log(`approval-im: 已发卡 ${ref}`);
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

  // http:审批决议回调 POST decision {ref, decision, approver, ts, sig}
  api.http({
    method: "POST",
    path: "decision",
    handler: async (req, res) => {
      const raw = await readRaw(req);
      let body: { ref?: unknown; decision?: unknown; approver?: unknown; ts?: unknown; sig?: unknown };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return sendJson(res, 400, { error: "bad json" });
      }
      const ts = Number(body.ts);
      const sig = typeof body.sig === "string" ? body.sig : "";
      // 签名材料:rawBody 把 sig 字段值置空(顶层 sig 键唯一)
      const signingBody = raw.replace(/("sig"\s*:\s*")[^"]*(")/, "$1$2");
      if (!signatureOk(webhookSecret, sig, ts, signingBody)) return sendJson(res, 401, { error: "bad signature" });
      if (Math.abs(Date.now() / 1000 - ts) > 300) return sendJson(res, 401, { error: "stale timestamp" });

      const ref = typeof body.ref === "string" ? body.ref : "";
      const decision = typeof body.decision === "string" ? body.decision : "";
      const approver = typeof body.approver === "string" ? body.approver : "";
      if (approvers.length > 0 && !approvers.includes(approver)) return sendJson(res, 403, { error: "approver not allowed" });
      if (decision !== "approve" && decision !== "reject") return sendJson(res, 400, { error: "bad decision" });

      const st = load();
      const reg = st.pending[ref] ?? st.sent[ref];
      if (reg === undefined) return sendJson(res, 404, { error: "unknown ref" });
      if (Date.now() - reg >= timeoutMs) {
        delete st.pending[ref];
        delete st.sent[ref];
        save(st);
        return sendJson(res, 404, { error: "approval expired" });
      }
      // 幂等:同 ref 决议只回写一次(本地决议或 trigger key 去重 → 200 deduped)
      if (st.decided[ref]) return sendJson(res, 200, { ok: true, deduped: true });
      const text = api.redact(`审批 ${ref}: ${decision} by ${approver}`).text;
      const r = api.trigger({ kind: "approval.decided", text, source: "webhook", key: `approval:${ref}` });
      const st2 = load();
      setCap(st2.decided, ref, decision);
      save(st2);
      if (r.deduped) return sendJson(res, 200, { ok: true, deduped: true });
      api.log(`approval-im: 决议 ${ref}=${decision}(${approver})`);
      return sendJson(res, 201, { ok: true });
    },
  });
  api.log(`approval-im ready: POST /v1/plugin/approval-im/decision {ref,decision,approver,ts,sig}`);
}
