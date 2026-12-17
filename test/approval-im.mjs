// approval-im 测试:零网络。覆盖 ①错签名/过期时间戳 401 ②approver 越界 403 ③合法决议 trigger
// 恰好一次 ④同 ref 重放 deduped 不二次 trigger ⑤发卡(签名/幂等)⑥发卡失败 throw 且 sent 未记
// ⑦出站/回写脱敏零明文 + onStop 干净退出。
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, mockFetch, res, makeReqRes, emitEvent, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/approval-im.ts");

const SECRET = "appr-hmac-s3cr3t";
const INJECT = "leak-hush-s3cr3t"; // 注入密钥:出站 body / trigger text 必须无明文

/** 决议请求体:先以 sig:"" 序列化并签名,再回填 64 位 hex(与插件验签材料一致)。 */
function signedDecision(secret, obj) {
  const draft = JSON.stringify({ ...obj, sig: "" });
  const sig = createHmac("sha256", secret).update(`${obj.ts}.${draft}`).digest("hex");
  return JSON.stringify({ ...obj, sig });
}

async function postDecision(handler, raw) {
  const { req, res: r, url, sent } = makeReqRes({ method: "POST", url: "/decision", body: raw });
  const ret = await handler(req, r, url);
  return { ret, sent };
}

const now = () => Math.floor(Date.now() / 1000);

// ——— 0. 缺必填凭据:api.env.require 抛(fail-loud,装载即拒)———
{
  const { api } = makeApi({ env: { APPROVAL_WEBHOOK_SECRET: undefined, APPROVAL_CARD_WEBHOOK: undefined } });
  let threw = false;
  try {
    setup(api, {});
  } catch {
    threw = true;
  }
  ok(threw, "缺 APPROVAL_WEBHOOK_SECRET 装载即抛(fail-loud)");
}

// ——— 1. 发卡:create_approval → POST 卡片(签名对得上、同 ref 幂等、失败可重发)———
{
  let respond = () => res(200, { ok: true });
  const { fetch: fakeFetch, calls: fc } = mockFetch((call, i) => respond(call, i));
  const { api, calls, stateDir } = makeApi({ secrets: [INJECT], env: { APPROVAL_WEBHOOK_SECRET: SECRET, APPROVAL_CARD_WEBHOOK: "https://cards.example/hook" } });
  setup(api, { fetch: fakeFetch });
  const handler = calls.onEffect.get("create_approval")[0];
  const payload = { ref: "apr-1", template_id: "tpl-refund", fields: { amount: 42, note: `申请 ${INJECT}` }, user: "alice", channel: "webapp:s1", person: "p-alice" };

  await handler(payload);
  ok(fc.length === 1, "发卡恰一次 POST");
  const call = fc[0];
  ok(call.method === "POST" && call.url === "https://cards.example/hook", "POST 到 target_channel");
  const card = JSON.parse(call.body);
  ok(card.ref === "apr-1" && call.body.includes("apr-1"), "body 含 ref");
  ok(card.template_id === "tpl-refund", "body 含 template_id");
  ok(JSON.stringify(card.approver_actions) === '["approve","reject"]', "approver_actions=approve/reject");
  ok(typeof card.summary === "string" && card.summary.includes("apr-1") && card.summary.includes("alice") && card.summary.includes("amount=42"), "摘要含工单号/发起人/字段");
  ok(!call.body.includes(INJECT) && call.body.includes("[REDACTED]"), "出站 body 脱敏零明文(fields 注入)");
  const ts = call.headers["x-cospi-timestamp"];
  ok(typeof ts === "string" && /^\d+$/.test(ts), "带 X-Cospi-Timestamp(unix 秒)");
  const wantSig = createHmac("sha256", SECRET).update(`${ts}.${call.body}`).digest("hex");
  ok(call.headers["x-cospi-signature"] === wantSig, "X-Cospi-Signature=hmac(ts.body) 对得上");

  await handler(payload); // 同 ref 重放
  ok(fc.length === 1, "重放同 ref 不再 POST(幂等)");

  respond = () => res(500, { error: "boom" });
  await handler({ ...payload, ref: "apr-2" }).then(() => ok(false, "发卡失败应 throw"), () => ok(true, "发卡失败 throw(交效果队列退避重试)"));
  ok(fc.length === 2, "失败那次确实 POST 过");
  const st = JSON.parse(readFileSync(join(stateDir, "approval-im.json"), "utf8"));
  ok(st.sent["apr-2"] === undefined, "sent 未记(失败不落幂等锚)");
  respond = () => res(200, { ok: true });
  await handler({ ...payload, ref: "apr-2" });
  ok(fc.length === 3, "失败重试可重发(同 ref 未记 sent 故不吞)");
  ok(JSON.parse(readFileSync(join(stateDir, "approval-im.json"), "utf8")).sent["apr-2"] !== undefined, "成功才记 sent");
}

// ——— 2. 无 target_channel:只登记 pending 不外发 ———
{
  const { fetch: fakeFetch, calls: fc } = mockFetch(() => res(200, {}));
  const { api, calls, stateDir } = makeApi({ env: { APPROVAL_WEBHOOK_SECRET: SECRET, APPROVAL_CARD_WEBHOOK: undefined } });
  setup(api, { fetch: fakeFetch });
  await calls.onEffect.get("create_approval")[0]({ ref: "apr-3", template_id: "t", fields: {}, user: "alice" });
  ok(fc.length === 0, "无 target_channel 不外发");
  const st = JSON.parse(readFileSync(join(stateDir, "approval-im.json"), "utf8"));
  ok(st.pending["apr-3"] !== undefined, "只登记 pending");
  ok(calls.logs.some((l) => l.includes("apr-3")), "api.log 有登记记录");
}

