// mesh-runner 测试:issue #18 agent-mesh ↔ L2 Runner 插件层桥接验收(`node test/mesh-runner.mjs`)。
// 零外网:Hub + Node 同进程双实例走 127.0.0.1 真实 HTTP+SSE 回环 + 注入式 fetch;末尾真双进程用例
// (node 子进程跑从节点,loopback 注册/执行,结果回传自子进程 pid)。覆盖验收六组:
// ① 从节点通告 runner_caps → Hub 注册 mesh:<node_id> / mesh-tag:<tag>,health=心跳活跃+caps;
// ② allow_remote_ephemeral=false 时 run() 被从节点 fail-closed 拒;开启后结果/日志正确;
// ③ allow_remote_deploy=false 时 deploy() 被拒、invoke() 调本地已部署函数成功;开启后 deploy→invoke→remove 全通;
// ④ 明文密钥代码/载荷、hop_count 超限/未递增、节点离线/超时、UTF-8 字节超限全部 fail-closed;
// ⑤ 从节点回传 output/logs/error 零明文(经 api.redact);
// ⑥ usage_ledger/domain_events 记账形状(runner_calls/runner_events 镜像内核 recordFnRun 字段)。
// deps facet 契约三态各占一实例:api.deps.reveal("l2-runner")(node-a)、api.deps.facets()(node-b)、
// 内核 v2 直键 api.deps["l2-runner"](node-c / 双进程子节点);契约定稿见 docs/mesh-runner.md。
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeApi, ok, finish, flush } from "./harness.mjs";

const { default: setup } = await import("../plugins/agent-mesh.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = pathToFileURL(join(HERE, "..", "plugins", "agent-mesh.ts")).href;
const HARNESS = pathToFileURL(join(HERE, "harness.mjs")).href;

const SECRET_NOTE = "s3cr3t-mesh-note";
const TOKEN_A = "tok-mesh-a-111";
const TOKEN_B = "tok-mesh-b-222";
const TOKEN_C = "tok-mesh-c-333";
const HUB_PATH = "/v1/plugin/agent-mesh-hub";
const BIG_CODE = "中".repeat(120); // 120 字符 = 360 UTF-8 字节(node-a/c 限额 256 字节,按字节不按字符)
const SECRET_CODE = `const API_KEY = "sk-${"a".repeat(24)}"`;
const SECRET_ARGS = { k: `AKIA${"A".repeat(16)}` };

function sleep(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

async function waitFor(pred, ms = 5000) {
  const t0 = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await sleep(20);
  }
}

// 效果队列消费(模拟引擎投递:逐条调 onEffect 处理器);autoDrain 常驻驱动,fn 往返无需手动踢队列
const drainCursor = new WeakMap();
async function drain(calls) {
  const from = drainCursor.get(calls) ?? 0;
  for (let i = from; i < calls.effect.length; i++) {
    const eff = calls.effect[i];
    for (const h of calls.onEffect.get(eff.kind) ?? []) {
      try {
        await h(eff.payload);
      } catch {
        /* 上行失败由引擎退避重试语义兜底,测试不依赖 */
      }
    }
  }
  drainCursor.set(calls, calls.effect.length);
}
function autoDrain(calls) {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await drain(calls);
    } finally {
      running = false;
    }
  }, 10);
  t.unref?.();
  return t;
}

// 真实回环出站 + 记录。connection: close = 不入 undici 连接池(停机度量只看插件自持 SSE 连接)
function recordingFetch() {
  const calls = [];
  return {
    calls,
    fetch: async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method ?? "GET", body: init.body });
      return fetch(url, { ...init, headers: { ...(init.headers ?? {}), connection: "close" } });
    },
  };
}

