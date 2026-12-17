import { spawn } from "node:child_process";
import type { PluginApi } from "@cospi/plugin";

/**
 * 外部知识源同步(§45 / 设计单 05,自 cospi 5de9b5c 迁入):接入路径硬规则=**优先复用现成 MCP server**,
 * cospi 作 MCP client;没有可用 server 才写 adapter(本插件即是该 adapter 的宿主)。
 *
 * 契约(delta 流):每次同步经 MCP stdio 调 `tool`(默认 `sync`),参数 {cursor};
 * server 返回 JSON 文本:{docs:[{id,title,body,updated_at?,public?,persons?,readers?}],
 *                        deleted?:[id], next_cursor?}
 *   - docs upsert 进同一 wiki 索引(带 source 标签);acl 每次重写=权限变更感知(源重发即重判);
 *   - deleted=源报删除(幂等,删行连带 ACL);
 *   - next_cursor 持久化(重启不丢、不重复拉全量)。
 * 身份映射归中心:readers 的 {provider,external_id} 经 identity 表映射 person,
 * 未映射 fail-closed 丢弃(dropped 计数进日志)。
 *
 * 工具面不按源分裂:检索统一 wiki_search(query, source?),本插件只管写入侧。
 *
 * 能力表(声明=使用,装载时硬闸):api.knowledge.* → "knowledge";api.every → "cron";
 * api.log/api.stateDir 不需声明。
 * 市场侧适配(issue#9):upsert 前 title/body 一律 api.redact 脱敏;敏感路径 id(内联
 * @cospi/core isSensitivePath 同名单)的条目整条跳过不入索引;子进程面可注入(cfg.spawn)
 * 保零网络单测;子进程环境白名单口径不变。
 *
 * 登记(plugins.json 条目形状):
 *   { "module": "<stateDir>/plugins/knowledge-sync.ts", "name": "knowledge-sync", "enabled": true,
 *     "permissions": ["knowledge", "cron"],
 *     "config": { "interval_s": 900,
 *                 "sources": [ { "name": "handbook", "command": "node", "args": ["/opt/mcp/handbook-mcp.js"],
 *                                "env": { "API_TOKEN": "env:HANDBOOK_API_TOKEN" }, "tool": "sync" } ] } }
 */

interface SrcDoc {
  id: string;
  title: string;
  body: string;
  updated_at?: string;
  public?: boolean;
  persons?: string[];
  readers?: { provider: string; external_id: string }[];
}

interface SrcPayload {
  docs?: SrcDoc[];
  deleted?: string[];
  next_cursor?: string;
}

interface SrcConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  tool?: string;
  timeout_ms?: number;
}

/** 可注入子进程面(测试零网络):窄结构,缺省 node:child_process 的 spawn。 */
type SpawnLike = (
  command: string,
  args: string[],
  opts: { env: Record<string, string>; stdio: [string, string, string] },
) => {
  stdin: { write(s: string): unknown };
  stdout: { on(event: "data", cb: (c: Buffer) => void): unknown };
  on(event: "error", cb: (e: Error) => void): unknown;
  on(event: "exit", cb: (code: number | null) => void): unknown;
  kill(): unknown;
};

interface KnowledgeSyncConfig {
  interval_s?: number;
  sources: SrcConfig[];
  /** 注入的子进程面;缺省 node:child_process spawn。 */
  spawn?: SpawnLike;
}

/**
 * 敏感文件判定(内联自 @cospi/core secrets.ts「敏感文件判定唯一真源」issue#42;市场插件运行时
 * 导入仅限 node: 内置,故随迁内联——名单形态与主仓保持一致,勿在此另立清单)。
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

/**
 * 子进程环境白名单(与 kernel 的 worker 环境白名单同口径):只放解释器跑起来需要的
 * 路径/locale/代理设置,其余一概不继承——尤其不继承 daemon 注入进 process.env 的 env_kv 键值。
 */
const CHILD_ENV_ALLOW: Record<string, true> = {
  PATH: true, HOME: true, LANG: true, LC_ALL: true, TZ: true, TMPDIR: true, TEMP: true, TMP: true, SHELL: true, TERM: true, USER: true,
  NODE_EXTRA_CA_CERTS: true, SSL_CERT_FILE: true, SSL_CERT_DIR: true,
  HTTP_PROXY: true, HTTPS_PROXY: true, NO_PROXY: true, http_proxy: true, https_proxy: true, no_proxy: true,
};
function childBaseEnv(src: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) if (v !== undefined && k in CHILD_ENV_ALLOW) out[k] = v;
  return out;
}

