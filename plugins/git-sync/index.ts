import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { IncomingMessage } from "node:http";
import type { PluginApi } from "@cospi/plugin";

/**
 * Git 托管 issue 标签派单与状态回写多平台插件(issue #14,github-sync 的多平台推广)。
 *
 * 支持 GitHub / GitHub Enterprise、GitLab(含自建)、Gitea/Forgejo(API v1);
 * provider 识别与 git-mr 同款策略(自实现):cfg.provider 显式 > cfg.api_base 形态 > remote URL 探测。
 *
 * 入站(webhook → /v1/plugin/git-sync/webhook):
 *   - 派单:带 dispatch_label(默认 `cospi`)的 issue opened/reopened/labeled(GitLab: open/reopen/update
 *     且带标签)→ 建票,origin=`<provider>:<repo>#<n>`;同 origin 已有票=归并(第二来源不再建票,
 *     叠加引擎 origin 去重双保险)。
 *   - 防回声:sender/actor/user=bot_login 的事件直接吞(我们自己的回写触发的 webhook 不派单)。
 *   - 冲突优先级(纯函数 decideConflict,与 github-sync 同语义):外部 close 只允许落在未开工(open/queued)
 *     票上→ended;内部执行中(queued/working/waiting_*)或已终态→外部状态让位,内部为准。
 *   - 按平台签名机制验签,失败 401 零入队:
 *     GitHub X-Hub-Signature-256(HMAC-SHA256(secret, raw),常数时间比对);
 *     GitLab X-Gitlab-Token(与 secret 对时恒比,sha256 定长 timingSafeEqual);
 *     Gitea X-Gitea-Signature(HMAC-SHA256 hex)或 X-Gitea-Token(对时恒比)。
 *     未配 GIT_SYNC_WEBHOOK_SECRET 则跳过验签——只用于测试/内网。
 *
 * 出站(stage.changed 事件 → effects 队列):
 *   本平台来源票每次 stage 变化入队一条幂等回写(once=`gs:<ticket>:<stage>`),
 *   handler 按平台评论 API 发 issue 评论 `cospi:stage:<stage> ticket=<id>`;失败退避重试复用原行。
 *
 * 能力表(声明=使用,装载时硬闸):
 *   api.onEvent → "events";api.effect/api.onEffect → "effect";
 *   api.submit/api.findTicket/api.getTicket/api.closeTicket → "submit";api.http → "http"。
 * 市场侧适配(issue#9):请求体按 async-iterable 读(宿主 http 面契约);网络面可注入(cfg.fetch);
 * 事件载荷入票/入日志前、出站评论 body 一律 api.redact 脱敏;凭据经 api.env 读取,config 不写凭据字段。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/git-sync.ts", "name": "git-sync", "enabled": true,
 *     "permissions": ["events", "effect", "submit", "http"],
 *     "config": { "provider": "gitlab", "api_base": "https://gitlab.example.com/api/v4",
 *                 "bot_login": "my-cospi-bot", "dispatch_label": "cospi" } }
 *   凭据不进 config(issue#22 终态):cospi env set git-sync:GIT_PLATFORM_TOKEN <值>
 *   与 git-sync:GIT_SYNC_WEBHOOK_SECRET <值>;私键 `<插件名>:<KEY>`,api.env 读取。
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
    { name: "GIT_PLATFORM_TOKEN", scope: "private", required: false, secret: true, desc: "发 issue 评论的凭据(token,出站回写)" },
    { name: "GIT_SYNC_WEBHOOK_SECRET", scope: "private", required: false, secret: true, desc: "webhook 验签密钥(与平台 webhook 配置一致)" },
  ],
};

export interface GsConfig {
  /** 显式 provider:github|gitlab|gitea;缺省按 api_base/remote 自动识别。 */
  provider?: "github" | "gitlab" | "gitea" | "auto";
  /** 显式 API base(GHE/自建实例);缺省按 provider 从 remote 推导。 */
  api_base?: string;
  /** 显式托管仓 remote URL(测试/多 remote 时指定,provider 探测用)。 */
  remote?: string;
  /** 机器人登录名——防回声锚点(缺失拒绝装载)。 */
  bot_login: string;
  /** 派单标签,缺省 cospi。 */
  dispatch_label?: string;
  /** 建票署名,缺省 provider 名。 */
  user?: string;
  /** 建票是否公开。 */
  public?: boolean;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

type Provider = "github" | "gitlab" | "gitea" | "none";

export type ConflictVerdict = "ignore" | "close" | "hold_internal" | "settled";

