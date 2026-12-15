# cospi 插件市场

cospi 的官方插件市场：**一个 GitHub 仓库 = 一个市场**。根目录 [marketplace.json](./marketplace.json) 就是插件列表——每个插件的名字、描述、来源和完整性校验；用户一条命令接入，在自己的客户端里搜索、安装、升级：

```bash
cospi plugin install <name>    # 本市场已内置为 cospi 默认商店,直接装
cospi plugin install <name> --from https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json   # 换源/自建市场时显式指定
```

任何静态托管（GitHub raw / 对象存储 / 自建站）都能当市场：把本仓库结构原样搬走即可，schema 不变。与 Claude Code 的 plugin marketplace 同构：`.claude-plugin/marketplace.json` ↔ 本仓库根 `marketplace.json`，`plugin marketplace add owner/repo` ↔ `cospi plugin install … --from <marketplace.json URL>`。

## 结构

```
marketplace.json          插件列表(市场索引,安装器消费的契约)
plugins/                  本仓库托管的插件源(file 来源,带 sha256)
templates/plugin/         插件模板:plugin.ts + 测试骨架 + 上架指南
tools/validate.mjs        索引校验门(名字/sha256/permissions;CI 必跑)
```

## 收录插件

| 插件 | 权限 | 说明 |
| --- | --- | --- |
| `deepwiki` | `submit` `cron` | 定期 clone/pull 托管仓库，派 worker 生成/更新中文 wiki 到 `<stateDir>/wiki/<repo>/`（自 cospi 仓库迁出的可选插件） |
| `greeter` | `cron` | 定时问候示例，模板产物，学插件结构照它 |
| `self-review` | `cron` `submit` | 定期自我复盘：扫归档活动，有事才派结构化复盘工单（无活动静默、同窗口幂等） |
| `skill-distill` | `events` `cron` `submit` | 高频任务自动提炼 Skill 候选：脱敏轻量观察 + 阈值触发只读提炼票，绝不覆写用户 skill |
| `local-notes-sync` | `cron` `knowledge` | 本地 Markdown/Obsidian 笔记增量同步进知识索引（sha256 游标、敏感文件硬跳过、脱敏入库） |
| `approval-im` | `effect` `http` `events` `trigger` | 审批效果消费与交互回执：审批卡片幂等外发，回调验签防重放，决议经 trigger 回写引擎 |
| `ops-alert` | `events` `effect` | 运维/漂移/预算告警聚合：冷却去重 + 防风暴 + 退避重试推管理员，载荷脱敏 |
| `custom-channel-bridge` | `channel` `http` | 企业自有渠道标准化桥接：入站验签 + 字段映射进标准渠道，出站超时投递 + 群聊隔离 |

## 使用（用户）

```bash
cospi plugin inspect <name> [--from <市场 URL>]   # 只看不装:权限/版本/来源
cospi plugin install  <name>                     # 安装(重装同名=升级覆盖);缺省走当前商店,--from 即时换源
cospi plugin list                               # 已装:启停态/权限/来源/版本
cospi plugin disable <name> | enable <name>     # 启停(重启 daemon 生效)
cospi plugin remove  <name>                     # 卸载(登记+文件)
```

插件装进 `<stateDir>/plugins/` 并登记 `plugins.json`（带来源溯源），随 `cospi backup` 整包迁移。

## marketplace.json 契约

```json
{
  "name": "cospi plugins",
  "updated": "2026-12-15",
  "plugins": [
    {
      "name": "greeter",
      "version": "1.0.0",
      "description": "定时问候示例。配置:{name?, hour?}",
      "author": "cospi",
      "permissions": ["cron"],
      "file": "plugins/greeter.ts",
      "sha256": "76690c…(64 位 hex)"
    }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | ✓ | 插件名：普通名或 `@scope/name`（官方前缀 `@cospi/`） |
| `version` | 建议 | 升级=重装同名，靠它对版本；内容变更时递增 |
| `description` | 建议 | 干什么 + `config` 有哪些字段 |
| `permissions` | ✓ | **授予清单**：装载时按白名单硬闸执法，未声明即抛 |
| `file` | 二选一 | 相对本文件（marketplace.json）的路径 |
| `entry` | 二选一 | 插件文件的 http(s) URL |
| `sha256` | 强烈建议 | 内容不匹配=**拒装**（fail-closed） |
| `author` | 建议 | 作者/维护方 |

契约实现在 cospi 仓库 [`packages/plugin/src/manager.ts`](https://github.com/cospi-agent/cospi/blob/main/packages/plugin/src/manager.ts)，改那里=改这里。

## 来源类型

插件=单文件 TS。四类来源的表达：

| 来源 | 写法 |
| --- | --- |
| 仓库相对路径（本市场 `plugins/`） | `file: "plugins/x.ts"` + `sha256` |
| 独立 GitHub 仓库 | `entry: "https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>/x.ts"`，pin 具体 ref 并配 `sha256` |
| 普通 git 仓库 | 同上取该 host 的 raw 文件 URL（GitHub/GitLab/Gitea 都有 raw 端点），或把文件 vendor 进本市场用 `file` |
| npm 包 | `entry: "https://unpkg.com/<pkg>@<版本>/x.ts"`（取入口单文件；多文件包请 vendor） |

## 上架（作者）

1. 复制 [`templates/plugin`](./templates/plugin/) 写插件（含测试骨架和上架 checklist）。
2. PR 里带插件文件 + `marketplace.json` 条目；`node tools/validate.mjs` 必须全绿（CI 会跑 `--fetch` 连远端条目一起校验）。
3. 维护者审代码后合入。**插件是受信代码（进程内无沙箱）**，市场只解决分发；`permissions` 是授予清单，审查重点是"声明的能力是否对得上代码"。

## 维护与信任模型

- **完整性**：`sha256` 不匹配=拒装；`file` 条目必须带（`node tools/validate.mjs --sha <文件>` 生成），`entry` 条目 pin URL + `sha256`，没得 pin 就至少用带版本的 URL。
- **升级**：改插件文件 → 递增 `version` → 更新 `sha256` → 用户重装同名即覆盖。
- **权限**：装载时硬闸再执法一次（市场授予清单 ⊄ 实际使用即抛错），用户卸载/禁用随时可为。
- **市场本身**：GitHub 仓库天然是市场——PR 做上架审核，git 历史做审计，CI `validate.mjs --fetch` 看住索引和内容不漂移。
