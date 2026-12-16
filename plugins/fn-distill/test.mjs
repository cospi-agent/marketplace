// plugins/fn-distill/index.ts 测试:零网络、独立跑(`node plugins/fn-distill/test.mjs`,从仓库根)。
// 覆盖:重复模式识别(同类工单标题/临时脚本关键词聚类、窗口/阈值可配)、草稿生成合法(结构合法 +
// 主仓 loadFunction 安全硬闸 issues.length===0)、不自动 deploy、幂等、不覆盖已有函数、
// 明文密钥/内网地址 fail-closed、证据指纹重试、回推通知(渠道拼接/notify:false)、onStop 停摆。
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeApi, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");

// ── 主仓 loadFunction 验真入口(COSPI_ROOT ?? ../cospi;缺失=指引性报错)──────────────
const cospiRoot = resolve(process.env.COSPI_ROOT ?? "../cospi");
const coreFns = join(cospiRoot, "packages/core/src/functions.ts");
if (!existsSync(coreFns)) {
  ok(false, `缺主仓 ${coreFns}:请把 cospi 主仓 clone 到 ../cospi 或设置 COSPI_ROOT=<cospi 根>,用于 loadFunction 安全硬闸验真`);
  finish();
}
const { loadFunction } = await import(pathToFileURL(coreFns).href);

const REPORT = (script) => "```js\n" + script + "\n```";
const SCRIPT = "const rows = args.rows.map((r) => r.trim());\nreturn { count: rows.length };";
const ticket = (id, title, ts, report) => ({ id, created_ts: ts, updated_ts: ts, title, ...(report ? { report } : {}) });
const eventLine = (ts, code) => JSON.stringify({ ts, type: "fn.executed", subject: "fn:probe", data: { code } });

const seedTickets = (stateDir, list) => {
  mkdirSync(join(stateDir, "archive", "tickets"), { recursive: true });
  for (const t of list) writeFileSync(join(stateDir, "archive", "tickets", `${t.id}.json`), JSON.stringify(t));
};
const seedEvents = (stateDir, codes, ts = new Date().toISOString()) => {
  mkdirSync(join(stateDir, "archive", "events"), { recursive: true });
  writeFileSync(join(stateDir, "archive", "events", `day-${ts.slice(0, 10)}.jsonl`), codes.map((c) => eventLine(ts, c)).join("\n") + "\n");
};
const fnStates = (stateDir) =>
  readdirSync(stateDir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        const s = JSON.parse(readFileSync(join(stateDir, f), "utf8"));
        return s && s.plugin === "fn-distill" ? [[f, s]] : [];
      } catch {
        return [];
      }
    });

const nowIso = () => new Date().toISOString();
const oldIso = () => new Date(Date.now() - 3 * 86_400_000).toISOString();

let nameA;