// ——— 3. 合法决议 → trigger 恰好一次;同 ref 重放 → deduped 不再 trigger ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls, stateDir } = makeApi({ env: { APPROVAL_WEBHOOK_SECRET: SECRET, APPROVAL_CARD_WEBHOOK: undefined } });
  setup(api, { fetch: fakeFetch });
  const handler = calls.http.find((h) => h.path === "decision").handler;
  await emitEvent(calls, "approval.created", "apr:apr-9"); // 预登记
  ok(JSON.parse(readFileSync(join(stateDir, "approval-im.json"), "utf8")).pending["apr-9"] !== undefined, "approval.created 预登记 pending");

  const raw = signedDecision(SECRET, { ref: "apr-9", decision: "approve", approver: "alice", ts: now() });
  const { sent } = await postDecision(handler, raw);
  ok(sent.status === 201 && JSON.parse(sent.body).ok === true, "首次决议 201 {ok:true}");
  ok(calls.trigger.length === 1, "trigger 恰好一次");
  const t = calls.trigger[0];
  ok(t.kind === "approval.decided" && t.key === "approval:apr-9" && t.source === "webhook", "trigger 形状(kind/key/source)");
  ok(t.text.includes("apr-9") && t.text.includes("approve"), "trigger text 含 ref/decision");

  const again = await postDecision(handler, raw); // 同 ref 重放
  ok(again.sent.status === 200 && JSON.parse(again.sent.body).deduped === true, "重放 200 {deduped:true}");
  ok(calls.trigger.length === 1, "重放不再 trigger(绝不重复回写)");
}

// ——— 4. 验签失败 401 / 过期时间戳 401 / approver 越界 403 / decision 非法 400 / ref 未登记 404 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ secrets: [INJECT], env: { APPROVAL_WEBHOOK_SECRET: SECRET, APPROVAL_CARD_WEBHOOK: undefined } });
  setup(api, { approvers: ["alice", "bob"], fetch: fakeFetch });
  const handler = calls.http.find((h) => h.path === "decision").handler;
  await emitEvent(calls, "approval.created", "apr:apr-10");
  await emitEvent(calls, "approval.created", "apr:apr-11");

  const badSig = JSON.stringify({ ...JSON.parse(signedDecision(SECRET, { ref: "apr-10", decision: "approve", approver: "alice", ts: now() })), sig: "0".repeat(64) });
  ok((await postDecision(handler, badSig)).sent.status === 401, "错签名 401");
  const stale = signedDecision(SECRET, { ref: "apr-10", decision: "approve", approver: "alice", ts: now() - 1000 });
  ok((await postDecision(handler, stale)).sent.status === 401, "过期时间戳 401(防重放)");
  ok(calls.trigger.length === 0, "401 不回写");

  const eve = signedDecision(SECRET, { ref: "apr-10", decision: "approve", approver: "eve", ts: now() });
  ok((await postDecision(handler, eve)).sent.status === 403, "approver 越界 403");

  const noList = signedDecision(SECRET, { ref: "apr-11", decision: "maybe", approver: "alice", ts: now() });
  ok((await postDecision(handler, noList)).sent.status === 400, "decision 非法 400");
  const ghost = signedDecision(SECRET, { ref: "apr-ghost", decision: "approve", approver: "alice", ts: now() });
  ok((await postDecision(handler, ghost)).sent.status === 404, "ref 未登记 404");
  ok(calls.trigger.length === 0, "4xx 均不回写");
}

// ——— 5. 脱敏:决议文本(注入密钥的 approver)零明文 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ secrets: [INJECT], env: { APPROVAL_WEBHOOK_SECRET: SECRET, APPROVAL_CARD_WEBHOOK: undefined } });
  setup(api, { fetch: fakeFetch });
  const handler = calls.http.find((h) => h.path === "decision").handler;
  await emitEvent(calls, "approval.created", "apr:apr-12");
  const raw = signedDecision(SECRET, { ref: "apr-12", decision: "approve", approver: `bob-${INJECT}`, ts: now() });
  ok((await postDecision(handler, raw)).sent.status === 201, "决议受理");
  const text = calls.trigger[0]?.text ?? "";
  ok(text.includes("[REDACTED]") && !text.includes(INJECT), "trigger text 脱敏零明文");
}

// ——— 6. onStop 干净退出:停机中止在途发卡,句柄不悬空 ———
{
  const block = mockFetch(
    (call) =>
      new Promise((_, reject) => {
        if (call.signal?.aborted) reject(new Error("aborted"));
        else call.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const { api, calls } = makeApi({ env: { APPROVAL_WEBHOOK_SECRET: SECRET, APPROVAL_CARD_WEBHOOK: "https://cards.example/hook" } });
  setup(api, { fetch: block.fetch });
  const handler = calls.onEffect.get("create_approval")[0];
  const inflight = handler({ ref: "apr-99", template_id: "t", fields: {}, user: "u" }).then(() => false, () => true);
  for (const fn of calls.stops) fn();
  ok(await inflight, "onStop 中止在途发卡(throw 交效果队列补发)");
  ok(true, "onStop 调用不抛");
}

finish();
