import { createHmac, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { IncomingMessage } from "node:http";
import type { PluginApi } from "@cospi/plugin";

/**
 * GitHub issue 双向同步(§43 / 设计单 04,自 cospi 5de9b5c 迁入)。
 *
 * 入站(webhook → /v1/plugin/github-sync/webhook):
 *   - 派单:带 dispatch_label(默认 `cospi`)的 issue opened/reopened/labeled → 建票,
 *     origin=`github:<owner>/<repo>#<n>`;同 origin 已有票=归并(第二来源不再建票)。
 *   - 防回声:actor/sender=bot_login 的事件直接吞(我们自己的回写触发的 webhook 不派单);
 *     HMAC(secret) 校验 X-Hub-Signature-256(未配 secret 则跳过,只用于测试/内网)。
 *   - 冲突优先级(纯函数 decideConflict):外部 close 只允许落在未开工(open)票上→ended;
 *     内部执行中(queued/working/waiting_*)或已终态→外部状态让位,内部为准。
 *
 * 出站(stage.changed 事件 → effects 队列):
 *   github 来源票每次 stage 变化入队一条幂等回写(once=`gh:<ticket>:<stage>`),
 *   handler 发 issue 评论 `cospi:stage:<stage>`;失败退避重试复用原行——重试不重复生效。
 *
 * 能力表(声明=使用,装载时硬闸):
 *   api.onEvent → "events";api.effect/api.onEffect → "effect";
 *   api.submit/api.findTicket/api.getTicket/api.closeTicket → "submit";api.http → "http"。
 * 市场侧适配(issue#9):请求体按 async-iterable 读(宿主 http 面契约);网络面可注入(cfg.fetch);
 * 出站评论 body 一律 api.redact 后再进网络;凭据经 api.env 读取,config 不写凭据字段。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/github-sync.ts", "name": "github-sync", "enabled": true,
 *     "permissions": ["events", "effect", "submit", "http"],
 *     "config": { "bot_login": "my-cospi-bot", "dispatch_label": "cospi" } }
 *   凭据不进 config(issue#22 终态):cospi env set github-sync:GITHUB_TOKEN <值>
 *   与 github-sync:GITHUB_WEBHOOK_SECRET <值>;私键 `<插件名>:<KEY>`,api.env 读取。
 */

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.3",
  env: [
    { name: "GITHUB_TOKEN", scope: "private", required: false, secret: true, desc: "发 issue 评论的凭据(token,出站回写)" },
    { name: "GITHUB_WEBHOOK_SECRET", scope: "private", required: false, secret: true, desc: "webhook 验签密钥(与 GitHub webhook 配置一致)" },
  ],
};

export interface GhConfig {
  base?: string;
  bot_login: string;
  dispatch_label?: string;
  user?: string;
  public?: boolean;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

export type ConflictVerdict = "ignore" | "close" | "hold_internal" | "settled";

/** 冲突三情形的纯判定(04 单验收:L1 纯函数)。queued=已派未落地,仍可撤。 */
export function decideConflict(ticketStage: string | undefined): ConflictVerdict {
  if (ticketStage === undefined) return "ignore";
  if (ticketStage === "open" || ticketStage === "queued") return "close";
  if (ticketStage === "ready" || ticketStage === "failed" || ticketStage === "ended") return "settled";
  return "hold_internal";
}

/** webhook 事件 → 动作(纯函数,L1 可测)。bot 事件=回声,吞。 */
export function classifyInbound(
  cfg: Pick<GhConfig, "bot_login" | "dispatch_label">,
  event: string,
  p: { action?: string; number?: number; repository?: { full_name: string }; labels?: { name: string }[]; issue?: { number: number; title: string; body?: string | null; labels?: { name: string }[] }; actor?: { login?: string }; sender?: { login?: string } },
): { kind: "ignore"; why: string } | { kind: "dispatch"; origin: string; title: string; body: string } | { kind: "close"; origin: string } {
  const login = p.actor?.login ?? p.sender?.login;
  if (login && login === cfg.bot_login) return { kind: "ignore", why: "echo(bot 自发事件)" };
  if (event !== "issues" || !p.repository?.full_name || !p.issue?.number) return { kind: "ignore", why: "非 issue 事件" };
  const origin = `github:${p.repository.full_name}#${p.issue.number}`;
  const label = cfg.dispatch_label ?? "cospi";
  const labeled = (p.issue.labels ?? []).some((l) => l.name === label);
  if (p.action === "closed") return { kind: "close", origin };
  if (labeled && (p.action === "opened" || p.action === "reopened" || p.action === "labeled")) {
    return { kind: "dispatch", origin, title: p.issue.title, body: p.issue.body ?? "" };
  }
  return { kind: "ignore", why: "无派单标记" };
}

/** 请求体按宿主 http 面的 async-iterable 契约读全量(IncomingMessage 与测试夹具同形)。 */
const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
};

