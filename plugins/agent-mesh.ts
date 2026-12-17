import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Timeout } from "node:timers";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExecProvider, ExecRunInput, ExecRunResult, FunctionSpec, PluginApi, PluginHttpHandler, RunnerCapability } from "@cospi/plugin";

/**
 * agent-mesh —— 主从协同与双向通信插件(issue #5,Hub/Node 双模式单文件)。
 *
 * 定位:NAT 友好的主从编排。子节点只主动出站(注册/心跳、SSE 下行流、上行回执),
 * 主节点零入站依赖;单文件按 config.mode 切 Hub(控制面)或 Node(执行面)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄;凭据零明文——hub 侧节点 token
 *   一律 env: 引用,node 自身令牌走 cospi env set,api.env 读取):
 *   Hub:{ "module": "<stateDir>/plugins/agent-mesh.ts", "name": "agent-mesh-hub", "enabled": true,
 *     "permissions": ["http", "effect", "exec", "trigger", "events", "submit"],
 *     "config": { "mode": "hub", "heartbeat_s": 30, "max_hops": 3,
 *       "nodes": { "node-a": { "token": "env:MESH_TOKEN_NODE_A", "allowed_tags": ["gpu", "ci"] },
 *                  "node-b": { "token": "env:MESH_TOKEN_NODE_B" } } } }
 *   Node:{ "module": "<stateDir>/plugins/agent-mesh.ts", "name": "agent-mesh-node", "enabled": true,
 *     "permissions": ["submit", "effect", "events", "cron"],
 *     "requires": ["local-runner"],  // 本机 Runner 插件的**注册名**(内核按注册名注入 api.deps)
 *     "config": { "mode": "node", "hub_url": "https://hub.internal:8443/v1/plugin/agent-mesh-hub",
 *       "tags": ["gpu"], "allow_persons": ["alice", "bob"],
 *       "runner_caps": ["ephemeral", "deployed"],
 *       "runner_limits": { "maxTimeoutMs": 60000, "maxCodeBytes": 32768 },
 *       "allow_remote_ephemeral": true, "allow_remote_deploy": false,
 *       "heartbeat_s": 30, "max_hops": 3 } }
 *     node 自身令牌不进 config(issue#22 终态):cospi env set agent-mesh-node:MESH_NODE_TOKEN <值>,
 *     api.env 读取;hub 侧 nodes.*.token 仍写 "env:VAR" 配置引用(键名自定,内核 resolveSecrets 解析)。
 *     (requires 仅在本机装有 l2-runner 插件时声明;未装则去掉该行——fn.* 信封一律 fail-closed
 *      错误回执,绝不自建沙箱。契约定稿见 docs/mesh-runner.md。)
 *
 * 关键设计与不变量:
 * - 三端点(Hub,api.http):POST register(注册/心跳)、GET stream(SSE 下行信封流,res 保持打开
 *   立即返回 true)、POST reply(上行回执/求助)。全部强制 Bearer 验签:token 从 nodes 映射逐个
 *   timingSafeEqual(sha256 定长比较),未授权或 token 与身份不符一律 401。
 * - 四条链路:
 *   ① 注册与心跳:Node 启动即 register + 连 stream,断线指数退避重连(0.5s×2 上限 30s),
 *      重连带 last_ack_id 补拉未确认信封;api.every(heartbeat_s) 定期心跳兼送 mesh_digest 摘要。
 *   ② 下行轻计算:Hub 为在线子节点注册 api.exec provider(name=mesh-<node_id>,health=在线状态),
 *      run 把 {code,args,timeoutMs} 包成 mesh_exec 信封经 SSE 下发并等回执(node:vm 限时执行);
 *      超时/离线返回 {ok:false,error}。
 *   ③ 下行长工单委派:stage.changed 事件携带 data.mesh={target_tags,prompt,person,...} →
 *      api.effect({kind:"mesh_dispatch",...,once:"mesh_dispatch:<envelope_id>"}) 持久化入队,
 *      onEffect("mesh_dispatch") 按 tags 投递给在线节点;无匹配节点抛回效果队列退避重试,
 *      匹配节点离线则留 outbox 待重连补拉。Node 收到后:hop_count>max_hops 拒绝执行(防死循环,
 *      只审计);person∉allow_persons 拒绝并回 mesh_escalate 拒绝回执(绝不因来自主节点跳过本地
 *      授权);api.submit 派本地工单(text=prompt,channel=mesh:<hub>,origin=envelope_id,幂等
 *      不重复建票,hop_count/origin_node 透传);完工(stage 终态)经 api.effect 回推 mesh_report
 *      (脱敏报告 api.redact + 成本小票 + 产物分支引用)。
 *   ④ 上行反向沟通(Node → POST Hub reply):mesh_escalate(求助→Hub api.trigger
 *      key="mesh_escalate:<envelope_id>" 幂等交人/其他节点,结果作为新信封回投)、
 *      mesh_wiki_query(带原始 person 查询→Hub api.submit 派查询工单,归属=原始 person、
 *      按 ACL 收窄 public:false,报告经回执信封下行)、mesh_digest(轻量状态摘要→Hub api.log
 *      + 状态文件 <stateDir>/mesh-status.json 登记)。上行一律先入 api.effect(once 键幂等、
 *      失败退避重试)再经 onEffect POST /reply。
 * - 幂等:信封 seen 表(≤512)保证重复投递不重复建票/执行;效果 once 键(mesh_dispatch:、
 *   mesh_report:、mesh_escalate:、mesh_wiki_query:、mesh_exec_result:、mesh_digest: 前缀);
 *   trigger key 去重 + Hub 侧重放表,同 envelope 重放 api.trigger 恰好一次。
 * - 防环:hop_count 超 max_hops(缺省 3)拒绝——Hub 拒绝创建超限委派,Node 拒绝执行超限信封,
 *   双边界 fail-closed,只审计不静默降级。
 * - 脱敏:出站文本(报告/求助/查询/日志)一律先 api.redact(text).text;凭据只经 env: 引用解析或 api.env 读取。
 * - 生命周期:心跳定时器、SSE 连接、重连退避定时器、exec 等待定时器全部在 api.onStop 清理并
 *   await 退出;无界缓存 Map 一律上限 512。
 * - 内核契约:setup 开头结构化断言 api.node({node_id|id, role:"primary"|"satellite"},cospi#52),
 *   缺失即抛(fail-closed,不做静默降级)。mesh_exec 在 node:vm 限时执行——主节点经 token 验签后
 *   才能下发,视为可信控制面;vm 时限额但不限恶意代码。
 *
 * ── issue #18 mesh-runner:agent-mesh ↔ L2 Runner 插件层桥接(cospi#64,零内核改动)────
 * Hub 侧:对通告 runner_caps 的在线从节点,经 api.exec 注册标准 RunnerProvider——`mesh:<node_id>`
 *   (直达)与 `mesh-tag:<tag>`(标签路由,tag_runners 可裁剪);health 反映心跳活跃态+能力档;
 *   run/deploy/invoke/remove 封装 fn.run / fn.deploy / fn.invoke / fn.remove 信封(hop_count=1
 *   起步,严格递增受 max_hops)经 SSE 下发并等 fn.result 回执。fn 信封限期投递不进 outbox 重放。
 * Node 侧:fn.* 信封**不自建沙箱**,经插件 v2 requires/provides(api.deps)取本机 RunnerProvider
 *   委托执行(取用三态:api.deps.reveal("l2-runner") / api.deps.facets() / 直键 api.deps["l2-runner"],
 *   契约定稿见 docs/mesh-runner.md);拿不到 facet → fail-closed 错误回执。
 * 安全红线(全部 fail-closed + api.log 审计):①从节点本地主权 allow_remote_ephemeral /
 *   allow_remote_deploy(缺省 false,绝不因请求来自主节点而放宽;invoke 只调本地已部署函数不受闸);
 *   ②明文密钥检测双端拒发/拒收(api.redact 已知名单 + 特征规则,只回规则名零回显);③hop_count
 *   严格递增受 max_hops;④超时预算取 min(主节点预算, 从节点上限);⑤代码/载荷按 UTF-8 字节
 *   (Buffer.byteLength)双端限额;⑥回传 output/logs/error 前一律 api.redact。
 * 记账:Hub 侧调用形状镜像内核 recordFnRun(usage_ledger transport=runner / domain_events)
 *   落 mesh-status.json 的 runner_calls/runner_events;内核经 runFunction 调用本 RunnerProvider
 *   时自动写真实 usage_ledger 与 domain_events(零内核改动)。
 */

interface ReadableLike {
  getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> };
}

/** 可注入网络面(测试零外网):窄结构 fetch 响应,不绑具体响应类;body 供 SSE 流式消费。 */
interface MeshResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  body?: ReadableLike | null;
}

type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<MeshResponse>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账;
 *  同文件双登记档:agent-mesh-node 声明 MESH_NODE_TOKEN、agent-mesh-hub 无声明,源码只写这一条),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.3",
  env: [
    { name: "MESH_NODE_TOKEN", scope: "private", required: false, secret: true, desc: "node 模式自身鉴权令牌(hub 侧按节点各配,键名自定)" },
  ],
};

interface NodeCredential {
  /** 节点鉴权令牌(登记强制 "env:VAR" 引用;内核装载时解析为明文,手装未解析则本插件自取 process.env)。 */
  token: string;
  /** 允许该节点登记的标签白名单;缺省不限。 */
  allowed_tags?: string[];
}

