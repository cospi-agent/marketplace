#!/usr/bin/env node
// marketplace.json 校验门:结构/命名/权限/来源/完整性(sha256)。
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
// 可选元数据(主仓 loader 忽略,市场侧审计/检索用;目录式插件=plugins/<name>/index.ts + README.md + test.mjs)
const CATEGORIES = new Set(["automation", "channels", "knowledge", "devtools", "runners"]);
const CAPS = new Set(["ephemeral", "deployed"]);
const DIR_LAYOUT_RE = /^plugins\/[^/]+\/index\.ts$/;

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

const index = JSON.parse(readFileSync(join(root, "marketplace.json"), "utf8"));
ok(typeof index.name === "string" && index.name.length > 0, `市场名: ${index.name ?? "(缺)"}`);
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
  ok(
    p.category === undefined || (typeof p.category === "string" && CATEGORIES.has(p.category)),
    `${tag}: category 合法(可选:${[...CATEGORIES].join("/")})`,
    true
  );
  ok(
    p.capabilities === undefined ||
      (Array.isArray(p.capabilities) && p.capabilities.length > 0 && p.capabilities.every((c) => CAPS.has(c))),
    `${tag}: capabilities 档合法(可选:ephemeral/deployed)`,
    true
  );

  const hasFile = typeof p.file === "string";
  const hasEntry = typeof p.entry === "string";
  ok(hasFile !== hasEntry, `${tag}: file/entry 恰好一个`);
  if (hasEntry) {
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

console.log(fails ? `\n${fails} 项不过,拒绝上架` : "\nmarketplace.json 校验通过");
process.exit(fails ? 1 : 0);
