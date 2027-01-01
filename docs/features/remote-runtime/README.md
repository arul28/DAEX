# Remote Runtime

The desktop drives a DAEX runtime (`daex serve`, the "brain") on another
machine. The project lives there; lanes, PTYs, Git, chats and PR actions run
there. The local desktop is a controller and starts no project services for a
remote binding.

The normal transport is **paired**: same-account adoption (no PIN) or Nearby +
the six-digit PIN. Both create device-bound DPoP credentials and carry runtime
JSON-RPC over the machine's sync WebSocket, trying LAN, then tailnet, then DAEX
Relay (when both machines are signed in to one account). **SSH** is the Advanced
path: the same JSON-RPC over `daex rpc --stdio`, with upload or start of the
remote runtime. Relay is not end-to-end encrypted.

The CLI is `daex`; `ade` still works. File, env and service names keep `ade`
for compatibility (`ADE_HOME`, `~/.ade`, `ade.sock`, `com.ade.runtime`,
`ade-<platform-arch>` binaries).

See also [internal architecture](internal-architecture.md) and
[sync and multi-device](../sync-and-multi-device/README.md).

## Source file map

### Connections (`apps/desktop/src/main/services/remoteRuntime/`)

- `remoteConnectionPool.ts`, `remoteConnectionService.ts` — the pool: paired
  first with eligible SSH fallback, replay-safe reads, event gap/epoch handling,
  route-pinned sensitive actions, unknown-outcome errors for non-replayable
  writes, fast redial and the reconnect hold.
- `syncRuntimeTransport.ts`, `syncPortForwardClient.ts` — paired transport and
  preview port forwards.