export interface MeshConfig {
  /** 双模式判别:hub=控制面 / node=执行面。 */
  mode: "hub" | "node";
  /** Hub:节点凭据映射(键=节点 id;token 强制 env: 引用)。 */
  nodes?: Record<string, NodeCredential>;
  /** Node:主节点基址(含 /v1/plugin/<hub 插件名> 前缀)。 */
  hub_url?: string;
  /** Node:自身能力标签(Hub 按 tags 路由工单/注册 exec provider)。 */
  tags?: string[];
  /** Node:本地权限边界——信封携带的 person 不在列即拒绝(缺省=拒绝所有人,fail-closed)。 */
  allow_persons?: string[];
  /** 心跳周期秒(Node=api.every 周期,Hub=登记响应下发),缺省 30。 */
  heartbeat_s?: number;
  /** 跨节点委派 hop 上限(防死循环),缺省 3。 */
  max_hops?: number;
  /** Node:本机允许对外暴露的 Runner 能力档(本地策略裁剪;缺省空=不接受任何远程 fn.*)。 */
  runner_caps?: ("ephemeral" | "deployed")[];
  /** Node/Hub:Runner 预算双闸——超时预算取 min(双方),代码/载荷按 UTF-8 字节限额(缺省 60s / 32KiB)。 */
  runner_limits?: { maxTimeoutMs?: number; maxCodeBytes?: number };
  /** Node 本地主权:是否接受远程一次性代码注入(fn.run;缺省 false=fail-closed 拒)。 */
  allow_remote_ephemeral?: boolean;
  /** Node 本地主权:是否接受远程部署/下线(fn.deploy/fn.remove;缺省 false;fn.invoke 调本地已部署函数不受此闸)。 */
  allow_remote_deploy?: boolean;
  /** Hub:暴露为 mesh-tag:<tag> 虚拟 Runner 的标签(缺省=全部 runner_tags;[] 关闭)。 */
  tag_runners?: string[];
  /** 注入的网络面(Node 出站用);缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

/** 下行信封(SSE 传输单元;kind 决定 body 语义)。fn.* 为 mesh-runner 桥接(issue #18)。 */
interface MeshEnvelope {
  envelope_id: string;
  kind: "mesh_dispatch" | "mesh_exec" | "mesh_result" | "fn.run" | "fn.deploy" | "fn.invoke" | "fn.remove";
  from: string;
  to: string;
  hop_count: number;
  ts: string;
  body: Record<string, unknown>;
}

/** fn.* 信封操作面(mesh-runner)。 */
type FnOp = "run" | "deploy" | "invoke" | "remove";

/** fn.result 回执载荷(Node→Hub;output/logs/error 一律出口脱敏后回传)。 */
interface FnReceipt {
  ok: boolean;
  output?: string;
  logs?: string[];
  error?: string;
  result?: { id?: string; version?: string; endpoint?: string };
}

/** cospi#64 RunnerProvider 结构化断言面(单文件不引运行时依赖;provides() 注入值即此形)。 */
interface RunnerLike {
  capabilities?: RunnerCapability[];
  health?(): Promise<{ ok: boolean; detail?: string }>;
  run(input: ExecRunInput): Promise<ExecRunResult>;
  deploy?(fn: FunctionSpec): Promise<{ id: string; version: string; endpoint?: string }>;
  invoke?(name: string, args: unknown, opts?: { timeoutMs?: number }): Promise<ExecRunResult>;
  remove?(name: string): Promise<void>;
}

/** Runner 预算双闸(超时/字节限额;Hub 与 Node 各持一份,min(双方) 收口)。 */
interface RunnerLimits {
  maxTimeoutMs: number;
  maxCodeBytes: number;
}

/** mesh_dispatch 效果载荷(合约形状;入队持久化后由 onEffect 投递)。 */
interface DispatchPayload {
  envelope_id: string;
  target_tags: string[];
  ticket_id: string;
  person: string;
  prompt: string;
  hop_count: number;
  constraints?: unknown;
}

/** issue#52 契约 api.node:节点身份与角色。 */
interface MeshNodeIdentity {
  node_id: string;
  role: "primary" | "satellite";
}

/** api.submit 输入结构面(含 issue#52 跨节点透传字段 hop_count/origin_node)。 */
interface MeshTicketInput {
  text: string;
  user?: string;
  channel?: string;
  alias?: string;
  origin?: string;
  public?: boolean;
  hop_count?: number;
  origin_node?: string;
}

const MESH_VERSION = "1.0.0";
const BOUND = 512;
const RUNNER_CAPS: readonly RunnerCapability[] = ["ephemeral", "deployed"];
const DEFAULT_MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CODE_BYTES = 32 * 1024;
const MAX_TIMEOUT_MS = 600_000;
const MAX_CODE_BYTES = 1024 * 1024;
/** 整封 body JSON 字节上限 = max_code_bytes × 8(制品体积双端校验用)。 */
const PAYLOAD_FACTOR = 8;
/** fn 往返等待余量:Node 回执先于 Hub 等待定时器到点(budget+500 < budget+1000)。 */
const FN_SLACK_NODE_MS = 500;
const FN_SLACK_HUB_MS = 1000;
const FLAT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HOST_RE = /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/i;

/** 单文件插件无共享类型守卫模块,全文件唯一规范化守卫(网络 JSON/事件数据收口用)。 */
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function evict<K>(m: Map<K, unknown>): void {
  while (m.size > BOUND) m.delete(m.keys().next().value as K);
}

function clampNum(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = asNum(v);
  if (n === undefined) return dflt;
  return Math.min(Math.max(Math.floor(n), lo), hi);
}

/** UTF-8 字节长度(代码/制品双端限额唯一计量口径,issue #18 红线⑤)。 */
function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function readRunnerLimits(raw: unknown): RunnerLimits {
  const r = isRecord(raw) ? raw : {};
  return {
    maxTimeoutMs: clampNum(r.maxTimeoutMs, 1, MAX_TIMEOUT_MS, DEFAULT_MAX_TIMEOUT_MS),
    maxCodeBytes: clampNum(r.maxCodeBytes, 1, MAX_CODE_BYTES, DEFAULT_MAX_CODE_BYTES),
  };
}

/**
 * 明文密钥探测(core/src/secrets.ts issue#42 特征形制副本 + api.redact 已知名单),
 * 双端拒发/拒收共用;命中只回规则名,零回显原值。
 */
const SECRET_TEXT_RES: { name: string; re: RegExp }[] = [
  { name: "api-key", re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "chat-bot-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/i },
  { name: "conn-string", re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql|sqlserver):\/\/[^\s/'"]*:[^\s/'"]+@[^\s"']+/i },
  { name: "secret-name", re: /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[:=]\s*["'][^"'\s]{8,}["']/ },
  { name: "env-assign", re: /^[ \t]*[A-Z0-9_]*_(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*[ \t]*=[ \t]*\S/m },
];

function detectSecrets(api: PluginApi, text: string): string[] {
  const hits = new Set<string>();
  for (const p of SECRET_TEXT_RES) if (p.re.test(text)) hits.add(p.name);
  if (Object.keys(api.redact(text).hits ?? {}).length > 0) hits.add("known-value");
  return [...hits];
}

/** Runner facet 收口:RunnerProvider 本体或 { runner } 包装,形制不符=fail-closed 上层报错。 */
function unwrapRunner(v: unknown): RunnerLike | null {
  if (!isRecord(v)) return null;
  if (typeof v.run === "function") {
    const provider = v as unknown as RunnerLike; // 结构化断言:run 是协议必备方法,其余形制调用点逐个收口
    return provider;
  }
  return isRecord(v.runner) ? unwrapRunner(v.runner) : null;
}

/**
 * deps facet 契约定稿(docs/mesh-runner.md):节点插件 manifest 声明 requires:[<本机 Runner 注册名>],
 * 取用四态收口——① api.deps.reveal("l2-runner") ② api.deps.facets() 映射/列表 ③ 内核 v2 实契约直键
 * api.deps[<注册名>](provides() 返回值;cospi index.ts:468 键=注册名) ④ 全量扫 values 形制匹配。
 * 拿不到合法 RunnerProvider → null(调用方 fail-closed)。
 */
function resolveRunnerFacet(api: PluginApi): RunnerLike | null {
  const host = api as unknown as { deps?: unknown }; // cospi v2 deps 契约面,插件包类型未声明 → 结构化断言
  const deps = host.deps;
  if (!isRecord(deps)) return null;
  const reveal = deps.reveal;
  if (typeof reveal === "function") {
    const got = unwrapRunner(Reflect.apply(reveal, deps, ["l2-runner"]));
    if (got) return got;
  }
  const facets = deps.facets;
  if (typeof facets === "function") {
    const out = Reflect.apply(facets, deps, []);
    if (isRecord(out)) {
      const got = unwrapRunner(out["l2-runner"]);
      if (got) return got;
    }
    if (Array.isArray(out)) {
      for (const f of out) {
        if (isRecord(f) && asStr(f.name) === "l2-runner") {
          const got = unwrapRunner(f.provides ?? f.value ?? f.runner);
          if (got) return got;
        }
      }
    }
  }
  const named = unwrapRunner(deps["l2-runner"]);
  if (named) return named;
  // 内核实契约(services 键=插件注册名,如 local-runner):全量扫值,取第一个形制合法的 RunnerProvider。
  for (const v of Object.values(deps)) {
    const got = unwrapRunner(v);
    if (got) return got;
  }
  return null;
}

/** FunctionSpec 形制硬闸(从节点入站 fail-closed:越界/缺参/路径穿越一律拒)。 */
function parseFnSpec(raw: unknown): { spec: FunctionSpec } | { error: string } {
  if (!isRecord(raw)) return { error: "fn spec missing (fail-closed)" };
  const name = asStr(raw.name);
  if (!FLAT_NAME_RE.test(name)) return { error: "fn.name 形制非法(fail-closed)" };
  const version = asStr(raw.version);
  if (!version) return { error: "fn.version 必填(fail-closed)" };
  const entry = asStr(raw.entry);
  if (!entry || entry.includes("..") || entry.startsWith("/")) return { error: "fn.entry 形制非法(fail-closed)" };
  const runtime = asStr(raw.runtime);
  if (!runtime) return { error: "fn.runtime 必填(fail-closed)" };
  const code = asStr(raw.code);
  if (!code) return { error: "fn.code 必填(fail-closed)" };
  const timeoutMs = asNum(raw.timeoutMs);
  if (timeoutMs === undefined || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) return { error: "fn.timeoutMs 越界(fail-closed)" };
  const maxArtifactBytes = asNum(raw.maxArtifactBytes);
  if (maxArtifactBytes === undefined || maxArtifactBytes < 1) return { error: "fn.maxArtifactBytes 非法(fail-closed)" };
  let allowHosts: string[] | undefined;
  const hosts = raw.allowHosts;
  if (hosts !== undefined) {
    if (!Array.isArray(hosts) || hosts.some((h) => typeof h !== "string" || !HOST_RE.test(h))) {
      return { error: "fn.allowHosts 形制非法(fail-closed)" };
    }
    allowHosts = hosts as string[]; // 元素已逐个 typeof + HOST_RE 校验
  }
  const description = asStr(raw.description);
  return {
    spec: {
      name,
      version,
      entry,
      runtime,
      ...(description ? { description } : {}),
      ...(raw.inputSchema !== undefined ? { inputSchema: raw.inputSchema } : {}),
      ...(allowHosts ? { allowHosts } : {}),
      timeoutMs,
      maxArtifactBytes,
      code,
    },
  };
}

/** 出口脱敏收口:回传 output/logs/error 一律 api.redact(红线③)。 */
function redactReceipt(api: PluginApi, r: { ok: boolean; output?: string; logs?: string[]; error?: string }): FnReceipt {
  return {
    ok: r.ok === true,
    ...(typeof r.output === "string" ? { output: api.redact(r.output).text } : {}),
    logs: (Array.isArray(r.logs) ? r.logs : []).map((l) => api.redact(String(l)).text),
    ...(typeof r.error === "string" && r.error ? { error: api.redact(r.error).text } : {}),
  };
}

/** 配置值两态:内核 resolveSecrets 已解析的明文,或手装未解析的 "env:VAR" 引用(自取 process.env,fail-closed)。 */
function secretRef(v: unknown, field: string): string {
  if (typeof v !== "string" || !v) throw new Error(`agent-mesh: ${field} 必填`);
  const m = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(v);
  if (!m) return v;
  const got = process.env[m[1]];
  if (!got) throw new Error(`agent-mesh: 环境变量未设置: ${m[1]}(配置引用 env:${m[1]})`);
  return got;
}

/** 常数时间令牌比较(sha256 定长后 timingSafeEqual,长度差异不泄露)。 */
function tokenEq(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

/** 内核多机原语断言(fail-closed):api.node = { node_id|id, role }。 */
function readNodeIdentity(api: PluginApi): MeshNodeIdentity {
  const host = api as unknown as { node?: unknown }; // cospi#52 契约面,插件包类型未声明 → 结构化断言
  const raw = host.node;
  if (!isRecord(raw)) throw new Error("agent-mesh: 需要内核多机原语 api.node(见 cospi#52),拒绝静默降级");
  const nodeId = asStr(raw.node_id) || asStr(raw.id);
  if (!nodeId) throw new Error("agent-mesh: api.node.node_id 缺失(见 cospi#52)");
  if (raw.role !== "primary" && raw.role !== "satellite") throw new Error("agent-mesh: api.node.role 需为 primary|satellite");
  return { node_id: nodeId, role: raw.role };
}

function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw); // 网络边界解析;字段读取逐个 typeof 收口
    return isRecord(v) ? v : null;
  } catch {
    return null; // 畸形 JSON → 调用方按未授权/缺参 fail-closed
  }
}

export default function setup(api: PluginApi, config: MeshConfig): void {
  const identity = readNodeIdentity(api);
  const heartbeatS = typeof config?.heartbeat_s === "number" && config.heartbeat_s > 0 ? config.heartbeat_s : 30;
  const maxHops = typeof config?.max_hops === "number" && config.max_hops > 0 ? config.max_hops : 3;
  if (config?.mode === "hub") setupHub(api, config, identity, heartbeatS, maxHops);
  else if (config?.mode === "node") setupNode(api, config, identity, heartbeatS, maxHops);
  else throw new Error("agent-mesh: config.mode 必须是 hub | node");
}

// ─────────────────────────────────────────────────────────────────────
// Hub(控制面):三端点 + 委派效果队列 + exec provider + 审计状态文件
// ─────────────────────────────────────────────────────────────────────
function setupHub(api: PluginApi, cfg: MeshConfig, identity: MeshNodeIdentity, heartbeatS: number, maxHops: number): void {
  const creds = new Map<string, NodeCredential>();
  for (const [id, c] of Object.entries(cfg.nodes ?? {})) {
    if (!id || !c?.token) throw new Error(`agent-mesh: nodes.${id} 缺 token`);
    creds.set(id, { token: secretRef(c.token, `nodes.${id}.token`), allowed_tags: c.allowed_tags });
  }
  if (creds.size === 0) throw new Error("agent-mesh: hub 模式必须配置 nodes(节点凭据映射)");

  let stopped = false;
  const nodeStates = new Map<
    string,
    { tags: string[]; runner_tags: string[]; slots_free: number; version: string; last_seen: string; runner_caps: RunnerCapability[]; runner_limits: RunnerLimits }
  >();
  const streams = new Map<string, ServerResponse>(); // nodeId → 活跃 SSE 连接(在线=有活跃流)
  const outbox = new Map<string, MeshEnvelope[]>(); // nodeId → 未确认下行信封(重连按 last_ack_id 补拉)
  const pendingExecs = new Map<string, { resolve: (r: ExecRunResult) => void; timer: Timeout }>();
  const pendingFns = new Map<string, { resolve: (r: FnReceipt) => void; timer: Timeout }>(); // fn.result 回执关联表
  const escalated = new Map<string, string>(); // envelope_id → ts(同 envelope 重放 trigger 恰好一次)
  const queryTickets = new Map<string, { envelope_id: string; node_id: string }>(); // 查询工单 → 回执信封
  const meshTickets = new Map<string, { envelope_id: string; node_id: string }>(); // mesh 工单 → 审计归属
  const execProviders = new Set<string>();
  const runnerProviders = new Set<string>(); // mesh:<id> / mesh-tag:<tag> 注册名去重(api.exec 重名即抛)

  const status: {
    nodes: Record<string, { tags: string[]; slots_free: number; version: string; last_seen: string; online: boolean }>;
    digests: unknown[];
    reports: unknown[];
    audit: unknown[];
    runner_calls: unknown[]; // usage_ledger 形状镜像(recordFnRun 字段面,issue #18 验收⑥)
    runner_events: unknown[]; // domain_events 形状镜像(fn.executed/fn.failed/fn.deployed/fn.removed)
  } = { nodes: {}, digests: [], reports: [], audit: [], runner_calls: [], runner_events: [] };
  const saveStatus = (): void => {
    try {
      writeFileSync(join(api.stateDir, "mesh-status.json"), JSON.stringify(status, null, 2));
    } catch (e) {
      api.log(`mesh: 状态文件写入失败: ${e instanceof Error ? e.message : e}`);
    }
  };
  const pushBounded = (arr: unknown[], item: unknown): void => {
    arr.push(item);
    while (arr.length > 64) arr.shift();
  };

  const dropEnvelope = (nodeId: string, envelopeId: string): void => {
    const list = outbox.get(nodeId);
    if (!list) return;
    const i = list.findIndex((e) => e.envelope_id === envelopeId);
    if (i >= 0) list.splice(i, 1);
  };

  /** ephemeral=true 的限期信封(fn.*)只投活跃流,不进 outbox——绝不跨重连重放过期执行请求。 */
  const pushEnvelope = (nodeId: string, env: MeshEnvelope, ephemeral = false): void => {
    if (!ephemeral) {
      const list = outbox.get(nodeId) ?? [];
      list.push(env);
      while (list.length > BOUND) list.shift();
      outbox.set(nodeId, list);
    }
    const live = streams.get(nodeId);
    if (live) {
      try {
        live.write(`data: ${JSON.stringify(env)}\n\n`);
      } catch {
        /* 写失败:非限期信封留 outbox 待重连补拉;限期信封由等待定时器判负 */
      }
    }
  };

  const ensureExecProvider = (nodeId: string): void => {
    if (execProviders.has(nodeId)) return;
    execProviders.add(nodeId);
    const provider: ExecProvider = {
      name: `mesh-${nodeId}`,
      health: async () => (streams.has(nodeId) ? { ok: true } : { ok: false, detail: "offline" }),
      run: async (input: ExecRunInput): Promise<ExecRunResult> => {
        if (stopped) return { ok: false, error: "stopped" };
        if (!streams.has(nodeId)) return { ok: false, error: "node offline" };
        if (pendingExecs.size >= BOUND) return { ok: false, error: "too many pending execs" }; // 无界缓存上限 512
        const envelopeId = randomUUID();
        const wait = Promise.withResolvers<ExecRunResult>();
        const budget = Math.min(Math.max(asNum(input.timeoutMs) ?? 5000, 100) + 1000, 120_000);
        const timer = setTimeout(() => {
          pendingExecs.delete(envelopeId);
          wait.resolve({ ok: false, error: "exec timeout" });
        }, budget);
        pendingExecs.set(envelopeId, { resolve: wait.resolve, timer });
        pushEnvelope(nodeId, {
          envelope_id: envelopeId,
          kind: "mesh_exec",
          from: identity.node_id,
          to: nodeId,
          hop_count: 1,
          ts: new Date().toISOString(),
          body: { code: input.code, args: input.args, timeoutMs: input.timeoutMs },
        });
        return wait.promise;
      },
    };
    api.exec(provider);
  };

  // ── issue #18 mesh-runner:标准 RunnerProvider 注册(mesh:<id> 直达 / mesh-tag:<tag> 路由)──
  /** 心跳活跃态 = 有活跃 SSE 流且 last_seen 在 3×heartbeat 窗口内(health 反映心跳活跃+能力档)。 */
  const isLive = (nodeId: string): boolean => {
    const ts = Date.parse(nodeStates.get(nodeId)?.last_seen ?? "");
    return streams.has(nodeId) && Number.isFinite(ts) && Date.now() - ts <= Math.max(3 * heartbeatS * 1000, 30_000);
  };

  const nodeHealth = (nodeId: string): { ok: boolean; detail?: string } => {
    const st = nodeStates.get(nodeId);
    if (!st) return { ok: false, detail: "unknown node" };
    const caps = st.runner_caps.join(",") || "none";
    if (!isLive(nodeId)) return { ok: false, detail: streams.has(nodeId) ? `stale heartbeat; caps=${caps}` : `offline; caps=${caps}` };
    return { ok: true, detail: `online; caps=${caps}` };
  };

  /** 记账镜像:usage_ledger(transport=runner)行 + domain_events 行,字段=内核 recordFnRun 形状。 */
  const recordRunner = (
    op: FnOp,
    rec: { envelope_id: string; node_id: string; runner: string; name: string; ok: boolean; ms: number; error?: string; version?: string },
  ): void => {
    const ts = new Date().toISOString();
    if (op === "run" || op === "invoke") {
      pushBounded(status.runner_calls, {
        ts,
        envelope_id: rec.envelope_id,
        node_id: rec.node_id,
        name: rec.name,
        runner: rec.runner,
        source: identity.node_id,
        ok: rec.ok,
        ms: rec.ms,
        ...(rec.error ? { error: rec.error } : {}),
        transport: "runner",
        channel: "runner",
        purpose: "function",
        model_id: `fn:${rec.name}`,
        model_class: "s",
        status: rec.ok ? "ok" : "error",
        latency_ms: rec.ms,
        http_status: rec.ok ? 200 : 500,
        cost: 0,
      });
      pushBounded(status.runner_events, {
        ts,
        type: rec.ok ? "fn.executed" : "fn.failed",
        subject: `fn:${rec.name}`,
        data: { runner: rec.runner, source: identity.node_id, ms: rec.ms, error: rec.error ?? null },
      });
    } else if (op === "deploy") {
      pushBounded(status.runner_events, {
        ts,
        type: rec.ok ? "fn.deployed" : "fn.failed",
        subject: `fn:${rec.name}`,
        data: { runner: rec.runner, version: rec.version ?? "", source: identity.node_id, ...(rec.error ? { error: rec.error } : {}) },
      });
    } else {
      pushBounded(status.runner_events, {
        ts,
        type: rec.ok ? "fn.removed" : "fn.failed",
        subject: `fn:${rec.name}`,
        data: { runner: rec.runner, ...(rec.error ? { error: rec.error } : {}) },
      });
    }
    api.log(`mesh: runner ${rec.runner} ${op} fn=${rec.name} ${rec.ok ? "ok" : "fail"} ${rec.ms}ms${rec.error ? `:${rec.error}` : ""}`);
    saveStatus();
  };

  /**
   * fn.* 信封下发 + fn.result 回执关联(红线:离线/超限/超字节/明文密钥全部 Hub 出站先 fail-closed;
   * 超时预算取 min(主节点预算, 从节点上限);hop_count=1 起步严格递增)。
   */
  const fnCall = async (nodeId: string, runner: string, op: FnOp, body: Record<string, unknown>, fnName: string): Promise<FnReceipt> => {
    const t0 = Date.now();
    let envelopeId = "";
    const settle = (r: FnReceipt): FnReceipt => {
      const result = r.result;
      recordRunner(op, {
        envelope_id: envelopeId,
        node_id: nodeId,
        runner,
        name: fnName,
        ok: r.ok,
        ms: Date.now() - t0,
        ...(r.error ? { error: r.error } : {}),
        ...(result?.version ? { version: result.version } : {}),
      });
      return r;
    };
    if (stopped) return settle({ ok: false, error: "stopped" });
    const st = nodeStates.get(nodeId);
    const cap: RunnerCapability = op === "run" ? "ephemeral" : "deployed";
    if (!st || !st.runner_caps.includes(cap)) return settle({ ok: false, error: `node does not offer capability ${cap} (fail-closed)` });
    if (!isLive(nodeId)) return settle({ ok: false, error: "node offline (fail-closed)" });
    const limits: RunnerLimits = {
      maxTimeoutMs: Math.min(st.runner_limits.maxTimeoutMs, cfg.runner_limits?.maxTimeoutMs ?? MAX_TIMEOUT_MS),
      maxCodeBytes: Math.min(st.runner_limits.maxCodeBytes, cfg.runner_limits?.maxCodeBytes ?? MAX_CODE_BYTES),
    };
    // 双端 UTF-8 字节限额(红线⑤):代码与整封载荷 Hub 出站先拒
    const codeText = op === "deploy" ? asStr(isRecord(body.fn) ? body.fn.code : "") : asStr(body.code);
    const codeBytes = utf8Bytes(codeText);
    if (codeText && codeBytes > limits.maxCodeBytes) return settle({ ok: false, error: `code ${codeBytes}B exceeds max_code_bytes ${limits.maxCodeBytes} (fail-closed)` });
    const payloadBytes = utf8Bytes(JSON.stringify(body));
    if (payloadBytes > limits.maxCodeBytes * PAYLOAD_FACTOR) {
      return settle({ ok: false, error: `payload ${payloadBytes}B exceeds ${limits.maxCodeBytes * PAYLOAD_FACTOR}B (fail-closed)` });
    }
    // 明文密钥检测(红线②):命中即拒发,只回规则名
    const rules = detectSecrets(api, JSON.stringify(body));
    if (rules.length) return settle({ ok: false, error: `plaintext secret detected (fail-closed): ${rules.join(",")}` });
    // 超时预算取 min(双方)(红线④)
    const budget = clampNum(asNum(body.timeoutMs) ?? (op === "run" || op === "invoke" ? 10_000 : 30_000), 1, limits.maxTimeoutMs);
    const sent: Record<string, unknown> = op === "run" || op === "invoke" ? { ...body, timeoutMs: budget } : body;
    if (pendingFns.size >= BOUND) return settle({ ok: false, error: "too many pending fn calls (fail-closed)" });
    envelopeId = randomUUID();
    const wait = Promise.withResolvers<FnReceipt>();
    const timer = setTimeout(() => {
      pendingFns.delete(envelopeId);
      wait.resolve({ ok: false, error: "timeout (fail-closed)" });
    }, budget + FN_SLACK_HUB_MS);
    pendingFns.set(envelopeId, { resolve: wait.resolve, timer });
    pushEnvelope(nodeId, { envelope_id: envelopeId, kind: `fn.${op}`, from: identity.node_id, to: nodeId, hop_count: 1, ts: new Date().toISOString(), body: sent }, true);
    return settle(await wait.promise);
  };

  const makeNodeRunner = (nodeId: string): ExecProvider => {
    const runnerName = `mesh:${nodeId}`;
    return {
      name: runnerName,
      get capabilities(): RunnerCapability[] {
        return [...(nodeStates.get(nodeId)?.runner_caps ?? [])];
      },
      health: async () => nodeHealth(nodeId),
      run: (input: ExecRunInput) => fnCall(nodeId, runnerName, "run", { code: input.code, args: input.args ?? null, timeoutMs: input.timeoutMs }, "ephemeral"),
      deploy: async (fn: FunctionSpec) => {
        const r = await fnCall(nodeId, runnerName, "deploy", { fn }, asStr(fn?.name) || "unknown");
        if (!r.ok) throw new Error(r.error ?? "deploy failed");
        const deployed = (r.result ?? {}) as { id: string; version: string; endpoint?: string }; // fn.result 回执字段在 /reply 收口处逐字段 asStr 校验
        return deployed;
      },
      invoke: (fnName: string, args: unknown, opts?: { timeoutMs?: number }) =>
        fnCall(nodeId, runnerName, "invoke", { name: fnName, args: args ?? null, timeoutMs: opts?.timeoutMs }, asStr(fnName) || "unknown"),
      remove: async (fnName: string) => {
        const r = await fnCall(nodeId, runnerName, "remove", { name: fnName }, asStr(fnName) || "unknown");
        if (!r.ok) throw new Error(r.error ?? "remove failed");
      },
    };
  };

  /** 标签路由虚拟 Runner:调用时从在线+能力档匹配节点里取健康节点执行。 */
  const makeTagRunner = (tag: string): ExecProvider => {
    const runnerName = `mesh-tag:${tag}`;
    const eligible = (cap?: RunnerCapability): string[] =>
      [...creds.keys()]
        .filter((id) => (nodeStates.get(id)?.runner_tags ?? []).includes(tag))
        .filter((id) => (cap ? (nodeStates.get(id)?.runner_caps ?? []).includes(cap) : true))
        .filter((id) => isLive(id))
        .sort((a, b) => {
          const la = Date.parse(nodeStates.get(a)?.last_seen ?? "");
          const lb = Date.parse(nodeStates.get(b)?.last_seen ?? "");
          return lb - la || (nodeStates.get(b)?.slots_free ?? 0) - (nodeStates.get(a)?.slots_free ?? 0) || a.localeCompare(b);
        });
    const pick = (cap: RunnerCapability): FnReceipt | string => {
      const id = eligible(cap)[0];
      return id ?? { ok: false, error: `no healthy node for tag ${tag} (fail-closed)` };
    };
    return {
      name: runnerName,
      get capabilities(): RunnerCapability[] {
        const caps = new Set<RunnerCapability>();
        for (const id of creds.keys()) {
          if ((nodeStates.get(id)?.runner_tags ?? []).includes(tag)) for (const c of nodeStates.get(id)?.runner_caps ?? []) caps.add(c);
        }
        return [...caps];
      },
      health: async () => {
        const ids = eligible();
        return ids.length ? { ok: true, detail: `nodes=${ids.join(",")}; caps=${[...new Set(ids.flatMap((id) => nodeStates.get(id)?.runner_caps ?? []))].join(",") || "none"}` } : { ok: false, detail: "no healthy node" };
      },
      run: (input: ExecRunInput) => {
        const id = pick("ephemeral");
        return typeof id === "string"
          ? fnCall(id, runnerName, "run", { code: input.code, args: input.args ?? null, timeoutMs: input.timeoutMs }, "ephemeral")
          : Promise.resolve(id);
      },
      deploy: async (fn: FunctionSpec) => {
        const id = pick("deployed");
        if (typeof id !== "string") throw new Error(id.error);
        const r = await fnCall(id, runnerName, "deploy", { fn }, asStr(fn?.name) || "unknown");
        if (!r.ok) throw new Error(r.error ?? "deploy failed");
        const deployed = (r.result ?? {}) as { id: string; version: string; endpoint?: string }; // fn.result 回执字段在 /reply 收口处逐字段 asStr 校验
        return deployed;
      },
      invoke: (fnName: string, args: unknown, opts?: { timeoutMs?: number }) => {
        const id = pick("deployed");
        return typeof id === "string"
          ? fnCall(id, runnerName, "invoke", { name: fnName, args: args ?? null, timeoutMs: opts?.timeoutMs }, asStr(fnName) || "unknown")
          : Promise.resolve(id);
      },
      remove: async (fnName: string) => {
        const id = pick("deployed");
        if (typeof id !== "string") throw new Error(id.error);
        const r = await fnCall(id, runnerName, "remove", { name: fnName }, asStr(fnName) || "unknown");
        if (!r.ok) throw new Error(r.error ?? "remove failed");
      },
    };
  };

  /** 通告 runner_caps 的在线从节点 → 标准 RunnerProvider(tag_runners 裁剪标签虚拟 Runner)。 */
  const ensureRunnerProviders = (nodeId: string, caps: RunnerCapability[], runnerTags: string[]): void => {
    if (!caps.length) return; // 只为声明了能力档的从节点建 Runner(未通告=不暴露)
    const name = `mesh:${nodeId}`;
    if (!runnerProviders.has(name)) {
      runnerProviders.add(name);
      api.exec(makeNodeRunner(nodeId));
    }
    const wanted = cfg.tag_runners;
    for (const tag of runnerTags) {
      if (Array.isArray(wanted) && !wanted.includes(tag)) continue;
      const tagName = `mesh-tag:${tag}`;
      if (!runnerProviders.has(tagName)) {
        runnerProviders.add(tagName);
        api.exec(makeTagRunner(tag));
      }
    }
  };

  // Bearer 验签:token 从 nodes 映射逐个常数时间比对;返回归属节点 id,未授权 null。
  const authNode = (req: IncomingMessage): string | null => {
    const raw = asStr(req.headers.authorization) || asStr(req.headers.Authorization);
    const m = /^Bearer\s+(\S+)$/.exec(raw);
    if (!m) return null;
    for (const [id, c] of creds) if (tokenEq(m[1], c.token)) return id;
    return null;
  };

  // ① POST register:注册/心跳(重复 POST 即心跳更新)
  api.http({
    method: "POST",
    path: "register",
    handler: async (req, res) => {
      const id = authNode(req);
      if (!id) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const body = await readJsonBody(req);
      if (!body || asStr(body.node_id) !== id) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const tags = strArray(body.tags);
      const allowed = creds.get(id)?.allowed_tags;
      if (allowed && tags.some((t) => !allowed.includes(t))) {
        sendJson(res, 403, { error: "tags not allowed" });
        return true;
      }
      // issue #18:能力通告(受本地策略裁剪的 runner_caps + runner_tags + runner_limits);越档=拒登记
      const capsRaw = strArray(body.runner_caps);
      if (capsRaw.some((c) => !RUNNER_CAPS.includes(c as RunnerCapability))) {
        sendJson(res, 403, { error: "invalid runner_caps" });
        return true;
      }
      const runnerCaps = capsRaw as RunnerCapability[];
      const runnerTags = strArray(body.runner_tags).length ? strArray(body.runner_tags) : tags;
      nodeStates.set(id, {
        tags,
        runner_tags: runnerTags,
        slots_free: asNum(body.slots_free) ?? 0,
        version: asStr(body.version),
        last_seen: new Date().toISOString(),
        runner_caps: runnerCaps,
        runner_limits: readRunnerLimits(body.runner_limits),
      });
      const st = nodeStates.get(id)!;
      status.nodes[id] = { ...st, online: streams.has(id) };
      saveStatus();
      ensureExecProvider(id);
      ensureRunnerProviders(id, runnerCaps, runnerTags);
      sendJson(res, 200, { ok: true, node_id: id, heartbeat_s: heartbeatS, max_hops: maxHops });
      return true;
    },
  });

  // ② GET stream:SSE 下行信封流(真实长连接,立即返回 true)
  api.http({
    method: "GET",
    path: "stream",
    handler: (req, res, url) => {
      const id = authNode(req);
      if (!id) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const prev = streams.get(id);
      if (prev && prev !== res) {
        try {
          prev.end();
        } catch {
          /* 旧流已断 */
        }
      }
      streams.set(id, res);
      const st = status.nodes[id];
      if (st) st.online = true;
      saveStatus();
      res.write(`: connected ${identity.node_id}\n\n`);
      // 断线补拉:丢弃 last_ack_id 及之前的已确认信封,重放其余
      const lastAck = url.searchParams.get("last_ack_id") ?? "";
      const list = outbox.get(id) ?? [];
      const idx = lastAck ? list.findIndex((e) => e.envelope_id === lastAck) : -1;
      for (const env of idx >= 0 ? list.slice(idx + 1) : list) {
        try {
          res.write(`data: ${JSON.stringify(env)}\n\n`);
        } catch {
          break;
        }
      }
      res.on("close", () => {
        if (streams.get(id) === res) {
          streams.delete(id);
          const s = status.nodes[id];
          if (s) s.online = false;
          saveStatus();
        }
      });
      return true;
    },
  });

  // ③ POST reply:上行回执/求助(mesh_report / mesh_escalate / mesh_wiki_query / mesh_digest / mesh_exec_result)
  api.http({
    method: "POST",
    path: "reply",
    handler: async (req, res) => {
      const fromNode = authNode(req);
      if (!fromNode) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const body = await readJsonBody(req);
      if (!body || asStr(body.node_id) !== fromNode) {
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      const kind = asStr(body.kind);
      const envelopeId = asStr(body.envelope_id);
      if (kind === "mesh_report") {
        dropEnvelope(fromNode, envelopeId);
        pushBounded(status.reports, {
          node_id: fromNode,
          envelope_id: envelopeId,
          ticket_id: asStr(body.ticket_id),
          status: asStr(body.status),
          summary: asStr(body.summary),
          cost: body.cost ?? null,
          branch: body.branch ?? null,
          ts: asStr(body.ts) || new Date().toISOString(),
        });
        saveStatus();
        api.log(`mesh: 节点 ${fromNode} 报告(${asStr(body.status)}): ${asStr(body.summary)}`);
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (kind === "mesh_escalate") {
        if (!envelopeId) {
          sendJson(res, 400, { error: "missing envelope_id" });
          return true;
        }
        dropEnvelope(fromNode, envelopeId);
        if (!escalated.has(envelopeId)) {
          escalated.set(envelopeId, new Date().toISOString());
          evict(escalated);
          const text = api.redact(asStr(body.text)).text;
          const r = api.trigger({ kind: "mesh.escalate", text, key: `mesh_escalate:${envelopeId}` });
          // 简单实现:结果作为新信封回投——先回执唤醒原节点,正式结果随后再投
          pushEnvelope(fromNode, {
            envelope_id: `result-${envelopeId}`,
            kind: "mesh_result",
            from: identity.node_id,
            to: fromNode,
            hop_count: 1,
            ts: new Date().toISOString(),
            body: { for: envelopeId, kind: "escalation", trigger_id: r.triggerId, text: "已升级:交人/其他节点处理,结果将作为新信封回投" },
          });
          api.log(`mesh: 节点 ${fromNode} 求助 ${envelopeId} 已升级(trigger ${r.triggerId})`);
          sendJson(res, 200, { ok: true, trigger_id: r.triggerId });
        } else {
          sendJson(res, 200, { ok: true, deduped: true });
        }
        return true;
      }
      if (kind === "mesh_wiki_query") {
        if (!envelopeId) {
          sendJson(res, 400, { error: "missing envelope_id" });
          return true;
        }
        const person = asStr(body.person);
        const query = api.redact(asStr(body.query)).text;
        const input: MeshTicketInput = {
          text: query,
          user: person,
          channel: `mesh:${fromNode}`,
          origin: `mesh_query:${envelopeId}`,
          public: false,
        };
        const { ticketId } = api.submit(input);
        queryTickets.set(ticketId, { envelope_id: envelopeId, node_id: fromNode });
        meshTickets.set(ticketId, { envelope_id: envelopeId, node_id: fromNode });
        evict(queryTickets);
        evict(meshTickets);
        sendJson(res, 200, { ok: true, ticket_id: ticketId });
        return true;
      }
      if (kind === "mesh_digest") {
        const st = nodeStates.get(fromNode);
        if (st) {
          st.slots_free = asNum(body.slots_free) ?? st.slots_free;
          status.nodes[fromNode] = { ...st, online: streams.has(fromNode) };
        }
        pushBounded(status.digests, {
          node_id: fromNode,
          beat: asNum(body.beat) ?? 0,
          slots_free: asNum(body.slots_free) ?? 0,
          pending: asNum(body.pending) ?? 0,
          tags: strArray(body.tags),
          ts: asStr(body.ts) || new Date().toISOString(),
        });
        saveStatus();
        api.log(`mesh: 节点 ${fromNode} 摘要 beat=${asNum(body.beat) ?? 0} slots_free=${asNum(body.slots_free) ?? 0} pending=${asNum(body.pending) ?? 0}`);
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (kind === "mesh_exec_result") {
        dropEnvelope(fromNode, envelopeId);
        const pending = pendingExecs.get(envelopeId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingExecs.delete(envelopeId);
          pending.resolve({
            ok: body.ok === true,
            output: asStr(body.output) || undefined,
            logs: strArray(body.logs),
            error: asStr(body.error) || undefined,
          });
        }
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (kind === "fn.result") {
        // issue #18:fn.* 回执关联(Node 侧已 api.redact;迟到回执=等待表已判负,幂等吞掉)
        dropEnvelope(fromNode, envelopeId);
        const pending = pendingFns.get(envelopeId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingFns.delete(envelopeId);
          const result = body.result;
          pending.resolve({
            ok: body.ok === true,
            ...(asStr(body.output) ? { output: asStr(body.output) } : {}),
            logs: strArray(body.logs),
            ...(asStr(body.error) ? { error: asStr(body.error) } : {}),
            ...(isRecord(result) ? { result: { id: asStr(result.id) || undefined, version: asStr(result.version) || undefined, endpoint: asStr(result.endpoint) || undefined } } : {}),
          });
        }
        sendJson(res, 200, { ok: true });
        return true;
      }
      sendJson(res, 400, { error: `unknown kind ${kind}` });
      return true;
    },
  });

  // 委派入口 + 审计:mesh 工单进展摘要登记进节点状态(stage.changed)
  api.onEvent((e) => {
    if (e.type !== "stage.changed" || !e.subject.startsWith("ticket:")) return;
    const ticketId = e.subject.slice(7);
    const d = isRecord(e.data) ? e.data : {};
    const mesh = isRecord(d.mesh) ? d.mesh : null;
    if (mesh) {
      const envelopeId = asStr(mesh.envelope_id) || `mesh-${ticketId}`;
      const prompt = asStr(mesh.prompt);
      const hop = asNum(mesh.hop_count) ?? 1;
      if (!prompt) {
        api.log(`mesh: 票 ${ticketId} 委派请求缺 prompt,忽略`);
        return;
      }
      if (hop > maxHops) {
        api.log(`mesh: 票 ${ticketId} 委派 hop_count=${hop} 超过 max_hops=${maxHops},拒绝创建(防环)`);
        return;
      }
      const payload: DispatchPayload = {
        envelope_id: envelopeId,
        target_tags: strArray(mesh.target_tags),
        ticket_id: ticketId,
        person: asStr(mesh.person),
        prompt,
        hop_count: hop,
        constraints: mesh.constraints,
      };
      api.effect({ kind: "mesh_dispatch", payload, once: `mesh_dispatch:${envelopeId}` });
      meshTickets.set(ticketId, { envelope_id: envelopeId, node_id: "" });
      evict(meshTickets);
    }
    if (mesh || queryTickets.has(ticketId) || meshTickets.has(ticketId)) {
      pushBounded(status.audit, {
        ticket_id: ticketId,
        stage: asStr(d.stage),
        note: api.redact(asStr(d.note)).text,
        ts: e.ts,
      });
      saveStatus();
    }
    // 查询工单终态 → 报告经回执信封下行(结果作为新信封回投)
    const q = queryTickets.get(ticketId);
    if (q && (asStr(d.stage) === "ended" || asStr(d.stage) === "failed")) {
      queryTickets.delete(ticketId);
      pushEnvelope(q.node_id, {
        envelope_id: `result-${q.envelope_id}`,
        kind: "mesh_result",
        from: identity.node_id,
        to: q.node_id,
        hop_count: 1,
        ts: new Date().toISOString(),
        body: { for: q.envelope_id, kind: "wiki_report", report: api.redact(asStr(d.note) || asStr(d.title)).text, ticket_id: ticketId },
      });
      api.log(`mesh: 查询工单 ${ticketId} 报告已回执节点 ${q.node_id}`);
    }
  });

  // ③ 下行长工单投递:按 tags 路由到唯一匹配节点;无匹配抛回效果队列退避重试
  api.onEffect("mesh_dispatch", (p) => {
    const payload: DispatchPayload = {
      envelope_id: asStr(p.envelope_id),
      target_tags: strArray(p.target_tags),
      ticket_id: asStr(p.ticket_id),
      person: asStr(p.person),
      prompt: asStr(p.prompt),
      hop_count: asNum(p.hop_count) ?? 1,
      constraints: p.constraints,
    };
    if (!payload.envelope_id || !payload.prompt) throw new Error("mesh_dispatch: 缺 envelope_id/prompt(fail-fast)");
    const matches = [...creds.keys()].filter((id) => payload.target_tags.every((t) => (nodeStates.get(id)?.tags ?? []).includes(t)));
    if (matches.length === 0) throw new Error(`mesh_dispatch: 无匹配节点(tags=${payload.target_tags.join(",") || "无"}),抛回效果队列重试`);
    // 优先在线、slots_free 最多、id 稳定排序
    matches.sort((a, b) => {
      const on = Number(streams.has(b)) - Number(streams.has(a));
      if (on) return on;
      const sl = (nodeStates.get(b)?.slots_free ?? 0) - (nodeStates.get(a)?.slots_free ?? 0);
      return sl || a.localeCompare(b);
    });
    pushEnvelope(matches[0], {
      envelope_id: payload.envelope_id,
      kind: "mesh_dispatch",
      from: identity.node_id,
      to: matches[0],
      hop_count: payload.hop_count,
      ts: new Date().toISOString(),
      body: {
        target_tags: payload.target_tags,
        ticket_id: payload.ticket_id,
        person: payload.person,
        prompt: payload.prompt,
        constraints: payload.constraints ?? null,
      },
    });
    api.log(`mesh: 工单 ${payload.ticket_id} → ${matches[0]}(envelope ${payload.envelope_id},tags=${payload.target_tags.join(",")})`);
  });

  // SSE 保活(15s 注释帧,防空闲代理掐断);onStop 一并清理
  const keepalive = setInterval(() => {
    for (const res of streams.values()) {
      try {
        res.write(": ka\n\n");
      } catch {
        /* 连接已断,close 回调负责摘除 */
      }
    }
  }, 15_000);
  keepalive.unref?.();

  api.onStop(() => {
    stopped = true;
    clearInterval(keepalive);
    for (const [, res] of streams) {
      try {
        res.end();
      } catch {
        /* 已断 */
      }
    }
    streams.clear();
    for (const [, pending] of pendingExecs) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "stopped" });
    }
    pendingExecs.clear();
    for (const [, pending] of pendingFns) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "stopped" });
    }
    pendingFns.clear();
    saveStatus();
  });
}

