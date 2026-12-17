// opencompute-runner 测试:零网络,fetch 全注入 mockFetch(`node plugins/opencompute-runner/test.mjs`)。
// 覆盖:①装载注册(Runner 全档/capabilities/provides/onStop) ②配置硬闸(OPENCOMPUTE_TOKEN 经
// api.env.require 读取与 fail-closed、endpoint/mode/timeout_s/default_allow_hosts 形制) ③health 成功/失败 ④run sync 成功/失败/错误格式映射
// (400/401/畸形/网络) ⑤run async 提交+轮询终态(D1 行列映射)/终态失败/预算超时/401
// ⑥deploy→invoke→remove 全生命周期(线协议面:POST /functions、POST /functions/:name/invoke、
// DELETE /functions/:name) ⑦安全硬闸(明文密钥 FunctionSpec/代码拒 deploy、allowHosts 非法与路径穿越拒、
// timeoutMs/maxArtifactBytes 越界拒、函数名/entry 路径穿越拒) ⑧超时(AbortSignal 真中断)与预算越界零出站
// ⑨凭据零泄漏(沙箱输入=调用方原文、出站 url/body/头与 api.log 无 token 明文,token 仅 Authorization 头)
// ⑩onStop 清句柄(在途轮询干净收尾)。
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup, provides } = await import("./index.ts");

const ENDPOINT = "https://opencompute.example.test"; // 保留测试域,零真实地址
const TOKEN = "oc-test-tok-s3cr3t-9876"; // 假凭据(仅测试内存)
const INJECT = "leak-hush-s3cr3t"; // 注入密钥:出站 body/日志/拒绝消息必须零明文

function router(...rules) {
  return (call) => {
    for (const [m, re, reply] of rules) {
      if ((m === "*" || m === call.method) && re.test(call.url)) return typeof reply === "function" ? reply(call) : reply;
    }
    return res(404, { error: `no route: ${call.method} ${call.url}` });
  };
}

const HEALTH_OK = ["GET", /\/health$/, () => res(200, { ok: true, runtime: "oc-test" })];

async function boot(handler, cfg = {}, env = { OPENCOMPUTE_TOKEN: TOKEN }) {
  const { api, calls } = makeApi({ env });
  const fn = typeof handler === "function" ? handler : router(...(Array.isArray(handler[0]) ? handler : [handler]));
  const { fetch: fakeFetch, calls: fetches } = mockFetch(fn);
  await setup(api, { endpoint: ENDPOINT, fetch: fakeFetch, ...cfg });
  return { api, calls, fetches, provider: calls.execs[0] };
}

async function rejectSetup(msg, cfg) {
  let threw = false;
  try {
    await boot(HEALTH_OK, cfg);
  } catch {
    threw = true;
  }
  ok(threw, msg);
}

// —— ① 装载/注册 ——
const A = await boot(HEALTH_OK);
ok(A.provider?.name === "opencompute", "①注册 name=opencompute");
ok(JSON.stringify(A.provider?.capabilities) === JSON.stringify(["ephemeral", "deployed"]), "①capabilities 字面全档 ephemeral+deployed");
ok(["health", "run", "deploy", "invoke", "remove"].every((k) => typeof A.provider?.[k] === "function"), "①Runner 全档方法齐备");
const pv = provides();
ok(pv.kind === "worker" && pv.provider === "opencompute", "①provides() 形状 {kind:worker, provider:opencompute}");
ok(A.calls.stops.length === 1, "①onStop 已注册");
ok(A.calls.logs.some((l) => l.includes("healthy")), "①装载即 health 探测并记日志");

// —— ② 配置硬闸 ——
const bootHealth = A.fetches[0];
ok(bootHealth.url === `${ENDPOINT}/health`, "②health 探测打到 GET /health");
ok(bootHealth.headers.authorization === `Bearer ${TOKEN}`, "②token 经 api.env.require(OPENCOMPUTE_TOKEN) 读取(仅 Authorization 头)");
{
  // 凭据不进 config(issue#22 终态):OPENCOMPUTE_TOKEN 未供给 = api.env.require 抛错,装载即拒
  const { api } = makeApi({ env: { OPENCOMPUTE_TOKEN: undefined } });
  const { fetch: fakeFetch } = mockFetch(router(HEALTH_OK));
  let err = "";
  try {
    await setup(api, { endpoint: ENDPOINT, fetch: fakeFetch });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("OPENCOMPUTE_TOKEN"), `②OPENCOMPUTE_TOKEN 未供给 → api.env.require 抛错装载即拒(${err.slice(0, 40)})`);
}
await rejectSetup("②endpoint 非法(ftp)→ 拒", { endpoint: "ftp://x.example.test" });
await rejectSetup("②endpoint 非法(非 URL)→ 拒", { endpoint: "not a url" });
await rejectSetup("②mode 非法 → 拒", { mode: "batch" });
await rejectSetup("②timeout_s 越界 → 拒", { timeout_s: 0 });
await rejectSetup("②default_allow_hosts 非法(scheme)→ 拒", { default_allow_hosts: ["https://evil.example.test"] });

