// plugins/archive/index.ts 测试:游标/幂等、敏感路径不入档、脱敏、二进制两档、推送失败不炸、
// 版本对象(manifest + objects 非 git provider 可校验)、会话五件套(SessionStore 口径)。
// 零网络:真本地 sqlite(node:sqlite)+ 真本地 git(含本地 bare 远端),无任何出站。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeApi, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");

const SECRET = "arch-probe-secret"; // 脱敏探针(测试造假凭据)

function seedDb(stateDir, { rows = true } = {}) {
  const db = new DatabaseSync(join(stateDir, "cospi.db"));
  db.exec(`CREATE TABLE ticket (id TEXT PRIMARY KEY, title TEXT, updated_ts TEXT, asset_sha TEXT, model_alias TEXT, caps TEXT, exec_hint TEXT);
    CREATE TABLE stage_history (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT, stage TEXT, ts TEXT, note TEXT);
    CREATE TABLE router_message (session_id TEXT, seq INTEGER, role TEXT, content TEXT, ts TEXT);
    CREATE TABLE domain_events (ts TEXT, type TEXT, subject TEXT, data TEXT);
    CREATE TABLE usage_ledger (ts TEXT, model TEXT, tokens INTEGER);
    CREATE TABLE assignment (id TEXT PRIMARY KEY, ticket_id TEXT, created_ts TEXT);`);
  if (rows) {
    db.prepare("INSERT INTO ticket VALUES (?,?,?,?,?,?,?)").run("t1", `标题 ${SECRET}`, "2026-12-01T00:00:00.000Z", "asset-sha-1", "worker", JSON.stringify(["readonly"]), "shell");
    db.prepare("INSERT INTO assignment VALUES (?,?,?)").run("a1", "t1", "2026-12-01T00:05:00.000Z");
    db.prepare("INSERT INTO stage_history (ticket_id, stage, ts, note) VALUES (?,?,?,?)").run("t1", "ready", "2026-12-01T01:00:00.000Z", "ok");
    db.prepare("INSERT INTO router_message VALUES (?,?,?,?,?)").run("s/1", 1, "user", `问 ${SECRET}`, "2026-12-01T02:00:00.000Z");
    db.prepare("INSERT INTO router_message VALUES (?,?,?,?,?)").run("s/1", 2, "assistant", "答", "2026-12-01T02:00:01.000Z");
    db.prepare("INSERT INTO domain_events (ts, type, subject, data) VALUES (?,?,?,?)").run("2026-12-15T10:00:00.000Z", "stage.changed", "ticket:t1", JSON.stringify({ stage: "ready", note: SECRET }));
    db.prepare("INSERT INTO domain_events (ts, type, subject, data) VALUES (?,?,?,?)").run("2026-12-15T11:00:00.000Z", "budget.warn", "node:n1", JSON.stringify({ pct: 80 }));
    db.prepare("INSERT INTO usage_ledger (ts, model, tokens) VALUES (?,?,?)").run("2026-12-15T12:00:00.000Z", "m", 100);
  }
  db.close();
}

function seedSessions(stateDir) {
  const src = join(stateDir, "workers", "t1", "session");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "step1.jsonl"), `对话 ${SECRET}\n`);
  writeFileSync(join(src, ".env"), "TOKEN=abc\n"); // 敏感名 → 不带出
  writeFileSync(join(src, "id_rsa"), "-----BEGIN\n"); // 敏感名 → 不带出
  writeFileSync(join(src, "blob.bin"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SECRET)])); // 二进制+凭据 → 整份不带出
  writeFileSync(join(src, "pure.bin"), Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x41])); // 二进制无凭据 → 原样带走
  writeFileSync(join(src, ".env.example"), `TOKEN=${SECRET}\n`); // 模板名按名放行,内容脱敏
}

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

// ============ 主流程:首轮归档 ============
const sandbox = mkdtempSync(join(tmpdir(), "cospi-archive-"));
const bare = join(sandbox, "bare.git");
execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);

const { api, calls } = makeApi({ secrets: [SECRET], env: { ARCHIVE_REMOTE_URL: bare } });
seedDb(api.stateDir);
seedSessions(api.stateDir);
setup(api, { interval_s: 300 });
await calls.every[0].job();

