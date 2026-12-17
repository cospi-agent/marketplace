# sls-shipper

cospi 域事件批量投递阿里云 SLS(日志服务)的出站 shipper(cospi#87 A7① 零核心改动方案):`api.onEvent` 订阅域事件 → 出站脱敏 → 双阈值攒批 → `fetch` 直投 SLS;失败指数退避重试、上限整批丢弃并计数,**绝不 throw 出插件边界**。

同时是 **ES / Loki 等日志后端的插件模板**:采集层(`onEvent → 脱敏 → 攒批 → flush → 退避`)与后端适配层(`encode / endpoint / auth`)分层,换后端只换适配层([见下文](#换-esloki-只改适配层))。

零第三方依赖:网络面用 Node ≥ 23 原生 `fetch`,SLS 签名用 `node:crypto` 自实现(HMAC-SHA1 + MD5),不引 SLS SDK、不给市场仓引入新依赖。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `events` | `api.onEvent` | 订阅共享事件总线域事件,归一成日志记录入批 |
| `cron` | `api.every` | 按 `flush_interval_s` 定时 flush 攒批兜底 + 失败退避重试节拍(不等真实时间,重启不重跑) |

声明=使用,逐项对账最小授权;上表两项全部实际调用,无挂名项。无闸面:`api.log` / `api.onStop` / `api.stateDir` / `api.redact`。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `project` | ✓ | SLS Project 名(缺省入口按 `<project>.<region>.log.aliyuncs.com` 拼) |
| `logstore` | ✓ | SLS Logstore 名 |
| `region` | 视情况 | 地域(如 `cn-hangzhou`);未配 `endpoint` 时必填,拼缺省入口 |
| `endpoint` | | 显式服务入口(含 scheme,如 `https://cospi-prod.cn-hangzhou.log.aliyuncs.com`);缺省按 project/region 拼;可指内网/VPC 入口(`…-intranet/vpc.log.aliyuncs.com`) |
| `mode` | | 投递形态:`sign`(默认,AK/SK 签名 PutLogs)/ `webtracking`(免签);见下文两形态说明 |
| `SLS_ACCESS_KEY_ID`(env) | sign 模式 ✓ | 阿里云 AccessKeyId;`cospi env set sls-shipper:SLS_ACCESS_KEY_ID <值>` 供给,凭据不进 config |
| `SLS_ACCESS_KEY_SECRET`(env) | sign 模式 ✓ | 阿里云 AccessKeySecret;`cospi env set sls-shipper:SLS_ACCESS_KEY_SECRET <值>` 供给,凭据不进 config |
| `topic` | | SLS 日志主题(LogGroup.Topic) |
| `source` | | SLS 日志来源(LogGroup.Source),缺省 `cospi` |
| `events` | | 域事件类型白名单(如 `["stage.changed"]`),缺省全收 |
| `batch_max` | | 攒批条数阈值,达到即投递;缺省 `50`(1..10000) |
| `flush_interval_s` | | 定时 flush 间隔(秒);缺省 `30`(1..86400) |
| `max_retries` | | 单批失败最大重试次数(首次投递另计);缺省 `5`(0..20) |
| `retry_base_s` | | 重试退避基数(秒);缺省 `5`(第 n 次重试等 `base×2^(n-1)`) |
| `retry_max_s` | | 重试退避封顶(秒);缺省 `300` |
| `max_buffer` | | 未投递缓冲上限(条),超出丢最旧并计数;缺省 `2000` |
| `fetch` | | 测试注入的网络面(部署无需配置,缺省 `globalThis.fetch`) |
| `now` | | 测试注入的时钟(缺省 `Date.now`) |

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

- `SLS_ACCESS_KEY_ID` —— 阿里云 AccessKeyId(`sign` 模式必填)。供给:`cospi env set sls-shipper:SLS_ACCESS_KEY_ID <值>`。
- `SLS_ACCESS_KEY_SECRET` —— 阿里云 AccessKeySecret(`sign` 模式必填)。供给:`cospi env set sls-shipper:SLS_ACCESS_KEY_SECRET <值>`。

`webtracking` 免签模式不需要任何凭据。凭据不进 config(issue#22 终态):sign 模式经 `api.env` 读取,AK/SK 未供给即抛可行动错误(fail-closed),代码/示例/测试零明文。

## 行为契约

- **攒批双阈值**:`batch_max` 条立即投递;`flush_interval_s` 定时兜底。整批一次请求(SLS PutLogs 单请求天然批量),不逐条打 SLS。
- **失败退避,不拖垮 host**:单批投递失败 → 指数退避重试(第 n 次等 `retry_base_s×2^(n-1)` 秒,封顶 `retry_max_s`),满 `max_retries` **整批丢弃并计数**;`api.onEvent` 与定时任务全 `try/catch`,失败只记日志,绝不向上抛。
- **不丢不混批**:重试在途期间新事件落 open 桶暂存,上一批(成功或丢弃)落定后再整批投出,批内保序。
- **计数落账**:`sent` / `dropped` 写 `<stateDir>/sls-shipper.json`,重启延续;缓冲超 `max_buffer` 丢最旧也计 `dropped`。
- **关停**:`onStop` 中止在途投递(AbortSignal),未发批次随丢弃计数落账,不悬空。

## 脱敏红线(上报前必过)

SLS 端拿到的永远是打码后的载荷,**不含明文凭据**。每条记录入批前三道,外加出口兜底:

1. **密钥特征打码**(`maskSecrets`,形制规则沿用 `@cospi/core` secrets.ts 唯一真源的形制副本,勿另立清单):PEM 私钥块、`sk-` 类 API key、AWS AKIA、`gh[pousr]_` / `github_pat_`、`xox[baprs]-`、`LTAI*`(阿里云 AccessKeyId 形态)、`Authorization` / `Bearer` / `Basic` 头、`(SECRET|TOKEN|PASSWORD|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS)…=值` 键值对(含无引文形态)、数据库连接串口令 → `[REDACTED]`;
2. **结构递归打码**:事件 `data` 里键名命中凭据词汇(`token`/`secret`/`password`/`api_key`/`authorization`/…)的值整体换 `[REDACTED]`;
3. **凭据字面量替换**:本插件已解析的 AK/SK 逐字替换(撞名形态也留不下);错误信息同口径(报因不报值);
4. **`api.redact` 兜底**:整条再过引擎凭据名单。

口径:无论域事件上游是否已脱敏,出站一律强制过一遍(双保险);日志与状态账同口径零明文。

## SLS 投递形态(`mode` 二选一)

### `sign`(默认,主路径):AK/SK 签名 PutLogs

按 SLS HTTP API 0.6.0 线协议(与官方 SDK 同款,未压缩变体):

```
POST /logstores/<logstore> HTTP/1.1
Host: <project>.<region>.log.aliyuncs.com
Content-Type: application/x-protobuf
Content-MD5: <体 MD5 大写 hex>
Date: <RFC 822 GMT>
x-log-apiversion: 0.6.0
x-log-signaturemethod: hmac-sha1
x-log-bodyrawsize: <体字节数>
Authorization: LOG <AccessKeyId>:<Signature>
<未压缩 protobuf LogGroup 字节>
```

- 请求体 = protobuf `LogGroup`(字段号:Log{Time=1, Contents=2},Content{Key=1, Value=2},LogGroup{Logs=1, Topic=3, Source=4}),本插件自实现 varint 编码(`encodeLogGroup`),**不压缩**(免 lz4 依赖,`x-log-compresstype` 不发)。
- 签名(`node:crypto` 自做):`SignString = "POST\n<Content-MD5>\napplication/x-protobuf\n<Date>\n<x-log-* 头按 key 升序 k:v 换行>\n/logstores/<logstore>"`,`Signature = base64(hmac-sha1(AccessKeySecret, SignString))`。
- 限制:遵循 SLS PutLogs 配额(单请求原始日志 ≤ 10MB、单条 ≤ 1MB、单条目 ≤ 512000),本插件以 `max_buffer` 控条数;不启用压缩与 shard hash 路由(负载均衡写入)。

### `webtracking`(免签形态)

SLS WebTracking 批量写入(PutWebtracking 线协议):

```
POST /logstores/<logstore>/track HTTP/1.1
Content-Type: application/json
x-log-apiversion: 0.6.0
x-log-bodyrawsize: <体字节数>

{"__topic__": "<topic>", "__source__": "<source>", "__logs__": [{"ts": "…", "type": "…", "subject": "…", "data": "…"}]}
```

- **限制(先读再用)**:需在 SLS 控制台给该 Logstore 开启 Web Tracking——即**互联网匿名写入**权限,未经有效鉴权、可能进脏数据,仅建议内网/低敏场景;不签名、不带 AK;
- 日志时间取服务端到达时间(事件时间保留在记录的 `ts` 字段,不进 `__time__`);
- 适合不方便管理 AK/SK 的场景;主路径仍是 `sign` 形态。

## 换 ES/Loki 只改适配层

采集层(`api.onEvent → 脱敏 → 攒批 → flush → 指数退避 → 丢弃计数`)与后端无关;后端差异全部收在适配层接口里:

```ts
// 适配层接口(index.ts 已导出 LogRecord/LogAdapter 类型与两个 SLS 实现)
interface LogAdapter {
  request(records: LogRecord[]): { url: string; headers: Record<string, string>; body: string | Uint8Array };
}
```

换成 Elasticsearch(仅示意,改 `makeSlsSignAdapter`/`makeSlsWebtrackingAdapter` 一处):

```ts
function makeEsAdapter(opts: { endpoint: string; index: string; token: string }): LogAdapter {
  return {
    request(records) {
      const body = records
        .map((r) => `${JSON.stringify({ index: { _index: opts.index } })}\n${JSON.stringify({ "@timestamp": r.ts, type: r.type, subject: r.subject, data: r.data })}`)
        .join("\n") + "\n";
      return {
        url: `${opts.endpoint}/_bulk`,
        headers: { "content-type": "application/x-ndjson", authorization: `Bearer ${opts.token}` },
        body,
      };
    },
  };
}
```

换成 Loki:

```ts
function makeLokiAdapter(opts: { endpoint: string; labels: Record<string, string>; user?: string; password?: string }): LogAdapter {
  return {
    request(records) {
      const body = JSON.stringify({
        streams: [{ stream: opts.labels, values: records.map((r) => [String(r.time * 1e9), `${r.type} ${r.subject} ${r.data}`]) }],
      });
      const auth = opts.user !== undefined ? { authorization: `Basic ${Buffer.from(`${opts.user}:${opts.password ?? ""}`).toString("base64")}` } : {};
      return { url: `${opts.endpoint}/loki/api/v1/push`, headers: { "content-type": "application/json", ...auth }, body };
    },
  };
}
```

要点:`encode`(body 构造)、`endpoint`(URL)、`auth`(鉴权头)三处差异各归其位;攒批/退避/脱敏(`LogRecord` 四字段已脱敏)零改动。后端配额/批量形不同,调 `batch_max`/`max_buffer` 即可。

## 安全边界

- **凭据零明文**:AK/SK 经 `api.env`(`cospi env set sls-shipper:SLS_ACCESS_KEY_ID`/`SLS_ACCESS_KEY_SECRET`)供给,config 不写凭据字段;已解析凭据不出现在任何出站载荷/日志/状态账(逐字替换 + 打码)。
- **出站脱敏**:见上节四道,上报前必过;SLS 端拿不到明文凭据。
- **失败不上抛**:插件边界外永远干净,host 不被拖垮。
- **endpoint 仅 http(s)**,建议 https 或内网/VPC 入口;不做证书钉扎(与仓内其他出站插件同口径)。
- **运行期写盘**仅 `<stateDir>/sls-shipper.json`(计数账),不碰其他路径。

## 完整可复制配置示例(凭据零明文)

`sign` 模式(推荐):

```json
{
  "module": "<stateDir>/plugins/sls-shipper.ts",
  "name": "sls-shipper",
  "enabled": true,
  "permissions": ["events", "cron"],
  "config": {
    "project": "cospi-prod",
    "logstore": "cospi-events",
    "region": "cn-hangzhou",
    "topic": "cospi",
    "events": ["ticket.created", "stage.changed"],
    "batch_max": 50,
    "flush_interval_s": 30
  }
}
```

凭据不进 config:`cospi env set sls-shipper:SLS_ACCESS_KEY_ID <值>`、`cospi env set sls-shipper:SLS_ACCESS_KEY_SECRET <值>`。

`webtracking` 免签模式(需先开 Web Tracking,见限制):

```json
{
  "module": "<stateDir>/plugins/sls-shipper.ts",
  "name": "sls-shipper",
  "enabled": true,
  "permissions": ["events", "cron"],
  "config": {
    "project": "cospi-prod",
    "logstore": "cospi-events",
    "region": "cn-hangzhou",
    "mode": "webtracking",
    "batch_max": 50,
    "flush_interval_s": 30
  }
}
```

显式入口(内网/VPC/自建 mock):

```json
{
  "module": "<stateDir>/plugins/sls-shipper.ts",
  "name": "sls-shipper",
  "enabled": true,
  "permissions": ["events", "cron"],
  "config": {
    "project": "cospi-prod",
    "logstore": "cospi-events",
    "endpoint": "https://cospi-prod.cn-hangzhou.log.aliyuncs.com"
  }
}
```

凭据同上:`cospi env set sls-shipper:SLS_ACCESS_KEY_ID <值>` / `SLS_ACCESS_KEY_SECRET`。

## 测试

```bash
node plugins/sls-shipper/test.mjs
# → 全部通过
```

零网络、假时钟、确定性:mock HTTP 端点验请求形(URL/鉴权头/Content-MD5/签名/批量 protobuf body)、脱敏零明文、失败退避与丢弃计数、攒批阈值触发,另覆盖配置硬闸 fail-fast、webtracking 形态、缓冲上限、事件白名单。
