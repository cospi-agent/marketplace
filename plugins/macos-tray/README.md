# macos-tray

macOS 菜单栏(macOS menu bar)托盘:常驻显示**并行工单数**,一键打开 Panel、重启服务、
切换公网暴露、复制 daemon 凭据。

一个插件 = 两半:

- `index.ts` —— daemon 侧适配器(进程内执行,无 UI)。
- `tray-mac/` —— SwiftPM 菜单栏 helper(**源码分发,不预编译、不入库二进制**)。

两半走 **NDJSON over stdio** 通信:helper 不监听端口、不带 bearer token、不产生任何
`0.0.0.0` 暴露面。helper 由 `index.ts` 以 `detached` 子进程拉起,生命周期与 daemon 绑定。

```
daemon(Node/Bun) ──spawn──► TrayBar(Swift, NSStatusItem)
        ◄────── stdio: state 帧 / action 回包 ──────►
```

## 构建与运行

helper 不会被自动编译。装完插件后在本机自行构建(需要 Xcode 工具链):

```bash
cd <stateDir>/plugins/macos-tray/tray-mac
swift build -c release
```

产物默认落在 `.build/release/TrayBar`,`index.ts` 缺省就找这个路径;不在则**显式跳过启动并告警**
(不静默降级、不猜别的安装位置)。自定义路径用 `helper_cmd`。

## 配置(plugins.json 条目)

```json
{
  "module": "<stateDir>/plugins/macos-tray/index.ts",
  "name": "macos-tray",
  "enabled": true,
  "permissions": ["events", "cron"],
  "requires_host": ["local-process", "stdio"],
  "config": {
    "panel_url": "http://127.0.0.1:7788/",
    "restart_cmd": "launchctl kickstart -k gui/501/com.cospi.daemon",
    "expose_cmd": "cloudflared tunnel --url http://127.0.0.1:7787",
    "unexpose_cmd": "pkill -f 'cloudflared tunnel'",
    "probe_url": "https://<你的隧道子域>/healthz",
    "token_action": true
  }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `helper_cmd` | ✗ | 启动 helper 的命令 + 参数数组;缺省 `[<stateDir>/plugins/macos-tray/tray-mac/.build/release/TrayBar]` |
| `restart_cmd` | ✗ | 重启**整个服务**的 shell 命令。不配 = 菜单「重启服务」回错误(插件不猜你的托管方式) |
| `expose_cmd` | ✗ | 打开公网暴露的 shell 命令(隧道/反代)。不配 = 勾选框回错误 |
| `unexpose_cmd` | ✗ | 关闭公网暴露的 shell 命令 |
| `probe_url` | ✗ | 公网可达性探针地址;配了才每 `probe_interval_s` 探一次,用实测校正菜单勾选态 |
| `probe_interval_s` | ✗ | 探针间隔秒,默认 60 |
| `done_stages` | ✗ | 视为「工单已结束」的 stage 词表,默认 `["ready","ended","failed"]` |
| `panel_url` | ✗ | Panel 页地址;不配 = 菜单「打开 Panel」置灰 |
| `token_action` | ✗ | 是否允许从菜单栏复制 daemon 凭据,默认开 |
| `spawn` / `fetch` | ✗ | 测试注入面(单测零网络零真子进程),**不是给用户的配置项** |

## 所需环境变量

**无。** 本插件不读任何环境变量:凭据不进 config,也不经 `api.env` 取键,因此 `manifest`
无 `env` 节、`marketplace.json` 条目无 `env` 声明(双源对账两侧同时为空)。

`token` 动作要用的 `daemon.secret` 是**读文件**得来的(`<stateDir>/daemon.secret`),不是 env 键;
它属于宿主私有物,插件只在收到显式菜单动作时把它整份交回 helper。

## 能力与权限

| 权限 | 用到的 api | 理由 |
| --- | --- | --- |
| `events` | `api.onEvent(fn)` | 订阅 `ticket.created` / `stage.changed` 域事件,维护活跃工单集合 —— 这是「并行工单数」的唯一数据来源 |
| `cron` | `api.every(seconds, job)` | 周期跑公网可达性探针,把「隧道进程起来了」校正成「公网实测可达」 |

无闸面:`api.log`(告警留痕)、`api.onStop`(关停杀 helper)、`api.stateDir`(定位 helper 与
`daemon.secret`)、`api.redact`(日志脱敏)。

`requires_host: ["local-process", "stdio"]` —— 与 `signal` 同形:起本机常驻子进程并经 stdio
双向通信。宿主不提供 `local-process` 时**装载期显式跳过**,不静默降级成"装了但没菜单"。

`permissions` 里**没有** `http`:`api.http` 是入站路由注册口,本插件不挂任何入站面。

## 行为契约

1. **并行工单数** = 活跃工单 id 集合的大小。`ticket.created` 入集(同 id 重复入队去重),
   `stage.changed` 且 stage ∈ `done_stages` 出集。计数只吃域事件,**不查库**(marketplace#25:
   插件面只读事件,不自行查库)。
2. **helper 生命周期**:daemon 启动时拉起;helper 退出/启动失败 → 记一条告警后**不自动复活**。
   理由:helper 崩了通常是渲染层问题,自动复活会把 daemon 拖进无限重启子进程的循环。
   要恢复菜单,重启服务即可(daemon 重启会重新拉起 helper)。
3. **重启服务** = 执行 `restart_cmd`。插件跑在 daemon 进程内,**做不到原地重启自己**;
   `restart_cmd` 必须重启整个服务(launchd / `brew services` / 进程管理器),
   由新 daemon 起来后重新拉起 helper。子进程以 `detached` 起,否则会被 daemon 一起带走。
4. **公网可访问** 勾选态是**两段式**:点勾选先乐观翻转(照命令派发 `expose_cmd`),
   之后由 `probe_url` 的实测结果校正 —— 隧道进程起来了 ≠ 公网真可达。
5. **复制 token** 把整份 `daemon.secret` 交回 helper 写系统剪贴板,菜单侧无二次确认。
6. **行协议容错**:stdin 按 `\n` 切行,残行留缓冲区等下一片(管道不保证整行原子);
   非 JSON 行与缺 `id` 的行直接丢弃并留痕,不回包。

## 安全边界

- **`token_action` 默认开启是本插件唯一的宽口子,是刻意的**:菜单栏一键把 daemon 受信令牌
  写进系统剪贴板。剪贴板不是保险柜 —— 任何本机进程都能读它,且 macOS 通用剪贴板会把
  它同步到登录同一 Apple ID 的其他设备。不需要就写 `"token_action": false` 关掉。
  日志侧只记掩码形态(`abcd····xy(32)`),完整值不进 `api.log`。
- **`restart_cmd` / `expose_cmd` / `unexpose_cmd` 经 `/bin/sh -c` 执行**,因此这三项
  **只填你自己写的命令**。它们不是凭据、不走 `env` 通道,但等于把一条本机 shell 入口
  交给配置文件:配置文件被改 = 菜单点一下就会执行它。审核按「不受信代码不本地执行」
  这条盯这三项。
- **零入站面**:不监听端口、不挂 `/v1/plugin/*` 路由、不接受任何远程调用。
  helper 与 daemon 之间只有父子进程的 stdio。
- **零外泄**:唯一出站是 `probe_url`(可选,GET,无 body、无凭据头)。
  域事件与状态帧里不含工单正文,因此不需要对工单内容做 `api.redact`;
  `api.redact` 只用在日志侧。
- 并行数与完成数是**计数**,不含工单标题/正文/人员标识。
