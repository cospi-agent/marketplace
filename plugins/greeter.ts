import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * greeter —— 定时问候示例插件(官方插件市场最小样例;由 templates/plugin 模板改出)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/greeter.ts", "name": "greeter", "enabled": true,
 *     "permissions": ["cron"], "config": { "name": "world", "hour": 9 } }
 */
/** manifest(issue#23/cospi#121):插件自身版本(变更标识,与条目 version 逐字一致,validate 双源对账)。 */
export const manifest = { version: "1.0.1" };

export default function setup(api: PluginApi, config: { name?: string; hour?: number }): void {
  const name = config?.name ?? "world";
  const hour = config?.hour ?? 9;
  // 装载锚点:setup 真的执行了才落盘,测试/自检照它断言
  writeFileSync(join(api.stateDir, "greeter.loaded"), new Date().toISOString());
  api.log(`greeter ready:每天 ${hour}:00 问候 ${name}`);
  api.every(3600, async () => {
    if (new Date().getHours() !== hour) return; // 每小时醒一次,到点才干活
    api.log(`good morning, ${name}!`);
  });
}
