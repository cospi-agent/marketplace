// issue#61 验收:git-mr 多 provider 出站闭环。零网络(mock fetch + 本地 bare):
//  ① 422 语义:缺 head/参数错→带平台 message 明确报错;已有同 head 单→归并复用;
//  ② GitHub/GitLab/Gitea 三 mock API:remote URL 自动识别,URL 拼装与鉴权头正确;
//  ③ 纯 Git 模式:推送后 mr_created 回执带分支名+摘要,零 API 调用;
//  ④ 内网/自建 remote 不被 api.github.com 劫持(api_base 显式也指对实例);
//  ⑤ 消费端补推:push_state.pushed!==true 时从 runtime/repos/<repo> 补推到 bare。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import setup from "../plugins/git-mr.ts";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sandbox = mkdtempSync(join(tmpdir(), "cospi-git-mr-"));
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
/** 直接驱动插件 setup(效果/日志全捕获),不经 daemon。 */
const mkApi = (stateDir) => {
  const handlers = {};
  const effects = [];
  return {
    api: {
      stateDir,
      onEffect: (kind, h) => {
        handlers[kind] = h;
      },
      effect: (input) => effects.push(input),
      log: () => {},
    },
    handlers,
    effects,
  };
};
/** 记录请求的 mock fetch;按脚本应答。 */
const mkFetch = (script) => {
  const calls = [];
  const doFetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body });
    const step = script(url, init) ?? {};
    return { ok: step.ok ?? (step.status ?? 200) < 300, status: step.status ?? 200, json: async () => step.json ?? [] };
  };
  return { calls, doFetch };
};
const P = { ticketId: "t1", branch: "cospi/evolve/t1", title: "T", description: "D", summary: "变更摘要一行", push_state: { pushed: true, head_exists: true } };

// ---- ① 422 语义:缺 head→明确报错;已有同 head 单→归并复用 ----
{
  const a = mkApi(join(sandbox, "s1"));
  const { doFetch } = mkFetch((url, init) => {
    if (init?.method === "POST") return { status: 422, json: { message: "Validation Failed: head 分支不存在" } };
    return { json: [] };
  });
  setup(a.api, { repo: "o/r", token: "tok", provider: "github", fetch: doFetch });
  let err = "";
  try {
    await a.handlers.create_mr(P);
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("422") && err.includes("head 分支不存在"), `缺 head 422 → 明确报错带平台 message(${err.slice(0, 50)})`);
  ok(!err.includes("未取到变更单链接"), "不伪装成幂等命中");
}
{
  const a = mkApi(join(sandbox, "s1b"));
  let posted = false;
  const { calls, doFetch } = mkFetch((url, init) => {
    if (init?.method === "POST") {
      posted = true;
      return { status: 422, json: { message: "pull request already exists" } };
    }
    // 首查空(逼出 POST),422 后复查看到既有单 → 归并复用。
    return { json: posted ? [{ head: { ref: P.branch }, html_url: "https://gh/pr/7" }] : [] };
  });
  setup(a.api, { repo: "o/r", token: "tok", provider: "github", fetch: doFetch });
  await a.handlers.create_mr(P);
  ok(a.effects.some((e) => e.kind === "mr_created" && e.payload.url === "https://gh/pr/7"), "422 并发撞既有单 → 归并复用(不重复建)");
  ok(calls.filter((c) => c.method === "POST").length === 1, "只发一次 POST(复用不补建)");
}

