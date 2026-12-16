// cloudflare-runner:L2 Runner 插件(cospi#64 Runner 协议),由主仓 plugins/cfworker.ts 迁移升级。
// 对接 Cloudflare Workers runner(服务端工程随包:cf-runner/,wrangler 部署):
// ephemeral 一次性脚本执行(POST /tasks,async 走 ?async=1 → 202 后轮询 GET /tasks/:id)
// + deployed 固化函数生命周期(deploy/invoke/remove → /functions 面,服务端同工程补齐)。
// 内核现仅消费 health/run;deploy/invoke/remove 为协议面,内核 #64 将消费。经 api.exec 注册
// RunnerProvider(兼容 @cospi/plugin 的 ExecProvider,capabilities 字面声明能力档)。
// 本文件是唯一源码入口(自包含、零包依赖);服务端契约见 cf-runner/src/worker.ts 与 README。
//
// 安全硬闸(全部 fail-closed):
//   - 宿主明文凭据绝不注入沙箱代码/请求体,只随 Authorization 头;配置凭据只经 "env:COSPI_CF_TOKEN" 引用;
//   - FunctionSpec/入口代码明文密钥检测命中即拒 deploy 并 api.log(只回规则名,零回显);
//   - allowHosts 默认空=零外呼(显式白名单;服务端再与运维 CAP_HOSTS 取交集),host 形制硬闸;
//   - timeoutMs/maxArtifactBytes/code 上限越界拒(按 CF 服务端真上限,不静默降级);函数名/entry 禁路径穿越;
//   - 运行时导入仅限 node: 内置(import type from "@cospi/plugin" 装载时擦除)。
import type { ExecProvider, ExecRunInput, ExecRunResult, PluginApi } from "@cospi/plugin";

/** 出站网络注入面(github-mr.ts 形状);缺省 globalThis.fetch,单测全走注入零网络。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface CloudflareRunnerConfig {
  /** cf-runner(Code Mode)基址(缺省 http://127.0.0.1:8787,即 wrangler dev 本地) */
  base?: string;
  /** RUNNER_TOKEN 同值的 bearer 令牌(登记一律 "env:COSPI_CF_TOKEN",代码零明文) */
  token?: string;
  /** sync=一次 HTTP 等结果(默认);async=提交后轮询 GET /tasks/:id,长任务不吊在 HTTP 连接上 */
  mode?: "sync" | "async";
  /** 单次 run 缺省预算秒(1..300;调用方 timeoutMs 优先) */
  timeout_s?: number;
  /** 函数未声明 allowHosts 时的运维兜底白名单(缺省空=零外呼) */
  default_allow_hosts?: string[];
  /** 网络注入(单测零网络);缺省 globalThis.fetch */
  fetch?: FetchLike;
}

/** 固化函数清单(cospi#64 function.json 契约)+ 入口源码;deploy 全档。 */
export interface FunctionSpec {
  name: string;
  version: string;
  /** 入口(形制参考 function.json:相对路径,禁 .. 与绝对路径) */
  entry: string;
  runtime: string;
  runner?: string;
  description?: string;
  inputSchema?: unknown;
  /** 出站 host 白名单(缺省=配置 default_allow_hosts,再缺省空=零外呼;仅 host 或 host:port) */
  allowHosts?: string[];
  timeoutMs: number;
  maxArtifactBytes: number;
  triggers?: { cron?: string; event?: string }[];
  /** 入口源码(与 run() 的 code 同形;绝不含宿主凭据) */
  code: string;
}

export interface DeployResult {
  id: string;
  version: string;
  endpoint?: string;
}

/** cospi#64 Runner 协议全档:capabilities 字面声明;deploy/invoke/remove 仅 deployed 档实现方提供。 */
export interface RunnerProvider extends ExecProvider {
  capabilities: ("ephemeral" | "deployed")[];
  deploy(fn: FunctionSpec): Promise<DeployResult>;
  invoke(name: string, args: unknown, opts?: { timeoutMs?: number }): Promise<ExecRunResult>;
  remove(name: string): Promise<void>;
}