/** 极简 MCP stdio client:initialize → initialized → tools/call;一行一条 JSON-RPC。 */
function mcpCall(cfg: SrcConfig, cursor: string | null, spawnImpl: SpawnLike): Promise<SrcPayload> {
  const { promise, resolve, reject } = Promise.withResolvers<SrcPayload>();
  {
    // 子进程环境最小供给:整份继承 process.env 会把 daemon 侧凭据(env_kv 注入的键值、代理口令等)
    // 原样交给外部 MCP server。只给运行必需白名单 + 本条源自己声明的 env(issue#41)。
    const proc = spawnImpl(cfg.command, cfg.args ?? [], {
      env: { ...childBaseEnv(process.env), ...(cfg.env ?? {}) },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const timeout = setTimeout(() => {
      proc.kill();
      reject(new Error(`mcp ${cfg.name}: timeout`));
    }, cfg.timeout_ms ?? 15_000);
    let buf = "";
    let step = 0;
    const send = (msg: unknown): void => {
      proc.stdin.write(JSON.stringify(msg) + "\n");
    };
    proc.stdout.on("data", (c: Buffer) => {
      buf += c.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: number; result?: { content?: { text?: string }[] }; error?: { message?: string } };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          continue;
        }
        if (msg.id === 1 && step === 0) {
          step = 1;
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: cfg.tool ?? "sync", arguments: { cursor } },
          });
        } else if (msg.id === 2) {
          clearTimeout(timeout);
          proc.kill();
          if (msg.error) {
            reject(new Error(`mcp ${cfg.name}: ${msg.error.message ?? "tool error"}`));
            return;
          }
          try {
            resolve(JSON.parse(msg.result?.content?.[0]?.text ?? "{}") as SrcPayload);
          } catch (e) {
            reject(new Error(`mcp ${cfg.name}: bad payload ${String(e).slice(0, 80)}`));
          }
        }
      }
    });
    proc.on("error", (e: Error) => {
      clearTimeout(timeout);
      reject(e);
    });
    proc.on("exit", (code: number | null) => {
      clearTimeout(timeout);
      if (step < 2 && code !== 0 && code !== null) reject(new Error(`mcp ${cfg.name}: exit ${code}`));
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cospi", version: "1" } },
    });
  }
  return promise;
}

async function syncOne(api: PluginApi, cfg: SrcConfig, spawnImpl: SpawnLike): Promise<void> {
  const cursor = api.knowledge.cursor(cfg.name);
  const payload = await mcpCall(cfg, cursor, spawnImpl);
  /** 市场侧出口脱敏(issue#9):落盘外发一律脱敏——索引正文会被检索/外发,明文密钥不进索引。 */
  const scrub = (t: string): string => api.redact(t).text;
  let dropped = 0;
  let skipped = 0;
  for (const d of payload.docs ?? []) {
    // 敏感路径条目(.env/私钥/原始库…)整条不入索引:与归档器「敏感路径不入档」同口径。
    if (isSensitivePath(d.id)) {
      skipped++;
      api.log(`skip ${cfg.name}/${d.id}: 敏感路径条目不入知识索引`);
      continue;
    }
    const acl = d.public
      ? { public: true as const }
      : { persons: d.persons ?? [], external: d.readers ?? [] };
    const r = api.knowledge.upsert({
      repo: cfg.name,
      path: d.id,
      title: scrub(d.title),
      body: scrub(d.body),
      source: cfg.name,
      mtime: d.updated_at ? Date.parse(d.updated_at) : undefined,
      acl,
    });
    dropped += r.dropped;
  }
  for (const id of payload.deleted ?? []) api.knowledge.remove(cfg.name, id);
  if (payload.next_cursor) api.knowledge.setCursor(cfg.name, payload.next_cursor);
  api.log(`sync ${cfg.name}: +${(payload.docs ?? []).length - skipped} -${(payload.deleted ?? []).length} dropped=${dropped}${skipped ? ` skipped=${skipped}` : ""}${payload.next_cursor ? " cursor→" + payload.next_cursor : ""}`);
}

/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default function setup(api: PluginApi, cfg: KnowledgeSyncConfig): void {
  if (!cfg?.sources?.length) throw new Error("knowledge-sync: sources required");
  const spawnImpl: SpawnLike = cfg.spawn ?? spawn;
  for (const src of cfg.sources) {
    if (!src.name || !src.command) throw new Error(`knowledge-sync: source 缺 name/command`);
    const run = async (): Promise<void> => {
      try {
        await syncOne(api, src, spawnImpl);
      } catch (e) {
        api.log(`sync ${src.name} failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      }
    };
    void run(); // 启动即追平
    api.every(cfg.interval_s ?? 900, run);
  }
}