// —— ③ health ——
{
  const { provider } = await boot(HEALTH_OK);
  const h = await provider.health();
  ok(h.ok === true && h.detail === "oc-test", "③health 成功(ok/runtime)");
}
{
  const { provider } = await boot(router(["GET", /\/health$/, () => res(200, { ok: false, error: "db down" })]));
  const h = await provider.health();
  ok(h.ok === false && /db down/.test(String(h.detail)), "③health 失败(服务端 not ok 透传)");
}
{
  const { provider } = await boot(router(["GET", /\/health$/, () => { throw new Error("ECONNREFUSED"); }]));
  const h = await provider.health();
  ok(h.ok === false && /ECONNREFUSED/.test(String(h.detail)), "③health 失败(网络不可达)");
}

// —— ④ run sync ——
{
  const { provider, fetches } = await boot(router(HEALTH_OK, ["POST", /\/tasks$/, () => res(201, { id: "tsk_1", status: "done", result: { x: 1 }, logs: ["a", "b"] })]));
  const r = await provider.run({ code: "return 1", args: { k: 2 }, timeoutMs: 5000 });
  ok(r.ok === true && r.output === '{"x":1}' && JSON.stringify(r.logs) === '["a","b"]', "④run sync 成功映射(output=JSON.stringify(result))");
  const post = fetches.at(-1);
  ok(post.method === "POST" && post.url === `${ENDPOINT}/tasks`, "④run 走 POST /tasks");
  const sent = JSON.parse(post.body);
  ok(sent.code === "return 1" && JSON.stringify(sent.args) === '{"k":2}', "④沙箱输入=调用方 code/args 原文(零注入)");
  ok(post.signal instanceof AbortSignal, "④请求携 AbortSignal(AbortSignal.timeout 预算)");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/tasks$/, () => res(201, { id: "tsk_2", status: "failed", error: "boom", logs: ["e1"] })]));
  const r = await provider.run({ code: "x" });
  ok(r.ok === false && r.error === "boom" && JSON.stringify(r.logs) === '["e1"]', "④run sync 失败映射(error/logs 透传)");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/tasks$/, () => res(400, { error: "code required" })]));
  const r = await provider.run({ code: "x" });
  ok(r.ok === false && /code required/.test(String(r.error)) && /400/.test(String(r.error)), "④错误格式映射:400 {error} → {ok:false,error}");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/tasks$/, () => res(401, { error: "unauthorized" })]));
  const r = await provider.run({ code: "x" });
  ok(r.ok === false && /unauthorized/.test(String(r.error)), "④401 鉴权失败映射 {ok:false,error}");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/tasks$/, () => res(200, {})]));
  const r = await provider.run({ code: "x" });
  ok(r.ok === false && /malformed/.test(String(r.error)), "④畸形响应映射(无 status/error)");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/tasks$/, () => { throw new Error("socket hang up"); }]));
  const r = await provider.run({ code: "x" });
  ok(r.ok === false && /unreachable/.test(String(r.error)) && /socket hang up/.test(String(r.error)), "④网络错误映射(unreachable 透传)");
}
{
  const { provider, fetches } = await boot(router(HEALTH_OK, ["POST", /\/tasks$/, () => res(201, { id: "t", status: "done" })]));
  const before = fetches.length;
  ok((await provider.run({ code: "" })).ok === false, "④code 缺失 → 拒");
  ok((await provider.run({ code: "x".repeat(32 * 1024 + 1) })).ok === false, "④code 超 32KB → 拒");
  ok((await provider.run({ code: "x", timeoutMs: 0 })).ok === false, "④timeoutMs=0 越界 → 拒");
  ok((await provider.run({ code: "x", timeoutMs: 600_001 })).ok === false, "④timeoutMs 越上限 → 拒");
  ok((await provider.run({ code: "x", timeoutMs: 1.5 })).ok === false, "④timeoutMs 非整数 → 拒");
  ok(fetches.length === before, "④形制/越界拒绝零出站(fail-closed 先于网络)");
}

