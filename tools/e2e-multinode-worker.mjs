// tools/e2e-multinode.mjs 的子进程 worker(issue #7 发布验收):每进程一台「机器」,真实装载
// plugins/node-sync.ts / plugins/agent-mesh.ts,或真实内核 PluginHost(only_on 门)。
// 用法:fork 时 argv[2] = JSON opts(含 kind);就绪后走 IPC 命令 {id, cmd, ...} → 应答 {id, ...}。
// kind=sync :opts {nodeId, role, stateDir, pluginPath, secrets, config} —— 一台 node-sync 节点。
// kind=mesh :opts {mode:"hub"|"node", nodeId, stateDir, pluginPath, ...} —— 一台 agent-mesh 节点;
//            hub 把 api.http 挂的 handler 派发到真实 node:http 回环端口;node 走真实 fetch+SSE。
// kind=host :opts {cospiRoot, stateDir, nodeId, role} —— 真实 PluginHost + only_on 探针。
// 契约:零外网(仅回环端口、本地 git、临时目录);凭据只经 IPC/环境传入,代码零硬编码。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const opts = JSON.parse(process.argv[2]);
const send = (m) => process.send?.(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 启动期任何异常都要回给父进程(否则父进程只能等超时)
const bail = (e) => {
  send({ type: "ready", error: String(e?.stack ?? e) });
  setTimeout(() => process.exit(1), 30);
};
process.on("uncaughtException", bail);
process.on("unhandledRejection", bail);

// ── 录制式 PluginApi(形状对齐内核 PluginApi;调用账随 IPC 回传供父进程断言) ──────────
function makeApi(stateDir, { secrets = [], env = {} } = {}) {
  const calls = {
    logs: [],
    submits: [],
    upserts: [],
    effects: [],
    triggers: [],
    onEffects: new Map(), // kind → handler[]
    events: [],
    every: [], // {seconds, job}
    stops: [],
    http: [],
    execs: [],
  };
  const effectOnce = new Map();
  const triggerKeys = new Map();
  let submitN = 0;
  let triggerN = 0;
  const redact = (text) => {
    let out = text;
    const hits = {};
    for (const s of secrets) {
      if (!s || !out.includes(s)) continue;
      out = out.split(s).join("[REDACTED]");
      hits.secret = (hits.secret ?? 0) + 1;
    }
    return { text: out, hits };
  };
  const api = {
    stateDir,
    submit(input) {
      const ticketId = `tkt-${++submitN}`;
      calls.submits.push({ ticketId, ...input });
      return { ticketId };
    },
    findTicket(origin) {
      const t = calls.submits.find((s) => s.origin === origin);
      return t ? { id: t.ticketId, stage: "queued" } : null;
    },
    getTicket(ticketId) {
      const t = calls.submits.find((s) => s.ticketId === ticketId);
      return t ? { id: t.ticketId, stage: "queued", origin: t.origin ?? null } : null;
    },
    closeTicket: () => false,
    // once 语义照内核契约:同一逻辑效果至多一行(重复入队返回 deduped)
    effect(input) {
      if (input.once && effectOnce.has(input.once)) return { effectId: effectOnce.get(input.once), deduped: true };
      calls.effects.push({ ...input });
      const effectId = calls.effects.length;
      if (input.once) effectOnce.set(input.once, effectId);
      return { effectId, deduped: false };
    },
    onEffect: (kind, handler) => calls.onEffects.set(kind, [...(calls.onEffects.get(kind) ?? []), handler]),
    onEvent: (fn) => calls.events.push(fn),
    trigger(input) {
      if (input.key !== undefined && triggerKeys.has(input.key)) return { triggerId: triggerKeys.get(input.key), deduped: true };
      calls.triggers.push({ ...input });
      const triggerId = `trg${++triggerN}`;
      if (input.key !== undefined) triggerKeys.set(input.key, triggerId);
      return { triggerId, deduped: false };
    },
    every: (seconds, job) => calls.every.push({ seconds, job }),
    channel: () => () => Promise.resolve(),
    exec: (provider) => calls.execs.push(provider),
    http: (def) => calls.http.push(def),
    piExtension: () => {},
    deps: {},
    env: { get: (key) => process.env[key] ?? env[key] ?? env[key.split(":").pop()] }, // 键名直取;缺键=undefined(测试 env 供给走 env= 参数)
    onStop: (fn) => calls.stops.push(fn),
    log: (msg) => calls.logs.push(msg),
    redact,
    knowledge: {
      upsert: (input) => {
        calls.upserts.push(input);
        return { ok: true, dropped: 0 };
      },
      remove: () => {},
      cursor: () => null,
      setCursor: () => {},
      resolvePerson: () => null,
    },
  };
  return { api, calls };
}

/** 效果队列消费(同内核 onEffect 投递):逐条调 handler,成败记录供断言。 */
function makeDrainer(calls) {
  const results = [];
  let cursor = 0;
  let running = Promise.resolve();
  const drain = () => {
    running = running.then(async () => {
      for (let i = cursor; i < calls.effects.length; i++) {
        const eff = calls.effects[i];
        for (const h of calls.onEffects.get(eff.kind) ?? []) {
          try {
            await h(eff.payload);
            results.push({ kind: eff.kind, once: eff.once, ok: true });
          } catch (e) {
            results.push({ kind: eff.kind, once: eff.once, ok: false, error: String(e?.message ?? e) });
          }
        }
      }
      cursor = calls.effects.length;
    });
    return running;
  };
  return { drain, results };
}

/** IPC 命令循环:handlers[cmd](rest) → 应答;stop 后退出。 */
function commandLoop(handlers) {
  return new Promise((resolve) => {
    process.on("message", async (msg) => {
      const { id, cmd, ...rest } = msg ?? {};
      if (!cmd) return;
      let out;
      try {
        out = (await handlers[cmd](rest)) ?? {};
      } catch (e) {
        out = { error: String(e?.stack ?? e) };
      }
      send({ id, ...out });
      if (cmd === "stop") {
        setTimeout(() => process.exit(0), 25);
        resolve();
      }
    });
    process.on("disconnect", () => process.exit(0));
  });
}

// ── kind=sync:一台 node-sync 节点(真实 git 子进程 + 真实 stateDir 工作树) ──────────
if (opts.kind === "sync") {
  const { api, calls } = makeApi(opts.stateDir, { secrets: opts.secrets ?? [] });
  const pool = []; // api.sync 事实池(内核 SyncStore 口径:按游标增量导出 + 幂等导入)
  const importedKeys = new Set();
  const importStats = { calls: 0, records: 0, imported: 0, duplicates: 0 };
  api.node = { id: opts.nodeId, role: opts.role };
  api.sync = {
    exportDelta(cursor) {
      const after = cursor?.tickets ?? 0;
      const records = pool.filter((r) => r.seq > after).map((r) => ({ ...r }));
      return {
        records,
        cursor: { tickets: records.length ? Math.max(...records.map((r) => r.seq)) : after, messages: 0, events: 0, ledger: 0 },
        node: opts.nodeId,
      };
    },
    importRecords(records) {
      importStats.calls += 1;
      let imported = 0;
      let duplicates = 0;
      for (const r of records) {
        importStats.records += 1;
        const key = `${r.origin_node}|${r.entity_type}|${r.entity_id}|${r.seq}`;
        if (importedKeys.has(key)) duplicates += 1;
        else {
          importedKeys.add(key);
          imported += 1;
        }
      }
      importStats.imported += imported;
      importStats.duplicates += duplicates;
      return { imported, duplicates };
    },
  };
  const { default: setup } = await import(pathToFileURL(opts.pluginPath).href);
  setup(api, opts.config);
  const snapshot = () => ({
    nodeId: opts.nodeId,
    logs: calls.logs,
    submits: calls.submits,
    upserts: calls.upserts,
    every: calls.every.map((j) => j.seconds),
    importStats: { ...importStats },
    importedKeys: [...importedKeys],
  });
  send({ type: "ready", nodeId: opts.nodeId, every: calls.every.map((j) => j.seconds) });
  await commandLoop({
    round: async () => {
      const job = calls.every[0]?.job;
      if (!job) throw new Error("no cron job registered");
      await job();
      return snapshot();
    },
    facts: ({ facts }) => {
      pool.push(...facts);
      return { pool: pool.length };
    },
    async stop() {
      for (const fn of calls.stops) await fn();
      return snapshot();
    },
  });
}

// ── kind=mesh:一台 agent-mesh 节点(hub=真实回环端口 / node=真实 fetch+SSE) ─────────
if (opts.kind === "mesh") {
  const { api, calls } = makeApi(opts.stateDir, { env: opts.token ? { MESH_NODE_TOKEN: opts.token } : {} });
  const { drain, results: drainResults } = makeDrainer(calls);
  // issue#52 节点身份:hub=常驻主节点 / node=便携从节点
  api.node = { id: opts.nodeId, role: opts.mode === "hub" ? "primary" : "satellite" };
  const config =
    opts.mode === "hub"
      ? { mode: "hub", nodes: opts.nodes, heartbeat_s: opts.heartbeatS, max_hops: opts.maxHops }
      : {
          mode: "node",
          hub_url: opts.hubUrl,
          token: opts.token,
          tags: opts.tags,
          allow_persons: opts.allowPersons,
          heartbeat_s: opts.heartbeatS,
          max_hops: opts.maxHops,
        };
  const { default: setup } = await import(pathToFileURL(opts.pluginPath).href);
  setup(api, config);
  setInterval(() => void drain(), 25).unref();

  const runEvents = async ({ type, subject, data }) => {
    for (const fn of calls.events) await fn({ ts: new Date().toISOString(), type, subject, data });
    await drain();
    return {};
  };
  const baseStatus = () => ({ hasEnvMark: !!process.env.COSPI_E2E_DAEMON_SECRET, drainResults });

  if (opts.mode === "hub") {
    const conns = []; // SSE 连接账(逐帧记录 = 跨进程下行载荷全量)
    const posts = []; // 入站 POST 原始 body(= 跨进程上行载荷全量)
    const tokenToNode = Object.fromEntries(Object.entries(opts.nodes).map(([id, c]) => [c.token, id]));
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname.split("/").filter(Boolean).slice(3).join("/"); // v1 / plugin / <name> / <path>
      const def = calls.http.find((h) => h.method === req.method && h.path === path);
      if (!def) {
        res.writeHead(404);
        res.end();
        return;
      }
      let bodyReq = req;
      if (req.method === "POST") {
        const chunks = [];
        bodyReq = {
          headers: req.headers,
          // tee:handler 消费流的同时留存原文(泄漏断言用)
          async *[Symbol.asyncIterator]() {
            for await (const c of req) {
              chunks.push(String(c));
              yield c;
            }
          },
        };
        posts.push({ path, chunks });
      }
      if (req.method === "GET" && path === "stream") {
        const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/, "");
        const conn = { nodeId: tokenToNode[token] ?? "?", url: req.url ?? "", frames: [], closed: false, res };
        conns.push(conn);
        const origWrite = res.write.bind(res);
        res.write = (chunk, ...rest) => {
          conn.frames.push(String(chunk));
          return origWrite(chunk, ...rest);
        };
        res.on("close", () => {
          conn.closed = true;
        });
      }
      void def.handler(bodyReq, res, url);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const readStatus = () => {
      try {
        return JSON.parse(readFileSync(join(opts.stateDir, "mesh-status.json"), "utf8"));
      } catch {
        return { nodes: {}, digests: [], reports: [], audit: [] };
      }
    };
    send({
      type: "ready",
      mode: "hub",
      nodeId: opts.nodeId,
      port,
      httpPaths: calls.http.map((h) => `${h.method} ${h.path}`),
    });
    await commandLoop({
      status: () => ({
        ...baseStatus(),
        status: readStatus(),
        effects: calls.effects,
        triggers: calls.triggers,
        submits: calls.submits,
        logs: calls.logs,
        execs: calls.execs.map((p) => p.name),
        conns: conns.map((c) => ({ nodeId: c.nodeId, url: c.url, closed: c.closed, frames: c.frames.join("") })),
        posts: posts.map((p) => ({ path: p.path, body: p.chunks.join("") })),
      }),
      // 掐断某节点 SSE 连接(模拟断线);events 随后入队 = 断线期间积压(单命令内完成,重连必走补投)
      drop: async ({ nodeId, events = [] }) => {
        for (const c of conns) if (c.nodeId === nodeId && !c.closed) c.res.end();
        await runEventsMany(events);
        return { dropped: true };
      },
      redispatch: async ({ payload }) => {
        for (const h of calls.onEffects.get("mesh_dispatch") ?? []) await h(payload);
        return {};
      },
      event: runEvents,
      async stop() {
        for (const fn of calls.stops) await fn();
        server.close();
        server.closeAllConnections?.();
        return { logs: calls.logs };
      },
    });
    async function runEventsMany(events) {
      for (const e of events) await runEvents(e);
    }
  } else {
    send({ type: "ready", mode: "node", nodeId: opts.nodeId, every: calls.every.map((j) => j.seconds) });
    await commandLoop({
      status: () => ({ ...baseStatus(), submits: calls.submits, logs: calls.logs, effects: calls.effects, execs: [] }),
      beat: async () => {
        const job = calls.every[0]?.job;
        if (job) await job();
        await drain();
        return {};
      },
      event: runEvents,
      async stop() {
        for (const fn of calls.stops) await fn();
        return { logs: calls.logs };
      },
    });
  }
}

