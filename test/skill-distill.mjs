// skill-distill 测试:零网络、独立跑(`node test/skill-distill.mjs`)。
// 覆盖:ready 事件落观察(其他 stage/类型不落、不存 note)、达阈值才派单、未达阈值不派、
// max_candidates 截断、同一 slug 幂等只派一次、观察落盘与出站脱敏、cron 间隔、onStop 干净退出。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, emitEvent, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/skill-distill.ts");

const readyData = (title, extra = {}) => ({ stage: "ready", note: "内部备注", title, channel: "web", durationMs: 5, stageSeq: 1, ...extra });

// ── 观察落盘:只记轻量摘要 ────────────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 2, interval_s: 600, max_candidates: 3 });
  ok(calls.every.length === 1 && calls.every[0].seconds === 600, "cron 间隔= interval_s");
  ok(calls.onEvent.length === 1, "订阅域事件");

  await emitEvent(calls, "stage.changed", "tkt1", readyData("Deploy Release Pipeline"));
  const obsFile = join(stateDir, "skill-distill", "observations.jsonl");
  const lines = readFileSync(obsFile, "utf8").trim().split("\n");
  ok(lines.length === 1, "ready 事件落一条观察");
  const obs = JSON.parse(lines[0]);
  ok(obs.ts && obs.subject === "tkt1" && obs.title === "Deploy Release Pipeline", "观察含 ts/subject/title");
  ok(Object.keys(obs).sort().join(",") === "subject,tags,title,ts", "观察只有 ts/subject/title/tags");
  ok(!("note" in obs), "绝不存 note 原文");
  ok(Array.isArray(obs.tags) && ["deploy", "release", "pipeline"].every((t) => obs.tags.includes(t)), "tags=标题小写关键词");

  await emitEvent(calls, "stage.changed", "tkt2", { stage: "running", note: "x", title: "Deploy Release Pipeline" });
  ok(readFileSync(obsFile, "utf8").trim().split("\n").length === 1, "非 ready stage 不落观察");
  await emitEvent(calls, "ticket.created", "tkt3", readyData("Deploy Release Pipeline"));
  ok(readFileSync(obsFile, "utf8").trim().split("\n").length === 1, "非 stage.changed 事件不落观察");
}

// ── 阈值派单 / 幂等 / 提炼票只读约束 ─────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 2, interval_s: 600, max_candidates: 3, alias: "smith" });

  await emitEvent(calls, "stage.changed", "tkt1", readyData("Release Deploy Checklist"));
  await calls.every[0].job();
  ok(calls.submit.length === 0, "未达阈值(min_occurrences)不派单");

  await emitEvent(calls, "stage.changed", "tkt2", readyData("release deploy checklist"));
  await calls.every[0].job();
  ok(calls.submit.length === 1, "达到阈值派一张提炼票");
  const t = calls.submit[0].text;
  ok(t.includes("skill-candidates/checklist-deploy-release.md"), "text 指定 skill-candidates/<slug>.md 草稿路径");
  ok(t.includes("禁止写 skills/") && t.includes("覆写"), "text 明确禁止写 skills/ 目录与覆写手工 skill");
  ok(t.includes("tkt1") && t.includes("tkt2"), "text 附观察样本供复现流程");
  ok(calls.submit[0].alias === "smith", "alias 取 config.alias");

  await calls.every[0].job();
  ok(calls.submit.length === 1, "同一 slug 幂等只提案一次");
}

// ── max_candidates 截断(下批续提剩余) ───────────────────────────────
{
  const { api, calls } = makeApi();
  setup(api, { min_occurrences: 2, interval_s: 600, max_candidates: 2 });
  for (const title of ["Alpha One", "alpha one", "Beta Two", "beta two", "Gamma Three", "gamma three"]) {
    await emitEvent(calls, "stage.changed", "t", readyData(title));
  }
  await calls.every[0].job();
  ok(calls.submit.length === 2, "本批提案数被 max_candidates 截断");
  await calls.every[0].job();
  ok(calls.submit.length === 3, "被截断的候选下批续提(不丢弃)");
  await calls.every[0].job();
  ok(calls.submit.length === 3, "全部提案完后不再派单");
}

// ── 观察落盘与出站 text 脱敏零泄漏 ───────────────────────────────────
{
  const secret = "hunter2-super-secret";
  const { api, calls, stateDir } = makeApi({ secrets: [secret] });
  setup(api, { min_occurrences: 1, interval_s: 600, max_candidates: 3 });
  await emitEvent(calls, "stage.changed", `tkt-${secret}`, readyData(`Deploy ${secret} Release`));
  const obsText = readFileSync(join(stateDir, "skill-distill", "observations.jsonl"), "utf8");
  ok(!obsText.includes(secret), "观察落盘脱敏(无明文凭据)");
  ok(obsText.includes("[REDACTED]"), "观察里凭据替换为 [REDACTED]");
  await calls.every[0].job();
  ok(calls.submit.length === 1, "脱敏后的观察照常提案");
  ok(!calls.submit[0].text.includes(secret), "submit text 无明文凭据");
  ok(calls.submit[0].text.includes("[REDACTED]"), "submit text 凭据替换为 [REDACTED]");
}

// ── onStop 干净退出 ──────────────────────────────────────────────────
{
  const { api, calls, stateDir } = makeApi();
  setup(api, { min_occurrences: 1, interval_s: 600 });
  for (const fn of calls.stops) await fn(); // 不抛
  ok(true, "onStop 调用不抛");
  await emitEvent(calls, "stage.changed", "tkt9", readyData("Shutdown Late Event"));
  ok(!existsSync(join(stateDir, "skill-distill", "observations.jsonl")), "onStop 后不再落观察");
  await calls.every[0].job();
  ok(calls.submit.length === 0, "onStop 后不再派单");
}

finish();
