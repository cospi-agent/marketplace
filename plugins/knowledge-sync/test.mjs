// plugins/knowledge-sync/index.ts 测试:注入假 spawn 的 MCP stdio 协议(请求/响应、游标增量)、
// 脱敏后 upsert、敏感路径条目跳过、子进程环境白名单、cron/启动追平、错误不炸。零网络。
import { makeApi, ok, finish, flush } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");

const SECRET = "ksync-probe-token"; // 脱敏探针(测试造假凭据)

/** 假 spawn:按 MCP stdio 协议应答 initialize/tools/call,记录全部请求与子进程选项。 */
function makeFakeSpawn(payloads) {
  const calls = [];
  let n = 0; // 按调用次数消费脚本(跨子进程)
  const fake = (command, args, opts) => {
    const rec = { command, args, opts, sent: [], killed: false };
    calls.push(rec);
    let onData = null;
    const emit = (msg) => onData?.(Buffer.from(JSON.stringify(msg) + "\n"));
    return {
      stdin: {
        write: (s) => {
          rec.sent.push(s);
          const msg = JSON.parse(s);
          if (msg.id === 1) {
            emit({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } } });
          } else if (msg.id === 2) {
            const payload = payloads[n++];
            emit(payload?.error ? { jsonrpc: "2.0", id: 2, error: payload.error } : { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: JSON.stringify(payload ?? {}) }] } });
          }
          return true;
        },
      },
      stdout: { on: (ev, cb) => { if (ev === "data") onData = cb; } },
      on: () => {},
      kill: () => {
        rec.killed = true;
      },
    };
  };
  return { fake, calls };
}

// ---- setup fail-fast ----
{
  const { api } = makeApi();
  let err = "";
  try {
    setup(api, { sources: [] });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("sources required"), "空 sources → 明确抛错");
}
{
  const { api } = makeApi();
  let err = "";
  try {
    setup(api, { sources: [{ name: "x" }] });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("缺 name/command"), "source 缺 command → 明确抛错");
}

// ---- MCP stdio 协议 + 游标增量 + 脱敏 upsert + 敏感条目跳过 ----
process.env.COSPI_LEAK_PROBE = "leak-me"; // 环境白名单探针(测后删除)
const payload1 = {
  docs: [
    { id: "guide/intro.md", title: `入门 ${SECRET}`, body: `正文 ${SECRET}`, updated_at: "2026-12-01T00:00:00.000Z", public: true },
    { id: "team/plan.md", title: "计划", body: "内部计划", persons: ["p1"], readers: [{ provider: "github", external_id: "u9" }] },
    { id: ".env", title: "配置", body: "SECRET=abc", public: true },
    { id: "deploy/id_rsa", title: "私钥", body: "-----BEGIN", public: true },
    { id: "config/.env.example", title: "模板", body: "TOKEN=占位", public: true },
  ],
  deleted: ["old/one.md"],
  next_cursor: "c1",
};
const { fake, calls: spawns } = makeFakeSpawn([payload1, { docs: [{ id: "guide/intro.md", title: "入门", body: "正文 v2" }], next_cursor: "c2" }]);
const { api, calls } = makeApi({ secrets: [SECRET] });
setup(api, {
  interval_s: 600,
  spawn: fake,
  sources: [{ name: "handbook", command: "node", args: ["/opt/mcp/handbook-mcp.js"], env: { API_TOKEN: "tok-1" }, tool: "sync", timeout_ms: 5000 }],
});
await flush();

