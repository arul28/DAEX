# Logging, error tracking and product analytics

This is DAEX's ground truth for operational logs, error tracking (Sentry) and
privacy-bounded product analytics (PostHog). Read it before adding telemetry,
changing an analytics event, adding a failure path, or reviewing a feature with
`/test`.

Three paths, kept apart:

- **Operational logs** diagnose one installation. Selected lines and scrubbed
  log tails can reach Sentry.
- **Error tracking** sends crashes, errors and warnings to Sentry so failures
  are seen without anyone pressing a button.
- **Product analytics** is a narrow PostHog path that answers how installations
  use DAEX. PostHog is not a remote log sink or crash dump.

Telemetry identifiers keep the old name on purpose: PostHog event names
(`ade_*`, `ade_mobile_*`, `ade_marketing_*`), Sentry projects (`ade-desktop`,
`ade-brain`, …) and releases (`ade@<version>`), `ADE_*` env vars, log file
names, and the managed dashboard names (`ADE · …`). Renaming them would split
every chart and issue history in two. See [brand/README.md](./brand/README.md).

The per-feature event catalog is
[analytics/tracking-plan.json](./analytics/tracking-plan.json); the PostHog
setup guide is [analytics/README.md](./analytics/README.md).

## Non-negotiable boundaries

Never send any of the following to PostHog:

