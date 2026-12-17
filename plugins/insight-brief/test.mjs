// plugins/insight-brief/index.ts 测试:mock 事件流 + 假时钟,确定性断言
//   ① 四类规则命中与不误报(预算突刺/超水位、重复失败、effect 积压、时序迟到/乱序)
//   ② 简报票内容含真实规则产出(purpose: analysis、真实数字、数据面摘要)
//   ③ 收件人分权裁剪(self 仅本人、admin 全量分列、零跨用户合计、渠道字段)
//   ④ 失败退避不 throw(退避节奏、满次丢弃计数、毒事件不外溢)
//   ⑤ 脱敏(凭据零明文进票/进日志)+ 配置硬闸 + 幂等 + skip_when_empty
// 零网络、不等真实时间。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");

const T0 = Date.UTC(2026, 11, 17, 3, 24, 0);
const HOUR = new Date(T0).getHours(); // 本地小时(与插件 hour 同口径,跨时区确定性)
let nowMs = T0;
const iso = () => new Date(nowMs).toISOString();

// ---- 夹具 ----
function brief(cfg = {}, { secrets = [] } = {}) {
  const { api, calls, stateDir } = makeApi({ secrets });
  setup(api, { now: () => nowMs, ...cfg });
  return { api, calls, stateDir };
}

const emit = async (calls, type, subject, data = {}, ts = iso()) => {
  for (const fn of calls.onEvent) await fn({ ts, type, subject, data });
};
const tick = async (calls) => {
  await calls.every[0].job();
};
const rejects = (cfg, msg) => {
  const { api } = makeApi();
  let threw = false;
  try {
    setup(api, { now: () => nowMs, ...cfg });
  } catch {
    threw = true;
  }
  ok(threw, msg);
};
const readState = (stateDir) => {
  try {
    return JSON.parse(readFileSync(join(stateDir, "insight-brief.json"), "utf8"));
  } catch {
    return { findings: [], batch: null, dropped: 0, sent: 0 }; // 尚无命中=未落盘
  }
};

// ================= 1. 配置硬闸(fail-closed,装载即拒) =================
nowMs = T0;
rejects({ hour: 24 }, "硬闸: hour 越界拒绝装载");
rejects({ cron_s: 0 }, "硬闸: cron_s < 1 拒绝装载");
rejects({ tick_s: 0 }, "硬闸: tick_s < 1 拒绝装载");
rejects({ max_findings: 0 }, "硬闸: max_findings < 1 拒绝装载");
rejects({ rules: { budget: { spike_factor: 0 } } }, "硬闸: spike_factor < 1 拒绝装载");
rejects({ rules: { timing: { min_count: 0 } } }, "硬闸: timing.min_count < 1 拒绝装载");
rejects({ dispatch: { retry_max_s: 10, retry_base_s: 30 } }, "硬闸: 退避封顶小于基数拒绝装载");
rejects({ recipients: [] }, "硬闸: recipients 空数组拒绝装载");
rejects({ recipients: [{ user: "" }] }, "硬闸: recipients[].user 空串拒绝装载");
rejects({ recipients: [{ user: "a" }, { user: "a" }] }, "硬闸: recipients[].user 重复拒绝装载");
{
  const { api } = makeApi();
  let okLoad = true;
  try {
    setup(api, { now: () => nowMs });
  } catch {
    okLoad = false;
  }
  ok(okLoad, "硬闸: 全缺省配置可装载");
}

