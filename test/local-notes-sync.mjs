// local-notes-sync 测试:零网络、独立跑(`node test/local-notes-sync.mjs`)。
// 覆盖:fail-fast、新增→upsert 一次、mtime 变内容不变→零 upsert、内容变→再 upsert、删除→remove、
// 敏感文件与 .git/.obsidian/node_modules 跳过、include/exclude 生效、acl、body 脱敏、
// 重跑幂等、cursor 只在成功后推进、onStop 干净退出。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeApi, ok, finish, flush } from "./harness.mjs";

const { default: setup } = await import("../plugins/local-notes-sync.ts");

function note(stateDir, rel, content) {
  const f = join(stateDir, "notes", rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, content);
  return f;
}

// ── fail-fast ─────────────────────────────────────────────────────────
{
  let threw = false;
  try { setup(makeApi().api, {}); } catch { threw = true; }
  ok(threw, "roots 缺失装载即抛");
  threw = false;
  try { setup(makeApi().api, { roots: [] }); } catch { threw = true; }
  ok(threw, "roots 空数组装载即抛");
  threw = false;
  try { setup(makeApi().api, { roots: ["/x/notes", "/y/notes"] }); } catch { threw = true; }
  ok(threw, "根目录名撞车(相对路径不唯一)装载即抛");
}

// ── 增量核心:新增/幂等/mtime/内容/删除 ───────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  const file = note(stateDir, "a.md", "# 标题 A\n\n正文 hello");
  setup(api, { roots: [join(stateDir, "notes")] });
  await flush();
  ok(calls.every.length === 1 && calls.every[0].seconds === 900, "interval_s 缺省 900");
  ok(calls.knowledge.upserts.length === 1, "新增文件 upsert 一次(启动即追平)");
  const up = calls.knowledge.upserts[0];
  ok(up.repo === "local-notes" && up.path === "notes/a.md" && up.source === "local-notes", "upsert 带 repo/path/source");
  ok(up.title === "标题 A", "title=首个 # 标题");
  ok(up.body.includes("正文 hello"), "body=笔记正文");
  ok(typeof up.mtime === "number", "mtime 传给索引");
  ok(up.acl && up.acl.public === true && !up.acl.persons, "缺省 acl.public=true");
  const cursor = JSON.parse(calls.knowledge.cursors.get("local-notes"));
  ok(cursor["notes/a.md"] && typeof cursor["notes/a.md"].mtime === "number" && /^[0-9a-f]{64}$/.test(cursor["notes/a.md"].sha256), "cursor 记 {mtime, sha256}");

  await calls.every[0].job();
  ok(calls.knowledge.upserts.length === 1, "重跑幂等(第二轮零 upsert)");

  writeFileSync(file, "# 标题 A\n\n正文 hello"); // 内容不变、mtime 变
  await calls.every[0].job();
  ok(calls.knowledge.upserts.length === 1, "mtime 变内容不变→不重复 upsert");

  writeFileSync(file, "# 标题 A\n\n新正文 v2");
  await calls.every[0].job();
  ok(calls.knowledge.upserts.length === 2, "内容变→再 upsert");

  rmSync(file);
  await calls.every[0].job();
  ok(calls.knowledge.removes.length === 1 && calls.knowledge.removes[0][0] === "local-notes" && calls.knowledge.removes[0][1] === "notes/a.md", "删除文件→remove");
  ok(calls.knowledge.upserts.length === 2, "删除不产生 upsert");
}

