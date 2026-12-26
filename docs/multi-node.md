# 多机插件面:node-sync / agent-mesh 使用与实测

一台机器一个节点(身份取内核 `api.node` = `{id, role}`;`role`: `primary`=常驻主节点 / `satellite`=便携从节点)。市场提供两个互补的多机插件:

- **node-sync**(`plugins/node-sync.ts`):资产/配置 + 运行事实的多机汇聚。personal 模式按 git 分支汇聚,team-overlay 模式从只读远端下发公共工具。
- **agent-mesh**(`plugins/agent-mesh.ts`):主从协同与双向通信。子节点只主动出站(注册/心跳、SSE 下行、上行回执),主节点零入站依赖,NAT 友好。

## 配置骨架(凭据一律 env: 引用,代码零明文)

node-sync,personal(多机汇聚):

```json
{
  "module": "<stateDir>/plugins/node-sync.ts",
  "name": "node-sync",
  "enabled": true,
  "permissions": ["cron", "sync", "submit", "events", "knowledge"],
  "config": {
    "mode": "personal",
    "remote": "git@example.com:me/devices.git",
    "main_branch": "main",
    "interval_s": 300,
    "sync_facts": true,
    "overlay_paths": ["skills/", "workflows/"],
    "alias": "worker",
    "token": "env:GIT_TOKEN"
  }
}
```

node-sync,team-overlay(公共工具只读下发;子节点改过的文件绝不覆盖):

```json
{
  "module": "<stateDir>/plugins/node-sync.ts",
  "name": "node-sync",
  "enabled": true,
  "permissions": ["cron", "sync", "submit", "events", "knowledge"],
  "config": {
    "mode": "team-overlay",
    "remote": "git@example.com:team/toolbox.git",
    "overlay_paths": ["skills/", "workflows/"],
    "token": "env:GIT_TOKEN"
  }
}
```

agent-mesh,Hub(控制面):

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
    "nodes": {
      "node-a": { "token": "env:MESH_TOKEN_NODE_A", "allowed_tags": ["gpu", "ci"] },
      "node-b": { "token": "env:MESH_TOKEN_NODE_B", "allowed_tags": ["cpu"] }
    }
  }
}
```

agent-mesh,Node(执行面):

```json
{
  "module": "<stateDir>/plugins/agent-mesh.ts",
  "name": "agent-mesh-node",
  "enabled": true,
  "permissions": ["submit", "effect", "events", "cron"],
  "config": {
    "mode": "node",
    "hub_url": "https://hub.internal:8443/v1/plugin/agent-mesh-hub",
    "token": "env:MESH_NODE_TOKEN",
    "tags": ["gpu"],
    "allow_persons": ["alice", "bob"],
    "heartbeat_s": 30,
    "max_hops": 3
  }
}
```

防脑裂(同一插件只在一侧常驻):按节点角色装——`plugins.json` 条目加 `"only_on": "primary"`(或 `"satellite"`),角色不匹配的节点显式跳过并记日志,cron 零登记、setup 零执行。

## 验收:真实多进程联调(已实测)

```
node tools/e2e-multinode.mjs        # 需主仓检出(④ 场景挂真内核 PluginHost):COSPI_ROOT=<cospi 检出> 可选,缺省 ~/Projects/cospi;缺检出=显式失败,非静默跳过;CI 不跑,手动验收台架
```

零外网:仅本地 bare git、127.0.0.1 回环端口、临时目录;凭据全部运行期生成。每个「机器」= 一个真实 node 子进程 + 独立 stateDir(即 git 工作树),Hub 端点派发到真实 socket,Node 经真实 fetch+SSE,only_on 场景起真实内核 PluginHost。断言式输出(每行 ok/FAIL),结尾汇总行;任何 FAIL 退出码 1,跑完清理全部临时资源。

日期 2026-12-16;环境:macOS(arm64)Node v24,同一台机器上的多个真实子进程 + 回环端口 + 本地 bare git。**物理两机待补**(协议面已在两进程/两 stateDir 全覆盖)。2026-12-26 复跑:86/86 全绿(台架回仓重放,含 ④ 真 PluginHost 段)。

| 场景 | 验收点 | 结果 |
| --- | --- | --- |
| ① 个人多机离线回归 | 卫星离线产新事实分片 + 新 skill;恢复联网自动拉回,双侧 skill/事实汇聚 | 已实测 ✓ |
| | 重复同步严格幂等:分片零重复追加、importRecords 零重复(重复轮次零新增)、wiki/工单零重复 | 已实测 ✓ |
| | `cospi.db*`/`.env*`/`daemon.secret`/`runtime/tmp/`/`workers/` 不入 git(索引 + 全历史 grep 双断言);事实 JSONL 出站脱敏 | 已实测 ✓ |
| | 同文件并发改动:merge --abort 双分支保留、双侧本地稿原样、每节点恰一张冲突工单(幂等) | 已实测 ✓ |
| ② team-overlay | 公共 skills/ 自动下发;白名单外绝不下发;基线一致自动升级 | 已实测 ✓ |
| | 子节点改过同名文件 → 拒覆盖 + 警告/漂移工单/漂移账,本地文件字节不变;同轮远端新文件照常下发 | 已实测 ✓ |
| ③ agent-mesh 跨进程 | 注册/心跳(标签上墙、mesh_digest 上行);Hub 三端点真端口挂载 | 已实测 ✓ |
| | SSE 断线重连 + last_ack_id 补投(断线期间积压信封补投且不重复执行;重放已执行信封零重复建票) | 已实测 ✓ |
| | 按 tags 路由(不匹配节点不收) | 已实测 ✓ |
| | hop_count 超限双边界 fail-closed(Hub 拒创建 / Node 拒执行,零建票);person 越权拒绝执行 + 拒绝回执,绝不跳过本地授权 | 已实测 ✓ |
| | mesh_escalate 恰好一次(节点 once 键 + Hub 重放表;网络级重放 deduped) | 已实测 ✓ |
| | 两进程间零泄漏:daemon.secret / env_kv / 明文令牌绝不进信封与回执(令牌只走 Authorization 头) | 已实测 ✓ |
| ④ only_on 脑裂防护 | 真实 PluginHost:`only_on: "primary"` 条目在 satellite 节点显式跳过(setup/cron 零执行),对照插件正常装载 | 已实测 ✓ |

## 不变量(部署红线)

1. **永不同步 SQLite**:数据面只走内核 `api.sync` 原语;`cospi.db*`/`.env*`/`daemon.secret`/`runtime/tmp/`/`workers/` 任何层级命中即拒绝入库(触碰/提交两禁,全历史零泄漏)。
2. **不传 daemon.secret / 明文 env_kv**:跨进程信封与回执零凭据;令牌只经 `env:` 引用或 Authorization 头,零明文落盘、零进 argv/日志。
3. **子节点不跳过本地授权**:信封携带的 `person` 不在 `allow_persons` 一律拒绝执行并回拒绝回执;绝不因来自主节点而放行。
4. **绝不覆盖任何一方**:冲突即 merge --abort、双分支保留 + 冲突工单;受管文件漂移只报不改(本地稿字节不变),远端没有的本地文件一律保留。
5. **防环 fail-closed**:`hop_count > max_hops` 双边界拒绝(Hub 拒创建、Node 拒执行),只审计不静默降级。
6. **每节点只写自己分片**:`sync/nodes/<node_id>/` 自分片只由本人追加,他人分片经合并入库、不经本节点代提交。
