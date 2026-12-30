# Usage tracking

DAEX treats **live provider limits** and **token/cost history** as two
workloads. Live limits must stay fast for desktop, CLI, web and the phone;
history scans walk large local ledgers and run only on the history path. The
design follows [CodexBar](https://github.com/steipete/CodexBar).

## Source file map

Under `apps/desktop/src/main/services/usage/` unless noted.

- `usageTrackingService.ts`: the live quota snapshot (poll, cadence, backoff,
  carry-forward, cache) and `getAdeUsageStats`. `usageProviderStrategies.ts`:
  per-provider quota polls. `providerQuotaParsers.ts`: payload normalization.
  `extraProviderQuota.ts`, `museLiveQuota.ts`, `antigravityLiveQuota.ts`:
  Cursor, Copilot, Grok, OpenCode, Kimi, Muse and Antigravity.
- `claudeSdkUsageProbe.ts` asks Claude Code for plan limits.
  `claudeStatusLineUsage.ts` is a legacy parser used only by tests.
  `claudeCliUsageProbe.ts` handles older builds without the control request.
- `sharedUsageTracking.ts`: one tracker per DAEX home. `bootedUsageScope.ts`:
  unbound windows borrow a booted brain scope.
- `accountBalance.ts` selects Claude accounts for Smart balance.
- `providerAccountIdentity.ts`: which account the numbers belong to (local
  files only, no Keychain, no token stored). `usageAccountId.ts`: the one
  account-id rule.
- `usageLedgerWorkerClient.ts`, `usageLedgerWorker.ts`,
  `usageLedgerScanners.ts`, `ledgers/`: history scans in a child process.
  `providerUsageHomes.ts`: which config homes are scanned.
- `usagePricing.ts`, `usagePriceOverrides.ts`, `usageModelDetail.ts`,
  `usageCostBreakdown.ts`: prices and cost reads.
- `accountUsageRollup.ts`, `accountUsageRollupStore.ts`,
  `accountUsageLiveRefresh.ts`, `accountUsageSource.ts`, `peerLiveQuota.ts`:
  account scope across machines.
- `turnUsageLedger.ts`, `turnUsageReconcilers.ts`, `cursorDashboardUsage.ts`,
  `cursorBilledUsageStore.ts`, `quotaBurnRate.ts`, `tokenSplit.ts`: the
  per-turn ledger; `main/services/ai/cliUsage.ts` parses uncached token counts
  from Codex and Claude CLI runs.
- `usageResearchReport.ts`, `usageResearchUploader.ts`: the daily research
  report; contract `shared/usageResearch.ts`.
- `usageStatsStore.ts`: project-DB aggregates and `usage_events`. `localDay.ts`:
  day keys in the user's timezone.
- `shared/usageResetCredit.ts` describes banked resets.
- `main/services/router/`: the model router (shadow).
- `shared/types/usage.ts`, `shared/types/turnUsage.ts`,
  `shared/turnUsagePresentation.ts`, `shared/usageLiveQuota.ts`,
  `shared/usageLimitsReport.ts`: contracts and shared turn-usage formatters.
- Renderer: `renderer/components/usage/` (header popover, `UsageLimitsBand`,
  `UsageProviderTray`, `UsageAccountRow`, `turnUsageRows.ts`, gauges, charts,
  `usageLimitModel.ts`, `usageDesign.ts`, `providerColors.ts`),
  `settings/AdeUsageSection.tsx` (Settings › Usage, including Top sessions).
- iOS: `SettingsUsagePage.swift` (including Top sessions when supported by the
  host), `WorkUsageLimitsModule.swift`, `ADEUsageDesign.swift` (the counterpart
  of `usageDesign.ts`).

## One poller per machine

Provider quota is a machine fact. The brain polls once per machine and every
project scope attaches to the same poller (one timer, one demand lease, one
snapshot). A tab on another computer reads that computer's snapshot; a tab on
DAEX Cloud has no computer to ask, so this computer answers (`callAccountUsage`
in `preload.ts`). A window with no local project borrows a booted brain scope
(`bootedUsageScopeRoot`), and `main.ts` relays brain usage events on
`ade.usage.event`. The in-process tracker polls only when no brain scope runs.

- **Ordering**: each snapshot has `revision.producerId` and `revision.seq`.
  Consumers order by `seq` within one producer and always accept another
  producer (`usage/usageSnapshotOrdering.ts`), so wall clocks are never
  compared.
- **Cadence**: an adaptive demand lease, 60 s while usage is visible, 2 min
  normally, 5 min after 15 min idle. One provider batch at a time.
- **Switched-off providers are not polled**, on the timer or on a Refresh, and
  their windows leave the snapshot. One poll serves every project, so
  `ai.disabledProviders` counts when each open project has the provider off.
  With no project open, the desktop reads this computer's own list from the
  saved account settings (`ai/disabledProvidersHere.ts`).
- **Quota refresh never scans history.** `forceRefresh()` is quota-only;
  `refreshHistory()` owns ledger scans.
- **Stale is visible.** Each provider keeps unexpired last-good windows with
  `updatedAt`, `lastAttemptAt`, error kind and next retry. Errors are classified
  (auth, forbidden, conflict, rate limit, timeout, network, invalid response,
  unavailable); `Retry-After` and backoff apply per account.
- **Claude** uses [Claude Code control requests](#claude-credential-hygiene)
  and recent readings from the account's own turns.
- **Codex** uses [native app-server RPC](#codex-native-quota) and recent
  readings from the account's own chats. Windows are classified by their
  advertised duration, with position as a fallback. The default account's
  `spendControlReached` drives "Codex spending cap reached".
- Only provider-authoritative data may create a live limit; local token
  estimates stay history.
- `usage.refresh.phase` log entries time each phase without credentials or
  payloads.

## Live limits beyond Claude and Codex

Cursor, Copilot, Grok, OpenCode and Kimi join the header when a credential
is available. Without one, the header omits the row. Each quota HTTP call
has a 4 s limit. A failed refresh keeps unexpired windows as stale. The
Copilot meter shows one account at a time, even when several are connected.

| Provider | Credential | Request |
|---|---|---|
| Cursor | `cursorAuth/accessToken` in Cursor's `state.vscdb` (not refreshed) | `cursor.com/api/usage-summary` with the `WorkosCursorSessionToken` cookie |
| Copilot | The active GitHub OAuth account selected for this computer or DAEX Cloud, or an eligible stored fine-grained PAT. Local credentials can also supply the meter. | OAuth and PAT use `api.github.com/copilot_internal/user`. For local sign-ins the meter checks the SDK account quota, then tries GitHub credentials from the environment, Copilot `hosts.json` or `gh auth token`. |
| Grok | bearer in `~/.grok/auth.json` (`GROK_HOME`) or `GROK_OAUTH_TOKEN` | `cli-chat-proxy.grok.com/v1/billing?format=credits` |
| OpenCode | `OPENCODE_API_KEY` or an OpenCode/Zen key in `auth.json`; else the login in `opencode.db`, from OpenCode 2.0's `credential` table (where ADE's own panel signs in) or the 1.x `account` table; a pasted Zen key there reads Zen, not the Go plan | `opencode.ai/zen/go/v1/usage`, or the console status with `x-org-id`; an expired console access token is renewed through OpenCode's own device-token endpoint and the rotated pair is written back (see below) |
| Kimi | Kimi Code's own token file, found as Kimi does (`shared/kimiCodeLogin.ts`); keyring logins not read | `{base}/usages` and `{base}/me` |
| Muse | none; readings arrive over MSP from a running Muse chat (`usage/read`, `usage/changed`) | none (in-process only) |
| Antigravity | none read by DAEX; agy uses its own sign-in (`antigravityLiveQuota.ts`) | `agy -p /usage` then `agy -p /credits` (`--output-format json`), headless from the pinned copy, 20 s each with a tree kill |

**OpenCode's console login.** OpenCode 2.0 keeps the opencode.ai login in its
`credential` table (`integration_id = 'opencode'`, an oauth `access`/`refresh`
pair with the workspace in `metadata.orgID`) and can leave the 1.x `account`
table without a session token, so a sign-in made from DAEX's own Providers
panel is only visible through that row. DAEX reads both: a working `credential`
login wins, `account` answers older stores, and a pasted Zen key in
`credential` is used only when the store has no working console login, because
it reads different meters.

The Go console access token expires every three days. DAEX renews it with
OpenCode's own device-token endpoint
(`opencode.ai/console/auth/device/token`, `client_id=opencode-cli`) and writes
the rotated access and refresh tokens back to the row it read them from — the
`account` columns, or the `credential` row's JSON `value` — the same refresh
the CLI runs on its next start. The write is conditional on the row still
holding the refresh token it used, so a CLI login that refreshed first is
never overwritten. A refresh that fails shows OpenCode with "console session
expired; run `opencode` once to renew it" instead of hiding the provider.

Antigravity is read on demand only: a read starts agy twice, so it runs while
a usage surface is on screen (the poll context's `onScreen`, from the demand
lease) or on a Refresh, at most once per 5 min (1 min for a Refresh), one at a
time, and never on the timer or at launch. Other polls keep the snapshot's
reading and its age. For Google logins, DAEX uses the local token file's email
when the file exists. For a keyring login it asks `agy login --status`
without reading the keyring secret. Only a Google or Gemini Enterprise login
whose email is unknown falls back to `antigravity:local`. Gemini API key
(`gemini-api-key`) and Agent Platform (`agent-platform`) sign-ins return no
quota reading. With no reading the popover shows a line and links to
Google's page (`USAGE_READ_ELSEWHERE`), never an error. agy meters model
families separately: "Gemini Models" and "Claude and GPT models" each report
their own weekly and 5-hour buckets, so each becomes its own labelled window
("Weekly · Gemini", "5-hour · Claude & GPT") rather than one merged bar. When
only one model family reaches 0% while another family still has headroom,
summary tiles, header rings (with sibling-pool tooltip details), Home limits,
and burn-rate pacing stay anchored on the available family rather than painting
the whole provider red at `0%` / `Limit hit`; the provider tile and account
headers (Desktop, Web, and iOS) also show an amber `<Pool> at limit` status
pill; spend-cap checks match an Antigravity chat or automation's model to its
own family bucket.

Grok is read in the background only when this computer uses it: a chat, a
terminal, a one-shot task or a sign-in made in DAEX, or another agent launched
on its sign-in, in the last 30 days (`tools/agentToolDemand.ts`). A sign-in on
disk alone is not use, and no record means no request. Such a Grok's limits are
read only on a person's Refresh. Limits on screen do not count, because the
project home page, the header panel and the phone's new-chat page start that
read by themselves; nor does another computer that asks for this one's limits.
The last reading stays until its reset, for the same login only. The same gate stops the background refresh of Grok's model
list; its saved or curated rows stay, and its page in the model picker still
reads it. An off switch wins over recent use.

Gemini, Droid, Pi and Qwen have no remaining-quota source; their spend comes
from history. Droid session credits come from the Factory API only with an
optional Factory key. Kimi writes no token counts to disk, so it is not
scanned.

**Cursor billed usage**: after a Cursor turn on a saved API key, DAEX asks
`Agent.getUsage` (up to 12 s before `done`) and records one billed row in
`cursorBilledUsageStore.ts`. A stored Cursor login never calls it; plans without
the API answer `feature_unavailable`, which is not an error. The production
history scan does not read billed rows.

## Smart balance and auto-start windows

Smart balance applies to Claude accounts only.

- Candidates are signed-in accounts on this machine, each judged on its
  freshest reading from any machine
  ([Quota belongs to the login](#quota-belongs-to-the-login)). A window past
  its reset reads as empty.
- Each account's required rate (weekly room ÷ hours to reset) minus its
  committed burn (measured rate, else a model-weighted prior from chats
  mid-turn, plus decaying pending assignments and reservations for idle open
  chats) ranks it; the largest deficit wins. Ties within 0.15 points per hour go
  to the sooner reset.
- **The five-hour window is a gate**: under 10% five-hour or 5% weekly room is
  out, and the projected five-hour burn over 1.5 h must cover a first turn. When
  every account is blocked, the chat still starts on the one that lasts longest.
  `UsageSnapshot.balanceIssues` drives the amber pill. An explicit account pick
  always wins.
- **At a usage limit** a chat moves in place: the provider thread file is copied
  into the other account's home (`chat/providerThreadMove.ts`) and resumes
  there, once. If the thread cannot move, a new chat on the other account takes
  the task. With balance off, the limit pill offers the move.

Codex stays on the selected account at a usage limit. There is no automatic
account choice or alternate account offer. Auto-start is retired for all
providers. Existing Auto-start switches are ignored.

## History scans

History reads provider-owned files in place and never copies or rewrites them.

- **Bounded Codex reader**: streams `.jsonl` and `.jsonl.zst` newest first, at
  most 5,000 files per root, 256 MiB per file and 2 GiB total; lines over 16 MiB
  are discarded incrementally; detail stops at 250,000 entries; callers share
  one in-flight scan. The all-time headline reconciles with the newest
  `state_*.sqlite` (read-only, bounded), adding a zero-cost `lifetimeOnly`
  remainder so the total is exact without inventing attribution.
- **OpenCode** selects only token, cost and model fields from `opencode.db`
  (`json_extract`, paged).
- **Other ledgers** (`ledgers/`): Pi, Qwen, Grok and Copilot CLI
  (`acpProviderLedgers.ts`), Droid (session totals spread over calls;
  `thinkingTokens` are already in output), Gemini.
- **Every account home is scanned.** `adeProviderUsageHomes` lists every
  directory under `provider-homes/` (removed accounts too) plus registry homes,
  and `machineProviderUsageHomes` adds each CLI's own default home, so a brain
  started from an agent shell with an inherited `CLAUDE_CONFIG_DIR` still counts
  the machine's main history. They reach the worker as
  `ADE_USAGE_EXTRA_<PROVIDER>_HOMES`; scanners never discover homes themselves.
- **The worker runs in a separate process** (`usageLedgerWorker.cjs`, or a
  hidden entrypoint in the static runtime) so disk and SQLite work never stall
  the event loop.
- **The worker streams NDJSON**: a roster header, then one line per provider,
  so a timeout keeps finished providers. `incompleteProviders` becomes
  `publishLocalRollup`'s `skipReconcileProviders` and carries previous totals
  forward: **a partial round never deletes or lowers totals**, here or on
  peers.
- **Timeouts derive from one constant**: `LEDGER_WORKER_TIMEOUT_MS` (10 min, a
  bound on a wedged child), then the remote transport (+15 s), then the
  renderer IPC (+30 s).
- **Lifetime stats survive lane deletion**: deleting a lane writes one
  aggregate `lane_usage_tombstones` row first
  ([Lanes](../lanes/README.md#what-a-deleted-lane-leaves-behind)).
- **A chat copied from T3 Code is not use of DAEX.** It keeps its old dates, so
  every count, active day and streak leaves it out (`RAN_IN_DAEX_SQL`).

## Where a token price comes from

Cost is an estimate, but the same estimate everywhere (`usagePricing.ts`).

- **models.dev is the single price source.** A bare model id takes the vendor's
  own row (`pickModelsDevEntries`); a `provider/model` name takes that
  provider's row. Fetched with a 10 s timeout, cached in
  `~/.ade/models-dev-pricing.json`, refreshed daily, dropped after 30 days.
- `resolveTokenPrice` order: a user price override; an exact models.dev match;
  the registry price (`model-manifest.json` can set one for a launch-day model);
  the longest models.dev key the name extends; then zero.
  `tokenPriceSource(model)` reports `list` or `fallback`.
- Cache rates: a missing write rate is the input rate, or `input × 1.25` for
  vendors with a write premium; no cache rates at all fall back to `input × 0.1`
  / `input × 1.25`.
- Long-context tiers apply only to ledger entries that record one request with
  `requestContextTokens`. DeepSeek peak hours double the rate. Faster tiers
  (`fast`, `ultrafast`, from models.dev `experimental.modes`) bill at their own
  rate; a Claude model with no published fast rate uses
  `FAST_MODE_PRICE_MULTIPLIER`. Bump `USAGE_SNAPSHOT_CACHE_VERSION` when a
  pricing rule changes.
- Each provider's stats carry `pricingSource` and the payload
  `pricingUpdatedAt`; Settings › Usage turns them into one sentence under the
  cost.
- **Set price / Map to** (`usage.setModelPriceOverride`, CTO role) write
  `<adeHome>/usage-price-overrides.json`. A price wins over every list; a Map to
  buckets and prices one model id as another. A save triggers a background
  history refresh to re-price. Signed in, the list is the account's (row
  `usage.modelPrices`, scope `all`): a save writes it, and every computer's
  brain copies it to its file and re-prices. The list a computer had before
  stays in the file as `own`, and the models only it had a price for join the
  account's list when it first signs in (`ownJoined`). Signed out, the file is the list. A change made
  signed out, or before the account answers, waits in the file as `unsent` and
  joins the account's list later.
- `AdeUsageCostSplit` splits dollars by token type and tier premium on the
  host. The replicated rollup table does not store it, so a machine fed only by
  its saved rollup shows no split.
- `usage.getCostBreakdown {by: chat | lane | account}` ranks the per-turn ledger
  with list-price value, `billedUsd` and `planValueUsd`.

## Account scope: usage across every machine

`ADE_USAGE_SCOPES` is `account`, `machine`, `project`, one three-way control.

- **Aggregates only.** A machine publishes day × provider × model totals; no
  transcript, session id or path leaves it.
- **History merges; live quota pools.** Cost and tokens merge as durable rows;
  live windows travel only in memory (storing them would churn the CRR clock).
- **Every stat about the user is account-wide**: the activity module reads
  `getAdeStats` with `scope: "account"`.
- **Activity counts** (chats, shells, commits, PRs per database per day) ride
  in the retired `source_window` column of `usage_machine_rollup_meta`, so
  older peers ignore them safely. They dedupe by database id (oldest `projects`
  row id), not by machine. No machine reporting means unknown, not zero; an
  older machine makes counts a floor ("12+").
- **GitHub is excluded** (repo-scoped; three clones would triple it).
- **Streaks too**: on the account scope a day on any machine keeps a streak
  going (`calculateStreaks` in `localDay.ts` over the merged active days, and
  other machines' days before the range on show); the larger of that and this
  machine's lifetime streak wins.

**Transport**: each machine writes `usage_machine_rollups` (primary key
`(machine_key, day, provider, model)`; a CRR table allows no other UNIQUE
index; no-op upserts skipped; 400 days kept) and the CRR pump replicates it.
That durable copy is the floor. On top, `accountUsageLiveRefresh.ts` asks up to
12 reachable machines (online, paired, already connected; never dials) for
`usage.getUsageRollup` and `usage.getLiveQuota`. Both the brain (`cli.ts`) and
the desktop window (`registerIpc.ts` → `main.ts` pushing into
`usage.applyPeerLiveQuota`) run this fan-out. When a peer starts an on-demand
Antigravity read, `usage.getLiveQuota` returns immediately with
`pending: ["antigravity"]`, and the caller schedules bounded ~8 s follow-up
pulls to collect the fresh reading. A machine without the methods is "too
old to share usage". Failures are per machine and never empty the page. Both
tables are in `MOBILE_CHANGESET_EXCLUDED_TABLES`.

**Dedupe** (`accountUsageSource.ts`): two machines mounting the same home would
double tokens. A `.ade-usage-source` marker id in the transcript home travels
with the files; `isSameTranscriptSource` compares markers, else hashed roots.
Machines cloned from one image share a marker and show as `deduped`; deleting
the marker mints a new id.

**Machines list** states: `live`, `rollup`, `stale` (older than six hours),
`deduped`, `failed`.

### Quota belongs to the login

Every screen shows each login's freshest reading from any machine.
`peerLiveQuota.ts` holds peers' readings in memory (pulled at most once a minute
while limits show, held up to six hours), and `poolPeerQuota` builds two views:

- **For picking** (smart balance, spend caps): this machine's logins, each
  with its freshest reading. A working token's reading beats one from an
  expired login.
- **For display**: that plus logins signed in only elsewhere, marked
  `notSignedInHere` ("Not signed in here"), never picked.

Freshness comes from each window's `readAt`. `lastSnapshot` stays this
machine's own reading, and `usage.getLiveQuota` answers unpooled, so a peer's
number is never echoed back as this machine's.

## Claude CLI `/usage` probe

Only a missing SDK method or an unsupported `get_usage` request triggers
the compatibility fallback. The poller starts `claude` in a PTY in
`<adeHome>/cache/claude-usage-probe` and reads its `/usage` panel.
Timeouts, transport failures, sign-outs and throttling never start a second
process.

- **Never on the brain's thread.** The PTY spawns through the machine's
  supervised PTY host process (`pty/backgroundPty.ts`), the same host terminals
  use, which stops when its last PTY ends. On Windows, node-pty builds the
  ConPTY and starts the CLI synchronously; in the brain that froze the event
  loop for seconds (Sentry ADE-BRAIN-AX). `ADE_DISABLE_SUPERVISED_PTY_HOST=1`
  keeps it in-process, as for terminals.
- **Bounded.** One probe per account at a time (callers join it). The 16 s
  deadline and every key start only once the host has started the CLI; a host
  that cannot start it within 15 s counts as a timeout. After a timeout the
  account's probes are skipped for 1, 2, 4 … 30 minutes. A probe is ended
  through its host, which on Windows runs `taskkill /T` before node-pty's
  kill (that kill ends only the ConPTY leader).
- **Reading the TUI.** Claude Code places words with cursor moves (`CSI n G` on
  macOS/Linux, `CSI n C` and `CSI r;c H` from ConPTY), read as spaces and line
  breaks. The folder-trust menu defaults to "No, exit": the probe waits for it
  to take input, presses Down, then Enter 600 ms later (sooner still picks
  "No"). `/usage` is typed once the CLI is idle, and again if a menu swallowed
  it. The sign-in picker ends the probe as "sign-in required" before any key
  can open a browser sign-in.

## Claude credential hygiene

Claude Code owns authentication. DAEX usage tracking never reads Claude's
Keychain items or credentials file and never calls the OAuth usage endpoint.
The pinned Agent SDK starts the pinned Claude Code executable with an open
prompt stream that sends no messages. It requests `initializationResult()`
and `get_usage` with `skipBehaviors: true`. The probe has a ten-second
deadline, disables session persistence, tools and MCP, and closes the query
and its process tree on every exit.

The base login honors a custom `CLAUDE_CONFIG_DIR` from the user's shell.
DAEX drops account homes inherited from an agent shell. Each additional
login uses its own config home, even after promotion to default. The SDK supplies
email and plan. Non-secret account metadata in `.claude.json` remains a
fallback. A confirmed sign-out marks a previously used login broken on this
computer. An unused account stays absent. A working API key or external
backend has no plan meter. DAEX remembers this for up to 15 minutes and
rechecks on a login change or explicit Refresh. An inconclusive
check keeps the last unexpired windows. A newer turn or completed login wins
over an older check.

Concurrent callers share one probe per account. Automatic checks reuse
readings when both the five-hour and weekly limits are unexpired and
fresh within the current poll interval. A model update leaves the weekly
read time unchanged. Refresh bypasses cached readings while respecting
rate limits. A failed account backs off independently of healthy siblings.
Peers exchange dated windows through
the existing live quota read, which does not start sleeping computers.

- Live Claude chats forward the SDK's `rate_limit_event` to
  `noteLiveClaudeRateLimit(instanceId, info)` with the session's resolved
  account and `rate_limit_info`. The event uses a fraction. `get_usage`
  reports percentages.
- DAEX does not install or read a Claude Code status line hook. The status
  line parser is currently exercised only by tests.
- Model-specific limits appear in the weekly breakdown. When a monthly
  extra-usage percentage is available, its account window travels to peers.
  The SDK supplies no monthly reset instant, so DAEX estimates it as the next
  UTC month boundary. The spending detail card describes the default account.

## Codex native quota

Codex owns authentication, including keyring access. The meter sends
`account/read` with `refreshToken: false` and `account/rateLimits/read` to one
short-lived `codex app-server`. It reads no OAuth tokens and makes no direct
ChatGPT usage requests. The base login honors a custom shell `CODEX_HOME`.
Additional logins use their own homes, even when promoted to default, without
inheriting the base API key. The probe sends no model turn and has a
ten-second deadline.

The profile supplies email, plan and login type. API keys and cloud providers
have no subscription meter. An unused login stays absent. A confirmed loss of
a known login marks that account signed out. A transient failure preserves
its unexpired readings. Concurrent checks share one probe per account.
Rate-limited accounts back off independently. Sign-in and auth recovery
clear the affected throttle.

ChatGPT sessions forward the initial read and sparse
`account/rateLimits/updated` notifications to `noteLiveCodexRateLimit` for
the account selected at launch. A keyed preset cannot update a local meter.
Switching one login stops its old chats from updating that meter. Chats on
other logins keep reporting. A missing or invalid reset time leaves the
reported percentage visible without a countdown.

Each window keeps its own read time. Automatic polls reuse unexpired windows
within the active, normal or idle poll interval. A sparse update alone cannot
establish a single-window plan. Refresh requests a new reading while honoring
rate-limit cooldowns.

## Banked resets

The pinned Claude Code SDK has no reset-credit inventory or claim operation.
DAEX omits Claude credits, including old cached offers, and refuses local and
forwarded claims. Manage Claude resets in Claude Code.

Codex reports full resets in `rateLimitResetCredits` on the same native read.
`parseCodexResetCredits` uses the summary count because detail rows can be
capped or omitted. A sparse notification leaves that inventory intact.
Once the inventory is 15 minutes old, the next eligible automatic or remote
poll requests a full read even if a busy chat keeps every window fresh.
`UsageAccount.resetCredits.availableCount` gates spending. The expiry
accepts Unix seconds or ISO timestamps. The shared contract retains other
reset kinds for compatibility with older clients.

- **Blocked**: a reset that cannot be spent now stays listed with `blocked`
  (`needs_limit`, `cooldown`, `blocked_five_hour` and so on). The client shows
  it greyed with the reason. Spent (`resets_left: 0`) and expired grants drop.
  A spendable kind carries `waiting`: how many of its `count` cannot be spent
  now (paused or not usable yet). `resetGroupCounts` turns the groups into
  "N available · M waiting" for the row, the CLI and the phone.
- **Checked on every client**: groups from a snapshot this code did not build
  (a peer, a pinned host) go through `boundResetCreditGroups`. With
  `availableCount` 0 no group stays spendable, and an unknown or null reason
  reads as blocked, so a client never offers a spend the host would refuse.
- **UI**: each account's last row is **Resets** ("3 available · 1 waiting",
  green when the account is at a limit and one can be spent). It opens a panel
  per kind with what it does, the expiry and **Use one**. **Use one** opens a
  confirm step with the limit before and after, in "% left" like the meters;
  nothing spends before **Use now** (an alert on iOS, so **Save for later**
  always shows). An account at 0% left shows **Limit hit**, not a pace. A
  signed-in account has no badge; only "Not signed in", "Unknown" and "Last
  reading" show one. Names and lines live in `shared/usageResetCredit.ts`
  (`ResetCreditKindText` on iOS). The spend and its result line belong to the
  account row (`useResetSpend`), so the result still shows after the last
  reset is used and the panel closes. The chat's "a reset credit is banked"
  notice asks first too.
- The spend names the kind the person confirmed. Codex accepts only a full reset.
- The spend goes to the machine that produced the row. When this machine cannot
  read a login's credits, the freshest peer's count is shown
  (`UsageAccount.resetCreditsOn`) and the spend runs on that peer
  (`consumeOwnResetCredit`), carrying the email so a re-signed folder refuses.
  A peer that holds only waiting resets lends them too, so the person sees them.
- A failed read is not a confirmed zero; last known credits stay.
- **Codex app-server reads hold stdin open** until every response id arrives
  (`runCodexAppServerJsonRpc`); closing it early aborts the request and once
  cached a false zero.

## Per-turn usage ledger

`turnUsageLedger.ts` writes one JSON line per finished chat turn to
`<adeHome>/usage/turns-YYYY-MM.jsonl`, with quota readings in
`quota-YYYY-MM.jsonl`. Machine-local, never synced; three months kept.

- **Fields**: session, lane, provider, account key (`usageAccountId.ts`:
  `<provider>:<instanceId>`, else `:<email>`, else `:local`, the same rule as
  the poller), requested and served model, token split, context, requests,
  provider cost, plan units, compactions, and `apiEquivalentUsd` (the turn at
  list price, the one currency comparing plan and API turns). Unknown fields are
  null.
- The host adds a local `trigger` automatically for signed-in accounts with
  the private ledger entitlement. It checks the cached account flag without
  making a network request. Other accounts default to off. A host can override
  this with `DAEX_USAGE_TRIGGERS=0` (off) or `1` (on). Use
  `daex usage turns --group-by trigger --days 7 --text` on each computer
  (or with `--machine <name>`) to see cache reads, writes and output by provider.
  The host checks access again when reading saved labels. Remote viewers can
  still read ordinary usage. Only an explicit trigger report on an owner's
  device includes labels, even on recent turns. MCP connections cannot request
  this grouping. The host matches the same private account at the start, end
  and read of a turn. Host override labels stay separate from account labels.
  Other accounts' labels and rows without attribution count as unknown. The first delivered message sets
  the trigger, such as
  `pr_watch`, `child_report`, `cto_stall_nudge` or `scheduled`. Later steers do
  not shift the cost. `prompt` means no recognized automatic source, `unknown`
  means no matching start or an unfamiliar continuation, and older rows lack
  this field. Claude background turns use `claude_idle` when no explicit wake
  is attached. Cursor resumes use `resume_turn`. Helper calls use `helper`
  alongside `helperTask`. This records
  why a turn started, without judging whether it was useful or sending
  transcripts or costs to the agent issue ledger.
- `inputTokens` is uncached input for every provider. OpenCode bills reasoning
  separately (`reasoningBilledSeparately` in `tokenSplit.ts`).
- **Observe only**: the chat service calls `observe` and `settle`; a ledger
  failure never reaches a turn.
- **Late corrections** (`turnUsageReconcilers.ts`): Cursor's dashboard events
  (served model, charge; `ADE_CURSOR_DASHBOARD_USAGE=0` turns it off) and
  Droid's Factory credits append amendment lines.
- **Quota readings** are written when the percent moves half a point or a new
  window starts (resets within five minutes are one window).
- **Burn rate** (`quotaBurnRate.ts`): API-equivalent dollars of DAEX turns per
  percent a window moved, over 14 days. API-key, local and `routedAway` turns do
  not count. Other clients on the login also move the percent, so it is a lower
  bound.
- Read with `daex usage turns --days 14 --text` (`usage.getTurnUsageSummary`),
  or per-session burn attribution with
  `daex usage turns --group-by session --provider codex --days 7 --limit 10 --text`
  (accepts `--provider`, `--account`, and `--limit`; the same top-usage
  attribution renders inside the top-bar Usage provider tray, desktop/web
  Settings › Usage, and iPhone Settings › Usage).
- **Side calls**: a chat's background helper requests (titles, next-prompt
  suggestions, turn-end checks, continuity and handoff summaries, the scout
  memory merge, Codex thread samples) are written with `recordSideCall` as rows
  with `helperTask` set and `sessionId` = the chat they ran for. They count
  toward that chat's dollars and tokens but not its `turns` (`helperCalls`,
  `helperUsd` on session rows). No turn count anywhere includes them (summary,
  cost breakdown, burn rates' `observedTurns`/`turnsPerPercent`, router trust
  and efficiency threads, first-turn context); burn rates and cost breakdowns
  do count their dollars; the daily research upload leaves them out entirely.
  Their cache split is often unknown. Lane naming
  before a chat exists is not recorded. New rows also carry the scout's
  `botId`.
- **Top chats (`--group-by session`)**: ranked by `apiEquivalentUsd`, and the
  share shown is `shareOfUsd`, so order and percent agree; tokens show split
  into fresh (input, cache writes, output) and cached (cache reads). Each row is
  named from its own project's database (`turnUsageSessionDirectory.ts` opens
  each listed project's database read-only, plus the scouts' and personal
  chats' homes; a project no longer listed or a missing database leaves the
  title empty), with `projectName`, `role` (chat, scout, subagent, automation,
  personal), the scout (`botId`; the renderer adds its name from the scouts
  list), and for a subagent the chat at the top of its parent chain
  (`rootSessionTitle`, walked through the ledger's own rows). `link` opens the
  row where it lives: the scout's page, or an owned session link (this
  computer's machine key and the project's id). Rows are this computer's
  ledger; the tray says "This computer". Clicking opens a chat of the open
  project in Work, anything else through its link; every row with a link has
  Copy link (desktop/web hover icon, iPhone long-press).

## Spend cap

Settings › Usage › Spend cap (`settings/BudgetCapEditor.tsx`) sets
caps that follow the account (ADE-233). Contract: `shared/spendCap.ts`; check:
`budgetCapService.checkSpendCap`; counted dollars: `spendCapAccount.ts` and the
account server's `/account/spend`
([README](../../../apps/account-directory/README.md#spend-cap-totals)).

- **Where the rules live.** Account settings row `usage.spendCap` under the
  repository's scope (`repo:<origin>`, read from every proved address) for
  "This project", and under `all` for "All projects". Any computer, the web and
  the phone read and change them; a brain picks a change up on its next
  settings pull (the 30-second heartbeat). A folder with no GitHub repository,
  a signed-out computer, or a brain without the account store (`--no-sync`)
  uses this computer's cap in `local.yaml` (`usage.spendCap`), which
  counts this computer's own turns of the folder.
- **Kinds.** Dollars a day or a week (pay-per-use turns: `account.kind ===
  "api_key"` or `routedAway`; a list-price figure counts and shows
  "estimated"), and percent of a plan window (5-hour, weekly, monthly: the
  provider's own reading, so it is the same on every machine; a percent cap
  with no login named takes the highest window of the provider about to run).
  Days start at midnight and weeks on Monday in the zone saved with the cap.
  Local models are free and never capped. DAEX Free Models are a separate meter.
- **Choices.** Each cap says, separately, what your chats and what
  automations do at the cap: block or warn. A CLI is only warned, in its
  terminal, when it starts (`ptyService` `launchSpendNotice`).
- **Checks.** A chat send that starts a turn on an idle chat asks the cap
  (`agentChatService` `refusedBySpendCap`; a steer into a running turn never
  does, so a running turn always finishes). Block: the message is refused
  with "Spend cap reached" and Change spend cap; warn: a notice once per cap
  and period. A rerun asks too. An automation run asks before it starts and
  says why in its history; the next run asks again.
- **Counting.** Each finished pay-per-use turn of a GitHub project goes to
  the account server (kept in `<adeHome>/usage/spend-cap-turns.json` until
  accepted; retried 30 s to 15 min after a failure; a ledger amendment that
  changes the cost goes again and replaces it). A check reads the server's
  totals at most once a minute per project (waiting at most 1.5 s), then adds
  this machine's turns the answer could not include. An unreachable server
  never blocks: the last totals plus own turns stand, else own turns alone.
  Two computers spending at once can pass a cap by the turns already running.
- **The old cap** (`usage` in `local.yaml`, which earlier versions read
  but never saved) moves to the account once per account and repository, after
  the account settings synced. A second computer's different old cap joins a
  moved one, the stricter rule winning, and the cap says so; a cap a person
  saved is never replaced. The file keeps the old cap, for when nobody is signed in.

| Provider | Chat: dollars | Chat: plan % | CLI |
|---|---|---|---|
| Claude | estimate (SDK list price) | 5-hour, weekly | plan % only |
| Codex | estimate (tokens × list price) | 5-hour, weekly | plan % only |
| Cursor | no (always the Cursor plan) | monthly | plan % only |
| Droid | estimate (BYOK custom models) | no | nothing |
| OpenCode | provider bill | 5-hour, weekly, monthly (Go) | plan % only |
| Pi | provider bill or estimate | no | nothing |
| Muse | no (plan only) | 5-hour, weekly (from a running chat) | nothing |
| Qwen | estimate | no | nothing |
| Kimi | estimate | 5-hour, weekly | plan % only |
| Grok | provider bill (xAI ticks) | weekly or monthly | plan % only |
| Copilot | no (premium requests) | monthly | plan % only |
| Devin | no (Windsurf credits) | no | nothing |
| Antigravity | estimate (Gemini key) | 5-hour, weekly (per model family) | plan % only |

"Estimate" needs the turn's tokens and a models.dev price; a turn with
neither counts nothing. No CLI reports a turn's cost, so CLI dollars are never
counted; a plan window moves with CLI turns because it is the login's.

## Model router (shadow)

`main/services/router/` rates routes (harness × model × effort) from the daily
model registry (`GET /router/registry` on the account directory, cached at
`<adeHome>/router/registry.json`, refreshed at most every 12 h;
`ADE_MODEL_REGISTRY_FILE` overrides). `routerCore` classifies a subagent's task
from its type, label and brief and picks the cheapest route that keeps quality.
It is **shadow**: it changes no turn and logs decisions to
`<adeHome>/usage/router-shadow-YYYY-MM.jsonl` (`ADE_MODEL_ROUTER_SHADOW=0` turns
it off).

- `daex router shadow | routes | pick | refresh | efficiency` and `daex models
  catalog | sheet` read it (`usage.getRouterShadowSummary`,
  `usage.getRouterEfficiency`, `usage.getModelCatalog`, `usage.getModelSheet`).
  None changes routing. `daex models --provider antigravity` filters the local
  inventory, which stays available without registry ratings (`profile: null`).
  `daex harness routes` lists cross-harness choices for `--via` and names
  signed-in providers that run directly with `--provider` and `--model`.
- Efficiency replays the turn ledger, changing route only at free switch points
  (first turn, after compaction, after cache expiry, a user model change).
- Known limits: burn rates count DAEX turns only, so cross-plan picks are not
  yet trustworthy.

## Daily usage research report

Each machine sends one compact report per finished local day to the account
directory (`POST /usage-research/daily`; contract
`apps/desktop/src/shared/usageResearch.ts`, checked by the Worker's
`usageResearchContract.test.ts`).

- **Sent**: grouped turn counts, token sums, costs, percentiles, quota ranges
  and burn rates per provider/model/plan tier, plus install id, day, version,
  platform and UTC offset.
- **Never sent**: emails, account or instance ids, paths, lane/session/turn ids,
  prompts, file names, hostnames, keys or tokens. Path-, email- or URL-like
  names become `_redacted`. `installId` and `accountRef` are salted hashes; the
  salt never leaves the machine. The upload sends no account token.
- **Consent**: only while product analytics is effective
  (`productAnalyticsService.getStatus().effective`); `DO_NOT_TRACK=1`, a stored
  opt-out or `ADE_USAGE_RESEARCH=0` stops it, checked before every request.
- **Schedule** (`usageResearchUploader.ts`, started by
  `apps/ade-cli/src/bootstrap.ts`): 2 minutes after start, then hourly, the 7
  days before today, oldest first. `<adeHome>/usage/research-uploads.json` holds
  the salt and per-day outcome; nothing is sent until the salt is on disk.
- Body at most 32 KB (hour histograms dropped, then small groups merged into
  `_other`); the same day always gives the same bytes.

## Surfaces

- **Header popover** (`HeaderUsageControl.tsx` → `HeaderUsagePopoverContent.tsx`
  → `HeaderCloudPanel` + `UsageLimitsBand` (`UsageProviderTile`,
  `UsageProviderTray`, `UsageAccountRow`) + `UsageMonthCard`, styled in
  `usagePopover.css`): bare floating cockpit with a sticky `Usage` top rail,
  dusk-tinted DAEX Cloud strip, 2-column color-coded provider bento deck with
  radial headroom rings, and inline full-width per-provider trays (showing
  every account named by email, provider-colored headroom meters that shift to
  amber at 20% left and red at 5%, and banked resets). Mount reads the cached
  snapshot and records demand, never forcing a provider request. Each provider
  tile offers header visibility (eye), provider settings (cog), and the
  provider's limits page. Remote readings show `On <machine>` rather than a
  warning "Not signed in" tag. An unauthed extra provider with no readings
  stays in the popover as a dimmed "Sign-in needed" tile (and raises the chip's
  warning dot) for 7 days after its last reading left the screen
  (`SIGNED_OUT_GRACE_MS`, from the later of `lastSuccessAt` and
  `lastReadingAt`, which the service stamps on every poll that still has a
  fresh or carried reading), so a login that cannot renew does not silently
  vanish once a month-long carried window resets; older sign-outs are hidden,
  and the top bar never draws a ring without a reading. Those two stamps
  survive a restart for 8 days even when the snapshot cache is too old to load
  (`readStaleProviderStamps`). The iPhone limits sections
  (`adeUsageQuotaProviders`) apply the same grace.
- **One login is one row**: two config homes on one email collapse to the owner
  (`sameLoginOwner`); copies add no quota (`countProviderLogins`). Accounts are
  named by `providerAccountName` and selected by email (`--instance <email>`).
- **Settings › Usage** (`AdeUsageSection.tsx`): totals with trends, rate-limit
  gauges (`UsageLimitGauges`, `usageLeftLevel`: amber at 20% left, red at 5%),
  the daily chart, breakdown by model, chat, lane or account, model detail with
  Set price and Map to, and pooled live limits on the account scope.
- **The month** (`UsageMonthCard.tsx`, `usageMonthModel.ts`): "November so
  far" in the header popover and on the account scope of Settings › Usage,
  from the account-wide read Home already makes (`useRecentStats`), so it adds
  no read. Active days, streak, one bar a day tinted by the provider with most
  tokens, sessions (chats and terminals), PRs, commits, tokens and the
  provider split; the counts read "—" when no machine reports them. The first three
  days of a month show last month's recap. Share draws it as a 1200×675 PNG
  on the device (`monthShareCard.ts`); nothing is uploaded.
- **CLI**: `daex usage limits` (`usage.getUsageLimits`,
  `shared/usageLimitsReport.ts`) is the small agent-sized read of the cached
  snapshot, one row per account with state and marks, never refreshing;
  `--machine` / `--all-machines` read others. `daex usage refresh [--history]`,
  `daex usage stats [--by …] [--provider P --model M]`, `daex usage prices`.
  The DAEX MCP tool `usage_limits` runs the same read.
- **iOS** reads `usage.getQuotaSnapshot`, notifies demand with
  `usage.noteQuotaDemand` (with a bounded follow-up read), and refreshes with
  `usage.refreshQuota` (bounded, no Keychain prompts), caches per host, and
  never receives credentials. Older hosts show update guidance.
- **Web**: `usage.liveReadings()` is false when no computer answers; the band
  says limits show while a computer is on. Opening usage sends
  `usage.noteQuotaDemand` with a bounded follow-up read so on-demand providers
  refresh without a push stream.
