// cospi-runner(Cloudflare Worker)= L2 轻量算力面:Code Mode 执行 + D1 状态 + R2 制品。
// 架构(CF Dynamic Workers 官方形态):主 Worker 是 loader,导出 Runner capability 类;
// 模型写的 JS 进一次性 Dynamic Worker(独立隔离、无 env、无网络 globalOutbound:null),
// 只见 `caps` 一个绑定——每次方法调用 RPC 回 loader 执行:宿主凭据永不进沙箱,
// 外联仅 CAP_HOSTS 清单,制品写 R2(128KB/个)主机回读。无字符串 eval:workerd 编译模块。
//
// 面(issue#64 Runner 协议,plugins/cloudflare-runner 消费):
//   GET  /health                        存活探测(免鉴权)
//   POST /tasks {code,args}             ephemeral 同步执行 → 201 任务体;?async=1 → 202 {id,status:"running"},
//                                       轮询 GET /tasks/:id 读 D1 行(result/logs 为 JSON 串列)
//   GET  /tasks/:id | /tasks/:id/artifacts/:name
//   POST /functions                     deployed 固化函数落库(清单+入口源码)→ 201 {id,version}
//   POST /functions/:name/invoke {args} 固化函数执行 → 任务形体 {id,status,result|error,logs,duration_ms}
//   DELETE /functions/:name             固化函数下线
import { WorkerEntrypoint } from "cloudflare:workers";

interface D1Statement {
  bind(...v: unknown[]): D1Statement;
  run(): Promise<{ meta?: unknown }>;
  first<T = unknown>(): Promise<T | null>;
}
interface D1Database {
  prepare(q: string): D1Statement;
}
interface R2Bucket {
  put(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  list(opts: { prefix?: string; limit?: number }): Promise<{ objects?: { key?: string; name?: string }[] }>;
}
interface DynamicWorker {
  getEntrypoint<T = unknown>(name: string): T;
}
interface WorkerLoader {
  load(opts: {
    env?: Record<string, unknown>;
    compatibilityDate: string;
    mainModule: string;
    modules: Record<string, string>;
    globalOutbound?: null | "public";
    limits?: { cpuMs?: number; memoryMb?: number };
  }): DynamicWorker;
}
interface Env {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  LOADER: WorkerLoader;
  RUNNER_TOKEN?: string;
  CAP_HOSTS?: string;
}
interface RunnerProps {
  taskId: string;
  capHosts: string;
}

// 模块只许导出 class/Handler 入口:上限常量保持模块内私有
const MAX_STORE_BYTES = 128 * 1024;
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_TASK_MS = 20_000;
const MAX_CODE_BYTES = 32 * 1024;
// 固化函数清单形制(与内核 core/src/paths.ts、functions.ts 同源)
const FN_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HOST_RE = /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/i;

const json = (obj: unknown, status = 200): Response =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

function bearerOk(req: Request, token: string | undefined): boolean {
  if (!token) return false;
  const got = req.headers.get("authorization") ?? "";
  const have = `Bearer ${token}`;
  if (got.length !== have.length) return false;
  let diff = 0; // 定长逐字节比,不短路
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ have.charCodeAt(i);
  return diff === 0;
}

// —— capability 面:Dynamic Worker 里 caps.* 的每次调用 RPC 到这里(沙箱看不到 props/env)——
export class Runner extends WorkerEntrypoint<Env, RunnerProps> {
  /** 唯一外联面:host 必须在能力清单里。返回文本(≤512KB),解析留给沙箱内代码。 */
  async fetchAllowed(url: string): Promise<{ status: number; text: string }> {
    let host = "";
    try {
      host = new URL(String(url)).host;
    } catch {
      throw new Error(`非法 URL: ${String(url).slice(0, 120)}`);
    }
    const allow = new Set(
      (this.ctx.props?.capHosts ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    if (!allow.has(host)) throw new Error(`host 不在能力清单: ${host}`);
    // GitHub 等 API 无 UA 直接 403;workerd 默认 UA 会被拒
    const r = await fetch(new Request(String(url), { redirect: "follow", headers: { "user-agent": "cospi-runner" } }));
    const text = (await r.text()).slice(0, MAX_FETCH_BYTES);
    return { status: r.status, text };
  }
  /** 制品回传:写 R2 本任务前缀下,返回落库名。 */
  async store(name: string, data: string): Promise<string> {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(String(name))) throw new Error(`制品名不合法: ${String(name).slice(0, 100)}`);
    if (data.length > MAX_STORE_BYTES) throw new Error(`制品 ${name} 超过 ${MAX_STORE_BYTES}B 上限`);
    await this.env.ARTIFACTS.put(`tasks/${this.ctx.props.taskId}/${name}`, String(data));
    return String(name);
  }
}

interface CapsResult {
  logs: string[];
  stored: string[];
  result: unknown;
}

type StubFactory = (o?: { props?: unknown }) => unknown;

async function runCode(code: string, args: unknown, env: Env, taskId: string, exports: Record<string, StubFactory>, capHosts: string, budgetMs: number): Promise<CapsResult> {
  const stub = exports.Runner({ props: { taskId, capHosts } }) as object;
  const sandbox = env.LOADER.load({
    env: { CAPS: stub },
    compatibilityDate: "2026-12-01",
    mainModule: "code.js",
    modules: {
      "code.js": `import { WorkerEntrypoint } from "cloudflare:workers";
export class Code extends WorkerEntrypoint {
  async run(args) {
    const rpc = this.env.CAPS
    const logs = []
    const stored = []
    const caps = {
      args,
      now: () => Date.now(),
      log: (...v) => { if (logs.length < 200) logs.push(v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")) },
      fetchAllowed: (u) => rpc.fetchAllowed(u),
      store: async (n, d) => { stored.push(await rpc.store(n, d)) },
    }
    let result
    try {
      result = await (async () => {
${code}
      })()
    } catch (e) {
      return { logs, stored, error: String((e && e.message) || e) }
    }
    try { result = JSON.parse(JSON.stringify(result === undefined ? null : result)) } catch { result = String(result) }
    return { logs, stored, result }
  }
}`,
    },
    globalOutbound: null, // 沙箱零网络:外联只能走 caps.fetchAllowed RPC
    limits: { cpuMs: 5_000 },
  });
  type Entry = { run(a: unknown): Promise<{ logs: string[]; stored: string[]; result?: unknown; error?: string }> };
  const entry = sandbox.getEntrypoint<Entry>("Code");
  const raced = await Promise.race([
    entry.run(args),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`超时 >${budgetMs}ms`)), budgetMs)),
  ]);
  if (raced.error) throw new Error(raced.error);
  return { logs: raced.logs, stored: raced.stored, result: raced.result };
}

