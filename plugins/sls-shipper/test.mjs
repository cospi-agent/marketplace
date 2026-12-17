// plugins/sls-shipper/index.ts 测试:mock HTTP 端点验①请求形(endpoint/路径/鉴权头/批量 body/签名校验)
// ②脱敏(明文密钥零外泄)③失败退避不 throw、丢弃计数 ④攒批阈值触发,另覆盖配置硬闸 fail-fast、
// webtracking 免签形态、缓冲上限淘汰、事件白名单。零网络、假时钟,确定性。
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeApi, mockFetch, res, ok, flush as settle, finish } from "../../test/harness.mjs";

const { default: setup, maskSecrets } = await import("./index.ts");

// 假凭据(仅测试内存;cospi env set 供给,README 零明文)
const AK_ID = "sls-test-akid-probe-000";
const AK_SECRET = "sls-test-aksecret-probe-000";

let nowMs = Date.UTC(2026, 11, 17, 8, 0, 0);
const T0_ISO = "2026-12-17T08:00:00.000Z";

// ---- 夹具 ----
function shipper(cfg = {}, { secrets = [], handler, env } = {}) {
  const { api, calls, stateDir } = makeApi({ secrets, env: env ?? { SLS_ACCESS_KEY_ID: AK_ID, SLS_ACCESS_KEY_SECRET: AK_SECRET } });
  const fake = mockFetch(handler ?? (() => res(200, {})));
  setup(api, {
    project: "cospi-prod",
    logstore: "cospi-events",
    region: "cn-hangzhou",
    fetch: fake.fetch,
    now: () => nowMs,
    ...cfg,
  });
  return { api, calls, stateDir, fetchCalls: fake.calls };
}

const emit = async (calls, type, subject, data = {}, ts = T0_ISO) => {
  for (const fn of calls.onEvent) await fn({ ts, type, subject, data });
};

const rejects = (cfg, msg, env = { SLS_ACCESS_KEY_ID: AK_ID, SLS_ACCESS_KEY_SECRET: AK_SECRET }) => {
  const { api } = makeApi({ env });
  let threw = false;
  try {
    setup(api, { ...cfg });
  } catch {
    threw = true;
  }
  ok(threw, msg);
};

// ---- protobuf LogGroup 迷你解码(独立实现,验 wire 形状) ----
function readVarint(buf, pos) {
  let v = 0;
  let shift = 0;
  for (;;) {
    const b = buf[pos++];
    v |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return [v, pos];
}

function decodeContent(buf) {
  const c = { key: "", value: "" };
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Math.floor(tag / 8);
    let len;
    [len, pos] = readVarint(buf, pos);
    const s = new TextDecoder().decode(buf.subarray(pos, pos + len));
    pos += len;
    if (field === 1) c.key = s;
    else if (field === 2) c.value = s;
  }
  return c;
}

function decodeLog(buf) {
  const log = { time: 0, contents: [] };
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      if (field === 1) log.time = v;
    } else {
      let len;
      [len, pos] = readVarint(buf, pos);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (field === 2) log.contents.push(decodeContent(slice));
    }
  }
  return log;
}

function decodeLogGroup(buf) {
  const out = { logs: [], topic: undefined, source: undefined };
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
    } else {
      let len;
      [len, pos] = readVarint(buf, pos);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (field === 1) out.logs.push(decodeLog(slice));
      else if (field === 3) out.topic = new TextDecoder().decode(slice);
      else if (field === 4) out.source = new TextDecoder().decode(slice);
    }
  }
  return out;
}

const asText = (body) => new TextDecoder().decode(body instanceof Uint8Array ? body : Buffer.from(body));
const stateOf = (stateDir) => JSON.parse(readFileSync(join(stateDir, "sls-shipper.json"), "utf8"));

// ---- 纯函数:maskSecrets 密钥特征打码(形制 + 值替换两层) ----
{
  const probes = {
    ak: "sk-probekeyprobekeyprobe1234",
    gh: "ghp_probetokenprobetoken1234",
    aliyun: "LTAIprobeaccesskey12345",
    pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIprobebodyprobebody\n-----END RSA PRIVATE KEY-----",
    bearer: "Authorization: Bearer probebearertoken12345",
    kv: "token=probetokenvalue123",
    quoted: 'password: "probepassword123"',
    conn: "mysql://user:probePass123@db.example.com/app",
  };
  const raw = Object.values(probes).join("\n");
  const masked = maskSecrets(raw);
  for (const [name, v] of Object.entries(probes)) {
    ok(!masked.includes(v), `maskSecrets 打码 ${name}(明文零残留)`);
  }
  ok(masked.includes("[REDACTED]"), "maskSecrets 留 [REDACTED] 标记");
  ok(maskSecrets("subject=tkt1 stage=ready") === "subject=tkt1 stage=ready", "maskSecrets 不误伤普通字段");
}

