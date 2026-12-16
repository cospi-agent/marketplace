// local-runner 测试:零网络(node 真实子进程允许,fetch 全注入;`node plugins/local-runner/test.mjs`)。
// 覆盖:①装载注册(Runner 全档/capabilities/provides/onStop/bootstrap 落盘) ②配置硬闸(mode/timeout_s/
// container_image/functions_dir 形制) ③health(node 探活) ④run 成功(args/caps.log/console 收口/store 制品/
// 日志上限/输出上限 fail-closed/拒绝零执行) ⑤run 超时(SIGTERM 杀 + SIGKILL 兜底,子进程 pid 探活证实死亡)
// 与报错(throw/语法错/异常退出) ⑥deploy→invoke→remove 全生命周期(进程间隔离/幂等 deploy/清单回读/
// fetchAllowed 白名单命中·拒绝·零外呼/store 上限) ⑦安全硬闸(明文密钥/越界/路径穿越全拒 + 落盘后篡改装载即拒)
// ⑧容器(auto 回退 node/强制容器不可用拒/fake docker 走 --network=none/探活失败 health DOWN) ⑨onStop 杀在途
// ⑩凭据脱敏(日志/报错经 api.redact 零明文)。
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup, provides } = await import("./index.ts");

const INJECT = "leak-hush-s3cr3t"; // 注入密钥:日志/拒绝消息必须零明文
const sleep = (ms) => {
  const { promise, resolve } = Promise.withResolvers();
  setTimeout(resolve, ms);
  return promise;
};

async function waitForDeath(pid, budgetMs) {
  const until = Date.now() + budgetMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() > until) return false;
    await sleep(100);
  }
}

async function boot(cfg = {}, opts = {}) {
  const { api, calls } = makeApi(opts.secrets ? { secrets: opts.secrets } : {});
  await setup(api, { mode: "node", ...cfg });
  return { api, calls, stateDir: api.stateDir, provider: calls.execs[0] };
}

async function rejectSetup(msg, cfg) {
  let threw = false;
  try {
    await boot(cfg);
  } catch {
    threw = true;
  }
  ok(threw, msg);
}

// 带可见副作用(store 落盘)的代码:拒绝零执行的判据——被执行过就会留下制品目录。
const SIDE_EFFECT = 'await caps.store("ran", "yes"); return 1';
const artifactDirs = (stateDir) => {
  const root = join(stateDir, "local-runner", "artifacts");
  return existsSync(root) ? readdirSync(root) : [];
};
// 一次执行新建的制品目录(每 run 独立 runId 目录;readdir 无序,按差集取)
const newArtifactDir = (stateDir, before) => artifactDirs(stateDir).filter((d) => !before.includes(d));

// —— ① 装载/注册 ——
const A = await boot();
ok(A.provider?.name === "local", "①注册 name=local");
ok(JSON.stringify(A.provider?.capabilities) === JSON.stringify(["ephemeral", "deployed"]), "①capabilities 字面全档 ephemeral+deployed");
ok(["health", "run", "deploy", "invoke", "remove"].every((k) => typeof A.provider?.[k] === "function"), "①Runner 全档方法齐备");
const pv = provides();
ok(
  pv && pv.kind === "worker" && pv.provider === "local" && pv.name === "local" && typeof pv.run === "function" &&
    Array.isArray(pv.capabilities) && typeof pv.invoke === "function" && typeof pv.deploy === "function",
  "①provides()=RunnerProvider 本体(附 worker 标注;api.deps l2-runner facet 契约)"
);
ok(A.calls.stops.length === 1, "①onStop 已注册");
ok(A.calls.logs.some((l) => l.includes("healthy")), "①装载即 health 探测并记日志");
ok(existsSync(join(A.stateDir, "local-runner", "bootstrap.mjs")), "①子进程执行面 bootstrap.mjs 落盘");

// —— ② 配置硬闸 ——
await rejectSetup("②mode 非法 → 装载即拒", { mode: "batch" });
await rejectSetup("②timeout_s=0 越界 → 拒", { timeout_s: 0 });
await rejectSetup("②timeout_s 越 600 上限 → 拒", { timeout_s: 601 });
await rejectSetup("②container_image 前导 -(注入 docker 参数)→ 拒", { container_image: "--privileged" });
await rejectSetup("②container_image 含空格 → 拒", { container_image: "img x" });
await rejectSetup("②functions_dir 空串 → 拒", { functions_dir: "" });
{
  // functions_dir 相对路径按 stateDir 解析并生效
  const { provider, stateDir } = await boot({ functions_dir: "custom-fns" });
  await provider.deploy({ name: "in-custom", version: "1.0.0", entry: "index.mjs", runtime: "node24", timeoutMs: 5000, maxArtifactBytes: 4096, code: "return 1" });
  ok(existsSync(join(stateDir, "custom-fns", "in-custom", "function.json")), "②functions_dir 自定义生效(相对路径按 stateDir 解析)");
}

