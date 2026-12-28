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
marketplace.json          Marketplace index consumed by @cospi/plugin (each entry: `category` + `verified`)
plugins/                  Plugin sources, two shapes coexisting (both hard-validated):
                          · flat:      plugins/<name>.ts + test/<name>.mjs
                          · directory: plugins/<name>/{index.ts, README.md, test.mjs}
                          · internal shared module (not an index entry, not distributed): plugins/copilot.ts (session-display abstraction layer)
templates/plugin/         Starter template: plugin.ts + test harness + checklist
tools/validate.mjs        Index & integrity validator incl. `category`/`verified` enums and README table audit (CI required)
tools/output-consume-test.mjs  Channel output-contract v2 consumer test (channel def surface + `stream`/`send` degradation; uses the sibling cospi `ChannelManager` when present, CI required)
tools/e2e-channels.mjs   Channel acceptance harness (`--selftest` = zero-network loopback self-tests; `--live` = real-platform runbook driver; manual, not in CI)
tools/e2e-multinode.mjs  Multi-node two-process E2E rig (real child processes + local bare git + loopback TCP; needs a cospi checkout via COSPI_ROOT, default ../cospi; manual, not in CI)
```

## Catalog

| Plugin | Category | Permissions | Verified | Description |
| --- | --- | --- | --- | --- |
| `console` | `productivity` | `submit` `events` | `mock` | Console output face (ordinary market plugin, not a channel): prints worker task reports to daemon stdout; single-form `send` renders OutputDoc to text via `OutputDocToText` |
| `deepwiki` | `knowledge` | `submit` `cron` | `loopback` | Periodically clones/pulls managed repos and generates/updates wikis under `<stateDir>/wiki/<repo>/` |
| `greeter` | `productivity` | `cron` | `mock` | Minimal scheduled greeter example generated from `templates/plugin` |
| `self-review` | `productivity` | `cron` `submit` | `mock` | Periodic personal digest: scans archived activity and dispatches structured reviews when active |
| `skill-distill` | `productivity` | `events` `cron` `submit` | `mock` | Observes recurring tasks and drafts candidate `skills/*.md` without overwriting user-maintained skills |
| `local-notes-sync` | `knowledge` | `cron` `knowledge` | `mock` | Incremental Markdown/Obsidian sync into wiki index (`sha256` cursor, skips sensitive files, redacted) |
| `approval-im` | `automation` | `effect` `http` `events` `trigger` | `mock` | Consumes `create_approval` effects, sends cards idempotently, verifies webhook callbacks, writes decisions back |
| `ops-alert` | `automation` | `events` `effect` | `mock` | Aggregates drift, budget, and failure alerts with cooldown deduplication and redacted payloads |
| `custom-channel-bridge` | `channels` | `channel` `http` | `mock` | Standard thin bridge for custom enterprise IM/gateways: verified inbound webhook, outbound delivery, group isolation |
| `telegram` | `channels` | `channel` `http` | `loopback` | Telegram channel (webhook/long-polling): stranger pairing via claim codes, group trigger-word gating, redacted outbound |
| `discord` | `channels` | `channel` `http` | `mock` | Discord channel (SDK-free gateway + signed interactions): guild allowlist, pairing, mention gating |
| `slack` | `channels` | `channel` `http` | `loopback` | Slack channel (signed Events API): app_mention/trigger-word gating, pairing, redacted outbound |
| `webapp` | `channels` | `channel` `http` | `mock` | WebApp control page as a channel (ordinary market plugin): inbound `api.channel` ingest into the Router conversation, outbound `send`/`stream` as `doc.replace` frames on the session's SSE stream; two own routes under `/v1/plugin/webapp/` |
| `wecom` | `channels` | `channel` `http` | `loopback` | WeCom channel (encrypted callbacks + signature checks): dm/group isolation, token caching, redacted outbound |
| `matrix` | `channels` | `channel` | `mock` | Matrix channel (SDK-free `/sync` long-polling): persistent since-cursor, member-count dm/group split, pairing, redacted outbound |
| `signal` | `channels` | `channel` | `mock` | Signal channel (signal-cli JSON-RPC stdio): dm/group envelopes, trigger-word gating, pairing, clean subprocess shutdown |
| `googlechat` | `channels` | `channel` `http` | `mock` | Google Chat channel (signed JWT or verification token): space allowlist, DM-space detection, pairing, redacted outbound |
| `msteams` | `channels` | `channel` `http` | `mock` | Microsoft Teams channel (Bot Framework): signed inbound, dm/group split, mention stripping, cached OAuth, redacted outbound |
| `whatsapp` | `channels` | `channel` `http` | `mock` | WhatsApp channel (official Business Cloud API): signed webhooks, replay dedup, pairing, group gating, redacted outbound |
| `imessage` | `channels` | `channel` | `mock` | iMessage channel (macOS local): read-only chat.db incremental polling, guid-derived dm/group, pairing, redacted osascript sends |
| `line` | `channels` | `channel` `http` | `mock` | LINE channel (signed webhook): passive reply within 60s then push, replay dedup, pairing, group gating |
| `mattermost` | `channels` | `channel` `http` | `mock` | Mattermost channel (outgoing webhook + REST): token check, team scoping, replay dedup, pairing, redacted outbound |
| `node-sync` | `automation` | `cron` `sync` `submit` `events` `knowledge` | `loopback` | Multi-node sync & tool distribution: conflict-safe git branches (never overwrite), read-only team overlays with hash guards, per-node JSONL fact shards via `api.sync` |
| `agent-mesh-hub` | `automation` | `http` `effect` `exec` `trigger` `events` `submit` | `loopback` | Master–slave hub (same file as `agent-mesh-node`): signed SSE envelope downlink, tag-routed `remote_exec`, durable dispatch queue, reverse escalation |
| `agent-mesh-node` | `automation` | `submit` `effect` `events` `cron` | `loopback` | Master–slave node: NAT-friendly outbound streaming with backlog catch-up, hop-limit/person checks fail-closed, idempotent local tickets, redacted async reports |
| `wechat` | `channels` | `channel` `http` | `mock` | WeChat messaging (official OA conversations): signed+encrypted callbacks, replay dedup, pairing via claim codes, passive/48h-window custom sends, fully redacted |
| `twitch` | `channels` | `channel` | `mock` | Twitch chat (IRC-over-WebSocket): anonymous or OAuth login, channel trigger-word gating, whisper pairing, PING/PONG + backoff reconnect |
| `sms` | `channels` | `channel` `http` | `mock` | SMS (Twilio-compatible): signed inbound webhooks, MessageSid replay dedup, REST outbound, pairing, fully redacted |
| `x` | `channels` | `channel` `http` | `mock` | X/Twitter DMs (API v2): CRC challenge + signed webhooks, event dedup, self-message skip, pairing, redacted outbound |
| `archive` | `devtools` | `cron` | `loopback` | Session/audit-stream git archival (from main repo): daily incremental redacted shards pushed to a remote, cursor-idempotent |
| `feishu` | `channels` | `channel` | `live` | Feishu channel (from main repo, SDK-free native long-connection): pbbp2 framing, chunk reassembly, thread replies, redacted outbound |
| `qqbot` | `channels` | `channel` | `mock` | QQ bot channel (from main repo): bot WebSocket, passive reply then push fallback, 1800-char chunking, token caching |
| `github-sync` | `automation` | `events` `effect` `submit` `http` | `mock` | GitHub issue/event sync (from main repo): signed webhooks, label dispatch, conflict arbitration, idempotent status write-back |
| `git-mr` | `devtools` | `effect` | `loopback` | Multi-platform change requests (from main repo, cospi#61): GitHub/GitLab/Gitea/pure-git, reuse-on-422, redacted outbound |
| `github-mr` | `devtools` | `effect` | `loopback` | Compatible alias of `git-mr` (from main repo): identical behavior, defaults to GitHub semantics |
| `knowledge-sync` | `knowledge` | `knowledge` `cron` | `mock` | External knowledge sync via MCP stdio (from main repo): cursor increments, sensitive-path skips, redacted upserts |
| `opencompute-runner` | `runners` | `exec` | `mock` | L2 Runner (OpenCompute, cospi#64 protocol): ephemeral runs + deployed function lifecycle, fail-closed security gates |
| `cloudflare-runner` | `runners` | `exec` | `mock` | L2 Runner (Cloudflare Workers, migrated cfworker + bundled cf/runner service): sync/async tasks + function lifecycle |
| `rss-watch` | `automation` | `cron` `trigger` `submit` | `mock` | RSS/Atom/web feed watching: incremental dedup, keyword-gated trigger enqueue, optional knowledge indexing, notify retry never re-triggers |
| `daily-brief` | `productivity` | `cron` `submit` | `mock` | Daily brief: calendar/todos/mail/archive aggregation with graceful degradation, redacted receipt-chain push |
| `insight-brief` | `automation` | `events` `cron` `submit` | `mock` | Periodic data-mining brief (cospi#96 §4): four deterministic rules (budget spike/watermark, repeat failures, effect backlog, timing) → per-recipient visibility-trimmed analysis tickets (`purpose: analysis`), redacted end to end, bounded backoff that never throws |
| `git-sync` | `automation` | `events` `effect` `submit` `http` | `mock` | Multi-platform issue label dispatch & status write-back (GitHub/GHE, GitLab, Gitea/Forgejo): signed webhooks, anti-loop, idempotent origin merge |
| `local-runner` | `runners` | `exec` | `loopback` | Zero-deploy local L2 Runner (ephemeral + deployed): restricted Node child process / container dual mode, fail-closed security gates |
| `fn-distill` | `automation` | `cron` `submit` | `loopback` | Distill `functions/` drafts from repeated workflows for human approval: never auto-deploys, never overwrites, secret-gate fail-closed |
| `sls-shipper` | `automation` | `events` `cron` | `mock` | Batch-ship cospi domain events to Alibaba Cloud SLS (signed PutLogs or webtracking): dual-threshold batching, pre-send redaction, exponential backoff with bounded drops; adapter-swappable template for ES/Loki |
| `macos-tray` | `devtools` | `events` | `mock` | macOS menu-bar tray (daemon-side adapter): spawns and supervises a SwiftPM menu-bar helper over NDJSON-on-stdio; keeps live ticket concurrency and the current bind scope visible in the menu bar (counted from domain events / read from `gw.json`, never queries the DB) and offers Panel / restart / copy-token actions; no inbound surface, no outbound calls, no env deps |

## Verification Status

Every entry carries a `verified` level in [`marketplace.json`](./marketplace.json); the enum and the README↔index consistency are enforced by [`tools/validate.mjs`](./tools/validate.mjs):

| Level | Meaning |
| --- | --- |
| `live` | validated against the real platform with real credentials |
| `loopback` | real-run evidence kept in-repo: real child processes / loopback sockets / real git repositories (zero outbound) |
| `mock` | mock-level tests only (injected fetch/API doubles); no real-run evidence yet |

- `live` (1): `feishu` — real-platform end-to-end (2026-12-26, test app + real Feishu tenant): two real inbound messages captured over the live WS long-connection and auto-replied back to the originating chats (HTTP 2xx, landing human-confirmed on the Feishu client); 8000-char truncation probe delivered; byte-level replay of 20 captured frames dispatched no duplicates; onStop left zero dangling handles. Its loopback selftest (26 assertions) additionally caught a default-WS defect — Node≥21 `WebSocket` defaults to `binaryType:"blob"` which silently dropped every event frame, pinned to `arraybuffer` in 1.0.8.
- `loopback` (12): `node-sync`, `agent-mesh-hub`, `agent-mesh-node` — real two-process E2E (independent state dirs, local bare git remote, loopback TCP + real SSE, real `PluginHost`), 86 assertions, recorded in [`docs/multi-node.md`](docs/multi-node.md), physical two-machine run pending; `telegram` / `slack` / `wecom` — real loopback selftest (`tools/e2e-channels.mjs --selftest`, 121 assertions green), **real-platform acceptance pending live credentials** — runbook in [`docs/e2e-channels.md`](docs/e2e-channels.md), one-shot `--live` run once tokens are available; `deepwiki`, `git-mr`, `github-mr`, `archive` — tests drive real local git repositories (incl. bare remotes with real pushes); `local-runner` — real Node child processes (SIGTERM→SIGKILL kill verified on live pids); `fn-distill` — generated drafts pass the real kernel `loadFunction` security gate.
- `mock` (33): all remaining entries — mock-level tests only (`test/<name>.mjs` or `plugins/<name>/test.mjs`). `macos-tray`: its 46 assertions inject a fake child process, so the bundled Swift menu-bar helper under `tray-mac/` is source-distributed — it compiles under `swift build -c release` and survives malformed frames, but has no end-to-end run against a live daemon. `webapp` / `console`: their tests load main-repo runtime sources in-process via the `COSPI_REPO` hook (sibling `../cospi` checkout required, missing checkout = explicit fail) — no loopback sockets, child processes or git involved, hence `mock`, not `loopback`.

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
      "category": "productivity",
      "verified": "mock",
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
| `category` | ✓ (this market) | Closed enum `channels` / `automation` / `devtools` / `knowledge` / `runners` / `productivity`; ignored by the installer (optional extension) |
| `verified` | ✓ (this market) | Closed enum `live` / `loopback` / `mock` — see [Verification Status](#verification-status); ignored by the installer (optional extension) |

Implementation truth lives in [`packages/plugin/src/manager.ts`](https://github.com/cospi-agent/cospi/blob/main/packages/plugin/src/manager.ts).

## Contributing

New plugins and fixes are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for the plugin
directory layout, permission-minimization rules, security red lines, and listing steps.
Scaffold from [`templates/plugin`](./templates/plugin/); maintainers review every listing
against [`docs/review-checklist.md`](./docs/review-checklist.md). For anything beyond small
fixes, please open a [new-plugin proposal](https://github.com/cospi-agent/marketplace/issues/new?template=new-plugin.yml) first.

## Publishing

1. Copy [`templates/plugin`](./templates/plugin/) to scaffold a new plugin and mock tests.
2. Open a PR adding the plugin file and `marketplace.json` entry (with `category` + `verified`); `node tools/validate.mjs` must pass (CI runs `--fetch`) — it hard-checks the two plugin shapes (flat: `test/<name>.mjs`; directory: `README.md` + `test.mjs`) and audits this catalog table against the index.
3. **Trust model**: Daemon plugins run in-process as trusted code; the marketplace handles distribution and `sha256` integrity, while `permissions` enforces capability boundaries at load time.