// ============ 识别 + 草稿生成 + 结构合法 + 不自动 deploy + 回推默认渠道 ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  ok(calls.every.length === 1 && calls.every[0].seconds === 3600, "cron 节拍= interval_s 缺省 3600");

  seedTickets(stateDir, [
    ticket("t1", `Generate Release Notes "v1"`, nowIso(), REPORT(SCRIPT)),
    ticket("t2", `Generate Release Notes "v2"`, nowIso(), REPORT(SCRIPT)),
    ticket("t3", `Generate Release Notes "v3"`, nowIso(), REPORT(SCRIPT)),
    ticket("t4", "Rotate Api Token", nowIso()),
    ticket("t5", "Rotate Api Token", nowIso()),
  ]);
  await calls.every[0].job();

  const fnDir = join(stateDir, "functions");
  const entries = existsSync(fnDir) ? readdirSync(fnDir) : [];
  ok(entries.length === 1, "达阈值模式产出一份草稿(未达阈值的不产出)");
  nameA = entries[0];
  ok(/^generate-notes-release-[0-9a-f]{8}$/.test(nameA), `草稿名=ASCII 关键词+slug 摘要(扁平名): ${nameA}`);

  const manifest = JSON.parse(readFileSync(join(fnDir, nameA, "function.json"), "utf8"));
  ok(manifest.name === nameA && manifest.version === "0.1.0" && manifest.entry === "index.js" && manifest.runtime === "node", "清单 name/version/entry/runtime 合法且 name=目录名");
  ok(
    Object.keys(manifest).sort().join(",") === "allowHosts,description,entry,inputSchema,maxArtifactBytes,name,runtime,timeoutMs,version",
    "清单字段=契约字段(description/inputSchema/allowHosts/timeoutMs/maxArtifactBytes 全带)",
  );
  ok(manifest.description.includes("generate-notes-release") && manifest.description.includes("3 次") && manifest.description.includes("deploy"), "description 带主题/窗口内次数/审批口径");
  ok(manifest.timeoutMs === 30000, "timeoutMs 合理(缺省 30s)");
  const codeBytes = statSync(join(fnDir, nameA, "index.js")).size;
  ok(manifest.maxArtifactBytes >= 16_384 && manifest.maxArtifactBytes <= 1024 * 1024 && manifest.maxArtifactBytes >= codeBytes, "maxArtifactBytes 合理(≥代码字节,16KiB..1MiB)");
  ok(JSON.stringify(manifest.allowHosts) === "[]", "最小 allowHosts(无出站证据=零外呼)");
  ok(manifest.inputSchema.type === "object" && "rows" in manifest.inputSchema.properties && manifest.inputSchema.additionalProperties === true, "inputSchema 自脚本 args 引用推导(rows)");
  const code = readFileSync(join(fnDir, nameA, "index.js"), "utf8");
  ok(code.includes("const args = (typeof caps ===") && code.includes("const rows = args.rows.map") && !code.includes("module.exports"), "index.js=代表脚本固化为入口函数体(caps.args 形制,零 module.exports)");

  const asset = loadFunction(join(fnDir, nameA));
  ok(asset !== null && asset.issues.length === 0, `主仓 loadFunction 安全硬闸 issues.length===0${asset ? `(issues: ${asset.issues.join(";")})` : ""}`);
  ok(asset !== null && asset.manifest.name === nameA && asset.code.includes("const args = (typeof caps ==="), "loadFunction 装载出清单与入口代码(函数体形制)");

  const [[stateFile, state]] = fnStates(stateDir);
  ok(stateFile === `${nameA}.json`, "状态文件=functions_dir 旁 <name>.json");
  ok(state.status === "draft" && state.slug === "generate-notes-release" && state.count === 3 && state.digest.length > 0, `识别入账:slug/count=3/状态 draft 待人确认${state.status !== "draft" ? `(实际 ${state.status}: ${state.reason ?? ""})` : ""}`);
  ok(state.window_days === 7 && state.ticketId === "tkt1", "状态带窗口与回推回执 ticketId");
  ok(fnStates(stateDir).length === 1, "未达阈值模式不登记不产出");

  ok(calls.execs.length === 0 && calls.effect.length === 0 && calls.trigger.length === 0, "不自动 deploy(零 runner 注册/零副作用/零触发器)");
  ok(calls.submit.length === 1 && calls.submit[0].channel === "cron:fn-distill" && calls.submit[0].user === "cron", "回推一张回执票,渠道缺省 cron:fn-distill");
  ok(calls.submit[0].text.includes(nameA) && calls.submit[0].text.includes("cospi fn deploy") && calls.submit[0].text.includes("绝不自动 deploy"), "回执票带草稿路径与审核清单(人工审批口径)");
  ok(calls.redacted.length >= 2, "生成代码/描述过 api.redact 后落盘");
}