// —— ③ health ——
{
  const h = await A.provider.health();
  ok(h.ok === true && /mode=node/.test(String(h.detail)) && /v\d+/.test(String(h.detail)), "③health 成功(detail 含模式与 node 版本)");
}

// —— ④ run 成功(node 真实子进程)——
{
  const r = await A.provider.run({ code: "return 1 + 1" });
  ok(r.ok === true && r.output === "2", "④run 成功映射(output=JSON.stringify(result))");
}
{
  const r = await A.provider.run({ code: "return caps.args.n * 2", args: { n: 21 } });
  ok(r.ok === true && r.output === "42", "④args 经 caps.args 原样透传");
}
{
  const r = await A.provider.run({ code: "return {x: [1, 2]}" });
  ok(r.ok === true && r.output === '{"x":[1,2]}', "④对象结果 JSON 序列化");
}
{
  const r = await A.provider.run({ code: "return undefined" });
  ok(r.ok === true && r.output === "null", "④undefined 归一 null");
}
{
  const r = await A.provider.run({ code: 'caps.log("a", { b: 1 }); console.log("c"); return 1' });
  ok(JSON.stringify(r.logs) === '["a {\\"b\\":1}","c"]', "④caps.log/console 全部收口进 logs(console 零直写 stdout)");
}
{
  const r = await A.provider.run({ code: "return typeof caps.now() === \"number\"" });
  ok(r.ok === true && r.output === "true", "④caps.now() 可用");
}
{
  const before = artifactDirs(A.stateDir);
  const r = await A.provider.run({
    code: 'let msg = ""; try { await caps.store("bad name!", "x") } catch (e) { msg = e.message } await caps.store("a.bin", "hi"); return msg',
    timeoutMs: 10_000,
  });
  ok(r.ok === true && /制品名不合法/.test(JSON.parse(r.output)), "④caps.store 制品名非法被拒");
  const fresh = newArtifactDir(A.stateDir, before);
  ok(fresh.length === 1, "④caps.store 制品落盘(每 run 独立制品目录)");
  ok(readFileSync(join(A.stateDir, "local-runner", "artifacts", fresh[0], "a.bin"), "utf8") === "hi", "④制品内容回读一致");
}
{
  const r = await A.provider.run({ code: 'for (let i = 0; i < 500; i++) console.log("line" + i); return 1', timeoutMs: 10_000 });
  ok(r.ok === true && r.logs.length === 201 && /截断/.test(r.logs.at(-1)), "④日志上限 200 条 + 截断标记(输出/日志上限)");
}
{
  const r = await A.provider.run({ code: 'return "x".repeat(1500000)', timeoutMs: 10_000 });
  ok(r.ok === false && /超上限/.test(String(r.error)), "④输出超 1MB 上限 → fail-closed(不给截断的坏 JSON)");
}
{
  const before = artifactDirs(A.stateDir);
  ok((await A.provider.run({ code: "" })).ok === false, "④code 缺失 → 拒");
  ok((await A.provider.run({ code: SIDE_EFFECT.repeat(4000) })).ok === false, "④code 超 32KB → 拒");
  ok((await A.provider.run({ code: "中".repeat(12000) })).ok === false, "④CJK 36KB 字节(12K 字符)→ 拒(UTF-8 字节口径非字符数)");
  ok((await A.provider.run({ code: SIDE_EFFECT, timeoutMs: 0 })).ok === false, "④timeoutMs=0 越界 → 拒");
  ok((await A.provider.run({ code: SIDE_EFFECT, timeoutMs: 600_001 })).ok === false, "④timeoutMs 越上限 → 拒");
  ok((await A.provider.run({ code: SIDE_EFFECT, timeoutMs: 1.5 })).ok === false, "④timeoutMs 非整数 → 拒");
  ok(newArtifactDir(A.stateDir, before).length === 0, "④形制/越界拒绝零执行(fail-closed 先于子进程,零副作用)");
}
{
  const r = await A.provider.run({ code: "return 5; //" + "x".repeat(32_756), timeoutMs: 10_000 });
  ok(r.ok === true && r.output === "5", "④code 恰等 32KB(UTF-8 字节)放行(上限边界)");
}

