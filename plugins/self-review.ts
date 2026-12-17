import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { PluginApi } from "@cospi/plugin";

interface SelfReviewConfig {
  /** 复盘节拍(秒),缺省 86400(每天一次)。 */
  schedule_s?: number;
  /** 复盘窗口(天),缺省 1。 */
  window_days?: number;
  /** 回推渠道名;<adapter>:<target> 约定里的 adapter。 */
  channel?: string;
  /** 回推目标(群/会话 id);给定时 channel 拼成 "<channel ?? web>:<target>"。 */
  target?: string;
  /** 派单执行别名,缺省 worker。 */
  alias?: string;
}

interface ReviewState {
  last_run_ts: number;
  window_end: number;
}

interface ArchiveFile {
  rel: string;
  mtimeMs: number;
}

/**
 * self-review —— 定期自我复盘(issue #1 个人向核心插件套件)。
 *
 * 每个节拍扫描 <stateDir>/archive/(deepwiki/archive 插件的产物目录),把 mtime 落在
 * [now - window_days, now] 窗口内的归档文件汇总成一张复盘工单:要求 worker 汇总工单产出、
 * 台账成本与归档活动,产出结构化复盘。窗口内无归档活动=无事可复盘,静默跳过、绝不派空日报。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/self-review.ts", "name": "self-review", "enabled": true,
 *     "permissions": ["cron", "submit"],
 *     "config": { "schedule_s": 86400, "window_days": 1, "channel": "feishu", "target": "oc_xxx",
 *                 "alias": "worker" } }
 *
 * 关键设计与不变量:
 * - 渠道回推约定 <adapter>:<target> —— config.target 存在时 ticket.channel=`${channel ?? "web"}:${target}`;
 *   只有 channel 就用 channel;都没有用 "cron:self-review"(cron 源可审计,照 deepwiki 口径)。
 * - 幂等:状态文件 <stateDir>/self-review.json 记 {last_run_ts, window_end};窗口内没有比
 *   last_run_ts 更新的归档文件就跳过——重跑/同一窗口绝不重复派单,有新归档才再派。
 * - 出站文本先 api.redact(text).text(归档路径/标题可能带凭据,不外泄明文)。
 * - 归档目录自带 .git/ 的行走硬跳过(git 内部文件 mtime 随 commit 变,不能算归档活动)。
 */

/** 递归收集 base 下全部文件(跳过 .git 目录);rel 相对 base,posix 斜杠。 */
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

/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default function setup(api: PluginApi, config: SelfReviewConfig): void {
  const scheduleS = config?.schedule_s ?? 86400;
  const windowDays = config?.window_days ?? 1;
  const archiveDir = join(api.stateDir, "archive");
  const stateFile = join(api.stateDir, "self-review.json");
  let stopped = false;

  api.onStop(() => {
    stopped = true;
  });

  api.every(scheduleS, async () => {
    if (stopped) return;
    const windowEnd = Date.now();
    const windowStart = windowEnd - windowDays * 86_400_000;

    const all: ArchiveFile[] = [];
    if (existsSync(archiveDir)) collectFiles(archiveDir, archiveDir, all);
    const files = all.filter((f) => f.mtimeMs >= windowStart).sort((a, b) => (a.rel < b.rel ? -1 : 1));
    if (files.length === 0) {
      api.log(`self-review: 窗口内(近 ${windowDays} 天)无归档活动,跳过`);
      return;
    }

    // 幂等:窗口内没有比上次派单更新的归档 → 同窗口重跑不重复派单。
    let state: ReviewState | null = null;
    if (existsSync(stateFile)) {
      try {
        state = JSON.parse(readFileSync(stateFile, "utf8")) as ReviewState;
      } catch {
        state = null;
      }
    }
    if (state && !files.some((f) => f.mtimeMs > state!.last_run_ts)) {
      api.log(`self-review: 自 ${new Date(state.last_run_ts).toISOString()} 无新归档,同窗口跳过`);
      return;
    }

    const text = api.redact(
      [
        `自我复盘任务:请对最近 ${windowDays} 天的运行做一次结构化自我复盘。`,
        `窗口:${new Date(windowStart).toISOString()} ~ ${new Date(windowEnd).toISOString()}`,
        ``,
        `要求:`,
        `1. 汇总本窗口的工单产出(数量、结果、遗留项)与台账成本(用量/花费)。`,
        `2. 对照归档活动(共 ${files.length} 个文件)找出重复劳动、可复用流程与异常。`,
        `3. 产出结构化复盘:结论(做对/做错)、数据(工单/成本/归档计数)、改进项(下窗口可执行,带验收标准)。`,
        ``,
        `归档文件清单(相对 ${archiveDir}):`,
        ...files.map((f) => `- ${f.rel}`),
      ].join("\n"),
    ).text;

    const channel = config?.target ? `${config?.channel ?? "web"}:${config.target}` : (config?.channel ?? "cron:self-review");
    const { ticketId } = api.submit({
      text,
      user: "cron",
      channel,
      alias: config?.alias ?? "worker",
    });

    mkdirSync(api.stateDir, { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ last_run_ts: windowEnd, window_end: windowEnd } satisfies ReviewState));
    api.log(`self-review dispatched → ${ticketId}(${files.length} 个归档文件,${channel})`);
  });
}
