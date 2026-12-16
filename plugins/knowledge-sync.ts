import { spawn } from "node:child_process";
import type { PluginApi } from "@cospi/plugin";

/**
 * 外部知识源同步(§45 / 设计单 05):接入路径硬规则=**优先复用现成 MCP server**,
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

/**
 * 子进程环境白名单(与 kernel 的 worker 环境白名单同口径):只放解释器跑起来需要的
 * 路径/locale/代理设置,其余一概不继承——尤其不继承 daemon 注入进 process.env 的 env_kv 键值。
 */
const CHILD_ENV_ALLOW = new Set(["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "SHELL", "TERM", "USER", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]);
function childBaseEnv(src: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) if (v !== undefined && CHILD_ENV_ALLOW.has(k)) out[k] = v;
  return out;
}

/** 极简 MCP stdio client:initialize → initialized → tools/call;一行一条 JSON-RPC。 */
function mcpCall(cfg: SrcConfig, cursor: string | null): Promise<SrcPayload> {
  return new Promise((resolve, reject) => {
    // 子进程环境最小供给:整份继承 process.env 会把 daemon 侧凭据(env_kv 注入的键值、代理口令等)
    // 原样交给外部 MCP server。只给运行必需白名单 + 本条源自己声明的 env(issue#41)。
    const proc = spawn(cfg.command, cfg.args ?? [], {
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
    proc.on("error", (e) => {
      clearTimeout(timeout);
      reject(e);
    });
    proc.on("exit", (code) => {
      clearTimeout(timeout);
      if (step < 2 && code !== 0 && code !== null) reject(new Error(`mcp ${cfg.name}: exit ${code}`));
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cospi", version: "1" } },
    });
  });
}

async function syncOne(api: PluginApi, cfg: SrcConfig): Promise<void> {
  const cursor = api.knowledge.cursor(cfg.name);
  const payload = await mcpCall(cfg, cursor);
  let dropped = 0;
  for (const d of payload.docs ?? []) {
    const acl = d.public
      ? { public: true }
      : { persons: d.persons ?? [], external: d.readers ?? [] };
    const r = api.knowledge.upsert({
      repo: cfg.name,
      path: d.id,
      title: d.title,
      body: d.body,
      source: cfg.name,
      mtime: d.updated_at ? Date.parse(d.updated_at) : undefined,
      acl,
    });
    dropped += r.dropped;
  }
  for (const id of payload.deleted ?? []) api.knowledge.remove(cfg.name, id);
  if (payload.next_cursor) api.knowledge.setCursor(cfg.name, payload.next_cursor);
  api.log(`sync ${cfg.name}: +${(payload.docs ?? []).length} -${(payload.deleted ?? []).length} dropped=${dropped}${payload.next_cursor ? " cursor→" + payload.next_cursor : ""}`);
}

export default function setup(api: PluginApi, cfg: { interval_s?: number; sources: SrcConfig[] }): void {
  if (!cfg?.sources?.length) throw new Error("knowledge-sync: sources required");
  for (const src of cfg.sources) {
    if (!src.name || !src.command) throw new Error(`knowledge-sync: source 缺 name/command`);
    const run = async (): Promise<void> => {
      try {
        await syncOne(api, src);
      } catch (e) {
        api.log(`sync ${src.name} failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      }
    };
    void run(); // 启动即追平
    api.every(cfg.interval_s ?? 900, run);
  }
}