// ============ 幂等:同窗口重跑不重复产出/不重复回推/状态不动 ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  seedTickets(stateDir, [
    ticket("t1", `Generate Release Notes "v1"`, nowIso(), REPORT(SCRIPT)),
    ticket("t2", `Generate Release Notes "v2"`, nowIso(), REPORT(SCRIPT)),
    ticket("t3", `Generate Release Notes "v3"`, nowIso(), REPORT(SCRIPT)),
  ]);
  await calls.every[0].job();
  const statePath = join(stateDir, `${nameA}.json`);
  const before = readFileSync(statePath, "utf8");
  const filesBefore = readdirSync(join(stateDir, "functions")).sort().join(",");
  await calls.every[0].job();
  await calls.every[0].job();
  ok(calls.submit.length === 1, "幂等:重跑不重复回推");
  ok(readFileSync(statePath, "utf8") === before, "幂等:状态文件不动(draft 终态)");
  ok(readdirSync(join(stateDir, "functions")).sort().join(",") === filesBefore, "幂等:草稿目录不重复产出/不重写");
  ok(nameA !== undefined && readdirSync(join(stateDir, "functions"))[0] === nameA, "同证据同名(草稿名确定性)");
}

// ============ 不覆盖已有函数(跳过 + 登记)============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  const userDir = join(stateDir, "functions", nameA);
  mkdirSync(userDir, { recursive: true });
  writeFileSync(join(userDir, "index.js"), "user-owned-content\n");
  seedTickets(stateDir, [
    ticket("t1", `Generate Release Notes "v1"`, nowIso(), REPORT(SCRIPT)),
    ticket("t2", `Generate Release Notes "v2"`, nowIso(), REPORT(SCRIPT)),
    ticket("t3", `Generate Release Notes "v3"`, nowIso(), REPORT(SCRIPT)),
  ]);
  await calls.every[0].job();
  ok(readFileSync(join(userDir, "index.js"), "utf8") === "user-owned-content\n", "已有函数目录不覆盖(用户内容原样)");
  ok(readdirSync(join(stateDir, "functions", nameA)).join(",") === "index.js", "不往已有函数目录写任何新文件");
  const [[, state]] = fnStates(stateDir);
  ok(state.status === "skipped-existing" && String(state.reason).includes("不覆盖"), "跳过 + 登记(skipped-existing)");
  ok(calls.submit.length === 0, "跳过不回推(仅登记)");
}

// ============ 明文密钥 fail-closed(形制命中 + 已知名单命中)============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  seedEvents(stateDir, Array(3).fill('const s = "sk-abcdefghijklmnopqrstuv";\nreturn s;'));
  await calls.every[0].job();
  ok(!existsSync(join(stateDir, "functions")) || readdirSync(join(stateDir, "functions")).length === 0, "形制密钥命中:不产出任何草稿");
  const states = fnStates(stateDir);
  ok(states.length === 1 && states[0][1].status === "blocked", `拒绝产出并登记 blocked${states.length === 1 ? `(实际 ${states[0][1].status})` : ""}`);
  ok(states.length === 1 && states[0][1].reason.includes("api-key"), "登记只回规则名");
  ok(calls.logs.some((l) => l.includes("拒绝产出")) && calls.logs.every((l) => !l.includes("sk-abcdef")), "api.log 拒绝原因零回显(不落密钥值)");
}
{
  const secret = "hunter2-known-secret";
  const { api, calls, stateDir } = makeApi({ secrets: [secret] });
  setup(api, { min_occurrences: 3, window_days: 7 });
  seedEvents(stateDir, Array(3).fill(`const k = "${secret}";\nreturn k;`));
  await calls.every[0].job();
  ok(!existsSync(join(stateDir, "functions")) || readdirSync(join(stateDir, "functions")).length === 0, "已知凭据命中:不静默脱敏,同样拒绝产出");
  const states = fnStates(stateDir);
  ok(states.length === 1 && states[0][1].status === "blocked" && states[0][1].reason.includes("known-secret"), "已知名单命中登记 blocked(known-secret)");
  ok(calls.logs.every((l) => !l.includes(secret)), "日志零泄漏已知凭据");
}