// ================= 2. 规则①预算异常:超水位命中 / 突刺命中 / 不误报 =================
// (插件状态落盘 <stateDir>/insight-brief.json,逐规则用独立夹具读落盘 findings 断言)
const findingsOf = (stateDir) => readState(stateDir).findings;

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "alice" }, { user: "bob" }] });
  await emit(calls, "budget.soft", "user:alice", { used: 12, soft: 10 });
  await emit(calls, "budget.soft", "user:bob", { used: 0.2, soft: 999 });
  await emit(calls, "budget.soft", "user:bob", { used: 0.2, soft: 999 });
  const fs = findingsOf(stateDir);
  ok(
    fs.some((f) => f.rule === "budget.anomaly" && f.kind === "over_watermark" && f.bucket === "user:alice" && f.summary.includes("12.00") && f.summary.includes("10.00")),
    "预算①: used 12 ≥ soft 10 命中 over_watermark,摘要引用真实数字",
  );
  ok(!fs.some((f) => f.bucket === "user:bob"), "预算①: bob 未越水位、无成本样本,零命中(不误报)");
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "alice" }] });
  await emit(calls, "budget.soft", "user:alice", { used: 1, soft: 999 }, new Date(T0 - 800_000).toISOString()); // 基线窗口 1.00(累计按 0 起算)
  await emit(calls, "budget.soft", "user:alice", { used: 7, soft: 999 }, new Date(T0 - 100_000).toISOString()); // 差分 6.00 ≥ 3×1.00
  const fs = findingsOf(stateDir);
  ok(
    fs.some(
      (f) => f.rule === "budget.anomaly" && f.kind === "spike" && f.summary.includes("成本 6.00") && f.summary.includes("基线窗口 1.00"),
    ),
    "预算②: used 差分 6.00 对基线 1.00 突刺命中,摘要引用真实数字",
  );
  ok(fs.filter((f) => f.kind === "spike").length === 1, "预算②b: 无基线的首采样自身不判突刺(不误报)");
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "alice" }] });
  await emit(calls, "budget.soft", "user:alice", { used: 2, soft: 999 }, new Date(T0 - 800_000).toISOString()); // 基线窗口 2.00
  await emit(calls, "budget.soft", "user:alice", { used: 4, soft: 999 }, new Date(T0 - 100_000).toISOString()); // 差分 2.00,持平
  ok(findingsOf(stateDir).length === 0, "预算③: 窗口成本持平 2.00 vs 2.00 不算突刺,零命中(不误报)");
}

// ================= 3. 规则②重复失败:达阈值命中 / 未达不报 / 成功清零 / kind 不合并 =================
{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "alice" }] });
  await emit(calls, "report.deliver_failed", "ticket:t1", { user: "alice" });
  await emit(calls, "report.deliver_failed", "ticket:t1", { user: "alice" });
  ok(findingsOf(stateDir).length === 0, "失败①: 连续 2 次未达阈值 3,零命中(不误报)");
  await emit(calls, "report.deliver_failed", "ticket:t1", { user: "alice" });
  const fs = findingsOf(stateDir);
  ok(
    fs.some((f) => f.rule === "repeat.failure" && f.kind === "report.deliver_failed" && f.bucket === "user:alice" && f.summary.includes("连续失败 3 次")),
    "失败②: 同 kind 连续第 3 次命中,摘要引用真实计数",
  );
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "bob" }] });
  await emit(calls, "worker-report", "ticket:t2", { user: "bob", kind: "deliver_report", ok: false });
  await emit(calls, "worker-report", "ticket:t2", { user: "bob", kind: "deliver_report", ok: false });
  await emit(calls, "worker-report", "ticket:t2", { user: "bob", kind: "deliver_report", ok: true }); // 成功清零
  await emit(calls, "worker-report", "ticket:t2", { user: "bob", kind: "deliver_report", ok: false });
  await emit(calls, "worker-report", "ticket:t2", { user: "bob", kind: "deliver_report", ok: false });
  ok(!findingsOf(stateDir).some((f) => f.rule === "repeat.failure"), "失败③: 同 kind 成功清零后再计 2 次,不命中(不误报)");
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "alice" }] });
  await emit(calls, "report.deliver_failed", "ticket:t3", { user: "alice" });
  await emit(calls, "exec.abandoned", "ticket:t4", { user: "alice" });
  await emit(calls, "report.deliver_failed", "ticket:t3", { user: "alice" });
  await emit(calls, "exec.abandoned", "ticket:t4", { user: "alice" });
  ok(!findingsOf(stateDir).some((f) => f.rule === "repeat.failure"), "失败④: 两种 kind 各 2 次不合并计数(不误报)");
  await emit(calls, "report.deliver_failed", "ticket:t3", { user: "alice" });
  const fs = findingsOf(stateDir);
  ok(
    fs.filter((f) => f.rule === "repeat.failure").length === 1 &&
      fs.some((f) => f.kind === "report.deliver_failed" && f.summary.includes("连续失败 3 次")),
    "失败⑤: 混排后同 kind 第 3 次单独命中,exec.abandoned 仍不报",
  );
}