// ── 扫描过滤:敏感文件 / 硬跳过目录 / include / exclude ───────────────
{
  const { api, calls, stateDir } = makeApi();
  note(stateDir, "ok.md", "# OK");
  note(stateDir, "x.txt", "not included");
  note(stateDir, "private/hidden.md", "# hidden");
  note(stateDir, "nohead.md", "no heading here");
  for (const rel of [".env", ".env.local", "id_rsa", "id_ed25519.pub", "x.pem", "y.key", "z.p12", "w.pfx", "t.secret", "credentials.json"]) {
    note(stateDir, rel, "secret-ish");
  }
  note(stateDir, ".git/g.md", "# git");
  note(stateDir, ".obsidian/o.md", "# obsidian");
  note(stateDir, "node_modules/n.md", "# nm");
  setup(api, { roots: [join(stateDir, "notes")], include: ["**/*.md"], exclude: ["private/**"] });
  await flush();
  const paths = calls.knowledge.upserts.map((u) => u.path).sort();
  ok(paths.length === 2 && paths[0] === "notes/nohead.md" && paths[1] === "notes/ok.md", "敏感文件与 .git/.obsidian/node_modules 硬跳过");
  ok(!paths.some((p) => p.includes("x.txt")), "include 未命中的文件不进索引");
  ok(!paths.some((p) => p.includes("private/")), "exclude 命中不进索引");
  ok(calls.knowledge.upserts.find((u) => u.path === "notes/nohead.md").title === "nohead.md", "无 # 标题时 title=文件名");
}

// ── include 自定义(非 md 也能进) ────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  note(stateDir, "a.md", "# a");
  note(stateDir, "b.txt", "plain");
  note(stateDir, "skip/c.txt", "excluded");
  setup(api, { roots: [join(stateDir, "notes")], include: ["**/*.txt"], exclude: ["skip/*"] });
  await flush();
  const paths = calls.knowledge.upserts.map((u) => u.path);
  ok(paths.length === 1 && paths[0] === "notes/b.txt", "include/exclude 自定义生效");
}

// ── owner_person → acl.persons ────────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  note(stateDir, "mine.md", "# mine");
  setup(api, { roots: [join(stateDir, "notes")], owner_person: "alice" });
  await flush();
  const up = calls.knowledge.upserts[0];
  ok(up.acl && up.acl.persons && up.acl.persons[0] === "alice" && !up.acl.public, "owner_person 时 acl.persons=[owner_person]");
}

// ── 出站 body/title 脱敏零泄漏 ────────────────────────────────────────
{
  const secret = "hunter2-notes-secret";
  const { api, calls, stateDir } = makeApi({ secrets: [secret] });
  note(stateDir, "s.md", `# Secret ${secret}\n\nkey ${secret} inside`);
  setup(api, { roots: [join(stateDir, "notes")] });
  await flush();
  const up = calls.knowledge.upserts[0];
  ok(!up.body.includes(secret), "upsert body 无明文凭据");
  ok(!up.title.includes(secret), "upsert title 无明文凭据");
  ok(up.body.includes("[REDACTED]") && up.title.includes("[REDACTED]"), "凭据替换为 [REDACTED]");
}

// ── cursor 只在成功后推进 ─────────────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  note(stateDir, "a.md", "# a");
  const origUpsert = api.knowledge.upsert;
  api.knowledge.upsert = () => { throw new Error("boom"); };
  setup(api, { roots: [join(stateDir, "notes")] }); // 启动追平即失败
  await flush();
  ok(!calls.knowledge.cursors.has("local-notes"), "中途抛错不推进 cursor");
  ok(calls.logs.some((l) => l.includes("failed")), "失败只记日志不抛出");
  api.knowledge.upsert = origUpsert;
  await calls.every[0].job();
  ok(calls.knowledge.upserts.length === 1, "重跑幂等:失败轮的活重做一次");
  ok(calls.knowledge.cursors.has("local-notes"), "全部落定后才 setCursor");
}

// ── onStop 干净退出 ──────────────────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { roots: [join(stateDir, "notes")] });
  await flush();
  const before = calls.knowledge.upserts.length;
  for (const fn of calls.stops) await fn(); // 不抛
  ok(true, "onStop 调用不抛");
  note(stateDir, "late.md", "# late");
  await calls.every[0].job();
  ok(calls.knowledge.upserts.length === before, "onStop 后不再 upsert");
}

finish();
