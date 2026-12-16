# cospi Plugin Marketplace

**English** | [简体中文](./README.zh-CN.md)

The official plugin marketplace for **cospi**: **one GitHub repository = one marketplace**. The root [marketplace.json](./marketplace.json) is the index contract—listing each plugin's permissions, source, optional bundled `pi_extensions`, and `sha256` integrity hash.

```bash
cospi plugin install <name>    # Built into cospi as the default store
cospi plugin install <name> --from https://raw.githubusercontent.com/cospi-agent/marketplace/main/marketplace.json
```

Any static hosting (GitHub raw, object storage, or self-hosted HTTP) can serve as a custom marketplace using the exact same schema.

## Structure

```
marketplace.json          Marketplace index consumed by @cospi/plugin
plugins/                  Hosted single-file TS plugins (with sha256)
templates/plugin/         Starter template: plugin.ts + test harness + checklist
tools/validate.mjs        Index & integrity validator (CI required)
```

## Catalog

| Plugin | Permissions | Description |
| --- | --- | --- |
| `deepwiki` | `submit` `cron` | Periodically clones/pulls managed repos and generates/updates wikis under `<stateDir>/wiki/<repo>/` |
| `greeter` | `cron` | Minimal scheduled greeter example generated from `templates/plugin` |
| `self-review` | `cron` `submit` | Periodic personal digest: scans archived activity and dispatches structured reviews when active |
| `skill-distill` | `events` `cron` `submit` | Observes recurring tasks and drafts candidate `skills/*.md` without overwriting user-maintained skills |
| `local-notes-sync` | `cron` `knowledge` | Incremental Markdown/Obsidian sync into wiki index (`sha256` cursor, skips sensitive files, redacted) |
| `approval-im` | `effect` `http` `events` `trigger` | Consumes `create_approval` effects, sends cards idempotently, verifies webhook callbacks, writes decisions back |
| `ops-alert` | `events` `effect` | Aggregates drift, budget, and failure alerts with cooldown deduplication and redacted payloads |
| `custom-channel-bridge` | `channel` `http` | Standard thin bridge for custom enterprise IM/gateways: verified inbound webhook, outbound delivery, group isolation |
| `telegram` | `channel` `http` | Telegram channel (webhook/long-polling): stranger pairing via claim codes, group trigger-word gating, redacted outbound |
| `discord` | `channel` `http` | Discord channel (SDK-free gateway + signed interactions): guild allowlist, pairing, mention gating |
| `slack` | `channel` `http` | Slack channel (signed Events API): app_mention/trigger-word gating, pairing, redacted outbound |
| `wecom` | `channel` `http` | WeCom channel (encrypted callbacks + signature checks): dm/group isolation, token caching, redacted outbound |
| `matrix` | `channel` | Matrix channel (SDK-free `/sync` long-polling): persistent since-cursor, member-count dm/group split, pairing, redacted outbound |
| `signal` | `channel` | Signal channel (signal-cli JSON-RPC stdio): dm/group envelopes, trigger-word gating, pairing, clean subprocess shutdown |
| `googlechat` | `channel` `http` | Google Chat channel (signed JWT or verification token): space allowlist, DM-space detection, pairing, redacted outbound |
| `msteams` | `channel` `http` | Microsoft Teams channel (Bot Framework): signed inbound, dm/group split, mention stripping, cached OAuth, redacted outbound |
| `whatsapp` | `channel` `http` | WhatsApp channel (official Business Cloud API): signed webhooks, replay dedup, pairing, group gating, redacted outbound |
| `imessage` | `channel` | iMessage channel (macOS local): read-only chat.db incremental polling, guid-derived dm/group, pairing, redacted osascript sends |
| `line` | `channel` `http` | LINE channel (signed webhook): passive reply within 60s then push, replay dedup, pairing, group gating |
| `mattermost` | `channel` `http` | Mattermost channel (outgoing webhook + REST): token check, team scoping, replay dedup, pairing, redacted outbound |
| `node-sync` | `cron` `sync` `submit` `events` `knowledge` | Multi-node sync & tool distribution: conflict-safe git branches (never overwrite), read-only team overlays with hash guards, per-node JSONL fact shards via `api.sync` |
| `agent-mesh-hub` | `http` `effect` `exec` `trigger` `events` `submit` | Master–slave hub (same file as `agent-mesh-node`): signed SSE envelope downlink, tag-routed `remote_exec`, durable dispatch queue, reverse escalation |
| `agent-mesh-node` | `submit` `effect` `events` `cron` | Master–slave node: NAT-friendly outbound streaming with backlog catch-up, hop-limit/person checks fail-closed, idempotent local tickets, redacted async reports |
| `wechat` | `channel` `http` | WeChat messaging (official OA conversations): signed+encrypted callbacks, replay dedup, pairing via claim codes, passive/48h-window custom sends, fully redacted |
| `twitch` | `channel` | Twitch chat (IRC-over-WebSocket): anonymous or OAuth login, channel trigger-word gating, whisper pairing, PING/PONG + backoff reconnect |
| `sms` | `channel` `http` | SMS (Twilio-compatible): signed inbound webhooks, MessageSid replay dedup, REST outbound, pairing, fully redacted |
| `x` | `channel` `http` | X/Twitter DMs (API v2): CRC challenge + signed webhooks, event dedup, self-message skip, pairing, redacted outbound |
| `archive` | `cron` | Session/audit-stream git archival (from main repo): daily incremental redacted shards pushed to a remote, cursor-idempotent |
| `feishu` | `channel` | Feishu channel (from main repo, SDK-free native long-connection): pbbp2 framing, chunk reassembly, thread replies, redacted outbound |
| `qqbot` | `channel` | QQ bot channel (from main repo): bot WebSocket, passive reply then push fallback, 1800-char chunking, token caching |
| `github-sync` | `events` `effect` `submit` `http` | GitHub issue/event sync (from main repo): signed webhooks, label dispatch, conflict arbitration, idempotent status write-back |
| `git-mr` | `effect` | Multi-platform change requests (from main repo, cospi#61): GitHub/GitLab/Gitea/pure-git, reuse-on-422, redacted outbound |
| `github-mr` | `effect` | Compatible alias of `git-mr` (from main repo): identical behavior, defaults to GitHub semantics |
| `knowledge-sync` | `knowledge` `cron` | External knowledge sync via MCP stdio (from main repo): cursor increments, sensitive-path skips, redacted upserts |
| `opencompute-runner` | `exec` | L2 Runner (OpenCompute, cospi#64 protocol): ephemeral runs + deployed function lifecycle, fail-closed security gates |
| `cloudflare-runner` | `exec` | L2 Runner (Cloudflare Workers, migrated cfworker + bundled cf/runner service): sync/async tasks + function lifecycle |
| `rss-watch` | `cron` `trigger` `submit` | RSS/Atom/web feed watching: incremental dedup, keyword-gated trigger enqueue, optional knowledge indexing, notify retry never re-triggers |
| `daily-brief` | `cron` `submit` | Daily brief: calendar/todos/mail/archive aggregation with graceful degradation, redacted receipt-chain push |
| `git-sync` | `events` `effect` `submit` `http` | Multi-platform issue label dispatch & status write-back (GitHub/GHE, GitLab, Gitea/Forgejo): signed webhooks, anti-loop, idempotent origin merge |
| `local-runner` | `exec` | Zero-deploy local L2 Runner (ephemeral + deployed): restricted Node child process / container dual mode, fail-closed security gates |
| `fn-distill` | `cron` `submit` | Distill `functions/` drafts from repeated workflows for human approval: never auto-deploys, never overwrites, secret-gate fail-closed |

## Verification Status

- Multi-node plugins (`node-sync`, `agent-mesh`) and `only_on` anti-split-brain gating: **real two-process E2E verified** (independent state dirs, local bare git remote, loopback TCP + real SSE, real `PluginHost`) — 86 assertions, recorded in [`docs/multi-node.md`](docs/multi-node.md); physical two-machine run pending.
- `telegram` / `slack` / `wecom`: **mock-verified + loopback self-proved** (`tools/e2e-channels.mjs --selftest`, 95 assertions green); **real-platform acceptance pending live credentials** — runbook in [`docs/e2e-channels.md`](docs/e2e-channels.md), one-shot `--live` run once tokens are available. Other channels: mock-verified only.

## Usage

```bash
cospi plugin inspect <name> [--from <url>]   # Inspect permissions, pi_extensions, version, and source before installing
cospi plugin install <name>                  # Install or upgrade in place (sha256 verified)
cospi plugin list                            # Show installed plugins, status, permissions, and bundled pi-ext
cospi plugin disable <name> | enable <name>  # Toggle plugin (takes effect on daemon restart)
cospi plugin remove  <name>                  # Uninstall entry, plugin file, and bundled pi-extensions
```

Installed plugins live in `<stateDir>/plugins/` (and bundled pi extensions in `<stateDir>/pi-extensions/<plugin>/`), tracked in `plugins.json`, and travel with `cospi backup`.

## `marketplace.json` Contract

```json
{
  "name": "cospi plugins",
  "updated": "2026-12-15",
  "plugins": [
    {
      "name": "greeter",
      "version": "1.0.0",
      "description": "Scheduled greeter example. Config: {name?, hour?}",
      "author": "cospi",
      "permissions": ["cron"],
      "file": "plugins/greeter.ts",
      "sha256": "76690c…(64-char hex)",
      "pi_extensions": [
        { "name": "guard", "file": "pi-extensions/guard.ts", "sha256": "…" }
      ]
    }
  ]
}
```

| Field | Required | Notes |
| --- | --- | --- |
| `name` | ✓ | Flat name or `@scope/name` (official prefix `@cospi/`) |
| `version` | Recommended | Increment on updates for version tracking |
| `description` | Recommended | Summary + supported `config` fields |
| `permissions` | ✓ | **Capability grant whitelist** enforced fail-closed at load time (must include `"pi_extension"` if bundling pi extensions) |
| `file` | One of `file`/`entry` | Path relative to `marketplace.json` |
| `entry` | One of `file`/`entry` | Full `http(s)` URL to single-file `.ts` source |
| `sha256` | Strongly recommended | Mismatch rejects installation (fail-closed) |
| `pi_extensions` | Optional | Bundled pi runtime extensions (`[{ name, file, sha256? }]`), verified and materialized on install |
| `author` | Recommended | Maintainer or organization |

Implementation truth lives in [`packages/plugin/src/manager.ts`](https://github.com/cospi-agent/cospi/blob/main/packages/plugin/src/manager.ts).

## Publishing

1. Copy [`templates/plugin`](./templates/plugin/) to scaffold a new plugin and mock tests.
2. Open a PR adding the plugin file and `marketplace.json` entry; `node tools/validate.mjs` must pass (CI runs `--fetch`).
3. **Trust model**: Daemon plugins run in-process as trusted code; the marketplace handles distribution and `sha256` integrity, while `permissions` enforces capability boundaries at load time.
