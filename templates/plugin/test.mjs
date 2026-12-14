// 插件装载自检:真实 PluginHost 装载同目录 plugin.ts(进程内,不起网络)。
// 用法:COSPI_ROOT=<cospi 仓库检出> node test.mjs
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const cospiRoot = process.env.COSPI_ROOT;
if (!cospiRoot) {
  console.error("用法: COSPI_ROOT=<cospi 仓库检出> node test.mjs");
  process.exit(2);
}
const root = resolve(cospiRoot);
const { Engine } = await import(pathToFileURL(join(root, "packages/core/src/engine.ts")));
const { PluginHost, PluginHttpRegistry } = await import(pathToFileURL(join(root, "packages/plugin/src/index.ts")));

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "ok  " : "FAIL"} ${m}`);
  if (!c) fails++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const self = join(dirname(fileURLToPath(import.meta.url)), "plugin.ts");
const state = mkdtempSync(join(tmpdir(), "plugin-selftest-"));
writeFileSync(
  join(state, "plugins.json"),
  JSON.stringify([
    { module: self, name: "template-plugin", enabled: true, permissions: ["cron"], config: { name: "selftest" } },
  ]),
);

const engine = new Engine(state);
const host = PluginHost.fromConfig({ stateDir: state, engine, http: new PluginHttpRegistry() });
await host.start();
await sleep(300); // cron 首拍/异步装载等它落定
ok(readFileSync(join(state, "template-plugin.loaded"), "utf8").length > 0, "setup 执行(装载锚点落盘)");
host.stop();
engine.db.$client.close();
process.exit(fails ? 1 : 0);