// ================= 4. 规则③effect 积压:queued/failed 达阈值命中 / 结算抵消不误报 =================
{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "carol" }] });
  for (let i = 0; i < 10; i++) await emit(calls, "ticket.created", "ticket:q1", { user: "carol" });
  let fs = findingsOf(stateDir);
  ok(
    fs.some((f) => f.rule === "effect.backlog" && f.kind === "queued" && f.bucket === "system" && f.summary.includes("存量 10")),
    "积压①: 入队未结算 10 ≥ 阈值命中,摘要引用真实计数",
  );
  for (let i = 0; i < 10; i++) await emit(calls, "worker-report", "ticket:q1", { user: "carol", ok: true }); // 全部结算
  for (let i = 0; i < 10; i++) await emit(calls, "ticket.created", "ticket:q2", { user: "carol" }); // 回落后再越阈
  fs = findingsOf(stateDir);
  const queued = fs.filter((f) => f.rule === "effect.backlog" && f.kind === "queued");
  ok(queued.length === 1 && queued[0].count === 2, "积压②: 越阈命中、回落后重新武装,同 key 累计不重复列");
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "carol" }] });
  for (let i = 0; i < 5; i++) await emit(calls, "ticket.created", "ticket:q3", { user: "carol" });
  for (let i = 0; i < 5; i++) await emit(calls, "report.delivered", "ticket:q3", { user: "carol" });
  ok(!findingsOf(stateDir).some((f) => f.rule === "effect.backlog"), "积压③: 入队 5 = 结算 5 存量归零,不命中(不误报)");
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "bob" }] });
  for (let i = 0; i < 4; i++) await emit(calls, "report.deliver_failed", "ticket:q4", { user: "bob" });
  ok(!findingsOf(stateDir).some((f) => f.rule === "effect.backlog"), "积压④: 窗口失败 4 未达阈值 5,不命中(不误报)");
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "bob" }] });
  for (let i = 0; i < 5; i++) await emit(calls, "report.deliver_failed", "ticket:q5", { user: "bob" });
  const fs = findingsOf(stateDir);
  ok(
    fs.some((f) => f.rule === "effect.backlog" && f.kind === "failed" && f.summary.includes("失败 5 ≥ 阈值 5")),
    "积压⑤: 窗口失败 5 ≥ 阈值命中(failed 口径),摘要引用真实计数",
  );
  ok(fs.filter((f) => f.rule === "repeat.failure").length === 1, "积压⑥: 同批重复失败规则照常命中一次(两规则独立)");
}

// ================= 5. 规则④时序异常:迟到 / 乱序命中,正常事件不误报 =================
{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "alice" }] });
  for (let i = 0; i < 3; i++) {
    await emit(calls, "stage.changed", "ticket:s1", { user: "alice" }, new Date(T0 - 600_000).toISOString());
  }
  const fs = findingsOf(stateDir);
  ok(
    fs.some((f) => f.rule === "timing.anomaly" && f.kind === "late" && f.bucket === "user:alice" && f.summary.includes("迟到 3 条")),
    "时序①: 3 条迟到事件命中 late,桶归属 user:alice",
  );
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "carol" }] });
  for (const off of [10, 90, 170, 250]) {
    await emit(calls, "stage.changed", "ticket:s2", { user: "carol" }, new Date(T0 - off * 1000).toISOString());
  }
  const fs = findingsOf(stateDir);
  ok(
    fs.some((f) => f.rule === "timing.anomaly" && f.kind === "reorder" && f.summary.includes("乱序 3 条")),
    "时序②: 时间戳三次回退超容差命中 reorder,摘要引用真实计数",
  );
  ok(!fs.some((f) => f.kind === "late"), "时序③: 乱序样本均未超迟到界,late 不误报");
}

{
  nowMs = T0;
  const { calls, stateDir } = brief({ recipients: [{ user: "alice" }] });
  for (let i = 0; i < 5; i++) await emit(calls, "stage.changed", "ticket:s3", { user: "alice" }, new Date(T0 + i * 1000).toISOString());
  ok(findingsOf(stateDir).length === 0, "时序④: 新鲜且有序的事件零命中(不误报)");
}