export type InboundAction =
  | { kind: "ignore"; why: string }
  | { kind: "dispatch"; origin: string; title: string; body: string }
  | { kind: "close"; origin: string };

/** 入站 payload 结构面(GitHub/Gitea issue hook 与 GitLab Issue Hook 的并集)。 */
export interface InboundPayload {
  action?: string;
  object_kind?: string;
  repository?: { full_name?: string };
  issue?: { number?: number; title?: string; body?: string | null; labels?: { name?: string }[] };
  actor?: { login?: string };
  sender?: { login?: string };
  user?: { username?: string };
  project?: { path_with_namespace?: string };
  object_attributes?: { action?: string; iid?: number; title?: string; description?: string | null; labels?: { title?: string }[] };
}

/** 冲突三情形的纯判定(与 github-sync 同语义)。queued=已派未落地,仍可撤。 */
export function decideConflict(ticketStage: string | undefined): ConflictVerdict {
  if (ticketStage === undefined) return "ignore";
  if (ticketStage === "open" || ticketStage === "queued") return "close";
  if (ticketStage === "ready" || ticketStage === "failed" || ticketStage === "ended") return "settled";
  return "hold_internal";
}

/** remote/API base → provider 形态(与 git-mr 同款:不认识的内网域名=none,绝不劫持公网 API)。 */
function detectFromUrl(url: string): { provider: Provider; origin: string } {
  const raw = url.replace(/^git@([^:]+):/, "https://$1/").replace(/\.git$/, "").replace(/\/$/, "");
  // API base 取 host 级(自建 GitLab/Gitea 的 API 在 <host>/api/…,不在仓路径下)。
  let origin = raw;
  try {
    const parsed = new URL(raw);
    origin = `${parsed.protocol}//${parsed.host}`;
  } catch {
    /* 裸路径/相对串按原样(测试注入面) */
  }
  if (/api\.github\.com|github\.com/.test(raw)) return { provider: "github", origin };
  if (/\/api\/v4/.test(raw)) return { provider: "gitlab", origin };
  if (/\/api\/v1/.test(raw)) return { provider: "gitea", origin };
  if (/gitlab/.test(raw)) return { provider: "gitlab", origin };
  if (/gitea|forgejo/.test(raw)) return { provider: "gitea", origin };
  return { provider: "none", origin };
}

function apiBaseFor(provider: Provider, origin: string, explicit?: string): string | null {
  if (explicit) return explicit.replace(/\/$/, "");
  if (provider === "github") return !origin || origin.includes("github.com") ? "https://api.github.com" : `${origin}/api/v3`;
  if (provider === "gitlab") return origin ? `${origin}/api/v4` : null;
  if (provider === "gitea") return origin ? `${origin}/api/v1` : null;
  return null;
}

/** provider 解析(与 git-mr 共享识别策略):显式 provider > api_base 形态 > remote URL 探测。 */
export function resolveProvider(cfg: Pick<GsConfig, "provider" | "api_base" | "remote">): { provider: Provider; base: string | null } {
  if (cfg.provider && cfg.provider !== "auto") {
    return { provider: cfg.provider, base: apiBaseFor(cfg.provider, cfg.remote ? detectFromUrl(cfg.remote).origin : "", cfg.api_base) };
  }
  if (cfg.api_base) {
    const d = detectFromUrl(cfg.api_base);
    return { provider: d.provider === "none" ? "github" : d.provider, base: cfg.api_base.replace(/\/$/, "") };
  }
  if (cfg.remote) {
    const d = detectFromUrl(cfg.remote);
    return { provider: d.provider, base: apiBaseFor(d.provider, d.origin, undefined) };
  }
  return { provider: "none", base: null };
}

