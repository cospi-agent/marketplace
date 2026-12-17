import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * insight-brief —— 周期挖掘简报(cospi#96 §4,规则先行、AI 摘要随后)。
 *
 * 分层(照 sls-shipper:采集 → 规则 → 汇总 → 投递,失败退避绝不 throw 出插件边界):
 * - 采集/规则层:api.onEvent 订阅事件流,四类确定性规则(零模型成本、可解释):
 *   ① budget.anomaly 预算异常——近 N 分钟同 user 成本突刺 / 当日成本超软水位;
 *   ② repeat.failure 重复失败——同 kind 连续失败计数,同 kind 成功清零;
 *   ③ effect.backlog effect 积压——入队未结算存量 / 窗口失败数达阈值(事件面等价口径);
 *   ④ timing.anomaly 时序异常——事件迟到 / 乱序。
 * - 汇总层:api.every 节拍巡检,到点(hour 当日幂等 / cron_s 固定节拍)把规则命中 + 数据面摘要
 *   攒成简报问题,按收件人可见性裁剪。
 * - 投递层:api.submit 建分析票(purpose=analysis,票面文本标记)交 executor agent 挖掘,
 *   报告挂票下回流(#87 全链同源);配了 channel/target 时随回执链推渠道(<adapter>:<target>)。
 *   建票失败指数退避重试、满 max_retries 丢弃计数,绝不向上抛。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/insight-brief/index.ts", "name": "insight-brief", "enabled": true,
 *     "permissions": ["events", "cron", "submit"],
 *     "config": { "user": "alice", "admin": true, "hour": 8, "channel": "feishu", "target": "oc_xxx" } }
 *
 * 关键设计与不变量:
 * - 能力面对账:events=api.onEvent 跑规则,cron=api.every 汇总与退避重试节拍,submit=api.submit 建
 *   分析票;仅此三项。无闸面 api.log / api.redact / api.stateDir / api.onStop。
 * - 分权随行(#77/#96 §2):命中按 user 桶归属(事件 subject `user:<u>` / data.user),简报按收件人
 *   裁剪——admin=全量(他人命中按 user 分列),self=仅本人命中与本人数据;**不跨 user 拼数**,
 *   简报里没有跨用户合计,系统级聚合只进 admin 简报。插件侧只收事件流自己算,不读他人数据面。
 * - 脱敏单一收口:命中摘要与整张简报出票前一律过 api.redact(报因不报值),凭据不出简报、不落日志。
 * - 失败不外溢:onEvent / 定时任务全 try/catch;建票失败退避重试(retry_base_s×2^(n-1) 封顶
 *   retry_max_s),满 max_retries 丢弃并计数(sent/dropped 落 <stateDir>/insight-brief.json)。
 * - 幂等:hour 模式命中目标小时且当日未汇总才建批(last_run_date);cron_s 模式按上次建批时刻
 *   节拍;在途批次不叠批,重试始终投同一份冻结文本(同内容不重复建票)。
 * - 无命中可预期:skip_when_empty=true 跳过本次(照记幂等标记);缺省产最小简报照发。
 */

/** 四类规则(封闭词表,简报与状态账共用)。 */
export type RuleName = "budget.anomaly" | "repeat.failure" | "effect.backlog" | "timing.anomaly";

/** 一条规则命中。summary 已脱敏且含真实数字;count=同 key 在本窗口的累计命中次数。 */
export interface Finding {
  rule: RuleName;
  /** 亚类:spike/over_watermark、<失败 kind>、queued/failed、late/reorder。 */
  kind: string;
  /** user 归属桶(事件 subject `user:<u>` / data.user;无归属="system")。 */
  bucket: string;
  summary: string;
  ts: string;
  count: number;
}

/** 收件人:简报按其可见性裁剪,并以其 user 建票(建票归属=收件人)。 */
export interface Recipient {
  user: string;
  /** true=全量(含他人命中分列与系统级聚合);缺省 false=仅本人(不带他人数据与聚合数字)。 */
  admin?: boolean;
  /** 渠道 adapter(如 feishu);给 target 时拼成 "<channel>:<target>" 随回执链回推。 */
  channel?: string;
  /** 渠道目标(群/会话 id);不给 channel/target 则不带渠道字段(报告只挂票/面板)。 */
  target?: string;
  /** 派单执行别名,缺省 worker。 */
  alias?: string;
}

interface BudgetRules {
  /** 突刺窗口(秒),缺省 600。 */
  window_s?: number;
  /** 突刺系数:窗口成本 ≥ 系数 × 基线窗口才算突刺,缺省 3。 */
  spike_factor?: number;
  /** 突刺最低绝对额(也是零基线时的兜底基线),缺省 0.5。 */
  min_cost?: number;
  /** 超水位系数:used ≥ soft × 系数 命中,缺省 1。 */
  watermark_factor?: number;
  /** 成本样本事件白名单,缺省 ["budget.soft"]。 */
  events?: string[];
}

interface FailureRules {
  /** 同 kind 连续失败命中阈值,缺省 3。 */
  min_count?: number;
  /** 追加的失败事件类型(在 stage.failed / ok=false / report.deliver_failed / exec.abandoned / human.timeout 之外)。 */
  events?: string[];
}

interface BacklogRules {
  /** 入队未结算存量阈值,缺省 10。 */
  queued_max?: number;
  /** 窗口失败数阈值,缺省 5。 */
  failed_max?: number;
  /** 失败计数窗口(秒),缺省 3600。 */
  window_s?: number;
  /** 入队事件类型,缺省 ["ticket.created","trigger.enqueued"]。 */
  queued_events?: string[];
  /** 结算事件类型(另加 stage.changed 终态),缺省 ["worker-report","exec.reported","report.delivered"]。 */
  settle_events?: string[];
}

interface TimingRules {
  /** 迟到界(秒):now - 事件 ts 超过即迟到,缺省 300。 */
  late_s?: number;
  /** 乱序容差(秒):ts 回退超过容差即乱序,缺省 60。 */
  reorder_grace_s?: number;
  /** 迟到/乱序计数命中阈值,缺省 3。 */
  min_count?: number;
}

export interface InsightBriefConfig {
  /** 收件人清单(分权裁剪单位);给定则忽略 user/channel/target 简写。 */
  recipients?: Recipient[];
  /** 单收件人简写:收件人 user,缺省 admin。 */
  user?: string;
  /** 单收件人简写:渠道 adapter,缺省 web(给了 target 才拼 "<channel>:<target>")。 */
  channel?: string;
  /** 单收件人简写:渠道目标。 */
  target?: string;
  /** 单收件人简写:执行别名,缺省 worker。 */
  alias?: string;
  /** 单收件人简写:admin 档,缺省 false(fail-closed,看全量显式 true)。 */
  admin?: boolean;
  /** 每天几点汇总(0-23,本地时区),缺省 8;与 cron_s 二选一。 */
  hour?: number;
  /** 固定节拍汇总(秒);给定则忽略 hour。 */
  cron_s?: number;
  /** 巡检节拍(秒),缺省 60:判汇总条件 + 到期重试(粒度即节拍)。 */
  tick_s?: number;
  /** true=无规则命中跳过本次汇总;缺省 false=产最小简报照发。 */
  skip_when_empty?: boolean;
  /** 待汇总命中上限(超出丢最旧并计数),缺省 200。 */
  max_findings?: number;
  rules?: { budget?: BudgetRules; failure?: FailureRules; backlog?: BacklogRules; timing?: TimingRules };
  /** 建票失败退避:缺省 max_retries=5、retry_base_s=30、retry_max_s=600。 */
  dispatch?: { max_retries?: number; retry_base_s?: number; retry_max_s?: number };
  /** 测试注入时钟(毫秒 epoch);缺省 Date.now。 */
  now?: () => number;
}

interface Ev {
  ts: number;
  type: string;
  subject: string;
  data: Record<string, unknown>;
  kind: string;
  bucket: string;
  ok: boolean | null;
  stage: string | null;
}

interface BucketStats {
  events: number;
  failures: number;
  cost: number;
  late: number;
  byType: Record<string, number>;
}

interface PerRecipientState {
  user: string;
  admin: boolean;
  channel: string | null;
  alias: string;
  status: "pending" | "sent" | "dropped";
  text: string;
  retries: number;
  next_ms: number;
  ticket: string | null;
}

interface Batch {
  created_ms: number;
  window_start: string;
  findings: Finding[];
  stats: Record<string, BucketStats>;
  per: Record<string, PerRecipientState>;
}

interface PersistState {
  last_run_date: string | null;
  last_dispatch_ms: number;
  findings: Finding[];
  stats: Record<string, BucketStats>;
  stats_since: string;
  batch: Batch | null;
  sent: number;
  dropped: number;
  overflow: number;
  tickets: { id: string; user: string; ts: string }[];
}

const MAX_TICKETS = 50;
const MAX_STATS_BUCKETS = 64;
const MAX_TYPES_PER_BUCKET = 32;
const TOP_TYPES = 3;
const SYSTEM = "system";

function intIn(v: unknown, dflt: number, lo: number, hi: number, name: string): number {
  const n = v === undefined ? dflt : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < lo || n > hi) {
    throw new Error(`insight-brief: ${name} 须为 ${lo}..${hi} 整数`);
  }
  return n;
}

function numIn(v: unknown, dflt: number, lo: number, hi: number, name: string): number {
  const n = v === undefined ? dflt : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < lo || n > hi) {
    throw new Error(`insight-brief: ${name} 须为 ${lo}..${hi} 数值`);
  }
  return n;
}

