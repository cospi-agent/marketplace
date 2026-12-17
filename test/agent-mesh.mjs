// agent-mesh 测试:同进程 Hub+Node 双实例,127.0.0.1 随机端口真实 HTTP+SSE 回环(`node test/agent-mesh.mjs`)。
// 覆盖 issue 验收六条:①未授权一律 401 ②断线重连补拉且不重复执行 ③tags 路由+脱敏报告/成本回传
// ④hop_count 超限拒绝(防死循环) ⑤mesh_escalate→api.trigger 恰好一次(同 envelope 重放 deduped)
// ⑥onStop 干净释放(SSE 关闭、心跳停摆、服务器可关、无悬挂);
// 另测:person 不在 allow_persons 拒绝、mesh_wiki_query 查询工单+报告信封下行、mesh_exec provider
// 往返(下发+回执)与离线/超时、无匹配节点抛回效果队列、心跳 digest。
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, ok, finish, flush, emitEvent } from "./harness.mjs";

const { default: setup } = await import("../plugins/agent-mesh.ts");

const SECRET_NOTE = "s3cr3t-report-note";
const TOKEN_A = "tok-node-a-111";
const TOKEN_B = "tok-node-b-222";
const HUB_PATH = "/v1/plugin/agent-mesh-hub";

function sleep(ms) {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
}

async function waitFor(pred, ms = 3000) {
  const t0 = Date.now();
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await sleep(20);
  }
}

// 效果队列消费(模拟引擎投递:逐条调 onEffect 处理器,收集成败供「抛回退避重试」断言)
const drainCursor = new WeakMap();
async function drain(calls) {
  const from = drainCursor.get(calls) ?? 0;
  const results = [];
  for (let i = from; i < calls.effect.length; i++) {
    const eff = calls.effect[i];
    for (const h of calls.onEffect.get(eff.kind) ?? []) {
      try {
        await h(eff.payload);
        results.push({ ok: true, kind: eff.kind });
      } catch (e) {
        results.push({ ok: false, kind: eff.kind, error: e });
      }
    }
  }
  drainCursor.set(calls, calls.effect.length);
  return results;
}

// 真实回环出站 + 记录(报告脱敏断言看 body 原文)。connection: close = 不入 undici 连接池:
// 停机后 server.close() 只度量插件自己持有的 SSE 连接,客户端池化残留不算悬挂。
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

// ── fail-fast:api.node 契约断言 + 配置校验(cospi#52 fail-closed) ──────────
{
  let threw = false;
  try {
    setup(makeApi({ env: { MESH_NODE_TOKEN: undefined } }).api, { mode: "hub", nodes: {} });
  } catch {
    threw = true;
  }
  ok(threw, "缺 api.node 装载即抛(多机原语 fail-closed)");
  const bare = makeApi({ env: { MESH_NODE_TOKEN: undefined } });
  bare.api.node = { node_id: "n1", role: "satellite" };
  threw = false;
  try {
    setup(bare.api, { mode: "x" });
  } catch {
    threw = true;
  }
  ok(threw, "mode 非法装载即抛");
  threw = false;
  try {
    setup(bare.api, { mode: "hub", nodes: {} });
  } catch {
    threw = true;
  }
  ok(threw, "hub 缺 nodes 装载即抛");
  threw = false;
  try {
    setup(bare.api, { mode: "node" });
  } catch {
    threw = true;
  }
  ok(threw, "node 缺 hub_url 装载即抛");
  threw = false;
  try {
    setup(bare.api, { mode: "node", hub_url: "http://127.0.0.1:1/x", fetch: async () => { throw new Error("no net"); } });
  } catch {
    threw = true;
  }
  ok(threw, "node 缺 MESH_NODE_TOKEN 装载即抛(fail-closed)");
  const bare2 = makeApi({ env: { MESH_NODE_TOKEN: "env-supplied-secret" } });
  bare2.api.node = { node_id: "n2", role: "satellite" };
  threw = false;
  try {
    setup(bare2.api, { mode: "node", hub_url: "http://127.0.0.1:1/x", fetch: async () => { throw new Error("no net"); } });
  } catch {
    threw = true;
  }
  ok(!threw, "MESH_NODE_TOKEN 经 env 供给后装载成功");
  for (const fn of bare2.calls.stops) await fn();
}

