# DAEX Cloud iPhone

An iOS Simulator that runs in the cloud for the DAEX account, not on one of the
person's machines. Two providers run it behind one shape, NoMac (nomac.app) and
Revyl (revyl.ai): same commands, screen text, steps and pane, with a few
abilities that differ (see **Providers**). Any machine (Windows, Linux, Mac, a
DAEX Cloud computer) drives it with the same `daex apple` commands it uses on a
Mac's simulator. The desktop tools pane shows it in 3D or flat, DAEX Web as a
flat live view, and the DAEX iPhone app from a chat's Tools menu.

It is an account-wide feature: the account server holds the provider keys,
access, credits and limits; clients only show the answer.

## Source file map

| Path | Role |
|---|---|
| `apps/account-directory/src/cloud/phones.ts` | Server routes `/cloud/phone*`, credits and the money guard. |
| `apps/account-directory/src/cloud/phoneProvider.ts`, `phoneNomac.ts`, `phoneRevyl.ts` | One record per provider; the only places that hold provider keys. |
| `apps/account-directory/src/cloud/phoneRevylWorkspace.ts`, `phoneRevylBuild.ts`, `phoneRevylRelease.ts`, `phoneRevylUnsignedIpa.ts` | Revyl's per-account workspaces; Revyl builds (the claim, the image, the build step, path caches) and app registration; signed TestFlight releases (`build.release`: the release step, the key's build secret) and unsigned install-link `.ipa` builds (`build.unsigned_ipa`). |
| `apps/account-directory/src/cloud/phoneRoute.ts` | Provider order (`routeOf`), failover (`startOnRoute`), build-gap routing. |
| `apps/account-directory/src/cloud/phoneViewerPage.ts`, `phoneBeta.ts` | Revyl's viewer page; the beta list and its owner route. |
| `apps/account-directory/src/cloud/credits.ts` | Credit rate (`PHONE_CREDIT_MILLI_PER_MINUTE`) and charging. |
| `apps/account-directory/src/cloud/contract.ts`, `apps/desktop/src/shared/cloudPhone.ts` | Shared shapes, `CLOUD_PHONE_PROVIDER_ABILITIES`, idle and max-time constants. |
| `apps/desktop/src/main/services/adeCloud/cloudPhoneService.ts`, `cloudPhonePack.ts`, `cloudPhoneEligibility.ts`, `zipWriter.ts` | The brain's `cloud_phone` action domain (holds per-slot phone tokens, lazy archive packing, and per-slot stop/launch isolation); ability-based eligibility and daily spend-cap enforcement; what a build uploads; the `.zip` an app is registered from. |
| `apps/desktop/src/main/services/adeCloud/cloudPhoneUploadScope.ts`, `cloudPhoneUploadScopeParse.ts` | Which of a repository's files a build of one app needs (`resolveUploadScope`), and the parsers it reads projects, scripts and manifests with. |
| `apps/desktop/src/main/services/adeCloud/cloudPhoneDriver.ts`, `cloudPhoneNomacDriver.ts`, `cloudPhoneRevylDriver.ts`, `cloudPhoneRevylBuilds.ts`, `cloudPhoneScreenText.ts` | One driver per provider (Revyl's account-scoped builds in their own module); the screen as text. |
| `apps/desktop/src/main/services/adeCloud/cloudPhoneRun.ts` | Run bookkeeping and chat notices. |
| `apps/desktop/src/main/services/adeCloud/cloudPhoneViewHost.ts`, `cloudPhoneNomacSurface.ts` | The provider's own page for the desktop pane, when the phone has no direct link: a native view over the flat screen, or a hidden window whose GPU frames 3D draws. |
| `apps/desktop/src/shared/cloudPhoneViewer.ts` | Reads a viewer link: which pages and stream addresses are allowed (the desktop CSP uses the same list), and the direct link in a Revyl viewer's fragment. |
| `apps/ade-cli/src/cliCloudIphone.ts`, `cliDevices.ts` | `daex apple` verbs as `cloud_phone` actions; the `ios@cloud` device row. |
| `apps/desktop/src/renderer/components/apple/CloudIphonePanel.tsx`, `useCloudPhoneFrames.tsx`, `useRevylPhone.ts`, `useCloudPhonePage.ts`, `apps/desktop/src/renderer/state/cloudPhoneLive.ts` | The tools pane, its live screen (direct or page), and the live state the pane and top bar share. |
| `apps/desktop/src/renderer/components/apple/cloudPhoneRevylStream.ts`, `cloudPhoneRevylInput.ts` | The desktop's own WebRTC player and touch socket for a Revyl phone. |
| `apps/ios/ADE/Services/SyncService+CloudPhone.swift`, `apps/ios/ADE/Views/Cloud/CloudIphoneLiveViewer.swift`, `apps/ios/ADE/Views/Cloud/CloudPhoneSheet.swift`, `CloudIphoneCard.swift`, `CloudPhoneProviderPicker.swift` | The iPhone app's `LiveStage` viewer (`CloudIphoneLiveStore`): it opens watching, and its floating orb holds Take over, Placement, the device tiles, More and Exit viewer, like the simulator viewer's; `CloudIphoneModel` lifecycle, Dusk hero/2x2 card, Keep on (`cloudPhone.keepAlive`), Phone inspector, and testers' provider pick. |

## Gotchas / fragile areas

- **Provider keys are Worker secrets.** `NOMAC_API_KEY` and
  `REVYL_PARTNER_API_KEY` never reach a brain, CLI or renderer.
- **One phone per account.** Every chat that picked `ios@cloud` drives the same
  phone. A command that brings something (`start`, `launch`, `install`, `test`,
  Expo, a tunnel, `open-url`, a restored state, a setting, `record start`) starts one. A command
  that only reads or drives one (`snapshot`, `act`, `screenshot`, `logs`, `perf`, `network`,
  `relaunch`, `state list`, `control storekit status`, …; `onlyRunning` in `ensure`) answers `phone_not_running`
  with none up, and starts nothing: a new phone has no app of the person's. It asks the server with `attach`,
  which never starts a phone, so one that ends at that moment is not replaced either, and it shows no
  approval card. A phone that the server can't read just now (`unreadable`) is told as not answering, never as off,
  and its tunnels stay open. An agent whose person moved iPhone work off the cloud can't use a running phone either.
  Idle minutes count, and a phone stops after 2 idle minutes (`CLOUD_PHONE_IDLE_SECONDS`; Revyl's minimum is 5) or 2 hours
  (`CLOUD_PHONE_MAX_MINUTES`). Batch work.
- **Not on a DAEX Cloud Mac.** That Mac runs its own simulator, so on it
  `daex devices use ios@cloud` and `daex apple --machine cloud` refuse
  (`CLOUD_MAC_RUNS_ITS_OWN_SIMULATOR`), `daex devices` lists no `ios@cloud`,
  and a saved `ios@cloud` is set aside with a note. The Work tools pane sets it
  aside too (`chosenMachineFor`). A cloud chat's `use ios@<name>` also refuses
  another DAEX Cloud computer; the person's own machines stay allowed.
- **`keepAlive` never starts a phone.** A brain without the token sends
  `attach`, which answers 409 `phone_not_running`.
- **Older brains** (before 1.2.131) have no `cloud_phone` domain. Clients say to
  update DAEX on that machine (`isCloudPhoneMissingAnswer`), never that the
  account lacks the phone.
- **Provider names never reach users.** Every answer passes through
  `withoutPhoneProviderNames`; differences are reported as abilities.
- **Xcode 27.0 and 27.1 ship the same Swift (6.4)**, so `#if compiler(>=6.4)`
  cannot fence iOS 27.1 APIs from a build on the 27.0 image. The DAEX iOS app also
  gates them on `!ADE_IOS_SDK_27_0`.
- **Every provider, both surfaces.** Agents reach the phone only through
  `daex apple`, so all 13 agent providers (chat and CLI) drive it the same way.
  There is no provider-specific phone code.

## Access

The Worker var `CLOUD_PHONE_ACCESS` decides who has it, with no app release:

- `beta` (default): only accounts on `cloud_phone_beta` (one row per `user_id`).
  Others read `access: "soon"`, and start/view calls answer 403
  `phone_not_on_account`. Removing an account from the list stops its phone.
- `all`: every account reads `access: "on"`; plan rules still apply.
- `off`, or `NOMAC_API_KEY` unset: `access: "off"`, calls answer 503, and the
  ten-minute check stops running phones. `DELETE /cloud/phone` always works.
- `CLOUD_PHONES_PAUSED=1` refuses new phones (503 `phone_paused`).

In DAEX, the iPhone tool's "Runs on" row shows the "DAEX Cloud" chip only with
access (else "DAEX Cloud soon"). Both the chip and `daex devices use ios@cloud`
target the cloud iPhone. An agent naming that target grants no spending approval.

Manage the beta list with `scripts/cloud-owner.mjs phone <account> on|off`
([account-test-tool.md](../ade-cloud/account-test-tool.md)), or the owner route
`POST /cloud/owner/phone-beta` with `Authorization: Bearer <CLOUD_OWNER_TOKEN>`
and `{ email? | userId?, enabled? }` (`{}` lists the list). It is matched before
the account sign-in.

## Credits and the money guard

The phone draws from the account's one credit balance at its rate a minute
(`PHONE_CREDIT_MILLI_PER_MINUTE`, or the Pricing v3 rate fixed on its row at
its start, `rate_milli`), charged by the second on both providers: a phone
that was ready for 41 seconds costs 41/60 of a minute, never a whole one.
A provider that reports billed seconds is charged those; NoMac reports whole
minutes (its public pricing bills per minute), so a NoMac phone counts its own
time from ready to its end, never more than NoMac reported. A NoMac phone
that never got ready costs nothing. Plan credits go first, then earned ones, then extra
credits when that switch is on. Out of credits with extra off, a start answers
402 `phone_credits_out`. A phone start runs the free-plan checks itself.

- Every phone is a `cloud_phones` row: billed seconds and cost, live or ended,
  free rules or not, counted in the period it started in. NoMac's signed webhook
  (`POST /cloud/nomac/webhook`, `NOMAC_WEBHOOK_SECRET`) settles rows and
  recovers a phone whose start answer was lost (by its `ade:<userId>` label).
  The ten-minute check re-reads every live phone.
- **Charging:** billed seconds go into `used_milli` in the same write as the
  row (`phoneCreditStatements`), at the rate a second, a part thousandth up
  (`phoneBilledSeconds`, `phoneChargeMilli` and their SQL twins in
  `credits.ts`, one formula for the charge, the balance's unsettled time and
  the period's turn). `credited_milli`
  makes repeats add nothing and never goes down. A phone charged before
  2026-11-29 was rounded up to whole minutes; it keeps that charge, and one
  running across the change only pays what its seconds add past it. A running
  phone's unbilled time counts in the balance (`unsettledPhoneMilli`). The
  cloud Mac stays charged by the whole minute (`stretchChargeEnd`).
- **What a person reads comes from the same seconds.** Every phone minutes
  count the server answers comes from the charged seconds (`phoneSeconds`, a
  running phone's so far), never a count of its own:
  - the fields apps already decode as integers stay whole numbers:
    `minutes.used` and `recent[].minutes` are those seconds down to the
    minute, at least 1 for any time (`wholePhoneMinutes`); `minutes.included`
    is used plus left; `minutes.left` is the whole minutes the credits allow
    at the phone's rate. The iPhone app decodes `minutes` as `Int`
    (`SyncService+CloudPhone.swift`) for its "minutes left" line, so a
    decimal there would drop the line;
  - the exact value goes in the fields new since the charge went by the
    second: `minutes.usedSeconds`, `recent[].seconds`, and `chatUse`
    (`seconds`, and `minutes` with one decimal, down to the tenth and at
    least 0.1: `shownPhoneMinutes`, 87 s reads 1.4, never more than charged).
  The CLI prints minutes from `seconds` the same way (`daex apple status`,
  `stop`); the desktop and web show credits left; the iPhone app shows
  `minutes.left` and the phones' credits (`phone.creditsUsedMilli`). An
  older server rounded each phone up to whole minutes.
- **A chat's phones** (`cloud_phone_chats`, migration 0086): a brain sends
  `POST /cloud/phone/chat { phoneId, chatId }` the first time a chat's call
  drives a phone, and again with the chat's next call until the server took
  it. One write holds the link to the caller's own phone of its current
  period (another account's id, or an older phone, links nothing), to at most
  `CLOUD_PHONE_CHATS_PER_PHONE` (50) chats a phone, and a repeat (a retry, a
  second brain) adds nothing. The route has its own write bucket
  (`phone_chat`, 60 a minute; 429 past it). `GET /cloud/phone?chat=<id>`
  answers `chatUse`: every phone of the period that chat drove, not only
  those `recent` lists, so it is the same on every machine and after a brain
  restarts. The iPhone app's sheet names its chat on `cloudPhone.status`
  (`chatSessionId`, or `sessionId`), which the brain passes to `getStatus` so
  its In this chat tile has a `chatUse`; a caller naming none gets the
  account's status alone. The period's turn removes the links of the phones before it
  (`startFreshPeriod`), and deletion removes them all (`accountDeletion.ts`).
  A brain reads its own count from `recent` while the server holds none of
  the chat's phones (a link on its way, or a server from before).
- **Period change:** a phone from the old period stops; its time is charged to
  the period that ends (`startFreshPeriod`).
- **The guard:** every NoMac phone starts with a spend cap and time limit equal
  to what the account may still use. When that shrinks (extra off, a computer
  using credits, new period, access removed, account blocked),
  `enforcePhoneAllowance` stops the phone or sets `stop_at`; the minute tick
  stops it then (`stopPhonesDue`). DAEX never pays a provider for a minute
  nobody pays for.
- **Simulator builds on a runner use credits too**, at the phone's price: 5 a
  minute, or 4 with ads, by the second (`phoneBuildMeter.ts`, migration 0170).
  A build that runs on the phone (NoMac) is part of the phone's own charge.
  - *What it charges:* the time Revyl reports that the build ran. A failed or a
    cancelled build charges the time it ran. The queue, the upload, the status,
    the log, a refused start, an app registered by its contents and an
    unchanged source charge nothing. Install links and TestFlight builds
    charge nothing.
  - *Admission* (`buildAllowance` in `phones.ts`, `claimBuild`): the start claims its row and its
    longest time in one write, guarded by `phone_allowance_gen`. The time is
    what the credits, the daily cap and the unverified quota allow beside the
    live phones, at most 1,800 s. Under 60 s, the start is refused before Revyl
    is asked. The claim also holds each live phone to its part of the daily cap
    (`requested_stop_at`); an extension, checked against the cap, moves
    that end, and the time the build leaves unused goes back to the phones
    (`phone_cap_at`, `releasePhoneCap`). `reserved_seconds` is that hold and is never charged;
    `metered_seconds` is what the build ran.
  - *Settlement:* each status read, a cancel, the end, the minute tick
    (`reconcileBuild`), the period's turn and account deletion settle the
    build. Each one adds only what `credited_milli` lacks, so a repeat adds
    nothing. A build that runs through the period's turn charges its time so
    far to the period that ends, and the rest to the new one. When Revyl names
    no run time and nobody saw the build run, it charges nothing. A row from before migration 0170 has no `kind` and never charges.
  - *Ads:* the build is a target of its own (`phone:build:<id>`), so a chat's
    ads lower its price before any phone exists.
  - *Consent:* `build.start` needs `buildCredits: true` in its body. A DAEX
    from before gets 409 `phone_needs_update`, because it says that builds are
    free. Its status, log and running builds still work.
- **Free-use cap:** a free-plan start is refused (503, unexplained) once the
  month's free use reaches the owner's cap.
- **Agents:** a person starts it freely within credits. An agent's start asks the
  person on a card, a full-auto chat's too, unless a saved always-allow rule for
  the iPhone covers it. A build on a runner asks the same way before it uploads, and that one
  yes also covers the phone that the same command starts. A phone that runs is no yes
  to a build beside it. An automation starts it without asking; plan-mode chats never. The RPC server
  stamps the caller on `CLOUD_PHONE_SPEND_ACTIONS`; `cloudPhoneAgentGuard` in
  `registry.ts` checks it.
- **What agents read:** `daex cloud status` carries `credits`, `iphone` (access,
  credits used, reset day) and `plans`. Off a Mac, the `daex-apple` skill shows
  only while the account has the iPhone (`refreshIphoneSkill` in
  `cloudAccess.ts`, cached 10 minutes).
- **Warnings and owner:** credit emails at 80%, 95% and out. Phone cost counts in
  the owner's monthly estimate and alerts. Blocking an account stops its phone.
  Analytics event: `ade_cloud_phone` (`started`, `ended`, `refused`, and
  `built` for a Revyl build, with its runner minutes).

## Providers

- **Every plan has every ability.** Free, Plus, Pro and Max get the same Cloud
  iPhone. Only credits bound it: no plan has a limit of its own on Revyl phones.
- **Order** (`routeOf`): for the cloud iPhone, NoMac first. Revyl takes a start
  that needs what only Revyl does, on every plan. When NoMac has no phone free,
  only a paid plan falls back to Revyl. Both need `CLOUD_PHONE_REVYL=on`. Standalone cloud device builds (no-Mac install links
  `build.unsigned_ipa` and cloud TestFlight `build.release`) run on Revyl's
  runners for both Free and paid plans through `deviceBuildAllowance` (see
  `release` below).
- **Routing by need** (`routeForNeeds`, owner 2026-12-03; brings back #2451's
  idea): a cloud iPhone start whose `needs` (or `device`) only some providers
  do goes to those, NoMac first when it can, on every plan. Needs no one phone does together answer 409
  `phone_lacks` and say to split them. A tester's pick never moves (409 when
  it can't). A running phone is never swapped for a need: 409 `phone_lacks`,
  and the brain's sentence names the stop and the `launch --needs` that gets one that can
  The brain asks with the command's need (`withPhone`), so
  `control orientation` or `locale` on no running phone
  starts one that can. `perf`, `shake` or a `pinch` step only uses a phone already up: its
  refusal names the `launch --needs` that gets one. `GET /cloud/phone` with no phone running adds
  `onRequest` (what a start that needs it gets) and `paidOnly`, which is always empty and stays for older apps. A free plan's
  refused start answers 503 `phone_busy`. A lost answer (5xx, timeout) is never
  retried elsewhere. Only providers this client can drive count (the brain names
  them in `providers` on `POST /cloud/phone`).
- **A tester's pick.** A beta account may pick `auto`, `nomac` or `revyl` for all
  its phones (beta-build toggle or `daex cloud phone-provider`; stored on the
  beta row, `POST /cloud/phone/provider`). A pick is the only provider tried
  (503 when it cannot start, 409 `phone_needs_update` when the client cannot
  drive it). Each phone row keeps its `provider`, so a running phone is never
  switched.
- **Abilities, not names** (`CLOUD_PHONE_PROVIDER_ABILITIES`): NoMac has `tests`,
  `uninstall`, `storekit`, `locale`, `timezone`, `statusBar`, `launchEnv`; Revyl
  has `perf` (`daex apple perf`), `shake`, `orientation`, `launchEnv`,
  `uninstall` (`uninstall_app`) and `pinch` (multi-touch; NoMac has none).
- **Models** (`CLOUD_PHONE_DEVICES`, `CLOUD_PHONE_PROVIDER_DEVICES`): `iphone`,
  `iphone-pro-max`, `iphone-duo`, `ipad`, on both. The Duo is NoMac's
  `iphone-duo` (iOS 27.2) and Revyl's "iPhone Duo" on iOS 27.1. It boots
  closed on its 466x678 outer screen; open, the inner screen is 951x669.
  `daex apple fold closed|book|open` is `control fold`: NoMac's `device_use`
  `{ fold }` (all three, its screen line names the posture), Revyl's
  `set_fold_state` `folded|unfolded` (no `book`: refused with a sentence;
  never retried, it answers once the device confirmed). Status and
  `daex apple posture` say the fold this brain last made (`CloudPhoneHeld.fold`).
- **Revyl in landscape** (seen 2026-12-03): its screenshot is the panel's
  portrait frame with the page sideways, so the driver turns it upright
  (`uprightScreenshot`, a quarter counterclockwise). Its `health` size is the
  panel's portrait size and a tree's root can be stale or swapped, so the
  driver keeps landscape as its own state (a rotation it made XOR a Duo folded
  open). The home screen's and system alerts' trees come in the panel's space
  and are turned when their frames overflow the screen but fit it on its side
  (`screenOf`; a rotated iPhone lies counterclockwise, an open Duo clockwise);
  an app's own tree comes in the screen's points. A rotated iPhone takes
  touches in the panel's space (`toPanel`, `swipeOnPanel`); an open Duo in the
  screen's. Safari answers an empty tree for as long as it is landscape: the
  screen text says so and points at the upright screenshot.
- **Revyl mismatches fixed**: keys go as Revyl's CLI sends them (`ENTER` and
  `BACKSPACE` bare, every other key by name: `Escape`, `ArrowLeft`, chords as
  `key` + `modifiers`); iOS text size takes content size codes only (a number
  is refused with the codes); a recording ends by itself after 3 minutes or
  about 160 MiB, and `record start` says so. Launch
  arguments and env values (`relaunch -- …`, `--env`, which repeats) are for
  that launch only. Each token after `--` is one argument on both phones: NoMac
  reads its launch text as shell words, so the NoMac driver quotes a token that
  needs it (`launchWord`); Revyl takes them as a list. Env values are
  `KEY=VALUE` pairs (`envValues`, shared: split by spaces, commas or lines
  before each `KEY=`, so a value may hold `=`, quotes and, on Revyl, spaces;
  `KEY=` is an empty value). NoMac takes env values only with a build (its
  later launches keep them), and no value with a space (its docs set no count
  limit any more): the driver refuses one before anything goes up and names the launch arguments to use instead. Revyl takes them as `launch_env_vars` (a
  `launch_env` field is ignored without an error) and also passes each one as
  a `-KEY value` launch argument, so `UserDefaults` reads it too. A brain that sends no
  `launchValues` on its start never lands on a phone that would refuse them:
  it is told to update DAEX. `GET /cloud/phone`
  returns `abilities`; the brain's status adds `lacks`. A missing ability answers
  "This cloud iPhone can't X." (409 `phone_lacks`) with how to get one that can.
- **Shared code.** The server owns credits, `stop_at`, the ticks, the allowance,
  the beta list and deletion. `cloudPhoneService.ts` owns start and wait,
  argument checks, packing, proof filing and chat notices, and retries once on
  a fresh phone after `CloudPhoneGoneError`. A driver owns only how one provider
  is driven.
- **Stop during preparation.** Stop cancels earlier commands for the same phone
  slot on this brain, even when there is no running phone to stop. Finishing a
  pack, build, approval or sign-in cannot start that phone or retry on a new
  one. Other slots and commands started after Stop keep working.
- **NoMac.** The brain holds a per-phone token (`nmp_…`, 2 hours, cannot start,
  list or stop phones, never logged) and calls NoMac's tools directly.
  One build (`app_run`/`tests_run`) runs per phone at a time (`buildSlots` in
  the driver): a build takes the phone's slot before its request goes out, a
  newer one (another chat's too) waits for the older's job id and cancels it
  first, and `stop` cancels it. The same chat's same build (source and options:
  `joinSameWork` in `cloudPhoneService.ts`) is no newer one: it waits for the build
  under way and answers its result. A build whose cancel failed keeps its slot and
  the newer answers `build_busy`. NoMac builds Debug or Release only:
  `launch` refuses another configuration before a phone starts unless the
  build's tools (an Expo app) send it to another
  provider (`nextPhoneBuildsOnItself`).
- **Revyl.** Each account gets its own Revyl workspace (`ade-<userId>`, a
  synthetic `revyl+<hash>@ade-app.dev` address, never the person's email). No
  per-phone token: the brain calls `POST /cloud/phone/call {action, body?,
  query?}` with its account sign-in (`proxy.<name>` allowlist, `build.install`
  into the live phone, and the account's builds,
  `build.upload_url|start|status|logs|cancel`, which need no phone). The driver turns the
  accessibility tree into the same screen text as NoMac and acts with plain
  taps (never Revyl's AI-priced targeting). Builds run on Revyl's runners
  before any phone starts (**Builds before the phone**), on the image
  `REVYL_BUILD_IMAGE` in `phoneRevylBuild.ts` (`ios-macos-26-xcode-27.2`; the
  Worker var `CLOUD_PHONE_REVYL_IMAGE` moves it without a release, and
  `--xcode 27.1` picks one of `REVYL_XCODE_IMAGES`). A failed build reads its
  build step's log (1,000-line pages back from the tail, at most 8) and shows
  its first `file:line: error:` lines, with the build id for
  `daex apple build-log`. The recording id is kept on the
  row (`recording_ref`) so any brain can stop it. Revyl has no time limit of its
  own: `stop_at` is set at start and the minute tick stops it.
- **Build tools a provider lacks** (`CLOUD_PHONE_BUILD_NEEDS`: `metal`, `expo`).
  `expo` is an Expo app's custom-native simulator build on the cloud iPhone,
  which only Revyl's recipe does (NoMac's `app_run` runs Xcode on the source as
  it went up): it is a standing gap (`CLOUD_PHONE_PROVIDER_BUILD_LACKS`,
  `nomac: ["expo"]`), folded into `buildGaps`, so an Expo
  cloud-iPhone start or simulator build always routes to Revyl, on every plan,
  and NoMac's toolchain row lists `lacks: ["expo"]`. A tester who picked NoMac gets
  `EXPO_NEEDS_RUNNER` instead of a doomed build, and `daex apple test` on an
  Expo app is refused before any phone starts. The gap is about the compile
  only: the finished app runs on either provider's phone (**Artifacts**).
  `metal` moves nothing now: NoMac's Xcode 27.2 has Apple's Metal Toolchain.
  The need and a start's `missing` report stay on the wire for older apps, and
  the server ignores both. It also ignores the old rows of
  `cloud_phone_build_gaps`. Revyl's build step (`xcodebuildWithMetalSteps` in
  `phoneRevylBuild.ts`) downloads the toolchain and retries when needed. `test` is
  never moved (Revyl has no tests).
- **Builds before the phone.** A Revyl build belongs to the account, not to a
  phone: a `cloud_phone_builds` row (migration 0074), one running build per
  account, claimed in one write as `unknown` just before Revyl is asked. A
  refused start deletes the claim; one with no job holds 30 minutes; one Revyl
  took holds until `build.status` says it ended, and lapses after two hours.
  A build counts at most `REVYL_BUILD_MAX_SECONDS` (1,800 s, also Revyl's
  `timeout_seconds`; it was 900 s, which a cold Expo build or a Metal
  Toolchain fetch before a large compile outran; Revyl allows 4 hours). A
  claim with no job holds that plus 15 minutes; the brain follows a build 45
  minutes (`BUILD_WAIT_MS`). With no Revyl phone
  up, simulator `build.upload_url` and `build.start` are held to a new phone's
  checks (`buildRefusal` in `phones.ts`: pause, credits, free-use cap, the
  route) and run only where the route's first stop is Revyl; elsewhere 409
  `phone_builds_on_phone` and the brain builds on the phone. The build uses
  credits while it runs (see **Credits and the money guard**). Standalone
  device builds (`build.unsigned_ipa` install links and `build.release`
  TestFlight) use `deviceBuildAllowance` instead, and no credits. While a build
  runs, `getStatus` answers it as `build` (its tool, newest log line and
  `id`) with no phone, so the boot card shows it, and `stop` cancels it
  (`build.cancel`). The brain
  (`buildBeforePhone` in `cloudPhoneService.ts`) builds first for `launch`,
  `install` and `build`, starts the phone only for a build that worked, and
  stops a phone that start made (by its id, `DELETE /cloud/phone?phoneId=`)
  when the build or its follow-up failed. Plan-mode chats are still refused
  (`cloudPhonePlanGuard` in `registry.ts`). A server that names no
  `toolchains` makes the brain build on the phone. Each project keeps its last
  good build in memory (12 hours, 50 projects, keyed by the source's paths,
  sizes and change times), so a `launch` of the same source installs it
  without building. NoMac always builds with the phone up. The brain decides
  before it packs (`buildFirstRoute`), as the server routes: the route's
  first stop, or for an Expo app (read before packing)
  the first stop not found without that build tool (`toolchains[].lacks`). The busy fallback later in the route
  never takes a build the first stop can do, so on an auto route that starts
  with NoMac `daex apple build` refuses at once (exit 1) with nothing packed.
- **Artifacts** (`phoneArtifacts.ts`, `cloudPhoneArtifacts.ts`). An app goes on
  a phone by its identity, `CloudPhoneArtifact`: `{ kind: "simulator",
  versionId }` or `{ kind: "expo_go", sdkMajor, clientVersion }`. The Worker
  checks that the build is the account's own simulator build, makes the signed
  download link, and gives it only to the phone's provider. A request with any
  other field (a link) is refused. No answer, log, report or row has a link.
  `POST /cloud/phone` takes `artifact` for the start; `app.install_artifact` and
  `app.install_status` on `/cloud/phone/call` put it on a running phone of either
  provider. When the link ran out, the status answers `needs_new_link`, and the
  brain asks for the install once more with that `install_id`: the Worker makes a
  new link, and a status stays a read. So an Expo app compiles on Revyl's runner and runs on a NoMac phone at the
  usual price. A Revyl phone starts only for what only Revyl does (`perf`,
  `network`, `rotate`, `pinch`, `a11y`, device state) or a launch with `--env`.
  A running phone stays up during the compile and gets the app in place.
  `GET /cloud/phone` says `installsByArtifact: true`; without it (an older
  server) the brain keeps the older routes.
- **Build cache** (`phoneBuildCache.ts`, migration 0171). The brain's memory of
  a project's last build comes first. Then `build.lookup` asks D1, before
  anything is packed, uploaded or approved. It finds, for this account:
  - the exact same source: installed with no upload, no runner and no credits;
  - for a Debug build of an Expo app, the same native code: also installed as it
    is, because Metro sends the JavaScript;
  - for a Release build of an Expo app, the same native code: a build still runs
    and uses credits, but it only bundles the new JavaScript into the saved app
    (`phoneExpoRepack.ts`). If a step of that repack fails, the same build
    compiles in full.

  The server hashes the project, folder, scheme, configuration, Xcode image and
  recipe version into the key, so a Debug build never answers for a Release one.
  Only a build that succeeded, and whose app Revyl confirms, is recorded: by the
  status read that ends it, or by the minute tick. A source that changed while it
  packed (`volatile-…`) is never recorded. `--clean` uses no earlier build. A
  build that Revyl no longer has leaves the record. Rows go after 28 days, past
  40 an account, and with the account. The native code's name comes from the
  project's own `@expo/fingerprint` (`expoNativeFingerprint.ts`), with the native
  code of each package read file by file, plus lockfiles and patches; without it
  only the exact source matches.
- **Signing.** Every Revyl build is signed ad hoc for the Simulator
  (`CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES`), never unsigned: an
  unsigned `.app` installs but has no entitlements, so Keychain calls fail
  with -34018 and iCloud/CloudKit apps crash at launch (Revyl's docs).
- **Expo apps** (`expo` on `build.start`, `expoSteps` in
  `phoneRevylBuild.ts`). The brain marks a folder whose `package.json` names
  `expo` (`isExpoApp` in `cloudPhonePack.ts`); it stands in for its own
  `ios/`, and a `--path` inside that `ios/` builds the app. `node_modules`,
  `.expo`, `.env*` and key files never go up, so on the runner the step:
  installs packages by the nearest lockfile, from the app's folder up to the
  upload top (a workspace's app): `bun install --frozen-lockfile`, `pnpm
  install --frozen-lockfile`, `yarn install --frozen-lockfile` (Berry:
  `corepack yarn install --immutable`), `npm ci`, else `npm install` (a
  package manager the image lacks runs through `npx -y`); runs `expo prebuild`
  --platform ios --no-install` only when `ios/` has no `.xcodeproj` (CNG keeps
  `ios/` out of git; a committed `ios/` is never regenerated or cleaned);
  writes `ios/.xcode.env.local` with `NODE_BINARY` (Xcode's bundling phase
  otherwise misses node); runs `pod install`; builds the workspace's own
  scheme. `launch`, `install` and `build` make **Release** unless
  `--configuration` names another: a Debug build loads its JavaScript from a dev
  server, which `daex expo preview --machine cloud` runs. That preview's Debug
  build (`devClient`) gets `expo-dev-client` for the app's SDK in the runner's own copy
  only, never in the person's project. Nothing in it uses git (absent from Revyl's Xcode 27 images) or a
  bash newer than 3.2. npm 12 (Xcode 27 images) runs no dependency install
  script unless `package.json` allows it (`allowScripts`, from `npm
  approve-scripts <package>`); the log says so up front when none is allowed.
  Revyl's `REVYL_USE_FINGERPRINT` repack is not used: it needs Revyl's own
  setup/build split. DAEX's **Build cache** and the caches below cover the
  repeat case.
- **Path caches.** Each Revyl build caches its Swift packages
  (`spm-<cache_key>`) and `Pods` beside a `Podfile.lock` (`pods-<cache_key>`),
  saved only after a build that worked and only when a lockfile changed. An
  Expo app caches `node_modules` (`node-<cache_key>`, hashed by its JS
  lockfile; the lockfile's folder's too for a workspace's app) and `ios/Pods`
  (hashed by `ios/Podfile.lock`, which a generated `ios/` gets from `pod
  install`: Revyl restores the newest archive and saves under the file's end
  contents). Installed packages keep a copy of their lockfile
  (`node_modules/.ade-lockfile`); a cache that matches still runs the install
  (fast from the cache, `npm install` rather than `npm ci`, which would delete
  it) so the app's own install scripts run and a workspace's other packages
  are linked. Cached Pods skip `pod install` only
  where its workspace is there too.
  Revyl scopes cache keys to its organization, so every key carries the
  project's `cache_key`.
  Measured on the DAEX iOS app (Xcode 27.2, 2026-11-28): a no-change rebuild
  takes 91 s against 152 s with no cache.
- **Revyl's pane** is DAEX's own viewer page,
  `<server>/cloud/phone/viewer#whep=…&ws=…`: Revyl's WebRTC video with a clear
  canvas for touches; input goes over Revyl's socket, keys batched every 25 ms.
  The links stay after `#` so no server log sees them. The desktop pane reads
  the same links and plays the stream itself, so a change to that page's
  protocol must also go into `cloudPhoneRevylStream.ts` and
  `cloudPhoneRevylInput.ts`.

## Architecture

```
tools pane (CloudIphonePanel)   CLI (daex apple …)   any provider's agent
              \                         |                   /
     cloud_phone action domain on the machine's brain (cloudPhoneService)
                                  |
          account server /cloud/phone* (phones.ts, phoneRoute.ts)  <- provider keys
                                  |
                          NoMac or Revyl
```

- **Brain.** `cloud_phone` actions: `getStatus`, `start`, `stop`, `look`, `act`,
  `screenshot`, `launch`, `installApp`, `control`, `logs`, `record`, `runTests`,
  `perf`, `build` (no phone, but it uses credits, so it has the spending
  guard); `buildLog`, `release` and `buildUnsignedIpa` (no phone, no credits, no spending guard); and `view` and `keepAlive` for the pane. `getStatus` carries
  `lastActivityAt` (this brain's last call) for the idle countdown. With no live
  phone it carries `lastEndReason` and `lastStoppedWhy`, and `daex apple status`
  prints them ("last phone ended: …"), so a phone that died by itself does not
  read as one that was stopped. When an agent
  chat's call starts a phone, that chat gets one notice, and another when the
  phone is found ended (`cloudPhoneRun.ts`).
- **CLI.** `cliCloudIphone.ts` maps each `daex apple` verb to one `cloud_phone`
  action on this machine's brain.
- **Desktop pane.** 3D first, Flat one click away; a switch never restarts the
  phone. No path sends pictures as JPEG or bytes.
  - *Direct (Revyl).* The renderer plays the WebRTC stream in one `<video>` and
    sends touches over the control socket. 3D samples that video as a texture
    and draws only when a new frame arrives; Flat shows the element itself. The
    renderer's CSP allows only the stream and socket hosts in
    `CLOUD_PHONE_CONNECT_SOURCES`; a link to any other host, or a stream that
    never connects, falls back to the page.
  - *Page, Flat (NoMac).* The provider's page in a sandboxed, in-memory
    `WebContentsView` laid over the screen box. The person touches it
    directly. A menu or dialog over the phone moves the view aside and leaves
    a still in its place.
  - *Page, 3D (NoMac).* The page paints in a hidden window with
    `useSharedTexture`; each GPU frame is lent to the pane as a `VideoFrame`
    (at most 2 on their way, 4 held). Input goes through that page's debugger
    (`Input.dispatch*`), because `sendInputEvent` lands off target on a scaled
    display. Where the GPU can't share frames, the pane shows Flat and says why.
  - A waiting native view keeps 2 px inside the window's corner: Chromium
    stops a page that is fully outside from drawing.
- **DAEX Web** has no main process, so its pane is an iframe of the provider's
  view (no rail, no 3D). Desktop reaches `cloud_phone` by its runtime pin; web
  through `cloudPhone.*` sync commands on the chat's machine.
- **Status card and top bar** share `renderer/state/cloudPhoneLive.ts`. The card
  (`CloudPhoneStatusCard.tsx`) floats over the pane's one backdrop, with the
  stage below it: a native view lies over everything the pane draws, so the
  flat screen must never reach the card. It has the model and time on beside
  Stop, then what the phone uses now and the idle stop. In the last 90 s the
  countdown stands where the time on was, beside Keep on (under the buttons in
  a narrow pane), and nothing else moves. The credits left show only while no
  phone runs, and in the rail's menu. The pane
  reads every 30 s while running; the top bar on focus, every 30 s while
  running, every 2 minutes otherwise, never while hidden. The countdown is the
  earliest stop, since another machine may use the phone.
- **Keeping a cloud computer awake.** A person's taps go straight to the
  provider, so the brain sees no use while someone works the phone. The
  computer's keep-awake check (once a minute) asks
  `cloudPhoneService.keepsComputerAwake`: with no live run it answers no and
  reads nothing; with one it reads the phone at most once a minute. Starting
  or ready adds the busy reason `cloud_phone` (the account server counts it as
  a person's use, not agent work: `NOT_AGENT_WORK`); ended or gone settles the
  run, so no read follows; a phone it can't read counts only until
  `CLOUD_PHONE_MAX_MINUTES` after it was ready. The phone's idle stop then
  ends it, and the computer sleeps 3 minutes later.
- **Stop when the computer can't answer.** When the pane's read on the chat's
  machine fails, it reads the account's phone from the account server
  (`GET /cloud/phone`, no pin: `cloud.phoneAccountState`). A live phone then
  shows "still on and uses credits, but its computer isn't answering" with
  Stop. A phone known stranded stops through
  `DELETE /cloud/phone?phoneId=` (`cloud.phoneAccountStop`) at once (a call to
  the machine would wake a sleeping computer); otherwise Stop tries the chat's
  machine first, then that route. The id makes the server stop only that
  phone. The tools pane offers the cloud iPhone from the same account read when
  the chat's machine can't answer (`useToolMachines`), and a pick of it that
  machine can't keep still shows the pane (`useWorkToolCatalogState`). Desktop
  goes through main-process IPC, web through its account client.
- **iPhone app.** Tools › DAEX Cloud iPhone opens a sheet over `cloudPhone.*`
  on the chat's machine, with a sandboxed web view of the player (only the
  provider's origin loads). No Record. It asks for a control link; NoMac's
  page opens in watch mode and a tap on the phone takes control, and those taps
  count as use. The sheet says "Stops after 2 minutes with no taps or agent
  use." while the phone runs and under Start phone (no countdown or Keep on, unlike
  the desktop pane). A phone that ends while the sheet shows it leaves a line
  in the off state: its end reason when the status names one, else "The phone
  stopped." Reads go through the chat's machine. When it can't answer (asleep,
  offline, or too old to show the phone), the sheet reads `GET /cloud/phone` on
  the account server; while that names a live phone (or, when that read fails
  too, while the last read did) it shows "The DAEX Cloud iPhone is still on and
  uses credits, but its computer isn't answering." with Stop, the desktop and
  web panes' words. Stop then goes to `DELETE /cloud/phone?phoneId=` (only that
  phone), as does a Stop the machine fails. A live, billing phone is never on
  screen without Stop. The account is read every 15 s only while the sheet is
  open, the computer doesn't answer and a phone is live; once the phone ended
  it stops, and with no live phone it looks once (on open, or on Try again).

## Reverse tunnel and Expo

`daex apple tunnel 3000 --machine cloud` returns the loopback URL to use on
the phone when a local development server listens on port 3000. Status shows
the current phone port, connection count, and reconnect state.
`daex apple tunnel stop [port] --machine cloud` stops one or all local tunnels.
Free and paid accounts can start a phone with the `tunnel` ability. If the
live phone lacks it, stop that phone before trying again.

The authenticated Worker route `POST /cloud/phone/tunnel` binds a short-lived
relay credential to the requesting account's live phone ID. The brain
forwards TCP on local loopback and gets a fresh scoped credential when the
WebSocket reconnects. Tunnels close when the phone ends or the brain shuts
down. The phone's idle timer still runs while only tunnel traffic is flowing.

`daex expo preview --machine cloud` also follows `daex devices use ios@cloud`.
It advertises the phone's loopback port, not the local one, to Metro through
`EXPO_PACKAGER_PROXY_URL`. When the tunnel reconnects on a different phone port,
rerun preview to reopen the app there. The app on the phone is one of two
(`cloudExpoPreview.ts`):

- **Expo Go**, when it can run the project. If the account server has the SDK's
  Expo Go (`expo_go.resolve`, `phoneExpoGo.ts`), the phone gets it from there with
  no upload. Otherwise DAEX sends its own copy, as before.
- **The app's own Debug build**, for custom native code or an SDK with no Expo Go.
  It is compiled once with a dev client (credits, with the usual approval), then
  used again until the native code changes. The phone installs it while Metro
  starts, and DAEX opens
  `daex-<key>://expo-development-client/?url=<the phone's address of Metro>`.

`auto` picks. `--build` always takes the app's own build. `--expo-go` never
compiles: it refuses (`expo_needs_build`) and names `--build`. An app with a
committed `ios/` and no `expo-dev-client` is refused before anything is spent
(`expo_dev_client_missing`), because DAEX does not change a native project. The
refusal names both ways on: add the package, or
`daex apple launch --machine cloud --configuration Release`, which needs no dev
server.
`daex expo stop --machine cloud`
stops Metro and its tunnel. Stop the
phone separately with `daex apple stop --machine cloud`.

## CLI

```bash
daex devices use ios@cloud          # this chat's iPhone (refused without access)
daex devices                        # lists ios@cloud with the credits left
daex apple launch --machine cloud   # one command on the phone
```

- `start [--device iphone|iphone-pro-max|iphone-duo|ipad]` (a Mac simulator's
  flags, `--device-type`, `--runtime`, `--udid`, `--simulator`, `--create`, are
  refused by name with the models, never dropped), `fold closed|book|open`,
  `posture`, `stop`, `status` (lists
  abilities, this period's phones under `recent`, each route stop's Xcode and
  whether it builds before the phone under `builds:`, and for a chat what its
  phones used, `chatUse`; `stop` prints that line too). For a tester (on the
  beta list) each phone under `recent` names its provider (`CloudPhoneUse.provider`,
  sent to no one else).
- `daex cloud phone-provider` with no pick reads a tester's choice from the
  account (`phone.providerChoice`) and, for `auto`, the usual order (NoMac; Revyl for what
  only Revyl does, and on paid plans when NoMac is busy; the server decides each start);
  with a pick it changes it (the account's, for every phone: an agent never does).
- `snapshot`, `tap-element --label/--id [--hold-ms]`, `tap x y`,
  `long-press x y`, `type "text" [--submit]`, `key return|escape|delete|tab|space|up|down|left|right|home|end|pageup|pagedown`
  (with `--cmd`/`--shift`/`--alt`/`--ctrl` a chord, where the phone does
  chords), `pinch <scale> --label|x y` (a phone with `pinch`), `snapshot --full`
  (NoMac saves the whole tree as a file link; Revyl lists elements off the
  screen too), `uninstall --bundle-id`,
  `swipe`/`scroll`, `button home`, `wait-for-element` (up to 30 s; `--exact`
  needs the whole label, polled by DAEX, so a Fast Refresh check cannot pass
  on the old text).
- `screenshot [--out]` files a PNG to proof (`--no-proof` skips; `--out` must be
  inside the project or temp folder). `record start|stop` answers an MP4 link
  valid 7 days.
- `launch [--path sub] [--scheme] [--configuration] [--xcode] [--env] [--clean]` packs this
  checkout and builds it there. With no `--path`, the project is found where a
  Mac's launch looks (`discoverXcodeProjectPaths`, `cloudPhoneBuildFolder`); two
  or more candidates, or none, is refused before upload. Launch arguments after
  `--` are refused on a build: build, then `relaunch --bundle-id B -- …` (one
  token each; `--env KEY=VALUE` adds env values).
- `build [--path] [--scheme] [--configuration] [--xcode] [--clean]` compiles
  with no phone where builds run before it; `build-log <build id> [--out]
  [--grep]` saves a build's whole log.
- `--project-root <dir>` (or `--root`, `--workspace-root`) names the folder a
  build uploads either before `apple` or after the verb, as on a Mac
  (`takeCloudRootFlags`).
- `release [--path] [--scheme] [--configuration] [--bundle-id] [--build-number]
  [--team] [--xcode] [--clean]` (`cloud_phone.release`, server
  `build.release`) makes a signed App Store build with no Mac and no phone,
  and sends it to App Store Connect, where TestFlight shows it once Apple has
  processed it. SwiftUI/Xcode projects and Expo apps (`expo prebuild` when
  `ios/` has no project, then pods) both work.
  - **Signing:** Xcode's automatic signing with the account's App Store
    Connect API key (`xcodebuild archive` and `-exportArchive` with
    `-allowProvisioningUpdates -authenticationKey*`; export options
    `method: app-store-connect`, `destination: upload`). Xcode fetches the
    profiles and its cloud-managed distribution certificate, so no `.p12` or
    profile is asked for. Revyl's typed `ios-signing` step was not used: it
    requires a `.p12` (`IosSigningInputs.certificate` in Revyl's API). The key
    needs the Admin role for the cloud-managed certificate.
  - **The key:** the Worker reads it from the account vault with the caller's
    token as DAEX Cloud (`{ scope: all, kind: integration, key: appstore }`,
    `{ forCloud: true }`: `{ keyId, issuerId, privateKeyPem }`, written by
    `daex integrations connect appstore`). It never reaches the brain. With
    none, the answer is 409 `appstore_not_connected` and nothing is claimed.
    If the person limited the key to specific computers without DAEX Cloud
    (`where` excludes DAEX Cloud), the Worker refuses with 409
    `appstore_off_in_cloud` (and `daex apple release --machine cloud --dry-run`
    and `apple plan ship` report it unavailable).
  - **The build secret:** after the claim, the Worker writes the key as one
    Revyl build secret (`POST /variables/org_launch_env`, `is_secret`) named
    for the claim (`ADE_REL_<claim>`). The recipe names it in `secret_refs`
    only: never in the source archive, `env` or a log. The step reads it into a
    shell variable that is not exported and unsets the secret's variable
    before any install script runs. It writes the `.p8` (mode 600) only for
    the archive and the export, and removes it on exit. This narrows, but does
    not end, what the project's own code can reach: the runner is one user, so
    an install script or a build phase can still read the step's first
    environment (`ps -E`) and, during the archive, the `.p8`, as on any CI
    machine that signs. The secret is deleted
    in these cases: the build ends (`endBuild`); Revyl refuses the start (at
    once; a delete that fails ends the claim as `refused`, so the next build
    retries it); a lost answer to the secret's creation (swept before the
    claim goes); the claim lapses or is never read again (`dropEndedReleaseSecrets`
    at the account's next build, from `cloud_phone_builds.secret_ref`). Each
    new release also sweeps any `ADE_REL_*` secret a crash left.
  - **Build number:** `--build-number`, else the UTC minute (`yymmddHHMM`), so
    each release is higher than the last. A literal `CFBundleVersion` in the
    app's Info.plist (Expo's prebuild writes one) is set to it, and
    `CURRENT_PROJECT_VERSION` covers a generated one. A number that App Store
    Connect already has fails with a line that says to pass a higher one.
  - **Team and bundle id:** `--team`, else the app target's
    `DEVELOPMENT_TEAM` (Expo: `ios.appleTeamId`); with neither the step fails
    with what to set. `--bundle-id` is a check, never a rename.
  - **Money and limits:** Free and paid plans (on Free, zero-credit device
    builds require a verified 30+ day GitHub account, a card on file, or a
    grandfathered `free_github_exempt` exemption even
    when `free_github_gate` is `open`, while live Cloud iPhone simulators stay
    open on Day 1; `GET /cloud/phone` exposes `freeSignedRelease: true` so
    clients don't offer Free cloud releases to older servers). No phone and no
    credits. Shares one monthly build
    allowance (`deviceBuildAllowance` in `phones.ts`; `standaloneAllowance` counts only rows of
    `kind` `release` and `unsigned_ipa`, never a simulator build or a phone) with no-Mac install links
    (`build.unsigned_ipa`): `deviceBuildLimitMicros(CLOUD_PLANS[plan].priceUsd)`, the plan's price and
    never under $10 — $10 of build time on Free and Plus, $20 on Pro, $50 on
    Max (internal cost to DAEX, never shown to people; Plus equals Free, so
    never say all paid plans have a higher limit). The account's one build at a time
    (`cloud_phone_builds`), capped at `Math.min(REVYL_BUILD_MAX_SECONDS (1,800 s / 30 min), budget.perConsumerSeconds)`
    (user copy says "usually under 30 minutes", then about 5 to 30 minutes for
    Apple to process TestFlight uploads). On
    Free, `deviceBuildAllowance` enforces `free_refused_at` (403
    `free_plan_refused`), `free_github_hold` (403 `free_github_hold`), and
    `isUnverifiedFreeAccount` (403 `github_required`) before `unverifiedLimit`
    (`cloud_create`, so rejected unverified device-build attempts never burn
    the network's hourly quota). Past
    the monthly limit, 503 `phone_busy` (`reason: "cloud_build_allowance"`) says that install links and
    TestFlight builds are paused for now, that a Mac can still build, and that the Cloud iPhone and
    chats still work. It sends one Sentry warning and one PostHog event, both named `cloud_build_allowance_hit`.
    A wait for the account's own open build is not such a refusal. Always a fresh build: the recipe names its own secret, so
    its hash is new each time. Dependency caches (packages, pods) are restored,
    but build results are never reused. The export uploads the app itself; the
    signed `.ipa` is also the build's artifact, as Revyl starts none without one.
  - **Failures:** the release step exits with a code of its own per cause
    (`RELEASE_EXIT` in `phoneRevylBuild.ts`). Sentry (area `cloud-builds`)
    hears `cloud.phone_build_start_failed` with Revyl's sentence, and
    `cloud.phone_release_failed.<reason>` or `cloud.phone_build_failed.<reason>`:
    `no_device` (the Apple team has no registered iPhone), `signing`,
    `key_rights`, `upload`, `timeout`, `gone`, `runner`. Compile errors, a
    build number used before and cancels stay out.
  - **Step size:** Revyl takes a step command of 8,192 bytes at most. The
    Expo release step is about 7.4 KB, and a longer one (a very long `--path`)
    is refused (400) before anything is claimed.
- `appearance dark|light` and `content-size <size>` are the Mac's verbs for
  `control appearance` and `control text_size`. Revyl takes short size codes
  (`xs` … `xxxl`, `ax-m` … `ax-xxxl`); the Mac's names
  (`accessibility-extra-large`) map onto them.
- `install --app <Simulator .app> [--no-launch]` uploads an app built elsewhere
  (Expo/EAS with `"simulator": true`, Flutter `--simulator`). Where builds run
  before the phone, the app is named by its contents (`appDigest`: sha-256 of
  its paths and bytes) and registered as a build of the account's Revyl app
  with no runner (`build.app_version`, `build.app_upload`,
  `build.app_register`: Revyl's `exact_version` lookup, staging upload and
  `POST /apps/{id}/builds`, version `ade-app-<digest>`). It goes up as the
  `.zip` Revyl's own CLI sends (`packAppZip`, written in Node the same on
  every OS). Every entry is under `<Name>.app/` at the top, with no `Payload/`,
  each Unix mode kept, and symlinks as symlinks. Revyl registers only a `.zip`
  (`validateLocalZipArtifact` in `RevylAI/revyl-cli`); a `.tar.gz` there was
  refused, and every install then fell back to the runner. Sessions ask with
  `source=cli_upload` and `file_name: app.zip`; the brain says it sends a zip
  (`archive: "zip"`), so an older brain's `.tar.gz` never gets a zip or
  multipart session. Past 64 MiB
  (`APP_MULTIPART_BYTES`, Revyl's `multipartUploadThresholdBytes`) the server
  starts a multipart session (`/builds/multipart-upload/start`). The brain then
  PUTs each part's byte range (4 at once, each tried 3 times) and completes the
  upload with every ETag (`putParts`). A missed shortcut logs
  `cloud_phone.app_register_skipped` as a warning, with the status, code and
  detail; the Worker logs `cloud.phone_revyl_app_upstream_failed` the same way. The same app (Expo Go
  of one SDK) then installs from any of the account's machines with nothing
  packed or uploaded; a new one goes up once. Before, a runner only handed the
  app back: 170 s for Expo Go's 442 MB. Any step that fails (an older server,
  a refused upload, an app rebuilt between its lookup and its pack) falls
  back to that runner, except the daily cap: an account uploads at most 50
  different new apps a UTC day (`APP_UPLOADS_PER_DAY`,
  `cloud_phone_app_uploads`, a row per app digest claimed in the same D1
  batch that drops its days before yesterday, so an upload that crossed
  midnight still registers; the same app again that day counts
  once, for up to 3 upload sessions). `build.app_register` makes a build only
  from the session `build.app_upload` gave that digest. Past it the install is refused (429 `app_upload_limit`) and
  never sent through a runner instead. A lookup of an app sent before adds
  no D1 work at all. Registered apps are kept, not deleted after install, so
  a hot app (Expo Go of one SDK) stays a one-call install. On NoMac the
  `.tar.gz` unpacks into its own folder, `app-<appDigest>`, read before and
  right after the pack; an app rebuilt in between gets its archive's own
  folder. (NoMac's fetch writes only what changed, so a shared folder kept an
  earlier build's files.) NoMac stores that folder as `upload_<first 32 hex of
  sha-256(name)>`; either name is accepted, both bound to the app's contents. The
  `.app` the phone answers is used only inside that folder (`.` parts ignored,
  `..` refused) and under the bundle's own name, and an install that reports
  another bundle id fails. Archives are packed only when a driver asks and removed after,
  whichever way the install ends; an Expo preview stopped mid-pack sends nothing.
- `open-url`, `logs [--grep] [--since] [--wait-for] [--crashes]`,
  `test [--scheme] [--only]`.
- `act "<step>" …` sends steps in the screen's words: `tap "Label"`, `tap #id`,
  `fill #id text`, `scroll down`, `hold "X" 2`, `wait "Text" 10`, `gone "Text"`.
- `control <action> [value] [--app]`: launch, terminate, uninstall, open_url,
  grant, revoke, reset_permissions, location, push, storekit, appearance,
  locale, timezone, text_size, status_bar.

iPad windows, leases and simulator management are refused with one
sentence. The screen reads as one element per line, `kind "label" #id state @x,y`
in points.

## Security

- Provider keys exist only as Worker secrets.
- **View link.** `POST /cloud/phone/view` answers a 2-hour link. With
  `NOMAC_EMBED_SECRET` (`nme_…`) every link is also signed for the account
  (HS256, 10 minutes). The desktop view accepts only the provider's view URL,
  uses an in-memory partition, denies navigation and window opens, and never
  logs the URL.
- **What never goes up.** `launch` and `test` pack
  `git ls-files -co --exclude-standard` minus build output, dependency folders
  (`Pods/`, `node_modules/`, `DerivedData/`, `build/`, `.build/`, `.swiftpm/`,
  `.ade/`, …) and key files: `.env*` (except `.example`, `.sample`,
  `.template`), `*.p8`, `*.p12`, `*.pfx`, `*.pem`, `*.key`, provisioning
  profiles, keystores, SSH keys and `.netrc`.
- **What goes up is what a Mac's checkout has.** On macOS and Linux the
  system's tar reads the files by name, in one pass. A Windows checkout
  shows less than a Mac's, so there the archive is made from an mtree list
  (`packWithMtree`, System32's bsdtar by absolute path,
  `resolveTrustedWindowsTool`; Git's GNU tar reads `C:\…` as a remote host):
  - **line endings:** a text file git stores with LF but this checkout has
    with CRLF (`core.autocrlf=true`, or `text=auto` with a CRLF `core.eol`),
    whole or mixed, goes up with LF, as `git add` would store it; a file kept
    with CRLF (`eol=crlf`, or stored so) and a binary go up byte for byte
    (`checkedOutWithCrlf`, from `git ls-files --eol`);
  - **the executable bit** from git's index (bsdtar alone records every file
    `-rw-rw-rw-`, and a committed script then fails with "Permission
    denied"), and **symlinks** as symlinks (git checks them out as text files
    when `core.symlinks=false`);
  - **any file name:** Windows' bsdtar opens files by the ANSI code page, so a
    non-ASCII path goes up from a copy with a plain name, and the archive
    keeps names as UTF-8 bytes (pax `hdrcharset=BINARY`).
  Tar runs in an empty temp folder and reads the project through a junction,
  removed on its own before the folder. macOS or Linux with CRLF text (rare)
  appends LF copies to a plain tar, gzipped in Node. `install --app` on
  Windows sends each Mach-O binary and `#!` script of the bundle executable.

## What a launch uploads

An app at the repository's root sends every file `projectFiles` allows. For an
app in a folder, `resolveUploadScope` picks from that same list, never adding to
it: the app's folder, the manifests, lockfiles and tool settings above it, and
everything they name, followed until nothing new turns up (Xcode projects and
workspaces, build settings, build phases and the scripts they run, file lists,
`Package.swift`, `Podfile`, `package.json` workspaces, `.xcconfig`,
`project.yml`, symlinks). Paths stay relative to the repository. DAEX's own
`apps/ios` (2026-12-29): 13,268 files to 1,371, and 195 MB packed to 34 MB.

- **Unsure means everything.** A path worked out only when a script runs, an
  unknown `$VAR`, a manifest that can't be read, or a path that leaves the
  repository sends the full list (`mode: "full"` with a `fallbackReason`).
  Reading a new kind of file must follow the same rule: throw `ScopeUnclear`,
  never skip. The log event `cloud_phone.upload_scope` has the counts and the
  reason's code, no file names.
- **A narrowed upload has its own workspace.** NoMac writes only what changed
  since the last archive of the same workspace name. A narrowed upload that
  shared the full project's name lost a build script on 2026-12-09. The NoMac
  project id and archive name, and Revyl's cache key, now come from
  `uploadWorkspaceKey` (repository, app folder, `narrow-v1`). Change what
  narrowing means and you must change `narrow-v1`. Full uploads keep their old
  names.
- **Every relist works the scope out again**, so a file added to
  `project.pbxproj` while the phone boots is sent. An archive whose scope changed
  while it was packed is packed again, up to 4 times.
- A clean public repository that NoMac fetches from Git is a full checkout, and
  is reported as one.

## Limits

- Three models: iPhone 17 Pro (default), iPhone 17 Pro Max, iPad Pro 11-inch
  (M5), iOS 27, US hosts. iOS only.
- A phone stops after 2 minutes with no tool call or person's input
  (`CLOUD_PHONE_IDLE_SECONDS`, passed to the provider at start; Revyl's
  minimum is 5, so its phones idle 5). The server names each phone's limit
  (`idleSeconds`), and every countdown and sentence reads it
  (`cloudPhoneIdleSecondsOf`). An agent's phone stops 30 seconds after its
  turn ends (`agentTurnEnded`, fed from the brain's chat events) unless a
  person opened its controls, whose input the provider's idle clock counts.
  A control view on any computer or the phone app marks the phone
  (`cloud_phones.person_at`, migration 0110, `personAt` in its state), and the
  holder's brain reads that mark before it stops the phone, so a person
  driving it through another computer is never stopped. See "What a launch uploads" for how much it sends.
- Upload at most 2 GB packed. NoMac keeps the account's workspace 48 hours after
  last use; a stop removes the phone's apps but keeps the project and build
  cache.
- NoMac allows 20 phones at once across all accounts; past that a start queues
  and gives up after 6 minutes ("No cloud iPhone was free…").
- Cloud iPhone simulator builds are Xcode projects (Swift/ObjC, SwiftPM,
  CocoaPods from `Podfile.lock`, XcodeGen) and Expo apps with custom native
  code, on every plan.
  Other stacks upload a Simulator build with `install --app`.
- Typical speed: most commands 0.5–4 s, a new phone 8–13 s, first launch on a
  new phone 11–21 s, a cached build of a large app about 90 s.
- Some Revyl routes DAEX calls are named only as families in Revyl's error
  reference (`/apps/remote*` for builds, `POST /apps/`, `GET /apps/builds/{id}`,
  `/execution/device-proxy/…`, the device-session and streaming routes), so a
  change there can break the phone without notice. Only the partner API
  (`/partner/*`) is fully documented; moving the rest waits on Revyl (asked
  2026-11-28).

## Operating it

Secrets (`wrangler secret put …`, again with `--env production`):
`NOMAC_API_KEY` (required; unset means status `off` and 503 elsewhere),
`NOMAC_EMBED_SECRET` (optional), `NOMAC_WEBHOOK_SECRET`,
`REVYL_PARTNER_API_KEY` (with `CLOUD_PHONE_REVYL=on`), `CLOUD_OWNER_TOKEN`.

Phone tables come from migrations `0047_cloud_phone_beta`,
`0048_cloud_phone_usage`, `0057_cloud_phone_provider`,
`0060_cloud_phone_choice_reset`, `0070_cloud_phone_build_gaps` and
`0074_cloud_phone_builds`. Apply them
before the Worker that reads them (the production deploy script does):

```bash
npx wrangler d1 migrations apply DB --remote --env production
```

**Deleting an account.** Clerk's `user.deleted` runs `deleteAccountPhone`: it
stops the account's phones, asks the provider to forget what it kept for the
label, and removes the beta row. Billing records stay under the label (an id,
never an email). `accountErasure.ts` repeats it.
