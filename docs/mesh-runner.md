# mesh-runner:agent-mesh ↔ L2 Runner 插件层桥接(issue #18)

在**插件层**把 agent-mesh(marketplace#5 主从协同)与 cospi#64 L2 Runner 协议桥接,零内核改动:

- **主节点(Hub)** 把通告 `runner_caps` 的在线从节点注册为标准 `RunnerProvider`:`mesh:<node_id>`(直达)
  与 `mesh-tag:<tag>`(标签路由虚拟 Runner),`health()` 反映心跳活跃态 + 能力档;`run/deploy/invoke/remove`
  封装 `fn.run / fn.deploy / fn.invoke / fn.remove` 信封经 SSE 下发,等 `fn.result` 回执。
  内核经 `runFunction` / `cospi fn` 调用这些标准 Runner 时自动写 `usage_ledger(transport=runner)`
  与 `domain_events`,无需内核改动。
- **从节点(Node)** 收到 `fn.*` 信封**不自建沙箱**,经插件 v2 `requires`/`provides`(`api.deps`)取本机
  RunnerProvider 委托执行;本地主权开关 fail-closed,拿不到 Runner 一律错误回执。

实现:`plugins/agent-mesh.ts`(Hub/Node 双模式);验收:`node test/mesh-runner.mjs`(零外网回环 + 真双进程)。

## 配置骨架(凭据一律 `env:` 引用,代码零明文)

Hub(`config.mode=hub`,既有字段外新增可选预算闸):

```json
{
  "module": "<stateDir>/plugins/agent-mesh.ts",
  "name": "agent-mesh-hub",
  "enabled": true,
  "permissions": ["http", "effect", "exec", "trigger", "events", "submit"],
  "config": {
    "mode": "hub",
    "heartbeat_s": 30,
    "max_hops": 3,
    "tag_runners": ["gpu", "corp-net"],
    "runner_limits": { "maxTimeoutMs": 60000, "maxCodeBytes": 32768 },
    "nodes": {
      "studio": { "token": "env:MESH_TOKEN_STUDIO", "allowed_tags": ["gpu", "corp-net"] }
    }
  }
}
```

- `tag_runners`:暴露为 `mesh-tag:<tag>` 的标签(缺省 = 全部 `runner_tags`;`[]` 关闭虚拟 Runner)。
- `runner_limits`:Hub 侧预算上限;实际预算 = `min(调用方 timeoutMs, 从节点通告上限, 本上限)`。

Node(`config.mode=node`,从节点接本机 Runner):

```json
{
  "module": "<stateDir>/plugins/agent-mesh.ts",
  "name": "agent-mesh-node",
  "enabled": true,
  "permissions": ["submit", "effect", "events", "cron"],
  "requires": ["local-runner"],  // 本机 Runner 插件的注册名(内核按注册名注入 api.deps)
  "config": {
    "mode": "node",
    "hub_url": "https://hub.internal:8443/v1/plugin/agent-mesh-hub",
    "token": "env:MESH_NODE_TOKEN",
    "tags": ["gpu"],
    "allow_persons": ["alice"],
    "runner_caps": ["ephemeral", "deployed"],
    "runner_limits": { "maxTimeoutMs": 60000, "maxCodeBytes": 32768 },
    "allow_remote_ephemeral": true,
    "allow_remote_deploy": false,
    "heartbeat_s": 30,
    "max_hops": 3
  }
}
```

- `runner_caps`:本机允许对外暴露的能力档(本地策略裁剪;缺省空 = 不通告、不接受任何远程 `fn.*`)。
  注册与心跳载荷携带 `runner_caps` / `runner_tags`(= `tags`)/ `runner_limits`,Hub 据此建 Runner。
- `allow_remote_ephemeral` / `allow_remote_deploy`:本地主权开关,见下节(缺省均 `false`)。

## deps facet 契约定稿(local-runner 侧按此接线)

1. **manifest 声明**:从节点插件登记行加 `"requires": ["<本机 Runner 插件注册名>"` `]`(与 `permissions` 同级,
   如 `local-runner`)。内核按拓扑序装载,被依赖方缺失/失败只连坐依赖方;**未安装本地 Runner 时不要声明该行**,
   此时远程 `fn.*` 一律 fail-closed 错误回执(绝不自建沙箱、绝不静默降级)。
2. **provides 形状**:本机 Runner 插件导出 `provides(): RunnerProvider`,即 cospi#64 协议形状
   (主仓同一形状的导出名是 `ExecProvider`/`RunnerCapability`(`packages/plugin/src/index.ts`),core 侧同形名 `RunnerLike`(`packages/core/src/functions.ts`);
   内核 `PluginHost.services` 键=插件**注册名**,`api.deps` 按 `requires` 到这张表里取值;本地 Runner 已按此接线,
   如 `local-runner` 的 `provides()` 返回本体并附 `{kind:"worker", provider:"local"}` 标注):

   ```ts
   interface RunnerProvider {
     capabilities: ("ephemeral" | "deployed")[]; // 缺省 ["ephemeral"]
     health(): Promise<{ ok: boolean; detail?: string }>;
     run(input: { code: string; args?: unknown; timeoutMs?: number }): Promise<{ ok: boolean; output?: string; logs?: string[]; error?: string }>;
     deploy?(fn: FunctionSpec): Promise<{ id: string; version: string; endpoint?: string }>; // 仅 deployed 档
     invoke?(name: string, args: unknown, opts?: { timeoutMs?: number }): Promise<ExecRunResult>;
     remove?(name: string): Promise<void>;
   }
   ```

   `provides()` 返回 RunnerProvider 本体或 `{ runner: RunnerProvider }` 包装,均收口。
3. **从节点取用四态**(agent-mesh 内部按序解析,命中即止;全部落空 → fail-closed 回执):
   ① `api.deps.reveal("l2-runner")`(facet-bus 显式取用);
   ② `api.deps.facets()` 映射(键 `l2-runner`)或 `[{ name, provides }]` 列表;
   ③ 内核实契约直键 `api.deps["<注册名>"]`(`requires` 名 → `provides()` 值);
   ④ 全量扫 `api.deps` values 形制匹配(注册名任意时兜底)。
   取到值后做形制校验(`run` 为必备;`deploy/invoke/remove` 按调用面逐个校验),不符 = fail-closed。
4. **运行时约定**:Runner 由从节点本机安装与裁剪(如 `local-runner` / `opencompute-runner` / 企业内网 FaaS);
   凭据只存从节点本地(`env:` 引用),绝不经信封上行。

## 信封与回执(mesh-runner 扩展)

| 方向 | kind | body | 说明 |
| ---- | ---- | ---- | ---- |
| Hub → Node | `fn.run` | `{ code, args, timeoutMs }` | 一次性脚本(ephemeral) |
| Hub → Node | `fn.deploy` | `{ fn: FunctionSpec }` | 固化函数部署(受 `allow_remote_deploy`) |
| Hub → Node | `fn.invoke` | `{ name, args, timeoutMs }` | 按名调用本地已部署函数(不受 deploy 闸) |
| Hub → Node | `fn.remove` | `{ name }` | 下线(受 `allow_remote_deploy`) |
| Node → Hub | `fn.result`(POST `/reply`) | `{ envelope_id, ok, output?, logs?, error?, result? }` | 回执;`result` = deploy 结果 |

- `hop_count` 由 Hub 以 1 起步(严格递增),从节点校验 `1 ≤ hop_count ≤ max_hops`,越界 fail-closed。
- fn 信封是**限期信封**:只投活跃 SSE 流,不进 outbox 重放(过期执行请求绝不跨重连重放)。
- 幂等:信封 seen 表 + 效果 `once` 键(`fn_result:<envelope_id>`),重复投递不重复执行/回执。

## 安全红线(全部 fail-closed + `api.log` 审计)

1. **从节点本地主权**:绝不因请求来自主节点而跳过本地策略。
   `allow_remote_ephemeral`(缺省 `false`)= 是否接受远程一次性代码注入(`fn.run`);
   `allow_remote_deploy`(缺省 `false`)= 是否接受远程 `fn.deploy` / `fn.remove`。高敏内网节点保持关闭,
   只接受已审核部署(本地落盘或 `node-sync` Git 分发)的函数,`fn.invoke` 直接调用它们。
2. **零凭据跨机传输 + 明文密钥检测双端闸**:主节点绝不把宿主 `env_kv`/token 放进信封;Hub 出站拒发、
   Node 入站拒收,检测 = `api.redact` 已知名单 + 特征规则(`sk-`/`AKIA`/`ghp_`/私钥块/连接串等),
   命中只回规则名,零回显原值。
3. **出口脱敏**:从节点回传 `output` / `logs` / `error` 一律先 `api.redact()`,回执零明文。
4. **防环与预算**:`hop_count` 严格递增受 `max_hops`(Hub 拒发 + Node 拒收双边界);超时预算取
   `min(主节点预算, 从节点上限)`,Hub 等待 = 预算 + 1s、从节点判负 = 预算 + 0.5s;代码与整封载荷
   按 UTF-8 字节(`Buffer.byteLength`)双端限额(默认 `max_code_bytes` 32768,载荷上限 `8 × max_code_bytes`)。
5. **统一观测与记账**:见下节。

## 记账(验收⑥:runner 调用形状)

Hub 侧每次 Runner 调用在 `<stateDir>/mesh-status.json` 落两类镜像行(字段与内核 `recordFnRun` 对齐):

- `runner_calls[]`(= `usage_ledger` 形状):`ts`、`envelope_id`、`node_id`、`name`(run=`ephemeral`,
  invoke/deploy/remove=函数名)、`runner`(`mesh:<node_id>` / `mesh-tag:<tag>`)、`source`(发起方节点 id)、
  `ok`、`ms`、`error?`,以及 `transport:"runner"`、`channel:"runner"`、`purpose:"function"`、
  `model_id:"fn:<name>"`、`model_class:"s"`、`status:"ok"|"error"`、`latency_ms`、`http_status:200|500`、`cost:0`。
- `runner_events[]`(= `domain_events` 形状):`fn.executed` / `fn.failed`(run/invoke)、`fn.deployed`、
  `fn.removed`,`subject=fn:<name>`,`data={ runner, source, ms, error }`。

内核侧无需插件配合:经 `runFunction` / `cospi fn` 调用 Hub 注册的标准 RunnerProvider 时,真实
`usage_ledger(transport=runner)` 与 `domain_events` 由内核自动落库(零内核改动,issue #18 验收⑤)。

## 验收对照(`node test/mesh-runner.mjs`,零外网)

1. 通告 `runner_caps` → `mesh:<node_id>` / `mesh-tag:<tag>` 注册,health = 心跳活跃 + caps;
2. `allow_remote_ephemeral=false` → `run()` fail-closed 拒;开启后结果/日志正确;
3. `allow_remote_deploy=false` → `deploy()` 拒、`invoke()` 调本地已部署函数成功;开启后 deploy→invoke→remove 全通;
4. 明文密钥代码/载荷、`hop_count` 超限/未递增、节点离线/超时、UTF-8 字节超限全部 fail-closed;
5. 回传 `output`/`logs`/`error` 零明文(`api.redact`);
6. `usage_ledger` / `domain_events` 记账字段正确(上节形状)。

另有真双进程用例(独立 Node 子进程跑从节点,loopback 注册/执行,结果回传自子进程 pid);
`node test/agent-mesh.mjs` 既有断言(协同链路六条)保持全绿。
