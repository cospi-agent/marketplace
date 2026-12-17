import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * daily-brief —— 每日简报(issue #15)。
 *
 * cron 触发聚合四类素材成一张结构化简报:① 今日日程(可选 ICS 订阅,fetch 注入);② 待办
 * (notes_dir 的 *.md 未勾选 checkbox + <stateDir>/archive/ 窗口内 *.md);③ 邮件摘要
 * (notes_dir 的 *.eml Subject 清单);④ 近期工单进展(<stateDir>/archive/ 产物近 24h 变更)。
 * 全文过 api.redact 后经 api.submit 回执链推送,频道约定 <adapter>:<target>。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/daily-brief/index.ts", "name": "daily-brief", "enabled": true,
 *     "permissions": ["cron", "submit"],
 *     "config": { "hour": 8, "channel": "feishu", "target": "oc_xxx",
 *                 "sources": { "notes_dir": "/Users/me/notes" } } }
 *   凭据不进 config(issue#22 终态):日历订阅地址经 cospi env set daily-brief:DAILY_BRIEF_ICS_URL <值>
 *   供给(私键 `<插件名>:<KEY>`,api.env 读取;不配跳过日程段)。
 *
 * 关键设计与不变量:
 * - 节拍:cron_s 给定=固定间隔直发;否则 hour 模式=每小时检查、命中目标小时且当日未发才推
 *   (状态文件 <stateDir>/daily-brief.json 记 last_run_date,当日幂等)。
 * - 优雅降级:ICS 未配置/拉取失败/解析失败 → 只是没有"今日日程"板块,简报照发(待办+工单汇总);
 *   notes_dir 缺失同理。单个素材源坏了绝不拖垮整张简报。
 * - 无数据不崩溃:四板块全空 → 产最小简报"今日暂无日程、待办与新进展。"照发;
 *   config.skip_when_empty=true 则跳过不发。两种行为都可预期、可配置。
 * - 空板块整块不出现(结构化简报里只有有货的板块)。
 * - 出站文本(整张简报)一律先 api.redact——归档路径/笔记行/邮件主题都可能带凭据,不外泄明文。
 * - ICS 零依赖解析:行折叠展开、VEVENT 块、DTSTART/DTEND/SUMMARY;TZID 按本地时区近似,
 *   VALUE=DATE 按全天;事件与"今日"(本地日界)有交集才进简报。
 */

/** 可注入网络面(测试零网络);缺省 globalThis.fetch。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.3",
  env: [
    { name: "DAILY_BRIEF_ICS_URL", scope: "private", required: false, secret: true, desc: "私有日历订阅地址(整串含令牌;不配跳过日程段)" },
  ],
};

interface SourcesConfig {
  /** 笔记目录:*.md 抽未勾选待办("- [ ]"),*.eml 抽 Subject 走邮件摘要;缺失优雅降级。 */
  notes_dir?: string;
}

export interface DailyBriefConfig {
  /** 固定节拍(秒);给定则忽略 hour,到点直发。 */
  cron_s?: number;
  /** 每天几点发(0-23,本地时区),缺省 8;按整点检查 + 当日去重。 */
  hour?: number;
  /** 回推渠道名;<adapter>:<target> 约定里的 adapter。 */
  channel?: string;
  /** 回推目标(群/会话 id);给定时拼成 "<channel ?? web>:<target>"。 */
  target?: string;
  /** 派单执行别名,缺省 worker。 */
  alias?: string;
  sources?: SourcesConfig;
  /** true=全空时跳过不发;缺省 false=产最小简报照发。 */
  skip_when_empty?: boolean;
  /** 测试注入的网络面(部署无需配置)。 */
  fetch?: FetchLike;
  /** 测试注入时钟(毫秒 epoch);缺省 Date.now。 */
  now?: () => number;
}

export interface IcsEvent {
  summary: string;
  start: number;
  end: number;
  allDay: boolean;
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_TODOS = 20;
const MAX_MAILS = 10;
const MAX_PROGRESS = 20;
const PROGRESS_WINDOW_MS = 86_400_000;

const pad2 = (n: number): string => String(n).padStart(2, "0");
const fmtDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const fmtTime = (ms: number): string => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
const dayStartOf = (ms: number): number => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const dayEndOf = (ms: number): number => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
};

/** ICS 折行展开(续行以单个空格/制表符开头,拼回上一行)。 */
function unfold(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && out.length > 0) out[out.length - 1] += line.slice(1);
    else out.push(line);
  }
  return out;
}

/** ICS 时间值:YYYYMMDD=全天(本地零点);带 Z=UTC;浮点=本地。TZID 按本地近似。 */
function parseIcsTime(raw: string): { ms: number; allDay: boolean } | null {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (h === undefined) return { ms: new Date(+y, +mo - 1, +d).getTime(), allDay: true };
  return z
    ? { ms: Date.UTC(+y, +mo - 1, +d, +h, +mi, +s), allDay: false }
    : { ms: new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime(), allDay: false };
}

