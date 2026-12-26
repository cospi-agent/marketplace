# 渠道真机验收 Runbook(telegram / slack / wecom / feishu)

对应 GitHub issue #6(发布前真实平台端到端验收)。验收器:`tools/e2e-channels.mjs`(零依赖,仅 node: 内置;2026-12-26 复跑 `--selftest all` 121/121 全绿,可反复重跑;曾随 #28 误删,现已回仓)。

```bash
# 自证模式(零外网,回环假平台 + 假凭据 + 真实插件代码;必须全绿)
node tools/e2e-channels.mjs --selftest telegram   # 或 slack / wecom / feishu / all

# 真机模式(凭据由进程环境供给,交互清单 + 自动探针,结束后出报告)
node tools/e2e-channels.mjs --live telegram --config plugins-telegram.json --report report-telegram.md
# 无人值守(无需 TTY):--watch <秒> = 每步窗口内 2s 轮询入站,一到即自动消费+自动回执(适合非终端旁协作)
node tools/e2e-channels.mjs --live feishu --watch 180 --config feishu.json --report report-feishu.md
```

退出码:0 全过;1 有 FAIL/人工判定不通过;2 用法/配置错误。

## 一、自证模式:验什么、模拟边界在哪

自证模式把**真实插件代码**挂到**真实 loopback socket** 上(不是 mock req/res):入站验签/读体走
`node:http` 服务端,出站走 `agent:false` 的真实 HTTP 客户端,daemon 受信面(`/v1/admin/identity`)
与 `/v1/chat` 消费回执也走真实 socket。每渠道 8 步断言(ok/FAIL):

| 步 | 断言内容 | telegram | slack | wecom |
| --- | --- | --- | --- | --- |
| ① 验签 | 伪造/缺失签名 → 401,零 ingest | 缺/错 `X-Telegram-Bot-Api-Secret-Token` | 错 `X-Slack-Signature`;过期时间戳(签名对)→ 401 | GET/POST 错 `msg_signature`;`receiveid` 串租户 → 401 |
| ② 入站 | 合法投递 → 200,ingest 进队(target/user/text/raw 对位),`/v1/chat` 消费到 | webhook update | `url_verification` 回 challenge + `event_callback` | GET echostr 明文回显 + 密文回调解密入队 |
| ③ 认领 | 陌生人私聊不 ingest;回原会话发一次性认领码话术(含 `cospi identity bind` 指令);`op=issue` 经受信面(带 daemon 凭据)签发;认领前绝不入队 | 同 | 同 | 同 |
| ④ 认领后 | 绑定缓存 TTL 内重发仍话术不入队;TTL 过期后重发入队;`/v1/chat` 消费 + 回执落账 | 同 | 同 | 同 |
| ⑤ 出站 | 回复回到原会话(出站 chat_id/channel/touser 与入站会话一致) | `sendMessage` chat_id | `chat.postMessage` channel | `message/send` touser + access_token 缓存(仅 1 次 gettoken) |
| ⑥ 群聊 | 无触发词/mention 不入队(不刷屏);触发词剥词入队(telegram 还剥 @bot);群聊不发认领码;群回复到群会话;入队目标逐条对位(不串会话) | 触发词 + @mention 实体 | 触发词 + `app_mention` | 仅触发词(ChatId 群) |
| ⑦ 重放 | 同一投递字节级重放 → 200 不崩;不重复进队(派单幂等);`/v1/chat` 无重复待消费 | 同 | 同(另有过期时间戳重放 401) | 同 |
| ⑧ onStop | onStop 全部执行;回环服务器可关;端口拒连;全程出站无意外 API | 同 | 同 + onStop 后入站不再 ingest | 同 |

断言数:telegram 30、slack 32、wecom 33、feishu 26(合计 121),任一 FAIL 退出码 1。临时端口/目录跑完即清,可反复重跑。

