# DAEX Cloud

DAEX Cloud lets a person use DAEX fully with no computer of their own.

- Every signed-in account has one machine named DAEX Cloud, in every machine
  list and "Run on" menu on web, iPhone and desktop.
- Each cloud lane has its own computer (Linux on Agent 37, or a Mac on NoMac)
  running the DAEX brain, signed in to the account with nothing to type. To the
  rest of DAEX it is an ordinary remote machine
  ([remote runtime](../remote-runtime/README.md)).
  Clients never show these computers one by one.
- A computer sleeps when its work stops. Asleep is not offline. **Reading never
  wakes it** (the account server keeps copies); **doing** (send, run, Git)
  wakes it.

This is account data under the account-server rules: the server decides limits,
credits and refusals; account calls take no pin; lane work goes to the lane's
computer by its pin. Server routes, caps and errors are in
[`apps/account-directory/README.md`](../../../apps/account-directory/README.md).
To act as any plan or flip server switches, use the
[account test tool](account-test-tool.md). Open source tasks that people run
on their own AI plan are in [Upstream](upstream.md). Reviews of pull requests
are in [Verify](verify.md).

## Private project storage

A synced starter project can run without GitHub. The account-directory
Worker creates a private Cloudflare Artifacts repository
(`POST /account/projects/hosted`) and gives Git an HTTPS origin at
`git.ade-app.dev/p/<slug>.git`. Web can seed an empty commit before any
computer starts. The repository outlives individual lane computers.
Local-only folders have no cloud clone source.

- `src/artifacts/hostedRepos.ts` checks account access, limits creation to
  20 per UTC day and checks total storage before creation. Limits are 1 GB
  per project. Account limits are 1 GB on Free, 3 GB on Plus, 10 GB on Pro
  and 25 GB on Max.
  Retained copies count until deleted. Files are limited to 32 MiB and
  `gitProxy.ts` caps each push at 64 MiB.
- A creation goes on when the app stops listening, and a retry with the same
  request id waits a few seconds for it, so it gets the same project.
- A project with `initialSeed` starts with one empty commit, `FIRST_COMMIT`
  (`artifacts/contract.ts`): the same bytes and id wherever it is made.
- Automatic saves can include uncommitted work under
  `refs/daex/save/<laneId>/<machineKey>`. The save service skips files
  of 31 MiB or more and suspected secrets. A failed push can leave a
  local save. Only committed branches and tags go to GitHub on publish.
- `publishMove.ts` freezes writes for the move (15-minute lease). Switching
  to GitHub keeps the account project and locks the old repository for
  30 days. Hosted deletion (`delete-hosted`) removes the list entry and
  stops writes at once, with 30 days to restore via `restore-hosted`.
  `cleanup.ts` runs hourly for expired copies and defers a published copy
  if the GitHub check returns 404. Account erasure revokes access and
  deletes repositories without a grace period.
- A computer gets a Git token (`git-token`) only once it is on the account.
  A new cloud computer copies its project beside its own registration, so
  the first copy asks again for up to a minute (`cloudBootLaunch.ts`). No
  other Git command waits. A refusal keeps its reason: a copy without a
  token stops before Git runs and says why, and a push or fetch adds the
  reason to Git's own output (`gitTransportAuth.ts`).

## Source file map

Desktop main (`apps/desktop/src/main/services/adeCloud/`):

- `cloudAccess.ts` (the one place that picks the provider),
  `cloudServerProvider.ts`, `cloudProvider.ts` (the `CloudProvider` contract),
  `cloudVaultItems.ts` - reaching DAEX's server.
- `registerCloudIpc.ts`, `adeCloudReadIpc.ts` - desktop IPC (no pin).
- `cloudMachines.ts`, `cloudMachineCreator.ts`, `cloudApprovalWindow.ts`,
  `cloudPendingCreates.ts`, `cloudMachineCopy.ts`,
  `cloudInstanceOps.ts` — the machine list, lane create/join, tier move.
- `cloudSleep.ts`, `cloudSleepWatch.ts`, `cloudBrainAccess.ts` — sleep, wake for
  use.
- `cloudAlwaysAllow.ts`, `cloudAgentActions.ts` (`approve`) - who may start a
  computer without asking.
- `cloudLaneLaunchService.ts`, `cloudLaneLaunchRecords.ts`,
  `cloudLaneLaunchSteps.ts`, `cloudLaneComputerStages.ts`,
  `cloudLaunchDesktopApproval.ts`, `cloudLaunchFileCopies.ts`,
  `registerCloudLaneLaunchIpc.ts` - a new lane on its own computer;
  `foundCloudLaunches.ts` - the ones other devices sent.
- `cloudLaneAccount.ts` (shared with the brain), `cloudLaneLife.ts`,
  `registerCloudLaneLifeIpc.ts`, `cloudLaneVerbs.ts` - delete, free, keep, size
  change, move, the CLI's lane views.
- `cloudAgentActions.ts`, `cloudRunnerActions.ts`, `cloudRunnerCards.ts` (their
  approval card texts), `cloudRunnerMentionApproval.ts` (a `@cloud:` tag the
  person typed is their yes, in memory for 24 h), `cloudRunnerRelease.ts` (borrowed computers go with their
  chat), `cloudDesktopActions.ts`,
  `cloudExternalApprovalBroker.ts`, `cloudTierRequestActions.ts`,
  `cloudActionArgs.ts` - CLI and agent verbs, approval cards (in-chat cards, plus
  native out-of-chat approval cards via `CloudExternalApprovalHost.tsx` and
  `ADE_CLOUD_APPROVAL` phone pushes for terminal CLI and DAEX MCP). A card goes
  to the project, scout, or personal chat that holds
  the asking chat (`setCloudCardChatLocator` in `adeActions/registry.ts`, set by
  the brain from `crossScopeChats` before scouts start), so a `--project-root`
  or machine-scoped `cloud.call` (which stamps verified caller approval) still
  asks in that chat.
- `cloudSignInStore.ts` and `cloudSignInActions.ts` manage DAEX Cloud API keys.
  `services/providerLogins/` carries eligible sign-ins. For Claude, the old
  `cloudClaudeSignIn.ts` entry points refuse capture and `claudePassStore.ts`
  supports removal of legacy entries only.
- `cloudComputerRules.ts`, `cloudComputerLaneHold.ts` - rules on a cloud
  computer.
- `cloudDiskUsage.ts`, `cloudDiskGrowHost.ts`, `cloudLaneNameSync.ts`,
  `cloudLaneAnalytics.ts`, `cloudLaneBackupIpc.ts`.

Brain (`apps/ade-cli/src/services/`):

- `power/cloudKeepAwake.ts` (busy rules, idle, sleep requests),
  `cloudComputerReports.ts`, `cloudPrepareStop.ts`, `cloudDiskGrow.ts`,
  `cloudSetupDisk.ts`, `cloudSetupUpsize.ts`, `cloudMemoryGuard.ts`,
  `cloudRemoteWorkHold.ts`, `cloudIgnoredFiles.ts`.
- `cloudChats/` - `cloudRestSave.ts`, `cloudChatUploader.ts`, `cloudProofSave.ts`,
  `cloudLaneBackup.ts`, `cloudChatMessageQueue.ts`, `cloudChatRestore.ts`
  (details in [remote runtime > On a DAEX Cloud computer](../remote-runtime/README.md#on-a-daex-cloud-computer)).
- `account/cloudBootLaunch.ts`, `cloudBootJoin.ts`, `cloudLaunchSignInWait.ts`,
  `cloudLaunchMessages.ts`, `cloudChats/cloudChatMessageQueue.ts`,
  `cloudChats/cloudChatRestore.ts`, `cloudActivityReporter.ts`,
  `cloudHeadlessApproval.ts`, `brainCloudRunnerRelease.ts` (starts the brain's one
  `cloudRunnerRelease.ts`).
- `github/cloudGitIdentity.ts`, `github/cliGitTokenClient.ts`; `apps/ade-cli/src/cliCloudStatus.ts`,
  `cliCloudLanes.ts`, `cliCloudHealth.ts` (`cloud health`, `cloud wake
  --wait`, `doctor --machine`).

Server (`apps/account-directory/src/artifacts/` and `src/surveys/`): `artifacts/`
(`binding.ts`, `cleanup.ts`, `contract.ts`, `gitProxy.ts`, `hostedRepos.ts`,
`publishDirect.ts`, `publishMove.ts`, `routes.ts`, `tokens.ts`, `usage.ts`) for
private Cloudflare Artifacts Git hosting and serverless publish; `surveys/`
(`analytics.ts`, `contract.ts`, `routes.ts`, `store.ts`) for account-synced
Desktop and Web surveys.

Server (`apps/account-directory/src/cloud/`): `routes.ts`, `apiConnections.ts`, `bootstrap.ts`, `store.ts`,
`plans.ts`, `credits.ts`, `phones.ts`, `billing.ts`, `cron.ts`, `cronReconcile.ts`,
`adoptedActionAnalytics.ts`, `provider.ts`
(the only code that knows Agent 37's API), `contract.ts`, `chats.ts`,
`chatMessages.ts`, `sessionCopies.ts`, `gitSummaries.ts`, `mentionSnapshots.ts`,
`forkCapsules.ts`, `prProof.ts`,
`projectOverview.ts`, `seal.ts`, `launches.ts`, `launchMessages.ts`,
`launchFiles.ts`, `moves.ts`, `laneBackups.ts`, `repoSnapshots.ts`, `repoSnapshotJob.ts`, `repoSnapshotScrub.ts`, `computerDeleteAfter.ts`, `idleCleanup.ts`,
`planCleanup.ts`, `updates.ts`, `computerStatus.ts`, `computerSignIn.ts`,
`computerCommands.ts`, `automations.ts`,
`eventWakes.ts`, `limits.ts`, `integrations.ts`, `ctoCopy.ts`, `referrals.ts`,
`freePlan.ts`, `safety.ts`, `blocks.ts`, `costReport.ts`, `gravity.ts`,
`gravityCards.ts`, `adPrice.ts`, `adProof.ts`, `gravityAd.ts`, `runnerComputers.ts`, `owedDeletes.ts`, and the `sponsored*.ts` files.

Shared: `apps/desktop/src/shared/adeCloud.ts`, `adeCloud/` (binding, chat queue,
account calls), `cloudConnectionRoute.ts` (launch and billing checks),
`cloudApiClient.ts` (typed fetch client), `cloudTiers.ts` (the
size model every surface reads), `cloudMentions.ts` (`@cloud:linux`,
`@cloud:linux?size=<tier>`, `@cloud:mac`),
`cloudLaneLaunch.ts`, `cloudSignIns.ts`, `cloudDiskGrowRules.ts`, `cloudMoveFit.ts`,
`cloudTierRequest.ts`.

UI: `renderer/components/settings/cloudDashboard/*` (what uses each computer:
`cloudUse.ts` groups the rows, `useCloudUsers.ts` gathers the chats and lanes,
`CloudUseTable.tsx` draws them, `openCloudUse.ts` opens one, `cloudRowActions.tsx`
is the ⋯ menu),
`renderer/components/cloudLane/*` (`CloudLaneHeaderButton.tsx`,
`CloudLaneComputerPanel.tsx`, `cloudLaneStatus.ts`, `cloudSignInAgain.ts`,
`CloudLaneSavedWork.tsx`),
`renderer/components/chat/composerCloudChip.ts`, `CloudChipSegmentMenu.tsx`,
`renderer/components/chat/sponsored/*` (`SponsoredReplySlot.tsx`,
`SponsoredRoutedSlot.tsx`, `SponsoredSidebarCard.tsx`, `SponsoredCards.tsx`,
`SponsoredWhyModal.tsx`, `sponsoredPrefetch.ts`, `sponsoredView.ts`),
`renderer/components/remoteTargets/cloudBrand.tsx`,
`renderer/state/adeCloudLaneIndex.ts` (`isAdeCloudComputer`),
`renderer/state/laneMachineRouting.ts` (`personMachineCount`, `connectedPersonRemoteCount`);
iOS `Services/CloudSponsored*.swift`, `Views/Cloud/`, `Views/Work/WorkSponsored*.swift`.

Image: `infra/ade-cloud/` (see its README).

## Gotchas / fragile areas

- **Every provider call goes through `CloudProvider`.** A lint rule
  (`apps/desktop/lint.config.mjs`) stops main-process code other than
  `cloudAccess.ts` from importing the server provider.
- User-facing text says DAEX Cloud, not its providers. The privacy policy
  (`apps/web/src/app/pages/PrivacyPage.tsx`) names each one: change it when a
  provider changes.
- **Account calls take no pin; lane work does** (plans, credits, the computer
  list, sleep, create and saved copies are `window.ade.cloud`, the `cloud`
  action domain, `/cloud/*`).
- **Reading never wakes a computer.** A resting lane has an account-answered pin
  (`isAccountAnsweredPin`, `shared/adeCloud/binding.ts`). A new read that wakes a
  computer is a bug.
- **The server decides**: clients show `{ code, message }`
  (`CLOUD_REFUSAL_CODES`) and never count.
- **What spends credits or deletes asks the person first**
  (`cloudAgentActions.ts`). An agent never makes a computer alone; a new action
  that adds one sets `makesComputer` on its card.
- **Old default names are mapped, never migrated** (`displayLegacyDefaultName`
  in `shared/legacyDefaultNames.ts`; `isCloudMachineDefaultName` accepts both
  `DAEX Cloud computer` and the old `ADE Cloud computer` forms).
- **A lane computer has one lane**; lane lists leave out its main checkout
  (`crossMachineLanes.ts`).
- **DAEX Cloud is one machine in every machine list, filter, picker and count.**
  Desktop and web fold every cloud computer into one DAEX Cloud entry through
  `isAdeCloudComputer` (`renderer/state/adeCloudLaneIndex.ts`),
  `personMachineCount`, and `connectedPersonRemoteCount` (`laneMachineRouting.ts`),
  and iOS folds them in `WorkRemoteMachineRows.swift`, `LanesTabView.swift`, and
  `DuoLanesSplit.swift`, while each cloud lane still routes to its own computer
  by its pin. `daex machines list` keeps one row per cloud computer for agents
  and prints a note (`cloudComputersListNote`) that people see them as one
  "DAEX Cloud".

## The provider seam

`CloudProvider` covers list, get, create, delete, sleep, start, stop, update,
resize, backup, auto-sleep, ports, fork, metadata, usage, exec, and the
account's access, plan and billing calls. Failures are `CloudProviderError`
with the server's sentence; shapes are in `apps/account-directory/src/cloud/contract.ts`.

Agent 37 (`api.agent37.com`, secret `AGENT37_API_KEY`). Read its docs before
changing anything that depends on instance behavior
(https://www.agent37.com/docs/llms.txt: lifecycle, auto-sleep, logs, webhooks).
Facts DAEX leans on: only traffic to the instance (or an exec) counts as
activity, so the brain pings its wake URL while work runs (5-minute provider
timer as backstop); a sleep usually keeps memory but not always; an `update`
recreates the container (home folder stays). A wake is not done when the
instance reads `running`: memory comes back as it is touched, so for about a
minute every first touch is slow (measured 2026-12-10: a 1 GB pass took 88 s
after a wake and 7 ms after that minute, with the provider's CPU meter near
zero). The guest counts that wait as CPU time, so the brain's own CPU reading
says busy; the provider's meter is `cpu_cores` (cores in use), not a percent.
The brain holds its idle memory release and idle agent stops for two minutes
after a wake (`brainIdleMemory.ts`), from the brain's wake monitor
(`sharedMachinePowerMonitor.ts`, which checks every second here). Its full
collection also waits while the main thread was busy half or more of the
last 3 s: in the minute after a wake it took 2.2 s
(0.5 s idle), in the middle of the reconnects and overdue timers.
Memory does not come back by itself: after 3-minute sleeps (2026-12-11) a
147 MB heap stand-in was still slow 100 s after the wake (full collection
26 s). A page another thread has already read is fast for the main thread too,
so on a Linux cloud computer the brain starts one worker thread
(`wakeMemoryReadIn.ts`, `ADE_WAKE_MEMORY_READ_IN=0` turns it off) that sees
the wake itself (the clocks a minute apart, or its own 2 s tick a minute late)
and reads the brain's anonymous mappings (V8 heap, malloc) back in through
`/proc/self/mem`, 1 MB at a time, logging `brain.wake_memory_read_in`. Pages in
swap (zram) stay there: `/proc/self/pagemap` is read first (`swappedMb`,
`pagemap`, `pagemapMisses` in the log). With it
the stand-in was fast from 70 s on and half its clicks waited under 24 s
(53 s without); three readers finished no sooner than one. Code is left out
(it grew the RSS by 64 MB). On Linux a page never written reads as the shared
zero page, so the brain's memory does not grow. gVisor (a Small computer) has no
such page and no pagemap: a read gives the page real memory, and V8's reserved
code space alone is 512 MB for each isolate. There only a mapping at least half
in memory is read (`Rss` in `/proc/self/smaps`, `skippedMb` in the log). Reading
all of it took 1.6 GB of a 4 GB computer after each wake, and the memory guard
then killed the agents.

### The DAEX Cloud Mac (behind a switch)

A Mac (NoMac's, secret `NOMAC_API_KEY`) is a second kind of cloud computer:
a `cloud_computers` row with `provider = 'nomac'`, `os = 'mac'`, `type =
'mac'`, id `mac` + 32 hex (Agent 37's are 10 characters). Every caller holds
one router, `createComputerProvider` (`computerProvider.ts`; the Mac in `macProvider.ts`, its drives in `macDrives.ts`): a Mac's id goes to
NoMac, everything else to Agent 37. Contract shapes: `CloudMacOffer`,
`CloudMacState`, `CLOUD_MAC_UNSUPPORTED` in `contract.ts`.

- **Switch.** `mac_computers` (`off`/`testers`/`all`, ceiling `MAC_COMPUTERS`,
  testers through `cloud-owner.mjs mac`; [account test tool](account-test-tool.md)).
  At `off`, or for an account it doesn't reach, no answer names the Mac: no
  catalog `mac`, no Mac in a list (a GET answers 404), `os: "mac"` refused
  like an unknown size, a Mac lane without a computer reads as `default`, and
  a hidden Mac doesn't count toward the computer limit or as awake. Going
  back stops a running Mac at the next tick (within a minute; billed by the
  minute until NoMac shuts it down) and keeps its drive under the idle
  cleanup clock; no hidden Mac starts again. The person still sees the lane
  and its chats, with a plain stopped computer (`hiddenMacInstance`): a wake,
  start or send answers `CLOUD_COMPUTER_UNAVAILABLE_SENTENCE`. When the
  switch reaches the account again, the lane is a Mac again and its next
  start continues from its drive.
- **Launch.** Only through the server launcher (`os: "mac"`): the bare machine
  launch and `POST /cloud/instances` refuse a Mac (`mac_unsupported`).
- **Lifecycle.** A start asks NoMac for the label `adem:<id>` with its drive
  (`reuse`, `require_drive`, the template drive `mac_template_drive_<channel>`
  for a first start). A full NoMac queue holds the start (`mac_state =
  'queued'`, an hour at most, retried by the tick). A ready Mac is booted once
  per session by a NoMac job running `~/drive/.daex/boot.sh` with the join
  code worked out again from the launch (a start that answers `starting`
  also watches for ready itself, after its answer: one long-polled session
  read, `?wait=20`, inside the request's `waitUntil`, `watchMacReady`, so a
  late or lost `mac.ready` doesn't wait for the tick; a client's read never
  long-polls); three failed boots stop the Mac and
  fail its launch with what to do. A client's read writes one thing: a Mac
  NoMac says is ready moves to running and starts its charge, by the same
  guarded move as `mac.ready` (`moveMacToReady`), so a late webhook leaves
  nobody on "Starting". The tick and the webhook write every other change.
  Whoever polls, one client read of a Mac in 10 s asks NoMac (`mac_read_at`), for 1.5 s at most (NoMac takes seconds at the moment
  a Mac turns ready); it starts a boot that is due after its answer
  (`waitUntil`, 20 s), and the tick or the webhook finishes it. The tick also extends a session near
  its time limit, and stops NoMac sessions no row holds.
- **Webhooks.** A signed delivery is trusted as sent, with no read before the
  answer (NoMac waits 5 s; `handleMacWebhook`): `mac.ready` and `mac.ended`
  apply the session they carry, for the row's own session only. NoMac says why
  a session ended only in `mac.ended`'s `data.reason`, so a start that never
  became ready is classified by it (`macStateOfSession`: `queue_expired`,
  `no_capacity` and `drive_saving` can be started again, `drive_unavailable` is
  a lost drive). `drive.saved` tries a held start at once instead of at the
  next tick. `mac.ending_soon` extends the Mac for its time limit and alerts
  the owner for the spend cap or the credit. Only `drive.deleted` is checked
  with a short read. `credit.low` alerts the owner unless auto top-up is on;
  `credit.auto_top_up` alerts when a charge failed, it paused, or it reached
  its monthly limit (`alertNomacCredit`). The webhook must be subscribed to
  these events at NoMac.
- **Two writers at once.** A webhook, the tick, a client's read and a stop may
  all hold an older copy of the row, so the rules are in the writes. Once
  `stopMac` marks a session (`mac_stopped_session_id`), nothing moves its Mac
  to running; a stop NoMac never answered is asked again by the tick
  (`stop_retried`). An end lands only on the status and meter it was read
  with, else the next read ends it, so no meter stays open without a session.
  A held start's retries take a timed claim (`MAC_START_CLAIM_MS`), so the
  tick and `drive.saved` ask NoMac once.
- **Template drive.** A channel with
  no template drive uses stable's; with none at all, no Mac is made or
  started (NoMac copies a template only into a new drive).
- **Test Worker.** A test Worker (`MAC_DIRECTORY_URL`, label prefix
  `ademdev:`) gives its Mac's boot its own address and Clerk together with
  `ADE_ALLOW_DEVELOPMENT_CLERK=1` (`testWorkerAccountEnv`); without the
  override a release build ignores the address and joins production.
  Production sends none of them, so its Macs use the built-in production
  server.
- **Money.** 500 thousandths a minute (`MAC_MILLI_PER_MINUTE`,
  `multiplier_milli = 30000`), by the whole minute (`stretchChargeEnd`); only
  `running` meters. Under Pricing v3 a Mac is a computer for the ad price:
  400 a minute with ads at the default 20% (`computerRatesMilli`), moved by
  the same `rateMoveStatements`; a move inside a minute charges the whole
  minutes so far at the old price and the minute begun at the new one. The
  catalog's `mac.adCreditMilliPerMinute` is sent only under Pricing v3, and
  `/public/pricing` says `mac: true` only while `mac_computers` is `all` in
  force (`macMode`). The drive is the
  Mac's (no plan disk). A kept drive, or a template drive, unused for 25 days
  gets a short upkeep session (DAEX pays), stopped as soon as it is ready and
  recorded at NoMac's own cost (0 when it never ran). The owner report carries
  Mac minutes, drive saves and upkeep. The daily check
  (`unexplainedMacMinutes`, `GET /api/v1/usage/labels`) emails the owner Mac
  minutes NoMac billed that no session DAEX knows explains (over 15); it
  changes no one's credits. It keeps its own last day (`mac_reconciled_day`),
  so days NoMac couldn't give in full are read again, up to 3 back.
- **Delete while the drive saves.** NoMac refuses a label's delete while a
  session of the label shuts down (`label_in_use`) or the drive saves
  (`label_busy`, `drive_saving`), and a 5xx, 429 or timeout is a wait too
  (`macLabelDeleteError`). Any delete that meets a wait (the person's, an
  agent's, a launch's cancel, failed or timed-out launch, a Retry) marks the
  stopped Mac (`mac_delete_after_save_at`) and answers as deleted; the marked
  Mac holds no place on the account, is left out of the person's instance list
  and account read (reported with `deletedInstanceIds`), cannot start, gets no
  upkeep, and the launch sweep (`deleteOwedComputers`) deletes it and its
  drive once NoMac lets it go. A person's delete that keeps no lane runs its
  after-steps (backups, saved @ menus: `afterComputerDeleted`) there, once,
  never before the Mac is gone. A Mac that a person, a clean-up or a free
  deleted but whose row could not be closed is marked too. A marked Mac counts
  as gone for every clean-up, job, wake and lane, however long it waits
  (`isDeleting`, `notDeletingSql` in `jobs.ts`). Any other refusal is reported and answers
  `mac_delete_failed` ("DAEX Cloud couldn't delete the Mac. DAEX has been
  told. Try again later."), with nothing marked or deleted.
- **A stopped Mac's work check.** The delete's work check never starts a Mac:
  one that rested with every lane saved answers from its backups, and any
  other says it can't be checked without a start
  (`cloudRestingWorkState`), so the delete window asks for a tick. A session DAEX stopped itself (`mac_stopped_session_id`,
  written with the stop) never reads as a failed start, whenever NoMac
  reports its end.
- **Updates and the screen.** Only a drive whose DAEX is below
  `ADE_MIN_VERSION` (`mac_min_version_<channel>`, which only the owner raises,
  for a breaking change; a release never does) updates before its brain starts,
  bounded by `DAEX_UPDATE_SECONDS` / `DAEX_UPDATE_APPLY_SECONDS`. Any other
  drive starts its brain at once. Its supervisor looks up the channel feed's
  newest build beside it (the channel is `ADE_CLOUD_CHANNEL` from `bootMac`
  after `followAccountTrack`, else the running build's) and notes it for an idle
  moment (no chat turn, launch or terminal work, no chat waiting on the
  person): the brain stops itself and the supervisor installs it before the
  next brain starts (`updateIfBehind` in `cloudComputerReports.ts`). A floor
  update that fails starts the drive's own build and is noted the same way.
  Each release also
  rebuilds its channel's template drive (`cloud-template.yml`), so a new Mac
  lane usually has nothing to update. The start grants the brain Screen Recording and
  Accessibility, so `daex screen` drives the Mac's own screen (including real
  pointer input and `daex screen hover` without a user approval card, while
  still respecting viewer takeovers). A stop keeps `~/drive` (repositories,
  chats, build caches); Simulator devices on `/` do not survive a stop, and
  `cloudMacDriveCare` cleans both Xcode's DerivedData and DAEX's per-worktree
  build folders (simulator, release, Expo, unsigned app) under `~/drive/src/`. A brain of a
  later release brings an older drive's scripts to its own. Details:
  `infra/ade-cloud-mac/README.md`.
- **Commands and `--machine` calls.** A Mac takes minutes to start, longer
  than a command waits, so `POST .../exec` never starts one (`macExecRefusal`):
  a Mac that isn't running answers `409 try_again` ("...so nothing was run")
  with nothing started or billed. A client that needs to run something
  (Push all, a lane's Keep for later) starts it and waits up to 6 minutes for
  `running` first (`waitForStartedMac`); a failed read or a state from before
  that start reads again, and only a failed start ends the wait early; when
  no read answers in all that time, it says the Mac's state couldn't be read,
  not that it is still starting. The
  app's wait for the whole run derives from the same parts
  (`CLOUD_WOKEN_PUSH_WORK_MS`). A `daex ... --machine` call waits the
  same 6 minutes for a Mac to come online (a Linux computer: 60 s), prints its
  progress, and on timeout says DAEX started it and nothing was run there; the
  CLI waits the start request and that wait on top of the command's own budget
  (`machineCallOuterBudgetMs`, from `CLOUD_WAKE_START_MS`). Only a command that does work starts a
  computer, and then its lookups may too (the lane a `chat create` starts in:
  `commandStartsComputer`); a read on one at rest answers that it is asleep,
  and `--no-wake` never starts one. That start sends
  `cause: "machine_call"`, so the power log names the call, not the person's
  Start. In the app, a write a window made (a person's act) or a person's
  message starts it as `user`; a write DAEX or an agent made through the
  app's connection sends `machine_call` too. Every surface that waits for a
  woken computer reads its kind's wait from `wokenMachineConnectWaitMs`
  (the phone: `cloudWakeWait`). A write whose answer was lost before a wake
  keeps that unknown outcome if the reconnect times out; only a wait before
  anything was sent says nothing ran.
- **Not on a Mac.** Resize, disk grow, copy, move, update, backups, public
  ports, signed URLs, auto-sleep settings: `409 mac_unsupported` with the
  sentence in `CLOUD_MAC_UNSUPPORTED_SENTENCES`. Nor the Linux disk measure and
  Clear caches: a Mac's drive has its own care (`cloudMacDriveCare.ts`).
- **Its screen, from outside the VM.** `POST /cloud/instances/:id/mac-view`
  (`viewMac`, `CloudMacViewRequest` / `CloudMacViewLink`) answers NoMac's own
  viewer page for a running Mac, ready to embed (`embed=1`), watch only unless
  `control: true`, and signed for the account (`#visitor=<jwt>`) when
  `NOMAC_EMBED_SECRET` is set, so a copied link opens nothing. It never starts
  a Mac: one that is starting, stopped or not a Mac answers `409
  mac_not_running` / `not_a_mac` with `CLOUD_MAC_VIEW_*_SENTENCE`. It is an
  account call (no pin, no wake): the desktop asks through
  `window.ade.cloud.macView` (main's `cloudMachines.macView`), the web client
  through the `macView` account call (`accountCalls.ts`), the phone through
  `CloudServerClient.macView`. A 404 (an older server) reads as no link, and
  the Mac Desktop pane keeps its own video ([Mac Desktop](../mac-desktop/README.md#the-pane)).
- **Waiting for the drive's last save.** A start NoMac holds because the
  drive still saves (`drive_saving`, `label_busy`) is queued, with the reason
  and NoMac's own bounds in the Mac's `cloud_macs` row (`macWaits.ts`); the
  Mac's state says
  `CLOUD_MAC_DRIVE_SAVING_SENTENCE` ("Finishing saving your Mac's drive...",
  with the minutes left when NoMac gave them) in its `message`. The wait counts
  only for the state it was written in, so it ends when the Mac is ready, stops
  or ends. A row queued by an older Worker has a mark in `mac_start_failed`
  instead, which is read the same way and never written.
- **What each computer used.** `GET /cloud/instances` carries each
  computer's spend this period (`usedMilli` in the server's units, `usedCredits`
  as the reading app shows credits; `cloudMachineOfInstance` keeps both). The
  chat header's cloud menu (`cloudLaneStatus.ts`) lists it under Details as
  "Used this period: ...", and for a Mac whose drive holds more than 10 GB and
  isn't filling, the quiet slow-start hint (`cloudMacDriveSlowWakeHint`) sits
  under the drive line there too.
- **Clients.** With no catalog `mac`, no client shows a Mac. Desktop and web
  word it in `shared/cloudMac.ts`; the phone in `CloudMacWords` and
  `CloudMacPhase` (`CloudPhoneFormat.swift`). Each client hides what the
  instance's `unsupported` lists, and shows the catalog's provider refusal
  (`providers`) before a start. A person picks Linux or Mac for a new lane;
  the saved `cloudDefaultOs` (synced account setting) applies only to a
  person's own picks on desktop and web. Agents, DAEX MCP, automations and
  `daex` without `--os mac` start Linux, and an agent's Mac start needs the
  person's yes or a saved always-allow rule for Macs (below). A kept Mac lane continues on a Mac.
  Settings shows the Mac's stop and drive rules when browsing Mac in
  Available computers. `CloudMacRowNote` explains a specific Mac's state.
- **Known limit.** The phone doesn't read the synced `cloudDefaultOs`: its
  pick starts on Linux each time, until that setting reaches iOS.

## Access

`getCloudProvider` returns DAEX Cloud for a signed-in account (the bearer is the
account token; no client holds a provider key). `/cloud/access` answers
`{ enabled: true }` or, for a blocked account, `{ enabled: false, readOnly:
true, reason }`; read at most every 10 minutes. A dev build reaches a local
server with `ADE_ACCOUNT_DIRECTORY_URL`.

## Surfaces

- **Settings > DAEX Cloud** (`CloudDashboard.tsx`): credits and computers against
  the plan, disk, 80/95% and out-of-credits banners, computers due for deletion,
  every lane (city or list) with What uses the disk / Change size / Grow disk /
  Keep the lane and free its computer / Delete, plans and billing (Stripe portal), sizes,
  invites, sign-ins, whether agents can use DAEX Cloud, Free up space, saved lane work.
  The overview shows credits, computer count and the total allocated to Linux
  disks, including sleeping computers, with the shared limit on Free.
  Available computers lists configurations and prices for the selected family.
  Compare all configurations shows the full rate table. Browsing leaves the
  default alone until Set as default is pressed. What uses the disk shows
  the computer's allocation and size limit separately from the files measured
  at idle. Clearing caches frees space within that allocation. The dashboard
  reads the last disk and "work not on GitHub" reports without waking computers.
- **Web**: the same page; with no computer online it reads `GET /cloud/account`
  and `GET /cloud/instances` with the browser's token
  (`webclient/adapter/cloud.ts`). Billing goes straight to the server.
- **New lane on DAEX Cloud**: a chat launch with a `cloud` target makes one
  computer for one lane, then hands the launch to that computer's brain. See
  [Chat > DAEX Cloud lanes](../chat/README.md#daex-cloud-lanes).
- **The composer**: one DAEX Cloud row in "Run on"; a size button (default
  `cloudDefaultTier`, Small). A size pick there, or in the new lane dialog,
  saves `cloudDefaultTier` (a tier, or the size's own id when it has none; an
  app that doesn't know the word starts Small), as the Linux | Mac pick saves `cloudDefaultOs`.
  A step through the sizes only shows them (`useCloudSizePreview`): "Use …" (or
  Enter on the size) saves the size shown, and "Keep …", Escape, or a press
  outside the popover (Send) goes back to the one before. Settings saves with its own button. A
  Linear batch and a deleted computer's banner keep their own pick. Send turns
  off when the account is out of credits,
  at its computer limit, or the disk is full.
- **A cloud lane's chat, CLI session or shell**: one cloud button in the
  header (`CloudLaneHeaderButton.tsx`) showing asleep/waking/awake, with the
  status menu, Wake, Keep, Change size, Grow disk, Sleep and Delete lane. It is account
  level, so it works from any machine. A CLI or shell header mounts it through
  `SessionCloudLaneButton`, scoped to the Work row's pin so Wake connects the
  session's machine. The phone's chat header and terminal screen show
  `CloudLaneHeaderStateButton.swift` (a glass "Linux - Awake" pill on a wide
  header, the round mark on a narrow one) and its status sheet
  (`CloudLaneStatusSheet.swift`, wording in `CloudLaneStatusModel.swift`,
  shared rows and state cards in `CloudLaneStatusRows.swift`). The sheet and
  the phone's computer page (`CloudMachineFacts.swift`) draw the same Dusk
  machine card as desktop: the hero, an equal dock (Linux: Resize, Grow disk,
  Sleep or Wake; a Mac: View screen, Stop or Start), the meters, the cost
  tiles (Rate now, This run, Credits left), what uses the disk with Clear,
  and the inspector. The views are in `CloudMachineCard.swift`; the numbers,
  words and the one status poll (every 12 s, only while a card is open, the
  app is in front and the computer is on) are in `CloudMachineTelemetry.swift`.
  Clear caches and Free computer run through `CloudComputerActions.swift`
  (one action per computer across both screens). On every client a Linux
  card's hero badge is the classic full-colour Tux (`CloudOsBadge.tsx`,
  `CloudTuxBadge`); below 20 px/pt, as in the header pill, it is the
  one-colour Linux mark. A Mac's View screen
  (`CloudMacScreenSheet.swift`) is watch-only; taking control stays in the
  lane's Tools viewer, which holds the control lease. Grow disk on the phone
  offers whole disk steps up to the size's maximum and runs the server's
  disk-grow save, so running turns continue.
- **CLI**: `daex cloud` (`daex help cloud`), `daex chat create --machine cloud`.
- **Phone**: the `cloud.read` / `cloud.write` sync commands.
- `BringYourOwnCloudCard.tsx` is layout only behind
  `BRING_YOUR_OWN_CLOUD_ENABLED`; nothing uses it.

## DAEX Cloud with no computer of your own

### What a person reads with no computer awake

| What | Server module |
|---|---|
| Saved chats (and their cited proof pictures) | `chats.ts` |
| CLI and shell copies (shells keep 5,000 lines) | `sessionCopies.ts` |
| Git summaries at rest | `gitSummaries.ts` |
| The `@` menu at rest (rows and file names, migration `0071`) | `mentionSnapshots.ts` |
| Lane backups (work missing from the origin) | `laneBackups.ts` |
| Project overview | `projectOverview.ts` |
| Account lane index (mentions only) | `accountLanes/routes.ts` |
| Model favorites | `accountModelFavorites/routes.ts` |
| CTO account copy | `ctoCopy.ts` |
| Automations homed on DAEX Cloud | `automations.ts` |
| Linear and Jira with the account's sign-in | `integrations.ts` |
| Limits, secret names, plan, credits | `limits.ts`, `accountSecrets.ts` |
| Files and history | the lane branch on GitHub or through the account's Artifacts reader |

- Each copy is sealed with the account's key (`seal.ts`); only the account's
  computers write, every read checks the owner.
- A chat is marked for its copy when its first turn starts, so one whose first
  turn still waits on the person has a copy too.
- The computer writes copies before it rests (`cloudRestSave.ts`: idle step,
  `daex cloud prepare-stop`, `daex cloud save-for-rest`), redacted, skipping
  unchanged ones. Provider history in capsules is redacted string by string so
  the provider still resumes (opaque fields such as thinking signatures stay).
  Moves between the person's own computers are not redacted.
- **Proof in a saved chat** (`cloudProofSave.ts`): cited pictures go as WebP
  (<=2,000 px), videos as one still; at most 40 a save. Stored beside the chat
  (`/cloud/chats/:machine/:chat/proof/:artifact`), pictures only, <=3 MB, 60 per
  chat. What the chat posted to a pull request goes too, at most 20 of those 60
  (`publishedArtifactIdsByChat`), after the chat's next saved part. A picture
  quoted from another chat is read from that chat's copy
  (same account and project). Clients show it instead of "asleep" without waking; a video offers
  **Wake to play**.
- **A personal computer helping a Cloud chat** (`helperProofSave.ts`).
  After a turn the helper looks up its recorded remote parent and checks for
  an existing saved copy on the signed-in account. A single read of
  `/cloud/chats/:machine/:chat/proof` lists saved IDs and identifies the
  current copy. The helper fills missing images cited in its answers and owned
  by that chat. It keeps its transcript and videos local. The server checks
  machine registration and rejects a stale upload if the copy changed.
  Project startup and sign-in recheck the current copy for up to 50 recent
  helpers with proof, even if their transcripts have not changed. Migration
  0173 lets new pictures reserve a slot alongside their bytes in one D1
  update. The first reservation counts existing pictures in R2. A failed
  write refunds the same copy by prefix, even if the chat moved.
  While the first Cloud copy is pending, the helper checks again after 15
  seconds and then every 45 seconds for up to 80 minutes after the transcript
  changed. Restarting the helper resumes the remaining window.
  Desktop, web and iPhone read the pictures from the parent without a wake.
- **A helper's proof in a Lead's answer** (`renderer/state/savedChatHelpers.ts`;
  Swift `AccountCloudStore.helperSavedProof`): when the chat's saved copy and its
  own machine have no such proof, the client finds the chat's helpers in the
  account's saved chats by `parentChatId`, at any depth, and asks at most 12 of
  their copies. Account reads only: no computer wakes, and it works for a Lead on
  the person's own computer.
- **Subagents of a saved chat** (`spawnKind: "native_subagent"`, id
  `<chat>:sub:<agent>`): each transcript is a row of its own under its chat, read
  only by the chat's subagent view. Every list, count and restore of chats skips
  it (`isNativeSubagentCopy`; Swift `CloudSavedChatRow.isNativeSubagentCopy`). It
  moves and is deleted with its chat.
- **Settle with no computer** (`POST /cloud/chats/:machine/settle`): a resting
  or deleted computer's saved chats settle or unsettle on the server
  (`cloud_chat_copies.settled_at`, migration `0104`), so desktop, web and the
  phone file them under Settled without dialing or waking anything. The server
  answers the ids it changed; a client files only those. When the computer
  wakes, it applies those settles to its own sessions at boot and sends a local
  settle with its next saved row, so the choice is not lost or overwritten. A
  saved copy older than the settle column is treated as untouched on that first
  boot, so a local choice made before the update is never cleared.
- **Delete, rename, pin and snooze with no computer** (`sessionEdits.ts`,
  `POST /cloud/chats/:machine/edits`; CLI and shell copies settle here too).
  The account keeps what was asked (`cloud_session_edits`, migration `0142`)
  and shows it in every list at once, with no wake. The brain reads its waiting
  edits at boot and at wake, before queued messages and timers, does each to its
  own session (`applySavedChanges` in `cloudChatUploader.ts`) and answers
  `/edits/applied`; an edit made meanwhile stays for the next read. A delete
  there is a normal delete: the chat and its subagents go to that computer's
  Recently deleted for 30 days. A subagent that can be in another project of that
  computer (another repository or lane) keeps a delete of its own, which that project
  does when it next opens (`finishEdit`). One on another cloud computer that is still
  there, or on the person's own machine without the chat, goes on (`subagentsElsewhere`). An undo works until a computer has read the delete (`taken_at`),
  whichever computer it waits for. Until the computer answers, the edit has the last word over the
  rows that computer saves. A computer on a DAEX without `session_edits`
  (`CLOUD_COMPUTER_FEATURES`) never does one, so a delete waiting there ends
  once the chat is used there again. With the computer deleted, the saved copy itself
  is changed, or deleted for good: the client asks first and sends `permanent`,
  and a delete without it gets `409 computer_gone`. `cron.ts` finishes edits
  whose computer is gone for a day. A chat that moves to a new computer takes
  its waiting edits along (`movePendingEditsStatements`), and so does a size change,
  also one that keeps its old computer: there a delete is for both, since the old one has the
  chat on its disk too. An edit that waits there already stays: of each
  value the newer one counts, a title and a Workstream Group apart, and a delete counts
  (`handOverEditsSql`). Each goes over once (`handed_to`), and a new computer that is on is told to
  read them (`tellNewComputerOfEdits`). Fix this server forward
  rather than rolling it back past `0142`: an older one lists the chats that are
  waiting to be deleted again.

### Send to an asleep or deleted computer (the message queue)

1. The client sends `POST /cloud/chats/:machineKey/:chatId/messages` with
   `messageId` = its `clientSendId` (a CLI session id works too; shells take no
   messages).
2. The server runs the wake checks first (a refusal stores nothing), stores the
   sealed message, answers at once, wakes the computer and runs
   `daex cloud messages drain` there. A repeated id changes nothing.
3. The computer claims each message with one conditional update and sends it
   with `clientSendId = messageId`. Each message goes once.

- `settings` (model, preset, effort, fast) picked while resting travel sealed
  with the message and are applied with `updateSession` before the send.
  `settings.controls` carries the agent's controls (access level, approval
  policy, sandbox, interaction mode), so a model or access pick
  never wakes the computer on its own. The client sets
  `controlsRequired` when the picks change the chat's access level
  (`picksChangeAccessLevel`). A model switch alone keeps the level, and so
  does a pick of the same level. Such a message runs only where the controls
  were applied:
  - **Send:** the server refuses with `409 update_needed`, before any wake
    check, when the computer's last boot report lacks `chat_controls`. The
    client then wakes it and sends directly. With no boot report yet, or a
    message held for a move, the drain decides.
  - **Drain:** a computer that reads without `chat_controls` in
    `x-ade-computer-features` (an image rolled back) never lists or claims the
    message. It fails with a sentence.
  - **Computer gone:** a continue launch needs a computer on the new image that
    reported `chat_controls`. It also refuses one while a launch runs (its
    later messages carry no settings). Both answer `409 controls_need_computer`.
  - **Apply:** the computer fails the message when `updateSession` refuses
    the controls (`applyPickedChatSettings`).
  - **Older server:** the answer has no `controlsKept: true`, so the client
    takes the message back (`tookBackForDroppedControls`) and sends directly.
- Before rolling a file-joined Cloud computer back to an older image, finish
  any pending sign-in and verify that `messagesOwed` is absent from
  `$ADE_HOME/cloud/boot-launch.json`. Keep the current image running until
  the queued messages have drained. An older runtime can remove
  `cloud/launch-join-taken.json` once the launch ends, leaving the next
  boot unable to find the owed messages from the journal alone.
- Deploy order: the account server first, then images. An older server or
  image only makes these sends go direct.
- `DELETE` takes a queued message back (409 `message_taken` once claimed). An
  unsent message fails after 24 h.
- Messages with files or thread comments are not queued; the client wakes the
  computer and sends directly.
- **During a move** (`moves.ts`) the server holds the lane's messages
  (`wake.state: "moving"`) and hands them to the new computer at `register`; a
  message the old computer had claimed ends failed ("check the chat"), never
  sent twice. The old computer, marked with `$ADE_HOME/cloud/moving.json`,
  refuses turn starts from other devices with `computer_moving`
  (`REMOTE_TURN_STARTS` in `cloudMoveMark.ts`), and clients then queue. After a
  move, sends to the old address reach the new computer (`moveMessageRouteOf`,
  up to 4 moves deep). A failed or cancelled move gives messages back. The turn
  starts of a scout there are refused the same way (`SCOUT_TURN_STARTS`), its
  asks wait with the files that move, and its texts wait on the relay.
- Clients draw held messages as the person's own bubbles
  (`cloudQueuedMessageEnvelope`, `CloudQueuedMessages.tsx`) until the transcript
  shows the same `clientSendId`; only failures and sign-in waits say so.

### Continue a chat whose computer is gone (fork-continue)

A send to a chat whose computer was deleted starts a server launch with
`continueChat { machineKey, chatId, kind }` on the same lane and branch; the chat
continues in the same row. The host checks the provider route again, and a
subscription needs its [plan switch](#claude-and-chatgpt-subscriptions-on-daex-cloud)
on, even for a saved chat. A continue never picks a saved API key on its own (the Cloud-chat
setting does not apply to a restore or a continue).
Claude, Codex and OpenCode chats restore a native capsule (`forkCapsules.ts`)
when it covers the saved transcript’s newest turn (`capsuleOlderThanTranscript`).
Other chats replay the saved transcript. A Claude Code or Codex CLI requires
a current conversation capsule. A saved terminal screen cannot recover the
conversation. The new computer moves the saved copy to its machine key
(`POST /cloud/chats/:m/:c/move`, `/cloud/sessions/:m/:s/move`). One continue
launch per lane and chat (`cloud_launches_continue`); a second send joins it.
When a live computer already has the lane (a cancelled continue whose computer
the person used), a chat's message goes to that computer instead (`laneTargetOf`
in `chatMessages.ts`), and it restores the chat into the lane before it sends
(`restoreChat` in `cloudChatMessageQueue.ts`). Only a computer that reported
`chat_restore` and has the lane, or whose launch still makes it (the message
waits there until the lane's setup ended); else, and for a CLI, a new computer.
Brain side: [cross-machine session handoff](../sync-and-multi-device/cross-machine-session-handoff.md#continue-on-a-new-daex-cloud-computer).

### A new chat with nothing signed in

A new chat bound for DAEX Cloud takes its free default from the account, never
from a computer (one may not exist yet, and a read never wakes one). The rule
is `cloudChatFreeDefaultModelId` in `apps/desktop/src/shared/freeModels.ts`
(iOS: `workCloudFreeDefaultModelId`).

- **Nothing signed in** means no sign-in that reaches DAEX Cloud (carried, with
  its DAEX Cloud switch on), no saved DAEX Cloud key. One
  rule, `cloudNothingSignedIn` over `CloudSignInFacts` (iOS:
  `workCloudNothingSignedIn` over `WorkCloudSignInFacts`), with one adapter per
  source. The desktop reads the facts from the account read its DAEX Cloud
  sign-in check already makes (`cloudSignInFactsOfAccount`), while the draft
  is bound for DAEX Cloud, on any model, and again on each sign-in change
  event; the answer is dropped when the draft stops being bound there or the
  account changes. DAEX Web reads `GET /cloud/sign-ins` once for each fresh
  DAEX Cloud draft and account (`cloudSignInFactsOfSignIns` in
  `useAdeCloudDraft.ts`), kept for that draft only. The
  phone reads the same route with the model list, again each time the new
  chat screen opens, and takes the answer of its keys screen's read, save or
  removal. That route's `carriedOn` (from the account setting
  `providerLogins.cloud`) says which carried sign-ins reach DAEX Cloud; a
  server without it reads every carried sign-in as on. Not known (a read
  missing or failed, DAEX Cloud sign-ins switched off) keeps today's default.
- **The model** is the first DAEX Free Model DAEX Cloud lists while the account
  state's `freeModels` are available, not locked, not paused, with room left in
  the day (`usage`) and not answered `declined` (a yes, or no answer yet); otherwise OpenCode Zen's free model
  (`zenFreeDefaultModelId`: the manifest's `defaults.free`, else Big Pickle;
  the phone has no manifest list and prefers Big Pickle).
- **Home** (`resolveHomeDefaultModel` in `HomeComposer.tsx`) reads no sign-ins:
  a new project on DAEX Cloud starts on the DAEX Free Model by this rule, then
  the last-used model if DAEX Cloud lists it, then OpenCode Zen's free model.
- **The first message, by where the person is.**
  - *The US outside California, no Global Privacy Control:* nobody is asked.
    The account state already reads `freeModels.consent: granted`
    ([Starting on](#daex-free-models-starting-on)), so the message goes.
  - *California, the UK, Australia, Canada, or a browser with Global Privacy
    Control:* Send opens the consent sheet once (desktop and web:
    `confirmFreeModelSend`, from `confirmCloudFreeModelSend` in
    `useFreeModelsDraft` for a new chat; iPhone:
    `NewChatCloudPick.askFreeModelsIfNeeded`). **Agree** saves the yes, then
    the message goes. **Disable ads** saves the no and sends nothing: the
    draft keeps its message and its model, and `FreeModelsAdsOffCard`
    (iPhone: `WorkFreeModelsAdsOffCard`) shows above the prompt box with **Turn ads on** (the sheet again, then the
    message goes), **Use OpenCode Zen** and the model picker. A later Send
    after a no shows the card, not the sheet. iPhone apps from before this
    say **Not now**, and their no sends the message on Zen.
  - *Anywhere else:* the draft starts on Zen's free model, and nothing is asked.
  - Closing the sheet sends nothing and keeps the composer as it was; a save
    that fails keeps the sheet open with its error. A second press while the
    sheet is open does nothing.
- A model picked by hand, a restored draft, CLI mode, a parallel set and a
  subagent keep their model. The pick is not remembered as a launch default.
- Only the composer does this. A launch from an automation, an outside agent
  or the CLI runs the model it names, and never sees the sheet; neither do a
  queued message or a saved chat that is continued.

### API connections on DAEX Cloud

A draft switched from a personal computer to DAEX Cloud asks for the key
again. To set a default, the person confirms the provider’s billing for
that agent across all Cloud computers. The composer resolves an API
connection default to a specific connection revision and compatible model
before launch. A remembered picker tab alone grants no billing permission.
Only the native Anthropic, OpenAI and Gemini keys have a separate
`useForCloudChats` policy for launches without a chosen route.

- `cloudLaunchConnection` checks the launch and nested controls agree.
  `routes.ts` checks the saved revision, HTTPS endpoint, Cloud scope, agent,
  mode and model against account metadata before allocation and on retry.
  New launches also require the connection to be enabled for that agent on
  Cloud. Localhost and Copilot CLI connections are refused. A retry or a
  sign-in screen cannot replace the selected connection with another.
- A saved direct route travels as `connectionPresetId` on a continuation
  or queued message. The server derives it from the saved chat or CLI
  and rejects a replacement from the sender. The destination
  checks the session before delivery and verifies the exact vault entry.
  A mismatch stops the send. Continuing skips only the new-session switch.
- Configure [account connections](../onboarding-and-settings/README.md#account-api-connections)
  without waking a computer. See [agent routing](../chat/agent-routing.md#api-connections)
  for formats and the limits on native OpenCode selections.

### Claude and ChatGPT subscriptions on DAEX Cloud

A Claude subscription (Claude Code) and a ChatGPT subscription (Codex) run in
Cloud Chat and in the CLI, for a chat, an automation or a Scout. The person
signs in once for every Cloud computer, or on one computer only.

**The switches.** One account server var per provider decides, with no release:
`CLOUD_CLAUDE_SUBSCRIPTION` and `CLOUD_CODEX_SUBSCRIPTION` (`shared/providerPlans.ts`).
Unset is on, once the Cloud image knows the plans (below). `0` is off: see [While a switch is off](#while-a-plan-switch-is-off).
Clients read each switch and what is saved from `GET /cloud/sign-ins` (rows
`claude-setup` and `codex-plan`: `enabled`, `saved`, `needsSignIn`, `accounts`).
A Cloud computer reads the same rows before a start (`providerPlanSwitch.ts`,
kept 30 s; a failed read keeps the last answer). No row, or no answer yet, is off.

**Release order.** A merge puts the account server live at once, while a new
Cloud computer still runs the last release, which refuses these chats. So the
server also waits for the image (`cloud/planSwitch.ts`): `enabled` stays false
until `promote-template.mjs --move` promotes a Cloud image that knows the plans,
writing the floor image name to `provider_plans_ready_stable` or
`provider_plans_ready_beta` in `cloud_settings` (`ON CONFLICT DO NOTHING`), and
compares the channel's live template build against that floor. An account on Beta
counts either one; any other account needs Stable. Rolling a channel back below
that floor with `--move-back` turns the switch off automatically (or set the vars
to `0` to override).

**Signing in.** The launch's sign-in step, a chat's sign-in card, the product
tour, Settings › DAEX Cloud and each provider's DAEX Cloud page
offer the same two ways (`CloudPlanConnection.tsx`, iPhone `CloudSignInSteps.swift`):

- **All Cloud computers.** Claude: a token from `claude setup-token`, pasted once.
  Codex: a code the person types at ChatGPT (OpenAI's device sign-in).
- **Only this computer.** The private terminal (`claude auth login`, or
  `codex login --device-auth`). The login stays on that computer.

A computer's own working login, a picked API key or a custom route comes first.

**More accounts.** Settings adds up to nine more per provider. One id,
`claude-cloud-<8>` or `codex-cloud-<8>`, is the sign-in route, where the server
keeps it, and the account on every Cloud computer. `syncSavedPlans`
(`providerInstanceStore.ts`) adds, renames and removes them there after each read
of the switch. A removed account keeps its folder, and one with a login of its own
stays. A start on an account that isn't there fails. It never uses another one.
The person names a Claude account (a setup token can't say whose it is). A Codex
account shows its ChatGPT email, and the same ChatGPT account is never saved twice.

**Claude: where the token is.** The vault item is
`integration/cloud-claude-setup-v1` (an added account's id follows a dot). The
push relay gives it to Cloud computers only. Status answers say whether it is
saved, never its value. It reaches one Claude process's environment at start
(`CLAUDE_CODE_OAUTH_TOKEN`), in Chat and the CLI (`cloudClaudeSetup.ts`,
`ptyService.ts`). Claude Code shows its theme and login screens on a new computer
even with a token, so `setCloudClaudeFirstRun` marks the first run as done in that
account's `.claude.json`, and takes back only its own mark when the token is gone.
A setup token lasts one year.

**Codex: one renewer.** ChatGPT replaces the refresh token each time it is used,
so two computers that share one sign each other out. Only the account directory
holds and renews it (`src/codexPlan/`, table `codex_plans`, encrypted). A
registered Cloud computer gets the short-lived access token
(`POST /cloud/sign-ins/:id/token`) and never the refresh token.
`cloudCodexPlan.ts` writes it to the account's `CODEX_HOME/auth.json` in the form
Codex has for a host that supplies tokens, marked `daex-cloud-managed`, and
replaces it before it ends. A running Codex reads the file again when ChatGPT
refuses its token. A login made on the computer is never touched, and only a marked
file is ever removed. When ChatGPT ends the sign-in, the row says `needsSignIn`, and
each screen asks the person to connect it again.

**Disconnect** in Settings removes what is saved. Each Cloud computer drops it on
its next read; the next start there asks for a sign-in.

#### While a plan switch is off

That provider works as before the switch existed:

- Its subscription runs on DAEX Cloud only in a **CLI session**, and each computer
  signs in by itself. The host refuses a subscription SDK chat (`can only run in a
  CLI session`, `cloudBootLaunch.ts`), on a new chat, a saved chat, a send, an
  automation or a Scout. A refusal does not switch the chat to an API route.
- The server refuses a new sign-in for all computers. No computer uses a saved
  one, a saved ChatGPT sign-in is not renewed, and added accounts leave each
  computer. Settings still offers **Disconnect**. Turning it on again brings
  back what was saved.
- A chat there shows the recovery strip: Switch to CLI, Use API key, Run locally +
  Cloud, Switch model.

**Routes on DAEX Cloud**

| Route | Runs as | Notes |
|---|---|---|
| Claude or ChatGPT subscription | Chat or CLI (CLI only while its switch is off) | Saved once for every Cloud computer, or signed in on that computer only. The plan's own limits apply. |
| Saved native key (Anthropic, OpenAI, Gemini) | Chat or CLI | Provider bills API use separately. Saving a key never picks it for a launch or a Scout. Pick a key for a specific chat or turn on **Use this key for new Cloud chats** (off by default, per key). |
| Account API connection | Chat or supported CLI | The picker supplies a specific model and key revision. API use is billed by the selected provider. |
| Other model (DAEX Free Model, OpenCode Zen free model, another provider) | Chat | Free models follow the consent rules in [A new chat with nothing signed in](#a-new-chat-with-nothing-signed-in). |
| Run locally + Cloud | Chat stays on the person's computer | Only the work (tools) offloads to a cloud computer. Pick it from the recovery strip. |

[Cloud computer time](#plans-credits-and-sizes) is billed separately from API use.

**Eligibility: manual vs automatic**

- **Manual (the composer, a chat the person is starting or continuing).** A new
  DAEX Cloud chat on a subscription starts at once when it is saved for every
  Cloud computer. Otherwise the launch waits at the sign-in step. Nothing is
  chosen for the person.
- **Automatic free default (the composer only).** A new DAEX Cloud chat with
  nothing signed in (no sign-in that reaches DAEX Cloud, no saved subscription
  and no saved DAEX Cloud key) starts on the DAEX Free Model, as described above. No other automatic
  model choice applies to a new composer chat.
- **Launches that name their model** (an automation, an outside agent, the CLI,
  a queued message, a continued saved chat) run the model they name. The
  automatic free default does not apply to them. A subscription runs them, whoever
  started the work, a Cloud Scout and an automation included (see
  [Models and sign-ins](../automations/guardrails.md#models-and-sign-ins)).
  Nobody is there to sign in for those, so their settings ask the person to
  connect the subscription for every Cloud computer first.
- **The sign-in step's "Start with … instead"** moves a launch to a free model
  only when the person clicks it (`POST /cloud/launches/:id/free-model`).
- **Saved native keys (`useForCloudChats`).** A saved OpenAI, Anthropic or Gemini
  key must include DAEX Cloud in its scope. **Use this key for new Cloud chats** is a separate
  setting per key, off by default, even for a key saved earlier. Its effect is
  limited to a fresh interactive Cloud chat that DAEX starts without a chosen
  route. When enabled, the key takes precedence over a plan sign-in for that
  chat. An agent's chat, a retry, a model switch, a restore, an automation,
  a Scout and a CLI launch never acquire a key from that setting. The personal
  `useWhenSignedOut` setting does not apply on Cloud.
- The launch records the selected key revision. If the key changes during
  setup or before retry, the person must select the route again. A retry must
  never substitute the new contents of the default slot.
- **API key detected** describes the computer's environment. It does not
  verify the key, its account of origin or whether a provider accepted a turn.
  If Settings cannot read the account vault, the key's state is unknown.
  Retry the read before adding or replacing a key.

**Billing and no silent charge**

- Nothing switches to an API key, or to a paid model, without the person's
  choice. A key is used only once it is picked (Use API key) or its Cloud-chat
  setting is on, and a key saved for one Scout or automation is not picked for
  another.
- A free model is used only from the composer's free default or the person's
  click on the sign-in step. Ads consent is asked before a free-model send where
  the rules require it, and a "no" sends nothing.
- A sign-in wait is uncharged for three waits per UTC day on credit computers
  (`signInWait.ts`); after that the step says the computer uses credits while it
  waits.
- A plan sign-in uses the plan's own limits. It is not billed as API use.

**Agent limitations**

- `daex providers status --json` says what a subscription can do on a computer:
  `cloudWorker` is `chat_or_cli`, or `cli_only` while its switch is off, and
  `cloudPlan` lists the accounts saved for every Cloud computer. A Scout is never a
  CLI session, so while a switch is off it needs a key or another model.
- An agent never asks for, reads or pastes a setup token or a ChatGPT code. The
  person signs in on DAEX's own screens.
- The refusal while a switch is off (`ai/apiBilledRoute.ts`) reads the computer's environment and the
  Claude and Codex config and auth. A saved model name alone does not prove an
  API key is in use.
- `invalid_api_key` means the provider refused a saved key. DAEX marks it
  rejected, and it stays unused until the person replaces or tests it. Signing
  in again (OAuth, a ChatGPT or Claude login) is not a retry for that key.
- A CLI on a brand-new cloud lane starts from the app, not from the CLI: the brain
  parks the launch at `awaiting-client`.

**Fork or replay on continue**

- Claude, Codex and OpenCode chats replay the transcript if the capsule is
  missing or stale. Claude Code and Codex CLIs stop instead. The capsule must
  match `cliHistoryRevision` or, for old saves, cover the screen’s last activity.
  For a direct CLI route, its capsule and saved route must agree on the key,
  agent and model before the destination can resume it.
- A CLI for a provider without a capsule (OpenCode, and any other) starts fresh.
  It gets an info line, and the person's message is its first prompt.
- Between computers, a fork moves provider-native data only for providers that
  support it. Droid hand off as a brief, not a fork
  ([cross-machine session handoff](../sync-and-multi-device/cross-machine-session-handoff.md#fork-mode)).

**Existing CLI commands**

- `daex chat create --machine cloud --size medium --provider claude --model <id> --prompt "…"`:
  a chat in a new lane on its own cloud computer.
- `daex new chat --mode cli --lane <lane> --provider claude|codex --model <id>`:
  a tracked CLI session. On a new cloud lane it starts from the app (see above).
- `daex harness routes --provider claude --text`: the routes Claude or Codex can use.
- `daex cloud status --text` and `daex cloud lanes --text`: plan, computers and lanes.
- `daex cloud sign-in <machine>`: signs a cloud computer that shows "signed out"
  back in to DAEX. It refuses one that is not signed out. It is not how a
  subscription is signed in.
- `daex chat launch-status|launch-cancel <id> --machine cloud`: follow or stop a
  cloud launch.

### Refusals and what is not built

Every wake, start, send and create refusal is `{ code, message }` from
`CLOUD_REFUSAL_CODES`. A browser can never read the vault. Not built: web push,
and moving a lane or chat onto DAEX Cloud.

## Plans, credits and sizes

The server's `plans.ts` holds the rules and `GET /cloud/account` sends them in
`catalog` (`cloudCatalogOf` fills gaps from an older server). A credit is a
Medium-hour; the person sees credits.

| Plan | Price | Credits a month | Computers | Extra credits | Outside agents (DAEX MCP) |
|---|---|---|---|---|---|
| Free | $0 | 50 | 2 | none: work stops | no |
| Plus | $5 | 100 | 3 | $0.04 | yes |
| Pro | $20 | 600 | 10 | $0.04 | yes |
| Max | $50 | 2,000 | 20 | $0.04 | yes |

- **Sizes** (`catalog.sizes`, `plans.ts`): Small (2 vCPU / 4 GB, uses no credits, disk <=12
  GB), Medium (4/8, 1x, 20 GB), Large (4/8 full, 2.5x, 48 GB), X-Large (4/16
  full, 4x, 60 GB). Those four rows are frozen: every app in use reads them by
  `tier`. Four more shapes are offered (`offered: true`) beside them: `c-4x16`
  (1.65x, 40 GB), `c-4x32` (2.9x, 60 GB), `vm-2x8` (2x, 40 GB) and `vm-8x32`
  (8x, 80 GB). A request names a size by `shapeId` (the row's `id`), by `type`,
  `cpu` and `memoryGb`, or by tier. `vm-2x4` and `vm-4x32` (`legacy`, `offered: false`) stay only
  for the computers that run at them (their disks grow to 48 and 60 GB):
  nothing new starts at one or resizes into one, but a lane kept without its
  computer may come back at the one it had. A message that restores a kept
  lane without naming a size gets the lane's last one only when it is one of
  the four rows, else Small, as apps in use say. The DAEX Cloud iPhone draws one credit a minute,
  charged by the second (`credits.ts`, `phones.ts`), and so does a simulator build on a build runner before
  the phone (`phoneBuildMeter.ts`); the Mac stays by the whole minute. Pricing v3 changes the shown scale and these
  rates: [the ad price](#the-ad-price-pricing-v3-behind-a-switch).
- **How apps show sizes** (`shared/cloudTiers.ts`): two kinds, **Standard**
  (container, `default`) and **Full** (`vm`: Docker, the Android emulator, a
  Windows VM), each a row of steps from least to most memory
  (`cloudSizeKinds`). Settings > DAEX Cloud shows the kinds as illustrated
  cards, including Mac when offered. Picking a kind shows its sizes together
  with CPU, memory, disk and rate. The default changes only on confirmation.
  The prompt box, new lane and resize dialogs use `CloudSizeStepper.tsx`.
  The left and right arrows preview one size at a time, with the same controls
  on the keyboard. Everything comes from `catalog.sizes`, so a
  size appears when the server lists it and nothing in an app names one. A
  server from before `id` and `offered` lists its four rows, which give the same
  two kinds with two steps each.
  - An app holds a size as one word (`CloudSizeId`): the tier when it has one,
    else the size's own id (`c-4x16`). A request carries both fields the server
    reads (`cloudSizeFields`): `sizeId`, the nearest tier for a server or app
    that knows only tiers, and `shapeId` when the size has no tier.
  - A computer at a size nobody can pick any more (`legacy`, or not listed)
    still shows its real CPU, memory and rate, and is never offered again.
  - A borrowed computer (runner), `@DAEX Cloud` in a message and a device source
    stay on the four tiers.
  - All eight active shapes (`c-2x4`, `c-4x8`, `c-4x16`, `c-4x32`, `vm-2x8`,
    `vm-4x8`, `vm-4x16`, `vm-8x32`) are offered in `plans.ts`; `cloudTiers.test.ts`
    and the website's `pricingView.test.ts` test all eight.
- **Disk is per computer** up to its size's `diskMaxGb` (`disk_limit`,
  `tier_limit`); no extra disk is sold. **On Free**, all of the account's
  Linux computers together hold up to 60 GB, asleep or not (`FREE_PLAN_DISK_GB`): a
  create, a copy or a disk grow past it is refused (`disk_limit`, `plan_disk`),
  inside the same write that takes the disk. A launch's head start (the
  repository's setup disk, a snapshot) shrinks to the room left instead.
  Computers from before the limit, or from a paid plan, stay as they are; a move
  goes, as it replaces its computer's disk, and counts at the larger of its two
  disks until it ends; Macs don't count. Paid and gifted plans, `past_due` included, have no
  such limit. The owner's daily report lists Free accounts over it. A computer whose disk is over its
  size's maximum (from before the maximum came down) keeps it: it can't grow
  further, a copy of it holds the same disk, and it can change to any size of
  its own kind with no less memory, or from `vm-4x32` down to X-Large
  (`keepsItsDisk`).
- **Computer limit** counts every computer, asleep or not; at the limit, 403
  `computer_limit` with `CloudComputerLimitDetail` (least recently used lanes,
  the next plan). The count is inside `reserveComputer`'s conditional insert.
- **Out of credits**: only sizes that use credits are refused (402
  `out_of_hours`) or stopped; Small keeps working. An account refused the free
  plan runs nothing.
- **Outside agents on Free**: a DAEX MCP start answers 403
  `outside_agent_free_plan`.
- **Awake cap** (hidden): about 25 awake computers (`AWAKE_COMPUTER_CAP`); a wake
  waits 12 s for room, then 429 `too_many_awake`.
- **Changing plans**: up applies now; down applies at period end and is never
  refused (over the cheaper plan's computers, the answer carries `cleanup`).
  Both via `POST /cloud/billing/checkout`. Extra credits are one Stripe metered
  price per plan, added when the person first turns them on.
- **DAEX Cloud iPhone** access is behind `CLOUD_PHONE_ACCESS` (`beta`: only added
  testers, including emails that sign up later). Every plan has every ability of it, and only credits bound its use.
- `past_due` follows Free's rules for credits and outside agents but keeps its
  computers and limit.
- A deleted computer leaves the machine list and is signed out of DAEX
  (`forgetMachineStatements`): its revocation is written with
  `reason = 'cloud_deleted'` and `sign_out = 1`, any forget marker goes, and
  the sign-in grants the server keeps for its key are queued for the minute
  cron to end at Clerk. A brain still running on a copy of its drive is told
  `signOut: true` and signs itself out. All of it is skipped while another
  live computer shares the key.
- A live DAEX Cloud computer has no **Remove from account** or **Forget** in
  any machine list (both answer `409 cloud_computer`, "This is a DAEX Cloud
  computer. Delete it to remove it from your account."); **Delete computer**
  is the way off the account. A client never needs Remove after a delete:
  the server already did it.

### A cheaper plan's limits

`planCleanup.ts`. DAEX never removes a computer on its own and there is no grace
period. A downgrade that leaves too many computers opens
`CloudPlanLimitsDialog.tsx`: clean up yourself, or let DAEX free the chosen
computers (with "Save each lane's work first", on by default; checked before
Stripe is asked). Outside DAEX (a portal cancel) nothing is deleted: the account
gets `over_plan_limits` on new computers, one email and a dashboard notice.
Freeing keeps the lane and chats (reason `plan_limit`).

### Idle cleanup

`idleCleanup.ts`, minute cron. Free: warning at 2 days idle, delete at 3. Paid:
warning at 7, delete at 10. A disk bills asleep as awake, so a bigger one goes
sooner, on the shorter of the plan's days and the disk's
(`cloudIdleCleanupDays`): over 20 GB, 4 days (warning at 2; Free keeps its 3);
over 40 GB, 2 days on any plan (warning at 1). A computer that a saved rule or a
waiting chat's event can wake (`cloud_event_wakes`) keeps its plan's days. The
first warning always gives its full lead, so a computer already past a shorter
rule is warned first. A delete waits for the last warning email to have gone
out: one that failed (Resend refused it, Clerk couldn't say the address) is sent
again under the same idempotency key after 5, 10, 20 ... minutes, at most 6
hours (`cloud_idle_email_tries`), and moves the delete back. An account with no
address has the in-app warning only. A resize or a disk grow counts as use.
Never sooner than the stored `idle_deletes_at` plus
the last email's gap; never for an account out of credits, or a computer awake,
moving, updating or with a booked wake (on Free, a watched pull request only). Use, credits back or
**Keep it** (`POST /cloud/instances/:id/keep`, no wake) restart the clock.

**A timer is not use on Free** (`timerIdle.ts`, migration `0156`
`cloud_timer_idle`). A chat's scheduled message, an automation's schedule or a
scout's routine wakes a Free computer as always, but the clock stays where it
was before the first of those wakes, so an hourly schedule can't hold a
computer nobody opens. The warning email says so. A person's use drops the row
and starts the clock over: a start, a command, a sign-in, a message sent there,
Sleep, Stop, a person's resize (never the computer's own), Update or a look at a Mac's screen, or the computer's own
`POST /cloud/instances/:id/use`, which its brain sends at most once an hour
while a paired person works on it (`syncRemoteUse.ts`), and again when the
server couldn't record it (503). Webhook, event, pull
request and shared-lane wakes count as use as before, also of a computer a
timer already has awake. A timer's wake that is refused or given up on leaves
no mark, so the next wake seen is not taken as its own. A computer whose DAEX is too old to send
`/use` (no `person_use` in `ade_features`) gets no row, and one it has isn't read: its timers go on
counting. Paid plans keep no row: timers count, and a wake booked weeks ahead
holds the computer. The notices say "schedules don't count" where the server
sends `timersDontCount` (`idleCleanupEntries`). A warning always gives its full day first, so a
computer that only a schedule kept is never deleted the day this began.

A computer is deleted only while it rests with every lane saved
(the delete gate's `rested_save`, needs `backup_rest_at`); otherwise it is held with a reason
and re-read with a doubling wait. The lane stays (reason `idle_cleanup`) and the
next message makes a new computer. The warning counts ignored files that no
save holds (`cloudIgnoredFiles.ts`; an older computer saves none of them); for a disk over 20 GB it also says why the
computer goes sooner and that nothing outside the lane's folder (Docker volumes,
virtual machines) is saved. A disk grow that shortens the days says so before
it runs and on its chat card (`idleDaysAfterGrowSentence`).

A held computer's notice, lane band, cloud menu, Computer tab and email share
one word builder, `idleHeldWords` (`contract.ts`): what happened, the one
action that ends the hold, and "Why?". The server tags each entry with
`held.kind` (`idleHeldKindOf`, read from the stored reason with the product
name ignored, so a reason stored as "ADE ..." still matches; no column). The
account read sends the reason with each sentence DAEX writes in today's words
(`idleHeldReasonNow`); a lane name, a path or an unknown sentence stays as
stored. **Delete
anyway** (desktop and web, never the email) is one confirm, then
`DELETE /cloud/instances/:id` with `keepLane`: only the computer goes, the lane
and its chats stay, and nothing is checked, saved, pushed or woken. A held
computer with no lane gets a plain delete that keeps its saved chats (the
server refuses `keepLane` there with `no_lane`).

**A borrowed computer** belongs to a lane or, for a session outside a lane,
to a chat. Cleanup notices for a shared runner identify it as shared by a
lane. Chat-owned computers can include a saved chat title in their notice
(`borrowingChatTitle` in `runnerComputers.ts`).
A sleep the server makes leaves no backup report, so
such a computer can be held as never saved: a lane's computer then waits for
its next rest with no email, a borrowed one emails its person once.

**A delete on its way** (`idle_deleting_at`, 20 minutes) stops every other
cleanup of that computer: the idle cleanup, a cheaper plan's pick, the end of an
automation's run and a project's delete (which waits as `pending`). A provider's
404 means deleted already, never "kept": the minute cron closes the row.

### Lane backups at rest

Server `laneBackups.ts`, computer `cloudLaneBackup.ts`. Before every rest, each
lane's work missing from the origin (unpushed commits plus a snapshot of uncommitted work in
a private index) is saved as a `git bundle` (exact restore) and a binary patch
(download). Nothing is pushed. `readGithubBase` asks `git ls-remote --heads origin`
for the current branch tips.

- **What counts as work.** Everything git would show, in `.ade` and `.daex`
  too: only DAEX's live files there (databases, sockets, secrets, chats) are left
  out. An edit to a file the repository tracks in a live folder is saved
  (`readHandoffWorkingTreeSha`).
  DAEX itself never edits a file there that the repository tracks when it opens
  a project (`trackedDataFiles.ts`), so a change there is a person's. The one
  exception is a data folder `.gitignore` whose rules would show the person's
  keys to git: DAEX puts its own in its place. The lean
  main folder is read with its hidden files revealed (`revealLeanPrimaryWork`),
  and a lane whose folder is gone is saved from its branch.
- **A failed call is tried once more after 2 s**, except a refusal: the backup
  list, the look at GitHub, an upload, a prune and the report. A lane that still
  fails keeps the computer, with its reason, and the next rest saves again.
- **A lane whose folder is gone keeps a saved copy that holds uncommitted
  files.** Newer commits on its branch don't replace that copy: the lane is
  refused until the branch is pushed.
- **Archive & Reclaim** removes the folder and sets its uncommitted files aside
  in the repository (`listFreedLaneSaves`). They are the lane's work: the
  backup saves them, and they count as not on GitHub (`readUnsavedWork`,
  `setAside`) until the lane gets them back or the 30 days end.
- **A local branch that no lane names** (made by hand, or kept when its lane was
  deleted) is work too, while it has commits that no branch or pull request on
  GitHub and no lane's own branch holds (`unownedBranches.ts`,
  a fixed number of git calls a round). Files that look the same on GitHub are
  no proof: a commit and its revert give the base's files. The save makes one more entry for it,
  `branch:<hash>`, after the lanes: the time can end during a long list of old
  branches. The work check (`cloudPushWork.ts`) and the
  dashboard name it; a free never pushes it. When GitHub doesn't say which pull
  requests it has, or git can't tell, the branch counts as not saved.
- **A staged version that was edited further** (`git add`, then another edit) is
  in neither the last commit nor the files. It is one more entry,
  `staged:<hash>`: one commit on the lane's last commit, the same one in each
  round (`readStagedVersionCommit`). The lane's own backup does not change, so
  an older DAEX restores it. The lane is saved only when this entry is. It comes
  back with its own lane only, as the branch `<branch>-staged` (`-staged-2` when
  that name is taken), and never moves a branch that exists. Files with a merge
  conflict have no staged version; the others beside them do. When the person
  deletes the lane, its staged copy goes too; a `branch:` copy stays in Settings.
  DAEX never pushes it: the work check names it, and a free puts it on that
  branch before it commits the files. A deleted lane's save keeps it too, and a
  move keeps the old computer.
- **A stash** is one more entry, `branch:stash-<hash>`, and comes back in the list
  of stashes; one the person popped or dropped stays out. One that can never be
  stored (too large, Git LFS, a submodule) is left out with a log line and keeps
  no computer; any other failure counts as not saved. No push carries a stash,
  so `push-work` ends with a save of them (a free deletes the computer next) and
  `work-state` names their number as one line. The free's second look leaves that
  line out only when its id says that this save had the same stashes
  (`SAVED_STASHES_LINE_ID`). A lane kept without a computer tells its next one
  where its work was saved (`CLOUD_KEPT_LANE_MACHINE_KEY_METADATA`), so they come
  back also for a lane with no saved chat. A move does not carry them, so they keep
  the old computer, and the answer says so.
- **A save never lets go of the only copy** of work that a local branch has: a
  commit, or a file with the same content. When an upload would replace it, the
  save first stores it as `branch:kept-<hash>`, which comes back as
  `<branch>-kept` and goes once GitHub or another backup has the work. In a round
  that didn't read or save everything, only backups that pass the same check are
  deleted, so an edit the person undid doesn't come back.
- **A lane whose folder left its branch** is clean only when the branch and the
  folder's commit are both on GitHub.
- **A new file staged past the ignore rules** (`git add -f`) stays staged after a
  restore, so the next save still sees it.

- **Small files git ignores**, such as `.env`, are one more entry a lane,
  `ignored:<hash>` (`cloudIgnoredCopy.ts`): sealed like the rest, put back at
  the same path with the same mode, and never in a commit, a log or an error. Inside
  the seal it names its lane and branch (`ignoredOf`), so a lane with no other
  saved work comes back as itself. Limits:
  2 MB a file, 20 MB a lane (`CLOUD_IGNORED_FILE_MAX_BYTES`,
  `CLOUD_IGNORED_FILES_MAX_BYTES`), inside the lane and account caps. Dependency,
  build and cache folders are left out (`REBUILDABLE`, `cloudIgnoredFiles.ts`). A file outside
  them that doesn't fit fails the save, so the computer stays. No name reaches
  the server: the disk report has counts only, and `copied` is the server's own
  record of the last save (`cloud_computer_saves`). Migration 0163 removes the
  names that older reports left there. A file that can't go back
  (another one is there, or a link on Windows) leaves every copy that has it
  stored, the lane's and the main folder's, and the person is told how many
  (`savedWorkLeftSentence`).
- After each save, `POST /cloud/backups/report` names every lane and those branches; it is
  `current` only when each is clean or saved. A report holds 200 lines: above
  that, saved branches are left out first, then clean lanes. The sleep request names the report,
  then `backup_rest_at` is set; any start clears it.
- **One gate for every delete** (`deleteGate.ts`): `deleteComputer` takes a
  `DeletePass`, and only the gate makes one, for a lane delete, a scout's, an
  archive, the idle cleanup, a plan change, a free, a move and the retry job. It takes
  the delete's claim first, then reads the computer (`getInstance`: only that
  read says "gone", never a 404 of a command) and the reason again. The reasons:
  - the last save holds everything: it is the very report, and the very rest,
    that this delete counts on, and it says `ignored_saved = 1`. A count of
    zero files from an older report proves nothing;
  - a person said to delete it without a copy (`withoutCopy`: "Delete without a
    copy", and "Delete anyway" of older apps). No cleanup has this reason: it keeps the computer
    and says why;
  - another computer took its place, with its files.
- **Moving a lane to this computer.** The app sends `verifiedGit` to
  `POST /cloud/lanes/without-computer/:lane/moved` only after checking the Git
  work arrived or was already there. It names the source machine key and the
  saved fingerprint. Only that retired copy can go, while it still matches
  the lane, repository and branch and has no pending replacement. Other Git
  versions stay. With `keepBackups` or no receipt (older apps), the move still
  finishes and all Git copies stay. Staged versions are handled separately.
  Eligible ignored files go to the 30-day undo when cleanup runs. Shared
  main-folder files stay while a sibling needs them.
- **One gate decides every delete of a computer** (`deleteThroughGate`,
  `cloud/deleteGate.ts`, whose header lists every proof it takes). First the
  claim, then the proof, read by the gate itself, then the delete. A computer
  that anyone used goes only with a complete save made under that claim while
  `prepare-stop --for-delete` froze it (`cloudDeleteFreeze.ts`), with the save it
  went to sleep with and no start since (the provider's own history shows that
  sleep and nothing after it), or with the person's "Delete without a copy" for
  that very computer (`cloud_delete_asks`). One that never joined the account
  goes with that word only: DAEX can't see if it holds work. For one the
  provider says it doesn't have, only the row closes: the provider never gets a
  delete, now or later, so were that answer wrong, the computer is still there. A delete that doesn't happen ends its own
  freeze, never another's. When the provider doesn't answer, the computer may be
  gone: it stays claimed, stopped and free (`owedDeletes.ts`) until the provider
  confirms. `check-repo-invariants.mjs` refuses a delete outside the gate.
- **A person's delete ends without its caller.** Cloudflare ends a request's work 30
  seconds after its caller left, and a save can take minutes. So the claim
  writes down what was asked (`cloud_delete_asks`), and 10 minutes later the
  minute cron takes the claim over and does the same delete through the same
  gate, once, with a new save (`cloud/deleteAsks.ts`). It never uses a "Delete
  without a copy": cut off, that delete ends. A delete that ends with the
  computer still there gives everything back, and the person gets one email that
  the lane was not deleted: its row stays until the mail service took it, five
  tries at most. A server job's or an app's own delete has no row there, nor the
  one that an installed app does for a deleted chat's borrowed computer (it names
  that chat as `who`). While the provider says that the computer is gone, or
  doesn't say, the claim stays, however old: the close finds the row by it. What runs
  after a delete (the undo's copies, the saved chats) is written in the batch that
  closes the row, also when the minute cron finds the computer gone because the
  delete's request died right after the provider did it. The same table and
  tick delete the computer a deleted chat had borrowed, while that chat is still
  deleted; that one is tried again every 15 minutes while it can't be saved.
- **Restore**: a lane launch applies the newest retired backup of its project and branch (`applyHandoffGitBundle`)
  unless the lane has its own diverging work. After that,
  `restoreUnownedBranches` makes the old computer's other branches again from
  its backups of the same project. A branch that exists is never touched, a
  failure never stops the lane, and such a backup goes as a lane's does: marked
  restored, then deleted once the new computer's own copy is stored. A lane
  moved to the person's own computer releases these separate branches by id.
  When something of it isn't back, that move stops before its cleanup, so the
  lane stays on DAEX Cloud with its copies and a new try goes on.
- **Get this lane's work** (`CloudLaneSavedWork.tsx`): download the patch, or on
  desktop open it as a new `ade-saved/...` branch in this computer's own copy of
  the project, whichever copy the tab shows.
- **What people are told**: backups are always on, with no switch. The **Saved
  lane work** card in Settings > DAEX Cloud (desktop and web) always shows,
  with or without saved work, and says what is saved, which ignored files are,
  where it is kept and that DAEX's servers can open it, the caps, how long
  it stays, and to push to GitHub. The words are `CLOUD_BACKUP_ABOUT_SENTENCES`
  (`contract.ts`), which the website's `/security` page also uses; change them
  with the code they describe.
- **A deleted lane's copies stay 30 days** (`deletedLanes.ts`,
  `CLOUD_DELETED_LANE_KEEP_MS`), as a local lane's do, listed in Settings ›
  Deleted & Archived › Recently deleted (`GET /cloud/lanes/deleted`), with the
  files git ignores. So do those of a computer that held no lane, and of a
  deleted Scout's. The server makes the last save itself (the gate above), also
  for an older app. 409 `work_not_saved` or
  `work_changed` deletes nothing; `withoutCopy` ("Delete without a copy") is the
  person's way past it, also for a sleeping lane whose save DAEX can't be sure of. Restore makes it a lane without a computer again, until
  the 30 days end. A removal claims its lane first (`removing_at`), so a restore
  and a cleanup never both win, and a delete cleans up only what it kept itself
  (`deleted_at`): a lane restored while its delete still runs keeps its copies.
  When the account's 1 GB is full, the oldest
  deleted lane goes first. An account delete removes all at once.
- **An archived lane keeps no computer** (`laneArchive.ts`). Every report before a
  rest says whether the lane is archived (`archivedAt`, null when it is in use)
  and which lanes on the computer are in use (`lanesInUse`). A last report with
  `allSaved` says that its chats, histories and ignored files are saved too. The
  minute tick then deletes the computer, only while it still rests from that
  report, no other lane there is in use and no message or timed wake-up waits;
  a report that doesn't say so (an older computer) keeps it. The lane stays,
  archived, with its chats, and its next message after Unarchive makes a new
  computer. A lane whose computer sleeps is archived and unarchived with
  `/cloud/lanes/archived/:lane`, with no wake: its computer asks what changed
  when it next wakes, before any message goes on (`cloudLaneArchiveAsks.ts`). If
  a save fails or doesn't fit, the lane is archived and its computer stays
  asleep with the work: the answer says why (`computerStays`).
- Sealed with the account key (encryption at rest, not end to end). Git LFS and
  submodule changes can't travel (that lane fails its backup and the computer is
  kept). A main folder with no commit yet is read against `FIRST_COMMIT`: with no
  file in it, it holds no work; with files, they are saved. A commit on any other
  local branch keeps the computer (`hasNoCommitYet`). Caps: 50 MB a lane, 1 GB an account.

### Disk grows

A disk only grows (`resize` with `disk`): automatically when near full (`>= 80%`
used or warning/urgent disk pressure in `cloudDiskGrow.ts`), from the Android pane
(a first emulator needs ~7.2 GB; `androidDiskGuard.ts`), by an agent
(`daex cloud resize --free <GB>`, `cloud.grow_disk`, fit by `cloudDiskGrowFit`),
or manually via same-size disk growth (`CloudTierChangeDialog` / `CloudTierChangeCard`
with `initialMode="disk"`, iOS `CloudServerClient.growDisk`). Before triggering a disruptive
restart-grow, `cloudDiskGrow.ts` proactively prunes safe package/build caches
(`.npm/_cacache`, `.cache`, pnpm/bun/yarn/gradle/cargo caches, Docker
build cache; skipped during active setups/installs, 30-minute cooldown) and skips
the restart if headroom returns to normal. A 128 KB emergency reserve file
(`$ADE_HOME/cloud/disk-grow-reserve.bin`) is freed on `ENOSPC` so `writeState()`
never deadlocks on a 100%-full disk. At `exhausted` pressure (`<= 5%` free),
`cloudKeepAwake.ts` grows even while auto-resumable chat turns (`chat`, `agent_cli`,
`in_use`, `chat_messages`) are active-still holding back for un-resumable work
(`terminal`, `setup`, `move`, `copy`, `waitingOnPerson`)-posts the live disk-grow
card (`shared/cloudDiskGrowCard.ts`) into active chats before restarting so people
see the restart is expected and their work/agents are safe, and auto-resumes chats
after the restart (cause `disk_grow`). Inside the size's maximum it needs no card
approval; past it the server refuses (`tier_limit`), as it does past Free's 60 GB
for the whole account (`plan_disk`). Disks grow in 4 GB steps from
a 4 GB start (warm snapshots also step up on launch via `snapshotStartDiskGb` when
`size_bytes` would leave under 2 GB free), so a maximum off that ladder (50 GB, from an
older server) tops out at the last whole step (48): a `--disk` at or under the maximum
stops there and says why, while a `--free` that needs more than it is refused.

A person grows one by hand with **Grow disk**: the chat header's menu, Manage
lane's Computer tab, and the dashboard's lane menu and What uses the disk view.
It opens the size dialog with `initialMode: "disk"` (`CloudTierChangeDialog`): the disk
at the size it has, in the steps `tierChangeDiskChoices` allows, sent as
`changeCloudLaneTier` with the same `sizeId` and `diskGb`. It shows only for a
Linux computer the server lets grow (`disk_grow`; a Mac's drive can't), never
while a change runs or the computer is failed, deleting or out of reach. At the
size's maximum it points to a bigger size instead.

**What the screen says meanwhile.** A disk grow, a size change, a move and an
image update all take their words from `shared/cloudComputerChange.ts`. The chat
finds the change (`useCloudComputerChange`) in its own open grow card, then the
lane's job, then the account's list: `status: "updating"` with no image update is a
restart for a size or disk change (`cloudComputerRestartOf`, `restart` on the lane
computer). While one runs, no surface calls the computer asleep or gives a number of
seconds. Only a disk grow promises "This chat continues by itself", because only its
restart always continues what it stopped. After 10 minutes the strip says it takes
longer than usual and, while the chat has no connection, offers **Connect now**. For a minute after the change, nothing
asks for a message: DAEX on the computer still has to continue the turn.

### Sponsored cards and the Index (Free, behind a switch)

Free is ad-supported through Gravity. The account server decides everything and
holds the partner key (`GRAVITY_API_KEY`): switches `gravity_ads` (`off`,
`testers`, `all`) and `gravity_live`, the plan, the country
(`GRAVITY_COUNTRIES`), the account's consent (`cloud_sponsored_consent`, one per
account) and that the chat runs on the account's own live DAEX Cloud computer.
A chat on the person's own machine gets a reply's card only as a DAEX Free
Models chat or, under Pricing v3, one that holds the account's cloud iPhone;
with ads on and the notice shown, it may also show a routed card for a lane it
made on DAEX Cloud (below), and that card's request, made only once a card
is owed, sends Gravity that chat's last message and reply.

- Formats (`gravity_format`: `below_reply`, `above_prompt`, `inline`, or `split`
  for an A/B test); placements `ade-<surface>-<format>`; at most one card per
  turn. The server claims the request before asking Gravity.
- **Display at Send.** Desktop, web and iPhone ask in parallel with the model
  (`phase: "send"`, `handleAd` in `gravity.ts`). The first message supplies the
  turn ID. A message sent during that turn shares the ID. When the chat is
  visible, the card slot is free and the placement is not inline, the client
  sends `displayNow: true` with `format: "above_prompt"`. The server stores the
  answer in `cloud_sponsored_turns` and atomically claims `shown_by` with
  `markTurnShown` before returning a card to that placement. The client docks it
  above the composer while the turn runs. Other placements cannot show it.
  X dismisses it for that turn. The reply-end request still writes the
  idempotent Pricing v3 proof under the same turn ID, even after dismissal.
  It neither creates a second impression nor brings a dismissed card back.
  Inline placements, occupied slots and older clients can still warm the
  answer at Send without claiming a display.
- **Blocked requests on DAEX Web.** After a sponsored request (or repeated
  non-aborted impression beacons) fails at the network layer,
  `sponsoredAdBlocker.ts` confirms with a fresh reachability probe that the
  browser is online and the account API answers before marking ads blocked.
  Offline use, API outages and normal `no_fill` responses do not trigger it.
  The in-place card asks the person to allow ads for daex.dev. **I turned it
  off — Continue** sends a zero-side-effect `turnId: "probe:adblock"` check to
  `/cloud/sponsored/ad` (plus account refresh / paused-turn recovery) without
  reloading the chat, and shows a hint if still blocked.
- **Prefetch and reply-end.**
  Quiet background pre-fetch (`phase: "prefetch"`, including `turnId: "latest"`
  for unread cloud chats noticed before opening) warms finished or unread cloud
  turns in D1 (and preloads Gravity's renderer on desktop/web) without painting
  anything on screen, writing any ad-price proof, resetting any Free Models
  meter, delivering a notice, or marking `shown_by` - and binds each
  pre-fetched row to the exact targets (`instanceId`, `phoneId`, Free Models
  flag) it was verified against. When the user opens the chat on screen, the
  visible reply-end ask hits the already-warmed D1 card (atomically promoting
  `prefetch:latest` onto the real `turnId`, even over an earlier send's
  `no_fill_send` row), wins the single-surface `markTurnShown` claim, and
  writes the single billing proof - returning in one edge RTT with zero Gravity
  call, caching the confirmed ad locally so re-opens paint at 0 ms, and
  guaranteeing two devices never paint or double-count impressions for the same
  reply. Because Gravity rejects impressions on ads older than one hour, any
  unshown prefetched/saved card (`IS_PREFETCHED_SQL`, `shown_by = ''`) expires
  after 55 minutes (`UNSHOWN_AD_TTL_MS` in `sponsoredTurns.ts`) so a later open
  or warm-up discards it and fetches a fresh ad (and an unshown legacy `send`
  card past 55 minutes suppresses the stale ad without re-asking Gravity or
  losing its send-time target binding / timed-turn record), while already-shown
  cards remain kept for 24 hours (`TURN_TTL_MS`) for reload dedupe and feedback.
  Favicon inlining (`inlineFavicon`) is capped at 400 ms and LRU-cached per
  isolate. At the reply's end the client asks once more under the same id, as
  older apps do, with the turn's text: every rule is checked again, that ask
  counts the ad price proof and delivers the notice, and it reads the kept
  answer. Stopped or failed cloud turns that ran at least 2 minutes (enforced by
  the server's own clock via `ask:<turn>` / `cloud_sponsored_turns.created_at`)
  also receive a reply card (`stopped: true`). Standalone peer-spawned chats
  (`spawn_kind = 'peer'`) and bare DAEX Cloud computers (projectless/personal
  and Scout cloud boxes) are eligible, while subagents reporting to a parent
  stay blocked. Brand-new cloud chats whose copy hasn't uploaded yet fall back
  to recent person-started `cloud_launches` rows (24 h, non-CLI) plus progressive client
  retries (`2 s, 6 s, 12 s`), and chats whose Cloud iPhone ended shortly before
  the reply finished stay eligible for up to 2 hours via `cloud_phone_chats`,
  but only for a turn that began before the phone ended (the turn's `ask:<turn>`
  mark from its send, else the app's `turnStartedAt`): a turn sent after the
  phone was gone has no phone minutes to discount and gets no card.
  An ask with no text is answered no card and is no proof and no notice. When
  the send's request got no card (it had only the message), the reply's end (or
  background turn-end prefetch) asks Gravity once more, for its own placement,
  with the request and the reply, under one claim so several screens make one
  request, and never a third. The reply's end takes that claim itself when it
  lost the first claim to the send's ask, or found a first claim gone stale.
  After the send's answered no card, that second request is no new card event
  (no Free Models meter reset); one that takes over a stale first claim stands
  in for the turn's card request (its one event, a reset in a Free Models chat).
  Neither is a new proof, and both have their own daily count (`ad_retry` 60,
  `fm_ad_retry` 200 in Free Models chats); with that count used up, or Gravity
  down, the send's no card is the turn's. A card once kept is never replaced,
  and shows on the first surface to claim it at Send or reply-end
  (`markTurnShown`, one statement on the row's `shown_by`). A request still out
  when the reply's end asks is waited for, once per ask and from its start:
  every ask is answered within 8 s (the apps wait 10 s), and makes a request of
  its own only with 6.5 s still left. Still out, it answers `unavailable`,
  which the apps ask again on at the next look. A request whose claim was taken
  over (past 15 s) never saves its late answer and returns the turn's. Every
  sponsored card on desktop, web, and iPhone carries a `?` ("Why am I seeing
  this?") button opening a scenario-tailored explanation modal with a direct
  Settings link.
- **Timed and routed cards** (`sponsoredCards.ts`, each behind its own setting:
  `gravity_timed_cards`, `gravity_routed_cards`, `off`/`testers`/`all`, default
  `off`, both held under the deploy switch `GRAVITY_CARDS`, where unset is
  `off`). General timed and routed cards require Pricing v3. DAEX Free
  Models can renew card coverage during a running turn independently of
  Pricing v3 and the general timed rollout.
  - Timed (`phase: "timed"`): while a turn runs, one card docked above the
    prompt box, for that turn only. The ask names the running turn's id, and
    the server takes it only when that turn's own request is on record for
    this account and chat: the ask sent with the turn's message (`phase:
    "send"`, its turn row or its `ask:<turn>` mark), made in the last 12 hours
    (`TIMED_TURN_MS`), with no reply's-end proof of the turn yet, all read in
    the slot's claim itself. Otherwise `no_turn`, which the app asks again a
    minute later, 3 times at most in a turn. So one ask at the send opens its
    turn for timed cards for 12 hours, at most one per spacing; a send ask the
    day's limit refused opens it too. The turn id at the send is the app's
    word. The card backs only the targets that turn's request named (its
    computer, or the cloud iPhone it held), never one the timed ask adds; a
    chat that request named none for gets `not_cloud`, except a DAEX Free
    Models chat on the person's own machine, whose card only starts its meter
    over. Spacing, all by the server's clock and claimed in one statement:
    the owner setting `gravity_timed_minutes` (default 15) since the chat's
    last card request or counted proof (a message sent in the turn starts
    them again; marker rows never do) and since the turn's own `ask:<turn>`
    mark (so the first timed card waits its spacing from the send), at most
    one timed card per computer (or per the account's phone) every
    `gravity_timed_minutes` whatever chat asks, and the account's gap. Then
    the day's timed requests (the owner setting `gravity_card_daily`, default
    60, kind `card_request`); a refusal says when it works again
    (`retryInMs`: the spacing's end, or the next UTC midnight for `limit`,
    which keeps no slot, so the ask at midnight is never refused for it).
    Only a request that goes writes what it buys, each write tried twice: the
    proof for the named targets first, kind `reply`, under the slot's key,
    with the same window and 4-hour backing as a reply's proof, and only then
    a DAEX Free Models chat's meter start over (`fmr:timed:<ms>`, once per
    slot). A proof whose tries left no row gives the slot back, starts no
    meter over and answers `unavailable` with `proved: false`: the app asks
    again in a minute, and the reserved request that never went backs
    nothing. One whose row went in before its tries failed (or can't be read)
    keeps the slot and its request goes, so no proof stands without its
    request; the proof is written once more. The slot's key is the
    request's own, so a try that finds its row finishes the cut try's
    settle in the window that request names (a DAEX Free Models chat's
    own), before any meter start over, and never counts it twice. The
    app waits for its own ask at the turn's send to be answered before its
    first timed ask, and counts the minutes from the turn's own
    start, not from when the window opened. A turn no ask at its send was made for (the window
    hidden then, an older app, an agent's own continuation)
    gets no timed card: an honest limit.
  - Routed (`phase: "routed"`): a chat whose agent started a lane on DAEX Cloud
    shows a card for that lane's computer. The link is the launch the server
    kept (`cloud_launches`, kept 7 days): `madeBy` with `agent: "chat"` naming
    the parent chat (the app's word: the server can't check which chat asked),
    a `session_id` (the lane's own chat, reported by the lane's launch), and a
    copy of that chat saved by the lane's own computer as a person's chat
    (also the app's word: the lane's computer reports it). The
    parent's own computer, a lane whose chat is the parent, and a computer
    holding a copy of the parent are never its lane. A launch an automation or
    DAEX MCP asked for is never a chat's. The lane must be awake, at two
    prices, with no full-price work, its own chat not on a screen (`/seen`),
    and its ad time ended or ending within the gap; the server picks at most
    one, the soonest to end. The app asks first with no text: the server
    answers `none_owed` (with when to ask again), `too_soon` or `limit` when
    the account's gap, the day's routed requests or (live ads only) the day's
    live ceiling would refuse a card now, or else `needs_text` naming the
    lane, and only then does the app send the parent chat's text (never the
    lane's). Then the account's gap (the owner setting
    `gravity_card_gap_minutes`, default 5 minutes after a card, 1
    minute after a request that showed none) and its own day's count (the
    owner setting `gravity_routed_daily`, default 96, kind `routed_request`;
    a `limit` keeps no slot). A request that goes writes the lane's proof
    first, before the partner is asked, tried twice, only while the lane's
    computer is still the account's, not deleted and awake (read in the
    insert), whatever the partner then answers (a card, no card, a failure):
    `proved` says it counted. A proof whose tries left no row, or whose row
    stands, is handled as a timed card's. That proof buys
    one window for that one lane and nothing more: it backs no message, clears
    no opening (`lastCardSql`, `backedSql`, `openingTimesSql` and
    `accountOpeningTimesSql` leave routed rows out, matched case-exact), and
    starts no meter over. It fails closed on where the parent runs: a
    computer the client names must be the account's own, not deleted, and have
    saved the parent's copy; a parent named on no computer must have no copy
    on any. Only the chats in the account read's `routed.parentChats` (those
    that made a lane on a computer the account still has, at most 20) ask,
    only while the window is visible, with ads on and the notice shown. A chat
    on the person's own machine watches only that list, not the account, until
    it is named there: it reads the account once when it mounts before any
    read in the window, and, only while the account names routed cards, once
    as each of its turns ends (at most one such read a minute). A parent on a
    new cloud computer that answers `not_cloud` is asked again each minute
    while its first turn runs and 2 minutes after it. A card owed 5 minutes
    takes the place even from the chat's own card on screen less than 2
    minutes.
  - Both: at most one timed or routed card per account every
    `gravity_card_gap_minutes` (an owner setting, default 5), across chats and
    devices; a person's recent input in the window (`gravity_active_minutes`,
    an owner setting, default 5) gates only the timed and routed asks, never
    the reply's ask, its proof or the ask at the send (the app's word, like
    the card's place on screen). The desktop listens for that input only
    while the account read names a timed or routed rule. Row prefixes are the
    server's: a turn id starting with one it writes (`ref:`, `ask:`, `rel:`,
    `fmr:`, `msg:`, `new:`, `cov:`) in any letter case gets `no_fill` on every
    ask path whatever the settings (before, `ask:...` at a reply's end was
    taken, a defect), and `/sent` stores every message under its own prefix.
    Keys `timed:<ms>` and `routed:<ms>` are refused the same way while either
    switch is on, and the server's queries match them case-exact.
    One card at a time per window: a routed card may take the place of the
    chat's own reply or timed card once that was on screen 2 minutes. Their
    fills and hides count as `card_fill` and `card_hide` in the owner's report,
    never in a reply's columns. A launch made by a chat's agent has no first
    message of a person behind it: it gets no first-message proof, and on Free
    at 0 credits it is refused with a sentence that says so. Desktop, web, and
    iPhone all support timed and routed cards.
  - Sidebar (`phase: "sidebar"`, desktop and web, gated by `gravity_routed_cards`
    and `sponsoredCards.sidebar`): a compact card anchored at the bottom-left
    above the sidebar footer (`SponsoredSidebarCard`), one card per window:
    it yields to a main-pane card, but a new one, owed while the open chat's
    own reply or timed card holds the place, takes it once that card was on
    screen 2 minutes (at once when owed 5 minutes), never from a notice or an
    agent's pick, and gives it back after 2 minutes, so a front cloud chat
    showing ads never lets background work lose its price. While the user is active in the
    window, it covers awake background cloud computers or a live Cloud iPhone
    with expiring ad coverage: it writes 1 non-backing window proof under
    `sidebar:<ms>` (excluded from `NOT_ROUTED`, so it backs no messages and
    clears no openings) that renews that work's ad price. With nothing running
    there is no price to renew and no card; a finished chat's own reply card
    waits in that chat. Both routed and sidebar paths
    refuse with `notice` while the starts-on notice is still due, so the legal
    notice is never stamped without being visibly rendered to the user.
- Gravity's own renderer is used when the client names one (`web1`, `psp1`); DAEX
  keeps placement, hide and link rules.
- **Index pick** (`daex cloud recommend --need "..."`): an agent on a DAEX Cloud
  computer asks for a service; refused for people, DAEX MCP, automations and
  subagents, and while nobody has the computer's chat open.
- Daily limits per account (120 ads, 400 in DAEX Free Models chats, 20
  searches, the second requests' own 60 / 200, timed cards' own
  `gravity_card_daily` (60) and routed cards' own `gravity_routed_daily`
  (96)), and an optional ceiling on live requests a day
  for every account together (`GRAVITY_DAILY_LIMIT`, ads and the Index; unset
  is none; test ads never count against it); all sponsored calls share a rate
  bucket (`sponsored`, 30 a minute per account), which only stops a loop.
  Viewer rows pruned after a day. iOS asks App Tracking Transparency once
  before the first card.
- **Small on Free** (before Pricing v3) needs cards: without a recent US look and a yes, Small costs
  half a credit an hour (`sponsoredSmall.ts`, `SMALL_NO_CARDS_RATE_MILLI`). A
  look is a turn's first ad request in the account's own DAEX Cloud chat
  (`noteCardRequest`, any answer, a no-fill too); an open chat or terminal
  (`/seen`), the US notice and a yes in Settings never count. A tripwire
  alerts the owner when looks come from DAEX Cloud's own network.
- Consent rules by law (`sponsoredConsent.ts`) are written once in
  [account-test-tool.md](account-test-tool.md#where-cards-start-on).

### The ad price (Pricing v3, behind a switch)

`adPrice.ts` (the price), `adProof.ts` (a message's proof), migrations
`0073_ad_price`, `0074_ad_price_outside`, `0075_phone_ad_minutes` and
`0077_first_proof_on_reservation`. Under Pricing v3 every plan can turn ads on, and
a computer or the DAEX Cloud iPhone used with ads costs less. All of it is behind
the setting `pricing_v3` (`off`, `testers`, `all`; held under the deploy var
`PRICING_V3`, unset is a hard off). At `off` no answer and no number changes.
`ad_discount_pct` (default 20) and `ad_window_minutes` (default 60) are owner
settings (`scripts/cloud-owner.mjs set ...`). The shared contract is the
"Pricing v3" section of `contract.ts`.

- **Rates** (`plans.ts`, `pricingV3Rates`): milli-credits stay as stored; the
  catalog adds `creditScale` 10 (one shown credit is 100 milli),
  `sizes[].adMultiplierMilli`, `phone` and `freeSmallMilli` (Free's Small full rate, for the Free plan card on any plan). Each ad rate is the full rate less
  the discount, rounded down to a whole shown credit (`adRateMilli`); shapes
  not in the size list round down too (`v3FullRateMilli`). The iPhone is 500
  milli a minute. Small on Free is 500 milli an hour full and free with ads
  while `gravity_ads` reaches the account; Small on a paid plan is free. At a
  discount of 0 both rates are equal and apps show one price.
- **Where ads are**: on to start in the US outside California; asked first in
  California, Canada, the UK and Australia; nowhere else. No ad before the
  account saw the notice (`notice_seen_at`, sent as `noticeSeen` on
  `PUT /cloud/sponsored/consent`; one answer on every device). On Free a yes
  given before Pricing v3 counts as the notice seen (`adsOnOf`): the account
  read, the price, a message's or a first message's proof and a reply's ad all
  follow it, on every app. `noticeSeen` stays false until the person answers,
  so the apps still show the notice once; a paid plan's yes waits for the
  notice. Where ads start on, ads are on from the first minute, before the
  notice is answered, on every plan (`adsOnHere`): only a no on record (even
  one run out) keeps them off. The account read's `ads.on`, a message's or a
  first message's proof and the price follow it. The first reply's ad request
  delivers the notice: it counts as its proof and gets no ad (`notice`), with
  nothing sent to Gravity and no card request kept, and the server marks the
  notice delivered (`ad_notice_shown_at`, migration `0084_ad_notice_shown`;
  the read's `noticeDue` turns false). From the next reply ads show, as after
  a yes, with no hashed email; the agent Index and `/seen` still wait for a
  real yes. Before the notice is delivered, proofs count for 24 hours from the
  account's first counted one (`ad_first_proof_at`, `UNANSWERED_PROOF_MS`),
  so an app that never asks for an ad can't keep the price with ads; past
  that, `ads.on` is false and the price full until a reply delivers it. A
  reply on the account's cloud computer, or in a chat on the person's own
  computer that holds the cloud iPhone, delivers it (a DAEX Free Models
  chat's ad request does not). "Turn off ads" is the full price at once. Each request is judged where it comes from: from California
  or another ask-first place, or with Global Privacy Control, no proof counts
  without a yes and the notice seen, while a window opened elsewhere runs to
  its end, as for a notice's yes. Only an app that sends `X-ADE-Pricing: 3`
  gets this; an older app keeps `adsOnOf`. The credits emails and a
  launch's stop sentence have no request: "ads on" for them is a yes with the
  notice seen, or a delivered notice with no no since. An `out_of_hours`
  refusal to a header app is worded for its request's place, both ways, and where there are no ads it names only the paid ways (`wayOutHere`).
  Answers have
  their own rate bucket (`sponsored_consent`, 20 an hour per account), since
  each one moves the account's prices.
- **What makes a minute cost the ad price** (`decidePrice`, in this order):
  ads off (and no live DAEX Free Models proof) is full; full-price work is
  full; otherwise a proof inside the window is the ad price, and no proof is
  full (`not_in_use`, or `unverified` after a request that did not count).
- **Proofs** come from an app a person uses, never from the cloud computer: a
  finished reply's ad request (`POST /cloud/sponsored/ad` at the reply's end
  with the turn's text, counted when no ad fills too, once the ask is a card
  request; the ask sent with the message, `phase: "send"`, is never one: it
  leaves a mark, `ask:<turn>`, that backs its computer's messages and moves no
  window, for a brand-new chat no computer saved yet too (the account's own
  computer it names); an ask that reads the turn's kept answer leaves no mark.
  Desktop, web and iPhone send it under the ID the turn ends with, the one
  its first message carries, or for Codex, whose message carries none, the
  one its app server names when it starts the turn, `sentTurn`; every chat
  provider sends it on every turn) and a sent message (`POST /cloud/sponsored/sent`). Each restarts
  that computer's (or iPhone's, through `phoneId`) window. One (account, chat,
  turn or message) counts once on any number of devices (`cloud_ad_proofs`), and
  only for the caller's own computer. A DAEX Free Models chat's ad request
  names its chat's computer and held iPhone like any chat's (desktop and web
  `SponsoredReplySlot`, phone `WorkSponsoredCards`); on the person's own
  computer both are null. Apps send `/sent` only while the account
  state has `pricing`; a caller Pricing v3 does not reach gets a cheap 404.
  A tracked interactive CLI on the Cloud computer uses the same proof window.
  Its compact card floats above the terminal at `ade-<surface>-cli-top`.
  Gravity gets generic workspace context only, with no prompt or terminal text.
  The server counts a person's opening message once under its launch message ID.
  Later turns need a live human submit confirmed by the provider or work indicator.
  While awake the brain reports only IDs on CLI turn edges. The server matches
  a CLI send to the same computer, session and recent confirmed turn in
  `cloud_cli_activity` (migration 0165). Screens still wait for the usual rest save.
  Reconnecting restores the latest state without a new submit. A child lane can
  route a card to its parent CLI or chat, or the sidebar. The ? button explains
  which lane the card supports. A private sign-in terminal never participates.
  A chat holds the iPhone when the brain that drives it names that chat
  (`cloud_phone.getStatus.chatSessionId`: the chat that started it, or the
  chat of its latest call). Desktop and web read that from a phone read alone,
  never from an account read that may predate the phone, and the chat reads
  the phone once at each turn end (only for an account with the phone, also
  on the tab's own machine), so the message sent right after a start names
  it.
  `/sent` has its own rate bucket (`sponsored_sent`, 60 a minute).
- **A person's start is use** (`POST /cloud/sponsored/started`,
  `handleStarted` in `adProof.ts`): an app sends it just before a person's
  own Start, Wake or Try again on one of the account's cloud computers, so
  the computer has the price with ads from its first billed minute, not from
  its first message. Body `{ instanceId, startId }` (a fresh id per press).
  The server decides all of it: the same gate as `/sent` (ads on, a country
  with ads, Global Privacy Control, the account's own cloud networks count
  nothing and are noted), the account's own computer, and a computer that has
  been awake past a short grace answers `awake` (a start of a running computer
  proves nothing). It counts by the message rule above (`countAdProof`, chat
  `start:<instanceId>`, message `start.<startId>`: backed, covered or opening
  a window, the same room and day caps) and opens the full window. A `/sent`
  can never name a `start.` id. Own rate bucket (`sponsored_started`). It
  reads Pricing v3 fresh and answers 404 where Pricing v3 does not reach. The
  owner's day count shows it as `start:<product>`. Only explicit buttons send
  it: desktop and web through a trusted-renderer IPC (`ade.cloud.sponsoredStarted`,
  `noteCloudPersonStart`: the chat's Wake and Try again, the lane header's
  Wake now and Start the Mac, a machine card's or row's Wake and Start, a
  resting lane's Wake to run, a proof's Wake, a tool's Start or Wake, the
  CTO's Wake), the iPhone from the same buttons (`cloudNotePersonStart`).
  Each waits at most 1.5 s for the answer and never blocks or fails the
  start. Never sent: a list or chat open that wakes, a tool that wakes on
  open, Wake and move, the CLI's `daex cloud wake`, an agent, an automation,
  an outside agent, a webhook. It is not a runtime action, so no agent shell
  or MCP client reaches it. An older app sends none, and its start keeps the
  full price until the first message. A Mac queued longer than the window
  starts at the full price until its first message.
- **Bounds on a message's proof** (`adProof.ts`, `adPrice.ts`
  `countAdProof`; a proof is the app's word, since the server never sees a
  cloud chat's messages). `/ad` needs a saved copy on that computer and the
  turn's text; its turn id is the app's word too, but each reply's proof has
  a card request behind it: it is written only once the ask reached Gravity's
  request for its turn, read the kept answer of a request that went, or was
  refused by the account's day of requests (120, 400 in DAEX Free Models
  chats), and such refusals count only a day's requests' worth
  (`DAILY_LIMITED`). An ask that asks nothing (no text, or no time left after
  waiting for another request) proves nothing. A card request for a computer
  (or the account's iPhone) is a reply's proof there or the mark of the ask
  sent with a turn's message there. A message's proof (`/sent`, a message
  that wakes a computer, and a new computer's first message) is judged on each
  computer and iPhone it names, in this order:
  - **backed**: that computer (or the iPhone, all its sessions as one) had a
    card request of its own in the last 4 hours (`CARD_BACKS_MS`). It counts,
    with no room needed, as a saved chat's message (`msg:`, the whole window,
    no cap for a chat no computer saved yet): steering a long turn, a brand-new
    chat's first turn, a person who saw a reply lately.
  - **covered**: a proof that covers (a reply's, or a message's that was
    backed or opened a window) was counted there in the last 15 minutes
    (`MESSAGE_COVER_MS`). A stop and a resend: it counts, its window starts
    again, and it costs nothing. Its own row (`cov:<message>`) never covers a
    later message, so a window runs at most 15 minutes plus the window past
    the last proof that covers. A chat no computer saved yet stays under its
    cap (below) here too.
  - **opening a window**: anything else. It counts only while that computer
    (or the iPhone) has opened fewer than 3 since its own newest card request
    (`OPEN_MESSAGES_AHEAD`) and the account fewer than 6 across every target
    (`OPEN_MESSAGES_A_DAY`: computers, deleted ones, iPhone sessions, and
    creates whose first message isn't counted yet), looking back a day
    (`OPEN_MESSAGES_MS`). The 6 are a fixed number: more computers bring no
    more. A card request clears only its own target's openings, never
    another's, and nothing holds past a day. A message row opened a window
    exactly when it was written more than 4 hours after its target's newest
    card request, so no column says so. A create checks the account's day of
    proof rows and its room in its reservation's own write
    (`firstMessageRoom`) and otherwise starts at the full price.
  One statement decides every target's rule and writes the message's rows
  (one row when its targets agree), so a message counts once and moves the
  owner's day count once. A message refused only for want of room is kept a
  short while (`ref:`, no proof), in one statement that reads the same rules:
  the app sends the turn's card ask with it, and when that ask's mark lands a
  moment later the message counts after all (`noteSendCardRequest`, only on
  the computer or iPhone the mark names). A mark that lands between the
  message's refusal and its keep finds nothing to repair, so the message is
  tried once more after the keep: in either order the message counts.
  A `/sent` for a chat with no saved copy on that computer (a first message,
  or a chat the server has never seen), covered or opening a window, holds
  the price with ads for 10 minutes, not the window, and counts at most 6
  times a UTC day per computer (12 per iPhone session); a saved chat, or any
  backed message, gets the whole window. A
  DAEX Free Models chat's message counts only for the computer that saved it
  (or the iPhone it holds), by the same rule. Every proof row, of every kind
  (a DAEX Free Models proof on the person's own machine too), counts at most
  2,500 times a UTC day per account (`PROOFS_A_DAY`), a loop stop far past a
  busy day. Every bound is read in the proof's insert itself, so two requests
  at once never both pass the last room, and a message counts once under any
  chat and any of its turn ids. Past a bound the answer is
  `{counted: false, reason: "not_cloud"}` (the contract has no other word),
  and the price is synced first, so the price shown is the one charged: apps
  send `/sent` and ignore the answer, and a surface that ever shows a reason
  must not read `not_cloud` as "this chat doesn't use DAEX Cloud". The day
  starts over at 00:00 UTC.
- **A message that wakes a computer at 0 credits**: the computer wakes at the
  price it has now (`wakeRateMilli`): a paid plan's Small at 0, a Small on Free
  with a live proof at 0. A person's message that wakes it is that message's
  proof first, so a Small on Free with ads on (country with ads, and the notice
  seen, a yes from before Pricing v3, or no answer yet where ads start on)
  wakes at 0 credits at the price with ads, while it counts by the rule above
  (backed by a card request on that computer in the last 4 hours, covered, or
  opening a window while there is room): through the chat queue
  (`POST /cloud/chats/.../messages`, a person's send), or
  `POST /cloud/instances/:id/start` with `adProof: { chatId, messageId }`. A
  new lane's first message is its new computer's proof the same way, counted
  at the create, before its hours check and for the price from the first
  minute, with the whole window: a person's server launch (its first message,
  under the launch id), a person's message to a resting chat whose computer is
  gone (the queue's launch, under the saved chat or tracked CLI id), or the app's `POST /cloud/instances` with `adProof`.
  One message id counts once on any chat id, so the app's later `/sent` of it
  is a repeat, and of two creates naming one message only one gets the ad
  price (its reservation's write decides; the other is checked and made at
  the full price). The create's reservation already holds the ad rates and the
  message (`cloud_computers.ad_first_proof`), so a create that died after the
  provider made the computer (a request cut off at the app's timeout) keeps
  that price: the message counts once, at the create, at a replay of it (with
  its other last steps: a block, an outside agent's work), or in the next
  minute tick, whichever comes first, and only ever the message the create
  checked. A proof's row goes in first, alone, and only the request that wrote
  it moves the windows and the owner's day count after it, so two identical
  requests in one millisecond count once; each row keeps its own window start
  (`cloud_ad_proofs.target_at`), and a repeat (a replay, the tick, or the
  app's retry of a cut `/sent`) sets a window a request cut between the two
  (or a row from an older Worker) never wrote back to that start, never
  later. Such a cut loses the owner's day count of that one proof. Until the message counts, the price
  sync holds it as the read does. A Retry of a failed launch deletes its computer, and with it that
  message's proof row and its day count (`releaseFirstProof`; a computer kept
  for its use falls back to its other rows, each at its own window start, so a
  chat no computer saved keeps its 10 minutes), so the Retry's
  new computer gets the price with ads from its first minute (a Free Small at
  0 credits starts), the message still counts once, and one live computer
  holds it at a time. A computer that ran at the price with ads keeps the
  window its first message opened in the account's count: its row becomes a
  released one (`rel:<computer>:<message>`, no window), so that Retry or
  cancel uses one more of the account's 6; only a computer that never ran at
  that price gives the room back. On desktop, a wake for a message sent from the app's own window
  (a send, or a new chat's first message) carries that message as its proof
  (`personMessageOf`, `remoteConnectionService.ts`), and the app's early
  refusal (`cloudLaneStartBlock`) lets a person's chat or interactive CLI launch on a size free
  with ads through at 0 credits. The phone's early refusal
  (`cloudOutOfCreditsRefusal`, `CloudAdPrice.swift`) does the same for a new
  chat, a wake by a message, the queue's new computer and the Hub composer:
  at 0 credits it lets a Small (or a size the server picks) through on a paid
  plan, and on Free with ads on, and refuses a Mac or a bigger size it knows;
  its composer shows the desktop's sentence. Its Wake button carries a
  person's start (`/started`), so at 0 credits it wakes a paid plan's Small
  and, on Free with ads on, a Small at the price with ads; the server
  refuses with its own sentence when the press doesn't count. On desktop and
  web the Wake and Start buttons have no credit check of their own (the
  server answers), and a tool pane's gate offers its Wake at 0 credits for a
  size free with ads (`freeWithAdsNow`), while its wake on opening the tool
  stays blocked.
  An automation's or agent's launch has no such proof. Known
  limit: a new lane in a DAEX Free Models chat with ads off gets none (its
  proof is the first reply's ad request), so at 0 credits such a new lane is
  refused. A
  wake for an outside agent stays refused at 0 credits. An untracked shell agent or an
  automation started later puts it at the full price, and the zero stop
  stops it. The credits emails (`hoursWarnings.ts`) say so on Free with ads
  on: "Small computers keep working in chats with ads: send a message to
  start one." (`freeSmallWayOut`); a paid plan's read that Small doesn't use
  credits. The `out_of_hours` refusal on Free adds the same sentence with ads
  on, and "With ads on, Small computers keep working." where ads are offered
  but off (the country of the account's ads answer); nothing where there are
  no ads. A Small's wake or create whose message was refused only for want of
  room says that instead (open one of its chats and look at the newest reply,
  then send again, or try later) and carries `adProof: "no_room"`
  (`CloudOutOfHoursDetail`); the apps show the server's sentence. The ask
  sent with that message can't back the wake: the apps send it once the
  computer has the turn, after the wake.
- **Requests that do not count**: a proof from the network of one of the
  account's own cloud computers (its `net_asn`, or one it joined from in the
  last 30 days) is not counted, Gravity is not asked, the owner gets an alert
  and the price reads `unverified`. A proof from DAEX Cloud's network that is
  none of the account's computers (a VPN or an office proxy there) counts; the
  owner gets an alert (`ad_cloud_network`). No ban.
- **Full-price work** (`fullPriceWork` on the brain's activity report, sent on
  change with no new poll; `noteActivityReport`; only the newest report by
  `reportedAt` counts, and work is kept only while Pricing v3 reaches the
  account; a report naming work goes again every 10 minutes with nothing
  changed, so work already running when Pricing v3 turns on is priced within
  that time):
  - `cli_session` applies to an agent started by hand in a plain shell and
    identified by foreground process name (`AGENT_CLI_PROCESS_NAMES`).
    Tracked DAEX CLIs, idle or active, do not set this flag.
  - `automation`: an automation's chat has work in hand.
  - `outside_agent`: an outside agent (DAEX MCP) sent a message through the
    account queue, or made the computer (a create or copy with outside-agent
    metadata). It holds until the brain's first report with no agent running
    and no full-price work after the first report with an agent running that
    follows the message (the turn it began), whatever the order of other
    reports; a report written before the message (its `reportedAt`, arriving
    late) neither begins nor ends that turn. With no turn seen at all, 30
    minutes. The brain's busy flag
    doesn't decide it: a waiting provider sign-in or a lane launch keeps the
    computer awake but doesn't hold the full price. The computer's sleep
    clears it.
  - Not detected (a decision: that process list also decides what keeps a
    computer awake): Pi, Qwen, Kimi, Grok Build, Copilot, Devin and Antigravity
    started by hand in a plain shell, and a hand-started CLI that runs under
    Node (its foreground process reads `node`, not its name). They send no
    proof, so the computer goes to the full price when its window ends, unless
    a chat's proofs keep it open.
  - Not detected: an outside agent on a live link straight to the brain. It
    sends no proof, so the computer goes to the full price when its window
    ends.
  - **Not full-price work (the rule):** a normal chat's scheduled wake-up
    (`schedule_wakeup`, `cron` on a work chat). With no app open it sends no
    proof and falls to the full price when the window ends; with an app open a
    person can see the ad. "Scheduled run" in the plan means an automation's
    schedule, which is `automation`.
- **Billing**: the price lives on `cloud_computers.multiplier_milli`; a change
  ends the stretch at its edge and starts a new one (`rateMoveStatements`).
  A move off the ad price goes back to the end of the window when the window
  ended (no use, ads off after a free-model chat's window, the switch turned
  off, a tick missed); work and ads turned off move at once. A tick's move is
  void when a newer proof landed since it read (`rateMoveStatements`). The minute tick
  (`syncAdPricesInTick`) and every write that can move a price (consent, a
  proof, a report) run the same decision. `ad_full_milli` holds the full rate
  while a computer is at the ad price, so the settle records the discount
  (`cloud_computer_days.ad_discount_milli`, `ad_ms`). The iPhone keeps its rate
  per row (`cloud_phones.rate_milli`; one started before Pricing v3 keeps 1,000
  a minute with no ad price until it ends, and its stop time follows its own
  rate) and subtracts `ad_saved_milli`: every minute begun at the ad price,
  settled before the phone's final charge, stopped at `off`. A minute is
  taken off once however often the price moves inside it (`ad_paid_until`,
  which only grows), and a phone's charge is never below its minutes at the
  lowest ad rate any was taken off at (`ad_rate_milli`). Under
  Pricing v3 this replaces the 7-day Small rule.
- **What apps read**: `CloudAccountState.pricing` (only with the request header
  `X-ADE-Pricing: 3`): the ads state for this request's country, and each
  computer's and the iPhone's price now, with the reason and `adUntil`. A
  request without the header is an older build: on Free it keeps today's
  `sponsored` answer and 7-day look, on a paid plan it gets neither. That path
  goes away once the client minimum passes the first build that sends the
  header. Every client builds it in one place (`shared/cloudClientHeaders.ts`):
  `cloudApiClient`, the desktop's server provider, the web client's account
  and billing calls, a brain's timed wake and the DAEX Free Models relay. The
  web shows `sponsored` and `pricing` from its own account read, never a
  connected computer's (that computer's country).
- **The iPhone app** (`apps/ios/ADE/Views/Cloud/CloudAdPrice.swift`): reads
  `pricing` only from its own account read (a machine's copy of the account
  was read from that machine's country). It sends `/sent` for human chat sends
  (a chat's composer or a new chat's opening message) and confirmed interactive
  CLI prompts (`cli: Bool`), for that session's own computer, and names the
  cloud iPhone a chat holds as `phoneId` on `/sent` and `/ad`. Tracked
  interactive CLI sessions qualify for ad pricing on iOS too. The Ads switch and
  the ads notice send `noticeSeen` with the answer. It shows no extra-credits
  price (App Store rules).
- **Owner**: `scripts/cloud-owner.mjs ad-price [--days N]` (ad income against
  the discount, by product), also in the daily sponsored report.
- **Website**: `GET /public/pricing` (no auth, CORS `*`, no-store) says whether
  Pricing v3 is on, the visitor's ad terms, and what a Small costs on Free for
  that visitor (`freeSmallMilli`, by the bill's own rule: 0 while the ad switch
  doesn't reach everyone). The site reads it once per page load and shows
  today's prices when it fails (`apps/web/README.md`, "Cloud prices").

### DAEX Free Models (any plan, behind a switch)

Sponsored cards fund these models on the person's own computer, other
machines and DAEX Cloud. They run only in chats through OpenCode's `ade-free`
provider (`opencode/ade-free/<alias>`). The account server
(`apps/account-directory/src/cloud/freeModels.ts`, migration `0071`) keeps
the inference keys and handles consent and country checks
(`freeModelsConsent.ts`).

- **Catalog and plans.** The shared `ADE_FREE_MODELS` table in
  `apps/desktop/src/shared/adeFreeModels.ts` has ten entries. All plans include
  the first seven. Plus, Pro and Max include all ten.

  | Plans | Models | Route |
  | --- | --- | --- |
  | Free, Plus, Pro, Max | GLM 5.3 Flash, DeepSeek V4.1 Flash 1214, DeepSeek V4.1 Flash 1017 | Gravity Inference with eligible fallback |
  | Free, Plus, Pro, Max | Muse Ember 1.1, MiniMax M3.1 Flash, GPT-6 Luna, Claude Haiku 5.5 | DAEX's own key |
  | Plus, Pro, Max | Particle-1, GPT-6.1 Terra, GPT-6.2 Sol | DAEX's own key |

  Both DeepSeek releases remain selectable. The original alias
  `deepseek-v4.1-flash` still means 1017. The account's `modelIds` contains
  eligible models. A Free account receives the listed `paidOnly` IDs separately
  in `upgradeModelIds`, so newer pickers can show Plus benefits and older
  clients never offer an unusable model. The server refuses a Free account's
  direct call to a paid-only model with 403 `free_models_plan_required`.
  The `free_models_own_key` setting controls availability of the models that
  require DAEX's key.
- **Context and pricing.** Claude Haiku 5.5 has an 80K context window and
  16K maximum output. The server returns `context_length_exceeded` above
  80,000 estimated input tokens (20K headroom below the 100K 5× pricing tier),
  before reserving funds or contacting the provider, while keeping the
  worst-case fleet hold reservation unclipped against the conservative byte
  upper bound. The other nine advertise 128K context and 32K output.
  MiniMax M3.1 Flash has a price ceiling of $0.16 per million input tokens
  and $0.65 per million output tokens. It covers peak hours (01:00–15:00 UTC).
  OpenRouter's `:floor` routing can take cheaper off-peak rates.
- **Switch:** the instant `gravity_inference` setting (`off` | `testers` |
  `all`, starts `off`), held under the deploy variable `GRAVITY_INFERENCE`
  (unset or `off`: a hard off), and off without both `GRAVITY_INFERENCE_KEY`
  and `GRAVITY_API_KEY`. `all` reaches non-testers only while real ads are on
  (`gravity_live` under `GRAVITY_LIVE=1`): no free inference behind test ads.
  Off, the account state leaves `freeModels` out and every route answers
  `free_models_off`.
- **Routes** (`CLOUD_PATHS.freeModels*`, the account's own sign-in):
  `PUT /cloud/free-models/consent` (`granted` | `declined`, per account, with
  the hashed email and the terms version the app's sheet showed, sent as
  `termsVersion`: `CLOUD_FREE_MODELS_TERMS_VERSION` is 3. Version 2
  says other model providers, reached through OpenRouter, get what these
  chats send the model too (never the IP address or the email hash);
  version 3 is a shorter sheet that leaves those providers and the full list
  of what is sent to the Privacy page, and asks nobody who already said yes
  again. A yes
  is stored with the stated version, held to the newest (an app may show
  newer terms than the server knows); none (an app released before
  version 2, which showed version 1: `LEGACY_SHEET_TERMS_VERSION`), zero,
  a negative or not a whole number is 1. A newer yes
  replaces an older one, and an older one never lowers a newer one. A yes to
  version 1 (`FREE_MODELS_OLDEST_ANSWER_VERSION`) still runs these models on
  Gravity and reads as `granted`; an older version reads as no answer. Only a
  yes at or above `FREE_MODELS_OTHER_PROVIDERS_VERSION` (2) lets a call go
  to the paid fallback; a no clears the viewer rows; Global Privacy Control
  from the US turns a yes not given from such a browser into a no);
  `POST /cloud/free-models/seen` (`chatId`, `device`: someone has that chat
  open, kept with Cloudflare's `cf-connecting-ip`, user agent, device and
  country, only while the yes holds). A yes (403 `free_models_consent`) and an
  open chat (`ok: false`) are not taken from the network of the account's own
  cloud computers (`cloudNetworkOf`), which would make every computer a viewer
  in the US; a no is, a browser's Global Privacy Control too, and the server's
  own `launch:` record is not a request.
  OpenAI-compatible
  `GET /cloud/free-models/v1/models` and `POST /cloud/free-models/v1/chat/completions`
  with the chat in `X-ADE-Chat-Id`.
- <a id="daex-free-models-starting-on"></a>**Starting on, with nobody asked.**
  Where `startsOnFor` (`sponsoredConsent.ts`) holds, the US outside
  California with no Global Privacy Control, an account that never answered
  reads `consent: granted`, so no app, older ones included, asks at Send. A
  read saves nothing. The person's first use (`/seen`, or a launch they sent)
  saves the yes with the hashed email Gravity needs (`startFreeModels`), with
  `terms_version` 0 (`FREE_MODELS_UNASKED_VERSION`, no terms were shown) in
  `cloud_free_model_consent`; an email that can't be read saves nothing, and
  the next use tries again. A server from before this reads such a row as no
  answer and asks, so a rollback is safe. That yes holds only where the
  models start on: in California or the UK the same person is asked, and their
  first look from there drops the viewer rows, so a running chat stops: an app
  sends one look for an open chat even while `consent` is null. A no is
  never overridden. An unknown state or country is asked. Global Privacy
  Control over no answer, or over an unasked yes, saves an unasked no: no device
  starts them on after it, and the person is asked (`consent: null`).
- **A no while a request is out** stops what would follow it: the answer is read
  again right before each call to Gravity, a card request or the fallback. A
  card request that says `freeModels: true`, and a thumbs up on a card asked
  for such a chat, follow this answer even where no record of the chat is left.
- **Sending and recovery.** Before a Free Model send,
  the composer checks the account and asks for consent if needed. Closing
  the sheet cancels the send. If the server still returns
  `free_models_consent`, the turn shows `FreeModelFailureRecovery` with
  **Turn ads on** (the sheet, then that message again), **Use OpenCode Zen**
  and the model picker.
  The iPhone's failure card (`WorkTurnErrorBlockView`) does the same.
  A tracking refusal on the watching iPhone has its own instructions. The app
  asks Apple's tracking question itself before such a send
  ([iOS companion](../sync-and-multi-device/ios-companion.md)).
  Only a viewer report that returns `ok: true` counts as a recent look.
  A rejected report makes the next send refresh the account.
- **Cards in the composer.** A visible desktop or web pane can claim a
  card above the prompt while the turn runs. If the pane reopens while
  the request is pending, it picks up the claimed card when the placement
  is available. A dismissal still applies when the reply ends.
- **Viewer and background slowdown.** Each call requires the switch, an
  unlocked account, consent, a chat ID and a viewer with an IP address. A
  viewer report is fresh for 15 minutes. From then through three hours
  after the last report, a running turn whose last call was within ten
  minutes continues at two calls per minute. Excess calls receive 429
  `free_models_not_watched` with `Retry-After` until the next minute.
  The account reports `throttle: "slowed"` and `throttleReason: "background"`.
  Opening the chat refreshes the viewer. An unwatched chat, a gap over ten
  minutes during that grace period or a viewer older than three hours gets
  a hard 403 `free_models_not_watched`. A person's DAEX Cloud launch leaves
  a stand-in viewer (`launch:<launchId>`) that a new chat can claim once
  within 30 minutes. Automated and agent launches leave none.
- **Countries and call limits.** As of 2026-12-27 the default
  `GRAVITY_INFERENCE_COUNTRIES` is `US,CA,GB,AU`. Gravity directly hosts
  GLM and both DeepSeek releases in the US, Canada, the UK and Australia.
  A deployment that narrows this list can serve other `GRAVITY_COUNTRIES`
  ad countries on DAEX's key alone with fallback enabled and consent v2+.
  The server checks the viewer's country, the hashed email
  (an iPhone viewer without tracking allowed has none), the no-cards meter
  (below), 100 calls a minute per account (429 `free_models_limit` with
  `retry-after`, the seconds to the next minute, which OpenCode waits out; the
  desktop's retry row shows the server's sentence and the wait), the size and
  the model; for a call only DAEX's own key can take, the account's run of
  turns with no ad (`noAdsHere`, a 403); for any Free Model, its network's
  limit without GitHub (`unverifiedLimit`, a 403 `free_models_connect_github`),
  and under sustained zero-fill (`no_fill_streak >= 25`) a 200-call daily cap
  on Gravity-hosted models (`free_models_no_ads`);
  the account's daily bar (below, a 403); then the limits of the upstream that
  takes it: at Gravity 550 a minute for every account together (a 429 as
  above), on DAEX's key the two limits on DAEX's money (below). Empty or
  missing `messages` return 400 locally; `gravityBody` forwards an explicit
  OpenAI-compatible allowlist (dropping unknown fields, empty or non-function
  `tools`, orphaned `tool_choice` and `parallel_tool_calls`, and deduplicating
  `max_tokens` vs `max_completion_tokens`), holds the output limit to 1-65,536,
  replaces the alias with Gravity's model id, adds `session_id` (the chat's ad
  session, the same hash the ads send), `email_hash`, `user_ip` (the viewer's
  address, never the chat machine's) and `stream_options.include_usage`, and
  returns `context_length_exceeded` locally when estimated text input exceeds
  twice the model's context window. Upstream 400/422 responses emit a
  privacy-safe `cloud.free_models.upstream_invalid_request` structured log
  (bucketed size/tokens, counts, model alias, closed reason class; never prompt
  text). The stream passes through;
  its usage chunk is added to `cloud_free_model_chats`.
- **Verification holds**. See [Free access without GitHub](#free-access-without-github)
  and `freeModelsHoldOf` in `freePlanGithub.ts`. While `free_github_gate` is
  `open`, Free accounts with no GitHub or a GitHub account younger than 30 days
  are admitted with no hold (Free Models run with the unverified limits below).
  A Free account (a `past_due` paid one too) with no card on file
  (`free_card_unlocked_at`, or a subscription before) is locked only while a
  real `free_github_hold` is set: `used` (the GitHub account gave its free plan
  to another DAEX account or is blocked), `checking` (GitHub's age read pending;
  clears on its own with the settle's backoff), or `no_github` / `too_new` for
  an unadmitted account when `free_github_gate` is closed (`on`). A paid plan is
  never locked. `POST /cloud/billing/free-unlock` saves a card with no charge
  for any unverified Free account (`canUnlockFreeWithCard`), whether held or
  already admitted with no hold (never for `checking` or blocked accounts): it
  lifts the smaller limits (raising DAEX's own-key allowance to the full daily
  bar) and unlocks held Free Models; when `free_github_gate` is closed, a card
  leaves `no_github` and `used` free credits held (unlocking held credits only
  for `too_new`), and the card's fingerprint still unlocks one account. The
  proxy reads the stored hold (no GitHub call per model call) and refuses
  `free_models_locked` (403); the hold is settled at the account read, at each
  `/cloud/free-models/seen` and at the consent, so an account that never reads
  its state is settled before its first call (including releasing an older
  `no_github` or `github_too_new` hold once the gate is open). The account
  state's `freeModels.locked` (`CloudFreeModelsLock`: `reason`, `oldEnoughAt`,
  `githubLogin`, `canUnlockWithCard`, `sentence`) says so; `modelIds` stay
  listed and clients show them locked. The yes can be given while locked: the
  order is the client's (card first, then the sheet).
- **No ads, no free tokens** (`freeModelsMeter.ts`, migration `0072`
  `cloud_free_model_meters`, one row per account, never per chat): model
  calls and uncached input tokens since the account's last card request in a chat
  these models served, with the turn's text, really made for the person: it
  went to Gravity (whatever Gravity answers, or if Gravity fails: the
  partner's failure is never the person's), or the day's limit alone refused
  it. Once per turn: the turn's first request, or one that took over a first
  claim that died; never a second request after an answered no card, an ask
  the rules refuse (the yes, the switch, a chat these models didn't serve),
  or an ask with no text. A turn the day's limit refused keeps that answer, so
  its repeats start nothing again, and only a day's requests' worth of such
  refusals start it over (`fm_ad_limited`); past that a refused ask starts
  nothing and keeps no turn. A turn whose request failed keeps no card (the
  send's no card, which the reply's end may ask about once more), so asking
  it again starts nothing over. A turn starts the meter over at most once,
  whichever of its card requests gets there first (`fmr:<turn>`, no proof,
  whatever Pricing v3 says): its first request, a second one after the send's
  no card, or the reply's end reading the kept answer of a request that went
  before the chat was one of these. A request that goes starts it over before
  Gravity is asked. A takeover of a dead first claim that the day's limits
  refused keeps no answer, so a later read starts nothing. Desktop, web and
  iPhone ask at Send, so the meter can reset at the start of the turn.
  While the account is slowed or
  paused, any chat these models served counts as one, however long ago within
  the week a served chat is kept, so
  the ask sent with a paused chat's next message lifts the pause even when it
  lands before that message's refused model call. So is a chat they never
  served that a person's app reported open with them in the last day
  (`cloud_free_model_viewers`, written by `/cloud/free-models/seen` under
  their yes, before a new chat's first message): a brand-new chat's first
  message on a paused account recovers.
- **Meter thresholds.** The meter subtracts cached input tokens from each
  prompt, so replaying cached context does not consume the input limit.
  A card request covers calls on DAEX's key that start in the next 45 minutes
  (`CARD_COVERS_MS`). The meter counts uncovered spend as each call settles.
  The first applicable threshold in each row triggers the stated action.

  | Card history | Slow | Pause |
  | --- | --- | --- |
  | No card request yet (`card_at == null`) | 15 calls or $0.10 | 40 calls or $0.20 |
  | After a card request | 200 calls, 16M uncached input tokens or $0.50 | 400 calls, 32M uncached input tokens or $1 |

  The account reports `throttleReason: "no_cards"` and `throttle` of
  `slowed` or `paused`. These limits take priority over the background
  slowdown. Both share the two-calls-per-minute bucket (`free_models_slowed`).
  Excess calls while slowed receive 429 `free_models_no_cards` with
  `Retry-After`. A pause returns 403 `free_models_no_cards` until a qualifying
  card request or 24 hours of inactivity (`METER_QUIET_RESET_MS`). The daily
  report counts `fm_slowed` and `fm_paused` once per stretch.
- **No ad to show, no own-key model** (`no_fill_streak`, `noAdsHere`). The
  seven models that use only DAEX's key cost DAEX money on
  every call, so they need ads that really come. Each card request Gravity
  answered with no ad counts one, a turn's own and a long turn's timed ones,
  but not the server's own for a call no app asked a card for (`askFreeModelCoverage`):
  it says little of the person's network, and only Gravity's models make one.
  One real ad, for any request of the
  account, sets the count back to 0, so a person who gets ads now and then, on
  a VPN or not, never comes near the line. Gravity failing to answer, or a
  limit or rule of DAEX's, counts nothing. At 10 (`NO_FILL_PAUSE_STREAK`)
  own-key calls answer 403 `free_models_no_ads` until a real ad comes (a day of
  quiet doesn't end it), further `no_fill` or daily-limit refusals stop
  resetting the no-cards meter (only a real filled ad or Gravity outage resets
  it; reaching the meter's 200/400-call thresholds under `noAdsHere` with a
  prior `card_at` reports `free_models_no_ads` instead of the misleading
  `free_models_no_cards`), background prefetches and `askFreeModelCoverage`
  stop, and an atomic `free_models_no_fill_probe` 1/min burst gate activates.
  Past 10, Gravity ad requests also enter a progressive per-account cooldown
  (5 min at 11-19, 15 min at 20+, counted under `fm_ad_suppressed`; reply-end
  asks after a sent `no_fill_send` still record Pricing v3 proofs without
  resetting the meter), and unverified accounts on a network at its hard limit
  (`isUnverifiedNetworkFull`) are also suppressed from calling Gravity Ads. At
  25 (`GRAVITY_NO_FILL_PAUSE_STREAK`) even Gravity-hosted models move from
  2,900/day to 200/day (`GRAVITY_ZERO_FILL_DAILY_CALLS`), returning 403
  `free_models_no_ads` until a real ad arrives on a recovery probe.
- **Refusal events**: every call refused with a 403, 424 or 429 is also one
  `ade_free_models_refused` PostHog event (`captureFreeModelsRefusal` in
  `cloud/analytics.ts`, after the answer) with the closed `code`
  (`free_models_*` or Gravity's `provider_rate_limited`), `http_status`,
  `scope` (`gate`, `paused`, `slowed`, `account_minute`, `global_minute`,
  `daily` for the bar, `unverified_daily` and `network` for the two limits of
  an account with neither GitHub nor a card, `fleet_daily` for every account's
  day on DAEX's key, `no_ads`, `gravity_daily` for an account past its 2,900
  calls at Gravity whose calls there DAEX's key may not take or has no room for, `upstream` with `upstream` gravity or
  fallback) and `plan`. The
  desktop's `ade_error` keeps its coarse `rate_limit`: the server decides the
  refusal for every client version, so it names it. Each refusal also counts
  under the account (`fm_refused:<code>:<scope>` in `cloud_sponsored_days`,
  with or without a PostHog token); the event goes only while that day's count
  is at most 6, so a retry loop never floods PostHog. The day-1 emails read
  the account's count as a sign it tried a call. The daily report's
  `fm_refused:<code>` counts (every account together) stay the totals.
- **Uncovered calls** (`askFreeModelCoverage` in `gravity.ts`): Gravity
  answers 403 `gravity_turn_uncovered` to a call that no recent card request
  in the chat's session covers. This happens to a turn that no app asked a
  card for: a launch's first message, a message from the CLI, an agent or a
  schedule, or a run longer than one card request covers. The server then
  asks Gravity for a card itself, under the chat's session, with the address
  and device of the person who watches the chat (`cloud_free_model_viewers`),
  and sends the call to Gravity once more. A card it gets is kept as the
  chat's `prefetch:latest`, so the next reply's end shows it and backs what
  that reply's own request verifies. The claim on that row is the chat's
  lock: a call that finds another call's request in flight (an agent's
  parallel steps) waits for it instead of asking again. Only the person's
  own text goes (the first text part of the last user message, never what
  the agent added), and a launch's stand-in user agent (`node`) never goes.
  These requests never start the no-cards meter over, have their own minute
  (`free_models_cover`, 6 an account) and day (`fm_cover_request`, 200 an
  account), and count `fm_cover_answered`, `fm_cover_fill` and
  `fm_cover_failed`.
- **The daily bar** (`freeModelsBar.ts`, migration `0123`) resets at midnight
  UTC. The defaults are $3/day on Free (`free_models_fallback_account_daily_usd`)
  and $6/day on Plus, Pro and Max (`free_models_paid_account_daily_usd`).
  Restricted Free accounts have a $0.50 bar. DAEX's key draws actual cost.
  Gravity draws `free_models_gravity_weight_pct` of estimated token cost
  (`GRAVITY_PRICES`), default **0%**. The account returns `usage.leftPercent`
  and `usage.resetsAt`, never the dollar amounts. The picker, DAEX Cloud
  usage card and `daex cloud hours` show the allowance.
  At zero weight, `noBarModelIds` lists the hosted models while the
  account has room under the 2,900-call daily hosted cap. In all four
  countries those calls can still run at **0% left**. An empty bar prevents
  paid fallback even on an outage or a previously selected fallback route.
  Metered calls return 403 `free_models_limit`. The recovery card can offer
  both DeepSeek releases and GLM when still available. A new DAEX Cloud chat
  with no sign-ins prefers DeepSeek 1214, then GLM, then DeepSeek 1017.
  At 0% it considers only listed IDs in `noBarModelIds` before trying
  OpenCode Zen. An absent list grants no exemption.
  A call on DAEX's key first holds an estimate in `cloud_free_model_holds` (its
  text at 3 bytes a token, 1,600 tokens an image, at most 8,000 tokens of
  answer, at the price ceiling; beside another running call of the account,
  its full output limit), in one statement that fails while spent and
  held money fill the day: calls at once can pass the limit by about one call.
  For the day of every account together (`free_models_fallback_hard_daily_usd`)
  the hold also keeps what no bill for the call can pass (`most_micros`): every
  byte of text a token, 36,000 tokens an image, the full output limit, and
  OpenAI's price for a cache write and for more than 272K tokens of input. Of
  the tools only `function` ones go, never OpenRouter's own, which would cost
  more than any estimate.
  The settle replaces the hold with the real cost, so a running call never
  moves the bar. A deleted account's running call keeps its hold, and settles
  under the account's hash. A hold older than 15 minutes counts as spent.
  `ade_free_models_bar` (PostHog) and `fm_bar:<step>` count accounts past 50%,
  80% and 100%; `fm_cost:<alias>` keeps each model's micros. The owner's daily
  report has both.
  An automatic switch from a sign-in step (`SWITCH_FREE_MODEL` in
  `launches.ts`) uses 1017 for compatibility with older computers.
- **A computer or an app from before a model** (`afterRelease` in
  `adeFreeModels.ts`): the web app and this server deploy on merge, computers
  get the model with the next release. Every app and computer names the models
  it knows (`?knownFreeModels=`, on `GET /cloud/models` and `/cloud/launches`).
  One it doesn't name is left out of its list, and a chat started on one runs
  on 1017 there. The pickers hide it on a connected computer whose version
  lacks it (`computerRunsAdeFreeModel`).
- **Effort levels** (`reasoningTiers` in `adeFreeModels.ts`): both DeepSeek V4.1 Flash
  models have none, low, high and max (high when a call names none), GLM 5.3
  Flash low, high and max (max). Terra has none to max (medium), Sol low to max
  (low): the server sends that level when a call names none, since OpenAI's own
  default costs more. Each is an OpenCode variant that sends
  `reasoning_effort`, which Gravity takes (checked live on 2026-12-15) and the
  paid fallback passes on. A level Gravity doesn't know fails there (502).
- **Attachments**: all three hosted models read images and PDFs through Gravity
  (checked live on 2026-12-10, 1214 on 2026-12-15). Audio fails on GLM and 1017 in every format (502, or
  ignored). GLM 5.3 Flash reads video (`video_url`), DeepSeek V4.1 Flash does
  not (502); DAEX passes no video file part to OpenCode, and these models list no
  audio, so both go to the agent as a path (`mediaInput` in `adeFreeModels.ts`,
  `openCodeMediaFiles`). OpenCode sends every earlier attachment again with
  each call: a call past Gravity's 8 MiB loses its oldest attachments first,
  each as a short note (`fitAttachments`); text alone past it is
  `free_models_too_large`. The server reads up to 16 MiB, the desktop relay's
  limit.
- **DAEX's own key** (`freeModelsFallback.ts`, migration `0090`). For the seven models
  listed above that require this key, it is the only upstream: Gravity, its minute and its card cover are not
  asked, images go as images (PDFs as notes), up to 8 MiB is sent, and its
  refusals are the person's answer. For the models Gravity hosts it is the paid
  fallback: a call
  that passed every rule above and that Gravity then couldn't answer
  (Gravity's retry-safe `provider_rate_limited`, the 550 a minute for every
  account, a call still uncovered after the server's card request, Gravity
  unreachable or not starting a stream within 190 s, a Gravity 5xx, a shared
  capacity limit, DAEX's key or account refused there (401,
  402, 403, 423) or a model Gravity dropped; `gravityFailed` in
  `freeModels.ts`. Never a 424, where the model answered, the person's
  country, or a request that is itself wrong) goes
  to OpenRouter's OpenAI-compatible API instead, under the same
  alias and with the same ads, also past the account's 2,900 calls a UTC day at
  Gravity; never for the account's own minute or its empty bar, an
  account the meter slowed or paused, one that gets no ads, one on a network
  past its limit without GitHub, an account whose yes is to terms older
  than `FREE_MODELS_OTHER_PROVIDERS_VERSION` (read from the consent row the
  call already loads; such a call stays on Gravity and nothing is reserved),
  or a call any rule refused. A call it answered counts in the meter and the
  account's counts as any call, once (a call Gravity counted before its busy
  answer is not counted again); a call it refused or never answered counts
  nowhere. Switch: the instant
  `free_models_fallback` setting (`off` | `on` | `only`, starts `off`), held
  under the deploy variable `FREE_MODELS_FALLBACK`, and off without the
  Worker secret `OPENROUTER_FREE_MODELS_KEY`. At `only`, a call that passed
  every rule, for an alias the fallback serves, goes to the fallback first
  and Gravity is not asked; with no room, the key refused, or an alias it
  doesn't serve, the call goes to Gravity under every account's minute as at
  `on`. From `only` back to `on`, each chat follows the stretch rule below
  (no other state). Tried first (at `only`, or a chat inside its stretch),
  any refusal there sends the call on to Gravity under every account's
  minute. Tried after Gravity's capacity refused the call, only a refusal of
  the request itself (400, 413, 422) is the person's answer
  (`context_length_exceeded`, too large, or a wrong request with DAEX's words,
  never OpenRouter's); any other refusal leaves the capacity refusal's
  answer, or past the account's day at Gravity `free_models_unavailable` at
  once (only an account whose other running calls hold its bar waits). An answer passes through as it comes (a stream untouched, as
  Gravity's). It serves every DAEX Free Model
  (`FALLBACK_MODELS`, one OpenRouter model per alias). Cheapest real turn
  first: the hosts an alias names (`hosts`, the ones whose cached input is
  cheap), then by list price (`FALLBACK_ROUTING`, `:floor`), with
  `provider.data_collection: "deny"` (no host that keeps or trains on
  prompts) and a price ceiling per million tokens (`provider.max_price`).
  Only the listed request fields pass (no account identity, no Gravity
  field), with `session_id`, a scrambled id of the chat that is not the one
  Gravity gets: it keeps the chat on one host, where its earlier messages are
  read from the cache; the output limit is the alias's and always sent; as a
  fallback, text only (a call
  with an image or a PDF waits for Gravity when tried first or when Gravity
  is only busy; after Gravity failed it, each such part goes as a short text
  note); at most
  1 MiB sent. Money, per UTC day in integer micros (`cloud_free_model_spend`):
  bounded by each account's bar (above), and for every account together by
  `free_models_fallback_hard_daily_usd` (default $40). One statement
  (`holdAllowance`) reads both and holds the call's estimate, so calls at once
  can't share the last of the room. Under the hard cap a call counts at the most
  it can cost until its real cost is in (`most_micros`, about 32 cents for a
  small Sol call; the account's own limits count the usual 8), so no answer, however long,
  takes the day past it, and near the cap a busy minute asks calls to wait. At it, no call goes on DAEX's key until
  midnight UTC: Gravity's models go on at Gravity, and the others answer 403
  `free_models_limit` with a sentence that says when they come back (a 429 to
  wait out while running calls only hold the rest). When the call
  ends its hold becomes the cost OpenRouter reported (`usage.cost`), or with
  none the tokens at the highest price they can get (Sentry `cloud.free_models.cost_missing`). An
  answer that ended without its usage (the person stopped it) keeps its hold,
  and the minute cron settles it from OpenRouter's record of it
  (`settleStoppedCalls`, `GET /generation`): the record comes 10 to 60 seconds
  later (measured 2026-12-15), and one still missing after 10 minutes was never
  billed and costs nothing. With no id of the answer, or no reply about it for
  10 minutes, the bill is unknown: the hold keeps its whole room in that day of
  every account, and only once the day is over counts
  as its estimated input and the text streamed back (content, reasoning, tool
  calls). Each minute reads 50, the longest unread first (`checked_at`), so ones
  OpenRouter can't answer for never hold up the rest. A cost that comes after the
  day's report goes into that day at the next one (`runDailyCostReport`). A call OpenRouter
  refused, or a stream that broke before its answer began, gives its hold
  back; a plain call whose answer was lost (the connection broke, or its
  body couldn't be read) keeps it, since its work may have been done,
  and a lost body answers `free_models_unavailable`. An answered call that
  the server could not count keeps it too. A stream asks for its
  usage (`stream_options.include_usage`). No
  room, the switch off, or OpenRouter busy or down: the call gets the answer
  it gets without the fallback (Gravity's 429 `provider_rate_limited`, or,
  with every account's minute used, 429 `free_models_limit` with
  `retry-after`). A chat the fallback served stays on it for at
  most 10 minutes from the start of its present stretch, while there is room
  (one upstream keeps the prompt cache); then its next call tries Gravity
  first, and only a new refusal of Gravity's capacity starts a new stretch. A
  refused key or no credit reaches Sentry
  (`cloud.free_models.fallback_refused`), emails the owner once a day, and
  skips the fallback for 15 minutes, hiding models that require that key.
  That call and subsequent calls get the answer available without fallback. The owner is
  emailed once a day when every account together passed
  `free_models_fallback_daily_usd` (default $20), which stops nobody, and
  once when the hard cap stopped a call. This spend is part of the month's
  cost and, but for accounts on paid rules, of the free use the owner's cap
  reads (`costReport.ts`). A Worker from before migration 0156 has no such cap:
  the account server's README says what to switch off before a rollback to one. The fallback's usage never rides on a
  card (only Gravity's calls' does).
- **The relay** (`apps/desktop/src/main/services/freeModels/freeModelsRelay.ts`,
  one per process, desktop main and the brain): OpenCode's `ade-free` provider
  talks to `127.0.0.1` with a per-chat key; the relay adds a fresh account
  token and `X-ADE-Chat-Id` and streams the answer back. It sends a request
  again in two cases only: once with a refreshed token after the server's
  401, and once, after 1 s, when the request never connected (lookup, TCP or TLS
  failed or took over 30 s: nothing left the machine, so nothing was
  counted). A failure after connecting is final. A socket silent for 10
  minutes is dead. The request's `timeout` option replaces Node's keep-alive
  agent's 5 s socket timeout before the name lookup; set later, a lost lookup
  answer (resolvers wait 5 s) ended the turn. Failures answer 403
  `free_models_unreachable` and log `free_models_relay.upstream_failed` with
  the `stage` (`connect` or `answer`), `code` and `elapsedMs`.
- **Errors** are OpenAI-shaped (`{error: {message, type, code}}`,
  `CloudFreeModelsErrorCode`). A refusal is a 429 only where a short wait
  helps: an upstream busy for seconds, a slowed account, the minute's limits, a
  limit that running calls hold until they end, and a turn whose own ad request
  is still out. Every other refusal is a 4xx OpenCode doesn't retry (Gravity failing is 424). A context too long is OpenAI's
  `context_length_exceeded`, which OpenCode compacts on.
- **Gravity per-user and policy responses.** None of these triggers an
  OpenRouter fallback, a global Gravity pause or a shared outage alert.
  - 429 `user_slowed` applies to one user. DAEX returns 429 `free_models_limit`
    with the upstream `Retry-After` bounded to 1–600 seconds (60 seconds
    if missing or invalid).
  - 403 `gravity_user_suspended` pauses that user's access. DAEX returns
    403 `free_models_locked` and directs them to support.
  - 400 `gravity_content_policy` declines this request. DAEX returns
    400 `free_models_unavailable` without retrying.
- **Stream startup.** `GRAVITY_STREAM_START_MS` allows 190 seconds for the
  first stream data, covering three minutes of slow-start throttling plus
  ten seconds for transit. This timer applies only to stream startup.
- **Gravity down:** three failures in a row (a 5xx, no answer, or a stream
  that never starts) pause Gravity for a minute: calls that may use DAEX's own
  key go there first, so other chats don't wait on it. A call that key can't
  take still tries Gravity. Any answer from Gravity ends the streak and the
  pause. Each failure is logged, but Sentry hears only of five within five
  minutes, at most once every 30 minutes (`reportOutage`). Gravity's shared capacity 429s
  count toward that alert, not toward the pause. The counts are
  `cloud_settings` rows (`free_models_gravity_*`), since Worker isolates share
  no memory.
- **Ads:** a chat the proxy served in the last day gets ads on any plan
  and machine (`POST /cloud/sponsored/ad` with `instanceId: null`), under the
  DAEX Free Models yes and countries instead of the Free plan's, with their
  own day (`fm_ad`, 400 per account). The last call's usage rides on the
  ad request (Gravity's `usage`). Inference doesn't stop when the ads'
  day is used: a turn's ask that the day's limit refused starts the meter
  over like a request that went, a day's requests' worth of times.
- **Not for unattended work:** a DAEX Cloud automation can't be saved with
  one of these models, and a run of an older rule fails with the reason.
- **Only a chat of its own:** where a card can show, these models run; where
  it can't, they don't. A chat that reports to a parent chat (`subagent`
  with a parent, `chatReportsToParent` in `shared/adeFreeModels.ts`) shows no
  card, so no client sends its look (`/cloud/free-models/seen`) and its brain
  refuses its turns, a switch to one of these models, and making such a chat
  report; the model pickers list them greyed with the reason, and "Report
  back" on a chat that runs one is greyed with "Not with a free model"
  (desktop, web and iPhone). A new chat on
  one is refused, on the model the chat would store, when it would report or
  an agent starts it under itself (`--no-parent` makes a chat of its own). A
  chat that stopped reports to its parent (`peer`) is its own: it runs them
  with cards, and its parent's message is refused with its own sentence, so
  it never becomes a helper again. A chat of its own keeps its look while the
  person reads one of its subagents' transcripts. The apps and the chat's
  brain hold this rule.
- **Network:** a card request in one of these chats from the network of the
  account's own DAEX Cloud computers (`cloudNetworkOf` `own`) gets no card,
  sends nothing to Gravity and starts no meter over, whatever Pricing v3
  says; the owner hears of it once a week per account. Under Pricing v3 that
  is the ad price's note (`ad_cloud_request`); with it off, a DAEX Free
  Models note and abuse row of its own (`free_models_cloud_request`), which
  says nothing of a price.
- **Clean-up and report:** viewer rows go after a day, served chats after a
  week, the fallback's day rows after 35 days (minutes 23 and 53). The daily
  report has a line: requests, accounts, tokens, ads asked and filled in
  these chats, accounts slowed and paused for no ads, and refusals by
  reason; and one for the fallback: dollars, calls, accounts, the five
  accounts that spent the most, and the UTC month's spend so far.

- **Catalog:** `GET /cloud/models` lists them in OpenCode's group with
  `free: {source: "ade-free", badge: "ad-supported"}`, beside OpenCode Zen's
  free tier (`source: "opencode-zen"`) from the newest models.dev snapshot.
  Free rows go only to a client that asks with `?freeModels=1` (desktop,
  web and phone do; an app released before them gets the list it always
  had), and the DAEX Free Models rows only while their switch reaches the
  account. Clients still show DAEX Free Models only with `freeModels` in the
  account state.

### Ads invariants

Read these before you change `gravity.ts`, `gravityAd.ts`, `adPrice.ts`,
`adProof.ts`, `sponsoredConsent.ts`, `sponsoredTurns.ts`,
`sponsoredSmall.ts`, `sponsoredReport.ts` or `freeModelsMeter.ts`. A
request from an app is the app's word; these rules hold whatever an app
sends.

1. **A proof needs a card request behind it.** A reply's proof is written
   only once its ask (with the turn's text) reached Gravity's request for its
   turn, read the kept answer of a request that went, or was refused by the
   account's day of requests, a day's requests' worth of such refusals. An ask
   that asks nothing proves nothing, checked before any kept answer is read.
   A kept answer never makes new backing. A Send display claim can set
   `shown_by` but writes no billing proof. The reply-end proof backs from the turn's
   own request time and only the targets that request named, its window from
   now.
2. **A card request backs only its own target.** A reply's proof on a
   computer (or the iPhone), or the mark of the ask sent with a turn's
   message there, lets every person's message there count for 4 hours, a
   brand-new chat's too. It never backs or clears another computer.
3. **With no card request, a fixed few windows.** A message neither backed
   nor covered (a proof that covers there in the last 15 minutes; a covered
   message's own row never covers the next) opens a window only while its
   target opened fewer than 3 since its own card request and the account
   fewer than 6 across every target, deleted computers and pending creates
   included, looking back a day. More computers bring no more. A wake's
   message and a create's first message follow the same rule.
4. **No refund of a window that was used.** Releasing a first message
   (a Retry, a cancel) gives its room back only for a computer that never ran
   at the price with ads.
5. **A Free Models meter reset needs a card request really made.** Gravity
   was asked (whatever it answered, or it failed), or the day's limit alone
   refused a valid ask, a day's requests' worth of times. Once per turn,
   whichever of its requests or kept-answer reads gets there first
   (`fmr:<turn>`, written in one transaction with the start over, so a failed
   write leaves neither), and once per timed slot (`fmr:timed:<ms>`), whatever
   Pricing v3 says; never for an ask the rules
   refuse, one with no text, one from the network of the account's own cloud
   computers, or a takeover the limits refused.
6. **Every count has a daily bound on the server, per account.** First
   requests, second requests, limit refusals, Index searches and proof rows of
   every kind each stop at a per-account UTC-day limit, checked in the same
   write that counts. A proof row counts in the UTC day it is dated (a kept
   answer read after midnight: its request's day). No proof, reset or request
   is free of one.
7. **Every compare-then-write is one statement.** A message's rules on all
   its targets, its rooms, the day's proofs and "no row of the same message
   yet" are read in the insert itself, and so are a refused message's keep
   and its repair; a takeover of a turn matches only the state it read. Two
   requests at once never both pass the last room.
8. **One turn, at most two requests and one card.** The second request goes
   only after the first answered no card (or its claim died), under one
   claim; a kept card is never replaced. It shows once: the first surface
   whose reply's-end ask marks it shown (one statement) is the only one that
   draws it.
9. **A count moves only with its own row.** A proof's rows go in first, in
   one statement; only the request that wrote them moves the windows and day
   counts, once per message, and each only while that row is still there, so
   a repeat or two asks in one millisecond never count twice. A repeat sets
   back only the ad window, never the Free Models one. A message counts once
   under any chat and any of its turn ids. Rows that are no proof (`ref:`,
   `ask:`, `rel:`, `fmr:`, `notMarkerSql`) never count as a person's act for
   idle sleep or a free's wake rule.
10. **A refused proof syncs the price, and its refusal tells the truth.** The
    price shown is the price charged: a computer never runs at the ad rate
    after a proof that didn't count. A wake or create refused for want of
    room says so (`adProof: "no_room"`), names the pool that has none (the
    computer's 3 or the account's 6) and when room comes back (`roomAt`); a
    refusal for the day's proof rows says no message helps until the next UTC
    day; a free plan hold or no free plan keeps its own words.
11. **Timed and routed cards are card requests of their own, and buy no
    more than one.** Each is one request under the server's key, behind
    `GRAVITY_CARDS` and its setting (and Pricing v3 on the account), the
    account's gap and its own day's count, reserved before any proof, mark or
    meter start over; a `limit` keeps no slot. A timed card goes only in a
    turn whose own request at its send the server kept (12 hours, before its
    reply's-end proof, read in the claim), backs only the targets that
    request named, at most one per chat and one per computer or phone every
    `gravity_timed_minutes` and never sooner than that after the turn's send;
    it buys what a reply's-end request buys, its proof written before any
    meter start over. One send ask opens its turn for 12 hours, up to one
    timed card per spacing, and a send ask the limit refused opens it too. A
    routed card backs only a lane the server found from its own launch
    record, never the parent's computer, while that computer is still the
    account's, not deleted and awake (read in the insert); its proof is
    written before the partner is asked, and it buys one window for that
    lane, no backing and no cleared opening. Their proofs are kind `reply`, so
    idle sleep and a free's wake rule (`kind = 'sent'`) never read them as a
    person's act. A turn id under a prefix the server writes never names a
    turn, in any letter case. Anything the account's token can send (the turn
    id at the send, a chat's `madeBy`, a lane's chat saved by its own
    computer, a presence report, a chat id) is the app's word: the bound is
    what one request buys and the day's requests.

What the server bounds, and what only the app bounds:

| The server bounds (whatever the app sends) | Only the app bounds (trusted, not checked) |
| --- | --- |
| Requests per account per day, first and second, and the optional live ceiling (`GRAVITY_DAILY_LIMIT`) | That the card place was on screen in a visible window |
| Limit refusals that count as card requests: a day's requests' worth | That a person typed the message a `/sent` names |
| One proof per (account, chat, turn) or (account, message), only for the caller's own computer or phone | That the turn's text is the real request and reply |
| Proof rows per account per day, of every kind | Asking once per turn, at the send and at the reply's end |
| A card request backs its own computer or phone for 4 hours, never another | That a reply was finished, not stopped |
| With no card request: 3 window-opening messages per target and 6 per account a day | |
| A covered message extends a window only from a proof that covers | |
| A first message's room comes back only when its computer never ran at the ad price | |
| The Free Models meter: reset only on a card request really made, once per turn and once per timed slot | |
| A kept answer backs only from its turn's own request, and only the targets that request named | |
| Proofs from the account's own cloud computers' networks never count; a DAEX Free Models card request from there never goes and starts no meter over, with Pricing v3 on or off | |
| DAEX Free Models' money: each account's daily bar ($3 Free or $6 paid by default), $0.50 of it on DAEX's own key for an unverified Free account (neither a GitHub account at least 30 days old nor a card), and every account's day there together (`free_models_fallback_hard_daily_usd`, default $40), the call's estimate held against all three in one statement before it goes; the percentage apps show | Which chat a model call is for (`X-ADE-Chat-Id`), which decides how long a chat stays on the fallback |
| Rate buckets on every sponsored path | |
| Timed cards: only in a turn with a send request on record (12 hours, before its reply's end; one send ask, or one the limit refused, opens it for up to one card per spacing), only for the targets it named; one per chat and one per computer or phone every `gravity_timed_minutes` (setting, default 15), the first counted from the turn's send; the account's gap; `gravity_card_daily` a UTC day (setting, default 60) | That the person used the window lately (`gravity_active_minutes`, a presence report) |
| Routed cards: only for a lane in the server's launch record, never the parent's computer, the lane's computer still the account's, not deleted and awake at the proof's write, which comes before the partner is asked; one window, no backing, no cleared opening; the gap (`gravity_card_gap_minutes`, setting, default 5; 1 minute after no card); `gravity_routed_daily` a UTC day (setting, default 96) | Which chat made the lane (`madeBy.chatSessionId`), that the lane's own chat was saved by the lane's own computer, and that the parent chat sent is the one on screen |
| Server keys and row prefixes refused in any letter case, matched case-exact in SQL | That the turn id the send ask names is the turn's real id |

What a script that never makes a card request gets at most a day: 6 windows
for the account, each the window plus the cover, and 3 of them on one
computer. With card requests it is bounded by the day's requests and the
limit refusals that count: each backs one computer for 4 hours from when it
was made, and reading its kept answer again later backs nothing more (one
reply proof per turn, its window from that read). With `/sent` after it, one
request can hold its target about 5 hours (the 4 hours it backs, then a
window and a covered message), then the target's own 3 openings. One counted
request holds one target about 5 hours at most, never more by any client
choice. The day's request counts, per account and UTC day: 120 first requests
(400 in DAEX Free Models chats, their own count), second requests up to half
of that (60, or 200), limit refusals that count as requests up to a day's
first requests' worth (120, or 400), and with the card switches on, timed
requests (`gravity_card_daily`, a setting, default 60; each needs a send
request of its own turn behind it, itself one of the day's first requests),
at most one per computer every `gravity_timed_minutes` (default 15), and
routed requests (`gravity_routed_daily`, a setting, default 96), each one
lane's window and at most one covered message, no more. So the bound stays
"the day's requests", each buying the stated amount; no setting or client
choice raises what one request buys.

The honest cases that can be refused, each with its designed answer in a
later change: an app with no send ask on a computer with no
card request in the last 4 hours keeps the price with ads through 3
window-opening messages (about 1 h 40 min of steering every 20 minutes) and
then waits for the reply's end; and more than 6 computers or wakes in a day,
or a 4th wake of one computer, with no reply looked at on them. At 0 credits
on Free those wakes and creates are refused, with a sentence that says which
pool is used and when it frees. With the card switches on, these are still
refused or get less: a turn with no ask at its send (the window hidden then,
an older app, an agent's own continuation) or past 12 hours
gets no timed card; a lane whose own chat its computer hasn't saved yet (its
first turn) gets no routed card until it has; a coordinator whose lanes need
more than 96 routed requests in a UTC day; lanes started within the same few
minutes wait for the account's gap in turn; a lane launched more than 7 days
ago (its launch record expired) gets no routed card; a lane a chat's agent
starts has no first-message proof, and on Free at 0 credits is refused (start
it yourself); and a person who uses only chats on their own machine never
sees the ads notice there, so gets no routed card until they see it in a
cloud chat.

In `/quality`, name the partner request and the server-side daily bound
behind each new proof or meter reset.

## Free access without GitHub

`free_github_gate` is the safety switch (`on` or `open`; default in code is
`on`, production runs `open`). With `open`, a Free account needs only a DAEX
account — no GitHub and no card — for cloud computers of every size, Cloud
Macs, live cloud iPhones, DAEX-hosted projects, automations, and DAEX Free
Models. Zero-credit cloud device builds (no-Mac install links / `build.unsigned_ipa`
and cloud TestFlight releases / `build.release`) require a verified 30+
day GitHub account, a card on file, or a grandfathered `free_github_exempt`
exemption on Free (`403 github_required`), even when
`free_github_gate` is `open`. Clients suppress the `no_github` prompt while
`freeGithubGate` is `open`, except for accounts individually burst-held with
`free_github_hold = 'no_github'`, which receive `freeGithubGate: "on"` so
shipped Desktop/Web/iOS clients immediately surface the Connect GitHub UI.

- **Too-new GitHub = no GitHub.** While `free_github_gate` is `open`, a GitHub
  account younger than 30 days (App-grant or Clerk sign-in) and a Clerk GitHub
  whose public profile returns `not_found` follow the same `withoutGithub` path
  as no GitHub: admitted (`unverified_admitted_at`), any prior `no_github` or
  `github_too_new` hold cleared, free credits and Free Models keep working with
  the unverified limits below. Connecting a young GitHub never takes access
  away and never writes a `cloud_free_github_claims` row; once it turns 30 days
  old it claims and counts as verified on its own.
- **Still refused:** a GitHub account that already gave its free plan to
  another DAEX account or is blocked (`github_used`), owner blocks, and one
  free plan per physical computer (`free_refused_at`).
- **Optional verification raises limits.** Connecting a GitHub account at least
  30 days old, or adding a card with no charge (`POST /cloud/billing/free-unlock`,
  offered even with no hold via `freePlan.github.canUnlockWithCard: true` while
  `state` is `"ok"`), verifies the account (`isUnverifiedFreeAccount` becomes
  false). That raises DAEX Free Models on DAEX's own key from $0.50/day to the
  full daily bar (default $3/day) and lifts the unverified-only network limits.
- **Safety switch.** `cloud/unverifiedBackstop.ts` tracks Free accounts without
  a GitHub claim, card or exemption. Defaults are a $25 warning
  (`unverified_daily_warn_usd`) and a $50/day cap (`unverified_daily_cap_usd`)
  across all such accounts, measured in hourly buckets over a rolling 24 hours.
  Costs include compute, Free Models, Artifacts, Revyl cloud iPhones and every
  build on Revyl's runners ($0.06/min: simulator, install link and TestFlight),
  and late-settling Free Models calls for deleted
  accounts. A build's cost counts while it runs, on the UTC day that it ran
  (`workspace:<day>` in `spendStatements`). Revyl's own daily bill
  (`recordRevylDayCosts`) raises the same meter only by what it lacks, so
  nothing counts twice. Hitting the cap alerts the owner and flips `free_github_gate` from
  `open` to `on`. Closing the gate (manually or by backstop) stops new
  unverified hosted projects, cloud computers, cloud iPhones, cloud automations
  and cloud device builds without taking hours from already admitted accounts
  (unadmitted accounts hit `no_github` / `github_too_new` holds). Reopening is
  manual:

  ```bash
  daex secrets exec --env CLOUD_OWNER_TOKEN -- node apps/account-directory/scripts/cloud-owner.mjs settings free_github_gate open
  ```

  (`node scripts/cloud-owner.mjs set free_github_gate open` writes the same
  switch.)

The limiter groups requests by keyed hash of IPv4 address or IPv6 /64 (or IPv6
/48 on pure VPS/datacenter ASNs so rotating across /64 subnets inside one VPS
allocation shares one bucket; `cloud_free_ip_accounts` / `blockIp` restricts
/48 grouping to routed-`/48` budget VPS ASNs so multi-tenant cloud regions stay
/64 for verified/paid users).
If more than three unverified accounts use a network in seven days, each
can create only one Small computer, and each has the $0.50 daily bar below. A
backstop trip does both to every such account for 24 hours. At 20 accounts in
24 hours (4 on datacenter ASNs), the server refuses new hosted projects, new
computers, cloud iPhones, automations, and calls on DAEX's own model key. A
network also gets at most 10 cloud creation requests (computers, iPhones,
simulator builds, and automations), 15 hosted project creation requests and
1,500 model calls per hour, all its unverified accounts together.

On DAEX Free Models an unverified Free account may use $0.50 a UTC day of
DAEX's own key (including Muse, MiniMax, Luna and Haiku), regardless of ads.
The server reserves a typical answer's cost or the maximum output if another
call is running. One long answer can exceed the estimate. Past the daily or
network limit, a call returns 403 `free_models_connect_github`.
DeepSeek and GLM at Gravity go on, and the refusal's row in the chat offers
**Connect GitHub** and **Switch model** (connecting a ≥30-day GitHub account,
adding a card with no charge in Settings › DAEX Cloud, or a paid plan gives the
full daily bar).

**Crowded networks hold every Free account** (`freeNetworks.ts`,
`cloud_free_ip_accounts`, a keyed hash of the same prefix, kept seven days).
With more than three Free accounts on one network in seven days, GitHub or
card included, each has a $0.50 daily bar on DAEX Free Models. It is written
from the person's own devices only (a chat reported open; a new computer,
hosted project, iPhone or automation), never from the network of one of the
account's own cloud computers. A request of any other account from DAEX Cloud's
network, such as a VPN there, counts too (`counts = 2`). An owner's block with `blockIp` reads the table, but
never a DAEX Cloud address, which other people's computers share:
`networkBlocked` in its answer says whether one was known. The migration fills it with the unverified accounts'
week before it, except addresses noted once the account had a cloud computer:
those can be DAEX Cloud's own. Such a copied row only names a network for a
block (`counts = 0`): it makes none crowded, as requests with no address shared
one hash there.
Paid accounts and ones the owner exempted (`free_github_exempt`) are not held.

## Referrals and the free plan

All server-enforced (`referrals.ts`, `freePlan.ts`, `freePlanGithub.ts`).

- **Earned credits** (`cloud_earned_hours`, append-only, never expiring) are used
  after the plan's credits and before extra ones.
- **One free plan per computer**: desktops and brains send `x-ade-computer` (a
  hash of the OS machine id; the server keeps only an HMAC). A create, move,
  copy or wake on free rules claims it; an account seen on another account's
  claimed computer gets 0 free credits (`free_refused_at`).
- **One free plan per GitHub account**: while `free_github_gate` is `open`,
  Free accounts with no GitHub or a GitHub account younger than 30 days are
  admitted with no hold (a young GitHub is not claimed until it turns 30 days
  old), and `POST /cloud/billing/free-unlock` also lets an unverified Free
  account with no hold add a card (no charge) to raise limits
  (`freePlan.github.canUnlockWithCard: true` with `state: "ok"`). When
  `free_github_gate` is closed (`on`), unadmitted free credits need a connected
  GitHub account at least 30 days old (`free_github_hold` otherwise; a card
  unlocks `too_new` credits). A held account's `out_of_hours` refusal carries
  the hold (`freeGithub`, `CloudOutOfHoursDetail`), so clients show it, not
  "out of credits". `github_used` (a GitHub account already claimed by another
  DAEX account or blocked) is always refused. DAEX Free Models lock only on a
  real hold (`freeModelsLockOf`); a saved card unlocks them for any hold except
  `checking`.
- **When the account reports a GitHub hold**, show the reason and the
  available action. For a missing connection with the gate on, offer
  **Connect GitHub**. `connectGithubForCloud(entry)` opens Install &
  Authorize on Desktop (system browser) and the web (same tab), with no
  Settings detour, so a typed draft stays. The return
  (`finishGithubConnect`) reads the account and the repositories again at
  once; with 0 repositories it offers "Choose repos on GitHub" instead of an
  empty list. It runs once per sign-in: from Desktop's poll, the web's return
  page, or the status read when a web return lost its query
  (`refreshGithubAccountApp`). Back from GitHub without finishing restores the
  web page from the browser's cache still waiting, so `pageshow` stops the
  wait and offers the sign-in alone (`resumeAfterBackFromGithub`). A desktop with a `gh` login or token is never asked to connect
  GitHub for repositories, only where free credits or Free Models are held.
- **Referrals**: one code per account (`https://ade-app.dev/invite/<CODE>`,
  `daex://invite/<CODE>`); 20 credits to both when the friend's first chat runs
  on DAEX Cloud; cap 10; refused when the two shared a computer. Redeeming is
  user-only. The same code again on the same account answers `accepted` and
  writes nothing, so a retry after a lost answer is safe.
- **Promo codes** (`promoCodes.ts`, migration 0127): one per ad, each giving bonus
  credits (`cloud_promo_codes`: amount, on/off switch, optional cap; changed with
  `scripts/cloud-owner.mjs promo`, no deploy). Entered in the same box and
  through the same route as an invite; `parseCloudCode` tells the two apart by
  shape, so no promo code may look like an invite code.
  - One code per account: an invite or a promo code, first accepted wins. The
    inserts check each other's table, so two requests at once can't save both.
  - Within 30 days of making the account, as for invites. For both, when the
    sign-up date can't be read (`readableAccountCreatedAt`), the server answers
    503 and the app keeps the code for later.
  - Accepted is `pending`; the credits land when DAEX Cloud is first used (a
    computer or Mac that was made, a DAEX Cloud iPhone session, or a saved cloud
    chat), as one `cloud_earned_hours` grant with reason `promo_code`. The
    payment is one batch under a token, so retries and two first uses pay once.
    Every account read pays one that is due but was missed.
  - A computer pays for one account only (`cloud_promo_computers`, the
    HMAC of `x-ade-computer`), also after that account is deleted: each one the
    paid account was seen on by then, and each it is first seen on later. The web app
    and the iPhone send no computer id. Account and network checks still apply.
  - Switching a code off or reaching its cap stops new uses; an accepted
    code still pays.
  - Typing a code (`AccountCode`, `CloudAccountCode` on iPhone) starts as one
    quiet line, "Have a promo code?", under the DAEX Cloud plan card and in
    on the first page of Settings; it opens a small field in place. It shows only while
    `canEnterCode` is true: no code of either kind yet, under 30 days old by a
    sign-up date that could be read, and on no computer that already gave
    another account credits. A refusal no other code can get past takes the
    line away and leaves the reason.
  - It is said once: while a page shows where the code stands in view (the
    card, or the bonus credits line once paid), the same toast stays away or
    closes (`promoInView.ts`; `PromoInView` on iPhone).
  - Every surface says it in at most two short lines (`promoRewardWords`,
    `PromoRewardWords` on iPhone): "300 free credits" with the code, "Added on
    your first cloud use"; once paid, only "300 free credits added". Before
    sign-in the amount comes from the public `GET /invites/<CODE>`.
- **Promo code from an ad's link** (`https://daex.dev/ios-apps?code=SHIPIOS`): the
  site keeps it 30 days (`apps/web/src/lib/promoCode.ts`), adds `invite=<CODE>` to
  links into the web app, and `daex.dev/continue` adds it to a desktop or CLI
  sign-in. A new account carries it in Clerk's sign-up metadata
  (`daex_signup_code`), and the `user.created` webhook redeems it, so it is not
  lost when the browser and the desktop app are separate. A code typed on
  the desktop sign-in goes along too and wins over the link's. An
  existing account that signs in on desktop this way does not get the
  link's code; it can type it.
- **Invite through sign-up**: every sign-in screen (desktop gate, web app,
  iPhone sheet) has an invite box. It fills from the web app's `?invite=`, an
  explicit Paste click on desktop (never reading the clipboard on focus),
  or `daex://invite/<CODE>` opened signed out. The code is held
  (`pendingInvite.ts`, iOS `PendingInvite`, 30 days) and entered right after
  sign-in (`PendingInviteRedeemer`, `redeemPendingInviteAfterSignIn`). No
  answer or `rate_limited` keeps it for later. Opened signed in, a link only
  fills the box on the first page of Settings, which asks first.
- Abuse lines in the owner's daily report (`abuseSignals.ts`).

## Safety

Block list, card rule, kill switch (`CLOUD_CREATES_PAUSED`), hourly limits and
owner alerts are in
[`apps/account-directory/README.md`](../../../apps/account-directory/README.md#ade-cloud-safety).
A blocked account (`POST /cloud/owner/block`) is read-only: GET routes in
`CLOUD_BLOCKED_READ_ROUTES` work, everything else is `403 account_blocked`.

## Stored data

### Sign-ins in the account vault

- Kind `integration`, scope `all`: `cloud-budget` (always-allow rules and the saved "no"),
  `cloud-key-<provider>` (saved DAEX Cloud keys). Kind `provider_login`:
  `<provider>/<origin>.<slot>` for eligible providers. The
  setting `providerLogins.cloud` says which sign-in DAEX Cloud uses per provider.
- A computer keeps marks only (`<ade home>/provider-logins/`), never a token in
  its env; its brain pulls sign-ins from the vault (`providerLoginApplyPass.ts`).
  The create route drops client env except `ADE_MIN_VERSION`.
- **Which computers have an account** (`providerLoginWhere.ts`, its actions in
  `providerLoginWhereActions.ts`): each sign-in names its computers
  (`WhereScope`), and the push relay sends its value only to those. Off on one
  computer removes that computer's copy, after the account has the newest one,
  and frees the renewal for another computer. It never runs the logout of a
  copied provider. Only "Sign out everywhere" ends a shared login. A login that is never copied
  (Claude's, Codex's, Antigravity's, a local Copilot CLI login, Muse's or a keyring login) signs out on
  its own computer (`ai/providerOwnSignOut.ts`). "Switch account" moves a
  working login aside and puts it back when the new sign-in does not finish
  (`agentCliLoginSetAside.ts`); capture does not read that as a sign-out.
  Claude, Codex, Antigravity and Muse sign in once on each of the person's own computers. The list queues
  one sign-in per checked computer (`signInQueue.tsx`). A sign-in from before
  this choice stays where it was (`WHERE_AS_BEFORE_KEY`). Codex logins are
  `NEVER_DOWN` and never copied into the account vault (`retireCodexCopies`
  removes legacy copies only). Deploy migration 0016, then the push relay, then
  the apps.
- **The gate** (`providerLoginGate.ts`): on a cloud computer a turn or CLI start
  first waits (<=30 s) for the account's sign-ins to be applied; on a person's own
  computer it waits when a copied login is about to expire and this computer can renew it.
- **Claude Code** signs in on the target computer. On a remote computer or
  DAEX Cloud, the person runs `claude auth login` in a private terminal.
  The `authOnly` session stays out of agent tools and saved transcripts.
  DAEX never carries that login through the account vault.
  A setup token the person saves for DAEX Cloud is a separate credential
  ([Claude and ChatGPT subscriptions](#claude-and-chatgpt-subscriptions-on-daex-cloud)).
  **Run locally + Cloud** keeps the chat on your own computer and offloads work.
  An Anthropic API key
  runs on the cloud host only when the person picks it or turns on its Cloud-chat
  setting.
- **Codex** signs in on the target computer too. There the person finishes `codex login --device-auth` in a private
  `auth-pty-*` terminal (file-store homes stage `codex login --device-auth` in
  a private auth home so existing config does not interfere; OS keyring/`auto`
  homes run in the account's own home only when no saved keyring login exists,
  refusing when an existing keyring login would be revoked), or saves an
  `OPENAI_API_KEY`. DAEX never carries a Codex login from a computer through the
  account vault. The ChatGPT sign-in for every Cloud computer is a separate one,
  made with a code and held by the account directory
  ([Claude and ChatGPT subscriptions](#claude-and-chatgpt-subscriptions-on-daex-cloud)).
  A saved OpenAI API key runs a Codex SDK chat there only when the person picks it or turns on its Cloud-chat setting.
- **Antigravity** keeps the Google login on the computer that runs agy.
  Local Desktop uses `agy login` with a browser loopback. Remote Desktop,
  hosted Web, iOS and DAEX Cloud use a link and pasted code (`url_paste`).
  The vault never receives the Google login. Older clients still see
  `carried.antigravity: false`. The optional Gemini API key is saved separately
  under API keys (`cloud-key-antigravity`, mirrored in `provider_api_key`).
  Cloud chats using a selected Gemini key get a private configuration.
  Other chats use Google sign-in, including when a key is saved but off.
  Saving or removing the Cloud key leaves the computer's default key alone.
- Eligible sign-ins also come down to the person's own computers that have
  none for that provider, never replacing a local one. A login the person removed
  from DAEX ("Remove login", account setting `providerLogins.removedOwn`,
  one-way codes) is never captured from any computer, and a copy of it the
  sync down wrote is taken away (`removedOwnLogins.ts`).
- **Copilot** can reuse a connected DAEX for GitHub account or add GitHub
  accounts through DAEX for Copilot. The account directory renews OAuth
  tokens. Each computer receives a short-lived token in memory. A computer
  and DAEX Cloud can each have a different default GitHub account. Turning
  off an account there blocks new chats. Existing chats can still resume
  while their grant is active. Local `copilot login` and `gh auth` stay local.
  Copilot also accepts a GitHub fine-grained personal access token (PAT).
  An explicit key selection wins. Otherwise, Cloud prefers an active OAuth
  account allowed on Cloud before a PAT enabled for automatic Cloud chats.
  New PATs default to all computers. Migration preserves the scope of older
  local-only and Cloud-only keys.
- **OpenCode** needs no sign-in for Zen Free. Go subscriptions and paid
  Zen require a selected Console API key allowed on DAEX Cloud. A saved
  OpenRouter key still works for both OpenCode and Pi, separately from
  the Console key.
  [Native accounts](../chat/opencode-integration.md#accounts-and-cloud-logins)
  stay on each computer. The relay rejects writes and withholds values for
  `provider_login` keys under `opencode/`. The account directory ignores
  those rows when reporting sign-ins. The brain neither applies nor renews
  them.
- **Sign in from the web with no computer of your own**
  (`settings/providers/cloud/AccountCloudProvidersPanel.tsx`,
  `CloudProviderSignInSheet.tsx`): Grok, Droid, Devin and Kimi run their own
  sign-in on one of the account's cloud computers
  (`POST /cloud/instances/:id/sign-ins`), and that computer saves it to the
  account. It picks a computer that is awake or already waking, then one that
  wakes without credits; waking any other one asks first. Never a Mac or a
  borrowed computer. With no usable cloud computer, the page opens Home on that
  provider's model and DAEX Cloud, and the first chat asks for the sign-in.
  For Antigravity, choose a cloud computer and finish Google sign-in there
  (`url_paste`, advertised with `antigravityRemote=1`), or save a Gemini API
  key. Checking status leaves sleeping computers asleep. Waking a computer
  to sign in requires a separate action.
  Claude and Codex connect once for every Cloud computer, or sign in on one
  through the private terminal sheet (both can also use a saved API key). Muse signs in on the computer
  itself. For Copilot, choose a GitHub account enabled for DAEX Cloud or a
  fine-grained PAT. A custom provider route uses its own credentials.
- A card per account picks the freshest usable copy (`cloudPlacePicks`).
- **Where each sign-in is** (read-only): a provider's page has one Accounts
  list, each account once with the computers it is on (a click shows how it got
  there). A computer's name opens the provider on that computer. A computer's
  Machines page has four "On
  this computer" tiles (AI sign-ins, logins, secrets, MCP servers). Each online
  computer is asked once on open and on Refresh, by its pin
  (`providerLogins.status`, Claude's and Codex's `providerInstances.list`,
  `passwords.status`/`list`); what DAEX Cloud has comes from the account's answer
  and never wakes a cloud computer; an offline computer shows only what the
  account kept from it, called that (`settings/providers/computers/`).

### Git on a cloud computer

- For a DAEX origin, `launches.ts` verifies the host, account ownership and
  active repository before launch. The computer uses a full clone with a
  [repository-scoped DAEX credential](../../ARCHITECTURE.md#91-strategy).
- For GitHub, `cloudGitPreflight` (`cloudGitCredential.ts`) requires a usable GitHub sign-in
  (`integration/github`, `integration/github-cli`, or the account GitHub App)
  for a private repository before the computer is made; the composer reads the
  same check.
- **A GitHub lane's first partial clone checks out once.** With a credential
  helper, a server launch's partial clone
  (`cloneArgsFor`, `projects/cloudPartialClone.ts`) is `--filter=blob:none
  --single-branch --no-tags --no-checkout`: the default branch's commits and
  trees, no file contents and no checkout. The computer has one lane, so the
  lane's worktree is the one checkout. Then (`finishLeanClone`) the default
  refspec and tag following come back (a later `git fetch`, a PR checkout,
  sees every branch), and the main folder gets a lean index: HEAD's tree in
  the index, its top-level files and `.daex/` / `.ade/` on disk, every other
  file skip-worktree, so `git status` is clean, `git worktree add` gives the
  lane every file, and no sparse-checkout is copied into it. A failed step
  checks the main folder out in full; an empty repository is left as cloned.
  Work someone writes in the main folder on a path it keeps off disk is
  hidden from git until DAEX reads the computer's unsaved work (its idle
  report and its delete's push): then every such file on disk turns back into
  an ordinary entry (`revealLeanPrimaryWork`), so it counts as unsaved work
  and the delete warns about it; when that check fails, the folder counts as
  unsaved. Before the lane is made the brain puts
  back on disk, in the main folder, the tracked files a lane setup reads from
  the project root (`materializePrimaryPaths` of `laneSetupPrimaryPaths`: env
  file sources and copied paths of every template and the lane env config; a
  config with a compose file, a setup script file resolved for the current
  platform, or current-platform setup commands that read tracked files via
  `PRIMARY_WORKTREE_PATH` puts the whole repository back, while other-OS
  scripts and Darwin-guarded blocks on Linux are ignored and literal dependency
  paths (`node_modules`, `.venv`, `Pods`, etc.) are checked individually against
  the Git index so untracked caches stay lean while committed trees still
  restore). A lane on an existing branch gets that
  branch fetched first (`fetchCloneBranch`). A lane that starts from the
  default branch right after this boot cloned it skips the launch's Fetch
  stage (`ChatLaunchArgs.startFetched`, first attempt only); any other start,
  and a Retry, fetches as before.
  Not `--filter=tree:0`: measured on DAEX's own repository, a treeless copy
  saves under a second, but `git backfill` then fetches trees one at a time
  (over 300 s, against 35 s blobless), and so would DAEX's own diffs.
- Clones pass auth through Git's config environment (no token in `.git/config`).
  On a cloud computer only, `daex git credential` (`gitCredentialHelper.ts`) is
  recorded in each clone's local config and in the computer's global Git config
  (never over a person's own helper, and stale local helper paths from a moved
  computer are repaired at boot), so plain `git push` / `git fetch` work in
  cloned lanes, scout workspaces, manual clones, and provider environments that
  strip session env vars. For GitHub, `daex git credential` resolves the account's GitHub
  App token (gated on `contents: write` for the repo owner), `gh` login copy,
  and saved PAT, and explains the exact missing setup on stderr when none can
  push. Cloud computers also hydrate account GitHub credentials from the vault
  at boot and sign-in even with no project open (such as a scout's computer).
- Commits use the account's GitHub noreply identity, else `NEUTRAL_GIT_IDENTITY`
  (`cloudGitIdentity.ts`), never over a person's value.
- **Sign-ins on DAEX Cloud** (`CloudSignIns.tsx`, `WebAccountCloudCards.tsx`,
  `CloudSignInsCard.swift`) includes a **GitHub** row showing the account's real
  GitHub sign-in state (DAEX for GitHub App, shared `gh` CLI login, or saved PAT)
  and links to **Settings > Integrations > GitHub**
  (`ade://settings/integrations.github`), which opens directly on desktop, web,
  and iPhone. The AI-provider sharing switch does not turn off GitHub.
- **Per-computer GitHub sharing opt-out** (`githubGhAccountSync.ts`,
  `githubPatAccountSync.ts`, `github.setAccountCredentialOnComputer`): shared
  account `gh` CLI sign-ins and saved PATs are on by default for every computer
  without replacing a computer's own local `gh` login or locally pasted token
  (the account-wide DAEX GitHub App never counts as a local connection). Any
  non-cloud computer can opt out of adopting the account's `gh` login or PAT in
  **Settings > Integrations > GitHub** (desktop, web, and iPhone); that choice
  persists across restarts, updates, and new sign-ins on other computers, while
  DAEX Cloud computers always use the account's GitHub sign-in. Removing a `gh`
  login or PAT from the account still stops every computer that adopted it,
  DAEX Cloud computers included. For `gh` v2.108+ expiring logins (`ghCliAuth.ts`,
  `githubGhAccountSync.ts`), DAEX records token expiry in the vault, proactively
  re-queries `gh auth token` before expiry even when `hosts.yml` is unchanged
  (OS keyring refresh), never hard-kills `gh` mid-refresh, and retries once on
  HTTP 401 across DAEX Cloud and other machines.
- **GitHub App repository-permission diagnostics** (`directClient.ts`,
  `GitHubDirectClient.swift`, `GitHubAppRepoDiagnostics.tsx`,
  `SettingsIntegrationsPage.swift`): when the DAEX GitHub App is connected,
  opening **Settings > Integrations > GitHub** checks the person's DAEX project
  repositories across all computers and DAEX Cloud (reusing ETag and 5-minute
  caches, with no background poll) for all five GitHub-detectable blockers
  (App not installed on owner/org, repo excluded from a selected-repositories
  installation including public repos, read-only/missing write permissions,
  pending organization approval, and suspended installations). Each problem
  repository shows the plain-word cause, a direct GitHub fix link, and whether
  another sign-in (`gh` or PAT) may still cover it. Nothing renders when every
  repository is fine; a failed or rate-limited check always shows an honest
  retryable error.
- Hosted PR proof fallback (`POST /cloud/pr-proof`) covers both CLI proof
  commands (`daex prs create`, `daex prs body`, `daex proof publish`, including
  ownerless shells, stripped shells like Pi, and `gh < 2.99.0`) and brain-side
  PR body repair (`prShellBodyRepair.ts`) when only the DAEX GitHub App is
  connected.

### Metadata, request ids and launch records

- Machine metadata keys are `ade_*` (`ade_machine_key`, `ade_request_id`,
  `ade_made_by_chat`, `ade_disk_full`, `ade_disk_full_reason`, and the lane
  keys `ade_lane_id`, `ade_lane_name`, `ade_project_origin` in
  `cloudLaneLaunch.ts`), plus `created_by: ade`. A copy drops `ade_ready*`.
- A create or copy that repeats a request id of this account gets the
  computer that request made (200), before any check. A reservation with no
  computer yet answers 409 `create_in_progress`; one older than 15 minutes is
  released. The reserve insert allows one live row per account and request id.
- The server writes `ade_env` (its `CLOUD_ENVIRONMENT`: `production` or
  `development`) on every create, copy and metadata write, over any value a
  client sent. The matches by request tag (the minute tick, a repeated create,
  the computer list) adopt only a computer of their own server, and an
  untagged one counts as production's. So two servers can share one provider
  key: each reads the other's computers in the list but never takes them. Only
  production sends the owner the provider wallet's alerts, and the awake-limit
  alert counts its own server's computers.
- `GET /cloud/instances` keeps Agent 37's list 5 seconds in the Cache API
  (`instanceListCache.ts`), keyed by the server's environment: production
  and development answer on one workers.dev subdomain and must never read
  each other's list. The account's Macs come from the computer rows the
  list read already (no read of every account's Macs per poll), and a
  provider answer with no `data` is a failed read (502, reported), never an
  empty list.
- One list that leaves a computer out proves nothing. A client calls it
  gone only when the computer's own read (`GET /cloud/instances/<id>`)
  answers not found or deleted: the desktop keeps it listed, its key known
  and its connections saved until then (`cloudMachines.ts` `held`, the lane
  follower too), and so do ADE Web's account-only list and a brain's list.
  A saved chat's `computer: {state: "exists"}` outweighs a list that lacks
  it (`cloudSavedChatsSync.ts`), so a stopped computer's next message never
  goes to a new one.
- A server launch (`POST /cloud/launches`) whose create answer was lost (the
  client went away, the provider timed out) stays `making` while the provider
  makes the computer. Whichever adoption takes that computer (the minute tick,
  the list, a repeated start) links the launch to it in the same batch
  (`lostStartLinkStatement` in `store.ts`): the launch is `joining`, and the
  computer joins and runs the first message with no client. A start cancelled
  meanwhile is linked too, and the cron deletes that computer unless it
  checked in or its join code was used. A start that made nothing (no computer
  and no reservation of its request, 20 minutes after it) is failed, so its
  card offers Retry. A client whose start got no answer (or a 5xx) sends the
  same id again and gets the launch that is there.
- The desktop keeps one record per lane launch in
  `<userData>/cloud-lane-launches/<launchId>.json` until its cleanup is done;
  a brain keeps its own in `<machine .ade folder>/cloud-lane-launches/`.

## From the CLI and agents

### The status read

`cloud.status` (`daex cloud status`) answers from one computer list and one
account read, wakes nothing and never throws for "no DAEX Cloud": `canStartLane`,
plan, credits, disk, computers, lanes (with `deletesAt`), sizes and
`defaultSize`, `lanesComputerDeleted`. `list` and `hours` are narrow views. DAEX MCP read access, the phone and a projectless
brain can read it.

### Health and a wake that waits

`daex cloud health <machine>` (`cliCloudHealth.ts`) is one read-only look at a
computer: `cloud.health` gives its state and the provider's live status (awake
since, restarts, out of memory, memory, disk; `cloudMachines.computerStatus`,
never a wake), and the CLI asks the brain there `machine.bootIdentity` through
`machines.call` with no wake (version, build hash, pid, when the brain
started). A brain that started before the computer woke kept its memory
(**resumed**); one that started after booted **cold** (5 s clock slack). It
exits 0 and is allowed on read-only DAEX MCP connections. `daex doctor
--machine <name>` is the same read for any machine, cloud or paired (no
provider part for a paired one), and exits 1 when the computer is not ready for work.
`machine.bootIdentity` carries no path or project, so the agent allowlists
(`agentRemoteRpc.ts`, `agentMachineBridge.ts`) pass it.

`daex cloud wake <machine> --wait [--timeout 5m]` asks for the wake (which may
wait for the person's card), then checks every 3 s until the computer is running and the
brain accepts work. The identity read includes the same sleep or deletion
refusal that protects new work. It cannot lift that freeze. Older brains
without this field can only report that they answer. The
timeout (default 5 min, at most 30) starts after the wake. It prints short
phase lines on stderr, reports the brain before and after, maps a refused wake
into the report, and exits 1 if the computer is still unavailable at the deadline. Without
`--wait` it is the plain `cloud.wake`.

A computer that lost its DAEX sign-in reads as `signed_out` in both reports. It
cannot answer, so `--wait` stops at once, before it wakes one at rest, and names
the next command.
`daex cloud sign-in <machine>` signs in a cloud computer that `daex cloud status`
shows as "signed out"
([A computer that lost its sign-in](#a-computer-that-lost-its-sign-in)). It
refuses one that is not signed out, because the sign-in restarts DAEX there.

### Borrowed DAEX Cloud runners (the agent stays, its tools run there)

Stopping a chat's runners also cancels starts waiting on that brain for checks,
approval or sign-in. Sleeping one computer cancels its pending wakes, including
those requested through a chat, a connection or a machine command. If a wake
finishes after Sleep, DAEX asks that computer to sleep again unless a newer
wake or delete succeeded. A new wake on the same brain waits for any cleanup
Sleep already in progress on that computer. Other devices act independently.
If a start already went out, DAEX tries to cancel its own unfinished launch
or put its new runner to sleep if it finished starting. If a reply is lost,
DAEX checks the original launch ID. Check runner status if the computer was
already in use or DAEX couldn't confirm that it stopped.

A chat can keep its agent where it runs while offloading heavy tools (`app-control`, `screen`, `android`, `shell`, or `apple`/`expo --os mac`) to a DAEX Cloud runner. Each lane can share one Linux runner and one Mac runner across its Lead, subagents and tracked CLI sessions. Personal and other non-lane sessions retain chat ownership. A chat on a DAEX Cloud computer borrows only the other OS: Linux borrows a Mac, a Mac borrows Linux (`cloudComputerRules.ts`; the brain's check in `cloudRunnerActions.ts` decides, the CLI only answers sooner):

- **Targeting & `@DAEX Cloud` chip:** In the chat composer's `@` menu, one `DAEX Cloud` row inserts a segmented inline chip (`@cloud:linux`, `@cloud:linux?size=<tier>`, `@cloud:mac`) that expands on send into `<ade-mention kind="cloud">`. Individual per-lane cloud computers are hidden from `@` mentions, `daex devices`, and cross-machine `--machine` targeting (enforced both in CLI and on the brain in `agentMachineBridge.ts`).
- **CLI & approval gates:** `daex devices use app@cloud|screen@cloud|android@cloud [--os linux|mac] [--size small|medium|large|xlarge]` (or `ios@cloud --os mac`), per-command `--machine cloud [--os ...] [--size ...]`, and `daex cloud runner [status|stop|delete]`. Starting, waking, and permanently deleting a runner go through the same `approve()` gate, plan-mode checks, account limits, and saved always-allow rules as `lane_launch`, `wake`, and `delete`; default Linux size follows the saved default (else Small). A `@cloud:` tag the person typed starts or wakes it with no card ("The person's tag is a yes" below). Deletes, resizes, plan mode, and credit limits still apply. Help, read-only verbs, stops, and `--no-wake` never boot or wake a runner.
- **Server & D1:** `POST /cloud/launches` with `kind: "runner"` reserves a runner for an account, lane and OS in `cloud_chat_runners` (migrations 0144, 0167 and 0168). The brain resolves the lane from the caller. For shared runners the public computer record carries `runnerLaneId` and `runnerGeneration`. A move fences both ends until completion or rollback. It counts against the account's plan computer limit (no 1-per-account cap), boots from warm per-repo snapshots when available (`cloudBootLaunch.ts`), starts at the largest disk that a setup of its repository needed before (`cloud_repo_disks`), auto-clones on first call if warm-clone skipped, and connects over the normal remote-work relay.
- **Settings › DAEX Cloud lists computers by what uses them.** One line says how many of the plan's places are in use, how many run and what that costs an hour; a strip draws one block for each place. Rows are grouped by Lead, then other lanes, then "Borrowed by a chat" (one a Lead's chat borrowed is under that Lead). A lane still in setup is there too, under the Lead in its launch's `parentChatId` when it has one. The facts come from what the window already holds (the account's newest 50 saved chats, the connected computers' lists, the front project's own chats): no poll, and nothing wakes a computer. A Lead those lists don't have can't head a group, so its lanes show under "Lanes". Links open a chat from its saved copy (`account-project` with `savedCopy`), else through the app's `work` route, which looks the copy up; a chat of the person's own computer goes through that computer. A chat or a pull request belongs to a row only when the computer's machine key (or the key of the computer a move replaced), the lane id and the repository all agree; a chat whose computer isn't known is looked up on the click, never assumed to be here. Stop now on a Mac asks first while a chat runs there, and while no connected computer can say.
- **"Safe to delete" needs proof (`provenSafe`, `cloudDashboardModel.ts`).** The row and "Free up space" say it only for a computer that rests, whose own checks from this very rest (not older than its last save report, `backups.savedAt`) say that every lane is saved and on GitHub, that no file git ignores would be lost, that Docker holds no container or volume (`CloudLaneWork.dockerData`), and that the pull request of the lane's current branch is merged (`CloudLaneWork.prs`, one for each lane; the pull request of an earlier branch never counts). Anything unread, older or incomplete gives no advice: the button is then "Open". Older computers and servers leave these fields out, so they give none either. The checks don't read files outside the lanes' folders.
- **UI:** The chat header shows the chat's own cloud computer first, then one pill + `CloudMachineCard` per borrowed one ("Mac · borrowed · On"; `CloudLaneHeaderButton`, `useCloudRunnersForSession`), a CLI session's header included; Settings › DAEX Cloud marks it "Borrowed", and its tools stream inside the Work tools pane (`workToolCatalog.ts`). The iPhone app shows the same pair (`CloudLaneHeaderStateButton.swift`), in a CLI session too, and names a borrowed computer on its Cloud page and in the sheet of the computer limit (`CloudComputerLimitSheet.swift`).
- **Pricing v3 ads: one ad covers one computer.** In a chat on the person's own machine, a message counts for the computer it borrowed (`adProof.ts`, `useActiveCloudRunnerForSession`). In a chat on a DAEX Cloud computer it counts for that computer only, so the borrowed one is full price: the approval card, the header card and `cloudAdPriceWords.ts` (`cloudChatRunner`) say so. The bottom-left sidebar card (`sponsoredCards.ts`) is a separate ad for one other awake computer, a borrowed one included.
- **Lane lifecycle.** Closing or deleting one chat leaves the shared runner in place. Archiving a lane requests sleep and records the archive. Deleting the lane queues release through the server's save and deletion checks. Reopening cancels pending cleanup. The local brain persists the outstanding work by account and lane. The following chat-specific release behavior applies to chat-owned runners.
  - The machine the chat lives on does it: `cloudRunnerRelease.ts` (one per brain) writes the delete to `cloud/runner-releases.json` in the brain's home first, so it survives a restart or a lost connection, and keeps watching until a launch still in flight could no longer add one. Signed out, what waits is for the account that was signed in last (a brain that started signed out doesn't know it: the idle cleanup removes that computer), and a sign-in starts it again at once; an account with no DAEX Cloud access keeps its waiting deletes and is asked again hours later. Only a delete DAEX Cloud itself keeps refusing for a week is given up. A chat's move to its new id waits in the same file and goes first: a chat deleted before its computer reached it takes the computer along, one reopened again keeps it.
  - The server does it when that machine can't: a deleted cloud lane's own brain is gone with its computer, and a chat deleted while its computer sleeps is not heard there. `releaseBorrowedComputersForChats` (`runnerComputers.ts`) notes the release, and the minute tick deletes the computer through the delete gate once its own work is saved (`laneArchive.ts`); until then it stays listed and charged, and one asleep without a complete save stays until someone wakes or deletes it. Undoing the chat's delete before that keeps it. It skips a chat that also lives on another computer, one a size change moved it to included: the new computer saves a chat only after new work, so `cloud_computer_moves` keeps which computer took the place of which, for chats in a lane and in none. It is written when a move is done, never while one runs: when the old computer closes, whoever closes it, or when both stay (a chat with later work on the old one lives only there and goes with it; the old one's other saved chats outlive it, `replacedAt` in `store.ts`). A server's move that failed, or whose copy never started, writes none: its lane stayed on the old computer. A change or a delete that an app still sends to the old computer goes to the new one by it (`movedTo`, `sessionEdits.ts`), and what the old one had not read yet goes with it (`closedComputerStatements`). The list of computers says on which cloud computers the chat of each borrowed one lives (`runnerChatInstanceIds`, read the same way). A freed lane that comes back on a new computer isn't that: a CLI copy the old one left behind ends there. Deleting saved chats or CLI copies whose computer is already gone releases too, only when the request says they end there (`?ended=1`, `CLOUD_CHATS_ENDED_QUERY`, `releaseComputersOfEndedCopies`); a move clears the same copies without it, and a chat that moved to the person's own machine keeps what it borrowed whatever copy is deleted. A delete that passed the gate and that the provider refused is owed, so a refusal never keeps charging: from the mark on its time costs nothing, whoever closes it (`stretchChargeEnd`, and `cronReconcile.ts` for the day's check). When a cloud computer or a saved chat goes, what it borrowed is released first, and the saved copy stays until that worked: a chat delete that could not do it answers 503, never "nothing to delete". What a failed runner launch left is deleted too, and the chat's next start never gets it.
  - A move, a size change, freeing a lane's computer and the idle cleanup leave the borrowed computer alone.

Code tasks use [shared workspaces](../sync-and-multi-device/cross-machine-agents.md#running-a-command-in-a-work-copy-there).
A compatible repository snapshot can seed a checkout. Setup follows file
reconciliation. Changed dependency inputs require setup again. A runner
containing edits is never a source for a new repository snapshot.

### A new lane

- `daex chat create --machine cloud [--type standard|full] [--memory <GB>]
  --prompt "..."` makes one computer for one new lane and starts the chat there;
  no size uses `CLOUD_DEFAULT_TIER_SETTING_KEY`, else Small. `--type` alone is that
  kind's smallest size; `--memory` alone is the cheapest size with that much.
  `--size small|medium|large|xlarge` names one of the four sizes with a name,
  `--shape <id>` any size exactly (`daex cloud status` lists them), and two ways of
  naming a size in one command are refused. The CLI sends one word and the machine that starts the lane
  reads it against the live list (`cloudSizeWordOf`, `cloudSizeOfWord`). On a chat,
  `--type` also takes the chat's own type, so there it is a size only with a kind's
  name. DAEX MCP takes them on `chat_start` and `lanes_create` as `cloud_type` and
  `memory_gb`.
- `daex cloud resize <machine>` takes the same flags, and they mean the same:
  `--size large` is the size Large, 4 CPU and 8 GB. Asked for memory or a kind, it
  never picks fewer CPUs than the computer has while a size with as many fits.
  Its older spellings, `--shape large`, `--shape 4x8`, `--size 4x8` and a bare
  `resize <machine> large`, stay what they were before the sizes had names: CPU and
  memory of the computer's own kind, where Large was 4 CPU and 16 GB
  (`cloudOlderShapeId`). They go to the machine as `shape`, a size's name as `size`,
  so an older command never lowers an X-Large to 8 GB. When a size change does lower
  the memory, the approval card, the agent's request, the change card and the
  command's answer say so (`cloudMemoryDownText`). `--request` reads the same older
  words, `--free` and `--disk` refuse a size beside them, and a computer that has no
  Linux size (a Mac, or a kind this app doesn't know) is refused before any card or
  save (`cloudResizeRefusal`).
- `daex chat launch --machine cloud` (from the pushed branch; `--on
  uncommitted|local`, `--lane`, `--project`, `--clone` refused; a Linear issue
  must be whole JSON).
- `daex lanes create --machine cloud --name <n>` makes the lane alone.
- A CLI session on a new cloud lane starts only from the app (the brain parks the
  launch at `awaiting-client`).
- New lanes get the AI name like local ones; renames sync to `ade_lane_name` and
  the computer name (`cloudLaneNameSync.ts`).

**Who may start one.**

- **Scouts and the CTO** (`createLane`, `spawnChat` with `machine: "cloud"`,
  `runMachineAction`, or `daex cloud` / `daex apple` in their shell) go through
  the same cloud approval gate as any other agent (saved always-allow rules
  or a single approval card in their chat - never skipping approval and
  never asking twice via `confirmDestructive`).
- **Automations** with `execution.cloud` start each run's own Linux computer
  with no card. An automation never stops to ask: saving it was the yes, also
  to a Mac, the DAEX Cloud iPhone or one more computer that the run's agent
  starts. Credits and the plan's computers are its caps. It is still refused a
  size change and a delete of a computer it didn't make. Agents are told to
  save an automation only when the person asks for one.
- **The person's tag is a yes** (`cloudRunnerMentionApproval.ts`): `@cloud:linux`,
  `@cloud:linux?size=<size>` or `@cloud:mac` in a message the person wrote starts
  or wakes that computer, lane or borrowed, with no card. It holds for 24 hours,
  for the signed-in account, that chat, the helpers under it, and the computer
  its lane shares. Linux goes up to the tagged size, or the account's default
  size when the tag names none; a bigger one asks. One Mac tag starts one new
  Mac. It counts only when the host itself saw a person send the
  text (the desktop, or a paired phone or browser), once for each message and
  from when they typed it, because an agent's shell can send a message with no
  mark. In memory only: after a restart, for an edited queued message, and for
  the first prompt of a new cloud lane, the question asks. Quotes, code, and
  text from an agent, an automation, a guest or an outside app never count. A
  CLI message that carries picked page, app or simulator content counts no tag,
  because nothing marks where that content ends. It beats an older "no" for
  that chat and leaves the "no" saved; a newer "no" beats it, and so does an
  answer the account can't confirm. It closes an open question whose
  start it covers, and the agent runs its command again. Plan mode and credit limits still
  stop a start, and a delete or resize still asks.
- **One question for Linux** (`cloudUseQuestion.ts`): the first time a chat or
  scout starts a Linux lane or runner and the account has no answer, one card
  asks "Can agents use DAEX Cloud?", with the agent's reason (`--why`), the size
  (the person can change it) and the credits left. It is open in one chat for
  each root (the Lead, or the chat itself); its other starts join it, and an
  answer anywhere closes every open card of the account. It never blocks: after
  20 seconds the start returns "the question is open", nothing has started, and
  the answer comes to each asker as a steer.
  - **Yes** is the `all:linux` rule, the same rule as before.
  - **Only this time** saves nothing on the account and covers the one start on
    the card, for an hour. The other starts ask again.
  - **"Only this time" is one claim.** The answer is a record of what the person
    saw: the account, the start (its kind, its prompt or command, the reason, the
    task, repository, the computer it wakes, size, its price and how the size may
    move), the picked size and its price, the account's last no, and the end time.
    Another prompt or reason is another start, and asks for itself. It is kept in the computer's credential
    store, so a restart keeps it. A start finds, checks and removes it in one
    locked step (`claim`), so of all processes one starts. With no claim DAEX
    asks again. A card can wait for hours, so a "once" answer reads the price one
    more time: when it changed, nothing starts, and the agent's next run asks
    with the new price.
  - A yes for every agent covers every size. Its record only remembers the size
    the person picked. The message to the agent names that size and says to leave
    the command as it was: DAEX starts the picked size. When the record is lost,
    the start uses the size the agent asked for.
  - **Only the account's own answer starts anything.** A yes that only this
    computer's copy holds, or that an older server has not confirmed, asks. A
    no in that copy still stops. With no read of the plan and prices, nothing is
    asked and no number is shown.
  - The card names the bigger sizes a default size may move up to, with their
    rates. A size the person picks stays. A rate is the full price
    (`cloudTierPriceText`): an agent's start brings no proof for the price with
    ads. So Small "uses no credits" on a paid plan, and 5 credits an hour on
    Free with ads.
  - A card a restart left open closes as "answered somewhere else" once the
    account has a newer yes or no (`watchRestored`): when its chat loads, and
    every few minutes while it is open. A click that comes first changes nothing.
  - **No** saves `linuxRefusedAt` beside the rules and removes the Linux rules,
    so an app that doesn't know the field reads "no rule" and asks, never
    "allowed". While it is set, no Linux rule counts. A yes or "Ask me" clears it.
    The server decides, never a clock (`cloudNoAfterSave`): it keeps a stamp of
    the last no (`linuxLastNoAt`), also after a later answer. A save adds a Linux
    rule only when it names that stamp, so an older window or an app that doesn't
    know the field can't bring one back; the rest of its save counts. So after a
    no, an older app can't save a new Linux yes until it is updated. A no stops
    each start that has not been approved yet, not one already on its way to the
    server. After a no an agent is
    refused with no card, until the person asks for the cloud in that chat (then
    the question may show again; their words grant nothing).
  - The answer also covers the wake of a Linux computer, with or without a lane,
    and an update of one that is asleep, because the update wakes it.
  - Closing the card saves nothing and holds the question for that root for ten
    minutes, or until the person writes there.
  - Settings › DAEX Cloud › Can agents use DAEX Cloud? changes the answer. A
    save names the list it was made from, so an older window can't undo a newer
    no. A server that doesn't keep the field answers without it. The card then
    reads the answer through a computer, and that computer's copy counts as
    unconfirmed: a yes in it starts nothing, a no in it still stops.
  - Not covered: Macs, the iPhone, limit cards, terminal and DAEX MCP callers
    and automations. A saved no refuses a DAEX MCP start or wake, and with no
    confirmed read of the answer DAEX MCP is told to try again.
- **What a Lead's computers cost** shows as one chip on its chat's status row
  (`leads/LeadCloudUseChip.tsx`), from the lists the window already holds, read
  again whenever the account is. A number the account doesn't know is left out,
  and after a failed read the chip hides until a read works again.
- **Asking first**: a Mac lane (`lane_launch`), a Mac's `wake` and
  `cloud_phone` (once per session start) ask the person through one `approve()`
  gate, in a full-auto chat too (an automation excepted). A Linux computer's `wake` is under the one
  question above; an automation wakes alone. There are no
  agent limits: credits and the plan's computers are the only caps. When nobody
  is watching (a chatless caller), DAEX declines with no card. On a cloud approval card (Mac lane, wake, or DAEX Cloud
  iPhone), the one-time start stays the default action beside `Not now`, with
  the three always-allow choices tucked behind one compact menu control: this
  agent (a scout on every machine, or this chat; child chats do not inherit),
  any agent in this project (by git repository, on all machines; a renamed
  repository keeps its rule once this computer proved the old address,
  `repositoryKeys`), or all agents
  in DAEX. Only a person's own click on the card can save an always-allow
  (agents, automations, DAEX MCP apps and CLI callers can never grant or widen
  one). Saved rules live on the account (`GET/PUT /cloud/limits`, the vault item
  `cloud-budget`; both names date from the agent limits DAEX dropped), keep
  Linux, Mac, and Cloud iPhone separate (both Mac and Cloud iPhone use 5 credits
  a minute, 4 with ads), and never apply to outside DAEX MCP apps or to a Mac
  started from a terminal. With no credits an always-allowed start is refused;
  when DAEX can't read the credits it asks on a card. The DAEX Cloud iPhone asks
  once when starting a new session or a simulator build before it (one yes covers both), and never per tap, screenshot, or follow-up
  action while that session is running. Every cloud approval card links directly
  to Settings > DAEX Cloud > Can agents use DAEX Cloud? (`#cloud-agent-limits` on
  desktop/web, `CloudAlwaysAllowedScreen` on iPhone), where every saved rule can
  be viewed and removed. Older apps that don't know `adeCloudLaneApproval` still
  render the one-time start and Decline via standard question options.
- **Older apps** still show and apply their own agent limits. `/cloud/limits`
  passes those fields through (`OLD_APP_FIELDS` in `alwaysAllow.ts`), and a
  computer sends them to the phone (`OLD_PHONE_LIMITS_FIELDS` in
  `syncRemoteCommandService.ts`), because those apps can't read the answer
  without them.
- **A chatless terminal** is refused (it cannot prove a person;
  `mayUseUserOnlyActions`).
- **DAEX MCP** with write access is an unattended agent; a new computer, resize,
  delete, move and cancel always need the person; read-only connections can
  read the account (`remoteMcpCommandPolicy.ts`, `isCloudAccountRead`).
- **The card**: one question, an impact line, one line per yes; no "No" option
  (Decline says no); no answer in 5 minutes is no; a card closed by a stopped turn
  tells the agent nothing was done (`queueAgentNote`).

**How it runs.** The brain runs it through the server launcher
(`cloudLaneLaunchService.ts`); the CLI polls `cloud.lane_launch_status` every
2 s. The launch id is printed first; the same `--launch-id` answers or retries
that launch. `daex chat launch-status|launch-cancel <id> --machine cloud`. A
computer a brain makes itself joins with a device sign-in whose link goes to the
chat and as a push to the person's phones.

### The setup card is one code on the desktop and the web

Both open the thread at once with `LaneSetupCard`, fed by `chatLaunchStore`
through `window.ade.chatLaunch`. Only the host behind it differs:

| Launch | Host |
| --- | --- |
| Sent from the desktop app | Its main process, `cloudLaneLaunchService.ts` |
| Sent from a browser tab, or found by one | The tab, `shared/cloudChatLaunchHost.ts` (its browser parts: `renderer/webclient/adapter/cloudChatLaunches.ts`) |
| Found by the desktop app: sent on the web, a phone, by an agent or on another computer | Its main process, `foundCloudLaunches.ts`, with the same `shared/cloudChatLaunchHost.ts` |

The words, the rows and the hand-off to the computer's brain are shared
(`shared/cloudLaunchCard.ts`).

- **The desktop looks for other devices' launches** when a window lists a
  project's launches, when the app gets the focus again, and when the account's
  project list changes (the new computer adds its copy there), at most every
  10 s. Known limit: with the app in front all the time, a launch shows once its
  computer has the repository, and one that failed before that shows at the next
  focus. The list itself never waits for the account server: what is found comes
  as events. A found launch connects in the background, so it wakes no computer.
- **A failed setup can be skipped.** The server's record says that the lane is
  there and only its setup failed (`cloudLaunchSetupFailed`), so the web, and
  the desktop for a found launch, offer **Start anyway**. Nothing reaches the
  computer until that press: it wakes the computer, takes its launch and starts
  the agent. **Retry** before a hand-off begins again on a new computer.
- **Nothing of one account stays for the next.** The desktop compares the
  signed-in user before each list, call and read of found launches, so a
  sign-out in a terminal counts too.
- **A saved connection goes only with its computer.** A cancel or a Retry can
  keep a computer someone used. The desktop forgets its connection after it read
  that the account no longer has that computer.

- **`running` is not "over".** The server's record says it from the moment the
  computer starts the lane, some time before it names the chat (`sessionId`).
  A client reads on until the launch is `done`, `failed` or `cancelled`, or the
  computer's brain has it. A tab that stopped at `running` left its card on
  "Starting the agent" for good.
- **A launch goes on with the tab closed.** Another tab or browser finds it in
  `GET /cloud/launches?active=1` when it opens a project of that repository. A
  found launch connects in the background and never takes the place of the
  computer the person is on.
- **Messages before the chat.** On the web, plain words go to the server, which
  sends them with no tab open. One with files or issues waits in the tab for the
  computer, so it is lost if the tab closes first.

### A new lane with no computer of your own (the server launcher)

Every new cloud lane starts through the server (`launches.ts`); the web, phone
and cloud automations send it with no computer. Routes:
[`apps/account-directory/README.md`](../../../apps/account-directory/README.md#launches-from-the-web-and-the-phone).

- **Files** first: `PUT /cloud/launches/:id/files/:fileId` (<=10, 25 MB each; 300
  drafts / 2 GB per account, else 429 `uploads_full`).
- **Start**: `POST /cloud/launches`; the launch id is the create's request id, so
  it never makes two computers. It answers once the computer is made, and the
  server gives its provider's create up to 5 minutes, so clients wait 6
  (`CLOUD_LAUNCH_START_TIMEOUT_MS`; the phone the same): a client that gave up
  at 120 s asked again into `create_in_progress` while that create still ran.
  The desktop's retries of a start that failed run for 6 minutes from that
  failure. Each stage's time is logged: the server's `cloud.launch_started`
  (`createMs`, `msSinceStart`), `cloud.launch_joined`, `cloud.launch_stage_done`
  and `cloud.launch_finished` (`msSinceStart`), the brain's
  `cloud_boot_launch.clone_done` (`ms`), the desktop's
  `cloud_lane_launch.stage_done` (`durationMs`); ids, stage names and times
  only. Kinds `chat` or `lane` (a CLI goes as `lane` with
  `cli`). `lane.color` is the first palette color no listed lane uses.
  `project: { accountProjectId }` lets a caller with no computer start one.
  The app's own launch args ride as `launch` (`cloudLaunchAppArgs`,
  `shared/cloudLaneLaunch.ts`; the phone builds the same): each provider's own
  mode, Copilot's tiers, plan mode, a preset, the issues. Over
  `CLOUD_LAUNCH_MAX_ARGS_BYTES` they get lighter in one order: the display
  text, then the issues' longest texts cut (never under 256 characters, ending
  `[Cut to fit the size limit.]`), then the attachments. Settings that are over
  on their own refuse the start before a computer is made
  (`CLOUD_LAUNCH_TOO_BIG_MESSAGE`).
- **Git access** is checked before creation. DAEX origins require an active
  repository on the account. Private GitHub origins require vault or App
  access (`git_credential_missing`, `github_app_not_installed`).
- **Join**: the computer's env carries `ADE_LAUNCH_ID` and a one-time
  `ADE_LAUNCH_JOIN` code (HMAC under `CLOUD_LAUNCH_JOIN_KEY`, valid 30 minutes);
  `cloudBootLaunch.ts` / `cloudBootJoin.ts` call `POST /cloud/launches/:id/join`
  and complete the returned Clerk ticket with no browser
  (`approveSignInLinkDirectly`, retrying transient 5xx/429/408/network errors on
  each step), headless Chromium as fallback, and automatic rejoin retries on
  transient failure (collecting a late-approved session on `409 join_used`)
  before ever reporting `needs_approval`. When `needs_approval` does occur on a
  desktop launch, `cloudLaneComputerStages.ts` / `cloudLaunchDesktopApproval.ts`
  approve the code silently through `/device/approve` and the hidden ticket
  window (`openCloudApprovalWindow`), bound to the launch's owning account and
  probing `GET /device/approve` before retrying ambiguous transport failures,
  falling back to an inline confirmation banner only when the ticket path is
  unavailable. The join
  first notes the address it came from, so Clerk's new-device email is not sent
  for the computer's own sign-in (`apps/account-directory/src/newDeviceEmail.ts`:
  the account server sends that email itself).
- **Run**: the computer reads the facts, clones with its own Git sign-in,
  prefetches the agent's tool, and runs `chat.startLaunch` with the same ids,
  posting stage changes (`PUT .../stages`). Its args are the app's own `launch`
  with the facts on top (`launchPayloadOf`), checked by `chatLaunchArgs.ts`,
  which keeps a provider's own mode or tier only when it is a listed value.
  The facts' access word (`chat.permissions`) is built from every access field
  (`launchPermissionWord`), not `permissionMode` alone; its fallback `default`
  never replaces a provider's own access fields in the app's `launch` (an older
  app sent it for Claude's full access, and the chat started asking). A provider that needs a sign-in there
  reports `waiting_for_sign_in`. Sign-in and setup can run in parallel. The
  computer waits **15 minutes on Linux** or **10 minutes on Mac**. The separate
  45-minute server timeout covers a computer that stops reporting.
- **Sign-in charges** (`signInWait.ts`). An account gets three uncharged waits
  per UTC day on computers that use credits. Cancelling or timing out without
  using the computer consumes one. When the launch succeeds the full wait is
  charged and does not count toward the three. Using the computer during a
  wait starts the meter from that point. The private sign-in terminal alone
  does not count as use. After the daily limit, the step shows that the
  computer uses credits while waiting.
- **The sign-in step's free way out**: on each read the server adds
  `signIn.freeModel`, the model **Start with ... instead** moves the chat to, and
  the clients show its `label` as sent. It is the first DAEX Free Model while
  they reach the account, else OpenCode Zen's free model; none for a launch
  that continues a saved chat, a chat already on a free model, or when the
  account can't be read. `POST /cloud/launches/:id/free-model` asks the same
  gate: DAEX Free Models when they can take the chat (409
  `free_models_consent` while there is no answer yet: the client asks, then
  calls again), Zen's model when they can't or the account said no to them.
  `modelId` in the body is the model the button named: the chat starts on that
  one or the call is refused, whatever the account's state became since.
  The first message, its files and its id
  stay, the computer stays, `chat.switchedFrom` keeps the first choice (a Retry
  that sends it again keeps the move), it runs once per launch, and an outside
  agent (`origin: "mcp"`) is refused. The computer starts the chat on the new
  model on its next read (`cloudLaunchSignInWait.ts`, any free model). Zen is
  offered and taken only for a client that sends `?zenFreeModel=1`
  (`CLOUD_LAUNCH_ZEN_QUERY`) on its launch calls; any other client gets the
  DAEX Free Model or nothing, also after a no (the move then answers
  `free_models_consent`), and `free_models_unavailable` from the move when
  they can't take the chat.
- **A failed launch's computer**: a launch that never joined or never finished
  its sign-in loses its computer at the next tick, and a Retry deletes the old
  computer before it makes a new one. The exception is a computer the person
  used before the chat started (`launchComputerUse.ts`): a terminal or work
  named by its brain (`/use`, the activity report), another chat's copy or ad
  proof on it, an outside agent's message, an automation run, or a command that an
  app ran there (`/exec`), also before it joined, and also one sent with
  `onlyIfRunning`. No command runs before that use is written (503 when it can't
  be) or while a delete holds the computer (409). The server
  keeps such a computer, and a Retry makes the new one beside it, within the
  computer limit. The launch record's `computerInUse` says so (on the active
  list too). A cancel keeps such a computer as well: the launch ends, and the
  answer names the kept computer (`keptComputerId`) and says so in its error.
  It deletes the computer only with `?deleteComputer=1`, which a client sends
  after the person saw that warning and said yes (`&computer=` names the
  computer they saw; another one is kept): the setup card,
  `daex chat launch-cancel --machine cloud --delete-computer`
  (the person only), and `daex cloud jobs cancel`, whose approval shows it.
  Every other cancel sends none, and the desktop's own delete after a server
  cancel skips a kept computer. A failed launch can have a computer that sleeps
  by now. A cancel does not wake it: when it does not answer, or no longer has
  the launch, the server alone decides. A Retry and "Start anyway" wake it. A brain that restarts during a sign-in wait
  reports "joined" before its new wait: that is the same wait (its step and
  its end stay, nothing is charged); only the sign-in stage done, or
  "running", "done" or "failed", ends it. A failed launch with a kept computer reads its
  error with "Your computer is still there with your work." added (the sign-in
  timeout: "...Start the chat again to get a new sign-in page."), worded on the
  server's record, so every screen says the same. The stored error stays as
  it was for the sweeps. A launch the server says is cancelled, from any
  screen, ends as a cancel on the desktop too, never a failure with a Retry.
  For a Linux Claude or Codex subscription CLI that times out before its
  terminal starts, the server directs the person to Work. A restart during
  sign-in can also leave a recoverable launch. The brain checks that the
  account still expects that sign-in on the same used computer and lane,
  setup finished and no agent or session started. It reports an interrupted
  sign-in. The server checks eligibility again and keeps the computer.
  Deploy the account directory before the updated brain.

  An eligible launch stays visible until its original seven-day expiry.
  Opening it does not wake the computer. **Wake and sign in** reconnects
  after confirmation. **Continue in CLI** requires the original launch,
  lane and computer. After a repository rename the account must establish
  that both addresses belong to the same project. An ambiguous checkout
  blocks recovery. The host checks the saved prompt and subscription, then
  claims the unstarted launch once. Ordinary Retry cannot allocate another
  computer for it.

  The account directory records the host's random `x-ade-cli-claim` value
  with the claim. Stage reports normally carry the claim revision. If the
  claim reply is lost before the CLI starts, only the winning attempt can
  report failure with its claim ID and revision zero, while the same launch
  is still running without a session. The host retries the failure report
  only. If the report never lands, the launch can still appear to be running.
  Never infer permission to replay a prompt from that status.
  On the computer itself, a refused stage report makes its brain read the
  launch once; only a clear `cancelled` stops the start there. A finished lane
  stays with its branch and files, and so does its chat; its first message is
  not sent. A saved chat to continue is not restored after a cancel.
  The first message waits (3 seconds at most) for the server's answer to the
  report that the agent starts. The server takes that report or a cancel, never
  both, so a cancel in the middle of a long stage stops the agent too.
- **A launch whose computer goes away** (`endLaunchOfComputerStatement`): a chat
  or lane launch is `cancelled` when its agent had started (its agent stage is
  `done` or `warning`; a setup step still in the background fails nothing), or
  when the person deleted the lane or its project, or archived the lane, also if it had failed. Any
  other one is `failed`: a move, a cleanup or a lost computer is not a delete by
  the person. A Retry makes a new computer only while the agent stage has not
  begun, so no prompt runs twice. The record's `computerDeleted` marks all of
  these; `computerDeletedBy` says who deleted the lane's last computer. Rows saved as failed before this rule read by it too (`recordOf`).
  Only an answer of the server ends a launch in the apps (`cloudLaunchVerdict` in
  `cloudLaunchCard.ts`). No answer, a computer that a list does not name, or a
  computer that nobody finds for ten minutes leaves it as it is, with the title
  "Checking the lane…"; the app goes on reading the server and wakes no computer.
  A computer that misses a read ends a launch only when the server says `done` and
  no message waits in the app. A computer keeps a finished launch for ten minutes.
  When it answers that it has none, the app keeps the messages that wait and their
  files, asks the server, and after `done` sends them to the chat
  (`brainDropped` in `cloudLaneLaunchService.ts`). The app notes each message
  before it goes out (`triedMessageIds`). One that got no answer is never sent
  twice there: when the newest rows of the chat show it, it is done; if not, it
  stays with "Check the chat, and send it again if it isn't there." until the
  person writes on. An answer about another computer means that a
  Retry elsewhere moved it: the app follows that one, and an answer of the
  earlier computer that comes later changes nothing (each try has its own
  token). Each launch that an app saved as failed is read once at start; one that
  the server still runs goes on, and is only read, so its prompt never goes out
  again. A Retry asks the server first, on every client
  (`cloudLaunchRetryRoute`, on the iPhone in `CloudLaunchContract.swift`): it has
  none when the agent stage had begun, also on a computer that is there, when the
  lane was deleted, or when the server does not know the launch. When the launch
  goes on already, the app follows it and sends nothing. A quiet end has the
  title "This lane was deleted" and leaves the lists. A chat launch that ended
  with its computer always says to check the chat, also when its agent had
  started; a plain cancel does not. A parent agent hears once about a child that
  had not reported (`cloudLaunchParents.ts`), however long ago its last word was:
  its lane was deleted, or its computer is gone. The child owes that report until
  it is saved: when the queue is full or the write fails, the check of each five
  minutes tries again, also after a restart. A failed launch says "failed" in
  its row and never "needs you".
- **Deleted Lead/Scout parent cleanup:** Deleting a Scout or project CTO — including a
  single Scout/CTO chat via `deleteSession`, except for cross-machine moved-away copies
  (`shouldCancelProvisioningOnOwnDelete`) — calls `cancelProvisioningForDeletedParents`
  (`crossScopeChats.ts`) to cancel any still-provisioning Cloud launches while leaving
  started project chats alone. A non-cascade delete with `keepSubagents: true` (for non-moved
  parents) instead prunes only the parent's host-level mirrored cards
  (`pruneMirroredCardsForDeletedParents`) and tombstones the deleted parent in
  `deletedParents` (persisted to `<stateDir>/deleted-parents.json`, bounded to 1,024
  entries / 30 days via `lockedSave` with last-writer-wins `clearedAt` markers so
  tombstones and heals converge across sibling brains and survive restarts) so stale
  remote heartbeats or local card re-opens cannot revive `activeMirroredCards`
  (clearing both in memory and on disk via `clearDeletedParent` when the chat is
  reopened under its own id, confirmed live in a booted scope, or accepts a completion
  delivery without a newer delete, while returning `"pending"` if an unbooted scope
  still holds its transcript on disk), leaving
  remote child records and Cloud provisioning alone.
- **A Mac counts as used from its first report** (it is signed in then), in that
  report's own write: its screen and apps go past its brain, so nothing could
  say later that nobody used it. No sweep and no Retry deletes it. One that
  nobody needs stops by itself (no credits) and goes with the idle cleanup. A
  Mac that never signed in is deleted, as before.
- A Mac's brain also sends `/use` every few minutes while it is busy, and the
  server runs an empty command on it at most every 25 minutes (`touchMac`), so
  NoMac does not stop it. A `busy` report alone keeps the sign-in wait free.
  A chat, a regular terminal or a person using the live screen starts billing.
- Messages sent before the chat exists queue on the server (`launchMessages.ts`).
- Continue launches: see
  [Continue a chat whose computer is gone](#continue-a-chat-whose-computer-is-gone-fork-continue).

### Automations whose home is DAEX Cloud

The server keeps the rule (`cloud_automations`, `automations.ts`) and watches its
trigger: schedules in the rule's IANA zone, webhooks forwarded by the relay and
signed per hook. Each run is a server launch; one at a
time per rule; a storm pauses the rule. When the chat ends, the cron saves chats
and backups and deletes the computer, keeping the lane. A run that cannot start
fails before anything is made and the person hears by push (and at most one
email a day per rule). See [automations](../automations/README.md).

### A scout's computer

A [scout](../bots/README.md) whose home is DAEX Cloud has its own
computer, Small unless the person picked another size (`sizeId`), on every plan
including Free (Free pays for unattended time from its
credits by the normal price rules). `POST /cloud/launches` with
`kind: "bot"`, `bot: { botId }` makes it: no repository, lane or chat. One
live computer per scout (409 `bot_has_computer`, `botComputers.ts`); it counts
toward the plan's computer limit like any other. A CTO home computer made
before scouts is read as that project's CTO scout from its metadata.

- **Reading never wakes it.** Screens read a resting scout from the account:
  `GET /cloud/bots/:id/copy` (its memory and story, vault kind `cto_copy`,
  key `bot.<id>`) and the saved chat. A DAEX Cloud scout is never drawn
  asleep or offline.
- **Doing wakes it.** A send, an ask or a run wakes it; a plain-text send to a
  resting scout is queued (`BotQueuedSend`) like any queued message.
- **A scout's ask is never a person's act.** A queued message with
  `origin: "bot"` makes no proof, opens no ad window and resets no meter.
  Daily bounds per account: `bot_queue_asks` 2,000, `event_filter_checks`
  20,000, `bot_reads` 60 a minute.
- **Event wakes** carry the scout's filters, checked on the server first
  ([Event filters before a wake](../automations/README.md#event-filters-before-a-wake)).
  A cloud scout takes no signed webhooks.

### A move takes its scouts along

A server-run move between Standard and Full (`moves.ts`) takes every scout whose
home is the old computer: its own (`cloud_bot_computers`, whose `launched` the
new computer keeps), a CTO home from before scouts (`ade_cto_home`), one the
person moved onto a lane's computer, and one made on the computer itself
(`daex scouts create --home this`), whose home names only its device. `make`
asks the push relay which live scouts have their home there (`scoutFacts.ts`);
no answer starts no move.

- **Who may start it.** Both computers' DAEX must report the `scout_move`
  feature (409 `computer_needs_update`; the new one's is read before anything on
  the old one stops). A start of the scout's computer and a move of it never run
  together: whichever comes second gets 409 `computer_busy`. An app that runs
  the move itself (`moveFromInstanceId`) still gets 409 `bot_move_unsupported`,
  also for a lane's computer that a scout was moved onto (503 while the account
  can't say).
- **The chats' save** never starts beside the making of the new computer, as it
  does for other moves: it stops running turns, so the new DAEX must first have
  said that it can take a scout.
- **What goes** besides the home folder: `bots/` (the scouts' database with
  chats, routines and triggers, their memory, workspaces, `texting.json`,
  `bot-asks.json`) and each scout's browser profile without its caches. **What
  never goes:** the old computer's claim (`cloud-home-*.json`), its sync id,
  sockets, locks, holds, marks and DAEX sign-in. The `fit` step counts exactly
  the paths that are packed, and leaves out by whole path only: a scout's own
  `yarn.lock` or a folder it named `Cache` goes along.
- **Whole databases.** The old computer's DAEX is held down (`brain.paused`) and
  waited for, 10 seconds at most, before anything is packed. The new one's is
  held down while the files land and starts once they are all in.
- **The handoff** (`daex cloud adopt-scouts`, `cloudScoutHandoff.ts`; an agent, a
  connected app and another computer can't run it, and it does nothing on a
  computer no move brought scouts to) runs on the new computer before the old one
  is deleted. It checks the database, each scout's memory and its chat, registers the events
  that wake the new computer (the person's texts too), and only then writes the
  scouts' homes, with the new computer's size, in one upload the account confirms.
  A project that doesn't open there doesn't hold back the wakes of the others. A
  part of a scout's memory that its account copy has and the new computer lacks
  comes from that copy. A scout the person deleted or
  moved elsewhere meanwhile stays as they put it, and one they moved onto the old
  computer during the check makes it run again. A run that stopped after it wrote
  the homes left a note of those scouts (`cloud-moved-from.json`), so the next one
  hosts them. Held messages are handed over
  after it, and `delete_source` runs only when the account names no live scout on
  the old computer. When the account can't be read for 15 minutes, both computers
  stay and the move says so.
- **A scout moved onto the old computer once its copy began** never ran there.
  `delete_source` looks before each try to delete, and the new computer takes it
  over from its account copy, with its conversation from where it lived before.
  If the new one can't, the old one stays and the move says so. That scout's
  messages then go to the old computer, the lane's to the new one
  (`queueComputerOf`).
- **Undo.** Files that aren't whole, or a handoff that doesn't end, undo the
  move: homes never change before the check, and ones that did are taken back by
  the old computer, which still has every file, before the new one is deleted.
  The new one's DAEX is stopped first, with any handoff still running or asked
  for there, so no home is written after the account was read. An undo that can't
  take them back keeps both computers and says so, also when the account doesn't
  say which one has the scouts, or the new one couldn't be stopped: both then stay
  the scout's computers. Until the undo knows which computer has the scouts (`scoutsOn`), or while the old computer
  is gone and the new one isn't ready, their messages wait (`undoHolds`); an undo
  of a plain lane move holds none, as the old computer works on.
- **The old computer is gone** mid-copy: the new one takes the scouts over with
  what arrived whole, and the rest from each scout's account copy
  (`--source-gone`), its projects first. The ask also stays on its disk
  (`$ADE_HOME/cloud/scouts-to-take.json`): when the server stops asking after an
  hour, its DAEX goes on by itself, also after a restart, until the scouts live
  there, after 1, 5 and then every 15 minutes. It first asks the account whether
  the old computer is gone: one that is there keeps its scouts, and the ask is
  dropped after a day. **It can't be deleted:** it is no longer the scout's
  computer (`cloud_bot_computers.unlinked_at`; the row stays, or the provider's
  metadata would link it again), so nothing starts it as one, and its DAEX refuses
  to host a scout whose home is elsewhere.
- **After a server rollback** an older server doesn't know the steps of such a
  move (their names start with `scouts_`) and undoes it.

Other account routes: `POST /cloud/instances/:id/sign-in` (the computer's own
DAEX sign-in, again), `POST /cloud/instances/:id/sign-ins` (remote provider
sign-in, `CLOUD_REMOTE_SIGN_IN`), `POST /cloud/projects/computers/delete` (a
project's computers, through the delete gate). The typed client is
`apps/desktop/src/shared/cloudApiClient.ts`; `/cloud/*` answers a browser only on
`WEB_CLIENT_ORIGIN`.

### The life of a lane's computer

Account-level calls (`cloudLaneLife.ts`, `cloudLaneAccount.ts`), by computer id,
never a pin.

- **Work check** (`daex cloud push-work --check --json`, `work-state`): lanes with
  uncommitted changes or commits no remote has (after one `git fetch --all
  --prune`). A failed read is `failed`, never `clean`; `github_refused` /
  `github_unreachable` say what GitHub did. A resting computer that saved its
  lanes is checked from its backups with no wake.
- **Secrets stop a push** (`cloudPushSecretCheck.ts`). Before push-work commits,
  it reads what it would send: the lane's changes (staged into a copy of the
  index) and every commit no remote has, then the commit again after its hooks.
  An added line holding one of the project's DAEX secrets (8+ characters, plain
  or base64/base64url/URL-encoded), a token with a known shape (GitHub, AWS, a
  private key, Stripe, Slack, Anthropic, OpenAI, Google, npm), or an added key
  file (`.env`, `.env.local` but not `.env.example`, `id_rsa`, `.netrc`, a
  `.p12`) stops the lane: nothing is pushed or committed. The lane reads
  `failed` with `reason: "secret_found"` and up to 5 `secretFiles`; a free
  keeps the computer, as a refusal. A read that can't finish (30 s, 64 MB) keeps
  the work too. Split, encrypted or binary secrets and shapeless passwords are
  not caught.
- **Delete lane / delete computer**: deleting a computer (`DELETE /cloud/instances/:id`,
  `cloud.delete`, and `cloud.lane_delete`, after a work check when deleting a lane)
  removes the computer along with its saved chats, CLI/shell copies, fork capsules,
  queued messages, and Git summaries (for a DAEX Cloud Mac whose drive delete waits
  on NoMac, those saved copies are removed immediately while backups and `@` menus
  leave at the sweep). Only `keepLane` (freeing the computer while keeping the lane)
  or explicit `keepChats: true` ("Keep its chats"; refused from an agent in
  `cloud.lane_delete`) keeps the saved chats readable.
- **A deleted computer looks like a sleeping one**
  (`cloudLanesWithoutComputer.tsx`): when its lane or chats were kept, the lane
  stays a normal row with a "Computer deleted" mark (machine id
  `ade-cloud-deleted`, which nothing routes to); right-clicking its Work lane
  header opens a menu with **Open in Lanes** and **Delete lane**, and the next
  message makes a new computer (optional size chip) and continues the chat.
  Lane links to a kept lane open its kept page (desktop: Settings > DAEX Cloud
  with the row selected).
- **Move this lane to** one of the person's computers (`components/laneMove/`,
  iOS `LaneMoveSheet`): awake -> a batch move, then the computer is deleted after
  the source proves nothing changed (`chat.crossMachineBatchSourceChanged`:
  every lane of every project, and no agent at work; new work is refused from
  before that read until the delete, `readComputerWorkForDelete`). Which busy
  reasons count as work there is one table, `MOVE_DELETE_WAITS_FOR`
  (`cloudKeepAwake.ts`): a new hold's name picks its side, and an unknown one
  counts as work. The moved lane counts too: a file edited inside a submodule,
  a commit on its branch, files set aside, or a lane that could not be read.
  The computer takes work again 5 minutes after the check
  (`CLOUD_MOVE_DELETE_FREEZE_MS`), so the app deletes only on an answer under
  4 minutes old and else asks again (`checkSource`, `onlyBefore`; iOS
  `LaneMoveRuns.checkSource`). Only the saved copies of the chats that moved
  are deleted (`onlyChats`), on the desktop and on the web;
  asleep with every lane saved -> no wake: the destination deletes the computer
  with `keepLane: { onlyIfSaved: true }` and restores from the backup and saved
  copies (`keptLaneRestore.ts`); not saved -> **Wake and move**; deleted -> the
  kept-lane restore. Actions `cloud.kept_lane_move_preview` / `kept_lane_move` /
  `kept_lane_move_status` go to the destination's pin. DAEX Cloud is never a
  destination.
- **Delete after a check of the saved copy**: when the work check of a
  resting computer read its backups (`checkedBy: "backups"`, with the
  instance's `backups.restedAt`), the lane delete on desktop and web (the
  dialog and `cloud.lane_delete`) sends that stamp back as `onlyIfRestedAt`.
  The phone's Delete lane sheet reads the computer once as it opens (no
  wake): its warning shows that read's work, Delete waits for the read, and
  it sends that read's stamp the same way.
  The server deletes only while the computer still rests from that same
  rest, read again under the claim (`passDeleteGate`); a start since, from
  any device, refuses it with `409 work_changed` or `computer_awake`, nothing
  is deleted, and the person checks again (a notice, not a failure).
- **Keep the lane on a fresh computer**: push first, then the server deletes the
  computer with `keepLane` (`cloud_lanes_without_computer`).
- **A message to a chat whose computer is gone** (`chatMessages.ts`
  `sendThroughLaunch`) makes the lane's last size again for an app that sends
  `X-ADE-Pricing: 3`: Small, Medium, Large, X-Large or a Mac, from its
  `cloud_lanes_without_computer` row or its former computer's row. The lane
  list and the project overview's `withoutComputer` carry it as `sizeId`, so
  the size chip shows it before the send. A size the app names wins (on
  Linux, also for a Mac lane). One that can't start now (credits, the
  computer limit) is refused as a new start of it is, and the message is not
  kept: no other size is made. A Mac lane the Mac switch no longer reaches
  reads and starts as the plain lane it shows (Medium). The setup-memory rule
  still moves a Small up. An older app keeps Small, or bigger if the project
  needs it, and a Mac lane its Mac.
- **Size change**: a resize in place when the kind stays, else a move; it starts
  when the agent is idle or now (`prepare-stop`). While it runs, the lane's chat
  sends through the account queue (files and comments wait in the box), shows one
  slim job bar above the prompt (`CloudLaneChatStatus`), and Cancel works until
  the copy starts.
  - One at a time. While a computer moves (either end) or is part of any server
    job, a resize, a disk grow and an update, the computer's own too, answer 409
    `computer_busy` (`computerJobBusy`): each would restart it in the middle of
    the copy. A grow and a size change both claim the computer
    (`disk_reserved_at`) in one write under the same rule (`notInJobSql`), and a
    move is recorded only while no such claim is there, so whichever comes first
    wins. One resize runs at a time: a second one, or one on a computer a delete
    holds, answers 409. One that ended with no answer from the provider
    (`resize_unanswered` in `cloud_power_log`) can be tried again at once; its
    claim ends once the provider's list shows it done, or after 10 minutes
    (`cron.ts`), also when the list shows no disk. The one that went over it keeps its own claim until its own
    answer, also when the first one lands late. A move, a copy and Free computer
    in turn don't start on a computer in a job, being updated or rolled back
    (409 `update_in_progress`), resized or held by a delete (`moveCollision`, and
    again in the write that starts it, `jobMayStartSql`).
  - An update and a resize never run on one computer at once: a resize waits for
    the update's boot report or its rollback's (409 `update_in_progress`), and an
    update waits for the resize and for a delete that began (`startCloudUpdate`,
    `jobStartRefusal`). A failed update rolls back only once no job, resize or
    delete works on the computer.
  - A move that waits for the agents (`wait_idle`, up to a day) still lets the
    computer grow its disk, and makes nothing until that grow is over. A wake
    during any move or job never updates the computer first (`startCloudUpdate`).
  - From then on, a person's Delete of either end of a server's move or copy, and
    a Sleep or Stop of either end of its move, answer the same 409
    (`serverJobHolds`), also while a failed move's undo still runs: the files may
    be half on each. The computer's own idle sleep, the idle cleanup, a
    cheaper plan's pick and the end of an automation's run wait for the job too,
    and for a resize, an update and an app's own move (`cleanupBusy`,
    `claimComputerDelete`'s `waits`); a project's delete keeps such a computer and
    says why. A person's own Delete goes over those three. Every delete claims the
    computer in the write that checks this (`claimComputerDelete`,
    `idle_deleting_at`) and gives it back when the provider refuses, so a move
    and a delete never run on one computer at once, nor two deletes (409
    `computer_deleting`, "This lane is being deleted."). A delete whose request was
    cut off is finished or ended by the minute cron after 10 minutes (`cloud/deleteAsks.ts`);
    any other claim whose holder died counts for nothing after 20
    (`deleteClaimCutoff`), and the computer reads as its own status again. When the
    provider deleted the computer but its row couldn't be closed
    (`ComputerCloseError`), the claim and the lane's keep mark stay: the next tick
    finds the computer gone, closes the row and keeps the lane. The
    move is over once it ends, also when its old computer stays: the new one can be resized, updated
    or moved again at once (`notMovingSql`).
  - A move to a size whose disk is smaller than the computer's goes by what it
    copies, not by the disk (`moveFit.ts`): the files its last usage report
    counted, less Docker's, Playwright's browsers and DAEX's own, plus 4 GB, must fit the new size's
    maximum. No report from its last time awake, or no room, refuses with the
    numbers, the sizes that fit and Clear caches. The desktop and web size picker says
    the same before the click (`shared/cloudMoveFit.ts`). The report can be old, so after
    the wake, before any chat stops, the `fit` step measures the files that would
    be copied and the free disk of the new computer; no room there undoes the
    move: the new computer goes and the old one stays as it was, awake. The size
    it then names is always bigger than the one that had no room.
  - A computer that is a scout's home takes the scout along
    ([A move takes its scouts along](#a-move-takes-its-scouts-along)).
  - Docker images, containers and volumes, and files outside the home folder,
    aren't copied (`MOVE_LEFT_BEHIND`, `computerCommands.ts`). A move from a full
    computer to a standard one says so when it is refused and when it is done; the
    change card says it before every move (`tierChangeMoveLoses`), with what a
    standard computer can't run (`tierChangeCantRun`), and asks a second time
    before a move starts, whoever asked for it.
  - The old computer goes only after the copy is checked (`moveCopyProblem`): both
    ends count what they packed and unpacked, and a file that couldn't be read,
    or a count that differs, fails the move and keeps the old computer. If the old
    one is gone by then (deleted at the provider, say), a failed
    move keeps the new one with what arrived, and says so (`keepTarget`); one no
    file reached goes too. While the provider can't say whether the old one is
    there, or a delete of it is still on its way, nothing is deleted and the undo
    asks again; the old one's DAEX runs again meanwhile. An undo that never gets
    an answer (about an hour) leaves both computers, free of the move, and says so
    (`undoGaveUp`). A new one gone mid-copy ends the move at once.
  - Only the old computer uses credits while both run: the new one's time is free
    until the old one is gone, or for 3 hours at most (`MOVE_FREE_MAX_MS`). That
    holds for the first 3 computers an account's moves make in a UTC day
    (`FREE_MOVES_PER_DAY`; a move that still waits takes no place); a later one
    runs the same and charges both. A move an app runs itself
    (`moveFromInstanceId`) charges both from the start.
  - An undone move deletes its new computer. While the provider refuses that delete
    the computer is stopped, gone from every list and free, and the minute sweep
    tries again until it goes (`owedDeletes.ts`, as for a cancelled start).
- **A failed move that kept its new computer** (`keepTarget`: the old one is
  gone) offers **Open the new computer** in place of Retry
  (`openKeptMoveTarget`): it connects that computer and opens the lane there, or
  opens Settings › DAEX Cloud when this app doesn't know it. An agent's answered
  request card keeps that in its `tier_request_kept_target` row, so no app offers
  Retry on it later. The server says
  `failed` before its undo ends, and only that end says which computer the lane is
  on, so until then the change still runs for the card and the asking chat
  (`cloudMoveStillUndoing`).
- **The app only follows a server's move.** The server deletes the old computer, or
  the new one when it undoes the move; the app never deletes either. Quitting the
  app cancels nothing: only the person's Cancel does (`CLOUD_STOP_FOLLOWING`). After a
  relaunch it reads the move by its id and goes on from what the server says. A move
  the server undid leaves the job on the old computer, and Retry starts a new move
  from it, with a new save and the same wait for the agent (`cloudLaneLife.ts`,
  `CloudMoveUndone`, `onStartAgain`). One the server no longer knows
  ends as failed. DAEX on the web tells the asking chat of a move that ended with no tab
  open once, when the next one lists it (`createWebToldEnds`).
- **An agent asks**: `daex cloud resize --request --memory 16 --reason "..."`
  (`--type`, `--shape` and `--size` work too; `cloud.tier_request`) posts a card; the person answers above the prompt box;
  answers go to the chat's own machine by its pin (`cloud.tier_request_answer`,
  user-only). The layer that runs the change (this app, or DAEX on the web) tells
  the chat the yes while the change waits for an idle agent, and then the end, with
  retries (`tellRequestingChat`, `createTierRequestTelling`). The card says "told"
  only after the chat took the message. An unwatched agent cannot resize.
  A chat keeps one open card per computer (`cloudTierRequestActions.ts`): asked
  again for the same size, the open card takes the new reason; for another size, a
  new card replaces it. The first answer closes the chat's other open cards about
  that computer. A no, or a yes whose change hasn't ended, stands for a repeat of
  that size for a day or until the person writes in the chat: the agent gets that
  answer and no card is posted.
  The card's size rows hold the exact size: a tier, or a size's own id
  (`vm-2x8`), which an app that knows only the four tiers refuses.

### Lanes, chats and saved work from the CLI

`cloudLaneVerbs.ts`: `daex cloud lanes` (every lane once, on a computer or
`computer_deleted`; `--stale`), `chats`, `sessions`, `backups`, `jobs`,
`project`. Reads wake nothing and work from any folder. Writes (`lane_delete`,
`lane_free`, `saved_chat_delete`, `session_delete`, `backup_forget`,
`job_cancel`, `lane_start`) ask with a card; `lane_keep` needs none. A name two
lanes share is refused with their ids.

## Guidance for agents

One text: `apps/desktop/resources/agent-skills/daex-cloud/SKILL.md`, loaded as the
`daex-cloud` skill and served by DAEX MCP as the `daex-cloud` prompt, shown only
to accounts with access (`setAdeCloudSkillVisible`). It holds no rates; agents
read them from the status.

## The machine template

`infra/ade-cloud/` builds the image. It sets `ADE_HOST_INSTANCE_ID=cloud:<host>`
and `ADE_CLOUD_INSTANCE_ID` (the only variables DAEX reads to know it is on a
cloud computer). Each release builds, tests on a real computer and promotes the
channel's image only on a pass (`.github/workflows/cloud-template.yml`,
`infra/ade-cloud/promote-template.mjs`). `/home/node` is the billed disk; pinned
agents are baked into `/opt/ade-tools`; others download into
`/var/cache/ade/tools` (~7 GB budget). See
[agent tools cache](../onboarding-and-settings/agent-tools-cache.md#cache-layout-on-disk).

## Updates

Cloud computers update themselves (image and DAEX) on wake when resting
(`reason: "wake"`, `wakeOrUpdateComputer` in `routes.ts`) and when idle
(`reason: "idle"`, `GET /cloud/instances/:id/update-check` before sleeping in
the keep-awake loop). Only a tested image (`auto_update_<channel>`) is used
automatically; a computer follows the track of the app that made it.
A computer that a chat's timer always keeps awake reaches neither of the two, so
the server gives it the idle update (`updateKeptAwakeByTimer` in `cron.ts`): after
6 hours awake with no agent at work, when the computer itself says that only a
timer keeps it awake and no question waits for the person. A person's use, a queued
message, a move or a disk that grows puts it off. The update's free minutes of a day
are written before that day's reconcile (`recordPastFreeTime`), also while the
computer stays awake.
While one of the person's own computers is on Beta (`machines.update_track`, its
heartbeat), every cloud computer is made on Beta, whatever started it, and a
Stable one moves to Beta on its next wake or idle check (`accountOnBeta`,
`followAccountTrack`); it never moves back.
Each brain start posts `POST /cloud/instances/:id/booted` directly via
`cloudServerFor` (bypassing `/cloud/access` failure backoff) and retries
failures on a dedicated exponential backoff timer starting at 5 s (capped at
30 min); no report in 15 minutes rolls back once to `previous_template`. Before
the rollback the server asks an awake computer whether it is signed in: one that
runs but is signed out has not failed its update
([A computer that lost its sign-in](#a-computer-that-lost-its-sign-in)). A wake update whose
computer is put to sleep before it could report has not failed: it is put off
(`update_state = 'deferred'`, shown to no client), and the next wake tries it
again or any healthy boot settles it. It fails, with an alert, once the computer
was awake 10 minutes with no report, came up and stopped by itself, or was
updated on three wakes in a row with no report. If a resting computer failed an
update while asleep and was stranded on the failed image (because provider
auto-sleep kept resetting the running rollback clock), the next wake
(`wakeOrUpdateComputer` → `rollbackFailedRestingUpdate`, `reason: "wake_rollback"`)
automatically rolls it back to `previous_template` when `db_compat_level` still
allows it, keeps `update_failed_template` excluded from automatic retries, and
leaves the recovered computer awake (`sleepWhenIdle: false`). When going back
did not work (the version before gave no report either, or the provider refused
it), a later wake first tries the channel's checked image, if its build is newer
than the one that failed (`triesNewerImage`). If the provider refuses that, the
same wake goes back instead. A computer still on its failed image never gets an
older channel image. A timed wake of a computer whose update failed takes the
same path as every other wake (`linuxTimedWakeCheck`), not the wake URL.
A rollback left asleep for 20 minutes with no report ends, so later versions can
still come.
Automatic updates ride a free
window until `/booted` closes it (syncing Pricing v3 rates when metering
begins), never billing credits for the update itself; wake-updates count as
real use and stay awake after boot (`sleepWhenIdle: false`). Clients show
"Updates itself when idle", "Updating..." (or "Updating and waking the computer..."),
or "Update failed" with Retry.

### A computer that lost its sign-in

A cloud computer can run and still be signed out of DAEX. The server then
refuses everything it sends: its check-ins and its boot report. Without a
special case it reads as "offline", and its update as one that did not start.

- **How the server knows** (`computerSignIn.ts`). It runs `daex auth status
  --json` on the computer through the provider and reads `signedIn`
  (`computerCommands.ts`). Only a running brain answers, so no answer says
  nothing about the sign-in. The command wakes a computer at rest, so the server
  first reads its live status from the provider and asks only one that runs:
  when it has said nothing for 2 minutes, because the provider puts an idle one
  to sleep after 4 to 5, and before its sleep for no check-in (`cron.ts`); before an
  update is rolled back (`updates.ts`); and when the person chooses "Sign in
  again". A `sessionState` of `unreadable` says nothing: a file that can't be
  read for a moment reads so too, with the sign-in still good. When a store
  stays broken, the brain sets the file aside the next time it saves any key,
  and then reads as signed out. A damaged sign-in record in a good store stays
  `unreadable`, so that computer reads as offline.
- **When an answer counts.** The person sees "Signed out" at the first answer.
  For an update, only an answer from 3 minutes or more after its start is about
  its new image (`foundSignedOut`). A command
  that fails says nothing about the version, so the rollback waits at most 5
  more minutes. A sign-in that is open, or ended in the last 5 minutes, holds
  the rollback too: its boot report is on its way. An older answer never
  replaces a newer sign-in.
- **What it does with the answer.** An update of a signed-out computer is put
  off (`deferred`), not rolled back: the sign-in restarts the brain, and that
  boot report settles the update or, when the database does not open, rolls it
  back. A rollback that is found signed out ends as it is. Both happen at once
  when the computer already rests, and nothing starts it to finish them. The
  fact is `signed_out_at` in the side table
  `cloud_computer_sign_ins` (migration `0146_cloud_computer_sign_ins.sql`), and
  clients read it as `signedOut` on the instance. The next accepted check-in or
  a finished "Sign in again" clears it.
- **What the person sees.** "Signed out" in place of "offline", with **Sign in
  again**: the lane header menu, the resting lane, the chat's banner, the tool
  panes, a scout's page and its settings, the CTO page, the computer list in
  Settings, the phone's lane and computer screens, and `daex cloud status`. An
  agent uses `daex cloud sign-in <machine>` (`cloud.computer_sign_in`). Only the
  person can say yes, each time: no saved rule covers it.
- **A wake of a signed-out computer.** A wake alone never brings the sign-in
  back, and it uses credits. So the server refuses a wake that only brings DAEX
  up on a computer at rest that is signed out (`wakesForNothing` in
  `routes.ts`): a person's start, a timer, a webhook, an agent.
  `POST /cloud/instances/:id/start` answers `computer_unavailable` with a
  sentence that names **Sign in again**, which an older app shows as it is.
  `daex chat message` and an outside agent (DAEX MCP) wake first, so they get
  that sentence and send nothing. A person's message stays queued, with the
  banner on the chat, and goes out when its brain starts after the sign-in;
  after 24 hours it fails and says so. A scout's or an agent's ask
  (`origin: "bot"`) is refused with the same code before it is stored, because
  nobody would see it wait. What works without the sign-in still wakes it: a resize, an update, a
  command, Free computer. The apps stop a connect early with the same reason
  (`machineConnect.ts`, `wakeCloudMachineIfNeeded` on the phone).
- **Sign in again** is `POST /cloud/instances/:id/sign-in`. It wakes a resting
  computer first. Then it hands the computer a one-time code through the
  provider, as a copy gets its first sign-in, removes a lock that a dead brain
  left on the sign-in file (`handCopyJoinCommand`: a DAEX from before 1.2.153
  can wait for it for ever), and restarts its brain, which ends
  the work that runs there. The brain joins with that code
  (`POST /cloud/launches/:id/join`), and then goes on with the launch that the
  computer was made for, as after any restart (`takeCloudLaunch`). The answer is `waking`, `signing_in`,
  `needs_approval` (with an approval link) or `done`, which needs a sign-in of the
  computer's own account; a client asks again every
  4 s for at most 8 minutes. Only the first request wakes the computer. The
  later ones carry `started`, so one that the person put to sleep meanwhile
  stays asleep and the request answers `computer_asleep`. The code is never
  logged or stored, only its hash. It is never a `cloud_launches` row, because a launch that does not join
  deletes its computer.

### The status menu

The header menu (`CloudLaneComputerPanel.tsx`) reads one account call when it
opens (`window.ade.cloud.computerStatus` -> `GET /cloud/instances/:id/status`,
`computerStatus.ts`), never on a timer, never waking. It combines the provider's
signed status webhook (`POST /cloud/agent37/webhook`, `AGENT37_WEBHOOK_SECRET`,
registered with `scripts/register-agent37-webhook.mjs`), the brain's activity
report (`POST /cloud/instances/:id/activity`, `cloudActivityReporter.ts`), the
provider's health and the newest disk measure.

## Rules on a cloud computer

`cloudComputerRules.ts` (`isAdeCloudComputer`):

- **One lane per cloud computer** across projects (archived lanes count, the
  primary never does), checked wherever a lane row is created
  (`cloudComputerLaneHold.ts`, `CloudComputerLaneLimitError`). See
  [Lanes](../lanes/README.md#one-lane-per-ade-cloud-computer).
- **Codex runs with full access** (approval `never`, `danger-full-access`),
  except plan mode, side chats, agent-started and recovery chats and host
  policies. An agent never lifts a chat past its own level.
- Every agent's prompt carries one line about the computer's memory, growing
  its disk (`--free`, no card) and asking for more memory (`--request`)
  (`describeAdeCloudComputer`). On a full computer (`/dev/kvm` present) it adds
  that a Windows VM can test a Windows build, to offer and start only after the
  person says yes (`daex-cloud` skill, `references/windows-vm.md`).
- **Where an agent may write.** On a Linux cloud computer the worktree rule
  every prompt carries (`laneWriteScopeSentence`: the system prompt, the lane
  directive and the Claude background prompt) widens: repository changes stay
  in the worktree, and the home folder and Docker are the lane's too, asking
  the person before anything heavy. Without it agents refused a Windows VM, or
  put its disk inside the repository, where lane backups carry it. A cloud Mac
  keeps the normal rule (only `~/drive` survives a stop).

## Sleep and busy rules

### Busy and idle

One list, `decideCloudBusy` (`cloudKeepAwake.ts`); unknown is busy.

- **Busy**: a running turn or command, a working agent CLI, setup, a launch, a
  clone, a move or copy, holds in `$ADE_HOME/cloud/holds/*.json`, active user
  interaction inside a live interactive stream (`workTools.noteWatching` with
  `tool` in `desktop`, `mac-desktop`, `windows-desktop`, `android`,
  `app-control`, `browser` on localhost, or `ios` on a Mac - never `files`,
  `git`, `terminal`, or `side-chat`, and never passive hover/open panes; clients
  stop pinging after 150 s of no real interaction), remote work still running
  after 10 s (`cloudRemoteWorkHold.ts`), and a live terminal a chat watches
  (`daex terminal watch`, reason `terminal_watch`), at its prompt or silent,
  for the watch's own lifetime (2 hours by default, 24 at most). A disk grow
  or update waits for a watched terminal as for a running command. On macOS
  DAEX Cloud Macs, `procForeground.ts` parses `/bin/ps` (`tpgid`/`pgid` and
  child processes) so idle shells at their prompt report `atPrompt: true`
  instead of staying busy for 60 minutes. A terminal whose own process is one
  command (`daex shell start --machine cloud -- npm test`) has no prompt and is
  busy until it ends, or for 60 silent minutes (`isOneCommand`). Consecutive `readBusy()` errors are
  capped at 3 (`CLOUD_READ_BUSY_MAX_CONSECUTIVE_ERRORS`) and unreadable Cloud
  iPhone checks are capped at 5 minutes (`awakeUnreadableSince`) so broken
  readers cannot hold a computer billing indefinitely.
- **Idle**: a shell or agent CLI at its prompt, a chat waiting on approval, and
  anything silent for 60 minutes. On a Mac, whose stop ends the session and a
  live approval card with it, a chat waiting on the person holds the Mac up
  for 15 minutes from the start of the wait (`waiting_on_person`,
  `CLOUD_MAC_WAITING_ON_PERSON_GRACE_MS`), then it stops as usual. A Linux
  sleep usually keeps the card in memory: the saved row reads Needs you (status
  `waiting`), the saved copy shows the card, and the answer wakes the computer.
  An agent that works on past its open card (`daex secrets request` in the
  background) is busy, not waiting (`worksPastOpenCard`). So is a chat whose
  subagents, workflows or background shells still run while the main agent waits
  on its card (`worksBehindOpenCard`); the card still holds back a disk grow or an
  update. The keep-awake of an ordinary computer follows the same rule
  (`hasKeepAwakeWorkloads`).
- **Closing a card** hides it at once and shows the chat at work while the
  computer wakes; a failed answer brings it back (`closingPendingInputs.ts`).
- **A card whose session died with its computer** (a Mac that stopped, a crash, a
  sleep that lost its memory) has nothing waiting on it. Any answer, a no
  included, continues the chat with a message that says it. A typed key or secret
  is not saved and never in that message: the agent asks again. Any provider, any
  computer (`settleUnclaimedPendingInput`).
- **A chat an agent starts on a new cloud lane** has nobody to answer its
  prompts, so an Auto or full-auto chat's one runs at that level too unless the
  command names a mode (`withCallerAccess`). A mode the CTO names in `spawnChat`
  goes as the word and the provider's own fields together.
- **Typing** in a live cloud chat sends `chat.warmupModel` (`sdkOnly`) at most
  every 30 s (`CLOUD_TYPING_PING_MS`); it keeps an already-awake computer awake
  for at most 5 minutes past the last real work (`CLOUD_TYPING_KEEPS_AWAKE_MS`)
  and **never** wakes a sleeping computer. `cloudRemoteUseKind` derives
  work-counting calls from the single wake policy (`actionWakesCloudComputer`).
- Three minutes after the last work the brain calls
  `POST /cloud/instances/:id/idle` (with its backup report id); the provider's
  5-minute timer is the backstop. The steps before that ask (update check, disk
  grow, rest save, use report) ping the wake URL each minute, so the provider
  does not end them, but only up to 10 minutes after the last work
  (`CLOUD_REST_STEPS_PING_MS`): a sleep the server keeps refusing still ends at
  the provider's timer. A sleep that cuts them anyway counts as a wake, and the
  computer gets its full three minutes again. DAEX's own background writes
  (`isBackgroundAdeWrite`) and non-waking actions (`actionWakesCloudComputer(...) === null`)
  never wake or keep awake. No-op internal holds (`holdCloudWork` on empty
  message drains, read-only `pushCloudWork({ check: true })`, and cleanup saves)
  pass `noteUse: false` so they do not reset the idle sleep clock.
- The server answers that ask `409 computer_busy` while a person just started
  something for the computer (`idleSleep.ts`): a launch for it under way, a
  chat message queued for it, or a wake or use in the last minute. Only rows
  from the last 10 minutes count, each refusal is an `idle_refused_busy` power
  log row with its cause, and the third ask in a row sleeps it anyway, however
  far apart the asks come. Only a power change or a person's act (a start or
  wake, a message, a queued message) starts the count again; a launch's own
  stage reports never do. The brain reads the refusal as a wake and asks again
  after its whole idle wait.
  A message queued while the provider puts the computer to sleep meets its
  freeze, so the server wakes it again once that sleep is done
  (`idle_sleep_rewoken` power log row with the message id, then a `wake`):
  once a message, and only for one that came in the minute before the ask or
  during it. That wake's drain says when the server read the computer asleep
  (`ade cloud messages drain --slept-at <ms>`), since a pause of a few seconds
  looks like none to the brain: a freeze from before that time ends, also one
  whose ask lost its answer to the sleep, and a later one holds. A message that
  wakes a resting Linux computer says it too. A Mac's rewake is a new session
  that waits for the stop's drive save; its brain drains the queue at its start.
  The person's Sleep, the server's own sleeps and stops, and a delete never
  wait.
- **The idle sleep's freeze** (`cloudKeepAwake.ts`, `cloudDeleteFreeze.ts`).
  After the rest save (which can take minutes and stops on use) the brain
  freezes, looks for work once more, closes its relay link
  (`pauseForSleep`), then asks. A remote call or sync command notes its use
  before its door runs: use before the freeze cancels the sleep, and use
  during the look ends the freeze at once, so that work goes ahead. From the
  ask on, work is refused before its handler with `computer_sleeping`, and
  refused work is not use (no idle clock, no use report, no ping): the paired
  channel's writes, write tools and every personal-chat write
  (`isPersonalChatWrite`), sync's machine work (`isSyncMachineWork`, also on
  the brain-level socket), terminal input (a failed `terminal_input_ack`:
  `computer_sleeping`, or `computer_deleting` under a delete's freeze), queue
  drains (held). The freeze ends when the server refuses or the ask fails (at
  once), at the wake, and with the brain (memory only). A wake is a late
  look (the 2 s watch ran over 4 s late by the monotonic clock: the Linux
  provider has paused the VM with both clocks counting, measured 33.964 s wall =
  33.964 s monotonic over a 34 s sleep on 2026-11-29, and with the monotonic
  clock stopped, 170 s wall and 17 s monotonic on 2026-12-10) or the wall
  clock running ahead of the
  monotonic one by over 2 s, each confirmed by the server's read after 10 s
  awake since its yes: a stalled event loop or a step of the wall clock alone
  (a time correction) reads `sleeping` and the freeze holds. A desktop's
  write that can't reach a computer the provider still reads running (its
  relay is paused for the freeze) waits up to 5 minutes for a refusal to bring
  the link back or for the sleep, which the same wake for use as a sleeping
  computer's starts (`waitOutCloudFreeze`); it goes out once after. A send the
  queue wakes a computer for ends that machine's asleep backoff
  (`noteCloudWakeRequested`), and its bubble stays, as sent, until the live
  chat shows it (at most 10 minutes). Past the limit awake after the server's yes (Linux 90 s, a Mac's
  stop 5 minutes) the brain reads the instance every 30 s and lifts only when
  it reads running (a Mac: `status` and `mac.state` both `running`, which
  only this session can be: NoMac holds the next start until this VM is
  gone); stopping, stopped or a failed read keeps it shut
  (`cloud.idle_sleep_did_not_happen` when it lifts). Each end opens the relay
  link and counts as a wake (queued messages drain). Clients: a refused chat
  send goes to the account queue with the same `clientSendId`; a refused
  launch shows "Waking ..." on its card, waits up to 5 minutes for the wake (a
  Linux wake takes seconds; a Mac's stop and new start longer) and sends the
  same launch id again; its Cancel stops the wait; out of time it fails with
  a sentence and keeps Retry;
  `--machine` prints the sentence.
- **The person's Sleep** runs `prepare-stop --timeout 20 --for-sleep` (stop turns,
  save chats and backups, freeze new work), then sleeps. A chat that waits on an
  open card keeps it (`keepWaitingOnPerson`); the backups of that sleep then
  never count as complete, so a move wakes the computer first.
  Under the freeze the message queue claims nothing, so a message stays the
  server's (`deliverInOrder`). A message sent after the person pressed Sleep
  wakes the computer again once the sleep is done, once a message, as after an
  idle sleep; an older one waits for the next wake. After the prepare the brain
  watches its clocks as it does for its idle sleep (`watchPersonSleep`), so it
  notices every wake within seconds: the freeze ends and its queue, timers and
  pings go on. An idle sleep still being asked for gives its freeze up to the
  person's Sleep, so its refusal can't open the door for work after the backups.
- `prepare-stop` marks chats whose turn it interrupted, so their saved row reads
  Stopped, not Done.
- Capsules and copies are replaced atomically and each owns its storage key
  (`storageSweeps.ts`).

### A resting computer in the clients

- **Asleep is not offline** (`machineIsCloudResting`), but its rows stay
  `online: false` for every guard.
- **Finding it asleep**: when a call times out, the desktop asks once
  (`asleepForUse`, `remoteCloudAsleepChecks.ts`); if asleep the link closes
  quietly and lists show saved chats. Only machines known as cloud computers are
  asked (`knowsBox`).
- **The open tab's own computer** has no rows in the machine list while it is
  awake, so no row dims when it falls asleep. The account's "asleep" answer
  starts the read of its saved chats (`crossMachineLanes.ts`). A dropped
  connection first only starts that question. With no "asleep" answer (deleted,
  failed, offline), the read starts after the same 40 s that another machine's
  rows wait, and at once when the person disconnected it, when it is not paired
  here any more, or when the last read already named it deleted. A comment written before those
  chats arrive stays on this device (`shouldHoldThreadCommentOnDevice`), because
  a comment sent to a sleeping computer wakes it.
- **Saved rows give way to live rows** once the computer answers
  (`reconcileAgentChatSavedCopies` in `shared/chatHistoryMerge.ts`).
- **Waking**: a send wakes it (15-30 s); the pane shows "Waking the computer...";
  `user_message.sentAt` keeps when Enter was pressed. Work tool panels
  (`CloudToolGate`) **never** auto-wake on tab click: they show the saved Git
  summary/changed files, saved terminal/CLI output, and saved backups with one
  explicit Wake/Start button. Every wake passes through a typed chokepoint with
  a `CloudWakeReason` (`user_button`, `user_message`, `user_command`,
  `agent_work`) and logs `remote.cloud_woken_for_use` (desktop) or
  `ADE_SYNC_TRACE cloud_wake` (iOS).
- **A row keeps its place over a sleep and a wake.** Saved rows carry the chat's
  own start and status note (`startedAt`, `statusNote`; left out by older
  computers, so the client keeps what it showed). A woken computer's saved rows
  stay until its own list is read (`noteLiveMachineRead`, at most a minute), and
  a lost connection's until the next saved read (`holdSliceUntilSavedRead`).
- **While resting**, saved rows carry the chat's settings and lane color; model,
  reasoning, fast-mode, Daybreak, and auto-continue picks ride the
  next queued send without waking; thread comments and pasted/attached files
  stay staged on the device (`heldChatAttachments.ts`) whenever a remote chat is
  resting or disconnected until a send carries them (avoiding both unintended
  wakes and 30 s temp-attachment RPC hangs).
- **A resting lane keeps its pull request** in the Work row, the chat header and
  the PR tool, from the overview's `prs` and the disk copy; GitHub is asked
  directly for an open one. See
  [pull requests](../pull-requests/README.md#with-no-computer-awake).
- **The @ menu reads the same asleep as awake.** The rest save asks each project
  for its mention rows but machines (`listMentionSnapshotRows`) and each lane's
  file and folder names (`listQuickOpenPaths`, ignored files left out), builds
  one copy (`shared/cloudMentionSnapshot.ts`: <=900 KB, <=500 rows a kind) and
  uploads it (`PUT /cloud/mentions/:machine`) when it changed and every read
  worked. Clients rank it with the computer's own rankers
  (`rankChatMentionMenu`, `rankQuickOpenPaths`); machines come live from the
  account. Desktop and DAEX Web read it through the account call
  `mentionSnapshot` (`cloudMentionSnapshotCache.ts`), the phone through
  `CloudAtRestStore.mentionSnapshot` with Swift rankers. The copy also holds the
  models the computer can run (`models`, <=250 KB, from the model list it last
  built): the menu puts them where the computer's live list would go, so
  `@neon` works on a device that never saw the computer awake. With no saved
  models the menu offers DAEX Cloud's own list. It says that some may be missing then, and when the saved list says so
  (`truncated`: it was cut to fit, or built before any agent was asked). `asked`
  names the providers the computer asked for their models: only their rows are
  whole. `GET /cloud/mentions/:machine?part=models` answers only the models, in
  a compact form, and `mergeCloudRestingModels` (`shared/cloudSavedModels.ts`)
  has the rules that join them with `GET /cloud/models`. Desktop, DAEX Web and
  iPhone all read `part=models` (see the next item; the phone uses it for the
  resting model picker and keeps one small file per account in Caches, cleared
  on sign-out, while its "@" menu still skips `models`). A
  client downloads the copy once per sleep (re-asks at most every 30 s; the first read waits <=800 ms).
  With no copy yet, the menu shows the saved chats, lanes and open PRs from the
  Work slice (`chatMentionClientRows.ts`; the phone has no PRs or files). A
  deleted computer's chat lists no files.
- **The model picker at rest** (desktop and DAEX Web) shows the computer's own
  list, joined with `GET /cloud/models`, and never asks or wakes the computer.
  The composer, the "@" menu, Hand off and Fork all read
  `useRestingChatModels.ts`; a deleted computer's chat does the same.
  - `state/cloudComputerModels.ts` keeps one list per computer and project:
    what `part=models` answered, or the live catalog from while it was awake.
    It never keeps a joined list. A live catalog that did not ask every agent
    counts as cut (`truncated`): it never replaces a list that the computer
    saved. The desktop keeps up to 20 lists of up to 48 KB each on disk for the
    signed-in account; DAEX Web keeps them in memory. A list that arrives before
    the account is known joins the ones on disk after it is. A `404` (a deleted
    computer) drops the list.
  - An open asks for the list at most every 30 s, with `since`, so the list
    downloads once per sleep. It asks for the account's sign-ins on their own
    30 s. A failed read does not count: the next open asks again. When there is
    no list yet, the picker waits <=800 ms, then shows DAEX Cloud's own list
    until the answer comes.
  - A model of a saved key, or one the registry lacks, carries its route on the
    wire (`[id, name, efforts, { c, r, m }]`: the key's id, the provider, the
    provider's own model id). Without it the pick would run in OpenCode.
  - `ModelPicker`'s `modelsFromAccount` turns off every read of the machine: the
    catalog, the provider status, the OpenCode check, the tool gate and the
    refresh. A pin that the account answers (`isAccountAnsweredPin`) turns it on
    too.
  - Pi's models, and OpenRouter's after a new key, appear after the computer
    starts, and the picker says so.
- **The right-click menu at rest** (desktop, web and the phone's long-press)
  is the full menu, headed by what the computer is doing. Settle, Delete lane,
  Copy and Open in web happen at once; Delete, Rename, Pin and Snooze go through
  the account's session edits; Restart and Hand off wake the computer first.
  Desktop: `useCloudLaneMenu.ts`, `sessionLifecycleActions.ts`,
  `state/cloudSavedSessionEdits.ts`. Phone: `editSavedCloudSession` and
  `cloudSessionRest` in `SyncService+Cloud.swift`. A chat deleted at rest stays
  hidden for the first minute its computer is back, while it does the delete.
- **Deleting a resting cloud lane** checks the account's resting backups first
  without waking. If a resting Linux computer has no saved backup record,
  `cloudLaneLife.workState` returns `canWakeToCheck: true` instead of
  auto-waking. The delete window never wakes it for a check: it says that the
  lane couldn't be checked and asks for the tick "Delete this work too". The
  server still saves a copy before the delete, or refuses it.
- **Per-account client state** (`state/accountScopedStorage.ts`): cached lane
  index, kept lanes and access state are dropped on sign-out or account change.
- **Saved chats** carry `computer: exists | deleted` (with reason) or `null` (a
  copy that moved to the person's own machine; listed nowhere).

### Disk and memory

- **Disk guard** follows the computer's own disk
  (`diskPressureThresholdsForSize`): turns stop at 5% free, heavy jobs at 10%,
  warning at 15%. At 80% used (or warning/urgent pressure) `cloudDiskGrow.ts`
  first prunes safe package/build caches (blocked during active setups/terminals)
  and, if still near full, grows the disk in 4 GB steps (one grow at a time;
  at `exhausted` pressure <=5% free, grows even while auto-resumable chats are
  active, freeing a 128 KB reserve on `ENOSPC` so state persistence never
  deadlocks).
- **Linux cloud memory protection** (`infra/ade-cloud/template/ade-entrypoint.sh`):
  every Agent 37 Linux cloud computer configures a compressed zram swap device
  at boot (`50%` of `MemTotal`, `zstd`/`lz4`, zero persistent disk used,
  best-effort in containers without `/dev/zram0`) and exports a default
  RAM-scaled `NODE_OPTIONS="--max-old-space-size=<safeMb>"` (reserving ~2 GB
  for the brain/OS/CLI when `--max-old-space-size` is not already set). The
  brain runs with that value too, because its terminals, agents and lane setup
  inherit it. `brainHeapGrowth.ts` keeps the brain's own heap small without
  lowering the limit or changing what they inherit.
- **Native typechecking** in every app, Worker and package uses TypeScript 7 via
  `scripts/run-ts7-sized.mjs`. It sizes Go's soft memory limit from RAM and
  swap within container limits. Set `GOMEMLIMIT` to override the target.
  Peak memory can exceed it. The desktop's `tsconfig.json` `paths` skip about
  4,800 package declaration files: `@phosphor-icons/react` reads one generated
  file, and `@lobehub/ui` reads the module Vite aliases it to.
  `npm run typecheck` first fails if either does not match the installed
  packages. After an icon update, run `npm run types:phosphor` in
  `apps/desktop`.
- **Node heap sizing** for desktop lint (`lint`, `lint:ci`) and the CLI's
  tsup build comes from `scripts/run-node-sized.mjs`. On macOS and Linux,
  the tool replaces the launcher process.
  `lint:ci` (`apps/desktop/scripts/lint-ratchet.mjs`) runs oxlint and keeps an
  atomic local content-hashed cache under `.ade/cache/desktop-lint-ratchet.json`
  outside CI (`--no-cache` disables it).
- **A Mac's drive** is a fixed 20 GB and never grows. Its refusal says how to
  make room (caches and build output a build makes again; a shell on the lane
  still works). The agent's prompt names the drive, `df -h ~/drive` and what is
  safe to delete, in chats and in CLI sessions (`cloudMacCliGuidance`). A Mac
  lane's partial clone gets no background history fill: it would download the
  history the partial clone saved. While it runs, its brain adds the drive's
  use (a statfs of `~/drive`) to its activity report, sent again only when the
  use moves a whole percent of the drive, with the NoMac session its boot job
  named (`ADE_CLOUD_MAC_SESSION`). The server keeps it only when that is the
  Mac's session now (migration 0091), so a past run's late report keeps
  nothing, and a drive with no session keeps nothing. It returns it only for
  that run: as the status
  read's `disk` and the list's `mac.drive.live`; a stopped Mac or a new run
  before its first report shows the saved number. The lane menu (desktop, web,
  iPhone) and `daex cloud status` show "Drive 17 of 20 GB used"; from 80% used
  it is a warning with one line on what happens next (old Xcode build data goes
  under 20% free, download caches at 15%, the Xcode build data at 10%; new agent work pauses at 5% free).
- **A Mac's drive care** (`cloudMacDriveCare.ts`): on the
  keep-awake's minute check (no timer of its own), below 20% free (over 16 of
  20 GiB used) and at most
  once an hour (10 minutes after a run that left a cache because its tool ran:
  Xcode's app stays open about 70 s after each build; also across restarts:
  the last report), the brain first **trims** Xcode build data until 25% is
  free: that of an earlier Mac session (only while Xcode's DerivedData link is
  there), of gone projects, then of projects unused for a day, the oldest first
  (not Xcode's shared caches beside them, and never the project used last, so
  the first build after a wake stays quick).
  **Overflow**: still under 20%, or no run is due, or a build holds the build
  data, and new Xcode build data goes to the Mac's own disk (`/`) until the Mac
  stops, so a new project's build doesn't fail for lack of space on the drive.
  Xcode's DerivedData link then names `~/.daex-scratch/DerivedData`, with a link
  to each project already on the drive (those build on incrementally there), and
  a build folder on the drive gets a link for each part it does not have
  (`buildDataOverflow.ts`; its `SourcePackages` stays). A new project in Xcode's
  own root goes to `/` whole, its package checkouts included. It needs 10 GB free on
  `/`. A stop erases that build data; the next start removes the links to it
  (`layout.sh`) and uses the drive again. A build that already writes on the
  drive keeps writing there. The log events are
  `cloud.mac_derived_data_overflow` (`..._no_room`, `..._failed`) and
  `ios_simulator.build_data_overflow`, and the report says `overflow`.
  Stage A: below 15% free (at once when the last run only trimmed), the run goes
  on with the download caches in a fixed order (what is usually biggest and
  quickest first; nothing is measured before) until 20% is free: Xcode preview
  and simulator caches and index data, then the npm,
  Yarn, CocoaPods, SwiftPM, Carthage, Homebrew, pip, Cargo, Gradle and Bun
  caches, then `pnpm store prune` (never a plain delete: `node_modules` may be
  hard links) and `git maintenance` (loose objects, incremental repack; no
  prune). Each cache is found where its tool keeps it; only a real path inside
  `~/drive/.cache` (or the pnpm store at the drive's root), on the drive's
  device, with no repository at it or above it, goes, so a cache that links
  anywhere else (a repository, `src`, DAEX's data, a person's folder) stays.
  The process list and the path are read again right before each folder
  moves, and a tool's caches wait while one of its programs runs (the program
  or its interpreter's script, never a word in a command line); a tool that
  starts between that read and the move can still lose a folder it just
  opened. A setup in progress skips the run. A folder is renamed into
  `~/drive/.daex-drive-care-trash` (never followed when it is a link) and then
  removed off the event loop; a folder a link may point at is made again,
  empty. The report is `<adeHome>/cloud/mac-drive-care.json` (written when a
  run starts, then with what each cache freed, or `skipped` with the program's
  name) and the log event `cloud.mac_drive_care`. On a Mac, Xcode's DerivedData
  is on the drive (NoMac links it there), and pnpm keeps a
  store at the drive's root for projects on it; the npm (`layout.sh` moves it
  off the drive at each start), Yarn, pip and Homebrew
  caches and the simulators are on the system disk, which a stop erases
  and which is not the 20 GB, so they are skipped.
  Stage B: when the drive still has under 10% free after all of stage A, the
  same run removes this session's DerivedData but each project's package
  checkouts (`SourcePackages`) and plist: its build products, logs and index,
  and the module caches beside the projects (the next build is a full one, on
  the Mac's own disk),
  with the same checks (Xcode's programs not running, path rules). The
  report's `stage` is then `B`. When the build data went (or left for the
  trash, when the trash's delete failed), each chat on the Mac used in the
  last 2 hours (at most 5 per project, and not one with no use since its last
  notice; warnings keep their own record) gets a notice with the freed space and what
  went (`cloudMacDriveCareNotice`) and a note its agent reads on its next
  turn. Any other run tells no chat. Agent CLI sessions in a
  terminal get no notice.
  Before anything goes, the agents of those chats hear the drive fill: one
  note ahead of the next turn as the free share falls under 20%, 12% and 7%
  (what goes at the next step), never again for a step until the share is 2
  points back above it. A step no chat got is tried again 10 minutes later.
  The steps live in memory: a restart may repeat the deepest one, once.
- **Setup or early session work that fills the disk**: `ENOSPC` during setup grows
  the disk (at most four times per launch) and resumes setup after the restart; the
  disk a repository needed during setup-or from an automatic `system` grow within 2
  hours of computer creation (capped at 16 GB)-is remembered 90 days
  (`cloud_repo_disks`).
- **Memory** (a standard computer has no swap, and out of memory restarts it):
  setup runs beside a guard that stops it below a tenth of memory
  (`laneSetupMemoryGuard.ts`); a machine-wide guard (`cloudMemoryGuard.ts`) kills
  the biggest process below a twentieth, never the brain, and tells the chat
  named by that process's `ADE_CHAT_SESSION_ID` (`reportCloudMemoryKill`; agent
  CLIs in terminals get no notice). A full computer has zram, compressed swap in
  its own memory (half of it, `ade-entrypoint.sh`): both guards count its free
  part for what compression saves (`cloudMemoryHeadroom.ts`), so a build it has
  room for goes on.
- **A launch that needs more memory** on the default size moves up by itself while
  it sets up the lane: Small -> Medium, then Medium -> a standard 16 GB computer
  (`c-4x16`), each once, never further and never to a full computer
  (`CLOUD_AUTO_SIZE_STEPS`, `cloudSetupUpsize.ts`, `launchAutoSizeCheck`). Credits,
  the plan and the disk are checked as for any resize. The size is remembered 90
  days (`cloud_repo_sizes`); when the provider has no room at it, the launch starts
  at the size asked for. A picked size, and a launch whose agent started, are
  never moved: the agent asks on a card. The 16 GB size has no tier, so the launch
  record names it in `shapeId` and `autoSizeShape`, and the setup stage in
  `autoSize`; `sizeId` holds the nearest tier (Medium), so a released app shows a
  size that uses credits. Released apps match the Medium sentence word for word, so
  that one never changes.
- The image adds build tools, a `bwrap` wrapper for Codex's sandbox under gVisor,
  the GitHub CLI with DAEX's `gh` shim, and a login-shell PATH fix
  (`infra/ade-cloud/README.md`).

## Timed wakes and event wakes

- **Timed wakes**: the computer sends its next timer (`PUT /cloud/wake`, a row
  in `cloud_wakes`; `DELETE` when none is left). A Linux computer sends its
  wake URL and the cron wakes it 2 minutes early; a Mac sends no `url` and the
  cron starts a new Mac session 4 minutes early (`CLOUD_MAC_WAKE_LEAD_MS`).
  Each is a `timed_wake` power row (`woke`, `awake`, `gave_up_capped`,
  `gave_up_unreachable`). The next timer is the soonest of every project's and
  the personal chats' scheduled work, scheduled sends (drafts), automation
  crons, chat waits' deadlines, chat notify webhooks' retries and PR watches'
  deadlines (Ship's review-bot grace, the no-CI warning, a merge notice to
  retry, a pass GitHub did not answer in full) (`readMachineNextScheduledWakeAt`). A timer due within 5 minutes (6 on a
  Mac, so it never stops just to start again) keeps it awake. A timer more
  than 10 minutes past due is stuck, and it does not keep the computer awake
  (`CLOUD_OVERDUE_TIMER_IGNORE_MS`). A scheduled send held because its chat
  moved to another machine, or one more than 10 minutes past due, is not part
  of the next timer (`nextWakeableDraftFireAt`). Both still go when the
  computer is awake. Woken
  (`onWoke`), the computer re-arms all of them from the wall clock
  (`rearmMachineTimersAfterWake`: overdue sends go at once) and reads every
  watched PR (`prWatchService.evaluate({ force: true })`), because timers
  count a monotonic clock that stops while it is frozen. The brain opens every
  project at start (`cloud.project_open_at_start`) so timers survive restarts.
- **PR wakes**: at each rest the computer hands the server every live PR
  watch (`daex prs watch`, `daex prs ship`; `PUT /cloud/instances/:id/pr-wakes`,
  one row per PR, at most 20, with the head, last change and whether CI still
  runs). The server polls them with ETags (`prWakes.ts`) and wakes the
  computer only on real GitHub news; unreadable/rate-limited PRs back off hourly
  without waking (`markUnreadable`). Blind self-wake PR polling and offline-laptop
  outbox polling (`prWatchRestWakeAfterMs`, `outboxRestWakeAfterMs` in
  `cloudRestWake.ts`) are disabled (`null`) so computers never wake on a timer
  just to poll. The whole list goes at every rest, and `[]` once when none are
  left. A watch with a repository the server would refuse is left out of the
  list; a head that is no commit id goes as none.
- **Event wakes**: at rest the computer registers only topics backed by enabled
  local (`enabled !== false && runsHere !== false`) routines (`PUT
  /cloud/instances/:id/event-wakes`): `linear-org:<id>` with per-trigger
  `RoutineEventFilter[]` (linked Linear lanes alone never subscribe),
  `linear-account:<user>` only when an enabled local `linear.agent_*` rule
  exists, and `hooks-account:<user>` only when an enabled local `webhook` rule
  uses a relay-registered `hook_id`, with its per-hook `RoutineEventFilter[]`.
  The relay truncates facts instead of dropping them (`factsBody` in
  `cloudEventWakes.ts`), and the server fails closed (`eventWakes.ts`) on missing
  facts, filter errors, or exhausted daily filter checks whenever a listener
  declared filters; listeners wake at most once in 5 minutes.
- **A subagent's report**: a child whose parent chat is on a sleeping cloud
  computer (Linux or Mac) starts that computer and delivers the report once it
  is up (`deliverWake`, `agentMachineBridge.ts`), **excluding** quiet peer
  completions (`spawnKind !== "subagent"`), `routeQuietly: true`, and
  `notice === "awaiting_user"` (enforced on both client bridge and account
  server `chatMessages.ts` `parseRemoteWake`). An offline machine that is no
  cloud computer, or a start the account refuses, leaves the report in the
  outbox to try again. The outbox delivers to each machine in order, and to
  different machines at the same time: a Mac that takes minutes to start delays
  only the reports for that Mac (`crossScopeChats.ts`). `daex chat send` and
  `daex chat message` to a chat on a sleeping cloud computer wake it the same
  way; a read does not.

Both are use: they bill credits and restart the idle-cleanup clock.

## Wake, connect, and keep-awake rule & inventory

### The rule

A DAEX Cloud computer (Linux or Mac) wakes **only** for:

1. A message or command someone sends to it (`user_message` / `user_command`),
2. An explicit **Wake** / **Start** / **Try again** button press (`user_button`),
3. Work an agent actually runs there (`agent_work`: a turn, an enabled local scheduled/event run, or a waking subagent report).

Opening, browsing, focusing, reading chats, opening a project, tapping Hub/Activity/Work cards, opening Work tool tabs, typing/attaching before Send, closing tabs, or foregrounding an app **never** wakes a sleeping cloud computer. Resting surfaces show saved account copies (transcripts, Git summaries, terminal/CLI copies, backups) with one explicit Wake action. Keep-awake holds follow the same rule.

### Structural guards

- **Typed wake reason chokepoint:** Desktop main (`apps/desktop/src/shared/adeCloud/wakeReason.ts`, `cloudWakeHook.ts`, `remoteConnectionService.ts`) and iOS (`CloudWakeReason` + `SyncService.wakeCloudComputer` in `apps/ios/ADE/Services/SyncService+Cloud.swift`) require an explicit `CloudWakeReason` on every wake and log it.
- **Single action wake policy:** `actionWakesCloudComputer(domain, action)` in `apps/desktop/src/shared/adeActionAccess.ts` classifies every runtime action (`null` for all reads and non-waking UI/focus/watch/settle/cleanup writes, `"user_message"` / `"user_command"` for real sends/commands). Shared by Desktop Main (`remoteConnectionService.ts`, `runtimeBridge.ts`) and Brain (`cloudKeepAwake.ts`).
- **Opt-in connect/exec defaults:** iOS `MachineFleet.connect(..., wake: Bool = false)` and `SyncService.connectWorkspaceOwner(..., wakeReason: CloudWakeReason? = nil)` default to no-wake; account server `POST /cloud/instances/:id/exec` honors `onlyIfRunning: true` (re-checks live provider state and returns `409 computer_asleep` without waking); Desktop `followLane` defaults `connect: false` and `startAutoconnect` / `resume()` park resting cloud boxes without dialing.

### Complete path inventory

#### Account Directory Server & Webhook Relay

| Path (`file:line`) | Trigger | Status & rationale |
|---|---|---|
| `apps/account-directory/src/cloud/routes.ts` (`handleExec`, `linuxTimedWakeCheck`) | `POST /cloud/instances/:id/exec` | **Fixed:** supports `onlyIfRunning: true` (live provider check; 409 `computer_asleep` without waking); `GET /sign-ins/:jobId` skips `idleUseRefusal`. |
| `apps/account-directory/src/cloud/signIns.ts` (`handleGetSignIn`, `handleStartSignIn`) | Polling `GET /sign-ins/:jobId` vs `POST /sign-ins` | **Fixed:** `GET` poll never wakes sleeping/stopped boxes; `POST` explicitly starts (kept: `user_command`). |
| `apps/account-directory/src/cloudWake.ts` (`runCloudWakes`), `apps/account-directory/src/index.ts` | Cron due timed wakes (`cloud_wakes`) | **Fixed:** Linux timed wakes skip already-running boxes and enforce `linuxTimedWakeCheck` (block, credits, awake cap, delete claim); legitimate scheduled runs kept (`agent_work`). |
| `apps/account-directory/src/cloud/cron.ts` (`stopAll`) | Cron idle/plan sweep calling `PREPARE_STOP_COMMAND` | **Fixed:** re-checks live `provider.getInstance()` before `exec` so resting boxes are never woken to stop. |
| `apps/account-directory/src/cloud/updates.ts` (`failUpdate`, `strandedWake`) | Update failure/rollback & stranded wake recovery | **Fixed:** `failUpdate` never wakes a resting box to roll it back: it puts the update off to the next wake, or fails it when the box had its chance to report; `strandedWake` checks block, hours/credits, and awake cap. |
| `apps/account-directory/src/cloud/copies.ts`, `apps/account-directory/src/cloud/moves.ts` | Cleanup hold/pause removal on copy/move source | **Fixed:** `tryExecIfRunning` checks live provider status before `exec` so sleeping sources never wake. |
| `apps/account-directory/src/cloud/prWakes.ts` (`markUnreadable`, ETag poll) | GitHub PR watch polling | **Fixed:** `markUnreadable` backs off hourly without calling `wakeOnce`; real GitHub changes kept (`agent_work`). |
| `apps/account-directory/src/cloud/chatMessages.ts` (`parseRemoteWake`, `POST /messages`) | Queued chat sends & `/messages/wake` subagent/scout replies | **Fixed:** `parseRemoteWake` rejects `spawnKind !== "subagent"`, `routeQuietly: true`, and `notice === "awaiting_user"`. Real user sends (`user_message`) and waking subagent replies (`agent_work`) kept. |
| `apps/account-directory/src/cloud/eventWakes.ts`, `apps/webhook-relay/src/cloudEventWakes.ts` | Linear & custom webhook event wakes | **Fixed:** `factsBody` truncates (`slice(0, MAX_FACTS)`) instead of fail-open `undefined`; `eventWakes.ts` fails closed on missing facts/errors/exhausted daily checks when filters are registered. Matching enabled local routines kept (`agent_work`). |

#### Brain / CLI & Watchdog

| Path (`file:line`) | Trigger | Status & rationale |
|---|---|---|
| `apps/ade-cli/src/multiProjectRpcServer.ts` (`scheduledWakeTimesOf`) | Reading next scheduled wake time | **Fixed:** ignores disabled (`enabled === false`) and foreign-homed (`runsHere === false`) cron rules. Enabled local schedules kept (`agent_work`). |
| `apps/ade-cli/src/services/power/cloudRestWake.ts` (`prWatchRestWakeAfterMs`, `outboxRestWakeAfterMs`) | Resting self-wake timers for PR watches & offline-laptop outbox | **Fixed:** both return `null` (rely on server-side ETag PR watches; no blind polling wakes). |
| `apps/ade-cli/src/services/cloudChats/cloudRestSave.ts` (`eventWakeSubscriptions`) | Rest-save event-wake topic registration | **Fixed:** subscribes only for enabled local (`runsHere !== false`) Linear/webhook rules with `RoutineEventFilter[]` (linked Linear lanes alone no longer subscribe; `linear-account:` only when enabled local `linear.agent_*` exists). |
| `apps/ade-cli/src/services/power/cloudKeepAwake.ts` | Idle sleep & keep-awake holds | **Fixed:** typing cap 20 min -> 5 min; unsent schedule window 10 min; `noteWatching` restricted to `LIVE_INTERACTIVE_WATCH_TOOLS` (and `ios` only on `darwin`); `bots.call` excludes non-waking methods; `readBusy` failures capped at 3; `cloudRemoteUseKind` unified on `actionWakesCloudComputer`. |
| `apps/ade-cli/src/cli.ts`, `cloudChatMessageQueue.ts`, `cloudComputerRest.ts` | `holdCloudWork` around empty drains, check-only push, cleanup saves | **Fixed:** supports `noteUse: false` / predicate so empty drains and read-only checks do not reset the idle clock. |
| `apps/ade-cli/src/services/account/agentMachineBridge.ts`, `cliMachineTargeting.ts` | Cross-machine `deliverWake` & CLI `--machine` wake check | **Fixed:** `deliverWake` excludes `notice === "awaiting_user"`; `commandStartsComputer` fails closed on catch. Waking CLI sends/commands kept (`user_command`/`agent_work`). |
| `apps/ade-cli/src/services/runtime/brainLoopWatchdogWorker.ts`, `brainLoopWatchdog.ts` | Post-sleep thaw watchdog false SIGKILL | **Fixed:** preserves full 90 s post-wake grace across early heartbeats, normalizes tick CPU by `cpuCount`, and lowers `sleepGapFloorMs` to detect shorter VM freezes. |
| `apps/desktop/src/main/services/pty/procForeground.ts` (`parseDarwinPsOutput`, `readDarwinPtyForeground`) | Busy shell detection on DAEX Cloud Macs | **Fixed:** parses macOS `/bin/ps` so idle Mac shells at prompt report `atPrompt: true` instead of staying busy for 60 min. |
| `apps/desktop/src/main/services/adeCloud/cloudPhoneService.ts` (`keepsComputerAwake`) | Unreadable Cloud iPhone status holding computer awake | **Fixed:** caps unreadable grace at 5 minutes (`awakeUnreadableSince`). Live phones kept while running (`agent_work`). |

#### Desktop Main, Preload & Shared

| Path (`file:line`) | Trigger | Status & rationale |
|---|---|---|
| `apps/desktop/src/shared/adeCloud/wakeReason.ts`, `shared/adeActionAccess.ts` | Single wake reason type & `actionWakesCloudComputer` table | **Added guard:** excludes all reads and UI/focus/watch/settle/cleanup/stop writes from waking. |
| `apps/desktop/src/main/services/adeCloud/cloudPendingCreates.ts` | Startup pending-create metadata check | **Fixed:** skips `exec` when status `!== "running"` and passes `onlyIfRunning: true`. |
| `apps/desktop/src/main/services/adeCloud/cloudLaneLife.ts`, `cloudLaneAccount.ts`, `registerCloudLaneLifeIpc.ts` | Delete-lane `workState` check, `clearGrowNote`, `saveChats` | **Fixed:** resting Linux box without saved backups returns `canWakeToCheck: true` instead of auto-waking (wakes only when `wake: true`); `clearGrowNote` & `saveChats` pass `onlyIfRunning: true`. |
| `apps/desktop/src/main/services/adeCloud/cloudLaneLaunchService.ts`, `cloudLaneLaunchSteps.ts` | App-startup `resume()` of cloud launches | **Fixed:** calls `connect(..., { background: true })` so startup never wakes sleeping computers. |
| `apps/desktop/src/main/services/adeCloud/cloudLaneFollow.ts` | `followLane` subscription | **Fixed:** defaults `connect: false`. |
| `apps/desktop/src/main/services/remoteRuntime/remoteConnectionService.ts`, `remoteCloudAsleepChecks.ts` | `startAutoconnect`, `callAction`, `assertImplicitReconnectAllowed`, `waitOutCloudFreeze` | **Fixed:** `stillAsleep` fails safe; `startAutoconnect` checks `asleepForUse` and marks resting before dialing; `callAction` gates on `actionWakesCloudComputer` with typed `reason`; `waitOutCloudFreeze` caps Linux waits at 45 s. |
| `apps/desktop/src/main/services/ipc/runtimeBridge.ts`, `registerIpc.ts`, `remoteTargetGate.ts` | `trackPageFileWatch` (`file.stopWatching` on tab close), `projectAccountList`, event pumps | **Fixed:** `file.stopWatching` fires only when connected; resting targets park offline for event pumps; `projectAccountList` checks live connection. |
| `apps/desktop/src/main/services/bots/botCallRouter.ts` | `bots.call` on resting cloud scouts | **Fixed:** `BOT_NON_WAKING_METHODS` never connect/pair/wake resting cloud scouts. Explicit scout sends/writes kept (`user_message`/`user_command`). |
| `apps/desktop/src/main/services/adeCloud/cloudWakeHook.ts`, `cloudMachines.ts`, `registerCloudIpc.ts` | Explicit Wake / Start / Connect / Resize / Move / Clear caches | **Kept (`user_button` / `user_command`):** wired through required `CloudWakeReason`; `onlyIfRunning: true` added to non-waking `exec` calls. |

#### Desktop Renderer & Web Client

| Path (`file:line`) | Trigger | Status & rationale |
|---|---|---|
| `apps/desktop/src/renderer/components/terminals/cloudToolGate.tsx`, `apps/desktop/src/shared/adeCloud/accountCalls.ts` | Opening Files / Git / Terminal / Browser / Desktop / Emulators on sleeping cloud lane & `useStillWatching` | **Fixed:** removed auto-wake on tab click; renders saved Git summary + changed files (`accountCall: "gitSummary"` + `laneWork` + account-answered recent commits), filterable saved lane files (`mentionSnapshot`), saved terminal/CLI scrollback (`savedSessions`/`savedSession`), and lane backups + explicit Wake button; `useStillWatching` runs only for live interactive streams on real interaction events (`pointerdown`/`keydown`/`wheel`/`touchstart`/`input` - no hover) with a 150 s idle cutoff. |
| `apps/desktop/src/renderer/lib/remoteWorkPins.ts` (`useRemoteWorkReach`) | Mounting a remote work view | **Fixed:** connects with `{ background: true }` so mounting never wakes. |
| `apps/desktop/src/renderer/components/prs/LaneMentionChip.tsx` | Clicking a resting cloud lane mention chip | **Fixed:** navigates to `/lanes` without waking. |
| `apps/desktop/src/renderer/state/cloudSavedChats.ts` | Pre-send `updateSession` / chat option toggles on resting cloud chats | **Fixed:** queues supported send settings (`modelId`, `presetId`, `reasoningEffort`, `fastMode`, `fastTier`, agent controls) with the next send and refuses unsupported options while resting instead of waking. |
| `apps/desktop/src/renderer/components/chat/AgentChatComposer.tsx`, `chatAttachmentStaging.ts`, `AgentChatPane.tsx` | Pasting / attaching files on resting/offline remote cloud chats | **Fixed:** stages attachments on device whenever `machineRests || !online` and never falls through to `saveTempAttachment` (fixes both wake and 30 s paste hang). |
| `apps/desktop/src/renderer/components/bots/botAgentChatApi.ts`, `BotSettings.tsx` | Scout chat reads & "Wake to change" button | **Fixed:** guards reads when `home.resting`; "Wake to change" calls explicit `noteCloudPersonStart` + `cloud.machineAction("wake")` + `machines.connect` (`user_button`) instead of read method `getState`. |
| `apps/desktop/src/renderer/components/terminals/SessionBulkContextMenu.tsx`, `commandPaletteThreads.tsx` | Bulk/palette actions on saved resting cloud rows | **Fixed:** excludes `cloudSavedCopy` rows from wake-inducing Pin/Rename/Snooze (keeps account-side Settle/Unsettle). |
| `apps/desktop/src/renderer/components/app/CloudIphoneSheet.tsx`, `apps/desktop/src/renderer/components/apple/CloudIphonePanel.tsx` | Stopping/viewing Cloud iPhone while computer rests | **Fixed:** uses shared `stopCloudPhone` (`isAccountAnsweredPin` + account-server `phoneAccountStop`) and skips `keepCloudPhoneOn` when resting. |
| `apps/desktop/src/renderer/components/chat/chipActions.ts`, `ChatCodeBlockRun.tsx` | Browser tab chip & Run code block on sleeping chat | **Fixed:** skips `builtInBrowser.switchTab` while resting; shows Run confirmation dialog **before** calling `machine.wakeThen` (`user_command`). |
| `apps/desktop/src/renderer/components/cloudLane/cloudLaneActions.ts`, `deleteCloudLane.tsx` | Deleting resting Linux lane without saved backups | **Fixed:** the delete window says that it couldn't check the lane and asks for a tick, with no wake. |
| `apps/desktop/src/renderer/webclient/adapter/federated.ts`, `adapter/cloud.ts`, `adapter/cloudLaneLifeWeb.ts`, `ProjectWelcomePage.tsx`, `WebClientRoot.tsx` | Web project open, deep link, reload reconnect, tool watch idle, delete-lane wake check | **Fixed:** `openProject` builds fallback resting `adeCloudBinding` instead of silent wake; `WebClientRoot` detects resting cloud chats in links and skips resting cloud boxes on reload (`isRestingAdeCloudMachine`); `adapter/cloud.ts` forwards `wake: true` for explicit `workState` checks and tightens active window to 150 s; `cloudLaneLifeWeb.ts` passes `onlyIfRunning: true` to non-waking `exec` calls. |

#### iOS App (`apps/ios/ADE/`)

| Path (`file:line`) | Trigger | Status & rationale |
|---|---|---|
| `apps/ios/ADE/Services/SyncService+Cloud.swift` (`CloudWakeReason`, `wakeCloudComputer`, `isCloudMachineResting`), `SyncService.swift` | Single wake chokepoint & resting-cloud scope | **Added guard:** every wake requires `CloudWakeReason`; `openRestingCloudProjectScope` serves sleeping projects even without `accountIdByCardId`; resting focused cloud machine skips 30-40 s reconnect heartbeats. |
| `apps/ios/ADE/Services/MachineFleet.swift` (`connect`, `wantedKeys`, `cloudServerChanged`) | Fleet connect & foreground reconcile/presence polling | **Fixed:** `connect(..., wake: false)` opt-in default; `wantedKeys` parks resting cloud boxes (stops dead relay dials, 30 s `/machines` polling, and fleet slot burn). |
| `apps/ios/ADE/Services/SyncService.swift` (`connectWorkspaceOwner`, `openProject`, `openProjectAndWait`, `ensureAccountMachineForNavigation`) | Checkout selection, project open, and link navigation | **Fixed:** `connectWorkspaceOwner` defaults `wakeReason = nil` (opening a checkout keeps sleeping computers asleep); `ensureAccountMachineForNavigation` defaults `allowCloudWake = false` (no wake/prompt for sleeping cloud links; `ADEApp.swift` lock-screen Approve/Deny passes `allowCloudWake: true`). |
| `apps/ios/ADE/Views/Hub/HubScreen.swift` (`openHubProject`, `onOpenFolder`, `openHubChat`) | Tapping Hub card, folder chip, or chat on sleeping cloud computer | **Fixed:** never falls through to `openFleetCopy` when `accountIdByCardId` is missing or the checkout owner left the account; opens account or resting-cloud project scope instead. |
| `apps/ios/ADE/Views/Work/WorkRootScreen+Actions.swift`, `Views/Duo/DuoWorkSplit.swift` | Tapping cached CLI/shell row on sleeping cloud computer | **Fixed:** opens read-only `CloudSessionCopyScreen` (loads saved output + explicit Wake button) instead of calling `openProjectAndWait`. |
| `apps/ios/ADE/Services/SyncService+Bots.swift`, `Views/Bots/BotScreen.swift`, `BotSettingsScreen.swift`, `BotMemoryPage.swift` | Scout polling, archive/skill/prompt reads, Wake button | **Fixed:** `nonWakingBotCallMethods` never wake sleeping cloud scouts; `BotWakeLine` and `wakeForHeldMessage` call `wakeCloudComputer` explicitly; `BotMemoryPage.writable` gates on `home.live`. |
| `apps/ios/ADE/Views/Activity/ActivityDrawerSheet.swift`, `App/DeepLinkRouter.swift`, `App/ContentView.swift`, `Views/Work/WorkSessionDestinationView.swift` | Tapping push notification, Activity row, or deep link for sleeping cloud chat/lane/PR | **Fixed:** opens saved copy / account resting scope / GitHub Direct PRs straight away with zero `MachineWakeCard` and zero wake. |
| `apps/ios/ADE/Views/Components/StartOnPicker.swift`, `Views/Hub/ProjectLocationScreen.swift`, `Views/Settings/SettingsMachines.swift`, `WorkNewChatScreen.swift`, `WorkImportSessionScreen.swift` | Machine pickers & Settings saved hosts | **Fixed:** filters cloud computers out of `projectAddTargets`, `spareComputers`, and `savedReconnectHosts`; passes `wake: false` on lane-list reads. |
| `apps/ios/ADE/Views/Work/LiveStageChrome.swift`, `SyncService+RemoteLanes.swift`, `AppControlLiveView.swift`, `AppleDeviceViewer.swift`, `AndroidDeviceViewer.swift`, `MacDesktopViewer.swift` | Live stream keep-awake (`workTools.noteWatching`) | **Fixed:** passes explicit `tool` name (`app-control`, `ios`, `android`, `mac-desktop`) and tightens touch idle cutoff from 180 s -> 150 s. |
| `WorkCloudMachine.swift`, `WorkCloudAtRest.swift`, `CloudLaneAtRest.swift`, `LaneMoveBackend.swift`, `SyncService+CtoHome.swift`, `HubComposerDrawer.swift`, `SyncService+ChatLaunch.swift`, `SyncService+CloudLaneRoute.swift`, `AccountCloudLaunches.swift`, `CloudPaneSheet.swift` | Explicit Wake / Start / Send / Move / Resize / Clear caches / Free buttons | **Kept (`user_button` / `user_message`):** routed through `wakeCloudComputer` / typed `CloudWakeReason` with consistent `cloudNotePersonStart`. |

## Per-repo warm snapshots

Linux cloud launches automatically save an account-scoped warm snapshot of each
repository in the background for free (`repoSnapshots.ts`, `repoSnapshotScrub.ts`,
migration `0106_cloud_repo_snapshots.sql`):

- **Strict account isolation:** Snapshots are keyed strictly server-side by
  `(user_id, repo_key, setup_fingerprint, instance_type, region)` with opaque
  server-generated template names (`ade-rs-<hash>`). Clients never supply a
  snapshot/template name on `POST /cloud/launches` or `POST /cloud/instances`.
- **Zero-disruption background pipeline (`cloud_jobs`, `kind = "repo_snapshot"`):**
  After an eligible cold Linux launch finishes (`state: "done"`) with a clean
  `environment` stage (never while background/`Start now` setup is still running
  or after it ends in a `warning` / failure), the server forks
  the live computer, pauses the fork's brain under `$ADE_HOME/brain.snapshot-hold`
  (never auto-deleted by `brain.paused`'s 120-minute timer; cleared once on a fresh
  container/VM boot by `ade-entrypoint.sh`), runs an allow-list scrub that strips
  all credentials, machine identity, `.ade/`, `.env`, and tokens while preserving
  the clean git checkout, harvested `node_modules/`, and `/home/node/.npm/_cacache`,
  enforces a mandatory 12-second clean-room verification gate, calls
  `POST /v1/instances/{forkId}/snapshot`, and deletes the temporary fork immediately
  (and on any failure/cancellation/cron sweep). A transient `/snapshot` error
  (Agent 37 "busy changing state", unreachable, timeout, 5xx) keeps the scrubbed
  fork and retries on the next job tick (about once a minute) for up to 3 minutes;
  each retry first reads the template and adopts a revision newer than the one there
  before this build's first call, so a build never publishes twice. A build is
  queued only from a computer on its channel's current image, and one that a release
  overtakes stops before publishing (`base_outdated`); the older ready revision stays.
- **Shape-locked lookup & template updates:** `POST /cloud/launches` resolves a
  `ready`/`saving` snapshot matching `instance_type`, `region`, `channel`, and
  `disk_gb <= maxDiskGb` (bumping disk transparently to
  `max(requestedDiskGb, snapshot.disk_gb)`). One rule decides if it is used: its base
  `ade@N` is the image the channel is on now (`isSnapshotBaseCurrent`). So a Beta
  computer always starts on the newest Beta and a Stable one on the newest Stable.
  After a release the first lane starts cold on the new image, and the snapshot is
  made again from that computer once the lane is up. Snapshot-born computers store
  `base_template_version` (`ade@N`) in `cloud_computers.template_version` so idle
  auto-update and rollback continue working cleanly without adding columns to
  `cloud_computers`.
- **Newest code before the start:** a computer made from a snapshot
  (`ADE_REPO_SNAPSHOT=1`) brings its main folder to the newest code of the
  origin's default branch (`setUpRepositoryOnThisMachine` -> `projectCopyService`
  `refresh` -> `syncSnapshotCheckout`). It holds for a new lane, the main folder and
  a runner, for lean (`daex.leanPrimary=true`) and full checkouts. It records the
  cloud git credential helper (a snapshot has none). Verified installs stay outside
  Node’s search path until the destination is checked.
- **Once, before the folder is a project there:** after that, a chat or a person can
  work in it, so nothing moves it (`refresh` runs for a folder that is found, never
  for a registered one, and the outcome is kept in the launch's boot state). A
  computer that stopped inside the update does it again: the lean index it left
  (`index.daex-lean`) says so. Changed files, commits and other branches stay as they
  are all the same.
- **An old copy says so:** when the update fails (no network, no Git sign-in,
  somebody's work in the folder), the launch goes on. A new lane asks the origin again
  in its own Fetch step and warns there. For the main folder and a lane on an existing
  branch, the copy step ends with a warning; the server's record has the same words on a
  step that is done, because the apps wait there at any other state. A runner works on
  the code its chat sends with each command. The log line
  `cloud_boot_launch.clone_done` has `snapshotUsed` (the folder came from a
  snapshot) and `snapshotUpdated` (it got the newest code).
- **Warm installs and refresh:** the temporary fork checks root and nested npm
  installs against the default branch, npm’s install record and locally cached
  archives pinned by SHA-512 (enabled only for computers reporting the
  `snapshot_deps` feature, so older images stay on root lockfile hashes without
  refresh loops during rollout). It saves only complete verified groups, including
  declared workspace links and non-hoisted packages. The snapshot fingerprint
  binds the input files, npm record, links and tree digests. The fork reads
  package contents and checks the digests again after the 12-second gate.
  At startup the runtime trusts the sealed per-account snapshot for payload
  bytes. It checks origin, both checkouts, workspace membership, npm records,
  package directories, links and command eligibility before publishing a
  group by rename or by copy-on-write clone for a managed copy. The verified
  manifest covers npm overrides. Local spares keep their existing rules. Changed inputs, old snapshots without an inventory,
  missing archives, unsupported workspace patterns, required build scripts
  and unsupported clone operations leave the configured install in charge.
  pnpm, Yarn and Bun also run normal setup because they lack equivalent proof.
  The computer asks for a new snapshot (`POST /cloud/snapshots/refresh`) when lockfiles
  changed or the snapshot is >=20 commits behind.
- **First-launch notice & CLI:** Cold eligible first launches surface
  `CLOUD_FIRST_LAUNCH_SNAPSHOT_NOTICE` across desktop, web, and iOS (never shown on
  warm snapshot-born launches). Users can list or delete their own snapshots with
  `daex cloud snapshots [list | delete <id>]` (`GET /cloud/snapshots`,
  `DELETE /cloud/snapshots/:id`). Snapshots are capped at 10 per account (LRU
  evicted), pruned after 14 days idle, deleted on account deletion, and never billed
  against user credits.
- **Timeout/replay adoption parity:** Launches adopted outside the synchronous
  create response (after a Cloudflare 524 origin timeout, replay, list read, or
  minute tick) still populate `cloud_launches.snapshot_info_json` (queueing warm
  builds on completion), touch `last_used_at` on `ready`/`saving` warm snapshots
  without bumping `updated_at`, and emit `ade_cloud_action` once via the winning
  D1 adoption (`adoptedActionAnalytics.ts`). `ade_repo_snapshot` is server-only
  create metadata and stripped from client writes.