// ── 世界:Hub + 回环服务器 + Node A(gpu) / Node B(ci) ─────────────────────
const hub = makeApi({ secrets: [SECRET_NOTE, TOKEN_A, TOKEN_B], env: { MESH_NODE_TOKEN: undefined } });
hub.api.node = { node_id: "hub-1", role: "primary" };
setup(hub.api, {
  mode: "hub",
  heartbeat_s: 30,
  nodes: {
    "node-a": { token: TOKEN_A, allowed_tags: ["gpu", "ci"] },
    "node-b": { token: TOKEN_B, allowed_tags: ["ci"] },
  },
});

const conns = [];
const server = createServer(dispatchTo(hub.calls, conns));
const listening = Promise.withResolvers();
server.listen(0, "127.0.0.1", listening.resolve);
await listening.promise;
const hubUrl = `http://127.0.0.1:${server.address().port}${HUB_PATH}`;

function startNode(nodeId, token, tags) {
  const w = makeApi({ secrets: [SECRET_NOTE, TOKEN_A, TOKEN_B], env: { MESH_NODE_TOKEN: token } });
  w.api.node = { node_id: nodeId, role: "satellite" };
  const uplink = recordingFetch();
  setup(w.api, { mode: "node", hub_url: hubUrl, tags, allow_persons: ["alice"], heartbeat_s: 30, fetch: uplink.fetch });
  return { ...w, uplink };
}
const nodeA = startNode("node-a", TOKEN_A, ["gpu"]);
const nodeB = startNode("node-b", TOKEN_B, ["ci"]);

const lastConnOf = (token) => [...conns].reverse().find((c) => c.token === token);
const post = (path, token, body) =>
  fetch(hubUrl + path, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" },
    body: JSON.stringify(body),
  });

// ── 验收① 未授权一律 401 ────────────────────────────────────────────────
{
  ok((await post("/register", "bad-token", { node_id: "node-a" })).status === 401, "未授权 token 注册 → 401");
  ok((await fetch(hubUrl + "/stream", { headers: { connection: "close" } })).status === 401, "无 token 连 stream → 401");
  ok((await post("/reply", "bad-token", { node_id: "node-a", kind: "mesh_digest" })).status === 401, "未授权 token reply → 401");
  ok((await post("/register", TOKEN_A, { node_id: "node-b" })).status === 401, "token 与身份不符注册 → 401");
  ok((await post("/reply", TOKEN_B, { node_id: "node-a", kind: "mesh_digest" })).status === 401, "reply 身份冒充 → 401");
}

// ── 注册与心跳 ──────────────────────────────────────────────────────────
{
  ok(await waitFor(() => nodeA.uplink.calls.some((c) => c.url.endsWith("/register")) && nodeB.uplink.calls.some((c) => c.url.endsWith("/register"))) === true, "Node 启动即主动注册");
  const reg = JSON.parse(nodeA.uplink.calls.find((c) => c.url.endsWith("/register")).body);
  ok(reg.node_id === "node-a" && reg.role === "satellite" && reg.version === "1.0.0", "注册体 node_id/role/version");
  ok(Array.isArray(reg.tags) && reg.tags[0] === "gpu" && typeof reg.slots_free === "number", "注册体 tags/slots_free");
  ok(nodeA.calls.every.length === 1 && nodeA.calls.every[0].seconds === 30, "cron 心跳定时器(heartbeat_s)");
  ok(hub.calls.execs.map((p) => p.name).sort().join() === "mesh-node-a,mesh-node-b", "Hub 按节点注册 exec provider(mesh-<node_id>)");
  ok((await hub.calls.execs.find((p) => p.name === "mesh-node-a").health()).ok === true, "在线节点 provider health=ok");
  ok((await post("/register", TOKEN_A, { node_id: "node-a", tags: ["gpu", "evil"] })).status === 403, "登记越权 tags → 403");
  ok(await waitFor(() => conns.filter((c) => !c.closed).length >= 2) === true, "两节点 SSE 流已建立");
  const st = JSON.parse(readFileSync(join(hub.stateDir, "mesh-status.json"), "utf8"));
  ok(st.nodes["node-a"]?.online === true && st.nodes["node-b"]?.online === true, "登记进状态文件(online)");
}