- prompts, responses, transcripts, code, diffs, file contents, terminal output,
  clipboard contents, screenshots or proof artifacts, and no recording in which
  any of them can be read (session replay shows only DAEX's own interface text,
  see [Session replay](#session-replay));
- project, repository, lane, branch, file or directory names and paths;
- command text or arguments, URLs, referrers, issue or PR titles, user-entered
  labels, raw errors, stack traces or local log messages (exceptions: the public
  site's own page address, referrer and campaign tags, and `$exception`, which
  carries an error after Sentry's scrub);
- credentials, tokens, email addresses, device names or other user-provided
  strings;
- raw account identifiers anywhere but the person profile (`$identify` and the
  server-side `ade_signed_up` set the Clerk user id only as the person property
  `clerk_user_id`);
- raw project ids, session ids or other stable local database ids.

Events go through the Capture API directly. The desktop window and the
marketing site load posthog-js for session replay only
(`renderer/lib/sessionReplay.ts`, `apps/web/src/lib/marketingReplay.ts`), with a
`before_send` filter that drops everything but `$snapshot` (and, on the site,
`$$heatmap`).

Only closed event names, closed property keys and coarse allowlisted values
cross the boundary. Raw project and session ids are installation-salted and
hashed before capture; local deduplication keys are hashed and never sent.

## Operational logs

All desktop and brain loggers use `createFileLogger`
(`apps/desktop/src/main/services/logging/logger.ts`): JSONL lines
`{ts, level, event, meta}`, `ADE_LOG_LEVEL` (default `info`), 10 MiB rotation
to `<name>.1.jsonl`, every write through `redactSecrets()` /
`sanitizeStructuredData()`.

| File | Writer | Subject |
|---|---|---|
| `~/.ade/runtime/desktop-main.jsonl` | `machineLogger.ts`, from process start | the desktop app on this computer |
| `~/.ade/runtime/brain.jsonl` | `apps/ade-cli/src/services/runtime/brainLogger.ts` | the brain process |
| `~/.ade/runtime/account-trust.jsonl` | `accountBridge` | paired-credential changes |
| `<project>/.ade/transcripts/logs/main.jsonl` | the desktop's project logger | one repository, from the desktop |
| `<project>/.ade/transcripts/logs/ade-cli.jsonl` | the logger `createAdeRuntime` builds | one repository, from a project runtime in the brain |
| `~/.ade/runtime/launchd.out.log` / `launchd.err.log` (Windows: supervisor log; Linux: `systemd.*.log`) | the service manager | the brain's stdout and stderr on its way up |

Rules:

- **Log by subject.** An event about the computer goes to a machine log; an
  event about a repository goes to that project's log.
- **Flush before exit.** Writes are batched. A caller about to end the process
  (`app.exit`, a force quit, an install handoff) calls `logger.flushSync()`
  right after the line that matters.
- **Dropped work leaves a line.** Work DAEX owes (a continue message after a
  restart, a queued send) is never dropped silently: log the session id and a
  closed reason code, never chat text.
- **Logs never feed analytics.** Product analytics must not inherit fields from
  a log record, exception, IPC payload, database row or component props. Keep
  log calls and analytics calls separate.
- `shared/sentry/logBridge.ts` forwards eligible warnings, errors and selected
  release-health info lines to Sentry Logs (20 per name, 400 total per hour
  per process). Other info and debug lines can appear in diagnostic log tails.
  Explicit signals (`forwardSignalToSentry`) have separate limits per process.
  Each signal allows 2/hour and 6/day per key, 10/hour and 30/day total.

The brain's clean idle exit (`brainCleanIdleExit.ts`) writes
`brain.clean_idle_exit` to `brain.jsonl` and flushes before it exits 0, and
`brain.clean_idle_exit_held` (`blocker`: a closed code such as `work_running`,
`paired_devices`, `account_other_devices` (the account has another machine),
`account_unknown` (signed in, and the sign-in or the account's machine list
could not be read) or `lane_shares` (a share or a share link a guest can still
claim)) once per change while a condition holds
it. A turn the quit kept running gives back its provider process as soon as it
ends (`brain.quit_turn_agents_released`), and the exit looks again then. The Windows supervisor log says `exited cleanly while idle`; the
macOS watchdog reports `idle_exited`.

`<home>/projects.json` writes are journaled (`projectRegistryJournal.ts`,
`projects.journal.jsonl`): each write holds `projects.json.lock` and records
who wrote what, so a vanished project can be traced. A project whose id
changed is an `id_changed` line (`failure` is null when the old id still finds
it). Only a change that left the old id or the database record behind is a
Sentry issue; while another program holds `project-aliases.json`, the next read
tries again.

## Error tracking (Sentry)

DAEX reports to the `ade-app` organization (US region), one project per surface.

| Project | Surface | Started in |
|---|---|---|
| `ade-desktop` | Electron main, renderer (over IPC to main), preload, native crashes | `apps/desktop/src/main/sentry/initMain.ts`; renderer `src/renderer/sentry/initRenderer.ts` |
| `ade-brain` | the brain (`daex serve`: desktop-started, background service, remote machine) | `apps/ade-cli/src/sentry/initBrain.ts` |
| `ade-web` | hosted web client | `apps/desktop/src/renderer/webclient/sentry.ts`, after first paint |
| `ade-workers` | push-relay, tunnel-relay, webhook-relay, account-directory (tag `worker`) | each Worker's `src/sentry.ts`, on the shared `apps/worker-common/src/sentry.ts` |
| `ade-ios` | the iOS app (not widgets or the App Clip) | `apps/ios/ADE/Services/CrashReporting.swift` |

**When it runs.** Desktop and brain release builds, production web and iOS
device releases report by default. Development requires `ADE_SENTRY_DEV=1`
(web uses `?ade_sentry_dev=1`). Desktop, brain and iOS honor `DO_NOT_TRACK`
and `ADE_SENTRY_DISABLED`. Web checks browser Do Not Track and WebDriver.
Prior analytics opt-outs also apply to release clients.

**Release and tags.** Desktop, brain and web use `ade@<version>`. Desktop and
brain report the running version, with `shell_version` and `layer_applied` to
distinguish a fast layer. iOS uses `bundleId@shortVersion+build`. Ordinary
client events carry `surface`, `client`, `release_channel` and, where available,
`machine_id` (`shared/sentry/config.ts`, `CrashReporting.start`).

Workers require a nonempty `SENTRY_RELEASE` and a `SENTRY_ENVIRONMENT` other
than the default `development`. All four production uploads use
`scripts/ci/worker-upload.mjs`. It prefers Wrangler's `--var SENTRY_RELEASE:…`,
then the environment variable, then `git describe --tags --match 'v[0-9]*'`
with `ade@` replacing the leading `v`. Without a matching tag it uses the
desktop package version and short commit (`ade@<version>-g<sha>`).

**What is sent.** Ordinary events can include error messages, stack traces,
file paths, ids (lane, chat session, project, account hash), counts, durations,
OS and hardware facts, package channel and breadcrumbs. Main and the brain
add process and connection contexts. Diagnostic attachments can include up to
1,000 recent log lines, the tail of `brain.jsonl` (desktop) and service logs,
scrubbed for secrets (`scrubDiagnosticText`) and gzipped. Daily attachment
limits per process are one event per issue, 15 events and 1 MB total
(`shared/sentry/diagnostics.ts`).

**What is never sent** in the event itself: prompt and transcript text, model
output, file contents and diffs, terminal output, clipboard, secrets.

**Replay with an iOS error.** The iOS app attaches Sentry's masked on-error replay
in 5% of launches (`LaunchRecorder.sentryOnErrorFraction`): to have the seconds
before an error, the SDK must draw the screen on the main thread for the entire
launch. In the other launches both replay rates are 0. Crash, hang and error
reporting runs independently of replay. The `launch_recorder` tag (`none`,
`sentry`, `posthog`) lets us compare hang rates. A developer run
picks one with `ADE_SENTRY_REPLAY_DEV=1` (with `ADE_SENTRY_DEV=1`) or
`ADE_POSTHOG_REPLAY_DEV=1`.

**What becomes an issue.**

- Uncaught exceptions and unhandled rejections, error-boundary crashes, native
  crashes.
- Unexpected `ipcMain.handle` failures (`main/sentry/ipcCapture.ts`). Runtime
  actions rebuild the brain's error from its reply. `cloudLaneLifeCall` and
  `cloudLaneLaunchCall` keep channel grouping and add an allowlisted `ipc.method`
  when known, the last `ipc.phase` and `ipc.outcome` (timeout, expected or error)
  to failure diagnostics. For known `cloudLaneLifeCall` methods, issues also
  carry `operation` and a closed `reason`. The tags exclude call arguments.
- Every failed brain action that is a defect (`reportFailedAction` in
  `adeRpcServer.ts`, tagged `runtime.action`). Brain errors already captured
  by their service (`markReportedToSentry`) carry `reported: true` on the
  action reply so desktop `ipcCapture.ts` does not file a second issue.
- Unexpected `logger.error` lines. The bridge skips separately reported
  process crashes and keeps `window.console` as a warning log.
- Actionable OpenCode server launch failures (`OpenCodeLaunchError` in
  `openCodeServer.ts`, fingerprinted `["opencode", "server_launch", kind,
  platform]`, tagged `area: opencode`, `opencode.diagnostic`, `platform`;
  expected `quarantined` and missing-binary `not-installed` stay Sentry Logs),
  and sustained OpenCode event-stream stalls with active listeners (3
  consecutive stalls, one warning per server, fingerprinted
  `["opencode", "event_stream_stalled", platform]`).
  On a final launch timeout, `opencode.first_timeout_stage` and
  `opencode.final_timeout_stage` describe what the launcher observed at each
  deadline. `worker_pending` means the worker had yet to report a process ID.
  `worker_started`, `direct_started` and `wrapper_started` mean a process ID
  was observed for that launch method. A wrapper can start before the server
  does. Other cases use `unknown`. Neither tag contains the ID.
- The brain's `sync_tunnel.relay_outage` warning after five continuous minutes
  down following a successful connection. Sleep, offline and no-route time
  are excluded. A stable sample of one in four non-Cloud machines reports
  once per outage, at most hourly per run. Search `relay.phase`, `relay.failure`,
  `relay.retry`, `relay.recovery`, `relay.transport` and `relay.host` (`custom`
  for other hosts).
- Named warnings for conditions that need a person: a brain that keeps
  restarting (`brainRestartLoop.ts`), a brain freeze with a named cause
  (`brainStallProfiler.ts`), the first `runtime-failed` health transition per
  provider and kind (`providerRuntimeHealth.ts`), a missing Claude conversation
  during a resume warmup (one session warning per process, fingerprint
  `["chat", "claude", "prewarm", "session-missing"]`, with no chat id or SDK
  text in the warning or its repeated logs), DAEX Cloud server failures
  (`reportCloudFailure`, `apps/account-directory/src/cloud/store.ts`; an outage
  that ends by itself is only a log line until it lasts: three failed cron
  ticks in a row (`readForTick`), or five failures close together, then one
  event each 30 minutes (`reportOutage`: Gravity, GitHub's sign-in limit)), failures
  of the new-device sign-in email the account server sends itself
  (`cloud.new_device_email_*`, `apps/account-directory/src/newDeviceEmail.ts`;
  it never sends the address or the device), Traffic Cop failures
  (`reportCloudFailure(..., "updates")`: an unreachable upstream feed, a
  GitHub feed status no kept copy covers (`updates.upstream_feed_status`,
  `updates.upstream_manifest_status`; a `429` once an hour per file and colo,
  the rest stay Worker log lines; a failure that the public upstream cache's
  last good copy answers is only the Worker log line
  `updates.upstream_stale_served`, once per rest), a
  YAML that cannot be made absolute, an email lookup error, and
  `updates.layer_offer_invalid` when a stored ring layer offer cannot be read,
  which then serves no offer; only ring, track and platform go along;
  `updates.health_unknown_machine` when a check-in names a machine key the
  directory does not know), a machine newly reporting a failed or rolled-back
  update (`reportDaexUpdateFailure`, `apps/account-directory/src/daexUpdatesHost.ts`:
  fingerprint `["updates", "health_failure", ring, platform, update_kind,
  failure_reason]`, tags `ring`, `platform`, `track`, `update_kind`,
  `layer_applied`, `outcome`, `failure_reason`, `shell_version`,
  `in_audience`, once per fingerprint an hour per isolate; never an account
  or machine), and
  feature-specific warnings
  with a stable `fingerprint` (for example
  `ade_cli.terminal_windows_launcher_fallback`, fingerprinted
  `["ade_cli", "terminal_windows_launcher_fallback", reason_code]` with tags
  `area: ade_cli`, `platform: win32`, `reason_code`, when the Windows Terminal
  install falls back to `.cmd` wrappers because `ade-cli-launcher.exe` is
  missing or failed to copy). New-device and welcome email refusal reports
  can include Resend's error name and message with addresses replaced by
  `<address>` (`readResendRefusal`, `apps/account-directory/src/cloud/email.ts`).
  Quota exhaustion triggers one `cloud.email_quota_spent` warning per UTC
  day across all senders (`cloud/resendBudget.ts`). On paid Resend plans,
  crossing 80% or 95% of `RESEND_MONTHLY_QUOTA` triggers one
  `cloud.email_monthly_quota_near` warning per UTC month (and a failed owner
  alert logs `cloud.email_monthly_alert_failed`). Resend webhook async delivery
  failures (`resend.email_delivery_failed`), spam complaints
  (`resend.email_complained`), and unreadable webhook signing secrets
  (`resend_webhook.secret_unreadable`) report to Sentry with email addresses
  scrubbed (`src/resendWebhook.ts`).
  `directory.grant_revoke_misconfigured`, at most once a day, means
  `CLERK_SECRET_KEY` or `CLERK_OAUTH_APPLICATION_ID` is unset, or the
  app is unknown to Clerk or not the one whose client id is
  `CLERK_OAUTH_CLIENT_ID` (`failure_code` says which).

**Isolated failure reports.** For selected handled failures on desktop, brain
and web, search by `daex_isolated` and fingerprint `[area, stage, failure_kind]`.
The fixed `AdeProblem` title is `DAEX operation failed` or
`DAEX child process exited unexpectedly`. These producers send `error` except
for `serve` startup failures (`fatal`).

After budget admission, `beforeSend` rebuilds matching events from event id,
timestamp, release, dist, environment, platform, level, fingerprint, fixed
exception and allowlisted tags. It clears attachments, skips the PostHog
`$exception` mirror and omits `user`, `machine_id`, `client`, paths, stacks,
breadcrumbs, extras, contexts and log tails. The marker survives renderer IPC
so main repeats the check. Separate logs and ordinary captures keep their own
rules.

Except for the Cloud power guards, each producer also caps each fingerprint
at one event per hour. These limits apply before the shared process budget.

| Marker | What to look for | Producer limit |
|---|---|---|
| `brain_failure` | Full `serve` startup (up to 2 seconds to flush), sync initialization, paired RPC, commands, file requests and host/peer apply. Optional `detail_code`. | 12/hour |
| `brain_failure` | Chat persistence, dispatch and launch, account publishing, settings/vault/password sync, Cloud save/restore, lane share moves, provider registry, proxy and wipe. | 8/hour, 20/day and 3/day per fingerprint |
| `brain_failure` | `cloud_memory_guard` after 2 confirmed chat process kills in 10 minutes or `cloud_idle_sleep` after 3 qualifying failures in 30 minutes. | 1 per guard per 24 hours |
| `child_failure` | The parent reports stage `child_exit` in area `brain` for capture, transcription, simulator, PTY and idle Droid or Pi workers. Embedded hosts skip this path. | 9/hour |
| `desktop_failure` | `crsqlite` and `crr` degradation on supported packaged hosts, autosave and sync, project moves and publishing, account settings/vault, scenes and Cloud operations. Depending on stage, inspect `reason`, `outcome`, `trigger`, `retry`, `route` or `operation`. Account settings/vault also report the pool mode observed at failure time as `runtime_mode` (`primary`, `isolated`, `app_fallback`) and `cause` (`domain_unavailable`, `project_registration`, `connection`, `brain_reply`, `other`). | 12/hour |
| `desktop_failure` | Managed Copilot model discovery defects recurring across the 15-minute backoff. A protocol mismatch qualifies immediately. | 4/hour and 1/day per fingerprint |
| `update_failure`, `desktop_failure` | Update download, verification, install, handoff, recovery and ownership (`last_step`, `retry`), login and background service failures (`install_step` for service installation). | 8/hour shared |
| `renderer_failure` | Web diff/file saves, settings writes, project creation/publishing, checkout and machine removal, transcript and scene caches and saved chat sync. | 16/hour |

For machine calls to `account_vault.get`, `cause` can distinguish the
projectless vault restriction (`vault_scope_refused`), a policy denial
(`policy_denied`) and a redacted internal error (`runtime_fault`). Other
unclassified replies remain `brain_reply`. The isolated report omits the
request arguments, error text, reference and wire details.

For `auto_save` failures at `failure_kind: stage`, `stage_op` names the
staging sub-operation (`remove`, `add`, `exclude` or `restore`) and
`stage_cause` classifies the failed Git command (`timeout`, `worktree_missing`,
`index_lock`, `disk_full`, `permission`, `missing_path`, `filter_failed`,
`line_ending`, `invalid_path`, `unindexable_file` or `other`). Raw Git stderr,
file paths and command arguments stay local.

For fatal Brain `serve` module failures, `startup_step` names the active block
(preflight, runtime imports, services, RPC, binding, sync or finalization).
`module_target` classifies the requested module as `ws`, `zod`, `node-pty`,
`koffi`, `chokidar`, `other_package`, `relative_file`, `absolute_file`,
`native` or `unknown`. A dependency may request another module. These tags
cannot establish which concurrent import failed or whether an installation
is damaged. Raw specifiers, importer paths and require stacks stay local.

The brain service helper skips Electron unless running as Node. Sync stalls
require 3 completed attempts with the same fault over at least 5 minutes.

The shared process budget (`shared/sentry/guardrails.ts`) allows 5/hour
and 15/day per fingerprint, 60/hour and 150/day total. Fatal events have
a separate 10/hour and 30/day per fingerprint, 30/hour and 100/day total.
Renderer events also pass main's budget. In-memory limits reset with the
process or Worker isolate, so Sentry counts cannot measure total failures.

**Worker warnings.** `apps/worker-common/src/sentryScrub.ts` admits up to 5
events per failure and 60 total per hour per isolate. The following helpers
also limit warnings to one per key per hour per isolate.

- Account directory's `operationalFailures.ts` covers device authorization,
  GitHub grants, launch tickets, self-deletion,
  sign-in mirroring, music signing, registry refresh, storage access, chat
  wakes, email and scheduled tasks. Transient cron failures need 3 affected
  minutes in a five-minute window for the same kind, excluding deploy resets.
- Tunnel reports MCP membership failures and warns on `guest_unconfigured`
  after 3 occurrences in 10 minutes. Webhook reports purge, wake and delivery
  failures. Calls marked sustained need 3 failures in 10 minutes (90 for
  `held` or `next_tick`).

These helpers rebuild warnings with deployment metadata, a fixed message
and fingerprint and closed tags such as `operation`, `stage`, `outcome` and
`retry`. They clear attachments, drop request and scope data and alternate
SDK input on repeats to avoid deduplication while keeping the title stable.

`sendCloudEmail` uses the caller's `email.failure` event when supplied.
Otherwise `cloud.email_delivery_failed` warns by target and code after 3
failures in 3 hours for caller-managed retries or immediately for other
delivery failures. Quota exhaustion has its own warning. A keyed 409 for
`idle_warning` or `idle_follow_up` logs `keyed_conflict` and returns `failed`
without either delivery issue, leaving cleanup pending for retry.

Push relay limits warnings by code, daily (UTC) for `daily_budget_exceeded`
and hourly otherwise. Storage, verifier and APNs outages require 5 distinct
30-second buckets in 10 minutes per code and operation.

Push relay and account directory use `worker-common/src/isolatedWarning.ts`
to rebuild each warning without request data, breadcrumbs, ambient scope
fields or attachments. Ordinary captures keep their own scope and attachments.
Account directory's `reportProviderFailure` adds explicit provider details
such as HTTP status and failure counts. It covers unreadable Agent37 2xx
responses, missing Stripe webhook configuration, signature mismatches across
5 distinct fresh delivery seconds and Revyl install, upload and proxy failures
(5 upstream 5xx responses per step in 10 minutes or a terminal failure).

A saved chat part R2 write failure takes a separate path. `cloud/chats.ts`
rethrows the original exception for unhandled SDK capture. Tags include
`component: r2`, `operation: chat_part_put`, `stage` (create, append or
replace) and `failure_code` (`service_unavailable` or `unknown`). The trace
hook masks the matching request URL and removes root URL attributes and
child R2 keys and prefixes for that request. The failure processor clears
request, breadcrumbs and attachments on the matching exception and root
transaction.

**iOS diagnostics.** `CrashReporting.reportSyncFailure` records the first
occurrence of each of 23 replica, outbox, intent, sync and chat log categories
per process. It buffers until Sentry starts, then captures off the main and
database queues with static fields and `withText: false`. Replica open/reset
reports require protected data to be available. The normal iOS scrubber and
hourly cap (5 per fingerprint, 60 total) still apply.

For `area: attention.relay`, the `ade` context distinguishes transport from
response parsing with `status: no_http_response`, operation, method, code,
retry and conditional request state. With `withText: false`, the capture omits
the failing URL and original text from the error. Hang context (`ade_hang`)
uses history at the hang timestamp for `last_stage`, `stage_age_seconds`,
`seconds_since_foreground` and `background_gap`, plus `report_delay_seconds`.
A backward clock step or drift over 500 ms resets stage and publish history.
Affected reports show `publishes_status: clock_changed`.

**What goes to Sentry Logs.**

- An error its throw site marked as an answer:
  `new AdeExpectedError(message, kind)` or `markExpected(error, kind)` from
  `shared/expectedError.ts` (`kind` such as `user`). Text patterns in
  `shared/sentry/expectedFailure.ts` cover the same failures from older brains.
- Every error toast (`toast.<start of title>`) and every failure notice shown
  (`notice.shown`, `ui/notice/NoticeReport.tsx`).
- Connection failures to another machine (`remote.connect_failed`,
  `remoteRuntime/remoteDialTelemetry.ts`), a provider going `auth-failed`,
  a slow project open (`project.open_slow`), and
  local hot-spare pool fallbacks/rejections (`lane.hot_spare.claim_fallback`,
  `cow_clone_rejected_strict`, `cow_clone_failed_fallback`, `recycle_rejected`,
  `warm_skipped_ineligible` via `forwardSignalToSentry`, carrying closed
  `reason` and `platform` only).
- When a lane deletion stops because the checkout cannot be verified,
  `lane.delete.checkout_mismatch` records the check stage and a fixed reason
  code. It omits branch names, paths and lane IDs. The existing repeated
  refusal warning still applies.
- At episode start `resourcePressureMonitor.ts` logs `machine.resource_pressure`
  with `pressureSeverity` and `pressureSignal` (including Linux `psi`). After
  saving a closed episode with critical readings, it sends the info signal
  `machine.resource_pressure_ended` with `criticalRunBucket` (longest observed
  run) and `observationIncomplete`. A quiet interval alone cannot establish
  recovery.
- Three consecutive critical memory readings 4–6 minutes apart also trigger
  an isolated warning, `Repeated critical memory pressure`. The brain persists
  the limit of one per episode and per 24 hours across restarts. This exact
  handled warning needs no marker. Its fingerprint is
  `[machine, resource_pressure, platform]` and its only tags are
  `pressure.signal` and `pressure.ram_gb`. Other events sharing the prefix
  follow the ordinary path.
- OpenCode form reply warnings use `operation`, `reason` and optional
  `fieldKind` and `inputState`. The delivery warning marks the form retryable.
  Both omit ids, answers and provider text.
- Cloud lane backup warnings classify refusals by reason and, when known,
  `remoteHeads` and `rootPatch`. Worktree reconciliation adds `stage`,
  `failureKind` and `streak` (capped at `3+`).
- `work.machine_read_failed` and `web.sync_own_project_reassert_failed`
  describe operation, stage, reason, outcome and retry.
- A DAEX Cloud computer that one busy reason kept awake for 3 hours
  (`cloud.long_hold`, `cloudKeepAwake.ts` in `ade-cli`): one line at 3 hours
  and one with `ended: true` when the reason stops, with `reason`, `since`,
  `minutes` and `otherReasons`. For `in_use` it adds `uses`: the three calls
  that came most and how often (`chat.sendMessage 40`; `hold.<reason>` is DAEX's
  own work there, such as a clone). Only DAEX's own names:
  never a command, a path, an id or a call's arguments, and a reason it does
  not know is written as `other`. A sleep
  or a restart of the brain starts the count again; a restart writes no end
  line.
- Expected outcomes of an IPC call or brain action (`EXPECTED_OUTCOME_PATTERNS`,
  `EXPECTED_OUTCOME_CODES`), a failed agent `daex` call that is not a defect
  (`runtime_action.agent.<action>`), an IPC timeout that spanned a sleep, and
  repeated timeouts of one stall after the first.

**Server log lines.** The account server (DAEX Cloud, billing, sign-in) sends
each structured console line to Sentry Logs as its event name, for example
`cloud.phone_release_failed.signing`. `safeWorkerLog`
(`apps/worker-common/src/sentryLogs.ts`) keeps only counts, yes/no values and
the closed-code fields it lists: never an account, computer or repository, an
email, or error text. The full line stays in Cloudflare. One line per request
(`request_completed`) goes to PostHog Logs instead. PostHog says which route
failed and how often; Sentry says what the server was doing, next to the error,
since both carry the same trace id.

**When Sentry is full.** The Team plan takes 50,000 errors a month and then drops
the rest, with no charge. Sentry emails the organization's owners at 80% and at
100% (Settings › Subscription › Manage Spend Notifications). The account server
also emails the owner, once a week while it lasts, when Sentry refuses one of its
own errors for that reason (`cloud/sentryFull.ts`).

**Release-health lines.** A few info lines (for example `app.started`) go to
Sentry Logs so a release shows that it ran and updated cleanly.

**Readable stack traces.** Release builds set `ADE_BUILD_SOURCEMAPS=1`, inject
debug ids, upload the maps (Sentry, then PostHog) and delete them before
packaging, so no map reaches a user.

**User Feedback and the report dialog.** Every error surface's "Report this
error to DAEX…" control opens one dialog
(`renderer/components/app/ReportIssueDialog.tsx`) that sends nothing until the
person confirms. A sent report makes one Sentry User Feedback entry
(`main/sentry/userFeedback.ts`; the hosted web client sends to `ade-web` from
the browser, `renderer/webclient/adapter/diagnostics.ts`).

**Instrumenting new code.** For a terminal or swallowed failure that needs
isolation, extend `ISOLATED_FAILURES` and the typed producer together. Pass
only closed values and avoid duplicating an existing capture. For ordinary
errors use `captureError(error, context)` and `captureProblem(message, context)`
from `apps/desktop/src/shared/sentry/capture.ts` (Swift: `CrashReporting.capture`).
They are no-ops where Sentry does not run, so never guard them. Give a
condition that should group together a stable `fingerprint`. Mark an expected
failure at its throw site instead of filtering its text later.

**Triage.** `sentry issue list ade-app/<project> --query "is:unresolved" --period 24h`,
`sentry issue view <ID>`, `sentry issue events <ID>`,
`sentry log list ade-app/<project> -q "severity:error"`. When present, log tails
are under the event's Attachments tab. `daex triage` follows
[triage/PLAYBOOK.md](./triage/PLAYBOOK.md).

**Account-side settings.** PostHog project 510983 has `anonymize_ips: true`.
Builds blocked by the minimum version gate drop their own error events.
`scripts/release-tools/client-minimum.mjs` also tries to update inbound Sentry
release filters for `ade-desktop`, `ade-brain` and `ade-ios` where the plan
supports them.

## Product analytics (PostHog)

### Desktop, brain and hosted web

The service is
`apps/desktop/src/main/services/analytics/productAnalyticsService.ts`, shared
by desktop main and the brain with one machine-scoped state file
(`<home>/secrets/product-analytics.json`, plus a `.disabled` marker for a
fail-closed opt-out). It is not project state and never replicates. The hosted
web client sends allowlisted events through the brain's action registry. Its
one transport of its own covers the way in, before any computer connects
(`renderer/webclient/preConnectAnalytics.ts`): the open, the sign-in card, the
sign-in, no computer yet, the first computer picked, a DAEX Cloud chat started.
It goes through `app.ade-app.dev/_t/batch/` (the Pages worker forwards that one
path to PostHog), production only, under the same opt-out plus Do Not Track,
20 events per browser a day (20 more for the key steps), anonymous with no
person profile until sign-in. `web_sign_in` records the way pressed and, on a
failure, a closed reason with the error's own name, never its message.

The contract is `apps/desktop/src/shared/types/productAnalytics.ts`. Every
event carries one `surface`: `desktop`, `mobile`, `cli`, `web` or `api` (older
builds said `tui` for the CLI; `normalizeAdeUsageClientSurface` reads it as
`cli`). The closed event set:

`ade_app_installed`, `ade_app_opened`, `ade_activated`, `ade_screen_viewed`,
`ade_project_opened`, `ade_feature_used`, `ade_work_session_started`,
`ade_work_session_completed`, `ade_error`, `ade_daily_usage_summary`,
`ade_analytics_budget`, `ade_update_install_aborted`,
`ade_update_quit_escalated`, `ade_update_install_did_not_land`,
`ade_update_auto_applied`, `ade_update_auto_apply_cancelled`,
`ade_update_prompted`, `ade_tool_fetched`, `ade_brain_recovered`,
`ade_renderer_recovered`, `ade_publish_failing`, `ade_relay_suppressed`,
`ade_account_session_unreadable`, `ade_brain_action_failed`,
`ade_resource_pressure`, `ade_github_auth_resolved`, `cua_observe`, `cua_action`, `cua_replay`,
`cua_jev_route`, `copilot_session`, `copilot_brake`, `copilot_annotation`.

**Computer use** (`cuaProductAnalytics.ts`): the brain's `ade/actions/call`
reports each agent call that reads or drives a screen, by `cua_surface`. A layer
that knows more calls `recordCuaReplay`, `recordCuaJevRoute`,
`recordCuaFallback` or `recordCuaError`. One event is a half hour of calls with
the same closed dimensions: weight its means by `call_count`. Sentry gets a
warning tagged `cua.surface`, `cua.backend` and `cua.error_code` when half of a
surface's calls within ten minutes time out, fail in the driver, read an empty
tree or fall back (at least five), once per six hours. Never screen text,
labels, URLs or app names.

**Live Screen Co-Pilot** (`cua/copilot/copilotTelemetry.ts`): `copilot_session`
once per session (mode, why it ended, steps, countdowns allowed and refused),
`copilot_brake` per stop by the person's hand (cause, and the time from the
event to the latch), `copilot_annotation` once per kind of drawing a session.
Never what is on the screen, a label, a goal or an app name.

Most product work is `ade_feature_used` with an allowlisted `feature`, `action`
and coarse `outcome` (producers in `featureProductAnalytics.ts` and the other
`analytics/*ProductAnalytics.ts` files).

**Properties on every event** (beside `app_version`, `runtime_mode`, `platform`,
`arch`):

- `client`: `desktop`, `web`, `cli`, `ios` (a host-recorded phone mutation) or
  `runtime` (the brain or CLI).
- `interactive`: `false` for events no person caused (daily summary, budget,
  update and recovery events, automation work, `mode: "automatic"` feature
  uses); see `productAnalyticsEventContext` in `productAnalyticsPolicy.ts`.
  Dashboards count a person as active only on `PERSON_ACTIVITY`
  (`scripts/posthog/dashboard-spec.mjs`).
- `is_internal`: `true` for a team install (`ADE_ANALYTICS_INTERNAL=1` or an
  empty `secrets/product-analytics.json.internal` file) and for a development
  runtime allowed to send.
- `environment`: `production`, `beta`, `alpha`, `development` or `ci` (the same
  value Sentry uses).
- `ade_cloud`: `true` on a DAEX Cloud computer (`ADE_CLOUD_INSTANCE_ID`).
- `release_channel`: `stable`, `beta`, `alpha`, `development` or `unknown`
  (`resolveReleaseChannel`, `shared/packageChannel.ts`).
- `machine_id`: the install on one computer, 16 hex characters
  (`machineTelemetryId.ts`). The distinct id is the person once signed in;
  `machine_id` tells their computers apart. A state file copied to another
  computer gets a new installation id and salt.

A count of real users leaves out `is_internal = true`,
`review_context = 'app_review'` and `environment = 'ci'`.

**Milestones.** `ade_app_installed` and `ade_activated` are once per
installation and count as sent only after delivery is confirmed; an unconfirmed
one is resent with the same uuid. `ade_activated` fires on the first completed
chat turn or the first agent CLI session started or imported.
`install_source` is `direct_download`, `homebrew`, `install_script`,
`development` or `unknown`. The first `ade_app_opened` from each client carries
`first_open: true`.

**Identity.** A signed-in account sends one quota-counted `$identify` with a
one-way account hash (`ade_user_…`) plus plan, platform and app version;
sign-out rotates the anonymous id. The sign-in funnel is `ade_feature_used` with
`feature: "account_sign_in"` (`accountSignInAnalytics.ts`): one start and one
end per attempt.

**GitHub auth method.** Desktop main and the headless brain emit
`ade_github_auth_resolved` (`githubAuthTelemetry.ts`) with four closed enum
properties (`auth_method`, `write_method`, `gh_expiring`, `connect_mode`) on
first status resolution and only when one of those four values changes (with a
5-minute service-level dedupe backstop; `interactive: false`). Never tokens,
usernames, repositories, paths, or error text.

**App banners.** `AppBannerHost` records banner impressions (`banner_shown`,
`mode: "automatic"`, once per allowlisted banner family per session + 1-hour
backstop), action clicks (`banner_clicked`, `mode: "manual"`), and dismissals
(`banner_dismissed`, `mode: "manual"`) as `ade_feature_used` with
`feature: "app_banner"` (`renderer/lib/bannerAnalytics.ts`), carrying only
closed `banner_id`, `banner_action`, and `banner_tone` enums (dynamic suffixes
collapse to family slugs or `"other"`). Never copy, paths, repos, or URLs.

**What's new pages.** Each page of the "What's new" window is one
`ade_feature_used` with `feature: "whats_new"` and `action:
"whats_new_page_viewed"`, sent once a window, when the person first leaves it
after a second or more (`components/announcements/whatsNewAnalytics.ts`): the closed `page_id`,
what opened the window (`trigger`), `duration_ms`, and how it ended
(`completed` is its button, `moved_on`, `dismissed`, `abandoned`). The catalogue
takes only ids from `WHATS_NEW_CATALOGUE_PAGE_IDS`, so a new page cannot ship
uncounted. The iPhone sends the same action as `ade_mobile_feature_used` for
the pages of a window that opened by itself, and one `whats_new_opened` for a
visit from Settings: a phone may send 7 feature events a day (20 events in
all), and flipping through every page would use them up.

**Linear display changes.** A change in the Linear issue window's Display menu
is `ade_feature_used` with `feature: "issues"`, `action:
"issue_display_changed"` and the control that changed as `outcome`
(`display_grouping`, `display_ordering`, `display_nesting`, `display_fields`,
`display_completed`, `display_hidden_groups`), captured at the one writer in
`renderer/components/app/linear/linearDisplayPreferences.ts`. No value, view,
team, project or issue crosses; a per-control one-hour dedupe key bounds it.

**Home.** The machine Home page records three renderer facts as
`ade_feature_used` with `feature: "home"`
(`renderer/components/home/homeAnalytics.ts`): `tab_opened` (`tab_browser`,
`tab_music`, `tab_verify`), `widget_added` (`widget_<type>`, closed to the Home widget types)
and `prompt_sent` when a prompt leaves the Home prompt box for a chat, by where
it went (`dest_local`, `dest_remote`, `dest_cloud`, `dest_personal`). Never a
prompt, file, project, computer, model, URL, layout or widget setting. A
per-value 24-hour dedupe holds it to at most 20 events a day per installation,
under the existing `ade_feature_used` budget.

The desktop main process adds two facts about the Music tab
(`main/services/music/registerMusicIpc.ts`): `music_connected`, how connecting
Apple Music ended (`completed`, `cancelled`, `failed`), and
`music_player_chosen`, which player the person switched to (`player_apple`,
`player_spotify`). Never a song, a search, a playlist or an account. A one-hour
dedupe per value bounds both.

**New-chat page.** The Work tab's per-project new-chat page records two
renderer facts as `ade_feature_used` with `feature: "work"`
(`renderer/components/projectDashboard/projectDashboardAnalytics.ts`, at the
layout store's one writer): `project_page_layout` with `outcome`
`layout_focus`, `layout_top` or `layout_bottom`, and `project_widget_added`
with `pw_<widget type>` (closed to `PROJECT_WIDGET_TYPES`). Never a project,
machine, lane or widget setting. A per-value 24-hour dedupe holds it to at most
17 a day per installation, under the existing `ade_feature_used` budget.

**Team board.** Opening a chat's team board (an Antigravity swarm or a Claude
agent team) records `ade_feature_used` with `feature: "work"`, `action:
"team_board_opened"` and the kind of team as `outcome` (`team_antigravity`,
`team_claude`), from the renderer
(`renderer/components/chat/teamBoard/teamBoardAnalytics.ts`). Never the team,
the chat, a member or a post. A per-kind 24-hour dedupe holds it to at most 2 a
day per installation, under the existing `ade_feature_used` budget.

**T3 Code import.** Desktop main records one content-free fact when an import
from T3 Code ends (`createT3Import` in `main/services/onboarding/t3Import.ts`,
through `captureT3ImportAnalytics`): `ade_feature_used` with `feature:
"projects"`, `action: "t3_import"`, `outcome` `completed`, `cancelled` (Stop)
or `failed`, and how many chats it copied as `count_bucket` (`0`, `1`, `2_5`,
`6_plus`). Never a project, folder, chat, model or preference; batches, reviews
and polls are not counted. A one-hour dedupe per outcome and bucket holds it to
at most 12 an hour, each a person's click, under the existing
`ade_feature_used` budget. Continuing a copy is an ordinary new chat
(`ade_work_session_started`). Chats left out are one warn line per import.
Sentry issues are fingerprinted `["t3_import", "stopped", step]` (an import
that paused), `["t3_import", "unknown_format"]` (T3 Code changed how it
keeps chats, so a review offers none) and `["t3_import", "continue_cleanup"]`.
An expired review, a wrong preferences file and a filename already taken are
expected answers, never issues.

**Popped-out chats.** A person who pops a chat or a Scout out into its own
window records `ade_feature_used` with `feature: "work"`, `action:
"chat_popped_out"` and `outcome` `popout_chat` or `popout_scout`, from the
renderer (`renderer/components/popout/popoutChats.tsx`). Never the chat, the
Scout or a title. A per-outcome 24-hour dedupe holds it to at most 2 a day per
installation, under the existing `ade_feature_used` budget. The screen control
mode is in `copilot_session`, which also counts a Scout's window that opens by
itself.

**Scouts.** The brain records three content-free facts as `ade_feature_used`
with `feature: "cto"` (`ctoHomeProductAnalytics.ts`): `scout_hosted`
(`started`, `mode: "automatic"`) when its bots scope makes a scout's chat ready
on this computer, deduped to one a day; `scout_ask` (`completed`) when a
scout's home accepts an ask (`acceptBotAsk`), `mode` `automatic` from an agent
and `manual` from a terminal, one an hour per mode; and `scout_purchase` when a
scout's "Buy this?" card ends (`purchaseQuestions.ts`): the person said yes
(`approved`) or no (`declined`), or it closed with no answer (`timeout`,
automatic), one per outcome every four hours. Never the scout, its name,
project or model, the question, the asker, the button, the site, the total or
the machine. At most 67 a day per installation, under the existing `ade_feature_used` budget.

**Take over and hand back.** The brain records one content-free fact per
change to its machine-wide hold table as `ade_feature_used` with `feature:
"work"`, `action: "tool_hold"` (`toolHoldProductAnalytics.ts`, fed by
`joinMachineToolHolds`, one project runtime per machine): an agent's hand-off
(`started`, `mode: "automatic"`), a person taking a tool on their own
(`opened`) or the agent's hand-off (`approved`), and the end: handed back
(`completed`), `timeout`, or let go (`cancelled`, automatic: the tool, the chat
or the window went away, or the agent withdrew it). Never the tool, the chat,
the reason, the note or the machine. One per outcome every four hours: at most
36 a day per installation, under the existing `ade_feature_used` budget.

**Apple and Android panels.** `ade_feature_used` with `feature: "work"`,
`action: "apple_device"` or `"android_device"`, and one closed outcome
(`APPLE_DEVICE_ANALYTICS_OUTCOMES`, `ANDROID_DEVICE_ANALYTICS_OUTCOMES`): a
runtime installed or removed, a Duo fold, a lease, an extra device, and for
Expo `expo_go_preview`, `expo_dev_build_preview` and `starter_scaffolded`
(`agentTurnProductAnalytics.ts`), `expo_sent_to_phone` (the person put a
running preview on their phone: DAEX Mobile's Open on this iPhone or the
desktop's Send to my iPhone; `iosSimulatorService.ts`), and AppDrop `appdrop_shared` (a link
published or updated) and `appdrop_revoked` (a link deleted on AppDrop by
`share revoke`; `appDropShareService.ts`). Never a project, app, bundle id, path or
SDK. One event per outcome per installation per UTC day, under the existing
`ade_feature_used` budget. DAEX Mobile sends `feature: "simulator_control"`,
`outcome: "started"` when the person takes over a simulator, an emulator or the
Cloud iPhone (`LiveStageTouch.takeControl`), once per foreground, and never says
which.

**DAEX Verify.** When a review on this computer ends, the brain records
`ade_feature_used` with `feature: "automations"`, `action: "verify_run_ended"`,
`mode: "automatic"` and outcome `completed`, `cancelled` or `failed`
(`captureVerifyRunEndedAnalytics`). One per outcome per hour: at most 72 a day
per installation, under the existing `ade_feature_used` budget. Its reviewers'
turns count as `automations`, never as a person's chat. Never the repository,
the pull request, a finding, the model or the reason of a failure.

**Direct MCP settings.** After a successful desktop settings write,
`ade_feature_used` records `mcp_servers` with `account_created` for a new
connection or `run_on_changed` for an access change and outcome `completed`.
Reservations, reads and previews generate neither action. One per action
per hour gives at most 48 per day within the existing feature budget.
A successful settings write on iPhone records `ade_mobile_feature_used` with
`mcp_servers` and `completed` once per foreground, within the shared seven
feature events a day. Neither path sends service, project, computer or
account details, server configuration or credentials.

**Device picks.** `ade_feature_used` with `feature: "connections"`, `action:
"device_pick_ios"`, `"device_pick_android"`, `"device_pick_mac"`, or
`"device_pick_changed"` (`devicePickRuntime.ts`, from the brain): outcomes
`started` (card asked, `mode: "automatic"`), `completed` (person picked or
changed a place), `denied` (person said no), `dismissed` (card closed without an
answer), and `blocked` (agent aimed at another place than the pick, `mode:
"automatic"`). Never the place, computer name, machine key, price, scope, or
reason. Low per-conversation volume, under the existing `ade_feature_used`
budget.

**Agents and DAEX Cloud.** `ade_feature_used` with `feature: "connections"`,
`action: "cloud_agent_use"` (`cloudAgentActions.ts`, from the brain): the
person's saved answer to "Can agents use DAEX Cloud?", `completed` (yes),
`denied` (no) or `failed` (not saved). "Only this time" sends nothing. The
answer is the account's, so a few events in an account's life. Never the lane,
the task, the agent's reason or the price.

**Live view of an app or a browser tab.** `ade_feature_used` with `feature:
"work"`, `action: "app_control"` or `"browser_live_view"`, and one of
`viewed_video`, `viewed_pictures` (this machine had no video encoder) or
`took_control` (`captureLiveSurfaceAnalytics`, called by the brain for every
client). One event per outcome per installation per UTC day, six at most. Never
the app, the page, the lane or the viewer. `live_video.stream_closed` in the
desktop log carries each stream's fps and kbps; `surface_stream.live_input_failed`
is one warning for each outage and not for each input.

**Side chats.** `ade_feature_used` with `feature: "chat"`, `action:
"side_chat"` (`captureChatSideChatAnalytics`, from `sideChatService.ts`):
`outcome` `started` (opened), `delivered` or `failed` (a message it sent to its
main chat), and for one behind its main chat `refreshed` (started fresh) or
`continued` (kept). The coarse provider slug only, never the question, reply,
message or model. A ten-minute dedupe per chat and outcome keeps it to a few a
day per installation, under the existing `ade_feature_used` budget.

**Fallback chains.** A chat's fallback chain saved or cleared is
`ade_feature_used` with `feature: "chat"`, `action: "fallback_chain_set"` and
`outcome` `enabled` or `disabled`; a usage limit moving a chat down its chain is
`action: "fallback_chain_moved"` with `completed` or `failed` and
`mode: "automatic"`. Both are captured in the chat service's chain engine
(`chatFallbackChainEngine.ts`, through `onFallbackChainOutcome`) with the coarse
provider family only, never the models, accounts, steps or chat. A one-hour
dedupe key per action, outcome and provider allows at most one of each an
hour, under the existing `ade_feature_used` daily budget.

**DAEX Leads.** A chat promoted to a Lead, or started as one, is
`ade_feature_used` with `feature: "chat"`, `action: "lead_mode_set"` and
`outcome: "enabled"`; a demote is `disabled`. Captured in the chat service
(`agentChatService.ts`, through `onLeadModeSet`) with the coarse provider family
only, never the avatar, its prompt, the title or the crew. A one-hour dedupe key
per outcome and provider bounds it, under the existing `ade_feature_used` budget.

**Model fallback.** Claude Code answering on a chat's fallback model because
the one asked for failed (Opus 5.6 for an organization with data retention off)
is `ade_feature_used` with `feature: "chat"`, `action: "model_fallback"`,
`automatic: true` and `outcome` `completed` (the chat moved to the fallback)
or `kept` (it answered one turn and the chat kept its model). Captured in the
chat service (`handleClaudeModelFallback`, through `onModelFallback`) with the
coarse provider family only, never the models or the chat. The same one-hour
dedupe allows at most two an hour.

**Turn-health actions.** A user acting on a quiet or stalled turn's card is
`ade_feature_used` with `feature: "chat"` and `action` `turn_restarted`
(Restart), `turn_kept_waiting` (Keep waiting), `turn_nudged` or
`turn_retried` (Codex's Send nudge and Retry same server), with `outcome`
`completed` or `failed`. Captured once per click in the quiet-turn handler
(`chatQuietTurn.ts`, through `onTurnRecovered`) when the action ends, with the
coarse provider family only, never the chat, the turn or the message. The card shows at most once per silence, so
the volume stays far under the `ade_feature_used` daily budget.

**Copilot session recovery.** A person answering the card shown when Copilot
lost a chat's conversation is `ade_feature_used` with `feature: "chat"`,
`action: "copilot_session_recovery"` and `outcome` `continued` (a new
conversation with the recap), `refreshed` (a new one without it) or
`cancelled` (the Cancel option, or the card dismissed). The first two are
captured once the new conversation is open, so a start that fails is not
counted; a Stop, a chat that closes and an unattended run are not either.
Captured in the chat service (`openCopilotRuntimeForTurn`, through
`onCopilotSessionRecovery`), never the chat, the recap, its size or the
message. One event per answered card (a local-only per-attempt dedupe key),
under the existing `ade_feature_used` daily budget.

**Compaction.** A chat's compaction ending is `ade_feature_used` with
`feature: "chat"`, `action` `compaction` (or `compact_first`, the Compact
first button), `mode` `manual` or `automatic`, the coarse provider, and
`outcome` `completed`, `failed`, or `cancelled` for an end that is not a
failure (a Stop, nothing to compact yet, a provider's own cancel). Captured in
the chat service through `onCompactionOutcome`
(`captureChatCompactionAnalytics`), never the summary, the failure text or the
account. A ten-minute dedupe per chat, action, outcome and mode keeps it under
the existing `ade_feature_used` daily budget.

**Fast-path launch dimensions.** `ade_feature_used` for `chat` /
`new_lane_launch` carries three closed-enum dimensions (zero extra events):
`hot_spare` (`hit` | `miss` | `fallback` | `off`), `background_setup` (`steps` |
`start_now` | `none`), and `cloud_snapshot` (`warm` | `cold` | `none`, scoped to
the cloud boot launch ID captured by `takeCloudLaunch` so later local lanes on
the same computer emit `none`). When fast-path dimensions are supplied, the 1-hour
dedupe key includes them so a later `hit` in the same hour is not dropped behind
an earlier `miss`, while still remaining under the existing `ade_feature_used`
daily budget. `connections` / `cloud_lane_launch` and server-side
`ade_cloud_action` (`action: "create"`) carry `cloud_snapshot` (`warm` |
`cold_queued` | `cold` | `none`) to measure warm per-repo snapshot hit rates and
snapshot queue rates without paths, repo names, or IDs.

**What a DAEX Cloud day cost.** `ade_cloud_day` is sent for every account with a
power change, a disk or any cost that day, so an account whose computers slept
all day, or with only repository snapshots stored, is in it. What its DAEX Free
Models cost is not: those run with no computer. A Mac's minutes are
in `compute_cost`. Its costs by kind (`compute_cost`, `disk_cost`, `snapshot_cost`,
`phone_cost`), `cost_driver` and `largest_disk` are closed buckets, as is `disk`
on `ade_cloud_idle_cleanup` (`warned`, `deleted`). The exact numbers stay in D1
(`cloud_account_days`) and the owner's daily report.

**Cloud saves and restores.** Filter `ade_cloud_work` by `action`, `outcome`,
`platform` (Linux, Mac or unknown) and optional `reason`. Only closed values
leave the server. A save reports `current` for files and `completed` after
chats are confirmed. Count them separately. `save_before_delete` checks an
awake computer. A `delete` or `free` can be held for safety or pending provider
confirmation. Free can also stop during `free_check`, `free_push` or
`free_recheck`. Successful deferred cleanup reports `after_retry`.
Five backup refusals on one platform in ten minutes trigger
`cloud.backup_refusals_spike` in Sentry, at most once per platform per 30 minutes.
`failure_code` and `failure_step` describe the triggering refusal. The D1
window can include other reasons and operations.

`restore_listing` means a lane is listed again. At startup the updated Cloud
computer reports `restore_files` for Git work and `restore_extras` for ignored
files and extra branches separately when present. Use the reason to distinguish
them. A conflicting extra branch reports `kept_extra_branch` and stays saved.
Sentry receives `cloud.restore_failed` or `cloud.restore_incomplete` for errors
and partial restores. Missing reports are inconclusive when a computer
never starts or cannot reach the server. The Stable publication workflow
reports missing Linux promotion or Mac build confirmation to Sentry as
`cloud.stable_image_update_failed`, with the release tag and run link.

**Standalone build allowance.** When the month's allowance refuses an install
link or a TestFlight build, the server sends one Sentry warning and one PostHog
event, both named `cloud_build_allowance_hit`. They carry the plan, the build's
kind, `free`, the stage and three micro-dollar amounts. A wait for the
account's own open build sends nothing.

**Gifted plans and owner bonus credits.** Server-side plan-bearing PostHog
events (`ade_cloud_action`, `ade_cloud_day`, `ade_cloud_phone`,
`ade_cloud_idle_cleanup`, `ade_free_models_refused`, `ade_free_models_bar`,
`ade_jev_bonus`, `ade_daex_voice`) carry closed boolean `comp: true` whenever
the account is on an owner-gifted plan (omitted for normal free or Stripe-paying
accounts) so PostHog separates gifted usage from paying customers. Granting,
revoking, expiring, or replacing a gifted plan via Stripe emits
`ade_cloud_action` (`action: "plan_change"`, `origin: "owner" | "system" | "person"`)
with person property `$set: { cloud_comp: true | false }`; owner bonus credit
grants emit `ade_cloud_action` (`action: "owner_bonus"`, `origin: "owner"`).
No notes, emails, or free-form strings are ever sent.

**Texting a scout.** The account server sends `ade_scout_texts` with a closed
`step`: `set_up`, `on`, `active_day` (a day with at least one text, so weekly
use and spots in use can be read), `offline`, `warned`, `off` (with a closed
`reason`), `seats` (spots ran low or out) or `missed` (a day someone was not offered
it because every spot was taken). Never a phone number, a name or a word of a text.

**Upstream.** The account server sends `ade_upstream_task` with a closed `step`:
`started`, `pull_open`, `merged` or `closed`, one event per task and step, so a
task sends at most four. `github_connected` is one event per finished GitHub
sign-in, before or in a task, and a sign-in starts at most 10 times in 10
minutes for one account. Never the project, the issue, the pull request or a
name. The chat and its computer are counted like any other.

**App Store Connect.** The brain service that saves the account's App Store
Connect key records `ade_feature_used` with `feature: "connections"`, `action`
`app_store_connect_connected`, `app_store_connect_verified` or
`app_store_connect_disconnected`, and `outcome` `completed` or `failed`
(`captureAppStoreConnectAnalytics`). Settings, the connect card, the web client
and the phone all reach that one service, so each change counts once. Never the
key, its Key ID or Issuer ID, the team, or Apple's answer. The one-hour dedupe
per action and outcome keeps it to at most six events an hour, under the
existing `ade_feature_used` budget.

**Automatic update deferrals.** `ade_feature_used` with `feature: "updates"`,
`mode: "automatic"` (`interactive: false`), and `action` `auto_apply_deferred`
(`autoUpdateService.ts`) or `install_on_quit_deferred` (`installOnQuit.ts`)
records why a ready automatic update waited: closed `defer_*` outcomes only
(`defer_os_active`, `defer_runtime_busy`, `defer_unsaved_editors`,
`defer_voice_dictation`, `defer_recording`, `defer_music`, `defer_remote_interaction`,
`defer_scheduled_work`, `defer_power_event`, `defer_safety_check`,
`defer_agents_running`, `defer_work_unknown`). Never file paths, project names,
versions, or error strings. A four-hour dedupe key per action and outcome bounds
volume cleanly under the existing `ade_feature_used` daily budget.

**Rollout, kill-switch, crash-referee and closed-app quiet updates.** Four
closed `ade_feature_used` actions under `feature: "updates"`:
- `crash_referee` (`mode: "automatic"`, `desktop`): `crash_strike`,
  `quarantined`, `rolled_back` or `rollback_failed` (emitted from `main.ts`
  after boot / next launch from durable rollback audit, one-hour / seven-day
  dedupe).
- `update_blocked` (`mode: "automatic"`, `desktop`): `revoked` (HTTP `410` or
  policy revocation) or `halted` (HTTP `503` or policy halt), four-hour dedupe.
- `account_track_switch` (`mode: "manual"`, `desktop`): `to_stable` or
  `to_beta` when a signed-in user switches the canonical account-wide track
  (`PUT /updates/track`), 60-second dedupe.
- `brain_quiet_auto_update` (`mode: "automatic"`, `cli`): `completed`,
  `failed`, `skipped_compat`, `skipped_halted` or `skipped_revoked` from
  `brainQuietAutoUpdater.ts` on always-on closed-app machines, four-hour dedupe.
- `canary_fleet_update` (`mode: "manual"`, `renderer_route`): `completed`,
  `canary_failed`, `canary_timeout` or `cancelled` when a canary-first
  "Update all" (two or more other machines, from Settings or this computer's
  install dialog) ends, one-hour dedupe per outcome. A stopped rollout
  (`canary_failed` / `canary_timeout`) also sends one scrubbed Sentry warning
  fingerprinted `machine-updates / canary-stopped / <outcome>`, with the
  outcome and the untouched-machine count as tags; never a machine name,
  version, path or reason.
- `brain_kickstart_restart` (`mode: "automatic"`, `desktop`): `completed`
  (instant macOS `launchctl kickstart -k` bypassed `ThrottleInterval`),
  `fallback` (`kickstart -k` failed and fell back to unload/load or KeepAlive),
  or `failed`, one-hour dedupe.
- `brain_idle_exit` (`mode: "automatic"`, `cli`): `completed` when the brain
  made its clean idle exit after the app quit, or the coarse reason it stayed
  (`hold_account_unknown`: signed in and the sign-in or the account's machine
  list could not be read; `hold_other_devices`: the account has another
  computer or DAEX Cloud computer, or this machine hosts a lane share;
  `hold_devices`, `hold_automations`, `hold_work`, `hold_schedule`) from
  `brainCleanIdleExit.ts`. A signed-in account with no other machine, no paired
  device and no lane share exits like a signed-out one. One per quit at most,
  four-hour dedupe per outcome; never which device, automation or account.
- `automatic_whats_new` (`desktop`): `suppressed` (`mode: "automatic"`, full
  What's New overlay stayed quiet after an automatic install), `opened`
  (`mode: "manual"`, user clicked the quiet pill), or `dismissed`
  (`mode: "manual"`), one-hour dedupe.
- `ui_origin_migration` (`mode: "automatic"`, `desktop`): `migrated`
  (one-time `file://` → `daex-ui://app/` localStorage and IndexedDB migration
  verified and marked done), `fresh_profile` (clean install with no legacy
  storage skipped hidden migration windows), `failed`, or `timed_out`, 24-hour
  dedupe.
- `layer_boot_fallback` (`mode: "automatic"`, `desktop` | `cli`):
  `to_previous_good`, `to_builtin`, or `fallback` when the signed-layer boot
  shim falls back from an unusable or crashed JS layer, one-hour dedupe.
- `layer_quarantined` (`mode: "automatic"`, `desktop` | `cli`):
  `pre_window_boot_failure`, `boot_exception`, `native_crash`, or `quarantined`
  when a JS layer hits its pre-window strike budget and is quarantined,
  one-hour dedupe.
- `layer_staged` (`mode: "automatic"`, `desktop` | `cli`): `renderer_only`,
  `desktop_and_brain` or `brain_only` when a signed fast layer (macOS or
  Windows) is downloaded, verified and staged in place of the full update,
  one-hour dedupe.
- `layer_applied` (`mode: "automatic"` | `"manual"`, `desktop` | `cli`): the
  same kinds when a staged fast layer is activated (renderer reload, Brain
  `kickstart -k` on macOS or supervised Brain swap on Windows, or ~3 s
  relaunch), one-hour dedupe.
- `layer_fallback_to_full` (`desktop` | `cli`): `gate_rejected`,
  `download_failed`, `verify_failed`, `stage_failed` or `apply_failed` when an
  offered fast layer is refused and the full update runs instead, one-hour
  dedupe.
- `layer_reverted` (`mode: "automatic"`, `desktop` | `cli`): `revoked` or
  `halted` when Traffic Cop revokes the running fast layer and it is
  quarantined (the next start boots `previousGood` or the built-in), one-hour
  dedupe.
Desktop events also carry common properties `platform`, `shell_version`
(immutable binary version) and `layer_applied` (boolean) alongside
`app_version`. Sentry fast-layer failure captures carry `platform`, `step`
(`layer_offer_rejected`, `layer_download_failed`, `layer_patch_fallback`,
`layer_verify_failed`, `layer_stage_failed`, `layer_apply_failed`,
`layer_revoked_revert`) and `reason` (including `file_lock_busy` on Windows)
with stable fingerprints `["auto_update", step, reason]`. Expected safety
declines are never Sentry issues: an offer refused by a gate (`not_newer`,
`skipped_version`, `quarantined`, `revoked`, `seq_below_floor`, or a
shell/schema mismatch such as `schema_changed`) is logged as
`fastLayer.offer_skipped` / `fastLayer.offer_incompatible_shell`, and a
boot-time `verification_failed` for `seq_below_floor` is a breadcrumb plus a
`layer.expected_decline` Sentry log. A `layer_boot_fallback`, a signature or
hash failure, and any other verify/stage/apply failure stay issues. Every desktop
event tagged `area: auto_update` also carries `ring` (the rollout ring
Traffic Cop last named, `setSentryUpdateRingResolver`). A refused update
health check-in (`POST /updates/health` non-2xx) is a warning with
fingerprint `["auto_update", "health_report_refused", <status>]`. The iPhone
app reports a canary-first "Update all" the canary stopped as
`MachineCanaryStopError` (area `machine_updates.canary_stopped`, outcome and
untouched count only). Remote update
liveness-probe timeouts against an unresponsive desktop bridge log
`brain.desktop_bridge_unresponsive` (warn) and capture a scrubbed Sentry
warning with stable fingerprint `["desktop_bridge_unresponsive_on_remote_update"]`
(tags `area`, `method`, `platform`; zero paths or PII).
Never versions (in feature payloads), URLs, ring notes, paths or raw errors.

**Budgets.** Capture is lazy and batched, with a hard installation-wide budget
of 200 events per UTC day (`DEFAULT_DAILY_BUDGET`), tighter per-event budgets
(`EVENT_DAILY_BUDGETS`) and per-minute caps, deduplication windows and bounded
queues. Key steps (an install or open, a sign-in, a first prompt: `isKeyStep`) may
go 40 past the day's budget, so routine events cannot crowd them out.
`ade_analytics_budget` summarizes what was dropped. Opting out and back
in never resets the daily quota.

### Server-side events (account directory)

Some facts happen on a server, so the account-directory Worker records them
itself, on the account's `ade_user_…` distinct id with uuids derived from the
account (so retries dedupe).

Every event `src/cloud/analytics.ts` sends about an account carries
`is_internal`: `true` when the account's Clerk private or public metadata holds
`ade_internal: true` (the sign-up's rule, `hasInternalFlag`), else `false`. The
Worker reads it from Clerk as it sends and keeps an answer up to 10 minutes. An
event about the server itself, or one sent while Clerk gave no answer, goes
without it, so the dashboards still count it.

The events:

- `ade_signed_up` and `ade_account_deleted` from Clerk's `user.created` /
  `user.deleted` webhook (`apps/account-directory/src/signupAnalytics.ts`,
  `POST /webhooks/clerk`, needs `CLERK_WEBHOOK_SIGNING_SECRET` and
  `POSTHOG_PROJECT_TOKEN`). Carries `signup_method`, never the email or name,
  and `signup_surface`, `signup_source` and `signup_entry`: the client's
  suggestion in the sign-up's Clerk `unsafe_metadata`, kept only as values of
  closed lists in `signupAnalytics.ts` (`unknown` otherwise).
  Accounts with `ade_internal: true` in Clerk metadata are marked internal.
- `ade_welcome_email_sent` for the day-2 getting-started email
  (`src/welcomeEmail.ts`), at most one per account.
- `ade_lifecycle_email_sent` for a lifecycle email campaign
  (`src/lifecycleEmail/engine.ts`), at most one per account, campaign and
  occurrence: `campaign_id`, `category` and `variant` (`sent`, or `held_out`
  for the campaign's ~10% holdout that gets no email; the one-time
  `launch_live` and `no_github_unlocked` letters have no holdout). Never the
  address.
- `ade_free_models_refused` for a DAEX Free Models call refused with a 403,
  424 or 429 (`src/cloud/freeModels.ts`, captured in `src/cloud/analytics.ts`):
  the closed `code` (`free_models_*` or `provider_rate_limited`),
  `http_status`, `scope` (`gate`, `paused`, `slowed`, `account_minute`,
  `global_minute`, `daily`, `unverified_daily`, `fleet_daily`, `no_ads`,
  `network`, `gravity_daily`, `upstream`), `upstream` (gravity or fallback) and
  `plan`. Splits the desktop's `ade_error` `rate_limit` by cause; at most 6 per
  account, code and scope a UTC day. Never the prompt, chat, address or IP.
- `ade_free_models_bar` when an account's daily bar of DAEX Free Models passes
  50%, 80% and 100% used (`src/cloud/freeModelsBar.ts`), once each a UTC day:
  `percent_used`, `plan` and `top_model` (the alias that used the most). Never
  money. Sentry gets `cloud.free_models.settle_failed`, `.cost_missing` (a paid
  answer with no cost), `.record_unread` (OpenRouter can't say what stopped
  answers cost; one event per outage) and `.fallback_refused` (OpenRouter refused DAEX's key).
- DAEX Cloud product facts (creates, grows, refusals, plan changes) from
  `src/cloud/analytics.ts`, because the server decides them for every client.
- `ade_github_app_connect` for each step of the account's GitHub App connect
  (`src/githubApp/routes.ts`, captured in `src/cloud/analytics.ts`):
  `started`, `returned` and `connected`, with `client`, `connect_mode`
  (`install_and_auth` | `oauth_reauth`), `status` (`ok` | `denied` | `error` |
  `expired` | `requested`) and `setup_action` (`install` | `update` |
  `request`). One per account, step and sign-in (the sign-in id only seeds the
  uuid). Never a GitHub login, an installation id, a repository or a token. A
  failed callback is also a Sentry warning tagged with its kind, client,
  connect mode and setup action. The apps add the person's side of the same
  funnel on `ade_feature_used` (`free_plan_github_connect`: `entry_surface`,
  `return_status`, `repos_visible_count_bucket`; closed lists in
  `apps/desktop/src/shared/githubConnectFunnel.ts`).
- `ade_artifacts` for private Cloudflare Artifacts repository events
  (`apps/account-directory/src/artifacts/`, captured via `captureArtifactsEvent`
  in `src/cloud/analytics.ts`): `repo_created`, `publish_started`,
  `publish_frozen`, `publish_switched`, `publish_aborted`,
  `storage_approaching_limit`, `storage_cap_hit`, `proxy_push_limit`, and
  `proxy_upstream_error`, with closed `storage_kind`, `reason`, `http_status`,
  and coarse `percent_used` only. Never repository slugs, names, branches,
  commit SHAs, or file paths.
- `ade_update_control` for every Traffic Cop change (`src/updates/`, through
  `src/daexUpdatesHost.ts`): `action` is one of the closed values in
  `UpdateControlAction` (`src/cloud/analytics.ts`), with `track`, `ring` and
  `platform` when they apply. `layer_offer_set` and `layer_offer_cleared` count
  ring-only signed JS layer offers (`POST /updates/admin/set-layer-offer`,
  `clear-layer-offer`, `sync-auto-ring`, or `pin-release` with `layerOffer`),
  one per changed ring pin; `sync-auto-ring` also sends `release_pinned` when
  it moved a pin. `layer_rollout_percent_set` (with `track`, `ring: default`,
  `reason: percent_<0..100>`) when the owner changes a track's
  `layerRolloutPercent` (`POST /updates/admin/policy`). `auto_brake_triggered` (with `track`, `platform`, `reason:
  auto_brake`) when the Traffic Cop auto-brake revokes a version on one
  platform, and `auto_promoted` (with `track`, `ring` = the target ring) when
  staged auto-promotion moves a ring (`src/updates/rolloutGuard.ts`). One event
  per action, key and minute; never versions in free text, URLs, emails or
  notes. The auto-brake is also a Sentry warning
  (`updates.auto_brake_triggered`: track, platform, version, failing and total
  machine and account counts) and auto-promotion a log line (`updates.auto_promoted`).

`scripts/analytics/reconcile-signups.mjs` compares Clerk accounts with
`ade_signed_up` and backfills missing ones (`analytics-reconcile.yml`, weekly).
`scripts/analytics/data-health.mjs` checks that events still arrive
(`analytics-health.yml`, every six hours).

### Native iOS

`apps/ios/ADE/Services/ProductAnalytics.swift`, with its own installation
identity and the `ade_mobile_*` namespace so phone use never inflates desktop
counts. It sends the same account hash in `$identify` after sign-in. Every event
carries `client: "ios"`, `app_version`, `build_number`, `distribution`,
`release_channel` and `environment`. `distribution` comes from the receipt's
name; the file itself is missing on testers' phones. `review_context` marks
Apple's review farm: a model Apple does not sell (`iPhone99,…`), or DAEX Beta
without TestFlight's receipt name on a phone where nobody signed in or connected
a computer. Ceiling: 20 events per UTC day
(`dailyEventLimit`), with tighter per-event limits. Key steps (opens, sign-ins,
pairing, errors) have only their own limits. Host-recorded phone
mutations appear in the `ade_*` namespace with `surface: mobile` under the
machine's 200-event budget. `PrivacyInfo.xcprivacy` files declare the shipped
privacy surface.

### Public marketing site

`apps/web/src/lib/marketingAnalytics.ts` and `marketingAnalyticsBrowser.ts`,
mounted by `MarketingAnalyticsBridge.tsx`. Default-on with a browser-local
opt-out on `/privacy`. One saved on ade-app.dev moves to daex.dev only when a
page still loads there (a signed-in `/`); ade-app.dev pages otherwise 301 to
daex.dev, which cannot read it. Separate `ade_marketing_*` namespace, 111 events per
browser per UTC day (the sum of the per-event caps in
`MARKETING_ANALYTICS_LIMITS`, so page reading never crowds out a click).
`marketingEngagement.ts` adds the home page sections a visitor stops at, active
seconds, scroll depth and live-demo use; unnamed links report only a closed
destination word, never an address or text. The link pages (`/open`, `/pair`,
`/invite`) send none of these. The browser sends events directly to PostHog through the
first-party `/_t/` path. The website Worker streams requests to the US ingestion
and asset hosts, drops cookies and authorization, and never creates analytics
events. Invocation logging is off to keep device codes and share URLs out of logs.
Only the production build receives the public `VITE_POSTHOG_*` values.

### LLM analytics

Each settled agent turn sends one `$ai_generation`
(`captureAgentTurnSettledAnalytics`, `agentTurnProductAnalytics.ts`, from
desktop main and the brain): `$ai_provider` (the closed provider list),
`$ai_model` (the model id only when it is in `MODEL_REGISTRY` or
`ADE_FREE_MODELS`, else `other`),
token counts, `$ai_total_cost_usd`, `$ai_latency`, `$ai_is_error`, `feature`
and `outcome`; a failed turn adds a closed `error_kind` (`turnFailureKind`).
`$ai_trace_id` is the salted session hash. There is no field for a prompt,
output or tool.

### PostHog error tracking

With analytics enabled, desktop main (including renderer errors) and the
brain mirror eligible errors to PostHog as `$exception` after Sentry's filter,
budget and scrub (`setSentryEventMirror` in `shared/sentry/eventFilter.ts`,
`main/services/analytics/exceptionProductAnalytics.ts`). Isolated reports
skip the mirror. iOS builds its own report from the scrubbed event in
`CrashReporting.swift`. Release builds upload source maps with
`scripts/posthog/upload-sourcemaps.mjs`.

### Session replay

With analytics on, both the desktop window and the hosted web client (`app.daex.dev`)
record a session replay (`renderer/lib/sessionReplay.ts`, posthog-js pinned, nothing
loaded from a CDN). The SDK, its extensions and the rrweb recorder load as one
lazy module (`renderer/lib/sessionReplaySdk.ts`); importing the side-effect-only
recorder chunk on its own made the web build export an undefined binding, which
threw before the SDK started (no web recordings, no `$session_id`). In Electron it loads only when `analytics.getReplayConfig`
(`registerSessionReplayIpc.ts`) returns a config; on the hosted web client it loads
lazily after first paint when `getWebClientReplayConfig` (`webclient/preConnectAnalytics.ts`)
returns a config (honoring opt-out, Do Not Track, bot/human gating, internal markers,
and `?ade_no_replay=1`) and routes through the web client's same-origin `/_t/*` proxy.

- Every text node is masked except DAEX's own interface text in regions marked
  `data-ph-unmask` (sidebar tabs, settings titles, `Banner`, toasts, dialog
  headers, error notices); paths, emails, secrets and the names of the person's
  projects, lanes and branches are starred out even there, and a text over
  4,000 characters is masked whole. Every input is masked.
- Never recorded: images, video, canvases, frames, webviews, `.xterm`
  terminals, Monaco, and anything marked `data-ph-block`. Autocapture,
  pageviews, console and network capture are off. The page address is reduced
  to `ade://desktop/<tab>` (or `ade://web/<tab>`).
- Signed-out replays stay personless (`$process_person_profile: false`); signed-in
  replays (`ade_user_<hash>`) omit `$process_person_profile: false` so recordings
  attach to the identified person profile.
- While a recording is active, Desktop (via `analytics.setReplaySessionId` IPC into
  `productAnalyticsService.ts`), hosted web (`preConnectAnalytics.ts` and connected
  `adapter/analytics.ts`), and `daex.dev` (`marketingReplay.ts` into
  `marketingAnalyticsBrowser.ts`) attach the active PostHog `$session_id` to custom
  events so recordings link to events; `$session_id` is omitted whenever replay is
  off or opted out, and cleared immediately on opt-out or sign-out.
- iOS (`apps/ios/ADE/Services/SessionReplay.swift`, main app only) records
  screenshot-based replay with every text, input and image masked. It records
  only while the app is active: recording stops inside `willResignActive` and
  resumes on `didBecomeActive`, because SwiftUI traps when a late frame is drawn
  in the background. One `/flags` answer serves 30 minutes of activations.
- iOS records only some launches. Both recorders draw the masked window on the
  main thread while the person scrolls and types, so `LaunchRecorder`
  (`SessionReplay.swift`) makes one draw per launch, before either SDK installs
  its recorder: 10% may record with PostHog (`postHogReplayFraction`; the flags
  above still decide who), 5% keep Sentry's on-error replay
  (`sentryOnErrorFraction`), and the rest run neither. No launch runs both. In a
  launch PostHog was not picked for, its SDK is never set up: no run-loop
  observer, no `/flags` request, and snapshots an earlier launch left unsent
  wait for the next picked one. Do not add a third recorder or raise a fraction
  without measuring scroll hitches on a phone.
- To stop replay on iOS only, create the flag `session-replay-ios-disabled` as
  true. An iPhone reads it at its next activation once its last answer is
  30 minutes old, or at the next launch. An absent or false flag changes nothing.
- The marketing site (`marketingReplay.ts`) keeps public page text and records
  heatmaps while its analytics preference is on.
- DAEX's own people are never recorded: the flag `session-replay-real-users` is
  false for persons with `is_internal = true`.

New UI that shows the person's content must not sit inside a `data-ph-unmask`
region. See [design/notices.md](./design/notices.md) for the notice primitives
that are unmasked.

### Worker logs (PostHog Logs)

The four Workers send sampled OTLP log records to PostHog Logs
(`apps/worker-common/src/posthogLogs.ts`, `/i/v1/logs`, under `ctx.waitUntil` with a
two-second timeout; a failure is swallowed). A record holds the Worker name and
environment, the event name and closed fields only.

### DAEX Voice observability (Sentry & PostHog)

Live voice calls (`gemini-live-1` via `daexVoiceMainService.ts`,
`geminiVoiceSession.ts`, `geminiVoiceTransport.ts`, and
`apps/account-directory/src/daexVoice.ts` / `daexVoiceLedger.ts`) follow the same privacy and noise
rules as the rest of DAEX:

- **Scrubbing:** Both `shared/secretTokenShapes.ts` / `shared/sentry/scrub.ts`
  and the Workers' `apps/worker-common/src/sentryScrub.ts` strip Google API keys (`AIza…`) and
  ephemeral Live Interactions tokens (`auth_tokens/<hex>` in both free text and
  `DELETE .../auth_tokens/<hex>` URLs). `CONTENT_KEY` and
  `ipcChannelRedaction.ts` redact `systemInstruction`, `transcriptLines`,
  `userSpokeText`, `offerSdp`, `answerSdp`, `pendingInputs`, `videoFrame`,
  `audioBase64`, and tool arguments/results before any trace or Sentry event.
- **Sentry signal vs. noise:** Expected user/network outcomes (invalid or
  rejected BYO Gemini key, signed-out sample preview, offline timeout) throw
  `AdeExpectedError("user" | "network")` so they stay in Sentry Logs, never
  issues. Real faults use explicit fingerprints:
  `["daex_voice", route, reason]` on the Worker (including `upstream_rejected`,
  `upstream_key_refused`, `upstream_failed`, `budget_unavailable`, fleet caps,
  and `["daex_voice", "revoke_persist_failed"]` when D1 persistence fails after
  Google confirms token deletion),
  `["daex_voice", "worker_mint_failed" | "revoke_failed" | "webrtc_sdp_failed" | "webrtc_connect_failed" | "webrtc_receive_failed" | "live_server_error" | "tool_failed", ...]`
  on Desktop, `web.voice_cleanup_failed` (via `forwardSignalToSentry`) on hosted
  Web when `/voice/revoke` or `/voice/usage` exhausts retries, and
  `CrashReporting.capture` (`area: "voice_call"`, `op: "revoke_token" | "report_usage"`)
  on iOS.
- **PostHog:** Desktop emits `ade_feature_used` (`feature: "chat"`) for
  `voice_conversation_started` (at mint time, with exact `mode`:
  `daex_voice` | `daex_voice_byo` | `codex_voice`, plus failed `reason`) and
  `voice_conversation_ended` (at hangup or a failed connect, with `mode`, closed `reason`,
  optional fallback `cause`, `duration_ms`, lookup/handoff counts, and token
  totals). The Worker emits `ade_daex_voice` for `/voice/session` and
  `/voice/usage`, and for a failed `/voice/webrtc` connect, with hourly
  per-account refusal deduplication and deterministic session UUIDs. Three
  managed insights in `dashboard-spec.mjs` track adoption by engine, end
  reasons, and server mint/refusal outcomes.
- **Worker answers that hide a failure:** `/voice/webrtc` answers 200 with
  Google's status inside, while `/voice/revoke` returns `503`/`502`/`429` on
  transient D1 or upstream DELETE failures so desktop, web, and iOS clients
  retry (and `400` on a token-hash mismatch); non-retryable upstream refusals
  still pass a reason so they reach Sentry and the `daex_voice_request` log
  line. A usage line also carries `elapsedSeconds` (mint to report): far more
  than `durationSeconds` hints at an under-reported call. A call that never
  reports — or never confirms token revocation — counts its $0.25 hold as spend
  5 minutes after its token expired, about 17 minutes after it started.

### Dashboards and surveys

`scripts/posthog/dashboard-spec.mjs` is the declarative source of truth for the
managed dashboards and insights; `scripts/posthog/provision.mjs` validates and
upserts them. Install counts count machines
(`count(distinct coalesce(properties.machine_id, distinct_id))`), not people.
Insights leave out internal events and internal persons.

The desktop and hosted web clients show PostHog API surveys in the same corner
card (`apps/desktop/src/shared/surveyPolicy.ts`,
`main/services/analytics/surveyService.ts`,
`renderer/webclient/adapter/surveys.ts`, and
`apps/account-directory/src/surveys/`). Signed-in desktop and web clients share
one account-level offer and delivery route (`/account/surveys/offer`,
`/account/surveys/event`, `/account/surveys/reward`) with a shared 21-day
global cooldown committed on delivery and keyed-fingerprint retry deduplication.
Open-text answers are scrubbed and capped at 2,000 characters, forwarded only
to PostHog (`survey shown`, `survey dismissed`, `survey sent`), and never
persisted in D1.

**Zero-GitHub onboarding, Publish to GitHub, and project copy.** Desktop and
hosted web emit closed `ade_feature_used` events under `home`
(`home_landing_seen`, `home_sample_prompt_used`, `home_card_pressed`, `home_checklist`,
`home_code_import`, `home_prompt_attempted`, `home_prompt_blocked`,
`home_prompt_sent`, `instant_project_created`, `cloud_chat_auto_opened`),
`projects` (`publish_started`, `publish_completed`, `publish_failed`,
`project_copy`), and `artifacts` (`auto_save_skipped_file`,
`auto_save_approaching_limit`, `auto_save_cap_hit`), all bounded by per-key
deduplication under the existing daily ceiling, with closed enums only (never
prompts, repository names, paths, or error strings).

## Diagnostic reports

A diagnostic report (the desktop report dialog and automatic sends,
`daex report-issue`, the brain's automatic sends; see
[storage-and-recovery](./features/storage-and-recovery/README.md)) states the
install (channel, packaged or not, hardware), machine health
(`apps/ade-cli/src/services/diagnostics/machineHealth.ts`: memory, swap, load,
DAEX processes, recent resource-pressure episodes), the last wedge if under
seven days old, and trimmed log tails in which a line repeated five or more
times keeps only its newest copy. `redactDiagnosticText` removes every secret
that `scrubDiagnosticText` removes from a Sentry log tail, and also home paths,
names, emails and addresses. The upload sends `machineId` beside
`installId`, so a report can be found from a Sentry event or a PostHog machine.

## Consent and kill switches

- Product analytics and automatic diagnostic reports are on by default on every
  surface. No Settings, web or iOS control turns them on or off, and there is no
  consent prompt.
- Honored everywhere, silently: `DO_NOT_TRACK=1`, and a persisted explicit
  opt-out from an earlier build (the desktop state file's `enabled: false` or
  its `.disabled` marker, the automatic-send ledger's `enabled: false`, the
  hosted web's `ade:web-product-analytics-enabled` set to `"false"`).
- The desktop disable marker stops every local client at once and cancels
  queued delivery.
- `ADE_DISABLE_PRODUCT_ANALYTICS=1` disables the desktop and brain service.
  `ADE_USAGE_RESEARCH=0` stops only the daily usage report.
- iOS honors `DO_NOT_TRACK=1`; a Debug or simulator run is off unless it is the
  test suite or `ADE_ENABLE_PRODUCT_ANALYTICS_IN_DEVELOPMENT=1`. The marketing
  site keeps its own opt-out.
- Development builds are inert unless `ADE_ENABLE_PRODUCT_ANALYTICS_IN_DEVELOPMENT=1`
  (an unpackaged desktop, `ADE_DEV_BRAIN=1`, any `release_channel: development`);
  what that flag lets through is `is_internal: true`.
- Tests and CI disable analytics automatically (`CI`, `GITHUB_ACTIONS`,
  `GITLAB_CI`, `CIRCLECI`, `TRAVIS`, `BUILDKITE`, `TF_BUILD`, `JENKINS_URL`,
  `ADE_TEMPLATE_CHECK`). The DAEX Cloud template check sets `DO_NOT_TRACK`,
  `ADE_SENTRY_DISABLED` and `ADE_TEMPLATE_CHECK`.
- Missing or invalid configuration disables capture without affecting startup.

Opting out stops future capture immediately; where a surface owns an anonymous
installation id, opting out rotates or removes it.

## Configuration and secrets

Only the public `phc_` PostHog project token may be bundled into a client.
Build validation rejects a personal `phx_` key.

- Desktop and brain builds: `ADE_POSTHOG_PROJECT_TOKEN`, `ADE_POSTHOG_HOST`
  (`apps/desktop/tsup.config.ts`, `apps/ade-cli/tsup.config.ts`). Empty values
  keep local builds inert; release jobs inject the public values.
- iOS: `ADE_POSTHOG_PROJECT_TOKEN`, `ADE_POSTHOG_HOST`, validated by
  `apps/ios/Scripts/validate-posthog-project-token.sh` and passed through a
  temporary mode-0600 xcconfig deleted after the archive.
- Hosted web client build (deploy-web.yml): `VITE_POSTHOG_PROJECT_TOKEN` from
  the `ADE_POSTHOG_PROJECT_TOKEN` secret (`vite.webclient.config.ts` rejects
  non-`phc_` tokens).
- Public site production build (`deploy-web.yml`, `website` job): `VITE_POSTHOG_PROJECT_TOKEN`, `VITE_POSTHOG_HOST`
  (`apps/web/vite.config.ts` rejects non-`phc_` tokens).
- Capture origin `https://us.i.posthog.com`; management API
  `https://us.posthog.com`.

The full-access personal key lives only in encrypted DAEX secrets; map it to
`POSTHOG_PERSONAL_API_KEY` (with `POSTHOG_PROJECT_ID`, `POSTHOG_HOST`) for the
provisioner process only. Never put it in GitHub Actions, a Worker, an app bundle,
an `.env` file, source control, logs or a command argument.

Release workflows use a second, scoped personal key (GitHub secrets
`POSTHOG_PERSONAL_API_KEY`, `POSTHOG_PROJECT_ID`, optional `POSTHOG_HOST`) for
release annotations (`scripts/posthog/annotate-release.mjs`), source maps
(`scripts/posthog/upload-sourcemaps.mjs`) and iOS dSYMs
(`scripts/release-tools/upload-ios-dsyms.sh`). Each step skips with a notice
when the key is missing.

## Source file map

Desktop and brain:

- `apps/desktop/src/shared/types/productAnalytics.ts`: the closed event,
  surface and capture contracts.
- `apps/desktop/src/main/services/analytics/productAnalyticsPolicy.ts`:
  property allowlists, value normalization, internal-only events, budgets.
- `apps/desktop/src/main/services/analytics/productAnalyticsService.ts`:
  consent, installation identity, salted hashing, dedupe and quota state, the
  Capture API transport.
- `usageProductAnalyticsExporter.ts`, `dailyUsageAnalytics.ts`,
  `agentTurnProductAnalytics.ts`, `featureProductAnalytics.ts` and the other
  `*ProductAnalytics.ts` files in the same folder: the producers.
- `apps/desktop/src/renderer/components/analytics/ProductAnalyticsLifecycle.tsx`:
  renderer lifecycle producers behind the preload boundary.
- `apps/desktop/src/shared/sentry/`: Sentry config, capture helpers, filters,
  scrub, log bridge, diagnostics and the `isolatedFailures.ts` allowlist.
- Under `apps/desktop/src/`, see `main/sentry/desktopFailure.ts`, `childExit.ts`,
  `workerFailures.ts`, `ipcCapture.ts` and `ipcCallScope.ts`, plus
  `shared/desktopOperationFailure.ts` and `renderer/lib/reportPersistenceFailure.ts`.
- `apps/ade-cli/src/sentry/brainFailures.ts`, `brainServiceProblem.ts`,
  `apps/ade-cli/src/services/power/cloudPowerFailures.ts` and
  `apps/ade-cli/src/services/sync/relayOutageReport.ts`.
- `apps/desktop/src/main/services/shared/brainServiceProblem.ts` sets the
  service limits shared with `main/services/chat/chatServiceProblem.ts`.

Clients:

- `apps/ade-cli/src/services/sync/productAnalyticsRemoteCommand.ts`: binds a
  paired client's surface and project identity at the host.
- `apps/desktop/src/renderer/webclient/adapter/analytics.ts`: the hosted web
  client's browser-local opt-out.
- `apps/ios/ADE/Services/ProductAnalytics.swift`, `CrashReporting.swift`,
  `SessionReplay.swift`.
- `apps/web/src/lib/marketingAnalytics.ts`, `marketingAnalyticsBrowser.ts`,
  `marketingEngagement.ts`, `marketingReplay.ts`, `components/MarketingAnalyticsBridge.tsx`.

Servers and operations:

- `apps/account-directory/src/signupAnalytics.ts`, `src/welcomeEmail.ts`,
  `src/cloud/analytics.ts`, `src/cloud/adoptedActionAnalytics.ts`;
  `apps/worker-common/src/posthogLogs.ts` for the Workers.
- `apps/account-directory/src/operationalFailures.ts`, `cloud/chats.ts` and
  `cloud/provider.ts`. See also `apps/worker-common/src/isolatedWarning.ts`,
  `apps/tunnel-relay/src/sentry.ts`,
  `apps/push-relay/src/sentry.ts`, `apps/webhook-relay/src/deliveryIssues.ts`
  and `scripts/ci/worker-upload.mjs`.
- `scripts/posthog/dashboard-spec.mjs`, `provision.mjs`,
  `annotate-release.mjs`, `upload-sourcemaps.mjs`.
- `scripts/analytics/reconcile-signups.mjs`, `data-health.mjs`.

## How to instrument new code

Instrument a feature when it adds a meaningful user decision, successful
mutation, coarse workflow outcome, screen, or product-level failure category
that would change a product decision. Prefer one event at the durable owner
boundary over events at every UI entry point.

1. Reuse an existing event. Most product work belongs in `ade_feature_used` with
   an allowlisted `feature`, `action` and coarse `outcome`.
2. Emit from the durable mutation ledger or owning service after the action is
   known to have happened. UI events are only for screen adoption or
   interactions with no backend mutation.
3. Add a stable deduplication key and a minimum interval that matches the fact.
4. Estimate the worst-case accepted events per installation per day. Fit inside
   the existing ceiling with a tighter per-event or per-key limit. Do not raise
   a global ceiling to fit a new event.
5. Use coarse enums. If a property needs arbitrary user or runtime text, do not
   send it.
6. Add privacy, consent, rate-limit, dedupe and configuration tests at the
   public analytics boundary.
7. Update the dashboard spec only when the event answers a concrete question.
8. Update this document and
   [analytics/tracking-plan.json](./analytics/tracking-plan.json) when
   architecture, limits, consent, configuration or taxonomy change.

Do not capture keystrokes, mouse movement, hover, focus, scrolling, render
counts, polling cycles, network attempts, sync frames, terminal chunks, token
streaming, progress ticks, or every error occurrence. Aggregate locally or
record one coarse outcome.

## Review and test gate

Every `/test` run reads this file and reviews the branch for analytics. The
change passes when every applicable item holds:

- meaningful new behavior uses the existing taxonomy, or states why analytics
  does not apply;
- no arbitrary value or forbidden content can cross the sanitizer;
- each surface's default and disable behavior stay intact;
- worst-case volume is bounded by daily, per-event and dedupe controls;
- high-frequency mechanics are aggregated locally, not sent as raw events;
- public project tokens are the only credentials shipped to clients;
- dashboard definitions and documentation match the event contract;
- focused tests prove sanitization, quota behavior and fail-closed
  configuration;
- `node scripts/posthog/provision.mjs --validate` and
  `node --test scripts/posthog/provision.test.mjs` pass when PostHog
  definitions change.

The goal is broad product visibility with a small, predictable event budget.
More call sites are not better telemetry.
