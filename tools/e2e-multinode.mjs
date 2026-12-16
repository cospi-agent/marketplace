#!/usr/bin/env node
// tools/e2e-multinode.mjs —— issue #7 发布验收:真实多进程多机联调(零外网)。
//
// 真实面(绝不进程内假两机):每台「机器」= 一个 node 子进程(tools/e2e-multinode-worker.mjs)+
// 独立 stateDir(即 git 工作树)+ 本地 bare 远端 + 127.0.0.1 真端口 + 真实 fetch/SSE + 真实内核 PluginHost。
// 场景:
//   ① 个人多机离线回归(离线分片/技能、恢复汇聚、importRecords 幂等、敏感路径全历史零入库、
//      同文件并发 merge --abort 双分支保留 + 每节点恰一张冲突工单)
//   ② team-overlay 公共工具下发 + 本地改写拒覆盖(漂移工单/账,本地文件字节不变)
//   ③ agent-mesh 跨进程协同(注册/心跳、SSE 断线重连 last_ack_id 补投不重复执行、tags 路由、
//      hop_count 超限与 person 越权 fail-closed、mesh_escalate 恰好一次、进程间零泄漏)
//   ④ only_on 脑裂防护(真实 PluginHost,only_on 不匹配 = 显式跳过、setup/cron 零执行)
// 输出:断言式每行 ok/FAIL,结尾汇总行(场景数/断言数);任何 FAIL 退出码 1;跑完清理全部临时资源。
// 契约:零外网;凭据全部运行期生成,零硬编码;cospi 检出只读(COSPI_ROOT,缺省 ~/Projects/cospi)。
import { execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const WORKER = join(ROOT, "tools", "e2e-multinode-worker.mjs");
const NODE_SYNC = join(ROOT, "plugins", "node-sync.ts");
const AGENT_MESH = join(ROOT, "plugins", "agent-mesh.ts");

// ── 断言账 ────────────────────────────────────────────────────────────────────
let fails = 0;
let asserts = 0;
let scenarios = 0;
const scenarioStats = [];
function scenario(title) {
  scenarios += 1;
  scenarioStats.push({ title, start: asserts, startFails: fails });
  console.log(`\n── ${title} ──`);
}
function ok(cond, msg) {
  asserts += 1;
  if (!cond) fails += 1;
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
}

// ── 小工具 ────────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 8000, step = 50) {
  const t0 = Date.now();
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await sleep(step);
  }
}
const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitAt = (cwd, args) =>
  execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@cospi.local", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function makeRemote(root, name) {
  const remote = join(root, name);
  execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "pipe" });
  return remote;
}
function put(base, rel, content) {
  const f = join(base, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, content);
}
/** 某节点分片目录下全部 JSONL 行(跨日期文件)。 */
function shardLines(stateDir, nodeId) {
  const dir = join(stateDir, "sync", "nodes", nodeId);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith(".jsonl")) continue;
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) if (line.trim()) out.push(line);
  }
  return out;
}
const fact = (origin_node, entity_type, entity_id, seq, payload) => ({
  origin_node,
  entity_type,
  entity_id,
  seq,
  ts: new Date().toISOString(),
  payload,
});

// ── 子进程面(fork + IPC RPC) ────────────────────────────────────────────────
const children = [];
function spawnWorker(args, env = {}) {
  const child = fork(WORKER, [JSON.stringify(args)], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  children.push(child);
  const pending = new Map();
  let seq = 0;
  let readyResolve;
  let readyReject;
  const ready = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  const timer = setTimeout(() => readyReject(new Error(`worker(${args.kind}/${args.nodeId ?? ""}) 启动超时`)), 30_000);
  child.on("message", (m) => {
    if (m?.type === "ready") {
      clearTimeout(timer);
      readyResolve(m);
      return;
    }
    if (m?.id != null && pending.has(m.id)) {
      const { resolve, timer: t } = pending.get(m.id);
      clearTimeout(t);
      pending.delete(m.id);
      resolve(m);
    }
  });
  child.on("error", (e) => {
    clearTimeout(timer);
    readyReject(e);
  });
  const call = (msg, timeoutMs = 90_000) =>
    new Promise((resolve) => {
      const id = ++seq;
      const timer2 = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, timeout: true, error: `rpc 超时: ${msg.cmd}` });
      }, timeoutMs);
      pending.set(id, { resolve, timer: timer2 });
      child.send({ id, ...msg });
    });
  return { child, ready, call };
}

