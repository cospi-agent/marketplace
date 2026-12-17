# git-sync

多平台 issue 标签派单与状态回写:issue ↔ cospi 工单,补内网团队闭环。支持 GitHub / GitHub Enterprise、GitLab(含自建)、Gitea/Forgejo(API v1)——即 `github-sync` 的多平台推广(`github-sync` 行为不变,仅 GitHub,继续可用)。provider 识别与 `git-mr` 同款策略(显式配置 > api_base 形态 > remote URL 探测,本插件内自实现)。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `events` | `api.onEvent` | 订阅 `stage.changed` 域事件驱动出站状态回写 |
| `effect` | `api.onEffect("git_writeback")`、`api.effect` | 幂等回写入效果队列(once 锚,失败退避重试不重复生效) |
| `submit` | `api.submit` / `api.findTicket` / `api.getTicket` / `api.closeTicket` | 派单建票、同 origin 归并去重、回写时取票 origin、外部 close 冲突裁决 |
| `http` | `api.http` | 挂 webhook 入站路由(按平台机制验签) |

声明=使用,逐一对账最小授权;上表四项全部实际调用,无挂名项。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `bot_login` | ✓ | 机器人登录名/用户名——防回声锚点:sender/actor/user 等于它的事件直接吞,我们自己的回写不再触发派单 |
| `provider` | | 显式 provider:`github` / `gitlab` / `gitea`;缺省按 `api_base`/`remote` 自动识别 |
| `api_base` | | 显式 API base(GHE/自建实例);缺省按 provider 从 remote 推导 |
| `remote` | | 显式托管仓 remote URL(测试/多 remote 时指定,provider 探测用) |
| `GIT_PLATFORM_TOKEN`(env) | | 平台访问凭据(发评论用);`cospi env set git-sync:GIT_PLATFORM_TOKEN <值>` 供给,凭据不进 config |
| `GIT_SYNC_WEBHOOK_SECRET`(env) | | webhook 验签密钥(见下方按平台机制);`cospi env set git-sync:GIT_SYNC_WEBHOOK_SECRET <值>` 供给。未供给则跳过验签——**只用于测试/内网** |
| `dispatch_label` | | 派单标签,缺省 `cospi`:带此标签的 issue 才建票 |
| `user` | | 建票署名,缺省 provider 名 |
| `public` | | 建票是否公开 |
| `fetch` | | 测试注入的网络面(部署无需配置) |