// 把 harness calls.http 里的 handler 派发到真实 node:http;SSE 连接逐帧记录
function dispatchTo(calls, conns) {
  return (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const seg = url.pathname.split("/").filter(Boolean); // v1 / plugin / <name> / <path>
    const path = seg.slice(3).join("/");
    const def = calls.http.find((h) => h.method === req.method && h.path === path);
    if (!def) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method === "GET" && path === "stream") {
      const frames = [];
      const conn = { token: String(req.headers.authorization ?? "").replace(/^Bearer\s+/, ""), frames, closed: false, res };
      conns.push(conn);
      const origWrite = res.write.bind(res);
      res.write = (chunk, ...rest) => {
        frames.push(String(chunk));
        return origWrite(chunk, ...rest);
      };
      res.on("close", () => {
        conn.closed = true;
      });
    }
    def.handler(req, res, url);
  };
}

const framesJson = (conn) => {
  const out = [];
  for (const f of conn.frames) {
    for (const line of f.split("\n")) {
      if (line.startsWith("data: ")) {
        try {
          out.push(JSON.parse(line.slice(6)));
        } catch {
          /* 非信封帧 */
        }
      }
    }
  }
  return out;
};

/** cospi#64 RunnerProvider 形状假件:记录调用、托管本地函数、可注入输出/挂死行为。 */
function makeFakeRunner({ onRun } = {}) {
  const calls = [];
  const fns = new Map();
  return {
    name: "l2-runner",
    capabilities: ["ephemeral", "deployed"],
    calls,
    fns,
    health: async () => ({ ok: true, detail: "local runner" }),
    run: async (input) => {
      calls.push({ op: "run", code: input.code, args: input.args, timeoutMs: input.timeoutMs });
      if (onRun) return onRun(input);
      return { ok: true, output: JSON.stringify({ echo: input.args ?? null }), logs: ["local log"] };
    },
    deploy: async (fn) => {
      calls.push({ op: "deploy", name: fn.name, fn });
      fns.set(fn.name, fn);
      return { id: `id-${fn.name}`, version: fn.version, endpoint: `local://fn/${fn.name}` };
    },
    invoke: async (name, args, opts) => {
      calls.push({ op: "invoke", name, args, timeoutMs: opts?.timeoutMs });
      if (!fns.has(name)) return { ok: false, error: `not deployed: ${name}` };
      return { ok: true, output: JSON.stringify({ invoked: name, args }), logs: [`invoked ${name}`] };
    },
    remove: async (name) => {
      calls.push({ op: "remove", name });
      fns.delete(name);
    },
  };
}

// ── 世界:Hub + 回环服务器 + node-a(闸全关) / node-b(闸全开) / node-c(预算/限额收窄) ──
const hub = makeApi({ secrets: [SECRET_NOTE, TOKEN_A, TOKEN_B, TOKEN_C], env: { MESH_NODE_TOKEN: undefined } });
hub.api.node = { node_id: "hub-1", role: "primary" };
setup(hub.api, {
  mode: "hub",
  heartbeat_s: 30,
  max_hops: 3,
  nodes: {
    "node-a": { token: TOKEN_A, allowed_tags: ["gpu"] },
    "node-b": { token: TOKEN_B, allowed_tags: ["ci"] },
    "node-c": { token: TOKEN_C, allowed_tags: ["net"] },
  },
});

const conns = [];
const server = createServer(dispatchTo(hub.calls, conns));
const listening = Promise.withResolvers();
server.listen(0, "127.0.0.1", listening.resolve);
await listening.promise;
const hubUrl = `http://127.0.0.1:${server.address().port}${HUB_PATH}`;

const runnerA = makeFakeRunner();
const runnerB = makeFakeRunner({
  onRun: (input) => {
    if (input.code === "echo-secret") return { ok: true, output: `out ${SECRET_NOTE}`, logs: [`log ${SECRET_NOTE}`] };
    if (input.code === "throw-secret") return { ok: false, error: `err ${SECRET_NOTE}`, logs: [] };
    return { ok: true, output: JSON.stringify({ echo: input.args ?? null }), logs: ["local log"] };
  },
});
const runnerC = makeFakeRunner({
  onRun: (input) => (input.code === "hang" ? new Promise(() => {}) : { ok: true, output: "c", logs: [] }),
});