// ── 验收② 断线补拉 + 不重复执行 + effect once 键 ─────────────────────────
{
  const connA0 = lastConnOf(TOKEN_A);
  connA0.res.destroy();
  await waitFor(() => connA0.closed);
  // 离线期间 Hub 委派长工单(data.mesh → mesh_dispatch 效果持久化入队)
  await emitEvent(hub.calls, "stage.changed", "ticket:deleg-1", {
    stage: "queued",
    mesh: { target_tags: ["gpu"], person: "alice", prompt: "计算X", constraints: { deadline: "1h" }, hop_count: 1 },
  });
  const eff1 = hub.calls.effect.find((e) => e.kind === "mesh_dispatch");
  ok(eff1 && eff1.once === "mesh_dispatch:mesh-deleg-1", "委派效果 once 键 mesh_dispatch:<envelope_id>");
  ok(
    eff1.payload.envelope_id === "mesh-deleg-1" && eff1.payload.target_tags.join() === "gpu" && eff1.payload.ticket_id === "deleg-1" &&
      eff1.payload.person === "alice" && eff1.payload.prompt === "计算X" && eff1.payload.hop_count === 1,
    "效果载荷 envelope_id/target_tags/ticket_id/person/prompt/hop_count",
  );
  ok(JSON.stringify(eff1.payload.constraints) === JSON.stringify({ deadline: "1h" }), "constraints 透传");
  await drain(hub.calls);
  await sleep(120);
  ok(nodeA.calls.submit.length === 0, "离线期间信封积压不执行(待补拉)");
  ok(await waitFor(() => nodeA.calls.submit.some((s) => s.origin === "mesh-deleg-1"), 5000) === true, "重连后补拉离线积压信封");
  const connA1 = lastConnOf(TOKEN_A);
  ok(framesJson(connA1).some((e) => e.envelope_id === "mesh-deleg-1"), "补拉帧经 SSE 重放(last_ack_id 剪枝)");
  const s1 = nodeA.calls.submit[0];
  ok(s1.origin === "mesh-deleg-1" && s1.text === "计算X" && s1.user === "alice", "本地工单 text=prompt/person 归属/origin=envelope_id");
  ok(s1.channel === `mesh:${new URL(hubUrl).host}`, "channel=mesh:<hub>");
  ok(s1.hop_count === 1 && s1.origin_node === "hub-1", "hop_count/origin_node 透传 submit");
  // 同信封重复投递:seen 表幂等,不重复建票
  const env1 = framesJson(connA1).find((e) => e.envelope_id === "mesh-deleg-1");
  connA1.res.write(`data: ${JSON.stringify(env1)}\n\n`);
  await sleep(80);
  ok(nodeA.calls.submit.filter((s) => s.origin === "mesh-deleg-1").length === 1, "重复投递不重复建票(api.submit 只一次)");
}

// ── 验收③ tags 路由 + 脱敏报告/成本回传 ─────────────────────────────────
{
  const bEnvs = framesJson(lastConnOf(TOKEN_B)).map((e) => e.envelope_id);
  ok(!bEnvs.includes("mesh-deleg-1") && nodeB.calls.submit.length === 0, "tags 不匹配的节点不收");
  const tkt1 = `tkt${nodeA.calls.submit.length}`;
  await emitEvent(nodeA.calls, "stage.changed", `ticket:${tkt1}`, {
    stage: "ended",
    note: `完成 ${SECRET_NOTE}`,
    durationMs: 1234,
    branch: "feat/mesh-demo",
    cost: { tokens: 42, usd: 0.01 },
  });
  await drain(nodeA.calls);
  const rep = nodeA.uplink.calls
    .filter((c) => c.url.endsWith("/reply"))
    .map((c) => JSON.parse(c.body))
    .find((b) => b.kind === "mesh_report");
  ok(rep && rep.envelope_id === "mesh-deleg-1" && rep.ticket_id === tkt1 && rep.status === "done", "完工异步回传 mesh_report(envelope/ticket/status)");
  ok(rep.summary === "完成 [REDACTED]", "报告经 api.redact 脱敏");
  ok(!JSON.stringify(rep).includes(SECRET_NOTE), "回执零 secret 明文");
  ok(JSON.stringify(rep.cost) === JSON.stringify({ tokens: 42, usd: 0.01 }), "成本小票回传");
  ok(rep.branch === "feat/mesh-demo", "产物分支引用回传");
  ok(nodeA.calls.redacted.some((t) => t.includes(SECRET_NOTE)), "api.redact 命中原报告");
  const st = JSON.parse(readFileSync(join(hub.stateDir, "mesh-status.json"), "utf8"));
  ok(st.reports.some((r) => r.envelope_id === "mesh-deleg-1" && r.summary === "完成 [REDACTED]"), "Hub 状态文件登记报告");
}