// ================= 6. 简报票:真实规则产出 + 分权裁剪 + 渠道字段 =================
{
  nowMs = T0;
  const { calls } = brief({
    recipients: [
      { user: "alice", channel: "feishu", target: "oc_a" }, // self:仅本人
      { user: "bob", admin: true }, // admin:全量分列
    ],
    hour: HOUR,
  });
  await emit(calls, "budget.soft", "user:alice", { used: 12, soft: 10 }); // alice 超水位
  for (let i = 0; i < 3; i++) await emit(calls, "report.deliver_failed", "ticket:b1", { user: "bob" }); // bob 连续失败
  for (let i = 0; i < 10; i++) await emit(calls, "ticket.created", "ticket:b2", { user: "carol" }); // 系统级积压
  await tick(calls);

  ok(calls.submit.length === 2, "简报①: 两位收件人各建一票");
  const byUser = Object.fromEntries(calls.submit.map((s) => [s.user, s]));
  ok(byUser.alice?.channel === "feishu:oc_a", "简报②: 配了 target 的收件人 channel=<adapter>:<target>");
  ok(byUser.bob?.channel === undefined, "简报③: 未配渠道的收件人不带 channel 字段(报告只挂票)");
  ok(byUser.alice?.alias === "worker" && byUser.bob?.alias === "worker", "简报④: 执行别名缺省 worker");

  const alice = byUser.alice.text;
  const bob = byUser.bob.text;
  ok(alice.includes("purpose: analysis") && bob.includes("purpose: analysis"), "简报⑤: 票面带 purpose: analysis 标记");
  ok(
    alice.includes("[budget.anomaly/over_watermark][user:alice]") && alice.includes("12.00") && alice.includes("10.00"),
    "简报⑥(收件人分权): alice 简报含本人真实规则产出(超水位 12.00/10.00)",
  );
  ok(!alice.includes("report.deliver_failed") && !alice.includes("user:bob"), "简报⑦(收件人分权): alice 简报无 bob 的命中");
  ok(!alice.includes("入队未结算") && !alice.includes("user:carol"), "简报⑧(收件人分权): alice 简报无系统级聚合与他人数据");
  ok(
    bob.includes("[repeat.failure/report.deliver_failed][user:bob]") &&
      bob.includes("[budget.anomaly/over_watermark][user:alice]") &&
      bob.includes("[effect.backlog/queued][system]"),
    "简报⑨(收件人分权): admin 简报全量,命中按 user/system 分列",
  );
  ok(!/\[(user:alice|user:bob|system)\].*合计/.test(bob) && !bob.includes("总计"), "简报⑩(分权): 简报零跨用户合计数字");
  ok(
    alice.includes("- user:alice — 事件 1、失败 0") && bob.includes("- user:bob — 事件 3、失败 3") && bob.includes("- user:carol — 事件 10"),
    "简报⑪: 数据面摘要按桶分列,数字来自事件流真实计数",
  );
  ok(!alice.includes("carol"), "简报⑫(分权): self 简报的数据面摘要也不含他人桶");
  ok(byUser.alice.text.includes("收件人 alice(仅本人)") && bob.includes("收件人 bob(admin 全量)"), "简报⑬: 票面标注可见性口径");
}

// ================= 7. 幂等:hour 当日一次 / 次日再来;cron_s 节拍 =================
{
  nowMs = T0;
  const { calls } = brief({ recipients: [{ user: "admin", admin: true }], hour: HOUR });
  await tick(calls);
  await tick(calls);
  ok(calls.submit.length === 1, "幂等①: hour 模式当日两次 tick 只建一票");
  nowMs += 24 * 3600 * 1000;
  await tick(calls);
  ok(calls.submit.length === 2, "幂等②: 次日同小时再建一票");
  nowMs += 24 * 3600 * 1000;
  const other = (HOUR + 1) % 24;
  const { calls: calls2 } = brief({ recipients: [{ user: "admin", admin: true }], hour: other });
  await tick(calls2);
  ok(calls2.submit.length === 0, "幂等③: 不在目标小时不建票");
}

{
  nowMs = T0;
  const { calls } = brief({ recipients: [{ user: "admin", admin: true }], cron_s: 60 });
  await tick(calls);
  nowMs += 30_000;
  await tick(calls);
  ok(calls.submit.length === 1, "幂等④: cron_s 节拍内不重复建票");
  nowMs += 30_000;
  await tick(calls);
  ok(calls.submit.length === 2, "幂等⑤: 满 cron_s 节拍再建票");
}

