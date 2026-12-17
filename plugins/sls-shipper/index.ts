import { Buffer } from "node:buffer";
import { createHash, createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginApi } from "@cospi/plugin";

/**
 * sls-shipper —— cospi 域事件批量投递阿里云 SLS(日志服务),兼作 ES/Loki 等日志后端插件模板(cospi#87 A7①)。
 *
 * 分层(换后端只换适配层,README 附 ES/Loki 样例):
 * - 采集层:api.onEvent 订阅域事件 → 出站脱敏(密钥特征打码 + api.redact)→ 双阈值攒批 → fetch 直投;
 *   失败指数退避重试、上限整批丢弃并计数,绝不 throw 出插件边界。
 * - 适配层(LogAdapter:encode/endpoint/auth):sign 模式=AK/SK HMAC-SHA1 签名 PutLogs(未压缩 protobuf
 *   LogGroup,node:crypto 自签名,零 SDK);webtracking 模式=免签 JSON(<logstore>/track,控制台开 Web Tracking)。
 *
 * 登记(市场安装器会自动写进 <stateDir>/plugins.json;手装照抄,凭据零明文):
 *   { "module": "<stateDir>/plugins/sls-shipper.ts", "name": "sls-shipper", "enabled": true,
 *     "permissions": ["events", "cron"],
 *     "config": {
 *       "project": "cospi-prod", "logstore": "cospi-events", "region": "cn-hangzhou",
 *       "batch_max": 50, "flush_interval_s": 30
 *     } }
 *   凭据不进 config(issue#22 终态):sign 模式 cospi env set sls-shipper:SLS_ACCESS_KEY_ID <值>
 *   与 sls-shipper:SLS_ACCESS_KEY_SECRET <值>;私键 `<插件名>:<KEY>`,api.env 读取。
 *
 * 关键设计与不变量:
 * - 能力面对账:events=api.onEvent 收域事件,cron=api.every 定时 flush 与退避重试节拍;仅此两项,无挂名。
 * - 攒批双阈值:batch_max 条立即投递;flush_interval_s 定时兜底;重试期间新事件落 open 桶,不丢、不混批。
 * - 失败退避:整批重试,间隔 retry_base_s×2^(n-1) 封顶 retry_max_s,满 max_retries 整批丢弃并计数
 *   (sent/dropped 落 <stateDir>/sls-shipper.json);onEvent/定时任务全 try/catch,失败只记日志,绝不向上抛。
 * - 出站零外泄:每条记录入批前过三道——密钥特征打码(形制规则 + 键值对/凭据字面量值替换)、已解析凭据
 *   (AK/SK)逐字替换、api.redact 引擎凭据名单;错误信息同样脱敏(报因不报值)。
 * - 网络面可注入:cfg.fetch 缺省 globalThis.fetch;cfg.now 缺省 Date.now(测试缝);出站
 *   AbortSignal.timeout(10_000) 并随 onStop 中止(在途投递不悬空,未发批次随丢弃计数落账)。
 */