// ---- 配置硬闸 fail-fast(fail-closed,装载即拒) ----
rejects({}, "缺 project → 装载即拒");
rejects({ project: "p" }, "缺 logstore → 装载即拒");
rejects({ project: "p", logstore: "l", region: "cn-hangzhou", mode: "bogus" }, "mode 非法 → 装载即拒");
rejects({ project: "p", logstore: "l", endpoint: "ftp://example.invalid" }, "endpoint 非 http(s) → 装载即拒");
rejects({ project: "p", logstore: "l" }, "无 endpoint 且无 region → 装载即拒");
rejects(
  { project: "p", logstore: "l", region: "cn-hangzhou", batch_max: 0 },
  "batch_max 越界 → 装载即拒",
);
{
  // sign 模式缺 AK/SK(已声明未供给)→ 抛可行动错误(cospi env set 指引);webtracking 免签不受影响
  const { api } = makeApi({ env: { SLS_ACCESS_KEY_ID: undefined, SLS_ACCESS_KEY_SECRET: AK_SECRET } });
  let err = "";
  try {
    setup(api, { project: "p", logstore: "l", region: "cn-hangzhou" });
  } catch (e) {
    err = String(e.message);
  }
  ok(err.includes("cospi env set") && err.includes("SLS_ACCESS_KEY_ID"), `sign 模式缺 AK → 抛可行动错误(${err.slice(0, 40)})`);
}
{
  const { api, calls } = makeApi({ env: { SLS_ACCESS_KEY_ID: undefined, SLS_ACCESS_KEY_SECRET: undefined } });
  setup(api, { project: "p", logstore: "l", region: "cn-hangzhou", mode: "webtracking" });
  ok(calls.every.length === 1, "webtracking 免签模式不读 AK/SK,正常装载");
}

// ---- ①sign 请求形:URL/头/签名/批量 body ----
{
  const { calls, stateDir, fetchCalls } = shipper({ batch_max: 1, topic: "cospi", source: "daemon-a" });
  await emit(calls, "stage.changed", "tkt1", { stage: "ready" });
  await settle();
  ok(fetchCalls.length === 1, "①阈值触发单次投递(1 请求)");
  const call = fetchCalls[0];
  ok(call.method === "POST", "①POST");
  ok(call.url === "https://cospi-prod.cn-hangzhou.log.aliyuncs.com/logstores/cospi-events", "①缺省入口 <project>.<region>.log.aliyuncs.com + /logstores/<logstore>");
  const h = call.headers;
  ok(h["content-type"] === "application/x-protobuf", "①Content-Type: application/x-protobuf(PutLogs 线协议)");
  ok(h["x-log-apiversion"] === "0.6.0" && h["x-log-signaturemethod"] === "hmac-sha1", "①x-log-apiversion/signaturemethod");
  const body = call.body instanceof Uint8Array ? call.body : Buffer.from(call.body);
  ok(h["x-log-bodyrawsize"] === String(body.length), "①x-log-bodyrawsize=请求体字节数");
  ok(h["content-md5"] === createHash("md5").update(body).digest("hex").toUpperCase(), "①Content-MD5=体 MD5 大写 hex");
  const date = new Date(nowMs).toUTCString();
  ok(h.date === date, "①Date=RFC822 GMT(假时钟确定性)");
  // 狾立按 SLS 文档公式重算签名(POST\nMD5\nCT\nDate\nx-log 头升序\nCanonicalizedResource)
  const signStr = [
    "POST",
    h["content-md5"],
    "application/x-protobuf",
    date,
    "x-log-apiversion:0.6.0",
    `x-log-bodyrawsize:${body.length}`,
    "x-log-signaturemethod:hmac-sha1",
    "/logstores/cospi-events",
  ].join("\n");
  const sig = createHmac("sha1", AK_SECRET).update(signStr, "utf8").digest("base64");
  ok(h.authorization === `LOG ${AK_ID}:${sig}`, "①Authorization: LOG <ak>:<base64 hmac-sha1(SignString)>");
  // protobuf body 解码:批量 LogGroup 形
  const grp = decodeLogGroup(body);
  ok(grp.logs.length === 1 && grp.topic === "cospi" && grp.source === "daemon-a", "①LogGroup{Logs,Topic,Source} 形");
  const content = Object.fromEntries(grp.logs[0].contents.map((c) => [c.key, c.value]));
  ok(grp.logs[0].time === Math.floor(Date.parse(T0_ISO) / 1000), "①Log.Time=事件时间 UNIX 秒");
  ok(content.type === "stage.changed" && content.subject === "tkt1" && content.ts === T0_ISO, "①contents 含 type/subject/ts");
  ok(JSON.parse(content.data).stage === "ready", "①data JSON 往返");
  ok(stateOf(stateDir).sent === 1, "①状态账 sent 计数");
}

