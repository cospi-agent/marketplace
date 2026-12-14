# 插件模板

从这里开始写你自己的 cospi 插件。一个插件 = 一个 TS 文件 + `export default function setup(api, config)`。

## 1. 复制改名

```bash
cp -r templates/plugin my-plugin && cd my-plugin
mv plugin.ts my-plugin.ts
```

改三处：`plugin.ts` 的文件名、文件头登记示例里的名字、装载锚点文件名（`my-plugin.loaded`，`test.mjs` 的断言跟着改）。

## 2. 写 setup

- `config` 是 `plugins.json` 该条目的 `config` 字段，原样传入；秘密放 `config`（state 目录内）或 `env:VAR`，别硬编码。
- 能力按 **permissions 白名单**硬闸：没声明就用 = 抛错。用到哪些在文件头能力表里找，登记时声明上。
- 会重复执行的东西（cron 重启补跑、webhook 重放）用 `api.effect({once})` 或 `api.trigger({key})` 去重。
- 需要别的插件的服务：登记时 `"requires": ["provider"]`，对方 `export function provides()`，你拿 `api.deps.provider.*`。

## 3. 测试

```bash
COSPI_ROOT=<cospi 仓库检出> node test.mjs    # 真实 PluginHost 装载贯通
cospi plugin install ./my-plugin.ts          # 本地安装到 state 目录
cospi doctor                                 # 装载/权限逐行报告
```

`test.mjs` 断言的是装载锚点；业务效果（票/台账/wiki 行/域事件）照 `docs/plugin-dev.md` §5 的骨架继续加断言。

## 4. 上架到本市场

提 PR，两样东西：

1. 插件文件放 `plugins/<name>.ts`（单文件；运行时依赖用 node 内置或注明需要宿主装什么包）。
2. `marketplace.json` 加一条目：

```json
{
  "name": "my-plugin",
  "version": "1.0.0",
  "description": "一句话说清干什么、config 有哪些字段",
  "author": "你的 GitHub 名",
  "permissions": ["cron"],
  "file": "plugins/my-plugin.ts",
  "sha256": "node tools/validate.mjs --sha plugins/my-plugin.ts 的输出"
}
```

插件文件不在本仓库、托管在别处？`file` 换 `entry`（指向该文件的 raw URL），见 [README · 来源类型](../README.md#来源类型)。

上架前自查：

- [ ] `node tools/validate.mjs` 全绿（名字合法、sha256 匹配、permissions 非空）
- [ ] `COSPI_ROOT=… node test.mjs` 绿
- [ ] 描述写了 config 字段；秘密没写进代码
- [ ] permissions 只声明真正用到的能力（审查重点）

维护者会看代码（插件是受信代码，进程内无沙箱），有问题在 PR 里问。