// ============ 证据指纹:样本变化才重试(blocked → 干净样本占多数 → 草稿)============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  seedEvents(stateDir, Array(3).fill('const s = "sk-abcdefghijklmnopqrstuv";\nreturn s;'));
  await calls.every[0].job();
  ok(fnStates(stateDir)[0][1].status === "blocked", "污染样本占多数:先 blocked");
  const dayFile = join(stateDir, "archive", "events", `day-${nowIso().slice(0, 10)}.jsonl`);
  appendFileSync(dayFile, Array(4).fill(eventLine(nowIso(), 'const s = "x";\nreturn s;')).join("\n") + "\n");
  await calls.every[0].job();
  const states = fnStates(stateDir);
  ok(states.length === 1 && states[0][1].status === "draft", "证据指纹变化后重试:干净代表脚本(众数)→ 草稿");
  const draft = readdirSync(join(stateDir, "functions"))[0];
  const code = readFileSync(join(stateDir, "functions", draft, "index.js"), "utf8");
  ok(!code.includes("sk-abcdef") && code.includes('const s = "x"'), "草稿只固化干净代表脚本");
}

// ============ 内网地址 fail-closed:内网坐标不入草稿 ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  seedEvents(stateDir, Array(3).fill('await fetch("http://10.1.2.3/api");\nreturn 1;'));
  await calls.every[0].job();
  ok(!existsSync(join(stateDir, "functions")) || readdirSync(join(stateDir, "functions")).length === 0, "内网地址命中:不产出草稿");
  const states = fnStates(stateDir);
  ok(states.length === 1 && states[0][1].status === "blocked" && states[0][1].reason.includes("private-ipv4"), "登记 blocked(private-ipv4)");
  ok(calls.logs.every((l) => !l.includes("10.1.2.3")), "日志不落内网地址");
}

// ============ 窗口/阈值可配:窗口外不计数、阈值门槛 ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 2, window_days: 1 });
  seedTickets(stateDir, [
    ticket("t1", "Rotate Api Token", nowIso(), REPORT(SCRIPT)),
    ticket("t2", "Rotate Api Token", nowIso(), REPORT(SCRIPT)),
    ticket("t3", "Rotate Api Token", oldIso(), REPORT(SCRIPT)),
    ticket("t4", "Rotate Api Token", oldIso(), REPORT(SCRIPT)),
  ]);
  await calls.every[0].job();
  const states = fnStates(stateDir);
  ok(states.length === 1 && states[0][1].count === 2, "窗口过滤:窗口外记录不计数(count=2)");
  ok(states[0][1].window_days === 1 && readdirSync(join(stateDir, "functions")).length === 1, "窗口内达阈值(min_occurrences=2)产草稿");
}
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 1 });
  seedTickets(stateDir, [
    ticket("t1", "Rotate Api Token", nowIso(), REPORT(SCRIPT)),
    ticket("t2", "Rotate Api Token", nowIso(), REPORT(SCRIPT)),
    ticket("t3", "Rotate Api Token", oldIso(), REPORT(SCRIPT)),
    ticket("t4", "Rotate Api Token", oldIso(), REPORT(SCRIPT)),
  ]);
  await calls.every[0].job();
  ok(fnStates(stateDir).length === 0, "阈值门槛:窗口内仅 2 次 < min_occurrences=3 → 不识别不登记");
  ok(!existsSync(join(stateDir, "functions")), "阈值不足零产出");
}

