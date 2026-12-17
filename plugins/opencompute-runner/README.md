# opencompute-runner

L2 Runner 插件(cospi#64 Runner 协议):对接 **OpenCompute 算力/函数平台**。
- `ephemeral` 档:一次性脚本执行(`POST /tasks`,sync 一次 HTTP 等结果 / async 提交后轮询);
- `deployed` 档:固化函数生命周期 `deploy` / `invoke` / `remove`(`POST /functions` 面)。

内核现仅消费 `health`/`run`(Router 的 `remote_exec` 工具、`cospi runner` / `cospi fn` CLI);
`deploy`/`invoke`/`remove` 为协议面,内核 #64 将消费。provider 注册名 **`opencompute`**,
`capabilities: ["ephemeral", "deployed"]` 字面声明(能力档由内核 `pickRunner` 消费)。

## 配置(plugins.json 条目,凭据不进 config)

```json
{
  "module": "<stateDir>/plugins/opencompute-runner/index.ts",
  "name": "opencompute-runner",
  "enabled": true,
  "permissions": ["exec"],
  "config": {
    "endpoint": "https://opencompute.example.com",
    "mode": "async",
    "timeout_s": 60,
    "default_allow_hosts": ["api.github.com"]
  }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `endpoint` | ✓ | 平台接入点(仅 http/https;尾斜杠自动剥) |
| `mode` | ✗ | `"sync"`(默认,一次 HTTP 等结果)/ `"async"`(提交后轮询 `GET /tasks/:id`,长任务不吊在 HTTP 连接上) |
| `timeout_s` | ✗ | 单次 `run` 缺省预算秒(`1..300`,默认 60);调用方 `timeoutMs` 优先 |
| `default_allow_hosts` | ✗ | 函数未声明 `allowHosts` 时的运维兜底白名单(缺省空=零外呼) |
| `fetch` | ✗ | 网络注入面(单测零网络);缺省 `globalThis.fetch` |

## 所需环境变量(`cospi env set <插件名>:<KEY>`)

- `OPENCOMPUTE_TOKEN` —— 平台 Bearer 令牌(必填,缺失装载即拒 fail-closed)。
  供给:`cospi env set opencompute-runner:OPENCOMPUTE_TOKEN <值>`。

`marketplace.json` 登记(name/description/permissions 最小化,`sha256` 由集成方 `node tools/validate.mjs --sha` 产出)由集成方完成。

## Runner 协议面(与实现一一对应)

```ts
provider.name            // "opencompute"
provider.capabilities    // ["ephemeral", "deployed"]
provider.health()        // GET  /health
provider.run({code, args?, timeoutMs?})                  // POST /tasks(sync)| /tasks?async=1 + 轮询(async)
provider.deploy(fn)      // POST /functions               → {id, version, endpoint?}
provider.invoke(name, args, {timeoutMs?})                // POST /functions/:name/invoke → ExecRunResult
provider.remove(name)    // DELETE /functions/:name
```

预算语义:`timeoutMs`(缺省 `timeout_s·1000`)是 `run()` **全程**预算(提交+轮询),请求超时全走
`AbortSignal.timeout(budget)`;async 轮询间隔 1s,预算耗尽仍 running → `{ok:false, error:"… still running …"}`。

## 线协议假设(⚠ 无权威公开规范,联调时按此校准)

2026-12 检索结论:Factory OpenCompute 是沙箱编排器(无公开代码执行 API,经客户经理开通);
open-compute.dev 是 Cloudflare 兼容平台(管理面 `/client/v4`,无 /tasks·/functions 语义);
Nebulai OpenCompute 是 DePIN 算力网(无函数执行 REST 面)。**故以下线协议为本插件的显式假设**,
实现与假设一一对应;真机联调若形状不同,只需校准本表与 `index.ts` 的 `req`/映射两处。

| # | 请求 | 响应 | 插件行为 |
| --- | --- | --- | --- |
| 1 | 全部请求头 `Authorization: Bearer <token>`、`content-type: application/json` | `401 {"error":"unauthorized"}` | `{ok:false, error:"… (HTTP 401)"}` / deploy·remove 抛错 |
| 2 | `GET /health` | `200 {"ok":true,"runtime":"…"}`(或 `{"ok":false,"error":…}`) | `health()` → `{ok, detail}` |
| 3 | `POST /tasks {"code","args"}` | `201 {"id","status":"done","result","logs","duration_ms"}` 或 `{"id","status":"failed","error","logs"}` | `run()` → `{ok:true, output:JSON.stringify(result), logs}` / `{ok:false, error, logs}` |
| 4 | `POST /tasks?async=1 {"code","args"}` | `202 {"id","status":"running"}` | 记 id 进入轮询;`status` 直接终态则容错按终态映射 |
| 5 | `GET /tasks/:id` | `{"id","status":"running"\|"done"\|"failed","result","logs","error"}`(`result`/`logs` 允许为 JSON 串列,D1 行形态) | 1s 间隔轮询至终态;串列/对象两形制容忍映射 |
| 6 | `POST /functions {name,version,entry,runtime,runner?,description?,inputSchema?,allowHosts,timeoutMs,maxArtifactBytes,triggers?,code}` | `201 {"id","version","endpoint?"}` | `deploy()` → `DeployResult`;非 2xx `{error}` 抛错 |
| 7 | `POST /functions/:name/invoke {"args"}` | `200 {"id","status":"done"\|"failed","result","logs","error","duration_ms"}`(兼容 `{"ok",…}` 形体) | `invoke()` → `ExecRunResult` |
| 8 | `DELETE /functions/:name` | `2xx`;`404 {"error":"no such function"}` | `remove()`;非 2xx 抛错 |
| 9 | 错误体统一 `{"error":"…"}`;网络层异常(fetch throw / `TimeoutError` / `AbortError`) | — | 映射 `{ok:false, error:"… runner unreachable: …"}` / `"… run timed out after Nms"` |

## 安全边界(全部 fail-closed)

- **凭据零注入**:宿主明文凭据绝不进沙箱代码与请求体,只随 `Authorization` 头;凭据经
  `api.env.require("OPENCOMPUTE_TOKEN")`(`cospi env set opencompute-runner:OPENCOMPUTE_TOKEN <值>`),
  config 不写凭据字段,缺失装载即拒。插件自身 `api.log` 零 token 明文。
- **明文密钥检测**:`FunctionSpec` 字段与入口 `code` 在 `deploy` 前扫描(规则与内核
  `core/src/secrets.ts` issue#42/#64 同形:`sk-`/`AKIA`/`gh[pousr]_`/`xox[baprs]-`/私钥块/
  `Bearer <token>`/引号密钥/连接串/`.env` 赋值 + 凭据字段非 `env:` 引用);命中即拒 deploy 并
  `api.log`,报错只回规则名,**零回显字段值**。
- **allowHosts 显式白名单**:缺省空=零外呼(函数未声明时取配置 `default_allow_hosts`,再缺省空);
  形制硬闸 `^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$`,禁 scheme/路径/`..`/空格(路径穿越拒)。
- **资源上限越界拒**:`timeoutMs` 整数 `1..600000`、`maxArtifactBytes` 整数 `1..8MB`、
  `code` 非空且 ≤32KB;函数名扁平名 `[a-z0-9][a-z0-9._-]{0,63}`,entry 禁 `..` 与绝对路径。
- **超时面**:请求超时全走 `AbortSignal.timeout`,失败按 `TimeoutError`/`AbortError` 映射;
  `onStop` 清轮询计时器句柄,在途轮询即刻干净收尾。

## 测试(零网络)

```sh
node plugins/opencompute-runner/test.mjs   # 从仓库根跑,fetch 全注入,零网络
```

覆盖:装载注册/配置硬闸、health 成功失败、run sync 成功失败与错误格式映射(400/401/畸形/网络)、
run async 提交+轮询终态(D1 行列映射)/失败/预算超时、deploy→invoke→remove 全生命周期、
安全硬闸(明文密钥/allowHosts/越界/路径穿越全拒)、AbortSignal 真超时、凭据零泄漏审计、onStop。
