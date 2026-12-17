// plugins/git-sync/index.ts 测试:三 provider 派单、自我回写防环、幂等去重、签名/鉴权失败路径、
// 回写请求形状与脱敏,另覆盖冲突判定纯函数/provider 识别策略/stage→幂等回写入队。零网络。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, emitEvent, ok, finish } from "../../test/harness.mjs";

const { default: setup, decideConflict, classifyInbound, resolveProvider } = await import("./index.ts");

const SECRET = "git-sync-probe"; // 出站脱敏探针(测试造假凭据)

// ---- 纯函数:decideConflict 冲突三情形(与 github-sync 同语义) ----
ok(decideConflict(undefined) === "ignore", "无票 → ignore");
ok(decideConflict("open") === "close" && decideConflict("queued") === "close", "未开工(open/queued) → close");
ok(decideConflict("working") === "hold_internal" && decideConflict("waiting_human") === "hold_internal", "内部执行中 → hold_internal");
ok(decideConflict("ready") === "settled" && decideConflict("failed") === "settled", "已终态 → settled");

// ---- 纯函数:resolveProvider 识别策略(显式 > api_base > remote 探测) ----
{
  const r = resolveProvider({ provider: "gitlab", api_base: "https://a.example.com/api/v4", remote: "https://gitea.example.com/o/r.git" });
  ok(r.provider === "gitlab" && r.base === "https://a.example.com/api/v4", "显式 provider+api_base 优先");
  const gh = resolveProvider({ provider: "github" });
  ok(gh.provider === "github" && gh.base === "https://api.github.com", "显式 github 无 base → api.github.com");
  const ghe = resolveProvider({ api_base: "https://gh.example.com/api/v3" });
  ok(ghe.provider === "github" && ghe.base === "https://gh.example.com/api/v3", "api_base 形态(/api/v3)→ github(GHE)");
  const gl = resolveProvider({ api_base: "https://gitlab.example.com/api/v4" });
  ok(gl.provider === "gitlab", "api_base 形态(/api/v4)→ gitlab");
  const gt = resolveProvider({ remote: "git@gitea.example.com:o/r.git" });
  ok(gt.provider === "gitea" && gt.base === "https://gitea.example.com/api/v1", "remote 探测(git@gitea 主机)→ gitea API v1");
  const gr = resolveProvider({ remote: "https://github.com/o/r.git" });
  ok(gr.provider === "github" && gr.base === "https://api.github.com", "remote 探测(github.com)→ api.github.com");
  const none = resolveProvider({});
  ok(none.provider === "none" && none.base === null, "无任何来源 → none");
}

// ---- 纯函数:classifyInbound 三 provider 派单/关闭/回声/无标签 ----
const cfg = { bot_login: "my-cospi-bot", dispatch_label: "cospi" };
{
  const r = classifyInbound(cfg, "github", "issues", { action: "opened", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", body: "B", labels: [{ name: "cospi" }] } });
  ok(r.kind === "dispatch" && r.origin === "github:o/r#7" && r.title === "T" && r.body === "B", "GitHub opened+派单标 → dispatch");
  const l = classifyInbound(cfg, "github", "issues", { action: "labeled", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [{ name: "cospi" }] } });
  ok(l.kind === "dispatch", "GitHub labeled+派单标 → dispatch");
  const n = classifyInbound(cfg, "github", "issues", { action: "opened", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [] } });
  ok(n.kind === "ignore" && n.why === "无派单标记", "GitHub 无派单标 → ignore");
  const e = classifyInbound(cfg, "github", "issues", { action: "opened", sender: { login: "my-cospi-bot" }, repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [{ name: "cospi" }] } });
  ok(e.kind === "ignore" && e.why.includes("echo"), "GitHub bot_login 自发事件 → 回声吞");
  const c = classifyInbound(cfg, "github", "issues", { action: "closed", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [] } });
  ok(c.kind === "close" && c.origin === "github:o/r#7", "GitHub closed → close 动作");
  const p = classifyInbound(cfg, "github", "push", { repository: { full_name: "o/r" }, issue: { number: 7, title: "T" } });
  ok(p.kind === "ignore" && p.why === "非 issue 事件", "GitHub 非 issue 事件 → ignore");
}
{
  const glIssue = (action, labels = [{ title: "cospi" }]) => ({
    object_kind: "issue",
    user: { username: "alice" },
    project: { path_with_namespace: "g/p" },
    object_attributes: { action, iid: 3, title: "标题", description: "正文", labels },
  });
  const r = classifyInbound(cfg, "gitlab", "Issue Hook", glIssue("open"));
  ok(r.kind === "dispatch" && r.origin === "gitlab:g/p#3" && r.title === "标题" && r.body === "正文", "GitLab open+派单标 → dispatch");
  const u = classifyInbound(cfg, "gitlab", "Issue Hook", glIssue("update"));
  ok(u.kind === "dispatch", "GitLab update+派单标(加标签)→ dispatch");
  const n = classifyInbound(cfg, "gitlab", "Issue Hook", glIssue("update", [{ title: "bug" }]));
  ok(n.kind === "ignore" && n.why === "无派单标记", "GitLab update 无派单标 → ignore");
  const e = classifyInbound(cfg, "gitlab", "Issue Hook", { ...glIssue("open"), user: { username: "my-cospi-bot" } });
  ok(e.kind === "ignore" && e.why.includes("echo"), "GitLab bot_login 自发事件 → 回声吞");
  const c = classifyInbound(cfg, "gitlab", "Issue Hook", glIssue("close"));
  ok(c.kind === "close" && c.origin === "gitlab:g/p#3", "GitLab close → close 动作");
}
{
  const r = classifyInbound(cfg, "gitea", "issues", { action: "opened", repository: { full_name: "o/r" }, issue: { number: 5, title: "T", body: "B", labels: [{ name: "cospi" }] } });
  ok(r.kind === "dispatch" && r.origin === "gitea:o/r#5", "Gitea opened+派单标 → dispatch");
  const e = classifyInbound(cfg, "gitea", "issues", { action: "opened", sender: { login: "my-cospi-bot" }, repository: { full_name: "o/r" }, issue: { number: 5, title: "T", labels: [{ name: "cospi" }] } });
  ok(e.kind === "ignore" && e.why.includes("echo"), "Gitea bot_login 自发事件 → 回声吞");
}

