# insight-brief

Periodic data-mining brief (cospi#96 §4 — *rules first, AI summary after*): deterministic anomaly rules run over the cospi domain event stream (`api.onEvent`), a periodic tick (`api.every`) aggregates the hits into a brief question and opens an **analysis ticket** (`api.submit`, text marker `purpose: analysis`) for the executor agent to mine; the agent's report hangs under the ticket (same chain as #87) and is pushed to `<adapter>:<target>` through the receipt chain when a channel is configured.

Layering mirrors [`sls-shipper`](../sls-shipper/): collect → rules → aggregate → dispatch. Four deterministic rules — budget anomalies, repeated failure patterns, effect backlog, timing anomalies — are cheap, explainable and model-free; the model only runs afterwards, on a ticket with full provenance (who asked, on which data). Zero third-party dependencies.

## Capabilities & permissions

| Permission | API used | Why |
| --- | --- | --- |
| `events` | `api.onEvent` | Subscribe to the shared event bus; the only data source for all four rules |
| `cron` | `api.every` | Brief-time check + backoff retry cadence (durable schedule, no re-fire on restart) |
| `submit` | `api.submit` | Open the analysis ticket per recipient (report reflow + optional channel push ride the same receipt chain) |

Declared = used, nothing else. Ungated surfaces: `api.log` / `api.redact` / `api.stateDir`. The plugin does **not** register a channel (`channel` permission not declared) — the channel push is the receipt chain of the ticket it creates.

## Configuration (field by field)

| Field | Required | Description |
| --- | --- | --- |
| `recipients` | | Recipient list — the unit of visibility trimming; given ⇒ `user`/`channel`/`target`/`alias`/`admin` shorthand ignored |
| `recipients[].user` | ✓ (per row) | Recipient user id; the brief ticket is opened under this user (ticket ownership = recipient) |
| `recipients[].admin` | | `true` = full view (others' hits listed per user + system-level hits); default `false` = own data only (fail-closed) |
| `recipients[].channel` | | Channel adapter (e.g. `feishu`); with `target` the ticket's channel becomes `"<channel>:<target>"` and the report is pushed there |
| `recipients[].target` | | Channel target (group/session id). Neither `channel` nor `target` ⇒ no channel field (report stays on the ticket/panel) |
| `recipients[].alias` | | Executor alias, default `worker` |
| `user` | | Single-recipient shorthand, default `admin` |
| `channel` / `target` / `alias` / `admin` | | Single-recipient shorthand for the fields above (`channel` default `web` when `target` is given) |
| `hour` | | Local hour (0–23) for the daily aggregation, default `8`; mutually exclusive with `cron_s` |
| `cron_s` | | Fixed aggregation cadence (seconds); given ⇒ `hour` ignored |
| `tick_s` | | Inspection cadence (seconds), default `60` — decides brief-time checks and due retries (granularity = cadence) |
| `skip_when_empty` | | `true` = skip this window when there are no rule hits (the idempotency marker is still set); default `false` = send a minimal brief |
| `max_findings` | | Pending-hit cap, oldest dropped and counted, default `200` |
| `rules.budget.window_s` | | Spike window (seconds), default `600` |
| `rules.budget.spike_factor` | | Spike factor: window cost ≥ factor × baseline window, default `3` |
| `rules.budget.min_cost` | | Spike floor (absolute): window cost must also reach it, so tiny-amount high-ratio blips don't fire; default `0.5` |
| `rules.budget.watermark_factor` | | Over-watermark factor: `used ≥ soft × factor`, default `1` |
| `rules.budget.events` | | Cost-sample event whitelist, default `["budget.soft"]` |
| `rules.failure.min_count` | | Consecutive same-kind failures to hit, default `3` |
| `rules.failure.events` | | Extra failure event types (beyond the built-ins below) |
| `rules.backlog.queued_max` | | Outstanding (enqueued-not-settled) threshold, default `10` |
| `rules.backlog.failed_max` | | In-window failure count threshold, default `5` |
| `rules.backlog.window_s` | | Failure-count window (seconds), default `3600` |
| `rules.backlog.queued_events` | | Enqueue event types, default `["ticket.created","trigger.enqueued"]` |
| `rules.backlog.settle_events` | | Settle event types (terminal `stage.changed` added on top), default `["worker-report","exec.reported","report.delivered"]` |
| `rules.timing.late_s` | | Lateness bound (seconds): `now − ts` beyond it counts as late, default `300` |
| `rules.timing.reorder_grace_s` | | Out-of-order tolerance (seconds), default `60` |
| `rules.timing.min_count` | | Late/out-of-order count to hit, default `3` |
| `dispatch.max_retries` | | Max ticket-open retries per brief, default `5` (0..20) |
| `dispatch.retry_base_s` | | Backoff base (seconds), default `30` (retry *n* waits `base×2^(n-1)`) |
| `dispatch.retry_max_s` | | Backoff cap (seconds), default `600` |
| `now` | | Test-injected clock (ms epoch), default `Date.now` |

All numeric fields are hard-gated at load time (fail-closed; wrong type/range ⇒ the plugin refuses to load).

## Required env:VAR

None. The plugin has no credential-bearing config; event payloads that may contain secrets only reach the brief after `api.redact` (see below).

## Behavior contract

### The four deterministic rules (event-face mapping)

Every event is normalized to `{ts, type, subject, data}` and bucketed by user: `subject` `user:<u>` or `data.user`, otherwise the `system` bucket. All numbers in a finding come from real event fields.

1. **`budget.anomaly` — budget anomalies** (per user, samples from `rules.budget.events`, default `budget.soft`):
   *cost sample* — `data.cost`/`data.amount` count as increments; `data.used` is day-cumulative and is diffed against the previous sample (the first sample and any counter reset count from 0, i.e. the full `used` value).
   - `spike` (cost spike): cost summed over the last `window_s` ≥ `spike_factor` × previous-window sum **and** ≥ `min_cost`; with no baseline cost in the previous window a spike is not judged (a lone sample is not an anomaly);
   - `over_watermark`: `data.used ≥ data.soft × watermark_factor` (the `budget.soft` watermark crossing).
2. **`repeat.failure` — repeated failures** (per kind × user bucket; `kind` = `data.kind ?? type`):
   failure = `stage.changed` with `stage=failed`, `worker-report`/`exec.reported` with `ok=false`, `report.deliver_failed`, `exec.abandoned`, `human.timeout`, plus `rules.failure.events`. The counter reaches `min_count` ⇒ hit, then resets (no flooding). A same-kind success (`ok=true`, `report.delivered`, `stage.changed` to `ready`/`ended`) resets the counter; different kinds never merge.
3. **`effect.backlog` — effect backlog** (system bucket; the effect queue has no direct domain events, so the event-face equivalent is used):
   - `queued`: gauge = enqueue events (`rules.backlog.queued_events`) minus settle events (`rules.backlog.settle_events`, plus terminal `stage.changed` `ended`/`failed`), floored at 0; crossing up through `queued_max` hits once (re-arms after the gauge falls back).
   - `failed`: failure events within `window_s` ≥ `failed_max` ⇒ hit, then counter clears.
4. **`timing.anomaly` — timing anomalies** (per user bucket): *late* = `now − ts > late_s`; *out-of-order* = the event timestamp falls back beyond `reorder_grace_s` (vs the bucket's previous event). Counts reach `min_count` ⇒ hit, then reset.

### Brief ticket & report reflow

At brief time (hour mode: first tick in the target hour, once per local day; `cron_s` mode: `tick_s` since the last batch) pending hits plus a data-plane summary (per-bucket event/failure/cost/late counts collected from the event stream since the previous aggregation) are frozen into a batch, one ticket per recipient:

- text: `purpose: analysis` marker, the window, the mining task, the rule hits with their real numbers, the data-plane summary, and the visibility note;
- `user` = recipient, `alias` = `alias ?? "worker"`, `channel` = `"<adapter>:<target>"` only when configured;
- the executor agent mines and its report hangs under the ticket (#87 same-chain view); with a channel configured the report is pushed through the receipt chain.

Retries reuse the **frozen** text, so a retried dispatch can never open a duplicate ticket with different content. A new batch is never stacked on an in-flight one.

### Visibility trimming (per-recipient, #77/#96 §2)

Hits and stats are bucketed per user and never summed across users — the brief contains no cross-user totals at all. `admin: false` recipients get only their own bucket's hits and stats (no other users' data, not even aggregate numbers); `admin: true` recipients get everything, with other users' numbers listed per-user. System-level hits (effect backlog) are admin-only. The plugin computes only from its own event stream — it never reads other users' data planes.

### Idempotency, backoff & state

- Hour mode: local `hour` + `last_run_date` ⇒ at most one batch per day; `cron_s` mode: interval since the last batch. Idempotency marker is written even when `skip_when_empty` skips.
- Ticket-open failure ⇒ exponential backoff (`retry_base_s×2^(n-1)`, capped at `retry_max_s`), after `max_retries` the recipient's brief is dropped and counted. `api.onEvent` and the tick are fully `try/catch`-wrapped: **nothing throws across the plugin boundary**, errors are logged by cause, never by value.
- State account `<stateDir>/insight-brief.json`: `sent` / `dropped` / `overflow`, submitted ticket ids (last 50 — mining provenance), pending hits (≤ `max_findings`), the in-flight batch; bad/missing file = zero account rebuilt. Counters are in-memory and reset on restart; hits are persisted.

## Security boundaries

- **Redaction, single sink**: every finding summary, the whole brief and every log line pass `api.redact` before leaving (`vault.redact` is the one sink — no second masking list). Event payloads may carry credentials; they never reach the ticket or logs in plaintext.
- **Need-to-know visibility**: brief text is trimmed per recipient before submission; no cross-user aggregation anywhere; ticket visibility stays `owner` (default) so the brief is never broadcast to a channel the recipient did not name.
- **Fail-closed config**: invalid `hour`/`cron_s`/thresholds/recipient rows refuse to load; there is no "skip the check when misconfigured" path.
- **Zero dependencies, zero network**: only `node:` builtins; no fetch, no child processes, no dynamic code. Writes are confined to `api.stateDir`.
- **No plaintext credentials anywhere**: the plugin has no credential config fields at all; README examples contain no real hosts, ids or tokens.

## Complete registration example

`plugins.json` entry (market installer writes it automatically; for manual installs copy as-is):

```json
{
  "module": "<stateDir>/plugins/insight-brief/index.ts",
  "name": "insight-brief",
  "enabled": true,
  "permissions": ["events", "cron", "submit"],
  "config": {
    "recipients": [
      { "user": "alice", "admin": true, "channel": "feishu", "target": "oc_xxx" },
      { "user": "bob", "channel": "feishu", "target": "oc_yyy" }
    ],
    "hour": 8,
    "rules": {
      "budget": { "window_s": 600, "spike_factor": 3, "min_cost": 0.5 },
      "failure": { "min_count": 3 },
      "backlog": { "queued_max": 10, "failed_max": 5 },
      "timing": { "late_s": 300 }
    }
  }
}
```

Single-recipient shorthand with a fixed cadence and empty-window skip:

```json
{
  "module": "<stateDir>/plugins/insight-brief/index.ts",
  "name": "insight-brief",
  "enabled": true,
  "permissions": ["events", "cron", "submit"],
  "config": {
    "user": "alice",
    "admin": true,
    "cron_s": 86400,
    "skip_when_empty": true
  }
}
```