// ── 验收④ hop_count 超限拒绝(防死循环) ─────────────────────────────────
{
  const submitBefore = nodeA.calls.submit.length;
  const envHop = {
    envelope_id: "env-hop-4",
    kind: "mesh_dispatch",
    from: "hub-1",
    to: "node-a",
    hop_count: 4,
    ts: new Date().toISOString(),
    body: { target_tags: ["gpu"], ticket_id: "t-hop", person: "alice", prompt: "危险计算", constraints: null },
  };
  lastConnOf(TOKEN_A).res.write(`data: ${JSON.stringify(envHop)}\n\n`);
  await sleep(80);
  ok(nodeA.calls.submit.length === submitBefore, "hop_count 超限(max_hops=3,塞 4)不 submit");
  ok(nodeA.calls.logs.some((l) => l.includes("env-hop-4") && l.includes("max_hops")), "超限拒绝审计日志");
  await emitEvent(hub.calls, "stage.changed", "ticket:deleg-hop", {
    stage: "queued",
    mesh: { target_tags: ["gpu"], person: "alice", prompt: "x", hop_count: 4 },
  });
  ok(!hub.calls.effect.some((e) => e.kind === "mesh_dispatch" && e.payload.ticket_id === "deleg-hop"), "Hub 侧拒绝创建超限委派");
  ok(hub.calls.logs.some((l) => l.includes("deleg-hop") && l.includes("max_hops")), "Hub 侧超限审计");
}

// ── 验收⑤ mesh_escalate → trigger 恰好一次(同 envelope 重放 deduped) + person 边界 ──
{
  await emitEvent(hub.calls, "stage.changed", "ticket:deleg-2", {
    stage: "queued",
    mesh: { target_tags: ["gpu"], person: "mallory", prompt: "越权任务" },
  });
  await drain(hub.calls);
  ok(await waitFor(() => nodeA.calls.effect.some((e) => e.kind === "mesh_escalate" && e.payload.envelope_id === "mesh-deleg-2")) === true, "person 不在 allow_persons → 拒绝执行并回执");
  ok(nodeA.calls.submit.every((s) => s.origin !== "mesh-deleg-2"), "越权信封零建票");
  const esc = nodeA.calls.effect.find((e) => e.kind === "mesh_escalate" && e.payload.envelope_id === "mesh-deleg-2");
  ok(esc && esc.payload.denied === true && esc.once === "mesh_escalate:mesh-deleg-2", "拒绝回执 mesh_escalate(denied + once 键)");
  await drain(nodeA.calls);
  ok(await waitFor(() => hub.calls.trigger.some((t) => t.key === "mesh_escalate:mesh-deleg-2")) === true, "Node 发起 mesh_escalate → Hub api.trigger");
  ok(hub.calls.trigger.filter((t) => t.key === "mesh_escalate:mesh-deleg-2").length === 1, "api.trigger 恰好一次");
  const trg = hub.calls.trigger.find((t) => t.key === "mesh_escalate:mesh-deleg-2");
  ok(trg.kind === "mesh.escalate" && trg.text.includes("mallory"), "trigger kind=mesh.escalate 带求助文本");
  // 同 envelope 重放:Node 幂等吞掉,不上行第二份
  const env2 = framesJson(lastConnOf(TOKEN_A)).find((e) => e.envelope_id === "mesh-deleg-2");
  lastConnOf(TOKEN_A).res.write(`data: ${JSON.stringify(env2)}\n\n`);
  await sleep(80);
  ok(nodeA.calls.effect.filter((e) => e.kind === "mesh_escalate" && e.payload.envelope_id === "mesh-deleg-2").length === 1, "同 envelope 重放不重复求助");
  // 同一回执重放打 /reply:Hub 侧重放表去重,trigger 仍恰好一次
  const rr = await post("/reply", TOKEN_A, { node_id: "node-a", kind: "mesh_escalate", envelope_id: "mesh-deleg-2", text: "重放", denied: true });
  ok(rr.status === 200 && hub.calls.trigger.filter((t) => t.key === "mesh_escalate:mesh-deleg-2").length === 1, "回执重放 deduped,trigger 仍恰好一次");
  ok(await waitFor(() => framesJson(lastConnOf(TOKEN_A)).some((e) => e.envelope_id === "result-mesh-deleg-2")) === true, "结果作为新信封回投唤醒原节点");
}