// ---- setup fail-fast ----
{
  const { api } = makeApi({ env: { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: undefined } });
  let err = "";
  try {
    setup(api, {});
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("bot_login required"), "缺 bot_login → 明确抛错");
}
{
  const { api } = makeApi({ env: { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: undefined } });
  let err = "";
  try {
    setup(api, { bot_login: "b" });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("provider 无法识别"), "provider/api_base/remote 全缺 → 明确抛错");
}

// ---- 通用:模拟 webhook 入站 ----
const hmac256 = (secret, raw) => `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
const hmacRaw = (secret, raw) => createHmac("sha256", secret).update(raw).digest("hex");

function webhookOf(setupFn, config, env = { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: undefined }) {
  const made = makeApi({ secrets: [SECRET], env });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(201, {}));
  setupFn(made.api, { ...config, fetch: doFetch });
  const wh = made.calls.http.find((h) => h.path === "webhook");
  return { ...made, wh, fcalls };
}

async function fire(wh, payload, headers) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const { req, res: r, sent } = makeReqRes({ method: "POST", url: "/webhook", body: raw, headers });
  await wh.handler(req, r);
  return sent;
}

// ---- GitHub webhook:验签/派单/归并/防环/关闭 ----
{
  const { api, calls, wh } = webhookOf(setup, { provider: "github", bot_login: "my-cospi-bot", user: "u1", public: true }, { GIT_PLATFORM_TOKEN: "tok", GIT_SYNC_WEBHOOK_SECRET: "hs" });
  const tickets = new Map();
  const closed = [];
  api.findTicket = (origin) => tickets.get(origin) ?? null;
  api.closeTicket = (id, note) => {
    closed.push([id, note]);
    return true;
  };
  ok(!!wh && wh.method === "POST", "webhook 挂出 POST 路由");
  const issue = { action: "opened", repository: { full_name: "o/r" }, issue: { number: 7, title: "标题", body: `正文 ${SECRET}`, labels: [{ name: "cospi" }] } };

  {
    const sent = await fire(wh, issue, { "x-github-event": "issues", "x-hub-signature-256": "sha256=deadbeef" });
    ok(sent.status === 401 && calls.submit.length === 0 && calls.effect.length === 0, "GitHub 错 HMAC → 401 零入队");
  }
  {
    const sent = await fire(wh, "{not json", { "x-github-event": "issues", "x-hub-signature-256": hmac256("hs", "{not json") });
    ok(sent.status === 400 && sent.body.includes("bad json"), "坏 JSON → 400");
  }
  {
    const sent = await fire(wh, issue, { "x-github-event": "issues", "x-hub-signature-256": hmac256("hs", JSON.stringify(issue)) });
    ok(sent.status === 201 && JSON.parse(sent.body).action === "dispatched", "GitHub 验签通过+派单标 → 201 dispatched");
    const sub = calls.submit[calls.submit.length - 1];
    ok(sub.origin === "github:o/r#7" && sub.channel === "github:o/r", "GitHub 建票 origin/channel 形态正确");
    ok(sub.text === "标题\n\n正文 [REDACTED]" && sub.user === "u1" && sub.public === true, "票文本脱敏后透传(载荷入工单前脱敏)");
    ok(!calls.logs.some((l) => l.includes(SECRET)), "日志零明文(载荷入日志前脱敏)");
  }
  {
    tickets.set("github:o/r#7", { id: "T9", stage: "open" });
    const before = calls.submit.length;
    const sent = await fire(wh, issue, { "x-github-event": "issues", "x-hub-signature-256": hmac256("hs", JSON.stringify(issue)) });
    ok(sent.status === 200 && JSON.parse(sent.body).action === "merged" && calls.submit.length === before, "同 origin 已有票 → merged 归并,零建票(幂等去重)");
  }
  {
    const echo = { ...issue, sender: { login: "my-cospi-bot" } };
    const before = calls.submit.length;
    const sent = await fire(wh, echo, { "x-github-event": "issues", "x-hub-signature-256": hmac256("hs", JSON.stringify(echo)) });
    ok(sent.status === 200 && JSON.parse(sent.body).action === "ignored" && calls.submit.length === before, "GitHub bot_login 回声 → ignored,零建票(自我回写防环)");
  }
  {
    tickets.set("github:o/r#7", { id: "T9", stage: "open" });
    const closedEv = { action: "closed", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [] } };
    const sent = await fire(wh, closedEv, { "x-github-event": "issues", "x-hub-signature-256": hmac256("hs", JSON.stringify(closedEv)) });
    const body = JSON.parse(sent.body);
    ok(body.action === "close" && body.verdict === "close" && body.applied === true, "外部 close 落在 open 票 → close 生效");
    ok(closed.some(([id, note]) => id === "T9" && note.includes("github:o/r#7")), "closeTicket 带 origin 注记");
    tickets.set("github:o/r#7", { id: "T9", stage: "working" });
    closed.length = 0;
    const sent2 = await fire(wh, closedEv, { "x-github-event": "issues", "x-hub-signature-256": hmac256("hs", JSON.stringify(closedEv)) });
    const body2 = JSON.parse(sent2.body);
    ok(body2.verdict === "hold_internal" && body2.applied === false && closed.length === 0, "外部 close 落在 working 票 → 内部为准,不动票");
  }
}

// ---- GitLab webhook:X-Gitlab-Token 对时恒比/派单/防环/关闭 ----
{
  const { api, calls, wh } = webhookOf(setup, { provider: "gitlab", api_base: "https://gitlab.example.com/api/v4", bot_login: "my-cospi-bot" }, { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: "gl" });
  api.findTicket = () => null;
  const glIssue = (action, labels = [{ title: "cospi" }]) => ({
    object_kind: "issue",
    user: { username: "alice" },
    project: { path_with_namespace: "g/p" },
    object_attributes: { action, iid: 3, title: "标题", description: "正文", labels },
  });
  {
    const sent = await fire(wh, glIssue("open"), { "x-gitlab-event": "Issue Hook", "x-gitlab-token": "wrong" });
    ok(sent.status === 401 && calls.submit.length === 0, "GitLab 错 token → 401 零入队");
    const sent2 = await fire(wh, glIssue("open"), { "x-gitlab-event": "Issue Hook" });
    ok(sent2.status === 401 && calls.submit.length === 0, "GitLab 缺 token → 401 零入队");
  }
  {
    const sent = await fire(wh, glIssue("open"), { "x-gitlab-event": "Issue Hook", "x-gitlab-token": "gl" });
    ok(sent.status === 201 && JSON.parse(sent.body).action === "dispatched", "GitLab 验签通过+派单标 → 201 dispatched");
    const sub = calls.submit[calls.submit.length - 1];
    ok(sub.origin === "gitlab:g/p#3" && sub.channel === "gitlab:g/p" && sub.text === "标题\n\n正文", "GitLab 建票 origin/channel/文本形态正确");
  }
  {
    const before = calls.submit.length;
    const sent = await fire(wh, glIssue("update"), { "x-gitlab-event": "Issue Hook", "x-gitlab-token": "gl" });
    ok(sent.status === 201 && calls.submit.length === before + 1, "GitLab update(加标签)→ 派单(重复由归并去重吸收)");
    api.findTicket = () => ({ id: "TG", stage: "open" });
    const sent2 = await fire(wh, glIssue("update"), { "x-gitlab-event": "Issue Hook", "x-gitlab-token": "gl" });
    ok(sent2.status === 200 && JSON.parse(sent2.body).action === "merged" && calls.submit.length === before + 1, "GitLab 同 origin 已有票 → merged 零建票");
    api.findTicket = () => null;
  }
  {
    const echo = { ...glIssue("open"), user: { username: "my-cospi-bot" } };
    const before = calls.submit.length;
    const sent = await fire(wh, echo, { "x-gitlab-event": "Issue Hook", "x-gitlab-token": "gl" });
    ok(sent.status === 200 && JSON.parse(sent.body).action === "ignored" && calls.submit.length === before, "GitLab bot_login 回声 → ignored 零建票");
  }
  {
    api.findTicket = () => ({ id: "TG", stage: "open" });
    api.closeTicket = () => true;
    const sent = await fire(wh, glIssue("close"), { "x-gitlab-event": "Issue Hook", "x-gitlab-token": "gl" });
    const body = JSON.parse(sent.body);
    ok(body.action === "close" && body.verdict === "close" && body.applied === true, "GitLab close 落在 open 票 → close 生效");
    api.findTicket = () => null;
  }
}

// ---- Gitea webhook:X-Gitea-Token / X-Gitea-Signature(HMAC)双路径 ----
{
  const { api, calls, wh } = webhookOf(setup, { provider: "gitea", api_base: "https://gitea.example.com/api/v1", bot_login: "my-cospi-bot" }, { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: "gt" });
  api.findTicket = () => null;
  const issue = { action: "opened", repository: { full_name: "o/r" }, issue: { number: 5, title: "T", body: "B", labels: [{ name: "cospi" }] } };
  {
    const sent = await fire(wh, issue, { "x-gitea-event": "issues", "x-gitea-token": "wrong" });
    ok(sent.status === 401 && calls.submit.length === 0, "Gitea 错 token → 401 零入队");
    const sent2 = await fire(wh, issue, { "x-gitea-event": "issues" });
    ok(sent2.status === 401 && calls.submit.length === 0, "Gitea 缺 token/signature → 401 零入队");
  }
  {
    const sent = await fire(wh, issue, { "x-gitea-event": "issues", "x-gitea-token": "gt" });
    ok(sent.status === 201 && JSON.parse(sent.body).action === "dispatched", "Gitea X-Gitea-Token 验签通过 → dispatched");
    const sub = calls.submit[calls.submit.length - 1];
    ok(sub.origin === "gitea:o/r#5" && sub.channel === "gitea:o/r", "Gitea 建票 origin/channel 形态正确");
  }
  {
    const sent = await fire(wh, issue, { "x-gitea-event": "issues", "x-gitea-signature": hmacRaw("gt", JSON.stringify(issue)) });
    ok(sent.status === 201 && JSON.parse(sent.body).action === "dispatched", "Gitea X-Gitea-Signature(HMAC)验签通过 → dispatched");
    const sent2 = await fire(wh, issue, { "x-gitea-event": "issues", "x-gitea-signature": "deadbeef" });
    ok(sent2.status === 401, "Gitea 错 HMAC → 401 零入队");
  }
  {
    const echo = { ...issue, sender: { login: "my-cospi-bot" } };
    const before = calls.submit.length;
    const sent = await fire(wh, echo, { "x-gitea-event": "issues", "x-gitea-token": "gt" });
    ok(sent.status === 200 && JSON.parse(sent.body).action === "ignored" && calls.submit.length === before, "Gitea bot_login 回声 → ignored 零建票");
  }
}

// ---- 出站:stage.changed → 幂等回写入队(仅本平台来源票) ----
{
  const { api, calls } = makeApi({ env: { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: undefined } });
  api.getTicket = (id) => ({ id, stage: "open", origin: "gitlab:g/p#3" });
  setup(api, { provider: "gitlab", api_base: "https://gitlab.example.com/api/v4", bot_login: "b", fetch: mockFetch(() => res(201, {})).fetch });
  const effBefore = calls.effect.length;
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "ready" });
  const eff = calls.effect.slice(effBefore);
  ok(eff.length === 1 && eff[0].kind === "git_writeback" && eff[0].once === "gs:t1:ready", "本平台来源票 stage 变化 → 幂等回写入队(once 锚)");
  ok(eff[0].payload.repo === "g/p" && eff[0].payload.issue === 3 && eff[0].payload.body === "cospi:stage:ready ticket=t1", "回写 payload 解析 origin → repo/issue");
  const effBefore2 = calls.effect.length;
  await emitEvent(calls, "budget.warn", "ticket:t1", { stage: "ready" });
  api.getTicket = (id) => ({ id, stage: "open", origin: "github:o/r#7" });
  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "ready" });
  ok(calls.effect.length === effBefore2, "非 stage 事件/异平台 origin 票不入队");
}

// ---- 回写 handler:三平台评论 API 请求形状 + 出站脱敏 + 失败抛回 ----
{
  const { api: a2, calls: c2 } = makeApi({ secrets: [SECRET], env: { GIT_PLATFORM_TOKEN: "tok", GIT_SYNC_WEBHOOK_SECRET: undefined } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(201, {}));
  setup(a2, { provider: "github", bot_login: "b", fetch: doFetch });
  const h = c2.onEffect.get("git_writeback")[0];
  await h({ repo: "o/r", issue: 7, body: `cospi:stage:ready ${SECRET}` });
  const call = fcalls[0];
  ok(call.url === "https://api.github.com/repos/o/r/issues/7/comments" && call.method === "POST", "GitHub 回写发 issue 评论 API");
  ok(call.headers.authorization === "Bearer tok" && call.headers.accept === "application/vnd.github+json", "GitHub Bearer 鉴权头");
  ok(!call.body.includes(SECRET) && call.body.includes("[REDACTED]"), "评论 body 出站脱敏(原文零泄漏)");
}
{
  const { api: a3, calls: c3 } = makeApi({ secrets: [SECRET], env: { GIT_PLATFORM_TOKEN: "tok", GIT_SYNC_WEBHOOK_SECRET: undefined } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(201, {}));
  setup(a3, { provider: "gitlab", api_base: "https://gitlab.example.com/api/v4", bot_login: "b", fetch: doFetch });
  const h = c3.onEffect.get("git_writeback")[0];
  await h({ repo: "g/p", issue: 3, body: `cospi:stage:ready ${SECRET}` });
  const call = fcalls[0];
  ok(call.url === "https://gitlab.example.com/api/v4/projects/g%2Fp/issues/3/notes" && call.method === "POST", "GitLab 回写发 issue notes API(项目路径转义)");
  ok(call.headers["private-token"] === "tok" && !call.body.includes(SECRET) && call.body.includes("[REDACTED]"), "GitLab private-token 鉴权头 + body 脱敏");
}
{
  const { api: a4, calls: c4 } = makeApi({ secrets: [SECRET], env: { GIT_PLATFORM_TOKEN: "tok", GIT_SYNC_WEBHOOK_SECRET: undefined } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(201, {}));
  setup(a4, { provider: "gitea", api_base: "https://gitea.example.com/api/v1", bot_login: "b", fetch: doFetch });
  const h = c4.onEffect.get("git_writeback")[0];
  await h({ repo: "o/r", issue: 5, body: `cospi:stage:ready ${SECRET}` });
  const call = fcalls[0];
  ok(call.url === "https://gitea.example.com/api/v1/repos/o/r/issues/5/comments" && call.method === "POST", "Gitea 回写发 issue 评论 API");
  ok(call.headers.authorization === "token tok" && !call.body.includes(SECRET) && call.body.includes("[REDACTED]"), "Gitea token 鉴权头 + body 脱敏");
}
{
  const { api: a5, calls: c5 } = makeApi({ env: { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: undefined } });
  const { fetch: doFetch } = mockFetch(() => res(500, {}));
  setup(a5, { provider: "github", bot_login: "b", api_base: "https://gh.example.com/api/v3", fetch: doFetch });
  const h = c5.onEffect.get("git_writeback")[0];
  let err = "";
  try {
    await h({ repo: "o/r", issue: 7, body: "x" });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("git comments 500"), `回写失败明确抛回退避重试(${err})`);
}
{
  // remote 自动识别直接体现在回写 URL(GHE/自建走 host 级 API base)
  const { api: a6, calls: c6 } = makeApi({ env: { GIT_PLATFORM_TOKEN: undefined, GIT_SYNC_WEBHOOK_SECRET: undefined } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(201, {}));
  setup(a6, { bot_login: "b", remote: "git@gitlab.example.com:g/p.git", fetch: doFetch });
  const h = c6.onEffect.get("git_writeback")[0];
  await h({ repo: "g/p", issue: 3, body: "x" });
  ok(fcalls[0].url === "https://gitlab.example.com/api/v4/projects/g%2Fp/issues/3/notes", "remote 探测(git@gitlab 主机)→ 回写走 /api/v4");
}

finish();
