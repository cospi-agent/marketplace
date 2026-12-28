import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * macos-tray —— macOS 菜单栏(macOS menu bar)托盘插件的 **daemon 侧适配器**。
 *
 * 本文件不含任何 UI:它只负责 ① 拉起并看护 tray-mac 原生 helper(NDJSON over stdio),
 * ② 把「并行工单数 / 是否对外暴露」推给 helper,③ 执行 helper 回传的动作
 * (重启服务、取 daemon 凭据)。菜单渲染在 `tray-mac/`(SwiftPM 源码,源码分发不预编译),
 * 编译与运行由用户在本机完成,见同目录 README.md。
 *
 * 「是否对外暴露」在这里是**只读指示**,不是开关。主仓的暴露面由监听地址决定(`gw.json`
 * 的 `host`,优先级 flag > gw.json > COSPI_HOST > 127.0.0.1),而它在 daemon 启动时读一次
 * ——改完必须重启才生效。放一个勾选框是自欺欺人:点了不改变任何事,却会让人以为勾掉就收掉了。
 *
 * 为什么走 stdio 而不是回环 HTTP:helper 不需要端口、不需要 bearer token、不产生任何
 * 0.0.0.0 暴露面——代价是 helper 与 daemon 生命周期绑定(helper 是 daemon 的子进程),
 * 所以 `restart_cmd` 重启的是**整个服务**,重启后由新 daemon 重新拉起 helper。
 *
 * 可注入面(`helper_cmd` / `fetch`)只为单测零网络零 GUI 存在,不是给用户的配置项。
 */

/** 可注入子进程面(测试零外部进程):窄结构,只覆盖用到的 spawn 返回面子集。 */
interface ChildLike {
  stdin: { write(data: string): unknown; end?: () => void };
  stdout: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown };
  stderr?: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown };
  kill(signal?: string): boolean;
  on(event: "exit", cb: (code: number | null) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
}

type SpawnLike = (
  command: string,
  args: string[],
  opts?: { detached?: boolean },
) => ChildLike;

interface TrayConfig {
  /** 启动 tray helper 的命令 + 参数;缺省找 `<stateDir>/plugins/macos-tray/tray-mac/.build/release/TrayBar`。 */
  helper_cmd?: string[];
  /** 重启整个服务的 shell 命令(例:`cospi service restart`)。不配 = 菜单项回错误。 */
  restart_cmd?: string;
  /** 视为「工单已结束」的 stage 词表(默认 `["ready","ended","failed"]`)。 */
  done_stages?: string[];
  /** Panel 页地址;不配 = helper 侧「打开 Panel」置灰。 */
  panel_url?: string;
  /** 是否允许从菜单栏复制 daemon 凭据(默认开;置 false 则菜单项回错误)。 */
  token_action?: boolean;
  /** 可注入子进程面(测试用);缺省 `node:child_process` spawn。 */
  spawn?: SpawnLike;
}

/** helper → daemon 的一行请求;`id` 用于配对回包。 */
type ActionReq = { id?: unknown; op?: unknown; action?: unknown; value?: unknown };

const DEFAULT_DONE_STAGES = ["ready", "ended", "failed"];

/** 主仓的缺省监听面(无 gw.json / 坏文件时的兜底,与 readListenHostAt 同口径)。 */
const LOOPBACK = "127.0.0.1";

/** 与主仓 packages/cli/src/listen.ts 的 isLoopback 逐字一致:其余(0.0.0.0 / :: / 网卡 IP)都是对外暴露面。 */
function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** 读当前监听面。读不到或 JSON 坏 = 按环回处理(宁可少报,不把没暴露的报成暴露)。 */
function readBindHost(stateDir: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(stateDir, "gw.json"), "utf8"));
  } catch {
    return LOOPBACK;
  }
  if (typeof parsed !== "object" || parsed === null || !("host" in parsed)) return LOOPBACK;
  const host = parsed.host;
  return typeof host === "string" && host !== "" ? host : LOOPBACK;
}

function strList(v: unknown, fallback: string[]): string[] {
  if (!Array.isArray(v)) return fallback;
  const out = v.filter((x): x is string => typeof x === "string");
  return out.length ? out : fallback;
}

/** 从域事件上取 stage:主仓把 stage 挂在事件顶层,`data.stage` 为兜底位。 */
function stageOf(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  if ("stage" in e && typeof e.stage === "string") return e.stage;
  if ("data" in e && e.data && typeof e.data === "object" && "stage" in e.data && typeof e.data.stage === "string") {
    return e.data.stage;
  }
  return undefined;
}

/** 凭据掩码:只暴露长度与首尾,日志里永不出现完整值。 */
function mask(secret: string): string {
  return secret.length <= 6 ? "····" : `${secret.slice(0, 4)}····${secret.slice(-2)}(${secret.length})`;
}

export const manifest = {
  version: "1.0.1",
};

