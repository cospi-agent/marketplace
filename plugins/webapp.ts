import type { ServerResponse } from "node:http";
import { BUILTIN_OUTPUT_FORMATS, principalOf } from "@cospi/plugin";
import type { OutputDoc, PluginApi } from "@cospi/plugin";

interface WebappConfig {
  /** 审计归属用户名(默认 webuser;渠道固定为 `web:<session>`) */
  user?: string;
}

const SESSION_RE = /^[\w.-]{1,64}$/;

/**
 * 默认 webapp 渠道:控制页即渠道,走的是和 QQ/飞书完全相同的标准面——
 * 入站 api.channel ingest(→ Router 对话,工单渠道 `web:<session>`,归属 webuser),
 * 出站 send() → 该 session 的 SSE 流(对话回复与 im_notify 任务报告同一通道)。
 * api.http 只为 web 提供两条自有路由(SSE 事件流 + 入站 POST),协议细节不出插件。
 *
 * SSE 帧协议(#128 输出契约 v2):`hello`(可带当前 live 文档)/ `message`(纯文本)/ `doc.replace`(OutputDoc 整份替换帧)。
 * live 文档:同 `sessionKey`(`web:<session>`)的后续投递是一份整份文档替换(upsert),渲染由面板按 OutputDoc 块词表自理;
 * worker 报告(issue#86 #2)带 sessionKey 归属时并入该 live 文档,无归属不派发=退回独立投递。
 */
export default function setup(api: PluginApi, config: WebappConfig): void {
  const user = config.user ?? "webuser";
  const subs = new Map<string, Set<ServerResponse>>();
  const live = new Map<string, OutputDoc>(); // sessionKey(`web:<session>`)→ 当前 live 文档(#128 整份替换)

  const pub = (target: string, obj: Record<string, unknown>): void => {
    for (const res of subs.get(target) ?? []) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  // live 文档整份替换帧(幂等:同帧不重发);sessionKey 缺省=`web:<target>`。
  const renderDoc = (target: string, doc: OutputDoc): void => {
    const key = doc.sessionKey ?? `web:${target}`;
    live.set(key, doc);
    pub(target, { kind: "doc.replace", sessionKey: key, doc });
  };

  const firstText = (doc: OutputDoc | undefined): string => {
    if (!doc) return "";
    for (const b of doc.blocks) if (b.type === "Text") return b.text;
    return "";
  };

  const ingest = api.channel({
    name: "web",
    // #128 渠道输出契约 v2:单形态 send(OutputDoc|string)+ caps 能力位 + 实时面 stream;sendCard 中间形已删。
    manifest_version: 2,
    // 出站单形态:纯文本=消息帧(message);OutputDoc=整份文文档帧(doc.replace,渲染归面板)。
    send: async (target, output) => {
      if (typeof output === "string") {
        pub(target, { kind: "message", text: output });
        return;
      }
      renderDoc(target, output);
    },
    // 实时面(#128):只吃整份快照(核心已折叠+每 500ms 合并成最新一份,不逐 delta 直发);每个快照一份整份文档替换帧。
    stream: async (target, snapshots) => {
      for await (const doc of snapshots) renderDoc(target, doc);
    },
    // worker 报告并入会话 live 文档(issue#86 #2):报告也是 Event;无归属不派发(不加帧,既有行为不回归)。
    onWorkerReport: (ev) => {
      const target = ev.sessionKey.startsWith("web:") ? ev.sessionKey.slice(4) : "";
      if (!target) return;
      const cur = live.get(ev.sessionKey);
      const text = ev.ok ? ev.body || firstText(cur) : `执行出错(${ev.error?.kind ?? "turn_error"}): ${ev.error?.message ?? ev.body}`;
      const doc: OutputDoc = {
        version: 1,
        format: "brief",
        docId: cur?.docId ?? `worker:${ev.ticketId}:${ev.assignmentId ?? "-"}`,
        sessionKey: ev.sessionKey,
        blocks: [{ type: "Text", id: "body", text }],
        final: true,
        ...(ev.error ? { error: ev.error } : {}),
      };
      if (cur && JSON.stringify(cur) === JSON.stringify(doc)) return; // 同帧不重发
      renderDoc(target, doc);
    },
    // 会话即身份源(§33.4):面板 session → webapp provider;person 映射归中心 identity 表。
    resolveSender: (e) => ({ provider: "webapp", external_id: e.target }),
    resolveTarget: (t) => ({ kind: "dm", id: t }),
    capabilities: ["dm", "group", "media"],
    caps: { stream: true, formats: BUILTIN_OUTPUT_FORMATS.map((f) => f.id), callbacks: true },
  });

  const json = (res: ServerResponse, status: number, obj: Record<string, unknown>): true => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
    return true;
  };

  api.http({
    method: "GET",
    path: "events",
    handler: (req, res, url) => {
      const target = url.searchParams.get("session") ?? "";
      if (!SESSION_RE.test(target)) return json(res, 400, { error: "session required ([\\w.-]{1,64})" });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const doc = live.get(`web:${target}`);
      res.write(`data: ${JSON.stringify({ kind: "hello", target, ...(doc ? { doc } : {}) })}\n\n`); // 断线重连:当前 live 文档随 hello 补齐
      let set = subs.get(target);
      if (!set) subs.set(target, (set = new Set()));
      set.add(res);
      const ka = setInterval(() => res.write(": ka\n\n"), 20_000);
      req.on("close", () => {
        clearInterval(ka);
        set.delete(res);
        if (set.size === 0) subs.delete(target);
      });
      return true;
    },
  });

  api.http({
    method: "POST",
    path: "inbound",
    handler: async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let body: { session?: unknown; text?: unknown; ref?: unknown };
      try {
        body = JSON.parse(raw) as typeof body;
      } catch {
        return json(res, 400, { error: "json body required" });
      }
      const session = typeof body.session === "string" ? body.session : "";
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!SESSION_RE.test(session) || !text) return json(res, 400, { error: "session + text required" });
      // issue#131 回执链:可选的 `ref` = 可交互动作的不透明引用(「按钮被点」这类回执带回;形状校验在核心引用闸内做,
      // 这里只做类型收口,不把它当普通文本透给模型——带 ref 的入站走引用反查,不进对话口)。
      const ref = typeof body.ref === "string" && body.ref.length > 0 && body.ref.length <= 64 ? body.ref : undefined;
      json(res, 202, { accepted: true });
      // 回复与任务报告都经 send() 落回该 session 的 SSE,这里不阻塞等 Router
      // M9:登录过具名票的浏览器以票面身份归因(验证值);未登录/legacy 维持配置声明值
      void ingest({ target: session, user: principalOf(req)?.user ?? user, text, ...(ref ? { ref } : {}) }).catch((e) => console.error("webapp ingest:", e));
      return true;
    },
  });

  api.onStop(() => {
    for (const set of subs.values()) for (const res of set) res.end();
    subs.clear();
    live.clear();
  });
  api.log(`web channel up: GET /v1/plugin/webapp/events?session=<id> · POST /v1/plugin/webapp/inbound {session,text}`);
}

export function provides(): { kind: string; adapter: string } {
  return { kind: "channel", adapter: "web" };
}
