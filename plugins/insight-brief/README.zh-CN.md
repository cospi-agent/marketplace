# insight-brief

周期挖掘简报(cospi#96 §4——**规则先行、AI 摘要随后**):确定性异常规则跑在 cospi 域事件流上(`api.onEvent`),到点(`api.every`)把命中攒成简报问题建**分析票**(`api.submit`,票面文本标记 `purpose: analysis`)交 executor agent 挖掘;agent 的报告挂票下回流(与 #87 全链同源),配了渠道就随回执链推 `<adapter>:<target>`。

分层照 [`sls-shipper`](../sls-shipper/):采集 → 规则 → 汇总 → 投递。四类确定性规则——预算异常、重复失败模式、effect 积压、时序异常——便宜、可解释、零模型成本;模型只在事后、在一张有全链单据(谁问的、基于什么数据)的票上跑。零第三方依赖。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `events` | `api.onEvent` | 订阅共享事件总线域事件,四类规则的唯一数据源 |
| `cron` | `api.every` | 汇总条件巡检 + 失败退避重试节拍(节拍持久化,重启不重跑) |
| `submit` | `api.submit` | 按收件人建分析票(报告回流与渠道回推走同一条回执链) |

声明=使用,逐项对账最小授权;无挂名项。无闸面:`api.log` / `api.redact` / `api.stateDir`。本插件**不注册渠道**(不声明 `channel` 权限)——渠道回推是它所建票的回执链行为。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `recipients` | | 收件人清单(分权裁剪的单位);给定则忽略 `user`/`channel`/`target`/`alias`/`admin` 简写 |
| `recipients[].user` | ✓(逐行) | 收件人 user id;简报票以该 user 建(建票归属=收件人) |
| `recipients[].admin` | | `true`=全量(他人命中按 user 分列 + 系统级命中);缺省 `false`=仅本人(不带他人数据,含聚合数字,fail-closed) |
| `recipients[].channel` | | 渠道 adapter(如 `feishu`);给了 `target` 则票的 channel 拼成 `"<channel>:<target>"`,报告随回执链推该渠道 |
| `recipients[].target` | | 渠道目标(群/会话 id);`channel`/`target` 都不给则不带渠道字段(报告只挂票/面板) |
| `recipients[].alias` | | 派单执行别名,缺省 `worker` |
| `user` | | 单收件人简写,缺省 `admin` |
| `channel` / `target` / `alias` / `admin` | | 同上各字段的单收件人简写(给了 `target` 时 `channel` 缺省 `web`) |
| `hour` | | 每天几点汇总(0-23,本地时区),缺省 `8`;与 `cron_s` 二选一 |
| `cron_s` | | 固定节拍汇总(秒);给定则忽略 `hour` |
| `tick_s` | | 巡检节拍(秒),缺省 `60`——判汇总条件 + 到期重试(粒度即节拍) |
| `skip_when_empty` | | `true`=无规则命中跳过本次(幂等标记照记);缺省 `false`=产最小简报照发 |
| `max_findings` | | 待汇总命中上限(超出丢最旧并计数),缺省 `200` |
| `rules.budget.window_s` | | 突刺窗口(秒),缺省 `600` |
| `rules.budget.spike_factor` | | 突刺系数:窗口成本 ≥ 系数 × 基线窗口,缺省 `3` |
| `rules.budget.min_cost` | | 突刺最低绝对额(小额高倍数不误报),缺省 `0.5` |
| `rules.budget.watermark_factor` | | 超水位系数:`used ≥ soft × 系数`,缺省 `1` |
| `rules.budget.events` | | 成本样本事件白名单,缺省 `["budget.soft"]` |
| `rules.failure.min_count` | | 同 kind 连续失败命中阈值,缺省 `3` |
| `rules.failure.events` | | 追加的失败事件类型(在下述内建之外) |
| `rules.backlog.queued_max` | | 入队未结算存量阈值,缺省 `10` |
| `rules.backlog.failed_max` | | 窗口失败数阈值,缺省 `5` |
| `rules.backlog.window_s` | | 失败计数窗口(秒),缺省 `3600` |
| `rules.backlog.queued_events` | | 入队事件类型,缺省 `["ticket.created","trigger.enqueued"]` |
| `rules.backlog.settle_events` | | 结算事件类型(另加终态 `stage.changed`),缺省 `["worker-report","exec.reported","report.delivered"]` |
| `rules.timing.late_s` | | 迟到界(秒):`now − ts` 超过即迟到,缺省 `300` |
| `rules.timing.reorder_grace_s` | | 乱序容差(秒),缺省 `60` |
| `rules.timing.min_count` | | 迟到/乱序计数命中阈值,缺省 `3` |
| `dispatch.max_retries` | | 单次简报建票最大重试次数,缺省 `5`(0..20) |
| `dispatch.retry_base_s` | | 退避基数(秒),缺省 `30`(第 n 次重试等 `base×2^(n-1)`) |
| `dispatch.retry_max_s` | | 退避封顶(秒),缺省 `600` |
| `now` | | 测试注入时钟(毫秒 epoch),缺省 `Date.now` |

全部数值字段装载即硬闸(fail-closed:类型/范围不对 = 拒绝装载)。

## 所需 env:VAR

无。本插件没有凭据类配置;事件载荷里可能带凭据的内容一律经 `api.redact` 才进简报(见下)。

## 行为契约

### 四类确定性规则(事件面口径)

每条事件归一成 `{ts, type, subject, data}` 并按 user 归桶:`subject` `user:<u>` 或 `data.user`,否则 `system` 桶。命中里的每个数字都来自真实事件字段。

1. **`budget.anomaly` 预算异常**(按 user;成本样本取 `rules.budget.events`,缺省 `budget.soft`):
   *成本样本*——`data.cost`/`data.amount` 记增量;`data.used` 是当日累计,与上一采样差分(首采样与计数重置按从 0 起算,即计全额)。
   - `spike`(成本突刺):近 `window_s` 成本合计 ≥ `spike_factor` × 基线窗口合计 **且** ≥ `min_cost`;基线窗口无成本样本不判突刺(孤样本不算异常);
   - `over_watermark`(超水位):`data.used ≥ data.soft × watermark_factor`(`budget.soft` 软水位越线)。
2. **`repeat.failure` 重复失败**(按 kind × user 桶;`kind` = `data.kind ?? type`):
   失败=`stage.changed` 且 `stage=failed`、`worker-report`/`exec.reported` 且 `ok=false`、`report.deliver_failed`、`exec.abandoned`、`human.timeout`,以及 `rules.failure.events`。连续计数达 `min_count` ⇒ 命中并清零(防轰炸);同 kind 成功(`ok=true`、`report.delivered`、`stage.changed` 到 `ready`/`ended`)清零;不同 kind 不合并、不互相打断。
3. **`effect.backlog` effect 积压**(system 桶;effect 队列无域事件直读面,用事件面等价口径):
   - `queued`(积压):存量 = 入队事件(`rules.backlog.queued_events`)− 结算事件(`rules.backlog.settle_events`,另加终态 `stage.changed` `ended`/`failed`),下限 0;向上越 `queued_max` 命中一次(回落后重新武装,不重复轰炸);
   - `failed`:`window_s` 内失败事件数 ≥ `failed_max` ⇒ 命中并清零。
4. **`timing.anomaly` 时序异常**(按 user 桶):*迟到*=`now − ts > late_s`;*乱序*=事件时间戳相对同桶上一条回退超过 `reorder_grace_s`。计数达 `min_count` ⇒ 命中并清零。

### 简报票与报告回流

到点(hour 模式=目标小时的首个 tick、当日一次;`cron_s` 模式=距上一批 `tick_s` 节拍)把待汇总命中 + 数据面摘要(事件流自算的分桶事件/失败/成本/迟到计数,统计窗自上次汇总)冻结成批,**按收件人各建一票**:

- 文本:`purpose: analysis` 标记行、窗口、挖掘任务、带真实数字的规则命中、数据面摘要、可见性口径;
- `user`=收件人,`alias`=`alias ?? "worker"`,配了渠道才带 `channel="<adapter>:<target>"`;
- executor agent 挖掘,报告挂票下回流(#87 全链同源);配了渠道则随回执链推渠道。

重试始终投**同一份冻结文本**,重试不可能开出内容不同的重复票;在途批次之上不叠批。

### 分权裁剪(按收件人,#77/#96 §2)

命中与统计按 user 桶归属、**绝不跨桶求和**——简报里没有任何跨用户合计。`admin: false` 的收件人只见本人桶的命中与统计(无他人数据,连聚合数字也不带);`admin: true` 见全量,他人的数字按 user 分列展示。系统级命中(effect 积压)只进 admin 简报。插件侧只收事件流自己算,不读他人数据面。

### 幂等、退避与状态账

- hour 模式:本地 `hour` + `last_run_date` ⇒ 每日至多一批;`cron_s` 模式:距上一批的节拍。`skip_when_empty` 跳过也照记幂等标记。
- 建票失败 ⇒ 指数退避(`retry_base_s×2^(n-1)` 封顶 `retry_max_s`),满 `max_retries` 丢弃该收件人的简报并计数。`api.onEvent` 与定时任务全 `try/catch`:**绝不 throw 出插件边界**,错误报因不报值。
- 状态账 `<stateDir>/insight-brief.json`:`sent` / `dropped` / `overflow`、已建票 id(近 50 张,挖掘有单据)、待汇总命中(≤ `max_findings`)、在途批次;坏文件/无文件=零账重建。计数器重启归零,命中落盘。

## 安全边界

- **脱敏单一收口**:命中摘要、整张简报、每条日志出门前一律过 `api.redact`(`vault.redact` 是唯一收口,不另立打码清单)。事件载荷可能带凭据,明文绝不进票、绝不进日志。
- **可见性随行**:简报文本在提交前按收件人裁剪;全程零跨用户聚合;票面可见性保持缺省 `owner`,收件人没点名的渠道绝不广播。
- **配置 fail-closed**:`hour`/`cron_s`/阈值/收件人行不合法即拒绝装载,没有「配置不对就跳过检查」的路。
- **零依赖、零网络**:只用 `node:` 内置;不 fetch、不起子进程、不动态执行代码;写盘限于 `api.stateDir`。
- **零明文凭据**:本插件没有任何凭据类配置字段;README 示例零真实主机/账号/令牌。

## 完整可复制配置示例

plugins.json 条目(市场安装器会自动写进 `<stateDir>/plugins.json`;手装照抄):

```json
{
  "module": "<stateDir>/plugins/insight-brief/index.ts",
  "name": "insight-brief",
  "enabled": true,
  "permissions": ["events", "cron", "submit"],
  "config": {
    "recipients": [
      { "user": "alice", "admin": true, "channel": "feishu", "target": "oc_xxx" },
      { "user": "bob", "channel": "feishu", "target": "oc_yyy" }
    ],
    "hour": 8,
    "rules": {
      "budget": { "window_s": 600, "spike_factor": 3, "min_cost": 0.5 },
      "failure": { "min_count": 3 },
      "backlog": { "queued_max": 10, "failed_max": 5 },
      "timing": { "late_s": 300 }
    }
  }
}
```

单收件人简写 + 固定节拍 + 空窗跳过的变体:

```json
{
  "module": "<stateDir>/plugins/insight-brief/index.ts",
  "name": "insight-brief",
  "enabled": true,
  "permissions": ["events", "cron", "submit"],
  "config": {
    "user": "alice",
    "admin": true,
    "cron_s": 86400,
    "skip_when_empty": true
  }
}
```