/** 可注入网络面(测试零网络):窄结构 fetch,不绑具体响应类。 */
type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** manifest env 声明(issue#21/#22):与 marketplace.json 条目同口径(validate 硬门交叉对账),
 *  手装(本地文件 install)经 parseHostDecl 同样登记——api.env 读取要求声明已登记,缺声明即抛。 */
export const manifest = {
  version: "1.0.3",
  env: [
    { name: "SLS_ACCESS_KEY_ID", scope: "private", required: false, secret: true, desc: "阿里云 AccessKeyId(sign 模式必填;webtracking 免签不用)" },
    { name: "SLS_ACCESS_KEY_SECRET", scope: "private", required: false, secret: true, desc: "阿里云 AccessKeySecret(sign 模式必填)" },
  ],
};

/** 一条待投递日志(采集层归一形状;ES/Loki 等适配层共用)。 */
export interface LogRecord {
  /** 事件时间 ISO8601(域事件 ts,缺失兜底 now)。 */
  ts: string;
  /** 事件时间 UNIX 秒(SLS Log.Time)。 */
  time: number;
  /** 域事件类型(已脱敏)。 */
  type: string;
  /** 域事件 subject(已脱敏)。 */
  subject: string;
  /** 事件 data 的脱敏 JSON 串。 */
  data: string;
}

/** 后端适配层:encode/endpoint/auth 三件套;换 ES/Loki 只实现本接口(README 附样例)。 */
export interface LogAdapter {
  request(records: LogRecord[]): { url: string; headers: Record<string, string>; body: string | Uint8Array };
}

export interface SlsShipperConfig {
  /** SLS Project 名(缺省入口按 <project>.<region>.log.aliyuncs.com 拼)。 */
  project: string;
  /** SLS Logstore 名。 */
  logstore: string;
  /** 地域(如 cn-hangzhou);未配 endpoint 时必填,用于拼缺省入口。 */
  region?: string;
  /** 显式服务入口(含 scheme,如 https://cospi-prod.cn-hangzhou.log.aliyuncs.com);缺省按 project/region 拼。 */
  endpoint?: string;
  /** 投递形态:sign(默认,AK/SK 签名 PutLogs)/ webtracking(免签)。 */
  mode?: "sign" | "webtracking";
  /** SLS 日志主题(LogGroup.Topic),可选。 */
  topic?: string;
  /** SLS 日志来源(LogGroup.Source),缺省 "cospi"。 */
  source?: string;
  /** 域事件类型白名单,缺省全收。 */
  events?: string[];
  /** 攒批条数阈值(达到即投递),缺省 50。 */
  batch_max?: number;
  /** 定时 flush 间隔(秒),缺省 30。 */
  flush_interval_s?: number;
  /** 单批失败后的最大重试次数(首次投递另计),缺省 5。 */
  max_retries?: number;
  /** 重试退避基数(秒),缺省 5(第 n 次重试等 base×2^(n-1))。 */
  retry_base_s?: number;
  /** 重试退避封顶(秒),缺省 300。 */
  retry_max_s?: number;
  /** 未投递缓冲上限(条),超出丢最旧并计数,缺省 2000。 */
  max_buffer?: number;
  /** 测试注入的网络面;缺省 globalThis.fetch。 */
  fetch?: FetchLike;
  /** 测试注入的时钟;缺省 Date.now。 */
  now?: () => number;
}

// ── 明文密钥形制(core/src/secrets.ts issue#42/#64 唯一真源的形制副本,与 fn-distill/cloudflare-runner
//    同款,勿另立清单):命中整段打码,不留残值 ──
const SECRET_FORM_RES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/gi,
  /[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY)[A-Z0-9_]*[ \t]*[:=][ \t]*["'][^"'\s]{6,}["']/g,
  /\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*\s*[:=]\s*["'][^"'\s]{8,}["']/g,
  /^[ \t]*[A-Z0-9_]*_(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*[ \t]*=[ \t]*\S+/gm, // 打码要吞全值(探测只需命中首字符)
];

// ── 值替换层(键名词汇与上表同源;覆盖无引文键值对/Authorization 头/阿里云 AK/连接串等形制表不吞值的形态)──
const SECRET_VALUE_RES: Array<[RegExp, string]> = [
  [/\bLTAI[A-Za-z0-9]{12,}\b/g, "[REDACTED]"], // 阿里云 AccessKeyId 形态
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/(\b(?:authorization|proxy-authorization)["']?\s*[:=]\s*)[^"\n]+/gi, "$1[REDACTED]"], // 值到引文/行界,不越界吞后文
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?)[A-Za-z0-9_]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;&)}\]]+)/gi, "$1[REDACTED]"],
  [/(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|mssql|sqlserver):\/\/[^\s/'"]*):([^\s/'"]+)@/gi, "$1:[REDACTED]@"],
];

/** 密钥特征打码:形制命中整段替换 + 值替换层(出站前必过)。 */
export function maskSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_FORM_RES) out = out.replace(re, "[REDACTED]");
  for (const [re, rep] of SECRET_VALUE_RES) out = out.replace(re, rep);
  return out;
}

/** 结构化 data 的递归打码:键名命中凭据词汇的值整体换 [REDACTED],字符串值过 maskSecrets。 */
function maskDeep(value: unknown): unknown {
  if (typeof value === "string") return maskSecrets(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|AUTHORIZATION)[A-Za-z0-9_]*/i.test(k)
        ? "[REDACTED]"
        : maskDeep(v);
    }
    return out;
  }
  return value;
}

