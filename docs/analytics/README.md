# Analytics tracking plan

`tracking-plan.json` lists every event any DAEX surface sends to PostHog: its
name, the platforms that send it, the file that owns it, why it exists, and the
properties it may carry (beyond the common ones listed at the top of the file).
`docs/logging.md` holds the privacy rules, consent, budgets and architecture;
this folder is the catalog.

Event names (`ade_*`, `cua_*` for computer use, and `cloud_build_allowance_hit`), survey prefixes (`[ade:pmf]`), and the names of PostHog
objects (dashboards `ADE · …`, transformations, scouts) keep the old product
name on purpose: renaming them would break every series and saved query.

`scripts/check-analytics-tracking-plan.mjs` runs in CI (the `docs`
job) and fails when the code, the plan and the dashboards disagree: an event is
sent but not in the plan, the plan lists an event nothing sends, a desktop or
brain event is declared but never captured, or a dashboard in
`scripts/posthog/dashboard-spec.mjs` uses an event nothing sends.

## Where events come from

| Source | Events | Declared in |
|---|---|---|
| Desktop, brain, CLI, hosted web client | `ade_*` | `PRODUCT_ANALYTICS_EVENTS`, `apps/desktop/src/shared/types/productAnalytics.ts`; properties allowlisted in `productAnalyticsPolicy.ts` |
| Hosted web client before a computer connects | `ade_app_opened` (`source: web_client_boot`), `ade_feature_used` (`feature: onboarding`, `action: web_gate_viewed` / `web_sign_in` / `web_signed_in` / `web_no_machine` / `web_machine_picked` / `web_cloud_started`, plus zero-machine fallback for Focus Home, Tour, and Publish funnel steps, `source: web_pre_connect`) | `apps/desktop/src/renderer/webclient/preConnectAnalytics.ts` (its own closed list), sent from the browser through `app.ade-app.dev/_t/batch/` (`webclient/public/_worker.js`) |
| In-app surveys (desktop and web) | `survey shown`, `survey dismissed`, `survey sent` | the same list; sent by `main/services/analytics/surveyService.ts` on desktop and `apps/account-directory/src/surveys/analytics.ts` (via `webclient/adapter/surveys.ts`) on hosted web |
| iOS | `ade_mobile_*` | `ADEAnalyticsEventName`, `apps/ios/ADE/Services/ProductAnalytics.swift` |
| Marketing site | `ade_marketing_*` | `MARKETING_ANALYTICS_EVENTS`, `apps/web/src/lib/marketingAnalytics.ts` |
| Account directory (server) | `ade_signed_up`, `ade_account_deleted` | `apps/account-directory/src/signupAnalytics.ts` (Clerk webhook) |
| DAEX Cloud & Artifacts (account server) | `ade_cloud_*`, `cloud_build_allowance_hit`, `ade_artifacts`, `ade_free_models_*`, `ade_owner_day`, `ade_jev_bonus`, `ade_daex_voice`, `ade_update_control` | `apps/account-directory/src/cloud/analytics.ts` |
| Texting a scout (account server) | `ade_scout_texts` | `apps/account-directory/src/cloud/analytics.ts` |
| DAEX Upstream tasks (account server) | `ade_upstream_task` | `apps/account-directory/src/cloud/analytics.ts` |
| PostHog identify | `$identify` | desktop `productAnalyticsService.ts`, iOS `ProductAnalytics.swift`, hosted web `preConnectAnalytics.ts`, account directory `signupAnalytics.ts` |

The hosted web client sends most events through the connected computer, which
adds that computer's common properties. Before any computer answers there is
nothing to send through, so the web client's own small path covers the way in:
the page opening (every open, `source: web_client_boot`; the computer-routed
open is `source: renderer_startup` and only fires once a computer answers, so
count web opens on `web_client_boot`), the sign-in card, the sign-in, an
account with no computer yet, the first computer picked, and a DAEX Cloud chat
started from the web. It honors the web client's opt-out, Do Not Track and
automated browsers, holds signed-out `web_client_boot` and `web_gate_viewed`
events in memory until the page sees human interaction (three trusted
`pointermove` events, touch, `keydown`, `wheel`, or an explicit sign-in click)
before touching storage or flushing, and its edge proxy (`/_t/batch/` in
`webclient/public/_worker.js`) enforces same-origin `Origin`,
`Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode`, `Content-Type: application/json`,
bot/impossible user-agent checks, and Cloudflare bot signals. It sends
`surface: web`, `client: web`, `is_internal` (a development build, or a browser
marked with `?ade_internal=1`), at most 20 events per browser a day
(20 more for the key steps, `KEY_STEP_ACTIONS`) with a
dedupe window per step, signed out under an anonymous browser id with no person
profile, signed in under the account hash. It is production-only
(`app.ade-app.dev` / `app.daex.dev`, `VITE_POSTHOG_PROJECT_TOKEN` from
deploy-web.yml). Signed-out `web_client_boot` / `web_pre_connect` landings stay
in the web onboarding funnel and are excluded from product active-user
MAU/WAU/DAU charts. `app.daex.dev` / `app.ade-app.dev` also runs privacy-masked Session Replay (`sessionReplay.ts`) through its `/_t/*` proxy (`/_t/array/<token>/config`, `/_t/flags/`, `/_t/s/`) with the same masking rules as desktop, honoring opt-out, Do Not Track, internal markers (`?ade_internal=1` / `?ade_no_replay=1`), and the human-interaction gate. While replay is active, Desktop (`analytics.setReplaySessionId` IPC → `productAnalyticsService.ts`), hosted web (`preConnectAnalytics.ts` and connected `adapter/analytics.ts`), and `daex.dev` (`marketingReplay.ts` → `marketingAnalyticsBrowser.ts`) attach PostHog's active replay `$session_id` to custom events so PostHog links events to recordings, omitting and clearing it whenever replay is off, opted out, or reset on sign-out. Signed-out events stay personless (`$process_person_profile: false`) across desktop, iOS, hosted web, and the marketing site; once signed in (`ade_user_<hash>`), clients omit `$process_person_profile: false` so PostHog processes person profiles and cohorts. The marketing site hands its anonymous distinct id to the web app via `?daex_aid=` (stripped immediately from the URL, validated as a random token, never PII) so `$identify` on web sign-in and `user.created` can stitch pre-sign-up visits to the account.