// —— ⑤ run async(mode:"async";POST /tasks?async=1 → 202,轮询 GET /tasks/:id)——
{
  let polls = 0;
  const { provider, fetches } = await boot(
    router(
      HEALTH_OK,
      ["POST", /\/tasks\?async=1$/, () => res(202, { id: "tsk_a1", status: "running" })],
      ["GET", /\/tasks\/tsk_a1$/, () => {
        polls++;
        return polls === 1
          ? res(200, { id: "tsk_a1", status: "running", result: null, logs: null })
          : res(200, { id: "tsk_a1", status: "done", result: '{"k":1}', logs: '["l1","l2"]' });
      }],
    ),
    { mode: "async" },
  );
  const r = await provider.run({ code: "return 2" });
  ok(r.ok === true && r.output === '{"k":1}' && JSON.stringify(r.logs) === '["l1","l2"]', "⑤async 提交+轮询终态(D1 JSON 串列映射回 output/logs)");
  ok(polls === 2 && fetches.some((c) => c.url.endsWith("/tasks?async=1")), "⑤提交 ?async=1 后轮询 GET /tasks/:id 至终态");
}
{
  let polls = 0;
  const { provider } = await boot(
    router(
      HEALTH_OK,
      ["POST", /\/tasks\?async=1$/, () => res(202, { id: "tsk_a2", status: "running" })],
      ["GET", /\/tasks\/tsk_a2$/, () => {
        polls++;
        return polls === 1 ? res(200, { id: "tsk_a2", status: "running" }) : res(200, { id: "tsk_a2", status: "failed", error: "fn exploded", logs: '["e1"]' });
      }],
    ),
    { mode: "async" },
  );
  const r = await provider.run({ code: "x" });
  ok(r.ok === false && r.error === "fn exploded" && JSON.stringify(r.logs) === '["e1"]', "⑤async 终态 failed 映射(error/logs 透传)");
}
{
  const { provider } = await boot(
    router(HEALTH_OK, ["POST", /\/tasks\?async=1$/, () => res(202, { id: "tsk_a3", status: "running" })], ["GET", /\/tasks\/tsk_a3$/, () => res(200, { id: "tsk_a3", status: "running" })]),
    { mode: "async" },
  );
  const r = await provider.run({ code: "x", timeoutMs: 1200 });
  ok(r.ok === false && /still running/.test(String(r.error)), "⑤async 轮询预算超时 → {ok:false,error}(timeoutMs=总预算)");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/tasks\?async=1$/, () => res(401, { error: "unauthorized" })]), { mode: "async" });
  const r = await provider.run({ code: "x" });
  ok(r.ok === false && /unauthorized/.test(String(r.error)), "⑤async 提交 401 映射");
}