const unescapeIcs = (s: string): string => s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");

/** 零依赖 iCalendar 解析:VEVENT 块 → {summary, start, end, allDay};非 iCalendar 文本直接抛(调用方降级)。 */
export function parseIcs(text: string): IcsEvent[] {
  if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("daily-brief: 不是 iCalendar 文本");
  const events: IcsEvent[] = [];
  let cur: Record<string, string> | null = null;
  for (const line of unfold(text)) {
    const up = line.trim().toUpperCase();
    if (up === "BEGIN:VEVENT") {
      cur = {};
      continue;
    }
    if (up === "END:VEVENT") {
      if (cur) {
        const st = cur.DTSTART ? parseIcsTime(cur.DTSTART) : null;
        if (st) {
          const en = cur.DTEND ? parseIcsTime(cur.DTEND) : null;
          const end = en && en.ms > st.ms ? en.ms : st.ms + (st.allDay ? 86_400_000 : 3_600_000);
          events.push({ summary: unescapeIcs(cur.SUMMARY || "(无标题)"), start: st.ms, end, allDay: st.allDay });
        }
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const name = line.slice(0, idx).split(";")[0].trim().toUpperCase();
    if (name === "SUMMARY" || name === "DTSTART" || name === "DTEND") cur[name] = line.slice(idx + 1).trim();
  }
  return events;
}

interface NoteScan {
  todos: { file: string; text: string }[];
  mails: { date: string; subject: string }[];
}

/** 扫笔记目录:*.md 未勾选 checkbox → 待办;*.eml 头(Subject/Date)→ 邮件摘要。 */
function scanNotes(dir: string): NoteScan {
  const out: NoteScan = { todos: [], mails: [] };
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = join(d, e.name);
      if (e.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = relative(dir, full).split(sep).join("/");
      if (e.name.endsWith(".md")) {
        let text = "";
        try {
          text = readFileSync(full, "utf8");
        } catch {
          continue;
        }
        for (const line of text.split("\n")) {
          const m = line.match(/^\s*[-*]\s+\[ \]\s+(.+)$/);
          if (m) out.todos.push({ file: rel, text: m[1].trim() });
        }
      } else if (e.name.endsWith(".eml")) {
        let raw = "";
        try {
          raw = readFileSync(full, "utf8");
        } catch {
          continue;
        }
        const head = raw.split(/\r?\n\r?\n/)[0] ?? "";
        const subject = /^Subject:\s*(.+)$/im.exec(head)?.[1]?.trim() ?? "";
        const dateRaw = /^Date:\s*(.+)$/im.exec(head)?.[1]?.trim() ?? "";
        const parsed = dateRaw ? Date.parse(dateRaw) : NaN;
        if (subject) out.mails.push({ date: Number.isFinite(parsed) ? fmtDate(parsed).slice(5) : "", subject });
      }
    }
  };
  walk(dir);
  return out;
}

interface ArchiveFile {
  rel: string;
  mtimeMs: number;
}

/** 递归收集 base 下全部文件(跳过 .git 目录;git 内部文件 mtime 随 commit 变,不算归档活动)。 */
function collectFiles(base: string, dir: string, out: ArchiveFile[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === ".git") continue;
      collectFiles(base, full, out);
    } else if (e.isFile()) {
      out.push({ rel: relative(base, full).split(sep).join("/"), mtimeMs: statSync(full).mtimeMs });
    }
  }
}

/** 简报板块拼装:空板块整块不出现;全空 → 最小简报。返回 {text, empty}。 */
export function buildBrief(
  today: string,
  events: IcsEvent[],
  todos: { file: string; text: string }[],
  mails: { date: string; subject: string }[],
  progress: ArchiveFile[],
): { text: string; empty: boolean } {
  const lines: string[] = [`每日简报 ${today}`, ""];
  const section = (title: string, count: number, rows: string[]): void => {
    if (rows.length === 0) return;
    lines.push(`■ ${title}(${count})`, ...rows, "");
  };

  section(
    "今日日程",
    events.length,
    events.map((e) => {
      const when = e.allDay ? "全天" : fmtDate(e.start) === today ? fmtTime(e.start) : "进行中";
      return `- ${when} ${e.summary}`;
    }),
  );
  section(
    "待办",
    todos.length,
    todos.slice(0, MAX_TODOS).map((t) => `- ${t.file}: ${t.text}`).concat(todos.length > MAX_TODOS ? [`- ……还有 ${todos.length - MAX_TODOS} 项`] : []),
  );
  section(
    "邮件",
    mails.length,
    mails.slice(0, MAX_MAILS).map((m) => `- ${m.date ? `[${m.date}] ` : ""}${m.subject}`),
  );
  section(
    "近期工单进展",
    progress.length,
    progress
      .slice(0, MAX_PROGRESS)
      .map((f) => `- ${f.rel}(${fmtDate(f.mtimeMs)} ${fmtTime(f.mtimeMs)})`)
      .concat(progress.length > MAX_PROGRESS ? [`- ……还有 ${progress.length - MAX_PROGRESS} 个文件`] : []),
  );

  const empty = events.length === 0 && todos.length === 0 && mails.length === 0 && progress.length === 0;
  if (empty) lines.push("今日暂无日程、待办与新进展。");
  return { text: lines.join("\n").trim(), empty };
}

