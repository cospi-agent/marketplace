// macos-tray 测试:零网络、零 GUI、零真子进程(spawn 与 fetch 全注入)。
// 跑法:node plugins/macos-tray/test.mjs
// 覆盖:①helper 缺席/启动/退出 ②并行工单计数(开单入集、终态出集、重复开单去重)
// ③stdio 残行重组 ④token 动作(成功/关闭/文件缺失)与**凭据零泄漏**断言
// ⑤restart_cmd 缺席拒绝与派发 ⑥对外暴露态只读自 gw.json 的 host ⑦onStop 杀 helper。
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, emitEvent, ok, finish } from "../../test/harness.mjs";

const { default: setup } = await import("./index.ts");

const SECRET = "daemon-s3cr3t-abcdef123456"; // 假凭据(仅测试内存 + 临时目录)

/** 假 helper 子进程:满足 index.ts 的 ChildLike 形状。 */
class FakeChild {
  constructor() {
    this.written = [];
    this.killed = null;
    this.dataHandlers = [];
    this.handlers = {};
    this.stdin = { write: (s) => this.written.push(s) };
    this.stdout = {
      on: (ev, cb) => {
        if (ev === "data") this.dataHandlers.push(cb);
      },
    };
    this.stderr = { on: () => {} };
  }
  /** 喂一片 stdout(可只喂半行)。 */
  feed(chunk) {
    for (const cb of this.dataHandlers) cb(chunk);
  }
  /** 取最后一帧解析后的 JSON。 */
  last() {
    return JSON.parse(this.written.at(-1));
  }
  kill(sig) {
    this.killed = sig;
    return true;
  }
  on(ev, cb) {
    this.handlers[ev] = cb;
  }
  exit(code) {
    this.handlers.exit?.(code);
  }
  fail(err) {
    this.handlers.error?.(err);
  }
}

/** 起一个带假 helper 的插件实例。 */
function boot(cfg = {}, { env = {}, seed } = {}) {
  const { api, calls } = makeApi({ secrets: [SECRET], env });
  if (seed !== undefined) writeFileSync(join(api.stateDir, "gw.json"), seed);
  const child = new FakeChild();
  const spawns = [];
  const spawn = (cmd, args, opts) => {
    const c = cmd === "/bin/sh" ? new FakeChild() : child;
    spawns.push({ cmd, args, opts, child: c });
    return c;
  };
  setup(api, { helper_cmd: ["TrayBar"], spawn, ...cfg });
  return { api, calls, child, spawns, spawn };
}

// ---- ① helper 启动面 ----
{
  const { api, calls } = makeApi();
  const seen = [];
  const spawn = (cmd, args, opts) => {
    seen.push([cmd, ...args]);
    return new FakeChild();
  };
  setup(api, { spawn }); // 不给 helper_cmd:缺省路径不存在
  ok(seen.length === 0, "helper 路径不存在 → 零 spawn(不猜路径)");
  ok(calls.logs.some((l) => l.includes("未找到 tray helper")), "helper 缺席 → 日志显式告警");
}
{
  const { child, spawns } = boot();
  ok(spawns.length === 1 && spawns[0].cmd === "TrayBar", "显式 helper_cmd → 按声明启动");
  ok(spawns[0].opts?.detached === true, "helper 以 detached 起(不随 daemon 一起被拖走)");
  ok(child.written.length === 1 && child.last().t === "state", "启动即推一帧初始状态");
  ok(child.last().active === 0 && child.last().exposed === false, "初始态:并行 0、公网不可达");
}

// ---- ② 并行工单计数 ----
{
  const { child, calls } = boot();
  await emitEvent(calls, "ticket.created", "ticket:t1");
  ok(child.last().active === 1, "ticket.created → 并行数 1");
  await emitEvent(calls, "ticket.created", "ticket:t1");
  ok(child.last().active === 1, "同票重复 created → 不重复计数");
  await emitEvent(calls, "ticket.created", "ticket:t2");
  ok(child.last().active === 2, "第二张票 → 并行数 2");
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "ready" });
  ok(child.last().active === 1 && child.last().done === 1, "终态 stage → 并行数回落、完成数 +1");
  await emitEvent(calls, "stage.changed", "ticket:t2", { stage: "working" });
  ok(child.last().active === 1, "非终态 stage(working) → 不动计数");
  await emitEvent(calls, "stage.changed", "ticket:t9", { stage: "ended" });
  ok(child.last().active === 1 && child.last().done === 1, "未跟踪的票 → 不动计数");
  await emitEvent(calls, "stage.changed", "ticket:ghost", { stage: "ended" });
  ok(child.last().active === 1, "陌生 subject(ticket:ghost 不在集合) → 不动计数");
  await emitEvent(calls, "stage.changed", "agent-mesh", { stage: "ended" });
  ok(child.last().active === 1, "非 ticket: 前缀 subject → 忽略");
}
{
  const { child, calls } = boot({ done_stages: ["closed"] });
  await emitEvent(calls, "ticket.created", "ticket:t1");
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "ended" });
  ok(child.last().active === 1, "done_stages 自定义后,词表外 stage 不销账");
  await emitEvent(calls, "stage.changed", "ticket:t1", { stage: "closed" });
  ok(child.last().active === 0, "done_stages 自定义生效");
}

// ---- ③ stdio 残行重组 ----
{
  const { child } = boot();
  child.feed('{"id":1,');
  child.feed('"op":"action","action":"restart"}\n');
  ok(child.written.some((l) => l.includes('"ok":false') && l.includes("restart_cmd")), "半行拼接后仍能解析并回包");
}
{
  const { child, calls } = boot();
  const before = child.written.length;
  child.feed("not-json\n");
  ok(child.written.length === before, "非 JSON 行 → 丢弃且不回包");
  ok(calls.logs.some((l) => l.includes("helper 行解析失败")), "非 JSON 行 → 留告警");
}