/** webhook 事件 → 动作(纯函数,L1 可测)。bot 事件=回声,吞;三平台 payload 归一后同一判定。 */
export function classifyInbound(
  cfg: Pick<GsConfig, "bot_login" | "dispatch_label">,
  provider: "github" | "gitlab" | "gitea",
  event: string,
  p: InboundPayload,
): InboundAction {
  const actor = provider === "gitlab" ? (p.user?.username ?? "") : (p.actor?.login ?? p.sender?.login ?? "");
  if (actor && actor === cfg.bot_login) return { kind: "ignore", why: "echo(bot 自发事件)" };

  let repo = "";
  let number: number | undefined;
  let title = "";
  let body = "";
  let labels: string[] = [];
  let action = "";
  if (provider === "gitlab") {
    if (event !== "Issue Hook" && p.object_kind !== "issue") return { kind: "ignore", why: "非 issue 事件" };
    repo = p.project?.path_with_namespace ?? "";
    number = p.object_attributes?.iid;
    title = p.object_attributes?.title ?? "";
    body = p.object_attributes?.description ?? "";
    labels = (p.object_attributes?.labels ?? []).map((l) => l.title ?? "");
    // GitLab 无 labeled 动作:加标签/改标签走 update,归一成 labeled(带标签的重复 update 由归并去重吸收)。
    const a = p.object_attributes?.action ?? "";
    action = a === "open" ? "opened" : a === "reopen" ? "reopened" : a === "close" ? "closed" : a === "update" ? "labeled" : a;
  } else {
    if (event !== "issues") return { kind: "ignore", why: "非 issue 事件" };
    repo = p.repository?.full_name ?? "";
    number = p.issue?.number;
    title = p.issue?.title ?? "";
    body = p.issue?.body ?? "";
    labels = (p.issue?.labels ?? []).map((l) => l.name ?? "");
    action = p.action ?? "";
  }
  if (!repo || typeof number !== "number") return { kind: "ignore", why: "非 issue 事件" };

  const origin = `${provider}:${repo}#${number}`;
  const labeled = labels.includes(cfg.dispatch_label ?? "cospi");
  if (action === "closed") return { kind: "close", origin };
  if (labeled && (action === "opened" || action === "reopened" || action === "labeled")) {
    return { kind: "dispatch", origin, title, body };
  }
  return { kind: "ignore", why: "无派单标记" };
}

/** 请求体按宿主 http 面的 async-iterable 契约读全量(IncomingMessage 与测试夹具同形)。 */
const readBody = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
};