// —— 形制与上限(与内核 core/src/paths.ts、functions.ts 及 cf-runner/src/worker.ts 同源)——
const FLAT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HOST_RE = /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/i;
const MAX_TIMEOUT_MS = 600_000; // run() 客户端预算上限
const MAX_CODE_BYTES = 32 * 1024; // cf-runner MAX_CODE_BYTES
const FN_TIMEOUT_MS_MAX = 20_000; // cf-runner MAX_TASK_MS(沙箱墙钟,固化函数上限)
const FN_ARTIFACT_MAX = 128 * 1024; // cf-runner MAX_STORE_BYTES(单制品 R2 上限)
const DEFAULT_TIMEOUT_S = 60;
const POLL_MS = 1000;

// —— 明文密钥探测(core/src/secrets.ts issue#42/#64 唯一真源的形制副本;命中只回规则名,零回显)——
const SECRET_TEXT_RES: { name: string; re: RegExp }[] = [
  { name: "api-key", re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "chat-bot-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/i },
  { name: "quoted-secret", re: /[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY)[A-Z0-9_]*[ \t]*[:=][ \t]*["'][^"'\s]{6,}["']/ },
  { name: "conn-string", re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql|sqlserver):\/\/[^\s/'"]*:[^\s/'"]+@[^\s"']+/i },
  { name: "secret-name", re: /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[:=]\s*["'][^"'\s]{8,}["']/ },
  { name: "env-assign", re: /^[ \t]*[A-Z0-9_]*_(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*[ \t]*=[ \t]*\S/m },
];

function findSecretText(text: string): string[] {
  const hits = new Set<string>();
  for (const p of SECRET_TEXT_RES) if (p.re.test(text)) hits.add(p.name);
  return [...hits];
}

const INLINE_SECRET_FIELDS = ["key", "token", "secret", "apiKey", "app_secret", "webhook_secret"];
const ENV_REF_RE = /^env:[A-Za-z_][A-Za-z0-9_]*$/;

/** 凭据字段明文探测:非 "env:VAR" 引用的非空凭据字段即命中(递归全结构)。 */
function hasInlineSecrets(cfg: unknown): boolean {
  const walk = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some(walk);
    if (v === null || typeof v !== "object") return false;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (INLINE_SECRET_FIELDS.includes(k) && typeof val === "string" && val.length > 0 && !ENV_REF_RE.test(val)) return true;
      if (walk(val)) return true;
    }
    return false;
  };
  return walk(cfg);
}

// —— 小工具 ——
type Json = Record<string, unknown>;
interface Wire {
  status: number;
  body: unknown;
}

function asRecord(v: unknown): Json | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

function mapCol(v: unknown): string | undefined {
  return v === undefined || v === null ? undefined : typeof v === "string" ? v : JSON.stringify(v);
}

/** D1 行的 result/logs 列是 JSON 串(与 sync 响应体的对象形态不同),统一映射回 ExecRunResult。 */
function mapLogs(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map(String);
  try {
    const p: unknown = JSON.parse(String(v));
    return Array.isArray(p) ? p.map(String) : undefined;
  } catch {
    return undefined;
  }
}

/** 配置值两态:内核 resolveSecrets 已解析的明文,或未解析的 "env:VAR" 引用(自取 process.env,fail-closed)。 */
function secretRef(v: unknown, field: string, hint: string): string {
  if (typeof v !== "string" || !v) throw new Error(`cloudflare: ${field} 必填(登记 "${hint}",代码零明文)`);
  const m = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(v);
  if (!m) return v;
  const got = process.env[m[1]];
  if (!got) throw new Error(`cloudflare: 环境变量未设置: ${m[1]}(配置引用 env:${m[1]})`);
  return got;
}

export default async function setup(api: PluginApi, config: CloudflareRunnerConfig): Promise<void> {
  // —— 配置硬闸(fail-closed,装载即拒)——
  const rawBase = config?.base ?? "http://127.0.0.1:8787";
  let ep: URL;
  try {
    ep = new URL(rawBase);
  } catch {
    throw new Error("cloudflare: base 不是合法 URL");
  }
  if (ep.protocol !== "https:" && ep.protocol !== "http:") throw new Error("cloudflare: base 仅支持 http(s)");
  const base = rawBase.replace(/\/+$/, "");
  const token = secretRef(config.token, "token", "env:COSPI_CF_TOKEN");
  const mode = config.mode ?? "sync";
  if (mode !== "sync" && mode !== "async") throw new Error(`cloudflare: mode 仅支持 sync|async`);
  const timeoutS = config.timeout_s ?? DEFAULT_TIMEOUT_S;
  if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 300) throw new Error("cloudflare: timeout_s 须为 1..300 整数");
  const defaultBudgetMs = timeoutS * 1000;
  const defaultAllowHosts = config.default_allow_hosts ?? [];
  if (!Array.isArray(defaultAllowHosts) || defaultAllowHosts.some((h) => typeof h !== "string" || !HOST_RE.test(h))) {
    throw new Error("cloudflare: default_allow_hosts 非法(仅 host 或 host:port,禁 scheme/路径)");
  }
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));

  // —— 停机面:onStop 清句柄(轮询计时器),在途轮询即刻收尾 ——
  let stopped = false;
  const pending = new Set<() => void>();
  const sleep = (ms: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
      pending.delete(cancel);
      resolve();
    }, ms);
    const cancel = (): void => {
      clearTimeout(timer);
      pending.delete(cancel);
      resolve();
    };
    pending.add(cancel);
    return promise;
  };

  const req = async (path: string, init?: { method?: string; body?: string; signal?: AbortSignal }): Promise<Wire> => {
    const res = await doFetch(base + path, {
      method: init?.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: init?.body,
      signal: init?.signal,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const wireError = (w: Wire): string => {
    const j = asRecord(w.body);
    const msg = j && typeof j.error === "string" ? j.error : typeof w.body === "string" && w.body ? w.body : "malformed runner response";
    return `cloudflare: ${msg} (HTTP ${w.status})`;
  };

  const netMsg = (e: unknown, budget: number): string => {
    const n = (e as { name?: string } | null)?.name;
    if (n === "TimeoutError" || n === "AbortError") return `cloudflare: run timed out after ${budget}ms`;
    return `cloudflare: runner unreachable: ${String((e as Error | null)?.message ?? e)}`;
  };

  const budgetIssue = (t: unknown): string => {
    if (t === undefined) return "";
    if (typeof t === "number" && Number.isInteger(t) && t >= 1 && t <= MAX_TIMEOUT_MS) return "";
    return `cloudflare: timeoutMs 须为 1..${MAX_TIMEOUT_MS} 整数`;
  };

  // —— 线终态映射:sync 201 体、GET /tasks/:id D1 行(JSON 串列)、invoke 体三形制容忍 ——
  const mapTerminal = (status: number, body: unknown): ExecRunResult | { pending: true } => {
    const j = asRecord(body);
    if (j && j.status === undefined && typeof j.ok === "boolean") {
      const logs = mapLogs(j.logs);
      return { ok: j.ok, ...(mapCol(j.output) !== undefined ? { output: mapCol(j.output) as string } : {}), ...(logs ? { logs } : {}), ...(j.error !== undefined ? { error: String(j.error) } : {}) };
    }
    if (!j || j.status === undefined) return { ok: false, error: wireError({ status, body }) };
    if (j.status === "running") return { pending: true };
    const logs = mapLogs(j.logs);
    if (j.status === "done") return { ok: true, ...(mapCol(j.result) !== undefined ? { output: mapCol(j.result) as string } : {}), ...(logs ? { logs } : {}) };
    return { ok: false, error: String(j.error ?? `status ${String(j.status)}`), ...(logs ? { logs } : {}) };
  };

  // —— FunctionSpec 安全硬闸(cospi#64 function.json 契约 + CF 服务端真上限;违规清单零回显字段值)——
  const specIssues = (fn: FunctionSpec): string[] => {
    const out: string[] = [];
    const m = (asRecord(fn) ?? {}) as Partial<FunctionSpec> & Json;
    if (!FLAT_NAME_RE.test(String(m.name ?? ""))) out.push("name 须为扁平名([a-z0-9][a-z0-9._-]{0,63})");
    if (typeof m.version !== "string" || !m.version) out.push("缺 version");
    if (typeof m.runtime !== "string" || !m.runtime) out.push("缺 runtime");
    const entry = typeof m.entry === "string" ? m.entry : "";
    const entryClean = entry.split("\\").join("/");
    if (!entryClean || entryClean.includes("..") || entryClean.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(entryClean)) out.push("entry 不合法(禁 .. 与绝对路径)");
    if (typeof m.timeoutMs !== "number" || !Number.isInteger(m.timeoutMs) || m.timeoutMs <= 0 || m.timeoutMs > FN_TIMEOUT_MS_MAX) out.push(`timeoutMs 须为 1..${FN_TIMEOUT_MS_MAX}(cf-runner MAX_TASK_MS)`);
    if (typeof m.maxArtifactBytes !== "number" || !Number.isInteger(m.maxArtifactBytes) || m.maxArtifactBytes <= 0 || m.maxArtifactBytes > FN_ARTIFACT_MAX) out.push(`maxArtifactBytes 须为 1..${FN_ARTIFACT_MAX}(cf-runner MAX_STORE_BYTES)`);
    const hosts = m.allowHosts ?? [];
    if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== "string" || !HOST_RE.test(h))) out.push("allowHosts 非法(仅 host 或 host:port,禁 scheme/路径/..;默认空=零外呼)");
    if (typeof m.code !== "string" || !m.code) out.push("缺 code(入口源码)");
    else if (m.code.length > MAX_CODE_BYTES) out.push(`code 超过 ${MAX_CODE_BYTES}B 上限(cf-runner MAX_CODE_BYTES)`);
    // 明文密钥面:清单字段 + 入口源码一律扫;命中只回规则名(凭据永不进沙箱,零回显)。
    const hits = new Set(findSecretText(JSON.stringify({ name: m.name, version: m.version, entry: m.entry, runtime: m.runtime, runner: m.runner, description: m.description, inputSchema: m.inputSchema, allowHosts: hosts, timeoutMs: m.timeoutMs, maxArtifactBytes: m.maxArtifactBytes, triggers: m.triggers })));
    if (typeof m.code === "string") for (const h of findSecretText(m.code)) hits.add(h);
    if (hits.size > 0) out.push(`含明文密钥特征: ${[...hits].join(",")}(必须 env: 引用或宿主代办)`);
    if (hasInlineSecrets(m)) out.push("含明文密钥字段(必须 env: 引用或宿主代办)");
    return out;
  };

  // —— async 轮询(GET /tasks/:id 至终态;轮询计时器入 onStop 清句柄面)——
  const pollTask = async (id: string, budget: number): Promise<ExecRunResult> => {
    const until = Date.now() + budget;
    for (;;) {
      if (stopped) return { ok: false, error: "cloudflare: 插件已停机(onStop)" };
      const remaining = until - Date.now();
      if (remaining <= 0) return { ok: false, error: `cloudflare: task ${id} still running after ${Math.round(budget / 1000)}s budget` };
      await sleep(Math.min(POLL_MS, remaining));
      if (stopped) return { ok: false, error: "cloudflare: 插件已停机(onStop)" };
      let row: Wire;
      try {
        row = await req(`/tasks/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(Math.max(1, until - Date.now())) });
      } catch (e) {
        return { ok: false, error: netMsg(e, budget) };
      }
      const m = mapTerminal(row.status, row.body);
      if ("pending" in m) continue;
      return m;
    }
  };

  const provider: RunnerProvider = {
    name: "cloudflare",
    capabilities: ["ephemeral", "deployed"],

    async health(): Promise<{ ok: boolean; detail?: string }> {
      try {
        const w = await req("/health", { signal: AbortSignal.timeout(defaultBudgetMs) });
        const j = asRecord(w.body);
        return j && j.ok === true
          ? { ok: true, detail: typeof j.runtime === "string" ? j.runtime : typeof j.detail === "string" ? j.detail : undefined }
          : { ok: false, detail: wireError(w) };
      } catch (e) {
        return { ok: false, detail: `cloudflare: ${String((e as Error | null)?.message ?? e)}` };
      }
    },

    async run(input: ExecRunInput): Promise<ExecRunResult> {
      const budget = input?.timeoutMs ?? defaultBudgetMs;
      const bad = budgetIssue(input?.timeoutMs);
      if (bad) return { ok: false, error: bad };
      const code = input?.code;
      if (typeof code !== "string" || !code) return { ok: false, error: "cloudflare: code 必填" };
      if (code.length > MAX_CODE_BYTES) return { ok: false, error: `cloudflare: code 超过 ${MAX_CODE_BYTES}B 上限(cf-runner MAX_CODE_BYTES)` };
      const body = JSON.stringify({ code, args: input.args });

      if (mode === "async") {
        let submit: Wire;
        try {
          submit = await req("/tasks?async=1", { method: "POST", body, signal: AbortSignal.timeout(budget) });
        } catch (e) {
          return { ok: false, error: netMsg(e, budget) };
        }
        const j = asRecord(submit.body);
        if (!j || typeof j.id !== "string" || j.status === undefined) return { ok: false, error: wireError(submit) };
        if (j.status !== "running") {
          const m = mapTerminal(submit.status, submit.body);
          return "pending" in m ? { ok: false, error: wireError(submit) } : m;
        }
        return await pollTask(j.id, budget);
      }

      let w: Wire;
      try {
        w = await req("/tasks", { method: "POST", body, signal: AbortSignal.timeout(budget) });
      } catch (e) {
        return { ok: false, error: netMsg(e, budget) };
      }
      const m = mapTerminal(w.status, w.body);
      return "pending" in m ? { ok: false, error: "cloudflare: sync 请求返回 running(长任务请用 mode:\"async\")" } : m;
    },

    async deploy(fn: FunctionSpec): Promise<DeployResult> {
      const issues = specIssues(fn);
      if (issues.length > 0) {
        api.log(`cloudflare deploy 拒绝(fail-closed): ${issues.join("; ")}`);
        throw new Error(`cloudflare: function spec 违规(fail-closed): ${issues.join("; ")}`);
      }
      const body = JSON.stringify({
        name: fn.name,
        version: fn.version,
        entry: fn.entry,
        runtime: fn.runtime,
        ...(fn.runner ? { runner: fn.runner } : {}),
        ...(fn.description ? { description: fn.description } : {}),
        ...(fn.inputSchema !== undefined ? { inputSchema: fn.inputSchema } : {}),
        allowHosts: fn.allowHosts ?? defaultAllowHosts,
        timeoutMs: fn.timeoutMs,
        maxArtifactBytes: fn.maxArtifactBytes,
        ...(fn.triggers ? { triggers: fn.triggers } : {}),
        code: fn.code,
      });
      let w: Wire;
      try {
        w = await req("/functions", { method: "POST", body, signal: AbortSignal.timeout(defaultBudgetMs) });
      } catch (e) {
        throw new Error(netMsg(e, defaultBudgetMs));
      }
      const j = asRecord(w.body);
      if (w.status < 200 || w.status >= 300) throw new Error(wireError(w));
      if (!j || typeof j.id !== "string" || typeof j.version !== "string") throw new Error(wireError(w));
      return { id: j.id, version: j.version, ...(typeof j.endpoint === "string" ? { endpoint: j.endpoint } : {}) };
    },

    async invoke(name: string, args: unknown, opts?: { timeoutMs?: number }): Promise<ExecRunResult> {
      const bad = budgetIssue(opts?.timeoutMs);
      if (bad) return { ok: false, error: bad };
      if (!FLAT_NAME_RE.test(String(name))) return { ok: false, error: `cloudflare: 函数名不合法: ${String(name).slice(0, 64)}` };
      const budget = opts?.timeoutMs ?? defaultBudgetMs;
      try {
        const w = await req(`/functions/${encodeURIComponent(String(name))}/invoke`, { method: "POST", body: JSON.stringify({ args }), signal: AbortSignal.timeout(budget) });
        const m = mapTerminal(w.status, w.body);
        return "pending" in m ? { ok: false, error: "cloudflare: invoke 返回 running(固化函数应同步终态)" } : m;
      } catch (e) {
        return { ok: false, error: netMsg(e, budget) };
      }
    },

    async remove(name: string): Promise<void> {
      if (!FLAT_NAME_RE.test(String(name))) throw new Error(`cloudflare: 函数名不合法: ${String(name).slice(0, 64)}`);
      let w: Wire;
      try {
        w = await req(`/functions/${encodeURIComponent(String(name))}`, { method: "DELETE", signal: AbortSignal.timeout(defaultBudgetMs) });
      } catch (e) {
        throw new Error(netMsg(e, defaultBudgetMs));
      }
      if (w.status < 200 || w.status >= 300) throw new Error(wireError(w));
    },
  };

  api.exec(provider);
  api.onStop(() => {
    stopped = true;
    for (const cancel of pending) cancel();
    pending.clear();
  });
  const h = await provider.health();
  api.log(`cloudflare runner ${base}: ${h.ok ? `healthy (${h.detail ?? ""})` : `unreachable: ${h.detail ?? ""}`}`);
}

export function provides(): { kind: string; provider: string } {
  return { kind: "worker", provider: "cloudflare" };
}
