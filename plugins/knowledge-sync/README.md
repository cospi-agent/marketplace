# knowledge-sync

外部知识源同步(MCP adapter):cospi 作 MCP client,经 stdio 调现成 MCP server 的 `sync` 工具,把外部文档增量 upsert 进统一 wiki 索引。自 cospi 主仓 rev `5de9b5c`(§45 / 设计单 05)迁入。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `knowledge` | `api.knowledge.upsert/remove/cursor/setCursor` | 写入 wiki 索引、幂等删除、游标持久化 |
| `cron` | `api.every` | 周期增量同步 + 启动即追平 |

声明=使用,最小授权。

## 配置说明(逐项)

顶层:

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `interval_s` | | 同步周期(秒),缺省 900;装载即先追平一轮,不等首个周期 |
| `sources` | ✓ | 知识源数组(见下);为空拒绝装载 |
| `spawn` | | 测试注入的子进程面(部署无需配置),缺省 `node:child_process` 的 spawn |

`sources[]` 每项:

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | ✓ | 源名(索引 repo/source 标签,也是游标 key) |
| `command` | ✓ | MCP server 启动命令 |
| `args` | | 命令参数数组 |
| `env` | | 本条源自声明的环境变量(凭据写 `env:VAR`,装载时解析);只给这一个源的子进程 |
| `tool` | | 同步工具名,缺省 `sync` |
| `timeout_ms` | | 单轮同步超时,缺省 15000;超时 kill 子进程 |

## 所需 env:VAR

- 按各源需要,例如 `sources[].env.API_TOKEN` 登记写 `env:HANDBOOK_API_TOKEN`。子进程只继承**环境白名单**(PATH/HOME/LANG/代理等运行必需项)+ 本源自声明 env——daemon 注入的其它 env_kv 键值绝不外流。

## 行为契约(MCP delta 流)

- 每轮经 MCP stdio:`initialize` → `notifications/initialized` → `tools/call {name: tool, arguments: {cursor}}`,一行一条 JSON-RPC。
- server 返回 JSON 文本 `{docs:[{id,title,body,updated_at?,public?,persons?,readers?}], deleted?:[id], next_cursor?}`:
  - docs **脱敏后** upsert 进 wiki 索引(带 source 标签);acl 每次重写 = 权限变更感知(源重发即重判);
  - `deleted` = 源报删除(幂等,删行连带 ACL);
  - `next_cursor` 持久化,下轮增量拉取(重启不丢、不重复拉全量)。
- 身份映射归中心:`readers` 的 `{provider,external_id}` 由核心 identity 表映射 person,未映射 fail-closed 丢弃(dropped 计数进日志)。
- 单源失败只记日志,不影响其它源与装载。

## 安全边界

- **脱敏后 upsert**(issue#9):title/body 一律 `api.redact` 过引擎凭据名单后才进索引——索引正文会被检索/外发,明文密钥不进索引。
- **敏感路径条目跳过**:doc id 命中敏感文件名单(`.env` 系列、`.npmrc`/`.netrc`、`*.secret`、`id_rsa` 等私钥、`*.pem/key/p12`、`cospi.db*` 原始库)整条不入索引,与归档器「敏感路径不入档」同口径;模板类 `.env.example/.env.sample/.env.template` 按名放行(内容仍脱敏)。名单内联自 `@cospi/core` 敏感判定唯一真源(issue#42),勿另立清单。
- 子进程环境白名单供给,不继承 daemon 凭据注入。
- 拿到响应即 kill 子进程,超时强杀,零悬空句柄。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/knowledge-sync.ts",
  "name": "knowledge-sync",
  "enabled": true,
  "permissions": ["knowledge", "cron"],
  "config": {
    "interval_s": 900,
    "sources": [
      {
        "name": "handbook",
        "command": "node",
        "args": ["/opt/mcp/handbook-mcp.js"],
        "env": { "API_TOKEN": "env:HANDBOOK_API_TOKEN" },
        "tool": "sync",
        "timeout_ms": 15000
      },
      {
        "name": "wiki-export",
        "command": "python3",
        "args": ["/opt/mcp/wiki_mcp.py"],
        "env": { "WIKI_TOKEN": "env:WIKI_API_TOKEN" }
      }
    ]
  }
}
```

## 与主仓行为差异

- **脱敏后 upsert**:title/body 过 `api.redact` 后入索引(市场通用规则「出站文本/落盘外发一律 api.redact」)。
- **敏感路径条目跳过**:doc id 命中敏感名单整条不入索引(主仓不筛,依赖源自律;市场侧收紧)。
- `spawn` 注入面为市场侧测试缝(缺省 `node:child_process` spawn,不改运行行为);`CHILD_ENV_ALLOW` 由 Set 改写为静态查表(同名单同口径)。
- MCP 协议、游标增量、acl 重写、fail-closed 身份丢弃语义与主仓 `5de9b5c` 一致。