// ---- ②脱敏:明文密钥零外泄(打码 + api.redact + 凭据字面量替换) ----
{
  const payload = {
    note: "deploy with sk-probekeyprobekeyprobe1234",
    cfg: "token=probetokenvalue123",
    auth: "Authorization: Bearer probebearertoken12345",
    key: "LTAIprobeaccesskey12345",
    pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIprobebodyprobebody\n-----END RSA PRIVATE KEY-----",
    nested: { password: "probepassword123", ok: "plain-visible" },
    engine: "use engine-secret-probe here",
  };
  const { calls, stateDir, fetchCalls } = shipper({ batch_max: 1 }, { secrets: ["engine-secret-probe"], handler: () => res(200, {}) });
  await emit(calls, "ticket.created", "tkt2", payload);
  await settle();
  ok(fetchCalls.length === 1, "②已投递");
  const raw = asText(fetchCalls[0].body);
  for (const v of ["sk-probekeyprobekeyprobe1234", "probetokenvalue123", "probebearertoken12345", "LTAIprobeaccesskey12345", "MIIprobebodyprobebody", "probepassword123", "engine-secret-probe"]) {
    ok(!raw.includes(v), `②出站载荷零明文: ${v}`);
  }
  ok(raw.includes("plain-visible"), "②非密文字段保留");
  ok(raw.includes("[REDACTED]"), "②打码标记可见");
  ok(calls.redacted.length > 0, "②api.redact 已过(引擎凭据名单)");
  ok(calls.logs.every((l) => !l.includes("probe") && !l.includes("engine-secret")), "②日志零明文");
  ok(!JSON.stringify(stateOf(stateDir)).includes("probe"), "②状态账零明文");
}

// ---- ④攒批:条数阈值触发 + 定时兜底 ----
{
  nowMs = Date.UTC(2026, 11, 17, 9, 0, 0);
  const { calls, stateDir, fetchCalls } = shipper({ batch_max: 2, flush_interval_s: 30 });
  await emit(calls, "stage.changed", "tkt1", { n: 1 });
  ok(fetchCalls.length === 0, "④1 条未达阈值不投递");
  await emit(calls, "stage.changed", "tkt2", { n: 2 });
  await settle();
  ok(fetchCalls.length === 1, "④达条数阈值立即单次投递");
  const grp = decodeLogGroup(fetchCalls[0].body);
  ok(grp.logs.length === 2, "④一次请求携带全批(2 条)");
  ok(grp.logs.map((l) => Object.fromEntries(l.contents.map((c) => [c.key, c.value])).subject).join(",") === "tkt1,tkt2", "④批内保序");
  await emit(calls, "stage.changed", "tkt3", { n: 3 });
  await settle();
  ok(fetchCalls.length === 1, "④不足阈值等定时节拍");
  await calls.every[0].job();
  ok(fetchCalls.length === 2 && decodeLogGroup(fetchCalls[1].body).logs.length === 1, "④api.every 定时 flush 兜底");
  ok(calls.every[0].seconds === 30, "④节拍=flush_interval_s");
  ok(stateOf(stateDir).sent === 3, "④状态账 sent=3(2+1)");
}

// ---- ③失败退避:指数间隔、上限丢弃计数、绝不 throw、期间新事件不丢 ----
{
  nowMs = Date.UTC(2026, 11, 17, 10, 0, 0);
  let attempts = 0;
  const { calls, stateDir, fetchCalls } = shipper(
    { batch_max: 1, max_retries: 2, retry_base_s: 2, retry_max_s: 10, flush_interval_s: 30 },
    { handler: () => { attempts++; return res(500, { err: "probe" }); } },
  );
  await emit(calls, "stage.changed", "tkt1", {});
  await settle();
  ok(fetchCalls.length === 1, "③首拍已试投(阈值触发)");
  await calls.every[0].job(); // 退避窗口内
  ok(fetchCalls.length === 1, "③退避窗口内不重试");
  nowMs += 2000;
  await calls.every[0].job();
  ok(fetchCalls.length === 2, "③退避期满第 1 次重试(基数 2s)");
  await emit(calls, "stage.changed", "tkt9", {}); // 退避期间新事件:暂存 open 桶
  await settle();
  ok(fetchCalls.length === 2, "③在途重试期间不混批");
  nowMs += 4000;
  await calls.every[0].job();
  ok(fetchCalls.length === 3, "③第 2 次重试(2 倍退避)");
  const st = stateOf(stateDir);
  ok(st.dropped === 1 && st.sent === 0, "③重试用尽整批丢弃并计数");
  await calls.every[0].job(); // 新事件不丢:独立新批再投
  ok(fetchCalls.length === 4, "③退避期间新事件丢弃后另批投出(不丢)");
  const grp = decodeLogGroup(fetchCalls[3].body);
  ok(grp.logs.length === 1 && Object.fromEntries(grp.logs[0].contents.map((c) => [c.key, c.value])).subject === "tkt9", "③新批携带暂存事件");
  ok(attempts === 4, "③总投递次数=1 首拍+2 重试+1 新批(丢弃计数不虚)");
}