/** HMAC 验签(GitHub sha256= 前缀 hex / Gitea 裸 hex),常数时间比对。 */
function hmacOk(secret: string, sig: string | string[] | undefined, raw: string, prefix: boolean): boolean {
  const s = Array.isArray(sig) ? sig[0] : sig;
  if (!s) return false;
  const got = prefix ? (s.startsWith("sha256=") ? s.slice(7) : "") : s;
  if (!/^[0-9a-f]+$/i.test(got)) return false;
  const want = createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(got, "hex");
  const b = Buffer.from(want, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 共享 token 对时恒比(GitLab X-Gitlab-Token / Gitea X-Gitea-Token):sha256 定长后 timingSafeEqual。 */
function tokenOk(secret: string, got: string | string[] | undefined): boolean {
  const s = Array.isArray(got) ? got[0] : got;
  if (!s) return false;
  const a = createHash("sha256").update(s).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

/** 按平台签名机制验签(失败 401 零入队)。 */
function verifySignature(
  provider: Provider,
  secret: string,
  h: IncomingMessage["headers"],
  raw: string,
): boolean {
  if (provider === "github") return hmacOk(secret, h["x-hub-signature-256"], raw, true);
  if (provider === "gitlab") return tokenOk(secret, h["x-gitlab-token"]);
  if (provider === "gitea") {
    const sig = h["x-gitea-signature"];
    if (sig) return hmacOk(secret, sig, raw, false);
    return tokenOk(secret, h["x-gitea-token"]);
  }
  return false;
}

/** 各平台 issue 事件头(事件名归一进 classifyInbound 判定)。 */
function eventHeader(provider: Provider, h: IncomingMessage["headers"]): string {
  if (provider === "github") return String(h["x-github-event"] ?? "");
  if (provider === "gitlab") return String(h["x-gitlab-event"] ?? "");
  return String(h["x-gitea-event"] ?? "");
}

/** 平台评论 API 形状(URL + 鉴权头;与 git-mr 的鉴权形态一致)。 */
function commentRequest(provider: Provider, base: string, repo: string, issue: number, token: string | undefined, body: string) {
  const enc = encodeURIComponent;
  if (provider === "gitlab") {
    return {
      url: `${base}/projects/${enc(repo)}/issues/${issue}/notes`,
      headers: {
        accept: "application/json",
        ...(token ? { "private-token": token } : {}),
        "content-type": "application/json",
      },
    };
  }
  const issuePath = `${base}/repos/${repo}/issues/${issue}/comments`;
  if (provider === "gitea") {
    return {
      url: issuePath,
      headers: {
        accept: "application/json",
        ...(token ? { authorization: `token ${token}` } : {}),
        "content-type": "application/json",
      },
    };
  }
  return {
    url: issuePath,
    headers: {
      accept: "application/vnd.github+json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
  };
}

function sendJson(res: ServerResponse, code: number, obj: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

export default function setup(api: PluginApi, cfg: GsConfig): void {
  if (!cfg?.bot_login) throw new Error("git-sync: bot_login required(防回声锚点)");
  const token = api.env.get("GIT_PLATFORM_TOKEN"); // 私键 git-sync:GIT_PLATFORM_TOKEN(发评论用,缺省不带鉴权头)
  const webhookSecret = api.env.get("GIT_SYNC_WEBHOOK_SECRET"); // 未配跳过验签(只用于测试/内网)
  const target = resolveProvider(cfg);
  if (target.provider === "none" || !target.base) {
    throw new Error("git-sync: provider 无法识别——显式 provider / api_base / remote 至少给一(gitlab/gitea 还需给出实例地址)");
  }
  const provider: "github" | "gitlab" | "gitea" = target.provider;
  const doFetch: FetchLike = cfg.fetch ?? ((u, i) => fetch(u, i));
  /** 市场侧出口脱敏(issue#9):入票/入日志/出站评论一律过引擎凭据名单,明文密钥不再二次出门。 */
  const scrub = (t: string): string => api.redact(t).text;
  const originRe = new RegExp(`^${provider}:(.+)#(\\d+)$`);

  // 出站:本平台来源票的 stage 变化 → 幂等回写评论入队
  api.onEvent((e) => {
    if (e.type !== "stage.changed" || !e.subject.startsWith("ticket:")) return;
    const ticketId = e.subject.slice(7);
    const d: unknown = e.data;
    const stage = d !== null && typeof d === "object" && "stage" in d && typeof d.stage === "string" ? d.stage : "";
    const t = api.getTicket(ticketId);
    const m = t?.origin ? originRe.exec(t.origin) : null;
    if (!m) return;
    api.effect({
      kind: "git_writeback",
      payload: { repo: m[1], issue: Number(m[2]), body: `cospi:stage:${stage} ticket=${ticketId}` },
      once: `gs:${ticketId}:${stage}`,
    });
  });

  // 出站回写:按平台评论 API 发 issue 评论;失败抛回效果队列退避重试复用原行——重试不重复生效。
  api.onEffect("git_writeback", async (p) => {
    const repo = String(p.repo ?? "");
    const issue = Number(p.issue ?? 0);
    const body = scrub(String(p.body ?? ""));
    const req = commentRequest(provider, target.base ?? "", repo, issue, token, body);
    const res = await doFetch(req.url, {
      signal: AbortSignal.timeout(30_000),
      method: "POST",
      headers: req.headers,
      body: JSON.stringify({ body }),
    });
    if (!res.ok) throw new Error(`git comments ${res.status}`);
  });

  // 入站:webhook(验签失败 401 零入队;坏 JSON 400)
  api.http({
    method: "POST",
    path: "webhook",
    handler: async (req, res) => {
      const raw = await readBody(req);
      if (webhookSecret && !verifySignature(provider, webhookSecret, req.headers, raw)) {
        sendJson(res, 401, { error: "bad signature" });
        return true;
      }
      let payload: InboundPayload;
      try {
        payload = JSON.parse(raw) as InboundPayload;
      } catch {
        sendJson(res, 400, { error: "bad json" });
        return true;
      }
      const act = classifyInbound(cfg, provider, eventHeader(provider, req.headers), payload);
      if (act.kind === "dispatch") {
        if (api.findTicket(act.origin)) {
          api.log(scrub(`merge ${act.origin}: 已有票,不再重复派单`));
          sendJson(res, 200, { ok: true, action: "merged" });
        } else {
          const { ticketId } = api.submit({
            text: scrub(`${act.title}\n\n${act.body}`.trim()),
            user: cfg.user ?? provider,
            channel: act.origin.replace(/#\d+$/, ""),
            origin: act.origin,
            public: cfg.public,
          });
          api.log(scrub(`dispatch ${act.origin} → ${ticketId}: ${act.title}`));
          sendJson(res, 201, { ok: true, action: "dispatched", ticketId });
        }
      } else if (act.kind === "close") {
        const t = api.findTicket(act.origin);
        const verdict = decideConflict(t?.stage);
        const applied = verdict === "close" && t ? api.closeTicket(t.id, `external closed (${act.origin})`) : false;
        api.log(scrub(`close ${act.origin}: verdict=${verdict} applied=${applied}`));
        sendJson(res, 200, { ok: true, action: "close", verdict, applied });
      } else {
        sendJson(res, 200, { ok: true, action: "ignored", why: act.why });
      }
      return true;
    },
  });
}
