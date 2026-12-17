import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { PluginApi } from "@cospi/plugin";

interface LocalNotesConfig {
  /** 笔记根目录列表(必填,缺失或空=装载即抛)。 */
  roots: string[];
  /** 纳入扫描的极简 glob(相对各根),缺省 ["**\/*.md"](\*\/ 写开防注释提前闭合)。 */
  include?: string[];
  /** 排除的极简 glob(相对各根),命中即跳过。 */
  exclude?: string[];
  /** 增量节拍(秒),缺省 900。 */
  interval_s?: number;
  /** 笔记属主:给定则 upsert acl.persons=[owner_person],否则 public。 */
  owner_person?: string;
}

interface FileState {
  mtime: number;
  sha256: string;
}

/**
 * local-notes-sync —— 本地 Markdown 笔记增量同步进知识索引(issue #1 个人向核心插件套件)。
 *
 * 扫描 config.roots 下的笔记文件,增量 upsert 进统一知识索引(repo=source="local-notes"),
 * 删除的文件从索引 remove。启动即追平一次,之后 api.every(interval_s) 增量(照 knowledge-sync 口径)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/local-notes-sync.ts", "name": "local-notes-sync", "enabled": true,
 *     "permissions": ["cron", "knowledge"],
 *     "config": { "roots": ["/Users/me/notes"], "include": ["**\/*.md"], "exclude": ["private/**"],
 *                 "interval_s": 900, "owner_person": "me" } }
 *
 * 关键设计与不变量:
 * - 增量游标:<stateDir> 经 api.knowledge.cursor("local-notes") 存 JSON {相对路径: {mtime, sha256}};
 *   判定只看 sha256(mtime 变而内容不变=零 upsert)。本轮全部落定才 setCursor——中途失败不推进游标,
 *   重跑幂等安全(upsert 本身按 repo+path 幂等)。
 * - 相对路径=相对各根的父目录(posix 斜杠,含根目录名,跨根不撞);roots 的根目录名必须互不相同(fail-fast)。
 * - 硬跳过目录:.git/ .obsidian/ node_modules/(编辑器/工具自留地,不是笔记);
 *   敏感文件名硬跳过:.env* *.secret *.pem *.key *.p12 *.pfx id_rsa* id_ed25519* credentials*(进索引=泄密面)。
 * - 极简 glob 只支持 ** 与 *(零依赖):** 匹配跨目录段, * 匹配单段内任意字符;全串匹配。
 * - 出站文本(标题与正文)一律先 api.redact(...).text;owner_person 给定 → acl.persons=[owner_person],
 *   否则 acl.public=true(个人笔记默认仅自己可见的前提下由调用方声明)。
 */

const SKIP_DIRS: Record<string, true> = { ".git": true, ".obsidian": true, "node_modules": true };
const SENSITIVE_NAMES = [".env*", "*.secret", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_ed25519*", "credentials*"];

/** 极简 glob → RegExp:** 匹配零到多个目录段, * 匹配单段内任意字符;锚定全串。 */
function globToRegExp(pattern: string): RegExp {
  let re = "";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      re += pattern[i + 2] === "/" ? "(?:[^/]+/)*" : ".*";
      i += pattern[i + 2] === "/" ? 3 : 2;
    } else if (c === "*") {
      re += "[^/]*";
      i += 1;
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp(`^${re}$`);
}

/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default function setup(api: PluginApi, config: LocalNotesConfig): void {
  const roots = config?.roots ?? [];
  if (roots.length === 0) throw new Error("local-notes-sync: roots 必填(非空数组)");
  const resolved = roots.map((r) => resolve(r));
  const names = resolved.map((r) => basename(r));
  if (new Set(names).size !== names.length) throw new Error("local-notes-sync: roots 的根目录名必须互不相同(相对路径唯一)");
  const include = (config?.include ?? ["**/*.md"]).map(globToRegExp);
  const exclude = (config?.exclude ?? []).map(globToRegExp);
  const sensitive = SENSITIVE_NAMES.map(globToRegExp);
  const intervalS = config?.interval_s ?? 900;
  let stopped = false;

  api.onStop(() => {
    stopped = true;
  });

  /** 扫描一个根:返回 {key: 相对路径, file: 绝对路径, rel: 根内相对路径} 清单(过滤全在走树时做)。 */
  const scan = (): { key: string; file: string }[] => {
    const out: { key: string; file: string }[] = [];
    for (const base of resolved) {
      const keyPrefix = basename(base);
      const walk = (dir: string, rel: string): void => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const sub = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (SKIP_DIRS[e.name]) continue;
            walk(join(dir, e.name), sub);
          } else if (e.isFile()) {
            if (sensitive.some((re) => re.test(e.name))) continue;
            if (!include.some((re) => re.test(sub))) continue;
            if (exclude.some((re) => re.test(sub))) continue;
            out.push({ key: `${keyPrefix}/${sub}`, file: join(dir, e.name) });
          }
        }
      };
      walk(base, "");
    }
    return out;
  };

  const run = async (): Promise<void> => {
    if (stopped) return;
    try {
      let prev: Record<string, FileState> = {};
      const cursor = api.knowledge.cursor("local-notes");
      if (cursor) {
        try {
          prev = JSON.parse(cursor) as Record<string, FileState>;
        } catch {
          prev = {};
        }
      }

      const next: Record<string, FileState> = {};
      let upserted = 0;
      for (const f of scan()) {
        const buf = readFileSync(f.file);
        const sha256 = createHash("sha256").update(buf).digest("hex");
        const st = statSync(f.file);
        const state: FileState = { mtime: Math.round(st.mtimeMs), sha256 };
        next[f.key] = state;
        if (prev[f.key]?.sha256 === sha256) continue; // 内容未变(mtime 变也一样)= 零 upsert
        const text = buf.toString("utf8");
        const heading = text.match(/^#\s+(.+)$/m);
        const title = api.redact(heading ? heading[1].trim() : basename(f.key)).text;
        api.knowledge.upsert({
          repo: "local-notes",
          path: f.key,
          title,
          body: api.redact(text).text,
          source: "local-notes",
          mtime: state.mtime,
          acl: config?.owner_person ? { persons: [config.owner_person] } : { public: true },
        });
        upserted++;
      }

      let removed = 0;
      for (const key of Object.keys(prev)) {
        if (key in next) continue;
        api.knowledge.remove("local-notes", key);
        removed++;
      }

      // 全部落定才推进游标:中途任何失败(上面抛出)都不会 setCursor,重跑幂等安全。
      api.knowledge.setCursor("local-notes", JSON.stringify(next));
      api.log(`local-notes-sync: +${upserted} -${removed}`);
    } catch (e) {
      api.log(`local-notes-sync failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    }
  };

  void run(); // 启动即追平
  api.every(intervalS, run);
}
