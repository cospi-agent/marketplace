// plugins/git-mr/index.ts 测试:多 provider 出站闭环,零网络(mock fetch + 本地 bare 仓)。
// 吸收主仓 tools/git-mr-test.mjs 全部覆盖面:① 422 语义 ② 三 provider URL/鉴权 ③ 纯 Git 模式
// ④ 内网 remote 不被 api.github.com 劫持 ⑤ 消费端补推;另补:幂等归并直查命中、GitLab 字段、
// fail-fast、出站脱敏、显式 provider=none、非 2xx 报错。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");

const SECRET = "s3cr3t-mr-probe"; // 出站脱敏探针(测试造假凭据,非真实 token)
const P = { ticketId: "t1", branch: "cospi/evolve/t1", title: "T", description: "D", summary: "变更摘要一行", push_state: { pushed: true, head_exists: true } };

/** 从 harness calls 取 create_mr 处理器 + 已入队效果。 */
const handler = (calls) => calls.onEffect.get("create_mr")[0];

// ---- fail-fast:缺 ticketId/branch ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  setup(api, { repo: "o/r", provider: "github", fetch: async () => res(200, []) });
  let err = "";
  try {
    await handler(calls)({ ...P, branch: "" });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("缺 ticketId/branch"), `缺 branch fail-fast 明确抛错(${err.slice(0, 40)})`);
}

// ---- ① 422 语义:缺 head → 带平台 message 明确报错,不伪装幂等命中 ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch } = mockFetch((call) => (call.method === "POST" ? res(422, { message: "Validation Failed: head 分支不存在" }) : res(200, [])));
  setup(api, { repo: "o/r", provider: "github", fetch: doFetch });
  let err = "";
  try {
    await handler(calls)(P);
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("422") && err.includes("head 分支不存在"), `缺 head 422 → 明确报错带平台 message(${err.slice(0, 50)})`);
  ok(!err.includes("未取到变更单链接"), "不伪装成幂等命中");
}
{
  // 422 撞既有单 → 归并复用;只发一次 POST(复用不补建)。
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  let posted = false;
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => {
    if (call.method === "POST") {
      posted = true;
      return res(422, { message: "pull request already exists" });
    }
    return res(200, posted ? [{ head: { ref: P.branch }, html_url: "https://gh/pr/7" }] : []);
  });
  setup(api, { repo: "o/r", provider: "github", fetch: doFetch });
  await handler(calls)(P);
  ok(calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === "https://gh/pr/7"), "422 并发撞既有单 → 归并复用(不重复建)");
  ok(fcalls.filter((c) => c.method === "POST").length === 1, "只发一次 POST(复用不补建)");
}

// ---- 幂等锚:直查(GET)命中同 head → 复用,零 POST ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(200, [{ head: { ref: P.branch }, html_url: "https://gh/pr/9" }]));
  setup(api, { repo: "o/r", provider: "github", fetch: doFetch });
  await handler(calls)(P);
  ok(calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === "https://gh/pr/9"), "直查命中同 head 单 → 复用链接");
  ok(fcalls.every((c) => c.method !== "POST"), "复用路径零建单 POST");
}

// ---- ② 三 provider:remote 自动识别 + URL 拼装/鉴权头 ----
for (const [remote, want, authCheck] of [
  ["git@github.com:o/r.git", "https://api.github.com/repos/o/r/pulls", (h) => h.authorization === "Bearer tok" && h.accept === "application/vnd.github+json"],
  ["https://gitlab.example/o/r.git", "https://gitlab.example/api/v4/projects/o%2Fr/merge_requests", (h) => h["private-token"] === "tok" && h.accept === "application/json"],
  ["https://gitea.example/o/r.git", "https://gitea.example/api/v1/repos/o/r/pulls", (h) => h.authorization === "token tok"],
]) {
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://x/new", web_url: "https://x/new" }) : res(200, [])));
  setup(api, { repo: "o/r", remote, fetch: doFetch });
  await handler(calls)(P);
  const find = fcalls.find((c) => c.method === "GET");
  const post = fcalls.find((c) => c.method === "POST");
  ok(!!find && find.url.startsWith(want), `remote 自动识别 URL:${find?.url.slice(0, 56)}`);
  ok(!!post && authCheck(post.headers), "鉴权头正确");
  ok(calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === "https://x/new"), "回执 mr_created 带链接");
}