// —— ⑥ deploy → invoke → remove(deployed 全生命周期)——
const VALID = { name: "daily-report", version: "1.0.0", entry: "index.mjs", runtime: "node20", description: "每日报告", timeoutMs: 30_000, maxArtifactBytes: 65_536, code: "return 42" };
{
  const { provider, fetches } = await boot(
    router(
      HEALTH_OK,
      ["POST", /\/functions\/daily-report\/invoke$/, () => res(200, { id: "fn_daily", status: "done", result: { ok: true }, logs: ["inv"] })],
      ["POST", /\/functions$/, () => res(201, { id: "fn_daily", version: "1.0.0", endpoint: "https://opencompute.example.test/functions/daily-report" })],
      ["DELETE", /\/functions\/daily-report$/, () => res(200, { ok: true })],
    ),
    { default_allow_hosts: ["api.github.com"] },
  );
  const d = await provider.deploy({ ...VALID });
  ok(d.id === "fn_daily" && d.version === "1.0.0" && d.endpoint === `${ENDPOINT}/functions/daily-report`, "⑥deploy 映射 {id,version,endpoint}");
  const dep = fetches.at(-1);
  ok(dep.method === "POST" && dep.url === `${ENDPOINT}/functions`, "⑥deploy 走 POST /functions");
  const sent = JSON.parse(dep.body);
  ok(sent.name === "daily-report" && sent.entry === "index.mjs" && sent.runtime === "node20" && sent.code === "return 42", "⑥FunctionSpec+code 原样上行");
  ok(JSON.stringify(sent.allowHosts) === '["api.github.com"]' && sent.timeoutMs === 30_000 && sent.maxArtifactBytes === 65_536, "⑥allowHosts 缺省取配置 default_allow_hosts,清单字段透传");

  const r = await provider.invoke("daily-report", { day: "2026-12-16" }, { timeoutMs: 5000 });
  ok(r.ok === true && r.output === '{"ok":true}' && JSON.stringify(r.logs) === '["inv"]', "⑥invoke 映射(任务形体 → ExecRunResult)");
  const inv = fetches.at(-1);
  ok(inv.method === "POST" && inv.url === `${ENDPOINT}/functions/daily-report/invoke`, "⑥invoke 走 POST /functions/:name/invoke");
  ok(JSON.stringify(JSON.parse(inv.body).args) === '{"day":"2026-12-16"}', "⑥invoke 请求体仅携 args");

  await provider.remove("daily-report");
  const del = fetches.at(-1);
  ok(del.method === "DELETE" && del.url === `${ENDPOINT}/functions/daily-report`, "⑥remove 走 DELETE /functions/:name");
}
{
  const { provider, fetches } = await boot(router(HEALTH_OK, ["POST", /\/functions$/, () => res(201, { id: "fn_x", version: "1" })]));
  await provider.deploy({ ...VALID, allowHosts: ["api.other.example.test:8443"] });
  ok(JSON.stringify(JSON.parse(fetches.at(-1).body).allowHosts) === '["api.other.example.test:8443"]', "⑥spec 显式 allowHosts 优先于配置缺省");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/functions\/daily-report\/invoke$/, () => res(200, { ok: true, output: '"x"', logs: ["s"] })]));
  const r = await provider.invoke("daily-report", {});
  ok(r.ok === true && r.output === '"x"' && JSON.stringify(r.logs) === '["s"]', "⑥invoke 兼容 {ok,output,logs} 形体(联调校准面)");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/functions\/daily-report\/invoke$/, () => res(200, { status: "failed", error: "bad args" })]));
  const r = await provider.invoke("daily-report", {});
  ok(r.ok === false && r.error === "bad args", "⑥invoke 失败体映射");
}
{
  const { provider, fetches } = await boot(HEALTH_OK);
  const before = fetches.length;
  const r = await provider.invoke("../evil", {});
  ok(r.ok === false && /不合法/.test(String(r.error)), "⑥invoke 函数名路径穿越 → 拒");
  let threw = false;
  try {
    await provider.remove("a/b");
  } catch {
    threw = true;
  }
  ok(threw, "⑥remove 函数名非法 → 抛错");
  ok(fetches.length === before, "⑥名非法零出站");
}
{
  const { provider } = await boot(router(HEALTH_OK, ["POST", /\/functions$/, () => res(401, { error: "unauthorized" })], ["POST", /\/functions\/daily-report\/invoke$/, () => res(401, { error: "unauthorized" })], ["DELETE", /\/functions\/daily-report$/, () => res(401, { error: "unauthorized" })]));
  let threw = false;
  try {
    await provider.deploy({ ...VALID });
  } catch (e) {
    threw = /unauthorized/.test(String(e));
  }
  ok(threw, "⑥deploy 401 → 抛错透传(内核收 {ok:false,error})");
  const r = await provider.invoke("daily-report", {});
  ok(r.ok === false && /unauthorized/.test(String(r.error)), "⑥invoke 401 映射");
  threw = false;
  try {
    await provider.remove("daily-report");
  } catch (e) {
    threw = /unauthorized/.test(String(e));
  }
  ok(threw, "⑥remove 401 → 抛错透传");
}