// ---- ③网络异常同样吞掉不 throw(fetch 抛错路径) ----
{
  nowMs = Date.UTC(2026, 11, 17, 11, 0, 0);
  const { calls, stateDir } = shipper(
    { batch_max: 1, max_retries: 0 },
    { handler: () => { throw new Error(`ECONNREFUSED ${AK_SECRET}`); } },
  );
  let threw = false;
  try {
    await emit(calls, "stage.changed", "tkt1", {});
    await settle();
    await calls.every[0].job();
  } catch {
    threw = true;
  }
  ok(!threw, "③fetch 抛错绝不逃出插件边界");
  ok(stateOf(stateDir).dropped === 1, "③max_retries=0 直接丢弃计数");
  ok(calls.logs.every((l) => !l.includes(AK_SECRET)), "③错误信息报因不报值(凭据零回显)");
  ok(calls.logs.some((l) => l.includes("[REDACTED]")), "③错误信息凭据字面量已打码");
}

// ---- 缓冲上限:淘汰最旧并计数 ----
{
  nowMs = Date.UTC(2026, 11, 17, 12, 0, 0);
  const { calls, stateDir, fetchCalls } = shipper({ batch_max: 10, max_buffer: 2, flush_interval_s: 30 });
  await emit(calls, "stage.changed", "tkt1", {});
  await emit(calls, "stage.changed", "tkt2", {});
  await emit(calls, "stage.changed", "tkt3", {});
  ok(stateOf(stateDir).dropped === 1, "缓冲超上限丢最旧并计数");
  await calls.every[0].job();
  const grp = decodeLogGroup(fetchCalls[0].body);
  const subjects = grp.logs.map((l) => Object.fromEntries(l.contents.map((c) => [c.key, c.value])).subject).join(",");
  ok(subjects === "tkt2,tkt3", "最旧淘汰、新事件保序");
}

// ---- 事件白名单 ----
{
  const { calls, fetchCalls } = shipper({ events: ["stage.changed"], batch_max: 1 });
  await emit(calls, "budget.soft", "tkt1", {});
  await settle();
  ok(fetchCalls.length === 0, "白名单外事件忽略");
  await emit(calls, "stage.changed", "tkt1", {});
  await settle();
  ok(fetchCalls.length === 1, "白名单内事件正常入批");
}

// ---- webtracking 免签形态请求形 ----
{
  nowMs = Date.UTC(2026, 11, 17, 13, 0, 0);
  const { calls, fetchCalls } = shipper(
    { mode: "webtracking", batch_max: 1, topic: "cospi" },
    { secrets: ["engine-secret-probe"], handler: () => res(200, {}) },
  );
  await emit(calls, "stage.changed", "tkt1", { note: "use engine-secret-probe", ok: 1 });
  await settle();
  ok(fetchCalls.length === 1, "webtracking 单请求投递");
  const call = fetchCalls[0];
  ok(call.url === "https://cospi-prod.cn-hangzhou.log.aliyuncs.com/logstores/cospi-events/track", "webtracking 路径 /logstores/<logstore>/track");
  ok(call.headers["content-type"] === "application/json" && call.headers["x-log-apiversion"] === "0.6.0", "webtracking JSON 头 + x-log-apiversion");
  ok(call.headers["x-log-bodyrawsize"] === String(Buffer.byteLength(call.body, "utf8")), "webtracking x-log-bodyrawsize=JSON 字节数");
  ok(call.headers.authorization === undefined, "webtracking 免签(无 Authorization)");
  const body = JSON.parse(call.body);
  ok(body.__topic__ === "cospi" && body.__source__ === "cospi", "webtracking __topic__/__source__");
  ok(body.__logs__.length === 1 && body.__logs__[0].subject === "tkt1" && body.__logs__[0].ts === T0_ISO, "webtracking __logs__ 扁平记录");
  ok(!call.body.includes("engine-secret-probe") && body.__logs__[0].data.includes("[REDACTED]"), "webtracking 出站同样脱敏");
}

finish();
