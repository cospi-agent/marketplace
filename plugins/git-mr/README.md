# git-mr

Git 托管变更单(MR/PR)多 provider 出站插件。消费 `create_mr` 效果:把工单对应分支推到托管仓并创建变更单(或纯 Git 模式下只推分支),再以 `mr_created` 效果把链接(或分支名+摘要)回给原渠道。自 cospi 主仓 rev `5de9b5c`(issue #61)迁入。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `effect` | `api.onEffect("create_mr")`、`api.effect("mr_created")` | 消费建单效果、回执建单结果(声明=使用,最小授权) |

其余用到的 `api.log` / `api.stateDir` / `api.redact` 不需声明。**与 `github-mr` 二选一启用**——`create_mr` 是全局效果的唯一处理器,两个同时装载会直接抛错。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `repo` | ✓ | 仓库 slug,`owner/name` 形态 |
| `base` | | 目标分支,缺省 `main` |
| `GIT_PLATFORM_TOKEN`(env) | | 平台访问凭据;只在本插件内拼鉴权头,不进命令行/日志。`cospi env set git-mr:GIT_PLATFORM_TOKEN <值>` 供给,凭据不进 config |
| `provider` | | `github` / `gitlab` / `gitea` / `none` / `auto`(缺省):显式指定 > 按 `api_base` 形态 > 按托管仓 origin remote URL 自动识别 > 纯 Git |
| `api_base` | | 显式 API base(**全量路径**,自建实例/GHE,如 `https://gh.corp.example/api/v3`);缺省按 provider 从 remote 推导。显式 `provider: "gitlab"/"gitea"` 时请成对给 `api_base`(此时不从 `remote` 推导,与主仓同形) |
| `remote` | | 显式托管仓 remote URL(多 remote/测试场景);缺省读 `<stateDir>/runtime/repos/<repo>` 的 origin |
| `fetch` | | 测试注入的网络面(部署无需配置),缺省 `globalThis.fetch` |

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

- `GIT_PLATFORM_TOKEN` —— 托管平台访问凭据(创建/查询变更单)。纯 Git 模式(`provider: "none"` 或 remote 识别)不需要,缺省不带鉴权头。供给:`cospi env set git-mr:GIT_PLATFORM_TOKEN <值>`。

## 行为契约

- **provider 识别链**:显式 `provider` > `api_base` 形态 > origin remote URL > 纯 Git。不认识的内网域名一律纯 Git,绝不劫持到 `api.github.com`。
- **head 分支保证**:消费 `create_mr` 时若 `push_state.pushed !== true`,先从 `<stateDir>/runtime/repos/<repo>` 补推分支(非强推);补推失败抛回效果队列退避重试,分支不丢。
- **幂等**:head 分支已有变更单 → 归并复用链接,绝不重复建单(handler 重执行/并发安全)。
- **422/冲突语义**:已有同 head 单 → 归并复用;缺 head/参数错 → 带平台返回 message 明确报错,不伪装成幂等命中。
- **纯 Git 模式**:无托管 API——分支已推,分支名+变更摘要经 `mr_created` 回原渠道(`url` 为空串)。

## 安全边界

- token 只进 HTTPS 请求头(且仅当供给了才带);git 子进程只跑 `remote get-url`/`push`,token 走 credential helper,绝不进命令行与日志。凭据经 `api.env.get("GIT_PLATFORM_TOKEN")`,config 不写凭据字段。
- 出站文本(title/description/summary)一律 `api.redact` 过引擎凭据名单后才进网络 body/回执——明文密钥不随变更单第二次出门。
- 平台 API 只在本插件内;纯 Git 模式零 API 面。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/git-mr.ts",
  "name": "git-mr",
  "enabled": true,
  "permissions": ["effect"],
  "config": {
    "repo": "your-org/your-repo",
    "base": "main",
    "provider": "auto",
    "api_base": "",
    "remote": ""
  }
}
```

凭据不进 config:`cospi env set git-mr:GIT_PLATFORM_TOKEN <值>`(纯 Git 模式不需要)。

自建 GHE/GitLab 实例示例(`api_base` 显式指向实例):

```json
{
  "module": "<stateDir>/plugins/git-mr.ts",
  "name": "git-mr",
  "enabled": true,
  "permissions": ["effect"],
  "config": {
    "repo": "your-org/your-repo",
    "base": "develop",
    "provider": "github",
    "api_base": "https://gh.corp.example.com/api/v3"
  }
}
```

凭据同上:`cospi env set git-mr:GIT_PLATFORM_TOKEN <值>`。

## 与主仓行为差异

- 出站文本(title/description/summary)增加 `api.redact` 出口脱敏(市场通用规则「出站文本/落盘外发一律 api.redact」;只改写命中凭据,其余原文不动)。
- `fetch` 注入面为市场侧测试缝(缺省 `globalThis.fetch`,不改运行行为)。
- 其余行为(识别链、422 语义、补推、幂等、纯 Git 回执)与主仓 `5de9b5c` 一致。