// ── protobuf 编码(SLS LogGroup,sls.proto 字段号:Log{Time=1,Contents=2},Content{Key=1,Value=2},
//    LogGroup{Logs=1,Topic=3,Source=4};未压缩投递,免 lz4 依赖)──
function varint(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function fieldVarint(field: number, v: number): number[] {
  return [...varint(field << 3), ...varint(v)];
}

function fieldBytes(field: number, bytes: number[]): number[] {
  return [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes];
}

function fieldStr(field: number, s: string): number[] {
  return fieldBytes(field, [...Buffer.from(s, "utf8")]);
}

/** LogRecord[] → SLS protobuf LogGroup 字节(单批一次投递的请求体)。 */
export function encodeLogGroup(records: LogRecord[], topic?: string, source?: string): Uint8Array {
  const out: number[] = [];
  for (const r of records) {
    const log: number[] = [...fieldVarint(1, r.time)]; // Log.Time
    for (const [k, v] of [["ts", r.ts], ["type", r.type], ["subject", r.subject], ["data", r.data]]) {
      log.push(...fieldBytes(2, [...fieldStr(1, k), ...fieldStr(2, v)])); // Log.Contents{Key,Value}
    }
    out.push(...fieldBytes(1, log)); // LogGroup.Logs
  }
  if (topic) out.push(...fieldStr(3, topic)); // LogGroup.Topic
  if (source) out.push(...fieldStr(4, source)); // LogGroup.Source
  return Uint8Array.from(out);
}

/**
 * 适配层:sign 模式(AK/SK HMAC-SHA1 签名 PutLogs)。
 * 线协议:SLS HTTP API 0.6.0,POST /logstores/<logstore>,Content-Type: application/x-protobuf,
 * 体=未压缩 protobuf LogGroup;SignString = "POST\n<Content-MD5 大写 hex>\napplication/x-protobuf\n
 * <Date RFC822 GMT>\n<x-log-* 升序 k:v 换行>\n/logstores/<logstore>",Signature=base64(hmac-sha1)。
 */
export function makeSlsSignAdapter(opts: {
  endpoint: string;
  logstore: string;
  topic?: string;
  source?: string;
  akid: string;
  secret: string;
  now: () => number;
}): LogAdapter {
  const resource = `/logstores/${opts.logstore}`;
  return {
    request(records) {
      const body = encodeLogGroup(records, opts.topic, opts.source);
      const md5 = createHash("md5").update(body).digest("hex").toUpperCase();
      const date = new Date(opts.now()).toUTCString();
      const headers: Record<string, string> = {
        "content-type": "application/x-protobuf",
        "content-md5": md5,
        date,
        "x-log-apiversion": "0.6.0",
        "x-log-signaturemethod": "hmac-sha1",
        "x-log-bodyrawsize": String(body.byteLength),
      };
      const canoHeaders = Object.keys(headers)
        .filter((k) => k.startsWith("x-log-") || k.startsWith("x-acs-"))
        .sort()
        .map((k) => `${k}:${headers[k]}`)
        .join("\n");
      const signStr = ["POST", md5, "application/x-protobuf", date, canoHeaders, resource].join("\n");
      const sig = createHmac("sha1", opts.secret).update(signStr, "utf8").digest("base64");
      headers.authorization = `LOG ${opts.akid}:${sig}`;
      return { url: `${opts.endpoint}${resource}`, headers, body };
    },
  };
}

/**
 * 适配层:webtracking 模式(免签)。线协议:SLS WebTracking 批量写入(PutWebtracking 形),
 * POST /logstores/<logstore>/track,Content-Type: application/json,体={"__topic__","__source__",
 * "__logs__":[{ts,type,subject,data},…]},随 x-log-apiversion/x-log-bodyrawsize;不签名、不带 AK。
 * 限制:需控制台开 Web Tracking(=匿名互联网写入),日志时间取服务端到达时间。
 */
export function makeSlsWebtrackingAdapter(opts: {
  endpoint: string;
  logstore: string;
  topic?: string;
  source?: string;
}): LogAdapter {
  return {
    request(records) {
      const logs = records.map((r) => ({ ts: r.ts, type: r.type, subject: r.subject, data: r.data }));
      const body = JSON.stringify({ __topic__: opts.topic ?? "", __source__: opts.source ?? "cospi", __logs__: logs });
      return {
        url: `${opts.endpoint}/logstores/${opts.logstore}/track`,
        headers: {
          "content-type": "application/json",
          "x-log-apiversion": "0.6.0",
          "x-log-bodyrawsize": String(Buffer.byteLength(body, "utf8")),
        },
        body,
      };
    },
  };
}

function intIn(v: unknown, dflt: number, lo: number, hi: number, name: string): number {
  const n = v === undefined ? dflt : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < lo || n > hi) {
    throw new Error(`sls-shipper: ${name} 须为 ${lo}..${hi} 整数`);
  }
  return n;
}

