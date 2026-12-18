# feishu

飞书渠道插件:**WebSocket 长连接**(无需公网回调地址)入站 `im.message.receive_v1`,REST 出站文本消息(优先挂在入站消息线程下回复)。自 cospi 主仓 rev `5de9b5c` 迁入。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `channel` | `api.channel` | 渠道注册(入站 ingest + 出站 send) |

`api.log` / `api.redact` / `api.onStop` 不需声明。声明=使用,最小授权。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `users` | | `open_id → 审计用户名` 映射;未映射走 `default_user` |
| `default_user` | | 兜底用户名,缺省 `im-user` |
| `domain` | | 开放平台域名,缺省 `https://open.feishu.cn`;国际版 Lark 指 `https://open.larksuite.com` |
| `fetch` / `ws_factory` | | 测试注入面(部署无需配置),缺省 `globalThis.fetch` / `WebSocket` |

凭据不进 config(issue#22 终态):应用凭据一律走下方「所需 env:VAR」,`cospi env set` 供给、`api.env` 读取。

## 所需 env:VAR

- `FEISHU_APP_ID`(必填)—— `cospi env set feishu:FEISHU_APP_ID <值>`:自建应用 AppID(长连接端点发现 + tenant_access_token)。
- `FEISHU_APP_SECRET`(必填)—— `cospi env set feishu:FEISHU_APP_SECRET <值>`:自建应用 AppSecret。
- `BRIDGE_AUTH`(可选)—— `cospi env set feishu:BRIDGE_AUTH <值>`:远端桥接验签头(`api.env.get("BRIDGE_AUTH")`,见「长连接桥接形态」;不用桥接可不配)。

飞书应用后台:事件订阅选**长连接**,订阅 `im.message.receive_v1`;权限 `im:message`(读)+ `im:message:send_as_bot`(发)。

## 行为契约

- **入站**:长连接 WS 二进制帧(pbbp2);事件帧按 `message_id/sum/seq` 分片重组 → JSON 信封 → `im.message.receive_v1` 处理;处理完回 ACK 帧(`code:200` + `biz_rt`)。只认 `sender_type=user` 的 text 消息;剥 `@_user_NN` 提及、trim 后为空丢弃。
- **出站**:单形态 `send(target, OutputDoc | string)`(输出契约 v2:渲染归渠道自己,8 块词表 + 错误态显式);target = `chat_id`;有入站线程则回复挂在最新 `message_id` 下,失败回退 chat 发送;文本截 8000 字。
- **实时面 `stream`**:只吃整份快照(核心已折叠 + 按节拍合并,插件不重造节流);发后不可编辑 → 同 `(target, sessionKey)` 的后续快照以新消息承载最新整份文档(同文跳过)。`caps = { stream: true, formats: ["report","approval","brief"], callbacks: false }`。
- **生命周期**:端点发现(ClientConfig 驱动心跳/重连节奏)→ 心跳 control 帧(pong 可更新节奏)→ 断线退避抖动重连;`onStop` 清心跳/重连定时器并关 ws,零悬空句柄。

## 长连接桥接形态(可选,cospi#75 远端适配器契约)

长连接渠道属**可选常驻桥接器**,不是禁用。两种装配形态,契约同一套:

- **本机 daemon 形态(缺省,零回归)**:本插件同进程持飞书长连接,`api.channel` 返回的 ingest 同进程直入 Router。
- **独立桥接进程/容器形态**:长连接收发拆为常驻桥接器(桥接进程持 WS 长连接),经核心**远端渠道契约**
  (`@cospi/channel` 的 `RemoteChannelAdapter`)对接,核心侧部署形态(含边缘)不受长连接拖累:

```ts
// 桥接器在核心侧的登记面(出站:核心投递 → 桥接器收)
const adapter: RemoteChannelAdapter = {
  name: "feishu",
  endpointUrl: "https://bridge.example.com/send", // HTTP 形;或 serviceBinding: "FEISHU_BRIDGE"(CF Workers 装配代打)
  auth: { header: "x-cospi-auth", value: api.env.get("BRIDGE_AUTH") }, // 签名/凭据头(键 BRIDGE_AUTH,cospi env set 供给),桥接器只验签不藏业务
  resolveTarget: (target) => ({ kind: target.startsWith("group:") ? "group" : "dm", id: target.replace(/^(group|dm):/, "") }),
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

- 出站文本一律 `api.redact` 过引擎凭据名单后再进网络 body。
- AppSecret 只在端点发现/取 token 的 POST body;消息 API 只带 `Bearer <tenant_access_token>`;token 有缓存(expire 内不重取)。
- `resolveSender` 只认 `open_id`,翻译结果交中心 identity 映射。

## 完整可复制配置示例

plugins.json 条目(config 全量;凭据不进 config,另行 `cospi env set feishu:FEISHU_APP_ID <值>` /
`cospi env set feishu:FEISHU_APP_SECRET <值>` 供给):

```json
{
  "module": "<stateDir>/plugins/feishu.ts",
  "name": "feishu",
  "enabled": true,
  "permissions": ["channel"],
  "requires_host": ["long-connection", "local-process"],
  "min_core_version": "0.3.0",
  "config": {
    "users": { "ou_abc123": "alice", "ou_def456": "bob" },
    "default_user": "im-user"
  }
}
```

国际版 Lark(改 domain):

```json
{
  "module": "<stateDir>/plugins/feishu.ts",
  "name": "feishu",
  "enabled": true,
  "permissions": ["channel"],
  "requires_host": ["long-connection", "local-process"],
  "min_core_version": "0.3.0",
  "config": {
    "domain": "https://open.larksuite.com",
    "default_user": "im-user"
  }
}
```

## 与主仓行为差异

- **SDK-free 原生实现**(市场单文件契约:运行时导入仅限 node: 内置,市场渠道全部免 SDK)。主仓依赖 `@larksuiteoapi/node-sdk` 的 WSClient/Client/EventDispatcher;本件自实现同一协议:长连接端点发现、pbbp2 帧编解码(与 SDK 同线格式,`encodeFrame`/`decodeFrame` 导出供单测以 golden bytes 钉死)、事件分片重组、ACK 回执、心跳/pong 参数、断线退避重连。行为契约(入站解析/线程回复/回退/丢弃路径)不变。
- 消息 API 的**业务 `code != 0` 也视为失败**(触发回复回退 chat 发)。主仓走 SDK 只在 HTTP 层抛错,业务错误码会被静默吞掉、回退语义不生效;市场侧收紧。
- 出站文本增加 `api.redact` 出口脱敏(市场通用规则)。
- `fetch` / `ws_factory` 注入面为市场侧测试缝。
