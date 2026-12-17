// ops-alert 测试:零网络。覆盖 冷却窗口去重/窗口过后再发、连续失败达阈值才告警、events 白名单
// 过滤、告警载荷脱敏零明文(effect 行 + 出站 body)、onEffect 失败 throw(退避重试)、onStop 干净退出。
import { makeApi, mockFetch, res, emitEvent, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/ops-alert.ts");

const INJECT = "leak-hush-s3cr3t"; // 注入密钥:告警摘要/出站 body 必须无明文
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ——— 0. 缺必填凭据:api.env.require 抛(fail-loud,装载即拒)———
{
  const { api } = makeApi({ env: { OPS_ALERT_WEBHOOK: undefined } });
  let threw = false;
  try {
    setup(api, {});
  } catch {
    threw = true;
  }
  ok(threw, "缺 OPS_ALERT_WEBHOOK 装载即抛(fail-loud)");
}

// ——— 1. 冷却窗口去重:同键事件只入队一次;窗口过后可再发 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, { ok: true }));
  const { api, calls } = makeApi({ env: { OPS_ALERT_WEBHOOK: "https://ops.example/hook" } });
  setup(api, { cooldown_s: 0.15, fetch: fakeFetch });
  await emitEvent(calls, "asset.drift", "s1", { phase: "canary", mode: "blue" });
  await emitEvent(calls, "asset.drift", "s1", { phase: "canary", mode: "green" });
  ok(calls.effect.length === 1, "冷却窗口内同键事件只一次 effect");
  ok(calls.logs.some((l) => l.includes("冷却")), "冷却吞掉有 api.log");
  const e = calls.effect[0];
  ok(e.kind === "alert" && e.payload.type === "asset.drift" && e.payload.subject === "s1", "effect 形状(kind/type/subject)");
  ok(typeof e.payload.summary === "string" && typeof e.payload.ts === "string", "payload 含 summary/ts");
  ok(/^alert:asset\.drift:s1:\d+$/.test(e.once), "once 键=alert:type:subject:分钟时间片(防风暴)");
  await sleep(300); // 越过 150ms 冷却窗口
  await emitEvent(calls, "asset.drift", "s1", { phase: "canary", mode: "red" });
  ok(calls.effect.length === 2, "窗口过后可再发");
  await emitEvent(calls, "asset.drift", "other", { phase: "x" });
  ok(calls.effect.length === 3, "不同 subject 键不受冷却影响");
}

// ——— 2. 失败聚合:连续失败达 min_failures 才告警,非失败阶段清零 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, { ok: true }));
  const { api, calls } = makeApi({ env: { OPS_ALERT_WEBHOOK: "https://ops.example/hook" } });
  setup(api, { min_failures: 3, fetch: fakeFetch });
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "failed" });
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "failed" });
  ok(calls.effect.length === 0, "2 次失败不告警(<min_failures)");
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "failed" });
  ok(calls.effect.length === 1 && calls.effect[0].payload.subject === "ticket:t1", "3 次达阈值告警并清零");
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "failed" });
  ok(calls.effect.length === 1, "清零后重新计数(第 4 次单发不再告警)");

  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "failed" });
  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "done" }); // 非失败打断连续性
  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "failed" });
  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "failed" });
  ok(calls.effect.length === 1, "非失败阶段清零连续计数(1+复位+2 不告警)");
  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "done" });
  ok(calls.effect.length === 1, "阶段推进本身不告警");
}

// ——— 3. events 白名单过滤 ———
{
  const { fetch: fakeFetch } = mockFetch(() => res(200, {}));
  const { api, calls } = makeApi({ env: { OPS_ALERT_WEBHOOK: "https://ops.example/hook" } });
  setup(api, { events: ["asset.drift"], fetch: fakeFetch });
  await emitEvent(calls, "budget.soft", "user:u1", { used: 90, soft: 80 });
  await emitEvent(calls, "stage.changed", "ticket:t3", { stage: "failed" });
  ok(calls.effect.length === 0, "白名单外事件忽略");
  await emitEvent(calls, "asset.drift", "s9", { phase: "p" });
  ok(calls.effect.length === 1, "白名单内事件入队");
}

// ——— 4. 告警载荷脱敏零明文(effect 行 + 出站 body)———
{
  let respond = () => res(200, { ok: true });
  const { fetch: fakeFetch, calls: fc } = mockFetch((call, i) => respond(call, i));
  const { api, calls } = makeApi({ secrets: [INJECT], env: { OPS_ALERT_WEBHOOK: "https://ops.example/hook" } });
  setup(api, { fetch: fakeFetch });
  await emitEvent(calls, "asset.drift", "s2", { diff: `assets/wallet.yaml ${INJECT} 被改` });
  const e = calls.effect[0];
  ok(!JSON.stringify(e.payload).includes(INJECT) && e.payload.summary.includes("[REDACTED]"), "effect 行脱敏零明文(diff 注入)");

  const deliver = calls.onEffect.get("alert")[0];
  await deliver(e.payload);
  ok(fc.length === 1 && fc[0].url === "https://ops.example/hook", "告警 POST webhook_url");
  const body = JSON.parse(fc[0].body);
  ok(body.type === "asset.drift" && body.subject === "s2" && typeof body.ts === "string", "body 含 type/subject/ts");
  ok(!fc[0].body.includes(INJECT), "出站 body 脱敏零明文");
  await deliver({ type: "asset.drift", subject: "s2", summary: `原始载荷 ${INJECT}`, ts: "2026-01-01T00:00:00Z" });
  ok(!fc[1].body.includes(INJECT) && fc[1].body.includes("[REDACTED]"), "投递前再脱敏(载荷含密钥也不外泄)");
}

// ——— 5. onEffect 失败 throw(交效果队列退避重试)———
{
  const { fetch: fakeFetch, calls: fc } = mockFetch(() => res(502, { error: "bad gateway" }));
  const { api, calls } = makeApi({ env: { OPS_ALERT_WEBHOOK: "https://ops.example/hook" } });
  setup(api, { fetch: fakeFetch });
  await emitEvent(calls, "budget.soft", "user:u9", { used: 99, soft: 80 });
  const deliver = calls.onEffect.get("alert")[0];
  await deliver(calls.effect[0].payload).then(() => ok(false, "投递失败应 throw"), () => ok(true, "投递失败 throw(可退避重试)"));
  ok(fc.length === 1, "失败也只 POST 一次(重试由效果队列调度)");
}

// ——— 6. onStop 干净退出:停机中止在途投递,句柄不悬空 ———
{
  const block = mockFetch(
    (call) =>
      new Promise((_, reject) => {
        if (call.signal?.aborted) reject(new Error("aborted"));
        else call.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const { api, calls } = makeApi({ env: { OPS_ALERT_WEBHOOK: "https://ops.example/hook" } });
  setup(api, { fetch: block.fetch });
  await emitEvent(calls, "budget.soft", "user:u2", { used: 95, soft: 80 });
  const deliver = calls.onEffect.get("alert")[0];
  const inflight = deliver(calls.effect[0].payload).then(() => false, () => true);
  for (const fn of calls.stops) fn();
  ok(await inflight, "onStop 中止在途投递(throw 交效果队列补发)");
  ok(true, "onStop 调用不抛");
}

finish();