// ── 求助链路:工单完工携带 data.escalate → 脱敏求助文本 trigger ─────────────
{
  await emitEvent(hub.calls, "stage.changed", "ticket:deleg-3", { stage: "queued", mesh: { target_tags: ["gpu"], person: "alice", prompt: "任务3" } });
  await drain(hub.calls);
  await waitFor(() => nodeA.calls.submit.some((s) => s.origin === "mesh-deleg-3"));
  const tkt3 = `tkt${nodeA.calls.submit.length}`;
  await emitEvent(nodeA.calls, "stage.changed", `ticket:${tkt3}`, { stage: "ended", note: "done", escalate: { text: `需要澄清 ${SECRET_NOTE}` } });
  await drain(nodeA.calls);
  ok(await waitFor(() => hub.calls.trigger.some((t) => t.key === "mesh_escalate:mesh-deleg-3")) === true, "工单求助 mesh_escalate → trigger");
  const trg3 = hub.calls.trigger.find((t) => t.key === "mesh_escalate:mesh-deleg-3");
  ok(trg3 && trg3.text.includes("[REDACTED]") && !trg3.text.includes(SECRET_NOTE), "求助文本脱敏后 trigger");
}

// ── mesh_wiki_query:原始 person 查询工单 + 报告经回执信封下行 ──────────────
{
  await emitEvent(hub.calls, "stage.changed", "ticket:deleg-4", { stage: "queued", mesh: { target_tags: ["gpu"], person: "alice", prompt: "任务4" } });
  await drain(hub.calls);
  await waitFor(() => nodeA.calls.submit.some((s) => s.origin === "mesh-deleg-4"));
  const tkt4 = `tkt${nodeA.calls.submit.length}`;
  await emitEvent(nodeA.calls, "stage.changed", `ticket:${tkt4}`, {
    stage: "queued",
    wiki_query: { query: `仓库结构 ${SECRET_NOTE}`, person: "alice" },
  });
  await drain(nodeA.calls);
  const q = await waitFor(() => hub.calls.submit.find((s) => s.origin === "mesh_query:wiki-mesh-deleg-4"));
  ok(q && q.user === "alice" && q.public === false, "mesh_wiki_query → Hub 派查询工单(归属原始 person,ACL 收窄)");
  ok(q.text === "仓库结构 [REDACTED]", "查询文本脱敏");
  const hubTkt = `tkt${hub.calls.submit.length}`;
  await emitEvent(hub.calls, "stage.changed", `ticket:${hubTkt}`, { stage: "ended", note: "查询报告:模块A/B" });
  ok((await waitFor(() => framesJson(lastConnOf(TOKEN_A)).some((e) => e.kind === "mesh_result" && e.body?.report === "查询报告:模块A/B"))) === true, "报告经回执信封下行");
}

