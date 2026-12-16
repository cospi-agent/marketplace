# cospi-runner(Cloudflare Worker)

L2 轻量算力面:模型写的 JS 在一次性 **Dynamic Worker** 沙箱里跑(独立隔离、零网络、零 env),
唯一能力面 `caps` 每次调用 RPC 回 loader 执行——宿主凭据永不进沙箱。D1 存任务与固化函数状态,R2 存制品。

本工程随 `plugins/cloudflare-runner/` 发布(L2 Runner 插件的服务端;主仓 `cf/runner` 迁出物),
与插件的 Runner 协议面(cospi#64)一一对应:`/health`、`/tasks`(ephemeral)、`/functions`(deployed)。

## 能力面(交给模型的接口契约)

```ts
const caps = {
  args: unknown,                       // submit 时传入的参数
  log(...v): void,                     // 收集到任务 logs(≤200 行)
  now(): number,
  fetchAllowed(url): Promise<{ status; text }>,  // 仅白名单 host;text ≤512KB
  store(name, data): Promise<void>,    // 制品写 R2(≤128KB/个,名 [A-Za-z0-9._-]{1,80})
};
```

代码体即 async 函数体,可 `await`、需 `return`(JSON 可序列化)。沙箱内 `globalThis.fetch` 直接 throw
(`globalOutbound: null`),外联只能走 `caps.fetchAllowed`。上限:code 32KB、墙钟 20s、CPU 5s。

## HTTP 面(cospi#64 Runner 协议)

| 路由 | 语义 |
| --- | --- |
| `GET /health` | 存活探测(免鉴权)→ `{ok:true, runtime:"code-mode"}` |
| `POST /tasks {code,args}` | ephemeral 同步执行 → `201 {id,status,result\|error,logs,duration_ms}`;`?async=1` → `202 {id,status:"running"}`,执行续在 `waitUntil`,轮询 `GET /tasks/:id` 读 D1 行 |
| `GET /tasks/:id` / `GET /tasks/:id/artifacts/:name` | 任务行(含 artifacts 清单)/ 制品回读 |
| `POST /functions` | 固化函数落库(清单+入口源码)→ `201 {id,version}`;形制/上限/CAP_HOSTS 越界 `400 {error}` |
| `POST /functions/:name/invoke {args}` | 固化函数执行 → 任务形体;实际外联白名单=函数 `allowHosts` ∩ 运维 `CAP_HOSTS` |
| `DELETE /functions/:name` | 固化函数下线 → `{ok:true}`(不存在 `404`) |

鉴权:除 `/health` 外一律 `Authorization: Bearer <RUNNER_TOKEN>`(定长逐字节比对)。
固化函数上限:`timeoutMs ≤ 20s`、`maxArtifactBytes ≤ 128KB`、`code ≤ 32KB`;`triggers` 存库不驱动。

## 部署(Cloudflare 免费额度即可)

```sh
npx wrangler login
npx wrangler d1 create cospi-runner          # 输出的 database_id 填回 wrangler.jsonc
npx wrangler r2 bucket create cospi-runner-artifacts
cd plugins/cloudflare-runner/cf-runner
npx wrangler secret put RUNNER_TOKEN            # 生成强随机串(主机侧 env:COSPI_CF_TOKEN 引用同值)
# 编辑 wrangler.jsonc vars.CAP_HOSTS(逗号分隔清单,默认 api.github.com)
npx wrangler d1 execute cospi-runner --remote --file schema.sql   # task + fn 两表
npx wrangler deploy
```

## 主机侧使用

插件侧(cospi 装载 `plugins/cloudflare-runner` 后):`cospi runner health` / `cospi runner list`、
`cospi fn run|deploy|invoke|remove`,Router 的 `remote_exec` 工具(provider=`cloudflare`)。
直接联调(不经插件)可用 cospi 主仓的 CLI/联调工具(`cospi cf health|submit|status|get`、
`node tools/cf-runner-test.mjs`,env:`COSPI_CF_URL`/`COSPI_CF_TOKEN`)。

## 本地(测试同款)

```sh
npx wrangler dev                            # 本地起 http://127.0.0.1:8787(插件 base 缺省即此)
node plugins/cloudflare-runner/test.mjs     # 插件零网络单测(fetch 注入,不起 wrangler)
```

## 安全边界

- **沙箱≠L1**:不受信代码(第三方来的)不上这里,走 quicksand VM;本面只做"额外算力"。
- 沙箱零网络、零 env:外联仅 `caps.fetchAllowed`,host 必须在能力清单(ephemeral=运维 `CAP_HOSTS`;
  固化函数=`allowHosts ∩ CAP_HOSTS`,部署时函数白名单超出 CAP_HOSTS 即拒,fail-closed 不静默缩窄)。
- 宿主凭据永不进沙箱/请求体,只随 `Authorization` 头;`RUNNER_TOKEN` 缺失时 `/tasks`、`/functions` 全 503。
- 制品单向 R2→主机回读;输入只随 submit(≤32KB code + args)。大文件面走 pi 工单(L0)。
- 队列语义=D1 状态行 + 同步执行(submit 即结果);并发排队(DO 队列)未做——免费额度下同步够用。

## 边界

- `triggers` 为协议面占位(存库),触发编排归内核;`endpoint` 字段不回(CF 无函数公网入口,invoke 走本面)。
- 单任务墙钟 20s(`MAX_TASK_MS`)、CPU 5s、code 32KB;更重的算力面是后续后端(容器池等)的活。
