# 插件上架审核清单(维护者)

审核每个插件 PR 时逐项过;贡献者可先按此自审(贡献者口径见 [CONTRIBUTING.md](../CONTRIBUTING.md))。任何一节 FAIL 即回 PR 修改,安全红线命中即拒、不留「下不为例」。

前置:`node tools/validate.mjs` 与 `node tools/validate.mjs --fetch` 全绿(CI 同款),PR 的「验证」段有真实命令与输出。

## 1. 安全(红线,零容忍)

- [ ] 零明文凭据:代码/README/示例/测试/提交历史无真实凭据与凭据形态文本(`ghp_`/`github_pat_`/`sk-`/`BEGIN … PRIVATE KEY`/`.env` 内容)
- [ ] 凭据全部 `env:VAR` 引用;README「所需 env:VAR」逐项列全;缺变量 fail-closed
- [ ] 无真实内网域名/IP/URL/客户或员工信息;示例为占位地址
- [ ] 无 `.env*`/`*.secret`/`*.pem`/`*.key`/`id_rsa`/`cospi.db*`/`credentials.json` 等敏感文件
- [ ] 出站文本/载荷/日志过 `api.redact`;错误不回显凭据值
- [ ] 入站(webhook/http)验签 + 防重放,错签/缺签 401/400 且零入队;「跳过验签」形态仅限显式测试/内网且 README 写明
- [ ] 文件名无 `..`、不以 `/` 开头、无盘符;目录内无符号链接
- [ ] 不受信代码不本地执行:无 `eval`/动态执行远端或用户输入;子进程/沙箱零凭据注入;不受信脚本走受限 runner

## 2. 权限(声明=使用,最小授权)