function signatureOk(secret: string, sig: string | string[] | undefined, raw: string): boolean {
  const s = Array.isArray(sig) ? sig[0] : sig;
  if (!s?.startsWith("sha256=")) return false;
  const want = createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(s.slice(7), "hex");
  const b = Buffer.from(want, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, code: number, obj: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

export default function setup(api: PluginApi, cfg: GhConfig): void {
  if (!cfg?.bot_login) throw new Error("github-sync: bot_login required(防回声锚点)");
  const token = api.env.get("GITHUB_TOKEN"); // 私键 github-sync:GITHUB_TOKEN(发评论用,缺省不带鉴权头)
  const webhookSecret = api.env.get("GITHUB_WEBHOOK_SECRET"); // 未配跳过验签(只用于测试/内网)
  const base = cfg.base ?? "https://api.github.com";
  const doFetch: FetchLike = cfg.fetch ?? ((u, i) => fetch(u, i));
  /** 市场侧出口脱敏(issue#9):评论 body 一律过引擎凭据名单后再出门。 */
  const scrub = (t: string): string => api.redact(t).text;

  // 出站:github 来源票的 stage 变化 → 幂等回写评论
  api.onEvent((e) => {
    if (e.type !== "stage.changed" || !e.subject.startsWith("ticket:")) return;
    const ticketId = e.subject.slice(7);
    const d: unknown = e.data;
    const stage = d !== null && typeof d === "object" && "stage" in d && typeof d.stage === "string" ? d.stage : "";
    const t = api.getTicket(ticketId);
    if (!t?.origin?.startsWith("github:")) return;
    const m = /^github:(.+)#(\d+)$/.exec(t.origin);
    if (!m) return;
    api.effect({
      kind: "gh_writeback",
      payload: { repo: m[1], issue: Number(m[2]), body: `cospi:stage:${stage} ticket=${ticketId}` },
      once: `gh:${ticketId}:${stage}`,
    });
  });

  // 刻意设计(低危#10 注记):webhook 挂在 bearer 闸后——仅内网/隧道注入 Authorization 后可达。
  // 直连公网 GitHub 请前置一个注入 Bearer 的小代理(或后续提供 HMAC 自证通道)。
  api.onEffect("gh_writeback", async (p) => {
    const res = await doFetch(`${base}/repos/${p.repo}/issues/${p.issue}/comments`, {
      signal: AbortSignal.timeout(30_000),
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ body: scrub(String(p.body ?? "")) }),
    });
    if (!res.ok) throw new Error(`gh comments ${res.status}`);
  });

  // 入站:webhook
  api.http({
    method: "POST",
    path: "webhook",
    handler: async (req, res) => {
      const raw = await readBody(req);
      if (webhookSecret && !signatureOk(webhookSecret, req.headers["x-hub-signature-256"], raw)) {
        sendJson(res, 401, { error: "bad signature" });
        return true;
      }
      let payload: Parameters<typeof classifyInbound>[2];
      try {
        payload = JSON.parse(raw) as Parameters<typeof classifyInbound>[2];
      } catch {
        sendJson(res, 400, { error: "bad json" });
        return true;
      }
      const act = classifyInbound(cfg, String(req.headers["x-github-event"] ?? ""), payload);
      if (act.kind === "dispatch") {
        if (api.findTicket(act.origin)) {
          api.log(`merge ${act.origin}: 已有票,不再重复派单`);
          sendJson(res, 200, { ok: true, action: "merged" });
        } else {
          const { ticketId } = api.submit({ text: `${act.title}\n\n${act.body}`.trim(), user: cfg.user ?? "github", channel: `github:${payload.repository?.full_name}`, origin: act.origin, public: cfg.public });
          api.log(`dispatch ${act.origin} → ${ticketId}`);
          sendJson(res, 201, { ok: true, action: "dispatched", ticketId });
        }
      } else if (act.kind === "close") {
        const t = api.findTicket(act.origin);
        const verdict = decideConflict(t?.stage);
        const applied = verdict === "close" && t ? api.closeTicket(t.id, `external closed (${act.origin})`) : false;
        api.log(`close ${act.origin}: verdict=${verdict} applied=${applied}`);
        sendJson(res, 200, { ok: true, action: "close", verdict, applied });
      } else {
        sendJson(res, 200, { ok: true, action: "ignored", why: act.why });
      }
      return true;
    },
  });
}
