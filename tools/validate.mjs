#!/usr/bin/env node
// marketplace.json 校验门:结构/命名/权限/宿主能力声明(requires_host/min_core_version/transport)/来源/完整性(sha256)/元数据(category、verified)/README 对账。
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

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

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
