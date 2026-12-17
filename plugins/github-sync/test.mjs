// plugins/github-sync/index.ts 测试:事件 ingest、bot_login 过滤、幂等去重、HMAC 验签、
// 冲突判定纯函数、stage→幂等回写、出站脱敏。零网络(mock fetch + 模拟 http 入站)。
import { createHmac } from "node:crypto";
import { makeApi, mockFetch, res, makeReqRes, emitEvent, ok, finish } from "../../test/harness.mjs";

const { default: setup, decideConflict, classifyInbound } = await import("./index.ts");

const SECRET = "gh-sync-probe"; // 出站脱敏探针(测试造假凭据)

// ---- 纯函数:decideConflict 冲突三情形 ----
ok(decideConflict(undefined) === "ignore", "无票 → ignore");
ok(decideConflict("open") === "close" && decideConflict("queued") === "close", "未开工(open/queued) → close");
ok(decideConflict("working") === "hold_internal" && decideConflict("waiting_human") === "hold_internal", "内部执行中 → hold_internal");
ok(decideConflict("ready") === "settled" && decideConflict("failed") === "settled" && decideConflict("ended") === "settled", "已终态 → settled");

// ---- 纯函数:classifyInbound 派单/回声/关闭 ----
const cfg = { bot_login: "my-cospi-bot", dispatch_label: "cospi" };
{
  const r = classifyInbound(cfg, "issues", { action: "opened", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", body: "B", labels: [{ name: "cospi" }] } });
  ok(r.kind === "dispatch" && r.origin === "github:o/r#7" && r.title === "T" && r.body === "B", "opened+派单标 → dispatch(带 origin/title/body)");
}
{
  const r = classifyInbound(cfg, "issues", { action: "labeled", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [{ name: "cospi" }] } });
  ok(r.kind === "dispatch", "labeled+派单标 → dispatch");
}
{
  const r = classifyInbound(cfg, "issues", { action: "opened", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [] } });
  ok(r.kind === "ignore" && r.why === "无派单标记", "无派单标 → ignore");
}
{
  const r = classifyInbound(cfg, "issues", { action: "opened", sender: { login: "my-cospi-bot" }, repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [{ name: "cospi" }] } });
  ok(r.kind === "ignore" && r.why.includes("echo"), "bot_login 自发事件 → 回声吞(防回声)");
}
{
  const r = classifyInbound(cfg, "push", { repository: { full_name: "o/r" }, issue: { number: 7, title: "T" } });
  ok(r.kind === "ignore" && r.why === "非 issue 事件", "非 issue 事件 → ignore");
}
{
  const r = classifyInbound(cfg, "issues", { action: "closed", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [] } });
  ok(r.kind === "close" && r.origin === "github:o/r#7", "closed → close 动作");
}

// ---- setup fail-fast:bot_login 是防回声锚点,缺了不装 ----
{
  const { api } = makeApi({ env: { GITHUB_TOKEN: undefined, GITHUB_WEBHOOK_SECRET: undefined } });
  let err = "";
  try {
    setup(api, {});
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("bot_login required"), "缺 bot_login → 明确抛错");
}

// ---- 入站 webhook:验签/派单/归并/关闭/忽略 ----
const { api, calls } = makeApi({ secrets: [SECRET], env: { GITHUB_TOKEN: "tok", GITHUB_WEBHOOK_SECRET: "hs" } });
const tickets = new Map(); // origin -> {id, stage}
const closed = [];
api.findTicket = (origin) => tickets.get(origin) ?? null;
api.getTicket = (id) => ({ id, stage: "open", origin: "github:o/r#7" });
api.closeTicket = (id, note) => {
  closed.push([id, note]);
  return true;
};
setup(api, { bot_login: "my-cospi-bot", user: "u1", public: true, fetch: mockFetch(() => res(201, {})).fetch });

const wh = calls.http.find((h) => h.path === "webhook");
ok(!!wh && wh.method === "POST", "webhook 挂出 POST 路由");

async function fire(event, payload, sig) {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers = { "x-github-event": event };
  if (sig !== undefined) headers["x-hub-signature-256"] = sig;
  const { req, res: r, sent } = makeReqRes({ method: "POST", url: "/webhook", body: raw, headers });
  await wh.handler(req, r);
  return sent;
}
const hmac = (raw) => `sha256=${createHmac("sha256", "hs").update(raw).digest("hex")}`;
const issue = { action: "opened", repository: { full_name: "o/r" }, issue: { number: 7, title: "标题", body: "正文", labels: [{ name: "cospi" }] } };

