# qqbot

QQ 机器人渠道插件(官方 OpenAPI v2):网关 WebSocket 入站(私聊 C2C / 群@ GROUP_AT)、OpenAPI 文本出站(60 分钟内挂 msg_id 被动回复)。自 cospi 主仓 rev `5de9b5c` 迁入。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `channel` | `api.channel` | 渠道注册(入站 ingest + 出站 send) |

`api.log` / `api.redact` / `api.onStop` 不需声明。声明=使用,最小授权。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `sandbox` | | true 用沙箱域名 `sandbox.api.sgroup.qq.com`,缺省正式 `api.sgroup.qq.com` |
| `api_base` | | 覆盖 API base(CI 回环 mock 验协议用) |
| `ws_url` | | 覆盖网关地址,缺省 `<api_base>/wss` |
| `token_url` | | 覆盖取 token 地址,缺省 `https://bots.qq.com/app/getAppAccessToken` |
| `intents` | | 网关 intent,缺省 `1 << 25`(GROUP_AND_C2C_EVENT:私聊 + 群@) |
| `users` | | `user_openid → 审计用户名` 映射;未映射走 `default_user` |
| `default_user` | | 兜底用户名,缺省 `qq-user` |
| `fetch` / `ws_factory` | | 测试注入面(部署无需配置),缺省 `globalThis.fetch` / `WebSocket` |