function startNode(nodeId, token, tags, extra, deps) {
  const w = makeApi({ secrets: [SECRET_NOTE, TOKEN_A, TOKEN_B, TOKEN_C], env: { MESH_NODE_TOKEN: token } });
  w.api.node = { node_id: nodeId, role: "satellite" };
  w.api.deps = deps;
  const uplink = recordingFetch();
  setup(w.api, { mode: "node", hub_url: hubUrl, tags, allow_persons: ["alice"], heartbeat_s: 30, fetch: uplink.fetch, ...extra });
  return { ...w, uplink };
}
// deps facet 契约三态:reveal / facets() / 内核 v2 直键
const nodeA = startNode("node-a", TOKEN_A, ["gpu"], {
  runner_caps: ["ephemeral", "deployed"],
  runner_limits: { maxTimeoutMs: 3000, maxCodeBytes: 256 },
  allow_remote_ephemeral: false,
  allow_remote_deploy: false,
}, { reveal: (n) => (n === "l2-runner" ? runnerA : undefined) });
const nodeB = startNode("node-b", TOKEN_B, ["ci"], {
  runner_caps: ["ephemeral", "deployed"],
  runner_limits: { maxTimeoutMs: 1000, maxCodeBytes: 65536 },
  allow_remote_ephemeral: true,
  allow_remote_deploy: true,
}, { facets: () => ({ "l2-runner": runnerB }) });
const nodeC = startNode("node-c", TOKEN_C, ["net"], {
  runner_caps: ["ephemeral"],
  runner_limits: { maxTimeoutMs: 1000, maxCodeBytes: 256 },
  allow_remote_ephemeral: true,
}, { "l2-runner": runnerC });
const drains = [autoDrain(nodeA.calls), autoDrain(nodeB.calls), autoDrain(nodeC.calls)];

const lastConnOf = (token) => [...conns].reverse().find((c) => c.token === token);
const pushFrame = (token, env) => lastConnOf(token).res.write(`data: ${JSON.stringify(env)}\n\n`);
const fnReceipt = (calls, envelopeId) => calls.effect.find((e) => e.kind === "fn_result" && e.payload.envelope_id === envelopeId)?.payload;

// ── 验收① 从节点通告 runner_caps → mesh:<node_id> / mesh-tag:<tag> RunnerProvider ──────────
ok(await waitFor(() => hub.calls.execs.some((p) => p.name === "mesh:node-c")) === true, "三节点注册完成(mesh:<node_id> 建齐)");
ok((await waitFor(() => conns.filter((c) => !c.closed).length >= 3)) === true, "三节点 SSE 流已建立");
{
  const names = hub.calls.execs.map((p) => p.name).sort();
  ok(["mesh:node-a", "mesh:node-b", "mesh:node-c"].every((n) => names.includes(n)), "验收① mesh:<node_id> RunnerProvider 注册");
  ok(["mesh-tag:gpu", "mesh-tag:ci", "mesh-tag:net"].every((n) => names.includes(n)), "验收① mesh-tag:<tag> RunnerProvider 注册");
  ok(!names.includes("mesh-tag:alice") && !names.includes("mesh:hub-1"), "只为通告能力档的从节点建 Runner");
  const ra = hub.calls.execs.find((p) => p.name === "mesh:node-a");
  ok(JSON.stringify(ra.capabilities) === '["ephemeral","deployed"]', "验收① capabilities=从节点通告能力档");
  const h1 = await ra.health();
  ok(h1.ok === true && h1.detail === "online; caps=ephemeral,deployed", "验收① health 反映心跳活跃+caps");
  const tagGpu = hub.calls.execs.find((p) => p.name === "mesh-tag:gpu");
  const h2 = await tagGpu.health();
  ok(h2.ok === true && h2.detail.includes("node-a") && h2.detail.includes("caps=ephemeral,deployed"), "验收① mesh-tag health=组内健康节点+caps");
}