// —— ⑦ 安全硬闸(fail-closed:拒绝 deploy 并 api.log,零回显)——
async function rejectDeploy(msg, spec) {
  const { provider, calls, fetches } = await boot(HEALTH_OK);
  const before = fetches.length;
  let threw = false;
  let errText = "";
  try {
    await provider.deploy({ ...VALID, ...spec });
  } catch (e) {
    threw = true;
    errText = String(e);
  }
  ok(threw, msg);
  ok(calls.logs.some((l) => l.includes("deploy 拒绝")), `${msg} · api.log 记拒绝`);
  ok(!errText.includes(INJECT), `${msg} · 拒绝报错零回显`);
  ok(!calls.logs.some((l) => l.includes(INJECT)), `${msg} · 拒绝日志零明文`);
  ok(fetches.length === before, `${msg} · 零出站(fail-closed 先于网络)`);
}
await rejectDeploy("⑦FunctionSpec 明文密钥字段(token)→ 拒", { token: INJECT });
await rejectDeploy("⑦入口代码明文密钥(quoted-secret 形制)→ 拒", { code: `const API_TOKEN = "${INJECT}"\nreturn 1` });
await rejectDeploy("⑦入口代码明文密钥(bearer 形制)→ 拒", { code: `const auth = "Bearer ${INJECT}-0123456789"` });
await rejectDeploy("⑦allowHosts 非法(scheme)→ 拒", { allowHosts: ["https://evil.example.test"] });
await rejectDeploy("⑦allowHosts 路径穿越(/)→ 拒", { allowHosts: ["a/b"] });
await rejectDeploy("⑦allowHosts 路径穿越(..)→ 拒", { allowHosts: [".."] });
await rejectDeploy("⑦allowHosts 路径穿越(host/../x)→ 拒", { allowHosts: ["api.github.com/../x"] });
await rejectDeploy("⑦allowHosts 非法(空格)→ 拒", { allowHosts: ["ho st"] });
await rejectDeploy("⑦timeoutMs=0 越界 → 拒", { timeoutMs: 0 });
await rejectDeploy("⑦timeoutMs 越 600s 上限 → 拒", { timeoutMs: 600_001 });
await rejectDeploy("⑦maxArtifactBytes=0 越界 → 拒", { maxArtifactBytes: 0 });
await rejectDeploy("⑦maxArtifactBytes 越 8MB 上限 → 拒", { maxArtifactBytes: 8 * 1024 * 1024 + 1 });
await rejectDeploy("⑦name 路径穿越(..)→ 拒", { name: ".." });
await rejectDeploy("⑦name 路径穿越(a/b)→ 拒", { name: "a/b" });
await rejectDeploy("⑦entry 路径穿越(..)→ 拒", { entry: "../x" });
await rejectDeploy("⑦entry 绝对路径 → 拒", { entry: "/etc/passwd" });

// —— ⑧ 超时(AbortSignal 真中断)与错误格式映射 ——
{
  const { provider, fetches } = await boot(
    router(HEALTH_OK, ["POST", /\/tasks$/, (call) => new Promise((_, reject) => {
      call.signal.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })));
    })]),
  );
  const watchdog = setTimeout(() => undefined, 2000); // AbortSignal.timeout 的计时器 unref,靠它吊住事件循环
  const r = await provider.run({ code: "x", timeoutMs: 40 });
  clearTimeout(watchdog);
  ok(r.ok === false && /timed out after 40ms/.test(String(r.error)), "⑧AbortSignal 超时映射 {ok:false,error}");
  ok(fetches.at(-1).signal instanceof AbortSignal, "⑧超时面=AbortSignal.timeout(真中断)");
}

// —— ⑨ 凭据零泄漏(全生命周期审计)——
{
  const { provider, calls, fetches } = await boot(
    router(
      HEALTH_OK,
      ["POST", /\/tasks$/, () => res(201, { id: "t", status: "done", result: 1 })],
      ["POST", /\/functions$/, () => res(201, { id: "fn_l", version: "1" })],
      ["POST", /\/functions\/daily-report\/invoke$/, () => res(200, { status: "done", result: 1 })],
      ["DELETE", /\/functions\/daily-report$/, () => res(200, { ok: true })],
    ),
  );
  await provider.run({ code: "return 1" });
  await provider.deploy({ ...VALID });
  await provider.invoke("daily-report", {});
  await provider.remove("daily-report");
  ok(fetches.every((c) => c.headers.authorization === `Bearer ${TOKEN}`), "⑨token 仅随 Authorization 头(传输面)");
  ok(!fetches.some((c) => c.url.includes(TOKEN) || String(c.body ?? "").includes(TOKEN) || Object.entries(c.headers).some(([k, v]) => k !== "authorization" && String(v).includes(TOKEN))), "⑨出站 url/body/其余头零 token 明文(沙箱输入零注入)");
  ok(!calls.logs.some((l) => l.includes(TOKEN)), "⑨api.log 零 token 明文");
}

// —— ⑩ onStop 清句柄 ——
{
  const { provider, calls } = await boot(
    router(HEALTH_OK, ["POST", /\/tasks\?async=1$/, () => res(202, { id: "tsk_s", status: "running" })], ["GET", /\/tasks\/tsk_s$/, () => res(200, { id: "tsk_s", status: "running" })]),
    { mode: "async" },
  );
  const p = provider.run({ code: "x", timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 300));
  for (const stop of calls.stops) await stop();
  const r = await p;
  ok(r.ok === false && /停机/.test(String(r.error)), "⑩onStop 中止在途轮询(计时器清句柄,干净收尾)");
}

finish();