export default function setup(api: PluginApi, config: TrayConfig = {}): void {
  const cfg = config ?? {};
  const spawn: SpawnLike =
    cfg.spawn ??
    ((cmd, args, opts) =>
      // 与 signal.ts 同形:注入面缺席时才触真进程。
      nodeSpawn(cmd, args, { detached: opts?.detached, stdio: "pipe" }) as unknown as ChildLike);
  const doneStages = new Set(strList(cfg.done_stages, DEFAULT_DONE_STAGES));
  const log = (msg: string) => api.log(`macos-tray: ${api.redact(msg).text}`);

  /** 活跃工单 id 集合:并行工单数的唯一真源。 */
  const active = new Set<string>();
  let doneTotal = 0;
  /** 对外暴露态的唯一真源:启动时读一次监听面。改 `host` 要重启才生效,重启后这里会跟着变。 */
  const exposed = !isLoopback(readBindHost(api.stateDir));
  let child: ChildLike | null = null;
  let stdoutBuf = "";

  const snapshot = () => ({
    t: "state",
    active: active.size,
    done: doneTotal,
    exposed: exposed,
    panel: cfg.panel_url ?? "",
  });

  /** 一帧状态推给 helper;helper 不在就丢弃(不排队),重连时整帧重发。 */
  function push(): void {
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify(snapshot())}\n`);
    } catch {
      log("helper stdin 已断开,停止推送");
    }
  }

  function reply(req: ActionReq, payload: Record<string, unknown>): void {
    if (!child) return;
    try {
      child.stdin.write(`${JSON.stringify({ id: req.id, ...payload })}\n`);
    } catch {
      log("helper stdin 已断开,回包丢失");
    }
  }

  /** 起一个脱离 daemon 进程组的 shell 命令(重启:这条可能把 daemon 自己带走)。 */
  function sh(cmd: string): void {
    const c = spawn("/bin/sh", ["-c", cmd], { detached: true });
    c.on("error", (err) => log(`子进程启动失败: ${err.message}`));
    c.on("exit", (code) => log(`子进程退出 code=${code ?? "signal"}`));
  }

  function handleReq(req: ActionReq): void {
    if (req.op !== "action") return;
    if (typeof req.id !== "number") return; // 无 id 无法配对回包,丢弃
    switch (req.action) {
      case "open": {
        reply(req, { ok: true, text: cfg.panel_url ? "panel url sent" : "panel_url 未配置" });
        return;
      }
      case "restart": {
        if (!cfg.restart_cmd) {
          reply(req, { ok: false, text: "restart_cmd 未配置:插件不猜你的服务托管方式" });
          log("重启请求被拒:restart_cmd 未配置");
          return;
        }
        reply(req, { ok: true, text: "restart dispatched" });
        log(`派发重启: ${cfg.restart_cmd}`);
        sh(cfg.restart_cmd);
        return;
      }
      case "token": {
        if (cfg.token_action === false) {
          reply(req, { ok: false, text: "token_action 已关闭" });
          log("token 请求被拒:token_action=false");
          return;
        }
        let secret = "";
        try {
          secret = readFileSync(join(api.stateDir, "daemon.secret"), "utf8").trim();
        } catch {
          reply(req, { ok: false, text: "daemon.secret 不存在" });
          log("token 请求失败:读不到 daemon.secret");
          return;
        }
        if (!secret) {
          reply(req, { ok: false, text: "daemon.secret 为空" });
          return;
        }
        // 用户显式要求:整份 daemon 受信令牌交回 helper 写剪贴板。日志只记掩码形态。
        reply(req, { ok: true, secret: secret });
        log(`token 已交回 helper: ${mask(secret)}`);
        return;
      }
      default: {
        reply(req, { ok: false, text: `未知 action: ${String(req.action)}` });
      }
    }
  }

  /** helper 侧一行 = 一条 JSON 对象;按 \n 切,残行留在缓冲区等下一片。 */
  function onStdout(chunk: Buffer | string): void {
    stdoutBuf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    let nl = stdoutBuf.indexOf("\n");
    while (nl >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line) as ActionReq;
          if (parsed && typeof parsed === "object") handleReq(parsed);
        } catch {
          log(`helper 行解析失败,已丢弃: ${line.slice(0, 80)}`);
        }
      }
      nl = stdoutBuf.indexOf("\n");
    }
  }

  function launch(): void {
    const cmd = cfg.helper_cmd ?? [join(api.stateDir, "plugins/macos-tray/tray-mac/.build/release/TrayBar")];
    const [bin, ...args] = cmd;
    if (!cfg.helper_cmd && !existsSync(bin)) {
      log(`未找到 tray helper:${bin}(跳过启动,不猜测路径)`);
      return;
    }
    const c = spawn(bin, args, { detached: true });
    child = c;
    c.stdout.on("data", (chunk) => onStdout(chunk));
    c.stderr?.on("data", (chunk) =>
      log(`helper stderr: ${String(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")).trim()}`),
    );
    c.on("exit", (code) => {
      if (child !== c) return;
      child = null;
      log(`helper 退出 code=${code ?? "signal"};不自动复活(理由见 README 行为契约)`);
    });
    c.on("error", (err) => {
      if (child !== c) return;
      child = null;
      log(`helper 启动失败: ${err.message}`);
    });
    log(`helper 已启动: ${cmd.join(" ")}`);
    push();
  }

  // 并行工单数:开单入集,终态 stage 出集。计数只吃域事件,不查库(marketplace#25)。
  api.onEvent((e) => {
    if (typeof e.subject !== "string" || !e.subject.startsWith("ticket:")) return;
    const id = e.subject.slice("ticket:".length);
    if (e.type === "ticket.created") {
      if (active.has(id)) return;
      active.add(id);
      push();
      return;
    }
    if (e.type !== "stage.changed") return;
    const stage = stageOf(e);
    if (stage === undefined || !doneStages.has(stage)) return;
    if (!active.delete(id)) return;
    doneTotal += 1;
    push();
  });

  api.onStop(() => {
    if (!child) return;
    child.kill("SIGTERM");
    child = null;
  });

  launch();
}