// ── 主流程 ────────────────────────────────────────────────────────────────────
const tmpRoot = mkdtempSync(join(tmpdir(), "cospi-e2e-multinode-"));
const fakeHome = join(tmpRoot, "fake-home"); // 空 HOME:git 不吃操作者 ~/.gitconfig,联调结果确定
mkdirSync(fakeHome);
const HOME_ENV = { HOME: fakeHome };
const SECRET_MARK = `sk-e2e-${randomUUID()}`; // ① 脱敏/全历史零泄漏标记(运行期生成)
const DAEMON_MARK = `daemon-secret-${randomUUID()}`; // ③ 进程间零泄漏标记
const SENSITIVE = ["cospi.db", "cospi.db-wal", ".env", ".env.local", "daemon.secret", "runtime/tmp/x.txt", "workers/w.ts"];

try {
  // ═════════════════════════════════════════════════════════════════════════
  // ① 个人多机离线回归(两个真实 node 子进程 + 本地 bare git)
  // ═════════════════════════════════════════════════════════════════════════
  scenario("① 个人多机离线回归(两真实 node 子进程 + 本地 bare git)");
  {
    const remote = makeRemote(tmpRoot, "remote-1.git");
    const pState = join(tmpRoot, "n1-primary");
    const sState = join(tmpRoot, "n1-satellite");
    mkdirSync(pState);
    mkdirSync(sState);
    const mk = (nodeId, role, stateDir, config) =>
      spawnWorker({ kind: "sync", nodeId, role, stateDir, pluginPath: NODE_SYNC, secrets: [SECRET_MARK], config }, HOME_ENV);
    const P = await mk("primary-1", "primary", pState, { mode: "personal", remote, interval_s: 60 });
    const S = await mk("sat-1", "satellite", sState, { mode: "personal", remote, interval_s: 60, alias: "runner" });
    ok(P.ready.then((r) => r.every?.[0]) && S.ready.then((r) => r.every?.[0]), "两个 node-sync 子进程就绪(cron 周期登记)");
    ok((await P.ready).every[0] === 60 && (await S.ready).every[0] === 60, "cron 周期=interval_s(显式 60)");

    // 基线:primary 先推 main,satellite 建分支即取到基线 + 首轮导入 primary 事实
    put(pState, "skills/base.md", "base v0\n");
    await P.call({ cmd: "facts", facts: [fact("primary-1", "ticket", "t-1", 1, { title: "工单一" }), fact("primary-1", "note", "n-1", 2, { title: "笔记", body: `primary 笔记正文 ${SECRET_MARK}` })] });
    await P.call({ cmd: "round" });
    await S.call({ cmd: "facts", facts: [fact("sat-1", "archive", "a-1", 1, { title: "归档", body: "satellite 归档正文" })] });
    const sRound1 = await S.call({ cmd: "round" });
    ok(existsSync(join(sState, "skills", "base.md")), "satellite 建分支即取到远端基线文件");
    ok(sRound1.importStats.imported === 2, "satellite 首轮导入 primary 事实 2 条(importRecords)");
    ok(
      sRound1.upserts.some((u) => u.repo === "node-sync" && u.path === "primary-1/n-1" && u.acl?.public === true && u.body.includes("primary 笔记正文")),
      "knowledge:笔记类事实进 wiki 索引(repo=node-sync、acl public)",
    );

    // 离线(远端改名 = 不可达):两侧各自落盘新 skill + 新事实分片;敏感文件剔除告警
    renameSync(remote, `${remote}.off`);
    await S.call({ cmd: "facts", facts: [fact("sat-1", "ticket", "t-9", 2, { title: "satellite 新事实" })] });
    put(sState, "skills/sat-skill.md", "satellite skill\n");
    await S.call({ cmd: "round" });
    for (const f of SENSITIVE) put(sState, f, `sensitive ${SECRET_MARK}\n`);
    const sOffline = await S.call({ cmd: "round" });
    put(pState, "skills/prim-skill.md", "primary skill\n");
    await P.call({ cmd: "facts", facts: [fact("primary-1", "event", "ev-9", 3, { kind: "x" })] });
    for (const f of SENSITIVE) put(pState, f, `sensitive ${SECRET_MARK}\n`);
    const pOffline = await P.call({ cmd: "round" });
    ok(
      pOffline.logs.some((l) => l.includes("git fetch 失败")) && pOffline.logs.some((l) => l.includes("git push")),
      "离线:fetch/push 失败只告警,本地照常落盘不抛",
    );
    ok(
      sOffline.logs.some((l) => l.includes("安全红线") && l.includes("cospi.db")) && pOffline.logs.some((l) => l.includes("安全红线") && l.includes("daemon.secret")),
      "安全红线:敏感路径剔除入库并 api.log 告警(双侧)",
    );

    // 恢复联网 → 自动拉回:双侧 skill/事实汇聚
    renameSync(`${remote}.off`, remote);
    for (const w of [S, P, S, P, S]) await w.call({ cmd: "round" });
    const pConv = await P.call({ cmd: "round" });
    const sConv = await S.call({ cmd: "round" });
    for (const [label, st] of [
      ["primary", pState],
      ["satellite", sState],
    ]) {
      ok(
        existsSync(join(st, "skills", "base.md")) && existsSync(join(st, "skills", "prim-skill.md")) && existsSync(join(st, "skills", "sat-skill.md")),
        `${label}: 双侧新增 skill 汇聚(零丢失)`,
      );
      ok(shardLines(st, "primary-1").length === 3 && shardLines(st, "sat-1").length === 2, `${label}: 双侧事实分片汇聚(p 3 行 / s 2 行)`);
    }
    ok(
      pConv.upserts.some((u) => u.path === "sat-1/a-1" && u.acl?.public === true && u.body.includes("satellite 归档正文")),
      "knowledge:归档类事实反向汇聚入 wiki",
    );

    // 重复同步严格幂等:分片零重复追加、importRecords 零重复、wiki/工单零重复
    const snap = async (w) => {
      const r = await w.call({ cmd: "round" });
      return {
        r,
        lines: shardLines(pState, "primary-1").length + shardLines(pState, "sat-1").length,
      };
    };
    const beforeP = await snap(P);
    const beforeS = await snap(S);
    for (const w of [P, S, P, S]) await w.call({ cmd: "round" });
    const afterP = await snap(P);
    const afterS = await snap(S);
    ok(afterP.lines === beforeP.lines && afterS.lines === beforeS.lines, "重复同步:事实分片零重复追加");
    ok(
      afterP.r.importStats.imported === beforeP.r.importStats.imported && afterS.r.importStats.imported === beforeS.r.importStats.imported,
      "重复同步:importRecords 零重复导入(重复轮次零新增)",
    );
    ok(afterP.r.importStats.duplicates === 0 && afterS.r.importStats.duplicates === 0, "重复同步:零重复幂等键(内核口径零冲突)");
    ok(afterP.r.upserts.length === beforeP.r.upserts.length && afterS.r.upserts.length === beforeS.r.upserts.length, "重复同步:wiki upsert 零重复");
    ok(afterP.r.submits.length === beforeP.r.submits.length && afterS.r.submits.length === beforeS.r.submits.length, "重复同步:零多余工单");
    const keys = [...sConv.importedKeys, ...pConv.importedKeys];
    ok(new Set(keys).size === keys.length && keys.length === 5, "导入幂等键唯一((origin_node,entity_type,entity_id,seq) 共 5 条)");

    // 安全红线:敏感路径/明文凭据绝不进 git(全历史 grep)
    for (const [label, st] of [
      ["primary", pState],
      ["satellite", sState],
    ]) {
      const tracked = git(st, ["ls-files"]).split("\n");
      ok(SENSITIVE.every((f) => !tracked.includes(f)), `${label}: cospi.db*/.env*/daemon.secret/runtime/tmp//workers/ 不进 git 索引`);
      const hist = git(st, ["log", "--all", "--name-only", "--pretty=format:"]).split("\n");
      ok(SENSITIVE.every((f) => !hist.includes(f)), `${label}: git 全历史零敏感路径(log --all --name-only)`);
      ok(!git(st, ["log", "--all", "-p", "--pretty=format:"]).includes(SECRET_MARK), `${label}: git 全历史零明文凭据(log --all -p)`);
    }
    const pShard = shardLines(pState, "primary-1").join("\n");
    ok(!pShard.includes(SECRET_MARK) && pShard.includes("[REDACTED]"), "JSONL 事实导出脱敏(无明文,含 [REDACTED])");

    // 同文件并发改动:merge --abort 双分支保留 + 每节点恰一张冲突工单
    const remote2 = makeRemote(tmpRoot, "remote-2.git");
    const p2State = join(tmpRoot, "n2-primary");
    const s2State = join(tmpRoot, "n2-satellite");
    mkdirSync(p2State);
    mkdirSync(s2State);
    const P2 = await mk("primary-2", "primary", p2State, { mode: "personal", remote: remote2, interval_s: 60 });
    const S2 = await mk("sat-2", "satellite", s2State, { mode: "personal", remote: remote2, interval_s: 60, alias: "runner" });
    put(p2State, "skills/shared.md", "v0\n");
    await P2.call({ cmd: "round" });
    await S2.call({ cmd: "round" });
    ok(git(s2State, ["show", "origin/main:skills/shared.md"]) === "v0", "并发场景基线同步到 satellite");
    renameSync(remote2, `${remote2}.off`);
    put(s2State, "skills/shared.md", "satellite 版\n");
    await S2.call({ cmd: "round" });
    put(p2State, "skills/shared.md", "primary 版\n");
    await P2.call({ cmd: "round" });
    renameSync(`${remote2}.off`, remote2);
    await P2.call({ cmd: "round" });
    const s2Round = await S2.call({ cmd: "round" });
    await S2.call({ cmd: "round" });
    await S2.call({ cmd: "round" });
    const p2Round = await P2.call({ cmd: "round" });
    await P2.call({ cmd: "round" });
    const sTickets = s2Round.submits.filter((x) => x.channel === "cron:node-sync");
    ok(sTickets.length === 1, "冲突工单恰一张(重复同步幂等,零重复派单)");
    const st0 = sTickets[0] ?? {};
    ok(
      (st0.text ?? "").includes("skills/shared.md") && (st0.text ?? "").includes("device/sat-2") && (st0.text ?? "").includes("main"),
      "工单 text 含冲突文件清单与双分支名",
    );
    ok(st0.alias === "runner" && (st0.origin ?? "").startsWith("node-sync:conflict:"), "工单 alias 可配 + origin 溯源键");
    ok(readFileSync(join(s2State, "skills", "shared.md"), "utf8").trim() === "satellite 版", "merge --abort:不覆盖任何一方(satellite 本地稿原样)");
    ok(git(s2State, ["show", "origin/main:skills/shared.md"]) === "primary 版", "merge --abort:不覆盖任何一方(main 分支稿原样)");
    const heads = git(remote2, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n");
    ok(heads.includes("main") && heads.includes("device/sat-2"), "merge --abort 后双分支保留在远端");
    const pTickets = p2Round.submits.filter((x) => x.channel === "cron:node-sync");
    ok(pTickets.length === 1, "primary 同一冲突同样恰一张(节点内幂等)");
    ok(readFileSync(join(p2State, "skills", "shared.md"), "utf8").trim() === "primary 版", "primary 本地稿亦未被覆盖");
    ok(
      git(remote2, ["show", "main:skills/shared.md"]) === "primary 版" && git(remote2, ["show", "device/sat-2:skills/shared.md"]) === "satellite 版",
      "双分支各自保留各自版本(远端 main/device/sat-2 无人被覆盖)",
    );

    for (const w of [P, S, P2, S2]) await w.call({ cmd: "stop" });
  }

  // ═════════════════════════════════════════════════════════════════════════
  // ② team-overlay:公共工具下发 + 本地改写保护
  // ═════════════════════════════════════════════════════════════════════════
  scenario("② team-overlay:公共文件下发 + 本地改写拒覆盖");
  {
    const remote = makeRemote(tmpRoot, "remote-3.git");
    const team = join(tmpRoot, "team-src");
    mkdirSync(team);
    gitAt(team, ["clone", remote, team]);
    gitAt(team, ["checkout", "-b", "main"]);
    put(team, "skills/team-skill.md", "v1\n");
    put(team, "skills/other.md", "o1\n");
    put(team, "secrets/nope.md", "not distributed\n");
    gitAt(team, ["add", "-A"]);
    gitAt(team, ["commit", "-m", "seed"]);
    gitAt(team, ["push", "origin", "main"]);

    const ovState = join(tmpRoot, "n3-overlay");
    mkdirSync(ovState);
    const OV = await spawnWorker(
      { kind: "sync", nodeId: "sat-ov", role: "satellite", stateDir: ovState, pluginPath: NODE_SYNC, secrets: [], config: { mode: "team-overlay", remote, overlay_paths: ["skills/"], interval_s: 60 } },
      HOME_ENV,
    );
    const r1 = await OV.call({ cmd: "round" });
    ok(readFileSync(join(ovState, "skills", "team-skill.md"), "utf8") === "v1\n", "公共 skill 自动下发到子节点");
    ok(existsSync(join(ovState, "skills", "other.md")), "白名单内文件全部下发");
    ok(!existsSync(join(ovState, "secrets", "nope.md")), "白名单外文件绝不下发");
    const managed = JSON.parse(readFileSync(join(ovState, "config", "managed.json"), "utf8"));
    ok(/^[0-9a-f]{64}$/.test(managed.files["skills/team-skill.md"]), "受管基线 hash 记入 config/managed.json(M16 语义)");
    ok(r1.submits.length === 0, "基线一致:零漂移工单");

    // 远端更新(基线未被改写)→ 自动下发升级
    put(team, "skills/team-skill.md", "v2\n");
    gitAt(team, ["add", "-A"]);
    gitAt(team, ["commit", "-m", "v2"]);
    gitAt(team, ["push"]);
    await OV.call({ cmd: "round" });
    ok(readFileSync(join(ovState, "skills", "team-skill.md"), "utf8") === "v2\n", "远端更新自动下发(基线一致→覆盖升级)");

    // 本地手工改写 → 拒绝静默覆盖 + 漂移工单/日志/账;同轮远端新增文件照常下发
    put(ovState, "skills/team-skill.md", "手工改写 v3\n");
    put(ovState, "skills/mine.md", "本地自有\n");
    put(team, "skills/team-skill.md", "v4\n");
    put(team, "skills/fresh.md", "新文件\n");
    gitAt(team, ["add", "-A"]);
    gitAt(team, ["commit", "-m", "v4 + fresh"]);
    gitAt(team, ["push"]);
    const r2 = await OV.call({ cmd: "round" });
    await OV.call({ cmd: "round" });
    ok(readFileSync(join(ovState, "skills", "team-skill.md"), "utf8") === "手工改写 v3\n", "本地改写:拒绝静默覆盖(本地文件字节不变)");
    ok(readFileSync(join(ovState, "skills", "fresh.md"), "utf8") === "新文件\n", "漂移期间远端新增文件照常下发(只挡被改写的)");
    const drift = r2.submits.filter((x) => x.channel === "cron:node-sync");
    ok(drift.length === 1, "漂移报告工单恰一张(重复同步幂等)");
    ok((drift[0]?.text ?? "").includes("skills/team-skill.md") && (drift[0]?.text ?? "").includes("绝不覆盖"), "漂移工单=只读报告(含路径与绝不覆盖声明)");
    ok(r2.logs.some((l) => l.includes("team-skill.md") && l.includes("警告")), "漂移 api.log 警告");
    const st = JSON.parse(readFileSync(join(ovState, "sync", "nodes", "sat-ov", "state.json"), "utf8"));
    ok(!!st.drift?.["skills/team-skill.md"]?.sig, "状态文件落漂移账");
    ok(readFileSync(join(ovState, "skills", "mine.md"), "utf8") === "本地自有\n", "绝不删除/改写本地自有文件");
    await OV.call({ cmd: "stop" });
  }

  // ═════════════════════════════════════════════════════════════════════════
  // ③ agent-mesh 跨进程真实网络(Hub 子进程真端口 + 两个 Node 子进程真 fetch/SSE)
  // ═════════════════════════════════════════════════════════════════════════
  scenario("③ agent-mesh 跨进程协同(真回环端口 + 真 fetch/SSE)");
  {
    const tokA = `tok-${randomUUID()}`;
    const tokB = `tok-${randomUUID()}`;
    const meshEnv = { COSPI_E2E_DAEMON_SECRET: DAEMON_MARK };
    const hubState = join(tmpRoot, "mesh-hub");
    const aState = join(tmpRoot, "mesh-node-a");
    const bState = join(tmpRoot, "mesh-node-b");
    for (const d of [hubState, aState, bState]) mkdirSync(d);
    const HUB = await spawnWorker(
      {
        kind: "mesh",
        mode: "hub",
        nodeId: "hub-1",
        stateDir: hubState,
        pluginPath: AGENT_MESH,
        heartbeatS: 2,
        maxHops: 3,
        nodes: { "node-a": { token: tokA, allowed_tags: ["gpu", "ci"] }, "node-b": { token: tokB, allowed_tags: ["cpu"] } },
      },
      meshEnv,
    );
    const hubReady = await HUB.ready;
    ok(
      hubReady.httpPaths.includes("POST register") && hubReady.httpPaths.includes("GET stream") && hubReady.httpPaths.includes("POST reply"),
      "Hub 三端点挂载(register/stream/reply)",
    );
    const hubUrl = `http://127.0.0.1:${hubReady.port}/v1/plugin/agent-mesh-hub`;
    const mkNode = (nodeId, stateDir, token, tags, allowPersons) =>
      spawnWorker({ kind: "mesh", mode: "node", nodeId, stateDir, pluginPath: AGENT_MESH, hubUrl, token, tags, allowPersons, heartbeatS: 2, maxHops: 1 }, meshEnv);
    const A = await mkNode("node-a", aState, tokA, ["gpu", "ci"], ["alice", "bob"]);
    const B = await mkNode("node-b", bState, tokB, ["cpu"], ["alice"]);
    await A.ready;
    await B.ready;

    const hubStatus = async () => (await HUB.call({ cmd: "status" }));
    const nodeStatus = async (w) => (await w.call({ cmd: "status" }));
    const ticketCount = (st, origin) => st.submits.filter((s) => s.origin === origin).length;

    // 注册/心跳
    const registered = await waitFor(async () => {
      const s = await hubStatus();
      return s.status?.nodes?.["node-a"]?.tags?.includes("gpu") && s.status?.nodes?.["node-b"]?.tags?.includes("cpu") && s.conns.some((c) => c.nodeId === "node-a" && !c.closed) && s.conns.some((c) => c.nodeId === "node-b" && !c.closed) ? s : null;
    });
    ok(!!registered, "Node 启动即注册(身份/标签上墙 + SSE 长连接在册)");
    await A.call({ cmd: "beat" });
    const beat = await waitFor(async () => {
      const s = await hubStatus();
      return s.status?.digests?.some((d) => d.node_id === "node-a" && d.beat >= 1) ? s : null;
    });
    ok(!!beat, "心跳摘要上行(mesh_digest → Hub 登记 beat/slots_free)");

    // 委派辅助(Hub 真实 stage.changed → mesh_dispatch 效果 → tags 路由)
    const dispatch = (ticket, envelope, { tags, person, prompt, hop }) =>
      HUB.call({ cmd: "event", type: "stage.changed", subject: `ticket:${ticket}`, data: { stage: "queued", mesh: { envelope_id: envelope, target_tags: tags, person, prompt, hop_count: hop } } });

    // 按 tags 路由
    await dispatch("T1", "env-T1", { tags: ["gpu"], person: "alice", prompt: "gpu 任务" });
    await dispatch("T2", "env-T2", { tags: ["cpu"], person: "alice", prompt: "cpu 任务" });
    const routed = await waitFor(async () => {
      const a = await nodeStatus(A);
      const b = await nodeStatus(B);
      return ticketCount(a, "env-T1") === 1 && ticketCount(b, "env-T2") === 1 ? { a, b } : null;
    });
    ok(!!routed, "tags 路由:gpu 单投 node-a、cpu 单投 node-b");
    ok(ticketCount(routed?.a ?? {}, "env-T2") === 0, "tags 路由:不匹配节点不收(node-a 无 cpu 单)");
    ok(ticketCount(routed?.b ?? {}, "env-T1") === 0, "tags 路由:不匹配节点不收(node-b 无 gpu 单)");

    // hop_count 超限:Hub 拒绝创建(fail-closed)
    await dispatch("T3", "env-T3", { tags: ["gpu"], person: "alice", prompt: "hop 超限", hop: 99 });
    const hubAfterHop = await hubStatus();
    ok(hubAfterHop.logs.some((l) => l.includes("拒绝创建") && l.includes("max_hops")), "hop_count 超限:Hub 拒绝创建委派(fail-closed)");
    ok(!JSON.stringify(hubAfterHop.effects).includes("env-T3"), "hop_count 超限:零委派效果入队");

    // hop_count 超限:Node 拒绝执行(fail-closed)
    await dispatch("T4", "env-T4", { tags: ["gpu"], person: "alice", prompt: "node 侧超限", hop: 2 });
    const nodeHop = await waitFor(async () => {
      const a = await nodeStatus(A);
      return a.logs.some((l) => l.includes("env-T4") && l.includes("拒绝执行")) ? a : null;
    });
    ok(!!nodeHop, "hop_count 超限:Node 拒绝执行(防环审计,fail-closed)");
    ok(ticketCount(nodeHop ?? {}, "env-T4") === 0, "hop_count 超限:Node 零建票");

    // person 越权:拒绝执行 + 拒绝回执
    await dispatch("T5", "env-T5", { tags: ["gpu"], person: "mallory", prompt: "越权任务" });
    const denied = await waitFor(async () => {
      const s = await hubStatus();
      return s.posts.some((p) => p.path === "reply" && p.body.includes("env-T5") && p.body.includes('"denied":true')) ? s : null;
    });
    ok(!!denied, "person 越权:Node 拒绝执行并回 mesh_escalate 拒绝回执");
    const aAfterDeny = await nodeStatus(A);
    ok(ticketCount(aAfterDeny, "env-T5") === 0, "person 越权:零本地工单(绝不因来自主节点跳过本地授权)");

    // mesh_escalate 恰好一次(节点 once 键 + Hub 重放表双层去重)
    await dispatch("T6", "env-T6", { tags: ["gpu"], person: "alice", prompt: "需要协助的活" });
    const t6 = await waitFor(async () => {
      const a = await nodeStatus(A);
      return a.submits.find((s) => s.origin === "env-T6") ?? null;
    });
    ok(!!t6, "委派落地:node-a 按 envelope 建本地工单");
    for (let i = 0; i < 2; i++) {
      await A.call({ cmd: "event", type: "stage.changed", subject: `ticket:${t6?.ticketId}`, data: { stage: "queued", escalate: { text: "需要协助" } } });
    }
    const escalated = await waitFor(async () => {
      const s = await hubStatus();
      return s.triggers.some((t) => t.key === "mesh_escalate:env-T6") ? s : null;
    });
    const escPosts = (escalated?.posts ?? []).filter((p) => p.path === "reply" && p.body.includes("mesh_escalate") && p.body.includes("env-T6"));
    ok(escPosts.length === 1, "mesh_escalate 恰好一次(节点重复事件只上行一次,once 键去重)");
    ok((escalated?.triggers ?? []).filter((t) => t.key === "mesh_escalate:env-T6").length === 1, "mesh_escalate 恰好一次(Hub api.trigger 同 key 恰一次)");
    // 网络级重放(同 envelope 重复 POST /reply)→ Hub 重放表吞掉,不重复升级
    const replay = await fetch(`${hubUrl}/reply`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
      body: JSON.stringify({ node_id: "node-a", ts: new Date().toISOString(), kind: "mesh_escalate", envelope_id: "env-T6", text: "重放", person: "alice", denied: false }),
    });
    const replayBody = await replay.json();
    ok(replayBody.deduped === true, "mesh_escalate 重放:Hub 端 replay 表去重(deduped)");
    const hubAfterReplay = await hubStatus();
    ok(hubAfterReplay.triggers.filter((t) => t.key === "mesh_escalate:env-T6").length === 1, "mesh_escalate 重放后仍恰好一次(trigger 零新增)");

    // SSE 断线 → 重连 → last_ack_id 补投(断线期间积压信封补投且不重复执行)
    await dispatch("T7", "env-T7", { tags: ["gpu"], person: "alice", prompt: "断线前一单" });
    const t7 = await waitFor(async () => {
      const a = await nodeStatus(A);
      return ticketCount(a, "env-T7") === 1 ? a : null;
    });
    ok(!!t7, "断线前信封已执行(env-T7)");
    // 单命令内:掐断连接 + 入队两封(节点 500ms 退避内必走 last_ack_id 补投)
    await HUB.call({
      cmd: "drop",
      nodeId: "node-a",
      events: [
        { type: "stage.changed", subject: "ticket:T8", data: { stage: "queued", mesh: { envelope_id: "env-T8", target_tags: ["gpu"], person: "alice", prompt: "积压一" } } },
        { type: "stage.changed", subject: "ticket:T9", data: { stage: "queued", mesh: { envelope_id: "env-T9", target_tags: ["gpu"], person: "alice", prompt: "积压二" } } },
      ],
    });
    const backlog = await waitFor(async () => {
      const a = await nodeStatus(A);
      return ticketCount(a, "env-T8") === 1 && ticketCount(a, "env-T9") === 1 ? a : null;
    });
    ok(!!backlog, "断线期间积压信封补投执行(env-T8/env-T9 各一张本地工单)");
    const hubReconnect = await hubStatus();
    const aConns = hubReconnect.conns.filter((c) => c.nodeId === "node-a");
    ok(aConns.length >= 2, "SSE 断线后自动重连(新连接建立)");
    const lastConn = aConns[aConns.length - 1] ?? {};
    ok(lastConn.url.includes("last_ack_id=env-T7"), "重连携带 last_ack_id=env-T7(断点续传协议生效)");
    ok(lastConn.frames.includes("env-T8") && lastConn.frames.includes("env-T9"), "补投帧经重连通道送达(新连接帧含积压信封)");
    ok(ticketCount(backlog ?? {}, "env-T8") === 1 && ticketCount(backlog ?? {}, "env-T9") === 1, "补投不重复执行(每信封恰一张本地工单)");
    // 重放已执行信封:seen 幂等零重复建票
    await HUB.call({ cmd: "redispatch", payload: { envelope_id: "env-T8", target_tags: ["gpu"], ticket_id: "T8", person: "alice", prompt: "积压一", hop_count: 1 } });
    await sleep(300);
    const afterReplay = await nodeStatus(A);
    ok(ticketCount(afterReplay, "env-T8") === 1, "重放已执行信封零重复建票(seen 幂等)");

    // 终态汇总断言(负例防迟到投递翻案)
    const aFinal = await nodeStatus(A);
    const bFinal = await nodeStatus(B);
    ok(ticketCount(aFinal, "env-T3") === 0 && ticketCount(aFinal, "env-T4") === 0 && ticketCount(aFinal, "env-T5") === 0, "负例终审:T3/T4/T5 全程零建票");
    ok(ticketCount(bFinal, "env-T1") === 0 && ticketCount(bFinal, "env-T3") === 0, "负例终审:node-b 全程只收 cpu 单");

    // 两进程间零泄漏:daemon.secret / env_kv / 明文令牌绝不进信封与回执
    const hubFinal = await hubStatus();
    const allText = [
      ...hubFinal.posts.map((p) => p.body),
      ...hubFinal.conns.map((c) => c.frames),
      JSON.stringify(hubFinal.status ?? {}),
      JSON.stringify(aFinal),
      JSON.stringify(bFinal),
    ].join("\n");
    ok(aFinal.hasEnvMark && bFinal.hasEnvMark && hubFinal.hasEnvMark, "双进程 env 携带 daemon.secret 标记(泄漏断言非空)");
    ok(!allText.includes(DAEMON_MARK), "进程间零泄漏:信封/回执/状态不含 daemon.secret");
    ok(!allText.includes("env_kv") && !allText.includes("daemon.secret"), "进程间零泄漏:零 env_kv/daemon.secret 字段");
    ok(!allText.includes(tokA) && !allText.includes(tokB), "令牌只走 Authorization 头(载荷零明文)");
    const reg = hubFinal.posts.find((p) => p.path === "register" && p.body.includes("node-a"));
    const regKeys = Object.keys(JSON.parse(reg?.body ?? "{}")).sort().join(",");
    ok(regKeys === "node_id,role,slots_free,tags,version", `注册载荷字段白名单(node_id/role/tags/slots_free/version):${regKeys}`);

    for (const w of [A, B, HUB]) await w.call({ cmd: "stop" });
  }

  // ═════════════════════════════════════════════════════════════════════════
  // ④ only_on 脑裂防护(真实内核 PluginHost + 双探针)
  // ═════════════════════════════════════════════════════════════════════════
  scenario("④ only_on 脑裂防护(真实 PluginHost,satellite 节点)");
  {
    const cospiRoot = resolve(process.env.COSPI_ROOT ?? join(homedir(), "Projects", "cospi"));
    ok(existsSync(join(cospiRoot, "packages/plugin/src/index.ts")), `cospi 检出可用(COSPI_ROOT=${cospiRoot})`);
    const hostState = join(tmpRoot, "host-state");
    mkdirSync(hostState);
    const H = await spawnWorker({ kind: "host", cospiRoot, stateDir: hostState, nodeId: "sat-e2e", role: "satellite" }, HOME_ENV);
    const r = await H.ready;
    ok(!r.error, `真实 PluginHost 装载贯通${r.error ? `(${r.error})` : ""}`);
    ok(
      r.logs?.some((l) => l.includes("skipped(only_on=primary") && l.includes("role=satellite")),
      "only_on 不匹配:装载日志 skipped(only_on=primary,本节点 role=satellite)",
    );
    ok(!r.onlyRan, "only_on 不匹配:setup 未执行(锚点文件不存在,cron 不双跑)");
    ok(!(r.cronNames ?? []).some((n) => n.startsWith("probe-only")), "only_on 不匹配:plugin_cron 零登记(cron 不双跑)");
    ok(r.controlRan && r.logs?.some((l) => l.includes("ext probe-control: loaded")), "对照插件正常装载(装载门本身在工作)");
    ok(!r.logs?.some((l) => l.includes("ext probe-only: loaded")), "only_on 条目零装载成功记录");
  }
} catch (e) {
  ok(false, `验收脚本异常:${e instanceof Error ? e.stack ?? e.message : e}`);
} finally {
  for (const c of children) {
    try {
      if (c.connected) c.disconnect();
      c.kill();
    } catch {
      /* 已退出 */
    }
  }
  rmSync(tmpRoot, { recursive: true, force: true });
}

// ── 汇总 ──────────────────────────────────────────────────────────────────────
const perScenario = scenarioStats.map((s, i) => {
  const next = scenarioStats[i + 1];
  return { title: s.title, count: (next ? next.start : asserts) - s.start };
});
console.log(`汇总:场景 ${scenarios},断言 ${asserts},FAIL ${fails};临时资源已清理(${tmpRoot})`);
for (const s of perScenario) console.log(`  - ${s.title}:${s.count} 项`);
process.exit(fails ? 1 : 0);
