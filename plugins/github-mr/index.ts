import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * GitHub 专用适配别名(issue #61/#63,自 cospi 5de9b5c 迁入):实现收口在 git-mr(多 provider)。
 * 语义:缺省按 GitHub 处理(与旧 github-mr 同形,remote 探测失败不落纯 Git);
 * 显式 provider/api_base 可切 GitLab/Gitea/纯 Git。与 git-mr 同时启用会撞
 * create_mr 全局效果的唯一处理器(直接抛错),二选一。
 *
 * 市场侧布局适配(issue#9):主仓此件为 14 行 re-export 别名(`import gitMr from "./git-mr.ts"`);
 * 市场条目按单文件安装(装载时只落 <name>.ts 一个文件,无兄弟文件可解析),故此处内联
 * git-mr 的实现(与 plugins/git-mr/index.ts 等价拷贝),行为差异仅 provider 缺省 github。
 *
 * 能力表(声明=使用):api.onEffect/api.effect → "effect";api.log/api.stateDir 不需声明。
 * 市场侧适配:出站文本(title/description/summary)一律 api.redact 后再进网络 body/回执;
 * 网络面可注入(cfg.fetch,缺省 globalThis.fetch)保零网络测试。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/github-mr.ts", "name": "github-mr", "enabled": true,
 *     "permissions": ["effect"],
 *     "config": { "repo": "your-org/your-repo", "base": "main" } }
 *   凭据不进 config(issue#22 终态):cospi env set github-mr:GITHUB_TOKEN <值>
 *   (纯 Git 模式不需要);私键 `<插件名>:<KEY>`,api.env 读取。
 */

/** 可注入网络面(测试零网络)。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.3",
  env: [
    { name: "GITHUB_TOKEN", scope: "private", required: false, secret: true, desc: "GitHub 访问凭据(创建/查询 PR;换平台换对应 token)" },
  ],
};

export interface GitMrConfig {
  /** 仓库 slug(owner/name)。 */
  repo: string;
  /** 目标分支,缺省 main。 */
  base?: string;
  /** 显式 provider:github|gitlab|gitea|none;缺省按 api_base/remote 自动识别。 */
  provider?: "github" | "gitlab" | "gitea" | "none" | "auto";
  /** 显式 API base(自建实例/GHE);缺省按 provider 从 remote 推导。 */
  api_base?: string;
  /** 显式托管仓 remote URL(测试/多 remote 时指定);缺省读 runtime/repos/<repo> 的 origin。 */
  remote?: string;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

export type GitHubMrConfig = GitMrConfig;

type Provider = "github" | "gitlab" | "gitea" | "none";

/** remote/API base → provider 形态(不认识的内网域名=纯 Git,绝不劫持到 api.github.com)。 */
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
  if (provider === "gitlab") return `${origin}/api/v4`;
  if (provider === "gitea") return `${origin}/api/v1`;
  return null;
}

/** git-mr 主实现(与 plugins/git-mr/index.ts 等价拷贝;别名只改缺省 provider)。 */
function gitMr(api: PluginApi, cfg: GitMrConfig): void {
  if (!cfg?.repo || !/^[^\s/]+\/[^\s/]+$/.test(cfg.repo)) throw new Error("git-mr: repo 必填(owner/name)");
  const token = api.env.get("GITHUB_TOKEN"); // 私键 github-mr:GITHUB_TOKEN(纯 Git 模式不需要,缺省不带鉴权头)
  const doFetch: FetchLike = cfg.fetch ?? ((u, i) => fetch(u, i));
  const owner = cfg.repo.split("/")[0] ?? "";
  /** 市场侧出口脱敏(issue#9):出站文本一律过引擎凭据名单,明文密钥不再随变更单第二次出门。 */
  const scrub = (t: string): string => api.redact(t).text;

  /** 本地托管仓目录名(issue #11):优先效果载荷 p.repo(repos.json 注册短名,即 runtime/repos/ 下目录名),
   *  否则 cfg.repo;载荷值必须是扁平短名(防路径穿越逃出 runtime/repos/),非法一律回退 cfg.repo。
   *  cfg.repo 专用于远端平台 API 路径(owner/name slug),两者不可混用。 */
  const localRepoOf = (p: { repo?: unknown }): string => {
    const raw = typeof p.repo === "string" ? p.repo.trim() : "";
    return raw && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw) ? raw : cfg.repo;
  };

  /** provider 解析:显式 > api_base > remote(缺省读 runtime/repos/<localRepo> 的 origin)。 */
  const resolveTarget = (localRepo: string): { provider: Provider; base: string | null } => {
    if (cfg.provider && cfg.provider !== "auto") {
      return { provider: cfg.provider, base: apiBaseFor(cfg.provider, cfg.api_base ?? "", cfg.api_base) };
    }
    if (cfg.api_base) {
      const d = detectFromUrl(cfg.api_base);
      return { provider: d.provider === "none" ? "github" : d.provider, base: cfg.api_base.replace(/\/$/, "") };
    }
    let remote = cfg.remote ?? "";
    if (!remote) {
      try {
        remote = execFileSync("git", ["-C", join(api.stateDir, "runtime", "repos", localRepo), "remote", "get-url", "origin"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
      } catch {
        remote = "";
      }
    }
    const d = detectFromUrl(remote);
    return { provider: d.provider, base: apiBaseFor(d.provider, d.origin, undefined) };
  };

  /** head 保证(issue#61):消费前 head 不在远端就补推;推进失败抛回效果队列(退避重试,分支不丢)。 */
  const ensurePushed = (pushState: unknown, branch: string, localRepo: string): void => {
    const st = pushState as { pushed?: boolean } | undefined;
    if (st?.pushed === true) return;
    const r = spawnSync("git", ["-C", join(api.stateDir, "runtime", "repos", localRepo), "push", "origin", branch], {
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.status !== 0) throw new Error(`git-mr: 分支补推失败,稍后重试(${String(r.stderr || r.stdout).trim().slice(0, 160)})`);
  };

  api.onEffect("create_mr", async (p) => {
    const ticketId = typeof p.ticketId === "string" ? p.ticketId : "";
    const branch = typeof p.branch === "string" ? p.branch : "";
    const title = scrub(typeof p.title === "string" ? p.title : "");
    const description = scrub(typeof p.description === "string" ? p.description : "");
    const summary = scrub(typeof p.summary === "string" ? p.summary : "");
    if (!ticketId || !branch) throw new Error("create_mr: 缺 ticketId/branch(fail-fast)");
    const localRepo = localRepoOf(p);
    ensurePushed(p.push_state, branch, localRepo);
    const target = resolveTarget(localRepo);
    const targetBase = cfg.base ?? "main";

    // 纯 Git 模式(issue#61 内网零依赖闭环):无托管 API——分支已推,分支名+变更摘要经 mr_created 回原渠道。
    if (target.provider === "none" || !target.base) {
      api.effect({ kind: "mr_created", payload: { ticketId, branch, summary, url: "" }, once: `mr_created:${ticketId}` });
      api.log(`纯 Git 模式:分支已推送 ${branch}(无托管 API,回执带分支名+摘要)`);
      return;
    }

    const auth: Record<string, string> =
      target.provider === "gitlab"
        ? { "private-token": token ?? "" }
        : target.provider === "gitea"
          ? { authorization: `token ${token ?? ""}` }
          : { authorization: `Bearer ${token ?? ""}` };
    const headers = (extra: Record<string, string>): Record<string, string> => ({
      accept: target.provider === "github" ? "application/vnd.github+json" : "application/json",
      ...(token ? auth : {}),
      ...extra,
    });
    const enc = encodeURIComponent;
    const findUrl =
      target.provider === "gitlab"
        ? `${target.base}/projects/${enc(cfg.repo)}/merge_requests?source_branch=${enc(branch)}&state=all`
        : `${target.base}/repos/${cfg.repo}/pulls?head=${enc(`${owner}:${branch}`)}&state=all`;
    const createUrl = target.provider === "gitlab" ? `${target.base}/projects/${enc(cfg.repo)}/merge_requests` : `${target.base}/repos/${cfg.repo}/pulls`;
    const createBody =
      target.provider === "gitlab"
        ? { title, source_branch: branch, target_branch: targetBase, description }
        : { title, head: branch, base: targetBase, body: description };

    // 幂等锚:head 分支已有单→归并复用(handler 重执行/并发安全),绝不重复建单。
    const findExisting = async (): Promise<string> => {
      const res = await doFetch(findUrl, { headers: headers({}) });
      if (!res.ok) return "";
      const arr: unknown = await res.json();
      if (!Array.isArray(arr)) return "";
      for (const item of arr) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const head: unknown = rec.head;
        const headRef = target.provider === "gitlab" ? rec.source_branch : head !== null && typeof head === "object" && "ref" in head ? head.ref : undefined;
        const existingUrl = target.provider === "gitlab" ? rec.web_url : rec.html_url;
        if (headRef === branch && typeof existingUrl === "string") return existingUrl;
      }
      return "";
    };

    let url = await findExisting();
    if (!url) {
      const res = await doFetch(createUrl, {
        method: "POST",
        headers: headers({ "content-type": "application/json" }),
        body: JSON.stringify(createBody),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 422 || res.status === 409) {
        // 冲突语义细化(issue#61):已有同 head 单→归并复用;缺 head/参数错→带平台 message 明确报错,不伪装幂等命中。
        url = await findExisting();
        if (!url) {
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          const msg = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : JSON.stringify(body).slice(0, 160);
          throw new Error(`create MR ${res.status}: ${msg}(head=${branch};缺 head/参数错误——非幂等命中,退避重试)`);
        }
      } else if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const msg = typeof body.message === "string" ? body.message : "";
        throw new Error(`create MR ${res.status}${msg ? `: ${msg}` : ""}`);
      } else {
        const created: unknown = await res.json();
        const rec = (created ?? {}) as Record<string, unknown>;
        const createdUrl = target.provider === "gitlab" ? rec.web_url : rec.html_url;
        if (typeof createdUrl === "string") url = createdUrl;
      }
    }
    if (!url) throw new Error("create MR: 未取到变更单链接");

    api.effect({ kind: "mr_created", payload: { ticketId, url }, once: `mr_created:${ticketId}` });
    api.log(`变更单已建(${target.provider}): ${url}`);
  });
}

/**
 * 别名语义(与旧 github-mr 同形):缺省 provider=github——remote 探测失败也不落纯 Git
 * (旧配置出站建单不被打空);显式 provider/api_base 仍可切 GitLab/Gitea/纯 Git。
 */
export default function setup(api: PluginApi, cfg: GitMrConfig): void {
  gitMr(api, { provider: "github", ...cfg });
}