- [ ] `permissions` 非空、全在封闭词表内(`submit`/`cron`/`channel`/`effect`/`events`/`http`/`trigger`/`knowledge`/`sync`/`exec`/`pi_extension`)
- [ ] 逐项对账:每个声明的权限都有真实 `api.*` 调用;每个 `api.*` 调用(闸住的)都在声明里
- [ ] 无挂名、无超集:多声明一项也要在 PR 里问出理由
- [ ] `sync` / `pi_extension` 属不进默认组的显式声明项;捆绑 `pi_extensions` 时必声明 `pi_extension`
- [ ] 同文件多登记档(agent-mesh hub/node 形态)各自声明各自子集
- [ ] 权限变化与 README「能力与权限」表一致(逐项有理由)
- [ ] `requires_host`/`min_core_version` 声明与实现一致:起子进程(git/osascript/信号 CLI/本机 runner)= `local-process`;常驻连接/流入站(平台 WS 网关、挂起长轮询、常驻 stdio 流)= `long-connection`;经本地进程 stdio 流 = `stdio`;纯 HTTP 短请求 = `[]`(edge-ok),不过度声明也不漏声明
- [ ] 渠道 `transport` 派生正确(`webhook`/`long-connection`),且 `transport=long-connection` ⇔ `requires_host` 含 `long-connection`;长连接渠道按 cospi#75 §2 桥接口径写明(不禁用)
- [ ] 渠道 `api.channel` def 满足输出契约 v2(issue#128):`manifest_version: 2`、单形态 `send(target, OutputDoc | string)`、无旧卡片中间形、`caps.formats` 显式列真渲染得动的 format id、`caps.stream` 与 `stream` 实现一致(`stream` 只吃整份快照)
- [ ] 渠道 footer(marketplace#25 / 主仓 #144/#145):只读 `doc.context`/`opts.context` 已有事实渲染(`模型 x (别名) · 票 id · 上下 in→out · ¥cost`),缺位字段不写、无 context 不渲染 footer;不查库、不新开消息(截断/分片前就在正文末行),老 doc(无 context)零变化
- [ ] `min_core_version` 按 `api.*` 引入版填(数字 `x.y.z`),与登记示例一致
- [ ] `env` 节与实际消费一致:声明的每个键在代码/README 找得到消费点(`api.env`/`env:NAME` 引用/`process.env`),吃环境变量却零声明 = 打回;`desc` 写人话(禁废话/名字复读);条目 `env` 与插件源 `export const manifest` 逐字一致
- [ ] 凭据类键 100% `secret: true` 且 `scope: "private"`(经 `api.env` 读、config 不写凭据字段);`required` 只标「缺了完全不可用且 setup 即抛」的键(有兜底/模式相关标 `false`);`shared` 只给真共享键(如 `COSPI_TOKEN`)
- [ ] `version` 同步 bump 且与包内 `export const manifest = { version }` 逐字一致(变更标识语义,不作兼容性判断;改插件必同 bump `sha256`);`platforms` 按实际 OS 支持标(缺省=全平台省略),`changelog` 摘要 ≤200 字

## 3. 测试覆盖(零网络)

- [ ] `node plugins/<name>/test.mjs`(平铺 `node test/<name>.mjs`)全绿,可重复跑、确定性
- [ ] 零网络约定:DI `fetch` 注入(`mockFetch`),cron 节拍手动触发(`calls.every[i].job()`),不等真实时间、不打真实平台
- [ ] 覆盖四类路径:正常链路 / 幂等去重(`once_key`/`key`/游标)/ 失败与拒绝路径(fail-closed)/ 脱敏断言(`makeApi({secrets})` 假凭据零泄漏)
- [ ] 用到真本地子进程/git/loopback 的,用临时目录、跑完清理,不碰用户 home
- [ ] 纯逻辑(conflict 裁决、分类、识别策略等)抽纯函数单测

## 4. 文档

- [ ] 目录式 `README.md` 四要素齐:能力与权限表(逐项理由)/ 配置说明(逐字段+必填标记)/ 所需 env:VAR / 行为契约 + 安全边界
- [ ] 末尾有可复制的完整登记示例,凭据零明文
- [ ] `description` 写清场景与 `config` 字段清单,与 README 配置表一致
- [ ] 行为契约可验证:幂等、防回声、冲突裁决、超时/重试语义写清,与测试断言对得上

## 5. 元数据一致性

- [ ] `name` = 目录名 = README 标题;`NAME_RE` 合法、不与在册条目重名
- [ ] `version` 合法 semver;更新类 PR 版本已递增
- [ ] `category` 合法枚举(`channels`/`automation`/`devtools`/`knowledge`/`runners`/`productivity`),`capabilities`(runner 类)合法
- [ ] `file`/`entry` 恰好一个;`file` 路径与实际形态一致(目录式 = `plugins/<name>/index.ts`)
- [ ] `requires_host`/`min_core_version`(渠道另加 `transport`)齐且词表合法;登记示例(README/源码头注释)与 `marketplace.json` 条目一致
- [ ] `sha256` 与文件实测一致(`node tools/validate.mjs --sha <file>` 复核);更新类 PR 已同步
- [ ] README.md 与 README.zh-CN.md 目录表同步(名称/权限/验证等级/描述),与 `marketplace.json` 条目集合对账

## 6. 验证等级确认

- [ ] `verified` 合法枚举(`live`/`loopback`/`mock`),等级与证据匹配:
  - `mock`:测试输出在 PR;真实平台面确实未碰
  - `loopback`:自证命令记录(`tools/e2e-channels.mjs --selftest`、`docs/multi-node.md` 双进程 E2E 等)全绿
  - `live`:脱敏实测记录(PR 或 `docs/`),渠道类对照 `docs/e2e-channels.md` 真机 runbook 判定标准
- [ ] 等级只升不降;回落有显式说明与理由
- [ ] README「验证状态」段与条目等级一致

## 7. 去重与收编边界

- [ ] 与在册插件不重复;相近场景是扩写既有插件而非新开(同文件双登记档也算重复嫌疑,须说明)
- [ ] 插件不自动写 cospi 主仓:本 PR 未触碰主仓;收编需求转主仓独立流程

## 8. 合入后

- [ ] CI `validate --fetch` 绿;远端 `entry` 条目可拉取且哈希匹配
- [ ] 废弃/下线走 [CONTRIBUTING.md 第 6 节](../CONTRIBUTING.md) 流程(`[DEPRECATED]` 标注 → 窗口期 → 摘除,安全事件例外立即下架)
