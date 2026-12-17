// fn-distill —— 高频重复工作提炼固化函数草稿(marketplace issue #13):cron 扫描 <stateDir>/archive/
// 归档(JSONL/日志,直接 fs 读,产物形态同 archive 插件),把同类工单标题/同类临时脚本关键词聚类出的
// 重复确定性操作固化成 functions/<name>/{index.js,function.json} 草稿交人工审批——绝不自动 deploy,
// 已有函数目录绝不覆盖,明文密钥/内网地址命中即 fail-closed 拒绝产出。
//
// 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
//   { "module": "<stateDir>/plugins/fn-distill/index.ts", "name": "fn-distill", "enabled": true,
//     "permissions": ["cron", "submit"],
//     "config": { "functions_dir": "./functions", "min_occurrences": 3, "window_days": 7,
//                 "interval_s": 3600, "max_drafts": 3, "timeout_ms": 30000,
//                 "notify": true, "channel": "feishu", "target": "oc_xxx", "alias": "worker" } }
//
// 能力表(声明=使用,装载时硬闸):api.every → "cron";api.submit → "submit"(回推,notify:false 时不用
// 该面);api.log/api.redact/api.stateDir 不需声明。零网络面(不出站,故无 fetch 注入面)。
//
// 关键设计与不变量:
// - 识别:逐记录抽「标题信号」(title 字段,subject 兜底)与「脚本信号」(code/script 字段 + 文本里的
//   围栏代码块),按关键词(小写、剥离引号字面量、参数差异不分裂)去重排序拼 slug 聚类。每记录一次出现:
//   有标题按标题聚类(其脚本作证据),无标题按脚本逐条聚类,再无按 subject 兜底。窗口 window_days、
//   阈值 min_occurrences、节拍 interval_s、批量 max_drafts 可配。
// - 提炼:草稿 <functions_dir>/<name>/ —— name=ASCII 关键词 + slug 摘要(扁平名;纯中文主题退化
//   op-<hash>);index.js 把代表脚本(众数)固化为入口 async 函数体(caps.args 供入参;平台中立 Runner
//   执行约定,local/cloudflare 同形);function.json
//   带 description、inputSchema(args 引用推导)、最小 allowHosts(仅代码里观测到的公网 host)、合理
//   timeoutMs(缺省 30s)与 maxArtifactBytes(≈4× 代码字节,16KiB..1MiB)。functions_dir 缺省 ./functions,
//   相对路径按 api.stateDir 解析(=项目函数目录,cospi fn list 可见)。
// - 人工审批:只写草稿 + 状态 "draft",绝不触碰 deploy 面(无 api.exec/api.effect/api.trigger);
//   已有函数目录不覆盖(状态 "skipped-existing" 登记);状态文件 <functions_dir> 旁 <name>.json,
//   非本插件产物的状态文件不碰。"draft"/"skipped-existing" 为终态;"blocked"/"no-code" 仅当证据指纹
//   (digest)变化才重试——窗口内幂等,不重复产出、不重复回推。
// - 安全:生成代码/描述一律 api.redact 后落盘;明文密钥检测(形制规则内联自 @cospi/core secrets.ts
//   唯一真源 + api.redact 已知名单命中 + 凭据字段明文)与内网地址(私网 IP/loopback/单标签 host/
//   *.internal 系域名)命中即拒绝产出草稿,api.log 只回规则名零回显;allowHosts 只收公网 host。
// - 回推:每批新草稿一张 api.submit 回执票(草稿路径 + 审核清单;无新草稿不发=幂等),ticketId 落各
//   状态文件;渠道约定 <channel>:<target> 同 self-review,缺省 cron:fn-distill。
// - 零网络、零常驻缓存(每轮聚合完即弃);onStop 置 stopped 停摆。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PluginApi } from "@cospi/plugin";

