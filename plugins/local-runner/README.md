# local-runner

L2 Runner 插件(cospi#64 Runner 协议):**本机零外部服务**的轻量代码沙箱与固化函数层。
- `ephemeral` 档:受限 Node 子进程执行 JS 片段(容器 docker/podman 可用时优先,`--network=none` 强隔离);
- `deployed` 档:固化函数生命周期 `deploy` / `invoke` / `remove`(持久化 `functions_dir`,invoke 每次拉起新子进程)。

内核现仅消费 `health`/`run`(Router 的 `remote_exec` 工具、`cospi runner` / `cospi fn` CLI);
`deploy`/`invoke`/`remove` 为协议面,内核 #64 消费。provider 注册名 **`local`**,
`capabilities: ["ephemeral", "deployed"]` 字面声明(能力档由内核 `pickRunner` 消费)。

## 配置(plugins.json 条目,零凭据)

```json
{
  "module": "<stateDir>/plugins/local-runner/index.ts",
  "name": "local-runner",
  "enabled": true,
  "permissions": ["exec"],
  "config": {
    "mode": "auto",
    "timeout_s": 60
  }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `mode` | ✗ | `"auto"`(默认:容器运行时可用则优先容器,否则回退 node)/ `"node"`(受限子进程)/ `"container"`(强制容器;docker/podman 不可用**装载即拒**,不静默回退) |
| `functions_dir` | ✗ | 固化函数持久化目录(缺省 `<stateDir>/functions`,即内核 functions/ 资产层;相对路径按 `stateDir` 解析) |
| `timeout_s` | ✗ | `run`/`invoke` 缺省预算秒(`1..600`,默认 60);调用方 `timeoutMs` 优先 |
| `container_image` | ✗ | 容器镜像(缺省 `node:24-alpine`;首次容器执行需镜像可拉取或已存在) |
| `fetch` | ✗ | 网络注入面(单测零网络);缺省 `globalThis.fetch` |

- **权限**:`permissions: ["exec"]` 一项——仅用于 `api.exec` 注册 RunnerProvider(`api.log`/`api.onStop`/`api.stateDir`/`api.redact` 无权限闸)。
- **env:VAR**:本插件零凭据字段,不涉 `env:` 引用;将来若引入凭据一律 `"env:VAR"` 登记、代码零明文。

`marketplace.json` 登记(name/description/permissions 最小化,`sha256` 由集成方 `node tools/validate.mjs --sha` 产出)由集成方完成。

## Runner 协议面(与实现一一对应)

```ts
provider.name            // "local"
provider.capabilities    // ["ephemeral", "deployed"]
provider.health()        // 实时探活(node --version / docker·podman info)→ {ok, detail:"mode=…"}
provider.run({code, args?, timeoutMs?})   // 受限子进程执行片段 → ExecRunResult
provider.deploy(fn)      // 持久化 functions_dir/<name>/{function.json, <entry>} → {id, version}
provider.invoke(name, args, {timeoutMs?}) // 每次拉起新子进程(进程间隔离)→ ExecRunResult
provider.remove(name)    // 删除 functions_dir/<name>(不存在/名非法 → 抛错)
```

预算语义:`timeoutMs`(run 缺省 `timeout_s·1000`,invoke 缺省清单 `timeoutMs`)是**全程**预算;
超时 SIGTERM 杀进程,500ms 后 SIGKILL 兜底(容器模式另 best-effort `rm -f` 清残留);
`onStop` 杀全部在途子进程并让在途调用即刻收尾。

## 代码片段契约(与 cloudflare-runner 同形,函数可跨 Runner 移植)

代码 = **async 函数体**(可 `return`/`await`),可见 `caps`:

| 能力 | 语义 |
| --- | --- |
| `caps.args` | 调用方 `args` 原样 |
| `caps.now()` | `Date.now()` |
| `caps.log(...)` | 收集日志;`console.*` 与 stdout/stderr 写入同样收口进 logs(上限 200 条 / 单条 2KB / 共 64KB,超=截断标记) |
| `caps.fetchAllowed(url)` | **唯一外呼面**,宿主代办:`allowHosts` 白名单精确匹配、仅 http/https,命中经注入 `fetch`(`AbortSignal.timeout`)取回文 → `{status, text}`(text ≤512KB);未命中一律拒 |
| `caps.store(name, data)` | 制品落盘宿主代办 → `<stateDir>/local-runner/artifacts/<runId>/<name>`,单个 ≤ `maxArtifactBytes`(ephemeral 缺省 128KB) |

返回值 = `JSON.stringify(result)`(≤1MB,超=fail-closed,不给截断的坏 JSON);`throw` → `{ok:false, error}`。

## 固化函数(deployed)

`functions_dir/<name>/{function.json, <entry>}` 即 cospi#64 `function.json` 清单契约(Git 为唯一真源时就是内核 `functions/` 目录,`cospi fn list` 直接可见):

```jsonc
// functions/hello/function.json
{
  "name": "hello",
  "version": "1.0.0",
  "entry": "index.mjs",
  "runtime": "node24",
  "allowHosts": [],
  "timeoutMs": 30000,
  "maxArtifactBytes": 65536
}
```

```js
// functions/hello/index.mjs(片段契约同上)
return `hello ${caps.args?.name ?? "world"}`;
```

```sh
cospi fn deploy hello --runner local
cospi fn invoke hello --args '{"name":"cospi"}'
cospi fn remove hello --runner local
```

- **幂等 deploy**:同内容同版本 → 同 `{id, version}` 且零改写(mtime 不动);内容变更 → 覆盖发布。
- **invoke 进程间隔离**:每次拉起全新子进程,零跨次状态;装载即过全部硬闸——落盘后被篡改的资产(密钥注入/软链/敏感文件)fail-closed 拒调用。

## 安全边界(全部 fail-closed,与 opencompute/cloudflare-runner 零放宽)

- **定位明示:这是本机可信/半可信脚本执行面,不是通用不受信沙箱。**
  - `node` 模式 = 进程隔离:子进程 `env` 清空(宿主凭据零注入)、console/输出全收口、外呼只经宿主白名单代办;
    但 `node:net`/`node:fs` 等内建模块在子进程内**仍可达**——白名单是常规路径的闸,不是对抗性边界。
    **不受信代码一律走 L1 quicksand VM**,绝不落到这里。
  - `container` 模式 = `docker run --rm --network=none` + 只读挂载执行面:网络旁路封死,文件系统受容器边界;
    容器级 cgroup 资源限制为二期(见 issue#12 非目标)。
- **凭据零注入**:配置零凭据字段;子进程 env 清空(片段所需值经 `args`/载荷传入);错误与日志离开插件前经 `api.redact` 脱敏。
- **明文密钥检测**:`FunctionSpec` 字段与入口代码在 deploy/invoke 前扫描(规则与内核
  `core/src/secrets.ts` issue#42/#64 同形:`sk-`/`AKIA`/`gh[pousr]_`/`xox[baprs]-`/私钥块/
  `Bearer <token>`/引号密钥/连接串/`.env` 赋值 + 凭据字段非 `env:` 引用);命中即拒并 `api.log`,
  报错只回规则名,**零回显字段值**。
- **allowHosts 显式白名单**:缺省空=零外呼;ephemeral `run` 无清单面,恒零外呼;唯一外呼面
  `caps.fetchAllowed` 经宿主代办(注入 fetch + `AbortSignal.timeout`),host 形制硬闸
  (`host`/`host:port`,禁 scheme/路径/`..`/空格),URL 仅 http/https。
- **资源上限越界拒**:`timeoutMs` 整数 `1..600000`、`maxArtifactBytes` 整数 `1..8MB`、
  `code` 非空且 ≤32KB(**UTF-8 字节口径**,非字符数)、输出 ≤1MB(超=fail-closed)、
  日志 200 条/条 2KB/共 64KB(截断)、单制品 ≤`maxArtifactBytes`。
- **形制与逃逸面**:函数名扁平名 `[a-z0-9][a-z0-9._-]{0,63}`,entry 禁 `..` 与绝对路径;
  函数目录禁符号链接与敏感文件名(`.env` 系/`id_rsa`/`*.pem`/`*.key`/`*secret*`,与内核同源);
  镜像名禁前导 `-` 与空格(参数注入拒);超时/停机一律 SIGTERM→SIGKILL 收口,计时器与子进程句柄随 `onStop` 清理。

## 与其它执行面的适用场景区分

| 执行面 | 适用场景 | 不适用 |
| --- | --- | --- |
| **L1 quicksand(QEMU microVM)** | **不受信代码**、他人代跑、装包构建、实验性命令(硬件级隔离,可 checkpoint/revert) | 秒级轻量小脚本(VM 冷启动 11s+) |
| **pi 工单(`submit_task`)** | 需要 agent/模型决策的任务级委派(有工单生命周期与协作面) | 确定性的纯代码执行(杀鸡用牛刀) |
| **外部 Runner(opencompute/cloudflare-runner)** | 重活/长任务/跨机算力/无本机依赖(需账号与外部服务) | 零配置本机自动化(部署成本不划算) |
| **local-runner(本机 L2)** | 可信/半可信 JS 小片段与固化函数、`cospi fn` 开箱即用、本机定时自动化(数据整理/格式转换/胶水逻辑) | **不受信代码(→ L1 quicksand)**;对抗性隔离需求 |

一句话:先问「代码可信吗」——不可信走 L1 quicksand;可信但需要 agent 决策走 pi 工单;确定性小代码、要零部署,就用 local-runner;要离机算力,用外部 Runner。

## personal Starter Kit 启用方式

```sh
cospi create --template personal
cospi plugin install local-runner      # 市场安装(写 plugins.json)
cospi plugin enable local-runner
cospi runner health                    # local  ok  mode=node v24.x(或 mode=container docker node:24-alpine)
cospi fn deploy <名> --runner local    # 或直接 cospi fn run <名>
```

Starter Kit 模板登记(模板 `marketPlugins` 条目形制,供 personal 模板文档作为推荐 Runner 引用):

```json
{ "name": "local-runner", "default": true, "permissions": ["exec"], "config": { "mode": "auto" }, "note": "本机 L2 Runner(零外部服务)" }
```

## 测试(零网络)

```sh
node plugins/local-runner/test.mjs   # 从仓库根跑,fetch 全注入,零网络
```

覆盖:装载注册/配置硬闸、health、run 成功(args/caps 面/日志上限/输出上限)、run 超时
(SIGTERM 杀 + SIGKILL 兜底,子进程 pid 探活证实死亡)与报错(throw/语法错/异常退出)、
deploy→invoke→remove 全生命周期(进程间隔离/幂等 deploy/清单回读)、安全硬闸(明文密钥/
越界/路径穿越/落盘后篡改装载即拒)、fetchAllowed 白名单命中·拒绝·零外呼(零出站证明)、
容器不可用回退 node 模式、fake docker 容器路径(`--network=none` 锚定)、onStop 杀在途、凭据脱敏。
