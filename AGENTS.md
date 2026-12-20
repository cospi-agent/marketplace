# AGENTS.md —— cospi-agent/marketplace 开发契约

> 本文档面向在 `cospi-agent/marketplace` 仓库内工作的 coding agent 与人类贡献者。详细上架流程与字段说明见 `CONTRIBUTING.md`，审阅清单见 `docs/review-checklist.md`。

## 1. 仓库定位与边界

- **职责**：承载 cospi 官方插件市场索引（`marketplace.json`）与**除内核代码之外的全部插件**，包括渠道薄适配器（feishu / qqbot / telegram / slack / wecom 等）、归档、同步、L2 Runner 厂商后端（`mesh-runner` 等）与协作插件（`node-sync` / `agent-mesh`）。
- **`webapp` / `console` 不是内核内置件**（cospi#175）：二者与其余条目**同格**，是普通市场插件——代码原样住在本仓（`plugins/webapp.ts` / `plugins/console.ts`），条目按平铺式登记 `file` + `sha256`，`cospi create` 建项目时按索引到 `<market-source-root>/<file>` 取回源码并原样落盘到新项目的 `plugins/<file>`。内核只保留渠道投递总线（主仓 `packages/channel` 的 `ChannelManager`：`deliver` / `streamCapable` 四条件判定 / 降级 emit），`web` 与 `console` 两个 provider 的实现体就是这两个插件文件。
- **两类合法插件布局**（不做迁移，兼容并存）：
  - 目录式：`plugins/<name>/index.ts` + `plugins/<name>/README.md` + `plugins/<name>/test.mjs`；
  - 平铺式：`plugins/<name>.ts` + `test/<name>.mjs`。
- **渠道插件铁律**：只做验签、无状态身份翻译（`resolveSender` / `resolveTarget`）与消息投递（`ingest` / `send` / `stream`）；**禁止藏业务逻辑，禁止绕开 ModelGW 自行调用模型**（插件面没有 `api.llm.call` 这类直连口，`api.model` 只有 `provide` 供给声明）。
- **输出契约 v2（主仓 #128/#130/#131）**：投递是**单形态** `send(target, OutputDoc | string)`——`sendCard` 卡片中间形已删，仍带 `sendCard` 或不写 `manifest_version: 2` 的渠道在主仓装载期被显式跳过（fail-closed，不静默降级）；`stream?(target, snapshots, opts?)` 只吃**整份快照**，且必须 `stream` 方法 + `caps: { stream, formats, callbacks }` + `capabilities`（`dm`/`group`/`media`）四项齐备才启用，缺任一都退回整份 `send`。
- **零外部凭据入仓**：配置示例一律使用 `"env:VAR"` 引用；外发内容经 `api.redact` 脱敏。

## 2. 索引与安全硬闸（`tools/validate.mjs`）

- 每次新增或修改插件必须同步更新 `marketplace.json` 的 `sha256`、`version`、`permissions`、`category`（`channels | automation | devtools | knowledge | runners | productivity`）与 `verified`（`live | loopback | mock`）。
- 同步更新 `README.md`（`## Catalog`）与 `README.zh-CN.md`（`## 收录插件`）目录表；`validate.mjs` 会做条目数、名称、`category`、`verified` 四项硬对账。
- `permissions` 必须最小化声明，装载期由主仓 `PluginHost` 硬闸执法；未声明能力调用即抛错。
- 宿主能力声明（cospi#75）：每个条目必填 `requires_host`（封闭词表 `long-connection`/`local-process`/`stdio`，`[]`=edge-ok）与 `min_core_version`（core 最小版本 `x.y.z`，按 `api.*` 引入版填）；渠道条目另带 `transport`（`webhook`/`long-connection`，`long-connection` ⇔ `requires_host` 含 `long-connection`）。装载闸 `hostGateReason` 不满足=显式跳过+告警（跳过≠失败，绝不静默降级）；语义与分类判据见 [CONTRIBUTING.md](./CONTRIBUTING.md)「宿主能力声明」。`node-sync`/`archive` 为过渡期 `["local-process"]`（git 子进程），声明面转版本对象 provider 后清零转 edge-ok。
- L2 Runner 插件通过 `capabilities`（`ephemeral` / `deployed`）声明能力档位，遵循主仓平台中立 Runner 协议。
- **env 声明**（cospi#101/#22）：凡吃环境变量的条目必须在 `marketplace.json` 的 `env` 节声明（`{name, scope, required, secret, desc}`，desc 写人话、凭据类 `secret: true`），并与插件源 `export const manifest = { env: [...] }` 逐字一致（validate 硬门双向对账，防声明撒谎/防双源漂移）。凭据键一律 `scope: "private"`（`<插件名>:<KEY>` 收口，插件经 `api.env.require/get` 读，config 不写凭据字段）；`shared` 只给真共享键（如 `COSPI_TOKEN`）。键名用户自定的 map 形配置不声明。语义与字段契约见 [CONTRIBUTING.md](./CONTRIBUTING.md)「env 声明」。
- **版本/平台元数据**（cospi#121/#23）：`version`=变更标识（semver 或内容 hash，同版本=幂等 no-op），与 `manifest_version`（格式版本）词表严格区分；包内 `export const manifest = { version }` 与条目逐字一致（validate 双源硬门）。`platforms`=OS 轴（`win`/`mac`/`ios`/`android` 封闭词表，缺省=全平台省略）。改插件必须同 bump `version`+`sha256`；`changelog` 可选（≤200 字）。

## 3. 提交前必跑验收

```bash
node tools/validate.mjs                 # 索引 / sha256 / 目录式与平铺式文件 / 中英 README 对账
node plugins/<name>/test.mjs            # 或 node test/<name>.mjs（必须零网络可跑）
```

禁止把 `mock` 或 `loopback` 冒标为 `live`；只有经过真实平台端到端验收的插件才可标 `live`。
