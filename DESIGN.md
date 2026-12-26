# DESIGN.md —— cospi 官方插件市场设计契约

> 对应主仓 [docs/DESIGN.md](https://github.com/cospi-agent/cospi/blob/main/docs/DESIGN.md)（§15/§16/§23/§51–§53），说明 marketplace 仓库的分层、安全边界与分发协议。

## 1. 主仓收缩与市场职责（cospi#63）

主仓 `cospi-agent/cospi` 仅保留与内核同生命周期的 `webapp` 与 `console`；其余全部能力——包括 IM 渠道、外部知识源同步、GitHub 双向同步/MR、会话归档、L2 厂商算力后端、多机同步与主从协同——统一收归 `cospi-agent/marketplace` 按需安装（`npx @cospi/cli plugin install <name>`）。

## 2. 索引与完整性契约

- `marketplace.json` 是单一索引真源；每个条目由 `name`（受 `NAME_RE` 约束）、`version`、`permissions`、`category`、`verified`、`file` 或 `entry`（二选一）以及 `sha256` 组成。
- 安装端在写入 `<stateDir>/plugins/` 前强制校验 `sha256`，不匹配直接 fail-closed 拒装；重装同名即升级。
- 索引只登记可安装分发的插件条目；`plugins/copilot.ts`（会话显示抽象层，内部共享模块）与 `tools/e2e-*.mjs`（验收台架）属仓内内部件，不入索引、不随索引分发。
- `tools/validate.mjs` 是 CI 硬门，保证索引、实际文件哈希、必需 README/测试文件、以及中英文 README 目录表四处一致。

## 3. 插件分类与契约边界

| 类别 | 设计约束 |
| --- | --- |
| `channels`（薄渠道） | 无状态身份翻译归中心 `identity` 表；群聊非 public 票只发摘要；出站经 `im_notify` 恰好一次 |
| `runners`（L2 后端） | 实现平台中立 Runner 协议，声明 `ephemeral` / `deployed` 档位；主仓内核不写厂商专属代码 |
| `automation` / `knowledge` / `devtools` / `productivity` | 仅通过 `PluginApi` 声明式权限（`submit/cron/effect/events/exec/http/knowledge/pi_extension/trigger`）与内核交互，不直接 import 主仓内部模块 |

## 4. 验收分层

- **mock / loopback**：零网络单测或本机回环服务验证协议闭环（CI 必跑）；
- **live**：真实第三方平台凭据与端到端收发验收（如 `marketplace#6`），文档见 `docs/e2e-channels.md`。