// —— ⑤ run 超时/报错 ——
{
  const before = artifactDirs(A.stateDir);
  const r = await A.provider.run({ code: 'await caps.store("pid", String(process.pid)); const w = Promise.withResolvers(); setTimeout(w.resolve, 60000); await w.promise', timeoutMs: 200 });
  ok(r.ok === false && /timed out after 200ms/.test(String(r.error)), "⑤超时映射 {ok:false,error}(timeoutMs=全程预算)");
  const fresh = newArtifactDir(A.stateDir, before);
  const pid = fresh.length === 1 ? Number(readFileSync(join(A.stateDir, "local-runner", "artifacts", fresh[0], "pid"), "utf8")) : 0;
  ok(pid > 0, "⑤超时候选子进程已拉起(pid 报名)");
  ok(await waitForDeath(pid, 3000), "⑤超时杀进程(SIGTERM 默认处置,子进程死亡)");
}
{
  const before = artifactDirs(A.stateDir);
  const r = await A.provider.run({ code: 'process.on("SIGTERM", () => {}); await caps.store("pid", String(process.pid)); const w = Promise.withResolvers(); setTimeout(w.resolve, 60000); await w.promise', timeoutMs: 200 });
  ok(r.ok === false && /timed out/.test(String(r.error)), "⑤SIGTERM 被忽略时仍按时返回超时");
  const fresh = newArtifactDir(A.stateDir, before);
  const pid = fresh.length === 1 ? Number(readFileSync(join(A.stateDir, "local-runner", "artifacts", fresh[0], "pid"), "utf8")) : 0;
  ok(await waitForDeath(pid, 3000), "⑤SIGKILL 兜底杀进程(忽略 SIGTERM 的子进程仍死亡)");
}
{
  const r = await A.provider.run({ code: 'throw new Error("boom")' });
  ok(r.ok === false && r.error === "boom", "⑤throw 映射 error 透传");
}
{
  const r = await A.provider.run({ code: "return (" });
  ok(r.ok === false && /Unexpected|SyntaxError/.test(String(r.error)), "⑤语法错误映射 {ok:false,error}");
}
{
  const r = await A.provider.run({ code: "process.exit(3)", timeoutMs: 10_000 });
  ok(r.ok === false && /异常退出\(exit=3/.test(String(r.error)), "⑤无结果协议行的退出 → 异常退出映射");
}

// —— ⑥ deploy → invoke → remove(deployed 全生命周期)——
const VALID = { name: "daily-report", version: "1.0.0", entry: "index.mjs", runtime: "node24", description: "每日报告", timeoutMs: 30_000, maxArtifactBytes: 65_536, code: "return 42" };
{
  const { provider, stateDir } = await boot();
  const d = await provider.deploy({ ...VALID });
  ok(d.id === "daily-report" && d.version === "1.0.0", "⑥deploy 映射 {id,version}");
  const dir = join(stateDir, "functions", "daily-report");
  const manifest = JSON.parse(readFileSync(join(dir, "function.json"), "utf8"));
  ok(manifest.name === "daily-report" && manifest.entry === "index.mjs" && manifest.runtime === "node24" && manifest.timeoutMs === 30_000 && manifest.maxArtifactBytes === 65_536, "⑥function.json 清单字段回读一致(cospi#64 契约)");
  ok(readFileSync(join(dir, "index.mjs"), "utf8") === "return 42", "⑥入口源码落盘 entry 文件");

  const r = await provider.invoke("daily-report", { day: "2026-12-16" });
  ok(r.ok === true && r.output === "42", "⑥invoke 拉起新子进程执行固化函数");

  const entry = join(dir, "index.mjs");
  const m1 = statSync(entry).mtimeMs;
  await sleep(30);
  const d2 = await provider.deploy({ ...VALID });
  ok(d2.id === d.id && d2.version === d.version && statSync(entry).mtimeMs === m1, "⑥幂等 deploy(同内容同版本 → 同结果零改写)");

  await provider.deploy({ ...VALID, code: "return 43" });
  ok((await provider.invoke("daily-report", {})).output === "43", "⑥内容变更 deploy → invoke 走新版本");

  const p1 = await provider.deploy({ name: "iso-fn", version: "1.0.0", entry: "index.mjs", runtime: "node24", timeoutMs: 5000, maxArtifactBytes: 4096, code: "globalThis.__x = (globalThis.__x ?? 0) + 1; return { pid: process.pid, n: globalThis.__x }" });
  ok(p1.id === "iso-fn", "⑥deploy 第二函数");
  const i1 = JSON.parse((await provider.invoke("iso-fn", {})).output);
  const i2 = JSON.parse((await provider.invoke("iso-fn", {})).output);
  ok(i1.pid !== i2.pid && i1.pid !== process.pid && i2.pid !== process.pid, "⑥invoke 每次新子进程(进程间隔离,pid 不复用)");
  ok(i1.n === 1 && i2.n === 1, "⑥invoke 零状态残留(globalThis 不跨次)");

  ok((await provider.invoke("no-such", {})).ok === false, "⑥invoke 不存在 → {ok:false}");
  ok(/不存在/.test(String((await provider.invoke("no-such", {})).error)), "⑥invoke 不存在错误文案");
  ok(/不合法/.test(String((await provider.invoke("../evil", {})).error)), "⑥invoke 函数名路径穿越 → 拒");
  ok((await provider.invoke("../evil", {})).ok === false, "⑥invoke 名非法零执行");

  await provider.remove("daily-report");
  ok(!existsSync(dir), "⑥remove 清掉函数目录");
  let threw = false;
  try {
    await provider.remove("daily-report");
  } catch {
    threw = true;
  }
  ok(threw, "⑥remove 不存在 → 抛错(不装死)");
  threw = false;
  try {
    await provider.remove("a/b");
  } catch {
    threw = true;
  }
  ok(threw, "⑥remove 名非法 → 抛错");
}

// —— ⑥b fetchAllowed 白名单(宿主代办,注入 fetch,零真实网络)——
{
  const { fetch: fakeFetch, calls: fetches } = mockFetch(() => res(200, "hello"));
  const { provider } = await boot({ fetch: fakeFetch });
  await provider.deploy({
    name: "net-fn",
    version: "1.0.0",
    entry: "index.mjs",
    runtime: "node24",
    timeoutMs: 10_000,
    maxArtifactBytes: 65_536,
    allowHosts: ["api.example.test"],
    code: 'const r = await caps.fetchAllowed("https://api.example.test/v1/x"); return r.status + ":" + r.text',
  });
  const r = await provider.invoke("net-fn", {});
  ok(r.ok === true && JSON.parse(r.output) === "200:hello", "⑥fetchAllowed 白名单命中 → {status,text} 透传");
  ok(fetches.length === 1 && fetches[0].url === "https://api.example.test/v1/x" && fetches[0].signal instanceof AbortSignal, "⑥唯一外呼面经注入 fetch(AbortSignal.timeout 预算,零真实网络)");

  const deny = await provider.run({ code: 'try { await caps.fetchAllowed("https://evil.example.test/x") } catch (e) { return "denied: " + e.message }', timeoutMs: 10_000 });
  ok(/host 不在能力清单/.test(JSON.parse(deny.output)), "⑥fetchAllowed 非白名单 host → 拒");
  await provider.deploy({ name: "no-net", version: "1.0.0", entry: "index.mjs", runtime: "node24", timeoutMs: 5000, maxArtifactBytes: 4096, code: 'try { await caps.fetchAllowed("https://api.example.test/x") } catch (e) { return "denied: " + e.message }' });
  const empty = await provider.invoke("no-net", {});
  ok(/默认空=零外呼/.test(JSON.parse(empty.output)), "⑥allowHosts 缺省空=零外呼(函数未声明一律拒)");
  ok(fetches.length === 1, "⑥拒绝路径零出站(零网络证明)");
  const scheme = await provider.run({ code: 'try { await caps.fetchAllowed("ftp://api.example.test/x") } catch (e) { return e.message }', timeoutMs: 10_000 });
  ok(/仅 http\/https/.test(JSON.parse(scheme.output)), "⑥fetchAllowed 非 http(s) URL → 拒");

  await provider.deploy({ name: "tiny-store", version: "1.0.0", entry: "index.mjs", runtime: "node24", timeoutMs: 5000, maxArtifactBytes: 1024, code: 'let msg = "no-error"; try { await caps.store("big.bin", "x".repeat(2000)) } catch (e) { msg = e.message }; return msg' });
  ok(/超 1024B 上限/.test(JSON.parse((await provider.invoke("tiny-store", {})).output)), "⑥制品超 manifest.maxArtifactBytes 上限 → 拒(产物上限)");
}

// —— ⑦ 安全硬闸(fail-closed:拒 deploy 并 api.log,零回显零落盘)——
async function rejectDeploy(msg, spec) {
  const { provider, calls, stateDir } = await boot();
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
  ok(!existsSync(join(stateDir, "functions")), `${msg} · 零落盘`);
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
await rejectDeploy("⑦timeoutMs 非整数 → 拒", { timeoutMs: 1.5 });
await rejectDeploy("⑦maxArtifactBytes=0 越界 → 拒", { maxArtifactBytes: 0 });
await rejectDeploy("⑦maxArtifactBytes 越 8MB 上限 → 拒", { maxArtifactBytes: 8 * 1024 * 1024 + 1 });
await rejectDeploy("⑦name 路径穿越(..)→ 拒", { name: ".." });
await rejectDeploy("⑦name 路径穿越(a/b)→ 拒", { name: "a/b" });
await rejectDeploy("⑦entry 路径穿越(..)→ 拒", { entry: "../x" });
await rejectDeploy("⑦entry 绝对路径 → 拒", { entry: "/etc/passwd" });
await rejectDeploy("⑦code 缺失 → 拒", { code: "" });
await rejectDeploy("⑦code 超 32KB(UTF-8 字节)→ 拒", { code: "中".repeat(12_000) });
{
  // 落盘后被篡改:装载即闸(与 deploy 同源硬闸)——密钥注入/敏感文件/软链逃逸都 fail-closed
  const { provider, stateDir } = await boot();
  await provider.deploy({ ...VALID, name: "tamper" });
  const dir = join(stateDir, "functions", "tamper");
  writeFileSync(join(dir, "index.mjs"), `const API_TOKEN = "${INJECT}"\nreturn 1`);
  const r = await provider.invoke("tamper", {});
  ok(r.ok === false && /违规禁用/.test(String(r.error)) && /明文密钥/.test(String(r.error)), "⑦篡改入口注入密钥 → invoke 拒(fail-closed)");
  ok(!JSON.stringify(r).includes(INJECT), "⑦篡改拒绝零回显");
  writeFileSync(join(dir, "index.mjs"), "return 1");
  writeFileSync(join(dir, ".env"), "X=1");
  ok(/违规禁用/.test(String((await provider.invoke("tamper", {})).error)), "⑦敏感文件名(.env 系)不入函数资产 → 装载拒");
  unlinkSync(join(dir, ".env"));
  symlinkSync("/etc/passwd", join(dir, "evil"));
  ok(/违规禁用/.test(String((await provider.invoke("tamper", {})).error)), "⑦符号链接不入函数资产(逃逸面)→ 装载拒");
  unlinkSync(join(dir, "evil"));
  unlinkSync(join(dir, "index.mjs"));
  symlinkSync("/etc/passwd", join(dir, "index.mjs"));
  ok(/违规禁用/.test(String((await provider.invoke("tamper", {})).error)), "⑦entry 软链越界 → 装载拒");
}

// —— ⑧ 容器执行面(auto 优先容器;不可用回退 node;强制容器 fail-closed)——
{
  const savedPath = process.env.PATH;
  const emptyBin = mkdtempSync(join(tmpdir(), "local-runner-nopath-"));
  // ⑧a auto + 无 docker/podman → 回退 node
  process.env.PATH = emptyBin;
  try {
    const { provider, calls, stateDir } = await boot({ mode: "auto" });
    ok(calls.logs.some((l) => l.includes("回退 node")), "⑧容器不可用(未找到 docker/podman)→ 回退 node 模式");
    const h = await provider.health();
    ok(h.ok === true && /mode=node/.test(String(h.detail)), "⑧回退后 health=node");
    const r = await provider.run({ code: "return 7", timeoutMs: 10_000 });
    ok(r.ok === true && r.output === "7", "⑧回退 node 模式 run 成功");
    ok(existsSync(join(stateDir, "local-runner", "bootstrap.mjs")), "⑧node 执行面 bootstrap 就绪");
  } finally {
    process.env.PATH = savedPath;
  }
  // ⑧b 显式 container + 无运行时 → 装载拒(fail-closed 不静默回退)
  process.env.PATH = emptyBin;
  let threw = false;
  try {
    await boot({ mode: "container" });
  } catch {
    threw = true;
  } finally {
    process.env.PATH = savedPath;
  }
  ok(threw, "⑧mode=container 但 docker/podman 不可用 → 装载即拒");
}

// ⑧c fake docker:探测成功 → auto 走容器;run 经 shim 真实执行(锚 --network=none)
const shimBin = mkdtempSync(join(tmpdir(), "local-runner-docker-"));
const shimMarker = join(shimBin, "marker.log");
const shimFail = join(shimBin, "fail.flag");
const shimPath = join(shimBin, "docker");
writeFileSync(
  shimPath,
  [
    "#!/bin/sh",
    `echo "$@" >> "${shimMarker}"`,
    'case "$1" in',
    "  info)",
    `    if [ -f "${shimFail}" ]; then exit 1; fi`,
    "    exit 0 ;;",
    "  run)",
    "    shift",
    '    src=""',
    "    while [ $# -gt 0 ]; do",
    '      case "$1" in',
    '        -v) src="${2%%:*}"; shift 2 ;;',
    '        --name) shift 2 ;;',
    '        --network=*|--rm|-i) shift ;;',
    "        *) break ;;",
    "      esac",
    "    done",
    `    exec "${process.execPath}" "$src/bootstrap.mjs" ;;`,
    "  *) exit 0 ;;",
    "esac",
  ].join("\n"),
);
chmodSync(shimPath, 0o755);
{
  const savedPath = process.env.PATH;
  process.env.PATH = shimBin;
  try {
    const { provider } = await boot({ mode: "auto" });
    const h = await provider.health();
    ok(h.ok === true && /mode=container/.test(String(h.detail)), "⑧auto 探测到容器运行时 → 容器执行面(detail=mode=container)");
    const r = await provider.run({ code: "return 8", timeoutMs: 10_000 });
    ok(r.ok === true && r.output === "8", "⑧容器模式 run 经 docker run 真实执行");
    const marker = readFileSync(shimMarker, "utf8");
    ok(/run --rm -i --network=none/.test(marker), "⑧容器启动锚定 --network=none(强隔离,零网络旁路)");
    ok(/node:24-alpine/.test(marker) && /\/cospi\/bootstrap\.mjs/.test(marker), "⑧容器启动形制:镜像 + 只读挂载 bootstrap");
    writeFileSync(shimFail, "1");
    const down = await provider.health();
    ok(down.ok === false, "⑧容器探活失败 → health DOWN(health 实时探测)");
  } finally {
    process.env.PATH = savedPath;
  }
}

// —— ⑨ onStop 杀在途子进程并收尾 ——
{
  const { provider, calls, stateDir } = await boot();
  const before = artifactDirs(stateDir);
  const p = provider.run({ code: 'await caps.store("pid", String(process.pid)); const w = Promise.withResolvers(); setTimeout(w.resolve, 60000); await w.promise', timeoutMs: 60_000 });
  await sleep(200);
  for (const stop of calls.stops) await stop();
  const r = await p;
  ok(r.ok === false && /停机/.test(String(r.error)), "⑨onStop 中止在途执行(干净收尾)");
  const fresh = newArtifactDir(stateDir, before);
  const pid = fresh.length === 1 ? Number(readFileSync(join(stateDir, "local-runner", "artifacts", fresh[0], "pid"), "utf8")) : 0;
  ok(await waitForDeath(pid, 3000), "⑨onStop 杀在途子进程");
  ok((await provider.run({ code: "return 1" })).ok === false, "⑨停机后 run 一律拒");
}

// —— ⑩ 凭据脱敏(日志/报错经 api.redact,零明文离开插件)——
{
  const { provider } = await boot({}, { secrets: [INJECT] });
  const r1 = await provider.run({ code: `console.log("leak ${INJECT}"); return 1`, timeoutMs: 10_000 });
  ok(!JSON.stringify(r1.logs ?? []).includes(INJECT) && JSON.stringify(r1.logs ?? []).includes("[REDACTED]"), "⑩子进程日志脱敏(已知凭据零明文)");
  const r2 = await provider.run({ code: `throw new Error("boom ${INJECT}")`, timeoutMs: 10_000 });
  ok(!String(r2.error).includes(INJECT) && String(r2.error).includes("[REDACTED]"), "⑩错误文案脱敏(已知凭据零明文)");
}

finish();
