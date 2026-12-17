// local-runner:L2 Runner 插件(cospi#64 Runner 协议)——本机零外部服务:受限子进程跑 JS 片段
// (docker/podman 可用时优先容器)+ functions/ 固化函数 deploy/invoke/remove。经 api.exec 注册
// RunnerProvider(兼容 @cospi/plugin 的 ExecProvider,capabilities 字面声明能力档)。
// 本文件是唯一源码入口(自包含、零包依赖);子进程执行面=装载时落盘的 bootstrap.mjs(随本文件)。
//
// 安全硬闸(全部 fail-closed,与 opencompute/cloudflare-runner 同源零放宽):
//   - FunctionSpec/入口代码明文密钥检测命中即拒 deploy/invoke 并 api.log(只回规则名,零回显);
//   - allowHosts 缺省空=零外呼;唯一外呼面 caps.fetchAllowed 经宿主代办(注入 fetch,AbortSignal.timeout),
//     host 形制硬闸(仅 http(s) URL,白名单精确匹配,禁 scheme/路径/..);容器模式另加 --network=none 封旁路;
//   - timeoutMs/maxArtifactBytes/code(UTF-8 字节口径)上限越界拒;函数名/entry 形制越界拒(禁路径穿越/软链);
//   - 子进程 env 清空(宿主凭据零注入);超时 SIGTERM→SIGKILL 兜底杀进程,onStop 杀全部在途;
//   - 运行时导入仅限 node: 内置(import type from "@cospi/plugin" 装载时擦除)。
//
// 安全边界(README「安全边界」有全档):本机可信/半可信脚本执行面,不是通用不受信沙箱——
// node 模式仅进程隔离(node:net 等旁路存在,白名单只是常规路径的闸);不受信代码一律走 L1 quicksand。
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ExecProvider, ExecRunInput, ExecRunResult, PluginApi } from "@cospi/plugin";

/** 出站网络注入面(github-mr.ts 形状,补 text() 供 fetchAllowed 回文本);缺省 globalThis.fetch,单测全走注入零网络。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface LocalRunnerConfig {
  /** 执行面:auto=容器可用优先,否则 node(缺省);node=受限子进程;container=强制 docker/podman(不可用装载即拒) */
  mode?: "auto" | "node" | "container";
  /** 固化函数持久化目录(缺省 <stateDir>/functions,即内核 functions/ 资产层;相对路径按 stateDir 解析) */
  functions_dir?: string;
  /** run/invoke 缺省预算秒(1..600,默认 60;调用方 timeoutMs 优先) */
  timeout_s?: number;
  /** 容器镜像(缺省 node:24-alpine;镜像名形制硬闸,禁前导 - 与空格) */
  container_image?: string;
  /** 网络注入面(单测零网络);缺省 globalThis.fetch */
  fetch?: FetchLike;
}

/** 固化函数清单(cospi#64 function.json 契约)+ 入口源码;deploy 全档。 */
export interface FunctionSpec {
  name: string;
  version: string;
  /** 入口(相对函数目录,禁 .. 与绝对路径) */
  entry: string;
  runtime: string;
  runner?: string;
  description?: string;
  inputSchema?: unknown;
  /** 出站 host 白名单(缺省空=零外呼;仅 host 或 host:port) */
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

// —— 形制与上限(与内核 core/src/paths.ts、functions.ts、cf/runner 同源)——
const FLAT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HOST_RE = /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/i;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/@:-]*$/;
const ARTIFACT_NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;
const MAX_TIMEOUT_MS = 600_000;
const MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_CODE_BYTES = 32 * 1024; // UTF-8 字节口径(Buffer.byteLength),非字符数
const DEFAULT_TIMEOUT_S = 60;
const DEFAULT_IMAGE = "node:24-alpine";
const MAX_OUTPUT_BYTES = 1024 * 1024; // 结果序列化上限(超=fail-closed,不给截断的坏 JSON)
const MAX_LOG_ENTRIES = 200; // 日志条数上限(超=截断,cf-runner 同源)
const MAX_LOG_ENTRY_BYTES = 2048; // 单条日志上限
const MAX_LOG_TOTAL_BYTES = 64 * 1024; // 日志总量上限
const MAX_FETCH_BYTES = 512 * 1024; // fetchAllowed 回本文本上限(cf-runner 同源)
const MAX_STORE_BYTES = 128 * 1024; // ephemeral 单制品上限(deployed 取 manifest.maxArtifactBytes)
const MAX_CAPTURE_BYTES = 64 * 1024; // 宿主侧 stdout/stderr 捕获上限
const MAX_LINE_BYTES = 4 * 1024 * 1024; // 协议单行上限(防失控输出撑爆宿主内存)
const FETCH_TIMEOUT_MS = 30_000; // 单次 fetchAllowed 预算(仍受 run 全程预算约束)
const KILL_GRACE_MS = 500; // SIGTERM → SIGKILL 兜底宽限
const PROBE_MS = 8000; // 执行面探活预算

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