// ---- ④ token 动作 + 凭据零泄漏 ----
{
  const { api, calls, child } = (() => {
    const { api, calls } = makeApi({ secrets: [SECRET] });
    writeFileSync(join(api.stateDir, "daemon.secret"), SECRET);
    const child = new FakeChild();
    const spawn = () => child;
    setup(api, { helper_cmd: ["TrayBar"], spawn });
    return { api, calls, child };
  })();
  child.feed('{"id":1,"op":"action","action":"token"}\n');
  const frame = child.last();
  ok(frame.ok === true && frame.secret === SECRET, "token 动作 → 回包带完整 daemon.secret(用户显式选择)");
  ok(
    calls.logs.every((l) => !l.includes(SECRET)),
    "api.log 全程无凭据明文(只记掩码形态)",
  );
  ok(
    calls.redacted.length === calls.logs.length && calls.redacted.length > 0,
    "每条日志都过 api.redact(掩码在前置层做,redact 是兜底网)",
  );
  rmSync(join(api.stateDir, "daemon.secret"));
  child.written.length = 0;
  child.feed('{"id":2,"op":"action","action":"token"}\n');
  ok(child.last().ok === false, "daemon.secret 缺失 → 回 ok:false");
}
{
  const { api, child } = (() => {
    const { api } = makeApi({ secrets: [SECRET] });
    writeFileSync(join(api.stateDir, "daemon.secret"), SECRET);
    const child = new FakeChild();
    setup(api, { helper_cmd: ["TrayBar"], token_action: false, spawn: () => child });
    return { api, child };
  })();
  child.feed('{"id":3,"op":"action","action":"token"}\n');
  const frame = child.last();
  ok(frame.ok === false && frame.secret === undefined, "token_action=false → 拒绝且回包零凭据");
}
{
  const { child } = boot();
  child.feed('{"op":"action","action":"token"}\n'); // 无 id:无法配对回包
  ok(child.written.length === 1, "无 id 的请求行 → 不回包");
  child.written.length = 0;
  child.feed('{"id":4,"op":"ping"}\n');
  ok(child.written.length === 0, "op 非 action → 不回包");
}

// ---- ⑤ 重启 ----
{
  const { child, spawns } = boot();
  child.feed('{"id":5,"op":"action","action":"restart"}\n');
  ok(child.last().ok === false, "restart_cmd 未配置 → 拒绝(不猜托管方式)");
  ok(spawns.length === 1, "restart_cmd 未配置 → 零子进程");
}
{
  const { child, spawns, calls } = boot({ restart_cmd: "cospi service restart" });
  child.feed('{"id":6,"op":"action","action":"restart"}\n');
  const sh = spawns.find((s) => s.cmd === "/bin/sh");
  ok(sh && sh.args.join(" ").includes("cospi service restart"), "restart_cmd 配置后 → 经 sh -c 派发");
  ok(sh && sh.opts?.detached === true, "重启子进程 detached(daemon 自己会先死)");
  ok(calls.logs.some((l) => l.includes("派发重启")), "重启派发留痕");
}

// ---- ⑥ 对外暴露态:唯一真源是 gw.json 的 host(只读指示,不是开关) ----
{
  const { child } = boot();
  ok(child.last().exposed === false, "无 gw.json → exposed:false(宁可少报,不把没暴露的报成暴露)");
}
{
  const cases = [
    ["0.0.0.0", true, "IPv4 通配"],
    ["::", true, "IPv6 通配"],
    ["192.168.3.105", true, "具体网卡 IP"],
    ["127.0.0.1", false, "IPv4 环回"],
    ["localhost", false, "localhost"],
    ["::1", false, "IPv6 环回"],
  ];
  for (const [host, want, label] of cases) {
    const { child } = boot({}, { seed: JSON.stringify({ host }) });
    ok(child.last().exposed === want, `host="${host}"(${label}) → exposed:${want}`);
  }
}
{
  const { child } = boot({}, { seed: "{ 坏 JSON" });
  ok(child.last().exposed === false, "gw.json 坏 → 按环回处理");
  const { child: empty } = boot({}, { seed: JSON.stringify({ host: "" }) });
  ok(empty.last().exposed === false, "host 空串 → 按环回处理");
  const { child: noHost } = boot({}, { seed: JSON.stringify({ port: 3480 }) });
  ok(noHost.last().exposed === false, "gw.json 无 host 字段 → 按环回处理");
}
{
  // expose 已从协议里删除:菜单点它只会走 default 分支回错误,不再改任何状态
  const { child } = boot({}, { seed: JSON.stringify({ host: "0.0.0.0" }) });
  child.written.length = 0;
  child.feed('{"id":7,"op":"action","action":"expose","value":true}\n');
  ok(child.last().ok === false, "残留的 expose 请求 → 回 ok:false");
  ok(child.written.length === 1, "只回一帧错误,不附带 state 帧(暴露态不被动)");
}

// ---- ⑦ onStop ----
{
  const { child, calls } = boot();
  const stop = calls.stops.at(-1);
  ok(typeof stop === "function", "注册 onStop 钩子");
  stop();
  ok(child.killed === "SIGTERM", "onStop → SIGTERM 杀 helper");
  child.written.length = 0;
  stop();
  ok(child.written.length === 0, "helper 已摘除 → 二次 onStop 不再写");
}

finish();
