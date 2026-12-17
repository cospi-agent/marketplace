# archive

版本对象 / 会话检查点导出(cospi#76 SessionStore/审计导出口径):cron 把审计流(ticket 全量快照、Router 对话、域事件、用量台账、worker 会话树)按游标增量导出为**版本对象**——manifest + blob,内容寻址(sha256),会话按**五件套**留痕。git 降级为内容 provider 之一 + 审计导出实现(git commit 到独立归档仓、可配远端推送),不隐式承担会话恢复;非 git provider(对象库/R2/本地目录)直接读 `manifest.json` + `objects/` 即可校验取用。只读消费主库——归档器坏掉不影响执行内核。自 cospi 主仓 rev `5de9b5c` 迁入(口径随 cospi#76 对齐)。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `cron` | `api.every` | 周期归档(缺省 15 分钟一轮) |

`api.log` / `api.redact` / `api.stateDir` 不需声明。声明=使用,最小授权。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `interval_s` | | 归档周期(秒),缺省 900 |
| `sessions` | | 是否复制 pi worker 会话树(完整 agent transcript),缺省 true |

## 所需环境变量(`cospi env set <插件名>:<KEY> <值>`)

- `cospi env set archive:ARCHIVE_REMOTE_URL <值>` —— 归档仓远端地址(如内网 bare 仓路径或 SSH URL),`api.env` 读取、不进 config。不配则归档只落本地。

## 行为契约

- **游标增量**:每张表只导自己的水位——events/usage 按 `rowid`,ticket/router 按 `updated_ts`/`ts` 时间戳,推进写 `<stateDir>/archive-cursor.json`(重启不丢、不重复导)。
- **幂等**:无新行 → 零新提交;Router 对话按 `(session,seq)` 合并重写(重发同 seq 替换不重复追加);ticket 快照按更新重写;events/usage 按天 JSONL 只追加新行。
- **版本对象**:每件导出物落 `objects/<ab>/<sha256>`(内容寻址,按摘要去重)+ 工作树同内容物化(人读/审计面);每轮出一份 manifest(`manifest.json` = 最新,`manifests/<digest>.json` 留历史,父链连版本序列;digest 派生与 core `MemVersionStore.putManifest` 同构)。**非 git provider 校验口径**:`fetch(digest) → verify(sha256) → materialize`,拿 `manifest.json` 的 entries 逐条对 `objects/` 验摘要即可,git 仓只是 provider 之一。
- **会话五件套(SessionStore 口径)**:每个会话出 `sessions/<ticket>/session.json` = 当时的资产版本(`ticket.asset_sha`)、模型配置引用(`model_alias`)、工具与权限快照(`caps`/`exec_hint`)、消息及工具调用记录(会话树 blob 的内容寻址引用)、恢复检查点(assets/model/tools/generation/ts;`generation` 取该票执行代次=assignment 序号)。**查看历史 / 检查点续跑 / 从历史节点分叉三操作归内核 SessionStore**,本导出只留痕,不承担会话恢复;出站副作用幂等由 `once_key` 保证,恢复后人工确认。
- **归档形态**:`<stateDir>/archive/` 下 `objects/`、`manifest.json`/`manifests/`、`tickets/<id>.json`、`router/<session>.jsonl`、`events/day-*.jsonl`、`usage/day-*.jsonl`、`sessions/<ticket>/`(含 `session.json`);每轮 `git add -A` + commit(带计数),有远端(`ARCHIVE_REMOTE_URL`)才 push(git=审计导出实现之一)。
- 推送失败只记日志(`push failed: …`),commit 与游标照常推进,下轮不重导。

## 安全边界

- **出口脱敏**:归档仓会被推到远端,明文密钥一旦入档=把密钥第二次发出去——所有落盘文本一律 `api.redact`(引擎已知凭据名单:env_kv + 工程 .env,含"不像密钥的短口令")。
- **敏感路径不入档**:会话树里的 `.env` 系列、`.npmrc`/`.netrc`、`*.secret`、`id_rsa` 等私钥、`*.pem/key/p12`、`cospi.db*` 原始库一律不带出;模板类 `.env.example/.env.sample/.env.template` 按名放行(内容仍脱敏)。名单内联自 `@cospi/core` 敏感判定唯一真源(issue#42),勿另立清单。
- **二进制两档**:合法 UTF-8 → 整串脱敏后落盘;非 UTF-8 → 扫不出凭据原样带走、扫得出**整份不带出**(宁可少归档,不做二次扩散)。
- 只读消费主库(`readOnly: true`),不写执行内核任何表。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文;推送远端不进 config,`cospi env set archive:ARCHIVE_REMOTE_URL <值>` 供给、`api.env` 读取):

```json
{
  "module": "<stateDir>/plugins/archive.ts",
  "name": "archive",
  "enabled": true,
  "permissions": ["cron"],
  "requires_host": ["local-process"],
  "min_core_version": "0.3.0",
  "config": {
    "interval_s": 900,
    "sessions": true
  }
}
```

纯本地归档(不推远端):

```json
{
  "module": "<stateDir>/plugins/archive.ts",
  "name": "archive",
  "enabled": true,
  "permissions": ["cron"],
  "requires_host": ["local-process"],
  "min_core_version": "0.3.0",
  "config": { "interval_s": 900, "sessions": true }
}
```

## 与主仓行为差异

- `@cospi/core` 的 `isSensitivePath` 内联为本文件内同名单函数(市场插件运行时导入仅限 node: 内置);行为等价。
- 导出口径随 cospi#76 升级:git commit 审计仓 → 版本对象 / 会话检查点导出(manifest + blob 内容寻址、会话五件套),git 归档降为内容 provider / 审计导出实现之一,不再隐式承担会话恢复;脱敏红线原样保留。
- 其余(游标、脱敏、二进制两档、push 失败语义)与主仓 `5de9b5c` 一致。
