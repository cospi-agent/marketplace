// plugins/daily-brief/index.ts 测试:ICS 零依赖解析(折行/全天/跨天/时区)、聚合简报结构、
// 日历降级(fetch 失败/坏格式/HTTP 错)、无数据不崩溃(最小简报/ skip_when_empty)、
// hour 当日幂等 + cron_s 固定节拍、频道约定 <adapter>:<target>、脱敏零泄漏、装载校验。
// 零网络(注入 fetch + 注入时钟 now)。
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeApi, mockFetch, res, ok, finish } from "../../test/harness.mjs";

const { default: setup, parseIcs, buildBrief } = await import("./index.ts");

const SECRET = "daily-brief-probe-secret"; // 出站脱敏探针(测试造假凭据)
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
const FIXED = new Date(2026, 11, 16, 9, 5, 0); // 本地 2026-12-16 09:05
const todayYmd = ymd(FIXED);
const yestYmd = ymd(new Date(FIXED.getTime() - 86_400_000));
const tomorrowYmd = ymd(new Date(FIXED.getTime() + 86_400_000));

// ---- 纯函数:parseIcs ----
{
  const ics = `BEGIN:VCALENDAR
BEGIN:VEVENT
SUMMARY:拆行的会
 议标题
DTSTART;TZID=Asia/Shanghai:${todayYmd}T100000
DTEND;TZID=Asia/Shanghai:${todayYmd}T110000
END:VEVENT
BEGIN:VEVENT
SUMMARY:全天发布\\,注意
DTSTART;VALUE=DATE:${todayYmd}
END:VEVENT
BEGIN:VEVENT
SUMMARY:UTC 会
DTSTART:${todayYmd}T013000Z
END:VEVENT
END:VCALENDAR`;
  const evs = parseIcs(ics);
  ok(evs.length === 3, "parseIcs: 解析 3 个 VEVENT");
  ok(evs[0].summary === "拆行的会议标题", "parseIcs: 折行展开拼回一行");
  ok(evs[1].summary === "全天发布,注意" && evs[1].allDay, "parseIcs: 转义解码 + VALUE=DATE 全天");
  ok(evs[1].end - evs[1].start === 86_400_000, "parseIcs: 无 DTEND 全天事件按 1 天补");
  ok(evs[2].allDay === false && typeof evs[2].start === "number", "parseIcs: Z 时间解析为时刻");
  let threw = false;
  try {
    parseIcs("just some text");
  } catch {
    threw = true;
  }
  ok(threw, "parseIcs: 非 iCalendar 文本 → 抛错(调用方降级)");
  ok(parseIcs("BEGIN:VCALENDAR\nEND:VCALENDAR").length === 0, "parseIcs: 空日历 → 零事件不抛");
}

// ---- 纯函数:buildBrief 结构 ----
{
  const b = buildBrief("2026-12-16", [], [], [], []);
  ok(b.empty && b.text.includes("今日暂无日程、待办与新进展。"), "buildBrief: 全空 → 最小简报");
  const b2 = buildBrief("2026-12-16", [{ summary: "会", start: 0, end: 1, allDay: false }], [], [], []);
  ok(!b2.empty && b2.text.includes("■ 今日日程(1)") && !b2.text.includes("■ 待办"), "buildBrief: 空板块整块不出现");
}

// ---- setup fail-fast ----
{
  const { api } = makeApi({ env: { DAILY_BRIEF_ICS_URL: undefined } });
  let err = "";
  try {
    setup(api, { hour: 24 });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("hour"), "hour 越界 → 装载即拒");
}
{
  const { api } = makeApi({ env: { DAILY_BRIEF_ICS_URL: "ftp://cal.example.com/me.ics" } });
  let err = "";
  try {
    setup(api, {});
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("http(s)"), "非 http(s) 日历源(DAILY_BRIEF_ICS_URL)→ 装载即拒");
}