interface TaskRow {
  id: string;
  ts: string;
  status: string;
  logs: string | null;
  result: string | null;
  error: string | null;
  duration_ms: number | null;
  code_len: number;
}

interface FnRow {
  name: string;
  version: string;
  entry: string;
  runtime: string;
  allow_hosts: string;
  timeout_ms: number;
  max_artifact_bytes: number;
  code: string;
}

/** 固化函数清单形制/上限硬闸(插件侧同款双层;违规只回清单,零回显字段值)。 */
function fnIssues(raw: Record<string, unknown>, capHosts: string): string[] {
  const issues: string[] = [];
  if (!FN_NAME_RE.test(typeof raw.name === "string" ? raw.name : "")) issues.push("name 须为扁平名([a-z0-9][a-z0-9._-]{0,63})");
  if (typeof raw.version !== "string" || !raw.version) issues.push("缺 version");
  if (typeof raw.runtime !== "string" || !raw.runtime) issues.push("缺 runtime");
  const entry = typeof raw.entry === "string" ? raw.entry : "";
  const entryClean = entry.split("\\").join("/");
  if (!entryClean || entryClean.includes("..") || entryClean.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(entryClean)) issues.push("entry 不合法(禁 .. 与绝对路径)");
  const t = raw.timeoutMs;
  if (typeof t !== "number" || !Number.isInteger(t) || t <= 0 || t > MAX_TASK_MS) issues.push(`timeoutMs 须为 1..${MAX_TASK_MS}`);
  const a = raw.maxArtifactBytes;
  if (typeof a !== "number" || !Number.isInteger(a) || a <= 0 || a > MAX_STORE_BYTES) issues.push(`maxArtifactBytes 须为 1..${MAX_STORE_BYTES}`);
  const code = typeof raw.code === "string" ? raw.code : "";
  if (!code) issues.push("缺 code(入口源码)");
  else if (code.length > MAX_CODE_BYTES) issues.push(`code 超过 ${MAX_CODE_BYTES}B`);
  const hosts = raw.allowHosts ?? [];
  if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== "string" || !HOST_RE.test(h))) {
    issues.push("allowHosts 非法(仅 host 或 host:port,禁 scheme/路径/..)");
    return issues;
  }
  // 运维 CAP_HOSTS 是硬上限:函数白名单超出即拒(fail-closed,不静默缩窄)
  const ceiling = new Set(capHosts.split(",").map((s) => s.trim()).filter(Boolean));
  for (const h of hosts as string[]) if (!ceiling.has(h)) issues.push(`host 不在运维能力清单 CAP_HOSTS: ${h}`);
  return issues;
}