interface FnDistillConfig {
  /** 草稿函数目录,缺省 ./functions(相对路径按 api.stateDir 解析)。 */
  functions_dir?: string;
  /** 同类模式出现多少次才提炼,缺省 3。 */
  min_occurrences?: number;
  /** 识别窗口(天),缺省 7。 */
  window_days?: number;
  /** 扫描节拍(秒),缺省 3600。 */
  interval_s?: number;
  /** 每批最多产出草稿数,缺省 3(剩余下批续提)。 */
  max_drafts?: number;
  /** 草稿 function.json 的 timeoutMs,缺省 30000(夹到 1..600000)。 */
  timeout_ms?: number;
  /** 草稿生成后回推通知,缺省 true(false=不发,submit 面不用)。 */
  notify?: boolean;
  /** 回推渠道名;<adapter>:<target> 约定里的 adapter。 */
  channel?: string;
  /** 回推目标(群/会话 id);给定时 channel 拼成 "<channel ?? web>:<target>"。 */
  target?: string;
  /** 回推派单别名,缺省 worker。 */
  alias?: string;
}

type PatternStatus = "draft" | "skipped-existing" | "blocked" | "no-code";

interface PatternState {
  plugin: "fn-distill";
  name: string;
  slug: string;
  status: PatternStatus;
  /** 非 draft 的原因(blocked 只记规则名,零回显)。 */
  reason?: string;
  count: number;
  /** 证据指纹(slug 相同但样本变化时才重试 blocked/no-code)。 */
  digest: string;
  window_days: number;
  ts: string;
  ticketId?: string;
}

interface Observation {
  ts: number;
  kind: "title" | "script";
  text: string;
  /** 该次出现携带的 JS 脚本证据(≤3,标题聚类的代表脚本来源)。 */
  scripts: string[];
}

interface Cluster {
  slug: string;
  count: number;
  /** 脚本正文 → 出现次数(代表脚本=众数,平手取字典序小)。 */
  scripts: Map<string, number>;
  /** 每次出现的证据指纹行,聚齐后排序散列成 digest。 */
  keys: string[];
}

