// macos-tray 测试:零网络、零 GUI、零真子进程(spawn 与 fetch 全注入)。
// 跑法:node plugins/macos-tray/test.mjs
// 覆盖:①helper 缺席/启动/退出 ②并行工单计数(开单入集、终态出集、重复开单去重)
// ③stdio 残行重组 ④token 动作(成功/关闭/文件缺失)与**凭据零泄漏**断言
// ⑤restart_cmd 缺席拒绝与派发 ⑥expose 乐观翻转 + 探针实测校正 ⑦onStop 杀 helper。
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, mockFetch, res, emitEvent, ok, finish } from "../../test/harness.mjs";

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
function boot(cfg = {}, env = {}) {
  const { api, calls } = makeApi({ secrets: [SECRET], env });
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
  const { child, spawns, calls } = boot({ restart_cmd: "launchctl kickstart -k gui/501/com.cospi.daemon" });
  child.feed('{"id":6,"op":"action","action":"restart"}\n');
  const sh = spawns.find((s) => s.cmd === "/bin/sh");
  ok(sh && sh.args.join(" ").includes("launchctl kickstart"), "restart_cmd 配置后 → 经 sh -c 派发");
  ok(sh && sh.opts?.detached === true, "重启子进程 detached(daemon 自己会先死)");
  ok(calls.logs.some((l) => l.includes("派发重启")), "重启派发留痕");
}

// ---- ⑥ 公网暴露:乐观翻转 + 探针校正 ----
{
  const { child, calls } = boot({ expose_cmd: "echo up", unexpose_cmd: "echo down" });
  child.feed('{"id":7,"op":"action","action":"expose","value":true}\n');
  ok(child.written.some((l) => l.includes('"id":7')), "expose 回包带配对 id");
  const frames = child.written.map((l) => JSON.parse(l));
  ok(frames.some((f) => f.t === "state" && f.exposed === true), "expose=true → 立即推 exposed:true");
  child.written.length = 0;
  child.feed('{"id":8,"op":"action","action":"expose","value":false}\n');
  const off = child.written.map((l) => JSON.parse(l)).find((f) => f.t === "state");
  ok(off && off.exposed === false, "expose=false → 推 exposed:false");
}
{
  const { child, calls } = boot({
    probe_url: "https://tunnel.example.test/ping",
    probe_interval_s: 5,
    expose_cmd: "cloudflared tunnel --url http://127.0.0.1:7787",
  });
  ok(calls.every.length === 1 && calls.every[0].seconds === 5, "probe_url → 注册定时探针(间隔可配)");
  child.feed('{"id":9,"op":"action","action":"expose","value":true}\n');
  ok(child.written.some((l) => JSON.parse(l).exposed === true), "翻转后先乐观置 true");
  const probe = calls.every[0].job;
  await probe();
  const corrected = child.written.map((l) => JSON.parse(l)).filter((f) => f.t === "state").at(-1);
  ok(corrected.exposed === false, "探针不可达 → 实测校正回 false(进程起来 ≠ 公网可达)");
  ok(calls.logs.some((l) => l.includes("探针失败") || l.includes("实测")), "探针结果留痕");
}
{
  const { api, calls } = makeApi();
  const { fetch, calls: probeCalls } = mockFetch(() => res(200, {}));
  const child = new FakeChild();
  setup(api, {
    helper_cmd: ["TrayBar"],
    probe_url: "https://tunnel.example.test/ping",
    expose_cmd: "cloudflared tunnel --url http://127.0.0.1:7787",
    spawn: () => child,
    fetch,
  });
  child.feed('{"id":10,"op":"action","action":"expose","value":true}\n');
  ok(child.written.some((l) => JSON.parse(l).exposed === true), "注入 fetch 前:乐观置 true");
  await calls.every[0].job();
  const last = child.written.map((l) => JSON.parse(l)).filter((f) => f.t === "state").at(-1);
  ok(last.exposed === true, "探针 200 → 实测可达,保持 true");
  ok(
    probeCalls.length === 1 && probeCalls[0].url === "https://tunnel.example.test/ping" && probeCalls[0].method === "GET",
    "探针只走注入 fetch 的 GET(零真网络、零凭据头)",
  );
  ok(
    probeCalls.every((c) => !Object.keys(c.headers).includes("authorization")),
    "探针请求不带任何鉴权头",
  );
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
