import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PluginApi } from "@cospi/plugin";

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.1.3",
  env: [
    { name: "ARCHIVE_REMOTE_URL", scope: "private", required: false, desc: "归档仓远端地址(bare 仓/SSH URL;不配只落本地)" },
  ],
};

/**
 * 出口脱敏:归档仓会被推到远端,明文密钥一旦入档=把密钥第二次发出去。只认文本,不认结构。
 * 名单要带上(issue#44):只过特征正则拦不住"不像密钥的短口令"——工程 .env 里那种
 * 十六位以下、形态随意的口令恰恰是正则盲区。api.redact 用的是引擎那份已知凭据名单
 * (env_kv + 工程 .env),插件读不到名单本身,只能问"这段里有没有"。
 */
const scrub = (api: PluginApi, text: string): string => api.redact(text).text;
const scrubJson = (api: PluginApi, value: unknown): string => scrub(api, JSON.stringify(value));

/**
 * 会话树单份文件 → 归档形态。两种形状分开处理,因为「一律按文本改写」会把二进制打成乱码:
 * - 合法 UTF-8:整串脱敏后落盘,比对拿脱敏后的字节比(脱敏会改长度,比尺寸只会每轮重抄一遍);
 * - 非 UTF-8(二进制):扫不出凭据就原样带走,扫得出则整份不带出(宁可少归档,不做二次扩散)。
 * 两档都用 api.redact 探一遍:二进制那份过去只按特征猜,已知凭据写在里面照样能整份带走。
 */
function scrubFile(api: PluginApi, buf: Buffer): Buffer | null {
  const text = buf.toString("utf8");
  if (Buffer.from(text, "utf8").equals(buf)) return Buffer.from(scrub(api, text), "utf8");
  return Object.keys(api.redact(text).hits).length > 0 ? null : buf;
}

interface ArchiveConfig {
  interval_s?: number;
  /** Copy pi worker session trees (full agent transcripts). Default true. */
  sessions?: boolean;
}

/** Monotonic watermarks; each table family advances only what it exports. */
interface Cursor {
  event_rowid: number;
  usage_rowid: number;
  ts: string;
  /** 上一轮版本 manifest digest(父链;导出物 = 版本对象,cospi#76 同步层)。 */
  manifest?: string;
}

/** 版本对象条目(与 core stores.ts AssetEntry 同形):内容寻址 sha256 摘要。 */
interface VersionEntry {
  path: string;
  digest: string;
  size: number;
}

/**
 * 会话五件套导出(SessionStore 口径,core stores.ts SessionCheckpoint/SessionEvent 同族):
 * 当时的资产版本、模型配置引用、工具与权限快照、消息及工具调用记录(内容寻址引用)、恢复检查点。
 * 查看历史 / 检查点续跑 / 从历史节点分叉三操作归内核 SessionStore,本导出只留痕、不承担会话恢复。
 */
interface SessionExport {
  assignment: string | null;
  assets: string | null;
  model: string | null;
  tools: { caps: unknown; exec_hint: unknown };
  events: VersionEntry[];
  checkpoint: { assets: string | null; model: string | null; tools: { caps: unknown; exec_hint: unknown }; generation: number; ts: string };
}

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