// ── 明文密钥探测(core/src/secrets.ts issue#42/#64 唯一真源的形制副本,市场插件运行时导入仅限
// node: 内置故随迁内联——名单形态与主仓保持一致,勿在此另立清单;命中只回规则名,零回显)───
const SECRET_TEXT_RES: { name: string; re: RegExp }[] = [
  { name: "api-key", re: /\bsk-[A-Za-z0-9_-]{16,}/ },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: "chat-bot-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/ },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/i },
  { name: "quoted-secret", re: /[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY)[A-Z0-9_]*[ \t]*[:=][ \t]*["'][^"'\s]{6,}["']/ },
  { name: "conn-string", re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql|sqlserver):\/\/[^\s/'"]*:[^\s/'"]+@[^\s"']+/i },
  { name: "secret-name", re: /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[:=]\s*["'][^"'\s]{8,}["']/ },
  { name: "env-assign", re: /^[ \t]*[A-Z0-9_]*_(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*[ \t]*=[ \t]*\S/m },
];

function findSecretText(text: string): string[] {
  const hits = new Set<string>();
  for (const p of SECRET_TEXT_RES) if (p.re.test(text)) hits.add(p.name);
  return [...hits];
}

const INLINE_SECRET_FIELDS = ["key", "token", "secret", "apiKey", "app_secret", "webhook_secret"];
const ENV_REF_RE = /^env:[A-Za-z_][A-Za-z0-9_]*$/;

/** 凭据字段明文探测:非 "env:VAR" 引用的非空凭据字段即命中(递归全结构)。 */
function hasInlineSecrets(cfg: unknown): boolean {
  const walk = (v: unknown): boolean => {
    if (Array.isArray(v)) return v.some(walk);
    if (v === null || typeof v !== "object") return false;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (INLINE_SECRET_FIELDS.includes(k) && typeof val === "string" && val.length > 0 && !ENV_REF_RE.test(val)) return true;
      if (walk(val)) return true;
    }
    return false;
  };
  return walk(cfg);
}

// ── 内网地址面(私网 IP/loopback/单标签 host/内网后缀域名):命中即拒绝产出,内网坐标不入草稿 ──
const INTERNAL_RES: { name: string; re: RegExp }[] = [
  { name: "private-ipv4", re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)\b/ },
  { name: "loopback", re: /\b(?:localhost|\[?::1\]?)\b/i },
  { name: "internal-domain", re: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|intranet|local|lan|corp|home|localdomain)\b/i },
  { name: "internal-ipv6", re: /\b(?:fc|fd|fe[89ab])[0-9a-f]{2,3}:[0-9a-f:]+/i },
  { name: "bare-host", re: /https?:\/\/[a-z0-9-]+(?::\d{1,5})?(?=[/"'`\s]|$)/i },
];

function internalRules(text: string): string[] {
  const hits = new Set<string>();
  for (const p of INTERNAL_RES) if (p.re.test(text)) hits.add(p.name);
  return [...hits];
}

// ── 归档抽取面:title/subject=标题信号,code/script=脚本信号,文本字段里的围栏代码块=脚本信号 ──
const SCRIPT_KEYS: Record<string, true> = { code: true, script: true };
const TEXT_KEYS: Record<string, true> = { content: true, text: true, note: true, body: true, brief: true, report: true, message: true };
const FENCE_RE = /```[^\n]*\n([\s\S]*?)```/g;
const MAX_SCRIPT_CHARS = 8000;
const MAX_WALK_FIELDS = 200;
const MAX_EVIDENCE = 3;

interface Bag {
  title?: string;
  subject?: string;
  scripts: string[];
}

function pushScript(bag: Bag, raw: string): void {
  const s = raw.trim().slice(0, MAX_SCRIPT_CHARS);
  if (s && bag.scripts.length < MAX_EVIDENCE + 1 && !bag.scripts.includes(s)) bag.scripts.push(s);
}

/** 递归收集记录里的标题/脚本信号(字段名驱动;深度与字段数有界)。 */
function walkRecord(node: unknown, bag: Bag, depth: number, budget: { n: number }): void {
  if (depth > 6 || budget.n <= 0) return;
  if (Array.isArray(node)) {
    for (const v of node) walkRecord(v, bag, depth + 1, budget);
    return;
  }
  if (node === null || typeof node !== "object") return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (budget.n-- <= 0) return;
    if (typeof v === "string") {
      const t = v.trim();
      if (!t) continue;
      if (k === "title") {
        if (bag.title === undefined && t.length <= 400) bag.title = t;
      } else if (k === "subject") {
        if (bag.subject === undefined && t.length <= 400) bag.subject = t;
      } else if (SCRIPT_KEYS[k] === true) {
        pushScript(bag, t);
      } else if (TEXT_KEYS[k] === true) {
        for (const m of t.matchAll(FENCE_RE)) pushScript(bag, m[1]);
      }
    } else {
      walkRecord(v, bag, depth + 1, budget);
    }
  }
}

function recordTs(rec: unknown): number | null {
  if (rec === null || typeof rec !== "object") return null;
  const r = rec as Record<string, unknown>;
  for (const k of ["ts", "created_ts", "updated_ts", "timestamp"]) {
    const v = r[k];
    if (typeof v === "string" || typeof v === "number") {
      const t = typeof v === "number" ? v : Date.parse(v);
      if (Number.isFinite(t) && t > 0) return t;
    }
  }
  return null;
}

/** 一次记录 = 一次出现:有标题按标题聚类(脚本作证据),无标题按脚本逐条聚类,再无按 subject 兜底。 */
function observationsOf(rec: unknown, ts: number): Observation[] {
  const bag: Bag = { scripts: [] };
  walkRecord(rec, bag, 0, { n: MAX_WALK_FIELDS });
  if (bag.title !== undefined) return [{ ts, kind: "title", text: bag.title, scripts: bag.scripts.slice(0, MAX_EVIDENCE) }];
  if (bag.scripts.length > 0) return bag.scripts.map((s) => ({ ts, kind: "script", text: s, scripts: [s] }));
  if (bag.subject !== undefined) return [{ ts, kind: "title", text: bag.subject, scripts: [] }];
  return [];
}

// ── 关键词聚类:小写、剥离引号字面量(参数差异不分裂),[a-z0-9] 与 CJK 连段取词,长度 >= 2,去重 ──
function keywordsOf(text: string): string[] {
  const out: string[] = [];
  const cleaned = text.toLowerCase().replace(/"[^"]*"|'[^']*'|`[^`]*`/g, " ");
  for (const m of cleaned.matchAll(/[a-z][a-z0-9]*|[一-鿿]+/g)) {
    const t = m[0];
    if (t.length >= 2 && !out.includes(t)) out.push(t);
  }
  return out;
}

function shaHex(text: string, len = 16): string {
  return createHash("sha256").update(text).digest("hex").slice(0, len);
}

/** 草稿函数名:ASCII 关键词 + slug 摘要(纯中文主题退化 op-<hash>);扁平名,同 slug 恒同名。 */
function nameOf(slug: string): string {
  const ascii = slug.split("-").filter((t) => /^[a-z][a-z0-9]*$/.test(t)).join("-");
  const base = ascii.slice(0, 40).replace(/[^a-z0-9]+$/, "");
  return `${base || "op"}-${shaHex(slug, 8)}`;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => unknown;

function readState(path: string): { state: PatternState | null; foreign: boolean } {
  if (!existsSync(path)) return { state: null, foreign: false };
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as PatternState;
    if (v && typeof v === "object" && v.plugin === "fn-distill") return { state: v, foreign: false };
  } catch {
    // 落到 foreign
  }
  return { state: null, foreign: true };
}

/** 收集 base 下全部文件(rel 相对 base,posix 斜杠;跳过 .git)。 */
function collectFiles(base: string, dir: string, out: { rel: string; path: string; mtimeMs: number }[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === ".git") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) collectFiles(base, full, out);
    else if (e.isFile()) {
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      out.push({ rel: full.slice(base.length + 1), path: full, mtimeMs });
    }
  }
}

