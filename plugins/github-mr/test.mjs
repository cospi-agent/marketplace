// plugins/github-mr/index.ts 测试:兼容别名转发行为(issue #61/#63 语义,对齐主仓 5de9b5c)。
// 一张测试聚焦别名契约:缺省 provider=github(探测失败不落纯 Git)、显式 provider/api_base 仍可切、
// 与 git-mr 主实现的行为差集恰为「缺省 GitHub 语义」。零网络(mock fetch)。
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");
const { default: gitMrSetup } = await import("../git-mr/index.ts");

const P = { ticketId: "t1", branch: "cospi/evolve/t1", title: "T", description: "D", summary: "S", push_state: { pushed: true } };
const handler = (calls) => calls.onEffect.get("create_mr")[0];

// ---- 旧 github-mr 配置形({repo, base},无 provider):缺省 GitHub 语义(凭据经 cospi env set github-mr:GITHUB_TOKEN) ----
{
  const { api, calls } = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/1" }) : res(200, [])));
  setup(api, { repo: "o/r", base: "main", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.length > 0 && fcalls.every((c) => c.url.startsWith("https://api.github.com/repos/o/r/pulls")), `缺省走 GitHub API(${fcalls[0]?.url.slice(0, 48)})`);
  ok(calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === "https://gh/pr/1"), "闭环回执带链接");
}

// ---- 探测失败不落纯 Git:remote 无法识别/缺 remote → 仍按 GitHub 建单,零纯 Git 回执 ----
{
  const { api, calls } = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/2" }) : res(200, [])));
  setup(api, { repo: "o/r", remote: "https://git.corp.example/t/p.git", fetch: doFetch }); // 不认识的内网 remote
  await handler(calls)(P);
  ok(fcalls.some((c) => c.url.startsWith("https://api.github.com/")), "未知 remote 不落纯 Git,按 GitHub 建单");
  ok(!calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === ""), "不产出纯 Git 空链接回执");
}
{
  // remote 直接缺失(旧配置常见:runtime/repos 还没拉下仓)→ 同样不落纯 Git。
  const { api, calls } = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/3" }) : res(200, [])));
  setup(api, { repo: "o/r", fetch: doFetch }); // 无 remote,git 探测失败
  await handler(calls)(P);
  ok(fcalls.some((c) => c.url.startsWith("https://api.github.com/")), "remote 探测失败 → 仍按 GitHub,不静默落纯 Git");
}

// ---- 显式覆盖仍生效:provider+api_base 成对切换(5de9b5c 契约注释) ----
{
  const { api, calls } = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { web_url: "https://gl/mr/4" }) : res(200, [])));
  setup(api, { repo: "o/r", provider: "gitlab", api_base: "https://gitlab.example/api/v4", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.some((c) => c.url.startsWith("https://gitlab.example/api/v4/projects/")), "显式 provider=gitlab+api_base 切到 GitLab");
}
{
  const { api, calls } = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://ghe/pr/5" }) : res(200, [])));
  setup(api, { repo: "o/r", api_base: "https://gh.corp.example/api/v3", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.length > 0 && fcalls.every((c) => c.url.startsWith("https://gh.corp.example/")), "显式 api_base(GHE)指对实例");
}

// ---- 与 git-mr 主实现的差集恰为「缺省 GitHub 语义」:同配置经 git-mr → 纯 Git ----
{
  const alias = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  const a = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/6" }) : res(200, [])));
  setup(alias.api, { repo: "o/r", remote: "https://git.corp.example/t/p.git", fetch: a.fetch });
  await handler(alias.calls)(P);

  const main = makeApi({ env: { GIT_PLATFORM_TOKEN: "tok" } }); // git-mr 主实现读自己的键
  const m = mockFetch(() => res(200, {}));
  gitMrSetup(main.api, { repo: "o/r", remote: "https://git.corp.example/t/p.git", fetch: m.fetch });
  await handler(main.calls)(P);

  ok(a.calls.some((c) => c.url.startsWith("https://api.github.com/")), "别名:未知 remote → GitHub API");
  ok(m.calls.length === 0 && main.calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === ""), "git-mr:同配置 → 纯 Git(差集即缺省语义)");
}

// ---- issue #11:本地托管仓短名 p.repo ≠ cfg.repo 远端 slug(别名同口径) ----
{
  const sandbox = mkdtempSync(join(tmpdir(), "cospi-ghmr-s7-"));
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const bare = join(sandbox, "bare.git");
  const work = join(sandbox, "s7", "runtime", "repos", "my-app");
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

  const { api, calls } = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  api.stateDir = join(sandbox, "s7");
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/9" }) : res(200, [])));
  setup(api, { repo: "org/my-app", fetch: doFetch });
  await handler(calls)({ ...P, repo: "my-app", push_state: { pushed: false } });
  const heads = execFileSync("git", ["ls-remote", bare, `refs/heads/${P.branch}`], { encoding: "utf8" }).trim();
  ok(
    heads.includes(`refs/heads/${P.branch}`) && fcalls.every((c) => c.url.startsWith("https://api.github.com/repos/org/my-app/")),
    "短名 p.repo 定位本地仓补推,远端 API 仍用 cfg.repo slug"
  );

  const bare2 = join(sandbox, "bare2.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare2]);
  const w2 = join(sandbox, "s7c", "runtime", "repos", "org", "my-app");
  mkdirSync(w2, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", w2]);
  git(w2, "config", "user.email", "t@t");
  git(w2, "config", "user.name", "t");
  writeFileSync(join(w2, "f.txt"), "x\n");
  git(w2, "add", "-A");
  git(w2, "commit", "-qm", "seed");
  git(w2, "remote", "add", "origin", bare2);
  git(w2, "push", "-q", "origin", "main");
  git(w2, "checkout", "-qb", P.branch);
  writeFileSync(join(w2, "g.txt"), "y\n");
  git(w2, "add", "-A");
  git(w2, "commit", "-qm", "evolve2");
  const b2 = makeApi({ env: { GITHUB_TOKEN: "tok" } });
  b2.api.stateDir = join(sandbox, "s7c");
  const f2 = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/10" }) : res(200, [])));
  setup(b2.api, { repo: "org/my-app", fetch: f2.fetch });
  await handler(b2.calls)({ ...P, repo: "../evil", push_state: { pushed: false } });
  const h2 = execFileSync("git", ["ls-remote", bare2, `refs/heads/${P.branch}`], { encoding: "utf8" }).trim();
  ok(h2.includes(`refs/heads/${P.branch}`), "p.repo 路径穿越被拒,回退 cfg.repo 定位(未逃出 runtime/repos/)");
  rmSync(sandbox, { recursive: true, force: true });
}

finish();