{
  const sent = await fire("issues", issue, "sha256=deadbeef");
  ok(sent.status === 401 && sent.body.includes("bad signature"), "错 HMAC → 401 拒收");
}
{
  const sent = await fire("issues", "{not json", hmac("{not json"));
  ok(sent.status === 400 && sent.body.includes("bad json"), "坏 JSON → 400");
}
{
  const before = calls.submit.length;
  const sent = await fire("issues", issue, hmac(JSON.stringify(issue)));
  ok(sent.status === 201 && JSON.parse(sent.body).action === "dispatched", "验签通过+派单标 → 201 dispatched");
  const sub = calls.submit[calls.submit.length - 1];
  ok(calls.submit.length === before + 1 && sub.origin === "github:o/r#7" && sub.channel === "github:o/r", "建票 origin/channel 形态正确");
  ok(sub.text === "标题\n\n正文" && sub.user === "u1" && sub.public === true, "票文本/用户/public 透传");
}
{
  // 幂等去重:同 origin 已有票 → 归并,不再建票
  tickets.set("github:o/r#7", { id: "T9", stage: "open" });
  const before = calls.submit.length;
  const sent = await fire("issues", issue, hmac(JSON.stringify(issue)));
  ok(sent.status === 200 && JSON.parse(sent.body).action === "merged" && calls.submit.length === before, "同 origin 已有票 → merged 归并,零建票");
}
{
  // bot 回声:webhook 整条吞,零建票
  const echo = { ...issue, sender: { login: "my-cospi-bot" } };
  const before = calls.submit.length;
  const sent = await fire("issues", echo, hmac(JSON.stringify(echo)));
  ok(sent.status === 200 && JSON.parse(sent.body).action === "ignored" && calls.submit.length === before, "bot_login 回声 → ignored,零建票");
}
{
  // 外部 close:未开工票 → close 生效
  tickets.set("github:o/r#7", { id: "T9", stage: "open" });
  const closedEv = { action: "closed", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [] } };
  const sent = await fire("issues", closedEv, hmac(JSON.stringify(closedEv)));
  const body = JSON.parse(sent.body);
  ok(body.action === "close" && body.verdict === "close" && body.applied === true, "外部 close 落在 open 票 → close 生效");
  ok(closed.some(([id, note]) => id === "T9" && note.includes("github:o/r#7")), "closeTicket 带 origin 注记");
}
{
  // 外部 close:内部执行中 → 让位,不动票
  tickets.set("github:o/r#7", { id: "T9", stage: "working" });
  closed.length = 0;
  const closedEv = { action: "closed", repository: { full_name: "o/r" }, issue: { number: 7, title: "T", labels: [] } };
  const sent = await fire("issues", closedEv, hmac(JSON.stringify(closedEv)));
  const body = JSON.parse(sent.body);
  ok(body.verdict === "hold_internal" && body.applied === false && closed.length === 0, "外部 close 落在 working 票 → 内部为准,不动票");
}

// ---- 出站:stage.changed → 幂等回写入队(仅 github 来源票) ----
{
  const effBefore = calls.effect.length;
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "ready" });
  const eff = calls.effect.slice(effBefore);
  ok(eff.length === 1 && eff[0].kind === "gh_writeback" && eff[0].once === "gh:t1:ready", "github 来源票 stage 变化 → 幂等回写入队(once 锚)");
  ok(eff[0].payload.repo === "o/r" && eff[0].payload.issue === 7 && eff[0].payload.body === "cospi:stage:ready ticket=t1", "回写 payload 解析 origin → repo/issue");
}
{
  const effBefore = calls.effect.length;
  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "ready" }); // getTicket 返回 github origin
  await emitEvent(calls, "budget.warn", "ticket:t1", { stage: "ready" }); // 非 stage.changed
  ok(calls.effect.length === effBefore + 1, "非 stage 事件不入队");
}

// ---- 回写 handler:评论 API + 鉴权 + 出站脱敏 + 失败抛回 ----
{
  const { api: a2, calls: c2 } = makeApi({ secrets: [SECRET], env: { GITHUB_TOKEN: "tok", GITHUB_WEBHOOK_SECRET: undefined } });
  const { fetch: doFetch, calls: fcalls } = mockFetch(() => res(201, {}));
  setup(a2, { bot_login: "b", fetch: doFetch });
  const h = c2.onEffect.get("gh_writeback")[0];
  await h({ repo: "o/r", issue: 7, body: `cospi:stage:ready ticket=t1 ${SECRET}` });
  const call = fcalls[0];
  ok(call.url === "https://api.github.com/repos/o/r/issues/7/comments" && call.method === "POST", "回写发 issue 评论 API");
  ok(call.headers.authorization === "Bearer tok" && call.headers["content-type"] === "application/json", "Bearer 鉴权头");
  ok(!call.body.includes(SECRET) && call.body.includes("[REDACTED]"), "评论 body 出站脱敏(原文零泄漏)");
}
{
  const { api: a3, calls: c3 } = makeApi({ env: { GITHUB_TOKEN: undefined, GITHUB_WEBHOOK_SECRET: undefined } });
  const { fetch: doFetch } = mockFetch(() => res(500, {}));
  setup(a3, { bot_login: "b", base: "https://gh.corp.example/api/v3", fetch: doFetch });
  const h = c3.onEffect.get("gh_writeback")[0];
  let err = "";
  try {
    await h({ repo: "o/r", issue: 7, body: "x" });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("gh comments 500"), `回写失败明确抛回退避重试(${err})`);
}

finish();
