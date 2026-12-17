# github-sync

GitHub issue 双向同步:issue ↔ cospi 工单。入站 webhook 派单(建票/归并/外部 close 冲突裁决),出站把工单 stage 变化幂等回写成 issue 评论。自 cospi 主仓 rev `5de9b5c`(§43 / 设计单 04)迁入。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `events` | `api.onEvent` | 订阅 `stage.changed` 域事件驱动出站回写 |
| `effect` | `api.onEffect("gh_writeback")`、`api.effect` | 幂等回写走效果队列(失败退避重试不重复生效) |
| `submit` | `api.submit` / `api.findTicket` / `api.getTicket` / `api.closeTicket` | 派单建票、同 origin 归并、冲突裁决关票 |
| `http` | `api.http` | 挂 webhook 入站路由 |

声明=使用,逐一对账最小授权。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `bot_login` | ✓ | 机器人 GitHub 登录名——防回声锚点:sender/actor 等于它的事件直接吞,我们自己的回写不再触发派单 |
| `GITHUB_TOKEN`(env) | | GitHub token(发评论用);`cospi env set github-sync:GITHUB_TOKEN <值>` 供给,凭据不进 config |
| `GITHUB_WEBHOOK_SECRET`(env) | | webhook HMAC 验签密钥(`X-Hub-Signature-256`);`cospi env set github-sync:GITHUB_WEBHOOK_SECRET <值>` 供给。未供给则跳过验签——**只用于测试/内网** |
| `base` | | API base,缺省 `https://api.github.com`(GHE 自建给全量 base) |
| `dispatch_label` | | 派单标签,缺省 `cospi`:带此标签的 issue opened/reopened/labeled 才建票 |
| `user` | | 建票署名,缺省 `github` |
| `public` | | 建票是否公开 |
| `fetch` | | 测试注入的网络面(部署无需配置) |

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

- `GITHUB_TOKEN` —— 发 issue 评论的凭据(出站回写,缺省不带鉴权头)。供给:`cospi env set github-sync:GITHUB_TOKEN <值>`。
- `GITHUB_WEBHOOK_SECRET` —— webhook 验签密钥(与 GitHub webhook 配置里的一致)。供给:`cospi env set github-sync:GITHUB_WEBHOOK_SECRET <值>`。

## 行为契约

- **派单**:`issues` 事件 + 派单标签 + opened/reopened/labeled → 建票,`origin=github:<owner>/<repo>#<n>`;同 origin 已有票 → 归并(第二来源不再建票)。
- **防回声**:`bot_login` 的事件整条吞——我们自己的回写触发的 webhook 不派单。
- **冲突优先级**(`decideConflict` 纯函数):外部 close 只允许落在未开工(open/queued)票上;内部执行中(working/waiting_*)或已终态 → 外部状态让位,内部为准。
- **出站回写**:github 来源票每次 stage 变化入队一条幂等回写(once=`gh:<ticket>:<stage>`),发 issue 评论 `cospi:stage:<stage> ticket=<id>`;失败抛回效果队列退避重试复用原行。
- **HMAC 验签**:`X-Hub-Signature-256` 常数时间比对;错签 401、坏 JSON 400。

## 安全边界

- webhook 挂在宿主 bearer 闸后(仅内网/隧道注入 Authorization 后可达);直连公网 GitHub 请前置一个注入 Bearer 的小代理。
- `bot_login` 是硬锚点(缺失拒绝装载)——防回声不是可选项。
- 出站评论 body 一律 `api.redact` 过引擎凭据名单后再出门;凭据经 `api.env.get`(`cospi env set github-sync:GITHUB_TOKEN`/`GITHUB_WEBHOOK_SECRET`),config 不写凭据字段。
- 未供给 `GITHUB_WEBHOOK_SECRET` 跳过验签,只用于测试/内网;公网部署必配。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/github-sync.ts",
  "name": "github-sync",
  "enabled": true,
  "permissions": ["events", "effect", "submit", "http"],
  "config": {
    "base": "https://api.github.com",
    "bot_login": "my-cospi-bot",
    "dispatch_label": "cospi",
    "user": "github",
    "public": false
  }
}
```

凭据不进 config:`cospi env set github-sync:GITHUB_TOKEN <值>`、`cospi env set github-sync:GITHUB_WEBHOOK_SECRET <值>`。

GitHub Enterprise 自建实例:

```json
{
  "module": "<stateDir>/plugins/github-sync.ts",
  "name": "github-sync",
  "enabled": true,
  "permissions": ["events", "effect", "submit", "http"],
  "config": {
    "base": "https://gh.corp.example.com/api/v3",
    "bot_login": "my-cospi-bot"
  }
}
```

凭据同上:`cospi env set github-sync:GITHUB_TOKEN <值>` / `GITHUB_WEBHOOK_SECRET`。

## 与主仓行为差异

- 请求体按宿主 http 面的 async-iterable 契约读取(主仓走 `req.on("data")` 事件式;宿主/测试夹具同形可用,行为等价)。
- 出站评论 body 增加 `api.redact` 出口脱敏(市场通用规则)。
- `fetch` 注入面为市场侧测试缝(缺省 `globalThis.fetch`)。
- 派单/归并/冲突裁决/回写语义与主仓 `5de9b5c` 一致。
