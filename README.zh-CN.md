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
marketplace.json          插件列表（市场索引，安装器消费的契约；每条目带 category + verified）
plugins/                  插件源，两类形态并存（校验门对两者都硬校验）：
                          · 平铺式：  plugins/<name>.ts + test/<name>.mjs
                          · 目录式：  plugins/<name>/{index.ts, README.md, test.mjs}
                          · 内部共享模块（不入索引、不分发）：plugins/copilot.ts（会话显示抽象层）
templates/plugin/         插件模板：plugin.ts + 测试骨架 + 上架指南
tools/validate.mjs        索引校验门（名字/sha256/permissions/category/verified 枚举 + README 表格对账；CI 必跑）
tools/output-consume-test.mjs  渠道输出契约 v2 消费面测试（channel def 声明面 + `stream`/`send` 降级；检出同级 cospi 时用真 `ChannelManager`，CI 必跑）
tools/e2e-channels.mjs        渠道真机验收器（--selftest 回环自证 / --live 真机清单+报告；手动跑，CI 不跑）
tools/e2e-multinode.mjs       多机双进程 E2E 台架（真子进程 + 本地 bare git + 回环 TCP；需主仓检出，COSPI_ROOT 缺省 ../cospi；手动跑，CI 不跑）
```

## 收录插件

| 插件 | 分类 | 权限 | 验证 | 说明 |
| --- | --- | --- | --- | --- |
| `console` | `productivity` | `submit` `events` | `mock` | 控制台输出面(普通市场插件,非 channel):worker 任务报告打到 daemon stdout;单形态 `send` 经 `OutputDocToText` 把 OutputDoc 渲染为纯文本 |
| `deepwiki` | `knowledge` | `submit` `cron` | `loopback` | 定期 clone/pull 托管仓库，派 worker 生成/更新中文 wiki 到 `<stateDir>/wiki/<repo>/`（自 cospi 仓库迁出的可选插件） |
| `greeter` | `productivity` | `cron` | `mock` | 定时问候示例，模板产物，学插件结构照它 |
| `self-review` | `productivity` | `cron` `submit` | `mock` | 定期自我复盘：扫归档活动，有事才派结构化复盘工单（无活动静默、同窗口幂等） |
| `skill-distill` | `productivity` | `events` `cron` `submit` | `mock` | 高频任务自动提炼 Skill 候选：脱敏轻量观察 + 阈值触发只读提炼票，绝不覆写用户 skill |
| `local-notes-sync` | `knowledge` | `cron` `knowledge` | `mock` | 本地 Markdown/Obsidian 笔记增量同步进知识索引（sha256 游标、敏感文件硬跳过、脱敏入库） |
| `approval-im` | `automation` | `effect` `http` `events` `trigger` | `mock` | 审批效果消费与交互回执：审批卡片幂等外发，回调验签防重放，决议经 trigger 回写引擎 |
| `ops-alert` | `automation` | `events` `effect` | `mock` | 运维/漂移/预算告警聚合：冷却去重 + 防风暴 + 退避重试推管理员，载荷脱敏 |
| `custom-channel-bridge` | `channels` | `channel` `http` | `mock` | 企业自有渠道标准化桥接：入站验签 + 字段映射进标准渠道，出站超时投递 + 群聊隔离 |
| `telegram` | `channels` | `channel` `http` | `loopback` | Telegram 渠道（webhook/长轮询）：陌生人配对认领、群聊触发词过滤、出站脱敏 |
| `discord` | `channels` | `channel` `http` | `mock` | Discord 渠道（零 SDK Gateway + Interactions 验签）：guild 白名单、配对认领、mention 过滤 |
| `slack` | `channels` | `channel` `http` | `loopback` | Slack 渠道（Events API 验签）：app_mention/触发词过滤、配对认领、出站脱敏 |
| `webapp` | `channels` | `channel` `http` | `mock` | WebApp 控制页渠道适配器(普通市场插件):入站 `api.channel` ingest 进 Router 对话,出站 `send`/`stream` 走该会话 SSE 的 `doc.replace` 整份替换帧;自有两条路由在 `/v1/plugin/webapp/` 下 |
| `wecom` | `channels` | `channel` `http` | `loopback` | 企业微信渠道（回调加解密验签）：群聊/私聊隔离、token 缓存、出站脱敏 |
| `matrix` | `channels` | `channel` | `mock` | Matrix 渠道（零 SDK `/sync` 长轮询）：since 游标持久化、成员数判定 dm/group、配对认领、出站脱敏 |
| `signal` | `channels` | `channel` | `mock` | Signal 渠道（signal-cli JSON-RPC stdio）：dm/group 信封区分、触发词门控、配对认领、子进程干净退出 |
| `googlechat` | `channels` | `channel` `http` | `mock` | Google Chat 渠道（签名 JWT / verification_token 双闸）：space 白名单、DM 空间识别、配对认领、出站脱敏 |
| `msteams` | `channels` | `channel` `http` | `mock` | Microsoft Teams 渠道（Bot Framework）：入站验签、dm/group 区分、mention 剥词、OAuth 缓存、出站脱敏 |
| `whatsapp` | `channels` | `channel` `http` | `mock` | WhatsApp 渠道（官方 Business Cloud API）：webhook 验签、重放去重、配对认领、群聊门控、出站脱敏 |
| `imessage` | `channels` | `channel` | `mock` | iMessage 渠道（macOS 本地）：chat.db 只读增量轮询、guid 派生 dm/group、配对认领、osascript 出站脱敏 |
| `line` | `channels` | `channel` `http` | `mock` | LINE 渠道（验签 webhook）：60s 被动 reply 后转 push、重放去重、配对认领、群聊门控 |
| `mattermost` | `channels` | `channel` `http` | `mock` | Mattermost 渠道（Outgoing Webhook + REST）：token 验证、team 旁证、重放去重、配对认领、出站脱敏 |
| `node-sync` | `automation` | `cron` `sync` `submit` `events` `knowledge` | `loopback` | 多机同步与公共工具分发：Git 分支防冲突（绝不静默覆盖）、团队只读 Overlay（哈希保护本地改动）、按节点分片 JSONL 事实经 `api.sync` 幂等导入 |
| `agent-mesh-hub` | `automation` | `http` `effect` `exec` `trigger` `events` `submit` | `loopback` | 主从协同 Hub（与 `agent-mesh-node` 同文件双登记档）：验签 SSE 信封下行、按标签路由 `remote_exec`、委派持久化队列离线补拉、反向求助转人工 |
| `agent-mesh-node` | `automation` | `submit` `effect` `events` `cron` | `loopback` | 主从协同 Node：NAT 友好主动出站 + 积压补拉，hop/person 越权 fail-closed，本地幂等建票，脱敏异步回推报告 |
| `wechat` | `channels` | `channel` `http` | `mock` | 微信消息渠道（公众号/服务号会话）：回调验签解密、MsgId 去重、claim_code 配对认领、被动回复/客服消息双模式、全链脱敏 |
| `twitch` | `channels` | `channel` | `mock` | Twitch 聊天（IRC-over-WebSocket）：匿名/OAuth 登录、频道触发词门控、私信配对认领、PING/PONG + 退避重连 |
| `sms` | `channels` | `channel` `http` | `mock` | 短信渠道（Twilio 兼容）：入站验签、MessageSid 重放去重、REST 出站、配对认领、全链脱敏 |
| `x` | `channels` | `channel` `http` | `mock` | X/Twitter 私信（API v2）：CRC 挑战 + 签名验签、事件去重、自身消息忽略、配对认领、出站脱敏 |
| `archive` | `devtools` | `cron` | `loopback` | 会话/审计流 git 归档（主仓迁入）：按天增量脱敏落 git 并推远端，游标水位幂等 |
| `feishu` | `channels` | `channel` | `live` | 飞书渠道（主仓迁入，SDK-free 原生长连接）：pbbp2 帧/分片重组/ACK，线程回复回退 chat，出站脱敏 |
| `qqbot` | `channels` | `channel` | `mock` | QQ 机器人渠道（主仓迁入）：被动回复优先超窗转主动、1800 字切块、token 缓存 |
| `github-sync` | `automation` | `events` `effect` `submit` `http` | `mock` | GitHub issue/事件同步（主仓迁入）：验签、按标派单、冲突裁决、状态幂等回写 |
| `git-mr` | `devtools` | `effect` | `loopback` | 变更单 MR/PR 多平台（主仓迁入，cospi#61）：GitHub/GitLab/Gitea/纯 Git，422 归并复用 |
| `github-mr` | `devtools` | `effect` | `loopback` | `git-mr` 兼容别名（主仓迁入）：行为一致，仅缺省 GitHub 语义 |
| `knowledge-sync` | `knowledge` | `knowledge` `cron` | `mock` | 外部知识源 MCP 同步（主仓迁入）：游标增量、敏感路径跳过、脱敏 upsert |
| `opencompute-runner` | `runners` | `exec` | `mock` | L2 Runner（OpenCompute，cospi#64 协议）：ephemeral 执行 + 固化函数生命周期，安全硬闸 fail-closed |
| `cloudflare-runner` | `runners` | `exec` | `mock` | L2 Runner（Cloudflare Workers，cfworker 迁移升级 + cf/runner 服务端附属）：sync/async 任务 + 固化函数生命周期 |
| `rss-watch` | `automation` | `cron` `trigger` `submit` | `mock` | RSS/Atom/网页订阅监控：增量去重、关键词门控入 trigger 队列、可选知识索引、通知重试不重复触发 |
| `daily-brief` | `productivity` | `cron` `submit` | `mock` | 每日简报：日程/待办/邮件/归档聚合，日历缺失优雅降级，脱敏后回执链推送 |
| `insight-brief` | `automation` | `events` `cron` `submit` | `mock` | 周期挖掘简报（cospi#96 §4）：四类确定性规则（预算突刺/超水位、重复失败、effect 积压、时序）→ 按收件人可见性裁剪建分析票（purpose=analysis），整票脱敏单一收口，退避满次丢弃绝不 throw |
| `git-sync` | `automation` | `events` `effect` `submit` `http` | `mock` | 多平台 issue 派单与状态回写（GitHub/GHE、GitLab、Gitea）：按平台验签、防环、origin 归并幂等 |
| `local-runner` | `runners` | `exec` | `loopback` | 本机零部署 L2 Runner（ephemeral+deployed）：受限 Node 子进程/容器双模，安全硬闸 fail-closed |
| `fn-distill` | `automation` | `cron` `submit` | `loopback` | 高频流程提炼 `functions/` 草稿交人工审批：绝不自动 deploy、不覆盖已有、密钥闸 fail-closed |
| `sls-shipper` | `automation` | `events` `cron` | `mock` | cospi 域事件批量投递阿里云 SLS（签名 PutLogs/webtracking 免签双形态）：双阈值攒批、出站脱敏、指数退避上限丢弃；适配层可换 ES/Loki 的模板 |
| `macos-tray` | `devtools` | `events` | `mock` | macOS 菜单栏托盘（daemon 侧适配器）：经 stdio 拉起并看护 SwiftPM 菜单栏 helper，菜单栏常驻并行工单数（只吃域事件计数、不查库）与当前监听面（读 `gw.json` 的 host，只读非开关），一键开 Panel/重启服务/复制 token；零入站零出站、无 env 依赖 |

## 验证状态

每条目在 [`marketplace.json`](./marketplace.json) 带 `verified` 等级；枚举合法性与 README↔索引一致性由 [`tools/validate.mjs`](./tools/validate.mjs) 硬闸执法：

| 等级 | 含义 |
| --- | --- |
| `live` | 真实平台 + 真实凭证实测通过 |
| `loopback` | 仓库内真跑证据：真实子进程 / 回环 socket / 真 git 仓（零外网） |
| `mock` | 仅 mock 级测试（注入 fetch/API 假件），暂无真跑证据 |

- `live`（1）：`feishu`——真实平台端到端（2026-12-26，测试应用+真实飞书租户）：两条真实入站经真 WS 长连接捕获并自动回执回原会话（HTTP 2xx，落点经飞书客户端人工确认）；8000 字符截断探针送达；20 帧捕获字节级重放零重复派单；onStop 零悬挂句柄。其回环自证（26 断言）另抓到一个默认 WS 缺陷：Node≥21 `WebSocket` 缺省 `binaryType:"blob"` 会静默丢弃全部事件帧——1.0.8 已钉死 `arraybuffer`。
- `loopback`（12）：`node-sync`、`agent-mesh-hub`、`agent-mesh-node`——真实两进程 E2E（独立 stateDir + 本地 bare 远端 + 回环 TCP 真 SSE + 真实 `PluginHost`），86 断言，记录见 [`docs/multi-node.md`](docs/multi-node.md)，物理两机待补；`telegram` / `slack` / `wecom`——真实回环自证（`tools/e2e-channels.mjs --selftest` 121 断言全绿），**真实平台验收待凭据**——runbook 见 [`docs/e2e-channels.md`](docs/e2e-channels.md)，凭据就绪后 `--live` 一键执行；`deepwiki`、`git-mr`、`github-mr`、`archive`——测试驱动真本地 git 仓（含 bare 远端真推送）；`local-runner`——真实 Node 子进程（SIGTERM→SIGKILL 杀进程在活 pid 上证实）；`fn-distill`——草稿过主仓真实 `loadFunction` 安全硬闸。
- `mock`（33）：其余条目，仅 mock 级测试（`test/<name>.mjs` 或 `plugins/<name>/test.mjs`）。`macos-tray`：46 条断言注入的是假子进程；随包分发的 Swift 菜单栏 helper（`tray-mac/`）源码分发，`swift build -c release` 可编译且扛得住畸形帧，但**未在真 daemon 上端到端跑过**。`webapp` / `console`：其测试经 `COSPI_REPO` 钩子进程内加载主仓运行时真源（需同级 `../cospi` 检出，检不到=显式失败）——不涉及回环 socket/子进程/git，故按 mock 定档而非 loopback。`live` 已有 1 项（见上）。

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
      "category": "productivity",
      "verified": "mock",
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
| `category` | ✓（本市场） | 闭枚举 `channels` / `automation` / `devtools` / `knowledge` / `runners` / `productivity`；安装器忽略（可选扩展） |
| `verified` | ✓（本市场） | 闭枚举 `live` / `loopback` / `mock`——见「验证状态」；安装器忽略（可选扩展） |

契约实现在 cospi 仓库 [`packages/plugin/src/manager.ts`](https://github.com/cospi-agent/cospi/blob/main/packages/plugin/src/manager.ts)，改那里=改这里。

## 如何贡献

欢迎贡献新插件与修正：目录约定、权限最小化、安全红线与上架步骤见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
从 [`templates/plugin`](./templates/plugin/) 骨架起步，维护者按 [`docs/review-checklist.md`](./docs/review-checklist.md)
逐项审核。除小修正外，请先开 [新插件提案](https://github.com/cospi-agent/marketplace/issues/new?template=new-plugin.yml)
对齐场景与权限边界再动手。

## 上架（作者）

1. 复制 [`templates/plugin`](./templates/plugin/) 写插件（含测试骨架和上架 checklist）。
2. PR 里带插件文件 + `marketplace.json` 条目（含 `category` 与 `verified`）；`node tools/validate.mjs` 必须全绿（CI 会跑 `--fetch` 连远端条目一起校验）——它对两类形态做存在性硬校验（平铺式 `test/<name>.mjs`；目录式 `README.md` + `test.mjs`），并把本目录表与索引对账。
3. 维护者审代码后合入。**插件是受信代码（进程内无沙箱）**，市场只解决分发与 `sha256` 完整性；`permissions` 是授予清单，审查重点是「声明的能力是否对得上代码」。
