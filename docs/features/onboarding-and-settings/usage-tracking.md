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
- `sharedUsageTracking.ts`: one tracker per DAEX home. `bootedUsageScope.ts`:
  unbound windows borrow a booted brain scope.
- `accountBalance.ts`: smart balance. `windowAutoStart.ts`: auto-start windows.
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
  per-turn ledger.
- `usageResearchReport.ts`, `usageResearchUploader.ts`: the daily research
  report; contract `shared/usageResearch.ts`.
- `usageStatsStore.ts`: project-DB aggregates and `usage_events`. `localDay.ts`:
  day keys in the user's timezone.
- `claudeResetCredits.ts`, `shared/usageResetCredit.ts`: banked resets.
- `main/services/router/`: the model router (shadow).
- `shared/types/usage.ts`, `shared/usageLiveQuota.ts`,
  `shared/usageLimitsReport.ts`: contracts.
- Renderer: `renderer/components/usage/` (header popover, `UsageLimitsBand`,
  `UsageAccountRow`, gauges, charts, `usageLimitModel.ts`, `usageDesign.ts`,
  `providerColors.ts`), `settings/AdeUsageSection.tsx` (Settings › Usage).
- iOS: `SettingsUsagePage.swift`, `WorkUsageLimitsModule.swift`,
  `ADEUsageDesign.swift` (the counterpart of `usageDesign.ts`).

## One poller per machine

Provider quota is a machine fact. The brain polls once per machine and every
project scope attaches to the same poller (one timer, one demand lease, one
snapshot). A window with no local project borrows a booted brain scope
(`bootedUsageScopeRoot`), and `main.ts` relays brain usage events on
`ade.usage.event`. The in-process tracker polls only when no brain scope runs.

- **Ordering**: each snapshot has `revision.producerId` and `revision.seq`.
  Consumers order by `seq` within one producer and always accept another
  producer (`usage/usageSnapshotOrdering.ts`), so wall clocks are never
  compared.
- **Cadence**: an adaptive demand lease, 60 s while usage is visible, 2 min
  normally, 5 min after 15 min idle. One provider batch at a time.
- **Quota refresh never scans history.** `forceRefresh()` is quota-only;
  `refreshHistory()` owns ledger scans.
- **Stale is visible.** Each provider keeps unexpired last-good windows with
  `updatedAt`, `lastAttemptAt`, error kind and next retry. Errors are classified
  (auth, forbidden, conflict, rate limit, timeout, network, invalid response,
  unavailable); `Retry-After` and backoff apply per account.
