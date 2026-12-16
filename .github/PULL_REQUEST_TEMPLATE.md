<!-- 变更动机 + 改动 + 验证(验证=真实跑过的命令与结果);指南见 CONTRIBUTING.md -->

## 关联 issue

<!-- 如 #17 -->

## 变更类型

- [ ] 新插件上架
- [ ] 插件更新(行为 / 配置 / 权限变化)
- [ ] 测试
- [ ] 文档 / 模板
- [ ] 其他

## 变更

-

## 自查清单(全勾才能合)

通用:

- [ ] `node tools/validate.mjs` 本地全绿(CI 同款 `--fetch`)
- [ ] 无明文凭据、无真实内网地址/客户信息;凭据只写 `env:VAR`;无 `.env*`/私钥/`*.secret` 等敏感文件
- [ ] 无路径穿越、无符号链接;不受信代码不在本地直接执行
- [ ] 文档/示例命令真实可跑,无臆造输出

插件变更(新增/更新)追加:

- [ ] 测试全绿且零网络:`node plugins/<name>/test.mjs`(平铺 `node test/<name>.mjs`);DI fetch / 手动触发 cron 节拍,不等真实时间
- [ ] 权限「声明=使用」:`permissions` 只含真实调用面,README「能力与权限」表逐项写理由
- [ ] 插件文件任何改动都已重算哈希并同步条目:`node tools/validate.mjs --sha <file>` → `marketplace.json` 的 `sha256`
- [ ] `marketplace.json` 条目字段齐:`name`/`version`/`description`/`category`/`verified`/`permissions`/`file`/`sha256`
- [ ] `verified` 等级有证据:`mock` 贴测试输出 / `loopback` 贴自证命令记录 / `live` 贴脱敏实测记录
- [ ] [README.md](https://github.com/cospi-agent/marketplace/blob/main/README.md) 与 [README.zh-CN.md](https://github.com/cospi-agent/marketplace/blob/main/README.zh-CN.md) 目录表已同步(名称 / 权限 / 验证等级 / 描述)
- [ ] 配置面变化已同步 `description` 与插件 README;凭据字段全部支持 `env:VAR`
- [ ] 安全红线自查干净(见 [CONTRIBUTING.md](https://github.com/cospi-agent/marketplace/blob/main/CONTRIBUTING.md) 第 4 节)

文档 / 测试变更追加:

- [ ] 内部链接文件级可达;示例命令在当前仓库实测可跑

## 验证

<!-- 跑过什么命令、关键输出:validate 全绿、sha256 = …、测试 N 项全过 -->