/** 凭据字段明文探测:非 "env:VAR" 引用的非空凭据字段即命中(递归全结构;core secrets.ts 同源)。 */
function hasInlineSecrets(cfg: unknown): boolean {
  const walk = (v: unknown): boolean => {
    if (typeof v === "string") return false;
    if (Array.isArray(v)) return v.some(walk);
    if (v && typeof v === "object") {
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (INLINE_SECRET_FIELDS.includes(k) && typeof val === "string" && val.length > 0 && !ENV_REF_RE.test(val) && val !== "any-string") return true;
        if (walk(val)) return true;
      }
    }
    return false;
  };
  return walk(cfg);
}

// —— 敏感文件名(core/src/secrets.ts isSensitiveFileName 同源;函数资产逃逸面收口)——
const TEMPLATE_CONFIG_NAMES = [".env.example", ".env.sample", ".env.template"];
const SENSITIVE_NAME_RES: RegExp[] = [
  /^\.env(\..+)?$/,
  /^\.npmrc$/,
  /^\.netrc$/,
  /^\.pypirc$/,
  /\.secret$/,
  /^principals\.json$/,
  /^oauth\.json$/,
  /^credentials\.json$/,
  /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/,
  /^cospi\.db(\-.+)?$/,
];

function isSensitiveName(name: string): boolean {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? name;
  if (TEMPLATE_CONFIG_NAMES.includes(base)) return false;
  return SENSITIVE_NAME_RES.some((re) => re.test(base));
}

// —— 小工具 ——
type Json = Record<string, unknown>;

function asRecord(v: unknown): Json | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

/** 结构等价判定(键序无关):幂等 deploy 的同内容判据。 */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Json;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** FunctionSpec/装载面安全硬闸(cospi#64 function.json 契约;违规清单零回显字段值)。 */
function specIssues(fn: Partial<FunctionSpec>): string[] {
  const out: string[] = [];
  const m = (asRecord(fn) ?? {}) as Partial<FunctionSpec> & Json;
  if (!FLAT_NAME_RE.test(String(m.name ?? ""))) out.push("name 须为扁平名([a-z0-9][a-z0-9._-]{0,63})");
  if (typeof m.version !== "string" || !m.version) out.push("缺 version");
  if (typeof m.runtime !== "string" || !m.runtime) out.push("缺 runtime");
  const entry = typeof m.entry === "string" ? m.entry : "";
  const entryClean = entry.split("\\").join("/");
  if (!entryClean || entryClean.includes("..") || entryClean.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(entryClean)) out.push("entry 不合法(禁 .. 与绝对路径)");
  if (typeof m.timeoutMs !== "number" || !Number.isInteger(m.timeoutMs) || m.timeoutMs <= 0 || m.timeoutMs > MAX_TIMEOUT_MS) out.push(`timeoutMs 须为 1..${MAX_TIMEOUT_MS}`);
  if (typeof m.maxArtifactBytes !== "number" || !Number.isInteger(m.maxArtifactBytes) || m.maxArtifactBytes <= 0 || m.maxArtifactBytes > MAX_ARTIFACT_BYTES) out.push(`maxArtifactBytes 须为 1..${MAX_ARTIFACT_BYTES}`);
  const hosts = m.allowHosts ?? [];
  if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== "string" || !HOST_RE.test(h))) out.push("allowHosts 非法(仅 host 或 host:port,禁 scheme/路径/..;默认空=零外呼)");
  const code = typeof m.code === "string" ? m.code : "";
  if (!code) out.push("缺 code(入口源码)");
  else if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) out.push(`code 超过 ${MAX_CODE_BYTES}B 上限(UTF-8 字节口径)`);
  // 明文密钥面:清单字段 + 入口源码一律扫;命中只回规则名(凭据永不进沙箱,零回显)。
  const hits = new Set(findSecretText(JSON.stringify({ name: m.name, version: m.version, entry: m.entry, runtime: m.runtime, runner: m.runner, description: m.description, inputSchema: m.inputSchema, allowHosts: hosts, timeoutMs: m.timeoutMs, maxArtifactBytes: m.maxArtifactBytes, triggers: m.triggers })));
  if (code) for (const h of findSecretText(code)) hits.add(h);
  if (hits.size > 0) out.push(`含明文密钥特征: ${[...hits].join(",")}(必须 env: 引用或宿主代办)`);
  if (hasInlineSecrets(m)) out.push("含明文密钥字段(必须 env: 引用或宿主代办)");
  return out;
}