const arc = join(api.stateDir, "archive");
{
  // tickets:全量快照(行 + stage 时间线),出口脱敏
  const t = JSON.parse(readFileSync(join(arc, "tickets", "t1.json"), "utf8"));
  ok(t.id === "t1" && t.title === "标题 [REDACTED]" && t.stage_history[0].stage === "ready", "ticket 快照落档(含 stage 时间线)");
  ok(!JSON.stringify(t).includes(SECRET), "ticket 出口脱敏(原文零泄漏)");
}
{
  // router:按 (session,seq) 幂等合并,脱敏
  const lines = readFileSync(join(arc, "router", "s_1.jsonl"), "utf8").trim().split("\n");
  ok(lines.length === 2 && JSON.parse(lines[0]).seq === 1, "router 对话按 (session,seq) 合并落档");
  ok(lines.some((l) => l.includes("[REDACTED]")) && !lines.join("\n").includes(SECRET), "router 出口脱敏(原文零泄漏)");
}
{
  // events/usage:按天 JSONL,行数=增量,数据脱敏
  const ev = readFileSync(join(arc, "events", "day-2026-12-15.jsonl"), "utf8").trim().split("\n");
  ok(ev.length === 2 && JSON.parse(ev[0]).subject === "ticket:t1", "events 按天追加(2 行增量)");
  ok(!ev.join("\n").includes(SECRET) && ev.join("\n").includes("[REDACTED]"), "events data 脱敏(原文零泄漏)");
  const us = readFileSync(join(arc, "usage", "day-2026-12-15.jsonl"), "utf8").trim().split("\n");
  ok(us.length === 1 && JSON.parse(us[0]).tokens === 100, "usage 按天追加(1 行增量)");
}
{
  // 会话树:敏感名不入档、文本脱敏、二进制两档
  const dst = join(arc, "sessions", "t1");
  ok(readFileSync(join(dst, "step1.jsonl"), "utf8").includes("[REDACTED]"), "会话文本脱敏后落档");
  ok(!readFileSync(join(dst, "step1.jsonl"), "utf8").includes(SECRET), "会话文本原文零泄漏");
  ok(!existsSync(join(dst, ".env")) && !existsSync(join(dst, "id_rsa")), "敏感路径(.env/id_rsa)不入档");
  ok(!existsSync(join(dst, "blob.bin")), "二进制含明文凭据 → 整份不带出");
  ok(Buffer.compare(readFileSync(join(dst, "pure.bin")), Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x41])) === 0, "二进制无凭据 → 原样带走");
  const tpl = readFileSync(join(dst, ".env.example"), "utf8");
  ok(tpl.includes("[REDACTED]") && !tpl.includes(SECRET), "模板名(.env.example)放行但内容仍脱敏");
  ok(calls.logs.some((l) => l.includes("skip blob.bin")), "跳过原因记日志");
}
{
  // 版本对象:manifest.json + objects/(内容寻址)——非 git provider 可读可校验
  const m = JSON.parse(readFileSync(join(arc, "manifest.json"), "utf8"));
  ok(typeof m.digest === "string" && /^[0-9a-f]{64}$/.test(m.digest) && m.parent === undefined, "manifest.json=最新版本对象清单(首轮无父)");
  ok(m.entries.some((e) => e.path === "tickets/t1.json") && m.entries.some((e) => e.path === "sessions/t1/session.json"), "manifest 覆盖 ticket 快照与会话五件套");
  const bad = m.entries.filter((e) => {
    const obj = join(arc, "objects", e.digest.slice(0, 2), e.digest);
    return (
      !existsSync(obj) ||
      createHash("sha256").update(readFileSync(obj)).digest("hex") !== e.digest ||
      readFileSync(obj).byteLength !== e.size
    );
  });
  ok(bad.length === 0, `非 git provider 读取校验:objects/ 逐条验 sha256 全对(${m.entries.length} 条)`);
}
{
  // 会话五件套(SessionStore 口径)
  const five = JSON.parse(readFileSync(join(arc, "sessions", "t1", "session.json"), "utf8"));
  ok(five.assignment === "a1" && five.checkpoint.generation === 1, "五件套:assignment + 执行代次 generation=1");
  ok(five.assets === "asset-sha-1" && five.model === "worker", "五件套:当时的资产版本 + 模型配置引用");
  ok(JSON.stringify(five.tools.caps) === JSON.stringify(["readonly"]), "五件套:工具与权限快照");
  ok(five.events.some((e) => e.path === "sessions/t1/step1.jsonl" && /^[0-9a-f]{64}$/.test(e.digest)), "五件套:消息及工具调用记录=内容寻址引用");
  ok(five.checkpoint.assets === "asset-sha-1" && five.checkpoint.model === "worker" && typeof five.checkpoint.ts === "string", "五件套:恢复检查点(assets/model/tools/generation/ts)");
}
{
  // 游标 + git 提交 + 推送(本地 bare,零网络)
  const cur = JSON.parse(readFileSync(join(api.stateDir, "archive-cursor.json"), "utf8"));
  ok(cur.event_rowid === 2 && cur.usage_rowid === 1 && typeof cur.ts === "string", "游标水位:events/usage rowid + 时间戳");
  ok(git(arc, "rev-list", "--count", "HEAD") === "1", "首轮一次 git commit");
  ok(git(arc, "status", "--porcelain") === "", "工作树干净(全部入档)");
  ok(execFileSync("git", ["ls-remote", bare, "main"], { encoding: "utf8" }).includes("refs/heads/main"), "remote_url 本地 bare 推送成功");
  ok(calls.logs.some((l) => l.includes("archived 6 items")), "归档计数进日志(6 items)");
}