// ---- GitLab 建单字段形状(source_branch/target_branch/description) ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { web_url: "https://gl/mr/3" }) : res(200, [])));
  setup(api, { repo: "o/r", base: "develop", remote: "https://gitlab.example/o/r.git", fetch: doFetch });
  await handler(calls)(P);
  const post = fcalls.find((c) => c.method === "POST");
  const body = JSON.parse(post.body);
  ok(body.source_branch === P.branch && body.target_branch === "develop" && body.description === "D", `GitLab 建单字段形状正确(${JSON.stringify(body).slice(0, 60)})`);
}

// ---- ③ 纯 Git 模式:零 API,回执带分支名+摘要 ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(200, {}));
  setup(api, { repo: "o/r", remote: "https://git.internal.example/t/p.git", fetch: doFetch });
  await handler(calls)(P);
  const rec = calls.effect.find((e) => e.kind === "mr_created");
  ok(fcalls.length === 0, "纯 Git 模式零 API 调用");
  ok(!!rec && rec.payload.branch === P.branch && rec.payload.summary === "变更摘要一行", "mr_created 回执带分支名+变更摘要");
}

// ---- 显式 provider=none:即使 remote 可识别也走纯 Git ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(200, {}));
  setup(api, { repo: "o/r", provider: "none", remote: "https://github.com/o/r.git", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.length === 0 && calls.effect.some((e) => e.kind === "mr_created"), "显式 provider=none → 纯 Git,零 API");
}

// ---- ④ 内网/自建 remote 不被 api.github.com 劫持(api_base 显式指对实例) ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(201, { html_url: "https://gh.corp/pr/1" }));
  setup(api, { repo: "o/r", api_base: "https://gh.corp.example/api/v3", remote: "https://git.corp.example/t/p.git", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.length > 0 && fcalls.every((c) => c.url.startsWith("https://gh.corp.example/")), `api_base 指自建实例,零 api.github.com 痕迹(${fcalls[0]?.url.slice(0, 40)})`);
}

// ---- 非 2xx(非 422):带 message 明确抛错 ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch } = mockFetch((call) => (call.method === "POST" ? res(500, { message: "boom" }) : res(200, [])));
  setup(api, { repo: "o/r", provider: "github", fetch: doFetch });
  let err = "";
  try {
    await handler(calls)(P);
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("500") && err.includes("boom"), `500 建单失败带平台 message(${err.slice(0, 40)})`);
}