// ── 验收② allow_remote_ephemeral:默认拒 run,开启后结果/日志正确 ─────────────────────────
const ra = hub.calls.execs.find((p) => p.name === "mesh:node-a");
const rb = hub.calls.execs.find((p) => p.name === "mesh:node-b");
{
  const runA = await ra.run({ code: "return 1;", timeoutMs: 500 });
  ok(runA.ok === false && /fail-closed/.test(runA.error) && /ephemeral/.test(runA.error), "验收② allow_remote_ephemeral=false → run() fail-closed 拒");
  ok(runnerA.calls.filter((c) => c.op === "run").length === 0, "验收② 拒绝后本机 Runner 零调用(不自建沙箱)");
  ok(nodeA.calls.logs.some((l) => l.includes("fn.run") && l.includes("fail-closed")), "验收② 拒绝审计日志");
  const runB = await rb.run({ code: "calc", args: { x: 2 }, timeoutMs: 5000 });
  ok(runB.ok === true && runB.output === JSON.stringify({ echo: { x: 2 } }), "验收② 开启后 run() 结果正确(委托本机 Runner)");
  ok(runB.logs.includes("local log"), "验收② 开启后 run() 日志正确");
  const envRun = framesJson(lastConnOf(TOKEN_B)).find((e) => e.kind === "fn.run");
  ok(envRun && envRun.hop_count === 1 && envRun.to === "node-b" && envRun.from === "hub-1", "验收② fn.run 信封 hop_count=1(严格递增起点)");
  ok(envRun.body.timeoutMs === 1000, "验收② 超时预算取 min(双方)(调用 5000 → 从节点上限 1000)");
  ok(runnerB.calls.find((c) => c.op === "run").timeoutMs === 1000, "验收② 从节点同口径预算(min 双方)");
}

// ── 验收③ allow_remote_deploy:默认拒 deploy/remove、invoke 调本地已部署函数;开启后全链 ─────
{
  const spec = { name: "hello", version: "1.0.0", entry: "index.ts", runtime: "node", timeoutMs: 5000, maxArtifactBytes: 4096, code: "return 'hi';", allowHosts: ["api.internal"] };
  let threw = false;
  try {
    await ra.deploy(spec);
  } catch (e) {
    threw = /fail-closed/.test(String(e.message));
  }
  ok(threw, "验收③ allow_remote_deploy=false → deploy() fail-closed 拒");
  ok(runnerA.calls.every((c) => c.op !== "deploy"), "验收③ 拒绝后零部署落地");
  runnerA.fns.set("local-fn", { name: "local-fn", version: "1.0.0", code: "" }); // 本地部署(node-sync Git 分发/人工落盘)
  const invA = await ra.invoke("local-fn", { v: 7 }, { timeoutMs: 2000 });
  ok(invA.ok === true && invA.output === JSON.stringify({ invoked: "local-fn", args: { v: 7 } }), "验收③ invoke() 调本地已部署函数成功(deploy 闸不拦)");
  const dep = await rb.deploy(spec);
  ok(dep.id === "id-hello" && dep.version === "1.0.0" && dep.endpoint === "local://fn/hello", "验收③ 开启后 deploy() 全通");
  ok(runnerB.calls.some((c) => c.op === "deploy" && c.name === "hello" && c.fn.code === "return 'hi';"), "验收③ FunctionSpec 全档落到本机 Runner");
  const invB = await rb.invoke("hello", { v: 1 }, { timeoutMs: 2000 });
  ok(invB.ok === true && invB.output === JSON.stringify({ invoked: "hello", args: { v: 1 } }), "验收③ 开启后 invoke() 全通");
  await rb.remove("hello");
  ok(runnerB.calls.some((c) => c.op === "remove" && c.name === "hello") && runnerB.fns.size === 0, "验收③ 开启后 remove() 全通");
  threw = false;
  try {
    await ra.remove("local-fn");
  } catch (e) {
    threw = /fail-closed/.test(String(e.message));
  }
  ok(threw, "验收③ allow_remote_deploy=false → remove() fail-closed 拒");
}