/** 执行期白名单=函数 allowHosts ∩ 运维 CAP_HOSTS(交集,fail-closed)。 */
function capIntersection(allowHosts: string, capHosts: string): string {
  const ceiling = new Set(capHosts.split(",").map((s) => s.trim()).filter(Boolean));
  return allowHosts
    .split(",")
    .map((s) => s.trim())
    .filter((h) => h && ceiling.has(h))
    .join(",");
}

export default {
  async fetch(req: Request, env: Env, ctx: { exports: Record<string, StubFactory>; waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") return json({ ok: true, runtime: "code-mode" });
    if (!env.RUNNER_TOKEN) return json({ error: "RUNNER_TOKEN 未配置" }, 503);
    if (!bearerOk(req, env.RUNNER_TOKEN)) return json({ error: "unauthorized" }, 401);

    if (req.method === "POST" && url.pathname === "/tasks") {
      let raw: { code?: unknown; args?: unknown };
      try {
        raw = (await req.json()) as typeof raw;
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const code = typeof raw.code === "string" ? raw.code : "";
      if (!code) return json({ error: "code required" }, 400);
      if (code.length > MAX_CODE_BYTES) return json({ error: `code 超过 ${MAX_CODE_BYTES}B` }, 400);
      const id = `tsk_${crypto.randomUUID().slice(0, 8)}`;
      await env.DB.prepare("INSERT INTO task(id,ts,status,duration_ms,code_len) VALUES(?,?,?,?,?)")
        .bind(id, new Date().toISOString(), "running", 0, code.length)
        .run();
      const execOnce = async (): Promise<Record<string, unknown>> => {
        const t0 = Date.now();
        try {
          const r = await runCode(code, raw.args, env, id, ctx.exports, env.CAP_HOSTS ?? "", MAX_TASK_MS);
          const ms = Date.now() - t0;
          await env.DB.prepare("UPDATE task SET status=?,logs=?,result=?,duration_ms=? WHERE id=?")
            .bind("done", JSON.stringify(r.logs), JSON.stringify(r.result), ms, id)
            .run();
          return { id, status: "done", ...r, duration_ms: ms };
        } catch (e) {
          const ms = Date.now() - t0;
          const msg = String((e as Error)?.message ?? e);
          await env.DB.prepare("UPDATE task SET status=?,error=?,duration_ms=? WHERE id=?").bind("failed", msg, ms, id).run();
          return { id, status: "failed", error: msg, duration_ms: ms };
        }
      };
      // ?async=1:立即回 id,执行续在 waitUntil 里(长任务不再受 HTTP 空闲限制);
      // 客户端轮询 GET /tasks/:id 读 D1 行(status running→done/failed,result/logs 为 JSON 串列)
      if (url.searchParams.get("async") === "1") {
        if (typeof ctx.waitUntil !== "function") return json({ error: "async mode unsupported by this runtime" }, 400);
        ctx.waitUntil(execOnce().then(() => undefined));
        return json({ id, status: "running" }, 202);
      }
      return json(await execOnce(), 201);
    }

    const tMatch = /^\/tasks\/([A-Za-z0-9_-]{1,40})$/.exec(url.pathname);
    if (req.method === "GET" && tMatch) {
      const row = await env.DB.prepare("SELECT * FROM task WHERE id=?").bind(tMatch[1]).first<TaskRow>();
      if (!row) return json({ error: "no such task" }, 404);
      const listed = await env.ARTIFACTS.list({ prefix: `tasks/${row.id}/`, limit: 50 });
      // 新 runtime:list()→objects,对象键字段叫 key(旧 keys[].name 已废)
      const names = (listed.objects ?? []).map((o) => o.key ?? o.name ?? "");
      return json({ ...row, artifacts: names.map((n) => n.replace(`tasks/${row.id}/`, "")) });
    }

    const aMatch = /^\/tasks\/([A-Za-z0-9_-]{1,40})\/artifacts\/([A-Za-z0-9._-]{1,80})$/.exec(url.pathname);
    if (req.method === "GET" && aMatch) {
      const obj = await env.ARTIFACTS.get(`tasks/${aMatch[1]}/${aMatch[2]}`);
      if (!obj) return json({ error: "no such artifact" }, 404);
      return new Response(await obj.text(), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    // —— deployed 固化函数面(issue#64 Runner 协议;清单+入口源码单行落 D1)——
    if (req.method === "POST" && url.pathname === "/functions") {
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = await req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "invalid JSON body" }, 400);
        raw = parsed as Record<string, unknown>;
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const issues = fnIssues(raw, env.CAP_HOSTS ?? "");
      if (issues.length > 0) return json({ error: `function spec 违规: ${issues.join("; ")}` }, 400);
      const name = String(raw.name);
      const hosts = Array.isArray(raw.allowHosts) ? raw.allowHosts.join(",") : "";
      await env.DB.prepare(
        "INSERT INTO fn(name,version,entry,runtime,description,input_schema,allow_hosts,timeout_ms,max_artifact_bytes,triggers,code,created_ts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET version=excluded.version,entry=excluded.entry,runtime=excluded.runtime,description=excluded.description,input_schema=excluded.input_schema,allow_hosts=excluded.allow_hosts,timeout_ms=excluded.timeout_ms,max_artifact_bytes=excluded.max_artifact_bytes,triggers=excluded.triggers,code=excluded.code,created_ts=excluded.created_ts",
      )
        .bind(
          name,
          String(raw.version),
          String(raw.entry),
          String(raw.runtime),
          raw.description === undefined ? null : String(raw.description),
          raw.inputSchema === undefined ? null : JSON.stringify(raw.inputSchema),
          hosts,
          raw.timeoutMs,
          raw.maxArtifactBytes,
          raw.triggers === undefined ? null : JSON.stringify(raw.triggers),
          String(raw.code),
          new Date().toISOString(),
        )
        .run();
      return json({ id: name, version: String(raw.version) }, 201);
    }

    const invMatch = /^\/functions\/([A-Za-z0-9._-]{1,64})\/invoke$/.exec(url.pathname);
    if (req.method === "POST" && invMatch) {
      const row = await env.DB.prepare("SELECT * FROM fn WHERE name=?").bind(invMatch[1]).first<FnRow>();
      if (!row) return json({ error: "no such function" }, 404);
      let args: unknown = undefined;
      try {
        const parsed: unknown = await req.json();
        args = (parsed as { args?: unknown } | null)?.args;
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const taskId = `fn_${row.name}`;
      const t0 = Date.now();
      try {
        const r = await runCode(row.code, args, env, taskId, ctx.exports, capIntersection(row.allow_hosts, env.CAP_HOSTS ?? ""), Math.min(row.timeout_ms, MAX_TASK_MS));
        return json({ id: taskId, status: "done", ...r, duration_ms: Date.now() - t0 }, 200);
      } catch (e) {
        return json({ id: taskId, status: "failed", error: String((e as Error)?.message ?? e), duration_ms: Date.now() - t0 }, 200);
      }
    }

    const fnDel = /^\/functions\/([A-Za-z0-9._-]{1,64})$/.exec(url.pathname);
    if (req.method === "DELETE" && fnDel) {
      const row = await env.DB.prepare("SELECT name FROM fn WHERE name=?").bind(fnDel[1]).first<{ name: string }>();
      if (!row) return json({ error: "no such function" }, 404);
      await env.DB.prepare("DELETE FROM fn WHERE name=?").bind(fnDel[1]).run();
      return json({ ok: true });
    }

    return json({ error: "not found" }, 404);
  },
};
