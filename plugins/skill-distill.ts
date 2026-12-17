import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

interface SkillDistillConfig {
  /** 同一主题出现多少次才提案,缺省 3。 */
  min_occurrences?: number;
  /** 聚合节拍(秒),缺省 3600。 */
  interval_s?: number;
  /** 每批最多提案数,缺省 3。 */
  max_candidates?: number;
  /** 派单执行别名,缺省 worker。 */
  alias?: string;
}

interface Observation {
  ts: string;
  subject: string;
  title: string;
  tags: string[];
}

interface Proposal {
  ts: string;
  ticketId: string;
}

/**
 * skill-distill —— 高频任务自动提炼 Skill 候选(issue #1 个人向核心插件套件)。
 *
 * 监听域事件 stage.changed 且 stage==="ready"(工单交付=一段高频流程走完):只记轻量摘要
 * {ts, subject, title, tags} 追加进 <stateDir>/skill-distill/observations.jsonl;到点聚合,
 * 同一主题(标题关键词归一化 slug)出现 >= min_occurrences 次且未提案过 → 派一张**只读**提炼票,
 * 让 worker 复现流程并把候选 skill 草稿写到 <stateDir>/skill-candidates/<slug>.md。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/skill-distill.ts", "name": "skill-distill", "enabled": true,
 *     "permissions": ["events", "cron", "submit"],
 *     "config": { "min_occurrences": 3, "interval_s": 3600, "max_candidates": 3, "alias": "worker" } }
 *
 * 关键设计与不变量:
 * - 隐私下限:绝不落 note 原文(可能含凭据/内部语料),subject/title 过 api.redact 后才落盘,
 *   tags 从脱敏后的标题抽取——观察档案里零明文凭据。
 * - 主题键=标题关键词小写去重后排序拼 slug(词序无关,同一主题稳定同键)。
 * - 幂等:<stateDir>/skill-distill/proposals.json 按 slug 记账,同一 slug 只提案一次;
 *   本批最多 max_candidates 张(按出现次数降序、slug 升序截断,下批续提剩余)。
 * - 提炼票是只读约束:只许写 <stateDir>/skill-candidates/<slug>.md 草稿,禁止写 skills/ 目录、
 *   禁止覆写用户手工维护的 skill(skill 所有权归用户,插件只产候选)。
 * - 观察档案是追加日志;聚合按文件全量计数(无内存驻留缓存,重启不丢计数)。
 */

/** 标题关键词:小写、[a-z0-9] 与 CJK 连段取词,长度 >= 2,去重。 */
function tagsOf(title: string): string[] {
  const out: string[] = [];
  for (const m of title.toLowerCase().matchAll(/[a-z0-9]+|[\u4e00-\u9fff]+/g)) {
    const t = m[0];
    if (t.length >= 2 && !out.includes(t)) out.push(t);
  }
  return out;
}

/** 归一化主题键:关键词小写排序拼 slug(词序无关)。 */
function slugOf(tags: string[]): string {
  return [...tags].sort().join("-");
}

/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default function setup(api: PluginApi, config: SkillDistillConfig): void {
  const minOccurrences = config?.min_occurrences ?? 3;
  const intervalS = config?.interval_s ?? 3600;
  const maxCandidates = config?.max_candidates ?? 3;
  const obsDir = join(api.stateDir, "skill-distill");
  const obsFile = join(obsDir, "observations.jsonl");
  const proposalsFile = join(obsDir, "proposals.json");
  let stopped = false;

  api.onStop(() => {
    stopped = true;
  });

  // 只记轻量摘要:ts/subject/title/tags,绝不落 note 原文;脱敏后落盘。
  api.onEvent(async (e) => {
    if (stopped || e.type !== "stage.changed") return;
    const data = (e.data ?? {}) as { stage?: unknown; title?: unknown };
    if (data.stage !== "ready") return;
    const rawTitle = typeof data.title === "string" && data.title.trim() ? data.title : e.subject;
    const title = api.redact(rawTitle).text;
    const tags = tagsOf(title);
    if (tags.length === 0) return; // 抽不出主题词,无从提炼
    const obs: Observation = { ts: e.ts, subject: api.redact(e.subject).text, title, tags };
    mkdirSync(obsDir, { recursive: true });
    appendFileSync(obsFile, JSON.stringify(obs) + "\n");
  });

  api.every(intervalS, async () => {
    if (stopped) return;
    if (!existsSync(obsFile)) return;

    // 聚合:按 slug 计数 + 留样本(样本用于提炼票里给 worker 复现流程)。
    const groups = new Map<string, { count: number; samples: Observation[] }>();
    for (const line of readFileSync(obsFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let obs: Observation;
      try {
        obs = JSON.parse(line) as Observation;
      } catch {
        continue;
      }
      const slug = slugOf(obs.tags ?? []);
      if (!slug) continue;
      const g = groups.get(slug) ?? { count: 0, samples: [] };
      g.count++;
      if (g.samples.length < 3) g.samples.push(obs);
      groups.set(slug, g);
    }

    let proposals: Record<string, Proposal> = {};
    if (existsSync(proposalsFile)) {
      try {
        proposals = JSON.parse(readFileSync(proposalsFile, "utf8")) as Record<string, Proposal>;
      } catch {
        proposals = {};
      }
    }

    const candidates = [...groups.entries()]
      .filter(([slug, g]) => g.count >= minOccurrences && !(slug in proposals))
      .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1))
      .slice(0, maxCandidates);

    for (const [slug, g] of candidates) {
      const draft = join(api.stateDir, "skill-candidates", `${slug}.md`);
      const text = api.redact(
        [
          `Skill 候选提炼票(只读观察,禁止对外行动):主题 "${slug}" 已出现 ${g.count} 次,是高频任务。`,
          `请做:`,
          `1. 参照下方观察样本复现该高频流程:归纳触发条件、步骤、产物与验收标准。`,
          `2. 把候选 skill 草稿写到 ${draft}(单文件;含 name/description/触发条件/步骤/验收)。`,
          `约束(硬性):只允许写上述草稿文件;禁止写 skills/ 目录;禁止覆写或修改用户手工维护的 skill。`,
          ``,
          `观察样本:`,
          ...g.samples.map((s) => `- [${s.ts}] ${s.subject} :: ${s.title}`),
        ].join("\n"),
      ).text;
      const { ticketId } = api.submit({ text, user: "cron", channel: "cron:skill-distill", alias: config?.alias ?? "worker" });
      // 落账后再聚合即跳过:同一 slug 只提案一次(每次提交即刻落盘,崩溃窗口最小)。
      proposals[slug] = { ts: new Date().toISOString(), ticketId };
      mkdirSync(obsDir, { recursive: true });
      writeFileSync(proposalsFile, JSON.stringify(proposals));
      api.log(`skill-distill 提案 ${slug}(${g.count} 次)→ ${ticketId}`);
    }
  });
}