/** ticket.caps/exec_hint 是 TEXT(JSON 串或自由文本):JSON 还原成结构化快照(SessionStore.tools 口径),非 JSON 原样带出。 */
function structured(value: unknown): unknown {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 60_000, stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function groupByDay(rows: { ts: string }[][]): Map<string, string[]> {
  const byDay = new Map<string, string[]>();
  for (const row of rows.flat()) {
    const day = row.ts.slice(0, 10);
    const list = byDay.get(day) ?? [];
    list.push(JSON.stringify(row));
    byDay.set(day, list);
  }
  return byDay;
}

/**
 * 版本对象 / 会话检查点导出(cospi#76 SessionStore/审计导出口径):cron 把审计流(ticket 全量
 * 快照/Router 对话/域事件/用量/worker 会话树)按游标增量导出为**版本对象**——manifest + blob,
 * 内容寻址(sha256),每轮 manifest 以父链连成版本序列;非 git provider(对象库/R2/本地目录)
 * 直接读 manifest.json + objects/ 即可校验。git 只是内容 provider 之一 + 审计导出实现
 * (git commit 到独立仓库、可配 remote 推送),不隐式承担会话恢复。
 * 只读消费主库——归档器坏掉不影响执行内核。
 *
 * 能力表(声明=使用,装载时硬闸):api.every → "cron";api.log/api.redact/api.stateDir 不需声明。
 * 市场侧适配(issue#9):@cospi/core 的 isSensitivePath 内联(运行时导入仅限 node: 内置,
 * 名单与主仓敏感判定唯一真源保持一致,勿另立清单)。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/archive.ts", "name": "archive", "enabled": true,
 *     "permissions": ["cron"],
 *     "requires_host": ["local-process"], "min_core_version": "0.3.0",  // git 审计导出(过渡期;provider 全量脱 git 后清零、转 edge-ok);市场清单无 transport(非渠道)
 *     "config": { "interval_s": 900, "sessions": true } }
 *   凭据不进 config(issue#22 终态):cospi env set archive:ARCHIVE_REMOTE_URL <值>(不配只落本地);
 *   私键 `<插件名>:<KEY>`,api.env 读取。
 */
export default function setup(api: PluginApi, config: ArchiveConfig): void {
  const remoteUrl = api.env.get("ARCHIVE_REMOTE_URL"); // 私键 archive:ARCHIVE_REMOTE_URL(不配只落本地)
  const dir = join(api.stateDir, "archive");
  const cursorFile = join(api.stateDir, "archive-cursor.json");

  api.every(config.interval_s ?? 900, async () => {
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      git(dir, "config", "user.name", "cospi-archive");
      git(dir, "config", "user.email", "archive@cospi.local");
      if (remoteUrl) git(dir, "remote", "add", "origin", remoteUrl);
    }
    const cursor: Cursor = existsSync(cursorFile)
      ? (JSON.parse(readFileSync(cursorFile, "utf8")) as Cursor)
      : { event_rowid: 0, usage_rowid: 0, ts: "1970-01-01T00:00:00.000Z" };
    const db = new DatabaseSync(join(api.stateDir, "cospi.db"), { readOnly: true });
    let touched = 0;
    // 本轮版本对象条目(导出物 = manifest + blob;manifest 以父链连版本序列)
    const entries: VersionEntry[] = [];
    /** 落位一件导出物:内容寻址 blob 进 objects/(按摘要去重),工作树同内容物化(人读/审计面)。 */
    const put = (rel: string, content: Buffer | string): VersionEntry => {
      const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      const digest = sha256(buf);
      const obj = join(dir, "objects", digest.slice(0, 2), digest);
      if (!existsSync(obj)) {
        mkdirSync(dirname(obj), { recursive: true });
        writeFileSync(obj, buf);
      }
      const dest = join(dir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, buf);
      const entry = { path: rel, digest, size: buf.byteLength };
      entries.push(entry);
      return entry;
    };
    const appendByDay = (relBase: string, rows: { ts: string }[][]): void => {
      for (const [day, lines] of groupByDay(rows)) {
        const rel = `${relBase}/day-${day}.jsonl`;
        const prev = existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), "utf8").trimEnd() : "";
        put(rel, (prev ? prev + "\n" : "") + lines.join("\n") + "\n");
      }
    };
    try {
      // tickets: full snapshot (row + stage timeline), rewritten when updated
      const tickets = db.prepare("SELECT id FROM ticket WHERE updated_ts > ?").all(cursor.ts) as { id: string }[];
      if (tickets.length > 0) {
        for (const t of tickets) {
          const row = db.prepare("SELECT * FROM ticket WHERE id=?").get(t.id);
          const stage_history = db.prepare("SELECT stage, ts, note FROM stage_history WHERE ticket_id=? ORDER BY id").all(t.id);
          put(`tickets/${t.id}.json`, scrubJson(api, { ...(row as object), stage_history }) + "\n");
        }
        touched += tickets.length;
      }
      // Router conversations: merge per session by (session,seq) — idempotent append
      const msgs = db
        .prepare("SELECT session_id, seq, role, content, ts FROM router_message WHERE ts > ? ORDER BY session_id, seq")
        .all(cursor.ts) as { session_id: string; seq: number }[];
      if (msgs.length > 0) {
        const bySession = new Map<string, typeof msgs>();
        for (const m of msgs) bySession.set(m.session_id, [...(bySession.get(m.session_id) ?? []), m]);
        for (const [sid, list] of bySession) {
          const rel = `router/${safe(sid)}.jsonl`;
          const file = join(dir, rel);
          const merged = new Map<string, string>();
          if (existsSync(file)) {
            for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
              const o = JSON.parse(line) as { session_id: string; seq: number };
              merged.set(`${o.session_id}/${o.seq}`, line);
            }
          }
          for (const m of list) merged.set(`${m.session_id}/${m.seq}`, scrubJson(api, m));
          put(rel, [...merged.values()].join("\n") + "\n");
        }
        touched += msgs.length;
      }
      const events = db
        .prepare("SELECT rowid AS rid, ts, type, subject, data FROM domain_events WHERE rowid > ? ORDER BY rowid")
        .all(cursor.event_rowid) as { rid: number; ts: string; type: string; subject: string; data: string }[];
      if (events.length > 0) {
        appendByDay("events", [events.map((e) => ({ ts: e.ts, type: e.type, subject: e.subject, data: JSON.parse(scrub(api, e.data)) }))]);
        touched += events.length;
      }
      const usage = db
        .prepare("SELECT rowid AS rid, * FROM usage_ledger WHERE rowid > ? ORDER BY rowid")
        .all(cursor.usage_rowid) as { rid: number; ts: string }[];
      if (usage.length > 0) {
        appendByDay("usage", [usage]);
        touched += usage.length;
      }
      // worker session trees: size-mismatch copy (pi appends to the jsonl until done)
      // 会话五件套(SessionStore 口径):记录以内容寻址引用进 manifest,另出 session.json 记
      // 当时的资产版本/模型配置引用/工具与权限快照/恢复检查点;不承担会话恢复语义。
      if (config.sessions !== false) {
        for (const t of tickets) {
          const src = join(api.stateDir, "workers", t.id, "session");
          if (!existsSync(src)) continue;
          const events: VersionEntry[] = [];
          for (const name of readdirSafe(src)) {
            // 会话树里可能带真凭据:敏感文件名一律不带出,其余过统一脱敏/扫描后才落盘。
            if (isSensitivePath(name)) continue;
            const rel = `sessions/${t.id}/${name}`;
            const dst = join(dir, rel);
            const safeBuf = scrubFile(api, readFileSync(join(src, name)));
            if (safeBuf === null) {
              api.log(`skip ${name}: 会话残件含明文凭据特征,不导出(归档留在原地)`);
              continue;
            }
            if (existsSync(dst) && Buffer.compare(readFileSync(dst), safeBuf) === 0) {
              events.push({ path: rel, digest: sha256(safeBuf), size: safeBuf.byteLength }); // 未变更:摘要入账,不重写
              continue;
            }
            events.push(put(rel, safeBuf));
          }
          const row = db.prepare("SELECT * FROM ticket WHERE id=?").get(t.id) as Record<string, unknown> | undefined;
          const runs = db.prepare("SELECT id FROM assignment WHERE ticket_id=? ORDER BY created_ts").all(t.id) as { id: string }[];
          const assets = typeof row?.asset_sha === "string" ? row.asset_sha : null;
          const model = typeof row?.model_alias === "string" ? row.model_alias : null;
          const tools = { caps: structured(row?.caps), exec_hint: structured(row?.exec_hint) };
          const five: SessionExport = {
            assignment: runs.at(-1)?.id ?? null,
            assets,
            model,
            tools,
            events,
            checkpoint: { assets, model, tools, generation: runs.length, ts: new Date().toISOString() },
          };
          put(`sessions/${t.id}/session.json`, scrubJson(api, five) + "\n");
        }
      }
      // 版本对象 manifest(与 core stores.ts AssetVersionManifest 同形;digest 派生与
      // MemVersionStore.putManifest 同构):本轮导出物按 path 排序入清单,父链指上一版,
      // manifest.json 永远是最新一版——非 git provider 直接读它 + objects/ 校验取用。
      let nextManifest = cursor.manifest;
      if (entries.length > 0) {
        const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const parent = cursor.manifest ?? null;
        const reason = `archive ${touched} items`;
        const digest = sha256(JSON.stringify({ parent, author: "archive", reason, entries: sorted, diff: null }));
        const bytes =
          JSON.stringify({ digest, ...(parent ? { parent } : {}), author: "archive", reason, entries: sorted, ts: new Date().toISOString() }, null, 2) + "\n";
        mkdirSync(join(dir, "manifests"), { recursive: true });
        writeFileSync(join(dir, "manifests", `${digest}.json`), bytes);
        writeFileSync(join(dir, "manifest.json"), bytes);
        nextManifest = digest;
      }
      git(dir, "add", "-A");
      if (git(dir, "status", "--porcelain") !== "") {
        git(dir, "commit", "-qm", `archive ${new Date().toISOString()} (${touched} items)`);
        if (remoteUrl) {
          try {
            git(dir, "push", "-q", "origin", "main");
          } catch (e) {
            api.log(`push failed: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
          }
        }
        api.log(`archived ${touched} items -> git commit`);
      }
      const maxOf = (sql: string): number => (db.prepare(sql).get() as { m: number }).m;
      writeFileSync(cursorFile, JSON.stringify({
        event_rowid: maxOf("SELECT COALESCE(MAX(rowid),0) AS m FROM domain_events"),
        usage_rowid: maxOf("SELECT COALESCE(MAX(rowid),0) AS m FROM usage_ledger"),
        ts: new Date().toISOString(),
        ...(nextManifest ? { manifest: nextManifest } : {}),
      } satisfies Cursor));
    } finally {
      db.close();
    }
  });
}

/**
 * 敏感文件判定(内联自 @cospi/core secrets.ts「敏感文件判定唯一真源」issue#42/#44;市场插件
 * 运行时导入仅限 node: 内置,故随迁内联——名单形态与主仓保持一致,勿在此另立清单)。
 * 模板类文件名(.env.example 等)按名放行,内容仍由 api.redact 脱敏兜底。
 */
const TEMPLATE_CONFIG_NAMES: readonly string[] = [".env.example", ".env.sample", ".env.template"];
const SENSITIVE_NAME_RES: RegExp[] = [
  /^\.env(\..+)?$/,
  /^\.npmrc$/,
  /^\.netrc$/,
  /^\.pypirc$/,
  /\.secret$/,
  /^principals\.json$/,
  /^oauth\.json$/,
  /^credentials\.json$/,
  /^id_(rsa|dsa|ecdsa|ed25519)$/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/,
  /^cospi\.db(\-.+)?$/,
];
function isSensitivePath(rel: string): boolean {
  const base = rel.replace(/\\/g, "/").split("/").pop() ?? rel;
  if (TEMPLATE_CONFIG_NAMES.includes(base)) return false;
  return SENSITIVE_NAME_RES.some((re) => re.test(base));
}

function readdirSafe(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}