- `remoteSignIns.ts` (which runtime actions start a provider's browser sign-in),
  `signInCallbackBridge.ts` (its callback port on this computer),
  `main/services/shared/signInReturnPage.ts` (the page it answers the browser with),
  `shared/signInReach.ts` (where a sign-in can be finished from).
- `syncPairedMachineStore.ts` — paired credentials and endpoint history; only
  `forgetEndpoint` removes an address (one that answered as another host).
- `pairedRuntimeRoutes.ts` — route order and failure classification
  (`classifyPairedRuntimeFailure`); two silent failures rank an address last; a
  `4505` relay close is retried once (`isRelayHostReplacedError`).
- `pairedRuntimeErrors.ts` — `PairedRuntimeHelloRejectedError` carries the
  host's `hello_error.code` and identity; `PairedRuntimeRpcOverBudgetError` is
  never "unreachable".
- `remoteBrainStart.ts` — `user` vs `background` connects and the
  `daex brain start` path for a stopped remote brain.
- `remoteEventSetup.ts` — the 2-minute ceiling on event setup
  (`REMOTE_EVENT_SETUP_TIMEOUT`).
- `remoteDialTelemetry.ts` — one record per outage of why dials failed.
- `remoteLinkMeter.ts`, `remoteAttachmentParts.ts` — link-sized bulk reads and
  resendable paste parts.
- `remoteSidecarCache.ts`, `remoteBootstrap.ts` — SSH bootstrap and the release
  download of a missing `ade-<target>` sidecar.
- `remoteTerminalUpdate.ts` — `daex brain update` typed into a terminal for a
  Windows machine that cannot self-install.
- `connectionDoctor.ts` and `apps/desktop/src/shared/connectionDiagnosis.ts` —
  Test connection and the one wording module for failures.
- `remoteLinkLiveness.ts` — is a link still alive: the two-ping check
  (`checkLinkAlive`), one check per link at a time (`SharedLinkChecks`),
  `RemoteLinkSilentError`.
- `conditionalActionCache.ts` — results with the host's etag, kept across a
  redial, scoped by the paired host and the account.
- `apps/desktop/src/shared/remoteConnectionPhase.ts` — the one owner of a
  connection's phase (`live`, `held`, `redialing`, `offline`), the fast redial
  window (`REMOTE_FAST_REDIAL_WINDOW_MS`) and the 8 s pending-silence check
  (`REMOTE_PENDING_SILENCE_CHECK_MS`). Main and the renderer both read it.
- `apps/desktop/src/shared/hostGoingAway.ts`, `apps/ade-cli/src/services/runtime/hostGoingAwayState.ts` —
  live `host_health.goingAway` announcements (sleep, quit, drain, cloud rest)
  and local-clock parsing shared across brain, desktop, web client, and iOS.
- `apps/desktop/src/shared/readTimeoutPolicy.ts` — unified replay-safe read
  timeout tiers (`light` 8 s / 15 s slow link vs `heavy` 25 s) shared across
  desktop main (`remoteConnectionPool.ts`) and renderer (`machineReadTimeout.ts`,
  `projectMachines.ts`, `crossMachineLanes.ts`, `useTimelineStore.ts`).
- `attachmentUploadRoute.ts`, `attachmentUploadClient.ts` — HTTP attachment
  upload on direct routes.

### Desktop main and preload

- `apps/desktop/src/main/services/ipc/runtimeBridge.ts` — the runtime IPC
  boundary: targets, connect, project open (per-window generations), action /
  sync / event dispatch, port forwards, `updateAndRestart`, `callMachineMethod`
  for main-process callers with no binding.
- `apps/desktop/src/main/services/ipc/runtimeEventSubscriptionRegistry.ts` —
  event subscriptions keyed by sender, binding and category; idle entries
  expire after 180 s.
- `apps/desktop/src/preload/preload.ts` — routes runtime APIs to the active
  binding or an explicit pin (`callPinnedOrBoundRuntimeActionOr`); the bridge is
  `satisfies Window["ade"]`, so a missing `pin` does not compile.
- `apps/desktop/src/preload/pinnedRuntimeEvents.ts`, `remoteTargetGate.ts` —
  event pumps for pinned bindings; the preload answers for a manually
  disconnected machine.
- `apps/desktop/src/preload/windowBindingChanges.ts` — the one owner of which
  tab the window has in front: binding changes in the order asked, a warm tab to
  the front at once, and the failed front (a warm tab whose open failed).
- `apps/desktop/src/main/services/machines/machineConnector.ts` —
  `machines.connect` (one flight per machine).
- `apps/desktop/src/main/services/account/accountBridge.ts`,
  `localMachineIdentity.ts` — account adoption and the local machine identity.
- `apps/desktop/src/main/services/projects/windowTabRootAuthorization.ts` —
  which local roots a window may act on.
- `apps/desktop/src/main/services/chat/sessionInputOrigins.ts`,
  `apps/desktop/src/shared/sessionInputOrigin.ts` — which desktop last messaged
  a chat.
- `apps/desktop/src/main/services/builtInBrowser/` — remote browser requests and
  calls (`remoteRequestClaims.ts`, `builtInBrowserRemoteCalls.ts`,
  `builtInBrowserCdpPage.ts`).

### Local brain and its service

- `apps/desktop/src/main/services/localRuntime/localRuntimeConnectionPool.ts` —
  the local brain connection: compatibility window (`minCompatibleProtocol` vs
  `RUNTIME_COMPAT_LEVEL`), service install and repair backoff, the app-fallback
  brain (`--no-sync`, "Fix it" banner), `probeMachineRuntimeIdentity()`,
  `olderBrainRetirement.ts`.
- `apps/desktop/src/main/services/runtime/projectRecoveryService.ts`,
  `lastFailureStore.ts` — diagnosis, ordered repair, `restartBrain()`; see
  [storage and recovery](../storage-and-recovery/README.md).
- `apps/ade-cli/src/serviceManager/` — launchd, systemd and Windows supervisor
  install; `serviceHandover.ts` (one handover for all three);
  `runtimeServiceBudgets.ts` (every start timeout in one file);
  `installLaunchdWatchdog.ts`; `windowsSupervisor.ts`.
- `apps/ade-cli/src/services/runtime/` — `brainHeartbeat.ts`,
  `brainWatchdogCheck.ts`, `brainCleanIdleExit.ts` (the clean idle exit: gate,
  exit codes, record, monitor), `brainIdleMemory.ts` (quit-time and
  quit-turn agent release), `brainStartupState.ts`, `connectWhileServiceStarts.ts`,
  `awaitRuntimeServiceEndpoint.ts`, `machineUpdateAndRestart.ts`,
  `machineUpdateInFlight.ts`, `desktopAppUpdateBridge.ts`, `hostStallRecord.ts`.
- `apps/ade-cli/src/services/account/accountOtherMachines.ts` and
  `apps/ade-cli/src/services/sync/headlessHostedLaneShares.ts` — the clean idle
  exit's account-machines and hosted-shares reads.
- `apps/ade-cli/src/services/projects/` — machine project registry, lazy
  per-project scopes (startup boots only the sync-host project),
  `projectIconResolver.ts`.
- `apps/ade-cli/src/multiProjectRpcServer.ts` — `projects.*` (list with icons,
  `inspectRemoval` / `removeCopy`, handoff storage preflight), `sync.*`,
  `runtimeEvents.*`, `machine.updateAndRestart`, `machine.bootIdentity` (which
  brain answers and since when, for `daex doctor --machine`),
  `machine.diagnostics` (owner-only compact redacted diagnostic report for
  remote/cloud bug reporting).
- `apps/ade-cli/src/backgroundActionJobs.ts`, `connectionLinkSummary.ts`,
  `lib/brainConnectionLoss.ts` — long actions by id, link summaries,
  `brain_connection_lost`.
- `apps/ade-cli/src/services/builtInBrowser/` — `remoteBrowserForwarder.ts`
  (desktop request/call forwarding and fallback), `linuxBrowserTabs.ts`,
  `linuxChromium.ts` (supervised headless Linux Chromium tabs).
- `apps/ade-cli/src/services/account/machineBridge.ts`,
  `agentMachineBridge.ts`, `pairedRemoteConnector.ts` — brain-to-brain pools and
  `daex machines connect`; see
  [cross-machine agents](../sync-and-multi-device/cross-machine-agents.md).

### Renderer

- `apps/desktop/src/renderer/components/remoteTargets/` — the Machines panel:
  rows (`SavedMachineRow.tsx`, `MachineIdentity.tsx`, `remoteMachineModel.ts`),
  `RemoteErrorCard.tsx`, `ConnectionRouteDetails.tsx`,
  `ConnectionDoctorPanel` (with `HostStallNote` and the recent-freeze list
  from `renderer/lib/hostStallToast.ts`), `machineUpdateStatus.ts`,
  `machineUpdates.ts`, `MachineUpdateImpact.tsx`.
- `apps/desktop/src/renderer/components/app/projectTabGrouping.ts`,
  `apps/desktop/src/shared/projectIdentity.ts`, `machineIdentity.ts` — one tab per
  repository (joined on git origin); `THIS_MACHINE_ID`, `machineDisplayName`.
- `apps/desktop/src/renderer/state/crossMachineLanes.ts`,
  `connectRepositoryCopies.ts` — the cross-machine Work union and background
  joins; `crossMachineLaneMemory.ts`, `crossMachineSessionFeeds.ts` — its kept
  slices and its event feeds ([Lanes](../lanes/README.md#switching-projects-and-machines-that-drop)).
- `apps/desktop/src/renderer/state/machineReadTimeout.ts` — how long one read
  of another machine may take (8 s, 25 s in slow-connection mode).
- `apps/desktop/src/renderer/state/accountOwnedCaches.ts`,
  `accountScopedStorage.ts` — the registry of caches of other machines' data,
  dropped on a sign-out or a change of account
  ([Architecture › Account-owned caches](../../ARCHITECTURE.md#account-owned-caches)).
- `apps/desktop/src/renderer/components/app/useRemoteOpenFailureBanner.tsx` —
  the "Can't reach <machine>" banner of a warm tab whose open failed.
- `apps/desktop/src/renderer/lib/chatMachineRouting.ts`,
  `components/chat/ChatRuntimeScope.tsx`,
  `components/terminals/useWorkMachineRouter.ts` — per-session pins.
- `apps/desktop/src/renderer/components/lanes/laneMachines.ts`,
  `apps/desktop/src/shared/laneDivergence.ts` — the machine choice at lane
  creation and the push guard.
- `apps/desktop/src/shared/slowLinkMode.ts`,
  `apps/desktop/src/shared/backgroundActionJob.ts` — slow-link rule and
  background jobs.

### DAEX Cloud (brain side)

- `apps/ade-cli/src/services/cloudChats/` — `cloudChatUploader.ts`,
  `cloudRestSave.ts`, `cloudChatMessageQueue.ts`, `chatIdleWait.ts`,
  `cloudChatRestore.ts`.
- `apps/ade-cli/src/services/account/cloudBootLaunch.ts`,
  `accountLaneIndexPublisher.ts`.
- `apps/ade-cli/src/services/power/cloudPrepareStop.ts`, `cloudKeepAwake.ts`.
- `apps/ade-cli/src/services/github/cloudGitIdentity.ts`.
- `apps/desktop/src/main/services/adeCloud/` — see [DAEX Cloud](../ade-cloud/README.md).

### Build and install

- `apps/ade-cli/scripts/build-static.mjs` — the `ade-<platform-arch>` SEA binary
  and `.native.tar.gz`.
- `apps/ade-cli/scripts/install-runtime.sh`, `install-runtime.ps1` — the
  install scripts.
- `apps/desktop/scripts/runtime-resource-targets.cjs`,
  `materialize-runtime-resources.mjs`, `validate-runtime-resources.mjs`,
  `assert-runtime-resource-target.mjs` — runtime resources for packaging.

## Gotchas / fragile areas

- **Every action goes to the item's own machine.** Pass the item's pin
  (`pin?: OpenProjectBinding | null`) through `callPinnedRuntimeAction` or
  `callPinnedOrBoundRuntimeActionOr`. A call with no pin goes to the tab's
  machine; it works locally and fails with "Chat session '…' was not found" when
  the item is elsewhere. `null` is only for this computer's machine-global calls
  in Settings.
- **Where to read the pin:** `useChatRuntimeScope().pin` (and
  `.isActiveBinding`) in a chat subtree; `foreignRow.binding` or
  `useWorkSessions().resolveSessionRuntimePin` on Work; `LaneMachine.pin` on
  Lanes; `useSettingsMachineScope().pin` in Settings. "Another machine" UI reads
  `isActiveBinding` or `usePinTargetsTab`, never a null pin.
- **Keep the pin for the whole flow**, and key effects on `pin?.key`, not the
  object.
- **A new action must be reachable remotely**: an action domain and an
  `actionPolicy` entry, or the remote brain refuses it.
- **Writes are not replayed after a drop.** Only `isReplaySafeAdeAction` actions
  replay; the rest report an unknown outcome.
- **`crossMachineLanesByMachineId` lives only in the root store.** Use
  `useRootAppStore` hooks; `useLanesForPin` is the only lane list a pinned lane
  id may resolve against (lane ids are unique per machine).
- **List this computer's folders with `useWithCatalogFolders`, or find one with
  `findThisComputerProject`** (`state/thisComputerCatalog.ts`), never
  `project.listRecent` alone. The recents are capped and miss a clone only the
  brain registered, and its lanes and chats then show nowhere. Compare folders
  with `normalizePathForComparison`.
- **An account-answered pin never dials.** A resting DAEX Cloud lane is read
  from the account server; opening it never wakes the computer
  (`CloudComputerAsleepError` opens the DAEX Cloud tab instead). See
  [DAEX Cloud](../ade-cloud/README.md#daex-cloud-with-no-computer-of-your-own).
- **A liveness ping never dials.** It goes on the open connection only
  (`pingOpenLink`); with none it fails as a closed link. A dial is a use of a
  DAEX Cloud computer and would wake one that went to sleep.
- **Read a connection's phase from `connectionPhase()`**
  (`shared/remoteConnectionPhase.ts`), never from the status fields. Lists,
  the "Run on" default and the union must agree on what "reconnecting" means.
- **A cache of another machine's data registers for account drops**
  (`registerAccountOwnedCache`), and a read keeps its answer only while
  `isReadStillOwned(copyKey, stamp)`.
- **A dev desktop never auto-connects** (`explicitConnectOnly`), because a paired
  host keeps one connection per device and every DAEX on a computer shares the
  pairing. `ADE_DEV_REMOTE_AUTOCONNECT=1` turns it back on.
- **Diagnose tailnet ports with `netstat -an -p tcp` or `tailscale serve
  status`, not `lsof`**: tailscaled runs as root, so a user probe reports its
  ports as free.

## User model

A **remote target** is another DAEX machine reachable by a paired route, SSH or
both. A **remote project** is a path registered with that machine's runtime
(`projects.add`). Opening one copies nothing; Git moves code between clones, and
**Continue on another machine** is the explicit chat handoff
([cross-machine session handoff](../sync-and-multi-device/cross-machine-session-handoff.md)).

Direct trust (Nearby + PIN, SSH) lives on this desktop and survives an account
switch, but not a sign-out: signing out forgets every saved machine. Account
adoption is account-owned: tagged with the Clerk user id and removed on
sign-out or account switch. A changed SSH host key or host pairing identity
needs explicit trust again.

A pairing still running when a sign-out lands saves nothing: the desktop and
the phone each count sign-outs, and a pairing that sees a new one takes back
the credentials it wrote. Remote recents leave with the machines; a sign-out
the brain handled while the desktop was closed is recorded in
`secrets/machines-forgotten-at.json`, and the desktop drops its remote recents
on launch when that is newer than its own `remoteRecentsForgottenAt` and it is
still signed out.

## One repository, many machines

A repository is one tab; checkouts on different machines (same normalized git
origin) are a machine dropdown inside it. "Remote" is never a machine name
("This computer", "MacBook Pro (97)"). The tab's machine drives Lanes, PRs,
Files and Run. Two things are wider:

- **The Work sidebar is a union** of in-flight sessions on every connected
  machine for this repository. Offline machines' rows are hidden, not deleted
  (rows leave after the machine is gone, proves the repo missing, or is
  unreachable 24 h).
- **A session owns its Work tools.** Opening a chat, CLI or shell from the union
  streams it from its machine with pinned calls; the tab stays bound where it
  was. Clicking a foreign *lane* is the explicit machine switch.

Lane creation picks the machine (by origin; a folder-name match is a guess that
never rebinds). Push warns when another machine holds the same branch with
unpushed commits (`laneDivergence.ts`). Removing or disconnecting a machine falls
the tab back to another checkout; only a repo that lives nowhere else closes.

## Connect flow

1. **Connections › Machines** lists same-account machines, plus Bonjour and
   Tailscale discovery (this machine's own advertisement removed, routes for one
   machine merged). Discovery also runs at launch and on wake. Its **Remove
   from account…** signs a machine out and **Forget…** only hides it; see
   `docs/features/sync-and-multi-device/README.md` › Remove from account and
   Forget.
2. **Same-account connect** dials the directory-verified Relay; when the row
   carries the host's Ed25519 `pubkey`, adoption may also use Tailscale and LAN
   with sealed `ade-adopt-v1`
   ([sync security model](../sync-and-multi-device/README.md#security-model)). A
   host-identity failure aborts at once. A connect locks only its own row; its
   Cancel is a manual disconnect. A relay host can acknowledge
   `pairedHelloAfterAdoptionV1` inside the sealed reply. The desktop then
   holds the socket for up to five seconds for the same pairing and endpoint.
   The host still requires a fresh paired hello and relay authorization before
   granting RPC access. A host without this capability gets a separate dial.
3. **Paired connect** dials LAN → tailnet → relay, preferring recent successes.
   After `hello_ok` it needs `features.rpcChannel`, then opens runtime JSON-RPC
   and the port-forward channel. Relay needs this client signed in to the same
   account as the host; otherwise **Sign in to DAEX**.
   A desktop advertising `rpcProjectListV1` gets the catalog through
   `projects.list`. The host skips the duplicate catalog in the hello, reads
   checkout metadata asynchronously and waits up to 175 ms for icons. Up to
   four processes resolve six roots each. A failed batch retries roots
   individually, and slow answers can populate the cache for the next list.
4. **SSH fallback** happens only for a paired target that came from an Advanced
   SSH route; Nearby routes are never reinterpreted as SSH.
5. **SSH (Advanced)**: host, user, port, optional key (else ssh-agent and
   `~/.ssh/config`). A default `~/.ssh` key with a passphrase is skipped, so
   ssh-agent (on Windows the OpenSSH Authentication Agent pipe) signs; a chosen
   one with no agent gets a message, not an ssh2 parse error. The host-key scan
   reads no private key. Unknown host keys need **Trust & connect**. Each alternate
   route goes as `-o HostName=<route>` so the saved `Host` alias still applies;
   `StrictHostKeyChecking=yes` always. One 45-second startup deadline covers
   account resolution, paired dials and the SSH probe matrix.
6. **SSH bootstrap** detects the platform (`uname -sm`), uploads the runtime,
   native deps, PTY worker and agent skills into the channel home when missing
   or stale, then asks the runtime to authorize this desktop as a paired device
   and upgrades the target to paired-first. Windows clients need the OpenSSH
   Client (`Add-WindowsCapability` is named when missing). On a Windows host
   the platform probe reports each machine-home name (folder, link, file,
   missing, holds state), and the bootstrap uses `.daex` (`.daex-alpha`), or
   the old `.ade` only when that is the real folder
   (`chooseWindowsRemoteHomeName`). It never names the `.ade` junction the
   folder move leaves: Windows refuses to create folders through it over SSH
   ("untrusted mount point").
7. Pick or register a remote project (`projects.add { rootPath }`).

Targets persist `autoConnect` (Connect turns it on, Disconnect off) and this
computer's `slowLinkMode`. Implicit reconnects back off 30 s → 5 min forever,
except failures no redial fixes (pairing or identity rejected, account will not
vouch), which wait for the person. Remote recents are keyed
`remote:<targetId>:<projectId>`. Alpha uploads to `~/.ade-alpha/`; Beta is a
track of the normal install.

`daex machines connect` uses the same target registry and paired store; an
account-created SSH-shaped record is adopted into the paired store or fails
closed, never retried as SSH.

### A remote machine whose brain is not running

The POSIX SSH relay runs `daex --socket … --timeout-ms … rpc --stdio`, which never
spawns a brain, so a stopped machine answers `ENOENT` / `ECONNREFUSED`. The timeout
is the longest call this side makes (`runTests`): a relay that gives up first
cancels the call on the remote brain.

- A connect the person asked for (`"user"`) runs `daex brain start --text` over
  SSH and redials every 2 s for up to 90 s (`REMOTE_BRAIN_SOCKET_WAIT_MS`).
- A background connect never starts a brain; nor does a layout with service
  install disabled (`ADE_DISABLE_RUNTIME_SERVICE_INSTALL=1`, Alpha).
- The error names the command to run on that machine. A Windows remote starts a
  brain from the relay itself, so the message shows the PowerShell command.

Time limits: paired `ade/initialize` + first `projects.list` 30 s
(`PAIRED_RUNTIME_HANDSHAKE_TIMEOUT_MS`); SSH 90 s; event setup 2 min
(`REMOTE_RUNTIME_EVENT_SETUP_TIMEOUT_MS`), with the IPC budget for
`streamEvents` just above it so main names the step that hung. When the brain's
socket drops under the relay, calls in flight get `brain_connection_lost` with
structured data only (brain state, heartbeat age, errno, log event names).

### When the connect fails, the user reads one sentence

Main classifies the attempts and picks the dominant cause
(`RemoteRuntimeConnectErrorInfo.failure`); the UI keys headline and action on
it, never on message text. Hosts, ports, durations and the diagnostic id stay in
the collapsed **Details** (`ConnectionRouteDetails.tsx`).

| `hello_error.code` | Attempt failure |
| --- | --- |
| `repair_required`, `auth_failed` | `pairing` |
| `relay_account_required` | `authentication` |
| `connection_attempt_superseded` | `superseded` (not a fault) |
| `invalid_hello`, `protocol_version_mismatch` | `protocol` |

A host that names itself in `hello_error.host` but is not the saved host is
`identity` (`PairedRuntimeHostMismatchError`) and the address is forgotten.
**Pair again** appears only when the rejecting machine is in this account's
directory; nothing re-pairs on its own. Account adoption keeps its own classifier
(`classifyAccountMachineAdoptionFailure`).

### Which part failed: the connection doctor

- **Test connection** (`ConnectionDoctorPanel`, `connectionDoctor.ts`) probes
  every route; relay close `4501` is `host_offline`, an unresolvable relay name
  is `no_network`. A probe hello sets `peer.connectionPurpose: "probe"`; against
  a host without `features.connectionProbe` while this app is connected, it only
  opens routes, so it cannot supersede the live connection. Each route that
  answers its pings reports the ping count and the p50 and p95 round trip.
- **Check** on the This computer card (`sync.checkReachability`,
  `hostReachabilityCheck.ts`) asks this computer's brain: listener, relay control
  and bridge, a real relay self-probe, Tailscale (including an exit node that
  blocks the relay), account, recent freeze.
- **On <machine>** runs the same check on a connected remote machine.
- **A frozen host says so.** `hello_ok.hostHealth.lastStall` (for 5 minutes,
  with an age) and `hostHealth.storageWait` (a folder waiting on a permission
  prompt, also pushed as a `host_health` envelope) let clients show "DAEX there
  was too busy to answer" or "macOS is asking on Studio's screen…" instead of a
  network error. See
  [storage and recovery](../storage-and-recovery/README.md#a-folder-waiting-on-a-permission-prompt).
- **Recent freezes.** The toast says when the machine recovered and how long
  it paused. Desktop and web show the Cloud lane when the account's local
  index matches the reporting machine. Web maps the reporting environment to
  its account machine key. If either lookup arrives late, the visible notice
  updates in place without extending its timer. A restart or CPU overload
  keeps a warning with details. An unexplained pause gets a brief information
  notice. The Connection Doctor keeps the last five freezes per machine from the past 24 hours in this
  window (`renderer/lib/hostStallToast.ts` `recordHostStall` /
  `recentHostStalls`) and lists them under **Recent freezes**, one row each:
  time · cause (`hostStallShortCause`: `CPU 21/8`, `restarted`, `folder wait`,
  `busy`) · length. One freeze reported again on each reconnect is one row;
  a freeze the panel's own note (`HostStallNote`) already shows is not listed
  again. Nothing is stored on disk.
- **A host that knows it is going away says so.** Before OS sleep/suspend,
  graceful quit/drain, or a DAEX Cloud idle rest, the brain records the reason
  in `hostGoingAwayState.ts` and pushes `hostHealth.goingAway: { reason,
  startedAgoMs }` over every live `host_health` link (and in
  `hello_ok.hostHealth`). Desktops, the hosted web client, and iOS react in one
  round trip instead of waiting 22–30 s for silent-link detection: `cloud_rest`
  transitions straight to resting, `sleep` closes the link to `idle` and starts
  the return watch without fast-redialing or recording a slow-link drop, and
  `quit`/`drain` drops the dying link cleanly.
- **One read timeout rule (`shared/readTimeoutPolicy.ts`).** Every replay-safe
  read across desktop main (`remoteConnectionPool`), desktop renderer
  (`machineReadTimeout`, `projectMachines`, `crossMachineLanes`,
  `useTimelineStore`), and CLI uses one rule per kind of read:
  `light` reads (in-memory, SQLite, small files, status metadata) fail in **8 s**
  on a healthy link (**15 s** in slow-link mode), while `heavy` reads (git
  diffs/status, `lane.list({ includeStatus: true })`, PRs, history operations,
  large file trees, ripgrep search, transcripts) get **25 s**.
- **Default opt-in terminal output (`ptyDataIds`).** Windows start with
  `ptyDataIds: []` so background printing shells on connected machines send no
  `pty_data` frames until a `TerminalView` explicitly subscribes to a `ptyId`.

## Compatibility warnings

Version and capability skew do not fail a connect. `ade/initialize` returns
`capabilities.machineProjects`; missing ones (`browseDirectories`, `create`,
`clone`, …) become `compatibilityWarnings`, and the pool refuses the matching
call with a self-describing error. The row's version chip shows `X → Y`; the
older machine is the one to update. A channel mismatch or a fallback to another
channel home is also a warning.

## Runtime artifact layout

macOS, Windows, and Linux `.deb` desktop installers do **not** bundle
`Resources/runtime/` (`ade-<platform-arch>` + `.native.tar.gz`) — local desktop
runs execute `DAEX Brain` / `ADE.exe` with `Resources/ade-cli/cli.cjs`, and
remote SSH setup downloads the matching target's standalone release assets on
demand. Only the **Linux AppImage** still bundles its host runtime sidecar
(`appImageRuntime.ts` materializes it because AppImage mounts are temporary),
staged in `afterPack` when `ADE_LINUX_APPIMAGE_BUILD=1`.
`runtime-resource-targets.cjs` is the one target list (`darwin-arm64`,
`darwin-x64`, `linux-arm64`, `linux-x64`, `win32-x64`) and modes:
`ADE_RUNTIME_TARGET=<target>` (exclusive; `build-linux-release`),
`ADE_RUNTIME_RESOURCES_ALLOW_HOST_ONLY=1` (local Linux packaging), or full.
`afterPack`, `validate-mac-artifacts.mjs`, `validate-win-artifacts.mjs`, and
`validate-linux-artifacts.mjs` reject any `Resources/runtime/` payload in macOS,
Windows, and Linux `.deb` packages. Packages also carry
`apps/desktop/resources/agent-skills/`, which SSH bootstrap copies into the
remote DAEX home.

Local dev packaging (for testing SSH bootstrap from an unpublished dev build):

```bash
npm --prefix apps/ade-cli run build:static -- --target <target> --out-dir ../desktop/resources/runtime
```

### Sidecar fetch fallback

A packaged desktop provisioning any remote machine downloads the target's
runtime sidecar (`remoteSidecarCache.ts`, entry point
`resolveBootstrapRuntimeSidecars`): bundled (Linux AppImage or local dev
`resources/runtime/`) → cache → release, at **this desktop's exact version** (a
dev build is `unavailable`). Assets are checked against the release's
`SHA256SUMS`, staged, and published atomically to
`<ade home>/runtime-sidecars/<tag>/<target>/`. `unavailable` is never fatal;
`network` is fatal only for a first-time install (surfacing a clear offline
error, while already-installed remotes reconnect offline); `checksum` is always
fatal.

## Standalone runtime install

```bash
curl -fsSL https://daex.dev/install.sh | sh
```

```powershell
irm https://daex.dev/install.ps1 | iex
```

`apps/web/api/install.ts` proxies the release assets. The script
(`apps/ade-cli/scripts/install-runtime.sh`) downloads the binary, native archive
and `SHA256SUMS`, verifies them, installs to `$ADE_INSTALL_DIR` (default
`$ADE_HOME/bin`), runs `daex brain start` (not `serve --install-service`, which
would register the brain at role `agent`), then hands off to `daex setup`.
Overrides: `ADE_VERSION`, `ADE_INSTALL_DIR`, `ADE_RELEASE_REPO`, `ADE_HOME`.
Windows 10 22H2 / 11 x64 are supported (PowerShell 5.1+, `tar.exe`); WSL, ARM64
and Windows Server are not.

A headless machine is reachable as an SSH target, or published to the account
with `daex connect` (`--headless` over SSH); no project is needed. It updates with
`daex update` on the machine: the same `machine.updateAndRestart` as the
phone's button, with `updateOnly` so nothing newer restarts nothing. `daex
update --machine` is refused, because the agent bridge cannot run a `cto`
method on another machine. `daex brain update --text` is the
fallback with no brain (staged under `$ADE_HOME/runtime/updates/`, verified,
promoted, service restarted).

### What a standalone brain finds without an app

- **Native helpers** (`nativeHelperPaths.ts`, `simHelperClient.ts`): beside its
  binary, then `$ADE_RUNTIME_ROOT/native/`, then the installed DAEX app's
  resources (the app recorded in `$ADE_HOME/runtime/desktop-app.json`, the
  channel's app in `/Applications`, then a Spotlight hit that passes
  `codesign --verify --strict` with the right team). The Mac Desktop driver
  comes from the app's signed copy, because privacy grants belong to it.
- **The agent CLI** (`bootstrap.ts`): a SEA uses its own executable as the CLI
  entry (`ADE_CLI_PATH`, shim folder on `PATH`); skills from
  `$ADE_RUNTIME_ROOT/agent-skills`, then `$ADE_HOME/agent-skills`, then the app.

## What works remotely

Lanes, chats, PTYs, files and watchers, Git, PRs, stacks, conflict and issue
sessions, handoff acceptance and event streams all route to the remote runtime.
Lane preview URLs open through a local TCP forward. A remote tab shows the
host-resolved project icon (inlined on `projects.list`). Agent CLI download and
sign-in cards run on the chat's machine.

### Switching to a tab on another machine

A remote chat can reuse its transcript for five seconds when the project
binding, connection and cached events still match. A new binding without a
matching snapshot starts its own read immediately. Invalidation and reconnect
both trigger reconciliation, as does expiry while the chat remains open.

A warm tab on another machine or on DAEX Cloud comes to the front at once from
its cached view, with no veil; its open runs behind it
(`preload/windowBindingChanges.ts`, the one owner of which tab is in front).
The open can answer with a new folder for the same copy (a computer that moved
its data folder keeps the copy's id); the store then moves the project with its
tab, because the app shows a project whose folder is not its tab's as a folder
of this computer. When that open fails, the tab stays in front, readable, under a "Can't reach
<machine>" banner with **Try again** (`useRemoteOpenFailureBanner.tsx`). The
banner clears by itself when that machine's link comes back. Details:
[Architecture › Typed preload](../../ARCHITECTURE.md#51-typed-preload).

### Which desktop shows it

Two desktops can show one chat. Preload stamps `chat.sendMessage`,
`chat.steer` and a CLI Enter with `inputOrigin: { clientId, local }`
(`window.ade.app.desktopClientId`); the runtime keeps the last stamp per session
in memory, and an unstamped message (phone, CLI, agent) resets it. Agent calls
cannot supply a stamp. `daex ui show`, floating offers, forwarded browser opens
and Apple drawer reveals carry `targetClientId`; a desktop acts only when the
target is empty or its own id. Unacknowledged requests follow the sender only
while its last message is under 10 minutes old (`RECENT_INPUT_ORIGIN_MS`).
Unknown means every desktop acts.

### Dev servers on another machine

The owning runtime detects dev servers (terminal output, shell output, a
listener scan), publishes `dev_server_event`, and answers
`work_tools.listDevServers` / `work_tools.probePort`. Clicking opens the page in
this desktop's DAEX browser through the tunnel; nothing opens by itself.

### Provider sign-ins on another machine

Many browser sign-ins send the browser back to `http://localhost:<port>`, and
the program that waits there runs on the project's machine. The desktop app
listens on that port here and passes the one callback through a port forward.
Linear (the person's own and the agent install) and OpenCode integrations
with a localhost callback use it. Other OpenCode methods, such as device
codes, need no port forward. The pages call the same runtime actions for
every machine. Main sees the start in `remoteRuntimeCallAction`.

- **The address comes from the sign-in link in the machine's own answer** (one
  `redirect_uri` on `localhost`, `127.0.0.1` or `[::1]` with a port, and one
  `state`). No window names a port or a path.
- **Only the callback crosses**: `GET` on that path, with this exact `Host` and
  the link's `state`. A wrong state is answered here, because most of
  OpenCode's sign-ins end on one. No cookie goes either way, and the machine's
  page runs no script here.
- **DigitalOcean answers in the address's `#` part**, so its page may run its
  script and post to `/auth/token`; the post needs the page's own `Origin` and
  the state.
- **Before the browser opens**, a check request must reach the machine's
  listener. A port in use here or there, an old host and a dead link each give a
  sentence that names the computer.
- **One callback, then the port is free.** A cancel, a newer sign-in on the same
  port, a disconnect, the machine's removal and ten minutes free it too, and
  cancel on the machine. A callback lost to a dropped link can be reloaded.
- **DAEX Web cannot listen on a port**: `signInFinishesHere` turns those methods
  off there, with the reason. A new provider sign-in that returns to localhost
  needs a row in `remoteSignIns.ts`.

<a id="the-ade-browser-for-a-remote-chat"></a>

## The DAEX browser for a remote chat

The brain normally proxies browser commands to Desktop. A pin
changes where `localhost` points and which desktop answers.

- **Loopback tunnels.** For a remote pin, `localizeRemoteLoopbackUrl` rewrites
  `localhost`, `127.0.0.0/8`, `[::1]` and `0.0.0.0` onto a per-(machine, port)
  forward. The first use of a new pair needs a person's yes ("Always for this
  lane" is remembered).
- **Headless Linux.** When Desktop is unavailable on DAEX Cloud Linux or a
  Linux brain without a display, `remoteBrowserForwarder.ts` can open an
  HTTP(S) page in sandboxed Chromium as a non-root user (`DAEX_CHROMIUM_PATH`
  selects a custom binary). `--here` keeps the page on that machine.
  Each new tab gets a temporary profile. `--isolated` always creates a fresh
  one. The runtime uses the existing CDP attachment and observation engine
  over an ephemeral loopback port on Cloud or private pipes on a shared host.
  The Python 3 supervisor reaps Chromium and removes the profile on close
  or runtime exit. Explicit desktop refusals still apply. Named profiles,
  visible panels, local file previews, downloads and Desktop-only commands
  (`emulate`, `find`, `drag`, `select-option`, `upload`, `har`, `settle`,
  `signin`, `handoff`) require Desktop.
- **Other fallbacks.** `daex browser open` on a headless brain returns
  `forwarded_to_desktop` when a desktop holding a pin for that lane runs it and
  acknowledges. `remoteRequestClaims.ts` lets only the first panel answer. When
  no desktop takes a chat's open, the brain opens the URL on that chat's
  lane's own screen (`openOnOwnScreen` in `remoteBrowserForwarder.ts`, then
  `openOnLaneScreen` in `macDesktopService.ts`, starting a private screen if
  needed) and answers `opened_on_lane_screen`; a scout's page goes to the
  scout's own screen. A personal chat and a caller with no chat (placed by its folder, which only `daex screen` sees)
  keep the next step, `daex screen open <url>`. On Windows it starts only a
  private screen that can start now: with no saved password, a host that
  cannot open one, or host facts the helper did not report, it starts
  nothing, because the private seat waits for a password typed on that PC
  and nobody is there; the next step tells the agent to ask
  for the main desktop with the consent card (`daex screen start --shared
  --reason "…"`), since only the person's yes may start that seat.
- **The browser where the user sits.** Agent `daex browser` commands run in the
  desktop that sent the chat's last message, when that is not the agent's
  machine. `BUILT_IN_BROWSER_METHOD_ROUTES` (`desktopBridgeMethods.ts`) gives
  each method a route (`open`, `user-desktop`, `local-file`, `agent-machine`);
  `remoteBrowserForwarder.ts`, `remoteBrowserTabHosts.ts` (one task stays on
  one machine) and `renderer/lib/remoteBrowserCallHost.ts` carry it. Falls back
  to the agent's machine when no desktop answers within 4 s, the last message
  came from the phone or CLI, or `--here`. `upload`, `har` and `record` need a
  local tab. Every result names where it ran (`browserHost`).
- **Chat links** open the chat machine's `localhost` in the DAEX browser.

## A slow or dropping link

Each machine connection measures itself; nothing is global.

- **Slow-connection mode** (`shared/slowLinkMode.ts`): on when two of the last
  three round trips are ≥400 ms or two drops in five minutes; off after five
  round trips under 250 ms with no drop. A ping delayed by a brain freeze
  (`hostFrozenMs`) is not a sample. The state rides the connection snapshot as
  `slowLink` (no new poll). Per machine and per computer: **Automatic**,
  **Always on**, **Off** (`remoteRuntime.setSlowLinkMode`). It holds transcript
  pictures behind a `Show picture` tile and makes plain shells type ahead.
- **Far** (≥150 ms on, <110 ms off; `FAR_RTT_ON_MS` / `FAR_RTT_OFF_MS`) turns on
  type-ahead only.
- **Bulk pieces** are sized to ~250 ms of the measured rate and resumed from the
  same offset; pastes over 128 KiB go in resendable parts; pictures over 1920 px
  get a display copy.
- **Long actions** (`lane.create`, `git.pull`, `pr.land`, archive actions, …) go
  to a brain with `backgroundActionJobs` as a job id; a call sent again after a
  drop joins the same run (outcome kept ten minutes).
- **One send, one copy.** A chat send carries `clientSendId`, resent after a
  reconnect only to a brain with `clientSendDedupe`; `chat.createThreadComment`
  carries `clientId`, resent only to a brain with `threadCommentClientDedupe`;
  `chat.typeIntoCli` uses `clientMessageId` with `agentCliTypeNow`.
- **A blip.** A dropped link redials every 2 s for 3 minutes
  (`REMOTE_FAST_REDIAL_WINDOW_MS`, `shared/remoteConnectionPhase.ts`). For 20 s
  (`RECONNECT_HOLD_MS`) the machine still reads as connected and calls wait up
  to 8 s (`RECONNECT_CALL_WAIT_MS`). Cloud computers skip the hold.
- **One phase per connection.** `connectionPhase()` says `live`, `held`
  (declared down, calls held for the redial), `redialing` (live in this
  session, dropped, being dialled again) or `offline` (anything else: a first
  connect, a Disconnect, a machine waiting for the person). Lanes keeps a
  `held` or `redialing` machine's rows inside the fast window and marks them
  "Reconnecting…" ([Lanes](../lanes/README.md#switching-projects-and-machines-that-drop)).
- **A silent link is noticed** (`remoteLinkLiveness.ts`). A link can go
  quiet with no close (a machine asleep, a Wi-Fi switch, a NAT that forgot the
  flow). The 30 s maintenance ping waits 8 s, and a miss sends one more ping
  that waits 6 s; wake and network-switch probes use tighter deadlines (3 s
  first ping, 2 s retry) and maintain saved targets concurrently. Anything
  received while a ping waits (a reply, an event, a late answer) proves the
  link alive, so a busy link is never dropped. Two unanswered pings with
  nothing received declare the link down; the pool treats that as a closed
  connection, so replay-safe reads wait for the redial and a write in flight
  reports an unknown outcome. A call that has waited 8 s with nothing received
  starts the same check at once, so a view waiting on a silent machine learns
  it in about 22 s. One check per link runs at a time. The ping uses the open
  connection only (`pingOpenLink`) and never dials.
- **One dial per machine, staggered across routes.** The 30 s maintenance, a
  host-return redial and a person's Connect join the dial in flight. When a
  person joined a background dial and it fails, one more dial goes out as
  theirs (not after a refused SSH key or host key). Paired
  bootstrap (`pairedRuntimeBootstrap.ts`) uses staggered Happy Eyeballs across
  LAN, tailnet and Relay so a blackholed LAN route falls back without waiting
  out its full connect timeout, aborting and closing losing transports before
  RPC open. Account adoption races only through host verification, then
  sends one authenticated hello. Both paths prefer the last successful
  endpoint for that peer, stagger alternatives by 60 ms and give a healthy
  relay one of the first three slots. A second adoption relay starts 400 ms
  after the first. A relay that has not answered `ready=2` in 2 s gets a fresh
  plain socket, never a hello on the first one (close code 4510).
- **A slow connect says so.** A connect that has not finished in 150 s reads
  "<machine> is taking longer than expected to connect. DAEX is still trying."
  A DAEX Cloud Mac the connect starts gets its own wait (about 11 minutes:
  the start request, `CLOUD_WAKE_START_MS`, plus `wokenMachineConnectWaitMs`),
  armed as the start request goes out (the wake hook's `onStarting`), so a slow
  start request never reads as a failure. A Mac that never answers still ends
  in its own failure. A late success still turns it connected.
- **Reads after a reconnect are cheap.** The conditional result cache
  (`conditionalActionCache.ts`) keeps re-polled list/status/summary results
  with the host's etag across a redial (skipping one-shot bulk reads like file
  contents, diffs and full transcripts), so the first reads after it can come
  back "not modified". It is keyed by the paired host's device id and the
  target's account, and forgotten when the target is removed or its account
  changes.
- **Push-backed remote event pumps stay quiet at idle.** Push notifications
  advance the pump cursor directly, and while the live push subscription is
  healthy `remoteRuntimeStreamEvents` renews the subscription locally in main
  with zero network RPC (network replay runs only on initial subscribe,
  reconnect, stream end, gap, or explicit resync). The idle backstop poll runs
  every 45 s while the window is visible and 60 s while hidden; pushes still
  arrive at once, and showing the window polls at once.
- **Only shown terminals stream** (`ptyDataIds`; see
  [PTY and sessions](../terminals-and-sessions/pty-and-sessions.md)).
- **Numbers.** `remote.link_summary` (desktop) and `rpc.link_summary` (brain)
  every five minutes, plus `remote.slow_link_switch` and `rpc.link_closed`.

## Mobile reachability

Phones use the paired sync WebSocket (LAN, tailnet or Relay); SSH is only an
optional pairing bootstrap. On desktop, the This computer card and the Phone and
Web tabs always describe the physical computer running this desktop, even when
the window is remote-bound (`window.ade.sync.getLocalStatus`); pairing
mutations are read-only while remote-bound.

## Troubleshooting

- `Remote machine was manually disconnected…` / `Not connected · you disconnected it on <date>` — DAEX waits for Connect.
- `Not connected · Reconnect automatically is off` — the machine's **Reconnect automatically** box (Edit) is off.
- `Remote DAEX service connection failed.` — unreachable; reconnects continue with backoff; Connect skips the backoff.
- `SSH server at <host:port> closed the connection…` — sshd, firewall or Tailscale SSH policy; sshd source penalties after many refusals.
- `SSH authentication failed… DAEX won't retry on its own` / host key mismatch — fix it, then Try again; DAEX stops retrying.
- `Nothing is accepting SSH connections at <host:port>.` — machine off, sshd stopped, or a missing port forward.
- `Uploaded DAEX service version mismatch` — rebuild the static runtime for this desktop version.
- `Remote DAEX service <version> does not support <capability>.` — update DAEX on that machine.
- `…interrupted before DAEX could confirm the action result` — a non-replayable call lost its answer; check before retrying. A handoff retry reconciles by handoff id.
- `Remote DAEX service timed out waiting for method …` — only that request expired; DAEX does not replay timed-out writes.
- **Repair** next to the publish failure — the brain cannot read the account session; Repair restarts `com.ade.runtime`.
- `<Machine> says this device's pairing is out of date — pair it again.` — the host rejected this desktop; other routes' timeouts under Details are noise.
- `wrong machine answered` — that endpoint is forgotten, not demoted.
- "Couldn't look for computers on this Wi-Fi" — a failed Bonjour scan; account computers are still listed.

## Pairing identity and paired-secret lifetime

Each entry in `desktop-paired-machines.json` carries its own `deviceId`, the
host's key for its pairing record, so re-pairing a host must reuse it.
`pairWithMachine` finds the prior identity by `hostDeviceId`, then by the relay
machine key in a `/connect/<key>` endpoint; never by a LAN address (DHCP reuse
would hand the identity to another computer).

Logs: host `sync_host.paired_device_rejected` (`unknown_device` vs
`secret_mismatch`, same answer to the caller) and
`sync_host.paired_account_owner_mismatch`; `sync_host.peer_closed_without_frames`
at debug for probes and scans; desktop `account.local_machines_removed` at warn
in the machine-scoped `<machine .ade dir>/runtime/account-trust.jsonl`.

## Relay tunnel and the sync port

The relay tunnel client is cached one per machine and is often built by a scope
that owns no listener, so it must not capture listener state at construction:
the listener owner calls `attachHostListener()` (port, nonce, bridge proof).
Symptom when wrong: listener bound and validated, `relayBridgeValidated` false,
`lastBridgeValidationAt` never set. Whether a runtime may dial Relay at all is
`relayTunnelAuthorityGate` on the sync host lease; a `4505` close suppresses
redials (60 s floor, then stop, re-armed after 10 minutes) and shows as
`relayControlSuppressed`.

DAEX publishes `tailscale serve --bg --tcp=<port>` and, for browsers, an HTTPS
route `--https=<sync port + 10000>` (`createTailnetHttpsServe`, advertised as a
`tailnet` endpoint `wss://<name>.ts.net:<port>`; needs MagicDNS and HTTPS certs,
reported as `needs_magic_dns` / `needs_https_certs`). Both outlive the process,
so stale DAEX entries (same-port forwards inside the sync range) are reclaimed
after each publish (`reclaimStaleTailnetServes`); hand-made entries are left
alone.

## Wedge supervision and remote repair

A brain can hang with its process alive. Three layers cover it:

- **In process.** `brainLoopWatchdog` (a worker thread) kills the brain when the
  event loop stalls.
- **External.** The brain writes `<ade home>/runtime/heartbeat.json` every 15 s.
  A watcher kills it only when the beat is older than 90 s, its pid is alive and
  identified, the watcher itself was awake (else `machine_slept`), and a previous
  check saw the same stale beat (else `stale_unconfirmed`)
  (`evaluateBrainHeartbeat`). `ADE_BRAIN_HEARTBEAT_STALE_MS` overrides (≥30 s).
  macOS: the `com.ade.watchdog` agent runs `daex runtime watchdog-check` every
  60 s. Windows: the supervisor loop applies the same rules.
- **Desktop.** `projectRecoveryService.restartBrain` probes and repairs.

A kill leaves `event-loop-wedge.json`; the next start promotes it to
`last-wedge.json` (`runtime/info` `lastWedge`, `brain.recovered_from_wedge`). The
launch agent's `ThrottleInterval` is 10 s so a restart onto a half-replaced app
retries slowly. `brainFreshnessMonitor` restarts into new code when the installed
runtime's hash changes and holds still.

### Clean idle exit

After the desktop app quits, a service brain with nothing to do and nobody who
could reach it exits, so an idle machine pays 0 MB for DAEX
(`brainCleanIdleExit.ts`). It arms on the desktop's explicit quit
(`runtime/desktopQuitting`, never a window reload) whatever the client count
then: the quitting app can still hold a probe socket that closes a moment
later. It waits 8 s (`BRAIN_CLEAN_IDLE_EXIT_GRACE_MS`; any client that connects
disarms it), then needs zero clients. The last client leaving wakes it at once;
otherwise it looks again every 30 s while work holds it (5 min for a schedule,
a hosted share, or an account it could not read). A confirmed setting that holds it (another
machine on the account, a pairing, an automation, a scout) stops the polling
until the next quit; one that could not be read is retried. Only the desktop app's own connection can arm
it. Every condition fails closed (an unreadable one holds the brain):

- started by this channel's launchd job, systemd unit or Windows supervisor
  (`isRuntimeServiceMainProcess`); never embedded, app-owned, hand-run or on a
  DAEX Cloud computer;
- no desktop or remote client and no open connection; no cloud wake hold; no
  update in flight;
- signed out, or signed in with no other machine on the account: the account
  directory (`accountOtherMachines.ts`, asked last and only when every other
  fact says exit, 5 s deadline, a good answer reused for a minute) must list
  this machine and nothing else. No machine key, a directory error, a reply
  that leaves this machine out, or the account changing mid-read holds it
  (`account_unknown`); another computer or DAEX Cloud computer holds it
  (`account_other_devices`);
- no paired phone or computer (`sync-paired-devices.json`); no device on a sync
  host; no lane share or share link a guest can still claim in any registered
  project, open or not (`headlessHostedLaneShares.ts`: read-only, on a worker
  thread with a 5 s deadline, read only when it decides; a link counts while
  its row is kept: 30 days, or until revoked or adopted);
- no enabled automation that runs here, no Linear rule or agent wanting events,
  no scout, in any booted project, personal chats or the scouts scope;
- idle activity (no turn, pending approval, terminal, CLI session, lane setup,
  PR watch or recording; no MCP app run) and no scheduled wake (chat schedules,
  automations, waits, chat webhooks, PR deadlines).

The exit code is the contract with the supervisors. Only this exit is `0`, and
launchd (`KeepAlive` = `{ SuccessfulExit: false }`), systemd
(`Restart=always`, `RestartPreventExitStatus=0`, `SuccessExitStatus=75`), the
Windows supervisor and the detached Linux supervisor leave the brain stopped on
it. Every other orderly stop of a service brain (a stop signal, the `shutdown`
request, a lost socket, a memory or freshness restart) exits `75` and is
restarted as before; crashes restart on their own code. On the decision, before
its teardown, the brain writes `<home>/runtime/brain-idle-exit.json` (its pid;
if it cannot, it stays) and caps the teardown at 10 s
(`BRAIN_CLEAN_IDLE_EXIT_FORCE_MS`); the next brain start deletes the record. The Windows and detached supervisors stop only on exit
`0` with that record naming the pid that exited, so an older brain that exits
`0` on a restart request still comes back. The macOS watchdog leaves a brain
with that record stopped (`idle_exited`) and runs `launchctl kickstart` for any
other stopped brain, since launchd no longer restarts an exit `0` itself.

A turn the quit kept running gives back its provider process (and its MCP
servers) about 1.5 s after it ends (`noteAgentTurnSettled` in
`brainIdleMemory.ts`, retried at 4 s and 10 s), and the exit looks again then.
Only a runtime quiet since that settle goes: a send that arrived after it, a
turn start in flight, a pending approval or background work keeps it, and a
client that connects first cancels it.

The next desktop launch (`installServiceBestEffort`), `daex` command
(`repairMachineRuntimeServiceConnection`) or deeplink starts it again through
`serve --install-service`, which kickstarts a loaded, stopped launchd job,
starts the systemd unit, or starts a new Windows supervisor. A launch that lands
inside the teardown finds a running brain that does not answer, named by the
record: the installer waits for that pid (`awaitBrainCleanIdleExit`, 100 ms
polls) instead of stopping and reloading it, then starts the next brain, and
the desktop's repair loop reconnects with a 100, 200, then 300 ms backoff. Login starts it as
before (`RunAtLoad`, the Run key), and it then stays up until the next quit.

A slow brain is not a broken one: the brain binds `ade.sock` before starting
sync; installers wait `RUNTIME_SERVICE_HANDOVER_TIMEOUT_MS` (30 s, 15 s on
Windows) and return `starting: true` for a live but quiet brain; a brain younger
than 120 s (`RUNTIME_SERVICE_YOUNG_BRAIN_MS`) is waited for, not restarted.
launchd registration is confirmed with `launchctl print` (the exit code of
`load` is never trusted); `daex reset --all` re-enables every DAEX label. A brain
that loses its socket inode to another exits (`socket_owned_by_other`).

### `machine.updateAndRestart`

The projectless method (`cto` role) and the sync commands
`machine.updateImpact` / `machine.updateAndRestart`
(`machineUpdateRemoteCommands.ts`; paired controllers only, not viewers or
guests) update and restart a machine from anywhere. One run per process
(`machineUpdateInFlight.ts`); never automatic.

- The client sends `targetVersion`; a machine already on it restarts nothing. No
  version means "fix a stuck machine" and restarts, unless the call sets
  `updateOnly` (`daex update`): then nothing newer restarts nothing.
- **Which updater.** The brain first asks this machine's desktop app
  (`app_update.install` via `desktopAppUpdateBridge.ts`; app side
  `apps/desktop/src/main/services/updates/remoteUpdateInstall.ts`). With no app,
  an old app or `unsupported`, it runs the standalone `daex brain update`. A
  Windows build that cannot self-install gets `remoteTerminalUpdate.ts` instead.
  The reply's `route` and `pendingVersion` say which.
- **Nothing restarts without a yes.** The desktop shows what would stop
  (`runtime.updateImpact`: chats mid-turn, open CLIs and terminals; 3 s
  deadline). The client re-reads versions, confirms after reconnect, and reports
  "Still on Y" after 5 minutes (35 for a download).
- **The app checks before it answers.** `remoteUpdateInstall.ts` runs the
  install's own checks (agents mid-turn, unsaved editors, voice dictation, a
  service it cannot remove) before it answers `installing` or `downloading`.
  A refusal answers `failed` with the reason. A download that already runs
  goes on, so the next Update starts at once.
- **A stop after the answer reaches the asker in seconds.** When the update
  stops after the answer (agents start before the download ends, the download
  fails or times out, a rolled-back version, an install that does not start,
  the app closes), the app writes `<ade home>/runtime/update-blocked.json` with
  `kind: "refused"`, the target version and a `message`
  (`updateBlockReport.ts`). The brain reads it on every platform every 5 s
  (`hostUpdateFacts.ts`) and sends it as `runtimeInfo.lastUpdateBlock`. While
  an accepted update lands, the asking desktop reads `runtime/info` every 4 s
  on the open link only (`watchHostUpdateBlock`), and the card ends the wait
  with the reason (`machineUpdateStatus.ts`). The web client and the phone
  read the same fact from the sync `brain_status` push, which the brain sends
  when the block changes (`webclient/sync/client.ts`,
  `MachineConnection.swift`, `SyncService.swift`). A refusal counts for an
  attempt only when it reads at or after the request left the asker: its time
  is rebuilt from an age, which only adds the reply's trip, so the refusal of
  an earlier try never ends a retry. A request that takes the update over
  removes an old refusal (the installer's holder report stays); a request
  refused at once also tells an earlier asker still waiting. The app removes a
  refusal for the exact version it runs at launch (also after a fast layer),
  so a refused switch to an older track still shows.
- **Stop waiting.** A row that waits on an update offers "Stop waiting"
  (Settings › Your computers; the Connections row menu, and the row
  itself after 2 minutes; on the phone, Settings machine updates and the
  update gate). It forgets this computer's attempt, ends a
  canary-first rollout that waits on that machine, and does not stop an
  install that already runs there.
- **Where.** Settings › Your computers, `MachinesBehindBanner`, and this computer's restart dialog; all
  share `components/remoteTargets/machineUpdates.ts`. The web client sends the
  same sync command as the phone (`webclient/adapter/federated.ts`), and the
  CLI runs `daex update` on its own machine only.
- A brain update this app did not start writes
  `<ade home>/runtime/update-status.json`, which pauses the desktop's service
  repair so it cannot put an older runtime back.

### A machine that is updating

A machine that stops to install an update reads "Updating <machine>…" on every
other device instead of "Disconnected" or "Can't reach", and the reading fails
closed.

- **The host announces it.** Right before an install stops the brain, the
  desktop app (or `daex brain update`) calls `machine.reportUpdateTransition`
  with `kind: "installing"` and the target version; an install that is called
  off sends `kind: "cleared"`. Both are bounded and best effort
  (`localBrainUpdateAnnouncement.ts`), so an update never waits on them. The
  brain holds the record in `hostUpdatingState.ts` until it stops; a new brain
  starts with none.
- **Every device hears it.** The sync host sends it as
  `hostHealth.updating: { targetVersion, startedAgoMs, platform }` in
  `hello_ok` and in a `host_health` push to every connected device. Clients pin
  it to their own clock (`hostUpdatingFromHealth`) and keep it after the link
  drops. The account publisher sends `updateState: "installing"` in the last
  directory heartbeat, which covers devices with no link to the machine (see
  `apps/account-directory/README.md`).
- **The caller remembers its own attempt.** An update this desktop sent keeps
  its in-flight attempt across the desktop app's own restart
  (`machineUpdates.ts`, local storage on desktop only; never on the web
  client), so the machine it restarted still reads as updating.
- **One fail-closed verdict.** `resolveMachineUpdatingState`
  (`apps/desktop/src/shared/machineUpdating.ts`; Swift
  `resolveSyncMachineUpdatingState` in `SyncMachineWake.swift`) takes the
  host's announcement, the directory row and the caller's attempt, strongest
  first. It answers "not updating" for a manual disconnect, a non-reachability
  failure (a refused sign-in, a link held elsewhere), this computer being
  offline, a download (only an install stops the machine), a missing,
  non-finite or future (more than 30 s) start, a directory heartbeat more than
  5 s after the install beat, sleep announced after the install started, a
  machine that is back on the target version or newer, or an old-version
  brain that started after the install. It also expires after the platform's
  limit: 180 s on Windows (slow after 120 s), 90 s on macOS and Linux (slow
  after 45 s), 150 s when the platform is unknown (slow after 90 s). Past the
  slow mark the text adds "taking longer than usual".
- **Where.** Connections (machine rows and the connection status), Work and
  Chat (the session list, the chat pane and composer, and the open-failure
  banner for that machine), the web client,
  and iOS (Settings › Your computers rows, the account machine list, the connection
  card, the Work machine chip). iOS skips the "wake it?" prompt for a machine
  that is updating.

### Account state and reachability

Relay gating asks "is this machine still theirs". In
`accountAuthService.getStatus()`, `expired` and `unreadable` session states keep
the tunnel and the directory row; only `signed_out` drops them. The relay control
authenticates with machine credentials, and direct routes never consult account
state.

<a id="on-an-ade-cloud-computer"></a>

## On a DAEX Cloud computer

A cloud computer runs the same brain and also keeps the account server current,
so the lane reads with no computer awake. These parts run only when
`isAdeCloudComputer()` is true (except the lane index). Server routes:
[DAEX Cloud](../ade-cloud/README.md#daex-cloud-with-no-computer-of-your-own).

### What the brain saves before it rests

`cloudRestSave.ts` runs, four uploads at a time within one budget: newest chat
parts; shell and CLI copies (50 newest terminals, shells keep 5,000 lines /
2 MiB, redacted, unchanged ones skipped); changed Git summaries; fork capsules
(Claude, Codex, OpenCode chats; Claude Code and Codex CLIs; provider history
only, no Git bundle; a running turn is skipped; over 20 MiB is skipped);
native subagent transcripts (Claude, Muse, OpenCode; 20 newest per chat); and
changed event-wake topics. It runs at the idle step (90 s), in
`daex cloud prepare-stop` (time left), and in `daex cloud save-for-rest` (200 s,
from the server's idle cleanup). State: `<ade home>/cloud/rest-save.json`.

### Messages that waited while it slept

`cloudChatMessageQueue.ts` drains 15 s after start, on sign-in, on wake, and on
`daex cloud messages drain`: claim, send, report `delivered` / `failed`, with a
journal (`<ade home>/cloud/chat-messages.json`) so a crash never sends twice. A
chat waits up to 30 minutes for idle and sends with `clientSendId` = message id.
A CLI gets the text through `typeIntoAgentCliWhenFree`, which waits on the CLI's
turn signal ([turn signals](../terminals-and-sessions/pty-and-sessions.md#exact-turn-status-for-agent-clis)).
A CLI that is gone gets `failed` with a sentence saying so.

### A chat or CLI whose computer was deleted

The server starts a continue launch on a new computer; the brain makes the lane
and restores the chat or CLI with the same id (`cloudChatRestore.ts`), reusing the
handoff destination
([continue on a new cloud computer](../sync-and-multi-device/cross-machine-session-handoff.md#continue-on-a-new-daex-cloud-computer)).

### Other account work

- **Account lane index** (`accountLaneIndexPublisher.ts`, every brain):
  `/account/lanes`, one write 30 s after a change, last set in
  `<ade home>/account-lanes.json`.
- **Git identity** (`cloudGitIdentity.ts`): GitHub noreply, else
  `NEUTRAL_GIT_IDENTITY`; never overwrites a person's value.
- **Being deleted**: new work is refused with a sentence pointing to another
  computer.
- **Provider logins**: the account's sign-ins, plus access-only copies of proxy
  logins (`providerLoginCarry.ts`, no refresh tokens).

## Related docs

- [Internal architecture](internal-architecture.md)
- [DAEX Cloud](../ade-cloud/README.md)
- [DAEX CLI](../../../apps/ade-cli/README.md)
- [Sync and multi-device](../sync-and-multi-device/README.md)
- [Cross-machine session handoff](../sync-and-multi-device/cross-machine-session-handoff.md)
