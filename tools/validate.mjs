#!/usr/bin/env node
// marketplace.json 校验门:结构/命名/权限/宿主能力声明(requires_host/min_core_version/transport)/env 声明(issue#21:形状/secret 硬门/消费点对账)/来源/完整性(sha256)/元数据(category、verified)/README 对账。
//   node tools/validate.mjs              静态检查(file 条目算 sha 比对;entry 条目只查 URL 形)
//   node tools/validate.mjs --fetch      连 entry 远端一起拉取校验(CI 用)
//   node tools/validate.mjs --sha <文件>  打印文件 sha256(上架填条目用)
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const fetchRemote = args.includes("--fetch");
const shaIdx = args.indexOf("--sha");

// 与 cospi 仓库 packages/plugin/src/manager.ts 的 NAME_RE 保持一致
const NAME_RE = /^(@[a-z0-9][a-z0-9._-]{0,31}\/)?[a-z0-9][a-z0-9._-]{0,31}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
// 元数据(主仓 loader 忽略=可选扩展不破坏安装器;市场侧硬门:category/verified 必填合法枚举)。
// 两类形态兼容校验(不做迁移):目录式=plugins/<name>/index.ts + README.md + test.mjs;平铺式=plugins/<name>.ts + test/<name>.mjs。
const VERIFIED = new Set(["live", "loopback", "mock"]);
const CAPS = new Set(["ephemeral", "deployed"]);
// 宿主能力声明(cospi#75 契约,市场 issue #19):封闭词表仅三项;provides_host 由主仓运行时检测
// (Node 常驻宿主=三项全量,非 Node=空),不满足=装载显式跳过+告警(跳过≠失败,绝不静默降级)。
// min_core_version 对齐主仓 PluginEntry 字段名(数字 x.y.z,core 最小版本);transport 是渠道派生展示字段
// (webhook=非长连接入站 / long-connection=常驻连接入站),不入词表、不另立机制。
const HOST_CAPS = new Set(["long-connection", "local-process", "stdio"]);
const MIN_CORE_RE = /^\d+\.\d+\.\d+$/;
const TRANSPORTS = new Set(["webhook", "long-connection"]);
const DIR_LAYOUT_RE = /^plugins\/[^/]+\/index\.ts$/;
const FLAT_LAYOUT_RE = /^plugins\/[^/]+\.ts$/;
// issue#21 manifest env 声明硬门(cospi#101 契约;单一真源 cospi 仓 packages/core/src/envdecl.ts):
//   形状=name 变量名形/desc 必填且写人话/scope 封闭词表 private|shared/required、secret 只认布尔/名字不重复;
//   凭据类名字必须 secret: true(脱敏联动硬门);声明名必须在插件源/README 找到实际消费点(防声明撒谎)。
//   消费点=env:NAME 配置引用 / process.env.<NAME> / api.env.get|require("<NAME>");键名用户自定的 map 形配置
//   (如 knowledge-sync 的 sources[].env、agent-mesh-hub 的 nodes.*.token)不声明,文档写明即可。
// issue#23/cospi#121 版本元数据:version=变更标识(semver 或内容 hash;同版本=幂等 no-op,安装器等值比较),
// 与 manifest_version(格式版本)词表严格区分——禁止拿 version 当兼容性判断。platforms=OS 轴(缺省=全平台,省略)。
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$|^[0-9a-f]{7,64}$/;
const PLATFORM_IDS = new Set(["win", "mac", "ios", "android"]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_SCOPES = new Set(["private", "shared"]);
const ENV_DESC_FILLER = /^(env|environment)[ _-]?(var|variable)s?$|^env$|^环境变量$/i;
const SECRET_NAME_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AES_KEY|OAUTH|_AK$)/;
const ENV_PLACEHOLDERS = new Set(["VAR", "NAME", "KEY", "VALUE"]);
const ENV_INFRA_NAMES = new Set(["PATH", "HOME", "LANG", "SHELL", "TZ", "USER", "PWD", "TMPDIR"]);