// ── 验收④ 明文密钥 / hop_count / 离线 / 超时 / UTF-8 超限 全部 fail-closed ────────────────
{
  // 明文密钥:Hub 出站拒发 + 从节点入站拒收(双端)
  const runBCount = runnerB.calls.filter((c) => c.op === "run").length;
  const r1 = await rb.run({ code: SECRET_CODE, timeoutMs: 1000 });
  ok(r1.ok === false && /plaintext secret detected/.test(r1.error) && /api-key|secret-name/.test(r1.error), "验收④ 含明文密钥代码 → Hub 拒发(fail-closed,只回规则名)");
  const r2 = await rb.run({ code: "return args", args: SECRET_ARGS, timeoutMs: 1000 });
  ok(r2.ok === false && /plaintext secret detected/.test(r2.error) && /aws-access-key/.test(r2.error), "验收④ 含明文密钥载荷 → Hub 拒发");
  ok(!JSON.stringify([r1, r2]).match(/sk-a|AKIA/), "验收④ 拒发回执零明文回显");
  ok(runnerB.calls.filter((c) => c.op === "run").length === runBCount, "验收④ 拒发后从节点零执行");
  pushFrame(TOKEN_B, { envelope_id: "fn-secret-1", kind: "fn.run", from: "hub-1", to: "node-b", hop_count: 1, ts: new Date().toISOString(), body: { code: SECRET_CODE, args: null, timeoutMs: 500 } });
  ok(!!(await waitFor(() => fnReceipt(nodeB.calls, "fn-secret-1"))), "验收④ 直投含密钥信封 → 从节点拒收回执");
  const rcSec = fnReceipt(nodeB.calls, "fn-secret-1");
  ok(rcSec.ok === false && /plaintext secret detected/.test(rcSec.error), "验收④ 入站明文密钥检测 fail-closed");
  ok(runnerB.calls.filter((c) => c.op === "run").length === runBCount, "验收④ 拒收后零执行");

  // hop_count:超限与未递增(0)双边界拒
  pushFrame(TOKEN_A, { envelope_id: "fn-hop-4", kind: "fn.run", from: "hub-1", to: "node-a", hop_count: 4, ts: new Date().toISOString(), body: { code: "return 1", args: null, timeoutMs: 500 } });
  ok(!!(await waitFor(() => fnReceipt(nodeA.calls, "fn-hop-4"))), "验收④ hop_count 超限(4>3)→ fail-closed 回执");
  ok(/hop_count=4/.test(fnReceipt(nodeA.calls, "fn-hop-4").error), "验收④ 超限回执带 hop_count 审计");
  ok(nodeA.calls.logs.some((l) => l.includes("fn-hop-4") && l.includes("fail-closed")), "验收④ 超限审计日志");
  pushFrame(TOKEN_B, { envelope_id: "fn-hop-0", kind: "fn.run", from: "hub-1", to: "node-b", hop_count: 0, ts: new Date().toISOString(), body: { code: "return 1", args: null, timeoutMs: 500 } });
  ok(!!(await waitFor(() => fnReceipt(nodeB.calls, "fn-hop-0"))) && /hop_count=0/.test(fnReceipt(nodeB.calls, "fn-hop-0").error), "验收④ hop_count 未递增(0)→ fail-closed 拒");

  // UTF-8 字节限额(双端,按 Buffer.byteLength 不按字符数)
  const rc = hub.calls.execs.find((p) => p.name === "mesh:node-c");
  const r3 = await rc.run({ code: BIG_CODE, timeoutMs: 500 });
  ok(r3.ok === false && /360B/.test(r3.error) && /256/.test(r3.error), "验收④ UTF-8 超限 → Hub 拒发(360B>256B,按字节)");
  pushFrame(TOKEN_C, { envelope_id: "fn-big-1", kind: "fn.run", from: "hub-1", to: "node-c", hop_count: 1, ts: new Date().toISOString(), body: { code: BIG_CODE, args: null, timeoutMs: 500 } });
  ok(!!(await waitFor(() => fnReceipt(nodeC.calls, "fn-big-1"))) && /360B/.test(fnReceipt(nodeC.calls, "fn-big-1").error), "验收④ 从节点入站同口径拒收(Buffer.byteLength)");

  // 超时预算:min(双方)=1000ms → 双端定时器判负
  const rT = await rc.run({ code: "hang", timeoutMs: 5000 });
  ok(rT.ok === false && /timeout/.test(rT.error), "验收④ runner 挂死 → 预算超时 fail-closed");
  ok(
    (await waitFor(() => nodeC.calls.effect.some((e) => e.kind === "fn_result" && /timeout/.test(String(e.payload.error ?? ""))), 8000)) === true,
    "验收④ 从节点预算定时器判负回执(runner timeout fail-closed)",
  );
  const hangEnv = framesJson(lastConnOf(TOKEN_C)).find((e) => e.kind === "fn.run" && e.body.code === "hang");
  ok(hangEnv && hangEnv.body.timeoutMs === 1000, "验收④ 超时信封预算=min(5000, 从节点 1000)");

  // 离线:先停从节点(不重连,确定性),health/run/tag 路由全部 fail-closed
  for (const fn of [...nodeC.calls.stops]) await fn();
  const connC = lastConnOf(TOKEN_C);
  ok((await waitFor(() => connC.closed, 5000)) === true, "验收④ 从节点停机 → SSE 流关闭");
  ok((await rc.health()).ok === false, "验收④ 节点离线 → health=not ok(心跳活跃反映)");
  const rOff = await rc.run({ code: "x", timeoutMs: 500 });
  ok(rOff.ok === false && /offline/.test(rOff.error), "验收④ 离线 run() fail-closed");
  const tagNet = hub.calls.execs.find((p) => p.name === "mesh-tag:net");
  const rTag = await tagNet.run({ code: "x", timeoutMs: 500 });
  ok(rTag.ok === false && /no healthy node/.test(rTag.error), "验收④ mesh-tag 无健康节点 fail-closed");
  ok((await tagNet.health()).ok === false, "验收④ mesh-tag health=not ok");
}

