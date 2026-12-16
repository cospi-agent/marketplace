# cospi 插件市场

[English](./README.md) | **简体中文**

cospi 的官方插件市场：**一个 GitHub 仓库 = 一个市场**。根目录 [marketplace.json](./marketplace.json) 就是插件索引契约——记录每个插件的权限清单、来源、可选配套 `pi_extensions` 以及 `sha256` 完整性校验；用户一条命令即可搜索、安装、升级：

```bash
cospi plugin install <name>    # 本市场已内置为 cospi 默认商店，直接装
cospi plugin install <name> --from https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json   # 换源/自建市场时显式指定
```

任何静态托管（GitHub raw / 对象存储 / 自建站）都能当市场：把本仓库结构原样搬走即可，schema 不变。

## 结构

```
marketplace.json          插件列表（市场索引，安装器消费的契约）
plugins/                  本仓库托管的插件源（file 来源，带 sha256）
templates/plugin/         插件模板：plugin.ts + 测试骨架 + 上架指南
tools/validate.mjs        索引校验门（名字/sha256/permissions；CI 必跑）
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
| `telegram` | `channel` `http` | Telegram 渠道（webhook/长轮询）：陌生人配对认领、群聊触发词过滤、出站脱敏 |
| `discord` | `channel` `http` | Discord 渠道（零 SDK Gateway + Interactions 验签）：guild 白名单、配对认领、mention 过滤 |
| `slack` | `channel` `http` | Slack 渠道（Events API 验签）：app_mention/触发词过滤、配对认领、出站脱敏 |
| `wecom` | `channel` `http` | 企业微信渠道（回调加解密验签）：群聊/私聊隔离、token 缓存、出站脱敏 |
| `matrix` | `channel` | Matrix 渠道（零 SDK `/sync` 长轮询）：since 游标持久化、成员数判定 dm/group、配对认领、出站脱敏 |
| `signal` | `channel` | Signal 渠道（signal-cli JSON-RPC stdio）：dm/group 信封区分、触发词门控、配对认领、子进程干净退出 |
| `googlechat` | `channel` `http` | Google Chat 渠道（签名 JWT / verification_token 双闸）：space 白名单、DM 空间识别、配对认领、出站脱敏 |
| `msteams` | `channel` `http` | Microsoft Teams 渠道（Bot Framework）：入站验签、dm/group 区分、mention 剥词、OAuth 缓存、出站脱敏 |
| `whatsapp` | `channel` `http` | WhatsApp 渠道（官方 Business Cloud API）：webhook 验签、重放去重、配对认领、群聊门控、出站脱敏 |
| `imessage` | `channel` | iMessage 渠道（macOS 本地）：chat.db 只读增量轮询、guid 派生 dm/group、配对认领、osascript 出站脱敏 |
| `line` | `channel` `http` | LINE 渠道（验签 webhook）：60s 被动 reply 后转 push、重放去重、配对认领、群聊门控 |
| `mattermost` | `channel` `http` | Mattermost 渠道（Outgoing Webhook + REST）：token 验证、team 旁证、重放去重、配对认领、出站脱敏 |
| `node-sync` | `cron` `sync` `submit` `events` `knowledge` | 多机同步与公共工具分发：Git 分支防冲突（绝不静默覆盖）、团队只读 Overlay（哈希保护本地改动）、按节点分片 JSONL 事实经 `api.sync` 幂等导入 |
| `agent-mesh-hub` | `http` `effect` `exec` `trigger` `events` `submit` | 主从协同 Hub（与 `agent-mesh-node` 同文件双登记档）：验签 SSE 信封下行、按标签路由 `remote_exec`、委派持久化队列离线补拉、反向求助转人工 |
| `agent-mesh-node` | `submit` `effect` `events` `cron` | 主从协同 Node：NAT 友好主动出站 + 积压补拉，hop/person 越权 fail-closed，本地幂等建票，脱敏异步回推报告 |
| `wechat` | `channel` `http` | 微信消息渠道（公众号/服务号会话）：回调验签解密、MsgId 去重、claim_code 配对认领、被动回复/客服消息双模式、全链脱敏 |
| `twitch` | `channel` | Twitch 聊天（IRC-over-WebSocket）：匿名/OAuth 登录、频道触发词门控、私信配对认领、PING/PONG + 退避重连 |
| `sms` | `channel` `http` | 短信渠道（Twilio 兼容）：入站验签、MessageSid 重放去重、REST 出站、配对认领、全链脱敏 |
| `x` | `channel` `http` | X/Twitter 私信（API v2）：CRC 挑战 + 签名验签、事件去重、自身消息忽略、配对认领、出站脱敏 |
| `archive` | `cron` | 会话/审计流 git 归档（主仓迁入）：按天增量脱敏落 git 并推远端，游标水位幂等 |
| `feishu` | `channel` | 飞书渠道（主仓迁入，SDK-free 原生长连接）：pbbp2 帧/分片重组/ACK，线程回复回退 chat，出站脱敏 |
| `qqbot` | `channel` | QQ 机器人渠道（主仓迁入）：被动回复优先超窗转主动、1800 字切块、token 缓存 |
| `github-sync` | `events` `effect` `submit` `http` | GitHub issue/事件同步（主仓迁入）：验签、按标派单、冲突裁决、状态幂等回写 |
| `git-mr` | `effect` | 变更单 MR/PR 多平台（主仓迁入，cospi#61）：GitHub/GitLab/Gitea/纯 Git，422 归并复用 |
| `github-mr` | `effect` | `git-mr` 兼容别名（主仓迁入）：行为一致，仅缺省 GitHub 语义 |
| `knowledge-sync` | `knowledge` `cron` | 外部知识源 MCP 同步（主仓迁入）：游标增量、敏感路径跳过、脱敏 upsert |
| `opencompute-runner` | `exec` | L2 Runner（OpenCompute，cospi#64 协议）：ephemeral 执行 + 固化函数生命周期，安全硬闸 fail-closed |
| `cloudflare-runner` | `exec` | L2 Runner（Cloudflare Workers，cfworker 迁移升级 + cf/runner 服务端附属）：sync/async 任务 + 固化函数生命周期 |
| `rss-watch` | `cron` `trigger` `submit` | RSS/Atom/网页订阅监控：增量去重、关键词门控入 trigger 队列、可选知识索引、通知重试不重复触发 |
| `daily-brief` | `cron` `submit` | 每日简报：日程/待办/邮件/归档聚合，日历缺失优雅降级，脱敏后回执链推送 |
| `git-sync` | `events` `effect` `submit` `http` | 多平台 issue 派单与状态回写（GitHub/GHE、GitLab、Gitea）：按平台验签、防环、origin 归并幂等 |
| `local-runner` | `exec` | 本机零部署 L2 Runner（ephemeral+deployed）：受限 Node 子进程/容器双模，安全硬闸 fail-closed |
| `fn-distill` | `cron` `submit` | 高频流程提炼 `functions/` 草稿交人工审批：绝不自动 deploy、不覆盖已有、密钥闸 fail-closed |

## 验证状态

- 多机插件（`node-sync`、`agent-mesh`）与 `only_on` 防脑裂门：**真实两进程 E2E 已实测**（独立 stateDir + 本地 bare 远端 + 回环 TCP 真 SSE + 真实 `PluginHost`）——86 断言全绿，记录见 [`docs/multi-node.md`](docs/multi-node.md)；物理两机待补。
- `telegram` / `slack` / `wecom`：**仅 mock 验证 + 回环自证**（`tools/e2e-channels.mjs --selftest` 95 断言全绿），**真实平台验收待凭据**——runbook 见 [`docs/e2e-channels.md`](docs/e2e-channels.md)，凭据就绪后 `--live` 一键执行。其余渠道：仅 mock 验证。

## 使用（用户）

```bash
cospi plugin inspect <name> [--from <市场 URL>]   # 只看不装：权限/配套 pi-ext/版本/来源
cospi plugin install <name>                       # 安装（重装同名=升级覆盖）；缺省走当前商店，--from 即时换源
cospi plugin list                                 # 已装：启停态/权限/来源/版本/配套 pi-ext
cospi plugin disable <name> | enable <name>       # 启停（重启 daemon 生效）
cospi plugin remove  <name>                       # 卸载（清理登记、插件文件与配套 pi 扩展）
```

插件装进 `<stateDir>/plugins/`（配套 pi 扩展落 `<stateDir>/pi-extensions/<插件段>/`）并登记 `plugins.json`，随 `cospi backup` 整包迁移。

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
      "sha256": "76690c…(64 位 hex)",
      "pi_extensions": [
        { "name": "guard", "file": "pi-extensions/guard.ts", "sha256": "…" }
      ]
    }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | ✓ | 插件名：普通名或 `@scope/name`（官方前缀 `@cospi/`） |
| `version` | 建议 | 升级=重装同名，靠它对版本；内容变更时递增 |
| `description` | 建议 | 干什么 + `config` 有哪些字段 |
| `permissions` | ✓ | **授予清单**：装载时按白名单硬闸执法，未声明即抛（自带 pi 扩展须含 `"pi_extension"`） |
| `file` | 二选一 | 相对本文件（marketplace.json）的路径 |
| `entry` | 二选一 | 插件文件的 http(s) URL |
| `sha256` | 强烈建议 | 内容不匹配=**拒装**（fail-closed） |
| `pi_extensions` | 可选 | 配套 pi 执行期扩展（`[{ name, file, sha256? }]`），安装时校验并落位 |
| `author` | 建议 | 作者/维护方 |

契约实现在 cospi 仓库 [`packages/plugin/src/manager.ts`](https://github.com/cospi-agent/cospi/blob/main/packages/plugin/src/manager.ts)，改那里=改这里。

## 上架（作者）

1. 复制 [`templates/plugin`](./templates/plugin/) 写插件（含测试骨架和上架 checklist）。
2. PR 里带插件文件 + `marketplace.json` 条目；`node tools/validate.mjs` 必须全绿（CI 会跑 `--fetch` 连远端条目一起校验）。
3. 维护者审代码后合入。**插件是受信代码（进程内无沙箱）**，市场只解决分发与 `sha256` 完整性；`permissions` 是授予清单，审查重点是「声明的能力是否对得上代码」。
