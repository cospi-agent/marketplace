# 渠道真机验收 Runbook(telegram / slack / wecom)

对应 GitHub issue #6(发布前真实平台端到端验收)。验收器:`tools/e2e-channels.mjs`(零依赖,仅 node: 内置)。

```bash
# 自证模式(零外网,回环假平台 + 假凭据 + 真实插件代码;必须全绿)
node tools/e2e-channels.mjs --selftest telegram   # 或 slack / wecom / all

# 真机模式(env: 凭据,交互清单 + 自动探针,结束后出报告)
node tools/e2e-channels.mjs --live telegram --config plugins-telegram.json --report report-telegram.md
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

断言数:telegram 30、slack 32、wecom 33(合计 95),任一 FAIL 退出码 1。临时端口/目录跑完即清,可反复重跑。

**模拟边界(诚实声明)**:

- `/v1/admin/identity`(list/issue/bind)与 `/v1/chat`(消费+回执)由回环 stub 模拟;真机模式
  `daemon_url` 指向真实 cospi daemon,认领码是真实码。
- `api.channel` 收件箱(核心侧)带**事件级幂等**:重放/重复消息不重复派单(issue #6 第 4 条语义)。
  telegram/slack/wecom 三插件自身**不做消息级去重**(见「已知限制 1」),平台重投语义由核心
  收件箱吸收。
- 自证模式为跑通「认领 → 重发」闭环,对 60s 绑定缓存 TTL 做跳钟(`Date.now` 偏移 61s),并先断言
  TTL 内的缓存语义;其余时间语义不动。
- telegram/slack 插件无 `api_base` 配置,自证模式用注入 fetch 把平台 host 改写到回环(请求路径、
  验签、body 语义原样);wecom 用插件原生 `api_base` 指回环。

## 二、真机模式:通用准备

1. **凭据只走 env:** 配置片段里一律写 `"env:VAR"`;`--live` 启动时从 `process.env` 解析,缺变量只报
   变量名、不打印任何值;报告的配置骨架保留 `env:` 引用,明文凭据一律 `[REDACTED]`。
2. **回调可达**:平台回调必须打到你的机器。用隧道(`ngrok http 8787`、`cloudflared tunnel`)或公网
   直连;工具默认监听 `127.0.0.1:8787`(`--port` / `--host` 可改)。工具启动后会打印要填给平台的
   回调 URL(`<插件名>/webhook|events|callback`)。
3. **配置片段**:一个 plugins.json 条目(`{name, config}`)、或整个 plugins.json(`.plugins` 里按
   `name` 取)、或纯 config 对象均可。骨架见下文各渠道。
4. 启动后工具先跑**自动探针**(验签 401/403、握手、重放、onStop),再进入**交互清单 B1–B5**;
   每步打印操作与判定标准,回车后记录自动观察,人工判定(通过/不通过/跳过 + 备注)。
5. 结束生成 markdown 报告:配置骨架(隐凭据)、结果表(逐项 verdict + 证据)、缺陷列表、复现命令。

### 交互清单与判定标准(对应 issue #6)

| 步 | issue #6 条目 | 操作 | 判定标准 |
| --- | --- | --- | --- |
| B1 | 1 真实接入 | 真人发一条私聊文本 | 工具显示「入站」记录(target/user/text 对位);平台侧已送达 |
| B2 | 2 认领闭环 | 陌生账号发消息 → 收认领码 → `cospi identity bind <code> <person-id>` → 等 60s 重发 | 认领前无入队但有话术出站;认领后重发入队;pi 的回复出现在该私聊**原会话** |
| B3 | 3 群聊隔离 | 群里发无关句 + `/cospi …`(或 @bot) | 无关句不响应不刷屏;触发句才入队响应;回复只在该群 |
| B4 | 5 多轮与卡片/截断 | ≥3 轮多轮;粘贴 5000+ 字符长文本 | 多轮上下文正常、回复回原会话;长文本看平台侧降级/失败表现(记录,见已知限制 4/5) |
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

### 配置骨架(plugins.json 条目,凭据 env: 引用)

```json
{
  "module": "<stateDir>/plugins/telegram.ts",
  "name": "telegram",
  "enabled": true,
  "permissions": ["channel", "http"],
  "config": {
    "bot_token": "env:TELEGRAM_BOT_TOKEN",
    "mode": "webhook",
    "webhook_secret": "env:TELEGRAM_WEBHOOK_SECRET",
    "bot_username": "my_cospi_bot",
    "allow_users": ["12345"],
    "trigger_words": ["/cospi"],
    "daemon_url": "http://127.0.0.1:3000",
    "daemon_token": "env:COSPI_TOKEN"
  }
}
```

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
    "bot_token": "env:SLACK_BOT_TOKEN",
    "signing_secret": "env:SLACK_SIGNING_SECRET",
    "allow_users": ["U123"],
    "trigger_words": ["/cospi"],
    "daemon_url": "http://127.0.0.1:3000",
    "daemon_token": "env:COSPI_TOKEN"
  }
}
```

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
    "corp_id": "env:WECOM_CORP_ID",
    "agent_id": "1000002",
    "secret": "env:WECOM_SECRET",
    "token": "env:WECOM_CALLBACK_TOKEN",
    "encoding_aes_key": "env:WECOM_AES_KEY",
    "allow_users": ["zhangsan"],
    "trigger_words": ["/cospi"],
    "api_base": "https://qyapi.weixin.qq.com",
    "daemon_url": "http://127.0.0.1:3000",
    "daemon_token": "env:COSPI_TOKEN"
  }
}
```

### 渠道要点

- 入站 `GET/POST <插件名>/callback`,验 `msg_signature` = sha1(sort([token, ts, nonce, encrypt]).join(""));
  密文 AES-256-CBC(EncodingAESKey 补 `=` base64 为 key,iv=key 前 16 字节),明文结构
  `16B 随机 + 4B 网络序长度 + msg + receiveid`,`receiveid` 必须等于 `corp_id`(否则 401,防串租户)。
- 出站:`gettoken` 按 `expires_in` 缓存(提前 5min 重取);私聊 `message/send`,群聊 `appchat/send`;
  target `dm:<userid>` / `group:<ChatId>`。群聊仅触发词命中(无 mention 概念)。
- 长文本:text content 上限 2048 字节,超限 `errcode≠0` → 出站抛错,不做客户端截断。

## 六、已知限制与判定口径

1. **插件层无消息级去重(缺陷候选)**:telegram 不透传 `update_id`、slack 不透传 `event_id`、wecom 不透传
   `MsgId` 到 `raw`,三插件也无 `seen` 表(对比 line/sms/whatsapp/msteams 等已有 markSeen 模式)。
   平台重投/重复消息会**重复 ingest**,靠核心收件箱幂等(重复事件不重复派单)吸收。若生产核心不做
   事件级幂等,重放会重复派单——建议单开缺陷 issue:在三插件加消息 id 去重(照抄 sms/line 的 markSeen)
   或强制 raw 透传消息 id。自证/live 的重放断言在「收件箱不重复派单」层验证,插件侧 ingest 次数
   会如实记入 live 报告缺陷列表。
2. **Telegram privacy mode**:开启时群里只能收到命令/@提及/回复,普通触发词消息收不到;触发词用
   `/cospi` 命令形态。
3. **slack `app_mention` 不剥 `<@BOT>`**:插件只剥触发词,mention 原文保留在入库文本(自证断言按此)。
4. **长文本不做客户端截断**:超平台上限出站抛错(telegram 4096 字符、wecom 2048 字节、slack 约 40k),
   不部分发送;B4 按「失败被记录、无部分发送」判定,平台行为差异记缺陷列表。
5. **无旧卡片中间形**:三渠道 `send` 只收单形态 `OutputDoc | string`(输出契约 v2,渲染归渠道自己);三渠道均不声明 `stream`(`caps.stream=false`,核心降级整份 `send`),B4 的结构化项按纯文本渲染判定。
6. **60s 绑定缓存 TTL**:认领完成后 60s 内重发仍会回认领话术(缓存不重查绑定表);真机验收 B2 请
   等 60s 或重启 cospi 后再发。自证模式对 TTL 跳钟 61s 并先断言 TTL 内语义。
7. **fail-closed**:daemon 受信面(`/v1/admin/identity`)不可达/出错时私聊一律拒绝并回话术,绝不
   静默映射到管理员/默认用户;群聊不发认领码(防刷屏)。
8. **出站超时**:渠道 API 30s、daemon 10s,均 `AbortSignal.timeout`;出站文本一律 `api.redact` 后再进网络。
9. **自证模式平台 host 改写**:telegram(`https://api.telegram.org`)与 slack(`https://slack.com`)
   由注入 fetch 改写到回环,wecom 走原生 `api_base`;路径、验签、body 语义均与真实平台一致,但改写层
   本身不在真机验证范围(真机模式用真实 fetch,无改写)。

## 七、报告格式(--live 结果)

- **配置骨架**:plugins.json 条目形状,`env:` 引用保留;任何明文凭据值 `[REDACTED](改用 env:VAR)`。
- **结果表**:`# | 验收项 | 方式(自动/交互) | 结果 | 证据`(证据含入队/出站计数,自动脱敏)。
- **缺陷列表**:自动探针异常 + 人工判定不通过 + 重放探针发现的插件层去重缺口等观察。
- **复现命令**:对应 selftest/live 命令。
