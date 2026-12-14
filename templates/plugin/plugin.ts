import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * cospi 插件模板 —— 一个插件 = 一个 TS 文件 + default export。
 * 上架流程见同目录 README.md;能力面全表(docs/plugin-dev.md)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/template-plugin.ts", "name": "template-plugin", "enabled": true,
 *     "permissions": ["cron"], "config": { "name": "world", "interval_s": 3600 } }
 *
 * 常用能力(按 permissions 白名单硬闸,未声明即抛):
 *   api.submit / findTicket / getTicket / closeTicket  ["submit"]   派单与外部来源归并
 *   api.every(seconds, job)                           ["cron"]     定时(下次触发持久化,重启不重跑)
 *   api.channel({name, send, …})                      ["channel"]  IM 渠道
 *   api.http({method, path, handler})                 ["http"]     /v1/ext/<name>/<path> webhook 入站
 *   api.effect / api.onEffect                         ["effect"]   幂等出站队列(失败退避重试)
 *   api.onEvent(fn)                                   ["events"]   域事件(ticket.created / stage.changed / …)
 *   api.trigger({kind, text, key?})                   ["trigger"]  事件入主动队列(key 去重)
 *   api.knowledge.*                                   ["knowledge"] 外部知识写入统一索引
 *   api.deps.<provider>                               (requires 依赖插件的 provides() 注入)
 *   api.onStop(fn) / api.log(msg) / api.stateDir                  无闸
 */

interface Config {
  name?: string;
  interval_s?: number;
}

export default function setup(api: PluginApi, config: Config): void {
  const name = config?.name ?? "world";
  // 装载锚点:setup 真的执行了才落盘,test.mjs 照它断言;改插件名时锚点文件名一起改
  writeFileSync(join(api.stateDir, "template-plugin.loaded"), new Date().toISOString());

  api.log(`template-plugin ready: hello ${name}`);

  // 定时任务:需要 permissions 声明 "cron"
  api.every(config?.interval_s ?? 3600, async () => {
    api.log(`template-plugin tick: ${name}`);
  });

  // 关停钩子:释放连接/子进程;无权限闸
  api.onStop(() => {
    api.log("template-plugin stopped");
  });
}
