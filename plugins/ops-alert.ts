import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * ops-alert —— 运维、漂移与预算告警聚合(issue #2 团队向治理)。
 * 订阅域事件,把资产漂移(asset.drift)、预算告警(budget.soft)、阶段失败(stage.changed failed)
 * 聚合成带冷却窗口的告警,经效果队列(once 键防风暴)发到运维 Webhook;失败抛回效果队列退避重试。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄):
 *   { "module": "<stateDir>/plugins/ops-alert.ts", "name": "ops-alert", "enabled": true,
 *     "permissions": ["events", "effect"],
 *     "config": {
 *       "cooldown_s": 300,
 *       "events": ["asset.drift", "budget.soft", "stage.changed"],
 *       "min_failures": 3
 *     } }
 *   凭据不进 config(issue#22 终态):cospi env set ops-alert:OPS_ALERT_WEBHOOK <值>;私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 能力面对账:events=api.onEvent 订阅域事件,effect=api.effect 入队告警 + api.onEffect("alert")
 *   出站投递(同一效果队列/退避);两项声明与实际使用严格一致,无多余能力。
 * - 失败聚合:stage.changed 且 data.stage==="failed" 按 subject 计连续失败数,< min_failures
 *   (缺省 3)不告警;达阈值才告警并清零。非失败阶段变更打断连续性、计数清零,不告警。
 * - 冷却去重:告警键=(type,subject),<stateDir>/ops-alert.json 记每键 last_sent;cooldown_s
 *   (缺省 300s)内重复事件直接吞掉(api.log),不重复告警。
 * - 防风暴双保险:效果 once 键 `alert:<type>:<subject>:<分钟时间片>` + 冷却窗口——同一逻辑告警
 *   至多一行,效果重试复用原行不重复生效。
 * - 出站零外泄:告警载荷(summary 含事件 data 摘要,如 asset.drift 的 diff)入队前与投递前
 *   各过一次 api.redact,body 无明文。
 * - 事件白名单 events(缺省 ["asset.drift","budget.soft","stage.changed"]),名单外一律忽略。
 * - 网络面可注入:cfg.fetch 缺省 globalThis.fetch;出站 AbortSignal.timeout(10_000) 并随
 *   onStop 中止(在途投递不悬空,中断由效果队列重试补发)。
 * - 状态表(failures=subject→连续失败数,last_sent=键→最近告警时刻 ms)上限 512,超出淘汰最早项。
 */

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.3",
  env: [
    { name: "OPS_ALERT_WEBHOOK", scope: "private", required: true, secret: true, desc: "告警卡片投递的 Webhook 地址(webhook_url,自带鉴权路径)" },
  ],
};