provider、api_base、remote 三选一即可定位实例:显式 `provider` 优先;给 `api_base` 按形态识别(`/api/v4`→gitlab、`/api/v1`→gitea、`/api/v3` 或 github.com→github);再退 `remote` URL 探测(git@ 与 https:// 同款归一,gitlab/gitea|forgejo/github 主机名判定)。gitlab/gitea 自建实例需给出实例地址(api_base 或 remote)。

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

- `GIT_PLATFORM_TOKEN` —— 发 issue 评论的凭据(出站回写,缺省不带鉴权头)。供给:`cospi env set git-sync:GIT_PLATFORM_TOKEN <值>`。
- `GIT_SYNC_WEBHOOK_SECRET` —— webhook 验签密钥(与平台上 webhook 配置里的一致)。供给:`cospi env set git-sync:GIT_SYNC_WEBHOOK_SECRET <值>`。

## 行为契约

- **派单**:带派单标签的 issue opened/reopened/labeled(GitHub/Gitea:`opened`/`reopened`/`labeled`;GitLab:`open`/`reopen`/`update` 且带标签——GitLab 无 labeled 动作,加标签走 `update`,同标签的重复 update 由归并去重吸收)→ 建票,`origin=<provider>:<owner>/<repo>#<n>`(GitLab 为项目路径);同 origin 已有票 → 归并(第二来源不再建票,叠加引擎 origin 去重双保险)。
- **防回声**:`bot_login` 的事件整条吞——我们自己的回写触发的 webhook 不派单。
- **冲突优先级**(`decideConflict` 纯函数,与 github-sync 同语义):外部 close 只允许落在未开工(open/queued)票上;内部执行中(working/waiting_*)或已终态 → 外部状态让位,内部为准。
- **状态回写**:本平台来源票每次 stage 变化入队一条幂等回写(once=`gs:<ticket>:<stage>`),发 issue 评论 `cospi:stage:<stage> ticket=<id>`;失败抛回效果队列退避重试复用原行。
- **按平台签名机制验签,失败 401 零入队**:
  - GitHub:`X-Hub-Signature-256`(`sha256=HMAC-SHA256(secret, rawBody)`),常数时间比对;
  - GitLab:`X-Gitlab-Token` 与 secret 对时恒比(sha256 定长 `timingSafeEqual`);
  - Gitea:`X-Gitea-Signature`(`HMAC-SHA256(secret, rawBody)` hex)或 `X-Gitea-Token` 对时恒比,二选一。
  - 错签/缺签 401 且零建票零回写;坏 JSON 400。
- **响应**:201 `dispatched`(新建票)、200 `merged`(归并)/`close`(冲突裁决)/`ignored`(回声、无派单标、非 issue 事件)。

## 安全边界

- webhook 挂在宿主 bearer 闸后(仅内网/隧道注入 Authorization 后可达);直连公网平台请前置一个注入 Bearer 的小代理。
- `bot_login` 是硬锚点(缺失拒绝装载)——防回声不是可选项;provider 无法识别也拒绝装载(绝不劫持到公网 API)。
- 事件载荷入工单/入日志前、出站评论 body 一律 `api.redact` 过引擎凭据名单后再出门,明文密钥不二次外泄。
- 凭据经 `api.env.get`(`cospi env set git-sync:GIT_PLATFORM_TOKEN`/`GIT_SYNC_WEBHOOK_SECRET`),config 不写凭据字段,零明文凭据。
- 未供给 `GIT_SYNC_WEBHOOK_SECRET` 跳过验签,只用于测试/内网;公网部署必配。

## 完整可复制配置示例(三家平台,凭据零明文)

GitHub / GitHub Enterprise:

```json
{
  "module": "<stateDir>/plugins/git-sync.ts",
  "name": "git-sync",
  "enabled": true,
  "permissions": ["events", "effect", "submit", "http"],
  "config": {
    "provider": "github",
    "api_base": "https://api.github.com",
    "bot_login": "my-cospi-bot",
    "dispatch_label": "cospi",
    "user": "github",
    "public": false
  }
}
```

凭据不进 config:`cospi env set git-sync:GIT_PLATFORM_TOKEN <值>`、`cospi env set git-sync:GIT_SYNC_WEBHOOK_SECRET <值>`。

GitHub Enterprise 自建实例(给全量 api_base):

```json
{
  "module": "<stateDir>/plugins/git-sync.ts",
  "name": "git-sync",
  "enabled": true,
  "permissions": ["events", "effect", "submit", "http"],
  "config": {
    "provider": "github",
    "api_base": "https://gh.example.com/api/v3",
    "bot_login": "my-cospi-bot"
  }
}
```

凭据同上:`cospi env set git-sync:GIT_PLATFORM_TOKEN <值>` / `GIT_SYNC_WEBHOOK_SECRET`。

GitLab(含自建):

```json
{
  "module": "<stateDir>/plugins/git-sync.ts",
  "name": "git-sync",
  "enabled": true,
  "permissions": ["events", "effect", "submit", "http"],
  "config": {
    "provider": "gitlab",
    "api_base": "https://gitlab.example.com/api/v4",
    "bot_login": "my-cospi-bot",
    "dispatch_label": "cospi"
  }
}
```

凭据同上:`cospi env set git-sync:GIT_PLATFORM_TOKEN <值>` / `GIT_SYNC_WEBHOOK_SECRET`。

Gitea / Forgejo(API v1):

```json
{
  "module": "<stateDir>/plugins/git-sync.ts",
  "name": "git-sync",
  "enabled": true,
  "permissions": ["events", "effect", "submit", "http"],
  "config": {
    "provider": "gitea",
    "api_base": "https://gitea.example.com/api/v1",
    "bot_login": "my-cospi-bot",
    "dispatch_label": "cospi"
  }
}
```

凭据同上:`cospi env set git-sync:GIT_PLATFORM_TOKEN <值>` / `GIT_SYNC_WEBHOOK_SECRET`。

## 与 github-sync 的关系与行为差异

- **不变量**:github-sync 行为零改动;git-sync 是其多平台推广(派单/归并/防回声/冲突裁决/幂等回写语义对齐)。
- 一个 git-sync 实例对接一个平台实例(webhook 验签与评论 API 按该实例的平台机制走);多平台并用就登记多条,各自 `cospi env set` 供给凭据。
- GitLab 加标签/改标签统一走 `update` 动作(带派单标即派单);重复 update 由归并去重吸收,不重复建票。
- 请求体按宿主 http 面的 async-iterable 契约读取;出站评论 body、入票/入日志载荷增加 `api.redact` 出口脱敏(市场通用规则)。
- `fetch` 注入面为市场侧测试缝(缺省 `globalThis.fetch`);`api_base`/`remote` 识别策略与 git-mr 同款。