/** 函数目录装载面(core loadFunction issue#65 同源):软链/越界/敏感文件/单文件上限,一律拒。 */
function dirIssues(dir: string, entryClean: string, maxArtifactBytes: number): string[] {
  const out: string[] = [];
  const root = resolve(dir);
  const entryPath = resolve(dir, entryClean);
  const rootReal = realpathSync(dir);
  const entrySymlink = existsSync(entryPath) ? lstatSync(entryPath).isSymbolicLink() : false;
  const entryReal = existsSync(entryPath) ? realpathSync(entryPath) : "";
  if (!entryPath.startsWith(root + sep) || !existsSync(entryPath) || entrySymlink || !(entryReal === rootReal || entryReal.startsWith(rootReal + sep))) {
    out.push(`entry 文件缺失/软链/越出函数目录: ${entryClean}`);
  }
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isSymbolicLink()) {
      out.push(`符号链接不入函数资产(逃逸面): ${e.name}`);
      continue;
    }
    if (!e.isFile()) continue;
    const parent = String(e.parentPath ?? dir);
    const rel = parent === dir ? e.name : `${parent.slice(dir.length + 1)}/${e.name}`;
    if (isSensitiveName(e.name)) out.push(`敏感文件不入函数资产: ${rel}`);
    if (statSync(join(parent, e.name)).size > maxArtifactBytes) out.push(`文件超 maxArtifactBytes: ${rel}`);
  }
  return out;
}

function budgetIssue(t: unknown): string {
  if (t === undefined) return "";
  if (typeof t === "number" && Number.isInteger(t) && t >= 1 && t <= MAX_TIMEOUT_MS) return "";
  return `local: timeoutMs 须为 1..${MAX_TIMEOUT_MS} 整数`;
}

// —— 执行面探测(node --version / docker·podman info;进程拉起即杀)——
function probeCmd(cmd: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; out: string }> {
  const { promise, resolve: fulfill } = Promise.withResolvers<{ ok: boolean; out: string }>();
  let out = "";
  let done = false;
  const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
  const finish = (ok: boolean): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    fulfill({ ok, out: out.slice(0, 200) });
  };
  const timer = setTimeout(() => {
    try {
      c.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
  }, timeoutMs);
  c.on("error", () => finish(false));
  c.on("close", (code) => finish(code === 0));
  c.stdout?.on("data", (d: Buffer) => {
    out += String(d);
  });
  c.stderr?.on("data", (d: Buffer) => {
    out += String(d);
  });
  return promise;
}

function findOnPath(cmd: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, cmd);
    try {
      accessSync(p, constants.X_OK);
      if (statSync(p).isFile()) return p;
    } catch {
      /* 不在这一段 PATH */
    }
  }
  return null;
}

interface Executor {
  kind: "node" | "container";
  /** 可执行文件绝对路径(node=process.execPath;container=docker/podman) */
  cmd: string;
  image?: string;
  label: string;
}

/** 容器 CLI 的最小环境(PATH/HOME 非凭据;沙箱本体在容器内,宿主 env 不入)。 */
function cliEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
}

/** 执行面解析:auto=容器可用优先,否则回退 node;显式 container 不可用=fail-closed 不静默回退。 */
async function resolveExecutor(mode: "auto" | "node" | "container", image: string): Promise<{ executor: Executor | null; note?: string }> {
  const nodeExec: Executor = { kind: "node", cmd: process.execPath, label: "node" };
  if (mode === "node") return { executor: nodeExec };
  const cli = findOnPath("docker") ?? findOnPath("podman");
  const cliName = cli ? (cli.split("/").pop() ?? cli) : "";
  const containerExec: Executor = { kind: "container", cmd: cli ?? "", image, label: `container(${cliName} ${image})` };
  if (mode === "container") {
    if (!cli) return { executor: null };
    const p = await probeCmd(cli, ["info"], PROBE_MS);
    return p.ok ? { executor: containerExec } : { executor: null };
  }
  if (!cli) return { executor: nodeExec, note: "容器不可用(未找到 docker/podman),回退 node 模式" };
  const p = await probeCmd(cli, ["info"], PROBE_MS);
  return p.ok
    ? { executor: containerExec }
    : { executor: nodeExec, note: "容器不可用(docker/podman 探测失败),回退 node 模式" };
}

// —— 子进程执行面(装载时落盘的 bootstrap.mjs;载荷 stdin、协议行 stdout;版本随本文件)——
const T_LOAD = "@@COSPI-LOAD@@";
const T_RPC = "@@COSPI-RPC@@";
const T_REPLY = "@@COSPI-REPLY@@";
const T_RESULT = "@@COSPI-RESULT@@";