// ---- ② 三 provider:remote URL 自动识别 + URL 拼装/鉴权头 ----
for (const [remote, want, authCheck] of [
  ["git@github.com:o/r.git", "https://api.github.com/repos/o/r/pulls", (h) => h.authorization === "Bearer tok" && h.accept === "application/vnd.github+json"],
  ["https://gitlab.example/o/r.git", "https://gitlab.example/api/v4/projects/o%2Fr/merge_requests", (h) => h["private-token"] === "tok"],
  ["https://gitea.example/o/r.git", "https://gitea.example/api/v1/repos/o/r/pulls", (h) => h.authorization === "token tok"],
]) {
  const a = mkApi(join(sandbox, "s2"));
  const { calls, doFetch } = mkFetch((url, init) => {
    if (init?.method === "POST") return { status: 201, json: { html_url: "https://x/new", web_url: "https://x/new" } };
    return { json: [] };
  });
  setup(a.api, { repo: "o/r", token: "tok", remote, fetch: doFetch });
  await a.handlers.create_mr(P);
  const find = calls.find((c) => c.method === "GET");
  const post = calls.find((c) => c.method === "POST");
  ok(!!find && find.url.startsWith(want), `remote 自动识别 URL:${find?.url.slice(0, 56)}`);
  ok(!!post && authCheck(post.headers), "鉴权头正确");
  ok(a.effects.some((e) => e.kind === "mr_created" && e.payload.url === "https://x/new"), "回执 mr_created 带链接");
}

// ---- ③ 纯 Git 模式:零 API,回执带分支名+摘要 ----
{
  const a = mkApi(join(sandbox, "s3"));
  const { calls, doFetch } = mkFetch(() => ({}));
  setup(a.api, { repo: "o/r", remote: "https://git.internal.example/t/p.git", fetch: doFetch });
  await a.handlers.create_mr(P);
  const rec = a.effects.find((e) => e.kind === "mr_created");
  ok(calls.length === 0, "纯 Git 模式零 API 调用");
  ok(!!rec && rec.payload.branch === P.branch && rec.payload.summary === "变更摘要一行", "mr_created 回执带分支名+变更摘要");
}

// ---- ④ 内网/自建 remote 不被 api.github.com 劫持 ----
{
  const a = mkApi(join(sandbox, "s4"));
  const { calls, doFetch } = mkFetch(() => ({ status: 201, json: { html_url: "https://gh.corp/pr/1" } }));
  setup(a.api, { repo: "o/r", token: "tok", api_base: "https://gh.corp.example/api/v3", remote: "https://git.corp.example/t/p.git", fetch: doFetch });
  await a.handlers.create_mr(P);
  ok(calls.length > 0 && calls.every((c) => c.url.startsWith("https://gh.corp.example/")), `api_base 指自建实例,零 api.github.com 痕迹(${calls[0]?.url.slice(0, 40)})`);
}

// ---- ⑤ 消费端补推:head 分支真到 bare;补推失败抛回重试 ----
{
  const bare = join(sandbox, "bare.git");
  const work = join(sandbox, "s5", "runtime", "repos", "o", "r");
  mkdirSync(work, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, "config", "user.email", "t@t");
  git(work, "config", "user.name", "t");
  writeFileSync(join(work, "f.txt"), "x\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "seed");
  git(work, "remote", "add", "origin", bare);
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-qb", P.branch);
  writeFileSync(join(work, "g.txt"), "y\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "evolve");

  const a = mkApi(join(sandbox, "s5"));
  const { doFetch } = mkFetch(() => ({}));
  setup(a.api, { repo: "o/r", remote: "https://git.internal.example/t/p.git", fetch: doFetch });
  await a.handlers.create_mr({ ...P, push_state: { pushed: false } });
  const heads = execFileSync("git", ["ls-remote", bare, `refs/heads/${P.branch}`], { encoding: "utf8" }).trim();
  ok(heads.includes(`refs/heads/${P.branch}`), "push_state.pushed=false → 消费端补推,head 分支在远端存在");
  ok(a.effects.some((e) => e.kind === "mr_created"), "补推后闭环回执");

  const b = mkApi(join(sandbox, "s5"));
  const f2 = mkFetch(() => ({}));
  setup(b.api, { repo: "o/r", remote: "https://git.internal.example/t/p.git", fetch: f2.doFetch });
  let err = "";
  try {
    await b.handlers.create_mr({ ...P, branch: "cospi/evolve/missing", push_state: { pushed: false } });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("分支补推失败"), `补推失败明确抛回重试(${err.slice(0, 40)})`);
}

rmSync(sandbox, { recursive: true, force: true });
console.log(fails ? `git-mr-test: ${fails} 处失败` : "git-mr-test: OK");
if (fails) process.exit(1);