function strList(v: unknown, dflt: string[], name: string): string[] {
  if (v === undefined) return dflt;
  if (!Array.isArray(v) || v.some((t) => typeof t !== "string" || !t)) {
    throw new Error(`insight-brief: ${name} 须为非空字符串数组`);
  }
  return v as string[];
}

const fmtDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const fmtCost = (n: number): string => n.toFixed(2);

/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default function setup(api: PluginApi, config: InsightBriefConfig): void {
  // ── 配置硬闸(fail-closed,装载即拒)──
  const cfg = config ?? {};
  let recipients: Recipient[];
  if (cfg.recipients !== undefined) {
    if (!Array.isArray(cfg.recipients) || cfg.recipients.length === 0) {
      throw new Error("insight-brief: recipients 须为非空数组(或用 user/channel/target 简写)");
    }
    recipients = cfg.recipients;
  } else {
    recipients = [{ user: cfg.user ?? "admin", admin: cfg.admin, channel: cfg.channel, target: cfg.target, alias: cfg.alias }];
  }
  const seen = new Set<string>();
  for (const r of recipients) {
    if (!r || typeof r.user !== "string" || !r.user) throw new Error("insight-brief: recipients[].user 必填(非空字符串)");
    if (seen.has(r.user)) throw new Error(`insight-brief: recipients[].user 重复: ${r.user}`);
    seen.add(r.user);
    if (r.admin !== undefined && typeof r.admin !== "boolean") throw new Error("insight-brief: recipients[].admin 须为布尔");
    if (r.channel !== undefined && (typeof r.channel !== "string" || !r.channel)) throw new Error("insight-brief: recipients[].channel 须为非空字符串");
    if (r.target !== undefined && (typeof r.target !== "string" || !r.target)) throw new Error("insight-brief: recipients[].target 须为非空字符串");
    if (r.alias !== undefined && (typeof r.alias !== "string" || !r.alias)) throw new Error("insight-brief: recipients[].alias 须为非空字符串");
  }
  const hour = intIn(cfg.hour, 8, 0, 23, "hour");
  const cronS = cfg.cron_s === undefined ? 0 : intIn(cfg.cron_s, 0, 1, 86_400, "cron_s");
  const tickS = intIn(cfg.tick_s, 60, 1, 3_600, "tick_s");
  const skipWhenEmpty = cfg.skip_when_empty === true;
  const maxFindings = intIn(cfg.max_findings, 200, 1, 10_000, "max_findings");

  const rb = cfg.rules?.budget ?? {};
  const budgetWindowS = intIn(rb.window_s, 600, 1, 86_400, "rules.budget.window_s");
  const spikeFactor = numIn(rb.spike_factor, 3, 1, 1_000, "rules.budget.spike_factor");
  const minCost = numIn(rb.min_cost, 0.5, 0, 1_000_000, "rules.budget.min_cost");
  const watermarkFactor = numIn(rb.watermark_factor, 1, 0.01, 1_000, "rules.budget.watermark_factor");
  const budgetEvents = new Set(strList(rb.events, ["budget.soft"], "rules.budget.events"));

  const rf = cfg.rules?.failure ?? {};
  const minFailures = intIn(rf.min_count, 3, 1, 100, "rules.failure.min_count");
  const failureEvents = new Set(strList(rf.events, [], "rules.failure.events"));

  const rk = cfg.rules?.backlog ?? {};
  const queuedMax = intIn(rk.queued_max, 10, 1, 10_000, "rules.backlog.queued_max");
  const failedMax = intIn(rk.failed_max, 5, 1, 10_000, "rules.backlog.failed_max");
  const backlogWindowS = intIn(rk.window_s, 3_600, 1, 604_800, "rules.backlog.window_s");
  const queuedEvents = new Set(strList(rk.queued_events, ["ticket.created", "trigger.enqueued"], "rules.backlog.queued_events"));
  const settleEvents = new Set(strList(rk.settle_events, ["worker-report", "exec.reported", "report.delivered"], "rules.backlog.settle_events"));

  const rt = cfg.rules?.timing ?? {};
  const lateS = intIn(rt.late_s, 300, 1, 86_400, "rules.timing.late_s");
  const reorderGraceS = intIn(rt.reorder_grace_s, 60, 0, 3_600, "rules.timing.reorder_grace_s");
  const timingMin = intIn(rt.min_count, 3, 1, 100, "rules.timing.min_count");

  const dr = cfg.dispatch ?? {};
  const maxRetries = intIn(dr.max_retries, 5, 0, 20, "dispatch.max_retries");
  const retryBaseS = intIn(dr.retry_base_s, 30, 1, 3_600, "dispatch.retry_base_s");
  const retryMaxS = intIn(dr.retry_max_s, 600, 1, 86_400, "dispatch.retry_max_s");
  if (retryMaxS < retryBaseS) throw new Error("insight-brief: dispatch.retry_max_s 不得小于 retry_base_s");

  const now = cfg.now ?? (() => Date.now());

  // ── 脱敏单一收口:命中摘要/简报/日志一律经 api.redact 后才出门 ──
  const sanitize = (text: string): string => api.redact(text).text;

  // ── 状态账(<stateDir>/insight-brief.json,重启延续;坏文件=零账重建)──
  const stateFile = join(api.stateDir, "insight-brief.json");
  const load = (): PersistState => {
    let parsed: Partial<PersistState> = {};
    try {
      parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<PersistState>;
    } catch {
      // 无文件/坏文件=零账(重建,不吞业务错误)
    }
    return {
      last_run_date: typeof parsed.last_run_date === "string" ? parsed.last_run_date : null,
      last_dispatch_ms: typeof parsed.last_dispatch_ms === "number" ? parsed.last_dispatch_ms : 0,
      findings: Array.isArray(parsed.findings) ? parsed.findings.filter((f) => f && typeof f.summary === "string") : [],
      stats: parsed.stats && typeof parsed.stats === "object" ? parsed.stats : {},
      stats_since: typeof parsed.stats_since === "string" ? parsed.stats_since : new Date(now()).toISOString(),
      batch: parsed.batch && typeof parsed.batch === "object" ? parsed.batch : null,
      sent: typeof parsed.sent === "number" ? parsed.sent : 0,
      dropped: typeof parsed.dropped === "number" ? parsed.dropped : 0,
      overflow: typeof parsed.overflow === "number" ? parsed.overflow : 0,
      tickets: Array.isArray(parsed.tickets) ? parsed.tickets.slice(-MAX_TICKETS) : [],
    };
  };
  const state = load();
  const persist = (): void => {
    try {
      mkdirSync(api.stateDir, { recursive: true });
      writeFileSync(stateFile, JSON.stringify(state));
    } catch (err) {
      api.log(`insight-brief: 状态落盘失败 ${sanitize(err instanceof Error ? err.message : String(err))}`);
    }
  };

  // ── 规则状态(内存,计数器重启归零;命中落盘)──
  const findingIndex = new Map<string, Finding>();
  for (const f of state.findings) findingIndex.set(`${f.rule}:${f.kind}:${f.bucket}`, f);
  const samples = new Map<string, { ts: number; amount: number }[]>(); // R1:成本样本(窗口)
  const lastUsed = new Map<string, number>(); // R1:当日累计值上一采样
  const streaks = new Map<string, number>(); // R2:kind|bucket 连续失败数
  const failedAt: number[] = []; // R3:窗口失败时刻
  let queuedGauge = 0; // R3:入队未结算存量
  let queuedArmed = true; // R3:向上越阈才命中,回落后重新武装
  const timing = new Map<string, { late: number; reorder: number; lastTs: number }>(); // R4:bucket → 计数

  const bumpStats = (e: Ev, late: boolean, cost: number): void => {
    if (Object.keys(state.stats).length >= MAX_STATS_BUCKETS && !state.stats[e.bucket]) return;
    const b = (state.stats[e.bucket] ??= { events: 0, failures: 0, cost: 0, late: 0, byType: {} });
    b.events += 1;
    if (isFailure(e)) b.failures += 1;
    if (late) b.late += 1;
    b.cost += cost;
    if (Object.keys(b.byType).length < MAX_TYPES_PER_BUCKET || b.byType[e.type] !== undefined) {
      b.byType[e.type] = (b.byType[e.type] ?? 0) + 1;
    }
  };

  const addFinding = (rule: RuleName, kind: string, bucket: string, summary: string): void => {
    const safeKind = sanitize(kind); // 事件派生词也过收口(kind 可能带凭据字样,不落盘明文)
    const key = `${rule}:${safeKind}:${bucket}`;
    const prev = findingIndex.get(key);
    if (prev) {
      prev.count += 1;
      prev.ts = new Date(now()).toISOString();
      prev.summary = sanitize(summary);
      persist();
      return;
    }
    const f: Finding = { rule, kind: safeKind, bucket, summary: sanitize(summary), ts: new Date(now()).toISOString(), count: 1 };
    findingIndex.set(key, f);
    state.findings.push(f);
    while (state.findings.length > maxFindings) {
      const dropped = state.findings.shift();
      if (dropped) findingIndex.delete(`${dropped.rule}:${dropped.kind}:${dropped.bucket}`);
      state.overflow += 1;
    }
    persist();
  };

  // ── 事件归一:类型/主题/data 桶;user 归属=subject `user:<u>` 或 data.user(分权裁剪的键)──
  const normalize = (e: { ts: string; type: string; subject: string; data: unknown }): Ev => {
    const data = (e.data !== null && typeof e.data === "object" ? e.data : {}) as Record<string, unknown>;
    const type = String(e.type ?? "");
    const subject = String(e.subject ?? "");
    const parsed = Date.parse(String(e.ts ?? ""));
    const ts = Number.isFinite(parsed) ? parsed : now();
    const subjectUser = subject.startsWith("user:") ? subject.slice("user:".length) : null;
    const dataUser = typeof data.user === "string" && data.user ? data.user : null;
    const user = subjectUser ?? dataUser;
    const kind = typeof data.kind === "string" && data.kind ? data.kind : type;
    return {
      ts,
      type,
      subject,
      data,
      kind,
      bucket: user ? `user:${user}` : SYSTEM,
      ok: typeof data.ok === "boolean" ? data.ok : null,
      stage: typeof data.stage === "string" ? data.stage : null,
    };
  };

  const isFailure = (e: Ev): boolean =>
    failureEvents.has(e.type) ||
    e.ok === false ||
    (e.type === "stage.changed" && e.stage === "failed") ||
    e.type === "report.deliver_failed" ||
    e.type === "exec.abandoned" ||
    e.type === "human.timeout";

  const isSuccess = (e: Ev): boolean =>
    e.ok === true ||
    e.type === "report.delivered" ||
    (e.type === "stage.changed" && (e.stage === "ready" || e.stage === "ended"));

  /** R1:成本样本——data.cost/data.amount 为增量;data.used 为当日累计(差分;首采样与计数重置按从 0 起算)。 */
  const costSample = (e: Ev): number => {
    const cost = typeof e.data.cost === "number" ? e.data.cost : typeof e.data.amount === "number" ? e.data.amount : null;
    if (cost !== null) return Math.max(0, cost);
    const used = typeof e.data.used === "number" ? e.data.used : null;
    if (used === null) return 0;
    const prev = lastUsed.get(e.bucket);
    lastUsed.set(e.bucket, used);
    return Math.max(0, used - (prev !== undefined && used >= prev ? prev : 0));
  };

  // ── 四类规则(确定性、零模型成本;命中即攒 Finding,批内同 key 累计不重复列)──
  const ruleBudget = (e: Ev): number => {
    if (!budgetEvents.has(e.type)) return 0;
    const amount = costSample(e);
    const used = typeof e.data.used === "number" ? e.data.used : null;
    const soft = typeof e.data.soft === "number" ? e.data.soft : null;
    if (used !== null && soft !== null && soft > 0 && used >= soft * watermarkFactor) {
      addFinding(
        "budget.anomaly",
        "over_watermark",
        e.bucket,
        `当日成本 ${fmtCost(used)} ≥ 软水位 ${fmtCost(soft)}(系数 ${watermarkFactor})`,
      );
    }
    const list = samples.get(e.bucket) ?? [];
    list.push({ ts: e.ts, amount });
    while (list.length > 0 && e.ts - list[0].ts > 2 * budgetWindowS * 1000) list.shift();
    samples.set(e.bucket, list);
    const winSum = list.filter((s) => e.ts - s.ts <= budgetWindowS * 1000).reduce((a, s) => a + s.amount, 0);
    const prevSum = list
      .filter((s) => e.ts - s.ts > budgetWindowS * 1000 && e.ts - s.ts <= 2 * budgetWindowS * 1000)
      .reduce((a, s) => a + s.amount, 0);
    // 突刺=对基线窗口的相对跃升:无基线(上一窗口无成本)不判突刺,小额高倍数由 min_cost 兜底
    const hits = prevSum > 0 && winSum >= spikeFactor * prevSum && winSum >= minCost;
    if (hits) {
      addFinding(
        "budget.anomaly",
        "spike",
        e.bucket,
        `近 ${budgetWindowS}s 成本 ${fmtCost(winSum)} ≥ 突刺阈值 ${fmtCost(spikeFactor * prevSum)}(基线窗口 ${fmtCost(prevSum)},${(winSum / prevSum).toFixed(1)}×),样本 ${list.length}`,
      );
    }
    return amount;
  };

  const ruleFailure = (e: Ev): void => {
    const key = `${e.kind}|${e.bucket}`;
    if (isFailure(e)) {
      const n = (streaks.get(key) ?? 0) + 1;
      streaks.set(key, n);
      if (n >= minFailures) {
        addFinding("repeat.failure", e.kind, e.bucket, `${e.kind} 连续失败 ${n} 次(阈值 ${minFailures})`);
        streaks.set(key, 0); // 达阈值命中并清零(ops-alert 同款,防轰炸)
      }
      return;
    }
    if (isSuccess(e)) {
      // 同 kind 成功/落地清零;report.delivered 结的是 report.deliver_failed 的账
      streaks.set(key, 0);
      if (e.type === "report.delivered") streaks.set(`report.deliver_failed|${e.bucket}`, 0);
    }
  };

  const ruleBacklog = (e: Ev): void => {
    if (queuedEvents.has(e.type)) queuedGauge += 1;
    else if (settleEvents.has(e.type) || (e.type === "stage.changed" && (e.stage === "ended" || e.stage === "failed"))) {
      queuedGauge = Math.max(0, queuedGauge - 1);
    }
    if (queuedGauge >= queuedMax && queuedArmed) {
      queuedArmed = false;
      addFinding("effect.backlog", "queued", SYSTEM, `入队未结算存量 ${queuedGauge} ≥ 阈值 ${queuedMax}(入队-结算口径)`);
    } else if (queuedGauge < queuedMax) {
      queuedArmed = true;
    }
    if (isFailure(e)) {
      failedAt.push(e.ts);
      const cutoff = e.ts - backlogWindowS * 1000;
      while (failedAt.length > 0 && failedAt[0] < cutoff) failedAt.shift();
      if (failedAt.length >= failedMax) {
        addFinding("effect.backlog", "failed", SYSTEM, `${backlogWindowS}s 内失败 ${failedAt.length} ≥ 阈值 ${failedMax}(failed 口径)`);
        failedAt.length = 0; // 达阈值命中并清零
      }
    }
  };

  const ruleTiming = (e: Ev, late: boolean): void => {
    const t = timing.get(e.bucket) ?? { late: 0, reorder: 0, lastTs: Number.NEGATIVE_INFINITY };
    let touched = false;
    if (late) {
      t.late += 1;
      touched = true;
    }
    if (e.ts < t.lastTs - reorderGraceS * 1000) {
      t.reorder += 1;
      touched = true;
    }
    if (e.ts > t.lastTs) t.lastTs = e.ts;
    timing.set(e.bucket, t);
    if (t.late + t.reorder >= timingMin) {
      addFinding(
        "timing.anomaly",
        t.reorder > 0 && t.late > 0 ? "late+reorder" : t.reorder > 0 ? "reorder" : "late",
        e.bucket,
        `迟到 ${t.late} 条、乱序 ${t.reorder} 条(阈值 ${timingMin};迟到界 ${lateS}s/乱序容差 ${reorderGraceS}s)`,
      );
      timing.set(e.bucket, { late: 0, reorder: 0, lastTs: t.lastTs });
    } else if (!touched && t.late === 0 && t.reorder === 0) {
      timing.set(e.bucket, { late: 0, reorder: 0, lastTs: t.lastTs });
    }
  };

  api.onEvent((e) => {
    try {
      const ev = normalize(e);
      const late = now() - ev.ts > lateS * 1000;
      const cost = ruleBudget(ev);
      ruleFailure(ev);
      ruleBacklog(ev);
      ruleTiming(ev, late);
      bumpStats(ev, late, cost);
    } catch (err) {
      // 失败吞掉只记日志(报因不报值),绝不 throw 出插件边界
      api.log(`insight-brief: 事件处理异常,已吞掉 ${sanitize(err instanceof Error ? err.message : String(err))}`);
    }
  });

  // ── 汇总层:简报按收件人可见性裁剪;所有数字按 user 桶分列,绝不跨桶求和 ──
  const statsLine = (bucket: string, s: BucketStats): string => {
    const top = Object.entries(s.byType)
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_TYPES)
      .map(([t, n]) => `${t} ${n}`)
      .join(" / ");
    return `- ${bucket} — 事件 ${s.events}、失败 ${s.failures}、成本 ${fmtCost(s.cost)}、迟到 ${s.late}${top ? `;top: ${top}` : ""}`;
  };

  const composeBrief = (to: { user: string; admin: boolean }, batch: Batch): string => {
    const mine = `user:${to.user}`;
    const own = to.admin ? batch.findings : batch.findings.filter((f) => f.bucket === mine);
    const lines: string[] = [
      "[insight-brief] 周期挖掘简报 · purpose: analysis",
      `窗口: ${batch.window_start} ~ ${new Date(now()).toISOString()} · 收件人 ${to.user}(${to.admin ? "admin 全量" : "仅本人"})`,
      "任务: 基于下列规则命中与数据面摘要产出挖掘简报(异常解读、趋势归因、可行动项);结论只引用本票数据。",
      "",
      `一、规则命中(${own.length})`,
    ];
    if (own.length === 0) lines.push("无规则命中。");
    own.forEach((f, i) => {
      lines.push(`${i + 1}. [${f.rule}/${f.kind}][${f.bucket}] ${f.summary}(累计命中 ${f.count})`);
    });
    lines.push("", "二、数据面摘要(统计窗内;事件流自算,不跨 user 拼数)");
    const buckets = Object.keys(batch.stats)
      .filter((b) => to.admin || b === mine)
      .sort((a, b) => (a === SYSTEM ? 1 : b === SYSTEM ? -1 : a.localeCompare(b)));
    if (buckets.length === 0) lines.push("- (统计窗内无可见数据面记录)");
    for (const b of buckets) lines.push(statsLine(b, batch.stats[b]));
    lines.push("", "三、可见性口径");
    lines.push("- self=仅本人命中与本人数据;admin=全量,他人按 user 分列,不作跨 user 合计;数据不越收件人可见性。");
    return lines.join("\n");
  };

  // ── 投递层:api.submit 建分析票,失败指数退避、满 max_retries 丢弃计数,绝不 throw ──
  const drain = (): void => {
    const batch = state.batch;
    if (!batch) return;
    for (const per of Object.values(batch.per)) {
      if (per.status !== "pending" || now() < per.next_ms) continue;
      try {
        const { ticketId } = api.submit({
          text: per.text,
          user: per.user,
          ...(per.channel ? { channel: per.channel } : {}),
          alias: per.alias,
        });
        per.status = "sent";
        per.ticket = ticketId;
        state.sent += 1;
        state.tickets.push({ id: ticketId, user: per.user, ts: new Date(now()).toISOString() });
        state.tickets = state.tickets.slice(-MAX_TICKETS);
        api.log(`insight-brief: 挖掘简报已建票 ${ticketId}(${per.user},命中 ${batch.findings.length})`);
      } catch (err) {
        per.retries += 1;
        const reason = sanitize(err instanceof Error ? err.message : String(err));
        if (per.retries > maxRetries) {
          per.status = "dropped";
          state.dropped += 1;
          api.log(`insight-brief: 建票失败重试用尽(${reason}),丢弃 ${per.user} 的简报(累计丢弃 ${state.dropped})`);
        } else {
          const delayS = Math.min(retryMaxS, retryBaseS * 2 ** (per.retries - 1));
          per.next_ms = now() + delayS * 1000;
          api.log(`insight-brief: 建票失败(${reason}),${delayS}s 后第 ${per.retries}/${maxRetries} 次重试`);
        }
      }
    }
    if (Object.values(batch.per).every((p) => p.status !== "pending")) state.batch = null; // 批次落定,新命中断下一批
    persist();
  };

  const maybeDispatch = (): void => {
    if (state.batch) return; // 在途不叠批
    const t = now();
    const d = new Date(t);
    if (cronS > 0) {
      if (t - state.last_dispatch_ms < cronS * 1000) return;
    } else {
      const today = fmtDate(t);
      if (d.getHours() !== hour || state.last_run_date === today) return;
    }
    // 幂等标记先落(无命中跳过也照记,次窗口再来)
    state.last_dispatch_ms = t;
    if (cronS === 0) state.last_run_date = fmtDate(t);
    if (state.findings.length === 0 && skipWhenEmpty) {
      api.log("insight-brief: 本次窗口无规则命中,skip_when_empty 跳过建票");
      persist();
      return;
    }
    const batch: Batch = {
      created_ms: t,
      window_start: state.stats_since,
      findings: state.findings.splice(0),
      stats: state.stats,
      per: {},
    };
    for (const f of batch.findings) findingIndex.delete(`${f.rule}:${f.kind}:${f.bucket}`);
    state.stats = {};
    state.stats_since = new Date(t).toISOString();
    for (const r of recipients) {
      const channel = r.target ? `${r.channel ?? "web"}:${r.target}` : r.channel ?? null;
      batch.per[r.user] = {
        user: r.user,
        admin: r.admin === true,
        channel,
        alias: r.alias ?? "worker",
        status: "pending",
        text: sanitize(composeBrief({ user: r.user, admin: r.admin === true }, batch)),
        retries: 0,
        next_ms: 0,
        ticket: null,
      };
    }
    state.batch = batch;
    drain();
    persist();
  };

  const tick = async (): Promise<void> => {
    try {
      drain(); // 到期重试(退避)
      maybeDispatch(); // 到点建批 + 首投
    } catch (err) {
      api.log(`insight-brief: 定时任务异常,已吞掉 ${sanitize(err instanceof Error ? err.message : String(err))}`);
    }
  };
  api.every(tickS, tick);

  api.log(
    `insight-brief ready: 收件人 ${recipients.map((r) => `${r.user}${r.admin === true ? "(admin)" : ""}`).join(",")},` +
      `汇总 ${cronS > 0 ? `每 ${cronS}s` : `每日 ${hour} 点(本地)`},巡检 ${tickS}s,规则 budget(${[...budgetEvents].join("/")})/failure×${minFailures}/backlog(${queuedMax}/${failedMax})/timing(迟到 ${lateS}s)`,
  );
}