// ── kind=host:真实内核 PluginHost(only_on 脑裂防护门)+ 双探针 ────────────────────
if (opts.kind === "host") {
  const logs = [];
  const origLog = console.log.bind(console);
  const origErr = console.error.bind(console);
  console.log = (...a) => {
    logs.push(a.map(String).join(" "));
    origLog(...a);
  };
  console.error = (...a) => {
    logs.push(a.map(String).join(" "));
    origErr(...a);
  };
  try {
    const probe = (anchor) =>
      `import { writeFileSync } from "node:fs";\n` +
      `export default function setup(api, config) {\n` +
      `  writeFileSync(api.stateDir + "/${anchor}", "setup-ran");\n` +
      `  api.every(3600, async () => {});\n` +
      `}\n`;
    writeFileSync(join(opts.stateDir, "probe-control.ts"), probe("probe-control-setup-ran.txt"));
    writeFileSync(join(opts.stateDir, "probe-only.ts"), probe("probe-only-setup-ran.txt"));
    writeFileSync(
      join(opts.stateDir, "plugins.json"),
      JSON.stringify(
        [
          { module: join(opts.stateDir, "probe-control.ts"), name: "probe-control", enabled: true, permissions: ["cron"], config: {} },
          { module: join(opts.stateDir, "probe-only.ts"), name: "probe-only", enabled: true, only_on: "primary", permissions: ["cron"], config: {} },
        ],
        null,
        2,
      ),
    );
    const { Engine } = await import(pathToFileURL(join(opts.cospiRoot, "packages/core/src/engine.ts")).href);
    const { PluginHost, PluginHttpRegistry } = await import(pathToFileURL(join(opts.cospiRoot, "packages/plugin/src/index.ts")).href);
    const engine = new Engine(opts.stateDir);
    const host = PluginHost.fromConfig({
      stateDir: opts.stateDir,
      engine,
      http: new PluginHttpRegistry(),
      node: { id: opts.nodeId, role: opts.role },
    });
    await host?.start();
    await sleep(150); // cron 首拍/异步装载等它落定
    const cronNames = engine.db.$client
      .prepare("SELECT name FROM plugin_cron")
      .all()
      .map((r) => String(r.name));
    const out = {
      logs,
      controlRan: existsSync(join(opts.stateDir, "probe-control-setup-ran.txt")),
      onlyRan: existsSync(join(opts.stateDir, "probe-only-setup-ran.txt")),
      cronNames,
    };
    await host?.stop();
    engine.db.$client.close();
    send({ type: "ready", mode: "host", ...out });
  } catch (e) {
    send({ type: "ready", mode: "host", error: String(e?.stack ?? e), logs });
    setTimeout(() => process.exit(1), 30);
    await new Promise(() => {});
  }
  setTimeout(() => process.exit(0), 30);
}
