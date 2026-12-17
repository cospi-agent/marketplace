// node-sync 测试:真实本地 git + 临时 bare 远端,零外网、零 COSPI_ROOT,独立跑(`node test/node-sync.mjs`)。
// 覆盖 issue #4 验收四条:
//   ① 离线回归零冲突:双侧分片/文件均汇聚,重复同步严格幂等(importRecords 不重复导入、分片不重复追加)
//   ② 同文件并发冲突保护:不覆盖任何一方、merge --abort 双分支保留、冲突工单幂等恰一张
//   ③ team-overlay 下发:公共 skill 自动下发;用户改写(基线 hash 不符)拒绝静默覆盖 + 漂移工单/日志/账
//   ④ 安全红线:sk- 事实脱敏(upsert/body/JSONL 无明文、git 历史零泄漏);cospi.db*/.env* 等绝不进 git
// 另测:配置 fail-fast、api.node/api.sync 缺失装载即抛、cron 周期=interval_s、内核真源双形状兼容、
//      sync_facts=false 不导事实、终态票/漂移事件节流即时同步、onStop 干净退出。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeApi, ok, finish, emitEvent } from "./harness.mjs";

const { default: setup } = await import("../plugins/node-sync.ts");

const GID = ["-c", "user.name=node-sync-test", "-c", "user.email=ns@cospi.local"];
const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitInit = (cwd, args) => execFileSync("git", [...GID, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (stateDir, rel, content) => {
  const f = join(stateDir, rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, content);
};

/** 临时 bare 远端(模拟设备间共享仓)。 */
function makeRemote() {
  const remote = join(mkdtempSync(join(tmpdir(), "ns-remote-")), "remote.git");
  execFileSync("git", ["init", "--bare", "-b", "main", remote], { stdio: "pipe" });
  return remote;
}

/** 一个节点:harness api + 自挂 api.node/api.sync(带调用记录)。shape="kernel" 走内核真源形状。 */
function makeNode({ id, role, remote, secrets = [], facts = [], shape = "issue" }) {
  const { api, calls, stateDir } = makeApi({ secrets, env: { GIT_TOKEN: undefined } });
  const syncCalls = { exportDelta: [], importRecords: [] };
  const pool = facts.slice();
  api.node = shape === "kernel" ? { id, role } : { node_id: id, role };
  api.sync =
    shape === "kernel"
      ? {
          // core.SyncStore 形状:exportDelta(cursor?)→SyncDelta{records,cursor,node};importRecords→{imported,duplicates}
          exportDelta(cursor) {
            syncCalls.exportDelta.push(cursor);
            const after = cursor?.tickets ?? 0;
            const records = pool.filter((r) => r.seq > after);
            return {
              records,
              cursor: { tickets: records.length ? Math.max(...records.map((r) => r.seq)) : after, messages: 0, events: 0, ledger: 0 },
              node: id,
            };
          },
          importRecords(records) {
            syncCalls.importRecords.push(records.map((r) => ({ ...r })));
            return { imported: records.length, duplicates: 0 };
          },
        }
      : {
          // issue #52 契约稿形状:exportDelta(cursor)→{records,next_cursor};importRecords→{ok,imported}
          exportDelta(cursor) {
            syncCalls.exportDelta.push(cursor);
            const after = cursor == null ? 0 : Number(cursor);
            const records = pool.filter((r) => r.seq > after);
            return {
              records,
              next_cursor: String(records.length ? Math.max(...records.map((r) => r.seq)) : after),
            };
          },
          importRecords(records) {
            syncCalls.importRecords.push(records.map((r) => ({ ...r })));
            return { ok: true, imported: records.length };
          },
        };
  return {
    id,
    api,
    calls,
    stateDir,
    syncCalls,
    addFacts(recs) {
      pool.push(...recs);
    },
    job: () => calls.every[0].job(),
  };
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

function expectThrow(fn, re, msg) {
  let err = null;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  ok(!!err && re.test(String(err?.message ?? "")), msg);
}

const fact = (origin_node, entity_type, entity_id, seq, payload) => ({
  origin_node,
  entity_type,
  entity_id,
  seq,
  ts: new Date().toISOString(),
  payload,
});

// ── fail-fast:配置与内核原语 ─────────────────────────────────────────────────
{
  const withPrim = () => {
    const a = makeApi({ env: { GIT_TOKEN: undefined } });
    a.api.node = { node_id: "x1", role: "primary" };
    a.api.sync = { exportDelta: () => ({ records: [], next_cursor: "" }), importRecords: () => ({ ok: true, imported: 0 }) };
    return a.api;
  };
  expectThrow(() => setup(withPrim(), {}), /config\.mode/, "fail-fast:mode 缺失装载即抛");
  expectThrow(() => setup(withPrim(), { mode: "weird", remote: "/tmp/x.git" }), /config\.mode/, "fail-fast:mode 非法装载即抛");
  expectThrow(() => setup(withPrim(), { mode: "personal" }), /config\.remote/, "fail-fast:remote 缺失装载即抛");
  expectThrow(() => setup(withPrim(), { mode: "personal", remote: "/x/../y.git", overlay_paths: ["../skills/"] }), /overlay_paths/, "fail-fast:overlay_paths 逃逸即抛");
  expectThrow(() => setup(makeApi({ env: { GIT_TOKEN: undefined } }).api, { mode: "personal", remote: "/tmp/x.git" }), /cospi#52/, "api.node/api.sync 缺失装载即抛");
  const noSync = makeApi({ env: { GIT_TOKEN: undefined } }).api;
  noSync.node = { node_id: "x", role: "primary" };
  expectThrow(() => setup(noSync, { mode: "personal", remote: "/tmp/x.git" }), /cospi#52/, "仅缺 api.sync 同样即抛");
}

// ── ① 离线回归零冲突 + 重复同步严格幂等(personal) ─────────────────────────────
{
  const remote = makeRemote();
  const p = makeNode({
    id: "p1",
    role: "primary",
    remote,
    facts: [
      fact("p1", "ticket", "t-1", 1, { title: "工单一" }),
      fact("p1", "note", "n-1", 2, { title: "笔记", body: "primary 笔记正文" }),
    ],
  });
  const s = makeNode({
    id: "s1",
    role: "satellite",
    remote,
    facts: [fact("s1", "archive", "a-1", 1, { title: "归档", body: "satellite 归档正文" })],
  });
  write(p.stateDir, "skills/base.md", "base v0\n");
  setup(p.api, { mode: "personal", remote, interval_s: 60 });
  setup(s.api, { mode: "personal", remote, interval_s: 60, alias: "runner" });
  ok(p.calls.every.length === 1 && p.calls.every[0].seconds === 60, "cron 周期=interval_s(显式 60)");

  await p.job(); // primary:init + push main
  await s.job(); // satellite:从 origin/main 建 device/s1 + push
  ok(existsSync(join(s.stateDir, "skills", "base.md")), "satellite 建分支即取到远端基线文件");
  ok(s.syncCalls.importRecords.reduce((a, r) => a + r.length, 0) === 2, "satellite 首轮导入 primary 事实 2 条(importRecords)");
  ok(
    s.calls.knowledge.upserts.some((u) => u.repo === "node-sync" && u.path === "p1/n-1" && u.acl?.public === true && u.body.includes("primary 笔记正文")),
    "knowledge:笔记类事实进 wiki 索引(repo=node-sync、acl public)",
  );

  // 离线:两侧各自落盘(事实分片 + 新 skill 文件)
  renameSync(remote, `${remote}.off`);
  write(s.stateDir, "skills/sat-skill.md", "satellite skill\n");
  s.addFacts([fact("s1", "ticket", "t-9", 2, { title: "satellite 新事实" })]);
  await s.job();
  write(p.stateDir, "skills/prim-skill.md", "primary skill\n");
  p.addFacts([fact("p1", "event", "ev-9", 3, { kind: "x" })]);
  await p.job();
  ok(p.calls.logs.some((l) => l.includes("git fetch 失败")) && p.calls.logs.some((l) => l.includes("git push")), "离线:fetch/push 失败只告警,本地照常落盘不抛");

  // 回归:双向汇聚(一轮 push/merge 各取所需,补一轮全量收敛)
  renameSync(`${remote}.off`, remote);
  await s.job();
  await p.job();
  await s.job();
  for (const n of [p, s]) {
    ok(
      existsSync(join(n.stateDir, "skills", "sat-skill.md")) && existsSync(join(n.stateDir, "skills", "prim-skill.md")) && existsSync(join(n.stateDir, "skills", "base.md")),
      `${n.id}: 双侧新增文件均保留(零丢失)`,
    );
    ok(shardLines(n.stateDir, "p1").length === 3 && shardLines(n.stateDir, "s1").length === 2, `${n.id}: 双侧事实分片均汇聚(p1 3 行 / s1 2 行)`);
  }
  ok(p.calls.knowledge.upserts.some((u) => u.path === "s1/a-1" && u.acl?.public === true && u.body.includes("satellite 归档正文")), "knowledge:归档类事实同样入 wiki(反向汇聚)");

  // 重复同步严格幂等
  const snap = (n) => ({
    lines: shardLines(n.stateDir, "p1").length + shardLines(n.stateDir, "s1").length,
    imports: n.syncCalls.importRecords.reduce((a, r) => a + r.length, 0),
    upserts: n.calls.knowledge.upserts.length,
    submits: n.calls.submit.length,
  });
  const before = { p: snap(p), s: snap(s) };
  await p.job();
  await s.job();
  await p.job();
  await s.job();
  const after = { p: snap(p), s: snap(s) };
  ok(after.p.lines === before.p.lines && after.s.lines === before.s.lines, "重复同步:事实分片零重复追加");
  ok(after.p.imports === before.p.imports && after.s.imports === before.s.imports, "重复同步:importRecords 不重复导入");
  ok(after.p.upserts === before.p.upserts && after.s.upserts === before.s.upserts, "重复同步:wiki upsert 零重复");
  ok(after.p.submits === before.p.submits && after.s.submits === before.s.submits, "重复同步:零多余工单");
  const keys = s.syncCalls.importRecords.flat().map((r) => `${r.origin_node}|${r.entity_type}|${r.entity_id}|${r.seq}`);
  ok(new Set(keys).size === keys.length && keys.length === 3, "导入幂等键唯一((origin_node,entity_type,entity_id,seq))");
}

// ── ② 同文件并发冲突保护 ─────────────────────────────────────────────────────
{
  const remote = makeRemote();
  const p = makeNode({ id: "p1", role: "primary", remote });
  const s = makeNode({ id: "s1", role: "satellite", remote });
  write(p.stateDir, "skills/shared.md", "v0\n");
  setup(p.api, { mode: "personal", remote });
  setup(s.api, { mode: "personal", remote, alias: "runner" });
  await p.job();
  await s.job();
  ok(git(s.stateDir, ["show", "origin/main:skills/shared.md"]) === "v0", "基线同步到 satellite");

  // 并发改同一文件(离线双侧提交)
  renameSync(remote, `${remote}.off`);
  write(s.stateDir, "skills/shared.md", "satellite 版\n");
  await s.job();
  write(p.stateDir, "skills/shared.md", "primary 版\n");
  await p.job();
  renameSync(`${remote}.off`, remote);

  await p.job(); // primary 先上线推 main(v-primary)
  await s.job(); // satellite 合 origin/main → 冲突 → merge --abort + 派单
  await s.job();
  await s.job();
  const sTickets = s.calls.submit.filter((x) => x.channel === "cron:node-sync");
  ok(sTickets.length === 1, "冲突工单恰一张(重复同步幂等,零重复派单)");
  const t = sTickets[0];
  ok(t.text.includes("skills/shared.md") && t.text.includes("device/s1") && t.text.includes("main"), "工单 text 含冲突文件清单与双分支名");
  ok(t.alias === "runner" && t.origin.startsWith("node-sync:conflict:"), "工单 alias 可配 + origin 溯源键");
  ok(readFileSync(join(s.stateDir, "skills", "shared.md"), "utf8").trim() === "satellite 版", "不覆盖任何一方(satellite 本地稿原样)");
  ok(git(s.stateDir, ["show", "origin/main:skills/shared.md"]) === "primary 版", "不覆盖任何一方(main 分支稿原样)");
  const heads = git(remote, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split("\n");
  ok(heads.includes("main") && heads.includes("device/s1"), "merge --abort 后双分支保留在远端");

  // primary 侧对称保护(同一冲突,每节点各一张、各自幂等)
  await p.job();
  await p.job();
  const pTickets = p.calls.submit.filter((x) => x.channel === "cron:node-sync");
  ok(pTickets.length === 1, "primary 同一冲突同样恰一张(节点内幂等)");
  ok(readFileSync(join(p.stateDir, "skills", "shared.md"), "utf8").trim() === "primary 版", "primary 本地稿亦未被覆盖");
  ok(git(remote, ["show", "main:skills/shared.md"]) === "primary 版" && git(remote, ["show", "device/s1:skills/shared.md"]) === "satellite 版", "双分支各自保留各自版本(无人被覆盖)");
}

// ── ③ team-overlay 下发 + managed.json 哈希保护 ──────────────────────────────
{
  const remote = makeRemote();
  const team = mkdtempSync(join(tmpdir(), "ns-team-"));
  gitInit(team, ["clone", remote, team]);
  gitInit(team, ["checkout", "-b", "main"]);
  write(team, "skills/team-skill.md", "v1\n");
  write(team, "skills/other.md", "o1\n");
  write(team, "secrets/nope.md", "not distributed\n");
  gitInit(team, ["add", "-A"]);
  gitInit(team, ["commit", "-m", "seed"]);
  gitInit(team, ["push", "origin", "main"]);

  const t = makeNode({ id: "t1", role: "primary", remote });
  setup(t.api, { mode: "team-overlay", remote, overlay_paths: ["skills/"] });
  await t.job();
  ok(readFileSync(join(t.stateDir, "skills", "team-skill.md"), "utf8") === "v1\n", "公共 skill 自动下发到本地");
  ok(existsSync(join(t.stateDir, "skills", "other.md")), "白名单内文件全部下发");
  ok(!existsSync(join(t.stateDir, "secrets", "nope.md")), "白名单外文件绝不下发");
  const managed = JSON.parse(readFileSync(join(t.stateDir, "config", "managed.json"), "utf8"));
  ok(/^[0-9a-f]{64}$/.test(managed.files["skills/team-skill.md"]), "受管基线 hash 记入 config/managed.json(复用 M16 语义)");

  // 远端更新 → 基线未被改写,自动下发新版
  write(team, "skills/team-skill.md", "v2\n");
  gitInit(team, ["commit", "-am", "v2"]);
  gitInit(team, ["push"]);
  await t.job();
  ok(readFileSync(join(t.stateDir, "skills", "team-skill.md"), "utf8") === "v2\n", "远端更新自动下发(基线一致→覆盖升级)");

  // 本地手工改过(与基线 hash 不符)→ 拒绝静默覆盖 + 漂移工单/日志/账
  write(t.stateDir, "skills/team-skill.md", "手工改写 v3\n");
  write(t.stateDir, "skills/mine.md", "本地自有\n");
  write(team, "skills/team-skill.md", "v4\n");
  gitInit(team, ["commit", "-am", "v4"]);
  gitInit(team, ["push"]);
  await t.job();
  await t.job();
  ok(readFileSync(join(t.stateDir, "skills", "team-skill.md"), "utf8") === "手工改写 v3\n", "用户改写:拒绝静默覆盖(本地稿原样保留)");
  const driftTickets = t.calls.submit.filter((x) => x.channel === "cron:node-sync");
  ok(driftTickets.length === 1, "漂移报告工单恰一张(重复同步幂等)");
  ok(driftTickets[0].text.includes("skills/team-skill.md") && driftTickets[0].text.includes("绝不覆盖"), "漂移工单=只读报告(含路径与绝不覆盖声明)");
  ok(t.calls.logs.some((l) => l.includes("team-skill.md") && l.includes("警告")), "漂移 api.log 警告");
  const st = JSON.parse(readFileSync(join(t.stateDir, "sync", "nodes", "t1", "state.json"), "utf8"));
  ok(st.drift?.["skills/team-skill.md"]?.sig, "状态文件落漂移账");
  ok(readFileSync(join(t.stateDir, "skills", "mine.md"), "utf8") === "本地自有\n", "绝不删除/改写本地文件");
}

// ── ④ 安全红线:脱敏零泄漏 + 敏感路径不进 git ─────────────────────────────────
{
  const SECRET = "sk-fake-7Q3zK911222333444";
  const remote = makeRemote();
  const p = makeNode({
    id: "p1",
    role: "primary",
    remote,
    secrets: [SECRET],
    facts: [
      fact("p1", "ticket", "t-sec", 1, { title: "凭据票", note: `api key ${SECRET} 泄漏样本` }),
      fact("p1", "note", "n-sec", 2, { title: "机密笔记", body: `含 ${SECRET} 的正文` }),
    ],
  });
  const s = makeNode({ id: "s1", role: "satellite", remote, secrets: [SECRET] });
  write(p.stateDir, "skills/base.md", "base\n");
  setup(p.api, { mode: "personal", remote });
  setup(s.api, { mode: "personal", remote });

  const banned = ["cospi.db", "cospi.db-wal", ".env", ".env.local", "daemon.secret", "runtime/tmp/x.txt", "workers/w.ts"];
  for (const f of banned) write(p.stateDir, f, `sensitive ${SECRET}\n`);
  // 对端漏脱敏分片(验证导入侧二次脱敏;他人分片也不由本节点代提交)
  write(s.stateDir, "sync/nodes/ghost/2020-01-01.jsonl", `${JSON.stringify(fact("ghost", "note", "g-note", 1, { title: "对端笔记", body: `对端原文明文 ${SECRET}` }))}\n`);

  await p.job();
  await s.job(); // 汇聚 + 导入

  const pShard = shardLines(p.stateDir, "p1").join("\n");
  ok(!pShard.includes(SECRET) && pShard.includes("[REDACTED]"), "JSONL 事实导出脱敏(无明文)");
  ok(p.calls.redacted.some((txt) => txt.includes(SECRET)), "api.redact 确实吃进原文(审计面)");
  const ghostUp = s.calls.knowledge.upserts.find((u) => u.path === "ghost/g-note");
  ok(!!ghostUp && !ghostUp.body.includes(SECRET) && ghostUp.body.includes("[REDACTED]"), "wiki upsert body 脱敏(导入侧二次脱敏,漏网对端也零泄漏)");
  ok(
    s.calls.knowledge.upserts.filter((u) => u.path === "p1/n-sec").every((u) => !u.body.includes(SECRET)),
    "wiki upsert body 脱敏(汇聚过来的分片无明文)",
  );
  ok(
    s.syncCalls.importRecords.flat().length > 0 && s.syncCalls.importRecords.flat().every((r) => !JSON.stringify(r).includes(SECRET)),
    "importRecords 事实 payload 脱敏(零泄漏)",
  );

  ok(banned.every((f) => !git(p.stateDir, ["ls-files"]).split("\n").includes(f)), "cospi.db*/.env*/daemon.secret/runtime/tmp//workers/ 不进 git 索引");
  ok(banned.every((f) => !git(p.stateDir, ["log", "--all", "--name-only", "--pretty=format:"]).split("\n").includes(f)), "历史提交零敏感路径(git log 全分支)");
  ok(p.calls.logs.some((l) => l.includes("安全红线") && l.includes("cospi.db")), "剔除敏感路径并 api.log 告警");
  ok(s.calls.logs.some((l) => l.includes("他人分片不由本节点代提交")), "他人分片不经本节点入库(每节点只写自己目录)");
  for (const n of [p, s]) {
    ok(!git(n.stateDir, ["log", "--all", "-p", "--pretty=format:"]).includes(SECRET), `${n.id}: git 历史零明文凭据`);
  }
}

// ── cron 缺省周期 / sync_facts=false / 事件节流 / onStop / 内核双形状兼容 ────────
{
  const d = makeNode({ id: "d1", role: "primary", remote: "/tmp/ns-unused.git" });
  setup(d.api, { mode: "personal", remote: "/tmp/ns-unused.git" });
  ok(d.calls.every[0].seconds === 300, "interval_s 缺省 300");

  // sync_facts=false:事实层整层停摆
  const remote = makeRemote();
  const nf = makeNode({ id: "f1", role: "primary", remote, facts: [fact("f1", "ticket", "t-1", 1, { title: "不该导出" })] });
  setup(nf.api, { mode: "personal", remote, sync_facts: false });
  await nf.job();
  await nf.job();
  ok(nf.syncCalls.exportDelta.length === 0, "sync_facts=false 不调 exportDelta(不导事实)");
  ok(nf.syncCalls.importRecords.length === 0 && shardLines(nf.stateDir, "f1").length === 0, "sync_facts=false 零 JSONL、零导入");

  // 事件:终态票 → 即时同步;30s 节流;无关事件不触发
  const r1 = makeRemote();
  const e1 = makeNode({ id: "e1", role: "primary", remote: r1 });
  setup(e1.api, { mode: "personal", remote: r1 });
  await e1.job();
  const base1 = e1.syncCalls.exportDelta.length;
  await emitEvent(e1.calls, "stage.changed", "ticket:t1", { stage: "queued" });
  ok(e1.syncCalls.exportDelta.length === base1, "非终态 stage.changed 不触发");
  await emitEvent(e1.calls, "ticket.created", "ticket:t2", {});
  ok(e1.syncCalls.exportDelta.length === base1, "无关域事件不触发");
  await emitEvent(e1.calls, "stage.changed", "ticket:t1", { stage: "ended" });
  ok(e1.syncCalls.exportDelta.length === base1 + 1, "终态票触发即时同步(不等 cron)");
  await emitEvent(e1.calls, "stage.changed", "ticket:t3", { stage: "failed" });
  ok(e1.syncCalls.exportDelta.length === base1 + 1, "同 30s 内节流只一次");

  const r2 = makeRemote();
  const e2 = makeNode({ id: "e2", role: "primary", remote: r2 });
  setup(e2.api, { mode: "personal", remote: r2 });
  await e2.job();
  const base2 = e2.syncCalls.exportDelta.length;
  await emitEvent(e2.calls, "asset.drift", "file:skills/x.md", { path: "skills/x.md" });
  ok(e2.syncCalls.exportDelta.length === base2 + 1, "asset.drift 触发即时同步(漂移告警)");
  await emitEvent(e2.calls, "asset.drift", "file:skills/y.md", {});
  ok(e2.syncCalls.exportDelta.length === base2 + 1, "asset.drift 同样受节流");

  // onStop:置停并等在途同步收尾;之后事件与 cron 均不再同步
  await Promise.all(e2.calls.stops.map((fn) => fn()));
  const stopped = e2.syncCalls.exportDelta.length;
  await emitEvent(e2.calls, "asset.drift", "file:skills/z.md", {});
  await e2.job();
  ok(e2.syncCalls.exportDelta.length === stopped && e2.calls.stops.length === 1, "onStop 干净退出(事件/cron 均不再同步)");

  // 内核真源形状(api.node {id,role};exportDelta→SyncDelta{records,cursor};importRecords→{imported,duplicates})
  const r3 = makeRemote();
  const k = makeNode({
    id: "k1",
    role: "primary",
    remote: r3,
    shape: "kernel",
    facts: [fact("k1", "event", "ev:1", 1, { x: 1 }), fact("k1", "event", "ev:2", 2, { x: 2 })],
  });
  setup(k.api, { mode: "personal", remote: r3 });
  await k.job();
  ok(shardLines(k.stateDir, "k1").length === 2, "内核形状:node.id 落 sync/nodes/<id>/ 分片");
  await k.job();
  ok(shardLines(k.stateDir, "k1").length === 2, "内核形状:结构化游标 {tickets,…} 持久化后不重复导出");
  ok(k.syncCalls.exportDelta[1] && k.syncCalls.exportDelta[1].tickets === 2, "内核形状:exportDelta 回传持久化游标(重启不丢)");
}

finish();