{
  const rec = spawns[0];
  ok(rec.command === "node" && rec.args[0] === "/opt/mcp/handbook-mcp.js", "spawn 命令/参数透传");
  const msgs = rec.sent.map((s) => JSON.parse(s));
  ok(msgs[0].method === "initialize" && msgs[0].params.protocolVersion === "2024-11-05" && msgs[0].params.clientInfo.name === "cospi", "① initialize 先行(protocolVersion/clientInfo)");
  ok(msgs[1].method === "notifications/initialized", "② initialized 通知");
  ok(msgs[2].method === "tools/call" && msgs[2].params.name === "sync" && msgs[2].params.arguments.cursor === null, "③ tools/call {tool, cursor:null}(首轮无游标)");
  ok(rec.killed, "拿到响应后收尾 kill 子进程");
}
{
  const env = spawns[0].opts.env;
  ok(env.API_TOKEN === "tok-1" && typeof env.PATH === "string", "子进程 env = 白名单 + 源自声明 env");
  ok(env.COSPI_LEAK_PROBE === undefined, "daemon 注入的 env_kv 不外流(白名单口径)");
  ok(spawns[0].opts.stdio[2] === "ignore", "stderr 不接管");
}
{
  const up = calls.knowledge.upserts;
  ok(up.length === 3, `5 条 doc:2 条敏感路径跳过,3 条入索引(${up.length})`);
  const intro = up.find((u) => u.path === "guide/intro.md");
  ok(!!intro && intro.repo === "handbook" && intro.source === "handbook" && intro.mtime === Date.parse("2026-12-01T00:00:00.000Z"), "upsert 元数据(repo/source/mtime)正确");
  ok(intro.title.includes("[REDACTED]") && intro.body.includes("[REDACTED]") && !JSON.stringify(intro).includes(SECRET), "脱敏后 upsert(title/body 原文零泄漏)");
  ok(intro.acl.public === true, "public 文档 → acl.public");
  const plan = up.find((u) => u.path === "team/plan.md");
  ok(!!plan && plan.acl.persons[0] === "p1" && plan.acl.external[0].external_id === "u9", "readers/persons → acl.external/persons(身份映射交中心)");
  ok(!up.some((u) => u.path === ".env" || u.path === "deploy/id_rsa"), "敏感路径条目(.env/id_rsa)整条跳过不入索引");
  ok(up.some((u) => u.path === "config/.env.example"), "模板类 .env.example 按名放行(内容仍脱敏)");
}
{
  ok(calls.knowledge.removes.some(([repo, id]) => repo === "handbook" && id === "old/one.md"), "deleted → knowledge.remove(幂等删除)");
  ok(calls.knowledge.cursors.get("handbook") === "c1", "next_cursor 持久化");
  ok(calls.logs.some((l) => l.includes("skipped=2")), "跳过计数进日志");
}

// ---- 游标增量:第二轮 tools/call 带 c1 ----
await calls.every[0].job();
await flush();
{
  const msgs = spawns[1].sent.map((s) => JSON.parse(s));
  ok(msgs[2].params.arguments.cursor === "c1", "第二轮 tools/call {cursor:c1}(游标增量,不重拉全量)");
  ok(calls.knowledge.cursors.get("handbook") === "c2", "游标推进到 c2");
}

// ---- cron 注册 + 启动即追平 ----
{
  ok(calls.every.length === 1 && calls.every[0].seconds === 600, "api.every 按 interval_s 注册(cron 权限面)");
  ok(spawns.length === 2, "启动即追平一轮(不等首个 cron)");
}

delete process.env.COSPI_LEAK_PROBE;

// ---- 工具报错:记日志不炸进程 ----
{
  const { fake: f2, calls: s2 } = makeFakeSpawn([{ error: { message: "upstream down" } }]);
  const { api: a2, calls: c2 } = makeApi();
  setup(a2, { spawn: f2, sources: [{ name: "broken", command: "node", args: ["x.js"] }] });
  await flush();
  ok(s2.length === 1 && c2.logs.some((l) => l.includes("sync broken failed") && l.includes("upstream down")), "MCP 报错 → 记日志,不抛出炸装载");
  ok(c2.knowledge.upserts.length === 0, "报错轮零 upsert");
}

// ---- 缺省 interval 900s ----
{
  const { fake: f3 } = makeFakeSpawn([{}]);
  const { api: a3, calls: c3 } = makeApi();
  setup(a3, { spawn: f3, sources: [{ name: "s", command: "node", args: ["x.js"] }] });
  await flush();
  ok(c3.every[0].seconds === 900, "interval_s 缺省 900");
}

finish();
