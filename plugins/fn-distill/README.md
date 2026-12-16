# fn-distill

从高频重复工作提炼固化函数草稿(marketplace issue #13):cron 扫描 `<stateDir>/archive/` 归档(JSONL/日志,直接 fs 读,产物形态同 [archive](../archive/README.md)),把**同类工单标题/同类临时脚本**关键词聚类出的重复确定性操作固化成 `functions/<name>/{index.js,function.json}` 草稿交人工审批。**绝不自动 deploy**——草稿状态 `draft`,须人确认后才 `cospi fn deploy`;已有函数目录绝不覆盖;明文密钥/内网地址命中即 fail-closed 拒绝产出。对标 skill-distill(Skill=提示词资产的提炼)的 Function(代码资产)侧。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `cron` | `api.every` | 周期扫描归档、聚类提炼(缺省 1 小时一轮) |
| `submit` | `api.submit` | 草稿生成后的回执链通知(仿 skill-distill 风格;`notify:false` 时不用该面) |

`api.log` / `api.redact` / `api.stateDir` 不需声明。声明=使用,最小授权。零网络面(不出站,无 fetch 注入面)。

## 配置说明(逐项)

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `functions_dir` | | 草稿函数目录,缺省 `./functions`(相对路径按 `api.stateDir` 解析=项目函数目录,`cospi fn list` 可见);绝对路径原样 |
| `min_occurrences` | | 同类模式出现多少次才提炼(阈值),缺省 3 |
| `window_days` | | 识别窗口(天),只计窗口内的归档记录,缺省 7 |
| `interval_s` | | 扫描节拍(秒),缺省 3600 |
| `max_drafts` | | 每批最多产出草稿数,缺省 3(剩余下批续提,不丢弃) |
| `timeout_ms` | | 草稿 `function.json` 的 `timeoutMs`,缺省 30000(夹到 1..600000) |
| `notify` | | 草稿生成后回推通知,缺省 true(`false`=不发,零回推) |
| `channel` | | 回推渠道名(`<adapter>:<target>` 约定里的 adapter);缺省 `cron:fn-distill` |
| `target` | | 回推目标(群/会话 id);给定时渠道拼成 `<channel ?? web>:<target>` |
| `alias` | | 回推派单别名,缺省 worker |

## 所需 env:VAR

无。本插件不出站、不持任何凭据;`function.json` 草稿也不含任何凭据字段(输入全走 `inputSchema`)。

## 行为契约

- **识别**:逐记录抽「标题信号」(`title` 字段,`subject` 兜底)与「脚本信号」(`code`/`script` 字段 + 文本里的围栏代码块),按关键词(小写、剥离引号字面量——参数差异不分裂聚类)去重排序拼 slug 聚类。每记录一次出现:有标题按标题聚类(其脚本作证据),无标题按脚本逐条聚类,再无按 `subject` 兜底。窗口 `window_days`、阈值 `min_occurrences` 可配,窗口外记录不计数。
- **提炼**:草稿 `<functions_dir>/<name>/`——`name`=ASCII 关键词 + slug 摘要(`generate-notes-release-<hash>`;纯中文主题退化 `op-<hash>`,同 slug 恒同名)。`index.js` 把代表脚本(聚类内众数,平手取字典序小)固化为 `module.exports = async (args) => {…}`;`function.json` 带 `description`(主题/窗口内次数)、`inputSchema`(自脚本 `args` 引用推导)、最小 `allowHosts`(仅代码里观测到的公网 host,无出站证据=空=零外呼)、合理 `timeoutMs`(缺省 30s)与 `maxArtifactBytes`(≈4× 代码字节,16KiB..1MiB)。
- **人工审批**:只写草稿 + 状态 `draft`,不触碰任何 deploy 面(无 runner 注册/副作用/触发器);已有函数目录不覆盖(跳过 + 状态 `skipped-existing` 登记,目录内一个字节不动)。
- **状态与幂等**:状态文件 `<functions_dir>` 旁 `<name>.json`(`{plugin,name,slug,status,reason?,count,digest,window_days,ts,ticketId?}`),非本插件产物的状态文件不碰。`draft`/`skipped-existing` 为终态,窗口内重跑不重复产出、不重复回推;`blocked`/`no-code` 仅当证据指纹(全部样本的 ts+文本散列)变化才重试——污染样本老化出窗、干净样本占多数即可转正出草稿。
- **回推**:每批新草稿一张 `api.submit` 回执票(草稿路径 + 审核清单;无新草稿不发=幂等),ticketId 落回各状态文件(回执链);渠道 `<channel>:<target>` 约定同 self-review。
- **仅标题聚类**:重复主题无 JS 脚本证据时不产草稿(无可固化确定性操作,不造假代码),照常登记 `no-code` 并 `api.log` 说明;代表脚本非合法 JS 函数体(如 shell 命令串,函数沙箱无进程面)同理。

## 安全边界

- **出口脱敏**:生成代码/描述/回推文本一律 `api.redact(…).text` 后落盘/外发(引擎已知凭据名单:env_kv + 工程 .env)。
- **明文密钥 fail-closed**:形制规则(内联自 `@cospi/core` secrets.ts 唯一真源 issue#42/#64,勿另立清单)+ api.redact 已知名单命中 + 凭据字段明文(`key/token/secret/…` 非 `env:VAR` 引用)三层,命中即**拒绝产出草稿**、状态 `blocked`,`api.log` 只回规则名零回显——宁可不产草稿,不把凭据固化进函数资产。
- **内网地址不入草稿**:私网 IP(10/8、172.16/12、192.168/16、127/8、169.254/16)、loopback、单标签 host、`*.internal/*.intranet/*.local/*.lan/*.corp` 系域名命中即拒绝产出(同 fail-closed);`allowHosts` 只收公网 host。
- **不覆盖、不自动 deploy**:已有函数目录只登记不动手;草稿生成止步于 `draft`,部署永远是人的动作(`cospi fn deploy`)。生成的 `index.js` 只含代表脚本与入口包装,零宿主凭据。
- 零网络、零常驻缓存(每轮聚合完即弃);`onStop` 置停摆标志。

## 完整可复制配置示例

plugins.json 条目(config 全量,凭据零明文):

```json
{
  "module": "<stateDir>/plugins/fn-distill/index.ts",
  "name": "fn-distill",
  "enabled": true,
  "permissions": ["cron", "submit"],
  "config": {
    "functions_dir": "./functions",
    "min_occurrences": 3,
    "window_days": 7,
    "interval_s": 3600,
    "max_drafts": 3,
    "timeout_ms": 30000,
    "notify": true,
    "channel": "feishu",
    "target": "oc_xxx",
    "alias": "worker"
  }
}
```

只产草稿不回推(`submit` 面静默):

```json
{
  "module": "<stateDir>/plugins/fn-distill/index.ts",
  "name": "fn-distill",
  "enabled": true,
  "permissions": ["cron", "submit"],
  "config": { "min_occurrences": 5, "window_days": 14, "notify": false }
}
```

## 与主仓行为差异 / 已知边界

- `@cospi/core` 的 `findSecretText`/`hasInlineSecrets`/敏感判定内联为本文件同名单形制(市场插件运行时导入仅限 node: 内置);行为等价,命中只回规则名。
- 入口约定 `module.exports = async (args) => result`(平台中立 Runner 按 `run({code, args})` 调用);若目标 Runner 入口形制不同,人工审核阶段调整后再 deploy——草稿本来就要人审。
- 聚类是关键词共现口径(词序无关):参数字面量差异不分裂聚类,但样本措辞大改会另起主题;后置可与 skill-distill 共享频率统计源,避免重复计算。
- 代表脚本=众数:少数派脚本变体不进草稿,审核时按需人工合并。
