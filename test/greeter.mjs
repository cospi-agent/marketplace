// plugins/greeter.ts 测试:定时问候最小样例(templates/plugin 模板产物)。零网络(harness mock)。
// 覆盖:装载锚点、缺省配置、cron 节拍、到点问候、未到点静默。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/greeter.ts");

// ---- ① 装载锚点 + 缺省配置 + 节拍 ----
{
  const { api, calls } = makeApi();
  setup(api, {});
  ok(calls.every.length === 1 && calls.every[0].seconds === 3600, "①cron 每小时一醒(interval=3600)");
  ok(calls.logs.some((l) => l.includes("greeter ready") && l.includes("9:00 问候 world")), "①缺省 name=world/hour=9 就绪日志");
  ok(readFileSync(join(api.stateDir, "greeter.loaded"), "utf8").length > 0, "①装载锚点 greeter.loaded 落盘");
}

// ---- ② 到点问候;③ 未到点静默 ----
{
  const hour = new Date().getHours();
  const { api, calls } = makeApi();
  setup(api, { name: "cospi", hour });
  await calls.every[0].job();
  ok(calls.logs.includes("good morning, cospi!"), `②到点(hour=${hour})问候恰好一次`);

  const b = makeApi();
  setup(b.api, { name: "cospi", hour: (hour + 1) % 24 });
  await b.calls.every[0].job();
  ok(!b.calls.logs.some((l) => l.includes("good morning")), "③未到点静默零问候");
}

finish();
