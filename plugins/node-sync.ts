import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * node-sync —— 多机同步与公共工具分发插件(市场 issue #4;内核多机原语 cospi#52)。
 *
 * 定位:一台机器一个节点(身份取 api.node),三层同步:
 *   1. 声明面(skills/hooks/workflows/config,cospi#76 同步层):**版本对象传输**——manifest + blob,
 *      按摘要取、验 hash 落位;team-overlay 模式按 overlay_paths 白名单下发公共工具(skills/、workflows/…),
 *      personal 模式的 git 分支汇聚是**开发域工具形态**(过渡期保留、零回归;Git 分支同步退回开发域,
 *      不进运行时同步语义,内容 provider 可插拔:git 对象库/对象库/R2/本地目录同构);
 *   2. 运行事实层:api.sync.exportDelta 的增量事实按节点分片只追加 JSONL(sync/nodes/<node_id>/YYYY-MM-DD.jsonl),
 *      借 Git 层零冲突汇聚,拉回后 api.sync.importRecords 幂等导入 + 归档/笔记类事实进 wiki 索引;
 *   3. 事件面:api.onEvent 订 stage.changed(终态票)/asset.drift,触发一次 30s 节流后的即时同步(不等 cron)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/node-sync.ts", "name": "node-sync", "enabled": true,
 *     "permissions": ["cron", "sync", "submit", "events", "knowledge"],
 *     "requires_host": ["local-process"], "min_core_version": "0.3.0",  // git 子进程(过渡期;声明面全量转版本对象 provider 后清零、转 edge-ok);市场清单无 transport(非渠道)
 *     "config": { "mode": "personal", "remote": "git@example.com:me/devices.git",
 *                 "main_branch": "main", "interval_s": 300, "sync_facts": true,
 *                 "overlay_paths": ["skills/", "workflows/"], "alias": "worker" } }
 *   凭据不进 config(issue#22 终态):cospi env set node-sync:GIT_TOKEN <值>(不配走本机 SSH);私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 契约口径(cospi#76):声明面=版本对象传输(manifest + blob,按摘要取、验 hash 落位,内容取用
 *   fetch(digest) → verify(hash) → materialize 同构;provider 可插拔,Git 只是内容 provider 之一,
 *   不进运行时语义);事实面 api.sync.* 原语与「received≠deployed」(sync_record 只记已收到,
 *   生效另记部署面)分离语义不变。Git 分支同步退回开发域工具(personal 形态零回归保留)。
 * - 装载 fail-fast:api.node / api.sync 任一缺失即抛(需要内核多机原语,见 cospi#52),不做静默降级;
 *   config.mode / config.remote 缺失同样即抛。节点身份兼容两种真源形状(内核 NodeIdentity {id,role} 与
 *   issue 契约稿 {node_id,role});游标/导入结果同样双形状归一,协议细节只在 requirePrimitives 一处收口。
 * - personal 每轮:导事实 → git fetch → 安全改动落自己分支 → 尝试合并对方分支(卫星合 origin/<main_branch>,
 *   primary 合 origin/<main_branch> 与各 origin/device/*):无冲突直接合并(可快进即快进)并推送;
 *   有冲突立即 git merge --abort、双分支保留、绝不覆盖任何一方,并 api.submit 一张冲突处理工单
 *   (text 含冲突文件清单与双分支名,channel "cron:node-sync",alias 可配);
 *   同一冲突每节点至多一张(状态账 + api.findTicket 双去重,重启/重试/重复 cron 零重复派单)。
 * - team-overlay:只读远端拉 overlay_paths 白名单内文件叠加本地,复用 config/managed.json 哈希保护语义
 *   (基线=上次我们写入的内容 sha256,同 cospi create M16):受管基线 hash 与本地现 hash 不符(用户改过)
 *   → 跳过覆盖、api.log 警告 + 状态文件落漂移账 + api.submit 一张漂移报告工单(只读报告,绝不覆盖/删除本地文件);
 *   远端没有的本地文件一律保留;sync/nodes/<本节点>/ 自分片绝不被远端覆盖。
 * - 事实层:每节点只写自己 sync/nodes/<node_id>/ 目录(Git 层天然零冲突);游标随状态账持久化
 *   (重启不丢、重复同步不重写,同键事实 (origin_node,entity_type,entity_id,seq) 不重复追加);
 *   导入按同一幂等键交给 api.sync.importRecords,归档/笔记类事实(entity_type ∈ {archive,note})
 *   经 api.knowledge.upsert 进 wiki 索引(repo="node-sync",path=<origin_node>/<entity_id>,acl public);
 *   导入侧事实 payload 也过 api.redact(对端分片万一漏脱敏,本节点零泄漏)。
 * - 安全红线:cospi.db* / .env* / daemon.secret / runtime/tmp/ / workers/ 永不入库——提交前按待提交清单
 *   二次校验,含敏感路径即剔除并 api.log 告警;一切出站文本(JSONL 事实、wiki 正文、工单 text)先过 api.redact。
 * - Git 鉴权走本机 SSH 或 token(api.env.get("GIT_TOKEN"),缺省走本机 SSH),
 *   只进 git 子进程环境、零明文落盘;网络面是 git 子进程不经 fetch,故无 FetchLike 注入面;
 *   git 全程带超时 + GIT_TERMINAL_PROMPT=0(凭据缺失即失败,绝不挂起等输入)。
 * - 生命周期:api.every(interval_s,缺省 300) 单飞执行(上一轮未完跳过本轮),api.onStop 置停并等在途同步收尾,
 *   无悬空句柄;state.json 只在内容变化时写(sync/nodes/<node_id>/state.json,只写自己目录)。
 */

/** issue#52 节点身份(内核真源 core.NodeIdentity {id,role};issue 契约稿 node_id 同义)。 */
interface NodeSurface {
  id?: string;
  node_id?: string;
  role: "primary" | "satellite";
}

/** issue#52 同步事实(issue 契约稿 entity_type 开放词表;内核现发 ticket/message/event/ledger)。 */
interface SyncRecordShape {
  origin_node: string;
  entity_type: string;
  entity_id: string;
  seq: number;
  ts?: string;
  payload: unknown;
}

/** api.sync 双形状(内核 exportDelta(cursor?)→SyncDelta{records,cursor,node};契约稿 →{records,next_cursor})。 */
interface SyncSurface {
  exportDelta(cursor?: unknown): unknown;
  importRecords(records: SyncRecordShape[]): unknown;
}

/** 归一后的内核原语(装载 fail-fast 的唯一出口)。 */
interface Primitives {
  nodeId: string;
  role: "primary" | "satellite";
  exportDelta(cursor: unknown): { records: unknown[]; cursor: unknown };
  importRecords(records: SyncRecordShape[]): number;
}

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.4",
  env: [
    { name: "GIT_TOKEN", scope: "private", required: false, secret: true, desc: "Git 托管平台凭据(token;缺省走本机 SSH)" },
  ],
};

export interface NodeSyncConfig {
  mode: "personal" | "team-overlay";
  /** Git 远端地址(裸仓路径或 URL)。 */
  remote: string;
  /** 汇聚主干分支,缺省 main。 */
  main_branch?: string;
  /** 同步周期秒,缺省 300。 */
  interval_s?: number;
  /** 事实层开关,缺省 true(导出与导入整层一起停)。 */
  sync_facts?: boolean;
  /** team-overlay 只读分发白名单(仓内相对路径),缺省 ["skills/","workflows/"]。 */
  overlay_paths?: string[];
  /** 冲突/漂移工单派单身份,缺省 worker。 */
  alias?: string;
}

/** sync/nodes/<node_id>/state.json:游标 + 幂等账 + 冲突/漂移账(只增不删自己那盘)。 */
interface DriftEntry {
  sig: string;
  ts: string;
}
interface NodeSyncState {
  cursor: unknown;
  /** 已落盘事实键(<512,FIFO 淘汰;游标覆盖长程幂等)。 */
  exported: string[];
  /** 其他节点分片的已导入字节偏移(分片只追加,按偏移续读=严格幂等)。 */
  imported: Record<string, number>;
  /** 已上报冲突键 → 上报时间。 */
  conflicts: Record<string, string>;
  /** 漂移账:受管文件 → {sig, ts}。 */
  drift: Record<string, DriftEntry>;
}

const GIT_TIMEOUT_MS = 120_000;
const EVENT_THROTTLE_S = 30; // 域事件触发的即时同步:同 N 秒内只一次
const EXPORTED_CAP = 512; // 内存/状态账上限(与插件契约的无界缓存上限同口径)
/** 终态票(同 core otlp TERMINAL 口径)。 */
const TERMINAL_STAGES: Record<string, true> = { ready: true, failed: true, ended: true };
/** 归档/笔记类事实进 wiki 索引(其余类型只入 sync_record)。 */
const KNOWLEDGE_TYPES: Record<string, true> = { archive: true, note: true };
/** git 子进程环境白名单(与 kernel worker 环境白名单同口径):不继承 daemon 注入的 env_kv 键值。 */
const GIT_ENV_KEYS = [
  "PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "SHELL", "TERM", "USER",
  "SSH_AUTH_SOCK", "SSH_AGENT_PID", "GIT_SSH_COMMAND", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
];
const SENSITIVE_SEG = /^(?:cospi\.db|\.env|daemon\.secret)/;
const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const nowIso = (): string => new Date().toISOString();

/** 安全红线:敏感路径任何层级命中即拒绝入库(触碰/提交两禁)。 */
function isSensitivePath(rel: string): boolean {
  return rel.split("/").some((seg) => SENSITIVE_SEG.test(seg)) || /^runtime\/tmp(\/|$)/.test(rel) || /^workers(\/|$)/.test(rel);
}


/**
 * 装载 fail-fast:api.node/api.sync 结构化校验 + 双形状归一。
 * 缺失/形状坏一律抛「需要内核多机原语,见 cospi#52」,不做静默降级。
 */
function requirePrimitives(api: PluginApi): Primitives {
  const fail = (why: string): never => {
    throw new Error(`node-sync: 需要内核多机原语,见 cospi#52(${why})`);
  };
  const bag = api as unknown as Partial<Record<"node" | "sync", unknown>>;
  const node = bag.node;
  const sync = bag.sync;
  if (!node || typeof node !== "object") return fail("缺 api.node");
  if (!sync || typeof sync !== "object") return fail("缺 api.sync");
  const n = node as { id?: unknown; node_id?: unknown; role?: unknown };
  const s = sync as { exportDelta?: unknown; importRecords?: unknown };
  if (n.role !== "primary" && n.role !== "satellite") return fail("api.node.role 需为 primary|satellite");
  const nodeId = typeof n.node_id === "string" ? n.node_id : typeof n.id === "string" ? n.id : "";
  if (!nodeId) return fail("缺 api.node.node_id");
  if (typeof s.exportDelta !== "function" || typeof s.importRecords !== "function") {
    return fail("缺 api.sync.exportDelta/importRecords");
  }
  const exportDelta = s.exportDelta as (cursor?: unknown) => unknown;
  const importRecords = s.importRecords as (records: SyncRecordShape[]) => unknown;
  return {
    nodeId,
    role: n.role,
    exportDelta(cursor: unknown) {
      const raw = exportDelta.call(sync, cursor) as { records?: unknown; cursor?: unknown; next_cursor?: unknown } | null;
      if (!raw || !Array.isArray(raw.records)) throw new Error("node-sync: api.sync.exportDelta 返回形状坏(需 {records})");
      return { records: raw.records, cursor: (raw.cursor ?? raw.next_cursor ?? null) as unknown };
    },
    importRecords(records: SyncRecordShape[]) {
      const raw = importRecords.call(sync, records) as { imported?: unknown } | null;
      return typeof raw?.imported === "number" ? raw.imported : records.length;
    },
  };
}

export default function setup(api: PluginApi, config: NodeSyncConfig): void {
  const prim = requirePrimitives(api); // fail-fast ①:内核多机原语

  // fail-fast ②:配置
  const mode = config?.mode;
  if (mode !== "personal" && mode !== "team-overlay") {
    throw new Error("node-sync: config.mode 必填且为 personal | team-overlay");
  }
  const remote = typeof config?.remote === "string" ? config.remote.trim() : "";
  if (!remote) throw new Error("node-sync: config.remote 必填(Git 远端地址,鉴权走本机 SSH 或 GIT_TOKEN)");
  const mainBranch = config.main_branch ?? "main";
  const intervalS = config.interval_s ?? 300;
  if (!Number.isFinite(intervalS) || intervalS <= 0) throw new Error("node-sync: config.interval_s 需为正数秒");
  const syncFacts = config.sync_facts !== false;
  const overlayPaths = (config.overlay_paths ?? ["skills/", "workflows/"]).map((p) => p.replace(/\/+$/, "/")).filter((p) => p !== "/");
  if (overlayPaths.length === 0) throw new Error("node-sync: config.overlay_paths 为空(白名单至少一项)");
  for (const p of overlayPaths) {
    if (p.startsWith("/") || p.split("/").includes("..")) throw new Error(`node-sync: config.overlay_paths 只允许仓内相对路径:${p}`);
  }
  const overlayBases = overlayPaths.map((p) => p.replace(/\/+$/, "")); // 白名单匹配基(仓内相对)
  const alias = config.alias ?? "worker";
  const token = api.env.get("GIT_TOKEN") ?? ""; // 私键 node-sync:GIT_TOKEN(缺省走本机 SSH 兜底)
  const ownBranch = prim.role === "primary" ? mainBranch : `device/${prim.nodeId}`;
  if (prim.role === "satellite" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(prim.nodeId)) {
    throw new Error(`node-sync: api.node.node_id 需为 [A-Za-z0-9][A-Za-z0-9._-]*(device 分支名用):${prim.nodeId}`);
  }

  // ── 状态账(sync/nodes/<node_id>/state.json,只写自己目录;内容变才落盘) ──────────────
  const shardRel = `sync/nodes/${prim.nodeId}`;
  const statePath = join(api.stateDir, shardRel, "state.json");
  const loadState = (): NodeSyncState => {
    try {
      const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<NodeSyncState>;
      return {
        cursor: raw.cursor ?? null,
        exported: Array.isArray(raw.exported) ? raw.exported : [],
        imported: raw.imported && typeof raw.imported === "object" ? raw.imported : {},
        conflicts: raw.conflicts && typeof raw.conflicts === "object" ? raw.conflicts : {},
        drift: raw.drift && typeof raw.drift === "object" ? raw.drift : {},
      };
    } catch {
      return { cursor: null, exported: [], imported: {}, conflicts: {}, drift: {} };
    }
  };
  let state = loadState();
  let stateDirty = false;
  const saveState = (): void => {
    if (!stateDirty) return;
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    renameSync(tmp, statePath);
    stateDirty = false;
  };

  // ── git 子进程面(超时 + 永不交互;token 只进环境不进 argv/日志) ──────────────────
  const gitEnv = (): NodeJS.ProcessEnv => {
    const out: NodeJS.ProcessEnv = {};
    for (const k of GIT_ENV_KEYS) {
      const v = process.env[k];
      if (v !== undefined) out[k] = v;
    }
    out.GIT_TERMINAL_PROMPT = "0"; // 凭据缺失即失败,绝不挂起
    if (token) {
      out.GIT_CONFIG_COUNT = "1";
      out.GIT_CONFIG_KEY_0 = "http.extraHeader";
      out.GIT_CONFIG_VALUE_0 = `Authorization: Bearer ${token}`;
    }
    return out;
  };
  const git = (args: string[], opts: { gitDir?: string; raw?: boolean } = {}): string => {
    const out = execFileSync("git", opts.gitDir ? ["--git-dir", opts.gitDir, ...args] : args, {
      cwd: api.stateDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      env: gitEnv(),
    });
    return opts.raw ? out : out.trim(); // -z 等机器可读输出不可 trim(首条状态码/尾 NUL 都是格式)
  };
  const tryGit = (args: string[], opts: { gitDir?: string; raw?: boolean } = {}): string | null => {
    try {
      return git(args, opts);
    } catch {
      return null;
    }
  };
  const guard = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (e) {
      api.log(`node-sync: ${what}失败:${errMsg(e)}`);
    }
  };

  // ── 工单面(冲突/漂移;同一冲突每节点至多一张) ──────────────────────────────────
  const submitOnce = (origin: string, text: string, ledger: () => void): void => {
    if (api.findTicket(origin)) {
      ledger();
      return;
    }
    ledger();
    api.submit({ text: api.redact(text).text, user: "cron", channel: "cron:node-sync", alias, origin });
  };

  // ── 事实层:导出(脱敏后按节点分片只追加 JSONL) ────────────────────────────────
  const normalizeRecord = (raw: unknown): SyncRecordShape | null => {
    const r = raw as Partial<SyncRecordShape> | null;
    if (
      !r || typeof r !== "object" || typeof r.origin_node !== "string" || !r.origin_node ||
      typeof r.entity_type !== "string" || !r.entity_type || typeof r.entity_id !== "string" || !r.entity_id ||
      typeof r.seq !== "number" || !Number.isInteger(r.seq)
    ) {
      api.log("node-sync: 事实记录形状坏(需 origin_node/entity_type/entity_id/seq),跳过一条");
      return null;
    }
    return {
      origin_node: r.origin_node,
      entity_type: r.entity_type,
      entity_id: r.entity_id,
      seq: r.seq,
      ts: typeof r.ts === "string" && r.ts ? r.ts : nowIso(),
      payload: r.payload ?? null,
    };
  };
  /** 导入侧脱敏(对端分片漏脱敏时本节点零泄漏;幂等键不含 payload)。 */
  const sealRecord = (rec: SyncRecordShape): SyncRecordShape => {
    try {
      return JSON.parse(api.redact(JSON.stringify(rec)).text) as SyncRecordShape;
    } catch {
      return rec;
    }
  };
  const exportFacts = (): void => {
    const delta = prim.exportDelta(state.cursor ?? undefined);
    const seen = new Set(state.exported);
    const byDay = new Map<string, string[]>();
    for (const raw of delta.records) {
      const rec = normalizeRecord(raw);
      if (!rec) continue;
      const key = `${rec.origin_node}|${rec.entity_type}|${rec.entity_id}|${rec.seq}`; // 幂等键(契约同款)
      if (seen.has(key)) continue; // 幂等:同一条事实不重复追加
      const line = api.redact(
        JSON.stringify({ origin_node: rec.origin_node, entity_type: rec.entity_type, entity_id: rec.entity_id, seq: rec.seq, ts: rec.ts, payload: rec.payload }),
      ).text;
      const ts = rec.ts ?? "";
      const day = /^\d{4}-\d{2}-\d{2}/.test(ts) ? ts.slice(0, 10) : nowIso().slice(0, 10);
      byDay.set(day, [...(byDay.get(day) ?? []), line]);
      seen.add(key);
    }
    if (byDay.size) {
      mkdirSync(join(api.stateDir, shardRel), { recursive: true });
      for (const [day, lines] of byDay) {
        appendFileSync(join(api.stateDir, shardRel, `${day}.jsonl`), lines.join("\n") + "\n", "utf8");
      }
    }
    const cursorChanged = JSON.stringify(state.cursor ?? null) !== JSON.stringify(delta.cursor ?? null);
    if (byDay.size || cursorChanged) {
      state.cursor = delta.cursor ?? null;
      state.exported = [...seen].slice(-EXPORTED_CAP);
      stateDirty = true;
      saveState();
    }
  };

  // ── 事实层:导入(按字节偏移续读其他节点分片;幂等交 api.sync.importRecords) ──────
  const upsertKnowledge = (rec: SyncRecordShape): void => {
    if (KNOWLEDGE_TYPES[rec.entity_type] !== true) return;
    const p = (rec.payload ?? null) as Record<string, unknown> | null;
    const bodyRaw = p && typeof p === "object" && typeof p.body === "string" ? p.body : JSON.stringify(rec.payload ?? null, null, 2);
    const titleRaw = p && typeof p === "object" && typeof p.title === "string" ? p.title : `${rec.entity_type}:${rec.entity_id}`;
    api.knowledge.upsert({
      repo: "node-sync",
      path: `${rec.origin_node}/${rec.entity_id}`,
      title: api.redact(titleRaw).text,
      body: api.redact(bodyRaw).text,
      source: "node-sync",
      mtime: Date.parse(rec.ts ?? "") || undefined,
      acl: { public: true },
    });
  };
  const importFacts = (): void => {
    const root = join(api.stateDir, "sync", "nodes");
    if (!existsSync(root)) return;
    for (const dir of readdirSync(root).sort()) {
      if (dir === prim.nodeId) continue; // 自己的分片自己写,不自我导入
      const dirPath = join(root, dir);
      if (!statSync(dirPath).isDirectory()) continue;
      for (const file of readdirSync(dirPath).sort()) {
        if (!file.endsWith(".jsonl")) continue; // state.json 等非事实文件不扫
        const rel = `sync/nodes/${dir}/${file}`;
        const buf = readFileSync(join(dirPath, file));
        const prev = state.imported[rel] ?? 0;
        if (buf.length <= prev) continue; // 无新增字节:严格幂等,零重复导入
        const tail = buf.subarray(prev).toString("utf8");
        const cut = tail.endsWith("\n") ? tail.length : tail.lastIndexOf("\n") + 1;
        if (cut <= 0) continue; // 尾行未写完,等下轮
        const records: SyncRecordShape[] = [];
        for (const line of tail.slice(0, cut).split("\n")) {
          if (!line.trim()) continue;
          try {
            const rec = normalizeRecord(JSON.parse(line) as unknown);
            if (rec) records.push(sealRecord(rec));
          } catch {
            api.log(`node-sync: ${rel} 有坏行,跳过`);
          }
        }
        if (records.length) {
          const imported = prim.importRecords(records);
          api.log(`node-sync: 导入 ${rel} ${records.length} 条(新入库 ${imported} 条)`);
          for (const rec of records) upsertKnowledge(rec);
        }
        state.imported[rel] = prev + Buffer.byteLength(tail.slice(0, cut), "utf8");
        stateDirty = true;
      }
    }
    saveState();
  };

  // ── 资产层 personal:git 分支汇聚 ──────────────────────────────────────────────
  const ensureRepo = (): void => {
    if (!existsSync(join(api.stateDir, ".git"))) {
      git(["init"]);
      git(["remote", "add", "origin", remote]);
    } else if (!(tryGit(["remote"]) ?? "").split(/\s+/).includes("origin")) {
      git(["remote", "add", "origin", remote]);
    }
    if (tryGit(["fetch", "origin", "--prune"]) === null) {
      api.log("node-sync: git fetch 失败(离线或远端不可达),本轮只落本地");
    }
    if ((tryGit(["symbolic-ref", "--short", "HEAD"]) ?? "") === ownBranch) return;
    if ((tryGit(["branch", "--list", ownBranch]) ?? "").trim() !== "") {
      git(["checkout", ownBranch]);
      return;
    }
    // 无提交的全新仓:优先从远端主干建分支;未跟踪文件撞车则本地建分支,冲突留待合并期上报(绝不覆盖)
    const base = tryGit(["rev-parse", "--verify", "HEAD"]) === null && tryGit(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${mainBranch}`]) !== null
      ? `origin/${mainBranch}`
      : "";
    try {
      git(["checkout", "-b", ownBranch, ...(base ? [base] : [])]);
    } catch (e) {
      api.log(`node-sync: 建分支 ${ownBranch} 受未跟踪文件阻挡,先本地建分支:${errMsg(e)}`);
      git(["checkout", "-b", ownBranch]);
    }
  };

  /** 待提交清单二次校验:敏感路径剔除并告警;他人分片不经本节点入库;其余落自己分支。 */
  const commitSafe = (): void => {
    const raw = git(["status", "--porcelain", "-z", "--untracked-files=all"], { raw: true });
    const changed: string[] = [];
    const parts = raw.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry) continue;
      changed.push(entry.slice(3));
      if (entry[0] === "R" || entry[1] === "R") {
        i++;
        if (parts[i]) changed.push(parts[i]); // 改名:旧路径(删除)一并收进待提交清单
      }
    }
    const dropped = changed.filter(isSensitivePath);
    const foreign: string[] = [];
    const safe: string[] = [];
    for (const p of new Set(changed)) {
      if (isSensitivePath(p)) continue;
      if (p.startsWith("sync/nodes/") && !p.startsWith(`${shardRel}/`)) {
        foreign.push(p); // 每节点只写自己目录:他人分片经合并入库,不由本节点代提交
        continue;
      }
      safe.push(p);
    }
    if (dropped.length) api.log(`node-sync: 安全红线:剔除敏感路径不入库:${[...new Set(dropped)].join(", ")}`);
    if (foreign.length) api.log(`node-sync: 他人分片不由本节点代提交(每节点只写自己目录):${foreign.join(", ")}`);
    if (!safe.length) return;
    git(["add", "-A", "--", ...safe]);
    const staged = (): string[] => (tryGit(["diff", "--cached", "--name-only"]) ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
    const stray = staged().filter(isSensitivePath);
    if (stray.length) {
      tryGit(["rm", "--cached", "-r", "--ignore-unmatch", "--", ...stray]);
      api.log(`node-sync: 安全红线:暂存清单混入敏感路径,已剔除:${stray.join(", ")}`);
    }
    const files = staged();
    if (!files.length) return;
    const msg = api.redact(`node-sync: 同步落盘 ${files.length} 个文件 @ ${nowIso()}`).text;
    git(["-c", "user.name=cospi-node-sync", "-c", "user.email=node-sync@cospi.local", "-c", "commit.gpgsign=false", "commit", "-m", msg]);
    api.log(`node-sync: 提交 ${files.length} 个文件到 ${ownBranch}`);
  };

  const counterparts = (): string[] => {
    const out = [`origin/${mainBranch}`];
    if (prim.role !== "primary") return out;
    for (const r of (tryGit(["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"]) ?? "").split("\n").map((s) => s.trim())) {
      if (r.startsWith("origin/device/") && !out.includes(r)) out.push(r);
    }
    return out;
  };

  const reportConflict = (ref: string, files: string[]): void => {
    const remoteBranch = ref.replace(/^origin\//, "");
    const key = `${ownBranch}...${remoteBranch}:${sha256([...files].sort().join("\n")).slice(0, 16)}`;
    if (state.conflicts[key]) return; // 幂等:同一冲突每节点只报一张
    const text = [
      "node-sync 合并冲突(自动同步已停手,双分支均保留、未覆盖任何一方):",
      `本地分支:${ownBranch} ↔ 远端分支:${remoteBranch}`,
      "冲突文件:",
      ...files.map((f) => `- ${f}`),
      "请人工裁决合并;裁决完成前本节点只上报不改写。",
    ].join("\n");
    submitOnce(`node-sync:conflict:${key}`, text, () => {
      state.conflicts[key] = nowIso();
      stateDirty = true;
      saveState();
    });
    api.log(`node-sync: 合并冲突 ${ownBranch} ↔ ${remoteBranch}:${files.join(", ")}(双分支保留,已派冲突处理工单)`);
  };

  const mergeCounterparts = (): void => {
    for (const ref of counterparts()) {
      if (tryGit(["rev-parse", "--verify", "--quiet", ref]) === null) continue;
      try {
        git(["merge", "--no-edit", "--allow-unrelated-histories", ref]);
        const prefix = `${ownBranch}...${ref.replace(/^origin\//, "")}:`;
        for (const k of Object.keys(state.conflicts)) {
          if (k.startsWith(prefix)) {
            delete state.conflicts[k]; // 冲突已消解,下次新冲突重新计票
            stateDirty = true;
          }
        }
      } catch (e) {
        const files = (tryGit(["diff", "--name-only", "--diff-filter=U"]) ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
        tryGit(["merge", "--abort"]); // 立即 abort:保留双分支,不覆盖任何一方
        if (files.length) reportConflict(ref, files);
        else api.log(`node-sync: merge ${ref} 失败:${errMsg(e)}`);
      }
    }
  };

  const pushOwn = (): void => {
    if (tryGit(["push", "origin", ownBranch]) === null) {
      api.log(`node-sync: git push ${ownBranch} 失败(离线或远端拒收),本地提交保留,恢复后自动补推`);
    }
  };

  // ── 声明面 team-overlay:版本对象传输(manifest + blob)+ managed.json 哈希保护 ────
  interface ManagedRecord {
    files: Record<string, string>;
    rest: Record<string, unknown>;
  }
  const readManaged = (): ManagedRecord => {
    const rec: ManagedRecord = { files: {}, rest: {} };
    try {
      const raw = JSON.parse(readFileSync(join(api.stateDir, "config", "managed.json"), "utf8")) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) {
        if (k === "files" && v && typeof v === "object") {
          for (const [f, h] of Object.entries(v as Record<string, unknown>)) if (typeof h === "string") rec.files[f] = h;
        } else rec.rest[k] = v;
      }
    } catch {
      /* 无账/账损坏:按无可信基线保守处理——现存文件视为用户稿,不覆盖 */
    }
    return rec;
  };
  const writeManaged = (rec: ManagedRecord): void => {
    const dir = join(api.stateDir, "config");
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, "managed.json");
    const tmp = `${dest}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...rec.rest, files: rec.files }, null, 2) + "\n", "utf8");
    renameSync(tmp, dest);
  };
  const reportDrift = (rel: string, sig: string): void => {
    const text = [
      "node-sync 受管文件漂移(只读报告,绝不覆盖/删除本地文件):",
      `- ${rel}`,
      "本地内容 hash 与受管基线不符(用户改写或无可信基线),远端有版本待下发;本地稿已保留。",
      "如需采纳远端版本,请人工确认后手动覆盖(基线将随下次下发重建)。",
    ].join("\n");
    submitOnce(`node-sync:drift:${rel}:${sig}`, text, () => {
      state.drift[rel] = { sig, ts: nowIso() };
      stateDirty = true;
      saveState();
    });
  };

  const overlaySync = (): void => {
    const cache = join(tmpdir(), `cospi-node-sync-${sha256(`${remote}|${mainBranch}`).slice(0, 12)}`); // 只读拉取缓存(远端只增,不进工作树)
    if (!existsSync(join(cache, "HEAD"))) {
      mkdirSync(cache, { recursive: true });
      git(["init", "--bare", cache]);
    }
    const ref = `refs/remotes/origin/${mainBranch}`;
    if (tryGit(["fetch", remote, `+refs/heads/${mainBranch}:${ref}`], { gitDir: cache }) === null) {
      api.log("node-sync: overlay 远端拉取失败(离线或只读源不可达),本轮跳过下发");
      return;
    }
    // 版本对象传输(cospi#76 同步层):远端 ref 的树 = 声明面版本清单(path/尺寸/对象寻址),
    // 逐条取回内容、验 sha256 摘要后落位——内容取用 fetch(digest) → verify(hash) → materialize 同构,
    // managed 基线即摘要账(下轮按摘要比对)。git 对象库只是内容 provider 之一(对象库/R2/本地目录
    // 同构可换),git 分支/对象名只作寻址,不进运行时语义。
    const manifest = (tryGit(["ls-tree", "-r", "-l", ref, "--", ...overlayPaths], { gitDir: cache }) ?? "")
      .split("\n")
      .map((line) => {
        const m = /^\d+ blob [0-9a-f]+ +(\d+)\t(.+)$/.exec(line);
        return m ? { rel: m[2], size: Number(m[1]) } : null;
      })
      .filter((e): e is { rel: string; size: number } => e !== null);
    const managed = readManaged();
    let managedDirty = false;
    for (const { rel } of manifest) {
      if (!overlayBases.some((base) => rel === base || rel.startsWith(`${base}/`))) continue; // 白名单双保险
      if (rel.startsWith(`${shardRel}/`)) continue; // 自分片绝不被远端覆盖
      const remoteBuf = execFileSync("git", ["--git-dir", cache, "show", `${ref}:${rel}`], {
        cwd: api.stateDir,
        encoding: "buffer",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
        env: gitEnv(),
      });
      const remoteHash = sha256(remoteBuf); // 验 hash:内容摘要即版本对象 digest,落位入 managed 摘要账
      const dest = join(api.stateDir, rel);
      const exists = existsSync(dest);
      const localHash = exists ? sha256(readFileSync(dest)) : "";
      if (localHash === remoteHash) {
        if (managed.files[rel] !== remoteHash) {
          managed.files[rel] = remoteHash; // 内容一致:直接采纳基线
          managedDirty = true;
        }
        continue;
      }
      if (exists && localHash !== (managed.files[rel] ?? "")) {
        // 上次受管基线 hash 与本地现 hash 不符=用户改写:一律保留,只报不写
        const sig = `${localHash.slice(0, 16)}:${remoteHash.slice(0, 16)}`;
        if (state.drift[rel]?.sig !== sig) {
          api.log(`node-sync: 警告:${rel} 本地改动与受管基线不符,跳过覆盖(远端新版已到,只报不改)`);
          reportDrift(rel, sig);
        }
        continue;
      }
      const tmp = `${dest}.node-sync-tmp`;
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(tmp, remoteBuf);
      renameSync(tmp, dest);
      managed.files[rel] = remoteHash;
      managedDirty = true;
      api.log(`node-sync: overlay 下发 ${rel}`);
    }
    if (managedDirty) writeManaged(managed);
  };

  // ── 一轮同步(单飞:上一轮未完跳过) ──────────────────────────────────────────
  let running: Promise<void> | null = null;
  let stopped = false;
  const runCycle = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (running) {
      api.log("node-sync: 上一轮同步未完,跳过本轮");
      return running;
    }
    const body = async (): Promise<void> => {
      if (syncFacts) guard("导出事实", exportFacts);
      if (mode === "personal") {
        guard("同步仓库", () => {
          ensureRepo();
          commitSafe();
          mergeCounterparts();
          pushOwn();
        });
      } else {
        guard("overlay 下发", overlaySync);
      }
      if (syncFacts) guard("导入事实", importFacts);
    };
    // 单飞清理挂微任务:body 同步收尾时若就地清 running,赋值会把它覆盖回去导致永锁
    const done = body().then(
      () => {
        running = null;
      },
      (e: unknown) => {
        running = null;
        throw e;
      },
    );
    running = done;
    return done;
  };

  // ── 事件面:终态票/漂移 → 30s 节流后的即时同步 ─────────────────────────────────
  let lastImmediate = 0;
  api.onEvent(async (e) => {
    if (stopped) return;
    const d = (e.data ?? null) as { stage?: unknown } | null;
    const hit = e.type === "asset.drift" || (e.type === "stage.changed" && typeof d?.stage === "string" && TERMINAL_STAGES[d.stage] === true);
    if (!hit) return;
    const now = Date.now();
    if (now - lastImmediate < EVENT_THROTTLE_S * 1000) return; // 同 N 秒内只一次
    lastImmediate = now;
    await runCycle();
  });

  api.every(intervalS, () => runCycle());
  api.onStop(async () => {
    stopped = true;
    if (running) await running; // 等在途同步收尾,无悬空句柄
  });
  api.log(`node-sync ready:mode=${mode} node=${prim.nodeId}(${prim.role}) branch=${ownBranch} 每 ${intervalS}s 同步,事实层=${syncFacts ? "开" : "关"}`);
}