- **Claude**: background polls never prompt the Keychain (see
  [Claude credential hygiene](#claude-credential-hygiene)); an explicit refresh
  may run a bounded CLI fallback, except after a 403/429.
- **Codex**: HTTP success returns at once; app-server RPC runs only for 401
  recovery or an unrecognized schema. Windows are classified by their advertised
  duration, position only as a fallback. `spendControlReached` is carried
  forward and shown as "Codex spending cap reached".
- Only provider-authoritative data may create a live limit; local token
  estimates stay history.
- `usage.refresh.phase` log entries time each phase without credentials or
  payloads.

## Live limits beyond Claude and Codex

Cursor, Copilot, Grok, OpenCode and Kimi join the header as soon as a local
credential exists; no credential means no row, not an error. Each HTTP call is
bounded to 4 s; a failed refresh keeps unexpired windows as stale. They are one
login per machine.

| Provider | Credential | Request |
|---|---|---|
| Cursor | `cursorAuth/accessToken` in Cursor's `state.vscdb` (not refreshed) | `cursor.com/api/usage-summary` with the `WorkosCursorSessionToken` cookie |
| Copilot | `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `GITHUB_TOKEN`, Copilot `hosts.json`, else `gh auth token` (at most every 15 min) | `api.github.com/copilot_internal/user`; the SDK's account quota as fallback |
| Grok | bearer in `~/.grok/auth.json` (`GROK_HOME`) or `GROK_OAUTH_TOKEN` | `cli-chat-proxy.grok.com/v1/billing?format=credits` |
| OpenCode | `OPENCODE_API_KEY` or an OpenCode/Zen key in `auth.json`, else the Go console login in `opencode.db` | `opencode.ai/zen/go/v1/usage`, or the console status with `x-org-id` |
| Kimi | Kimi Code's own token file, found as Kimi does (`shared/kimiCodeLogin.ts`); keyring logins not read | `{base}/usages` and `{base}/me` |
| Muse | none; readings arrive over MSP from a running Muse chat (`usage/read`, `usage/changed`) | none (in-process only) |
| Antigravity | none read by DAEX; agy uses its own sign-in (`antigravityLiveQuota.ts`) | `agy -p /usage` then `agy -p /credits` (`--output-format json`), headless from the pinned copy, 20 s each with a tree kill |

Antigravity is read on demand only: a read starts agy twice, so it runs while
a usage surface is on screen (the poll context's `onScreen`, from the demand
lease) or on a Refresh, at most once per 5 min (1 min for a Refresh), one at a
time, and never on the timer or at launch. Other polls keep the snapshot's
reading and its age. With no reading the popover shows a line and links to
Google's page (`USAGE_READ_ELSEWHERE`), never an error.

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

Smart balance (Claude and Codex, per provider, `accountBalance.ts`):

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

Auto-start windows (off by default, `windowAutoStart.ts`): five seconds after a
Claude or Codex five-hour reset, one small request through the account's own
home (Haiku 5.5 / GPT-6 Luna, low effort), recording no response text. Early
window ends (a random Codex reset, a spent credit) start the next window, at
most once per account per 15 minutes. No timer state is persisted.
`AUTOSTART_WINDOW_TYPE` (`shared/types/providerInstances.ts`) gates providers;
other providers' windows are rolling or calendar periods with no first-request
start.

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
  history refresh to re-price.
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
`usage.getUsageRollup` and `usage.getLiveQuota`. The brain has its own fan-out
over the agents' connections (`cli.ts`). A machine without the methods is "too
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

## Claude credential hygiene

Anthropic rotates the refresh token on every refresh and the Claude CLI keeps
the only copy, so **DAEX never spends a Claude refresh token**: it reads logins
(`readClaudeLogin`: `ok`, `expired`, `signed_out`, `unreadable`) and lets the CLI
renew.

- Background polls do not touch the default login's Keychain item until a poll
  in this process has read it. A scoped account (`CLAUDE_CONFIG_DIR`) reads its
  own namespaced item (`Claude Code-credentials` plus the first 8 hex of the
  directory's SHA-256), never the default's token.
- An expired token is reported, not refreshed. A background poll may run the
  CLI fallback at most every 30 minutes per account
  (`refreshClaudeLoginInBackground`) so idle accounts stay readable; on macOS
  the base account is left out until its Keychain item was read.
- A 401 drops only the cached access token
  (`invalidateCachedClaudeCredentials`).
- "Couldn't refresh Claude — showing last reading" means a fresh poll returned
  no windows while unexpired windows exist (a transient 5xx, timeout or 429); it
  self-heals.

## Banked resets

Codex and Claude report banked reset credits (`parseCodexResetCredits`,
`parseClaudeResetCredits`) onto `UsageAccount.resetCredits`. `availableCount`
gates the spend (`ade.usage.consumeResetCredit`); `groups` says what each kind
does.

- **Kinds**: `fable` (gives back Fable's share of the week, not the whole
  week), `session` (5-hour), `weekly`, `full`. Claude's rule decides the kind:
  `gives_back_weekly` first, then `type`, then `clears`. A Codex credit is
  `full`. `givesBackPercent` is the used percent of the limit it refills.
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
- **The spend names the kind** the person confirmed (`kind` on
  `consumeResetCredit`, through IPC, the runtime action, the peer call and the
  phone). Claude spends the grant it named as next; when a newer reading moved
  that to another kind, the host spends nothing and says so. An older host
  ignores `kind`.

- The spend goes to the machine that produced the row. When this machine cannot
  read a login's credits, the freshest peer's count is shown
  (`UsageAccount.resetCreditsOn`) and the spend runs on that peer
  (`consumeOwnResetCredit`), carrying the email so a re-signed folder refuses.
  A peer that holds only waiting resets lends them too, so the person sees them.
- A Claude spend holds its pending claim (grant id and request id) until Claude
  answers, so a retry repeats the exact request.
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
- Read with `daex usage turns --days 14 --text` (`usage.getTurnUsageSummary`).

## Spend cap

Settings › Project › Agents › Spend cap (`settings/BudgetCapEditor.tsx`) sets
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
  uses this computer's cap in `.ade/local.yaml` (`usage.spendCap`), which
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
- **The old cap** (`usage` in `.ade/local.yaml`, which earlier versions read
  but never saved) moves to the account once per account and repository, after
  the account settings synced. A second computer's different old cap joins a
  moved one, the stricter rule winning, and the cap says so; a cap a person
  saved is never replaced. The file keeps the old cap for older versions.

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
| Antigravity | estimate (Gemini key) | no | nothing |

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
  None changes routing.
- Efficiency replays the turn ledger, changing route only at free switch points
  (first turn, after compaction, after cache expiry, a user model change).
- Known limits: burn rates count DAEX turns only, so cross-plan picks are not
  yet trustworthy.

## DAEX Router

The person picks the main model as always; a **DAEX Router** switch at the
foot of the model picker (`ModelPickerRouterControl`, a new lane chat only;
remembered on the computer; the model pill wears a small DAEX mark while it is
on) and `daex chat create --router --model <m>` turn Router on. The picked model
runs the chat with its effort and options, and the lane's machine adds helper
models for each kind of work and backup plans (`router.mainModelId`,
`findPickedModelRoute`, `namedRoutePlan` with fallbacks). Router no longer
picks the main model: a create with no main model runs the model it was sent
with, and the CLI asks for `--model`. The tier is internal: the helpers'
budget (default Medium). The button is off with a reason for a CLI session, a
saved preset or key, an app Router does not run, a free model and a maker's
model through OpenCode's own sign-in (the switch is dimmed with the reason;
`isRouterExcludedFreeModelId`, `isRouterVendorGatewayModel` in the shared
contract). With no effort named, the plan prices the model's default effort,
else medium, else high. Contract:
`apps/desktop/src/shared/daexRouter.ts`; planner:
`main/services/router/routerPlanner.ts`; glue in `agentChatService`
(`planRouter`, `pickRouterHelper`, `getRouterReceipt`). The phone has the same switch
in its model picker sheet.

**What the owner's own usage showed (2026-12-07, 30 days of Claude Code
transcripts):** the clone/install/full-test work the grunt reminder holds was
$6 of $9,300 in main-chat spend, because a set-up repo runs one test file at a
time. The levers that matter are backup plans (11 plan-limit stops; weekly
limits blocked a login for 8 to 110 hours) and the model of read-only
subagents ($3,700 of Opus subagents, most named by the agent). On three past
Opus PR reviews, Sonnet at the same commit found the same top findings for
about 40% of the cost. So in a Claude Router chat the `PreToolUse` hook also
rewrites an Agent call whose brief says it edits nothing ("read-only", "findings
only", "do not edit any files") from a dearer model to the plan's review helper
(`daexRouterAgentModel`, `daexRouterReadOnlySubagentRoute`): the agent starts
that subagent either way, so there is no hand-off cost. A subagent that edits,
a `fork` and a typed subagent with no model named keep their model. Codex has
no hook that can rewrite a spawn, so it keeps its default subagent model only;
the other apps have no native subagent model DAEX can set.

- **Fence (program):** routes of the routable apps (Claude, Codex, Cursor,
  OpenCode, Antigravity) that are signed in on that machine and allowed in the
  account's Router settings; never a free or DAEX Free model, a blocked model
  (a Claude alias such as `opus` blocks every version), an unscored route, an
  older version a newer model of its line replaces, an ultra/ultrafast
  variant, or a maker's model through OpenCode's own sign-in to that maker
  (`anthropic/`, `openai/`, `google/` and the like: OpenCode often holds the
  person's subscription login there, which Anthropic and Google forbid in
  another app; `isRouterVendorGatewayRoute`). A route is *expensive* when its
  model's output list price is at least $10 per million tokens (the channel's
  price, else the model's first-party price, else another channel's; or,
  unpriced, its dearest index task is at least $2); the tier caps the effort
  of expensive routes (never max, at any tier; an app that names no effort and
  is priced like the model's max counts as max) and the index-task cost of one
  step (`DAEX_ROUTER_TIER_BUDGETS`). When nothing the apps allow fits under
  that cost cap (Antigravity alone at Low), the cheapest routes (up to 1.5×
  the cheapest step) stand in, with a note, so a tier never leaves the person
  with no chat.
  Coordinator ranking now picks only the backup plans (the person picks the
  main model). A backup must reach the tier's share of the best score; plan routes
  rank first, metered spend only when no plan route fits, and inside a band of
  the leader's score the smaller share of plan room wins (Low: any score in the
  pool; High: within 0.01). Its plan must hold the whole task in every live
  window, the 5-hour one included, after what running Router chats are still
  expected to use (`ROUTER_JOB`: $3, $13 or $33 of real chat by the brief's
  size, scaled by the model's price, or its steps if dearer). A plan that
  cannot is only a later fallback; if none can, the chat starts where the most
  fits. While a plan that also keeps 25% free can run the chat with a model
  within 85% of the best that fits (or inside the tier's band), only such
  roomy plans rank first; tighter plans that fit follow. Room never buys a
  much weaker model. Helpers are fenced against the model the person picked
  (`helpersFor`): review and large
  edits keep the kind's band under its score and stay in the main model's own
  app (the one the person picked; a benchmark lead never sends them to another
  app, and with none there the main model does them), reading needs 55% of it, test
  runs and setup 40% (commands and a report: a small model at a medium effort,
  not xhigh at about 13 times the cost) and small edits 80%, and no helper costs more a step than it. A small
  brief takes the cheapest well-used route over Low's floor at any tier, and a
  brief's size moves the helper's effort (a brief mostly not in English reads
  as medium).
- **Old readings:** a window's reading can be hours old, so what DAEX chats used
  on that account since it was taken is added (`withSpendSinceReading`).
- **Plan room:** each plan account's windows come from the quota ledger,
  held to the usage service's live readings (`readLiveUsage`): a login it no
  longer lists drops out, and each window takes its current percent. A plan
  with several logins (Claude, Codex) counts its best login only while smart
  balance is on, since only then does a new chat go to the login with room;
  with it off, only the default login's readings count
  (`RouterLiveUsage.launchAccounts`, `liveUsageOnLaunchAccounts`, applied
  after `withSpendSinceReading` so each login's spend lands on that login;
  a default login with no reading yet stays listed, never stood in for by
  another login's ledger rows). A step's
  plan share is priced on the budget window (weekly, monthly); the 5-hour
  window only limits how many steps fit now. A step's dollars are the mean of
  this machine's completed turns on that app, model and effort over 30 days
  (15 turns at least, `routerTurnCosts`); a route with fewer takes its index
  task cost times the median real-turn-to-index ratio of the routes that have
  them (the index task alone ran 1× to 30× a real turn). A measured burn rate counts once
  it rests on 5 points of movement, held within 3× of the estimate (the
  ledger misses use outside DAEX); otherwise the estimate prices it, from the
  plan tier the login reports (ChatGPT Plus, Claude Pro/Max/Ultra, Cursor
  Pro+/Ultra; `routerPlanValue`). A 5-hour percent is an eighth of a weekly
  one in the estimate; a rate held at the clamp shows as estimated. A reading
  that is not a number is dropped, one outside 0–100 is held to it. A window
  about 95% used leaves its plan out with a note.
- **Create:** the chat keeps the picked provider, model, effort and options;
  the plan is stored as `session.router` (persisted, in the
  summary, so web and phone see it). The Router instructions ride the
  session's DAEX guidance, so they survive a restart and reach Work chats.
  They give each route's cost (the plan share of one step and the room left,
  else dollars a step), tell the coordinator to keep the hard parts and hand
  long, token-heavy, low-thinking work (repo setup, installs, long test runs,
  logs, wide searches, the same edit in many files) to a helper, and say that
  in a Router chat this wins over a general "do it yourself" rule. They name
  the backup plans. A model the person or a skill names still wins.
- **Native subagents** (`daexRouterNativeSubagentRoute`): when the plan's
  cheap grunt-work helper (below) is in the coordinator's own app, the chat's
  own subagent tool defaults to that model: Claude through
  `CLAUDE_CODE_SUBAGENT_MODEL` (no `_FORCE`, so a model the agent names for
  one subagent still wins), Codex through the thread's `agents` config
  (`default_subagent_model`, `default_subagent_reasoning_effort`). A preset
  that pins its own subagents keeps them. Otherwise the instructions tell the
  coordinator not to use its own subagent tool. Cursor, OpenCode and
  Antigravity coordinators get that line: DAEX does not set their subagent
  model.
- **A helper must save something** (`daexRouterCheapGruntHelper`): a helper on
  the main model itself is left out (that kind of work stays with the main
  model), no helper costs more a step than the main model (none that cheap:
  the main model does that work), and when no test-run or reading helper is
  another model at least twice as cheap a step (the person picked Haiku), the
  instructions say to do the work yourself and the reminder below never fires.
  The reminder, the price line and the native-subagent default all name that
  one helper.
- **Grunt-work reminder** (`daexRouterGruntKind`,
  `buildDaexRouterGruntReminder`): when a Claude Router coordinator's own
  shell starts a clone, a package install or a full test run, a PreToolUse
  hook holds the command back once per kind. Only what the shell runs counts:
  each step of a `&&`/`;`/`|` chain by its own words, past env settings and
  `npx`/`pnpm exec`; quoted text and heredocs are data (a helper's brief in
  `daex chat create --prompt "…"`, an echo, a commit message), and so are
  `--help`, a run aimed at named files, folders or tests, and other scripts
  (`yarn build`). Bare `yarn` installs; `npm t` and `pnpm --filter x test` are
  test runs. The hold comes
  with the test-run helper's price against the coordinator's and how to start
  one (setup, installs and test runs are all commands and a report). The
  same command again runs. A subagent's call (`agent_id`) is never held.
  Claude only: Codex, Cursor, OpenCode and Antigravity have no pre-command
  hook DAEX can use in a chat, so they get the instructions alone.
  From a router chat, `chat create --router` makes a helper at the parent's
  tier in the parent's lane, fenced against the parent's coordinator (fence
  only; `session.routerHelper` names its tier and task kind), under the same
  limits as the plan: never the parent's own model, review and edits only in
  its app, no step dearer than one of its own, also after a brief's size moves
  the effort; none left means the agent is told to do the work itself. A brief
  that asks for setup, an install or a test run (two of those) and no edit is
  a test run at a low effort, whatever else it says ("work only inside …"); a
  test-run brief that also asks for an edit ("then fix the slowest test") is
  an edit. From a helper it
  makes another helper at the helper's tier, whatever tier it asks for, so
  nothing under a Low chat climbs to High. Router drafts are never prewarmed. A brain that
  predates Router ignores `router`; the desktop, phone and CLI then warn that
  the chat started on its default model.
- **Fallback chain:** a top-level Router chat gets a fallback chain of the
  best coordinator on each other plan (up to three, plan routes only), ending
  in a wait and returning once the first plan resets, so a plan that runs out
  hands the chat on. None when the person named the model in the message; a
  subagent chat has no chain (its parent decides).
- **Receipt:** the turn ledger's API-equivalent cost and plan share for the
  chat and every chat under it (helpers' helpers too), one row per chat and
  model, so a chat that moved to a backup plan shows each plan's share. A row
  with any plan turn stays a plan row.
- **Settings** (`router.settings`, account-wide scope): allowed apps
  and blocked models, through `chat.getRouterSettings` / `chat.setRouterSettings`
  (a user setting: CTO-only for agents) and `daex router settings`.
- `daex router plan --model <m> | pick | receipt | settings`; `window.ade.router`.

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

- **Header popover** (`HeaderUsageControl.tsx` → `UsageLimitsBand` →
  `UsageAccountRow`): one row per login named by email, windows as headroom
  meters (`usageHeadroomColor`). Accounts get no colour of their own. Mount
  reads the cached snapshot and records demand, never forcing a provider
  request. Each provider can be hidden from the compact header (eye control;
  **Show usage in header** on the providers page).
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
- **iOS** reads `usage.getQuotaSnapshot` and refreshes with `usage.refreshQuota`
  (bounded, no Keychain prompts), caches per host, and never receives
  credentials. Older hosts show update guidance.
- **Web**: `usage.liveReadings()` is false when no computer answers; the band
  says limits show while a computer is on.
