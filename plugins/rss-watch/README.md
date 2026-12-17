# rss-watch

RSS/Atom/网页订阅监控:定时拉取配置的订阅源,新条目经关键词过滤后 `api.trigger` 入过滤队列(幂等),可选写知识索引或经 `api.submit` 回执链推送摘要。issue #15。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `cron` | `api.every` | 定时拉取订阅源(缺省 900 秒一轮) |
| `trigger` | `api.trigger` | 新条目入过滤队列(kind/source/key 幂等) |
| `submit` | `api.submit` | `notify` 配置时经回执链推送摘要 |
| `knowledge` | `api.knowledge.upsert` | **仅 `config.knowledge` 配置时才登记并使用**——没配就别声明(声明=使用,装载时硬闸) |

`api.log` / `api.redact` / `api.stateDir` / `api.onStop` 不需声明。声明=使用,最小授权。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `feeds` | ✓ | 订阅源数组(非空);来源白名单=只拉这里列出的地址 |
| `feeds[].url` | | 订阅地址,**仅 http/https**(装载即校验);RSS 2.0 / RSS 1.0 / Atom / 普通网页都收。私有订阅(整串含令牌)省略本字段,URL 经 `cospi env set rss-watch:RSS_FEED_URL <值>` 供给 |
| `feeds[].keywords` | | 关键词过滤:标题/正文任一命中(大小写不敏感)才入队;缺省=不过滤,全部新条目入队 |
| `feeds[].name` | | 展示名(通知与触发 `source` 用);缺省取 URL 主机名——**绝不回落明文 URL**(可能带凭据) |
| `interval_s` | | 拉取节拍(秒),缺省 900 |
| `max_bytes` | | 抓取正文体积上限(UTF-8 字节),缺省 524288;超限在字节边界截断,不撕字符 |
| `notify` | | 给定时经 `api.submit` 回执链推送条目摘要 |
| `notify.channel` | | 回推渠道名(`<adapter>:<target>` 里的 adapter),缺省 `web` |
| `notify.target` | | 回推目标(群/会话 id);给定时频道拼成 `"<channel>:<target>"`,都没给用 `"cron:rss-watch"` |
| `notify.alias` | | 派单执行别名,缺省 `worker` |
| `knowledge` | | 给定时新条目 upsert 进统一知识索引(此时 permissions 必须加 `knowledge`) |
| `knowledge.repo` | | 索引 repo 名,缺省 `rss-watch` |
| `fetch` | | 测试注入的网络面(部署无需配置) |

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

无硬性要求。带凭据的私有订阅地址**整串**经 env 供给,feeds 里该条目省略 `url`,不留明文:

- `RSS_FEED_URL` —— 私有订阅地址(含访问令牌的完整 URL)。供给:`cospi env set rss-watch:RSS_FEED_URL <值>`;不配则所有条目都须显式给 `url`。

引擎的 `api.redact` 已知凭据名单含 env 供给的值——即使条目正文/链接里带了令牌,出站文本也会被替换。

## 行为契约

- **网络面硬约束**:仅 http(s)(装载即拒 `ftp:` 等)、只拉 `config.feeds` 白名单地址、每次拉取带 `AbortSignal.timeout`(30s)、抓取正文按 UTF-8 字节截断到 `max_bytes` 且字节边界不撕多字节字符。
- **解析与去重**(零依赖):RSS 2.0/1.0 `<item>` 与 Atom `<entry>`;去重键 **GUID > link > 内容哈希**;普通网页(非 RSS/Atom)按"内容哈希=变更键"整页盯梢,内容变了才算新条目。
- **低噪声策略**:① 关键词未命中**不入队**(但记账,同一垃圾条目不重复评估);② 源**首拉只记账不推送**——订阅瞬间的存量条目不算新闻,防洪泛;③ 同一条目重放零重复。
- **游标与缓存上限**:状态文件 `<stateDir>/rss-watch/state.json` 持久化已见键(重启不丢);每源已见键 ≤512、待通知队列 ≤512(超出丢最旧)。
- **入队幂等与通知重试分离**:`api.trigger` 只在新条目处理路径发生一次(key 幂等兜底);`api.submit` 失败的条目进 pending 队列,下轮**只重发通知、绝不重复触发**;成功即清账。
- **知识索引**(可选):`config.knowledge` 给定时 upsert(repo/path/title/body/source/mtime/public),path 取条目链接**去 query/fragment**;未配置则零 upsert。
- **无数据/单源故障**:空 feed、HTTP 错、拉取抛错都只是跳过该源本轮,绝不影响其他源、绝不崩。

## 安全边界

- 出站文本(触发文本、通知摘要、知识索引 title/body)与落盘外发一律先 `api.redact` 过引擎凭据名单;测试断言零明文泄漏。
- 触发 `key` 是纯哈希(`rss:<feed哈希>:<条目键哈希>`)——订阅地址/GUID/link 可能带凭据,不落明文、不进 key。
- 日志只带展示名与计数,不回显条目正文/URL。
- 网络面可注入(`config.fetch`),插件自身测试零网络;线上走 `globalThis.fetch`,只触达配置白名单里的 http(s) 地址。
- 私有订阅凭据走 `api.env.get("RSS_FEED_URL")`(`cospi env set rss-watch:RSS_FEED_URL <值>`),config 不写凭据字段,配置示例零明文凭据、零真实内网地址。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/rss-watch/index.ts",
  "name": "rss-watch",
  "enabled": true,
  "permissions": ["cron", "trigger", "submit"],
  "config": {
    "feeds": [
      { "url": "https://news.example.com/rss.xml", "name": "example-news" },
      { "name": "private-feed", "keywords": ["release", "安全公告"] },
      { "url": "https://status.example.com/", "name": "status-page" }
    ],
    "interval_s": 900,
    "max_bytes": 524288,
    "notify": { "channel": "feishu", "target": "oc_xxx", "alias": "worker" }
  }
}
```

私有订阅(省略 `url` 的条目)不进 config:`cospi env set rss-watch:RSS_FEED_URL <含令牌的完整 URL>`。

写知识索引的变体(permissions 加 `knowledge`,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/rss-watch/index.ts",
  "name": "rss-watch",
  "enabled": true,
  "permissions": ["cron", "trigger", "submit", "knowledge"],
  "config": {
    "feeds": [{ "url": "https://tech.example.com/atom.xml", "keywords": ["release"] }],
    "interval_s": 1800,
    "knowledge": { "repo": "rss-watch" },
    "notify": { "channel": "web", "target": "me" }
  }
}
```
