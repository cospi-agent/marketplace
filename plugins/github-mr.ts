import type { PluginApi } from "@cospi/plugin";
import gitMr, { type GitMrConfig } from "./git-mr.ts";

/**
 * GitHub 专用适配别名(issue #61/#63):实现收口在 ./git-mr.ts(多 provider)。
 * 语义:缺省按 GitHub 处理(与旧 github-mr 同形,remote 探测失败不落纯 Git);
 * 显式 provider/api_base 可切 GitLab/Gitea/纯 Git。与 git-mr 同时启用会撞
 * create_mr 全局效果的唯一处理器(直接抛错),二选一。
 */
export default function setup(api: PluginApi, cfg: GitMrConfig): void {
  gitMr(api, { provider: "github", ...cfg });
}

export type { GitMrConfig as GitHubMrConfig } from "./git-mr.ts";
