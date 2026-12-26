import { OutputDocToText, type PluginApi } from "@cospi/plugin";

/**
 * Console 渠道插件:出站报告打到 daemon stdout(验证/开发用),无入站传输。
 * 渠道即插件的最小示例——kernel 里没有任何内置适配器。
 * issue#128 输出契约 v2:单形态 send(target, OutputDoc|string);纯文本渠道把 OutputDoc 渲染为纯文本。
 */
export default function setup(api: PluginApi): void {
  api.channel({
    name: "console",
    manifest_version: 2,
    async send(target, output) {
      const text = typeof output === "string" ? output : OutputDocToText(output);
      console.log(`\n[channel:console → ${target}]\n${text}\n`);
    },
  });
}
