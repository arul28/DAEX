# ADE account directory Worker

Cloudflare Worker + D1 directory for account-scoped ADE machines. Clerk JWTs
are verified against the configured remote JWKS before any machine row is read
or changed.

The Worker also hosts ADE's device-authorization bridge for headless sign-in:

- `POST /device/code` creates a short-lived code bound to a daemon secret
  (stored as a SHA-256 only). Its `verification_uri` is this Worker's
  `/device`, or `<DEVICE_PAGE_ORIGIN>/device`. Production sets
  `https://ade-app.dev`, which opens ADE Mobile as a universal link and
  redirects a browser here. Deploy the website before a Worker that sets it:
  the deploy preflight refuses when the page does not redirect. An optional
  `machine_key` names the machine a pairing grant can be spent on; an optional
  `machine_name` (cleaned, at most 80 characters) is display text only.
- `GET /device` renders a read-only confirmation page. With a `machine_name`,
  it says "A computer named … asked to sign in to ADE" and to continue only if
  the reader started it there.
- `POST /device` confirms the code and opens Clerk OAuth + PKCE. It accepts
  only a same-origin form POST (`Origin`, else `Sec-Fetch-Site: same-origin`
  when `Origin` is missing or `null`). The page uses
  `referrer-policy: same-origin`, because `no-referrer` makes `Origin: null`.
  It answers with a small page (meta refresh and link), not a 302, because
  `form-action 'self'` applies to every redirect after a form POST.
- `GET /device/approve?user_code=` and `POST /device/approve` are the approval
  from a signed-in ADE app (a phone that scanned the QR code), with an account
  bearer. `GET` answers `{ status, machine_name }` (`pending`, `started`,
  `approved`, `failed`). `POST` mints a 120-second Clerk sign-in ticket for
  the verified caller (`CLERK_SECRET_KEY`) and answers `{ url }`, whose
  `redirect_url` is this sign-in's authorize URL. The computer gets the
  approver's own session. Errors: 401 `unauthorized`, 403 `other_account` (the
  code of another account's DAEX Cloud computer), 404 `not_found`, 410
  `expired`, 409 `already_used`, 429 `rate_limited`, 503/502 `unavailable`
  (the app then offers the `/device` page).
- `GET /device/callback` exchanges the Clerk code and holds the token pair
  until `POST /device/token` redeems it once (with a `pairing_grant` when the
  request declared a `machine_key`) or the code expires. The code of a DAEX
  Cloud computer's join is only for the account that owns the computer
  (`approvalOfAccount`, asked again at `/device/token`); another account gets
  a button that signs in with a different one (`prompt=login`), on the same code.

## Owner feedback sweeps

Run `node scripts/cloud-owner.mjs ledger-pull --all --json` with owner credentials
to page through unresolved reports from the last seven days. Use
`--include-resolved` for history or `--status resolved` for closed reports only.
The owner endpoint `POST /cloud/owner/ledger` accepts `includeResolved: true` on
`pull` and returns `resolvedAt` (epoch milliseconds) and `resolvedNote`.

Use `ledger-resolve --key lost-row --before 2026-12-17T00:00:00Z --note "Fixed in PR 123"`
to close older reports across accounts. Repeat `--key` or `--entry user_id:session_id:key`
to match any of up to 100 selectors combined. The optional exclusive cutoff applies
to all matches. **Using --before alone selects every older report.** The API action
`resolve` takes `keys`, `entries` (objects with `userId`, `sessionId`, `key`),
`before` (ISO or epoch milliseconds), `note` (200 characters) and `reopen`.
Use `--reopen` to clear resolution and return closed reports to open.
Resolution preserves report order and retention. Owner closures survive
same-session retries. Reopening ignores status updates dated at or before the
reopen time. A newer report can change a client-only resolution, and a new
session can report the same issue again.

## Which install a machine row is

Stable (`~/.ade`) and Alpha (`~/.ade-alpha`) on one computer are two machines
with the same hostname. A register call may send `channel` (`stable`, `beta`
or `alpha`) and `adeHome` (`~/.ade-alpha` or a folder name, never a full
path), stored by migration `0011` and returned on every row. A register that
omits them keeps the stored values.