// ── 验收⑤ 从节点回传 output/logs/error 零明文(api.redact) ──────────────────────────────
{
  const rS = await rb.run({ code: "echo-secret", timeoutMs: 2000 });
  ok(rS.ok === true && rS.output === "out [REDACTED]", "验收⑤ 回传 output 脱敏");
  ok(rS.logs[0] === "log [REDACTED]", "验收⑤ 回传 logs 脱敏");
  ok(!JSON.stringify(rS).includes(SECRET_NOTE), "验收⑤ 回执零明文");
  const rE = await rb.run({ code: "throw-secret", timeoutMs: 2000 });
  ok(rE.ok === false && rE.error === "err [REDACTED]", "验收⑤ 回传 error 脱敏");
  ok(!JSON.stringify(rE).includes(SECRET_NOTE), "验收⑤ 失败回执零明文");
  ok(nodeB.calls.redacted.some((t) => t.includes(SECRET_NOTE)), "验收⑤ api.redact 命中回传文本");
}

// ── 验收⑥ usage_ledger / domain_events 记账形状(runner 调用形状,镜像内核 recordFnRun)────
{
  const st = JSON.parse(readFileSync(join(hub.stateDir, "mesh-status.json"), "utf8"));
  const row = st.runner_calls.find((r) => r.runner === "mesh:node-b" && r.name === "ephemeral" && r.ok === true);
  ok(!!row, "验收⑥ runner_calls 登记成功调用");
  ok(row.transport === "runner" && row.channel === "runner" && row.purpose === "function", "验收⑥ usage_ledger 形状 transport=runner/channel/purpose");
  ok(row.model_id === "fn:ephemeral" && row.model_class === "s", "验收⑥ model_id/model_class(recordFnRun 形状)");
  ok(row.status === "ok" && row.http_status === 200 && row.cost === 0, "验收⑥ status/http_status/cost");
  ok(row.node_id === "node-b" && row.source === "hub-1" && row.ms === row.latency_ms && typeof row.ms === "number", "验收⑥ node_id/source/latency_ms");
  ok(typeof row.envelope_id === "string" && row.envelope_id.length > 0 && typeof row.ts === "string", "验收⑥ envelope_id/ts");
  const ev = st.runner_events.find((e) => e.type === "fn.executed" && e.subject === "fn:ephemeral");
  ok(ev && ev.data.runner === "mesh:node-b" && ev.data.source === "hub-1" && typeof ev.data.ms === "number" && ev.data.error === null, "验收⑥ domain_events 形状 fn.executed");
  const evFail = st.runner_events.find((e) => e.type === "fn.failed" && e.subject === "fn:ephemeral");
  ok(evFail && typeof evFail.data.error === "string" && evFail.data.error.length > 0, "验收⑥ 失败调用 fn.failed 记账");
  const evDep = st.runner_events.find((e) => e.type === "fn.deployed" && e.subject === "fn:hello");
  ok(evDep && evDep.data.version === "1.0.0" && evDep.data.runner === "mesh:node-b" && evDep.data.source === "hub-1", "验收⑥ deploy 记账 fn.deployed");
  const evRem = st.runner_events.find((e) => e.type === "fn.removed" && e.subject === "fn:hello");
  ok(evRem && evRem.data.runner === "mesh:node-b", "验收⑥ remove 记账 fn.removed");
  const invRow = st.runner_calls.find((r) => r.name === "hello" && r.runner === "mesh:node-b" && r.ok === true);
  ok(invRow && invRow.model_id === "fn:hello" && invRow.transport === "runner", "验收⑥ invoke 记账 name=model_id");
  const failRow = st.runner_calls.find((r) => r.ok === false && r.status === "error" && r.http_status === 500);
  ok(failRow && typeof failRow.error === "string", "验收⑥ 失败调用 usage_ledger 形状(status=error/http_status=500)");
}