/** 单份归档文件 → 观测:.json 整读;.jsonl/日志逐行 JSON,解析失败按自由文本取围栏脚本。 */
function observationsOfFile(path: string, mtimeMs: number): Observation[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: Observation[] = [];
  const day = /day-(\d{4}-\d{2}-\d{2})/.exec(path);
  const dayTs = day ? Date.parse(`${day[1]}T12:00:00Z`) : NaN;
  const tsOf = (rec: unknown): number => recordTs(rec) ?? (Number.isFinite(dayTs) ? dayTs : mtimeMs);
  if (path.endsWith(".json")) {
    try {
      const v = JSON.parse(text) as unknown;
      for (const rec of Array.isArray(v) ? v : [v]) out.push(...observationsOf(rec, tsOf(rec)));
    } catch {
      // 坏 JSON 整份跳过
    }
    return out;
  }
  let freeText: string[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const rec = JSON.parse(t) as unknown;
      out.push(...observationsOf(rec, tsOf(rec)));
    } catch {
      freeText.push(line);
    }
  }
  if (freeText.length > 0) out.push(...observationsOf({ text: freeText.join("\n") }, mtimeMs));
  return out;
}

/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default function setup(api: PluginApi, config: FnDistillConfig): void {
  const minOccurrences = config?.min_occurrences ?? 3;
  const windowDays = config?.window_days ?? 7;
  const intervalS = config?.interval_s ?? 3600;
  const maxDrafts = config?.max_drafts ?? 3;
  const timeoutMs = Math.min(600_000, Math.max(1, config?.timeout_ms ?? 30_000));
  const functionsDir = resolve(api.stateDir, config?.functions_dir ?? "./functions");
  const stateBase = dirname(functionsDir);
  const archiveDir = join(api.stateDir, "archive");
  let stopped = false;

  api.onStop(() => {
    stopped = true;
  });

  api.every(intervalS, async () => {
    if (stopped) return;

    // ── 识别:窗口内观测 → 关键词聚类 ─────────────────────────────────
    const windowStart = Date.now() - windowDays * 86_400_000;
    const files: { rel: string; path: string; mtimeMs: number }[] = [];
    if (existsSync(archiveDir)) collectFiles(archiveDir, archiveDir, files);
    const clusters = new Map<string, Cluster>();
    for (const f of files.sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      for (const obs of observationsOfFile(f.path, f.mtimeMs)) {
        if (obs.ts < windowStart) continue;
        // 归一化主题键:关键词小写排序拼 slug(词序无关,同主题稳定同键)。
        const slug = [...keywordsOf(obs.text)].sort().join("-");
        if (!slug) continue;
        const g = clusters.get(slug) ?? { slug, count: 0, scripts: new Map(), keys: [] };
        g.count++;
        g.keys.push(`${obs.ts}:${shaHex(obs.text)}:${shaHex(obs.scripts.join("\n"))}`);
        for (const s of obs.scripts) g.scripts.set(s, (g.scripts.get(s) ?? 0) + 1);
        clusters.set(slug, g);
      }
    }

    // ── 提炼:达阈值、状态允许的模式按 (count 降序, slug 升序) 截取本批 ──
    const candidates = [...clusters.values()]
      .filter((g) => {
        if (g.count < minOccurrences) return false;
        const { state, foreign } = readState(join(stateBase, `${nameOf(g.slug)}.json`));
        if (foreign) return false;
        if (!state) return true;
        if (state.status === "draft" || state.status === "skipped-existing") return false; // 终态不再动
        return state.digest !== digestOf(g); // blocked/no-code:证据没变不重试(窗口内幂等)
      })
      .sort((a, b) => b.count - a.count || (a.slug < b.slug ? -1 : 1))
      .slice(0, maxDrafts);

    if (candidates.length > 0) mkdirSync(stateBase, { recursive: true });
    const drafted: { state: PatternState; path: string }[] = [];
    for (const g of candidates) {
      const name = nameOf(g.slug);
      const statePath = join(stateBase, `${name}.json`);
      const digest = digestOf(g);
      const stamp = new Date().toISOString();
      const base: PatternState = {
        plugin: "fn-distill",
        name,
        slug: g.slug,
        status: "draft",
        count: g.count,
        digest,
        window_days: windowDays,
        ts: stamp,
      };

      // 已有函数目录不覆盖(跳过 + 登记)。
      if (existsSync(join(functionsDir, name))) {
        writeFileSync(statePath, JSON.stringify({ ...base, status: "skipped-existing", reason: "已有函数目录,不覆盖" } satisfies PatternState));
        api.log(`fn-distill: ${name} 已有函数目录,跳过不覆盖(登记 skipped-existing)`);
        continue;
      }

      // 代表脚本 = 聚类内众数(平手取字典序小);没有脚本证据 = 无可固化确定性操作。
      const rep = [...g.scripts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
      if (!rep) {
        writeFileSync(statePath, JSON.stringify({ ...base, status: "no-code", reason: "无 JS 脚本证据(仅标题/主题聚类)" } satisfies PatternState));
        api.log(`fn-distill: ${g.slug} 识别到重复模式(${g.count} 次)但无 JS 脚本证据,不产草稿`);
        continue;
      }
      try {
        new AsyncFunction("args", `"use strict";\n${rep}`);
      } catch {
        writeFileSync(statePath, JSON.stringify({ ...base, status: "no-code", reason: "代表脚本非合法 JS 函数体,不可固化" } satisfies PatternState));
        api.log(`fn-distill: ${g.slug} 代表脚本非合法 JS,不产草稿`);
        continue;
      }

      // ── 草稿制品:代表脚本固化为 main 函数体;清单带描述/入参 schema/最小出站面/资源上限 ──
      const body = rep.split("\n").map((l) => (l ? `  ${l}` : "")).join("\n");
      const code = [
        `"use strict";`,
        `// fn-distill 固化草稿(状态 draft,待人工审核;fn-distill 绝不自动 deploy)。`,
        `// 主题「${g.slug}」:窗口 ${windowDays} 天内重复 ${g.count} 次,代表脚本固化为入口函数体。`,
        `// 入口约定:async 函数体形制(平台中立 Runner 执行约定:local/cloudflare 同形),caps 在作用域内,caps.args=入参。`,
        `const args = (typeof caps === "object" && caps ? caps.args : undefined) ?? {};`,
        body,
        ``,
      ].join("\n");
      const argKeys = [...new Set([...rep.matchAll(/\bargs\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["']([A-Za-z_$][\w$]*)["']\s*\])/g)].map((m) => m[1] ?? m[2]))].sort();
      const allowHosts = [
        ...new Set(
          [...rep.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*(?::\d{1,5})?)/gi)]
            .map((m) => m[1].toLowerCase())
            .filter((h) => /^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/.test(h) && internalRules(h).length === 0),
        ),
      ].sort();
      const manifest = {
        name,
        version: "0.1.0",
        entry: "index.js",
        runtime: "node",
        description: `由高频重复操作提炼的确定性函数(主题「${g.slug}」,${windowDays} 天窗口内重复 ${g.count} 次):按 inputSchema 入参执行固化的重复步骤,人工审核后方可 cospi fn deploy。`,
        inputSchema: { type: "object", properties: Object.fromEntries(argKeys.map((k) => [k, {}])), additionalProperties: true },
        allowHosts,
        timeoutMs,
        maxArtifactBytes: Math.min(1024 * 1024, Math.max(16_384, Math.ceil((Buffer.byteLength(code, "utf8") * 4) / 4096) * 4096)),
      };
      const rawManifest = JSON.stringify(manifest, null, 2) + "\n";

      // ── 安全硬闸:形制密钥 + 已知名单 + 凭据字段 + 内网地址,命中 fail-closed 拒绝产出(零回显)──
      const mRed = api.redact(rawManifest);
      const cRed = api.redact(code);
      const gateRules = new Set<string>([
        ...findSecretText(rawManifest),
        ...findSecretText(code),
        ...internalRules(rawManifest),
        ...internalRules(code),
      ]);
      if (hasInlineSecrets(manifest)) gateRules.add("inline-secret-field");
      if (Object.keys(mRed.hits).length > 0 || Object.keys(cRed.hits).length > 0) gateRules.add("known-secret");
      if (gateRules.size > 0) {
        const rules = [...gateRules].sort().join(",");
        writeFileSync(statePath, JSON.stringify({ ...base, status: "blocked", reason: `命中特征: ${rules}` } satisfies PatternState));
        api.log(`fn-distill: 拒绝产出 ${name}:命中明文密钥/内网地址特征 ${rules}(fail-closed,零回显)`);
        continue;
      }

      mkdirSync(join(functionsDir, name), { recursive: true });
      writeFileSync(join(functionsDir, name, "function.json"), mRed.text);
      writeFileSync(join(functionsDir, name, "index.js"), cRed.text);
      writeFileSync(statePath, JSON.stringify(base) satisfies PatternState);
      drafted.push({ state: base, path: join(functionsDir, name) });
      api.log(`fn-distill: ${g.slug}(${g.count} 次)→ 草稿 ${name}(状态 draft,待人工审核)`);
    }

    // ── 回推:本批新草稿一张回执票(幂等:无新草稿不发),ticketId 落回各状态文件 ──
    if (drafted.length === 0 || config?.notify === false) return;
    const text = api.redact(
      [
        `固化函数草稿已生成,请人工审核后自行 cospi fn deploy(fn-distill 绝不自动 deploy):`,
        ...drafted.map((d) => `- ${d.state.name}(主题 ${d.state.slug},窗口 ${windowDays} 天内 ${d.state.count} 次)→ ${d.path}  状态 draft`),
        ``,
        `审核清单:1. 复核 index.js 固化逻辑与边界;2. 核对 function.json 的 inputSchema/allowHosts/timeoutMs;`,
        `3. 通过后 cospi fn deploy <name>;4. 不需要则删除草稿目录并忽略本票。`,
      ].join("\n"),
    ).text;
    const channel = config?.target ? `${config?.channel ?? "web"}:${config.target}` : (config?.channel ?? "cron:fn-distill");
    const { ticketId } = api.submit({ text, user: "cron", channel, alias: config?.alias ?? "worker" });
    for (const d of drafted) {
      writeFileSync(join(stateBase, `${d.state.name}.json`), JSON.stringify({ ...d.state, ticketId } satisfies PatternState));
    }
    api.log(`fn-distill: 回推 ${ticketId}(${drafted.length} 份草稿待人工审核,${channel})`);
  });
}

/** 证据指纹:聚类内全部出现的 (ts, 标题/脚本, 脚本证据) 行排序散列——样本变化才触发重试。 */
function digestOf(g: Cluster): string {
  return shaHex([...g.keys].sort().join("\n"), 16);
}
