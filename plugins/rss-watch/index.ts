import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * rss-watch —— RSS/Atom/网页订阅监控(issue #15)。
 *
 * cron 定时拉取配置里的订阅源(来源白名单=只拉 config.feeds 列出的地址,仅 http(s),带超时),
 * RSS 2.0/1.0 与 Atom 零依赖解析,按 GUID/link 去重;新条目经关键词过滤(未命中不入队)后
 * api.trigger 入过滤队列(kind/source/key 幂等),可选写知识索引(api.knowledge)或经
 * api.submit 回执链推送摘要。非 RSS/Atom 的网页按"内容哈希=变更键"整页盯梢(网页订阅)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/rss-watch/index.ts", "name": "rss-watch", "enabled": true,
 *     "permissions": ["cron", "trigger", "submit"],
 *     "config": { "feeds": [ { "url": "https://news.example.com/rss.xml", "keywords": ["release"], "name": "example" } ],
 *                 "interval_s": 900, "max_bytes": 524288,
 *                 "notify": { "channel": "feishu", "target": "oc_xxx" } } }
 *   (配了 config.knowledge 才把 "knowledge" 加进 permissions——声明=使用,装载时硬闸。)
 *   凭据不进 config(issue#22 终态):私有订阅地址(整串含令牌)经 cospi env set rss-watch:RSS_FEED_URL <值>
 *   供给,feeds 里该条目省略 url;私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 网络面硬约束:仅 http(s)(装载即校验)、只拉 config.feeds 白名单地址、AbortSignal.timeout 超时、
 *   抓取正文按 UTF-8 字节截断到 max_bytes(缺省 512KiB)且字节边界不撕字符。
 * - 去重游标:GUID > link > 内容哈希;状态文件 <stateDir>/rss-watch/state.json 持久化,
 *   内存已见键缓存与待通知队列都 ≤512(超出丢最旧),重启不丢游标。
 * - 低噪声:① 关键词(大小写不敏感,标题/正文任一命中)未命中不入队;② 源首拉只记账不推送——
 *   订阅瞬间的存量条目不算新闻,防洪泛;③ 同一条目 key 幂等,重放不重复触发。
 * - 入队幂等与通知重试分离:api.trigger 只在新条目处理路径发生一次(key 幂等兜底);api.submit
 *   失败的条目进 pending 队列,下轮只重发通知、绝不重复触发。
 * - 出站/落盘外发(触发文本、通知摘要、知识索引 title/body)一律先 api.redact;
 *   触发 key 是纯哈希(feed url 与条目 GUID/link 可能带凭据,不落明文)。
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
    { name: "RSS_FEED_URL", scope: "private", required: false, secret: true, desc: "私有订阅地址(整串含令牌)" },
  ],
};

interface FeedConfig {
  /** 订阅地址(仅 http/https,来源白名单=只拉这里列出的地址);私有订阅(整串含令牌)省略本字段,经 RSS_FEED_URL 供给。 */
  url?: string;
  /** 关键词过滤:标题/正文任一命中(大小写不敏感)才入队;缺省=不过滤,全部新条目入队。 */
  keywords?: string[];
  /** 展示名(通知/触发 source 用);缺省取 URL 主机名——绝不回落明文 URL(可能带凭据)。 */
  name?: string;
}

interface NotifyConfig {
  /** 回推渠道名;<adapter>:<target> 约定里的 adapter。 */
  channel?: string;
  /** 回推目标(群/会话 id);给定时拼成 "<channel ?? web>:<target>"。 */
  target?: string;
  /** 派单执行别名,缺省 worker。 */
  alias?: string;
}

interface KnowledgeConfig {
  /** 知识索引 repo 名,缺省 rss-watch。 */
  repo?: string;
}

export interface RssWatchConfig {
  feeds: FeedConfig[];
  /** 拉取节拍(秒),缺省 900。 */
  interval_s?: number;
  /** 给定时新条目 upsert 进知识索引(需登记 "knowledge" 权限)。 */
  knowledge?: KnowledgeConfig;
  /** 抓取正文体积上限(UTF-8 字节),缺省 524288;超限在字节边界截断,不撕字符。 */
  max_bytes?: number;
  /** 给定时经 api.submit 回执链推送摘要。 */
  notify?: NotifyConfig;
  /** 测试注入的网络面(部署无需配置)。 */
  fetch?: FetchLike;
}

