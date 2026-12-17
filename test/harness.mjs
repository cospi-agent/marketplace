// 零网络测试夹具:mock PluginApi(能力面按真实 PluginApi 形状)+ 注入式 fetch + 模拟 HTTP 入站。
// 用法:import { makeApi, mockFetch, res, makeReqRes, emitEvent, ok, finish } from "./harness.mjs";
//   const { api, calls, stateDir } = makeApi({ secrets: ["s3cr3t"], env: { MY_TOKEN: "tok", MY_OPTIONAL: undefined } });
//   const { fetch: fakeFetch, calls: fetchCalls } = mockFetch((call, i) => res(200, { ok: true }));
//   setup(api, { ...config, fetch: fakeFetch });
// 约定:插件只 `import type` from "@cospi/plugin"(装载时擦除),运行时导入仅限 node: 内置——
// 测试直接 `await import("../plugins/<name>.ts")` 即可跑(Node 24 原生 TS 类型擦除)。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let fails = 0;

/** 断言:打印 ok/FAIL 并计数。 */
export function ok(cond, msg) {
  console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
  if (!cond) fails++;
}

/** 汇总退出:有 FAIL → 退出码 1。 */
export function finish() {
  console.log(fails ? `\n${fails} 项不过` : "\n全部通过");
  process.exit(fails ? 1 : 0);
}

/** 等一轮宏任务/IO 回调落定(setup 里的异步启动、微任务队列)。 */
export function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

/**
 * mock PluginApi。calls 记录全部能力面调用供断言;knowledge 落内存表。
 * secrets:已知凭据名单——api.redact 会把它们连同命中计数替换掉(脱敏零泄漏断言用)。
 * personFor:{"provider:external_id": person} 映射,喂 api.knowledge.resolvePerson。
 */
export function makeApi({ secrets = [], personFor = {}, env = {} } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "cospi-plugin-test-"));
  const calls = {
    submit: [],
    effect: [],
    onEffect: new Map(), // kind -> handler[]
    onEvent: [],
    trigger: [],
    every: [], // {seconds, job}
    channels: [], // channel(def) 的 def
    ingest: [], // {name, target, user, text, raw}
    http: [], // {method, path, handler}
    logs: [],
    stops: [],
    redacted: [], // 每次 api.redact 的原文(审计用)
    knowledge: { upserts: [], removes: [], cursors: new Map() },
    execs: [],
    piExtensions: [],
  };

  const redact = (text) => {
    calls.redacted.push(text);
    let out = text;
    const hits = {};
    for (const s of secrets) {
      if (!s || !out.includes(s)) continue;
      out = out.split(s).join("[REDACTED]");
      hits.secret = (hits.secret ?? 0) + 1;
    }
    return { text: out, hits };
  };

  const api = {
    stateDir,
    submit: (input) => {
      calls.submit.push(input);
      return { ticketId: `tkt${calls.submit.length}` };
    },
    findTicket: () => null,
    getTicket: () => null,
    closeTicket: () => false,
    effect: (input) => {
      calls.effect.push(input);
      return { effectId: calls.effect.length, deduped: false };
    },
    onEffect: (kind, handler) => {
      calls.onEffect.set(kind, [...(calls.onEffect.get(kind) ?? []), handler]);
    },
    onEvent: (fn) => calls.onEvent.push(fn),
    trigger: (input) => {
      const deduped = input.key !== undefined && calls.trigger.some((t) => t.key === input.key);
      calls.trigger.push(input);
      return { triggerId: `trg${calls.trigger.length}`, deduped };
    },
    every: (seconds, job) => calls.every.push({ seconds, job }),
    channel: (def) => {
      calls.channels.push(def);
      return (e) => {
        calls.ingest.push({ name: def.name, ...e });
        return Promise.resolve();
      };
    },
    exec: (provider) => calls.execs.push(provider),
    http: (def) => calls.http.push(def),
    piExtension: (def) => calls.piExtensions.push(def),
    // api.env mock(issue#22 终态口径,镜像 @cospi/plugin envLookup):键在 env 对象里=已声明,
    // 值 undefined=已声明未供给(get→undefined);键缺席=未声明即抛(声明即给,未声明不给);带 `:` 键名拒。
    env: (() => {
      const lookup = (k) => {
        if (k.includes(":")) throw new Error(`env "${k}" 读拒(fail-closed):插件只能读自己 scope,键名不带命名空间`);
        if (!(k in env)) throw new Error(`env "${k}" 未在 manifest env 声明(fail-closed):声明即给,未声明不给`);
        const v = env[k];
        return v === "" ? undefined : v;
      };
      return {
        get: lookup,
        require: (k) => {
          const v = lookup(k);
          if (!v) throw new Error(`env "${k}" 缺失或已过期(读取视同缺失)`);
          return v;
        },
      };
    })(),
    deps: {},
    onStop: (fn) => calls.stops.push(fn),
    log: (msg) => calls.logs.push(msg),
    redact,
    knowledge: {
      upsert: (input) => {
        calls.knowledge.upserts.push(input);
        return { ok: true, dropped: 0 };
      },
      remove: (repo, path) => calls.knowledge.removes.push([repo, path]),
      cursor: (source) => calls.knowledge.cursors.get(source) ?? null,
      setCursor: (source, cursor) => calls.knowledge.cursors.set(source, cursor),
      resolvePerson: (provider, external_id) => personFor[`${provider}:${external_id}`] ?? null,
    },
  };
  return { api, calls, stateDir };
}

/** 推一条域事件给全部 api.onEvent 订阅者(逐个 await)。 */
export async function emitEvent(calls, type, subject, data = {}) {
  for (const fn of calls.onEvent) await fn({ ts: new Date().toISOString(), type, subject, data });
}

/** 构造插件 fetch 注入面的响应(形状同 github-mr.ts 的 FetchLike)。 */
export function res(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

/**
 * 注入式 fetch:handler(call, index) 返回 res(...) 或抛错;calls 记录每次出站({url, method, headers, body})。
 * call.headers 已归一成小写键对象。
 */
export function mockFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const headers = {};
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = v;
    const call = { url: String(url), method: init.method ?? "GET", headers, body: init.body, signal: init.signal };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetch: fn, calls };
}

/**
 * 模拟 api.http 入站:body 给对象自动 JSON 序列化;req 可 for-await 读 body、可 on("close")。
 * 返回 {req, res, url, sent};sent.end 后 sent.body/sent.status 即响应。
 */
export function makeReqRes({ method = "POST", url: u = "/", body = "", headers = {} } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const chunks = text === "" ? [] : [Buffer.from(text, "utf8")];
  const req = {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
    on(event, cb) {
      if (event === "close") this._onClose = cb;
    },
  };
  const sent = { status: 0, headers: {}, body: "", ended: false };
  const res = {
    writeHead(status, h) {
      sent.status = status;
      for (const [k, v] of Object.entries(h ?? {})) sent.headers[k.toLowerCase()] = v;
      return this;
    },
    write(d) {
      sent.body += d;
      return true;
    },
    end(d) {
      if (d) sent.body += d;
      sent.ended = true;
    },
  };
  return { req, res, url: new URL(u, "http://localhost"), sent };
}