For account deletion, filter both `ade_feature_used` (desktop and web) and
`ade_mobile_feature_used` (iOS) to `feature = account` and
`action = delete_account`. Each confirmed attempt reports one `outcome`,
`completed` or `failed`, subject to consent and budgets. A failure carries
only a closed `reason` of `signed_out`, `unauthorized`, `refused`, `network`,
`timeout`, `unknown`, or `unavailable` (desktop and web only). The web client
can send the event through `/_t/batch/` with no connected computer. The
event excludes the confirmation text, account details and error messages.
The **Retention & churn** dashboard separates these attempts from
`ade_account_deleted`, which Clerk confirms even if the client timed out.

`ade_signed_up` carries `signup_surface` (`desktop`, `ios`, `web_client`,
`site`, `cli`, `unknown`) and `signup_source` (the first touch: `google`,
`bing`, `chatgpt`, `perplexity`, `claude`, `producthunt`, `github`, `x`,
`reddit`, `hn`, `youtube`, `linkedin`, `direct`, `other`, `unknown`) and
`signup_entry` (the site button that opened the web app within the week
before: `site_cloud_cta`, else `unknown`). Each
client suggests them in the Clerk sign-up's `unsafe_metadata`
(`daex_signup_surface`, `daex_signup_source`, `daex_signup_entry`): the web client's sign-in card
(`web_client`, or `desktop` / `cli` on the `/sign-in?surface=` page those open),
the iPhone app (`ios`). The Clerk webhook keeps only values on its closed lists
and writes `unknown` otherwise. Only the web client knows a source: the
marketing site adds its stored first touch, as one slug, to links into the web
app (`?daex_src=`, `apps/web/src/lib/signupSource.ts`), the home page's cloud
button adds `?daex_entry=site_cloud_cta`, and the web client keeps both until
the sign-up. An ad's campaign rides along the same way: the site's landing
`?daex_src=` (e.g. `free-machines-ad`) or `utm_campaign` becomes `?daex_campaign=`
on links into the web app, with the first touch's `utm_*` (an ad that links
straight to the web app works too: a `daex_src` that is not a source slug is a
campaign). The sign-up sends them as `daex_signup_campaign` /
`daex_signup_utm_*`, and `ade_signed_up` carries them as `signup_campaign` and
`first_utm_source` / `first_utm_medium` / `first_utm_campaign` (also
`$set_once`) only when they are lowercase `[a-z0-9-]` slugs of at most 64
characters. Desktop, CLI and iPhone sign-ups that never passed
through the web app record the surface only. Sign-ups before 2026-12 and
reconcile backfills read `unknown` for both.

### Gravity advertising conversions

DAEX advertises in other AI apps through Gravity; this is separate from the
Gravity ads DAEX shows (`docs/features/ade-cloud/README.md`). It is not
product analytics and never goes to PostHog. The pieces:

- **The click** (`apps/desktop/src/shared/gravityAttribution.ts`): Gravity's
  click parameters (`grclid`, `grcpid`, `grpuid`, `gradid`, `grsig`, `graid`,
  `oppref`), plus the pixel's visitor and session ids and device context,
  checked field by field and carried between DAEX's sites as `?daex_gr=`
  (base64url JSON, 30 days at most).