// ============ 仅工单标题聚类:识别登记但无 JS 脚本证据不产草稿 ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  seedTickets(stateDir, [
    ticket("t1", "Sync Wiki Digest", nowIso()),
    ticket("t2", "Sync Wiki Digest", nowIso()),
    ticket("t3", "Sync Wiki Digest", nowIso()),
  ]);
  await calls.every[0].job();
  const states = fnStates(stateDir);
  ok(states.length === 1 && states[0][1].status === "no-code", "重复标题识别入账(no-code)");
  ok(String(states[0][1].reason).includes("脚本证据"), "登记给出不产草稿的理由");
  ok(!existsSync(join(stateDir, "functions")) && calls.submit.length === 0, "无确定性脚本=不产草稿不回推");
  ok(calls.logs.some((l) => l.includes("无 JS 脚本证据")), "api.log 说明缺脚本证据");
}

// ============ 回推可配:notify:false 零回推;channel/target 拼接 + alias ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7, notify: false });
  seedTickets(stateDir, [
    ticket("t1", `Generate Release Notes "v1"`, nowIso(), REPORT(SCRIPT)),
    ticket("t2", `Generate Release Notes "v2"`, nowIso(), REPORT(SCRIPT)),
    ticket("t3", `Generate Release Notes "v3"`, nowIso(), REPORT(SCRIPT)),
  ]);
  await calls.every[0].job();
  ok(readdirSync(join(stateDir, "functions")).length === 1 && calls.submit.length === 0, "notify:false:照常产草稿但零回推");
}
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7, channel: "feishu", target: "oc_1", alias: "smith" });
  seedTickets(stateDir, [
    ticket("t1", `Generate Release Notes "v1"`, nowIso(), REPORT(SCRIPT)),
    ticket("t2", `Generate Release Notes "v2"`, nowIso(), REPORT(SCRIPT)),
    ticket("t3", `Generate Release Notes "v3"`, nowIso(), REPORT(SCRIPT)),
  ]);
  await calls.every[0].job();
  ok(calls.submit.length === 1 && calls.submit[0].channel === "feishu:oc_1", "回推渠道=<channel>:<target> 拼接");
  ok(calls.submit[0].alias === "smith", "回推 alias 取 config.alias");
}

// ============ 自定义 functions_dir(绝对路径):草稿落该处,状态文件在其旁 ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { functions_dir: join(stateDir, "assets", "fns"), interval_s: 600, timeout_ms: 45_000, min_occurrences: 3 });
  ok(calls.every[0].seconds === 600, "cron 节拍取 config.interval_s");
  seedEvents(stateDir, Array(3).fill('await fetch("https://api.example.com/v1/x");\nreturn 1;'));
  await calls.every[0].job();
  const fns = join(stateDir, "assets", "fns");
  const entries = readdirSync(fns);
  ok(entries.length === 1, "草稿落配置的 functions_dir");
  const name = entries[0];
  ok(existsSync(join(stateDir, "assets", `${name}.json`)), "状态文件=functions_dir 旁 <name>.json");
  const manifest = JSON.parse(readFileSync(join(fns, name, "function.json"), "utf8"));
  ok(JSON.stringify(manifest.allowHosts) === '["api.example.com"]', "最小 allowHosts=代码里观测到的公网 host");
  ok(manifest.timeoutMs === 45_000, "timeoutMs 取 config.timeout_ms");
  const asset = loadFunction(join(fns, name));
  ok(asset !== null && asset.issues.length === 0, `自定义目录草稿过 loadFunction 硬闸 issues.length===0${asset ? `(issues: ${asset.issues.join(";")})` : ""}`);
}

// ============ onStop 停摆 ============
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 3, window_days: 7 });
  calls.stops[0]();
  seedTickets(stateDir, [
    ticket("t1", `Generate Release Notes "v1"`, nowIso(), REPORT(SCRIPT)),
    ticket("t2", `Generate Release Notes "v2"`, nowIso(), REPORT(SCRIPT)),
    ticket("t3", `Generate Release Notes "v3"`, nowIso(), REPORT(SCRIPT)),
  ]);
  await calls.every[0].job();
  ok(!existsSync(join(stateDir, "functions")) && calls.submit.length === 0, "onStop 后 job 空转(零产出)");
}

finish();
