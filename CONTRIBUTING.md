# 贡献指南:如何贡献一个 cospi 插件

感谢参与 [cospi 官方插件市场](./README.md)!本仓是 `cospi plugin` 的官方市场索引仓:根目录 [marketplace.json](./marketplace.json) 是索引契约,每个插件一个源文件(推荐目录式)。**插件是受信代码**:装载进 daemon 进程内执行、无沙箱,`permissions` 白名单只是能力闸不是隔离——审核从严,安全红线零容忍。

提交前通读本页;PR 请用 [PR 模板](./.github/PULL_REQUEST_TEMPLATE.md) 自查。讨论先行:新插件建议先开 [新插件提案](./.github/ISSUE_TEMPLATE/new-plugin.yml) issue 对齐场景与权限边界。

- [1. 仓库结构与插件目录约定](#1-仓库结构与插件目录约定)
- [2. 本地开发与测试流程](#2-本地开发与测试流程)
- [3. 权限最小化:声明=使用](#3-权限最小化声明使用)
- [4. 安全红线](#4-安全红线)
- [5. 上架步骤](#5-上架步骤)
- [6. 版本与更新规则](#6-版本与更新规则)
- [7. 验证等级(live / loopback / mock)](#7-验证等级live--loopback--mock)
- [8. 审核标准](#8-审核标准)

## 1. 仓库结构与插件目录约定

```
marketplace.json                       索引(plugins[] 条目;唯一真源,安装器只认它)
plugins/<name>/index.ts                插件主文件(目录式,推荐形态)
plugins/<name>/README.md               配置/env:/权限理由/行为契约/安全边界(目录式必须)
plugins/<name>/test.mjs                零网络单测(目录式必须,同目录)
plugins/<name>.ts                      单文件平铺形态(兼容存量;新上架不推荐)
plugins/copilot.ts                     内部共享模块(会话显示抽象层,非上架插件:不入索引、不分发;自验 test/copilot.mjs)
test/<name>.mjs                        平铺插件的测试惯例位置
test/harness.mjs                       零网络测试夹具(makeApi/mockFetch/makeReqRes/…)
templates/plugin/                      插件骨架:plugin.ts + test.mjs + README.md
tools/validate.mjs                     索引 ↔ 文件守卫(零依赖,CI 必跑;含渠道输出契约 v2 声明面硬门)
tools/output-consume-test.mjs          渠道输出契约 v2 消费面验收(零依赖;有同级 cospi 时驱动真 ChannelManager 断言降级三因 + output.degraded)
tools/e2e-channels.mjs                 渠道真机验收器(--selftest 回环自证 / --live 真机清单+报告;手动跑,CI 不跑)
tools/e2e-multinode.mjs                多机双进程 E2E 台架(需主仓检出 COSPI_ROOT,缺省 ../cospi;手动跑,CI 不跑)
docs/                                  验收记录与审核文档(review-checklist.md 等)
```

- **命名**:插件名 = 目录名 = `marketplace.json` 条目名,三者必须一致,须匹配 `^(@[a-z0-9][a-z0-9._-]{0,31}\/)?[a-z0-9][a-z0-9._-]{0,31}$`(`tools/validate.mjs` 与主仓安装闸同款 `NAME_RE`);惯例只用小写字母/数字/连字符,如 `git-sync`,不用空格/中文/大写。
- **单插件自包含**:不引用其他插件的文件、不依赖仓外路径;运行时导入仅限 `node:` 内置与 `import type` from `@cospi/plugin`(装载时擦除类型导入)。需要别的插件的服务走登记 `"requires": ["provider"]` + 对方 `provides()` + `api.deps.<provider>.*`,不直接 import 对方源码。
  - **迁出件例外**(cospi#175 决定 1):`plugins/webapp.ts` / `plugins/console.ts` 从主仓原样迁出,保留**运行时真值**导入(`@cospi/plugin` 的 `BUILTIN_OUTPUT_FORMATS` / `principalOf` / `OutputDocToText`,类型擦除抹不掉真值导入)。本仓没有 `@cospi/plugin` 包可解析(无 `package.json` / `node_modules`),故其 `test/<name>.mjs` 与 `tools/output-consume-test.mjs` 同款:用 `module.register` 解析钩子把 `@cospi/plugin`/`@cospi/core` 指到同级 `../cospi` 的主仓真源(可用 `COSPI_REPO=<主仓目录>` 覆盖),**检不出主仓检出=显式失败并退出**,不内联假件、不伪绿。
- **两种形态与校验差异**(以 [tools/validate.mjs](./tools/validate.mjs) 实际校验为准):

| | 目录式 `plugins/<name>/{index.ts,README.md,test.mjs}` | 平铺 `plugins/<name>.ts` |
| --- | --- | --- |
| `marketplace.json` 的 `file` | `plugins/<name>/index.ts` | `plugins/<name>.ts` |
| `README.md` 存在性 | **强校验**(同目录,配置/env:/权限/安全边界缺一不可) | 不校验(说明并入条目 `description` 与双语目录表) |
| `test.mjs` 存在性 | **强校验**(同目录,零网络) | **同样强校验** `test/<name>.mjs` 存在(平铺式缺同名测试=条目无效,拒上架) |
| 完整性 | `sha256` 比对,不匹配拒上架/拒装 | 同左 |

  市场门对 `plugins/<name>/index.ts` 形态自动升格强校验(`DIR_LAYOUT_RE` 命中即查 README/test);**新上架一律用目录式**,平铺只为存量兼容,收编迁移由维护者另行安排。

## 2. 本地开发与测试流程

- Node 24(CI 同款;原生 TS 类型擦除,测试直接 `await import("./index.ts")`),零依赖、零构建。
- 测试**零网络、确定性**:不起外网请求、不等真实时间、临时目录夹具(`mkdtempSync`)、不碰用户 home。唯一允许的"真"操作是本地资源:真本地子进程(`test/signal.mjs`、`plugins/knowledge-sync/test.mjs` 等真起本地进程)、临时目录里的真 git(`test/node-sync.mjs` 真 git + 本地 bare 远端)、loopback socket(`tools/e2e-channels.mjs --selftest`)。
- **DI fetch**:出站网络面走可注入的 `fetch`(config 的 `fetch` 字段或函数参数,部署时缺省 `globalThis.fetch`);测试注入 `mockFetch`,断言出站 URL/头/体与脱敏结果,禁止测试里打真实平台。
- **时钟**:`api.every(seconds, job)` 的节拍不等真实时间——夹具记录 `calls.every`,测试直接 `await calls.every[0].job()` 手动触发;异步启动用 `flush()` 落定,别用 `setTimeout` 猜时序。
- 脱敏断言:`makeApi({ secrets: ["假凭据"] })` 后断言 `api.redact` 命中并替换、日志与出站载荷零泄漏(参照 [plugins/git-sync/test.mjs](./plugins/git-sync/test.mjs))。

常用命令(均在仓根执行,照做可跑):

```bash
# 索引校验(结构/命名/权限/来源/完整性/渠道输出契约 v2 声明面;CI 还会 --fetch 拉远端 entry)
node tools/validate.mjs
# → marketplace.json 校验通过

# 渠道输出契约消费面验收(仓内契约段始终跑;同级 ../cospi 在场时用真 ChannelManager 跑四段降级)
node tools/output-consume-test.mjs
# → 全部通过

# 目录式插件单测(零网络)
node plugins/git-sync/test.mjs
# → 全部通过

# 平铺插件的测试(惯例位置 test/<name>.mjs)
node test/telegram.mjs
# → 全部通过
```

模板自检(可选,需一份 [cospi 主仓](https://github.com/cospi-agent/cospi) 检出,把 `templates/plugin` 用真实 `PluginHost` 装载贯通):

```bash
cd templates/plugin && COSPI_ROOT=<cospi 仓库检出> node test.mjs
```

完整夹具 API 见 [test/harness.mjs](./test/harness.mjs) 文件头注释;业务断言骨架(票/台账/域事件/效果队列)照 [plugins/git-sync/test.mjs](./plugins/git-sync/test.mjs)、[plugins/fn-distill/test.mjs](./plugins/fn-distill/test.mjs) 对齐。

## 3. 权限最小化:声明=使用

`permissions` 是**封闭词表**的能力授予清单,装载时逐项硬闸:未声明的 `api.*` 调用直接抛 `permission "…" not declared`;词表外的名字装载失败,不静默降权。词表与闸门以主仓 [`@cospi/plugin`](https://github.com/cospi-agent/cospi/blob/main/packages/plugin/src/index.ts) / `@cospi/core` 的 `PERMISSIONS` 为准:

| 权限 | 闸住的能力面 | 含义 |
| --- | --- | --- |
| `submit` | `api.submit` / `api.findTicket` / `api.getTicket` / `api.closeTicket` | 派单建票、外部来源归并去重、取票/关单(跨节点委派防环) |
| `cron` | `api.every(seconds, job)` | 定时任务(下次触发持久化,重启不重跑) |
| `channel` | `api.channel({name, manifest_version: 2, send, stream?, caps, capabilities, …})` | 注册 IM 渠道(输出契约 v2:单形态 `send(OutputDoc \| string)`、`caps.formats` 显式、`stream` 只吃整份快照);footer 原料随 `doc.context` / `opts.context` 带出,渠道只读不查库(marketplace#25),返回 ingest 入站函数 |
| `effect` | `api.effect` / `api.onEffect` | 幂等出站效果队列(`once_key` 去重,失败退避重试) |
| `events` | `api.onEvent(fn)` | 订阅共享事件总线域事件(`stage.changed`、`family:action` 等) |
| `http` | `api.http({method, path, handler})` | daemon 挂 `/v1/plugin/<name>/<path>` 入站路由(webhook 等) |
| `trigger` | `api.trigger({kind, text, key?})` | 外部事件入过滤队列(`key` 幂等去重) |
| `knowledge` | `api.knowledge.*` | 外部知识写入统一索引(upsert/remove/游标/人员解析) |
| `sync` | `api.sync.*` | 跨节点同步原语(**不进默认组**,必须显式声明) |
| `exec` | `api.exec(provider)` | 注册 worker 型远端计算 provider(Router `remote_exec` 消费) |
| `pi_extension` | `api.piExtension(def)` | 插件执行期扩展注册口(**不进默认组**,捆绑 `pi_extensions` 必须声明) |

无闸面(不用声明):`api.log` / `api.onStop` / `api.stateDir` / `api.redact` / `api.deps.*`。

规则:

- **声明=使用**:声明的每一项都必须有真实调用,README「能力与权限」表逐项写清「权限 | 用到的 api | 理由」(参照 [plugins/git-sync/README.md](./plugins/git-sync/README.md)),上表外不加挂名项。审核逐行对账,多声明一项也要被问。
- **新条目必须显式写 `permissions`(非空)**。未写该字段的旧条目沿用 v1 兼容组 `submit/cron/channel/trigger`,这是存量豁免,不是可以照抄的先例。
- 同文件多登记档(如 `agent-mesh` 的 hub/node)各自只声明各自模式用到的子集。
- **凭据不进 config**(issue#22 终态):插件自用凭据一律 `api.env.require/get("<KEY>")` 读取,在 manifest `env` 节声明、`cospi env set <插件名>:<KEY>` 供给;config 里只留非敏感项。用户自定键名的 map 形配置注入(如 knowledge-sync 的 `sources[].env`)仍写 `env:VAR` 引用(内核装载时解析,缺变量即失败 fail-closed)。

### 宿主能力声明(`requires_host` / `min_core_version` / `transport`,cospi#75)

`permissions` 之外每个条目还声明**宿主依赖**(装载闸口径同主仓 `PluginEntry`:`hostGateReason` 按 `requires_host ⊄ provides_host` 或 `core < min_core_version` → **显式跳过 + 告警**,跳过 ≠ 失败,绝不静默降级放行):

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `requires_host` | ✓ | 宿主能力需求,**封闭词表仅三项**:`long-connection`(常驻连接/流入站:平台 WS 网关、挂起长轮询、常驻 stdio 流)/ `local-process`(起本机进程:git、osascript、signal-cli、本机 runner)/ `stdio`(经本地进程 stdio 流通信)。`[]` = edge-ok,任意运行时可装。`provides_host` 由主仓**运行时检测**(Node 常驻宿主=三项全量,非 Node=空),不是手写死的配置 |
| `min_core_version` | ✓ | core 最小版本,数字 `x.y.z`;**按用到的 `api.*` 引入版填**(如 `api.redact` / `api.sync` = `0.3.0`,其余 `0.2.0`)。字段名同主仓 `PluginEntry.min_core_version` |
| `transport` | 渠道必填 | 派生展示/过滤字段:`long-connection` ⇔ `requires_host` 含 `long-connection`(常驻连接入站);`webhook` = 其余(平台 HTTP 回调/短轮询/本机短读)。**不入词表、不另立机制**,非渠道条目不带 |

长连接渠道(如 qqbot / feishu / discord / twitch)按 cospi#75 §2 走**可选常驻桥接器**形态(桥接进程持长连接,经 `RemoteChannelAdapter` 契约对接核心),声明 `["long-connection", "local-process"]`,不是禁用;口径见 [plugins/feishu/README.md](./plugins/feishu/README.md)「长连接桥接形态」。

### env 声明(`env`,cospi#101)

manifest `env` 节把「装前要备什么米」写成机器可读清单:`[{name, scope?, required?, desc, secret?}]`,随安装登记透传到装载闸 / `cospi plugin inspect` / `cospi doctor`(同一口径)。无节 = 无要求(老插件天然兼容),但**凡吃环境变量的插件必须声明**(`validate.mjs` 硬门对账):

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | ✓ | 变量名(`[A-Za-z_][A-Za-z0-9_]*`),必须在代码/README 有实际消费点(`api.env.get|require("<NAME>")` / `env:NAME` 配置引用 / `process.env.<NAME>`)——声明撒谎 = 拒;并与插件源 `export const manifest = { env: [...] }` **逐字一致**(双源防漂移,validate 硬门对账) |
| `scope` | ✓ | `private` = 按 `<插件名>:<KEY>` 收口、插件经 `api.env` 读、A 读不到 B 的键——**凭据键一律 `private`**;`shared` = 真共享键(如 `COSPI_TOKEN`,跨插件共用的 daemon 受信面令牌),显式声明才可读 |
| `required` |  | `true` = 装载闸要求该键已设且未过期,缺 = 显式跳过 + 告警(跳过 ≠ 失败,报错带 desc 与 `cospi env set` 指引)。只对「缺了插件完全不可用且 setup 即抛」的键标 `true`;有兜底(daemon.secret/SSH)或模式相关(webhook secret、sign 模式 AK)标 `false` |
| `secret` |  | 凭据类**必须** `true`(`validate.mjs` 按名字特征硬拦:TOKEN/SECRET/KEY/PASSWORD/AK/OAUTH 等)——值永不回显明文,面板/日志/归档出口全走 `vault.redact` 脱敏 |
| `desc` | ✓ | 写人话:这变量是干嘛的(声明即文档,inspect/doctor/面板直接展示);禁 `env var` 类废话与名字复读 |

- **键名用户自定的 map 形配置不声明**(如 knowledge-sync 的 `sources[].env`、agent-mesh-hub 的 `nodes.*.token`),README 写明命名建议即可;消费点对账只硬拦「声明了却找不到消费点」这个方向。
- **供给面是 `cospi env set`**:私键 `<插件名>:<KEY>` 带 `:` 本就 shell 不可 export,required 闸按 env_kv 存储判定——缺口提示直接给出 `cospi env set <插件名>:<KEY> <值>` 补齐。
- **双源同口径**:市场条目 `env` 与插件源 `export const manifest = { env: [...] }` 逐字一致(validate 硬门双向对账;手装经 `parseHostDecl` 同样登记,api.env 读取缺声明即抛)。
- 声明变化随条目 `version` bump 生效(升级 = 重装同名,安装器按 `env` 节登记)。

### 版本与平台元数据(`version` / `platforms` / `changelog`,cospi#121)

- **`version` = 变更标识**(semver 形 `x.y.z` 或内容 hash):同版本重装 = 幂等 no-op,安装器只做等值比较;**与 `manifest_version`(格式版本)词表严格区分,禁止拿 version 当兼容性判断**。改插件必须同步 bump `version` + `sha256`(同版本不同内容 = 契约破坏)。
- **双源同口径**:包内 `export const manifest = { version: "…" }` 与条目 `version` 逐字一致(validate 硬门;同文件多登记档如 agent-mesh hub/node 共用一个包版本)。
- **`platforms` = OS 轴**(`win`/`mac`/`ios`/`android` 封闭词表,可多选不重复;缺省=全平台,省略字段)——与 `requires_host`(宿主能力轴)分工明确,词表不混。
- **`changelog` 可选**摘要(≤200 字,`cospi plugin outdated` 展示用)。

## 4. 安全红线

逐条自查,任何一条命中即拒(PR 模板里有同样的清单):

- **零明文凭据**:代码、README、示例、测试、提交历史里禁止真实凭据(任何形式),配置凭据只写 `env:VAR`;禁止出现凭据形态文本(GH token 前缀 `ghp_`/`github_pat_`、`sk-` 类 API key、PEM 私钥块 `BEGIN … PRIVATE KEY`、`.env` 内容)。
- **敏感文件不入包**:`.env*` 全系、`*.secret`、`*.pem`/`*.key` 等证书私钥、SSH 私钥(`id_rsa` 等)、`cospi.db*`、`credentials.json`/`oauth.json`/`principals.json`、`.npmrc`/`.netrc`/`.pypirc`。
- **无真实内网地址**:示例一律占位(`https://example.com`、`*.example` 域、192.0.2.x 等文档示例网段),不写真实内网域名/IP/URL、真实客户或员工信息。
- **出站脱敏**:出站文本/载荷/评论/日志一律过 `api.redact`(引擎凭据名单)后再出门;错误信息不回显凭据值(fail-closed 报因不报值)。
- **路径/软链防卫**:入库文件名不含 `..`、不以 `/` 开头、不含盘符;插件目录只收普通文件,**无符号链接**(符号链接不入哈希、装前装后不一致);运行期写盘限制在 `api.stateDir` 与显式配置的目录内。
- **入站验签 fail-closed**:webhook/http 入站必须验签(时间戳防重放),错签/缺签 401/400 且零入队零建票;「未配 secret 就跳过验签」只允许显式标注为测试/内网形态,README 安全边界写明。
- **不受信代码不本地执行**:插件进程内是受信代码,绝不 `eval`/动态执行用户输入或远端拉回的代码;要跑不受信脚本走受限 runner([plugins/local-runner](./plugins/local-runner/) 容器 `--network=none`、L1 quicksand),远端算力走 `exec` provider;凭据零注入子进程/沙箱。
- **新插件不得自动写主仓**:本仓 PR 只动本仓;把插件收编进 cospi 主仓 builtin 是主仓的独立流程,由维护者另行决定,市场侧永不自动同步。

## 5. 上架步骤

1. **先议后做,或直接 PR**:新插件先开 [新插件提案](./.github/ISSUE_TEMPLATE/new-plugin.yml) issue 贴场景/权限草案/配置面;小而明确的修正可直接 PR。
2. 复制 [templates/plugin](./templates/plugin/) 或照 [plugins/git-sync/](./plugins/git-sync/) 写出 `plugins/<name>/{index.ts,README.md,test.mjs}`,过一遍[安全红线](#4-安全红线)。
   README 四要素:**能力与权限表**(逐项理由)、**配置说明**(逐字段+必填标记)、**所需 env:VAR**、**行为契约 + 安全边界**;末尾给可复制的完整登记示例(凭据零明文)。
3. 生成 sha256(输出填进条目 `sha256`):

   ```bash
   node tools/validate.mjs --sha plugins/git-sync/index.ts
   # c6608c48c25b73cc9ac2303825ce8c12767ba94c55fa4a7ca5736605cdca2fdc
   ```

   (上面这条是拿在册 `git-sync` 实测的,输出与 [marketplace.json](./marketplace.json) 该条目 `sha256` 一致;换成你的文件路径即可。)
4. 在 [marketplace.json](./marketplace.json) 登记条目:

   ```json
   {
     "name": "my-plugin",
     "version": "1.0.0",
     "description": "一句话说清干什么、行为契约与 config 字段清单:{字段, 字段?}",
     "author": "your-github-name",
     "category": "automation",
     "verified": "mock",
     "permissions": ["cron"],
     "requires_host": [],
     "min_core_version": "0.3.0",
     "file": "plugins/my-plugin/index.ts",
     "sha256": "<node tools/validate.mjs --sha plugins/my-plugin/index.ts 的输出>"
   }
   ```

   字段契约:

   | 字段 | 必填 | 说明 |
   | --- | --- | --- |
   | `name` | ✓ | 与目录名一致;`NAME_RE` 形态(官方前缀 `@cospi/`) |
   | `version` | ✓ | 语义化版本;**升级必改**,同名条目即升级(见[第 6 节](#6-版本与更新规则)) |
   | `description` | ✓ | 场景 + 行为契约要点 + `config` 字段清单;安装器市场列表的第一印象,不写营销话术 |
   | `author` | ✓ | 维护者或组织 |
   | `category` | ✓ | 六值枚举:`channels` / `automation` / `devtools` / `knowledge` / `runners` / `productivity`(以 `tools/validate.mjs` 枚举为准) |
   | `verified` | ✓ | 验证等级 `live` / `loopback` / `mock`(见[第 7 节](#7-验证等级live--loopback--mock)) |
   | `permissions` | ✓ | 非空,封闭词表,声明=使用(见[第 3 节](#3-权限最小化声明使用)) |
   | `requires_host` | ✓ | 宿主能力需求,封闭词表 `long-connection`/`local-process`/`stdio`,`[]`=edge-ok(见[第 3 节](#3-权限最小化声明使用)) |
   | `min_core_version` | ✓ | core 最小版本 `x.y.z`,按 `api.*` 引入版填;装载期 `min_core_version` 闸与 `cospi plugin inspect` 同款口径 |
   | `transport` | 渠道必填 | 派生展示/过滤字段 `webhook`/`long-connection`,`long-connection` ⇔ `requires_host` 含 `long-connection` |
   | `file` / `entry` | 二选一 | `file` = 仓内相对路径;`entry` = 单文件 `.ts` 的 `http(s)` raw URL(仓外托管) |
   | `sha256` | ✓(`file` 条目) | `entry` 条目强烈建议;不带 = 安装不做完整性校验 |
   | `capabilities` | runner 类必填 | `ephemeral` / `deployed` 能力档 |
   | `pi_extensions` | 可选 | 捆绑运行期扩展 `[{name, file, sha256?}]`;必须在 `permissions` 声明 `pi_extension` |

   `category` / `verified` / `capabilities` / `requires_host` / `min_core_version` / `transport` 对 cospi 安装器与 loader 是**可选扩展**(忽略不解析,不破坏安装契约),「必填」只在本仓市场校验门层面;手工登记 `plugins.json` 时把 `requires_host` / `min_core_version` 写进条目(主仓 `PluginEntry` 同名字段),装载闸才会在无对应宿主能力的运行时**显式跳过 + 告警**。索引顶层 `manifest_version` = 清单格式版本(当前 1)。
5. 同步双语目录:[README.md](./README.md) 与 [README.zh-CN.md](./README.zh-CN.md) 的插件目录表各加一行(名称/权限/验证等级/描述),「验证状态」段按等级补证据。
6. 本地全绿再提 PR:

   ```bash
   node tools/validate.mjs        # 必须零 FAIL(sha256 不匹配会在这里先行拦下)
   node plugins/my-plugin/test.mjs
   ```

7. 用 [PR 模板](./.github/PULL_REQUEST_TEMPLATE.md) 开 PR 并关联 issue;CI 跑 `node tools/validate.mjs --fetch`(连 `entry` 远端一起校验),绿后进入[审核](./docs/review-checklist.md)。

## 6. 版本与更新规则

- **语义化版本**:`MAJOR` 破坏性变更(config 字段删除/语义变化/行为契约变化);`MINOR` 向后兼容的新能力或新配置;`PATCH` 修复、文档、描述。
- **任何字节改动都重算 sha256**:改完跑 `node tools/validate.mjs --sha <file>` 并同步条目——`tools/validate.mjs` 与安装器都按哈希拒不匹配,不更新 = 拒上架/拒装。版本号必须同步递增(升级 = 同名重装,靠 `version` 对版本)。
- 配置面/权限面变化时,`description`、插件 README 配置表、`permissions` 三处同步改;`capabilities` 档变化同理。
- **废弃流程**:先在 `description` 加 `[DEPRECATED]` 前缀、插件 README 写清替代品与迁移配置,保留至少一个 `MINOR` 版本窗口;之后由 PR 从 `marketplace.json` 摘除条目并在 PR 描述写迁移路径。已装用户不受影响(文件已落盘),但不再收到升级。**安全事件例外**:立即下架并在 issue 公告,不等窗口。

## 7. 验证等级(live / loopback / mock)

`verified` 必填,枚举三值(与市场元数据规范化(#16)同一口径;README 双语目录表与「验证状态」段用同名标签展示):

| 等级 | 含义 | 证据要求 |
| --- | --- | --- |
| `mock` | 仅零网络单测:插件跑在 `test/harness.mjs` 的 mock `PluginApi` + 注入式 `fetch`/模拟入站上,真实平台面未碰 | `test.mjs` 全绿(在 PR 贴关键输出) |
| `loopback` | 本地回环/真实进程实测:真实插件代码挂真实 loopback socket、真子进程、真 git、模拟服务端跑通,但未使用真实平台/真实凭据 | 自证命令全绿并记录(如 `tools/e2e-channels.mjs --selftest`,记录见 [docs/e2e-channels.md](./docs/e2e-channels.md);多机双进程见 [docs/multi-node.md](./docs/multi-node.md)) |
| `live` | 真实平台实测:真实平台 + 真实凭据端到端验收通过 | 脱敏实测记录(PR 或 `docs/`;渠道类参照 [docs/e2e-channels.md](./docs/e2e-channels.md) 真机模式 runbook) |

- 等级**只升不降**;行为大改(重写核心链路)可回落,但必须在 PR 里显式说明并重走证据。
- 三处一致:`marketplace.json` 条目、README 目录表、README「验证状态」段,等级与证据对得上;审核按[清单](./docs/review-checklist.md)确认,不采信无证据的 `live`。

## 8. 审核标准

维护者审核逐项过 [docs/review-checklist.md](./docs/review-checklist.md)(安全 / 权限 / 测试覆盖 / 文档 / 元数据一致性 / 验证等级确认);贡献者可先按它自审。要点:

| 维度 | 通过线 |
| --- | --- |
| 安全面 | [红线](#4-安全红线)逐条干净:零明文凭据、无内网地址、出站脱敏、无软链/路径穿越、不受信代码不本地执行 |
| 权限 | 声明=使用,逐项对账最小授权,无挂名、无超集 |
| 测试 | 零网络单测全绿,覆盖正常/幂等去重/失败路径/脱敏断言 |
| 文档 | README 四要素齐,配置示例可复制、凭据零明文 |
| 元数据 | name/version/description/category/verified/permissions/file/sha256 齐且一致,双语目录同步 |
| 验证等级 | 等级与证据匹配,`live` 有脱敏实测记录 |
| 去重 | 与在册插件不重复;相近场景优先扩写既有插件 |