- **daex.dev** (`apps/web/src/lib/gravityPixel.ts`): loads Gravity's pixel
  through `/gr/` (the site Worker, `apps/web/worker/gravity.ts`, forwards it to
  `api.trygravity.com/proxy/` with only the pixel's own `_gr` cookies),
  keeps a landing click in local storage, and adds it to links into the web
  app. Desktop and CLI sign-ins open `daex.dev/continue?to=<sign-in URL>`
  first (`withSiteAttributionHop`, handled in `apps/web/index.html`), which adds
  the kept click and forwards only to DAEX Web's `/sign-in`. Nothing runs with
  website analytics off, Global Privacy Control on, or for a visitor in the
  EU/EEA, UK or Switzerland (`apps/web/api/region.ts`, asked once per browser
  session; unknown counts as consent-required), and the pixel never loads on
  link pages (`/open`, `/pair`, `/invite`, `/device`).
- **The web app** (`webclient/preConnectAnalytics.ts`): keeps `?daex_gr=` (or
  Gravity's raw parameters, for an ad that lands there) under its own consent
  plus GPC and sends it as `unsafe_metadata.daex_gr` with the Clerk sign-up,
  or in `signupOrigin` of a one-step GitHub sign-up, whose account the server
  makes with the same metadata. Inside another app's browser, "Open in Chrome"
  and "Copy link" carry the kept click (or `?daex_gm=0`, when this browser may
  not measure), since the real browser has its own storage
  (`webBrowserHandoffHref`); that browser applies its own consent and region.
- **The account server** (`apps/account-directory/src/cloud/gravityAdvertiser.ts`):
  the Clerk webhook keeps a valid click in `ad_attributions` and reports
  `CompleteRegistration`; the first paid plan (`billing.ts` `applyAndAnnounce`)
  reports `Subscribe` with the plan's monthly price; the first completed
  person-started agent turn on any signed-in computer (desktop and brain,
  `firstAgentRunReport.ts`, skipped while product analytics is off) calls
  `POST /cloud/first-agent-run`, which reports the custom `FirstAgentRun`
  (`action_source: "app"`) once, and reports `ReturnedSecondDay`
  (`action_source: "app"`) once when a later person-started run arrives at least
  20 hours after `first_agent_run_at`. Only accounts with a
  kept click (or US/CA organic mark) are reported, never one whose ads are off
  (`cloud_sponsored_consent` declined) or an internal one. Sends go through
  `ad_conversion_outbox` and the minute cron, retried inside Gravity's 48-hour
  dedupe window. Switches: `GRAVITY_ADVERTISER` (`on`), the secret
  `GRAVITY_ADVERTISER_API_KEY`, and `GRAVITY_ADVERTISER_TEST_CODE` for
  Events Manager's CAPI test.

## Naming rules

- App events are `ade_` + snake_case, object then verb in the past tense:
  `ade_project_opened`, `ade_update_install_aborted`. iOS adds `mobile_`, the
  marketing site `marketing_`, so one surface's numbers never mix with another's.
- Prefer a new value on an existing event over a new event. Most product facts
  are `ade_feature_used` with an allowlisted `feature`, `action` and `outcome`.
- Names PostHog defines keep PostHog's spelling exactly: `$identify`, and the
  survey events `survey shown`, `survey dismissed`, `survey sent` with their
  `$survey_*` properties. PostHog's Surveys page reads those names.
- Never rename a live event. Add the new one, keep both in the plan while
  dashboards move, then remove the old one from code and plan together.

## Property rules

- Every property is allowlisted per event, and string values are closed enums
  or slugs. Counts are numbers, flags are booleans. No paths, URLs, prompts,
  file names, emails, ids from other systems, or error messages.
- Local ids (project, session) are hashed with a per-install salt before they
  leave the machine.
- Common properties (`surface`, `client`, `interactive`, `is_internal`,
  `app_version`, `release_channel`, ...) are added by each surface's analytics
  client, never by a call site.
- The one free-text exception is a survey answer the person types and chooses to
  send (on desktop or hosted web). It is scrubbed for secrets, email addresses
  and absolute paths, then cut at 2,000 characters, before it is sent to
  PostHog; DAEX's account server checks it (and, on desktop, whether it earns
  the reward) and does not store the text. Always scrub before a cut: a secret
  that a cut splits no longer matches its pattern.

## How to add an event

1. Check whether an existing event and a new allowlisted value answer the
   question. If yes, add the value in the surface's policy and stop here.
2. Add the name to the surface's declaration (table above) and its properties,
   daily and per-minute budgets to the surface's policy.
3. Capture it at the owning service, after the fact it records happened.
4. Add an entry to `tracking-plan.json`: `name`, `platforms`, `owner` (the file
   that captures it), `source`, `purpose`, `properties`.
5. Add it to `EVENTS` in `scripts/posthog/dashboard-spec.mjs` (the 30-day volume
   cards count every event there) and to a dashboard insight if it answers a
   standing question.
6. Run `node scripts/check-analytics-tracking-plan.mjs` and
   `node scripts/posthog/provision.mjs --validate`.

## In-app surveys

DAEX draws its own survey card (no posthog-js). A survey shows only when it is a
PostHog survey of type **API**, launched, and named with a DAEX key prefix:

| Name starts with | Who sees it |
|---|---|
| `[ade:pmf]` | Used DAEX on 7 or more days in the last 28 |
| `[ade:returning]` | Opened DAEX after 10 or more days away |
| `[ade:early]` | 3 to 10 days after first open, used on at most 2 days |

At most one survey per install (or per account across desktop and web via `apps/account-directory/src/surveys/`) every 21 days, never in the first session or
during onboarding, never the same survey twice, and nothing (not even the
fetch) while analytics is off. A survey appears only after ten minutes of use
in that launch (time with the window focused) and after a fresh completed turn, and never for DAEX's own team:
before it offers one, DAEX asks PostHog for the feature flag
`surveys-real-users` with the install's distinct id, and anything but a clear
yes means no survey. `survey dismissed` and `survey sent` carry
`shown_for_ms`, how long the card was on screen, plus `surface` (`desktop` or `web`). Supported questions: open text, rating (1-5,
1-7 or 0-10), single choice, multiple choice (with an optional "Other"), and
link. Put the question you want to read at a glance first: dashboards show the
first question's answer as `$survey_response`, and each question's scrubbed
answer goes under `$survey_response_<question id>`. Do not use PostHog targeting,
URL or event conditions; DAEX's rules above decide who sees a survey.

## Dashboard guide

In project `510983`, start with these managed dashboards. The cohort tables
count PostHog people, apply the project's test-account filters and use rolling
30-day windows. A run means a settled `$ai_generation` with `feature = chat`
and `trigger = user`, including failures and cancellations. A completion also
requires `outcome = completed`. Timestamps measure when the turn settled.

| Question | Dashboard | What to read |
| --- | --- | --- |
| Do Gravity sign-ups use DAEX? | ADE · Marketing acquisition | Compare first-day runs and completions with hours 24–48. Both days requires a run in each window. Only sign-ups with 48 hours of follow-up enter the denominator. |
| Which campaigns bring people back or convert? | ADE · Sign-ups & activation | Gravity acquisition follows sign-up → run → completed own-plan turn → another run after that on a later date at least 20 hours after the first run → paid plan change. The first run can qualify as own. All returns and all paid include people who skipped steps. |
| Where do people stop in the first hour? | ADE · Sign-ups & activation | Compare any run with the ordered empty Home path. No projects approximates zero-GitHub onboarding. A missing attempt can mean another route or missing telemetry. |
| Did a provider sign-in succeed? | ADE · Sign-ups & activation | Compare people shown and signed in for the same provider within an hour. Other columns count events. Code entry is optional. A switch to a free model records the original provider and can emit `signed_in` for OpenCode when the chat starts without a login. OpenCode stays in raw counts only. |
| Do samples help? | ADE - Zero-GitHub onboarding & Artifacts health | Compare full-day rows for the first assigned empty Home per person in the window. The 24-hour funnel requires an attempt after exposure and a run after the attempt. Sample selections measure inserts, not sends. Home blocks show reasons. |
| Who returns and pays? | ADE · Retention & churn | Compare days 1–7 with exact day 7. The Cloud table counts each account once by its last observed plan and counts changes by destination. Stripe is authoritative for current subscribers. |
| Which traffic drives failures? | ADE · Agent turns (LLM analytics) and ADE · Triage | Compare user and scheduled turns by OpenCode source, then check affected people by error kind. Triage also shows Free Models usage, refusals, daily milestones, Cloud saves, restores, cleanup and resource pressure. |
| Where are abuse, bans, or rate-limit hotspots? | ADE · Abuse, Bans & Guardrails | Tracks daily `ade_cloud_safety` signals, GitHub holds/claims/unlocks, signup bursts and burst holds, blocked email domains and blocked-route attempts, scripted ad scrapers, synthetic chat caps, per-bucket rate-limit crossings, and standalone build allowance hits. |
| How are Free Models ad fill, zero-fill pauses, and fallback spend trending? | ADE · Free Models, Ad Fill & Cost Hotspots | Tracks Free Models refusal breakdowns by code/scope/country/upstream, daily allowance bar pressure by model, authoritative daily D1 ad-fill rates and paid-fallback USD (`ade_free_models_day`), plus zero-fill cooldown/pause/recovery and spend-cap alerts. |

### Reading the cohorts

- The four attributed campaigns are `gravity-free`, `gravity-cloud`,
  `gravity-mac` and `gravity-ios`. Organic/other includes missing attribution.
  The campaign funnel includes recent sign-ups with less time to return.
  Use the 48-hour comparison for equal follow-up. Its start is December 18,
  2026, the first observed Gravity sign-up date. The run cohorts start on
  December 5 and the Home cohort on December 24, the first full days with
  those signals. Older clients can still lack them.
- Own plan is a proxy from a completed turn on a named external provider or
  OpenCode BYO, Go or paid Zen. Unknown OpenCode sources stay unclassified.
  Free includes DAEX and Zen free. The free-only rows separate people who
  used DAEX from those who used only Zen. Day-zero groups use the first 24
  hours and remain fixed. D7 measures a run in hours 168–192, with a full
  eight days observed. Small groups and self-selection limit comparisons.
- Paid means Plus, Pro or Max without `comp = true`. The server omits
  `comp` for ordinary plans. A plan change can be a paid-to-paid switch.
- Order is measured per person. Without a shared launch or turn marker, a
  later event can belong to another attempt. The Free Models split uses
  model IDs from `adeFreeModels.ts` and `GRAVITY_MODELS` in `freeModels.ts`.
  Hosted-capable models can fall back to a metered key. Unknown IDs stay
  visible. Refusal reports are capped per account, code and scope. Compare
  accounts before reports. Missing restore rows mean no observed events.

### Dashboard maintenance

The provisioner creates and updates managed objects. Removing a spec entry
leaves its existing tile in PostHog. After review, the following five tiles
can be detached manually from their original dashboards. Preserve any other
dashboard attachments.

| Dashboard | Retired tile | Remaining coverage |
| --- | --- | --- |
| Marketing acquisition | Weekly marketing visitors | Real website visitors filters bots and link previews. |
| Sign-ups & activation | In-project tour outcomes | Zero-GitHub onboarding includes trigger and surface. |
| Retention & churn | In-app survey responses | Feedback already breaks down responses by survey. |
| GitHub star prompt | Star prompt events per week | The funnel and first vs second showing retain conversion and dismissals. |
| Zero-GitHub onboarding & Artifacts health | In-app surveys shown, sent, and dismissed by surface | Feedback now splits the survey funnel by surface. |

## Weekly review

Every Monday, about 20 minutes:

1. **Sign-ups.** `ADE · Sign-ups & activation`: weekly sign-ups, sign-up to
   activation, desktop sign-in failures. Check the `Analytics reconcile`
   workflow run that morning is green.
2. **Retention and churn.** `ADE · Retention & churn`: the newest cohorts,
   dormant vs resurrecting, account deletions.
3. **Feedback.** `ADE · Feedback`: read every new open-text answer, track the
   PMF share answering "Very disappointed", and file what repeats.
4. **Reliability.** `ADE · Reliability and analytics budget`: incidents, errors,
   and the 30-day volume against the free allowance.
5. **Data health.** Check that the `Analytics health` workflow
   (`scripts/analytics/data-health.mjs`, every six hours) stayed green. It goes
   red when the site's `/_t/` proxy stops answering as PostHog, or when the
   site or the desktop app sends almost nothing for a day.

## Project settings that live in PostHog, not code

Set through the PostHog API on 2026-11-02 (free tier, billing limit $0). Change
them in PostHog and update this list in the same branch.

- **Transformation "Drop bots from website events"** (Filter Bot Events
  template): drops `ade_marketing_*` events from known bot, crawler, headless
  and scripted user agents and PostHog's known bot IPs, before ingestion, so
  they never count against the allowance. App, brain and iOS events are not
  touched. The site has sent `$raw_user_agent` since 2026-11-02; older site
  events have no user agent and cannot be filtered.
- **Alerts** (5 of 5, email to the owner): weekly active installs down 25% or
  more week over week; weekly sign-ups under 10; brain recoveries over 40 a
  day; renderer crash recoveries over 5 a day; brain action failures doubling
  day over day.
- **Subscriptions** (5 of 5): a Monday 14:00 UTC email with PostHog AI's
  summary of Sign-ups & activation, Retention & churn, Feedback, Reliability
  and analytics budget, and the 1,000 MAU goal dashboard.
- **Session replay**: recording on, minimum duration 5 seconds, console and
  performance capture off, project masking of inputs only. The desktop masks
  all text in code; the site keeps public text so replays show what people
  read. Heatmaps on (site). The iOS app may record in 10% of its launches
  (`LaunchRecorder` in `SessionReplay.swift`), so its replay counts are a sample.
  See `docs/logging.md` › Session replay.
- **Transformation "Fill release_channel from app_version"**: builds before
  1.2.128 do not send `release_channel`. For `ade_*` app events missing it,
  it is inferred from `app_version` (`-beta` → beta, `-alpha` → alpha, a
  development runtime → development, else stable) and marked
  `release_channel_inferred: true`. A sent value is never overwritten. It only
  applies to events ingested after 2026-11-03; older history still lacks the
  property (group by `app_version` for that).
- **Feature flag `session-replay-real-users`** (linked to recording): false
  for `is_internal` people, so DAEX's own accounts are never recorded. Its only
  use; do not repurpose it. The site's per-browser opt-out is
  `?ade_no_replay=1`.
- **Feature flag `session-replay-ios-disabled`** (not created): the kill switch
  for replay on iOS only (`SessionReplay.swift`). Create it as true to stop iOS
  recording and leave desktop, web and site replay on. See
  `docs/logging.md` › Session replay for when a phone reads it.
- **Feature flag `surveys-real-users`**: false for `is_internal` people, so
  DAEX's own accounts never see an in-app survey (`surveyService.ts`). Its only
  use. It reads the person property, which the `Analytics reconcile` workflow
  sets; an internal account whose person is not flagged yet still gets surveys.
- **Dashboard "ADE · Agent turns (LLM analytics)"** is managed by
  `scripts/posthog/provision.mjs` like the others; PostHog's own LLM analytics
  and Error tracking pages read `$ai_generation` and `$exception` directly.
- **Real-user counts** use the event properties the apps send, because iOS
  has person profiles off and a workflow never becomes a person. Leave out
  `is_internal = true`, `review_context = 'app_review'` and
  `environment = 'ci'`. Do not count `ade_signed_up` or `ade_marketing_*` as
  someone who used the app. Count installs with `uniq(properties.machine_id)`.
  The provisioned dashboards apply the first three filters
  (`scripts/posthog/dashboard-spec.mjs`) and also turn on the project's test
  account filters (`filterTestAccounts`), except the ingested-volume cards,
  which count DAEX's own installs on purpose. CI and the cloud template check
  send nothing; a development build that opts in sends `is_internal: true`.
- **Transformation "Mark ADE team accounts internal"**: sets
  `is_internal: true` (and `is_internal_source: account`) on every event from a
  distinct id on its list: each Clerk account flagged `ade_internal` and each
  install that signed in to one, on every surface and build. A signed-in
  install sends as its account, so a new machine is covered from its first
  sign-in; its events before that are covered from the next sync. The
  `Analytics reconcile` workflow keeps the list and the `is_internal` person
  flag in sync (`reconcile-signups.mjs --sync-internal`, which needs the
  `POSTHOG_INTERNAL_SYNC_API_KEY` secret). After you flag a new account in
  Clerk, run that workflow by hand: only the account server's cloud events
  (`cloud/analytics.ts`) pick the flag up without it, within 10 minutes. An
  account Apple's reviewers sign in to needs the flag too: their app events say
  `review_context: app_review`, but the server cannot see that. The sync only
  adds; take an id off the list in PostHog. Like every transformation, it does
  not mark events ingested before an id was on the list (the owner's accounts:
  before 2026-11-05 07:00 UTC).
- **Self-driving** (reports only, PR generation off, nothing starts on its
  own): connected to `arul28/DAEX`. The destination "Self-driving reports →
  Linear (ADE)" files each surfaced `$scout_report_emitted` of priority P0–P2
  as a Linear issue in team ADE with the `posthog` label and Linear priority
  (P0 Urgent, P1 High, P2 Medium); P3, P4 and unranked reports stay in the
  PostHog inbox. No report gets `auto-fix`, and the automation rules that
  started a DAEX agent from it (`posthog-report-investigate`,
  `linear-auto-fix-labeled`) are off: a person decides what an agent works on.
  It authenticates with a Linear API key; the source copy is the project
  secret `LINEAR_API_KEY`.
  - Scouts on (daily unless noted): General, Anomaly detection, Customer
    analytics, Inbox validation, Product analytics (Mondays), Surveys
    (Mondays), Data pipelines (Mondays), and DAEX's own "ADE reliability" and
    "ADE update installs" (Mondays), which feed the others and do not report
    on their own. The rest are paused: they watch products DAEX does not use
    or repeat the Sentry and error-tracking sources.
  - The team instructions every scout reads say who is internal, which data
    breaks are known (the list below), and that DAEX sends no autocapture.
    Internal accounts are left out of usage counts only: an error on a team
    machine is a real defect, reported like any other (the Sentry and error
    tracking steering say the same), because the team's machines run the
    newest builds and often hit a defect first.
    Each source (Sentry, error tracking, GitHub, Linear) has steering that
    keeps only fixable defects on current builds and skips issues labeled
    `posthog` or `auto-fix`. Change them in PostHog and here together.

## Known breaks in the series

- **Marketing site events, replay and heatmaps are missing from 2026-11-03
  22:20 UTC to about 2026-11-05 07:00 UTC.** The `/_t/` proxy rewrite in
  `apps/web/vercel.json` used `:path*`, which Vercel does not match against a
  path that ends in `/`, so every capture went to the site's `index.html`
  (PR #2066 fixed it). Do not read that window as a traffic drop.
- **"Active" means a person did something**, on every build. The managed
  insights that count active or retained installs (weekly active
  installations, feature-use retention, feature adoption, sign-up retention,
  sign-up to repeat use) leave out the background events of
  `productAnalyticsPolicy.ts` and the feature uses the app runs on its own,
  by event name for builds before 1.2.128, which send no `interactive`. Since
  2026-11-05 their history reads lower than before: about half of the
  "feature-active" installs in the week to 2026-11-05 had only automatic
  activity.
- **Download clicks leave out the `/open` link page** from 2026-11-05. Link
  scanners load it and press each footer link once; they were most of the
  iPhone "download" clicks.
- **`ade_marketing_app_opened` is mostly link scanners on `/open`** until the
  first site deploy after 2026-11-30: in the week to 2026-11-30, 13,019 of
  about 13,700 visits landed on `/open`, the homepage 632. The managed
  visitor cards and the homepage funnel leave out visits whose `$pathname` is
  a link page (`/open`, `/pair`, `/invite`). From that deploy the site no
  longer sends the visit from a link page (those send
  `ade_marketing_screen_viewed` only) and the visit carries `screen`, the page
  it landed on. Site events before about 2026-10-26 have no `$pathname`, so
  that history cannot be cleaned and reads high.
- **Site events wait for a person** from the first site deploy after
  2026-12-01. Scanners claim to be ordinary browsers, so the user-agent
  filter above misses them. Nothing from the site (events or replay) is sent
  until the page sees several trusted mouse moves, a touch, a key press or a
  scroll wheel (`isMarketingVisitorVerified` in
  `apps/web/src/lib/marketingAnalyticsBrowser.ts`). Events captured before
  that wait in memory, before any quota or dedupe, and go out with their own
  page and `timestamp` once it happens; a browser that passed once is
  remembered. A person who leaves without moving the mouse or touching the
  page is not counted. Expect site visits to drop to real people from that
  deploy.
- **"Filter out internal and test users" also leaves out the `/open` link
  page** (`screen` is not `open_link`), set 2026-12-01, and new insights have
  it on by default. That cleans the history for any chart, not only the
  managed ones: site screen views for the week to 2026-12-01 read 891, not
  14,380. App, brain and iOS events are untouched.
- **The home page's primary button changed from download to cloud sign-up**
  from the first site deploy after 2026-11-30. The hero and the last screen
  lead with "Get a free cloud computer for your agents" (`cta_label:
  cloud_signup`, to the web app's sign-up with `?daex_entry=site_cloud_cta`);
  the download buttons sit below it in a secondary style, and a phone gets one
  Download button that opens the phone dialog (`download_on_iphone`,
  `download_on_android`). Download clicks per visitor step down at that
  deploy by design. Baseline before it: about 5% of real site visitors
  pressed the download CTA (4 of about 85 real non-`/open` viewers on
  2026-11-30). Read conversion on the "Homepage cloud CTA" card.
- **Which way people sign in on the web, and why it fails** is counted from the
  first web client deploy after 2027-01-02 (`action: web_sign_in`, with
  `auth_method`, `outcome`, `reason` and `error_code`). Before it, only the card
  being seen and a finished sign-in were.
- **Key steps keep their own room** in each daily limit from the same release:
  40 a computer, 20 a browser, and on iPhone their own limits. Before it, a busy
  day's screens could use up the limit, so a missing prompt, sign-in or error on
  a heavy user's day may only be a dropped event.
- **People and install charts leave out** signed-out iPhones with no App Store
  receipt (`distribution: unknown`, mostly Apple's test phones: 94 of 107 in the
  30 days to 2027-01-02) and DAEX Cloud computers (`ade_cloud`), for past weeks
  too, so they step down everywhere at once. Do the same in a query of your own.
- **Home page sections, unnamed link clicks, live demo use and active time**
  are counted from the first site deploy after 2027-01-01
  (`marketingEngagement.ts`). Before it, scroll depth can only be guessed from
  heatmap positions.
- **The hero prompt box test** runs from the first site deploy after
  2027-01-02 on the home page, `/free`, `/cloud` and `/ios-apps`.
  `apps/web/index.html` picks `box` or `classic` once per browser, 50/50,
  before first paint (`apps/web/src/lib/homeBox.ts`; `classic` when storage is
  off), and every site event then carries `home_box_group`. The exposure is
  `ade_marketing_prompt_box` with `action: seen`, in both groups, with the page
  in `screen`. The server's `ade_signed_up` and the app's events do not carry the
  group: compare them per person, as the "Hero test" cards do, since the web app
  links the site's anonymous id (`daex_aid`) to the account at sign-up. A
  visitor with site analytics off sends nothing and has no such link. A
  sign-up from the box keeps `signup_entry: site_cloud_cta`, the same value as
  the classic cloud button, so tell them apart by the group. The box's words never
  reach an event: they wait in the browser for 7 days at most (`homePrompt.ts`)
  and go to the web app after the `#` of the address
  (`apps/desktop/src/shared/sitePrompt.ts`).
- **`ade_signed_up` has `signup_surface`, `signup_source` and
  `signup_entry`** from the first account-directory deploy after 2026-11-30;
  earlier sign-ups, and reconcile backfills, have none or `unknown`. Desktop
  and CLI sign-ups name their surface only from the first desktop and CLI
  release after that date (older builds read `unknown`); iPhone sign-ups from
  the first iOS build after it.
- **Hosted web client opens before a computer connects** are counted from the
  first web client deploy after 2026-11-30 (`ade_app_opened` with `source:
  web_client_boot`, and the `web_*` onboarding steps). Before it, a web
  visitor who never connected a computer sent nothing. From 2026-12-08,
  signed-out `web_client_boot` and `web_gate_viewed` events wait for a
  human-interaction gate in `preConnectAnalytics.ts` and edge bot/origin checks
  in `webclient/public/_worker.js`, and product active-user MAU/WAU/DAU and
  open charts leave out signed-out `web_client_boot` / `web_pre_connect`
  landings (keeping them in the hosted web onboarding funnel only) so crawlers
  and sign-in-card bounces do not inflate product active users.
- **`ade_cloud_day` covers more accounts** from the first account-directory
  deploy after 2026-12-25. Before it, only accounts with a power change that day
  were in it; now also those whose computers slept all day with a disk, and
  those with only a cost (stored repository snapshots, the iPhone). Expect more
  events a day and more with 0 wakes: read activity with `wakes` or `starts`
  over 0, and costs from `cost_driver` and the `*_cost` buckets, new from then.
- **iPhone machine actions** are counted from the first iOS build after
  2026-11-30: `ade_mobile_feature_used` with `feature: machines` and `action`
  `removed_from_account` (signs the computer out), `forgotten` (hides it from
  the machine list; it stays signed in) or `shown_again`, outcome `completed`
  or `failure`, once per action and outcome a session. Earlier builds sent
  nothing for machine actions.
- **iPhone canary-first Update all** is counted from the first iOS build after
  2026-12-13: `ade_mobile_feature_used` with `feature: updates`, `action:
  canary_fleet_update` and outcome `completed`, `canary_failed`,
  `canary_timeout` or `cancelled` (the desktop's `canary_fleet_update` words),
  once per outcome a session. Earlier iPhone builds sent every machine at once
  and nothing for it.
- **Linux installs on 2026-11-08 to 2026-11-10 are mostly not people.**
  Linux machines on builds 1.2.198 and 1.2.130-beta.1 to beta.4 sent
  `ade_app_installed` with no `environment` and no `is_internal`, so the
  real-user filters keep them: 26 of November's 230 raw install distinct ids
  (15 machines by `machine_id`). They look like early DAEX Cloud computer
  images being built and tested. Read November's new-install count without
  them.
- **`error_kind` on a failed chat turn** says why it failed (`rate_limit`,
  `permission`, `budget`, `network`, `busy`, `cli_missing`) from the first
  desktop release after 1.2.129-beta.8; earlier it is always `other`. From
  the first release after 1.2.130-beta.25 it also says `plan` (signed in, but
  the plan does not include this), and more sign-in, exit, network and
  timeout failures leave `other` for `permission`, `process_exited`,
  `network` and `timeout`, so `other` steps down at that release.
  `ade_brain_action_failed` carries `brain_action` and `expected_kind` from
  1.2.129-beta.6; on older builds most of its `error_code` values are
  `unknown`. Up to and including 1.2.130-beta.2, `expected_kind: unexpected`
  also holds answers that carry no mark (no GitHub sign-in, a lane whose
  folder is gone); later builds send those as `expected`, so `unexpected`
  steps down at that release. From the first release after
  1.2.130-beta.51 an unexpected failure also carries `brain_frame`
  (`function:line` in the brain), so `rpc_tool_failed` can be split by
  the code that threw.
- **`metadata_regenerated`** is sent at most once per mode and outcome per
  install an hour from the first desktop release after 1.2.129-beta.8. Before,
  it was a quarter of the events of the installs that reached their daily
  budget. From that release a regeneration someone asked for says
  `mode: "manual"` and counts as a person's use; before, every one said
  `automatic`.
- **Automatic feature uses are non-interactive** from the first desktop release
  after 1.2.128: a scheduled storage sweep and a chat title regenerated after a
  turn now carry `mode: "automatic"` and `interactive: false`. Charts filtered
  to interactive events step down at that release; it is a correction, not a
  drop in use.
- **`release_channel`** is sent by 1.2.128 and later; older builds' events from
  2026-11-03 on get it from the transformation above, and earlier history has
  none (use `app_version`).
- **`$ai_generation` and `$exception`** start with the first release after
  1.2.128. They have their own allowances and are left out of the 30-day
  product-analytics volume cards.
- **Qwen, Kimi, Grok, Copilot, Devin and Antigravity read as `other`** in
  `$ai_provider` and had no `provider` on `ade_work_session_completed` until
  the first desktop release after 2026-11-30, which names them. A chart of
  `other` steps down at that release; the turns moved, they did not stop.
- **Failed turns started by DAEX itself count as failures until the first
  desktop release after 2026-11-30.** From that release `$ai_generation`,
  the turn's `ade_error` and `ade_work_session_completed` carry `trigger`
  (`user`, `restart_resume`, `scheduled_wake`, `automation`, `other`); filter
  to `trigger = user` for a person's failed message. Earlier builds send no
  `trigger`, so a chat DAEX continued after a restart and that failed (often
  `session_lost`) reads as the person's failure there. The same release reads
  Copilot's typed `context_limit` and `policy` errors as `context_too_long`
  and `plan`, so Copilot's `other` steps down at it.

## Shared financial, Free Models, and growth definitions

Every bot, dashboard, and agent reading PostHog must use these canonical definitions so `ADE · Money`, `ADE · Free Models, Ad Fill & Cost Hotspots`, `ADE · Growth`, and the daily owner email agree.

- **UTC days.** Every daily rollup (`ade_owner_day`, `ade_free_models_day`, `ade_cloud_day`) and the daily owner email cover completed UTC calendar days (`YYYY-MM-DD`, `00:00:00Z` to `23:59:59.999Z`).
- **One record per day across reconciliations and late corrections.** `ade_owner_day` is emitted by the nightly UTC job (`apps/account-directory/src/cloud/costReport.ts`, after provider reconciliations) on `distinct_id: "ade-cloud-server"` with `timestamp: "<activity_day>T12:00:00.000Z"`, `computed_at_ms` (epoch ms when computed), and deterministic `uuid` from `ade-owner-day-v1:<activity_day>`. Re-running the nightly job for the same day reproduces the same `uuid` so retries never create duplicates. When a late correction or optional backfill re-emits a reconciled day (e.g., settled Revyl builds or delayed OpenRouter stopped-call costs), pass a revision suffix (`ade-owner-day-v1:<activity_day>:r<n>`) with a newer `computed_at_ms`; every dashboard query deduplicates by `activity_day` using `argMax(prop, tuple(toInt64OrZero(toString(properties.computed_at_ms)), timestamp))` so dashboards always show exactly one authoritative record per UTC day.
- **Missing or unreadable sources (`null`, never silent zero).** Money properties are USD. When a source is unconfigured, lacks an API endpoint, or fails to read, `ade_owner_day` emits `null` (never `0`) and lists the gap slug in `source_gaps`.
- **Non-overlapping `spend_total_usd` definition.** Provider spend and usage-type spend overlap (`spend_compute_usd`, `spend_disk_usd`, `spend_snapshots_usd`, `spend_phone_usd`, `spend_free_models_usd` partition DAEX Cloud usage across Agent37 + NoMac + Revyl + OpenRouter, and `spend_disk_estimate_usd` overlaps `spend_disk_usd`). To prevent double counting, `spend_total_usd` sums only non-overlapping provider, fixed, and ad-spend components:
  `spend_agent37_usd` (Agent37 Linux compute + Agent37 disk + Agent37 repo snapshots)
  `+ spend_nomac_usd` (NoMac Mac compute + Mac drive saves/upkeep + NoMac iPhones)
  `+ spend_revyl_usd` (Revyl iPhones + Revyl builds/other meters)
  `+ spend_openrouter_usd` (DAEX Free Models own-key fallback)
  `+ coalesce(spend_cloudflare_usd, 0)` (daily proration of latest Cloudflare monthly invoice)
  `+ coalesce(spend_composio_usd, 0)` (tier-rate estimated Composio usage)
  `+ coalesce(spend_voice_usd, 0)` (estimated Gemini Live voice usage)
  `+ coalesce(spend_typesafe_usd, 0)` (`null` today until TypeSafe pricing/billing API exists)
  `+ coalesce(fixed_costs_day_usd, 0)` (daily proration of `owner_fixed_costs_usd`, excluding Cloudflare)
  `+ coalesce(gravity_advertise_spend_usd, 0)` (`null` today; separate expense from Gravity publisher income).
- **Stripe income.** Real settled Stripe charges on the UTC day minus Stripe processing fees (`balance_transaction.fee`) minus settled refunds on the UTC day, excluding owner and test accounts (`stripe_excluded_owner_and_test_usd` reports excluded charges separately). Today's legacy daily email "prorated plan estimate" is plan price spread over the month plus extra hours before Stripe fees and excludes Gravity; it is labeled explicitly as a prorated plan estimate alongside the new real-income line.
- **Gravity publisher income vs. Gravity Advertise spend.** Gravity publisher income is `gravity_publisher_ads_usd` (Gravity publisher dashboard `totalRevenue`, matching the daily email) plus `gravity_publisher_index_usd` (Gravity Index `revenue_cents / 100`). Gravity Advertise spend (`gravity_advertise_spend_usd`) is a separate marketing expense counted in `spend_total_usd`, never netted against publisher income.
- **Total income and net.** `income_total_usd = stripe_net_usd + gravity_publisher_ads_usd + gravity_publisher_index_usd` (sum of readable components when at least one is available, with `income_total_partial` in `source_gaps` if any component is unreadable; `null` if none can be read). `net_usd = income_total_usd - spend_total_usd` (`null` when `income_total_usd` is `null`).
- **Mutually exclusive account categories.** Every account falls into exactly one category in priority order:
  1. **Owner (`owner_cost_usd`):** Arul's own accounts (identified via `owner_user_ids` setting, `comp_note` containing `owner`, or Clerk email matching `CLOUD_ALERT_EMAIL`).
  2. **Test (`test_cost_usd`):** Non-owner test/internal accounts (`test_user_ids` setting, `test_plan`/`test_computers`/`test_hours_milli`/`test_note`, Clerk `ade_internal: true`, or RFC 2606 `@example.{com,net,org}`).
  3. **Gifted (`gifted_cost_usd`):** Non-owner, non-test accounts on an owner-gifted `comp_plan`. (Never includes Owner accounts.)
  4. **Paid (`paid_stripe_cost_usd`):** Active Stripe-paying accounts (not owner/test/gifted).
  5. **Free (`free_cost_usd`):** All other accounts (including hashed deleted accounts).
- **Fixed costs.** Read from `cloud_settings.owner_fixed_costs_usd` (JSON map of monthly USD items, excluding Cloudflare which is read via `CLOUDFLARE_BILLING_TOKEN`) and prorated by the UTC month's day count (`fixed_costs_day_usd`, `fixed_costs_to_date_usd`). When unset or unreadable, all three fields are `null` and `fixed_costs_unset` / `fixed_costs_unreadable` is recorded in `source_gaps`.
- **Free Models error rates.** Computed on `$ai_generation` over **user turns only** (`properties.trigger = 'user'`), excluding cancelled turns (`properties.outcome != 'cancelled'`) and scheduled wakes/automations/restarts.
  - **Real failures:** `outcome = 'failure'` with unexpected `error_kind` (`timeout`, `network`, `server_overloaded`, `process_exited`, `cli_missing`, `model_unavailable`, `context_too_long`, `busy`, `session_lost`, `other`, or missing).
  - **Intentional gates:** `outcome = 'failure'` with gate/policy `error_kind` (`plan`, `permission`, `rate_limit`, `budget` — covering plan, permission, consent, country, limit, and ad-related refusals).
  - Both rates divide by the exact same non-cancelled user-turn count so they can be compared directly per model and over time.
- **Partner balances are snapshots, not daily flows.** `balance_agent37_usd`, `balance_nomac_usd`, `balance_openrouter_usd`, and `balance_revyl_credits_usd` record remaining credit at the time of the nightly run. **Never sum balances across days** — always read the latest value (`argMax`) or plot a daily time series.
- **MAU ownership.** **DAEX CMO owns MAU.** Do not define a second MAU metric. `ADE · Growth` references the canonical MAU tile `"App DAU / WAU / MAU (rolling) vs 1,000 goal"` (insight `13445242` on `ADE Growth: 1,000 MAU goal`), and other bots/agents should read MAU from DAEX CMO.

## Sources of truth

- **Clerk is the record of accounts.** `ade_signed_up` (and
  `ade_account_deleted`) mirror Clerk's webhooks. When PostHog and Clerk
  disagree, Clerk is right: `scripts/analytics/reconcile-signups.mjs` compares
  them every week (`.github/workflows/analytics-reconcile.yml`) and backfills
  missing sign-ups with the same uuid, so PostHog never counts one twice. The
  same run keeps DAEX's own accounts marked internal (above).
- **Which events fill a daily budget.** `ade_analytics_budget` says how many
  events an install dropped and why, not which. Ask PostHog for the events of
  the installs that dropped `daily_budget` on that day; most `dropped_count`
  is `duplicate`, which is the dedupe working, not lost use.
- **PostHog is the record of product use.** It sees only installs with
  analytics on, so treat its counts as a lower bound.
- **This plan is the record of what is sent.** CI keeps it equal to the code.

## Ad-hoc HogQL queries

Use `scripts/posthog/query.mjs` instead of raw `fetch` calls so PostHog's
project test-account filters (`is_internal`, `review_context`, CI) stay on by
default (include `WHERE {filters}` or `AND {filters}` in your SQL, or pass
`--include-internal` to opt out):

```bash
daex secrets exec --env ADE_POSTHOG_FULL_ACCESS_ACCOUNT_TOKEN --env POSTHOG_PROJECT_ID --env POSTHOG_HOST -- node scripts/posthog/query.mjs "SELECT event, count() FROM events WHERE {filters} AND timestamp >= now() - INTERVAL 7 DAY GROUP BY event ORDER BY count() DESC LIMIT 20"
```