const BOOTSTRAP = `// local-runner 子进程执行面(插件装载时落盘;console/stdout 收口进 logs,协议行走裸 stdout)。
// 片段契约与 cloudflare-runner 同形:代码=async 函数体,可见 caps{args,now,log,fetchAllowed,store}。
const T_LOAD = "${T_LOAD}";
const T_RPC = "${T_RPC}";
const T_REPLY = "${T_REPLY}";
const T_RESULT = "${T_RESULT}";

const out = process.stdout.write.bind(process.stdout);
const emit = (line) => out(line + "\\n");

const safeJson = (v) => {
  try { return JSON.stringify(v); } catch { return String(v); }
};
const fmtArg = (v) => (typeof v === "string" ? v : safeJson(v));

// —— 输出/日志上限:console 与 stdout/stderr 写入一律收口进 logs(条数/单条/总量三重上限)——
const logs = [];
let logBytes = 0;
let logsTruncated = false;
const pushLog = (text) => {
  let t = String(text);
  if (t.length > ${MAX_LOG_ENTRY_BYTES}) t = t.slice(0, ${MAX_LOG_ENTRY_BYTES}) + "…";
  if (logs.length >= ${MAX_LOG_ENTRIES} || logBytes + t.length > ${MAX_LOG_TOTAL_BYTES}) { logsTruncated = true; return; }
  logBytes += t.length;
  logs.push(t);
};
console.log = console.info = console.warn = console.error = console.debug = (...v) => pushLog(v.map(fmtArg).join(" "));
const swallow = (chunk, enc, cb) => {
  pushLog(typeof chunk === "string" ? chunk : String(chunk));
  const done = typeof enc === "function" ? enc : cb;
  if (typeof done === "function") done();
  return true;
};
process.stdout.write = swallow;
process.stderr.write = swallow;

// —— 能力 RPC:fetchAllowed/store 经 stdin/stdout 与宿主往返(宿主才是唯一外呼/落盘点)——
let seq = 0;
const pending = new Map();
const rpc = (method, fields) => {
  const { promise, resolve, reject } = Promise.withResolvers();
  if (pending.size >= 512) {
    reject(new Error("能力并发超上限(512)"));
    return promise;
  }
  const id = ++seq;
  pending.set(id, { resolve, reject });
  emit(T_RPC + JSON.stringify(Object.assign({ id: id, method: method }, fields)));
  return promise;
};

const finish = (envelope, code) => {
  emit(T_RESULT + JSON.stringify(envelope));
  out("", () => process.exit(code));
  setTimeout(() => process.exit(code), 2000);
};

const start = (load) => {
  const stored = [];
  const caps = {
    args: load.args,
    now: () => Date.now(),
    log: (...v) => pushLog(v.map(fmtArg).join(" ")),
    fetchAllowed: (u) => rpc("fetchAllowed", { url: String(u) }),
    store: async (n, d) => {
      const r = await rpc("store", { name: String(n), data: typeof d === "string" ? d : String(d) });
      stored.push(r.name);
      return r.name;
    },
  };
  const maxOutputBytes = Number(load.maxOutputBytes) > 0 ? Number(load.maxOutputBytes) : ${MAX_OUTPUT_BYTES};
  (async () => {
    let resultText = null;
    let error = null;
    try {
      const result = await (new Function("caps", "\\"use strict\\";return (async () => {" + load.code + "\\n})()"))(caps);
      try {
        resultText = JSON.stringify(result === undefined ? null : result);
      } catch {
        resultText = JSON.stringify(String(result));
      }
      if (resultText === undefined) resultText = "null";
    } catch (e) {
      error = String((e && e.message) || e);
    }
    if (error === null && Buffer.byteLength(resultText, "utf8") > maxOutputBytes) {
      error = "local: 输出超上限 " + maxOutputBytes + "B(fail-closed)";
      resultText = null;
    }
    finish({ ok: error === null, result: resultText, error: error, logs: logsTruncated ? logs.concat(["…日志已截断"]) : logs, stored: stored }, error === null ? 0 : 1);
  })();
};

let buf = "";
let started = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.startsWith(T_LOAD)) {
      if (started) continue;
      started = true;
      let load;
      try {
        load = JSON.parse(line.slice(T_LOAD.length));
      } catch {
        finish({ ok: false, result: null, error: "local: 载荷解析失败", logs: [], stored: [] }, 1);
        continue;
      }
      start(load);
    } else if (line.startsWith(T_REPLY)) {
      let r;
      try {
        r = JSON.parse(line.slice(T_REPLY.length));
      } catch {
        continue;
      }
      const p = r && pending.get(r.id);
      if (!p) continue;
      pending.delete(r.id);
      if (r.ok) p.resolve(r.value);
      else p.reject(new Error(String(r.error || "能力调用被拒")));
    }
  }
});
process.stdin.resume();
`;

