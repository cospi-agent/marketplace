# github-mr

Git 托管变更单的 **GitHub 专用兼容别名**(旧 `github-mr` 配置的平替)。实现收口在 [git-mr](../git-mr/)(多 provider);本件只固化别名语义:**缺省按 GitHub 处理,remote 探测失败也不落纯 Git**——旧配置的出站建单不会被打空(issue #61/#63,自 cospi `5de9b5c` 迁入)。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `effect` | `api.onEffect("create_mr")`、`api.effect("mr_created")` | 消费建单效果、回执建单结果(声明=使用,最小授权) |

**与 `git-mr` 二选一启用**——`create_mr` 是全局效果的唯一处理器,两个同时装载会直接抛错。

## 配置说明(逐项)

与 git-mr 同一套 config,差别只在缺省语义:

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `repo` | ✓ | 仓库 slug,`owner/name` 形态 |
| `base` | | 目标分支,缺省 `main` |
| `GITHUB_TOKEN`(env) | | 平台访问凭据;`cospi env set github-mr:GITHUB_TOKEN <值>` 供给,凭据不进 config(换平台放对应平台的凭据) |
| `provider` | | 缺省 `github`(别名语义);显式 `gitlab`/`gitea`/`none` 可切平台 |
| `api_base` | | 显式 API base(**全量路径**,如 GHE 的 `https://gh.corp.example.com/api/v3`、GitLab 的 `https://gitlab.example.com/api/v4`);缺省 GitHub.com 用 `https://api.github.com` |
| `remote` | | 显式托管仓 remote URL;缺省读 `<stateDir>/runtime/repos/<repo>` 的 origin |
| `fetch` | | 测试注入的网络面(部署无需配置) |

注意:显式 `provider: "gitlab"/"gitea"` 时请成对给 `api_base`(全量 API base);只给 `provider` 不给 `api_base` 不会从 `remote` 推导(与主仓同形)。

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

- `GITHUB_TOKEN` —— GitHub 访问凭据(创建/查询 PR)。用别的平台时本键放对应平台的访问凭据(纯 Git 模式不需要)。供给:`cospi env set github-mr:GITHUB_TOKEN <值>`。

## 行为契约

- **缺省 GitHub 语义**(与旧 github-mr 同形):无 `provider`/`api_base` 时,即使 remote 无法识别、`runtime/repos/<repo>` 还没拉下仓,也按 `https://api.github.com` 建单——绝不静默落纯 Git 打空出站建单。
- 显式 `provider`/`api_base` 仍可切 GitLab/Gitea/纯 Git。
- 幂等归并、422 冲突语义、head 补推、纯 Git 回执等全部与 git-mr 一致(见 [git-mr README](../git-mr/README.md))。

## 安全边界

同 git-mr:token 只进 HTTPS 请求头;git 子进程不接触 token;凭据经 `api.env.get("GITHUB_TOKEN")`,config 不写凭据字段;出站文本(title/description/summary)一律 `api.redact` 后再进网络 body/回执。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/github-mr.ts",
  "name": "github-mr",
  "enabled": true,
  "permissions": ["effect"],
  "config": {
    "repo": "your-org/your-repo",
    "base": "main"
  }
}
```

凭据不进 config:`cospi env set github-mr:GITHUB_TOKEN <值>`。

GitHub Enterprise(显式 api_base):

```json
{
  "module": "<stateDir>/plugins/github-mr.ts",
  "name": "github-mr",
  "enabled": true,
  "permissions": ["effect"],
  "config": {
    "repo": "your-org/your-repo",
    "base": "main",
    "api_base": "https://gh.corp.example.com/api/v3"
  }
}
```

凭据同上:`cospi env set github-mr:GITHUB_TOKEN <值>`。

## 与主仓行为差异

- **结构**:主仓此件是 14 行 re-export 别名(`import gitMr from "./git-mr.ts"`);市场条目按单文件安装(装载只落一个 `<name>.ts`,无兄弟文件可解析),故此处**内联** git-mr 实现(与 `plugins/git-mr/index.ts` 等价拷贝),行为差异仅「缺省 provider=github」。
- 出站文本增加 `api.redact` 出口脱敏(市场通用规则);`fetch` 注入面为市场侧测试缝。
- 别名语义(缺省 GitHub、探测失败不落纯 Git、显式 provider/api_base 可切)与主仓 `5de9b5c` 一致。
