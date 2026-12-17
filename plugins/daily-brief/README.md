# daily-brief

每日简报:聚合今日日程(可选 ICS)、待办、邮件摘要与近期工单进展(<stateDir>/archive/ 产物),生成结构化简报经 `api.submit` 回执链推送(频道约定 `<adapter>:<target>`)。issue #15。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `cron` | `api.every` | 触发聚合(hour 模式每小时检查 / cron_s 固定节拍) |
| `submit` | `api.submit` | 回执链推送简报到 `<adapter>:<target>` |

`api.log` / `api.redact` / `api.stateDir` / `api.onStop` 不需声明。声明=使用,最小授权。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `cron_s` | | 固定节拍(秒),到点直发一张简报;给定则忽略 `hour` |
| `hour` | | 每天几点发(0-23,本地时区),缺省 8;每小时检查,命中目标小时且当日未发才推。与 `cron_s` 二选一 |
| `channel` | | 回推渠道名(`<adapter>:<target>` 里的 adapter),缺省 `web` |
| `target` | | 回推目标(群/会话 id);给定时频道拼成 `"<channel>:<target>"`,都没给用 `"cron:daily-brief"` |
| `alias` | | 派单执行别名,缺省 `worker` |
| `sources` | | 可选素材源(都可省,缺省只有 archive 工单进展) |
| `DAILY_BRIEF_ICS_URL`(env) | | iCalendar(.ics)订阅地址,**仅 http/https**(装载即校验);取"今日"日程。`cospi env set daily-brief:DAILY_BRIEF_ICS_URL <值>` 供给,凭据不进 config,不配跳过日程段 |
| `sources.notes_dir` | | 笔记目录:`*.md` 抽未勾选待办(`- [ ]` 行),`*.eml` 抽 Subject 走邮件摘要 |
| `skip_when_empty` | | `true`=四板块全空时跳过不发;缺省 `false`=产最小简报照发 |
| `fetch` | | 测试注入的网络面(部署无需配置) |
| `now` | | 测试注入时钟(毫秒 epoch),缺省 `Date.now` |

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

日历订阅地址(含访问令牌的**整串** URL,私有或公开同口径)经 env 供给,不进 config:

- `DAILY_BRIEF_ICS_URL` —— 日历订阅地址(不配跳过日程段)。供给:`cospi env set daily-brief:DAILY_BRIEF_ICS_URL <值>`。

## 行为契约

- **四板块聚合**(空板块整块不出现):
  1. **今日日程**——`DAILY_BRIEF_ICS_URL` 的 VEVENT 与"今日"(本地日界)有交集才进;`VALUE=DATE` 按全天,TZID 按本地时区近似,事件按开始时间排序;
  2. **待办**——`notes_dir` 递归 `*.md` 的未勾选 checkbox(已勾选 `- [x]` 不收),最多列 20 项;
  3. **邮件**——`notes_dir` 递归 `*.eml` 的 Subject 清单(带 Date 头则显示日期),最多列 10 项;
  4. **近期工单进展**——`<stateDir>/archive/` 产物(deepwiki/archive 插件目录)近 24h 变更清单,最多列 20 个文件(`.git/` 硬跳过)。
- **节拍**:`cron_s` 给定=固定间隔直发;否则 `hour` 模式=每小时检查、命中目标小时且当日未发才推(状态文件 `<stateDir>/daily-brief.json` 记 `last_run_date`,当日幂等,次日重发)。
- **优雅降级**:ICS 未配置/拉取失败/HTTP 错/解析失败(非 iCalendar 文本)→ 只是没有"今日日程"板块,简报照发(待办+工单汇总);`notes_dir` 缺失同理。**单个素材源坏了绝不拖垮整张简报**。
- **无数据不崩溃**:四板块全空 → 产最小简报"今日暂无日程、待办与新进展。"照发;`skip_when_empty=true` 则跳过不发。两种行为都可预期、可配置。

## 安全边界

- 整张简报(归档路径、笔记行、邮件主题都可能带凭据)过 `api.redact` 后才 `api.submit`,零明文外泄;测试断言零泄漏。
- ICS 拉取带 `AbortSignal.timeout`(30s),仅 http(s) 日历源;网络面可注入(`config.fetch`),插件自身测试零网络、时钟可注入(`config.now`)。
- 无自定义 header/凭据直拼:日历地址经 `api.env.get("DAILY_BRIEF_ICS_URL")`(`cospi env set daily-brief:DAILY_BRIEF_ICS_URL <值>`)整串供给;配置示例零明文凭据、零真实内网地址。
- 只读素材(archive/notes/ics),不改任何源文件;`onStop` 后任务立即停跑。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/daily-brief/index.ts",
  "name": "daily-brief",
  "enabled": true,
  "permissions": ["cron", "submit"],
  "config": {
    "hour": 8,
    "channel": "feishu",
    "target": "oc_xxx",
    "sources": {
      "notes_dir": "/Users/me/notes"
    }
  }
}
```

日历订阅地址不进 config:`cospi env set daily-brief:DAILY_BRIEF_ICS_URL https://cal.example.com/me.ics`(私有日历整串含令牌)。

私有日历 + 固定节拍 + 空数据跳过的变体:

```json
{
  "module": "<stateDir>/plugins/daily-brief/index.ts",
  "name": "daily-brief",
  "enabled": true,
  "permissions": ["cron", "submit"],
  "config": {
    "cron_s": 86400,
    "channel": "web",
    "target": "me",
    "skip_when_empty": true
  }
}
```

私有日历:`cospi env set daily-brief:DAILY_BRIEF_ICS_URL <含令牌的完整 URL>`(不配跳过日程段)。