/** issue#21 消费点抽取:refs=env:NAME 配置引用/文档登记名;procs=代码级固定名(process.env/api.env)。 */
function envConsumers(text) {
  const refs = new Set();
  const procs = new Set();
  for (const m of text.matchAll(/\benv:([A-Z_][A-Z0-9_]*)\b/g)) refs.add(m[1]);
  for (const m of text.matchAll(/process\.env(?:\.|\[["'])([A-Z_][A-Z0-9_]*)/g)) procs.add(m[1]);
  for (const m of text.matchAll(/api\.env\.(?:get|require)\(["']([A-Z_][A-Z0-9_]*)["']\)/g)) procs.add(m[1]);
  return { refs, procs };
}

/** issue#23/cospi#121:包内 manifest version 抽取(`export const manifest = { version: ... }`)。
 *  返回 undefined=本文件根本没有包内清单(主仓 `plugins/*.ts` 原样落盘的迁出件就是这一形:清单不是插件自己的真源);
 *  返回 null=有清单但没声明 version(与「缺省=不跟随包版本」同形,无法与主仓同哈希装不上,必须算冲突)。 */
function sourceManifestVersion(text) {
  const block = /\bmanifest\s*=\s*\{([\s\S]*?)\n\};/.exec(text)?.[1];
  if (block === undefined) return undefined;
  return /\bversion\s*:\s*["']([^"']+)["']/.exec(block)?.[1] ?? null;
}

/** issue#22:源码 `export const manifest = { env: [...] }` 抽取——手装 parseHostDecl 同款正则
 *  (单一真源 cospi 仓 packages/plugin/src/manager.ts parseEnvDecl)。 */
function sourceEnvDecls(text) {
  const block = /\benv\s*:\s*\[([\s\S]*?)\]/.exec(text)?.[1];
  if (!block) return [];
  const out = [];
  for (const chunk of block.match(/\{[^}]*\}/g) ?? []) {
    const name = /\bname\s*:\s*["']([^"']+)["']/.exec(chunk)?.[1];
    if (!name) continue;
    out.push({
      name,
      scope: /\bscope\s*:\s*["']?(private|shared)["']?/.exec(chunk)?.[1] ?? "private",
      required: /\brequired\s*:\s*(true|false)/.exec(chunk)?.[1] === "true",
      secret: /\bsecret\s*:\s*(true|false)/.exec(chunk)?.[1] === "true",
      desc: /\bdesc\s*:\s*["']([^"']*)["']/.exec(chunk)?.[1] ?? "",
    });
  }
  return out;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
/** issue#22 声明归一(name|scope|required|secret|desc),双源对账比对键。 */
const envNorm = (d) => `${d?.name}|${d?.scope ?? "private"}|${d?.required === true}|${d?.secret === true}|${d?.desc ?? ""}`;

// issue#128 渠道输出契约 v2 硬门之二:渠道源码 caps.formats 的裸 id 必须是主仓 format 注册表内置集的子集
// (命名空间形 `<plugin>:<id>` 由插件运行期自注册,不受此限;`*` 表示不限)。主仓真源=packages/core/src/output.ts
// 的 BUILTIN_OUTPUT_FORMATS。与分类词表同款对账:检出主仓(COSPI_REPO 或同级 ../cospi)才查;不可查询时
// 子集检查跳过并在输出里注明(不硬失败,同 reconcileCategories 纪律)。
function readBuiltinFormats() {
  const upstream = process.env.COSPI_REPO
    ? join(process.env.COSPI_REPO, "packages", "core", "src", "output.ts")
    : join(root, "..", "cospi", "packages", "core", "src", "output.ts");
  if (!existsSync(upstream)) return { ids: null, from: upstream };
  const text = readFileSync(upstream, "utf8");
  const block = /export const BUILTIN_OUTPUT_FORMATS\b[^=]*=\s*\[([\s\S]*?)\n\];/.exec(text)?.[1];
  if (!block) return { ids: null, from: upstream };
  const ids = new Set([...block.matchAll(/\bid\s*:\s*["']([^"']+)["']/g)].map((m) => m[1]));
  return { ids: ids.size ? ids : null, from: upstream };
}
const builtinFormats = readBuiltinFormats();
if (builtinFormats.ids) console.log(`ok   主仓 format 注册表内置集(${builtinFormats.from}): ${[...builtinFormats.ids].join(",")}`);
else console.log(`note 主仓 format 注册表不可查询(${builtinFormats.from} 未检出或解析失败)——caps.formats 子集检查跳过`);

if (shaIdx >= 0) {
  const file = args[shaIdx + 1];
  if (!file) {
    console.error("用法: node tools/validate.mjs --sha <文件>");
    process.exit(2);
  }
  console.log(sha256(readFileSync(file)));
  process.exit(0);
}

let fails = 0;
// soft=true 的是"建议"级:不过只 warn 不挡上架
const ok = (c, m, soft = false) => {
  if (c) console.log(`ok   ${m}`);
  else if (soft) console.log(`warn ${m}`);
  else {
    console.log(`FAIL ${m}`);
    fails++;
  }
};

// issue#97 分类词表单一真源:cospi 仓 packages/core/src/categories.ts 的 CATEGORY_IDS;本仓 categories.json 是镜像。
// 对账:发现上游检出(COSPI_REPO 或同级 ../cospi)时与真源逐项比对;--fetch 时拉真源 raw 比对(拉不到=FAIL,同 --fetch 纪律)。漂移=FAIL。
const CATEGORIES_URL = "https://raw.githubusercontent.com/cospi-agent/cospi/main/packages/core/src/categories.ts";
function extractCategoryIds(src) {
  const m = /^export const CATEGORY_IDS = (\[[^\]]*\])/m.exec(src);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}
const mirror = JSON.parse(readFileSync(join(root, "categories.json"), "utf8")).categories;
if (!Array.isArray(mirror) || mirror.length === 0 || mirror.some((c) => typeof c !== "string")) {
  console.error("FAIL categories.json 镜像坏(须 {\"categories\": [非空字符串数组]})");
  process.exit(1);
}
async function reconcileCategories() {
  const check = (text, from) => {
    const canonical = extractCategoryIds(text);
    if (!canonical) {
      console.error(`FAIL 分类词表对账(${from}):真源 CATEGORY_IDS 提取失败(要求 CATEGORY_IDS = [...] 形)`);
      process.exit(1);
    }
    if (JSON.stringify(canonical) !== JSON.stringify(mirror)) {
      console.error(`FAIL 分类词表漂移(${from}):镜像 [${mirror}] ≠ 真源 [${canonical}](同步 categories.json 过校验门)`);
      process.exit(1);
    }
    console.log(`ok   分类词表与真源一致(${from})`);
  };
  const upstream = process.env.COSPI_REPO ? join(process.env.COSPI_REPO, "packages", "core", "src", "categories.ts") : join(root, "..", "cospi", "packages", "core", "src", "categories.ts");
  if (existsSync(upstream)) {
    check(readFileSync(upstream, "utf8"), upstream);
    return;
  }
  if (fetchRemote) {
    try {
      check(await (await fetch(CATEGORIES_URL)).text(), CATEGORIES_URL);
    } catch (e) {
      ok(false, `分类词表对账:真源拉取失败 ${e}`);
    }
  }
}
await reconcileCategories();
const CATEGORIES = new Set(mirror);

const index = JSON.parse(readFileSync(join(root, "marketplace.json"), "utf8"));
ok(typeof index.name === "string" && index.name.length > 0, `市场名: ${index.name ?? "(缺)"}`);
ok(typeof index.manifest_version === "number" && index.manifest_version >= 1, `清单格式版本 manifest_version: ${index.manifest_version ?? "(缺)"}`);
const plugins = Array.isArray(index.plugins) ? index.plugins : [];
ok(plugins.length > 0, `插件数: ${plugins.length}`);

/** issue#22:同文件多登记档(agent-mesh hub/node)的条目声明并集——源码 manifest 与之对齐(单档=相等)。 */
const fileEnvUnion = new Map();
const fileEnvNames = new Map();
for (const p of plugins) {
  if (typeof p.file !== "string" || p.entry || p.builtin) continue;
  const set = fileEnvUnion.get(p.file) ?? new Set();
  const names = fileEnvNames.get(p.file) ?? new Set();
  for (const d of Array.isArray(p.env) ? p.env : []) {
    set.add(envNorm(d));
    if (typeof d?.name === "string") names.add(d.name);
  }
  fileEnvUnion.set(p.file, set);
  fileEnvNames.set(p.file, names);
}

const names = new Set();
for (const p of plugins) {
  const tag = p.name ?? "(无名)";
  ok(typeof p.name === "string" && NAME_RE.test(p.name), `${tag}: 名字合法(NAME_RE)`);
  ok(!names.has(p.name), `${tag}: 名字不重复`);
  names.add(p.name);
  ok(typeof p.version === "string" && p.version.length > 0, `${tag}: 有 version(升级=重装同名,靠它对版本)`, true);
  ok(typeof p.description === "string" && p.description.length > 0, `${tag}: 有 description`, true);
  ok(Array.isArray(p.permissions) && p.permissions.length > 0, `${tag}: permissions 非空(授予清单,装载时硬闸执法)`, true);
  ok(typeof p.author === "string" && p.author.length > 0, `${tag}: 有 author`, true);
  ok(typeof p.category === "string" && CATEGORIES.has(p.category), `${tag}: category 必填且词表内(${[...CATEGORIES].join("/")})`);
  ok(typeof p.verified === "string" && VERIFIED.has(p.verified), `${tag}: verified 必填且合法(live/loopback/mock)`);
  ok(
    p.capabilities === undefined ||
      (Array.isArray(p.capabilities) && p.capabilities.length > 0 && p.capabilities.every((c) => CAPS.has(c))),
    `${tag}: capabilities 档合法(可选:ephemeral/deployed)`,
    true
  );
  ok(Array.isArray(p.requires_host) && p.requires_host.every((c) => HOST_CAPS.has(c)), `${tag}: requires_host 必填且全在封闭词表(long-connection/local-process/stdio,可空=edge-ok)`);
  ok(typeof p.min_core_version === "string" && MIN_CORE_RE.test(p.min_core_version), `${tag}: min_core_version 必填且形如 x.y.z`);
  const longConn = Array.isArray(p.requires_host) && p.requires_host.includes("long-connection");
  if (p.category === "channels") {
    ok(typeof p.transport === "string" && TRANSPORTS.has(p.transport), `${tag}: 渠道必带 transport(webhook|long-connection)`);
    ok((p.transport === "long-connection") === longConn, `${tag}: transport=long-connection ⇔ requires_host 含 long-connection`);
  } else {
    ok(p.transport === undefined, `${tag}: transport 是渠道派生字段,非渠道不带`);
  }

  const hasFile = typeof p.file === "string";
  const hasEntry = typeof p.entry === "string";
  // issue#80 第三形:主仓 builtin 的声明面条目(代码随内核发行,无 file/entry——声明面统一进目录,代码不动)。
  const isBuiltin = p.source === "builtin";
  ok([hasFile, hasEntry, isBuiltin].filter(Boolean).length === 1, `${tag}: file/entry/builtin 恰好一个`);
  if (isBuiltin) {
    ok(!p.file && !p.entry && !p.sha256, `${tag}: builtin 形不带 file/entry/sha256(代码随内核)`);
  } else if (hasEntry) {
    let u;
    try {
      u = new URL(p.entry);
    } catch {
      u = null;
    }
    ok(u !== null && (u.protocol === "https:" || u.protocol === "http:"), `${tag}: entry 是 http(s) URL`);
    if (p.sha256) {
      ok(SHA_RE.test(p.sha256), `${tag}: sha256 形状合法`);
    } else {
      ok(false, `${tag}: 建议带 sha256(pin URL 时可不带;不带=安装不做完整性校验)`, true);
    }
    if (fetchRemote) {
      try {
        const bytes = Buffer.from(await (await fetch(p.entry)).arrayBuffer());
        if (p.sha256) {
          ok(sha256(bytes) === p.sha256, `${tag}: entry 远端内容 sha256 匹配`);
        } else {
          ok(false, `${tag}: 远端可拉取(${bytes.length}B)但无 sha256`, true);
        }
      } catch (e) {
        ok(false, `${tag}: entry 拉取失败 ${e}`);
      }
    }
  } else if (hasFile) {
    const path = join(root, p.file);
    if (DIR_LAYOUT_RE.test(p.file)) {
      ok(existsSync(join(root, p.file.replace(/index\.ts$/, "README.md"))), `${tag}: 目录式插件带 README.md(配置/env:/权限/安全边界)`);
      ok(existsSync(join(root, p.file.replace(/index\.ts$/, "test.mjs"))), `${tag}: 目录式插件带 test.mjs(零网络,plugins/<name>/test.mjs)`);
    } else if (FLAT_LAYOUT_RE.test(p.file)) {
      const stem = p.file.slice("plugins/".length, -".ts".length);
      ok(existsSync(join(root, "test", `${stem}.mjs`)), `${tag}: 平铺式插件带 test/${stem}.mjs(零网络测试)`);
    }
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      bytes = null;
    }
    ok(bytes !== null, `${tag}: file 存在(${p.file})`);
    if (bytes !== null) {
      ok(SHA_RE.test(p.sha256 ?? "") && sha256(bytes) === p.sha256, `${tag}: sha256 匹配(不匹配=拒装,这里先行拦下)`);
    }
  }

  // ── issue#23/cospi#121 版本元数据 + platforms 轴 ────────────────────────────────────
  ok(typeof p.version === "string" && VERSION_RE.test(p.version), `${tag}: version 必填且形合法(semver 或内容 hash;变更标识语义,不作兼容性判断)`);
  if (p.platforms !== undefined) {
    ok(
      Array.isArray(p.platforms) && p.platforms.length > 0 && p.platforms.every((x) => PLATFORM_IDS.has(x)) && new Set(p.platforms).size === p.platforms.length,
      `${tag}: platforms 封闭词表 win/mac/ios/android 可多选不重复(缺省=全平台,省略)`,
    );
  }
  if (p.changelog !== undefined) ok(typeof p.changelog === "string" && p.changelog.trim() !== "" && p.changelog.length <= 200, `${tag}: changelog 可选摘要(≤200 字,cospi plugin outdated 展示)`);

  // ── issue#21 env 声明硬门 + 消费点对账 ─────────────────────────────────────────────
  const decls = p.env;
  const declared = new Set();
  if (decls !== undefined) {
    ok(Array.isArray(decls), `${tag}: env 节是数组([{name, scope?, required?, desc, secret?}])`);
    if (Array.isArray(decls)) {
      for (const d of decls) {
        const label = `${tag}: env "${d?.name ?? "(无名)"}"`;
        ok(typeof d?.name === "string" && ENV_NAME_RE.test(d.name), `${label}: 名字为变量名形([A-Za-z_][A-Za-z0-9_]*)`);
        ok(
          typeof d?.desc === "string" && d.desc.trim() !== "" && !ENV_DESC_FILLER.test(d.desc.trim()) && d.desc.trim() !== d.name,
          `${label}: desc 必填且写人话(禁 "env var" 类废话/名字复读)`,
        );
        ok(d?.scope === undefined || ENV_SCOPES.has(d.scope), `${label}: scope 只认 private|shared`);
        ok(d?.required === undefined || typeof d.required === "boolean", `${label}: required 只认布尔`);
        ok(d?.secret === undefined || typeof d.secret === "boolean", `${label}: secret 只认布尔`);
        ok(typeof d?.name !== "string" || !SECRET_NAME_RE.test(d.name) || d.secret === true, `${label}: 凭据类名字必须 secret: true(脱敏联动硬门)`);
        ok(!declared.has(d?.name), `${label}: 名字不重复`);
        if (typeof d?.name === "string") declared.add(d.name);
      }
    }
  }
  if (hasFile) {
    let src = null;
    try {
      src = readFileSync(join(root, p.file));
    } catch {
      /* file 缺失已 FAIL */
    }
    if (src === null) continue;
    const texts = [src.toString("utf8")];
    if (DIR_LAYOUT_RE.test(p.file)) {
      try {
        texts.push(readFileSync(join(root, p.file.replace(/index\.ts$/, "README.md")), "utf8"));
      } catch {
        /* README 缺失已在上面 FAIL */
      }
    }
    const { refs, procs } = envConsumers(texts.join("\n"));
    const consumed = new Set([...refs, ...procs].filter((n) => !ENV_PLACEHOLDERS.has(n)));
    for (const n of declared) {
      ok(consumed.has(n), `${tag}: env "${n}" 在代码/README 有实际消费点(env:NAME 引用或 process.env/api.env,防声明撒谎)`);
    }
    for (const n of procs) {
      if (ENV_INFRA_NAMES.has(n) || ENV_PLACEHOLDERS.has(n)) continue;
      if (declared.has(n) || fileEnvNames.get(p.file)?.has(n)) continue; // 同文件多登记档按并集口径
      ok(false, `${tag}: ${n} 有代码级消费却未声明(补 manifest env 节;宿主自带变量入 ENV_INFRA_NAMES 白名单)`, true);
    }
    // issue#22 手装/市场同口径:源码 manifest 声明与条目 env 逐键对齐,防双源漂移(声明撒谎的另一半)。
    // 同文件多登记档(agent-mesh hub/node)= 条目声明取并集与源码对齐;单登记档=逐键相等。
    const fromSrc = new Set(sourceEnvDecls(texts[0]).map(envNorm));
    const fromEntry = new Set((Array.isArray(decls) ? decls : []).map(envNorm));
    for (const x of fromEntry) ok(fromSrc.has(x), `${tag}: 条目 env 须与源码 manifest 声明一致(双源防漂移):${x}`);
    // issue#23/cospi#121:包内 manifest version 与条目 version 逐字一致(变更标识单一真源;同文件多登记档共用包版本)。
    const srcVersion = sourceManifestVersion(texts[0]);
    // 插件根本没有包内清单时没有第二真源可漂移(=主仓内置件迁出的插件,`cospi create`/`cospi plugin install` 逐字落盘同一份字节:
    // 插件形态本身不是市场条目的真源),故只查「主仓把包版本复制过来了,却抄了另一个版本」这一漂移可能,缺省不再挡平铺式。
    ok(srcVersion === undefined || srcVersion === null || srcVersion === p.version, `${tag}: 包内 manifest version 须与条目 version 逐字一致(${srcVersion ?? "缺"})`);
    for (const x of fromSrc) ok(fileEnvUnion.get(p.file)?.has(x), `${tag}: 源码 manifest 声明须被该文件条目 env 覆盖(手装/市场同口径):${x}`);
    // issue#128 渠道输出契约 v2(市场消费面硬门):api.channel({...}) def 必须——manifest_version: 2(装载闸读 def)、
    // 单形态 send(OutputDoc|string)、def 内无旧卡片中间形(sendCard 属性 / ChannelCard 类型)、caps.formats 显式列真渲染得动的 format id、
    // caps.stream 与 stream 实现一致(stream:true ⇔ 同一段里挂着 stream 实现)。旧契约在主仓装载期被显式跳过。
    // 探针一律在 `api.channel({...})` 这一段内取,不按整文件文本猜形状:整文件文本会把别处的 `caps:` 或 `stream: streamDocs` 误当本渠道声明(=假绿)。
    if (p.category === "channels") {
      const channelBlock = /(?:const\s+ingest\s*=\s*)?api\.channel\(\{([\s\S]*?)\n {2}\}\);/.exec(texts[0])?.[1] ?? "";
      ok(channelBlock.length > 0, `${tag}: 渠道 def 声明面可解析(api.channel({...}) 段;解析不到=主仓装载闸根本读不到 manifest_version)`);
      ok(/\bmanifest_version\s*:\s*2\b/.test(channelBlock), `${tag}: 渠道输出契约 v2(api.channel def 声明 manifest_version: 2)`);
      ok(!/sendCard\s*[:(]|\bChannelCard\b/.test(channelBlock), `${tag}: 单形态 send,无旧卡片中间形(def 段内 sendCard 属性位 / ChannelCard 类型)`);
      // 输出口两形都认:命名渲染器 `send: sendOutput`,或就地内联 `send: async (target, output) =>`(主仓 builtin 件迁出时的写法)。
      ok(/\bsend\s*:\s*(?:sendOutput\b|async\s*\(target,\s*output\))/.test(channelBlock), `${tag}: api.channel 单形态 send 挂载(sendOutput 命名形或内联箭头形;OutputDoc|string 渲染归渠道)`);
      const streamOn = /\bcaps\s*:\s*\{[^}]*\bstream\s*:\s*true\b/.test(channelBlock);
      // stream 实现在位同理:命名 `stream: streamDocs` 或内联 `stream: async (target, snapshots) =>`,都算真挂了实时面。
      const streamImpl = /\bstream\s*:\s*(?:streamDocs\b|async\s*\(target,\s*snapshots\))/.test(channelBlock);
      ok(streamOn === streamImpl, `${tag}: caps.stream 与 stream 实现一致(声明 ${streamOn},实现在位 ${streamImpl})`);
      // 主仓 format 注册表子集:数组形逐个裸 id 必须在内置集内(命名空间形或 "*" 放行);主仓不可查询时跳过(上方已注明)。
      // `formats: BUILTIN_OUTPUT_FORMATS.map((f) => f.id)` 直接吃宿主注册表(集合由宿主给定,市场侧无从手写),与数组形同权放行。
      const fmDerived = /\bcaps\s*:\s*\{[^}]*\bformats\s*:\s*BUILTIN_OUTPUT_FORMATS\b/.test(channelBlock);
      const fmMatch = fmDerived ? null : /\bcaps\s*:\s*\{[^}]*\bformats\s*:\s*\[([^\]]+)\]/.exec(channelBlock);
      const fmIds = fmMatch ? [...fmMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]) : [];
      if (builtinFormats.ids) {
        const outside = fmIds.filter((id) => id !== "*" && !id.includes(":") && !builtinFormats.ids.has(id));
        ok(fmDerived || outside.length === 0, `${tag}: caps.formats 是主仓 format 注册表子集(${fmDerived ? "整包派生自 BUILTIN_OUTPUT_FORMATS" : fmIds.join(",") || "缺"};越界 ${outside.join(",") || "无"})`);
      }
    }
  }
}

// ── README 插件目录表与索引一致性对账(条目数/名称集合/category+verified 列)──────────
const readmeAudit = (relPath, headingRe) => {
  const lines = readFileSync(join(root, relPath), "utf8").split("\n");
  const start = lines.findIndex((l) => headingRe.test(l));
  ok(start >= 0, `${relPath}: 有插件目录段`);
  if (start < 0) return;
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## /.test(lines[i])) break;
    const m = /^\| `([^`]+)` \| `([^`]+)` \| [^|]* \| `([^`]+)` \|/.exec(lines[i]);
    if (m) rows.push({ name: m[1], category: m[2], verified: m[3] });
  }
  ok(rows.length === plugins.length, `${relPath}: 表格条目数与索引一致(${plugins.length})`);
  const seen = new Set();
  for (const r of rows) {
    const p = names.has(r.name) && plugins.find((q) => q.name === r.name);
    ok(p !== false && p !== undefined, `${relPath}: 表格行 ${r.name} 在索引中`);
    ok(!seen.has(r.name), `${relPath}: 表格行 ${r.name} 不重复`);
    seen.add(r.name);
    if (!p) continue;
    ok(r.category === p.category, `${relPath}: ${r.name} 表格 category 与索引一致(${p.category})`);
    ok(r.verified === p.verified, `${relPath}: ${r.name} 表格 verified 与索引一致(${p.verified})`);
  }
  for (const p of plugins) ok(seen.has(p.name), `${relPath}: 索引条目 ${p.name} 在表格中`);
};
readmeAudit("README.md", /^## Catalog\s*$/);
readmeAudit("README.zh-CN.md", /^## 收录插件\s*$/);

console.log(fails ? `\n${fails} 项不过,拒绝上架` : "\nmarketplace.json 校验通过");
process.exit(fails ? 1 : 0);