// ================= 8. 失败退避不 throw:退避节奏 / 满次丢弃计数 / 毒事件不外溢 =================
{
  nowMs = T0;
  const { api, calls, stateDir } = brief({ recipients: [{ user: "admin", admin: true }], hour: HOUR });
  const attempts = [];
  api.submit = (input) => {
    attempts.push(input);
    throw new Error("submit down");
  };
  await emit(calls, "budget.soft", "user:admin", { used: 12, soft: 10 });
  await tick(calls);
  ok(attempts.length === 1, "退避①: 建票失败被吞掉,tick 不 throw");
  let st = readState(stateDir);
  ok(st.batch.per.admin.retries === 1 && st.batch.per.admin.next_ms === T0 + 30_000, "退避②: 首败 30s 退避(retry_base_s 缺省)");
  await tick(calls);
  ok(attempts.length === 1, "退避③: 退避期内不重试(同下一次 tick 也不加投)");
  nowMs += 30_000;
  await tick(calls);
  st = readState(stateDir);
  ok(attempts.length === 2 && st.batch.per.admin.retries === 2 && st.batch.per.admin.next_ms === nowMs + 60_000, "退避④: 第二次 60s 指数退避");
  for (let i = 0; i < 5; i++) {
    nowMs += 600_000;
    await tick(calls); // 每次都超过当次退避窗口
  }
  st = readState(stateDir);
  ok(attempts.length === 6, "退避⑤: 1 投 + 5 重试满 max_retries 后停投");
  ok(st.dropped === 1 && st.batch === null, "退避⑥: 满次整份丢弃并计数,批次落定(不悬空、不 throw)");
  ok(st.findings.length === 0, "退避⑦: 丢弃批次的命中照常消费,不无限堆积");
}

{
  nowMs = T0;
  const { calls } = brief({ recipients: [{ user: "admin", admin: true }], cron_s: 60 });
  await emit(calls, "budget.soft", "user:admin", { used: "NaN", soft: null }); // 毒数据
  for (const fn of calls.onEvent) await fn({ ts: "not-a-date", type: 42, subject: null, data: "x" }); // 毒事件
  const evil = {
    get used() {
      throw new Error("boom"); // 载荷访问即炸(收口必须吞掉并记因)
    },
  };
  for (const fn of calls.onEvent) await fn({ ts: iso(), type: "budget.soft", subject: "user:admin", data: evil });
  await emit(calls, "budget.soft", "user:admin", { used: 12, soft: 10 });
  await tick(calls);
  ok(calls.submit.length === 1, "退避⑧: 毒事件被吞掉不 throw,正常事件照常进规则");
  ok(
    calls.submit[0].text.includes("一、规则命中(1)") && calls.submit[0].text.includes("over_watermark"),
    "退避⑨: 毒事件不产生垃圾命中,简报只有真实命中(不误报)",
  );
  ok(calls.logs.some((l) => l.includes("已吞掉") && l.includes("boom")), "退避⑩: 异常报因记日志(报因不报值,不静默)");
}

// ================= 9. 脱敏:凭据零明文进票/进日志 =================
{
  nowMs = T0;
  const secret = "s3cr3t-probe-000";
  const { calls } = brief({ recipients: [{ user: "admin", admin: true }], hour: HOUR }, { secrets: [secret] });
  for (let i = 0; i < 3; i++) {
    await emit(calls, "report.deliver_failed", "ticket:r1", { user: "admin", kind: `deliver ${secret}` });
  }
  await tick(calls);
  ok(calls.submit.length === 1, "脱敏①: 简报照常建票");
  const text = calls.submit[0].text;
  ok(!text.includes(secret) && text.includes("[REDACTED]"), "脱敏②: 简报文本凭据零明文(命中摘要过 api.redact)");
  ok(calls.redacted.length > 0, "脱敏③: 出票文本经 api.redact 单一收口");
  ok(calls.logs.every((l) => !l.includes(secret)), "脱敏④: 日志零明文凭据");
}

// ================= 10. 无命中窗口:skip_when_empty / 最小简报 =================
{
  nowMs = T0;
  const { calls } = brief({ recipients: [{ user: "admin", admin: true }], hour: HOUR, skip_when_empty: true });
  await tick(calls);
  await tick(calls);
  ok(calls.submit.length === 0, "空窗①: skip_when_empty 无命中不建票,且当日幂等不刷屏");
}

{
  nowMs = T0;
  const { calls } = brief({ recipients: [{ user: "admin", admin: true }], hour: HOUR });
  await tick(calls);
  ok(calls.submit.length === 1 && calls.submit[0].text.includes("无规则命中"), "空窗②: 缺省产最小简报照发");
}

finish();