// ============ 幂等:无新行 → 不产生新提交 ============
await calls.every[0].job();
ok(git(arc, "rev-list", "--count", "HEAD") === "1", "无新行重跑 → 零新提交(游标幂等)");

// ============ 增量 + router (session,seq) 幂等合并 ============
{
  const db = new DatabaseSync(join(api.stateDir, "cospi.db"));
  db.prepare("UPDATE ticket SET updated_ts=? WHERE id=?").run("2999-01-01T00:00:00.000Z", "t1"); // 票更新→快照重写
  db.prepare("INSERT INTO router_message VALUES (?,?,?,?,?)").run("s/1", 2, "assistant", "答 v2", "2999-01-01T00:00:00.000Z"); // 同 (session,seq) 重发
  db.prepare("INSERT INTO domain_events (ts, type, subject, data) VALUES (?,?,?,?)").run("2999-01-01T00:00:00.000Z", "stage.changed", "ticket:t1", JSON.stringify({ stage: "ended" }));
  db.close();
  await calls.every[0].job();
  const lines = readFileSync(join(arc, "router", "s_1.jsonl"), "utf8").trim().split("\n");
  ok(lines.length === 2 && JSON.parse(lines[1]).content === "答 v2", "同 (session,seq) 重发 → 合并替换,不重复追加");
  const ev = readFileSync(join(arc, "events", "day-2999-01-01.jsonl"), "utf8").trim().split("\n");
  ok(ev.length === 1 && JSON.parse(ev[0]).subject === "ticket:t1", "增量事件只落新行(rowid 游标)");
  ok(git(arc, "rev-list", "--count", "HEAD") === "2", "增量一轮 → 第二次 commit");
  const m2 = JSON.parse(readFileSync(join(arc, "manifest.json"), "utf8"));
  ok(typeof m2.parent === "string" && existsSync(join(arc, "manifests", `${m2.parent}.json`)), "manifest 父链指上一版(manifests/<digest>.json)");
}

// ============ sessions: false → 不带会话树 ============
{
  const { api: a2, calls: c2 } = makeApi({ secrets: [SECRET], env: { ARCHIVE_REMOTE_URL: undefined } });
  seedDb(a2.stateDir, { rows: false });
  const db = new DatabaseSync(join(a2.stateDir, "cospi.db"));
  db.prepare("INSERT INTO usage_ledger (ts, model, tokens) VALUES (?,?,?)").run("2026-12-15T12:00:00.000Z", "m", 1);
  db.close();
  seedSessions(a2.stateDir);
  setup(a2, { sessions: false });
  await c2.every[0].job();
  ok(!existsSync(join(a2.stateDir, "archive", "sessions")), "sessions:false → 会话树不入档");
}

// ============ 推送失败:记日志不炸,游标照写 ============
{
  const { api: a3, calls: c3 } = makeApi({ env: { ARCHIVE_REMOTE_URL: "/nonexistent-remote.git" } });
  seedDb(a3.stateDir, { rows: false });
  const db = new DatabaseSync(join(a3.stateDir, "cospi.db"));
  db.prepare("INSERT INTO usage_ledger (ts, model, tokens) VALUES (?,?,?)").run("2026-12-15T12:00:00.000Z", "m", 1);
  db.close();
  setup(a3, {}); // 本地不存在的远端(经 env 供给):push 秒失败,零网络
  await c3.every[0].job();
  ok(c3.logs.some((l) => l.startsWith("push failed")), "push 失败只记日志,不抛出炸 cron");
  ok(existsSync(join(a3.stateDir, "archive-cursor.json")), "push 失败游标照常推进(下次不重导)");
  ok(git(join(a3.stateDir, "archive"), "rev-list", "--count", "HEAD") === "1", "本地 commit 不受 push 失败影响");
}

rmSync(sandbox, { recursive: true, force: true });
finish();
