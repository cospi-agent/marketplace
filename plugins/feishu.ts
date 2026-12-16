import * as lark from "@larksuiteoapi/node-sdk";
import type { PluginApi } from "@cospi/plugin";

interface FeishuConfig {
  app_id: string;
  app_secret: string;
  /** open_id -> audit username; unmapped senders fall back to default_user. */
  users?: Record<string, string>;
  default_user?: string;
}

/** Structural subset of the im.message.receive_v1 payload we consume. */
interface ReceivePayload {
  sender?: { sender_type?: string; sender_id?: { open_id?: string } };
  message?: { message_id: string; chat_id: string; message_type: string; content: string };
}

/**
 * 飞书渠道插件:WebSocket 长连接(无需公网回调地址)。
 * 应用后台:事件订阅选"长连接",订阅 im.message.receive_v1,
 * 权限 im:message(读)+ im:message:send_as_bot(发)。
 */
export default function setup(api: PluginApi, config: FeishuConfig): void {
  if (!config.app_id || !config.app_secret) throw new Error("feishu: app_id/app_secret required");
  const client = new lark.Client({ appId: config.app_id, appSecret: config.app_secret });
  /** chat_id -> latest inbound message_id, so replies thread under it. */
  const lastMsg = new Map<string, string>();

  const ingest = api.channel({
    name: "feishu",
    resolveSender: (e) => {
      const id = (e.raw as { open_id?: string } | undefined)?.open_id;
      return id ? { provider: "feishu", external_id: id } : null;
    },
    async send(target, text) {
      const content = JSON.stringify({ text: text.slice(0, 8000) });
      const mid = lastMsg.get(target);
      if (mid) {
        try {
          await client.im.message.reply({ path: { message_id: mid }, data: { msg_type: "text", content } });
          return;
        } catch (e) {
          console.error("feishu reply failed, falling back to chat send:", e);
        }
      }
      await client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: target, msg_type: "text", content },
      });
    },
  });

  async function receive(data: ReceivePayload): Promise<void> {
    if (data.sender?.sender_type !== "user") return;
    const msg = data.message;
    if (!msg || msg.message_type !== "text") return;
    let text = "";
    try {
      text = String(JSON.parse(msg.content)?.text ?? "");
    } catch {
      return;
    }
    text = text.replace(/@_user_\d+/g, "").trim();
    if (!text) return;
    lastMsg.set(msg.chat_id, msg.message_id);
    if (lastMsg.size > 512) lastMsg.delete(lastMsg.keys().next().value as string); // issue#9 P3:Map 上限
    const openId = data.sender.sender_id?.open_id ?? "";
    const user = config.users?.[openId] ?? config.default_user ?? "im-user";
    await ingest({ target: msg.chat_id, user, text, raw: { open_id: openId } });
  }

  const dispatcher = new lark.EventDispatcher({}).register({
    "im.message.receive_v1": (data: ReceivePayload) => {
      void receive(data).catch((e) => console.error("feishu receive:", e));
    },
  });
  const ws = new lark.WSClient({ appId: config.app_id, appSecret: config.app_secret });
  void ws.start({ eventDispatcher: dispatcher }).catch((e) => console.error("feishu ws start failed:", e));
  api.onStop(() => ws.close());
}