**feishu 专属形制(26 断言,与上表不同构)**:飞书无 webhook/验签/认领/触发词门控(WS 长连接形态),8 步为
⓪ 接入自证(端点发现→握手→心跳)① 入站入队+ACK+非 user 拒入 ② 分片重组(正序/乱序/坏分片元数据)
③ 归属映射与 @_user_1 剥离 ④ 线程回复与回退(reply 到原消息;4xx→回退 chat 直发)⑤ 出站细节(token 缓存/
>8000 截断/OutputDoc 渲染)⑥ 会话隔离(群/私聊不串台,各回各自线程)⑦ 重放与心跳 ⑧ 断连重连与 onStop。
入站面 = 回环假飞书网关(端点发现 + 自研 RFC6455 WS 服务端 + REST 出站 stub),客户端 = 真实 undici
WebSocket(零注入,真 socket 两端);消费侧按主仓 ChannelManager 形状(AG-UI/CopilotKit 接入方式,issue #29):
ingest → 核心收件箱事件级幂等 → 会话单位消费 → OutputDoc 整份快照 → streamCapable 四条件 → stream 快照替换
(飞书发后不可编辑 → 渲染有变的快照各发一条新消息)。自证抓到并修复的缺陷:Node≥21 全局 WebSocket(undici)
`binaryType` 缺省 `"blob"`,`toBytes` 不认 Blob → 默认 WS 路径事件帧全丢;1.0.8 起构造后钉死 `arraybuffer`。

**模拟边界(诚实声明)**:

- `/v1/admin/identity`(list/issue/bind)与 `/v1/chat`(消费+回执)由回环 stub 模拟;真机模式
  `daemon_url` 指向真实 cospi daemon,认领码是真实码。**feishu 无 daemon 面**(原生渠道,不经 custom-1
  桥接):入站直达 `api.channel` 收件箱,消费由工具内 AG-UI 消费桩模拟。
- `api.channel` 收件箱(核心侧)带**事件级幂等**:重放/重复消息不重复派单(issue #6 第 4 条语义)。
  telegram/slack/wecom 三插件自带消息级去重(`markSeen`,键=`update_id`/`event_id`/`MsgId` 或事件键,
  键透传进 `raw`,≤512 FIFO),重放通常在插件层即被拦;**feishu 插件层无消息级去重**(长连接协议由
  网关保证至多一次,插件不再兜底)——重放全落到核心收件箱层拦截,自证 ⑦ 对此有显式断言。
- `api.env` 面按主仓语义 mock(声明即给;键名无命名空间;空串/缺失=`get` 返回 undefined、`require` 抛;
  未声明键读取即抛 fail-closed);插件凭据一律经 `api.env.get/require` 读(issue #22 终态,不从 config 读)。
- 自证模式为跑通「认领 → 重发」闭环,对 60s 绑定缓存 TTL 做跳钟(`Date.now` 偏移 61s),并先断言
  TTL 内的缓存语义;其余时间语义不动。
- telegram/slack 插件无 `api_base` 配置,自证模式用注入 fetch 把平台 host 改写到回环(请求路径、
  验签、body 语义原样);wecom 用插件原生 `api_base` 指回环。

## 二、真机模式:通用准备

1. **凭据供给(issue #22 终态:凭据不进 config):** 插件凭据一律经宿主 `api.env` 读
   (`cospi env set <插件名>:<KEY> <值>`,私键 `<插件名>:<KEY>`;共享键 `COSPI_TOKEN`)。
   `--live` 工具直接按该渠道 `manifest.env` 声明的键名从 `process.env` 取(**键名无命名空间**;
   空串视同缺失;未声明键读取 fail-closed)。缺任一项(含旧配置片段里残留的 `"env:VAR"` 引用指向的
   变量)都在跑任何探针前**一次性列出全部缺失名并报错退出**(只报名、不打印任何值,不跑半截)。
   报告配置骨架保留 `env:` 引用,明文凭据一律 `[REDACTED]`。各渠道需供给的键:
   - telegram:`TELEGRAM_BOT_TOKEN`、`TELEGRAM_WEBHOOK_SECRET`、`COSPI_TOKEN`
   - slack:`SLACK_BOT_TOKEN`、`SLACK_SIGNING_SECRET`、`COSPI_TOKEN`
   - wecom:`WECOM_CORP_ID`、`WECOM_SECRET`、`WECOM_CALLBACK_TOKEN`、`WECOM_AES_KEY`、`COSPI_TOKEN`
   - feishu:`FEISHU_APP_ID`、`FEISHU_APP_SECRET`(`BRIDGE_AUTH` 为 `required:false` 可选键,不强求;
     飞书后台「加密 Key/Verification Token」属**回调 URL 模式**,本插件走长连接不消费它们。
     长连接模式由客户端连接即启用(官方 SDK 同款:端点发现+握手,无需公网回调域名/加密策略;SDK 与本插件
     协议层一致,连接后均不声明事件)。但**事件订阅列表仍须加「接收消息 im.message.receive_v1」+ 开通机器人
     能力 + 可用范围含测试账号**,否则私聊发不进/事件不推送;缺订阅配置时 `--live` 的 A1 可能仍连上但零入站)
2. **回调可达**:telegram/slack/wecom 的回调必须打到你的机器。用隧道(`ngrok http 8787`、
   `cloudflared tunnel`)或公网直连;工具默认监听 `127.0.0.1:8787`(`--port` / `--host` 可改),启动后
   打印要填给平台的回调 URL(`<插件名>/webhook|events|callback`)。**feishu 无回调面**:长连接 =
   插件主动出站连飞书网关,无需隧道/公网 IP,但 `--live feishu` 需要能直连 `open.feishu.cn`。
3. **配置片段**:一个 plugins.json 条目(`{name, config}`)、或整个 plugins.json(`.plugins` 里按
   `name` 取)、或纯 config 对象均可。骨架见下文各渠道。
4. 启动后工具先跑**自动探针**(验签 401/403、握手、重放,onStop),再进入**交互清单 B1–B5**;
   每步打印操作与判定标准,回车后记录自动观察,人工判定(通过/不通过/跳过 + 备注)。
   `--watch <秒>` 时改为无人值守:每步窗口内轮询入站,一到即自动消费+自动回执,窗口空转记「未执行」,
   回执是否出现在原会话在报告里标「待人工确认」(机器只能证投递 2xx,不能证会话落点)。
5. 结束生成 markdown 报告:配置骨架(隐凭据)、结果表(逐项 verdict + 证据)、缺陷列表、复现命令。

### 交互清单与判定标准(对应 issue #6)

| 步 | issue #6 条目 | 操作 | 判定标准 |
| --- | --- | --- | --- |
| B1 | 1 真实接入 | 真人发一条私聊文本 | 工具显示「入站」记录(target/user/text 对位);平台侧已送达 |
| B2 | 2 认领闭环 | 陌生账号发消息 → 收认领码 → `cospi identity bind <code> <person-id>` → 等 60s 重发 | 认领前无入队但有话术出站;认领后重发入队;pi 的回复出现在该私聊**原会话** |
| B3 | 3 群聊隔离 | 群里发无关句 + `/cospi …`(或 @bot) | 无关句不响应不刷屏;触发句才入队响应;回复只在该群 |
| B4 | 5 多轮与长文本/截断 | ≥3 轮多轮;粘贴 5000+ 字符长文本 | 多轮上下文正常、回复回原会话;长文本看平台侧降级/失败表现(记录,见已知限制 4/5) |
| B5 | 4 验签与重放 | 工具自动:重放捕获投递 + 伪造签名 | 伪造签名 401/403;重放不重复派单;平台侧同一条消息只被回复一次 |

## 三、telegram

### 平台侧准备(BotFather)

1. Telegram 找 @BotFather → `/newbot` → 拿 **bot token** → `TELEGRAM_BOT_TOKEN`。
2. 设置 webhook(带 secret_token,插件强制校验,未配一律 401):
   `https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<host>:<port>/telegram/webhook&secret_token=<SECRET>`
   ,`SECRET` → `TELEGRAM_WEBHOOK_SECRET`;`getWebhookInfo` 查状态,`deleteWebhook` 下线。
3. 拿 chat id:给 bot 发条消息后 `getUpdates` 或第三方 userinfobot 查 `from.id`/`chat.id`。
4. 群聊:把 bot 拉进群;注意 **privacy mode**(BotFather `/setprivacy`)开启时 bot 在群里只能收到
   命令(` /cospi …`)、`@提及`、回复——触发词请用 `/cospi` 形式。

### 配置骨架(plugins.json 条目;凭据不进 config)

```json
{
  "module": "<stateDir>/plugins/telegram.ts",
  "name": "telegram",
  "enabled": true,
  "permissions": ["channel", "http"],
  "config": {
    "mode": "webhook",
    "bot_username": "my_cospi_bot",
    "allow_users": ["12345"],
    "trigger_words": ["/cospi"],
    "daemon_url": "http://127.0.0.1:3000"
  }
}
```

凭据:生产经 `cospi env set telegram:TELEGRAM_BOT_TOKEN <值>`、`telegram:TELEGRAM_WEBHOOK_SECRET <值>`、
`cospi env set COSPI_TOKEN <值>`;`--live` 验收前在 shell 导出同名环境变量(见二.1)。

### 渠道要点

- 入站 `POST <插件名>/webhook`,验 `X-Telegram-Bot-Api-Secret-Token`。出站 `sendMessage`,
  target `dm:<chat_id>` / `group:<chat_id>`。群聊剥触发词与 `@bot_username`(mention 实体)。
- 长文本:Telegram 单条上限 4096 字符,插件不做客户端截断,超限 sendMessage 返回 400 → 出站抛错
  (记录到缺陷列表)。

## 四、slack

### 平台侧准备(Events API;Socket Mode 非目标)

1. api.slack.com/apps → **Create New App**(From scratch)→ 选工作区。
2. **OAuth & Permissions** → Bot Token Scopes 加 `chat:write`、`im:history`、`im:read`、
   `channels:history`、`app_mentions:read` → **Install to Workspace** → 复制
   **Bot User OAuth Token**(`xoxb-…`)→ `SLACK_BOT_TOKEN`。
3. **Basic Information** → **Signing Secret** → `SLACK_SIGNING_SECRET`。
4. **Event Subscriptions** → 打开 → Request URL 填 `https://<host>:<port>/slack/events`
   (工具/插件自动应答 `url_verification` challenge)→ Subscribe to bot events 加
   `message.im`、`app_mention` → 保存(需重新 Install)。
5. Slack 要求 3 秒内 200,重试最多 3 次——重放/重复投递语义见已知限制 1。

### 配置骨架

```json
{
  "module": "<stateDir>/plugins/slack.ts",
  "name": "slack",
  "enabled": true,
  "permissions": ["channel", "http"],
  "config": {
    "allow_users": ["U123"],
    "trigger_words": ["/cospi"],
    "daemon_url": "http://127.0.0.1:3000"
  }
}
```

凭据(不进 config):`cospi env set slack:SLACK_BOT_TOKEN <值>`、`slack:SLACK_SIGNING_SECRET <值>`、
`cospi env set COSPI_TOKEN <值>`;`--live` 验收前在 shell 导出同名环境变量。

### 渠道要点

- 入站 `POST <插件名>/events`,验 `X-Slack-Signature`(`v0=` + HMAC-SHA256(secret, `v0:<ts>:<body>`),
  恒时比较,|now-ts| ≤ 300s,失败 401)。出站 `chat.postMessage`,target `dm:<channel>` /
  `group:<channel>`(非 `im` 即群)。
- 群聊仅 `subtype=="app_mention"` 或触发词命中;机器人消息(bot_id)一律忽略。
- 长文本:chat.postMessage 文本上限约 40000 字符;不做客户端截断。

## 五、wecom(企业微信)

### 平台侧准备(自建应用 + 回调加解密)

1. 企业微信管理后台 → **应用管理** → **自建** → 创建应用 → 记 **AgentId**、**Secret** →
   `WECOM_SECRET`;**企业信息** 页记 **CorpID** → `WECOM_CORP_ID`。
2. 应用页 → **接收消息** → **设置 API 接收**:URL 填 `https://<host>:<port>/wecom/callback`,
   随机 **Token** → `WECOM_CALLBACK_TOKEN`,生成 **EncodingAESKey**(43 字符)→ `WECOM_AES_KEY`;
   点保存会触发 **URL 验证**(GET 带 `echostr` 密文,插件验签 + 解密后原样回显明文,工具/插件可直接过)。
3. 拿成员 userid(如 `zhangsan`)做 `allow_users`/认领外部 id;群聊用企业微信群(会话)的 `ChatId`。

### 配置骨架

```json
{
  "module": "<stateDir>/plugins/wecom.ts",
  "name": "wecom",
  "enabled": true,
  "permissions": ["channel", "http"],
  "config": {
    "agent_id": "1000002",
    "allow_users": ["zhangsan"],
    "trigger_words": ["/cospi"],
    "api_base": "https://qyapi.weixin.qq.com",
    "daemon_url": "http://127.0.0.1:3000"
  }
}
```

凭据(不进 config):`cospi env set wecom:WECOM_CORP_ID <值>`、`wecom:WECOM_SECRET <值>`、
`wecom:WECOM_CALLBACK_TOKEN <值>`、`wecom:WECOM_AES_KEY <值>`、`cospi env set COSPI_TOKEN <值>`;
`--live` 验收前在 shell 导出同名环境变量。

### 渠道要点

- 入站 `GET/POST <插件名>/callback`,验 `msg_signature` = sha1(sort([token, ts, nonce, encrypt]).join(""));
  密文 AES-256-CBC(EncodingAESKey 补 `=` base64 为 key,iv=key 前 16 字节),明文结构
  `16B 随机 + 4B 网络序长度 + msg + receiveid`,`receiveid` 必须等于 `corp_id`(否则 401,防串租户)。
- 出站:`gettoken` 按 `expires_in` 缓存(提前 5min 重取);私聊 `message/send`,群聊 `appchat/send`;
  target `dm:<userid>` / `group:<ChatId>`。群聊仅触发词命中(无 mention 概念)。
- 长文本:text content 上限 2048 字节,超限 `errcode≠0` → 出站抛错,不做客户端截断。

## 六、已知限制与判定口径

1. **消息级去重两层**:telegram/slack/wecom 三插件自带 `markSeen`(Map ≤512 FIFO;键=telegram
   `update_id`(缺失退化 `message_id`)、slack `event_id`(缺失退化 `event_ts+ts`)、wecom `MsgId`(事件消息退化
   `Event+EventKey+FromUserName+CreateTime`);键透传进 `raw`):已见键重放照常 200 但零重复 ingest。
   键缺失(如无消息 id 的投递)时由核心收件箱事件级幂等(重复事件不重复派单)兜底。自证/live 的重放
   断言在「收件箱不重复派单」层验证;若重放探针发现插件层 ingest 调用多于收件箱去重后条数,说明该
   投递未命中插件层去重键,如实记入 live 报告缺陷列表。生产核心仍须具备事件级幂等。
   **feishu 例外:插件层无消息级去重**(飞书长连接协议由网关保证至多一次推送,插件不再兜底)——
   重放全落到核心收件箱层拦截;自证 ⑦ 对此有显式断言(ingest 会再到达、收件箱不重复派单)。
2. **Telegram privacy mode**:开启时群里只能收到命令/@提及/回复,普通触发词消息收不到;触发词用
   `/cospi` 命令形态。
3. **slack `app_mention` 不剥 `<@BOT>`**:插件只剥触发词,mention 原文保留在入库文本(自证断言按此)。
4. **长文本截断口径**:telegram/wecom/slack 不做客户端截断,超平台上限出站抛错(telegram 4096 字符、
   wecom 2048 字节、slack 约 40k),不部分发送;B4 按「失败被记录、无部分发送」判定,平台行为差异记
   缺陷列表。**feishu 例外:插件侧显式截断**——出站文本 >8000 字符截为 7999+`…` 标记(不静默),
   自证 ⑤ 断言截断标记;真机 B3 的 8100 字符探针按「出现 … 标记 = 显式截断」判定。
5. **输出契约 v2 + 渠道 stream 差异**:四渠道 `send` 均为单形态 `OutputDoc | string`(无旧卡片中间形,渲染归渠道自己);`caps.formats` 四渠道均声明 `["report", "approval", "brief"]`;`stream` 实时面按适配器声明——`telegram`/`slack` `caps.stream=true` 且实现 `streamDocs`(整份快照替换同一消息),`wecom` 应用消息无编辑面 `caps.stream=false` 不实现 stream(核心降级整份 `send`),`feishu` `caps.stream=true` 且实现 `streamDocs` 但**飞书 API 发后不可编辑** → 渲染有变的快照各发一条**新消息**承载最新整份文档(同文快照跳过;= AG-UI 消费链在「无编辑面渠道」的落地形制)。B4 结构化输出按各渠道声明判定(有 stream 走快照面、无 stream 走整份 send;均为文本渲染,无卡片)。
6. **60s 绑定缓存 TTL**:认领完成后 60s 内重发仍会回认领话术(缓存不重查绑定表);真机验收 B2 请
   等 60s 或重启 cospi 后再发。自证模式对 TTL 跳钟 61s 并先断言 TTL 内语义。
7. **fail-closed**:daemon 受信面(`/v1/admin/identity`)不可达/出错时私聊一律拒绝并回话术,绝不
   静默映射到管理员/默认用户;群聊不发认领码(防刷屏)。
8. **出站超时**:渠道 API 30s、daemon 10s,均 `AbortSignal.timeout`;出站文本一律 `api.redact` 后再进网络。
9. **自证模式平台 host 改写**:telegram(`https://api.telegram.org`)与 slack(`https://slack.com`)
   由注入 fetch 改写到回环,wecom 走原生 `api_base`,**feishu 走原生 `domain` 配置直指回环假网关**
   (无改写层);路径、验签、body 语义均与真实平台一致,但改写层本身不在真机验证范围(真机模式用
   真实 fetch,无改写)。feishu 真机模式的 WS 面经工具内 tee 包装器(真实 global WebSocket + 字节
   捕获):重放探针 = 把捕获到的入站帧字节级重注入插件(测插件幂等,非平台往返)。
10. **429/限流**:三适配器自身不做 429/`retry_after` 处理;主仓 `deliverOutput` 折叠层有 `retry_after`
    感知(`outputRetryAfterMs` 读 `retry_after`/`retryAfterMs`、`SnapshotCoalescer.noteRetryAfter` 只推迟
    下个可发窗口不提前;引擎 429 让路 + 原子重排保证 final 送达),remote channel 429 亦转 `retryAfterMs`。
    自证/真机假平台恒 2xx,不复刻限流路径。

## 七、报告格式(--live 结果)

- **配置骨架**:plugins.json 条目形状(凭据不进 config);旧片段里的 `env:` 引用原样保留;任何明文凭据值 `[REDACTED](改用 env:VAR)`。
- **结果表**:`# | 验收项 | 方式(自动/交互) | 结果 | 证据`(证据含入队/出站计数,自动脱敏)。
- **缺陷列表**:自动探针异常 + 人工判定不通过 + 重放探针发现的插件层去重缺口等观察。
- **复现命令**:对应 selftest/live 命令。