interface OpsAlertConfig {
  /** 同键告警冷却窗口(秒),缺省 300。 */
  cooldown_s?: number;
  /** 监听的域事件类型白名单,缺省 ["asset.drift","budget.soft","stage.changed"]。 */
  events?: string[];
  /** stage.changed 连续失败告警阈值,缺省 3。 */
  min_failures?: number;
  /** 注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
}

/** 状态文件 <stateDir>/ops-alert.json 形状。 */
interface OpsAlertState {
  /** 告警键 `${type}:${subject}` → 最近告警时刻(ms)。 */
  last_sent: Record<string, number>;
  /** subject → 连续失败数(stage.changed failed 用)。 */
  failures: Record<string, number>;
}

const MAX_ENTRIES = 512; // 无界表上限:超出淘汰最早项

export default function setup(api: PluginApi, config: OpsAlertConfig): void {
  const webhookUrl = api.env.require("OPS_ALERT_WEBHOOK"); // 私键 ops-alert:OPS_ALERT_WEBHOOK(缺=装载闸先拦,require 兜底 fail-loud)
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const cooldownMs = (config.cooldown_s ?? 300) * 1000;
  const minFailures = config.min_failures ?? 3;
  const types = config.events ?? ["asset.drift", "budget.soft", "stage.changed"];
  const stateFile = join(api.stateDir, "ops-alert.json");
  const shutdown = new AbortController(); // 停机时中止在途投递
  api.onStop(() => shutdown.abort());

  const load = (): OpsAlertState => {
    let parsed: Partial<OpsAlertState> = {};
    try {
      parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Partial<OpsAlertState>;
    } catch {
      // 无文件/坏文件=空态(重建,不吞业务错误)
    }
    return {
      last_sent: parsed.last_sent && typeof parsed.last_sent === "object" ? parsed.last_sent : {},
      failures: parsed.failures && typeof parsed.failures === "object" ? parsed.failures : {},
    };
  };
  const save = (st: OpsAlertState): void => writeFileSync(stateFile, JSON.stringify(st));
  const setCap = (tab: Record<string, unknown>, key: string, value: unknown): void => {
    tab[key] = value;
    const keys = Object.keys(tab);
    if (keys.length > MAX_ENTRIES) delete tab[keys[0]]; // 插入序最早
  };

  // 告警入队(冷却 + once 键双去重);返回是否真的入了队
  function raise(type: string, subject: string, data: Record<string, unknown>): boolean {
    const now = Date.now();
    const key = `${type}:${subject}`;
    const st = load();
    const last = st.last_sent[key];
    if (last !== undefined && now - last < cooldownMs) {
      api.log(`ops-alert: ${key} 冷却中,吞掉重复事件`);
      return false;
    }
    const dataSummary =
      Object.entries(data)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ") || "(无)";
    // summary 含事件 data 摘要(asset.drift 的 diff 等),入队前先脱敏——效果行不落明文
    const summary = api.redact(`告警 ${type} ${subject} ${dataSummary}`).text;
    const r = api.effect({
      kind: "alert",
      payload: { type, subject, summary, ts: new Date(now).toISOString() },
      once: `alert:${type}:${subject}:${Math.floor(now / 60_000)}`,
    });
    const st2 = load();
    setCap(st2.last_sent, key, now);
    save(st2);
    api.log(`ops-alert: 告警 ${key}${r.deduped ? "(once 去重)" : ""}`);
    return true;
  }

  api.onEvent((e) => {
    const type = String(e.type ?? "");
    if (!types.includes(type)) return; // 白名单外忽略
    const subject = String(e.subject ?? "");
    const data = (e.data && typeof e.data === "object" ? e.data : {}) as Record<string, unknown>;
    if (type === "stage.changed") {
      const st = load();
      if (String(data.stage ?? "") !== "failed") {
        if (st.failures[subject] !== undefined) {
          delete st.failures[subject]; // 非失败阶段打断连续性
          save(st);
        }
        return; // 阶段推进不告警
      }
      const n = (st.failures[subject] ?? 0) + 1;
      if (n < minFailures) {
        setCap(st.failures, subject, n);
        save(st);
        api.log(`ops-alert: ${subject} 连续失败 ${n}/${minFailures},未达阈值`);
        return;
      }
      delete st.failures[subject]; // 达阈值告警并清零
      save(st);
    }
    raise(type, subject, data);
  });

  // effect:告警投递(失败 throw → 效果队列退避重试,不丢告警)
  api.onEffect("alert", async (payload: Record<string, unknown>) => {
    const text = api.redact(String(payload.summary ?? "")).text;
    const body = api.redact(
      JSON.stringify({ text, type: payload.type, subject: payload.subject, ts: payload.ts }),
    ).text;
    const res = await doFetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.any([AbortSignal.timeout(10_000), shutdown.signal]),
    });
    if (!res.ok) throw new Error(`ops-alert: webhook ${res.status}`); // 抛回效果队列退避重试
    api.log(`ops-alert: 已投递 ${String(payload.type ?? "")} ${String(payload.subject ?? "")}`);
  });
  api.log(`ops-alert ready: 监听 ${types.join(",")},冷却 ${cooldownMs / 1000}s,失败阈值 ${minFailures}`);
}
