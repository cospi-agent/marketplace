// plugins/deepwiki.ts 测试:cron + git 自拼装 wiki 派单。零网络——git 操作全走本地 bare 仓路径。
// 覆盖:缺 repos 静默、interval/alias 透传、首拉 clone+派单文本契约、sha 门跳过、HEAD 变化再派、
//      clone 失败明确日志零派单。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeApi, ok, finish } from "./harness.mjs";

const { default: setup } = await import("../plugins/deepwiki.ts");

// ---- ① 缺 repos:装载即静默,零 cron ----
{
  const { api, calls } = makeApi();
  setup(api, {});
  ok(calls.logs.includes("no repos configured") && calls.every.length === 0, "①无 repos:提示并不注册 cron");
}

// ---- 本地 bare 源仓(真 git,零网络) ----
const sandbox = mkdtempSync(join(tmpdir(), "cospi-deepwiki-"));
const src = join(sandbox, "src.git");
execFileSync("git", ["init", "-q", "--bare", "-b", "main", src]);
const work = join(sandbox, "work");
execFileSync("git", ["clone", "-q", src, work]);
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
git(work, "config", "user.email", "t@t");
git(work, "config", "user.name", "t");
writeFileSync(join(work, "README.md"), "hello\n");
git(work, "add", "-A");
git(work, "commit", "-qm", "seed");
git(work, "push", "-q", "origin", "main");

// ---- ②③④ 派单生命周期 ----
{
  const { api, calls } = makeApi();
  setup(api, { repos: [{ name: "demo", url: src }], interval_s: 777, alias: "worker" });
  ok(calls.every.length === 1 && calls.every[0].seconds === 777, "②interval_s 透传(777)");

  await calls.every[0].job();
  ok(
    calls.submit.length === 1 && calls.submit[0].channel === "cron:deepwiki" && calls.submit[0].alias === "worker",
    "②首拉 clone + 派单(channel/alias 透传)"
  );
  ok(String(calls.submit[0].text).includes("overview.md") && String(calls.submit[0].text).includes(join(api.stateDir, "wiki", "demo")), "②派单文本含产物契约与 wiki 目录");

  // ③ sha 门:HEAD 未动 + wiki 产物在 → 跳过
  mkdirSync(join(api.stateDir, "wiki", "demo"), { recursive: true });
  writeFileSync(join(api.stateDir, "wiki", "demo", "overview.md"), "# w\n");
  await calls.every[0].job();
  ok(calls.submit.length === 1 && calls.logs.some((l) => l.includes("无变化,跳过派单")), "③sha 门:HEAD 未动零重复派单");

  // ④ HEAD 变化 → 重新派单(pull --ff-only 增量)
  writeFileSync(join(work, "next.txt"), "x\n");
  git(work, "add", "-A");
  git(work, "commit", "-qm", "next");
  git(work, "push", "-q", "origin", "main");
  await calls.every[0].job();
  ok(calls.submit.length === 2, "④HEAD 变化 → 重新派单");
  ok(existsSync(join(api.stateDir, "repos", "demo", ".git")), "④托管仓落 <stateDir>/repos/<name>");
}

// ---- ⑤ clone 失败:明确日志、零派单、不崩溃 ----
{
  const { api, calls } = makeApi();
  setup(api, { repos: [{ name: "bad", url: join(sandbox, "missing.git") }] });
  await calls.every[0].job();
  ok(calls.submit.length === 0 && calls.logs.some((l) => l.includes("git bad failed")), "⑤clone 失败:日志明确零派单");
}

rmSync(sandbox, { recursive: true, force: true });
finish();