// ---- 出站脱敏:title/description/summary 过 api.redact 后才进网络 body/回执 ----
{
  const { api, calls } = makeApi({ secrets: [SECRET], env: { GIT_PLATFORM_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/5" }) : res(200, [])));
  setup(api, { repo: "o/r", provider: "github", fetch: doFetch });
  await handler(calls)({ ...P, title: `标题 ${SECRET}`, description: `描述 ${SECRET}`, summary: `摘要 ${SECRET}` });
  const post = fcalls.find((c) => c.method === "POST");
  ok(!post.body.includes(SECRET) && post.body.includes("[REDACTED]"), "建单 body 脱敏(原文零泄漏)");
  const rec = calls.effect.find((e) => e.kind === "mr_created");
  ok(!JSON.stringify(rec).includes(SECRET), "mr_created 回执摘要脱敏");
}

// ---- ⑤ 消费端补推:push_state.pushed=false → 真推 bare;失败抛回重试 ----
{
  const sandbox = mkdtempSync(join(tmpdir(), "cospi-git-mr-"));
  const bare = join(sandbox, "bare.git");
  const work = join(sandbox, "s5", "runtime", "repos", "o", "r");
  mkdirSync(work, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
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

  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  api.stateDir = join(sandbox, "s5"); // 补推从 <stateDir>/runtime/repos/<repo> 出发,指向沙盒工作树
  const { fetch: doFetch } = mockFetch(() => res(200, {}));
  setup(api, { repo: "o/r", remote: "https://git.internal.example/t/p.git", fetch: doFetch });
  await handler(calls)({ ...P, push_state: { pushed: false } });
  const heads = execFileSync("git", ["ls-remote", bare, `refs/heads/${P.branch}`], { encoding: "utf8" }).trim();
  ok(heads.includes(`refs/heads/${P.branch}`), "push_state.pushed=false → 消费端补推,head 分支在远端存在");
  ok(calls.effect.some((e) => e.kind === "mr_created"), "补推后闭环回执");

  const b = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  b.api.stateDir = join(sandbox, "s5b"); // 仓不存在 → git push 秒失败,零网络
  const f2 = mockFetch(() => res(200, {}));
  setup(b.api, { repo: "o/r", remote: "https://git.internal.example/t/p.git", fetch: f2.fetch });
  let err = "";
  try {
    await handler(b.calls)({ ...P, branch: "cospi/evolve/missing", push_state: { pushed: false } });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("分支补推失败"), `补推失败明确抛回重试(${err.slice(0, 40)})`);
  rmSync(sandbox, { recursive: true, force: true });
}

// ---- ⑦ issue #11:本地托管仓短名 p.repo ≠ cfg.repo 远端 slug ----
{
  const sandbox = mkdtempSync(join(tmpdir(), "cospi-git-mr-s7-"));
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const seed = (work, bare) => {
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
  };

  // 7a:补推按载荷 p.repo 短名定位(runtime/repos/my-app),cfg.repo(org/my-app)目录并不存在
  const bare = join(sandbox, "bare.git");
  seed(join(sandbox, "s7", "runtime", "repos", "my-app"), bare);
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  api.stateDir = join(sandbox, "s7");
  const { fetch: doFetch } = mockFetch(() => res(200, {}));
  setup(api, { repo: "org/my-app", remote: "https://git.internal.example/t/p.git", fetch: doFetch });
  await handler(calls)({ ...P, repo: "my-app", push_state: { pushed: false } });
  const heads = execFileSync("git", ["ls-remote", bare, `refs/heads/${P.branch}`], { encoding: "utf8" }).trim();
  ok(heads.includes(`refs/heads/${P.branch}`), "⑦补推按 p.repo 短名定位本地仓(短名≠cfg.repo,head 在远端)");
  ok(calls.effect.some((e) => e.kind === "mr_created"), "⑦短名定位后闭环回执");

  // 7b:origin 探测同按短名;远端 API 路径仍用 cfg.repo slug
  const w2 = join(sandbox, "s7b", "runtime", "repos", "my-app");
  mkdirSync(w2, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", w2]);
  git(w2, "remote", "add", "origin", "https://gitlab.example/org/my-app.git");
  const b2 = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  b2.api.stateDir = join(sandbox, "s7b");
  const f2 = mockFetch((c) => (c.method === "GET" ? res(200, []) : res(201, { iid: 7, web_url: "https://gitlab.example/mr/7" })));
  setup(b2.api, { repo: "org/my-app", fetch: f2.fetch });
  await handler(b2.calls)({ ...P, repo: "my-app", push_state: { pushed: true } });
  const post = f2.calls.find((c) => c.method === "POST");
  ok(post && post.url.includes(`/projects/${encodeURIComponent("org/my-app")}/merge_requests`), `⑦origin 按短名探测,远端 API 仍用 cfg.repo slug(${String(post?.url).slice(0, 60)})`);

  // 7c:路径穿越防卫:p.repo 非法一律回退 cfg.repo(不逃出 runtime/repos/)
  const bare3 = join(sandbox, "bare3.git");
  seed(join(sandbox, "s7c", "runtime", "repos", "org", "my-app"), bare3);
  const b3 = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } });
  b3.api.stateDir = join(sandbox, "s7c");
  const f3 = mockFetch(() => res(200, {}));
  setup(b3.api, { repo: "org/my-app", remote: "https://git.internal.example/t/p.git", fetch: f3.fetch });
  await handler(b3.calls)({ ...P, repo: "../evil", push_state: { pushed: false } });
  const h3 = execFileSync("git", ["ls-remote", bare3, `refs/heads/${P.branch}`], { encoding: "utf8" }).trim();
  ok(h3.includes(`refs/heads/${P.branch}`), "⑦p.repo 路径穿越被拒,回退 cfg.repo 定位(未逃出 runtime/repos/)");
  rmSync(sandbox, { recursive: true, force: true });
}

finish();
