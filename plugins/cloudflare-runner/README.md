# cloudflare-runner

L2 Runner 插件(cospi#64 Runner 协议):由主仓 `plugins/cfworker.ts` + `cf/runner/**` **迁移升级**,
对接 Cloudflare Workers runner(Code Mode 沙箱;服务端工程随包 `cf-runner/`,wrangler 部署)。
- `ephemeral` 档:一次性脚本执行(`POST /tasks`;`mode:"async"` 走 `POST /tasks?async=1` → 202 后
  轮询 `GET /tasks/:id`,任务状态持久在 D1,轮询零成本);
- `deployed` 档:固化函数生命周期 `deploy` / `invoke` / `remove`(`POST /functions` 面,服务端同工程补齐)。

内核现仅消费 `health`/`run`;`deploy`/`invoke`/`remove` 为协议面,内核 #64 将消费。
provider 注册名 **`cloudflare`**(主仓旧内置注册名为 `cf`,并存期互不覆盖——`ExecRegistry` 重名即拒),
`capabilities: ["ephemeral", "deployed"]` 字面声明。

## 配置(plugins.json 条目,凭据不进 config)

```json
{
  "module": "<stateDir>/plugins/cloudflare-runner/index.ts",
  "name": "cloudflare-runner",
  "enabled": true,
  "permissions": ["exec"],
  "config": {
    "base": "https://cospi-runner.example.workers.dev",
    "mode": "async",
    "timeout_s": 60,
    "default_allow_hosts": ["api.github.com"]
  }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `base` | ✗ | cf-runner 基址(缺省 `http://127.0.0.1:8787`,即 `wrangler dev` 本地) |
| `mode` | ✗ | `"sync"`(默认)/ `"async"`(提交后轮询 `GET /tasks/:id`) |
| `timeout_s` | ✗ | 单次 `run` 缺省预算秒(`1..300`,默认 60);调用方 `timeoutMs` 优先 |
| `default_allow_hosts` | ✗ | 函数未声明 `allowHosts` 时的运维兜底白名单(缺省空=零外呼) |
| `fetch` | ✗ | 网络注入面(单测零网络);缺省 `globalThis.fetch` |

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

- `COSPI_CF_TOKEN` —— `RUNNER_TOKEN` 同值 bearer 令牌(统一命名,替代旧 `cfworker` 习惯;
  必填,缺失装载即拒 fail-closed)。供给:`cospi env set cloudflare-runner:COSPI_CF_TOKEN <值>`。

与主仓旧 `cfworker` 配置的差异(迁移升级,平滑点):凭据不进 config,`cospi env set`
供给 `COSPI_CF_TOKEN`;`poll_timeout_s` 移除(预算统一为 `timeoutMs`/`timeout_s` **全程**总预算);
`mode` 语义不变。`marketplace.json` 登记由集成方完成。

## Runner 协议面(与 cf-runner 线协议一一对应)

| 方法 | 请求 | 响应 |
| --- | --- | --- |
| `health()` | `GET /health` | `{ok:true, runtime:"code-mode"}` |
| `run()`(sync) | `POST /tasks {"code","args"}` | `201 {id,status:"done"\|"failed",result,logs,error,duration_ms}` |
| `run()`(async) | `POST /tasks?async=1` → 202;轮询 `GET /tasks/:id` | D1 行(`result`/`logs` 为 **JSON 串列**,与 sync 响应体对象形态不同,插件统一映射回 `ExecRunResult`) |
| `deploy(fn)` | `POST /functions`(FunctionSpec+code) | `201 {id,version}` |
| `invoke(name,args)` | `POST /functions/:name/invoke {"args"}` | `{id,status,result\|error,logs,duration_ms}`(任务形体) |
| `remove(name)` | `DELETE /functions/:name` | `{ok:true}` |

预算语义:`timeoutMs`(缺省 `timeout_s·1000`)是 `run()` 全程预算,请求超时走 `AbortSignal.timeout`;
async 轮询 1s 间隔,预算耗尽仍 running → `{ok:false, error:"… still running …"}`。

## deployed 档支持边界(cf-runner 真上限,越界拒不静默降级)

固化函数清单遵循 cospi#64 `function.json` 契约(`name/version/entry/runtime/description/inputSchema/
allowHosts/timeoutMs/maxArtifactBytes/triggers` + 入口源码);受 Cloudflare 沙箱真上限约束:

| 约束 | 值 | 来源 |
| --- | --- | --- |
| `timeoutMs` | `1..20000` | `MAX_TASK_MS`(workerd 墙钟) |
| `maxArtifactBytes` | `1..131072` | `MAX_STORE_BYTES`(单制品 R2) |
| `code` | 非空 ≤32KB | `MAX_CODE_BYTES`(Dynamic Worker 模块) |
| `triggers` | 协议面存库,**不驱动** | 触发编排归内核,cf-runner 只管固化+执行 |

`allowHosts` 双层:插件形制硬闸(`^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$`,禁 scheme/路径/`..`)→
服务端再验函数白名单 ⊆ 运维 `CAP_HOSTS`(超出即拒);执行期实际白名单=函数 `allowHosts` ∩ `CAP_HOSTS`。

## 服务端部署(cf-runner/,Cloudflare 免费额度即可)

完整手册见 [`cf-runner/README.md`](cf-runner/README.md);核心步骤:

```sh
npx wrangler login
npx wrangler d1 create cospi-runner           # database_id 填回 cf-runner/wrangler.jsonc
npx wrangler r2 bucket create cospi-runner-artifacts
cd plugins/cloudflare-runner/cf-runner
npx wrangler secret put RUNNER_TOKEN          # 强随机串;主机侧经 cospi env set cloudflare-runner:COSPI_CF_TOKEN <值> 供给同值
# 编辑 wrangler.jsonc vars.CAP_HOSTS:逗号分隔外联 host 白名单(硬上限,默认 api.github.com)
npx wrangler d1 execute cospi-runner --remote --file schema.sql   # task + fn 两表
npx wrangler deploy
```

## 安全边界(全部 fail-closed)

- **沙箱零网络**:模型代码进一次性 Dynamic Worker(`globalOutbound: null`、零 env),唯一能力面
  `caps`(`log`/`now`/`fetchAllowed`/`store`)每次调用 RPC 回 loader;宿主凭据**永不进沙箱**。
- **外联双层白名单**:ephemeral 走运维 `CAP_HOSTS`;固化函数走 `allowHosts ∩ CAP_HOSTS`;
  制品单向 R2→主机回读(≤128KB/个,名 `[A-Za-z0-9._-]{1,80}`)。
- **凭据零注入**:token 只随 `Authorization` 头(定长比对验鉴权),请求体/沙箱输入/`api.log` 零明文;
  凭据经 `api.env.require("COSPI_CF_TOKEN")`(`cospi env set cloudflare-runner:COSPI_CF_TOKEN <值>`),config 不写凭据字段,缺失装载即拒。
- **明文密钥检测**:`FunctionSpec`/入口 `code` 在 `deploy` 前扫描(与内核 `core/src/secrets.ts`
  issue#42/#64 同形),命中拒 deploy 并 `api.log`,零回显;function.json/函数代码禁明文密钥。
- **上限越界拒**:`timeoutMs`/`maxArtifactBytes`/`code`/函数名/entry 形制越界一律拒(见上表)。

## 测试(零网络)

```sh
node plugins/cloudflare-runner/test.mjs   # 从仓库根跑,fetch 全注入,零网络
```

覆盖:装载注册/配置硬闸、health 成功失败、run sync 成功失败与错误格式映射、run async 提交+轮询
终态(D1 行列映射)/失败/预算超时、deploy→invoke→remove 全生命周期、安全硬闸(明文密钥/allowHosts/
CF 真上限/路径穿越全拒)、AbortSignal 真超时、凭据零泄漏审计、onStop。