// ---- 聚合简报:ICS + 待办 + 邮件 + 归档进展,频道约定,脱敏 ----
{
  const { api, calls } = makeApi({ secrets: [SECRET], env: { DAILY_BRIEF_ICS_URL: "https://cal.example.com/me.ics" } });
  const notesDir = mkdtempSync(join(tmpdir(), "cospi-db-notes-"));
  writeFileSync(
    join(notesDir, "todo.md"),
    `# 计划\n- [ ] 完成季度报告\n- [x] 已办完的\n- [ ] 轮换 ${SECRET} 凭据\n`,
  );
  mkdirSync(join(notesDir, "mail"), { recursive: true });
  writeFileSync(join(notesDir, "mail", "weekly.eml"), `From: bot@example.com\nSubject: 周报汇总\nDate: Tue, 15 Dec 2026 08:00:00 +0800\n\nbody\n`);
  mkdirSync(join(api.stateDir, "archive", "reports"), { recursive: true });
  const q4 = join(api.stateDir, "archive", "reports", "q4.md");
  writeFileSync(q4, `# Q4 工单汇总\n`);
  utimesSync(q4, new Date(FIXED.getTime() - 3 * 3_600_000), new Date(FIXED.getTime() - 3 * 3_600_000)); // 落在近 24h 窗口

  const ics = `BEGIN:VCALENDAR
BEGIN:VEVENT
SUMMARY:评审会
DTSTART;TZID=Asia/Shanghai:${todayYmd}T100000
DTEND;TZID=Asia/Shanghai:${todayYmd}T110000
END:VEVENT
BEGIN:VEVENT
SUMMARY:发布日
DTSTART;VALUE=DATE:${todayYmd}
END:VEVENT
BEGIN:VEVENT
SUMMARY:昨天的会
DTSTART:${yestYmd}T100000
DTEND:${yestYmd}T110000
END:VEVENT
BEGIN:VEVENT
SUMMARY:跨天活动
DTSTART;VALUE=DATE:${yestYmd}
DTEND;VALUE=DATE:${tomorrowYmd}
END:VEVENT
END:VCALENDAR`;
  const { fetch: fakeFetch } = mockFetch(() => res(200, ics));
  setup(api, {
    hour: 9,
    channel: "feishu",
    target: "oc_1",
    sources: { notes_dir: notesDir },
    fetch: fakeFetch,
    now: () => FIXED.getTime(),
  });
  ok(calls.every[0].seconds === 3600, "hour 模式:每小时检查一次");
  await calls.every[0].job();

  ok(calls.submit.length === 1, "聚合完成 → 恰好 1 次回执链推送");
  const brief = calls.submit[0].text;
  ok(brief.includes("每日简报 2026-12-16"), "简报带日期标题");
  ok(brief.includes("10:00 评审会") && brief.includes("全天 发布日"), "今日日程:时刻/全天两种形态");
  ok(brief.includes("跨天活动"), "跨天事件与今日有交集 → 纳入");
  ok(!brief.includes("昨天的会"), "窗口外事件不进简报");
  ok(brief.includes("完成季度报告") && !brief.includes("已办完的"), "待办:未勾选 checkbox,已勾选不收");
  ok(brief.includes("周报汇总"), "邮件摘要:eml Subject 入简报");
  ok(brief.includes("reports/q4.md"), "近期工单进展:archive 窗口内产物入简报");
  ok(calls.submit[0].channel === "feishu:oc_1" && calls.submit[0].user === "cron", "频道约定 <adapter>:<target>");
  ok(!brief.includes(SECRET) && brief.includes("[REDACTED]"), "简报全文过 api.redact,零明文凭据");
  ok(calls.redacted.length >= 1, "出站前经 api.redact");
}

// ---- 日历降级:fetch 抛错 / 坏格式 / HTTP 错 → 简报照发(待办+工单汇总) ----
for (const [label, handler] of [
  ["fetch 抛错", () => Promise.reject(new Error("net down"))],
  ["坏格式", () => res(200, "definitely not ical")],
  ["HTTP 500", () => res(500, "boom")],
]) {
  const { api, calls } = makeApi({ env: { DAILY_BRIEF_ICS_URL: "https://cal.example.com/me.ics" } });
  const notesDir = mkdtempSync(join(tmpdir(), "cospi-db-notes-"));
  writeFileSync(join(notesDir, "t.md"), `- [ ] 降级也要见的待办\n`);
  const { fetch: fakeFetch } = mockFetch(handler);
  setup(api, {
    hour: 9,
    sources: { notes_dir: notesDir },
    fetch: fakeFetch,
    now: () => FIXED.getTime(),
  });
  await calls.every[0].job();
  const brief = calls.submit[0]?.text ?? "";
  ok(calls.submit.length === 1, `日历降级(${label}):简报照发不崩溃`);
  ok(!brief.includes("今日日程"), `日历降级(${label}):无日程板块`);
  ok(brief.includes("降级也要见的待办"), `日历降级(${label}):待办+工单汇总照发`);
}