// ─────────────────────────────────────────────────────────────────────
// Node(执行面):主动出站 register/stream/reply,本地工单与授权边界
// ─────────────────────────────────────────────────────────────────────
function setupNode(api: PluginApi, cfg: MeshConfig, identity: MeshNodeIdentity, heartbeatS: number, maxHops: number): void {
  const hubUrl = asStr(cfg.hub_url).replace(/\/+$/, "");
  if (!hubUrl) throw new Error("agent-mesh: node 模式必须配置 hub_url");
  const hubBase = new URL(hubUrl); // 校验可解析
  const token = api.env.get("MESH_NODE_TOKEN") ?? ""; // 私键 agent-mesh-node:MESH_NODE_TOKEN(node 模式自身鉴权令牌)
  if (!token) throw new Error("agent-mesh: MESH_NODE_TOKEN 必填(node 模式自身鉴权令牌;cospi env set agent-mesh-node:MESH_NODE_TOKEN <值> 供给)");
  const tags = strArray(cfg.tags);
  // 本地权限边界:信封携带的 person 不在列即拒绝(缺省=拒绝所有人,fail-closed)
  const allowPersons = strArray(cfg.allow_persons);
  // issue #18 mesh-runner:能力通告(本地策略裁剪)+ 本地主权开关(缺省 false=fail-closed,红线①)
  const capsCfg = strArray(cfg.runner_caps);
  if (capsCfg.some((c) => !RUNNER_CAPS.includes(c as RunnerCapability))) throw new Error("agent-mesh: runner_caps 只能是 ephemeral | deployed");
  const runnerCaps = capsCfg as RunnerCapability[];
  const runnerLimits = readRunnerLimits(cfg.runner_limits);
  const allowRemoteEphemeral = cfg.allow_remote_ephemeral === true;
  const allowRemoteDeploy = cfg.allow_remote_deploy === true;
  const doFetch: FetchLike = cfg.fetch ?? ((u, i) => fetch(u, i));
  const authHeaders: Record<string, string> = { authorization: `Bearer ${token}` };

  let stopped = false;
  let beat = 0;
  let lastAckId = "";
  let streamCtl: AbortController | null = null;
  const seen = new Map<string, true>(); // 信封级幂等:重复投递不重复建票/执行
  const pendingTickets = new Map<string, { envelope_id: string; person: string; constraints: unknown }>();
  const sleepers = new Set<{ t: Timeout; done: () => void }>();
  const fnTimers = new Set<Timeout>(); // fn 执行预算定时器(onStop 全清)

  const sleep = (ms: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const rec = {
      t: setTimeout(() => {
        sleepers.delete(rec);
        resolve();
      }, ms),
      done: () => {
        clearTimeout(rec.t);
        sleepers.delete(rec);
        resolve();
      },
    };
    sleepers.add(rec);
    return promise;
  };

  const register = async (): Promise<void> => {
    const r = await doFetch(`${hubUrl}/register`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        node_id: identity.node_id,
        role: identity.role,
        tags,
        slots_free: 1 - Math.min(1, pendingTickets.size),
        version: MESH_VERSION,
        ...(runnerCaps.length ? { runner_caps: runnerCaps, runner_tags: tags, runner_limits: runnerLimits } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`register ${r.status}`);
  };

  // 上行统一出口:先入 api.effect(once 键幂等、失败退避重试),onEffect 再 POST /reply
  const uplink = async (payload: Record<string, unknown>): Promise<void> => {
    const r = await doFetch(`${hubUrl}/reply`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ node_id: identity.node_id, ts: new Date().toISOString(), ...payload }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`reply ${r.status}`);
  };
  api.onEffect("mesh_report", async (p) => uplink({ ...p, kind: "mesh_report" }));
  api.onEffect("mesh_escalate", async (p) => uplink({ ...p, kind: "mesh_escalate" }));
  api.onEffect("mesh_wiki_query", async (p) => uplink({ ...p, kind: "mesh_wiki_query" }));
  api.onEffect("mesh_digest", async (p) => uplink({ ...p, kind: "mesh_digest" }));
  api.onEffect("mesh_exec_result", async (p) => uplink({ ...p, kind: "mesh_exec_result" }));
  api.onEffect("fn_result", async (p) => uplink({ ...p, kind: "fn.result" }));

  /** mesh_exec:node:vm 限时执行(主节点 token 验签后下发,视为可信控制面)。 */
  const runExec = (body: Record<string, unknown>): { ok: boolean; output?: string; logs: string[]; error?: string } => {
    const code = asStr(body.code);
    const timeoutMs = Math.min(Math.max(asNum(body.timeoutMs) ?? 5000, 1), 60_000);
    const logs: string[] = [];
    const sandbox: { args: unknown; out: string | undefined; console: { log: (...a: unknown[]) => void } } = {
      args: body.args ?? null,
      out: undefined,
      console: {
        log: (...a: unknown[]): void => {
          logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x) ?? String(x))).join(" "));
        },
      },
    };
    try {
      runInNewContext(`out = JSON.stringify((function (args) {\n${code}\n})(args) ?? null)`, sandbox, { timeout: timeoutMs, displayErrors: true });
      return { ok: true, output: sandbox.out ?? "null", logs };
    } catch (e) {
      return { ok: false, logs, error: e instanceof Error ? e.message : String(e) };
    }
  };

  const handleDispatch = (env: MeshEnvelope): void => {
    const body = env.body;
    const hop = asNum(env.hop_count) ?? asNum(body.hop_count) ?? 1;
    if (hop > maxHops) {
      // 超限拒绝不执行(防死循环),只审计
      api.log(`mesh: 信封 ${env.envelope_id} hop_count=${hop} 超过 max_hops=${maxHops},拒绝执行(防环审计)`);
      return;
    }
    const person = asStr(body.person);
    if (!allowPersons.includes(person)) {
      // 本地授权边界:绝不因来自主节点而跳过本地授权;拒绝并回 mesh_escalate 拒绝回执
      const text = api.redact(`权限拒绝:person "${person}" 不在 allow_persons,信封 ${env.envelope_id} 未执行`).text;
      api.effect({
        kind: "mesh_escalate",
        payload: { envelope_id: env.envelope_id, text, person, denied: true },
        once: `mesh_escalate:${env.envelope_id}`,
      });
      return;
    }
    const input: MeshTicketInput = {
      text: asStr(body.prompt),
      user: person,
      channel: `mesh:${hubBase.host}`,
      origin: env.envelope_id,
      hop_count: hop,
      origin_node: env.from,
    };
    const { ticketId } = api.submit(input); // origin=envelope_id:重复投递不重复建票(seen 表 + 引擎 origin 双保险)
    pendingTickets.set(ticketId, { envelope_id: env.envelope_id, person, constraints: body.constraints ?? null });
    evict(pendingTickets);
    api.log(`mesh: 信封 ${env.envelope_id} 已派本地工单 ${ticketId}(hop=${hop})`);
  };

  /** fn 执行预算定时器:超时返回哨兵;定时器纳入 fnTimers,onStop 全清。 */
  const raceBudget = async <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> => {
    const { promise: gate, resolve } = Promise.withResolvers<"timeout">();
    const timer = setTimeout(() => resolve("timeout"), ms);
    fnTimers.add(timer);
    try {
      return await Promise.race([p, gate]);
    } finally {
      clearTimeout(timer);
      fnTimers.delete(timer);
    }
  };

  /**
   * issue #18:fn.* 信封委托本机 Runner(api.deps facet 注入),**不自建沙箱**。
   * 全链 fail-closed + api.log 审计:hop_count 防环 → 能力档 → 本地主权闸 → facet 存在 →
   * 入站明文密钥 → UTF-8 字节限额 → min(双方) 预算;回执 output/logs/error 一律 api.redact。
   */
  const handleFn = async (env: MeshEnvelope): Promise<void> => {
    const envelopeId = env.envelope_id;
    const op = env.kind.slice(3) as FnOp;
    const body = env.body ?? {};
    const fail = (error: string): void => {
      api.log(`mesh: fn.${op} 信封 ${envelopeId} 拒绝: ${error}`);
      api.effect({ kind: "fn_result", payload: { envelope_id: envelopeId, ok: false, error }, once: `fn_result:${envelopeId}` });
    };
    // 红线④:hop_count 严格递增且受 max_hops(防环双边界,Hub 起步 1)
    const hop = asNum(env.hop_count) ?? 0;
    if (hop < 1 || hop > maxHops) return fail(`hop_count=${hop} 违反 1..${maxHops} 严格递增(fail-closed)`);
    // 能力档:未通告即不接受(本地策略裁剪面)
    const cap: RunnerCapability = op === "run" ? "ephemeral" : "deployed";
    if (!runnerCaps.includes(cap)) return fail(`capability ${cap} not offered (fail-closed)`);
    // 红线①:本地主权闸,绝不因请求来自主节点而放宽;invoke 只调本地已部署函数不受闸
    if (op === "run" && !allowRemoteEphemeral) return fail("remote ephemeral disabled (fail-closed)");
    if ((op === "deploy" || op === "remove") && !allowRemoteDeploy) return fail("remote deploy disabled (fail-closed)");
    // 本机 Runner 经 api.deps 注入(requires:["l2-runner"]);拿不到 facet 一律 fail-closed,绝不自建沙箱
    const runner = resolveRunnerFacet(api);
    if (!runner) return fail('no local runner bound (fail-closed; declare requires ["l2-runner"] and expose provides() via api.deps)');
    // 红线②:入站明文密钥检测(双端拒收,只回规则名零回显)
    const rules = detectSecrets(api, JSON.stringify(body));
    if (rules.length) return fail(`plaintext secret detected (fail-closed): ${rules.join(",")}`);
    // 红线⑤:UTF-8 字节(Buffer.byteLength)双端限额
    const specRaw = body.fn;
    const codeText = op === "deploy" ? asStr(isRecord(specRaw) ? specRaw.code : "") : asStr(body.code);
    const codeBytes = utf8Bytes(codeText);
    if (codeText && codeBytes > runnerLimits.maxCodeBytes) return fail(`code ${codeBytes}B exceeds max_code_bytes ${runnerLimits.maxCodeBytes} (fail-closed)`);
    const payloadBytes = utf8Bytes(JSON.stringify(body));
    if (payloadBytes > runnerLimits.maxCodeBytes * PAYLOAD_FACTOR) {
      return fail(`payload ${payloadBytes}B exceeds ${runnerLimits.maxCodeBytes * PAYLOAD_FACTOR}B (fail-closed)`);
    }
    // 红线④:超时预算取 min(主节点预算, 从节点上限)
    const budget = clampNum(asNum(body.timeoutMs) ?? (op === "run" || op === "invoke" ? 10_000 : 30_000), 1, runnerLimits.maxTimeoutMs);
    const name = asStr(body.name);
    if ((op === "invoke" || op === "remove") && !FLAT_NAME_RE.test(name)) return fail("fn name 形制非法(fail-closed)");
    let outcome: FnReceipt;
    try {
      if (op === "run") {
        const code = asStr(body.code);
        if (!code) return fail("code 必填(fail-closed)");
        const r = await raceBudget(Promise.resolve(runner.run({ code, args: body.args ?? null, timeoutMs: budget })), budget + FN_SLACK_NODE_MS);
        outcome = r === "timeout" ? { ok: false, logs: [], error: "runner timeout (fail-closed)" } : redactReceipt(api, r);
      } else if (op === "deploy") {
        const parsed = parseFnSpec(specRaw);
        if (!("spec" in parsed)) return fail(parsed.error);
        if (!runner.deploy) return fail("local runner lacks deploy facet (fail-closed)");
        const r = await raceBudget(Promise.resolve(runner.deploy(parsed.spec)), budget + FN_SLACK_NODE_MS);
        if (r === "timeout") return fail("runner timeout (fail-closed)");
        outcome = { ok: true, logs: [], result: { id: r.id, version: r.version, ...(r.endpoint ? { endpoint: r.endpoint } : {}) } };
      } else if (op === "invoke") {
        if (!runner.invoke) return fail("local runner lacks invoke facet (fail-closed)");
        const r = await raceBudget(Promise.resolve(runner.invoke(name, body.args ?? null, { timeoutMs: budget })), budget + FN_SLACK_NODE_MS);
        outcome = r === "timeout" ? { ok: false, logs: [], error: "runner timeout (fail-closed)" } : redactReceipt(api, r);
      } else {
        if (!runner.remove) return fail("local runner lacks remove facet (fail-closed)");
        const r = await raceBudget(Promise.resolve(runner.remove(name)), budget + FN_SLACK_NODE_MS);
        if (r === "timeout") return fail("runner timeout (fail-closed)");
        outcome = { ok: true, logs: [] };
      }
    } catch (e) {
      outcome = redactReceipt(api, { ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    api.log(`mesh: fn.${op} 信封 ${envelopeId} → ${outcome.ok ? "ok" : "fail"}`);
    api.effect({ kind: "fn_result", payload: { envelope_id: envelopeId, ...outcome }, once: `fn_result:${envelopeId}` });
  };

  const handleEnvelope = async (env: MeshEnvelope): Promise<void> => {
    if (stopped) return;
    if (!env || typeof env.envelope_id !== "string" || !env.envelope_id) return;
    if (seen.has(env.envelope_id)) {
      lastAckId = env.envelope_id; // 重复投递:幂等吞掉,顺带补 ack
      return;
    }
    if (env.kind === "mesh_dispatch") {
      handleDispatch(env);
    } else if (env.kind === "mesh_exec") {
      const r = runExec(env.body);
      api.effect({ kind: "mesh_exec_result", payload: { envelope_id: env.envelope_id, ...r }, once: `mesh_exec_result:${env.envelope_id}` });
    } else if (env.kind === "fn.run" || env.kind === "fn.deploy" || env.kind === "fn.invoke" || env.kind === "fn.remove") {
      await handleFn(env); // mesh-runner 桥接:委托本机 Runner,回执 fn_result
    } else if (env.kind === "mesh_result") {
      const t = api.redact(asStr(env.body.text) || asStr(env.body.report)).text;
      api.log(`mesh: 信封 ${env.envelope_id} 结果(${asStr(env.body.kind)}): ${t}`);
    } else {
      api.log(`mesh: 未知信封类型 ${asStr(env.kind)},忽略`);
    }
    seen.set(env.envelope_id, true);
    evict(seen);
    lastAckId = env.envelope_id;
  };

  /** SSE 消费(fetch + ReadableStream 手写解析;EventSource 不能带 Authorization 头)。 */
  const consumeStream = async (): Promise<void> => {
    const ctl = new AbortController();
    streamCtl = ctl;
    const r = await doFetch(`${hubUrl}/stream?last_ack_id=${encodeURIComponent(lastAckId)}`, {
      headers: authHeaders,
      signal: ctl.signal,
    });
    if (!r.ok || !r.body) throw new Error(`stream ${r.status}`);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = frame
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!data) continue; // 保活注释帧
          const env = JSON.parse(data) as MeshEnvelope; // SSE 信封边界断言;字段读取逐个 typeof 收口
          await handleEnvelope(env);
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* 已断 */
      }
    }
  };

  // 主循环:注册/心跳 + SSE 消费,断线指数退避重连(0.5s×2,上限 30s)
  let backoff = 500;
  const loopDone = (async (): Promise<void> => {
    while (!stopped) {
      try {
        await register();
        await consumeStream();
        backoff = 500;
      } catch (e) {
        if (!stopped) api.log(`mesh: 连接中断(${e instanceof Error ? e.message : e}),${backoff}ms 后重连`);
      }
      if (stopped) return;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  })();

  // cron 权限:定期心跳兼送轻量状态摘要
  api.every(heartbeatS, async () => {
    if (stopped) return;
    try {
      await register();
    } catch (e) {
      api.log(`mesh: 心跳失败: ${e instanceof Error ? e.message : e}`);
    }
    beat += 1;
    api.effect({
      kind: "mesh_digest",
      payload: {
        envelope_id: `digest-${identity.node_id}-${beat}`,
        beat,
        slots_free: 1 - Math.min(1, pendingTickets.size),
        pending: pendingTickets.size,
        tags,
      },
      once: `mesh_digest:${identity.node_id}:${beat}`,
    });
  });

  // events 权限:本地 mesh 工单终态 → 异步回推脱敏报告/成本小票/产物分支引用
  api.onEvent((e) => {
    if (e.type !== "stage.changed" || !e.subject.startsWith("ticket:")) return;
    const ticketId = e.subject.slice(7);
    const rec = pendingTickets.get(ticketId);
    if (!rec) return;
    const d = isRecord(e.data) ? e.data : {};
    const stage = asStr(d.stage);
    if (isRecord(d.escalate)) {
      const text = api.redact(asStr(d.escalate.text) || `工单 ${ticketId} 需要协助`).text;
      api.effect({
        kind: "mesh_escalate",
        payload: { envelope_id: rec.envelope_id, text, person: rec.person, denied: false },
        once: `mesh_escalate:${rec.envelope_id}`,
      });
    }
    if (isRecord(d.wiki_query)) {
      const query = api.redact(asStr(d.wiki_query.query)).text;
      const person = asStr(d.wiki_query.person) || rec.person;
      const wikiEnv = `wiki-${rec.envelope_id}`;
      api.effect({
        kind: "mesh_wiki_query",
        payload: { envelope_id: wikiEnv, person, query },
        once: `mesh_wiki_query:${wikiEnv}`,
      });
    }
    if (stage !== "ended" && stage !== "failed") return;
    pendingTickets.delete(ticketId);
    api.effect({
      kind: "mesh_report",
      payload: {
        envelope_id: rec.envelope_id,
        ticket_id: ticketId,
        status: stage === "ended" ? "done" : "failed",
        summary: api.redact(asStr(d.note) || asStr(d.title)).text,
        cost: d.cost ?? (asNum(d.durationMs) !== undefined ? { durationMs: asNum(d.durationMs) } : null),
        branch: asStr(d.branch) || null,
        constraints: rec.constraints ?? null,
      },
      once: `mesh_report:${rec.envelope_id}`,
    });
    api.log(`mesh: 工单 ${ticketId} 终态 ${stage},回执已入队`);
  });

  api.onStop(async () => {
    stopped = true;
    for (const s of [...sleepers]) s.done(); // 唤醒主循环以便 await 退出
    for (const t of [...fnTimers]) clearTimeout(t); // fn 执行预算定时器全清
    fnTimers.clear();
    streamCtl?.abort(); // 关闭 SSE 连接
    await Promise.race([loopDone, sleep(3000)]); // 有界等待,绝不悬挂
  });
}