// ── 收尾:双实例停机(onStop 清句柄)→ 回环服务器可关 ────────────────────────────────────
for (const t of drains) clearInterval(t);
for (const w of [nodeA, nodeB]) for (const fn of [...w.calls.stops]) await fn(); // nodeC 已在验收④ 停机
for (const fn of [...hub.calls.stops]) await fn();
{
  const closed = Promise.withResolvers();
  server.close(closed.resolve);
  server.closeIdleConnections();
  const outcome = await Promise.race([closed.promise.then(() => "closed"), sleep(2000).then(() => "TIMEOUT")]);
  ok(outcome === "closed", "停机后回环服务器可关闭(无悬挂连接)");
}

// ── 双进程回环:node 子进程跑从节点,loopback 注册 → mesh:<node_id> 跨进程执行 ─────────────
{
  const TOKEN_PROC = "tok-mesh-proc-444";
  const hub2 = makeApi({ secrets: [SECRET_NOTE, TOKEN_PROC], env: { MESH_NODE_TOKEN: undefined } });
  hub2.api.node = { node_id: "hub-2", role: "primary" };
  setup(hub2.api, { mode: "hub", heartbeat_s: 30, max_hops: 3, nodes: { "proc-node": { token: TOKEN_PROC, allowed_tags: ["proc"] } } });
  const conns2 = [];
  const server2 = createServer(dispatchTo(hub2.calls, conns2));
  const listening2 = Promise.withResolvers();
  server2.listen(0, "127.0.0.1", listening2.resolve);
  await listening2.promise;
  const hubUrl2 = `http://127.0.0.1:${server2.address().port}${HUB_PATH}`;

  // 子进程 = 独立 Node 解释器跑从节点插件(真双机形态:进程零共享,只走 loopback HTTP+SSE)
  const childSrc = `
const { makeApi } = await import(${JSON.stringify(HARNESS)});
const { default: setup } = await import(${JSON.stringify(PLUGIN)});
const runner = {
  name: "l2-runner",
  capabilities: ["ephemeral", "deployed"],
  health: async () => ({ ok: true }),
  run: async (input) => ({ ok: true, output: JSON.stringify({ pid: process.pid, args: input.args, timeoutMs: input.timeoutMs }), logs: [${JSON.stringify(`proc log ${SECRET_NOTE}`)}] }),
  deploy: async (fn) => ({ id: "id-" + fn.name, version: fn.version }),
  invoke: async (name) => ({ ok: true, output: JSON.stringify({ invoked: name, pid: process.pid }), logs: [] }),
  remove: async () => {},
};
const w = makeApi({ secrets: [${JSON.stringify(SECRET_NOTE)}], env: { MESH_NODE_TOKEN: ${JSON.stringify(TOKEN_PROC)} } });
w.api.node = { node_id: "proc-node", role: "satellite" };
w.api.deps = { "l2-runner": runner };
setup(w.api, {
  mode: "node",
  hub_url: ${JSON.stringify(hubUrl2)},
  tags: ["proc"],
  runner_caps: ["ephemeral", "deployed"],
  allow_remote_ephemeral: true,
  allow_remote_deploy: true,
  heartbeat_s: 5,
  fetch: (u, i) => fetch(u, i),
});
// 效果队列常驻驱动(子进程侧引擎投递模拟):fn_result 回执经 effect 异步上行
let cursor = 0;
setInterval(async () => {
  while (cursor < w.calls.effect.length) {
    const eff = w.calls.effect[cursor++];
    for (const h of w.calls.onEffect.get(eff.kind) ?? []) {
      try { await h(eff.payload); } catch {}
    }
  }
}, 10);
console.log("READY");
setInterval(() => {}, 1 << 30);
`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", childSrc], { stdio: ["ignore", "ignore", "pipe"] });
  let childErr = "";
  child.stderr.on("data", (d) => {
    childErr += String(d);
  });
  try {
    ok(await waitFor(() => hub2.calls.execs.some((p) => p.name === "mesh:proc-node"), 8000) === true, `双进程:子进程注册 → mesh:proc-node(${childErr.slice(0, 200)})`);
    ok(hub2.calls.execs.some((p) => p.name === "mesh-tag:proc"), "双进程:mesh-tag:proc 注册");
    const rp = hub2.calls.execs.find((p) => p.name === "mesh:proc-node");
    ok((await waitFor(async () => ((await rp.health()).ok ? true : null), 8000)) === true, "双进程:health 反映心跳活跃");
    const r = await rp.run({ code: "x", args: { n: 7 }, timeoutMs: 3000 });
    const echoed = r.output ? JSON.parse(r.output) : {};
    ok(r.ok === true && echoed.pid === child.pid && echoed.pid !== process.pid, "双进程:run() 结果来自子进程真身(零进程内假两机)");
    ok(echoed.timeoutMs === 3000 && JSON.stringify(echoed.args) === JSON.stringify({ n: 7 }), "双进程:预算与参数随信封送达");
    ok(r.logs[0] === "proc log [REDACTED]" && !JSON.stringify(r).includes(SECRET_NOTE), "双进程:跨进程回传脱敏零明文");
    const st2 = JSON.parse(readFileSync(join(hub2.stateDir, "mesh-status.json"), "utf8"));
    ok(st2.runner_calls.some((x) => x.runner === "mesh:proc-node" && x.transport === "runner" && x.ok === true), "双进程:usage_ledger 形状记账");
    child.kill();
    ok((await waitFor(async () => ((await rp.health()).ok ? null : true), 8000)) === true, "双进程:子进程退出 → health=not ok");
  } finally {
    child.kill();
    for (const fn of [...hub2.calls.stops]) await fn();
    const closed2 = Promise.withResolvers();
    server2.close(closed2.resolve);
    server2.closeIdleConnections();
    await Promise.race([closed2.promise, sleep(2000)]);
  }
}

await flush();
finish();