Shown client text (`adeHome`, the device flow's `machine_name`) goes through
`boundedDisplayText` (`apps/worker-common/src/displayText.ts`): it replaces control and format
characters, folds whitespace and cuts the length. It cleans, never refuses.

## A resting ADE Cloud computer in the machine list

The machine list, the single read and the rename answer read each ADE Cloud
computer's state from the server's row (`cloudComputerTruth` in
`src/directory.ts`). A resting computer reads `online: false`,
`sleepState: "asleep"` and `cloud: { state, stateAt }`. A failed read logs
`directory.cloud_truth_read_failed` and leaves the fields out.

## A machine stopping to install an update

A machine register (heartbeat) may send `updateState: "installing"` and
`updateTargetVersion` in the last beat before its app stops to install an
update. Migration `0093_machine_update_state.sql` stores them with
`update_state_at`, which is the server's own clock at that beat, never the
machine's. Any other `updateState` word is stored as null.

- **Cleared by any normal beat.** The upsert always writes all three columns,
  so the next heartbeat from a running brain (no `updateState`) sets them back
  to null.
- **Read with a platform limit.** The machine list and the single read return
  `updateState`, `updateTargetVersion` and `updateStateAt` only while
  `update_state_at` is younger than the platform's limit
  (`machineUpdateRecord` in `src/directory.ts`): 180 s for Windows, 90 s for
  macOS and Linux, 150 s for anything else. Past it, all three read null. The
  Worker imports these limits from `machineUpdateDisconnectMaskMs` in
  `apps/desktop/src/shared/machineUpdating.ts`, so desktop and the directory
  cannot drift (the Swift copy in `SyncMachineWake.swift` still mirrors them).
- Clients still decide through `resolveMachineUpdatingState` (Swift:
  `resolveSyncMachineUpdatingState`), which drops the field when the row's
  `lastSeenAt` is more than 5 s after `updateStateAt` or the machine announced
  sleep after it.

## Removing a machine

`DELETE /account/machines/:machineKey` also clears the machine's Activity in
the push relay (another Worker and D1), whose rows have no expiry.

1. Record a `revoked_machines` row first, so a half-done removal fails closed.
   While it stands, `POST /account/machines/register` answers
   `403 machine_revoked`, which stops the heartbeat from re-registering.
2. Delete the machine row.
3. Forward to the relay's `DELETE /attention/account/machines/:machineKey`
   (`PUSH_RELAY_URL` or the `ACTIVITY_RELAY` binding) with the caller's bearer
   and `x-ade-directory-auth: DIRECTORY_AUTH_SECRET` (the same secret on both
   Workers; unset fails closed).

A relay failure is retried once, then answers `502`
`activity_purge_failed` with `machineRemoved: true`.

Remove also signs the computer out: the revocation is written with
`reason = 'removed'` and `sign_out = 1`, the relay purge goes with
`?signOut=1`, any forget marker is deleted, and the grants the server keeps
for that key (`machine_grants`, `src/machineGrants.ts`) are handed to Clerk's
revoke endpoint, with failures retried by the minute cron. Clerk's 404 there
ends the grant only when Clerk also has the OAuth app and its client id is the
one the grant was made with (the token is what's gone, logged as
`directory.grant_already_gone`). A grant from an earlier app than
`CLERK_OAUTH_CLIENT_ID` is an ordinary failure: it may still be live there. With
the Clerk key or the app unset, or the app unknown or neither of those two, the
grant is kept and tried every 2 hours without running out of tries, and Sentry
hears `directory.grant_revoke_misconfigured` at most once a day. The answer adds
`grantsRevoked` and `grantsUnknown`. A live DAEX Cloud computer answers `409
cloud_computer`.

The other machine routes:

| Route | What it does |
|---|---|
| `POST /account/machines/:key/forget` | Forget: hides the machine from every list (`forgotten_machines`), deletes the row, purges the relay with `?revoke=0`. No revocation; the computer stays signed in. `404 not_found`, `409 cloud_computer` |
| `DELETE /account/machines/:key/forget` | Show again (idempotent) |
| `GET /account/machines` | Adds `forgotten: [{ machineKey, name, forgottenAt }]`, newest first, up to 100 |
| `POST /account/machines/:key/sign-out` | The computer's own sign-out: ends its kept grants, keeps the row. `X-ADE-Machine-Key` must name `:key` |
| `PUT /account/machines/:key/grant` | `{ refreshToken }`, once per grant, from a computer signed in before this shipped or through loopback sign-in. Device-flow sign-ins are kept at `/device/token` |

A forgotten key's heartbeat answers `200` with `forgotten: true` and writes
nothing; `pairing: true` from it clears the marker. Any account route called
with `X-ADE-Machine-Key` naming a key revoked with `sign_out = 1` answers `403
machine_signed_out` (`refuseSignedOutMachine`). Needs migration
`0088_machine_signout_forget.sql`, the push relay's
`0015_machine_sign_out.sql` (deploy the relay first), and the secrets
`MACHINE_GRANT_SEAL_KEY` and `CLERK_OAUTH_APPLICATION_ID` (with
`CLERK_SECRET_KEY`).

## Re-pairing a removed machine

The revocation clears only on a register request with `pairing: true` AND a
proof that a person just signed in. `pairing` and `deviceId` alone are client
claims and prove nothing. Either proof is enough:

1. **Claim freshness.** The verified token carries `auth_time` (OIDC) or `fva`
   (Clerk) inside `PAIRING_AUTH_FRESHNESS_MS` (10 minutes). A refresh never
   renews these claims.
2. **A pairing grant.** 32 random bytes minted at `POST /device/token` (the one
   interactive sign-in this Worker runs end to end), stored as a SHA-256 in
   `machine_pairing_grants`, bound to the user and to the `machine_key` sent
   at `POST /device/code`, valid `PAIRING_GRANT_TTL_MS` (10 minutes). ADE's
   brain signs in with a Clerk OAuth access token that has neither claim, so
   the grant is its path.

A refusal answers 403 `pairing_authentication_required` with a message. An
accepted re-pair clears the relay's revocation first.

**A grant is spent in two phases**, so a relay failure does not burn it:

1. **Reserve:** one atomic `UPDATE ... SET reserved_at` with every rule in its
   `WHERE` (this user, this machine, inside its TTL, not held).
   `changes === 1` is the proof.
2. **Consume** (`DELETE` of that reservation) once the relay agrees, or
   **release** (`reserved_at = null`) when it does not. `expires_at` never
   changes. A reservation older than `PAIRING_GRANT_RESERVATION_MS` (60 s) is
   ignored.

## Superseding a rotated machine key

Machines are keyed `(user_id, machine_key)`, so a client that rotates its
identity file (a reinstall, a wiped config, a restored backup) arrives as a
second row for one computer. A register call whose `deviceId` or `hardwareId`
matches other rows of the account deletes those rows and answers
`supersededMachineKeys` (omitted when empty).

- `deviceId` catches an in-place reinstall. `hardwareId` (an optional sha256
  of the OS machine id, salted with the account id) catches a full `~/.ade`
  wipe. Rows with no `hardware_id` match by `deviceId` only.
- Both are client claims, so the call needs the same proof as a re-pair
  (fresh sign-in or a pairing grant).
- At most 5 rows per call, oldest-seen first.
- The newest superseded `custom_name` moves to the surviving row when that
  row has none, in one `DB.batch()` with the deletes.
- Superseded keys get no `revoked_machines` row and no relay call: the device
  never left the account.

## Refusal logs

Each refusal path writes one structured `console.log` line. Workers keep 10%
of request logs (`head_sampling_rate: 0.1`), so most refusals are also a
Sentry warning (`<event>: <code>`, tagged `refusal.code` and
`correlation_id`, no account id), within `admitEvent`'s budget. Three cases
write the console line only, because the heartbeat repeats them:
`directory.supersede_refused`, and `directory.register_refused` with
`machine_revoked` or `pairing_authentication_required` (the client shows
"sign in again"). For these, ask the user for the `correlationId`.

```json
{"event":"directory.register_refused","userId":"user_…","machineKeyPrefix":"abcdef12",
 "deviceIdPrefix":"01234567","code":"machine_revoked","correlationId":"…"}
```

- `event`: `directory.register_refused`, `.remove_refused` or
  `.supersede_refused`. `code`: the wire code (`machine_revoked`,
  `pairing_authentication_required`, `activity_relay_unavailable`,
  `activity_purge_failed`, `supersede_authentication_required`). `reason`:
  the finer cause (`no_proof`, `grant_rejected`, the relay's text).
- Identifiers appear as 8-character prefixes only. No key, token or grant is
  logged.
- There is no admin route to restore a machine. Support runs a D1 statement,
  usually `delete from revoked_machines where user_id = ? and machine_key = ?`.

Machine rows may carry a `pubkey` (`ed25519:<raw-32-byte-base64>`), opaque
here and at most 128 characters.

## Diagnostic report uploads

`POST /diagnostics/upload` receives ADE's "Send to ADE" button and
`ade report-issue --send`. The client builds and redacts the report, so a
person whose ADE does not start can still send it.

| | |
|---|---|
| Method | `POST` (and `OPTIONS`); else `405` |
| Body | `text/plain` (the report, metadata as query parameters) or JSON `{ report, installId?, appVersion?, auto?, failureCode? }` |
| `auto`, `failureCode` | Optional. `auto` marks a send the client made on its own. A `failureCode` that does not match `^[a-z][a-z0-9_-]{0,47}$` is dropped, not refused |
| Auth | Optional `Bearer <Clerk token>`. A header that does not verify is `401`, never anonymous. No Clerk configuration: `503` |
| Origin | `403` for `sec-fetch-site: cross-site` from a real remote origin. The CLI, `Origin: null` and loopback are exempt |
| Size | `413` above 512 KB, counted as the stream arrives |
| Per-caller limit | 5 stored per UTC day per user or per `cf-connecting-ip` → `429 {"error":"rate limited"}`, `retry-after: 86400`. `x-forwarded-for` is never read |
| Fleet limit | `DIAGNOSTICS_DAILY_GLOBAL_LIMIT` stored per UTC day (default 400; `0` refuses all; a bad value means 400) → `429 {"error":"daily diagnostics budget exhausted"}`. A different body from the per-caller `429`, so an auto-sender does not retry it as its own quota |
| Budget unavailable | `503 {"error":"diagnostics upload unavailable"}` (fails closed) |
| Success | `200 {"ok": true, "id": "<uuid>"}`. The report is never echoed |
| Storage | `reports/<utc-date>/<u-userId or anon-sha256(ip) prefix>/<uuid>.md` in the `DIAGNOSTICS` R2 bucket, metadata `userId`, `installId`, `appVersion`, `auto` (only when true), `failureCode`. No binding: `503` |

- CORS is `*` on this route only: a packaged renderer sends `Origin: null`,
  and the route reads no account state. Every `/account/*` route keeps its
  exact-origin rule.
- The per-caller quota is a per-isolate counter backed by an R2 listing of
  the caller's day. Both count stored objects, never attempts, so a refusal
  the caller did not cause never counts against it.
- The fleet slot is one upsert on `diagnostics_upload_days` (migration
  `0009`): `on conflict(day) do update set count = count + 1 where count < ?`,
  with `changes === 1` as the proof. It is claimed after the per-caller check
  and before the R2 `put`; a failed `put` refunds it. The cron prunes rows
  older than seven days.
- **The cost ceiling:** 400 uploads × 512 KB × 30 days (the bucket's expiry
  rule) ≈ 6 GB, under R2's 10 GB free tier. The Worker never deletes a report.
  If you change one term, do the multiplication again.

## Usage research reports

`POST /usage-research/daily` (`src/usageResearch.ts`) receives one compact
usage report per ADE install per local day, for the model router research.
The reports share this Worker's D1 database with machines and sign-in. A full
D1 refuses every write, so the route can never fill it.

| | |
|---|---|
| Method | `POST`, else `405`. No CORS: the senders are the desktop main process and the CLI |
| Content type | `application/json`, else `415 usage_research_unsupported_media_type` |
| Body | Exactly `{ schemaVersion, installId, day, appVersion, platform, arch, utcOffsetMinutes, report }`. New fields go in `report` |
| Field rules | `schemaVersion` 1; `installId` `^[0-9a-f]{32}$`; `day` a real date in the window; `appVersion` 1–40, `platform` and `arch` 1–16 printable ASCII; `utcOffsetMinutes` −840…840; `report` an object. Else `400 usage_research_invalid` |
| Accepted days | `utcDate(now − 12 h − 8 days)` to `utcDate(now + 14 h)`: a seven-day backfill from any time zone, nothing in the future |
| Size | `413 usage_research_too_large` above 32 KB, also after re-serialization |
| Auth | None |
| Per-caller limit | 20 writes per `cf-connecting-ip` (IPv6 cut to /64) per UTC day → `429 usage_research_identity_limit` |
| Fleet limit | `USAGE_RESEARCH_DAILY_GLOBAL_LIMIT` (default 20000; `0` stops writes) → `429 usage_research_daily_limit` |
| Storage ceiling | `USAGE_RESEARCH_STORAGE_CEILING_MB` (default 4096, at most 6144; `0` stops growth) → `429 usage_research_storage_full` |
| `retry-after` | On every `429`: seconds to the next UTC midnight |
| Success | `201 stored: "inserted"`, or `200 stored: "replaced"` for a re-send |
| Unavailable | `503 usage_research_unavailable`: no `DB`, a D1 error, or a lost race. Every limit fails closed and gives back its claims |

- **No duplicates.** The key is `(install_id, day)`. A byte-identical re-send
  is answered from one read and claims no budget.
- **Storage is the real bound.** The write cap alone allows about 116 GB in
  181 days. `usage_research_totals` keeps a running total of each report's
  bytes plus 256. Each growing write claims its growth first, then writes with
  a compare-and-swap on the row's `bytes`; a lost race gives back every claim.
  A lost refund only makes the total too high. To resync it:

  ```sql
  update usage_research_totals
  set bytes = (select coalesce(sum(bytes), 0) from usage_research_daily)
  where id = 1;
  ```

- **Capacity at the defaults** (Workers Paid: 10 GB per database, 5 GB
  included): 4 GB ÷ (10 KB × 180 days) ≈ 2,300 daily-active installs. Past it,
  new reports get `storage_full` and each day becomes a sample. To get more
  room, lower the retention, raise the ceiling (to 6,144) or export the data.
  An accepted write is about five rows written. On the Free plan, lower all
  three vars first.
- **Cleanup.** The minute cron deletes up to 500 reports older than
  `USAGE_RESEARCH_RETENTION_DAYS` (default 180, never below 9, so a backfill
  never re-inserts swept days), prunes fleet rows older than seven days, and
  deletes ended per-caller rows. Each cleanup has its own guard
  (`scheduled_cleanup_failed`).
- **Privacy.** Rows hold no user id, IP or token. Per-caller rows hold a
  SHA-256 of `day + address` and go when the day ends. The log line
  (`usage_research_upload`) carries the outcome, status, reason and byte count
  only.
- **Limits.** Edit a var in `wrangler.jsonc` under both `vars` and
  `env.production.vars`, then deploy. A dashboard edit is lost on the next
  deploy. A bad value means the default.
- **Queries** need `--remote` (and `--env production` with the `DB` name):

  ```sh
  npx wrangler d1 execute DB --remote --env production \
    --command "SELECT day, count(*) AS reports, sum(bytes) AS bytes FROM usage_research_daily GROUP BY day ORDER BY day"
  npx wrangler d1 export DB --remote --env production \
    --table usage_research_daily --output usage-research.sql
  ```

- **Migration** `0012_usage_research.sql` applies before the deploy (see
  [Cloudflare deployment](#cloudflare-deployment)). Without it this route
  answers `503` and nothing else breaks.

## Model registry

`GET /router/registry` serves one snapshot of public model data to signed-in
ADE machines. ADE's model router reads it to rate each route (harness × model
× effort). The Worker builds a new snapshot once a day.

The contract is `apps/desktop/src/shared/routerRegistry.ts`, which the desktop
app and this Worker both import. It names each field and its units.

| | |
|---|---|
| Method | `GET` or `HEAD`, else `405`. No CORS: only the ADE brain calls it |
| Auth | An account bearer, as `/account/machines`. `401` without one; `503` with no Clerk configuration |
| Success | `200` with the newest `ModelRegistrySnapshot`, an `ETag`, `Cache-Control: private, max-age=3600` |
| Revalidation | A matching `If-None-Match` is `304`, from the stored ETag only |
| Unavailable | `503 model_registry_unavailable`: no snapshot yet, no `DB`, or a D1 error |

**A snapshot holds:**

- `models`: every Artificial Analysis model variant, one per effort level,
  with its index, evals, cost, speed, prices and an optional profile.
  `profile` says where the data came from: `record`, `leaderboard`, or
  `carried` (no current page lists it; the deprecated models).
  `timeToFirstTokenSeconds` includes hidden reasoning for a model that does
  not stream it.
- `agents`: every Coding Agent Index row (harness × model). `modelSlug` names
  a variant only on an exact name match or the row's `hostModelSlug`; pairs
  and unknown names are `null`, never guessed.
- `media` remains an empty array for older clients. New snapshots drop
  cached speech scores and their optional source status.
- `prices`: models.dev per-token prices for each channel in
  `MODEL_REGISTRY_PRICE_CHANNELS`, with context tiers. It keeps the models a
  channel stopped selling.
- `listings` gives `GET /cloud/models` model names for OpenCode Go, OpenCode
  Zen and GitHub Copilot. OpenCode also uses the listed effort levels. Copilot
  relies on the signed-in SDK for effort levels and account availability.
  Listings exclude deprecated and alpha models and include beta models.
  An empty channel clears its list.
- `sources` records the last read and outcome for Artificial Analysis and
  models.dev.

**Rules:**

- **Compatibility.** Every field past the first schema is optional, and
  `schemaVersion` stays 1. Bump `MODEL_REGISTRY_SCHEMA_VERSION` only for a
  change an older desktop would misread: it refuses any other version.
- **Sources.** The Worker reads up to three Artificial Analysis pages per
  refresh with the user agent `DAEX model registry (+https://daex.dev)`.
  It gets variants and families from `/leaderboards/models`, detailed profiles
  from one model page and harness scores from `/agents/coding-agents`. It
  reads prices and Cloud listings from `https://models.dev/api.json`.
  Displays of benchmark data carry `MODEL_REGISTRY_AA_ATTRIBUTION`.
- **Terms.** Artificial Analysis terms restrict automated collection; the
  owner accepted this risk. Set `MODEL_REGISTRY_REFRESH=0` to stop collection
  at once. Serving continues from stored snapshots.
- **Cadence.** The minute cron refreshes when the newest snapshot is 24 hours
  old, or has no `listings`. A one-row claim (`model_registry_refresh_claim`,
  15 minutes) stops two refreshes at once. A refresh that stores nothing, or
  stores a snapshot that still has no `listings`, waits ten minutes, doubling
  per failure up to 24 hours (`failures`).
- **Failure isolation.** A source that fails (HTTP error, fewer than 100
  variants, no agent rows, bad JSON, no channel) keeps its previous data with
  `ok: false` and the reason. If the agent page fails, the new model data
  still applies. With no previous model data, the first snapshot requires
  enough Artificial Analysis variants. Later refreshes can update prices and
  listings even when those pages fail. If both sources fail, nothing is
  stored. The `model_registry_refresh` log includes counts and any
  `artificialAnalysisError` or `modelsDevError`. A partial refresh counts
  as the day's refresh.
- **Size.** The Worker refuses snapshots over 1.9 MB
  (D1's row cap is 2 MB). Seven are kept. `limits.cpu_ms` stays unset.
- **Migration** `0013_model_registry.sql`. Until the first refresh (at most a
  minute after a deploy with `MODEL_REGISTRY_REFRESH` on), the route answers
  `503`. To look at the store:

  ```sh
  npx wrangler d1 execute DB --remote --env production --command \
    "SELECT id, generated_at, bytes, etag FROM model_registry_snapshots ORDER BY id DESC"
  ```

## Apple Music developer tokens

`GET /music/developer-token` returns `{ token, expiresAt }` (ms) to a signed-in
ADE caller (the registry's bearer check, GET only, no CORS,
`cache-control: no-store`).

- The token is an ES256 JWT (`kid: MUSICKIT_KEY_ID`, `iss: MUSICKIT_TEAM_ID`),
  lifetime `MUSICKIT_TOKEN_TTL_SECONDS` (default 30 days, at most six months).
- One token per isolate is reused until it has under seven days left, because
  a desktop player keeps the token it started with. The token is public by
  design; the key is not.
- The key is the secret `MUSICKIT_PRIVATE_KEY` (the `.p8` PEM text). Without a
  valid key the route answers 503 `music_unavailable`, and the desktop Music
  tab says it is unavailable. The deploy preflight does not require it.
- Logs: `music_developer_token_request` with status, reason and duration,
  never the token.

```bash
cd apps/account-directory
wrangler secret put MUSICKIT_PRIVATE_KEY < "<path to AuthKey_….p8>"
wrangler secret put MUSICKIT_PRIVATE_KEY --env production < "<path to AuthKey_….p8>"
```

## Latest ADE releases

`GET /releases/latest` returns `{ stable, beta }`: the newest published ADE
build on each track. When `DB` is bound, it resolves the signed-in account's
rollout ring (`update_rings`, `rollout_halts`, `revoked_releases`) first and
falls back per track to the desktop's own reader
(`apps/desktop/src/shared/latestByTrack.ts`) over the GitHub release manifests
(`release-manifest.json` of the latest stable release, and `beta.json` on the
`beta-feed` release) when no ring pin exists. A track takes only a build of
that track.

- The phone and ADE Web use it for "Update & restart" on another machine,
  because a browser cannot read GitHub's release downloads itself.
- It takes the account bearer, answers GET only, allows the web client's exact
  origin, and always responds with `Cache-Control: private, no-store` and
  `Vary: Authorization` so per-account rings never bleed through shared caches.
- Each isolate reuses one GitHub fallback read for ten minutes when no D1 pin
  exists. A track whose manifest fails keeps its last value (null until it has
  one). The isolate keeps only the settled answer and the time it was read,
  never an in-flight read, so no request waits on I/O another request started.
- Path and shape: `src/latestReleasesContract.ts`.

## Staged update rollout rings and kill switch

App-agnostic Traffic Cop control plane (`src/updates/`, DAEX host adapter in
`src/daexUpdatesHost.ts`, migrations `0112_update_rollout_rings.sql` and
`0153_account_update_install_timing.sql`) for
per-account staged rollouts (`founder` → `friends` → `default`), account-wide
Beta/Stable alignment (`account_update_tracks`), and instant halts/revocations
for both Beta and Stable without waiting on GitHub CDN caching.

| Route | Auth | What it does |
| --- | --- | --- |
| `GET/HEAD /updates/feed/:track/:filename` | Optional account bearer | Serves electron-updater YAML (`latest-mac.yml`, `latest.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`) or JSON (`release-manifest.json`, `beta.json`) from D1 for the caller's ring (`default` when `Authorization` is omitted; invalid/expired tokens answer `401`), falling back to GitHub with absolutized asset URLs when unpinned. `503 rollout_halted` on halt, `410 release_revoked` on revocation. |
| `GET /updates/manifest` | Optional account bearer | Structured JSON policy + manifest for `(appId, track, platform)` (`default` when `Authorization` is omitted; invalid/expired tokens answer `401`), plus a signed-in `layerOffer` on `darwin` / `win32` from the answering pin: a named ring's own pin, or the `default` pin (unassigned accounts, and named rings that fall back to `default`) for accounts whose stable SHA-256 bucket (`<appId>:<track>:layer-rollout:<userId>` mod 100) is under the track's `layerRolloutPercent` (100 on beta, 0 on stable unless set). Always `null` for signed-out callers, the upstream feed, halts, and revocations. |
| `GET /updates/policy` | Required account bearer | Account's canonical `track`, `installTiming` (null until the person picks one), `ring`, `halted`, `revokedVersions`, and `effectiveTargets`. |
| `PUT /updates/track` | Required account bearer | Sets the account's canonical `account_update_tracks` (`stable` or `beta`). |
| `PUT /updates/install-timing` | Required account bearer | Sets when a downloaded update installs on the account's computers (`account_update_install_timing`): `when-idle`, `when-ready` or `manual`. |
| `GET /updates/admin/{status,pinned-tags}` | `CLOUD_OWNER_TOKEN` | Rollout overview and distinct pinned versions/tags (for CI prune protection). |
| `POST /updates/health` | Required account bearer + `x-ade-machine-key` of a registered machine | One machine's update health check-in (`healthy`, `rolled_back`, `failed`, closed `failureReason` slug). Deduplicated per machine; a failing check-in runs the auto-brake at once. |
| `GET /updates/admin/health?track=&version=` | `CLOUD_OWNER_TOKEN` | Unique-machine counts per ring and platform, top failure reasons, auto-brake status and promotion readiness (every version pinned on the track when `version` is omitted). |
| `GET /updates/admin/policy`, `POST /updates/admin/policy` | `CLOUD_OWNER_TOKEN` | Read or change a track's auto-brake / auto-promotion switches and thresholds. |
| `POST /updates/admin/evaluate-rollouts` | `CLOUD_OWNER_TOKEN` | One auto-brake + auto-promotion pass (`dryRun` defaults to `true`). |
| `POST /updates/admin/{assign-account,remove-account,pin-release,unpin-release,promote-ring,set-layer-offer,clear-layer-offer,sync-auto-ring,revoke,unrevoke,halt,resume}` | `CLOUD_OWNER_TOKEN` | Manage ring memberships, release pins, ring promotions, `darwin`/`win32` fast-layer offers on any ring (`--platform darwin\|win32 [--auto] [--only-if-auto]`), revocations, and halts (`scripts/release-tools/rollout-rings.mjs`). `sync-auto-ring` (what `beta.yml` runs for beta `default` and `founder`, and `release-sync-rings.yml` for stable `default`) moves a ring with a pin marked auto to a new release: its full-update pins and its auto layer offer in one batch, never backwards, keeping the auto marks. `promote-ring` carries the source pins' layer offers onto target pins marked auto; `includeLayerOffers` (`--include-layers`) carries them onto every promoted pin, and `autoLayerOffer` (`--auto`) marks those pins so later manual and automatic promotions carry them too. Friends get canary protection and fast layers with one setup step, even before `friends` has a pin: `promote-ring beta founder friends --include-layers --auto`. Beta `default` takes offers like any ring: once it is pinned, `set-layer-offer beta default <v> --auto` graduates every signed-in Beta account with no ring of its own (and named rings that fall back to `default` for a platform) to fast layers; `clear-layer-offer beta default --no-auto`, `revoke <v>` or `halt --track beta` each turn them off in one command. Stable `default` takes offers too, but serves them only to `policy --track stable --layer-percent N` of signed-in accounts (0 by default; `POST /updates/admin/policy` `layerRolloutPercent`); publishing a Stable release runs `release-sync-rings.yml` (`sync-auto-ring stable default <V>`). |

- **Caching invariant:** Authenticated responses always set
  `Cache-Control: private, no-store` + `Vary: Authorization`, and ring-resolved
  data is always read fresh from D1 (shared isolate caches are used only for
  public unpinned GitHub fallback reads on `/releases/latest` and global
  unauthenticated `/client/minimum` reads).
- **Public upstream cache** (`src/updates/upstreamFeedCache.ts`): unpinned
  GitHub feed and manifest files are kept by URL, as public data only, in the
  isolate (2 minutes fresh) and the colo's Cache API (up to 6 hours). A GitHub
  `429`, `5xx` or timeout serves the last good (`2xx`) copy and rests that URL
  for a jittered 30 s–5 min, never shorter than GitHub's `Retry-After` (up to
  an hour). A `429`'s rest is shared through the colo's Cache API, so a new
  isolate does not ask again, and one URL's `429` is reported once an hour per
  colo; other failures rest only the isolate that saw them. A kept `404`
  answers only while fresh. Revocations,
  halts and the account's ring are checked against the kept body on every
  read, so a revoked build is never served from the cache. With no copy, the
  feed answers `503 upstream_busy` with `Retry-After` for a `429` and while
  the URL rests after one (a `5xx` or a timeout stays `502
  upstream_unavailable`), and `/updates/manifest` answers an empty manifest.
  The `/releases/latest` reads (including the GitHub API fallback for an old
  Stable release) go through the same cache. Signed-out `/updates/*` and
  `/client/minimum` responses use `Cache-Control: no-store` +
  `Vary: Authorization` so instant kill switches apply immediately.
- **Health check-ins, auto-brake and auto-promotion** (migration
  `0120_update_health_rollout_policies.sql`, `src/updates/healthReports.ts`,
  `src/updates/rolloutGuard.ts`):
  - `update_health_reports` keeps one row per machine per
    `(app, track, version, platform)`; `machine_hash` is SHA-256 of
    `(app, account, machine key)` made on the server, and `ring_name` is the
    account's ring read on the server. Only machines the version was served
    to (`in_audience`: their ring's full-update pin or layer offer, or
    `default`'s when the ring pins nothing for the platform; when neither
    pins it, the version GitHub currently serves on that track; a late
    report counts while the version is still pinned somewhere and the ring
    has since moved past it) drive the brake and promotion; others show as `outsideAudience`. A crash-looping machine
    counts once. A failure sticks over a later `healthy` (which only sets `recovered`).
    `failure_reason` is a closed slug (anything else is stored as `other`);
    the wire lists live in `apps/desktop/src/shared/updateHealth.ts`. The
    version must belong to the reported track. The host only counts machines
    registered to the account (`machines`), and one account may touch 50 rows
    an hour (429 after). Rows not touched for 30 days are pruned (cron minute
    23, 500 a tick).
  - `update_rollout_policies` (per `(app, track)`) starts **observe-only**:
    `auto_brake_enabled = 0`, `auto_promote_enabled = 0`. Defaults: brake at
    `>= 2` failing accounts and `>= 10%` of the accounts that reported the
    version on one platform (distinct accounts, so one account cannot trip it
    by registering machines; `brake_founder_single_failure` trips on any
    failing machine of the owner-assigned founder ring). The same thresholds
    also apply to fast-layer check-ins alone, so at a partial
    `layer_rollout_percent` healthy full updates of that release cannot hide a
    layer-only failure. Promote `founder ->
    friends` at 2 healthy founder machines after a 2 h soak and `friends ->
    default` at 5 healthy friends machines after 6 h, with zero failing
    machines anywhere for that version.
  - **Auto-brake**: when on and tripped, revokes the version on that platform
    (`revoked_releases`, reason `auto_brake:<failing>/<total accounts>_failed_on_<platform>`)
    and records it in `update_auto_brakes`, in one batch. Only versions pinned
    in a ring of that track (`unpinned` otherwise); the cron sweeps every
    pinned version. Never twice for the same count; while revoked the ledger
    follows the count, so a revocation the owner removed (the brake's, or the
    owner's own, recorded as `owner_revoked:`) stays removed until a new
    account fails. Ledger rows are pruned with the check-ins. Observe mode reports
    `would_trip` and writes nothing.
  - **Auto-promotion** runs at cron minute 3 of every ten (only for policies
    with a switch on) and on `evaluate-rollouts`. It never promotes a halted,
    revoked or auto-braked version, never backwards, never into an unpinned
    `default` (that ring follows GitHub). Into `default` it copies only the
    platforms `default` already pins; into another ring the source must pin
    every platform the target pins (`platform_mismatch`). It goes through `promoteRing`
    (refusing if the source pin or a halt changed since the checks). A target
    pin marked `auto_layer_offer` takes the source pin's layer offer (checked
    inside the write, keeping the mark); every other pin's offer is cleared. The healthy count is
    across platforms; `healthyByPlatform` shows which ones were tested. Observe mode reports
    `ready_to_promote`.
  - Owner CLI: `rollout-rings.mjs health [version] [--track beta]`,
    `policy --track beta --auto-brake on --auto-promote on ...`
    (`--layer-percent 0..100` sets the default ring's fast-layer share), and
    `evaluate --track beta [--apply]`; `status` shows the policy and
    auto-brake alerts.
- **Fleet version telemetry:** Machine heartbeats (`POST /account/machines/register`)
  accept optional `runningVersion`, stored on `machines.running_version`.
- **DAEX Cloud safe return & `/booted` health:** `cloud/updates.ts` reads
  `account_update_tracks` first (falling back to the 30-day heartbeat heuristic
  when absent), allows Beta Cloud computers to return to Stable once Stable's
  version and `dbCompat` (`cloud_computer_update_meta`) catch up, and rolls
  back unhealthy `/booted` reports (`dbHealthy: false`) only when the previous
  image is compatible with the disk's recorded `db_compat_level`.

## Jev bonus

`POST /jev/systemone` answers a signed-in ADE caller's Jev question with ADE's
key (the registry's bearer check, POST only, no CORS,
`cache-control: no-store`). The brain sends it the same `{ state, questions }`
as to OpenCode's free Jev, but only once that day's free allowance is out.
The Worker forwards it to `https://api.typesafe.ai/v1/systemone` with
`JEV_MODEL` (default `jev-latest`) and answers unchanged, plus
`x-ade-jev-remaining`.

- Calls per account and UTC day follow the DAEX plan: Free 1,500, Plus 5,000,
  Pro 10,000, Max 15,000 (`JEV_BONUS_DAILY_LIMIT`, then `_PLUS`, `_PRO`,
  `_MAX`; a past-due plan counts as Free). Two fleet limits bound the bill
  whatever one account does: `JEV_BONUS_DAILY_GLOBAL_LIMIT` (500,000 calls) and
  `JEV_BONUS_DAILY_GLOBAL_TOKEN_LIMIT` (1,000,000,000 input tokens, about $42 a
  day at $0.042 a million). All counts are rows of `jev_bonus_days` (migration
  `0015`, one capped upsert per call). Over a cap: 429 `jev_bonus_exhausted`
  with `retry-after` at the next UTC midnight.
- Images are off unless the request says `TypeSafe-Danger-Zone-Images: true`:
  JSON `assets` with base64, or multipart. At most 4 PNG or JPEG images and
  8 references to them, `JEV_BONUS_MAX_IMAGE_BODY_BYTES` for the body (512 KB).
  The Worker checks each image's first bytes and never stores or logs one.
- A call TypeSafe did not answer gives its slot back. TypeSafe's 429 passes
  through; its 402 (ADE's spend cap) becomes the same 429; a refused key
  answers 503; a refused request (400, 413, 422 or 451) answers 400, so the brain's
  bonus breaker stays closed and the Worker opens no Sentry issue (the brain
  still logs `jev.key_call_failed` once a day). The cron sweeps rows older than a week.
- The key is the secret `JEV_API_KEY` (`wrangler secret put JEV_API_KEY`,
  also with `--env production`). Without it the route answers 503
  `jev_unavailable`, and the brain uses its built-in rules.
- Logs: `jev_bonus_request` with status, reason, TypeSafe's status, token
  counts, plan, mode and duration, never the question, image or answer. PostHog
  gets `ade_jev_bonus`: each refusal once per account, reason and hour, and one
  answered call in 100 (`sample_weight`). Failures ADE must fix are Sentry
  issues, one per reason.

## ADE Cloud timed wakes, event wakes and pull request wakes

A sleeping ADE Cloud computer is frozen, so its timers (a chat's scheduled
wake-up, an automation's cron) can't fire there.

**Timed wakes** (`src/cloudWake.ts`, `cloud_wakes`). Before its ADE lets it
sleep, the computer sends its next time, and the minute cron wakes it two
minutes early (a DAEX Cloud Mac four minutes early, for its boot). On the
Free plan the wake is not use: the idle cleanup keeps its clock from before it
(`src/cloud/timerIdle.ts`, `cloud_timer_idle`).

- `PUT /cloud/wake` `{instanceId, url, at}` (account bearer) records the
  computer's one row. A Linux computer's `url` must be its own
  `https://<slug>.agent37.app` origin. A Mac sends no `url` (stored as
  `""`), and only while the Mac switch lets the account reach its Macs (else
  409 `computer_unavailable`); a Mac with a `url`, or a Linux computer
  without one, is 400. `at` is within 32 days; 50 computers per account at
  most. The answer's `wakeAt` is when the cron wakes it.
  `DELETE /cloud/wake` `{instanceId}` forgets it.
- Linux: the cron sends a plain GET to `url`. Any answer, a 502 too, wakes
  the computer, so this path needs no Agent 37 key. The row reads `waking` at
  once (`cloud.timed_wake_recorded`). A woken row goes; one that didn't
  answer is retried each minute for 30 minutes.
- Mac: the cron starts it through the computer provider (`macTimedWake` in
  `routes.ts`), with the checks of an event wake: account block, credits,
  the awake cap, a delete that holds it, and the Mac switch. A refusal that
  can't pass (no credits, blocked, hidden, deleted) drops the row at once
  (`gave_up_refused` in the power log); a failure or the awake cap is
  retried each minute for 30 minutes.

**Event wakes** (`src/cloud/eventWakes.ts`, migrations `0040`, `0069`):

- `PUT /cloud/instances/:id/event-wakes {topics}` replaces the computer's
  topics: at most 20, each `linear-org:<id>`, `linear-account:<id>` or
  `hooks-account:<id>`. An account topic must name the caller's own user id
  (else 400). `[]` clears it. Another account's computer answers 404.
- A `linear-org:<id>` topic is kept only for the workspace of the lane's own
  Linear connection: the project's vault item (`repo:<lane origin>`), read
  with the caller's bearer and asked Linear for `organization { id }`. A
  workspace that matched is kept for 7 days per project in
  `cloud_linear_orgs`, so a rest save does not ask Linear again. Any other
  workspace is left out, and so is one that can't be checked now (the vault
  or Linear didn't answer), except one this computer already listens to. The
  rest of the list is stored, and the request answers 409
  `linear_workspace_unchecked`, so the computer sends the list again at its
  next rest instead of recording it as sent.
- `POST /cloud/internal/event-wake {topic}` comes from the webhook relay with
  `x-ade-event-wake-secret` (`CLOUD_EVENT_WAKE_SECRET`, constant-time, before
  auth; unset 503, wrong 404). It reads at most 20 listeners: each account's
  newest first, then each one's next, so one account's many computers can't
  push another's out. It skips awake computers and ones the idle cleanup
  claimed in the last 20 minutes, wakes each at most once in 5 minutes under
  the normal wake checks, and answers `{subscribed, woken}`.

**Pull request wakes** (`src/cloud/prWakes.ts`, migration `0095`,
`cloud_pr_wakes`, `cloud_pr_wake_state` and `cloud_pr_wake_limits`). A resting computer (Linux or Mac) with a pull request it
waits on (`daex prs watch`, `daex prs ship`) is not woken every few minutes
to poll GitHub. The server reads the pull request for it instead.

- `PUT /cloud/instances/:id/pr-wakes {watches}` replaces the computer's list:
  at most 20, each `{repoOwner, repoName, prNumber, headSha?, updatedAt?,
  checksPending?}`. `[]` clears it. Another account's computer answers 404.
  The answer is `{watches, serverWatched}`: `serverWatched: false` means the
  account has no usable GitHub App sign-in, or one of the pull requests is
  one the sign-in can't read, and the computer keeps its own timed wake. A
  pull request sent again with the same head and update time keeps the
  server's ETags and check results, unless the computer says its checks run
  again (`checksPending: true`) after the server read them done or no longer
  running: a rerun on the same head, read again from scratch so its end wakes
  the computer. One the sign-in couldn't read stays so, as the write finds
  it (a tick that marked it after the send's read keeps its mark). The rows
  and the answer are what one batch left: a send that races the computer's
  delete writes nothing and answers 404.
- The minute cron reads due rows of sleeping or stopped computers (100 a
  tick: each account's oldest first, then each one's next, so one account
  can't crowd out another; after 30 s a tick starts no new row, and a row
  already being read finishes), with the account's GitHub App token
  (`serveToken`). Three reads each, all with `If-None-Match`, so an
  unchanged pull request is 304s that use no rate limit:
  `GET /repos/:o/:r/pulls/:n`, `GET /repos/:o/:r/commits/:head/check-runs`
  (every page up to 5, 500 runs, each page with its own ETag) and
  `GET /repos/:o/:r/commits/:head/status` (CI that reports commit statuses;
  every page up to 5 as well, 500 statuses). Check runs and statuses are one
  set of checks: when one changed and the other answered 304, the other is
  read again whole. A later page that fails keeps the last whole read as the
  baseline; nothing is written from part of a set.
- It wakes the computer (`eventWakeComputer`, reason `pr_wake`) for a new
  head, a newer `updated_at`, a close or merge, all checks done, or a check
  failed that hadn't (by name, `run:<name>` or `status:<context>`, so one
  check recovering while another fails still counts). A check that only
  moves on does not wake it. On the first read, checks the computer said
  were pending at rest (`checksPending: true`) that are now done or failed
  wake it at once. More than 500 check runs on a head are never read as all
  done. One wake per computer per 90 s from the claim's own time, claimed in one upsert on
  `cloud_pr_wake_state` (a new list never resets it), and only while the row
  read is still the computer's latest send. A wake that failed, met the awake
  cap, met an idle cleanup's delete claim, or lost the claim to an
  overlapping tick keeps the change and tries again after that; a refusal
  (the provider's 4xx, a failed computer, no credits) does not.
- A pull request the sign-in can't read (404, 410, a redirect for a moved
  repository, 401 or 403, or an account with no usable sign-in) is marked
  `unreadable` and read again hourly, and the computer is woken once when
  that starts: it reads the pull request with its own `gh` (dropping it if
  it is gone), and its next send answers `serverWatched: false`. A rate limit
  (429, or 403 with no requests left) holds every row of the account until
  GitHub's time (`Retry-After` counted from the answer, or
  `x-ratelimit-reset`; at least a minute, at most 2 hours), kept per account
  in `cloud_pr_wake_limits` so a pull request or head sent during the wait
  waits too (dropped once it passes, and on the account's deletion or
  block). A row the computer hasn't sent again in 30 days is dropped.
  A computer with an open pull request row sent within those 30 days is not
  idle (`idleCleanup.ts`). The token and the
  repository names are never logged.

## ADE Cloud account

The server holds the provider key and owns every ADE Cloud computer
(`src/cloud/`, migration `0018_cloud_account.sql`, secret `AGENT37_API_KEY`).
`src/cloud/contract.ts` lists the routes and shapes. Every route takes the
account bearer. The plan rules, hours, disk and cleanups are in
[ADE Cloud](../../docs/features/ade-cloud/README.md).

| Route | What it does |
| --- | --- |
| `GET /cloud/access` | `{ enabled }`; a blocked account gets `{ enabled: false, readOnly: true, reason }` |
| `GET /cloud/account` | Plan, hours, disk, billing notice, `blocked` |
| `GET/POST /cloud/instances` | The account's computers (`idleSaving` while an idle save runs; a 5-second Cache API copy of Agent 37's list, keyed by the server's environment and skipped after a change of the account's rows; the account's Macs come from the rows the list already read, with no read of its own), or a create |
| `POST /cloud/instances/:id/<action>` | `sleep`, `idle` (the brain asks to sleep; `{backupReportId}` rests it with that lane backup report), `start` (every wake is use; none at 0 hours), `stop`, `update`, `booted`, `keep`, `resize`, `fork`, `exec`, `disk-usage`, `cpu-report`, `backups`, `signed-url`, `public-ports`, `sign-ins`, and `use` (a person's use during the idle save, `last_active_at`; 409 `computer_deleting` once the delete runs). `PUT` `auto-sleep`, `name`, `metadata` |
| `GET /cloud/instances/:id/update-check` | Whether the computer is behind its channel's image |
| `PUT /cloud/instances/:id/event-wakes`, `PUT /cloud/instances/:id/pr-wakes`, `PUT/DELETE /cloud/wake` | [Timed wakes, event wakes and pull request wakes](#ade-cloud-timed-wakes-event-wakes-and-pull-request-wakes) |
| `/cloud/instances/:id/messages…`, `/cloud/chats…`, `/cloud/sessions…`, `/cloud/git…`, `/cloud/mentions…`, `/cloud/capsules…`, `/cloud/backups…`, `/cloud/projects/overview` | [Saved copies](#saved-chats-and-other-saved-copies) and [the queue](#the-message-queue-of-an-existing-chat-or-cli) |
| `/cloud/launches…`, `/cloud/sign-ins…`, `/cloud/models` | [Launches](#launches-from-the-web-and-the-phone) |
| `POST /cloud/billing/{checkout,portal,extra-hours,plan-cleanup,free-unlock}` | [Payments](#payments) |
| `GET /cloud/referrals`, `POST /cloud/referrals/redeem` | Referral summary and code redeem: a friend's invite or a promo code, one per account (entering the code the account already has answers `accepted` and writes nothing) |
| `GET /cloud/lanes/without-computer`, `POST /cloud/projects/computers/delete`, `/cloud/automations…` | Kept lanes, a project's computers (with `dryRun`), automations whose home is ADE Cloud |
| `POST /cloud/lanes/archived/:lane`, `POST /cloud/runner-chat/archived` (`laneArchive.ts`), `GET /cloud/lanes/deleted`, `POST …/:lane/restore`, `DELETE …/:lane` (`deletedLanes.ts`) | Archive a lane whose computer rests (409 `computer_awake` else) and what its chats borrowed; the 30-day undo of deleted lanes |

- `cloud_computers` records each computer's owner. A call for another
  account's or an unknown instance id is 404. D1 allows 100 columns in a table
  and it has 99, so a new fact about a DAEX Cloud Mac goes in `cloud_macs`
  (one row for each Mac, `computer_id` = `instance_id`, deleted with it).
- Every wake, start, send and create refusal is `{ code, message }` from
  `CLOUD_REFUSAL_CODES`. Clients show `message`. `computer_limit` adds
  `CloudComputerLimitDetail` (`planId`, `limit`, `total`, `lanes`,
  `nextPlan`) flat on the error.
- A create ignores the client's template and uses the channel's image in
  `cloud_settings` (an exact `ade@N`). Sizes are those in
  `src/cloud/plans.ts` (`askedSize`; a `legacy` one is refused, except for a lane kept without the computer that had it); disk is 4 GB on create (or the repository's
  remembered setup disk), and grows to the size's `diskMaxGb`; no extra disk
  is sold (Pricing v2). A Free account's computers hold 60 GB together, asleep
  or not (`FREE_PLAN_DISK_GB`): a create, a copy or a grow past it is 403
  `disk_limit` with the reason `plan_disk`, checked in the same write that takes
  the disk. What the account has already stays, and a move goes (it replaces its
  computer's disk). Paid and gifted plans, `past_due` included, have no such
  limit. Each plan allows a
  number of computers (`computerLimit`: Free 2, Plus 3, Pro 10, Max 20);
  asleep ones count. `reserveComputer` counts them in its one conditional
  insert (pending reservations until they time out; a move's pair once), so
  concurrent creates can't pass the limit; past it, 403 `computer_limit`. A
  move's own count leaves its source out, so a move at the limit goes; another
  running move's source counts (it can outlive its move), so two moves at once
  can't leave the account over, and an account over its plan gets
  `over_plan_limits` for a move as for a create. About 25 may be awake at once
  (`AWAKE_COMPUTER_CAP`).
- A resize, a disk grow or an update, the computer's own too, answers 409
  `computer_busy` while its computer moves (either end) or is part of a server job
  (`computerJobBusy`); a move doesn't start on such a computer, nor beside an
  update, a resize or a delete (`moveCollision`). A person's delete of a
  computer in a server's move or copy, and its sleep or stop in a move, answer
  the same 409 (`serverJobHolds`). What fits a move to a
  smaller disk, how its copy is checked and who pays meanwhile:
  [the feature doc](../../docs/features/ade-cloud/README.md), "Size change".
- An outside agent (ADE MCP: lane metadata `ade_made_by_agent: "mcp"`, a
  launch's `madeBy.agent: "mcp"`, or `origin: "mcp"` on a copy, move, start or
  sent message) on the free plan (`past_due` included) is refused with 403
  `outside_agent_free_plan`.
- Every delete writes `cloud_delete_log` (after it reads the provider's
  history); every power change writes `cloud_power_log`.

**The minute cron:**

- It reads the provider's list once when a computer exists, and writes only on
  change. Hours settle when an awake stretch ends; live hours add the open
  stretches. Hours are integer thousandths of a Medium-hour, and a Small
  computer uses none (`usesHours`; migration `0052_pricing_v2.sql` converted
  the stored numbers from Small-hours). Free accounts
  reset on the 1st UTC; paid accounts follow Stripe's `period_end`
  (`applyCloudPlanChange` is the one place a plan changes).
- At 0 hours with extra hours off, it runs
  `ade cloud prepare-stop --timeout 40 --json` on each awake computer that
  uses hours (every computer on an account with no free plan:
  `free_refused_at` or `free_github_hold`; Small keeps running otherwise) (it
  stops the agents and saves the chats and each lane's backup), then stops
  it (409 retries; 400 is cold storage and stays). When that save's report
  is current, the computer rests with it (`backup_rest_at`). Every start and
  create of a size that uses hours is refused; no wake is free. Those
  computers' timed wakes are dropped; Small's stay.
- It sleeps an awake computer with no check-in for 10 minutes.
- Daily after 02:00 UTC, it reads the provider's `awake_minutes` for each
  computer-day and charges only the minutes that nothing explains: more than
  the day's own meter plus its free time, rounded up to whole minutes, plus
  one minute for each awake stretch past the first (the provider rounds up;
  the rounding never goes on the bill). A day the provider bills less than the
  meter counted is given back. It alerts the owner to unexplained minutes. Every 10
  minutes it checks the wallet (`$15` floor, top-up) and the provider's awake
  limit (80%).

**Email** (`src/cloud/email.ts`) goes through Resend (`RESEND_API_KEY`) to the
address from Clerk (`CLERK_SECRET_KEY`); owner alerts go to
`CLOUD_ALERT_EMAIL`. A skipped email logs `cloud.email_skipped` (warn) with
`no_resend_key`, `no_clerk_key`, `no_recipient` or `no_alert_address`. A Clerk
that refuses or fails is a failed send (`cloud.email_failed`, reason
`address_unavailable`), never an account with no address. No
email log line has the subject or a lane name. Cloud notices, the new-device
email, the welcome email and lifecycle emails never go to an address at
`example.com`, `example.net` or `example.org` (`isExampleAddress`): those are
test and smoke accounts, and Resend refuses them with a 422
(`cloud.email_skipped`, reason `example_address`, at info). A lane share invite
still tries the address the giver typed, and fails on Resend's refusal. When Resend refuses
a send, the line (`cloud.email_refused`, `lane_share.email_refused`,
`welcome_email.refused`, `lifecycle_email.refused`,
`cloud.new_device_email_refused`) carries Resend's error name and message
(`resendError`, `resendMessage`, `readResendRefusal`), with every address in the
message replaced by `<address>`; the Sentry warnings carry them as extra data.

**The day's emails** (`src/cloud/resendBudget.ts`). Resend's free plan sends 100
emails a UTC day for everything together, then refuses until midnight UTC. Every
email goes through `postToResend` (`src/cloud/email.ts`), which keeps the day's
count in `cloud_settings` (`resend_day`: `x-resend-daily-quota`, free plan only)
and the month's count in `cloud_settings` (`resend_month`:
`x-resend-monthly-quota`). On a paid Resend plan, `resend_day` is removed on the
first send, lifting the daily soft cap automatically; `RESEND_MONTHLY_QUOTA`
(default `50000`, `"off"` disables monthly soft holds) alerts the owner once at
80% and 95%, holds welcome/lifecycle campaigns at 90%, and reserves the final 2%
(up to 1,000 emails) exclusively for owner alerts, security (`new_device`),
billing, and credits notices. On Free, the welcome email and lifecycle campaigns
wait until the next UTC day once the count reaches `resend_daily_soft_cap`
(start: 50; `off` lifts it) or once Resend says the quota is spent, and idle
cleanup skips retries while the quota is spent. The wait spends no try
(`welcome_email.waiting`, `lifecycle_email.waiting`, warn, with the reason); a
row still ends as stale two days past due, and a campaign with a time window can
miss it. The owner's campaign send answers 503 `emails_paused`, or stops on the
way with `paused`: the
same page is the next one, and a list's accounts it didn't reach are
`retry_later`. Every other email (new device, credits, billing,
deletion warnings, invites, owner alerts) is always tried. A used-up quota is one
Sentry warning a UTC day, `cloud.email_quota_spent`, in place of each sender's
own. An email Resend takes later the same day ends that wait (its new day can
start a moment after DAEX's). A paid plan's answers have no daily count: the
first one clears the row, so the cap holds nothing there.

A credits warning (80%, 95%, out) that failed is due again, at most 4 more tries
an hour for one account (`cloud.hours_warning_not_sent`). Its `warned_*_at` stays
set, negated, so credits that come back still restart the idle clock, and every
try has that time in its idempotency key: one warning is one email. The owner's ten-minute
alert is tried at the next check (`cloud.owner_alert_not_sent`).

**The day-2 getting-started email** (`src/welcomeEmail.ts`, migration
`0053_welcome_emails.sql`). Clerk's `user.created` webhook writes one
`welcome_emails` row per new account (none for an internal one), due a day
after sign-up. At minute 4 of every ten the cron sends up to 20 due rows:
`start` when the account has no machine in the directory and no ADE Cloud
computer (two ways in: ADE in the browser on ADE Cloud, free with unlimited
Small computers, or the desktop app), `first_chat` (steps 1 and 2
shown done) when it has either. A row ends once, as `sent`,
`failed`, or `skipped_*`. A Clerk or Resend answer a later try can change
(Clerk unreachable or not 404; Resend 401, 403, 429 or 5xx) frees the claim
for the next run, up to three tries (a used-up quota spends none, see above); another Resend 4xx fails at once, and
Resend's 409 (the same idempotency key after a lost answer) counts as sent.
Each retry and each `failed` is a Sentry warning (`welcome_email.retrying`,
`welcome_email.failed`: the closed code as a tag, Resend's refusal as extra
data). The skips are `opted_out`,
`no_account` (Clerk's 404), `internal` (flagged since sign-up), `no_address`
(none, or an `example.com` one), or
`stale` (more than two days past due, so a late webhook never says
"yesterday" a week later). A claim keeps overlapping ticks from both sending,
and Resend's `Idempotency-Key` is the row's. A sent email is one
`ade_welcome_email_sent` PostHog event; its links carry
`utm_campaign=welcome_day2`. Every email has an unsubscribe link and the
RFC 8058 one-click headers: `GET /email/unsubscribe?u=&t=` shows a button and
only `POST` writes `email_opt_outs`; `t` is an HMAC of the user id under a key
derived from `CLOUD_CHAT_MASTER_KEY`. `user.deleted` removes both rows. It
needs `RESEND_API_KEY`, `CLERK_SECRET_KEY`, `CLOUD_CHAT_MASTER_KEY` (without
it a link could be forged from the development constant, so the unsubscribe
route answers 503 too) and `BILLING_RETURN_ORIGIN`; without one, due rows
wait (`welcome_email.waiting`, warn) and later end as stale. `WELCOME_EMAILS=0` stops sends. Log lines carry the outcome and the
variant only.

### The ADE Cloud iPhone

An iOS Simulator in the cloud, one per account, run by NoMac or Revyl and
driven from any machine with `ade apple` (`src/cloud/phones.ts` for the rows,
credits, access and routes; one provider record each in `phoneNomac.ts` and
`phoneRevyl.ts` behind `phoneProvider.ts`; which provider (lock, router,
failover) in `phoneRoute.ts`; Revyl's viewer page in
`phoneViewerPage.ts`; the owner's beta list in `phoneBeta.ts`; migrations `0047_cloud_phone_beta.sql`,
`0048_cloud_phone_usage.sql` and `0057_cloud_phone_provider.sql`, shapes in
`contract.ts`). The owner sets each beta email to `nomac` or `revyl` (a lock:
only that provider, never a fallback; refused when it can't start or lacks
what the command needs) or `both` (the router: `CLOUD_PHONE_PROVIDER` first,
default NoMac, then the other, keeping providers that can start, that the
client lists in the start's `providers`, and that have every ability in the
start's `needs`; a failed start moves on). Revyl starts phones only with the
owner's switch `CLOUD_PHONE_REVYL=on`. Each phone row keeps the provider it
started on, and a Revyl phone is still read and stopped with the switch off.
No answer names a provider; what differs is `abilities`. Without a tester's
pick, a start that needs what only Revyl does goes to Revyl on every plan.
When NoMac has no phone free, a paid plan's start falls back to Revyl and a
free plan's answers 503 `phone_busy` with the paid plans' line. Only credits
bound the phones: no plan has a limit of its own on Revyl. The daily cost report lists paid iPhone minutes and Revyl's share. Who may use it is the
var `CLOUD_PHONE_ACCESS`: `beta` (the default: only accounts the owner adds;
everyone else reads `off`, and a start answers 403 `phone_not_on_account`),
`all`, or `off`. `CLOUD_PHONES_PAUSED=1` refuses
new phones (503 `phone_paused`) while running ones finish. The feature doc is
[`docs/features/apple-device/ade-cloud-iphone.md`](../../docs/features/apple-device/ade-cloud-iphone.md).

- `GET /cloud/phone` answers `CloudPhoneState`: `access` (`on` or `off`; older
  servers sent `soon`),
  `minutes` (what the credits run the phone for this period: `left`, `used`), the live `phone`, and `abilities` (the live phone's,
  or what a new one could have). `POST /cloud/phone`
  `{ device?, providers?, needs? }` starts the account's phone (or answers its live one).
  `providers` lists the providers the client drives (`["nomac", "revyl"]`);
  a client that sends none (older brains) only ever gets NoMac. A NoMac phone
  comes with a token for that phone (sent again, a fresh one); a Revyl phone's
  token is empty, and the brain calls it through `POST /cloud/phone/call`.
  409 `phone_lacks` when the live phone lacks a need, `phone_cant` when no
  allowed phone has it, `phone_starting` while another start of the account
  runs. 503 `phone_unavailable` while a live phone can't be read, and while a
  start whose answer was lost (a timeout, a 5xx) may still be bringing a phone
  up at a provider this start can't use: for 15 minutes the next starts go to
  that provider alone, which finds the phone (`heldToUnsureStart`).
  `DELETE /cloud/phone` stops it.
- `POST /cloud/phone/view` `{ control? }` answers a view link for it: NoMac's
  page (signed for the account when `NOMAC_EMBED_SECRET` is set), or for a
  Revyl phone `GET /cloud/phone/viewer` (no sign-in; the page is static) with
  the stream and input links after `#`.
- `POST /cloud/phone/call` `{ action, body?, query? }` (Revyl phones only, which
  have no per-phone token): one call to the account's live phone, Revyl's answer
  passed back as it is. `proxy.<name>` is an allowlisted device call;
  `build.upload_url|start|status|logs|cancel|install` build the brain's packed source
  (an Xcode project or an Expo app, `expo: true`; or a prebuilt `.app`) on
  Revyl's runners into the workspace's app; `build.app_version|app_upload|app_register`
  register a prebuilt `.app` by its content digest with no runner. A new
  app counts against 50 different apps an account a UTC day
  (`cloud_phone_app_uploads`, 429 `app_upload_limit`); the same app again
  that day counts once (up to 3 upload sessions), a session registers only
  its own digest, and a digest lookup never counts.
- Four actions of `POST /cloud/phone/call` are not for Revyl phones only.
  `build.lookup` finds a finished simulator build of the account
  (`cloud_phone_build_cache`, `src/cloud/phoneBuildCache.ts`) before anything is
  uploaded or charged. `app.install_artifact` and `app.install_status` put a
  build or Expo Go on the live phone, whoever runs it (`src/cloud/phoneArtifacts.ts`).
  `expo_go.resolve` says whether the server has an SDK's Expo Go. The client names
  only `{ kind: "simulator", versionId }` or `{ kind: "expo_go", sdkMajor,
  clientVersion }`, also as `artifact` on `POST /cloud/phone`. The Worker makes the
  download link and never answers, logs or keeps it. Deploy migration
  `0171_cloud_phone_build_cache.sql` before the Worker.
- A simulator build on Revyl's runners (`build.start`) uses credits at the
  phone's price, by the second it ran (`src/cloud/phoneBuildMeter.ts`,
  migration `0170_cloud_phone_build_metering.sql`). Deploy the migration before the
  Worker. The start needs `buildCredits: true`, else 409 `phone_needs_update`.
  Install links and TestFlight builds (`build.unsigned_ipa`, `build.release`)
  use no credits and require a verified 30+ day GitHub account, a card on
  file, or a grandfathered `free_github_exempt` exemption on Free even when
  `free_github_gate=open` (403 `github_required`). They
  have a monthly allowance of their own (`deviceBuildLimitMicros`); past it,
  503 `phone_busy` with `reason: "cloud_build_allowance"` and one
  `cloud_build_allowance_hit` in Sentry and PostHog.
- The phone draws from the account's credits at one a minute (`credits.ts`):
  the plan's, then earned ones, then any minute while extra credits (the
  extra-hours switch) are on. Each phone is a `cloud_phones` row (label
  `ade:<userId>` at NoMac), settled by NoMac's webhook and by the ten-minute
  check, which also reads live phones again and sends the credit balance's
  warnings to accounts that used the phone. A settled phone's minutes go into
  `used_milli`. Rows from before credits (`credits = 0`) are history only and
  charge nothing. The account read (`CloudAccountState.phone`) comes from D1
  only.
- Out of credits with extra credits off: a start answers 402
  `phone_credits_out`, and a running phone stops. A NoMac phone starts with
  NoMac's spend cap and time limit set to what the account may still use, so
  it stops by itself there. A Revyl phone has no limit of its own: the Worker
  writes its `stop_at` at the start and the minute tick stops it.
- `GET /cloud/instances/:id/status` (`src/cloud/computerStatus.ts`,
  migrations `0050_cloud_computer_status.sql` and `0111_cloud_computer_activity_resources.sql`):
  a lane computer's status card, read when it opens and kept 15 seconds. Up since
  (the provider webhook's change to running, else the tick's), the brain's last
  word on its work (`POST /cloud/instances/:id/activity`: working or idle, when
  it sleeps, running agents, open terminals, and a lightweight CPU/RAM snapshot
  used on Macs and as a Linux fallback), restarts since then, CPU/memory/disk/overall
  verdicts, live CPU % and RAM bytes with downsampled 1-hour sparklines (up to 24
  points from the provider's metrics series, zero extra provider calls), disk,
  and server-computed `runCost` for the current awake run. Nothing here wakes
  the computer.
- `POST /cloud/agent37/webhook`: the provider's signed `instance.status.updated`
  deliveries (Standard Webhooks: `webhook-id`, `webhook-timestamp`,
  `webhook-signature`, refused past 5 minutes), checked against
  `AGENT37_WEBHOOK_SECRET`. Each `webhook-id` is kept once, for the account's
  computers only, in `cloud_instance_events` (14 days per computer); readers
  order by the change's own time, so out-of-order deliveries are fine. A
  change to running also keeps the provider's restart count. Register it once
  with `node scripts/register-agent37-webhook.mjs https://<worker-origin>`
  (needs `AGENT37_API_KEY` in the shell; prints the secret once), then
  `npx wrangler secret put AGENT37_WEBHOOK_SECRET [--env production]`.
- `POST /cloud/nomac/webhook`: NoMac's deliveries, checked against
  `NOMAC_WEBHOOK_SECRET` (`nomac-signature`, refused past 5 minutes), each id
  taken once. `phone.*` settle a phone, `mac.*` and `drive.*` move a DAEX
  Cloud Mac (`docs/features/ade-cloud/README.md`), and the credit events email
  the owner. Make the webhook at NoMac with `phone.ready`, `phone.ended`,
  `mac.ready`, `mac.ended`, `mac.ending_soon`, `drive.saved`, `drive.deleted`,
  `credit.low` and `credit.auto_top_up`. An event it isn't subscribed to is
  missed, not refused. The minute tick still starts, extends and ends Macs
  without them, only later. Nothing else brings the spend-cap and credit
  warnings, why a Mac's session ended, or what a drive's save cost.
- Secrets: `NOMAC_API_KEY` (`nmk_…`), `NOMAC_WEBHOOK_SECRET`, and optional
  `NOMAC_EMBED_SECRET` (`nme_…`) for NoMac; `REVYL_PARTNER_API_KEY` for Revyl,
  which makes one workspace per account (`ade-<userId>`, a synthetic
  `revyl+<hash>@ade-app.dev` owner, `cloud_phone_revyl`) and mints short
  session credentials kept in memory only; deleting the account disconnects
  it. With neither key set the read answers `off` and the other phone routes
  503. The account key stays in this Worker; a brain gets a token for one phone (2 hours)
  that cannot start, list or stop phones. Apply
  `0047_cloud_phone_beta.sql`, `0048_cloud_phone_usage.sql` and
  `0057_cloud_phone_provider.sql` before the Worker that reads them deploys.
- The owner adds accounts with `POST /cloud/owner/phone-beta`, below.

#### Expo Go for cloud iPhones

A cloud iPhone can get Expo Go from DAEX's own R2 bucket (`ade-expo-go-production`,
and `ade-expo-go` for development), so no person uploads its 400 MB or more. The
bucket holds only Expo's official Simulator app: no account data is in it, and an
account's deletion never touches it. For any SDK with no manifest yet, the server
answers `available: false` and DAEX falls back to its own copy.

Updates run automatically every day via `.github/workflows/sync-expo-go-r2.yml`
(`node scripts/publish-expo-go.mjs --sync-latest 5 --bucket ade-expo-go-production --if-missing`).
To publish an SDK manually on a Mac or Linux with `tar` and `zip`:

```bash
cd apps/account-directory
node scripts/publish-expo-go.mjs --sdk 59 --bucket ade-expo-go-production --if-missing
# Or dry-run without uploading:
node scripts/publish-expo-go.mjs --sdk 59 --dry-run
```

An object's name has the SHA-256 of its content and is never overwritten; the
manifest is written last after read-back verification. Run one publish of a given
SDK at a time.

An R2 binding can't sign links, so the phone downloads through this Worker
(`GET /cloud/phone/expo-go/…`) with an HMAC-signed link that lives 30 minutes.
DAEX's own code never logs it. Cloudflare's sampled invocation logs
(`observability`) keep request URLs, so a link can be in them for those 30 minutes.
It opens only the public Expo Go file.

### Payments

`src/cloud/billing.ts` sells the plans through Stripe Managed Payments.

- Configuration (from `scripts/stripe-setup.mjs`): secrets
  `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`; vars `STRIPE_PLAN_PRICE_ID`,
  `STRIPE_PRO_PRICE_ID`, `STRIPE_MAX_PRICE_ID`,
  `STRIPE_EXTRA_HOURS_{PLUS,PRO,MAX}_PRICE_ID` (flat, one meter; the older
  `STRIPE_EXTRA_HOURS_PRICE_ID` serves older subscriptions until renewal),
  and `STRIPE_METER_EVENT` (4¢ a Medium-hour on every plan). Extra disk is
  no longer sold: `STRIPE_DISK_PRICE_ID` and `STRIPE_DISK_METER_EVENT` are
  unread, and `POST /cloud/billing/extra-disk` is a 404.
- Each plan and add-on is its own product, so Checkout names each line. The
  customer gets the account's email from Clerk.
- Checkout, the portal and free-unlock answer a URL; Stripe returns to
  `/billing/return`. With `returnTo: "web"`, it returns to the matching
  trusted hosted web-client origin (`WEB_CLIENT_ORIGIN` or
  `WEB_CLIENT_EXTRA_ORIGINS`, falling back to `WEB_CLIENT_ORIGIN`) at
  `/?cloudReturn=<outcome>`, never an arbitrary address from the request. Any
  other `returnTo` is 400. `extra-hours` takes `{ enabled }`, paid plans only.
- `POST /webhooks/stripe` checks the signature, not a bearer. Production
  (`SENTRY_ENVIRONMENT=production`) drops `livemode: false` events with a 200.
  `cloud_stripe_events` runs each event once, and a handler re-reads the
  subscription, so event order does not matter.
- Checkout sets the plan, then adds the $5 threshold. `invoice.paid` for a
  renewal starts fresh hours; `active` again restores from `past_due`. A
  failed payment moves the account to free rules with extra hours off, an
  email and `billing.notice`.
- Each tick reports every whole extra Medium-hour as one meter event, keyed by
  the hour's place in the period, so a retry never counts twice.

### ADE Cloud safety

Anti-spam and fast owner alerts, not usage limits (`src/cloud/blocks.ts`,
`src/cloud/safety.ts`, migration `0037_cloud_safety.sql`). The free plan is
50 Medium-hours and 2 computers. With `free_github_gate=open`, a DAEX account
is enough. No GitHub account, a GitHub account younger than 30 days and a
Clerk profile GitHub can't find all get the same limits. An eligible GitHub
account is claimed at the first check once it reaches 30 days. One free plan
per GitHub account and per computer still applies. Blocks still apply.

The owner can close admission (`free_github_gate=on`). The spending backstop
also closes it at the rolling 24-hour cap. Closing keeps existing admissions
and their credits. New accounts then need a connected GitHub account for
free credits. If it's younger than 30 days, a card can lift the wait.
Reopening clears missing and young GitHub holds on the next check.

- **Kill switch.** `CLOUD_CREATES_PAUSED=1` refuses every new computer, copy
  and launch start with 503 `creates_paused`. Existing computers keep working.
  A repeated start of an existing launch is never refused.
- **Block list** (`cloud_blocks`: `user_id`, `github_user_id`,
  `card_fingerprint`, `reason`, `created_at`). The owner routes take
  `Bearer <CLOUD_OWNER_TOKEN>` (unset 503), never an account bearer.
  - `POST /cloud/owner/block {userId, reason}` sets each computer to the
    provider's `deny-all` network policy, stops it, deletes its timed wakes,
    cancels the subscription at once (`prorate=false`, `invoice_now=false`),
    and lists its GitHub id and cards. `{githubUserId}`, `{cardFingerprint}`,
    or `{emailDomain}` blocks an identity or email domain alone (`blocked_email_domains`
    in `cloud_settings`, defaulting to `["dzapi.top"]`; sign-ups or email updates
    from blocked domains or subdomains are auto-blocked by account without
    auto-banning shared IPs or forcing per-request Clerk lookups, cancel any
    active Stripe subscription on update, and skip welcome emails, promo codes,
    and Gravity conversion reporting). It is safe to repeat.
  - `POST /cloud/owner/unblock` with the same keys gives back `allow-all` (or
    removes an `{emailDomain}` from `blocked_email_domains`); the
    computers stay stopped. An identity unblock never unblocks an account.
  - The minute tick stops any running computer of a blocked account and sets
    `deny-all` again where it didn't land (`network_denied_at`; stopped ones
    hourly, `network_deny_tried_at`; 10 a tick). A start, update, resize, exec
    wake, sign-in start or `PUT /cloud/wake` reads the block fresh, not the
    30-second cache.
  - A blocked account is read-only: the GET routes in
    `CLOUD_BLOCKED_READ_ROUTES` (`blockedMayRead` in `routes.ts`) work, among
    them `/cloud/chats`, `/cloud/sessions`, `/cloud/git`, `/cloud/limits`,
    `/cloud/account-secrets` and `/cloud/cto`. Every other `/cloud/*` route
    answers 403 `account_blocked`. `GET /cloud/account` carries
    `blocked: true`.
  - A blocked GitHub account on a new ADE account reads as `github_used`; a
    blocked card can't unlock free hours. Both alert the owner.
- **The account test tool and instant switches.** `POST /cloud/owner/account`
  `{ email | userId, plan?, computers?, hours?, phone?, days?, note?, tester?, reset? }`
  and `POST /cloud/owner/settings` `{ key?, value?, note? }`
  (`ownerAccounts.ts`, `settings.ts`, migration 0056; script
  `scripts/cloud-owner.mjs`; guide `docs/features/ade-cloud/account-test-tool.md`).
  A test plan changes limits, hours, cards and Small's rate, never billing,
  and ends at `test_until` (minute tick). The iPhone draws from the credits
  in force, so `hours` reaches it too; `phone` sets the account's place on
  the iPhone beta list.
  Every change goes to `cloud_owner_log`.
- **Promo codes.** `POST /cloud/owner/promo` `{ code?, credits?, enabled?, maxUses? }`
  (`scripts/cloud-owner.mjs promo`): makes a code or changes its amount, its
  switch or its cap, and lists every code with its uses. No deploy. Don't make
  a code that another one starts with (`FREE` beside `FREECLOUD`): the sign-in
  box takes a valid code as soon as typing pauses. Before a rollback to a
  Worker from before 0127, switch every code off. That Worker's account
  deletions leave the promo rows, so once the new one is back, run the
  deletion again for each account that has a promo row and a `deleted_at`.
- **The iPhone beta list.** `POST /cloud/owner/phone-beta` `{ "email": "…" }`
  or `{ "userId": "user_…" }` adds an account (an email is looked up in Clerk
  once; the row keeps the id, and the address for the owner's reading). An
  email Clerk doesn't know yet waits in `cloud_phone_beta_pending` (answer
  `pending: true`); the account that first appears with it as a verified
  address takes it (`claimPhoneBetaInvite`, `cloud.phone_beta_claimed`).
  `{ …, "enabled": false }` removes it (a waiting email too), and `{}` lists
  the rows (with the server's provider and each row's) and the waiting emails
  (`pending`). `"provider": "nomac" | "revyl" | null` with an add sets that
  tester's provider (null: the server's). See "The ADE Cloud iPhone".
- **One card, one free unlock** (`cloud_free_card_claims`, unique on the
  fingerprint). An unverified Free account can add a card at no charge even
  without a hold. This raises the daily model limit and lifts network limits
  specific to unverified accounts. If GitHub verifies the account before
  completion, Stripe keeps the saved card and DAEX leaves its unlock unused.
  The free-unlock Checkout takes cards only, asks for 3D Secure
  (`request_three_d_secure=any`), and the webhook reads the fingerprint from
  the SetupIntent. A used or blocked card is refused, detached from the
  customer, and alerts the owner. Paid plans take any card. A completion that
  never came is found by the Stripe backstop (`stripeBackstop.ts`, hourly, for
  three days after the card page opened) with the webhook's own code. Each
  outcome is a log line and an `ade_cloud_free_plan` step: `card_unlocked`,
  `card_refused`, `card_unlock_incomplete`, `card_unlock_not_succeeded`.
- **The GitHub age check** asks GitHub's public `GET /user/{id}` for a
  Clerk-verified GitHub with no App grant, unless a stored age already proves
  it: GitHub gives ids out in order, so an id at or below one made 30 days ago
  is old enough. A failed check waits as `github_checking`, is logged with
  GitHub's status and `x-ratelimit-remaining`, and is settled again by the
  cron (minute 1 of every ten, `retryGithubChecks`).
- **Rate limits.** 10 new computers an hour per account (creates, moves,
  copies, launches, automations) and 15 launch starts an hour. Over it: 429
  `rate_limited`.
- **The owner's cap counts free use only.** `owner_cost_limit_usd` is compared
  with this month's free-rules cost (`free_cost_mtd_micros`; each stretch
  stamps `cloud_computer_days.free_cost_micros` and `cloud_disk_days.free`,
  and what DAEX's own model key spent counts unless the account is on paid
  rules now). A
  disk-day is free only if the account was on free rules at every write that
  day. At the cap, free accounts get no new computer, copy or disk grow (503,
  no reason given); paid accounts are never refused. The backfill `update`s at
  the end of `migrations/0037_cloud_safety.sql` are safe to run again.
- **What the costs are.** Each provider's own bill where it gives one: the
  daily reconcile sets a computer-day to what Agent 37's `/v1/usage` charged
  for it, less that day's disk (`cloud_disk_days` counts disk), and to its
  public price only when Agent 37 gives no amount; NoMac and Revyl phones carry
  the cost the provider reports per phone; Revyl's other charges (app builds,
  mostly) are read per workspace each day from its partner usage into
  `cloud_revyl_days` (`recordRevylDayCosts`); DAEX Free Models on DAEX's own
  key cost what OpenRouter reported per call (`cloud_free_model_spend`). All
  of it counts toward the cap
  and the daily report. The report also has an all-costs line: Cloudflare's
  newest invoice (secret `CLOUDFLARE_BILLING_TOKEN`, a read-only token with
  billing read) and the owner's fixed monthly costs, a JSON object of dollars by
  name in `cloud_settings.owner_fixed_costs_usd`
  (`{"Clerk": 25}`), spread over the month. Neither fixed cost counts toward
  the cap, since refusing free accounts lowers neither.
- **Owner alerts, at once** (`sendOwnerAlert` to `CLOUD_ALERT_EMAIL`).
  `cloud_owner_alerts` keys each event, so one event sends one email (a failed
  send gives the key back). Each names the account, plan, ages, GitHub login,
  reason, counts and the `curl` that blocks it. The alerts:
  - a sign-up burst from one hashed IP/prefix (`SIGNUP_BURST_HOLD_COUNT` = 3 in
    15 minutes, `SIGNUP_BURST_PER_IP_HOUR` = 5 in an hour, or
    `SIGNUP_BURST_DAY_HOLD_COUNT` = 6 in 24 hours, normalized to bare IPv4
    or IPv6 `/64` on each Clerk `user.created`; an account DAEX's one-step GitHub
    sign-in made is counted when its browser takes the sign-in, since Clerk saw
    only this Worker's address). Reaching any threshold durably flags the
    accounts (`cloud_signup_burst_holds`, migration `0175`) and automatically
    locks unverified Free accounts in the burst — or any new unverified Free
    sign-up from an IP/prefix that already had a blocked account in the last 7
    days — (`free_github_hold = 'no_github'`,
    `included_milli = 0`, stripping DAEX Free Models and free credits until they
    connect a 30+ day GitHub account, and returning `freeGithubGate: "on"` on
    `GET /cloud/account` so shipped clients surface the GitHub hold immediately;
    verified, card-unlocked, exempt, and paid accounts stay untouched); reaching
    5 in an hour also sends the owner alert email (at most once per hour per
    address). Pure VPS/datacenter ASNs normalize IPv6 traffic to `/48` across
    unverified network limits (`unverifiedLimit` / `isUnverifiedNetworkFull`),
    and routed-`/48` budget VPS ASNs (e.g. FranTech/BuyVM) also group and block
    at `/48` in `cloud_free_ip_accounts` / `blockIp` so rotating across `/64`
    subnets inside one VPS allocation shares one bucket and block while
    multi-tenant clouds and residential IPv6 stay `/64` for verified/paid users.
  - free use at 50%, 80% and 100% of the cap (once each a month per cap value)
  - DAEX's own model key past its daily warning, and at its hard daily cap
  - a card used again for a free unlock
  - a blocked GitHub account or card on a new account
- **Logging.** `reportCloudAbuse` (`store.ts`) logs, sends a Sentry error each
  time (`area: cloud-abuse`) and writes `cloud_abuse_events`. PostHog
  `ade_cloud_safety` records `first_chat` (`cloud_accounts.first_chat_at`),
  cap steps, refusals, blocks, rate limits, kill-switch refusals and sign-up
  bursts.
- **The month's cost.** Every 10 minutes `costReport.ts` estimates
  `cost_mtd_micros` and `free_cost_mtd_micros` at the provider's prices. Each
  time the estimate passes another $50 (`OWNER_COST_STEP_USD`), the owner gets
  one email with the top three accounts (`owner_cost_step_alert`, a
  conditional claim before the send).
- **The daily run** writes `cloud_account_days` (cost and income per
  account, the cost split into `compute_cost_micros` (a Mac's minutes too),
  `disk_cost_micros`, `snapshot_cost_micros`, `phone_micros` and
  `model_cost_micros` (DAEX Free Models on DAEX's own key), and how many
  standard and full computers it had), raises alarms (a paid account that costs more than it pays, a
  free one past $3 a month, a day at twice the week's mean), and emails the
  owner the daily report, with the same split on each total and alarm. The day
  counts as done once the report was tried, so slow PostHog sends never repeat its email.
  Compute and disk are Agent 37's own bill once the reconcile read it
  (`GET /v1/usage`: CPU plus memory, and disk), else estimates. Every revision
  of a snapshot template bills the disk's price until the template is deleted,
  so `snapshotStorage.ts` reads each template's revisions first (a failed
  refresh's too); a revision with no size yet is counted apart, never priced at
  0. Snapshots are in the report only, not in the month's estimate or the cap.

## Account API connections

`src/cloud/apiConnections.ts` serves the signed-in account on desktop, web
and iPhone without starting a computer. Only the Worker can use the relay’s
connection administration route to read a saved connection for editing.

| Route under `/cloud/api-connections` | Behavior |
| --- | --- |
| `GET` | Masked summaries and eligible native key references. |
| `PUT` | Save the draft and models. Supply the revision read, or `absent` for a new client-generated ID. |
| `DELETE /:id` | Remove at the revision supplied in `If-Match` or the `revision` query parameter. |
| `POST /models`, `POST /test` | Probe a public endpoint. Linked keys and OpenCode Console plans cannot use this probe. |
| `GET /preferences`, `PUT /preferences` | Read preferences and their revision, or apply one change at that revision. |

A stale edit returns 409. Refresh before trying again. A default referencing
an API connection also needs its own current revision and eligibility on the
chosen computer. The native key’s `useForCloudChats` switch remains separate.

**Rollout.** Deploy the [push relay](../push-relay/README.md#api-connections)
before the account directory, as in `.github/workflows/deploy-web.yml`.
The relay enforces revisions, scopes and the versioned record format.
Hosts advertise `direct_connections` and the launch client sends
`direct_connections=1`. A host that cannot verify a pinned direct route
must update before taking the work. See [Cloud routing](../../docs/features/ade-cloud/README.md#api-connections-on-daex-cloud).

## Launches from the web and the phone

A person with no computer of their own starts a chat on ADE Cloud straight
from the web (`app.ade-app.dev`) or the phone (`src/cloud/launches.ts`,
migration 0038, shapes in `src/cloud/contract.ts`). Every route takes the
account token (a Clerk session token or the ADE OAuth token) and the
`/cloud/*` CORS rule: the web client's exact origin, `GET, POST, PUT, DELETE`,
headers `authorization, content-type`.

| Route | Who calls it | What it does |
| --- | --- | --- |
| `POST /cloud/launches` | web, phone, desktop | Starts a launch (`CloudLaunchStartRequest`). `project` may be `{ accountProjectId }`; `lane` and `sizeId` may be left out (a new lane named from the first message, Small). |
| `GET /cloud/launches?active=1` | web, phone, desktop | The caller's launches still in progress, and the ones that failed in the last day, newest first, at most 50 (`CloudLaunchList`). |
| `GET /cloud/launches/:id/messages` | web, phone, desktop, the computer | The launch's messages in order. Row 1 is the first message. |
| `POST /cloud/launches/:id/messages` | web, phone, desktop | Queues a message while the chat doesn't exist yet (`{ messageId, text }`). The same id answers the same message. 409 `chat_ready` once it exists. |
| `POST /cloud/launches/:id/messages/:msg/claim` | the computer | Takes one queued message to send (`{ claimId }`). 409 `message_taken` otherwise. |
| `PUT /cloud/launches/:id/messages/:msg` | the computer | Says the claimed message was sent, or not. |
| `GET /cloud/sign-ins` | web | What the account vault holds for ADE Cloud: saved or not, never a value. |
| `PUT /cloud/sign-ins/:id` | web | Saves a supported API key (`{ key }`) to the account vault. For `claude` the server returns 410. |
| `DELETE /cloud/sign-ins/:id` | web | Removes the key. For `claude` this purges legacy entries. |
| `GET /cloud/models` | web, phone | Models per provider with a default, for a picker before any computer exists. OpenCode and GitHub Copilot use the newest [model registry](#model-registry) snapshot (`listings`). |
| `PUT /cloud/launches/:id/files/:file` | web, phone, desktop | A file for a launch or a queued message (`src/cloud/launchFiles.ts`, at most 10 of 25 MB per draft). An account holds at most 300 open drafts and 2 GB in them; the upload reserves its size before its body is read (migration 0068). 429 `uploads_full` past either, 410 `files_expired` for an expired draft. |

The launch flow (files, start, Git check, join, run, sign-in, queued
messages, continue) is in
[ADE Cloud › the server launcher](../../docs/features/ade-cloud/README.md#a-new-lane-with-no-computer-of-your-own-the-server-launcher).
The server's own rules:

| Topic | Rule |
| --- | --- |
| Queued launch messages | The first message (`chat.prompt`, id `chat.messageId` or the launch id) is row 1, stored with the launch. Later sends are rows 2 and on, at most 20 before the chat starts. The text is plain in D1, like `request_json`. A claim is one conditional write, written before the send; only its claim id finishes it. A send the computer can't confirm is reported failed, never sent twice. |
| Continue launches | `continueChat { machineKey, chatId, kind?: "chat" \| "cli" }`. One active launch per lane and chat (`cloud_launches_continue`); a second start answers the running one. For a CLI the agent comes from the tool type and `modelId` is "". The end of a launch fails its queued messages, but `delivered` stays (`chatMessagesDeliveredStatement`). A Retry answers 409 `computer_busy` while a newer launch continues the chat. |
| Sign-in on the computer | `waiting_for_sign_in` with `signIn` (`CloudLaunchSignIn`) supports a device code, `url_paste`, `api_key`, `desktop` or `terminal`. For Claude and Codex the person completes `claude auth login` or `codex login --device-auth` in a private terminal on that computer, where the login stays, or connects the subscription for every Cloud computer, and the launch goes on. See `CLOUD_REMOTE_SIGN_IN`. |
| Subscriptions for every Cloud computer | `CLOUD_CLAUDE_SUBSCRIPTION` and `CLOUD_CODEX_SUBSCRIPTION` (unset is on, `0` is off). Each channel turns on automatically once `promote-template.mjs --move` promotes a Cloud image that knows the plans (`provider_plans_ready_beta` / `provider_plans_ready_stable`, `src/cloud/planSwitch.ts`), and turns back off on `--move-back` below that build. `GET /cloud/sign-ins` carries a row each (`claude-setup`, `codex-plan`) with `enabled`, `saved` and `accounts`. Claude: `PUT` and `DELETE /cloud/sign-ins/:id` keep a setup token in the vault. Codex (`src/codexPlan/`, table `codex_plans`, migration 0182): `POST /cloud/sign-ins/:id/sign-in` starts a device code, `POST …/sign-in/:signInId` finishes it, and `POST …/token` gives a registered Cloud computer a short-lived access token. This Worker alone holds and renews the refresh token, encrypted. While a switch is off, a subscription SDK chat is refused with `cli_only` and nothing saved is used. |
| Sign-in wait | Setup and sign-in can overlap. Linux waits 15 minutes and Mac waits 10. Cron allows 45 minutes for a silent computer. On credit-based sizes, only uncharged waits count toward the three per account per UTC day. A successful launch charges the full wait. Other work during the wait starts charges from that point (`signInWait.ts`). |
| Clone check | Before a create: a vault Git credential or the GitHub App sign-in (one `GET /repos/{owner}/{repo}`). App connected but not installed for a private repository: 403 `github_app_not_installed` with `installUrl`. A public repository goes on. |
| The sign-ins route | The web's path to the vault on the push relay, through the `ACTIVITY_RELAY` binding with the caller's own bearer, so it reaches only the caller's vault (`integration/cloud-key-<id>`). A value passes through memory only. |

## Saved chats and other saved copies

ADE Cloud computers can't answer while asleep, stopped, out of hours or
deleted. So each computer saves here what a person reads, and every client
reads it with no wake. The R2 bucket behind `CLOUD_CHATS` holds all of it
under the prefixes `chats/`, `sessions/`, `capsules/` and `backups/`.

- **Sealing** (`src/cloud/seal.ts`): AES-GCM with one random key per user.
  That key is sealed with `CLOUD_CHAT_MASTER_KEY` and kept in D1, apart from
  the data. The additional data names the row, so a copy can not move to
  another row. Platform encryption, not end-to-end. List text (title, lane
  name, status, model) is sealed too; only ids the lists filter on are plain.
- **Owner checks.** Only a computer the account owns writes (the body
  `instanceId` or the `x-ade-instance` header). Every read checks the owner:
  another account's id answers 404.

| Route | What it holds | Caps |
| --- | --- | --- |
| `GET/PUT/DELETE /cloud/chats[/:m/:c]` (`chats.ts`) | Saved chats, one R2 object per part. Parts append by sequence and every upload can be replayed: the same part answers 200, the newest part may be resent with more text, anything else is `409 sequence_conflict` and the computer starts that chat over. Each part carries the chat's row; its `settings` (model, preset, thinking level, Fast, access modes; `cloudChatRowSettingsOf` keeps only known fields) are sealed in the summary and come back on the row, so a client shows them while the computer rests. So is the chat's Workstream Group (below). | 8 MiB a part; 2 GiB an account (`cloud.chat_account_full`) |
| `POST /cloud/chats/:m/:c/move` (`chats.ts`) | From the new computer after a continue: the D1 row takes the new machine key and keeps its R2 key, so old parts stay readable. It records `forked_from_*`, deletes the old capsule, and moves the queued messages. A GET of the old key finds the moved row; a PUT to it answers 409. The same move again answers `moved: false`. | |
| `POST /cloud/chats/:m/settle` (`chats.ts`) | Settles or unsettles saved chats with `{ chatIds, settled }` (at most 200 ids) without dialing or waking a computer. Sets `settled_at` on the rows under `:m` only, so a chat a move re-keyed to another computer is never changed through its old address, and answers the ids it changed so a client files only what the server took. A Lead is never settled: whether it is one, the copy of the computer that the change goes to says, else that of the one it took the place of, unless the chat was worked on or made a Lead there after the move. Between copies, the one its computer saved last decides (`savedAt`, sealed in the summary), never one that a client's edit touched. It is left out, and a request with nothing else gets 403 `lead_stays_open`; `/edits` does the same for a settle or a snooze. | |
| `GET/PUT/DELETE /cloud/sessions[/:m/:s]` (`sessionCopies.ts`) | CLI and shell copies, one sealed object each. A shell keeps its last 5,000 lines. | 2 MiB a copy; 512 MiB an account; 50 copies a computer |
| `GET/PUT /cloud/git/:m/:lane` (`gitSummaries.ts`) | One sealed Git summary per lane, with the lane's pull requests (`prs`: number, title, state, branches and chat links). A PUT with an older `checkedAt` answers `kept: false`. A PUT with no `prs` (an older computer, or a failed read) keeps the saved list; an empty list removes it. | 500 changed files; 10 pull requests |
| `GET/PUT /cloud/mentions/:m` (`mentionSnapshots.ts`) | The `@` menu a computer saves when it rests, one per computer and project (`?project=`): its rows but machines, each lane's file and folder names, and the models it can run. Gzipped, then sealed. Only the computer whose machine key is `:m` writes (a browser `Origin` is refused), filed under its own key; `:m` matches in any case. A PUT whose `savedAt` is not newer, or a `partial: true` one (a roster the computer failed to read) where a copy exists, answers `kept: true` and changes nothing; one more than 10 minutes past the server's clock is refused (400). A computer keeps its newest 8 projects. A GET with `since` equal to the saved time answers `{ unchanged: true }`; `lane` keeps one lane's files; `part=models` answers only the models, compact (`{ savedAt, models }`, `shared/cloudSavedModels.ts`: about 9 KB for 184 models). A deleted saved chat leaves the copies that list it (their saved time moves on 1 ms); deleted with the lane's saved chats, with a computer deleted without `keepLane`, and with the account. A blocked account still reads it. | 900 KB a copy (413 `snapshot_too_large`) |
| `PUT /cloud/capsules/:m/:c/parts/:n`, `POST .../commit`, `GET` (`forkCapsules.ts`) | A provider's native history for a continue on a new computer. Part 1 starts a new upload; parts come in order (409 `capsule_out_of_order`). The commit checks each part and deletes the old parts. | 6 MiB a part; 20 MiB a capsule; 1 GiB an account |
| `/cloud/backups[/:m/:lane[/...]]` (`laneBackups.ts`) | One lane backup per lane and machine key: the lane's work that is not on GitHub (a sealed git bundle and a sealed patch). An upload goes to its own prefix (`backups/<user>/<m>/<lane>/<upload>/`) and replaces the row only at its commit, so the old backup stays whole until then. Every delete changes the row first and records the objects to delete in the same write (`storageSweeps.ts`): a row never names objects that are gone, and the minute tick deletes what a failed call left. Only a computer whose machine key is `:m` writes. A browser (`Origin`) gets the list, the manifest and the patch, never the bundle, and writes nothing. `POST /cloud/backups/report` records the computer's state after each save. | 6 MiB a part; 50 MiB a lane (bundle and patch); 1 GiB an account (413 `backup_too_large`, `backup_account_full`, with the sentence) |
| `GET /cloud/projects/overview?origin=` (`projectOverview.ts`) | One project's view: computers, lanes without a computer, the first 50 chats, 100 sessions and the Git summaries. Each lane has its pull requests (`lanes[].prs`, at most 10; the Git summaries here leave them out) from three sources: its Git summary, its Upstream task (also a pull request from a fork, which comes first so a full saved list never drops it, and a merge while the computer sleeps), and the number in the account lane index when the summary has no `prs`. One fixed set of indexed reads, no provider call. | |

**Workstream Group** (`workGroup` on saved chats and on CLI and shell copies;
`cloudWorkGroupOf`). The id, name, icon and color are sealed in the summary,
never plain in D1 or in a log. A row says one of three things: a group, `null`
(in no group), or nothing (no key: saved by an older computer). A save that says
nothing, or holds a malformed group, keeps the group the copy has. A client
changes it at rest with `POST /cloud/chats/:m/edits` (`{ workGroup }`, `null` to
take it out; malformed is a 400). A group edit waits in `title_sealed` as a
sealed `{ title?, workGroup? }`; a title alone stays a plain sealed string, which
older server versions read. A computer that does groups answers
`/edits/applied` with `workGroup: true`. Without it, the rest of the edit ends
and the group waits until that computer updates, or until the session is used
there again: a save that says nothing of a group, with a `lastActivityAt` later
than the edit, ends the waiting group (`cloud.session_group_outlived`), and the
copy says nothing of one either, as its computer.

Deleting a computer keeps its copies. Deleting a chat removes its parts,
messages and capsule. Deleting a lane removes its sessions, capsules, Git
summaries and its computer's saved `@` menu (`DELETE /cloud/instances/:id` with no `keepLane`,
or `DELETE /cloud/lanes/without-computer/:lane`); its backups stay 30 days for the undo, with
the files git ignored. A computer deletes the
backup of a lane whose work is all on GitHub, with every backup of that lane
it restored. Deleting the account (Clerk `user.deleted`) removes the R2
prefixes, the rows and the user key.

**Lane backups and cleanups.** A cleanup (idle, plan, project delete, the
end of an automation run) never starts a computer. A resting computer goes
only when it rested right after a backup report that saved every lane:
its own idle sleep names the report (`POST .../idle {backupReportId}`), or
the 0-hours stop follows a prepare-stop whose report is current. Any start
clears that. Else it stays with "ADE couldn't save this lane's work." and the
lanes' reasons. An awake computer is saved in place first (`prepare-stop`,
then `save-for-rest --capsules`). Nothing is committed or pushed. Every
delete but the idle cleanup runs `prepare-stop --for-delete`: from that
prepare until the delete, the computer refuses new turns, terminals and
remote work, so nothing written after the save is lost. When the server
keeps the computer after all, it runs `ade cloud unfreeze`; the freeze also
ends on its own after 10 minutes.

Migrations `0039_cloud_no_computer.sql` and `0044_cloud_lane_backups.sql`. The bucket and
`CLOUD_CHAT_MASTER_KEY` are in [Cloudflare deployment](#cloudflare-deployment).

### Hosted PR proof media

GitHub's attachment upload endpoint (`gh pr comment/edit --attach`) refuses
GitHub App tokens. A DAEX Cloud computer with only the App token (no `gh`
login or saved PAT) uploads its PR proof here instead (`src/cloud/prProof.ts`,
migration `0103`), and the PR text carries the returned HTTPS URL.

| Route | What it does | Caps |
| --- | --- | --- |
| `POST /cloud/pr-proof` (account bearer, raw bytes) | Stores one proof file in `CLOUD_CHATS` under `pr-proof/<32-hex>.<ext>` and answers `{ id, url, bytes, contentType }`. The content type must be PNG, JPEG, WebP, GIF, MP4, WebM or MOV. The daily bound is one conditional insert, so an upload past it stores nothing. | 10 MB a file; 50 files and 200 MB an account a day (`daily_limit`, 429) |
| `GET/HEAD /pr-proof/<32-hex>.<ext>` (public, no auth) | The file, for GitHub's camo proxy and browsers. The 128-bit random id makes the URL unguessable; `nosniff` and a sandbox CSP ride along. | |

Unlike the saved copies, a proof file is not sealed: a public read could not
open it, so its unguessable id is the secret. Deleting the account deletes
its hosted proof objects with the rest of its saved data.

## The message queue of an existing chat or CLI

A send to a chat or CLI whose computer rests or is gone goes here
(`src/cloud/chatMessages.ts`, migration `0039`).

| Route | Who calls it | What it does |
| --- | --- | --- |
| `POST /cloud/chats/:m/:c/messages` | web, phone, desktop | Queues `{ messageId, text, attachments?, provider?, modelId? }`. `messageId` is the client's `clientSendId`; the same id answers the same row and wakes nothing. A CLI session copy's id takes the chat id's place; a shell answers 404. |
| `GET /cloud/chats/:m/:c/messages` | web, phone, desktop | The chat's messages, open ones first, at most 50. |
| `DELETE /cloud/chats/:m/:c/messages/:msg` | web, phone, desktop | Takes back a queued message. Any other state answers 409 `message_taken`. |
| `GET /cloud/instances/:id/messages` | the computer | Its queued messages, each with `targetKind` (`chat` or `cli`). |
| `POST /cloud/instances/:id/messages/:msg/claim` | the computer | Takes one message with `{ claimId }` in one conditional update. |
| `PUT /cloud/instances/:id/messages/:msg` | the computer | Reports `delivered` or `failed`. Only the claim that took the message can report; a final state stays final. |

- **The checks.** The wake checks run before the insert, so a refusal stores
  nothing: blocked, hours and disk (`wakeBlocker`), `update_in_progress`,
  `update_needed` (a computer whose boot report did not list `chat_queue`; the
  client then wakes it and sends), `plan_past_due`, the awake cap (a 12 s wait), and the
  idle cleanup.
- **The wake.** In `waitUntil`, the server starts an asleep computer and runs
  `ade cloud messages drain --json` there over exec (120 s). The booted route
  stores the computer's `ade_version` and `features` (`ade_features`).
- **A deleted computer.** The send starts a server launch with `continueChat
  { machineKey, chatId, kind }` on the old lane and branch and answers
  `wake.state: "launching"` with the `launchId`. The row is inserted only
  after the launch answers, with `via_launch = 1`, and reads its state from
  the launch's message. A second send while that launch runs joins it.
- **Caps.** 60 sends a minute per account (429 `rate_limited`), 20 open
  messages a chat and 200 an account (429 `too_many_messages`), 100,000
  characters of text. An attachment must already be in R2 at
  `launches/<user>/<launchId>/<fileId>`.
- **The sweep.** The minute cron runs `expireChatMessages` first, before the
  provider key check: it settles `via_launch` rows from their launch, fails
  queued messages after 24 hours, and prunes final rows after 7 days, in
  batches of 200.
- **A move.** While a server move of the chat's computer runs (`moves.ts`,
  from `make` to `register`), a send is stored for the old computer, wakes
  nothing and answers `wake.state: "moving"`; the old computer's list and
  claim leave it out (`MOVE_HOLDS_MESSAGES_SQL`). `register` gives the queued
  messages the new computer's instance id (their chat address stays) and runs
  a detached drain there; one the old computer had claimed ends failed (it
  may have reached the chat). A send after that, and after the move, follows
  the move to the new computer (`moveMessageRouteOf`). A failed or
  cancelled move gives them back to the old computer and asks it to drain.
  A chat with no saved copy on a moved computer still takes a message by the
  old address.
- The message text is sealed. Its additional data has no machine key, so a
  chat move keeps it readable. No log line has the text.

## Account reads for a client with no computer

These routes let the web and the phone show account data with no computer
online.

| Route | What it does | Errors |
| --- | --- | --- |
| `GET/PUT /cloud/limits` (`alwaysAllow.ts`) | The always-allow rules from the account vault (an older app's agent limits only pass through). PUT takes `{ limits, ifRevision }` and writes conditionally. | 409 `limits_changed`, `limits_unreadable` |
| `GET /cloud/account-secrets?kind=&origin=` (`accountSecrets.ts`) | Saved secret names and times, never a value. Only the kinds `secret`, `provider_api_key`, `provider_key`, `integration` and `project_secret`. | |
| `GET /cloud/cto?origin=` (`ctoCopy.ts`) | The CTO account copy (at most 1 MB decoded, notes 20,000 characters, 50 routines). | `cloud.cto_copy_unreadable` in the log |
| `POST /cloud/integrations/linear/query` (`integrations.ts`) | Fixed Linear documents only, with the account's Linear sign-in. The server renews a sign-in made with ADE's own Linear app (`linearRenewal.ts`, migration `0041`, off with `CLOUD_LINEAR_RENEWAL=0`). | 409 `linear_renewing`, `linear_needs_renewal`, `linear_not_connected` |
| `POST /cloud/integrations/jira/search`, `.../jira/issue` | Jira through the account's Jira sign-in. Only `https://<label>.atlassian.net`, no redirects, answers capped at 4 MB. | `jira_not_connected`, `jira_refused`, `jira_site_unsupported`, `integration_failed` |

The three integration routes share 30 requests a minute per account
(`cloud_request_windows`, 429 `rate_limited`). Tokens stay in memory, and the
logs carry the op name and status only.

Writes have two more minute budgets per account in the same table
(`store.ts` `takeRequest`, 429 `rate_limited`):

- `uploads`, 1,200: session copies, Git summaries, fork capsule parts and
  commits, lane backup writes, and launch files (`PUT
  /cloud/launches/:id/files/:file`). A delete's save sends one capsule for
  each chat.
- `settings`, 120: `PUT /cloud/limits`, `PUT /cloud/instances/:id/event-wakes`,
  `PUT /cloud/instances/:id/pr-wakes` and `PUT /account/lanes`.

## DAEX Free Models

`src/cloud/freeModels.ts` (migration `0071`) is an OpenAI-compatible proxy
to Gravity's hosted models for OpenCode's `ade-free` provider, on any plan
and machine, paid for by the ads in those chats. Details and
every rule: `docs/features/ade-cloud/README.md` (DAEX Free Models).

| Route | What it does |
| --- | --- |
| `PUT /cloud/free-models/consent` | `{ consent: "granted" \| "declined", termsVersion? }`, per account, with the hashed email and, for a yes, the terms version the app showed (held to the newest; none or not a whole number: 1; never lowers a newer yes). Answers `CloudFreeModelsState`. |
| `POST /cloud/free-models/seen` | `{ chatId, device }`: someone has the chat open (their address from `cf-connecting-ip`). |
| `GET /cloud/free-models/v1/models` | The aliases, in OpenAI's list shape. |
| `POST /cloud/free-models/v1/chat/completions` | One model call, chat in `X-ADE-Chat-Id`; refusals are OpenAI errors with a `CloudFreeModelsErrorCode`. |

The server allows 100 model calls per account per minute, 550 hosted calls
across all accounts and 60 requests for consent and viewer updates per account.
After 15 minutes away, a running turn can continue at two calls per minute for
up to three hours since the last look. A gap over ten minutes ends that grace
period. The card meter counts uncached input. Before the first card request it
slows at 15 calls or $0.10 and pauses at 40 calls or $0.20. A card request
covers 45 minutes of spend. Active Free Models turns can request timed cards
even when the general timed rollout is off.

Each UTC day the bar starts at $3 on Free (`free_models_fallback_account_daily_usd`)
or $6 on Plus, Pro and Max (`free_models_paid_account_daily_usd`). Restricted
Free accounts get $0.50. Calls on DAEX's key use their actual cost. Gravity
calls use `free_models_gravity_weight_pct` of their estimated cost, initially
0%. At zero weight they can continue on Gravity with an empty bar, up to
2,900 calls per account per day. Clients receive `usage` as a percentage and
reset time, `noBarModelIds` for these models and `upgradeModelIds` for models
that require a paid plan. The OpenAI model list includes only eligible models.

Configuration: the secret `GRAVITY_INFERENCE_KEY` (Gravity's `gr_inf_` key,
`wrangler secret put GRAVITY_INFERENCE_KEY [--env production]`; also needs
`GRAVITY_API_KEY` for the ads), the var `GRAVITY_INFERENCE` (the highest
the instant `gravity_inference` setting may go: unset or `off` is a hard
off, `testers`, `all`), `GRAVITY_INFERENCE_COUNTRIES` (default `US,CA,GB,AU`) and
`GRAVITY_INFERENCE_BASE` (default `https://inference.trygravity.ai/v1`).
Missing any key, the account state leaves `freeModels` out and the routes
answer `free_models_off`.

DAEX's own key (`src/cloud/freeModelsFallback.ts`, migration `0090`) runs
Muse Ember 1.1, MiniMax M3.1 Flash, GPT-6 Luna and Claude Haiku 5.5
(80K estimated input limit), plus Particle-1, GPT-6.1 Terra and GPT-6.2 Sol on
paid plans. The setting `free_models_own_key` controls this rollout (`off`,
`testers`, `all`). If a deployment narrows the inference list, DAEX's key
directly serves viewers in `GRAVITY_COUNTRIES` outside `GRAVITY_INFERENCE_COUNTRIES`
without calling Gravity Inference (still enforcing consent v2+, the GitHub
lock, Gravity ads meter, and the daily bar).
It is also the paid fallback of the models Gravity hosts: only for an account whose yes is to
terms version 2 or newer (they name other model providers); a
call Gravity refuses under an older yes gets the
answer it gets without it. Tried first (`only`, or a chat inside its
stretch), any refusal there sends the call on to Gravity; after Gravity
couldn't answer the call (its capacity, a call still uncovered after the
server's card request, unreachable or no stream within 190 s, a 5xx, a limit
of its own, DAEX's key refused, or a model it dropped), only a refusal of the request
itself (400, 413, 422) reaches the person. A user slowdown returns a 429 with a bounded
`Retry-After`. User suspensions and policy refusals stop the call. None of
these three outcomes triggers fallback or a shared outage alert. Configuration: the
secret `OPENROUTER_FREE_MODELS_KEY` (`wrangler secret put
OPENROUTER_FREE_MODELS_KEY [--env production]`) and the var
`FREE_MODELS_FALLBACK` (the highest the instant `free_models_fallback`
setting may go: unset or `off` is a hard off, then `on`, then `only`, which
sends every call it serves there first). Its spend is bounded by each
account's bar, kept in `cloud_free_model_spend` with running calls held in
`cloud_free_model_holds`, and for every account together by the instant
`free_models_fallback_hard_daily_usd` setting (default $40 a UTC day, one
owner email when it stops a call; until its real cost is in, a call counts at
what no bill for it can pass: `estimateMicros` in `freeModelsFallback.ts`). Past `free_models_fallback_daily_usd`
(default $20) the owner gets one email and nothing stops. It is part of the
month's cost estimate, and the daily report has its own line. An unverified
Free account has a smaller daily limit (a call goes only when a
usual answer still fits, so one very long answer can end past it), and ten ad
requests in a row with no ad to show, a long turn's timed ones too, pause these
calls for the account until one comes (migration `0156`). Before a rollback to a Worker from before 0156, set
`free_models_fallback` to `off`, and check that Terra and Sol answer nobody:
that Worker has no cap for every account together. Its minute cron also settles
a stopped answer whose cost it can't read at a guess, which gives that call's
room in the cap away. So once the new one is back, turn the setting on again
only after the next midnight UTC, when a new day's cap starts.

## The account lane index

`GET/PUT /account/lanes` (`src/accountLanes/routes.ts`, migration `0039`)
keeps each machine's lanes (name, branch, machine, PR) so a client can offer
them as mentions with no computer awake.

- A brain's PUT replaces the lanes of one machine. The same hash does nothing.
  The caps are 500 lanes a machine and 5,000 an account. A browser PUT answers
  403; CORS allows GET only.
- GET filters by `project_id` or `project_key` and by `pr`. Each row has the
  machine name, `online` (with the cloud state), and `cloud: true` for an ADE
  Cloud computer.
- The rows go when the machine leaves the account (`dropAccountLanes`, best
  effort; a failure logs `account_lanes.machine_lanes_delete_failed`).

## Spend cap totals

`GET/POST /account/spend` (`src/spendCap/routes.ts`, migration `0090`) keeps
what pay-per-use chat turns cost, so the spend cap (ADE-233) counts every
computer the same way. The cap's rules are account settings (push relay,
`usage.spendCap` under the repository scope and `all`); this route only counts.
The machine side is `apps/desktop/src/main/services/usage/spendCapAccount.ts`.

- **POST** (machines only; a browser Origin answers 403): `{ turns, machineKey? }`,
  at most 100 turns. A turn is `{ turnKey, repoKey, provider, costUsd,
  estimated, finishedAt }`. The key is `(account, turnKey)`: a re-send is
  `unchanged`, a changed cost `replaced` (never added), a new one `inserted`.
  The first report's finish time and machine stay.
- **Clock skew:** `finished_at` is the machine's time clamped to the server's
  now. A turn older than 8 days answers `too_old`; an unreadable one `invalid`
  (a cost below 0 or above $10,000, a repo key that is not `repo:host/owner/name`).
- **Daily bound:** 5,000 rows added or changed per account per UTC day
  (`ACCOUNT_SPEND_MAX_WRITES_PER_DAY`), claimed in one conditional upsert on
  `account_spend_days` (`count + n <= bound`, `changes === 1`) before the
  writes; a write that changed nothing gives its slot back. Past it, a turn
  answers `daily_limit` and the machine retries an hour later. Requests also
  count against the `spend` bucket (120 a minute).
- **GET** `?repo=&day=&week=`: dollars since the caller's day and week start
  (epoch ms, computed in the cap's time zone; a day start more than 27 hours
  back or a week start more than 8 days back answers 400). `project` sums every
  address the account project list has for the repository, so a renamed
  repository keeps its turns; `allProjects` sums the account. Each sum has
  `byProvider`, `estimated` and `machines`. The web client's exact origin may
  read.
- **Retention:** rows go 15 days after their finish (the minute cron, 500 a
  tick), day counts after a week, and both with the account
  (`accountDeletion.ts`).

## Lane sharing

One account (the giver) gives another account (the receiver) limited access
to one lane on one of the giver's machines (`src/laneShares/routes.ts`,
migrations 0023–0025 and 0113, shapes in `src/laneShares/contract.ts`). This Worker is
only the index and the revocation list. It holds no detailed rights, and a
grant here never opens a machine: the host keeps the rights and redeems the
guest's ticket on each guest connection. A guest's account token goes only to
the directory; a host sees a one-use ticket. The product rules are in
[Lane sharing](../../docs/features/lanes/lane-sharing.md).

**Host rules under any rights.** A guest's input reaches services written for
the owner, so the host turns off each interpretation it does for the owner:

- A guest's text is a plain prompt: no slash command, `!` line, `/side`,
  `/memory`, custom command, skill or `@chat:`-style expansion. The host
  refuses a guest message that starts with `/` or `!`
  (`lane_share_plain_text_only`): a send, a steer, a draft and its edits, a
  card answer, and the first input of a CLI session. A guest's draft goes
  only to an existing chat.
- Only the owner answers a permission or secret card (a project secret, an
  MCP server, an integration connect, the Mac real-input lease, a
  shared-desktop consent, an MCP App call) or a card kind with no mapped
  right. A guest sees "Waiting for the owner". With Decide, a guest can't
  choose "for the whole session", and approves a plan only when its return
  mode is one the owner allowed.
- A guest's thread comment goes with a send only when the owner names it, and
  the agent reads it as another person's text.
- Typing into a CLI session gives a shell's reach, so only the typing right
  allows it, and never on a Windows host. Each submitted line counts as one
  message.
- A guest reads no git-ignored file (such as `.env`) and nothing under
  `.ade/`, also through a link.
- The mode lock holds the mode a turn really runs in, from the provider's
  settings. A mode the host can't map is refused. A guest changes only a chat
  it started. With no model in the lock, a guest starts nothing.
- The host enforces the end date on every action. When a share ends, is
  revoked or left, or loses send and steer, the host removes its guest's
  unstarted queued messages.
- The host admits a guest only when its rights row names the grant's lane.
  Message and draft limits are counted in one step.
- "Hide machines" removes every device and machine name, id and platform.
  "History before the share" off removes earlier previews, summaries, goals,
  comments and subagents from every read.
- `lane_share.*` actions are user-only, except three (see the lanes doc). A
  guest's commands are a fixed list, with no runtime RPC channel. An agent can
  only list shares, make a Watch share (at most 5 an hour per machine) and
  stop one.

**The directory's rules:**

- Every route takes the account bearer and checks the caller against the row.
  A pending invite matches only an address Clerk VERIFIED for the caller, read
  via `CLERK_SECRET_KEY` behind a short-TTL D1 cache (`lane_share_clerk_cache`,
  migration 0113, updated by Clerk `user.created`/`user.updated` webhooks;
  open/accept re-check live on cache miss; without `CLERK_SECRET_KEY`, invitee
  routes answer 503).
- A share-back (`shareBackOf`) resolves the other party directly from the active
  grant's user ID server-side without probing caller-supplied emails.
- A grant the caller may not see answers 404, as an unknown id does.
- At most 5 guests (pending and active) per lane. An invite lasts 24 h. A
  second invite to the same address refreshes the pending one.
- Spam limits (`lane_share_invite_days`): 20 invites and re-sends per giver
  per UTC day, 5 invite emails per canonical address per day (lowercase, no
  `+tag`, no Gmail dots), 2,000 invite emails a day in all, and one email per
  invite per 10 minutes, 5 in its life.
- 120 Clerk reads per account per UTC hour. Past that, routes that need Clerk
  answer 429, and "Shared with me" leaves out pending invites.
- The invite email (Resend) names the cleaned giver name, no project or lane,
  and has only ADE's invite link. A failed send still succeeds with
  `emailSent: false`.
- The host read lists every live grant of the machine with `createdAt`, and
  once active `acceptedAt` and `receiverName` (the cleaned Clerk name stored
  at accept, `receiver_label`). The host drops a cached grant not in the list
  and uses only this name as the guest's author. `closed` lists final grants.
- `POST /lane-shares/:id/connect` gives the receiver of an ACTIVE grant the
  relay address (sealed as `wss://…/connect/g1.<token>` when
  `GUEST_RELAY_ADMISSION_SECRET` is configured so guests never learn the raw
  `machineKey`, else `wss://…/connect/<machineKey>`, never LAN or tailnet), the
  host's last report, and a one-use ticket bound to the guest's DPoP key
  (`dpopThumbprint`). The giver gets 404; a closed grant 410. The ticket is 32
  random bytes, lives 2 minutes, is stored as a hash, and a grant mints at most
  30 an hour.
- `POST /lane-shares/host/redeem` (a giver's machine only, no browser Origin)
  spends the ticket in one conditional UPDATE and answers the receiver, lane,
  DPoP key and the grant list. Every failure is the same 404. The host admits
  only a hello signed by that key. `POST /lane-shares/host` supports conditional
  `sinceEtag` polling (returning `notModified: true` when no grant changed or
  expired).
- With `GUEST_RELAY_ADMISSION_SECRET` configured, expired tokens (2-minute TTL)
  are rejected at the relay edge before reaching the Durable Object, and a
  revoked guest cannot mint new tokens (while any in-window token is still
  refused at host ticket redemption); without it, the host drops a hello without
  a valid ticket and DPoP proof before calling the directory.
- Clerk `user.deleted` closes every live grant given by or to the account.
- The cron writes the clock-derived states, deletes rows closed 90 days ago,
  budget rows older than a week and tickets older than an hour.

### Share links, join requests and guest wakes

Routes and shapes: `src/laneShares/linksContract.ts` (migration 0114);
handlers: `src/laneShares/links.ts`.

- **No grant without the owner.** A knock link (`lk_` + 32 hex, one per lane,
  reusable; a reset makes a new id and the old one stops) only lets a signed-in
  account ask to join. A one-use link (`lo_` + 43 base64url, only its SHA-256
  kept, shown once, 24 h, at most 5 live per lane) gives its preset to the
  first account that opens it; its rights were stored on the owner's machine
  when it was made. Visiting a link shows the owner's name, the lane label and
  the role, never the machine or the rights.
- **Requests** (`lr_` + 32 hex) are `join`, `upgrade` (a guest asks for a
  bigger role, through its grant) or `wake`. 20 asks per account per UTC day,
  20 open per lane, a 280-character note, a 24 h wait after a deny for the
  same ask, and an unanswered request closes after 7 days. The owner sees the
  requester's name, verified address and GitHub login from Clerk.
- **Approve** goes through the lane's machine (`approve` needs the caller's
  `machineKey`): that machine stores the rights first, then the directory makes
  or changes the grant (`origin: "request"`, also for an ask made through a
  knock link). `origin: "link"` is a one-time link claimed with no approve. An
  upgrade that finds the guest gone, or a wake for a guest who left, answers
  `410`; a wake the cloud refused stays open to approve again. A `wake` stores no
  rights and its lane's computer is the one asleep: `?machineKey=` lists every
  wake ask of the account, and any machine of the owner may approve one.
  Deny needs no machine.
- **GitHub-bound invites** (`receiverGithub: { id, login }` on
  `POST /lane-shares`, no `receiverEmail`): stored as `github:<id>`. Only an
  account Clerk VERIFIED for that GitHub id can open or accept it; no email is
  sent (the owner sends the link). Grants bound to an account with no address
  to show (`account:<userId>`, from a link, a request or a share-back) show
  `receiverEmail: ""`.
- **Guest wake** (`POST /lane-shares/:grantId/wake`): only for a lane on a
  DAEX Cloud computer whose owner turned on "Guests can wake" (lane settings,
  default 120 minutes a UTC day, at most 12 h, at most 12 wakes a day per
  lane). Otherwise it files a `wake` request for the owner. A lane on a
  personal computer answers `not_cloud`.
- **Account deletion** closes the account's links and open requests with its
  grants.

### Moving a chat to the other person

The owner, or a guest with Collaborate, can move a chat of the shared lane,
with its unpushed work, to a computer of the other person (see
[the lanes doc](../../docs/features/lanes/lane-sharing.md#moving-a-chat-to-the-other-person)).
The directory carries none of it: the move goes over the guest connection
(`laneShare.move`) and the machines' runtime actions.
`POST /lane-shares/:id/move` is different: it moves the owner's grants to
another machine of the same account.

- The receiving person consents on their own machine: refused by default, 15
  minutes, once, ended by a revoke, a leave, the share's end or a pause. One
  move at a time per share.
- The host binds each step to the guest's grant and lane (from its own role),
  the move id and the consent. No chunk moves without an accepted consent.
- Only a fixed list of fields moves; the receiver refuses any other. No
  sign-in, token, credential, provider session, environment, MCP
  configuration or secret moves.
- The bundle goes in 384 KiB chunks, at most 50 MiB, SHA-256 checked. The
  receiver runs `git bundle verify`, accepts one expected ref, fetches with
  hooks off and no submodules, and puts the work in a NEW lane on a new
  branch, in plan mode, with its own sign-ins.
- When the owner starts a move, the owner's account email goes to the guest,
  so the guest's computer can share the new lane back.

## Texting a scout

`/cloud/scout-texts` (`src/cloud/scoutTexts.ts`, `src/cloud/photon.ts`): an
account texts one scout over Photon's shared iMessage lines. How it works:
[`docs/features/bots/README.md`](../../docs/features/bots/README.md#texting-a-scout).

- Off until the var `SCOUT_TEXTS` is set (`all`, or user ids with commas).
  `SCOUT_TEXTS_SEATS` caps the people (25).
- `SCOUT_CALL_CARDS` = `on` puts the scout's call address and a “Call in DAEX”
  link on the contact card it texts. An iPhone app from before voice calls
  can't open that link. A card already saved on a phone never changes.
- Secrets: `PHOTON_API_KEY`, `PHOTON_PROJECT_ID`, `PHOTON_WEBHOOK_SECRET` (the
  destination's `whsec_…`, shown once when it is made). Also needs the
  `WEBHOOK_RELAY` binding and `CLOUD_CHAT_MASTER_KEY`.
- The Photon destination: this Worker's `/cloud/scout-texts/webhook`, API
  version `2026-07-01`, events `message.received` and `message.updated`. Ping it
  after a change: `POST /v1/projects/{id}/webhooks/destinations/{id}/pings`.

## Account projects

The account keeps a list of its projects (`src/accountProjects`, tables in
migration 0028, shapes in `src/accountProjects/contract.ts`). A project is a
GitHub repository. A copy is one folder of that repository on one machine.

| Route | Who calls it | What it does |
| --- | --- | --- |
| `GET /account/projects?since=<cursor>` | phone, web, brain | Projects that changed after `since`. No `since`, or an old one, gives the whole list with `reset: true`. |
| `GET /account/projects/changes?since=<cursor>` | phone, web, brain | Waits for a change. It answers `{ cursor }` at once when the cursor is not `since` or a change comes, else after 45 s. |
| `POST /account/projects` | phone, web, brain | An explicit add. It returns the existing project when the account has it, and brings back a removed one. |
| `POST /account/projects/:id/remove` | phone, web, brain | Removes the project from the list and keeps a tombstone. Local folders stay in place. For an unpublished DAEX-hosted repository, the client must send `{"confirmHostedDeletion":true}` after showing the retention warning. Otherwise the server returns 409 for a live project. On confirmation, writes stop immediately and the owner has 30 days to restore it before automatic deletion. |
| `PUT /account/projects/copies` | brain only | Replaces all copies of one machine in one request. A browser Origin is refused. |

Every route takes the account token, and every statement names the caller's
`user_id`. An id of another account answers 404, the same as an unknown id.

Identity rules:

- The key of a project is the host plus GitHub's numeric repository id.
  The address (`repo:github.com/owner/name`) is an alias, and one project
  has many aliases.
- An add with only an address returns the project that has that address.
- When an id arrives for an address-only row and another row has that id,
  the two rows merge. The address-only row keeps its id with `merged_into`
  set, and its aliases and copies move.
- A fork has its own id, so it is its own project.
- A removed project stays removed when a machine publishes it again. Only
  an explicit add brings it back.
- Each write plans against a snapshot and goes as one D1 batch. The batch
  first checks that the account's counter has not moved since the snapshot.
  A write that loses that check, or a race on a unique key, plans again
  (up to eight tries, with a short random wait).
- Copies are listed only for a machine that is still on the account.

Limits per account: 500 live projects, 1,000 rows (the oldest tombstones go
first, and a client with an older cursor then gets the whole list), 20
aliases per project, 200 copies per machine, 2,000 copies in all, and 256 KB
per request body. The list does not go in the push relay's account settings
(5,000 keys).

A machine does not ask on a timer. The heartbeat answer
(`POST /account/machines/register`) carries `accountProjectsCursor`, and the
machine reads the list only when that number changed. A machine publishes its
copies only when they changed. Removing a machine, or replacing its key,
deletes its copies (best effort; a failure goes to Sentry as
`account_project.machine_copies_delete_failed`). A failed cursor read leaves
the field out of the heartbeat answer and goes to Sentry as
`account_project.heartbeat_cursor_failed`. A Clerk `user.deleted` deletes
every row of the account.

The wait (`src/accountProjects/changes.ts`) must cost nothing while nothing
changes. The Worker holds the request and the 45 s timer: Cloudflare does not
bill a Worker for time. The account's `ProjectChanges` object holds one
hibernating WebSocket for each wait, and Cloudflare does not bill an object
that can hibernate. A timer, a pending promise or `socket.accept()` in that
class makes each wait billed again. The number to look at is the object
duration (GB-seconds) of `ade-account-directory-production`. The Worker reads
the cursor again after its socket opens, so a change in that gap is not lost.
There is a limit on open waits for each account (`MAX_WAITS`). Past it, and
when the object goes away, the answer is a 503 and the app asks again later.

## GitHub App sign-in

The account holds one ADE GitHub App sign-in (`src/githubApp`, tables in
migration 0029 + 1-step account auth columns in migration 0128, shapes in
`src/githubApp/contract.ts`). This Worker keeps the refresh token sealed and
renews the access token. Clients get the access token only. The refresh token
and the client secret never leave the Worker.

| Route | Who calls it | What it does |
| --- | --- | --- |
| `POST /github/app/sign-in` | desktop, CLI, web, phone | Starts a connect and returns the GitHub URL and its `connectMode` (below). 10 per account per 10 minutes. |
| `POST /github/app/auth/start` | web, phone (unauthenticated) | Starts 1-step "Continue with GitHub" (`src/githubApp/accountAuthRoutes.ts`): creates a `flow_kind = 'account_auth'` row, returns `authorizeUrl` (`install` or `authorize` mode) + `redeemSecret`. Requires a trusted web `returnTo` or iOS scheme; IP rate-limited. |
| `POST /github/app/auth/redeem` | web, phone (unauthenticated) | Atomically claims a confirmed `account_auth` row matching both `redeemSecret` and the callback's one-time `callbackCode`, resolves/creates the Clerk account (`src/githubApp/clerkAccountAuth.ts`, blocking 2FA bypass and locked accounts), mints a single-use Clerk sign-in ticket, saves the `github_app_grants` row, and returns the ticket. IP rate-limited. |
| `GET /github/app/callback` | the browser, from GitHub | Spends the state (once, 60 minutes; a GitHub limit gives it back, below), exchanges the code. For `connect`, asks the person to confirm (`POST`, 10 minutes) unless the GitHub user is Clerk-verified for the account. For `account_auth`, seals the GitHub tokens under `status = 'confirming'` (cleaned up by cron if abandoned) and redirects ONLY to the verified client target with a one-time `code` (`callbackCode`). Desktop and CLI get a page; the phone gets `ade://github/connected?...` or `ade://github/auth?...`; the web gets its `returnTo` with `githubSignIn`/`githubAuth`, `status`, `setup`, and (for `account_auth`) `code`. |
| `GET /github/app/sign-in/:id` | the client that started it | `pending`, `done`, `failed` or `expired`, with `setupAction` and `connectMode`. Another account gets 404. |
| `POST /github/app/token` | every signed-in client | The access token and `useForSec`. Renews it when due. 120 per account per hour. |
| `GET /github/app/status` | every signed-in client | Connected or not, the state, and the GitHub login. No token. |
| `DELETE /github/app/grant` | every signed-in client | Deletes the token at GitHub and the grant. |
| `POST /github/app/adopt` | machines only | Moves a machine's device-flow token to the account when the account has none. |
| `POST /github/app/retire` | machines only | Deletes a machine's old token at GitHub. Refuses the account's live token. |
| `GET /github/app/installed` | the browser | The App's Setup URL page (unused while the App asks for OAuth during installation: GitHub sends the browser to the callback). Ignores `installation_id`. |

Which GitHub page a connect opens (`connectMode`):

- `install_and_auth`: GitHub's one screen that installs DAEX for GitHub on the
  repositories the person picks and authorizes it
  (`/apps/daex-for-github/installations/new?state=`, the App's "Request user
  authorization (OAuth) during installation" setting). A user token sees only
  repositories the App is installed on, so a sign-in alone left new accounts
  with none (the "connected, then 404" trap). GitHub takes no PKCE on this
  page, so the code is exchanged with neither a verifier nor a
  `redirect_uri`. The state, its 60 minutes, the constant-time redirect check
  and the confirm page stay the same.
- `oauth_reauth`: the sign-in alone (`/login/oauth/authorize`, PKCE S256),
  when the account's grant already reaches an installation.
- The body's `mode` picks one: `install`, `authorize`, or `auto` (what
  current clients send): install unless the active grant reaches an
  installation (`GET /user/installations`); a grant that needs signing in
  again only signs in. No `mode` (a client from before the install flow) is
  `authorize`, so an older app keeps the sign-in it always had.
- GitHub's install page returns to the App's **first** callback URL, not to a
  `redirect_uri`, so only that Worker may offer it: the var
  `GITHUB_APP_INSTALL_CALLBACK_ORIGIN` (production: its `workers.dev`
  hostname, which every client calls) names it; an install-mode sign-in
  expects its callback there whichever hostname started it. Unset (a dev
  Worker sharing the App), every mode signs in only. Change it with the App's callback URLs. GitHub shows an account
  that already has the App its installation settings, not a way back, so
  clients offer "Already installed? Sign in instead" (`mode: authorize`)
  while they wait; turning on the App's "Redirect on update" also brings
  that person back.
- GitHub's `setup_action` comes back on the callback: `install`, `update`, or
  `request` (an organization's owners must approve). A `request` with no code
  connects nothing: the sign-in ends `failed` with `resultCode: "requested"`
  and the client says a request went out. An install DAEX did not start (no
  state, or an unknown one, with a `setup_action`) gets the "installed" page
  and its code is never exchanged. `installation_id` is never trusted.
- The confirm page is skipped, and the grant saved at once, only when the
  GitHub user who came back is the account's Clerk-verified one
  (`oauth_github`): the same person owns both sides. No verified GitHub in
  Clerk, another id, Clerk not answering, or an account connected to a
  different GitHub user now: the page asks, as before. The
  `sign_in_completed` log line says which (`confirmedBy`).
- Each step is one server-side `ade_github_app_connect` (`started`,
  `returned`, `connected`; `connect_mode`, `status`, `setup_action`). A failed
  callback is a Sentry warning tagged with its kind, client, connect mode and
  setup action, never a code, state or token. A person who presses Cancel, at
  GitHub or on the confirm page, is only logged (`sign_in_cancelled`).
- GitHub can limit the code exchange (429), since every Worker shares its
  addresses. A wait of up to 5 s is waited out in the callback, then the code
  is exchanged once more. For a longer one, or a second 429, the sign-in goes
  back to `pending` and every client's browser gets a "GitHub is temporarily
  busy" page. Its Try again button loads the same address, so the state and
  GitHub's unused code (good for 10 minutes) finish the sign-in. A wait of over
  9 minutes, or more than 10 tries, ends the sign-in as failed. Each wait is
  logged (`sign_in_waits_for_github`); Sentry hears of five sign-ins that had to
  wait within an hour, at most once every 30 minutes.

Renewal with one writer:

- A served token carries `useForSec`, counted to 20 minutes before GitHub's
  expiry. A client stops 30 s before that and asks again, so all clients
  share one stop time.
- The Worker refreshes 15 s after that stop time. A request in those 45 s
  waits on the Worker for at most 15 s, then renews.
- One request takes the lease (one conditional D1 update, 45 s). The others
  read the row for up to 3 s, then answer 503 `renewing` with `retry-after`.
- `bad_refresh_token` ends the grant (409 `needs_reauth`). 429, 5xx, a
  network failure and a 200 with no token back off 1 minute, doubling to
  1 hour. Meanwhile the old token is served for a short time while it is
  safe, else 503 `github_unavailable`.
- A lease left past its time means the holder died. If GitHub had taken
  that refresh, the next one gets `bad_refresh_token` and the reason is
  `unpersisted_refresh`.
- A client that gets a 401 sends the token's SHA-256. The Worker asks GitHub
  about it at most once a minute per account and renews at once when GitHub
  no longer knows it.

The cron makes no query except at minute 17 of each hour (it deletes
sign-ins and limit rows older than a day) and at 03:17 UTC (it renews up to
50 grants whose refresh token ends within 30 days and whose access token no
client can still use). A new sign-in deletes the previous token at GitHub
(one token, never the whole authorization). A Clerk `user.deleted` deletes
the token at GitHub where it can, then every row of the account.

Secrets `GITHUB_APP_CLIENT_SECRET` and `GITHUB_APP_TOKEN_KEY` (32 bytes,
base64) turn the routes on. Without them every bearer route answers 503
`github_app_not_configured` and nothing else changes. The vars
`GITHUB_WEB_BASE_URL` and `GITHUB_API_BASE_URL` let a local run point at a
fake GitHub.

### The second sign-in: DAEX Upstream

[DAEX Upstream](../../docs/features/ade-cloud/upstream.md) opens pull requests
in projects that did not install the App, so it has an OAuth app of its own
(`UPSTREAM_GITHUB_APP`, scope `public_repo`, tables in migration 0148). It uses
the same code: the state, the confirm page, the sealed tokens, the one writer
for a renewal and the cron. The differences:

- Vars and secret: `UPSTREAM_GITHUB_CLIENT_ID`,
  `UPSTREAM_GITHUB_CALLBACK_ORIGIN` and the secret
  `UPSTREAM_GITHUB_CLIENT_SECRET`. Its only callback is
  `GET|POST /github/upstream/callback`.
- The routes for a client are under `/cloud/upstream/github`
  (`src/cloud/upstreamGithubAccount.ts`).
- `POST /cloud/upstream/github/token` needs a `repo`, answers only for a
  project the account has a task in, and refuses a request from a browser.

### DAEX Verify

[DAEX Verify](../../docs/features/ade-cloud/verify.md) is under `/cloud/verify`
(`src/cloud/verify.ts`, migration 0180): `home`, `repos/:owner/:name` (settings,
`runs`, `memory/:ruleId`, `snapshot-health`), `claim`, and `runs/:runId`
(`update`, `publish`, `cancel`, `findings/:findingId/feedback`). It reads GitHub
with the account's App sign-in. `POST /cloud/internal/verify-event` takes pull
request events from the relay, and a publish goes back through the
`WEBHOOK_RELAY` binding, both with `CLOUD_EVENT_WAKE_SECRET`.

## Sign-up analytics

`POST /webhooks/clerk` takes Clerk's `user.created`, `user.deleted`,
`email.created`, `session.revoked`, and `session.removed` webhooks (Svix-signed
with the secret `CLERK_WEBHOOK_SIGNING_SECRET`). `user.created` and
`user.deleted` send one PostHog event each, `ade_signed_up` or
`ade_account_deleted`, with the secret-free project token
`POSTHOG_PROJECT_TOKEN`. `session.revoked` and `session.removed` clean up
device OAuth grants associated with that Clerk session. The minute cron also
reads each such session from Clerk's Backend API (`GET /v1/sessions/:id`,
`CLERK_SECRET_KEY`) every 6 hours while it is open, and a revoked or removed
session (or one Clerk no longer has, for a user that still exists) gets the
same cleanup, so the result does not depend on the delivery
(`clerk_session_checks`, migration 0115). An ended or expired session leaves
the grant alone. Subscribe the Clerk webhook endpoint to all five event types.
The event uuid comes from the Clerk
user id, so
a retry, or the weekly backfill, never makes a second copy. An account whose
Clerk private or public metadata holds `ade_internal: true` (tests, smoke
users, the team) is sent with `is_internal: true`. Details and the weekly
reconcile (`scripts/analytics/reconcile-signups.mjs`,
`.github/workflows/analytics-reconcile.yml`) are in `docs/logging.md`,
"Sign-up (server-side)".

### The new-device email

The same webhook takes `email.created` for Clerk's "Sign in from new device"
template (`newDeviceEmail.ts`); every other email Clerk makes is acknowledged
and left alone. With that template's "Delivered by Clerk" off, DAEX sends the
notice itself through Resend, and sends none for a DAEX Cloud computer's own
sign-in: a cloud computer's join notes the address it came from
(`cloud_quiet_sign_ins`, migration 0072), and a sign-in from that address for
that account in the next 15 minutes (an IPv6 address by its /64) stays quiet,
once per join. An account whose address is at `example.com` (a smoke or test
account) gets none (`cloud.new_device_email`, outcome `example_address`).
Every other new-device sign-in gets DAEX's notice: the device,
location, address, the time in UTC, and the steps to take in DAEX. A failed
send answers 5xx, so Clerk delivers it again, under Clerk's email id as the
Resend idempotency key. While Clerk still delivers the template, DAEX sends
nothing and logs whether the sign-in would have stayed quiet
(`cloud.new_device_email`).

Before its event, a `user.deleted` deletes what the account server keeps for
the account (`accountErasure.ts`: lane shares, the getting-started email,
projects, the GitHub App grant, then `cloud/accountDeletion.ts`, which ends
with the push relay's purge). The machine list and the computers' logs go too
(`forgetDeletedAccountComputers`). Some rows stay under the one-way hash
`deleted:<sha256>`: the anti-abuse claims, blocks (with their email and
network hashes), abuse events, owner alerts, referrals, survey rewards and
paid promo codes (with the hashes of the computers the account was seen on),
and the computers', iPhones' and DAEX Free Models' usage and cost rows for the
cost report. Its network rows (`cloud_free_ip_accounts`,
`cloud_unverified_ip_accounts`) and its sign-up address (`cloud_signup_ips`)
stay under that hash too, but only for the rest of their seven days
(`pruneUnverifiedSpend`, hourly), so deleting an account doesn't empty its
network's counts. How much of each charge the spending backstop has counted
(`cloud_unverified_meters`) stays there for up to three days, so a late bill
adds only the rest to the hourly total, which names nobody. An account with a
plan, a gift or GitHub is not on that count, and its deletion adds nothing to
it (`deletionMeterStatements`). The `cloud_accounts` row stays under the
account ID, marked deleted, so the minute cron deletes a computer whose create
was still running.

Tokens are checked offline, so a computer still signed in can write again
until its token expires (about an hour for a device sign-in). Until then the
account is refused a new computer, launch, iPhone or card page (404
`not_found`), and its model calls keep the limits it had. The webhook
records the account in `account_erasures` first, and the minute cron runs the
whole deletion again at 15 min, 75 min, 3 h and 24 h; the row goes after the
last run. While the row is there, a machine register call for the account
answers `403 machine_revoked`, re-pair included: the deletion also deleted the
account's revocations, and the brain stops its heartbeat on that code. The webhook relay reads that list (`GET
/cloud/internal/deleted-accounts`, secret `CLOUD_EVENT_WAKE_SECRET`) on each
cron run after the deletion and after each repeat, and purges its own rows
for each account. Nothing cleans up after the last repeat, so a Clerk
`user.created` or `user.updated` about a day old or older writes only once Clerk
confirms the account (`signupAnalytics.ts` `accountIsGone`). The privacy
policy's Retention section lists what stays; change it with this code.

## Sentry

Only `production` reports: `env.production` sets `SENTRY_ENVIRONMENT`, and
anything else (this development Worker, `wrangler dev`) is `development`,
which `apps/worker-common/src/sentry.ts` never sends. The minute cron checks in to one Sentry
cron monitor, `account-directory-cleanup` (`CLEANUP_MONITOR_CONFIG` in
`src/index.ts`); change its schedule with `triggers.crons`.

## Local checks

```sh
npm install
npm run typecheck
npm test
npm run build
```

`npm run build` is a Wrangler dry run and does not deploy.

## Cloudflare deployment

Development and production are separate, so development users and heartbeats
never enter the production directory:

- Development: `https://ade-account-directory.arulsharma1028.workers.dev`
- Production: `https://ade-account-directory-production.arulsharma1028.workers.dev`
  (D1 `ade-account-directory-production`)

To set up either one:

1. Create the D1 database and put its UUID in `wrangler.jsonc`.
2. Set the Clerk values: `CLERK_JWKS_URL`, `CLERK_ISSUER`,
   `CLERK_OAUTH_CLIENT_ID` and the secret `CLERK_SECRET_KEY` (approvals, emails,
   lane share invites). Register `https://<worker-host>/device/callback` as a
   redirect URI of the Clerk OAuth application.
3. Set `WEB_CLIENT_ORIGIN` (and optionally comma-separated
   `WEB_CLIENT_EXTRA_ORIGINS`, the cross-origin web-client callers that may
   send an account bearer), `PUSH_RELAY_URL`, and the secret
   `DIRECTORY_AUTH_SECRET` (the same value as on the push relay).
4. Create the R2 buckets before the first deploy that binds them
   (`wrangler deploy` does not create buckets): `ade-diagnostics`,
   `ade-cloud-chats` and their `-production` copies. A missing diagnostics
   bucket only makes `/diagnostics/upload` answer `503`.
5. Give both diagnostics buckets a 30-day expiry rule. The Worker never
   deletes a report, and the 30 days are a term of the cost ceiling (90 days is
   about 18 GB, past the free tier):

   ```sh
   npx wrangler r2 bucket lifecycle add ade-diagnostics-production \
     expire-reports reports/ --expire-days 30
   ```

6. Set the ADE Cloud secrets (`npx wrangler secret put <NAME> [--env production]`;
   `wrangler.jsonc` explains each):
   - `AGENT37_API_KEY` (required for ADE Cloud).
   - `AGENT37_WEBHOOK_SECRET` (the status webhook; from
     `scripts/register-agent37-webhook.mjs`).
   - `CLOUD_CHAT_MASTER_KEY` (saved copies, the queue, the per-computer free
     plan key) and `CLOUD_LAUNCH_JOIN_KEY` (the server launcher).
   - `RESEND_API_KEY`, `CLOUD_ALERT_EMAIL` (else `cloud.email_skipped`), and
     optional `RESEND_WEBHOOK_SIGNING_SECRET` for `POST /webhooks/resend`
     (Svix-signed `email.failed`, `email.bounced`, `email.complained` →
     `email_suppressions`, migration 0179).
   - `CLOUD_EVENT_WAKE_SECRET`, the same value on the webhook relay. It
     also lets the webhook relay read the list of deleted account IDs.
   - `CLOUD_OWNER_TOKEN`, and the Stripe secrets.
7. Deploy with `npm run deploy:production` (or `npm run deploy` for
   development). Each script checks only its own environment's configuration
   (it refuses without `DIRECTORY_AUTH_SECRET` and `PUSH_RELAY_URL`), applies
   the remote migrations, then deploys. A merge to `main` that touches this
   app runs the production deploy (`.github/workflows/deploy-web.yml`). Check
   with `npx wrangler d1 migrations list DB --remote --env production`.
   `0052_pricing_v2.sql` converts stored hours from Small-hours to
   Medium-hours and must not run twice or apart from its Worker: the deploy
   script's order (migrations, then the Worker at once) is the one that is
   safe. It leaves `extra_reported_milli` (and its `cloud_account_days`
   snapshot) as it is: Stripe's meter identifiers count from it, so halving
   it would bill reported hours twice. Computers made and free periods rolled
   by the old Worker between the migration and the deploy keep old numbers
   (Small 1000, free 100,000): right after the deploy, run the follow-up SQL
   in the migration's header once (it is safe to run again). Rerun `scripts/stripe-setup.mjs` (new 2¢ Pro and Max extra-hours
   prices, new product descriptions) and update the
   `STRIPE_EXTRA_HOURS_{PRO,MAX}_PRICE_ID` vars before that deploy. The old
   Pro and Max ids are already in `STRIPE_EXTRA_HOURS_RETIRED_PRICE_IDS`, so
   a subscription that holds one moves to the new price at its renewal.

Release builds use the production origin. Set `ADE_ACCOUNT_DIRECTORY_URL` on a
machine only for a trusted self-hosted override. `ONLINE_WINDOW_MS` (default
150 seconds) is a Worker var.