interface Envelope {
  ok: boolean;
  result?: string | null;
  error?: string | null;
  logs?: unknown;
  stored?: unknown;
}

/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default async function setup(api: PluginApi, config: LocalRunnerConfig): Promise<void> {
  // —— 配置硬闸(fail-closed,装载即拒)——
  const mode = config?.mode ?? "auto";
  if (mode !== "auto" && mode !== "node" && mode !== "container") throw new Error("local: mode 仅支持 auto|node|container");
  const timeoutS = config?.timeout_s ?? DEFAULT_TIMEOUT_S;
  if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 600) throw new Error("local: timeout_s 须为 1..600 整数");
  const defaultBudgetMs = timeoutS * 1000;
  const image = config?.container_image ?? DEFAULT_IMAGE;
  if (typeof image !== "string" || !IMAGE_RE.test(image)) throw new Error("local: container_image 非法(镜像名形制,禁前导 - 与空格)");
  let functionsDir: string;
  if (config?.functions_dir === undefined) functionsDir = join(api.stateDir, "functions");
  else if (typeof config.functions_dir !== "string" || !config.functions_dir) throw new Error("local: functions_dir 须为非空字符串");
  else functionsDir = isAbsolute(config.functions_dir) ? resolve(config.functions_dir) : resolve(api.stateDir, config.functions_dir);
  const doFetch: FetchLike = config?.fetch ?? ((u, i) => fetch(u, i));

  // —— 执行面:bootstrap.mjs 落盘 + 容器/节点解析(auto 容器优先,不可用回退 node)——
  const bootstrapDir = join(api.stateDir, "local-runner");
  const bootstrapPath = join(bootstrapDir, "bootstrap.mjs");
  const artifactRoot = join(bootstrapDir, "artifacts");
  mkdirSync(bootstrapDir, { recursive: true });
  writeFileSync(bootstrapPath, BOOTSTRAP);
  const resolved = await resolveExecutor(mode, image);
  if (!resolved.executor) throw new Error(`local: mode="${mode}" 但 docker/podman 不可用(fail-closed,不静默回退)`);
  const executor = resolved.executor;
  const safe = (t: string): string => api.redact(t).text;

  // —— 停机面:onStop 杀全部在途子进程并即刻收尾 ——
  let stopped = false;
  let runSeq = 0;
  const nextRunId = (): string => `${Date.now().toString(36)}-${(runSeq++).toString(36)}`;
  const inflight = new Map<ChildProcess, { runId: string; settle: (r: ExecRunResult) => void }>();

  // —— 子进程执行(run/invoke 共用):协议行解析 + 能力 RPC + 超时 SIGTERM→SIGKILL 兜底 ——
  const execChild = (code: string, args: unknown, budgetMs: number, o: { allowHosts: string[]; maxStoreBytes: number; runId: string }): Promise<ExecRunResult> => {
    const { promise, resolve: resolveRun } = Promise.withResolvers<ExecRunResult>();
    const t0 = Date.now();
    const allow = new Set(o.allowHosts);
    const child: ChildProcess =
      executor.kind === "node"
        ? spawn(executor.cmd, [bootstrapPath], { stdio: ["pipe", "pipe", "pipe"], detached: true, env: {} })
        : spawn(
            executor.cmd,
            ["run", "--rm", "-i", "--network=none", "--name", `cospi-fn-${o.runId}`, "-v", `${bootstrapDir}:/cospi:ro`, executor.image ?? DEFAULT_IMAGE, "node", "/cospi/bootstrap.mjs"],
            { stdio: ["pipe", "pipe", "pipe"], detached: true, env: cliEnv() },
          );
    let settled = false;
    let dead = false;
    let outBuf = "";
    let stderrBuf = "";
    const extra: string[] = [];
    const assembleLogs = (e?: Envelope): string[] => {
      const raw = [...(e && Array.isArray(e.logs) ? (e.logs as unknown[]).map(String) : []), ...extra.map((l) => `stdout: ${l}`)];
      if (stderrBuf) raw.push(`stderr: ${stderrBuf.slice(-4096)}`);
      return raw.slice(0, MAX_LOG_ENTRIES + 2).map((l) => safe(l.length > MAX_LOG_ENTRY_BYTES ? `${l.slice(0, MAX_LOG_ENTRY_BYTES)}…` : l));
    };
    const assemble = (e: Envelope): ExecRunResult => {
      const logs = assembleLogs(e);
      if (!e.ok) return { ok: false, error: safe(String(e.error ?? "local: 执行失败").slice(0, 2048)), logs };
      const output = typeof e.result === "string" ? e.result : "null";
      if (Buffer.byteLength(output, "utf8") > MAX_OUTPUT_BYTES) return { ok: false, error: safe(`local: 输出超上限 ${MAX_OUTPUT_BYTES}B(fail-closed)`), logs };
      return { ok: true, output, logs };
    };
    const finish = (): void => {
      inflight.delete(child);
      clearTimeout(timer);
    };
    const settle = (r: ExecRunResult): void => {
      if (settled) return;
      settled = true;
      finish();
      resolveRun(r);
    };
    inflight.set(child, { runId: o.runId, settle });
    const signal = (sig: NodeJS.Signals): void => {
      if (dead || !child.pid) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* 已退出 */
        }
      }
    };
    const killHard = (): void => {
      signal("SIGTERM");
      setTimeout(() => {
        signal("SIGKILL");
        if (executor.kind === "container") {
          // --rm 只在容器停机后生效;强杀 CLI 后容器可能残留,best-effort rm -f
          const rm = spawn(executor.cmd, ["rm", "-f", `cospi-fn-${o.runId}`], { stdio: "ignore", detached: true, env: cliEnv() });
          rm.on("error", () => {});
          rm.unref();
        }
      }, KILL_GRACE_MS);
    };
    const serviceRpc = async (body: string): Promise<void> => {
      const reply = (v: Record<string, unknown>): void => {
        try {
          child.stdin.write(`${T_REPLY}${JSON.stringify(v)}\n`);
        } catch {
          /* 管道已关 */
        }
      };
      let req: Json | null = null;
      try {
        req = JSON.parse(body) as Json;
      } catch {
        return;
      }
      const id = typeof req?.id === "number" ? req.id : null;
      if (id === null) return;
      const method = String(req?.method ?? "");
      if (method === "fetchAllowed") {
        const url = String(req?.url ?? "");
        let host = "";
        try {
          const u = new URL(url);
          if (u.protocol === "http:" || u.protocol === "https:") host = u.host;
        } catch {
          /* 下面统一拒 */
        }
        if (!host) {
          reply({ id, ok: false, error: "fetchAllowed: URL 非法(仅 http/https)" });
          return;
        }
        if (!allow.has(host)) {
          reply({ id, ok: false, error: `fetchAllowed: host 不在能力清单: ${host}(默认空=零外呼)` });
          return;
        }
        try {
          const res = await doFetch(url, { method: "GET", signal: AbortSignal.timeout(Math.max(1, Math.min(FETCH_TIMEOUT_MS, budgetMs - (Date.now() - t0)))) });
          const text = (await res.text()).slice(0, MAX_FETCH_BYTES);
          reply({ id, ok: true, value: { status: res.status, text } });
        } catch (e) {
          const n = (e as { name?: string } | null)?.name;
          reply({ id, ok: false, error: n === "TimeoutError" || n === "AbortError" ? `fetchAllowed: 超时(单次 ${FETCH_TIMEOUT_MS}ms 预算)` : `fetchAllowed: ${String((e as Error | null)?.message ?? e)}` });
        }
        return;
      }
      if (method === "store") {
        const name = String(req?.name ?? "");
        const data = String(req?.data ?? "");
        if (!ARTIFACT_NAME_RE.test(name)) {
          reply({ id, ok: false, error: "store: 制品名不合法" });
          return;
        }
        if (Buffer.byteLength(data, "utf8") > o.maxStoreBytes) {
          reply({ id, ok: false, error: `store: 制品 ${name} 超 ${o.maxStoreBytes}B 上限` });
          return;
        }
        try {
          const dir = join(artifactRoot, o.runId);
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, name), data);
          reply({ id, ok: true, value: { name } });
        } catch (e) {
          reply({ id, ok: false, error: `store: ${String((e as Error | null)?.message ?? e)}` });
        }
        return;
      }
      reply({ id, ok: false, error: `未知能力: ${method.slice(0, 40)}` });
    };
    const handleLine = (line: string): void => {
      if (line.startsWith(T_RPC)) {
        void serviceRpc(line.slice(T_RPC.length));
        return;
      }
      if (line.startsWith(T_RESULT)) {
        let env: Envelope | null = null;
        try {
          env = JSON.parse(line.slice(T_RESULT.length)) as Envelope;
        } catch {
          env = null;
        }
        if (env && typeof env.ok === "boolean") settle(assemble(env));
        else settle({ ok: false, error: "local: 结果协议行损坏", logs: assembleLogs() });
        return;
      }
      if (line && extra.reduce((n, l) => n + l.length, 0) < MAX_CAPTURE_BYTES) extra.push(line.slice(0, 4096));
    };
    const timer = setTimeout(() => {
      killHard();
      settle({ ok: false, error: `local: run timed out after ${budgetMs}ms` });
    }, budgetMs);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      outBuf += chunk;
      let i: number;
      while ((i = outBuf.indexOf("\n")) >= 0) {
        handleLine(outBuf.slice(0, i));
        outBuf = outBuf.slice(i + 1);
      }
      if (outBuf.length > MAX_LINE_BYTES) {
        killHard();
        settle({ ok: false, error: "local: 子进程输出失控(协议行超上限)", logs: assembleLogs() });
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderrBuf.length < MAX_CAPTURE_BYTES) stderrBuf += chunk.slice(0, MAX_CAPTURE_BYTES - stderrBuf.length);
    });
    child.on("error", (e) => settle({ ok: false, error: `local: 子进程启动失败: ${String((e as Error).message ?? e)}` }));
    child.on("exit", () => {
      dead = true;
    });
    child.on("close", (code, sig) => {
      if (settled) return;
      const tail = stderrBuf.trim().slice(-200);
      settle({ ok: false, error: `local: 子进程异常退出(exit=${code ?? "null"} signal=${sig ?? "null"})${tail ? `: ${tail}` : ""}`, logs: assembleLogs() });
    });
    child.stdin.write(`${T_LOAD}${JSON.stringify({ code, args, allowHosts: o.allowHosts, maxOutputBytes: MAX_OUTPUT_BYTES, maxStoreBytes: o.maxStoreBytes })}\n`);
    return promise;
  };

  const provider: RunnerProvider = {
    name: "local",
    capabilities: ["ephemeral", "deployed"],

    async health(): Promise<{ ok: boolean; detail?: string }> {
      const p = executor.kind === "node" ? await probeCmd(executor.cmd, ["--version"], PROBE_MS) : await probeCmd(executor.cmd, ["info"], PROBE_MS);
      return p.ok
        ? { ok: true, detail: executor.kind === "node" ? `mode=node ${p.out.trim()}` : `mode=container ${executor.label}` }
        : { ok: false, detail: `${executor.label} 探测失败: ${p.out.trim().slice(0, 120)}` };
    },

    async run(input: ExecRunInput): Promise<ExecRunResult> {
      if (stopped) return { ok: false, error: "local: 插件已停机(onStop)" };
      const bad = budgetIssue(input?.timeoutMs);
      if (bad) return { ok: false, error: bad };
      const code = input?.code;
      if (typeof code !== "string" || !code) return { ok: false, error: "local: code 必填" };
      if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) return { ok: false, error: `local: code 超过 ${MAX_CODE_BYTES}B 上限(UTF-8 字节口径)` };
      // ephemeral 无清单面:allowHosts 缺省空=零外呼(协议 run() 不带白名单,不放宽)。
      return await execChild(code, input.args, input?.timeoutMs ?? defaultBudgetMs, { allowHosts: [], maxStoreBytes: MAX_STORE_BYTES, runId: nextRunId() });
    },

    async deploy(fn: FunctionSpec): Promise<DeployResult> {
      const issues = specIssues(fn);
      if (issues.length > 0) {
        api.log(safe(`local deploy 拒绝(fail-closed): ${issues.join("; ")}`));
        throw new Error(`local: function spec 违规(fail-closed): ${issues.join("; ")}`);
      }
      const entryClean = fn.entry.split("\\").join("/");
      const dir = join(functionsDir, fn.name);
      const manifestPath = join(dir, "function.json");
      const entryPath = resolve(dir, entryClean);
      const target: Json = {
        name: fn.name,
        version: fn.version,
        entry: entryClean,
        runtime: fn.runtime,
        ...(fn.runner ? { runner: fn.runner } : {}),
        ...(fn.description ? { description: fn.description } : {}),
        ...(fn.inputSchema !== undefined ? { inputSchema: fn.inputSchema } : {}),
        ...(fn.allowHosts ? { allowHosts: fn.allowHosts } : {}),
        timeoutMs: fn.timeoutMs,
        maxArtifactBytes: fn.maxArtifactBytes,
        ...(fn.triggers ? { triggers: fn.triggers } : {}),
      };
      // 幂等 deploy(同内容同版本=零改写零副作用);内容有变=覆盖发布(版本语义归清单/Git)。
      try {
        if (existsSync(manifestPath) && existsSync(entryPath) && canon(JSON.parse(readFileSync(manifestPath, "utf8"))) === canon(target) && readFileSync(entryPath, "utf8") === fn.code) {
          return { id: fn.name, version: fn.version };
        }
      } catch {
        /* 读不动=按新部署落盘 */
      }
      mkdirSync(dirname(entryPath), { recursive: true });
      writeFileSync(manifestPath, `${JSON.stringify(target, null, 2)}\n`);
      writeFileSync(entryPath, fn.code);
      return { id: fn.name, version: fn.version };
    },

    async invoke(name: string, args: unknown, opts?: { timeoutMs?: number }): Promise<ExecRunResult> {
      if (stopped) return { ok: false, error: "local: 插件已停机(onStop)" };
      const bad = budgetIssue(opts?.timeoutMs);
      if (bad) return { ok: false, error: bad };
      const key = String(name);
      if (!FLAT_NAME_RE.test(key)) return { ok: false, error: `local: 函数名不合法: ${key.slice(0, 64)}` };
      const dir = join(functionsDir, key);
      const manifestPath = join(dir, "function.json");
      if (!existsSync(manifestPath)) return { ok: false, error: `local: 函数不存在: ${key}` };
      // 装载即闸(与 deploy 同源硬闸;落盘后被篡改的资产同样 fail-closed)+ 目录逃逸面收口。
      let manifest: (Partial<FunctionSpec> & Json) | null = null;
      const loadIssues: string[] = [];
      try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<FunctionSpec> & Json;
      } catch {
        loadIssues.push("function.json 不是合法 JSON");
      }
      let code = "";
      if (manifest) {
        const entryClean = typeof manifest.entry === "string" ? manifest.entry.split("\\").join("/") : "";
        if (typeof manifest.name !== "string" || manifest.name !== key) loadIssues.push(`清单 name 须为扁平名且与目录一致(${key})`);
        if (entryClean) {
          try {
            code = readFileSync(resolve(dir, entryClean), "utf8");
          } catch {
            code = "";
          }
        }
        loadIssues.push(...specIssues({ ...manifest, code } as Partial<FunctionSpec>));
        if (typeof manifest.maxArtifactBytes === "number") loadIssues.push(...dirIssues(dir, entryClean, manifest.maxArtifactBytes));
      }
      if (loadIssues.length > 0) {
        api.log(safe(`local invoke 拒绝(fail-closed): ${key}: ${loadIssues.join("; ")}`));
        return { ok: false, error: `local: 函数违规禁用(fail-closed): ${loadIssues.join("; ")}` };
      }
      const m = manifest as FunctionSpec;
      // invoke 每次拉起新子进程(进程间隔离);预算取调用方 timeoutMs,缺省清单 timeoutMs。
      return await execChild(code, args, opts?.timeoutMs ?? m.timeoutMs, {
        allowHosts: Array.isArray(m.allowHosts) ? m.allowHosts : [],
        maxStoreBytes: m.maxArtifactBytes,
        runId: nextRunId(),
      });
    },

    async remove(name: string): Promise<void> {
      const key = String(name);
      if (!FLAT_NAME_RE.test(key)) throw new Error(`local: 函数名不合法: ${key.slice(0, 64)}`);
      const dir = join(functionsDir, key);
      if (!existsSync(dir)) throw new Error(`local: 函数不存在: ${key}`);
      rmSync(dir, { recursive: true });
    },
  };

  api.exec(provider);
  // worker 能力面元数据附着本体(api.deps 消费方既可按 RunnerProvider 形制用,也可读 kind/provider 标注)
  (provider as Record<string, unknown>).kind = "worker";
  (provider as Record<string, unknown>).provider = "local";
  exported = provider;
  api.onStop(() => {
    stopped = true;
    const dying = [...inflight.entries()];
    inflight.clear();
    // 先杀(settle 会摘掉 inflight 登记,后杀就找不到在途子进程了),后收尾
    for (const [child] of dying) {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* 已退出 */
      }
      try {
        child.kill("SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
    for (const [, entry] of dying) {
      entry.settle({ ok: false, error: "local: 插件已停机(onStop)" });
    }
  });
  const h = await provider.health();
  api.log(safe(`local runner(${resolved.note ?? executor.label}): ${h.ok ? `healthy (${h.detail ?? ""})` : `unhealthy: ${h.detail ?? ""}`}`));
  if (resolved.note) api.log(safe(`local: ${resolved.note}`));
}

let exported: (RunnerProvider & Record<string, unknown>) | null = null;

/** api.deps[<注册名>] 契约(cospi plugin index.ts:468:services 键=注册名,值=本函数返回值):
 *  返回 RunnerProvider 本体(附 worker 能力面元数据),供 agent-mesh 等按 l2-runner facet 形制取用;
 *  setup 尚未执行时回退静态标注。 */
export function provides(): unknown {
  return exported ?? { kind: "worker", provider: "local" };
}