export interface FeedEntry {
  /** 去重键:GUID > link > 内容哈希(原始值,仅本地状态用,不外发)。 */
  key: string;
  title: string;
  link: string;
  /** 去标签正文(已解实体)。 */
  content: string;
  /** pubDate/updated 原文(可空)。 */
  date?: string;
}

interface FeedState {
  primed: boolean;
  /** 已处理条目键(插入序,≤512,超出丢最旧)。 */
  seen: Set<string>;
}

interface PendingItem {
  feed: string;
  key: string;
  text: string;
}

interface WatchState {
  feeds: Record<string, FeedState>;
  /** 推送失败待重试(只重发通知,不重复触发);≤512,超出丢最旧。 */
  pending: PendingItem[];
}

const MAX_SEEN = 512;
const MAX_PENDING = 512;
const FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 524_288;
const SUMMARY_CHARS = 240;

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** UTF-8 字节精确截断:切点落在多字节字符中间时回退到字符边界,绝不撕字符。 */
export function truncateUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  if (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

/** XML 实体解码(五实体 + 数字实体)。 */
function decodeEntities(s: string): string {
  return s.replace(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos);/gi, (m, hex: string, dec: string, name: string) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (dec) return String.fromCodePoint(parseInt(dec, 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[name.toLowerCase()] ?? m;
  });
}

/** 文本化:去 CDATA 包装/注释/标签 → 解实体 → 压空白。 */
function textOf(raw: string): string {
  let s = raw.trim();
  const cdata = s.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) s = cdata[1];
  return decodeEntities(s.replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?[a-zA-Z][^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** 取 <tag>...</tag> 首个内容并文本化(支持属性与 CDATA)。 */
function pickField(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? textOf(m[1]) : "";
}

/** Atom <link>:rel="alternate" 优先,退任意 link[href],再退 <link>url</link>。 */
function pickAtomLink(block: string): string {
  let first = "";
  let alternate = "";
  for (const m of block.matchAll(/<link\b([^>]*?)(?:\/>|>([\s\S]*?)<\/link>)/gi)) {
    const attrs = m[1];
    const href =
      /\bhref\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? /\bhref\s*=\s*'([^']*)'/i.exec(attrs)?.[1] ?? textOf(m[2] ?? "");
    if (!href) continue;
    const rel = (/\brel\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? "alternate").toLowerCase();
    if (!first) first = href;
    if (rel === "alternate" && !alternate) alternate = href;
  }
  return alternate || first;
}

/** RSS 2.0/1.0(<item>)与 Atom(<entry>)零依赖解析;都不是 → 网页整页单条(内容哈希=变更键)。 */
export function parseFeed(text: string, feedName: string): FeedEntry[] {
  const items = extractBlocks(text, "item");
  const entries = extractBlocks(text, "entry");
  const useAtom = items.length === 0 && entries.length > 0;
  const out: FeedEntry[] = [];
  for (const b of useAtom ? entries : items) {
    const title = pickField(b, "title");
    const link = useAtom ? pickAtomLink(b) : pickField(b, "link");
    const guid = useAtom ? pickField(b, "id") : pickField(b, "guid");
    const content = [pickField(b, "description"), pickField(b, "summary"), pickField(b, "content"), pickField(b, "content:encoded")]
      .filter(Boolean)
      .join("\n")
      .trim();
    const date = pickField(b, useAtom ? "updated" : "pubdate") || pickField(b, useAtom ? "published" : "dc:date");
    if (!title && !link && !content) continue;
    out.push({ key: guid || link || `hash:${sha256(`${title}\n${content}`)}`, title: title || link || guid, link, content, date });
  }
  if (out.length === 0 && /<html[\s>]|<!doctype\s+html/i.test(text)) {
    out.push({
      key: `page:${sha256(text).slice(0, 32)}`,
      title: pickField(text, "title") || feedName,
      link: "",
      content: textOf(text),
    });
  }
  return out;
}

function extractBlocks(xml: string, tag: string): string[] {
  const out: string[] = [];
  for (const m of xml.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi"))) out.push(m[1]);
  return out;
}

/** 关键词过滤:标题/正文任一命中(大小写不敏感);空关键词=不过滤全放行。 */
export function matchKeywords(e: FeedEntry, keywords: string[]): boolean {
  if (keywords.length === 0) return true;
  const hay = `${e.title}\n${e.content}`.toLowerCase();
  return keywords.some((k) => k && hay.includes(k.toLowerCase()));
}

/** 条目摘要(标题+链接+正文片段)。 */
function summarize(feedName: string, e: FeedEntry): string {
  const clip = e.content.length > SUMMARY_CHARS ? `${e.content.slice(0, SUMMARY_CHARS)}…` : e.content;
  return [`[${feedName}] ${e.title}`, e.link, clip].filter(Boolean).join("\n");
}

export default function setup(api: PluginApi, config: RssWatchConfig): void {
  const feeds = config?.feeds ?? [];
  if (feeds.length === 0) throw new Error("rss-watch: feeds 必填(非空数组)");
  const envFeedUrl = api.env.get("RSS_FEED_URL"); // 私键 rss-watch:RSS_FEED_URL(私有订阅地址,条目省略 url 用它)
  const maxBytes = config?.max_bytes ?? DEFAULT_MAX_BYTES;
  const intervalS = config?.interval_s ?? 900;
  const doFetch: FetchLike = config?.fetch ?? ((u, i) => fetch(u, i));

  // 装载即校验:仅 http(s),且白名单=只拉 config.feeds 解析出的地址。
  const specs = feeds.map((f, i) => {
    const url = f.url ?? envFeedUrl;
    if (!url) throw new Error(`rss-watch: feeds[${i}] 缺 url 且 RSS_FEED_URL 未供给(cospi env set rss-watch:RSS_FEED_URL <值>)`);
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error(`rss-watch: feeds[${i}] url 无法解析`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new Error(`rss-watch: feeds[${i}] 仅允许 http(s) 订阅源(收到 ${u.protocol})`);
    }
    return { cfg: { ...f, url }, id: f.name ?? u.host, hash: sha256(url).slice(0, 12) };
  });

  const stateFile = join(api.stateDir, "rss-watch", "state.json");
  let stopped = false;
  api.onStop(() => {
    stopped = true;
  });

  const loadState = (): WatchState => {
    const state: WatchState = { feeds: {}, pending: [] };
    if (!existsSync(stateFile)) return state;
    try {
      const raw: {
        feeds?: Record<string, { primed?: boolean; seen?: string[] }>;
        pending?: PendingItem[];
      } = JSON.parse(readFileSync(stateFile, "utf8"));
      for (const [k, v] of Object.entries(raw.feeds ?? {})) {
        state.feeds[k] = { primed: !!v.primed, seen: new Set((v.seen ?? []).slice(-MAX_SEEN)) };
      }
      state.pending = (raw.pending ?? []).slice(-MAX_PENDING);
    } catch {
      /* 状态损坏=当全新游标重来(条目 key 幂等,最坏重推一轮已见条目) */
    }
    return state;
  };

  const saveState = (state: WatchState): void => {
    const feedsOut: Record<string, { primed: boolean; seen: string[] }> = {};
    for (const [k, v] of Object.entries(state.feeds)) feedsOut[k] = { primed: v.primed, seen: [...v.seen].slice(-MAX_SEEN) };
    mkdirSync(join(api.stateDir, "rss-watch"), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ feeds: feedsOut, pending: state.pending.slice(-MAX_PENDING) }));
  };

  /** 知识索引 path:link 去 query/fragment(URL 可能带凭据),拿不到就用条目键哈希。 */
  const itemPath = (e: FeedEntry): string => {
    if (e.link) {
      try {
        const u = new URL(e.link);
        return `${u.host}${u.pathname}`;
      } catch {
        /* 落哈希 */
      }
    }
    return `item/${sha256(e.key).slice(0, 16)}`;
  };

  /** 只发通知;失败返回 false(条目进 pending 下轮重试,绝不重复触发)。 */
  const pushNotify = (text: string): boolean => {
    const n = config?.notify;
    if (!n) return true;
    const channel = n.target ? `${n.channel ?? "web"}:${n.target}` : (n.channel ?? "cron:rss-watch");
    try {
      const { ticketId } = api.submit({ text, user: "cron", channel, alias: n.alias ?? "worker" });
      api.log(`rss-watch: 摘要已推送 → ${ticketId}(${channel})`);
      return true;
    } catch (e) {
      api.log(`rss-watch: 推送失败,入待重试队列(${e instanceof Error ? e.message : e})`);
      return false;
    }
  };

  const processEntry = (state: WatchState, feedId: string, feedHash: string, feed: FeedConfig, e: FeedEntry): void => {
    const text = api.redact(summarize(feedId, e)).text;
    // 入队:kind/source/key 幂等——重放/重跑永远恰好一次。
    api.trigger({ kind: "rss.item", source: feedId, key: `rss:${feedHash}:${sha256(e.key).slice(0, 16)}`, text });
    if (config?.knowledge) {
      try {
        api.knowledge.upsert({
          repo: config.knowledge.repo ?? "rss-watch",
          path: itemPath(e),
          title: api.redact(e.title).text,
          body: api.redact(e.content).text,
          source: "rss-watch",
          mtime: e.date ? Date.parse(e.date) || undefined : undefined,
          acl: { public: true },
        });
      } catch (err) {
        api.log(`rss-watch ${feedId}: 知识索引写入失败(${err instanceof Error ? err.message : err})`);
      }
    }
    if (config?.notify && !pushNotify(text)) {
      state.pending.push({ feed: feedId, key: e.key, text });
      if (state.pending.length > MAX_PENDING) state.pending.splice(0, state.pending.length - MAX_PENDING);
      saveState(state); // 失败立即落盘:崩溃也不丢重试
    }
  };

  const pullOne = async (state: WatchState, spec: (typeof specs)[number]): Promise<void> => {
    let body: string;
    try {
      const r = await doFetch(spec.cfg.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!r.ok) {
        api.log(`rss-watch ${spec.id}: HTTP ${r.status},跳过本轮`);
        return;
      }
      body = truncateUtf8(await r.text(), maxBytes);
    } catch (e) {
      api.log(`rss-watch ${spec.id}: 拉取失败,跳过本轮(${e instanceof Error ? e.message : e})`);
      return;
    }
    const entries = parseFeed(body, spec.id);
    let fs = state.feeds[spec.hash];
    if (!fs) {
      fs = { primed: false, seen: new Set() };
      state.feeds[spec.hash] = fs;
    }
    if (!fs.primed) {
      // 首拉只记账不推送:订阅瞬间的存量条目不算新闻(低噪声)。
      for (const e of entries) {
        if (fs.seen.size >= MAX_SEEN) fs.seen.delete(fs.seen.values().next().value as string);
        fs.seen.add(e.key);
      }
      fs.primed = true;
      saveState(state);
      api.log(`rss-watch ${spec.id}: 首拉入账 ${entries.length} 条(不推送存量)`);
      return;
    }
    for (const e of entries) {
      if (fs.seen.has(e.key)) continue;
      if (!matchKeywords(e, spec.cfg.keywords ?? [])) {
        // 未命中不入队,但要记账:同一垃圾条目不重复评估。
        if (fs.seen.size >= MAX_SEEN) fs.seen.delete(fs.seen.values().next().value as string);
        fs.seen.add(e.key);
        continue;
      }
      try {
        processEntry(state, spec.id, spec.hash, spec.cfg, e);
      } catch (err) {
        api.log(`rss-watch ${spec.id}: 条目处理失败(${err instanceof Error ? err.message : err})`);
      }
      if (fs.seen.size >= MAX_SEEN) fs.seen.delete(fs.seen.values().next().value as string);
      fs.seen.add(e.key);
      saveState(state); // 逐条落盘:触发/通知一旦落地绝不因崩溃重复
    }
  };

  api.every(intervalS, async () => {
    if (stopped) return;
    const state = loadState();

    // ① 先重试待通知队列:只重发通知,绝不重复触发(入队幂等与通知重试分离)。
    if (state.pending.length > 0) {
      const retry = state.pending;
      state.pending = [];
      for (const p of retry) {
        if (pushNotify(p.text)) continue;
        state.pending.push(p);
        if (state.pending.length > MAX_PENDING) state.pending.splice(0, state.pending.length - MAX_PENDING);
      }
      saveState(state);
    }

    // ② 逐源拉取(来源白名单=只拉 config.feeds;单源失败不影响其他源)。
    for (const spec of specs) {
      if (stopped) return;
      await pullOne(state, spec);
    }
  });
}