凭据不进 config(issue#22 终态):应用凭据一律走下方「所需 env:VAR」,`cospi env set` 供给、`api.env` 读取。

## 所需 env:VAR

- `QQBOT_APP_ID`(必填)—— `cospi env set qqbot:QQBOT_APP_ID <值>`:机器人应用 ID(取 access token + 网关鉴权)。
- `QQBOT_APP_SECRET`(必填)—— `cospi env set qqbot:QQBOT_APP_SECRET <值>`:机器人应用 Secret。
- `BRIDGE_AUTH`(可选)—— `cospi env set qqbot:BRIDGE_AUTH <值>`:远端桥接验签头(`api.env.get("BRIDGE_AUTH")`,见「长连接桥接形态」;不用桥接可不配)。

## 行为契约

- **入站**:网关 Hello(op 11)→ 按官方节奏心跳 + Identify(token/intents/shard);READY 记 session(断线可 Resume)。`C2C_MESSAGE_CREATE` → target `c2c:<user_openid>`;`GROUP_AT_MESSAGE_CREATE` → target `group:<group_openid>`(剥 `<@!id>` 后入库);缺 group_openid 或剥完为空 → 丢弃。
- **出站**:单形态 `send(target, OutputDoc | string)`(输出契约 v2:渲染归渠道自己,8 块词表 + 错误态显式);target 形态 `c2c:<openid>` / `group:<gid>`;1800 字切块。入站 60 分钟内=被动回复(挂 `msg_id`,`msg_seq` 同上下文递增,新入站重置);超窗转主动(不挂 `msg_id`,seq 从 1 起)。发后不可编辑 → 不实现 `stream`(`caps.stream=false`,核心降级整份 `send`)。
- **token 缓存**:`expires_in` 内复用(提前 5 分钟重取);出站 401/403 → 弃缓存重取重试一次。
- **网关生命周期**:op 7(重连指令)关连接走重连;op 9(Invalid Session)弃 token/session 重新鉴权;断线指数退避重连(1s→2s→…→60s);`onStop` 停心跳、关 ws、零悬空句柄。

## 长连接桥接形态(可选,cospi#75 远端适配器契约)

长连接渠道属**可选常驻桥接器**,不是禁用。两种装配形态,契约同一套:

- **本机 daemon 形态(缺省,零回归)**:本插件同进程持 QQ 网关长连接,`api.channel` 返回的 ingest 同进程直入 Router。
- **独立桥接进程/容器形态**:长连接收发拆为常驻桥接器(桥接进程持网关 WS 长连接),经核心**远端渠道契约**
  (`@cospi/channel` 的 `RemoteChannelAdapter`)对接,核心侧部署形态(含边缘)不受长连接拖累:

```ts
// 桥接器在核心侧的登记面(出站:核心投递 → 桥接器收)
const adapter: RemoteChannelAdapter = {
  name: "qqbot",
  endpointUrl: "https://bridge.example.com/send", // HTTP 形;或 serviceBinding: "QQBOT_BRIDGE"(CF Workers 装配代打)
  auth: { header: "x-cospi-auth", value: api.env.get("BRIDGE_AUTH") }, // 签名/凭据头(键 BRIDGE_AUTH,cospi env set 供给),桥接器只验签不藏业务
  resolveTarget: (target) => ({ kind: target.startsWith("group:") ? "group" : "dm", id: target.replace(/^(group|c2c|dm):/, "") }),
  capabilities: ["dm", "group"],
};
```

- **出站契约(核心 → 桥接器)**:`POST endpointUrl`,鉴权头 `auth.header: auth.value`,体为信封
  `{ target, text, scope, visibility, redacted, sessionKey?, degraded? }`——`text` 已由本地按 `OutputDocToText` 渲染/脱敏,
  远端拿不到未脱敏全文与 `OutputDoc` 对象;非 2xx 抛错交渠道重试,不静默吞。
- **入站契约(桥接器 → 核心)**:桥接器验签 + 无状态身份翻译(`resolveSender`)后调核心 ingest 面
  (`ChannelBus.ingest(adapterName, target, user, text, identity)`;本机装配即 `api.channel` 返回的 ingest 函数),
  对话回执经同一出站面回推;`im_notify` 幂等(同派遣不重发、失败释放 claim 重试)与同进程形态一致。
- `serviceBinding` 形态由 CF Workers 装配代打;本地装配收到 `serviceBinding` 而无 `endpointUrl` = 可行动报错,不静默吞。

## 安全边界

- 出站文本一律 `api.redact` 过引擎凭据名单后再进网络 body(切块在脱敏之后,密钥不会被切断漏出)。
- token 只进 `authorization: QQBot <token>` 头;AppSecret 只在取 token 的 POST body。
- `resolveSender` 只认 `user_openid`(QQ 唯一人称),昵称不作身份;翻译结果交中心 identity 映射。
- `api_base`/`ws_url`/`token_url` 可覆盖:CI 用回环 mock 验证完整协议,无需真实账号。

## 完整可复制配置示例

plugins.json 条目(config 全量;凭据不进 config,另行 `cospi env set qqbot:QQBOT_APP_ID <值>` /
`cospi env set qqbot:QQBOT_APP_SECRET <值>` 供给):

```json
{
  "module": "<stateDir>/plugins/qqbot.ts",
  "name": "qqbot",
  "enabled": true,
  "permissions": ["channel"],
  "requires_host": ["long-connection", "local-process"],
  "min_core_version": "0.3.0",
  "config": {
    "sandbox": true,
    "users": { "USER_OPENID_1": "alice", "USER_OPENID_2": "bob" },
    "default_user": "qq-user"
  }
}
```

正式环境(去掉 sandbox):

```json
{
  "module": "<stateDir>/plugins/qqbot.ts",
  "name": "qqbot",
  "enabled": true,
  "permissions": ["channel"],
  "requires_host": ["long-connection", "local-process"],
  "min_core_version": "0.3.0",
  "config": {
    "sandbox": false,
    "default_user": "qq-user"
  }
}
```

## 与主仓行为差异

- 出站文本增加 `api.redact` 出口脱敏(市场通用规则;在切块前整段脱敏)。
- `fetch` / `ws_factory` 注入面为市场侧测试缝(缺省 `globalThis.fetch` / `WebSocket`,不改运行行为)。
- 其余(网关协议、被动回复窗口、msg_seq、token 缓存/重取、Map≤512、onStop 收口)与主仓 `5de9b5c` 一致。