// ── mesh_exec provider 往返 + 离线/超时 ─────────────────────────────────
{
  const providerA = hub.calls.execs.find((p) => p.name === "mesh-node-a");
  const pRun = providerA.run({ code: "console.log('calc'); return args.x + 1;", args: { x: 1 }, timeoutMs: 2000 });
  ok((await waitFor(() => nodeA.calls.effect.some((e) => e.kind === "mesh_exec_result"))) === true, "mesh_exec 信封经 SSE 下发到 Node 执行");
  await drain(nodeA.calls);
  const rRun = await pRun;
  ok(rRun.ok === true && rRun.output === "2" && rRun.logs.includes("calc"), "exec run 往返(回执 ok/output/logs)");
  const connB = lastConnOf(TOKEN_B);
  connB.res.destroy();
  await waitFor(() => connB.closed);
  const providerB = hub.calls.execs.find((p) => p.name === "mesh-node-b");
  ok((await providerB.health()).ok === false, "离线节点 provider health=not ok");
  const rOff = await providerB.run({ code: "return 1", timeoutMs: 500 });
  ok(rOff.ok === false && /offline/.test(rOff.error), "离线 run 返回 {ok:false,error}");
  const rT = await providerA.run({ code: "while(true){}", timeoutMs: 60 });
  ok(rT.ok === false && /timeout/.test(rT.error), "超时 run 返回 {ok:false,error:exec timeout}");
  await drain(nodeA.calls); // 迟到的 vm 超时回执,安全吞掉
}

// ── 无匹配节点:投递失败抛回效果队列退避重试 ──────────────────────────────
{
  await emitEvent(hub.calls, "stage.changed", "ticket:deleg-9", { stage: "queued", mesh: { target_tags: ["zzz"], person: "alice", prompt: "无处可派" } });
  const rs = await drain(hub.calls);
  ok(rs.some((r) => !r.ok && /无匹配/.test(String(r.error))), "无匹配节点 → onEffect 抛回效果队列(引擎退避重试)");
}

// ── 心跳 digest:cron 定时 → register + mesh_digest → Hub log/状态文件 ─────
{
  const regBefore = nodeA.uplink.calls.filter((c) => c.url.endsWith("/register")).length;
  await nodeA.calls.every[0].job();
  ok(nodeA.uplink.calls.filter((c) => c.url.endsWith("/register")).length === regBefore + 1, "cron 心跳 → register");
  const dg = nodeA.calls.effect.find((e) => e.kind === "mesh_digest");
  ok(dg && dg.once === "mesh_digest:node-a:1", "mesh_digest once 键(beat 计数)");
  await drain(nodeA.calls);
  ok(hub.calls.logs.some((l) => l.includes("node-a") && l.includes("摘要")), "mesh_digest → Hub api.log");
  const st = JSON.parse(readFileSync(join(hub.stateDir, "mesh-status.json"), "utf8"));
  ok(st.digests.some((d) => d.node_id === "node-a" && d.beat === 1), "digest 登记状态文件");
}

// ── 验收⑥ onStop 干净释放 ──────────────────────────────────────────────
{
  const pend = hub.calls.execs.find((p) => p.name === "mesh-node-a").run({ code: "return 2", timeoutMs: 5000 });
  for (const fn of [...nodeA.calls.stops, ...nodeB.calls.stops, ...hub.calls.stops]) await fn();
  ok((await waitFor(() => conns.every((c) => c.closed))) === true, "两侧 stop 后 SSE 连接全部关闭");
  const uplinkBefore = nodeA.uplink.calls.length;
  await nodeA.calls.every[0].job();
  ok(nodeA.uplink.calls.length === uplinkBefore, "stop 后心跳定时器不再触发");
  const connCount = conns.length;
  await sleep(700);
  ok(conns.length === connCount, "stop 后无重连(无新 stream 连接)");
  const rPend = await pend;
  ok(rPend.ok === false && rPend.error === "stopped", "stop 清理 exec 等待定时器(回执 stopped)");
  const closed = Promise.withResolvers();
  server.close(closed.resolve);
  server.closeIdleConnections();
  const outcome = await Promise.race([closed.promise.then(() => "closed"), sleep(2000).then(() => "TIMEOUT")]);
  ok(outcome === "closed", "回环服务器可关闭(无悬挂连接)");
}

await flush();
finish();
