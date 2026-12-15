// self-review 测试:零网络、独立跑(`node test/self-review.mjs`)。
// 覆盖:有活动才派单、无活动静默、同窗口幂等重跑不重复派、channel:target 拼接、text 脱敏、cron 间隔。
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { makeApi, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/self-review.ts");

const DAY = 86_400_000;

/** 在 <stateDir>/archive 下落一个归档文件,ageMs=多久以前(控制 mtime 落不落窗口)。 */
function archiveFile(stateDir, rel, ageMs = 0, content = "x") {
  const f = join(stateDir, "archive", rel);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, content);
  const t = Date.now() - ageMs;
  utimesSync(f, t / 1000, t / 1000);
}

// ── cron 间隔 = schedule_s ─────────────────────────────────────────────
{
  const { api, calls } = makeApi();
  setup(api, { schedule_s: 3600 });
  ok(calls.every.length === 1 && calls.every[0].seconds === 3600, "cron 间隔= schedule_s");
  ok(calls.stops.length === 1, "注册 onStop");
}
{
  const { api, calls } = makeApi();
  setup(api, {});
  ok(calls.every[0].seconds === 86400, "schedule_s 缺省 86400");
}

// ── 无活动静默:不派空日报 ─────────────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { window_days: 1 });
  await calls.every[0].job();
  ok(calls.submit.length === 0, "无归档活动不派单(静默跳过)");
  ok(calls.logs.length === 1, "静默跳过只留一行日志");

  archiveFile(stateDir, "old/day.jsonl", 10 * DAY); // 窗口外旧归档
  await calls.every[0].job();
  ok(calls.submit.length === 0, "窗口外旧归档不派单");
}

// ── 有活动才派单:text 含归档清单 ─────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { window_days: 1 });
  archiveFile(stateDir, "day-2026-12-16.jsonl");
  archiveFile(stateDir, "sessions/a.json", DAY / 2);
  archiveFile(stateDir, "old/x.json", 5 * DAY);
  await calls.every[0].job();
  ok(calls.submit.length === 1, "有活动派一张复盘工单");
  const t = calls.submit[0].text;
  ok(t.includes("day-2026-12-16.jsonl") && t.includes("sessions/a.json"), "text 含窗口内归档文件清单");
  ok(!t.includes("old/x.json"), "text 不含窗口外文件");
  ok(t.includes("结构化复盘") && t.includes("台账成本"), "text 是结构化复盘任务指令");
  ok(calls.submit[0].alias === "worker", "alias 缺省 worker");
  ok(calls.submit[0].channel === "cron:self-review", "无 channel/target 时 channel=cron:self-review");

  await calls.every[0].job(); // 重跑:无新归档
  ok(calls.submit.length === 1, "同窗口幂等重跑不重复派单");

  archiveFile(stateDir, "day-2026-12-16b.jsonl"); // 新归档 → 再派
  await calls.every[0].job();
  ok(calls.submit.length === 2, "窗口内有新归档才再派单");
}

// ── channel 拼接 <adapter>:<target> ──────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { channel: "feishu", target: "oc_123" });
  archiveFile(stateDir, "a.json");
  await calls.every[0].job();
  ok(calls.submit[0].channel === "feishu:oc_123", "target 存在 → channel:target");
}
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { target: "oc_123" });
  archiveFile(stateDir, "a.json");
  await calls.every[0].job();
  ok(calls.submit[0].channel === "web:oc_123", "只有 target → web:target");
}
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { channel: "feishu", alias: "reviewer" });
  archiveFile(stateDir, "a.json");
  await calls.every[0].job();
  ok(calls.submit[0].channel === "feishu", "只有 channel → 原样 channel");
  ok(calls.submit[0].alias === "reviewer", "alias 取 config.alias");
}

// ── 出站 text 脱敏零泄漏 ──────────────────────────────────────────────
{
  const secret = "sr-9f8e7d6c5b4a";
  const { api, calls, stateDir } = makeApi({ secrets: [secret] });
  setup(api, {});
  archiveFile(stateDir, `day-${secret}.jsonl`);
  await calls.every[0].job();
  ok(calls.submit.length === 1, "带凭据归档也派单");
  ok(!calls.submit[0].text.includes(secret), "submit text 无明文凭据");
  ok(calls.submit[0].text.includes("[REDACTED]"), "凭据已替换为 [REDACTED]");
}

// ── onStop 干净退出 ──────────────────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, {});
  for (const fn of calls.stops) await fn(); // 不抛
  ok(true, "onStop 调用不抛");
  archiveFile(stateDir, "a.json");
  await calls.every[0].job();
  ok(calls.submit.length === 0, "onStop 后不再派单");
}

finish();
