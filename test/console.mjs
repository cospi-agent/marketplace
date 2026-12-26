// plugins/console.ts 测试(零网络,确定性):纯出站打印面。
// 覆盖:①声明面形状(仅 name/manifest_version:2/send,非 channel 面——无 resolveSender/resolveTarget/stream/caps);
//       ②send(纯文本) 原文透传 + `[channel:console → <target>]` 抬头;③send(OutputDoc) 整份文档经 OutputDocToText 渲染(非 JSON 转储、非截断)。
// 装载桥接与 tools/output-consume-test.mjs 同口径(cospi#175 决定 1:不拆 import 面):插件源运行时导入
// `@cospi/plugin`(真值导入,类型擦除不掉),测试侧用 resolve 钩子把 "@cospi/plugin"/"@cospi/core" 指到主仓真源
// (COSPI_REPO 或同级 ../cospi 检出);检不出=显式失败,不内联假件、不伪绿。
import { existsSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cospiRoot = process.env.COSPI_REPO ? resolve(process.env.COSPI_REPO) : resolve(root, "..", "cospi");
const pluginSrc = join(cospiRoot, "packages", "plugin", "src", "index.ts");
const coreSrc = join(cospiRoot, "packages", "core", "src", "index.ts");
if (existsSync(pluginSrc) && existsSync(coreSrc)) {
  const hookSrc = `export function resolve(specifier, context, next) {
  if (specifier === "@cospi/plugin") return { url: ${JSON.stringify(pathToFileURL(pluginSrc).href)}, shortCircuit: true };
  if (specifier === "@cospi/core") return { url: ${JSON.stringify(pathToFileURL(coreSrc).href)}, shortCircuit: true };
  return next(specifier, context);
}`;
  register(`data:text/javascript,${encodeURIComponent(hookSrc)}`, import.meta.url);
} else {
  console.error(`FAIL 无法解析 "@cospi/plugin"(插件源是运行时真值导入):未检出主仓源(${pluginSrc})。`);
  console.error("     用 COSPI_REPO=<主仓检出目录> 前缀重跑(缺省找同级 ../cospi);不内联渲染器,保持单一真源。");
  process.exit(1);
}

const { makeApi, ok, finish } = await import("./harness.mjs");
const { default: setup } = await import("../plugins/console.ts");
const { OutputDocToText } = await import("@cospi/plugin"); // 与插件源同一实现(同一模块实例,非复刻)

/** 捕获一段代码里的 console.log 行(渠道 send 的 stdout 面)。 */
async function capture(fn) {
  const out = [];
  const orig = console.log;
  console.log = (...a) => out.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return out;
}

// ── ① 声明面形状 ─────────────────────────────────────────────────────────────
{
  const { api, calls } = makeApi();
  setup(api, {});
  ok(calls.channels.length === 1, "①注册了且只注册了一个渠道 def(纯出站,无第二面)");
  const ch = calls.channels[0];
  ok(ch.name === "console" && ch.manifest_version === 2, "①def{name:console, manifest_version:2}(渠道契约 v2 声明面)");
  ok(
    JSON.stringify(Object.keys(ch)) === JSON.stringify(["name", "manifest_version", "send"]),
    `①def 键只有 name/manifest_version/send(非 channel 面:无 resolveSender/resolveTarget/stream/caps):${Object.keys(ch).join(",")}`
  );
}

// ── ② send(纯文本):原文透传 ────────────────────────────────────────────────
{
  const { api, calls } = makeApi();
  setup(api, {});
  const ch = calls.channels[0];
  const out = await capture(async () => await ch.send("worker:t1", "纯文本报告"));
  ok(
    out.length === 1 && out[0] === "\n[channel:console → worker:t1]\n纯文本报告\n",
    `②send(纯文本)→一行 stdout:` + JSON.stringify(out[0] ?? "(无输出)")
  );
}

// ── ③④ send(OutputDoc):OutputDocToText 整份渲染 ─────────────────────────────
{
  const { api, calls } = makeApi();
  setup(api, {});
  const ch = calls.channels[0];
  const doc = {
    version: 1,
    format: "brief",
    docId: "d1",
    final: true,
    blocks: [
      { type: "Text", id: "body", text: "正文一" },
      { type: "KeyValue", id: "kv", title: "关键值", items: [{ key: "cost", label: "费用", value: "12.3元" }] },
      { type: "ToolTrace", id: "tt", entries: [{ tool: "search", ok: true, durationMs: 42 }, { tool: "exec", ok: false, durationMs: null }] },
    ],
  };
  const out = await capture(async () => await ch.send("worker:t2", doc));
  ok(
    out.length === 1 && out[0] === `\n[channel:console → worker:t2]\n${OutputDocToText(doc)}\n`,
    "③send(OutputDoc)=OutputDocToText 渲染后打印(与主仓 @cospi/plugin 同一实现,非复刻)"
  );
  ok(
    out[0].includes("正文一") && out[0].includes("费用: 12.3元") && out[0].includes("✓ search (42ms)") && out[0].includes("✗ exec"),
    `④多块文档(Text/KeyValue/ToolTrace)整份渲染,非 JSON 转储:` + JSON.stringify(out[0])
  );
}

finish();
