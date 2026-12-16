// plugins/github-mr/index.ts 测试:兼容别名转发行为(issue #61/#63 语义,对齐主仓 5de9b5c)。
// 一张测试聚焦别名契约:缺省 provider=github(探测失败不落纯 Git)、显式 provider/api_base 仍可切、
// 与 git-mr 主实现的行为差集恰为「缺省 GitHub 语义」。零网络(mock fetch)。
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");
const { default: gitMrSetup } = await import("../git-mr/index.ts");

const P = { ticketId: "t1", branch: "cospi/evolve/t1", title: "T", description: "D", summary: "S", push_state: { pushed: true } };
const handler = (calls) => calls.onEffect.get("create_mr")[0];

// ---- 旧 github-mr 配置形({repo, token, base},无 provider):缺省 GitHub 语义 ----
{
  const { api, calls } = makeApi();
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/1" }) : res(200, [])));
  setup(api, { repo: "o/r", token: "tok", base: "main", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.length > 0 && fcalls.every((c) => c.url.startsWith("https://api.github.com/repos/o/r/pulls")), `缺省走 GitHub API(${fcalls[0]?.url.slice(0, 48)})`);
  ok(calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === "https://gh/pr/1"), "闭环回执带链接");
}

// ---- 探测失败不落纯 Git:remote 无法识别/缺 remote → 仍按 GitHub 建单,零纯 Git 回执 ----
{
  const { api, calls } = makeApi();
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/2" }) : res(200, [])));
  setup(api, { repo: "o/r", token: "tok", remote: "https://git.corp.example/t/p.git", fetch: doFetch }); // 不认识的内网 remote
  await handler(calls)(P);
  ok(fcalls.some((c) => c.url.startsWith("https://api.github.com/")), "未知 remote 不落纯 Git,按 GitHub 建单");
  ok(!calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === ""), "不产出纯 Git 空链接回执");
}
{
  // remote 直接缺失(旧配置常见:runtime/repos 还没拉下仓)→ 同样不落纯 Git。
  const { api, calls } = makeApi();
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/3" }) : res(200, [])));
  setup(api, { repo: "o/r", token: "tok", fetch: doFetch }); // 无 remote,git 探测失败
  await handler(calls)(P);
  ok(fcalls.some((c) => c.url.startsWith("https://api.github.com/")), "remote 探测失败 → 仍按 GitHub,不静默落纯 Git");
}

// ---- 显式覆盖仍生效:provider+api_base 成对切换(5de9b5c 契约注释) ----
{
  const { api, calls } = makeApi();
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { web_url: "https://gl/mr/4" }) : res(200, [])));
  setup(api, { repo: "o/r", token: "tok", provider: "gitlab", api_base: "https://gitlab.example/api/v4", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.some((c) => c.url.startsWith("https://gitlab.example/api/v4/projects/")), "显式 provider=gitlab+api_base 切到 GitLab");
}
{
  const { api, calls } = makeApi();
  const { fetch: doFetch, calls: fcalls } = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://ghe/pr/5" }) : res(200, [])));
  setup(api, { repo: "o/r", token: "tok", api_base: "https://gh.corp.example/api/v3", fetch: doFetch });
  await handler(calls)(P);
  ok(fcalls.length > 0 && fcalls.every((c) => c.url.startsWith("https://gh.corp.example/")), "显式 api_base(GHE)指对实例");
}

// ---- 与 git-mr 主实现的差集恰为「缺省 GitHub 语义」:同配置经 git-mr → 纯 Git ----
{
  const alias = makeApi();
  const a = mockFetch((call) => (call.method === "POST" ? res(201, { html_url: "https://gh/pr/6" }) : res(200, [])));
  setup(alias.api, { repo: "o/r", token: "tok", remote: "https://git.corp.example/t/p.git", fetch: a.fetch });
  await handler(alias.calls)(P);

  const main = makeApi();
  const m = mockFetch(() => res(200, {}));
  gitMrSetup(main.api, { repo: "o/r", token: "tok", remote: "https://git.corp.example/t/p.git", fetch: m.fetch });
  await handler(main.calls)(P);

  ok(a.calls.some((c) => c.url.startsWith("https://api.github.com/")), "别名:未知 remote → GitHub API");
  ok(m.calls.length === 0 && main.calls.effect.some((e) => e.kind === "mr_created" && e.payload.url === ""), "git-mr:同配置 → 纯 Git(差集即缺省语义)");
}

finish();