// ---- 无数据不崩溃:最小简报 vs skip_when_empty ----
{
  const { api, calls } = makeApi({ env: { DAILY_BRIEF_ICS_URL: undefined } });
  setup(api, { hour: 9, now: () => FIXED.getTime() });
  await calls.every[0].job();
  ok(calls.submit.length === 1 && calls.submit[0].text.includes("今日暂无日程、待办与新进展。"), "无数据 → 产最小简报照发,不崩溃");
  ok(calls.submit[0].channel === "cron:daily-brief", "channel/target 都缺省 → cron:daily-brief");
}
{
  const { api, calls } = makeApi({ env: { DAILY_BRIEF_ICS_URL: undefined } });
  setup(api, { hour: 9, skip_when_empty: true, now: () => FIXED.getTime() });
  await calls.every[0].job();
  ok(calls.submit.length === 0, "无数据 + skip_when_empty → 跳过不发");
}

// ---- hour 模式:当日幂等 + 次日重发 + 小时不匹配不发 ----
{
  const { api, calls } = makeApi({ env: { DAILY_BRIEF_ICS_URL: undefined } });
  let nowMs = new Date(2026, 11, 16, 9, 0, 0).getTime();
  setup(api, { hour: 9, channel: "web", now: () => nowMs });
  const job = calls.every[0].job;
  await job();
  ok(calls.submit.length === 1, "hour 命中 → 发一次");
  await job();
  ok(calls.submit.length === 1, "同日重跑 → 当日幂等不重发");
  nowMs = new Date(2026, 11, 17, 9, 30, 0).getTime();
  await job();
  ok(calls.submit.length === 2, "次日同小时 → 再发");
  nowMs = new Date(2026, 11, 18, 10, 0, 0).getTime();
  await job();
  ok(calls.submit.length === 2, "小时不匹配 → 不发");
  ok(calls.submit[0].channel === "web", "只有 channel → 原样用作频道");
}

// ---- cron_s 模式:固定节拍直发(不受 hour/当日约束) ----
{
  const { api, calls } = makeApi({ env: { DAILY_BRIEF_ICS_URL: undefined } });
  setup(api, { cron_s: 7200, now: () => FIXED.getTime() });
  ok(calls.every[0].seconds === 7200, "cron_s 模式:按固定间隔注册");
  await calls.every[0].job();
  await calls.every[0].job();
  ok(calls.submit.length === 2, "cron_s 模式:每个节拍一张简报");
}

// ---- notes_dir 缺失 → 优雅降级不崩溃 ----
{
  const { api, calls } = makeApi({ env: { DAILY_BRIEF_ICS_URL: undefined } });
  setup(api, { hour: 9, sources: { notes_dir: "/nonexistent/notes-dir" }, now: () => FIXED.getTime() });
  await calls.every[0].job();
  ok(calls.submit.length === 1, "notes_dir 缺失 → 降级照发最小简报");
}

// ---- onStop:停机后任务不再跑 ----
{
  const { api, calls } = makeApi({ env: { DAILY_BRIEF_ICS_URL: "https://cal.example.com/me.ics" } });
  const { fetch: fakeFetch, calls: fetchCalls } = mockFetch(() => res(200, ""));
  setup(api, { hour: 9, fetch: fakeFetch, now: () => FIXED.getTime() });
  for (const fn of calls.stops) fn();
  await calls.every[0].job();
  ok(calls.submit.length === 0 && fetchCalls.length === 0, "onStop 后 tick 直接返回(零拉取零推送)");
}

finish();
