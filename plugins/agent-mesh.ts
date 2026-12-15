import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { Timeout } from "node:timers";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExecProvider, ExecRunInput, ExecRunResult, PluginApi, PluginHttpHandler } from "@cospi/plugin";

/**
 * agent-mesh —— 主从协同与双向通信插件(issue #5,Hub/Node 双模式单文件)。
 *
 * 定位:NAT 友好的主从编排。子节点只主动出站(注册/心跳、SSE 下行流、上行回执),
 * 主节点零入站依赖;单文件按 config.mode 切 Hub(控制面)或 Node(执行面)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄;token 一律 env: 引用,代码零明文):
 *   Hub:{ "module": "<stateDir>/plugins/agent-mesh.ts", "name": "agent-mesh-hub", "enabled": true,
 *     "permissions": ["http", "effect", "exec", "trigger", "events", "submit"],
 *     "config": { "mode": "hub", "heartbeat_s": 30, "max_hops": 3,
 *       "nodes": { "node-a": { "token": "env:MESH_TOKEN_NODE_A", "allowed_tags": ["gpu", "ci"] },
 *                  "node-b": { "token": "env:MESH_TOKEN_NODE_B" } } } }
 *   Node:{ "module": "<stateDir>/plugins/agent-mesh.ts", "name": "agent-mesh-node", "enabled": true,
 *     "permissions": ["submit", "effect", "events", "cron"],
 *     "config": { "mode": "node", "hub_url": "https://hub.internal:8443/v1/plugin/agent-mesh-hub",
 *       "token": "env:MESH_NODE_TOKEN", "tags": ["gpu"], "allow_persons": ["alice", "bob"],
 *       "heartbeat_s": 30, "max_hops": 3 } }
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
 * - 脱敏:出站文本(报告/求助/查询/日志)一律先 api.redact(text).text;凭据只经 env: 引用解析。
 * - 生命周期:心跳定时器、SSE 连接、重连退避定时器、exec 等待定时器全部在 api.onStop 清理并
 *   await 退出;无界缓存 Map 一律上限 512。
 * - 内核契约:setup 开头结构化断言 api.node({node_id|id, role:"primary"|"satellite"},cospi#52),
 *   缺失即抛(fail-closed,不做静默降级)。mesh_exec 在 node:vm 限时执行——主节点经 token 验签后
 *   才能下发,视为可信控制面;vm 时限额但不限恶意代码。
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
  /** Node:自身鉴权令牌(登记 "env:MESH_NODE_TOKEN")。 */
  token?: string;
  /** Node:自身能力标签(Hub 按 tags 路由工单/注册 exec provider)。 */
  tags?: string[];
  /** Node:本地权限边界——信封携带的 person 不在列即拒绝(缺省=拒绝所有人,fail-closed)。 */
  allow_persons?: string[];
  /** 心跳周期秒(Node=api.every 周期,Hub=登记响应下发),缺省 30。 */
  heartbeat_s?: number;
  /** 跨节点委派 hop 上限(防死循环),缺省 3。 */
  max_hops?: number;
  /** 注入的网络面(Node 出站用);缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

/** 下行信封(SSE 传输单元;kind 决定 body 语义)。 */
interface MeshEnvelope {
  envelope_id: string;
  kind: "mesh_dispatch" | "mesh_exec" | "mesh_result";
  from: string;
  to: string;
  hop_count: number;
  ts: string;
  body: Record<string, unknown>;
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
  const nodeStates = new Map<string, { tags: string[]; slots_free: number; version: string; last_seen: string }>();
  const streams = new Map<string, ServerResponse>(); // nodeId → 活跃 SSE 连接(在线=有活跃流)
  const outbox = new Map<string, MeshEnvelope[]>(); // nodeId → 未确认下行信封(重连按 last_ack_id 补拉)
  const pendingExecs = new Map<string, { resolve: (r: ExecRunResult) => void; timer: Timeout }>();
  const escalated = new Map<string, string>(); // envelope_id → ts(同 envelope 重放 trigger 恰好一次)
  const queryTickets = new Map<string, { envelope_id: string; node_id: string }>(); // 查询工单 → 回执信封
  const meshTickets = new Map<string, { envelope_id: string; node_id: string }>(); // mesh 工单 → 审计归属
  const execProviders = new Set<string>();

  const status: {
    nodes: Record<string, { tags: string[]; slots_free: number; version: string; last_seen: string; online: boolean }>;
    digests: unknown[];
    reports: unknown[];
    audit: unknown[];
  } = { nodes: {}, digests: [], reports: [], audit: [] };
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

  const pushEnvelope = (nodeId: string, env: MeshEnvelope): void => {
    const list = outbox.get(nodeId) ?? [];
    list.push(env);
    while (list.length > BOUND) list.shift();
    outbox.set(nodeId, list);
    const live = streams.get(nodeId);
    if (live) {
      try {
        live.write(`data: ${JSON.stringify(env)}\n\n`);
      } catch {
        /* 写失败:留 outbox 待重连补拉 */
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
      nodeStates.set(id, { tags, slots_free: asNum(body.slots_free) ?? 0, version: asStr(body.version), last_seen: new Date().toISOString() });
      const st = nodeStates.get(id)!;
      status.nodes[id] = { ...st, online: streams.has(id) };
      saveStatus();
      ensureExecProvider(id);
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
  const token = secretRef(cfg.token, "token");
  const tags = strArray(cfg.tags);
  // 本地权限边界:信封携带的 person 不在列即拒绝(缺省=拒绝所有人,fail-closed)
  const allowPersons = strArray(cfg.allow_persons);
  const doFetch: FetchLike = cfg.fetch ?? ((u, i) => fetch(u, i));
  const authHeaders: Record<string, string> = { authorization: `Bearer ${token}` };

  let stopped = false;
  let beat = 0;
  let lastAckId = "";
  let streamCtl: AbortController | null = null;
  const seen = new Map<string, true>(); // 信封级幂等:重复投递不重复建票/执行
  const pendingTickets = new Map<string, { envelope_id: string; person: string; constraints: unknown }>();
  const sleepers = new Set<{ t: Timeout; done: () => void }>();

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
    streamCtl?.abort(); // 关闭 SSE 连接
    await Promise.race([loopDone, sleep(3000)]); // 有界等待,绝不悬挂
  });
}