export default function setup(api: PluginApi, config: SlsShipperConfig): void {
  // ── 配置硬闸(fail-closed,装载即拒)──
  if (!config?.project || typeof config.project !== "string") throw new Error("sls-shipper: project 必填(SLS Project 名)");
  if (!config.logstore || typeof config.logstore !== "string") throw new Error("sls-shipper: logstore 必填(SLS Logstore 名)");
  const mode = config.mode ?? "sign";
  if (mode !== "sign" && mode !== "webtracking") throw new Error("sls-shipper: mode 仅支持 sign|webtracking");
  let endpoint = "";
  if (config.endpoint !== undefined) {
    let u: URL;
    try {
      u = new URL(config.endpoint);
    } catch {
      throw new Error("sls-shipper: endpoint 不是合法 URL");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("sls-shipper: endpoint 仅支持 http(s)");
    endpoint = config.endpoint.replace(/\/+$/, "");
  } else {
    if (!config.region || !/^[a-z0-9-]+$/.test(config.region)) {
      throw new Error("sls-shipper: 未配 endpoint 时 region 必填(如 cn-hangzhou,拼缺省入口)");
    }
    endpoint = `https://${config.project}.${config.region}.log.aliyuncs.com`;
  }
  let akid = "";
  let secret = "";
  if (mode === "sign") {
    akid = api.env.get("SLS_ACCESS_KEY_ID") ?? "";
    secret = api.env.get("SLS_ACCESS_KEY_SECRET") ?? "";
    if (!akid || !secret) {
      throw new Error("sls-shipper: sign 模式需 SLS_ACCESS_KEY_ID/SLS_ACCESS_KEY_SECRET(cospi env set sls-shipper:SLS_ACCESS_KEY_ID <值> / sls-shipper:SLS_ACCESS_KEY_SECRET <值>;免签可改 mode:\"webtracking\")");
    }
  }
  const events = config.events;
  if (events !== undefined && (!Array.isArray(events) || events.some((t) => typeof t !== "string"))) {
    throw new Error("sls-shipper: events 须为字符串数组(域事件类型白名单)");
  }
  const batchMax = intIn(config.batch_max, 50, 1, 10_000, "batch_max");
  const flushIntervalS = intIn(config.flush_interval_s, 30, 1, 86_400, "flush_interval_s");
  const maxRetries = intIn(config.max_retries, 5, 0, 20, "max_retries");
  const retryBaseS = intIn(config.retry_base_s, 5, 1, 3_600, "retry_base_s");
  const retryMaxS = intIn(config.retry_max_s, 300, 1, 86_400, "retry_max_s");
  const maxBuffer = intIn(config.max_buffer, 2_000, 1, 100_000, "max_buffer");
  const doFetch: FetchLike = config.fetch ?? ((u, i) => fetch(u, i));
  const now = config.now ?? (() => Date.now());
  const adapter: LogAdapter =
    mode === "sign"
      ? makeSlsSignAdapter({ endpoint, logstore: config.logstore, topic: config.topic, source: config.source, akid, secret, now })
      : makeSlsWebtrackingAdapter({ endpoint, logstore: config.logstore, topic: config.topic, source: config.source });
  // 已解析凭据字面量随出站逐字替换(打了码也不留痕)
  const literals = mode === "sign" ? [akid, secret] : [];

  // ── 脱敏出口:形制打码 + 凭据字面量替换 + api.redact 引擎凭据名单(报因不报值同口径)──
  const sanitize = (text: string): string => {
    let out = maskSecrets(text);
    for (const s of literals) if (s) out = out.split(s).join("[REDACTED]");
    return api.redact(out).text;
  };

  // ── 状态账(sent/dropped 落 <stateDir>/sls-shipper.json,重启延续)──
  const stateFile = join(api.stateDir, "sls-shipper.json");
  let sent = 0;
  let dropped = 0;
  try {
    const st = JSON.parse(readFileSync(stateFile, "utf8")) as { sent?: unknown; dropped?: unknown };
    if (typeof st.sent === "number") sent = st.sent;
    if (typeof st.dropped === "number") dropped = st.dropped;
  } catch {
    // 无文件/坏文件=零账(重建,不吞业务错误)
  }
  const persist = (): void => {
    try {
      writeFileSync(stateFile, JSON.stringify({ sent, dropped }));
    } catch (err) {
      api.log(`sls-shipper: 状态落盘失败 ${sanitize(err instanceof Error ? err.message : String(err))}`);
    }
  };

  // ── 攒批与投递(open=新事件桶;pending=在途/重试批,不混批保序)──
  let open: LogRecord[] = [];
  let pending: { records: LogRecord[]; retries: number; nextRetryAt: number } | null = null;
  const shutdown = new AbortController();
  api.onStop(() => shutdown.abort());

  async function deliver(): Promise<void> {
    const batch = pending;
    if (!batch) return;
    let ok = false;
    let reason = "";
    try {
      const req = adapter.request(batch.records);
      const res = await doFetch(req.url, {
        method: "POST",
        headers: req.headers,
        body: req.body,
        signal: AbortSignal.any([AbortSignal.timeout(10_000), shutdown.signal]),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      ok = true;
    } catch (err) {
      reason = sanitize(err instanceof Error ? err.message : String(err));
    }
    if (ok) {
      sent += batch.records.length;
      pending = null;
      persist();
      api.log(`sls-shipper: 已投递 ${batch.records.length} 条(累计 ${sent})`);
      return;
    }
    if (batch.retries >= maxRetries) {
      dropped += batch.records.length;
      pending = null;
      persist();
      api.log(`sls-shipper: 投递失败重试用尽(${reason}),丢弃 ${batch.records.length} 条(累计丢弃 ${dropped})`);
      return;
    }
    batch.retries += 1;
    const delayS = Math.min(retryMaxS, retryBaseS * 2 ** (batch.retries - 1));
    batch.nextRetryAt = now() + delayS * 1000;
    api.log(`sls-shipper: 投递失败(${reason}),${delayS}s 后第 ${batch.retries}/${maxRetries} 次重试`);
  }

  async function flush(): Promise<void> {
    if (pending || open.length === 0) return;
    pending = { records: open.splice(0), retries: 0, nextRetryAt: 0 };
    await deliver();
  }

  // cron 节拍:定时 flush 兜底 + 到期重试
  const job = async (): Promise<void> => {
    try {
      if (pending) {
        if (now() >= pending.nextRetryAt) await deliver();
        return;
      }
      await flush();
    } catch (err) {
      api.log(`sls-shipper: 定时任务异常,已吞掉 ${sanitize(err instanceof Error ? err.message : String(err))}`);
    }
  };
  api.every(flushIntervalS, job);

  api.onEvent((e) => {
    try {
      const type = String(e.type ?? "");
      if (events && !events.includes(type)) return; // 白名单外忽略
      const ts = String(e.ts ?? new Date(now()).toISOString());
      const parsed = Date.parse(ts);
      const record: LogRecord = {
        ts: sanitize(ts),
        time: Number.isFinite(parsed) ? Math.floor(parsed / 1000) : Math.floor(now() / 1000),
        type: sanitize(type),
        subject: sanitize(String(e.subject ?? "")),
        data: sanitize(JSON.stringify(maskDeep(e.data ?? null))),
      };
      open.push(record);
      while (open.length > maxBuffer) {
        open.shift(); // 缓冲上限:丢最旧并计数
        dropped += 1;
        persist();
      }
      if (open.length >= batchMax) void flush(); // 条数阈值:立即投递(失败在 deliver 内吞掉)
    } catch (err) {
      api.log(`sls-shipper: 事件处理异常,已吞掉 ${sanitize(err instanceof Error ? err.message : String(err))}`);
    }
  });

  api.log(`sls-shipper ready: mode=${mode} → ${endpoint}/logstores/${config.logstore},攒批 ${batchMax} 条/${flushIntervalS}s,失败重试 ${maxRetries} 次后丢弃计数`);
}