export default function setup(api: PluginApi, config: DailyBriefConfig): void {
  const cronS = config?.cron_s;
  const hour = config?.hour ?? 8;
  if (cronS == null && (!Number.isInteger(hour) || hour < 0 || hour > 23)) {
    throw new Error("daily-brief: hour 必须是 0-23 的整数");
  }
  const sources = config?.sources ?? {};
  const icsUrl = api.env.get("DAILY_BRIEF_ICS_URL"); // 私键 daily-brief:DAILY_BRIEF_ICS_URL(不配跳过日程段)
  if (icsUrl) {
    let u: URL;
    try {
      u = new URL(icsUrl);
    } catch {
      throw new Error("daily-brief: DAILY_BRIEF_ICS_URL 无法解析");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error(`daily-brief: DAILY_BRIEF_ICS_URL 仅允许 http(s)(收到 ${u.protocol})`);
    }
  }
  const doFetch: FetchLike = config?.fetch ?? ((u, i) => fetch(u, i));
  const now: () => number = config?.now ?? Date.now;
  const stateFile = join(api.stateDir, "daily-brief.json");
  let stopped = false;
  api.onStop(() => {
    stopped = true;
  });

  const lastRunDate = (): string | null => {
    if (!existsSync(stateFile)) return null;
    try {
      const raw: { last_run_date?: string } = JSON.parse(readFileSync(stateFile, "utf8"));
      return raw.last_run_date ?? null;
    } catch {
      return null;
    }
  };

  const run = async (): Promise<void> => {
    const nowMs = now();
    const today = fmtDate(nowMs);
    const dayStart = dayStartOf(nowMs);
    const dayEnd = dayEndOf(nowMs);

    // ① 今日日程(可选 ICS;未配置/失败/坏格式 → 优雅降级,不拖垮简报)
    let events: IcsEvent[] = [];
    if (icsUrl) {
      try {
        const r = await doFetch(icsUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        events = parseIcs(await r.text())
          .filter((e) => e.start < dayEnd && e.end > dayStart)
          .sort((a, b) => a.start - b.start);
      } catch (e) {
        api.log(`daily-brief: 日程源不可用,降级为待办+工单汇总(${e instanceof Error ? e.message : e})`);
      }
    }

    // ② 待办 + 邮件摘要(notes_dir)
    let todos: { file: string; text: string }[] = [];
    let mails: { date: string; subject: string }[] = [];
    if (sources.notes_dir) {
      if (existsSync(sources.notes_dir)) {
        const scanned = scanNotes(sources.notes_dir);
        todos = scanned.todos;
        mails = scanned.mails;
      } else {
        api.log("daily-brief: notes_dir 不存在,跳过待办/邮件板块");
      }
    }

    // ③ 近期工单进展(<stateDir>/archive/ 产物近 24h 变更)
    const progress: ArchiveFile[] = [];
    const archiveDir = join(api.stateDir, "archive");
    if (existsSync(archiveDir)) {
      const all: ArchiveFile[] = [];
      collectFiles(archiveDir, archiveDir, all);
      progress.push(...all.filter((f) => f.mtimeMs >= nowMs - PROGRESS_WINDOW_MS && f.mtimeMs <= nowMs).sort((a, b) => b.mtimeMs - a.mtimeMs));
    }

    const { text, empty } = buildBrief(today, events, todos, mails, progress);
    if (empty && config?.skip_when_empty) {
      api.log("daily-brief: 今日无任何素材,skip_when_empty 跳过推送");
      return;
    }

    const channel = config?.target ? `${config?.channel ?? "web"}:${config.target}` : (config?.channel ?? "cron:daily-brief");
    const { ticketId } = api.submit({
      text: api.redact(text).text,
      user: "cron",
      channel,
      alias: config?.alias ?? "worker",
    });
    mkdirSync(api.stateDir, { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ last_run_date: today }));
    api.log(`daily-brief dispatched → ${ticketId}(${channel},日程 ${events.length}/待办 ${todos.length}/邮件 ${mails.length}/进展 ${progress.length})`);
  };

  api.every(cronS ?? 3600, async () => {
    if (stopped) return;
    if (cronS == null) {
      // hour 模式:每小时检查,命中目标小时且当日未发才推(当日幂等)。
      if (new Date(now()).getHours() !== hour) return;
      if (lastRunDate() === fmtDate(now())) return;
    }
    await run();
  });
}
