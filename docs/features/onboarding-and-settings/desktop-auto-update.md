# Desktop auto-update

Packaged builds check for, download, and install updates automatically when
idle by default (one account-wide choice on the first page of Settings; see
[Automatic installation](#automatic-installation)). One
`quitAndInstall()` path serves the top-bar control, the restart banner,
Settings, `daex update` (through the brain's "Update & restart"), remote
"Update & restart", idle auto-apply and install-on-quit. `daex update status`
reads this app's `AutoUpdateSnapshot` over the desktop bridge
(`app_update.status`).

## Source file map

Paths are relative to `apps/desktop/src/` unless they start with `apps/`.

- `main/services/updates/autoUpdateService.ts`: the electron-updater wrapper and
  `AutoUpdateSnapshot` (status `idle` / `checking` / `downloading` / `ready` /
  `installing` / `error`, `currentVersion`, `latestKnownVersion`, `parked`,
  `lastInstallFailed`, `autoApplyPending`, `updateTransaction`, …).
- `autoUpdateErrors.ts`: error classification and the macOS artifact limit.
- `downloadStallWatchdog.ts`, `updaterNetRecovery.ts`: stalled downloads and a
  wedged Chromium session.
- `updateTrackFeed.ts`, `trackSwitchGuard.ts`, `shared/updateTrack.ts`,
  `shared/trafficCopClient.ts`,
  `apps/ade-cli/src/services/runtime/updateTrackStore.ts`,
  `apps/ade-cli/src/services/runtime/updatePolicyStore.ts`: Stable, Beta,
  Traffic Cop rollout rings/kill switch, and the shared machine deny-list
  (`~/.ade/update-policy.json`).
- `crashReferee.ts`, `externalCrashRescue.ts`, `desktopCrashReferee.ts`,
  `effectiveAppVersion.ts`, `layerTelemetry.ts`, `main/bootShimEntry.ts`,
  `apps/desktop/electron.cjs`,
  `apps/desktop/src/main/services/shared/layers/` (`layerSigningKeys.ts`, `layerVerifier.ts`,
  `layerStore.ts`, `bootShim.ts`, `execStub.ts`, `activeLayers.ts`),
  `apps/ade-cli/src/brainStubEntry.ts`, `apps/ade-cli/src/layerExecEntry.ts`,
  and the small modules the boot shim imports in place of broad ones
  (`main/services/startupRecovery/updatePolicyCore.ts`,
  `main/services/native/macAppBundleInfo.ts`,
  `main/services/shared/childProcessTree.ts`): locked front-door shell (Electron fuses), permanent Brain stub (`cli.cjs` →
  `cli-impl.cjs`), app-agnostic Ed25519 signed-layer SDK core (production
  Ed25519 SPKI public keys `active-2026-12` + `next-2026-12` baked in with
  `LAYER_BAKED_FLOOR = 0`; dormant/OFF in Wave 2 until Wave 3 CI/Traffic Cop
  offers signed layers; Wave 3 turns them on for macOS below), evidenced pre-window crash referee and
  external fallback payload rescue cache (stored outside the app bundle under
  `~/.ade/rescue/` / `%LOCALAPPDATA%\ADE\rescue\`), unified boot-shim +
  crash-referee ownership, and `effectiveAppVersion()`.
- `scripts/release-tools/layers/` (`build-signed-layers.mjs`,
  `shell-compat.mjs`, `compute-real-schema-hash.mjs`, `schema-probe.ts`,
  `verify-layer-release.mjs`, `layer-lib.mjs`),
  `apps/desktop/scripts/prebuilt-js.mjs`, `apps/account-directory/src/updates/`
  (`layerOffer`): the one JS build of a release, its signed layer assets, and
  ring-only layer offers (see "Signed JS layer releases and ring-only offers").
- `main/services/uiProtocol/daexUiProtocol.ts`,
  `main/services/uiProtocol/legacyOriginMigration.ts`,
  `shared/originStorageCodec.ts`, `preload/originMigratePreload.ts`,
  `renderer/public/origin-migrate.html`: privileged `daex-ui://app/` renderer
  origin, verified in-memory layer reader hook (`__daexBoot`), automatic
  one-time `file://` → `daex-ui://app/` storage migration, and the
  `daex:layer-healthy` renderer mount health ping.
- `shared/updateInstallTiming.ts`, `accountInstallTiming.ts`,
  `updateWaitingReport.ts`: when a downloaded update installs, on the account and
  on this computer, and what it waits for.
- `trueIdleGate.ts`, `apps/ade-cli/src/services/runtime/brainQuietAutoUpdater.ts`:
  awake true-idle gating and closed-app always-on Brain quiet auto-updates.
- `apps/desktop/src/main/services/shared/layers/` (`shellCompatFile.ts`,
  `layerRuntimeConfig.ts`, `zstdPatch.ts`, `layerApplier.ts`),
  `fastLayerUpdate.ts`, `desktopFastLayerHost.ts`,
  `renderer/components/app/updateRestartAction.ts`: macOS fast signed-layer
  updates (Wave 3) — built-in `shell-compat.json`, `zstd` dictionary delta
  patches, the six local gates, staging, apply paths and the one-button UX.
  A layer download fails after 60 s without a byte, or after 5 minutes in all.
- `updateTransaction.ts`, `runtimeRestartVerification.ts`: the post-update
  transaction (including `verifyRegisteredDatabasesHealth`).
- `installOnQuit.ts`, `windowsInstallProgress.ts`, `remoteUpdateInstall.ts`,
  `updateWorkspace.ts`, `nativeUpdateInstall.ts`, `debBackgroundInstall.ts`.
- `clientUpdateGate.ts`, `shared/clientUpdateGate.ts`: the minimum-build gate.
- `appBundleOwnership.ts`, `registerAppBundleOwnershipIpc.ts`,
  `app/AppBundleOwnershipBanner.tsx`: a root-owned app bundle on macOS.
- `shared/updateVersions.ts`: the one version comparator
  (`compareUpdateVersions`) and `isWindowsSelfInstallBlocked`.
- `app/useAutoUpdateSnapshot.ts`, `app/AutoUpdateControl.tsx`,
  `app/AutoUpdateBanner.tsx`, `settings/general/UpdatesRows.tsx`: the UI.
- `apps/ade-cli/src/commands/brainUpdate.ts`, `macDesktopUpdate.ts`,
  `windowsDesktopRescue.ts`: `daex brain update`, which also updates an
  installed desktop app.
- `apps/desktop/scripts/artifact-size-budget.cjs`: release size budgets.

## Gotchas

- **Compare versions with `compareUpdateVersions`**, never `===`.
- **Install refreshes before quitting.** `quitAndInstall()` re-runs the feed
  check before `installing`, or DAEX could install a stale download.
- **`installing` is sticky; `ready` is not.** While installing, the service
  ignores `update-not-available`, `checking-for-update` and `error`.
- **Parked is not failed.** An aborted install goes to `snapshot.parked`, not
  `error`; the download stays.
- **A `ready` snapshot is not proof the archive exists.** The OS may purge the
  updater cache (`~/Library/Caches/ade-desktop-updater`,
  `%LOCALAPPDATA%\ade-desktop-updater`), and on macOS the loopback server that
  feeds Squirrel starts at download time. DAEX re-downloads a vanished archive
  before handoff and on the periodic ready check, and treats install-time
  `Cannot pipe` / `ENOENT` / "network connection was lost" as a vanished archive
  (restore and retry once, then park as `handoff_failed`).
- **`artifact_too_large` is never classified from message text**; the
  preflight passes its `kind` explicitly.

## The minimum-build gate

The account server can require a minimum build (`GET /client/minimum`). Desktop
main reads it at launch, every 3 hours and on focus after 30 minutes without a
read (`main/services/updates/clientUpdateGate.ts`; rule
`desktopUpdateRequirement`; iOS `ClientUpdateGate.swift`). A stale or failed
read never blocks. A blocked build shows the update screen and drops its own
Sentry events. Setting and undoing it: [the update gate
playbook](../../playbooks/update-gate.md).

## Platform paths

**macOS**: `electron-updater` with the ZIP target. `autoDownload` is off so
DAEX can preflight size and free space first; differential downloads are off.
After download, Squirrel.Mac fetches the ZIP through a loopback server and
ShipIt replaces and relaunches the app. `apps/desktop/package.json` sets
`NSAppSleepDisabled: true` in `build.mac.extendInfo` (checked by
`validate-mac-artifacts.mjs`) so macOS App Nap does not suspend Electron's main
runloop and wedge `desktop-bridge.sock` while unattended or display-locked,
without blocking normal display/system sleep. The `gh` token endpoint is not in
Electron main: the brain starts agent shells and serves `gh-token-<pid>.sock`
(desktop main opens one only for an in-process project runtime). Keep the key:
on a hidden Electron 44 app on macOS 27 (2026-12-14) it made no measurable
difference to idle CPU (0.16% with and without it over 300 s), to timers (1 s
intervals within 3 ms) or to bridge replies (2 ms), so removing it gains
nothing, while the wedge it fixed (a display-locked Mac Studio, #3263) cannot
be reproduced without locking the screen. Volume checks: the updater cache before
download, `process.execPath` before install. The launchd plist keeps
`ThrottleInterval` at 10 s as crash-loop protection during `.app` swaps, while
intentional updates and takeovers use `launchctl kickstart -k`
(`kickstartLaunchdServiceImmediate` / `kickstartLaunchdServiceImmediateAsync`
in `apps/ade-cli/src/serviceManager/installLaunchd.ts`, falling back cleanly to
unload/load on error) so Brain handovers restart immediately without waiting 10 s.
The async entry asks the running Brain to stop first (SIGTERM, 2.5 s cap, then
SIGKILL), so it records its planned stop and its chats continue. A plain
`kickstart` then starts the next Brain and leaves one that KeepAlive already
started alone; `-k` is only for a Brain that is still there.

**Windows**: per-user NSIS with `latest.yml` + blockmap. `app-update.yml` comes
from the build's publish config and must match `ADE_RELEASE_REPOSITORY` (default
`arul28/DAEX`; forks override). The handoff is silent
(`quitAndInstall(true, true)`).

- **Progress window.** `windowsInstallProgress.ts` starts
  `windows-update-progress.ps1` from `%LOCALAPPDATA%\ADE\update-progress-<channel>\`
  (outside the install folder, not `%TEMP%`) through `cmd /c start`. It shows
  "Updating DAEX to vX" until the new DAEX has a window. If no new DAEX appears,
  or the installer runs past 10 minutes, it stops the installer and opens DAEX
  itself, because a remote update has nobody at the PC. Its heartbeat makes a
  copy opened by hand mid-install step aside.
- **No installer dialog may wait during a silent update.** `installer.nsh`
  replaces electron-builder's "uninstall failed" box
  (`customUnInstallCheck*`): it reopens the old DAEX on a silent update and
  exits 2, leaving the old install for a retry. First it runs
  `build/ade-update-holders.ps1` (Restart Manager) and writes the processes
  holding the install folder to `<ade home>\runtime\update-blocked.json`. The
  brain reports it in its handshake (`runtimeInfo.lastUpdateBlock`,
  `apps/ade-cli/src/lib/hostUpdateFacts.ts`), and another computer's Machines
  card names the blocker
  (`renderer/components/remoteTargets/machineUpdateStatus.ts`; the phone has
  the same rules in `MachineUpdateStore.swift`). On every platform the app
  also writes this file (`kind: "refused"`, with a `message`) when an update
  another computer asked for stops after the app answered
  (`updateBlockReport.ts`; see
  [Remote runtime](../remote-runtime/README.md#machineupdateandrestart)).
- **In-place updates do only what an update needs** (`-Updating`): stop the
  service, refresh the terminal shim, leave PATH, link handlers, associations
  and the firewall rule. The relaunched app reinstalls and restarts the service
  (the transaction below). Every step logs to `runtime/install-steps.log` in the
  channel's DAEX home.
- **Service-removal preflight.** `readRecordedBrain`
  (`apps/ade-cli/src/serviceManager/installWindows.ts`) refuses to stop a brain
  whose recorded command differs from the one DAEX would launch.
  `checkWindowsServiceRemovable` runs it read-only, so `remoteUpdateInstall.ts`
  answers `failed` with the reason instead of dying. The process read
  (`readWindowsProcessFacts`, `serviceManager/common.ts`) gives PowerShell
  30 s and tries once more after a timeout, so a slow, busy PC does not refuse
  the update with "Could not verify the brain process". In the app it runs
  async, so it does not block the main process. Builds that cannot
  self-install (`isWindowsSelfInstallBlocked`) are updated through a remote
  terminal ([Remote runtime](../remote-runtime/README.md#machineupdateandrestart)).
- `ADE_WINDOWS_PUBLIC_RELEASE_ENABLED=1` gates publishing Windows release
  assets; the build fails closed on Authenticode.
- **64-bit PowerShell from the 32-bit NSIS installer.** `installer.nsh`
  resolves PowerShell through `$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe`
  on 64-bit Windows hosts (falling back to `$SYSDIR`), so Windows-on-ARM
  installs never run x86 WOW64 PowerShell and hang.

**Linux**: `.deb` builds use `manualInstallOnly` by default so updates go
through the package manager. When `DebUpdater` runs in-app,
`debBackgroundInstall.ts` executes `pkexec`/`dpkg` asynchronously off the main
thread (holding manual quits while `dpkg` runs) instead of blocking Electron's
event loop with `spawnSync`.

**`daex brain update --apply-staged` updates the app too.** On Windows with an
app installed, `applyWindowsDesktopUpdate` verifies the installer's sha512 and
Authenticode signer, stops the service, runs the installer with `--updated /S`
and restarts the service from the app's CLI; failure restores the old service.
On macOS with `ADE.app` in `/Applications` or `~/Applications`,
`applyMacDesktopUpdate` asks an open app to install its own update, or swaps a
closed app's bundle after checking the zip's SHA-512, `codesign`, Team ID,
bundle id and version, and registers the service on the app's runtime. Anything
unsafe changes nothing and says why. An Alpha app has no feed and is reported as
behind. On Linux the app updates itself or through the package manager.

### App bundle ownership

A root-owned `/Applications/ADE.app` makes every update ask for a password.
`AppBundleOwnershipBanner.tsx` offers **Fix it** (an admin `chown -R` through
`osascript`). The IPC is local-only and takes no pin.

## Update tracks, rollout rings and kill switch

Beta is an update track of the normal install, not a separate app: same
`ADE.app`, `~/.ade`, service and CLI.

- **A build's track comes from its version**: `X.Y.Z-beta.N` is Beta
  (`shared/updateTrack.ts`).
- **One account-wide choice when signed in**: the first page of Settings shows one
  account-wide Beta / Stable switch backed by `PUT /updates/track` on the
  account directory (`apps/account-directory/src/updates/`). Every signed-in
  computer (Desktop, headless Brain, CLI) syncs the canonical track from
  `GET /updates/policy` into `~/.ade/update-track.json`, and DAEX Cloud follows
  it too (returning safely to Stable once Stable's version and `DB_COMPAT_LEVEL`
  catch up to the persistent disk). `daex update track [stable|beta]` on any
  signed-in computer sets that same account choice. When signed out, Settings
  and `daex update track [stable|beta]` manage `~/.ade/update-track.json` on
  this computer only. When a downloaded update installs is a second account
  choice that travels the same way ([Automatic installation](#automatic-installation)).
- **Traffic Cop feed and instant kill switch**: packaged builds and CLI
  updaters query `/updates/feed/:track/:filename` (with Bearer auth when signed
  in, omitted when signed out; `Authorization` is strictly cleared before
  downloading GitHub release assets). An explicit `410` (`release_revoked`)
  refuses the build and wipes any matching staged archive; a `503`
  (`rollout_halted`) pauses updates quietly without showing a network-error
  banner. When the account server is unreachable or unconfigured, clients fall
  back seamlessly to direct GitHub feeds (`releases/latest` and `beta-feed`).
  An unpinned feed comes from the server's public upstream cache, so a GitHub
  `429` serves the last good copy; with no copy the server answers
  `503 upstream_busy` with `Retry-After` (no halt header), which clients treat
  as an outage and fall back the same way.
- **Update health check-ins** (`updateHealthReporter.ts`): once a packaged
  launch's boot is healthy (`daex:layer-healthy`) and its post-update
  transaction finished, Desktop sends `POST /updates/health` for the running
  version (`healthy`, or `failed` with `transaction_<step>`), each version the
  crash referee quarantined in the last 30 days (`rolled_back`, `crash_loop`),
  and an install that came back on the old version (`failed`,
  `install_not_landed`). At most once per version and outcome (sent keys in
  `<userData>/update-health-reports.json`); signed out, offline or no machine
  key sends nothing and tries again next launch; 5 s timeout, never blocks.
  The machine key is the directory key (`sync-cloud-relay.json`, the one
  `machines.machine_key` holds), never the push-relay key: sending the wrong
  one made every check-in a `403 unknown_machine` up to `1.2.145-beta.7`. A
  non-2xx answer is a scrubbed Sentry warning (fingerprint
  `["auto_update", "health_report_refused", <status>]`, tags `http_status`,
  `outcome`, `update_kind`, `failure_reason`, `track`, `platform`,
  `shell_version`, `ring`), once per status and outcome per launch.
  Traffic Cop uses the check-ins for its auto-brake and staged
  `founder -> friends -> default` promotion, both observe-only until the owner
  turns them on (`rollout-rings.mjs policy`; see
  `apps/account-directory/README.md`).
- **Checks never cross tracks.** A build is offered only when it is on the
  selected track, newer, not revoked, and not on `~/.ade/update-policy.json`'s
  `skippedVersions` deny-list (shared by Desktop, Brain, CLI, and remote
  "Update & restart").
- **The guarded switch** (`trackSwitchGuard.ts`) reads the target's
  `release-manifest.json` and blocks when any local database's compat level
  (`dbCompatRecord.ts`, `DB_COMPAT_LEVEL` in `shared/releaseCompat.ts`) is
  higher, or unreadable. When an account switches Beta → Stable while a local
  database has a higher compat level, that computer holds safely on Beta with a
  calm status note until Stable catches up.
- **Database copies**: before a new version first opens a database, DAEX copies
  it to `<db>.pre-<version>-from-<previous>.bak` (SQLite online backup; Scouts
  database included). Settings › Repair & reset › Database copies lists them.
- **Locked front-door shell, permanent Brain stub, and signed-layer SDK core**
  (production Ed25519 SPKI public keys `active-2026-12` and `next-2026-12` are
  baked into `layerSigningKeys.ts` with `LAYER_BAKED_FLOOR = 0`; fast layers
  remain dormant/OFF during Wave 2 until Wave 3 CI and Traffic Cop rings begin
  offering signed layers):
  - **Electron tamper fuses** (`apps/desktop/scripts/after-pack-runtime-fixes.cjs`):
    flipped at the very end of `afterPack` (before code signing, with
    `resetAdHocDarwinSignature: false` on macOS so `electron-builder` and
    `after-sign-notarize.cjs` sign cleanly): `RunAsNode: true` (required for
    `DAEX Brain`), `EnableEmbeddedAsarIntegrityValidation: true`,
    `OnlyLoadAppFromAsar: true`, `EnableNodeOptionsEnvironmentVariable: false`,
    `EnableNodeCliInspectArguments: false`, and
    `GrantFileProtocolExtraPrivileges: false` (locked down globally now that
    `daex-ui://app/` is live; `legacyOriginMigration.ts`'s short-lived, hidden,
    sandboxed `file://` export window — static HTML with
    `Content-Security-Policy: default-src 'none'` — uses `webSecurity: false`
    solely for one-time legacy `localStorage`/IndexedDB export while the
    `daex-ui://app/` import window and every other window keep
    `webSecurity: true`).
  - **App-agnostic signed-layer SDK core**
    (`apps/desktop/src/main/services/shared/layers/`, Node built-ins only):
    - `layerVerifier.ts`: verifies detached Ed25519 signatures over raw
      `layer.json` bytes with dual-key rotation (`active`, `next`), failing
      closed whenever no valid keys are configured; enforces monotonic
      anti-downgrade `effectiveFloor = max(bakedFloor, storedFloor,
      newestAcceptedMinSeq)` and `shellCompat` (`minShellVersion`,
      `shellNativeHash`, `abiHash`, and `layer.version > shellVersion`);
      `openVerifiedReader` eliminates TOCTOU by hashing and returning the exact
      in-memory `Buffer` while rejecting symlinks and path traversal.
    - `layerStore.ts`: atomic `<adeHome>/layers/<component>/` store
      (`desktop` | `brain` | `skills`) with temp-write + fsync + rename,
      Windows lock retry backoff, `.lkg` recovery, `quarantine`, `previousGood`,
      and `gc(keep = 2)`.
    - `bootShim.ts` + `main/bootShimEntry.ts`: runs from immutable
      `apps/desktop/electron.cjs` inside `app.asar`, owns 2-strike pre-window JS
      layer health via one unified launch marker keyed by
      `shellVersion#layerId` (no native crash dump required for JS layers;
      compiles verified bytes from memory with `m.paths` strictly locked to
      `app.asar/node_modules`; never falls back in-process on error — relaunches
      cleanly). Native crashes on a non-built-in layer quarantine the layer
      first before escalating to full-shell `externalCrashRescue` rollback.
      Exposes `globalThis.__daexBoot` (`markHealthy`, `reportCleanQuit`,
      `effectiveAppVersion()`).
  - **Permanent Brain stub and zero service-file churn**: packaged
    `Resources/ade-cli/cli.cjs` is a small permanent boot stub
    (`apps/ade-cli/src/brainStubEntry.ts`) beside `cli-impl.cjs` and
    `layer-exec.cjs`. Generated macOS launchd plists and Windows startup
    launchers no longer embed `ADE_RUNTIME_BUILD_HASH` /
    `DAEX_RUNTIME_BUILD_HASH` (stopping service-file churn); the stub sets
    `ADE_RUNTIME_BUILD_HASH` (active `layerId` or `cli-impl.cjs` digest) and
    `ADE_AGENT_SKILLS_DIRS` (active verified `skills` layer root unless
    explicitly set) in-process. Desktop (`localRuntimeConnectionPool.ts` and
    `adeCliService.ts`) resolves active `brain` and `skills` layers through the
    same shared helpers.
  - **Workers and renderer files inside a layer** (`workerFork.ts`,
    `execStub.ts`, `resolveLayerEntryRelativePath` in `layerVerifier.ts`): a
    file that built-in code finds next to its entry is looked up beside the
    layer's `manifest.entry` first, then at the layer root. A desktop layer
    keeps the asar layout, so its workers are `dist/main/<worker>.cjs` and its
    renderer is `dist/renderer/`; a brain layer keeps its workers beside
    `cli.cjs`. Every bundled worker (`ptyHostWorker`, the SDK workers,
    `usageLedgerWorker`, `loginImportReadWorker`, `messagesReadWorker`,
    `onboardingDiscoveryWorker`) starts through `layer-exec.cjs` with the exact
    manifest path, so the child runs the signed bytes from memory with the
    layer's `__dirname`. Unsafe worker names are refused.
- **macOS & Windows fast signed-layer updates (Waves 3–4)**: a release that
  changes only JavaScript reaches macOS and Windows machines as a few MB of
  signed layers instead of the full app archive / NSIS installer (Linux keeps
  full updates for now).
  - **Built-in `shell-compat.json`** (`shellCompatFile.ts`,
    `layerRuntimeConfig.ts`): the release build stamps `dist/shell-compat.json`
    into `app.asar` (and `app.asar.unpacked/dist/shell-compat.json` for Brain
    processes under plain Node / `ELECTRON_RUN_AS_NODE=1`) with `schema`,
    `shellVersion`, `shellNativeHash`, `abiHash`, `schemaFingerprint`,
    `dbCompat`, `syncProtocol`, `electronVersion`, `modulesAbi`. Because CI
    builds the OS-independent JS layers once, macOS and Windows ship identical
    `shellNativeHash`, `abiHash`, and `schemaFingerprint` values for a given
    release. `bootShimEntry.ts`, the Brain stub, `layer-exec.cjs`, the CLI and
    every Desktop resolver pass `shellNativeHash` + `abiHash` into layer
    verification with `requireShellCompatHashes`, so a layer must pin both. A
    missing, malformed or stale (other `shellVersion`) file refuses every layer
    and boots the built-in bundle.
  - **Wire contract** (shared with the Traffic Cop and CI layer builder):
    `GET /updates/manifest?appId&platform&track&currentVersion&shellVersion[&layerId]`
    answers `{ version, layerOffer }` (signed-in only, on `darwin` or
    `win32`: a named ring's own pin such as `founder` / `friends`, or the
    track's `default` pin, served only to the track's `layerRolloutPercent`
    share of signed-in accounts (`update_rollout_policies.layer_rollout_percent`;
    default 100 on beta, 0 on stable). An account's place is a stable SHA-256
    bucket of `<appId>:<track>:layer-rollout:<userId>` (0..99, served when
    `bucket < percent`), so raising Stable `10 -> 25 -> 50 -> 100` only adds
    accounts and `0` turns default-ring fast layers off at once
    (`rollout-rings.mjs policy --track stable --layer-percent N`). Publishing a
    Stable release (undraft) runs `release-sync-rings.yml`
    (`sync-auto-ring stable default <V>`, a no-op unless a pin is marked
    auto). Signed-out callers, halts, and revocations always get `null`. A signed-out machine never asks: it cannot send the health
    check-ins the auto-brake reads, so it keeps full updates). `layerOffer` is UNSIGNED: `{ schema: 1,
    kind: "renderer_only" | "desktop_and_brain" | "brain_only", version, seq,
    releaseUrl, signatureUrl, layerId?, downloadBytes? }`. The client fetches
    `layer-release.json` (≤ 256 KB) and its detached `.sig`, verifies the
    Ed25519 signature over the raw bytes against the baked keys, and trusts
    only the signed release: `{ schema: 1, appId: "daex", platform: "darwin",
    platforms: ["darwin", "win32"], kind, version, seq, keyId, shellCompat: {
    shellNativeHash, abiHash, schemaFingerprint, dbCompat, syncProtocol },
    components: { desktop?, brain? }, media? }`. Keeping `platform: "darwin"`
    beside `platforms: ["darwin", "win32"]` preserves 100% compatibility with
    already-shipped Wave 3 macOS clients while Wave 4+ clients check
    `platforms` (falling back to `[platform]`). Each component is `{ layerId,
    tarSha256, tarSize, full: { url, sha256, size }, patches: [{ fromTarSha256,
    url, sha256, size }] }`; its tar carries its own signed `layer.json` +
    `layer.json.sig`. `media` is `{ url, sha256, size, tarSha256, tarSize }`
    (`layer-media-*.tar.zst`). Relative URLs resolve against the release URL;
    only `https:` (or loopback `http:`) is fetched, with no credentials. `410`
    for the running version or `layerId` (or a policy `revokedVersions` entry
    for the running version on `*` or this platform) quarantines every stored
    layer with that id or signed version, once: a repeated `410` never walks
    down `previousGood`. When Desktop itself is running the revoked layer,
    `autoUpdateService` immediately invokes `fastLayer.revertRunningLayer` on
    that first check to restart the Brain (when under a managed service) and
    relaunch Desktop onto the previous good layer or built-in shell (with
    `reportCleanQuit` so the crash referee never counts a strike, and
    foregrounding when user-initiated or a window was visible). `503` +
    `x-daex-update-halted` does the same only when the body names a layer or
    version. `404` means "no layer offer". Gates that only mean "not for this
    machine now" (`not_newer`, skipped, quarantined, revoked, below the floor)
    are logged, not reported as fallbacks.
  - **Six local gates** (`layerApplier.ts`, before any code download; any
    failure runs the untouched full `electron-updater` / NSIS path): (1) macOS
    or Windows (`darwin` / `win32`) and listed in `release.platforms`; (2)
    `shellNativeHash` and (3) `abiHash` equal the built-in ones; (4)
    `schemaFingerprint` and `dbCompat` equal (a database change NEVER applies
    as a layer); (5) `syncProtocol` ranges overlap and the version is newer
    than the effective version; (6) `seq` ≥ the anti-downgrade floor and the
    version/layer is not quarantined, revoked, or in `skippedVersions`.
  - **Download only what is needed & Windows Defender resilience**: the applier
    keeps the last uncompressed tar per component
    (`<adeHome>/layers/tar-cache/<component>.tar`, one file each). A matching
    `patches[]` entry (~1.2 MB Desktop + ~1.5 MB Brain) is rebuilt with
    `node:zlib` `zstdDecompress(patch, { dictionary: baseTar })` and checked
    against the signed `tarSha256`; any patch problem falls back to the full
    component archive. Media is downloaded once into
    `<adeHome>/layers/media/<tarSha12>/media.tar` and reused. Before writing a
    single extracted file to disk, the applier verifies the component's signed
    `layer.json` Ed25519 signature and every file's size and SHA-256 in memory
    (refusing symlinks, links, devices, absolute paths, `..`, backslashes,
    drive letters, NTFS alternate data streams, reserved Windows device names,
    duplicates, and undeclared files). Staging writes each file once cleanly
    and retries transient Windows file locks (`EBUSY`, `EPERM`, `EACCES`) with
    bounded exponential backoff + jitter during extraction, atomic directory
    promote, temp cleanup, and GC. Staging NEVER activates.
  - **Apply paths** (`autoUpdateService.ts` + `desktopFastLayerHost.ts`): the
    snapshot carries `updateKind` (`layer_renderer_only` | `layer_fast` |
    `full`) and `downloadBytes`. `renderer_only` activates the Desktop layer,
    swaps the `daex-ui://` reader (`__daexBoot.setRendererReader`) and reloads
    the windows: no quit, no Brain stop, terminals keep running.
    `desktop_and_brain` persists drafts, the update workspace (windows + SSH
    tabs) and `pendingInstallUpdate` (`automatic: true` from True Idle),
    activates Brain then Desktop, restarts the Brain (graceful stop, then
    `launchctl kickstart` on macOS; cooperative JSON-RPC `shutdown` under the Windows supervisor +
    `runtime/info` readiness probe on Windows via
    `restartWindowsBrainServiceImmediateAsync`), releases the Electron
    single-instance lock (`app.releaseSingleInstanceLock()`), and relaunches
    (`app.relaunch({ args })`; `app.exit(0)`), about 2–3 s; user-initiated
    applies pass `--daex-relaunch-foreground` so the relaunched window
    foregrounds cleanly (`app.dock?.show()`, `app.focus({ steal: true })` on
    macOS; `app.focus()` cross-platform), while `automatic: true` idle applies
    stay polite in the background. On boot, `runUpdateTransaction` verifies
    `effectiveAppVersion(app.getVersion())` against `expectedVersion` so a
    healthy layered boot passes the `swap` step without a false failure banner.
    A `brain_only` layer restarts only the Brain. Install on Quit activates the
    layers and lets the plain quit finish. A failed apply restores the pending
    record and uses the full update (DMG/zip on macOS, NSIS on Windows) for the
    rest of the launch.
  - **Closed-app quiet background updates** (`brainQuietAutoUpdater.ts`): on
    both macOS and Windows, with the Desktop closed and a same-track
    compatible offer, the Brain stages both layers, waits for two quiet
    observations, activates both (Desktop boots its layer on next open) and
    restarts itself (`kickstart -k` on macOS; cooperative self-shutdown under
    the Windows supervisor on Windows). No `.app` swap and no NSIS installer
    run. No compatible offer falls back to the full closed-app update.
  - **2-gear UX**: Gear 1 (True Idle) uses a 5 s cancelable countdown for a
    fast layer and installs with `automatic: true` (quiet "Updated to" pill).
    Gear 2 is one button, the same in the top bar and the Updates rows of
    Settings (label from `updateRestartAction.ts`), never a dimmed "Waits
    for…" button beside a second one. Nothing polls in the background; the
    click reads what is running. `Reload to update` (renderer-only) reloads on
    the click while chats, terminals and the Brain keep running; with unsaved
    files or dictation it shows a toast ("Save N files first") instead, and the
    main process holds the reload for them too. `Apply update (~3 s)`
    (`layer_fast`) applies on the click when nothing is running here (no
    chats, terminals, CLI sessions, unsaved files, dictation), the impact read
    succeeded and no other connected machine is outdated. Otherwise it opens
    the same install dialog as a full update (`requestDownloadedUpdateInstall`):
    title `Apply update to <version>?`, "closes and reopens in ~3 seconds right
    where you left off", This computer's row (chats and whether they
    continue, terminals, unsaved files, dictation, phones) and an `Update`
    box per outdated machine; the button says `Apply anyway (~3 s)` when work
    is running. Unsaved files and dictation hold every fast apply in the main
    process except one a person confirmed on this computer after being told
    unsaved edits may be lost (`unsavedWorkConfirmed`: this dialog, the app
    menu's install dialog, or the update-required screen), as a manual full
    update does. Automatic applies, the one-click apply and reload, remote
    requests (`requestedRemotely`) and CLI/action requests (the action
    passes no options) keep the hold. Running chats hold only automatic
    installs: a remote `Update` lists them before the person confirms, and
    they continue after the restart. A track switch shipped as a layer
    follows the layer's path (`via` in `updateRestartAction`): a
    renderer-only switch reloads on the click, a fast-layer switch always
    opens the dialog. The top banner never shows for a fast layer.
    Settings › Your computers › a computer shows one status line when a layer runs, for example
    `1.2.145-beta.1 · fast update · 3h ago`; the time is when the layer was
    applied (`activated` in the layer store's `state.json`, recorded by
    `activate`), not when it was staged. No new setting.
  - **Telemetry**: Sentry release and heartbeat `runningVersion` use the
    effective version; Sentry tags, PostHog common properties and the machine
    heartbeat carry `platform`, `shell_version` / `shellVersion` and
    `layer_applied` / `layerApplied`. Failure paths capture scrubbed Sentry
    events with stable fingerprints `["auto_update", step, reason]` for
    `layer_offer_rejected`, `layer_download_failed`, `layer_patch_fallback`,
    `layer_verify_failed`, `layer_stage_failed`, `layer_apply_failed` and
    `layer_revoked_revert`. PostHog actions: `layer_staged`, `layer_applied`,
    `layer_fallback_to_full`, `layer_reverted` (`docs/logging.md`).
- **Pre-window crash referee**: `bootShimEntry.ts` and `desktopCrashReferee.ts`
  coordinate one unified launch marker on boot and mark it healthy once the
  first BrowserWindow renders (`globalThis.__daexBoot.markHealthy()`). After two
  consecutive evidenced pre-window crashes (Crashpad `.dmp` or macOS `.ips`
  newer than the marker and within the same OS boot, ignoring force-quits and
  OS reboots), DAEX quarantines the version into `skippedVersions` and rolls
  back atomically from the external rescue cache outside the app bundle (or
  quarantines the failing JS layer first before escalating).
- **Privileged `daex-ui://app/` renderer origin & mount health ping**: packaged
  builds register `daex-ui` as a standard secure scheme (`daexUiProtocol.ts`),
  serve renderer assets exclusively for host `app` (from a verified in-memory
  layer reader via `globalThis.__daexBoot?.getVerifiedReader?.("desktop")` when
  active, reading `dist/renderer/<asset>` beside the layer's `dist/main` entry
  and answering 404 for an asset the layer does not declare, else `dist/renderer/` with strict traversal/symlink containment and
  HTTP `Range` byte serving for `.mp4` media), and enforce strict
  `daex-ui://app` origin checks in `trustedRendererSender.ts` (dropping the
  legacy `file:` suffix check). On first packaged launch after upgrading,
  `legacyOriginMigration.ts` runs a bounded, non-destructive, one-time migration
  of legacy `file://` `localStorage` and IndexedDB databases (including `Blob`
  and binary payloads via `originStorageCodec.ts`) over ephemeral
  `webContents.id`-scoped IPC channels, writing `<userData>/daex-ui-origin-migrated.json`
  atomically only after verification (and fast-skipping fresh profiles with no
  legacy storage). The fused shell can not load a `file://` URL inside
  `app.asar` (`ERR_FILE_NOT_FOUND`), so the export window loads an owner-only
  real-file copy of `origin-migrate.html` at
  `<userData>/.daex-origin-migrate-<id>.html` (every `file://` URL shares the one
  legacy origin). The run removes its copy and sweeps copies that a crashed run
  left. The import never overwrites a `daex-ui://app/` key or record that
  already exists. Failed runs count in
  `<userData>/daex-ui-origin-migration-attempts.json` (schema 2, three
  attempts); v1.2.144-beta.4 wrote schema 1 records for its unloadable export
  page, and those no longer count, so each such profile retries. After React mounts without hitting `RendererErrorBoundary`,
  `rendererBoot.tsx` sends one trusted `daex:layer-healthy` IPC round-trip so
  the boot shim (`__daexBoot?.markHealthy?.()`) and crash referee confirm the UI
  actually rendered.
- **Other machines.** Remote "Update & restart"
  (`apps/ade-cli/src/services/runtime/machineUpdateAndRestart.ts`) never moves a
  machine across tracks and enforces `skippedVersions`. `GET /releases/latest`
  and `GET /client/minimum` are ring-aware when signed in, and every machine
  heartbeat reports `runningVersion`; DAEX Cloud `/booted` reports `dbHealthy`,
  `dbCompatLevel` and `dbHealthError`.
- **Canary-first "Update all".** Updating two or more other machines at once
  (Settings › Your computers "Update all N", or two or more ticked in
  this computer's install dialog) no longer sends them all together
  (`apps/desktop/src/renderer/components/remoteTargets/canaryFleetUpdate.ts`,
  wired in `machineUpdates.ts`). One machine goes first: the lowest-impact one
  from the confirmation's impact read (known idle, then known busy, then
  unknown; no compatibility warning first; then name and id, so the pick is
  stable). The rest wait (`waitingOn`, rows say "Waiting for <canary>…" with
  Cancel) until the canary is back connected on its own `targetVersion` and
  track. The wait listens to connection snapshots (no polling), with one
  timeout: an install gets its platform's "still updating" window plus 30 s,
  never under two minutes (macOS/Linux 2 min, Windows 3.5 min); a download
  gets the 35-minute download grace. A failed update call, a canary that
  comes back on the old build (the update cards' one-minute settle rule, or
  an installer block report), or a timeout stops the rollout and leaves every
  other machine untouched; a dialog says so and offers Try again (the whole
  set, canary first) or Update remaining anyway (only the untouched
  machines). Cancel never interrupts the canary already sent. From the
  install dialog, this computer does not restart after a stopped or cancelled
  rollout unless the person picks Update remaining anyway or Restart this
  computer only; when the rollout took longer than 15 s, this computer's
  unsaved edits and dictation are checked again, and new work stops the
  restart with a "Save first" toast. One
  machine updates as before. A canary already on its target counts as healthy
  at once. With machines on different tracks, each is checked against its own
  target, and one canary (of either track) gates the whole set. Needs
  attention's "Update all" never reads done for a stopped rollout (the
  stopped dialog says why). While any rollout is out, this computer's own
  restart waits for it. The iPhone app's "Update all" (Settings › Machines
  and General) runs the same rules
  (`apps/ios/ADE/Services/MachineCanaryFleetUpdate.swift`, wired in
  `MachineUpdateStore.swift`): lowest-impact canary first, a wait on the
  phone's live machine state (debounced change events, no polling) that
  ends just before the attempt's own grace, "Updating first (canary)…",
  "Verifying health…" and "Waiting for <canary>…" with Cancel on each row,
  and a stopped alert with Try again or Update remaining anyway. A Try again
  after a timeout waits on the canary's install still landing instead of
  sending it twice.
- `daex brain update` with `latest` follows the machine's track;
  `daex update track [stable|beta]` inspects or switches the account's one
  choice when signed in (every signed-in computer and DAEX Cloud) and this
  computer's saved choice when signed out. Each computer picks up the chosen
  track on its next update check and installs under its own update settings.

Beta builds come from `.github/workflows/beta.yml`.

## Signed JS layer releases and ring-only offers

Every release builds its JS once and publishes it as signed JS layers beside
the installers. Traffic Cop offers those layers only to a ring the owner
picks. The client side (download, patch, apply, the two-gear UX) is separate
work; this section is the wire contract it reads.

- **One JS build** (`release-core.yml` `build-js-layers`, Linux): stamps the
  version, track and release notes, runs `npm run build` (desktop and brain),
  injects the Sentry debug IDs once and uploads the source maps once
  (`sentry-release.mjs upload --dist shared`, then PostHog). The macOS,
  Windows and Linux jobs download that build and package it as is:
  `ADE_PREBUILT_JS_BUILD=1` makes `npm run build` run
  `apps/desktop/scripts/prebuilt-js.mjs check`, which compares every file with
  `apps/prebuilt-js-manifest.json` and fails the job instead of building again.
  The artifact also carries the brain's text resources (agent-skills,
  `ade-cli-help.txt`, `docs/triage`), so a Windows checkout's CRLF copies never
  reach a package. After packaging, each job runs
  `scripts/release-tools/layers/verify-layer-release.mjs packaged` against
  the unpacked app: every desktop layer file must be the same bytes in
  `app.asar`, every brain layer file the same bytes under `Resources/`.
- **`shell-compat.json`** (`scripts/release-tools/layers/shell-compat.mjs`),
  stamped into `apps/desktop/dist/shell-compat.json` and copied into
  `release-manifest.json` (`shellCompat`) and `layer-release.json`:
  `schema`, `shellVersion`, `shellNativeHash` (Electron version and ABI, the
  build config and runtime dependency versions of `apps/desktop/package.json`,
  every tracked file under `apps/desktop/{native,vendor,build,scripts,resources}`
  except the brain's text resources, `apps/ade-cli/build`, `electron.cjs`, and
  the source inputs of the three shell bundles `bootShim.cjs`,
  `Resources/ade-cli/cli.cjs` and `layer-exec.cjs`, which `shellBundleInputs`
  reads by bundling `bootShimEntry.ts`, `brainStubEntry.ts` and
  `layerExecEntry.ts` with esbuild: every file they parse counts), `abiHash` (Electron
  version, `NODE_MODULE_VERSION`, the version and integrity of the whole
  production tree of `apps/desktop/package-lock.json`, and every external the
  brain bundles import, read from `metafile-cjs.json`), `schemaFingerprint`,
  `dbCompat`, `syncProtocol`, `electronVersion`, `modulesAbi`. A layer applies
  only when `shellNativeHash`, `abiHash`, `schemaFingerprint`, `dbCompat` and
  `syncProtocol` equal the installed shell's; any difference is a full update.
- **Shell boundary**: an import from a shell entry puts the imported file in
  `shellNativeHash`, so a change to that file forces a full update. The
  entries import the layers submodules directly (never the
  `services/shared/layers` barrel, which pulls `layerApplier.ts` and
  `zstdPatch.ts`) and small modules split for them: `updatePolicyCore.ts`
  (not `updatePolicyFile.ts`, which reaches `globalState.ts` and cloud code),
  `macAppBundleInfo.ts` (not `nativeHelperPaths.ts`) and `childProcessTree.ts`
  (not `shared/utils.ts`). `build-signed-layers.test.mjs` fails when a shell
  bundle parses `apps/account-directory`, the renderer, cloud or global state
  code, or a layer-only module.
- **`schemaFingerprint`** (`compute-real-schema-hash.mjs`): bundles
  `schema-probe.ts`, boots a fresh project database with `openKvDb` (every
  migration, the lane-share and automation schedule DDL, the cr-sqlite CRR
  tables) and a fresh search index, and hashes the sorted `sqlite_master` DDL
  and CRR table list together with every DDL string literal in the main,
  shared and brain source (DDL that only runs inside a service, such as the
  automation run columns, the sync watermarks and the CTO memory archive).
  There is no file list to forget.
- **Assets on the GitHub release** (`build-signed-layers.mjs`):
  `layer-desktop-<id>.tar.zst` (`dist/main` without `bootShim.cjs`,
  `dist/preload`, the code of `dist/renderer`, plus `layer.json` and
  `layer.json.sig`; entry `dist/main/main.cjs`), `layer-media-<sha12>.tar.zst`
  (renderer images, video, 3D models, fonts and `scenes/`; content-addressed
  and uploaded to every release, so a client downloads it once and a pruned
  release never breaks it), `layer-brain-<id>.tar.zst` (the brain as
  `Resources/ade-cli/` lays it out, with `agent-skills/`,
  `ade-cli-help.txt` and `docs/triage/`; the CLI is stored as entry `cli.cjs`,
  the file the permanent Brain stub runs from a layer, and is
  `ade-cli/cli-impl.cjs` when packaged), zstd patches
  `layer-<component>-<id>.patch-from-<baseId>.zst` from the last three betas
  and the current stable whose tars download (`downloadWithRetry`: three
  tries on a network error or HTTP 408/429/5xx; a base that still fails logs
  its error `cause` and gets no patch), and `layer-release.json` plus
  `layer-release.json.sig`. The desktop `layer.json` lists every desktop file,
  the media too: the code tar and the media tar extracted into one directory
  pass `verifyLayerDirectory` with `rejectUndeclaredFiles`.
- **Format details**: tars are POSIX ustar, sorted, mtime 0, mode 0644, with a
  PAX `path` record for long paths; archives and patches are zstd from
  `node:zlib` (no external binary). A patch is the new tar compressed with the
  base tar as a raw-content dictionary; decode it with
  `ZSTD_d_windowLogMax` of at least `patches[].windowLog` (at most 30; the
  applier allows 31). Signatures are detached Ed25519
  over the raw bytes, base64 text, by the key `keyId` names
  (`DAEX_LAYER_SIGNING_PRIVATE_KEY_ACTIVE`; CI refuses a key whose public half
  is not the baked `active` key). `id` is `<seq>-<first 12 hex of the content
  digest>`.
- **`seq`**: `((major*1000 + minor)*1000 + patch)*1000 + n`, where `n` is the
  beta number and 999 for a stable release (`1.2.145-beta.1` is `1002145001`).
  A signed release reads every earlier signed layer release and stops when one
  does not verify, has a `seq` that is not the one its version gives, or uses
  this release's `seq`. So `seq` orders like the versions, whichever is
  published first.
  `minShellVersion` is the oldest earlier release whose shell has identical
  `shellCompat`, else the release itself.
- **`kind`**: `renderer_only` only when no earlier release with this exact
  shell (the releases a client can run) differs in desktop main/preload or
  brain code (`desktop.mainSha256`, `brain.brainSha256`); else
  `desktop_and_brain`. CI never emits `brain_only`: every release carries a
  media record, and the applier refuses media without a desktop component.
- **One index, two views**: `layer-release.json` carries the contract records
  above (`desktop`, `brain`, `media` with `archiveUrl`, `archiveSha256`,
  `archiveBytes`, `tarBytes`, `manifestSha256`, `patches[].windowLog`) and the
  applier's view of the same bytes from the wire contract above (`appId`,
  `platform: "darwin"`, `components` with only the components `kind` names,
  media `url`, `sha256`, `size`, `tarSize`). `verify-layer-release.mjs`
  refuses an index whose two views differ, and
  `build-signed-layers.test.mjs` stages a CI-built release with the shipped
  `stageLayerOffer`.
- **`shell-compat.json` copies**: `asarUnpack` puts `dist/shell-compat.json`
  in `app.asar.unpacked/dist/` too, for a Brain under plain Node; the packaged
  check requires both.
- **Signing**: a real release fails without the key. A `windows_proof` or
  preview run without it packs unsigned layers, and `release-publish.yml`
  publishes none. `release-publish.yml` checks the signature and every
  archive before it attaches the assets, and `verify-desktop-draft.sh` checks
  them again on the draft, together with the arm64 app's bytes.
- **Ring-only offers** (`apps/account-directory/migrations/0116_update_ring_layer_offers.sql`,
  `update_rings.layer_offer_json`, `auto_layer_offer`): the unsigned envelope
  `{ releaseUrl, signatureUrl, version, tag, seq, shellCompat, kind, updatedAt }`
  rides on a ring pin. `GET /updates/manifest` (`layerOffer`) and
  `GET /updates/policy` (`effectiveTargets[track].layerOffer`) return it only
  when the signed-in account's own non-default ring pin answered. `default`,
  a fallback to `default`, signed-out callers and the GitHub fallback always
  get `null`; a halt, a revocation of the pin, or a revocation of the offered
  layer version suppresses it at once. When the request names what the
  machine runs (`currentVersion`, `layerId`), a halt answers `503` with
  `x-daex-update-halted` and a revocation of `currentVersion` answers `410`
  with `x-daex-update-revoked` and that `version` and `layerId`. The offer
  envelope also keeps the optional `layerId` and `downloadBytes` hints the
  owner CLI fills. The electron-updater feed
  (`/updates/feed/:track/latest-mac.yml`) never changes. Re-pinning or
  promoting a ring clears the offer, so it never travels to the next ring.
  Clients always verify the signature and `shellCompat` themselves.
- **Owner commands**: `rollout-rings.mjs set-layer-offer <track> <ring> <version>
  [--platform darwin] [--auto]` downloads `layer-release.json` and checks its
  signature before it offers anything; `clear-layer-offer` removes it.
  `--auto` marks a pin that `beta.yml`'s `layer-offer` job may move to each new
  beta (`founder` only). That job runs `sync-auto-ring beta founder <version>`
  (`POST /updates/admin/sync-auto-ring`): in one D1 batch it moves the ring's
  existing full-update pins (`*`, Linux, and `darwin`/`win32` pins marked
  auto) to the beta's absolutized manifests and replaces the auto pins' layer
  offer. So a founder machine whose shell no longer matches the layer gets this
  beta's full update, not the build first pinned. It refuses `default`,
  changes nothing on a ring with no pin marked auto, keeps every auto mark, and
  never moves a pin back: a pin moves only from an older version it still
  holds, and the offer keeps its seq guard. Against a server without the route
  the CLI falls back to `set-layer-offer --only-if-auto`. `GET /updates/admin/pinned-tags`
  also lists every offered layer version, so `prune.mjs` keeps its release.
- **Sentry**: both populations of a beta (full install, and layers on an older
  shell) report release `ade@<version>`, so `beta-gate.mjs` checks both; its
  note splits launches by the `layer_applied` log attribute.

## Size and space

- **Artifact limits** (`artifact-size-budget.cjs`, `npm run
  assert:artifact-size`): 720 MiB per macOS ZIP, 820 MiB per Windows installer,
  900 MiB per Linux AppImage, and 820 MiB per Linux `.deb`. Squirrel.Mac buffers
  the whole ZIP and crashes the app past 1 GiB, so the runtime refuses a darwin
  download over 800 MiB (`artifact_too_large`, `exceedsMacUpdateArtifactLimit`).
  Missing size metadata is allowed through. macOS, Windows, and Linux `.deb`
  installers do not bundle `Resources/runtime/` (remote SSH setup fetches
  standalone release assets on demand); only Linux AppImage bundles its own host
  runtime (`ADE_RUNTIME_TARGET` in `build-linux-release`).
- **Compile-cache bounds** (`apps/ade-cli/src/services/runtime/compileCachePrune.ts`):
  shared by Electron (`compile-cache`) and the Brain (`node-compile`). On a
  deferred post-startup timer, prunes stale sibling Node-build tag directories
  AND active-directory entries older than 14 days (`mtimeMs`), then evicts
  oldest-`mtimeMs` entries until the active cache directory is at or below
  128 MiB.
- **Required space**: download `2 × archive + 512 MiB`; install `5 × archive +
  512 MiB`; 512 MiB assumed without metadata.

## Failures

| Failure | Classification | Cache |
|---|---|---|
| Size or capacity preflight | `artifact_too_large` / `insufficient_space` | nothing downloaded, or keep a verified download |
| `ENOSPC` / `EDQUOT` | `disk_full` / `quota` | keep a verified download, clear partial data |
| Network, stalled download | `network` | retry; partial data may be cleared |
| Checksum / signature | `verification` / `signature` | clear |
| Permission | `permission` | keep a verified download |
| Installer handoff | `installer` | keep |

- **Stalled downloads**: electron-updater's timeout does not fire in Electron.
  `downloadStallWatchdog.ts` cancels after 2 minutes with no progress and no
  growth of the partial file; sleep resets the window.
- **Wedged updater session**: when a check fails with `net::ERR_*` but Node's
  `fetch` reaches the feed, DAEX retries on a fresh session, then switches the
  updater to Node `http`/`https` for the rest of the launch
  (`updaterNetRecovery.ts`; logs `autoUpdate.net_wedge_detected` /
  `_recovered`).
- **Wedged desktop bridge on remote update**: before waiting up to 90 s on
  `app_update.install` or `app_update.switchTrack`,
  `apps/ade-cli/src/services/runtime/desktopAppUpdateBridge.ts` runs a fast 5 s
  `app_update.status` liveness probe on the connected socket. Any JSON-RPC error
  reply (such as `methodNotFound` on an older app or a build without an
  updater) proves the bridge is alive and proceeds normally. If the probe times
  out (the OS kernel accepted `connect()` into the listen backlog while
  Electron's event loop was wedged), the brain fails fast with a clear restart
  message, logs `brain.desktop_bridge_unresponsive` (warn), and captures a
  scrubbed Sentry warning (`desktop_bridge_unresponsive_on_remote_update`).
- **Closed app opened by the brain**: with the app closed, the brain opens it
  (`openApp`; macOS `open -g -a`, Windows `cmd /c start`, Linux the AppImage)
  and waits up to 60 s for it on the bridge. The brain is the app binary run
  as Node, and macOS `open` passes the caller's environment to the app, so
  every launch goes through `guiAppLaunchEnv` (`shared/hostRuntimeEnv.ts`):
  without it the app inherits `ELECTRON_RUN_AS_NODE=1`, starts as plain Node
  and exits without a window. The CLI's own app launches (`daex desktop open`,
  `daex setup`, `daex open daex://…`) and the brain's computer-use `open -a`
  use the same helper.
- **Quit deadline** during handoff: a soft mark at 10 s, 15 s after Squirrel
  signals staging complete, and a hard bound of 5 min on macOS (60 s
  elsewhere). Escalation logs `autoUpdate.quit_escalated` and calls
  `logger.flushSync()` before force-quitting. A single short bound would kill
  Squirrel mid-staging.
  - **The bounds count awake time only.** A check runs every 5 s and adds at
    most a third of the bound (15 s for the long bounds, 5 s for the 15 s
    post-staging one), so a sleep between two checks does not use up the
    bound. The awake time and the blocked time both cover the whole quit.
    A main thread that blocks longer than one step at a time also counts only
    that step, so a wedged quit is force-quit later, not never.
    Before this, a plain timer counted sleep (macOS timers do). A lid closed
    during staging then force-quit a healthy install when the Mac woke.
  - **The pending record keeps the evidence.** An escalation saves
    `handoffBlockedMs` (wall time to the force-quit) and `handoffAwakeMs` in
    it, and the next launch's `install_did_not_land` reports both.
- **An install that does not land**: relaunching on the old version with a
  pending marker records `failedInstallAttempts`, logs
  `autoUpdate.install_did_not_land` and sets `lastInstallFailed` ("Retry install
  vX"). The first failure keeps the archive; a second on the same version clears
  the cache. On Windows, the update window's progress report is the only record
  of why. After a failed install it is logged at warn level (scrubbed, so it
  reaches Sentry). After a good install it stays at info level.

## Checking while an update is staged

A staged update does not pause checks; every entry point behaves the same while
`ready`:

- Same or older feed answer: ignored; `latestKnownVersion` still updates.
- Strictly newer: supersedes (cache wiped, countdown cancelled, download
  restarts).
- A failed check keeps the staged version and records `checkFailure`.

Only a running `quitAndInstall()` blocks a check, because the status stays
`ready` until the handoff and a supersede then would delete the archive being
handed to Squirrel or NSIS. The pre-install refresh inside it parks as
`refresh_failed` on failure.

## Install and recovery UI

`useAutoUpdateSnapshot` is the one subscription for the top-bar control, the
banner and Settings, so they never disagree. Settings shows the staged version
as "Installed" once it is `ready` or `parked`.

- `quitAndInstall()` re-checks the feed, verifies the staged file, uninstalls
  the background service, saves `pendingInstallUpdate` and hands off. An abort
  before handoff sets `parked` with an `AutoUpdateInstallAbortReason`
  (`refresh_failed`, `install_preflight_failed`, `prepare_failed`,
  `prepare_timeout`, `handoff_failed`).
- A `ready` update shows a floating prompt (**Restart and update**, or **Restart
  and switch to Stable/Beta** when the build is on the other track;
  `updateRestartAction.ts` names it once for every surface). Dismissal hides it
  for that version this session. With automatic updates on, the prompt does
  not show: the top-bar button and the True Idle countdown carry the update.
  It still shows for a manual install (**Download update**) and for a track
  switch.
- Recovery banners: "DAEX update didn't finish — Restart to retry" (parked) and
  "DAEX update did not install — Restart to retry" (did not land), dismissed by
  failure signature.
- The install prompt says what the restart stops, read from the brain's
  `runtime.updateImpact` (`main/services/runtime/updateImpactProbe.ts`).

## Applying an update is one transaction

After three seconds on the desktop startup screen, a single line names the
current step. Restoring several projects shows the current project number.
Longer waits show elapsed time from eight seconds, without an estimated finish
time. The splash subscribes to launch events only while waiting for the first
window session. It never waits for a progress report to open the workspace.

Replacing the app bundle does not restart the background service, so the
relaunch after an update runs one transaction: `swap` → `service` → `restart`
→ `health` (`runUpdateTransaction`, `updateTransaction.ts`; pure, dependencies
injected). `main.ts` runs it when the snapshot has `recentlyInstalled` and
shares one `ProjectRecoveryService` with `registerIpc`, so repair and this
restart exclude each other. A transaction that succeeds sets
`recentlyInstalled.serviceUpdatedAt` in global state, and later launches of the
same version skip it. Without that mark, each launch until the person closed
"What's new" ran the service install and the identity checks again, and waited
for them before it opened projects. A failed transaction sets no mark, so the
next launch runs it again.

- **The restart step checks identity, not `ok`.** An old brain answers `ok`.
  `verifyRuntimeIdentity` returns `matches`, `unreachable`, `incompatible`,
  `version`, `build` or `stale_runtime`; anything but `matches` (or a newer
  compatible brain) restarts and re-verifies up to 2 times, then fails the step.
  The machine's identity is probed before the reinstall so a squatting old pid
  can be named (`processes/processStartTime.ts`).
- **Repair is suppressed while an update applies.** `main.ts` brackets both
  update paths with `localRuntimePool.beginUpdateWindow` / `endUpdateWindow`;
  inside, the pool skips its repair and refuses connects with "DAEX is applying
  an update…". The window expires after `LOCAL_RUNTIME_UPDATE_WINDOW_MAX_MS`
  (2 minutes).
- **That launch waits for the transaction** (up to 30 s) before opening
  projects, since the pool refuses them meanwhile. The splash ends after 20 s;
  what is not open by then belongs to the windows. Each opens its own front tab
  (a folder the launch was asked for goes in front of the saved tabs), shows
  "Finishing the update" while the pool refuses it, and opens it when the
  service answers. No other project stands in for the front tab, Home or a
  remote project, and quitting meanwhile keeps the front tab saved. A file,
  folder or project link that arrives meanwhile waits until the transaction is
  done or the pool stops refusing (2 minutes from the last restart attempt). A
  New Tab opened during the wait stays in front, and a tab closed during it
  stays closed. Such a refused open is logged as
  `project.open.refused_during_update`, not as a failure.
- **A service that is starting gets time.** When the reinstall leaves the
  service `starting`, the restart step re-checks for up to 30 s while nothing
  answers, before it restarts anything.
- **A failed reinstall goes on to the restart**, which reinstalls the service
  itself (a Windows reinstall that failed for a moment: a lock, a file an
  antivirus held). After a failed reinstall the restart is never skipped. When
  the restart and health then pass, the service step reads "Recovered by the
  restart"; when they do not, `service` stays the reported step.
- **Failures**: any other failed step stops the sequence (later ones
  `skipped`). Step details in `autoUpdate.transaction_*` logs are scrubbed of
  home paths (`scrubbedTransactionSteps`); the service step's detail starts with
  the installer's `failureStep`. A failed `swap` is a warning in `AutoUpdateBanner`; any other
  failed step means the service is down and `BrainDownNotice` owns it
  ([the brain-down notice](../storage-and-recovery/README.md#the-recovery-screen-and-the-brain-down-notice)).

### Resuming interrupted chats

Whether a chat continues after the update is the machine's **Continue chats
after restarts** setting (`~/.ade/continue-after-restart.json`), by the same
rule as a crash (`continueAfterRestartHold` in `agentChatService.ts`). The
accepted list is saved with the pending install, and only the launch that lands
the install arms the resumes (`armUpdateResume`, durable `update_restart` rows
with deterministic ids, so a chat continues once). Typing into a chat cancels
its pending resume. The brain side is independent: before the service stops it
writes the `accepted_update` stop intent and saves its work
([work in flight across a brain stop](../storage-and-recovery/README.md#work-in-flight-across-a-brain-stop)).

## Automatic installation

One choice, `UpdateInstallTiming` (`shared/updateInstallTiming.ts`), says when a
downloaded update installs:

| Value | In Settings | What happens |
| --- | --- | --- |
| `when-idle` (default) | When my agents are done | Waits until nothing runs and nobody uses the computer |
| `when-ready` | As soon as it's ready | Starts the countdown without an idle period; running agents still hold it |
| `manual` | I'll do it | Nothing installs by itself |

- **It follows the account.** `PUT /updates/install-timing` saves it in
  `account_update_install_timing`, and `GET /updates/policy` returns it as
  `installTiming` (null until the person picks one). It has its own table
  because a row in `account_update_tracks` means the person picked a track.
  The desktop (`adoptAccountInstallTiming`) and the brain
  (`brainQuietAutoUpdater.ts`) write a non-null answer to this computer's own
  settings, so an offline computer keeps the last one it read. With null, a
  signed-out person or a server from before the field, each computer keeps its
  own choice. If the account can't be reached, a pick fails and changes nothing.
- **On disk it is still two switches**, `automaticInstall` and `onlyWhenIdle`,
  in `<ADE home>/machine-app-settings.json` and in `ade-state.json`, because
  older builds and the brain read those. `installTimingFromSwitches` and
  `switchesFromInstallTiming` are the only mappers.
- **The go-back pause stays on its computer.** It sets `automaticInstall` to
  false there and leaves the choice alone. An account answer does not end it; a
  newer version or a pick made on that computer does.
- **A window-only update (`layer_renderer_only`) does not wait for agents**: it
  stops none. It still waits for unsaved edits, dictation, a recording and two
  minutes without input in the app.
- **Why an update waits** is `AutoUpdateSnapshot.waitingFor`: a kind and
  sometimes a count, never a name or a path. The checks that decide the install
  fill it, so it needs no poll of its own. The app also writes it to
  `<ADE home>/runtime/update-waiting.json` (`updateWaitingReport.ts`). The brain
  sends it to other computers as `updateReadyVersion` and `updateWaitingFor` in
  `runtimeInfo` and `ping`, only while that app runs. A brain with no app open
  sends neither.
- **By name**: `daex settings set updates.install <value>`. The older names
  `general.auto-updates` and `general.auto-updates.idle` still work.

A one-time migration (`autoUpdateDefaultOnMigratedV1` in
`ade-state.json`) upgrades existing machines from the legacy `false` default on
launch while respecting an active `wentBackFrom` rollback pause (keeping
`automaticInstall: false` and setting `pausedAutomaticInstall: true` so a newer
build later restores it cleanly), preserving any subsequent user opt-out
permanently, and never scheduling automatic installs on `manualInstallOnly`
builds (such as Linux `.deb`). The steps live in `autoUpdateDefaultOn.ts`, and the
closed-app Brain runs the same ones once per start
(`reconcileHeadlessAutoUpdatePreferences`) on a machine whose desktop never opens,
only with the desktop closed and never on DAEX Cloud, dev or manual-install builds.
A box with no desktop data folder (or no file yet) has the default, on; an
unreadable or corrupt file counts as off.

- With `when-idle`, the service polls `RuntimeActivitySummary` and starts the
  `autoApplyPending` countdown after a continuous idle grace period; activity
  clears it.
- The toast "DAEX will update in Ns" offers **Cancel**, which sets
  `autoApplySuppressedUntil`.
- `ADE_DISABLE_AUTO_UPDATE_APPLY=1` is the kill switch; dev launches and
  `manualInstallOnly` builds never auto-apply.
- **Remote machine drift visibility**: each brain reports its non-blocking
  `automaticInstall` preference (`hostUpdateFacts.ts` → `runtimeInfo` /
  `SyncPeerMetadata`, omitted by older brains and headless hosts) and Desktop
  exposes `AutoUpdateSnapshot.automaticInstall`. Connected remote machines that
  have drifted behind on their own track (`driftedRemoteMachines` in
  `remoteMachineModel.ts` — immediately for `automaticInstall === false` /
  `manual_download` / older hosts / blocked installs / compatibility warnings,
  or once >1 release behind for auto-updating hosts, excluding self-updating
  cloud boxes and actively updating hosts) show at the top of Settings
  (`Needs attention`), in the top-bar `Connections` indicator + popover (`Manual
  updates` hint), and on the computer's row in Settings › Your computers.
- **Which version a desktop call site reads**: `app.getVersion()` is the shell
  binary on disk, and a fast layer never changes it. Desktop code wraps every
  read (`effectiveAppVersion.ts`). `effectiveAppVersion(app.getVersion())` is
  the version that runs: `app.getInfo`, the latest-release and track checks,
  the version written to databases, chats, terminals, sync, DAEX Cloud and
  issue reports. It also follows a renderer-only layer that was swapped in
  without a relaunch. `shellAppVersion(app.getVersion())` is the installed
  binary: `desktop-app.json`, `shell-compat.json`, the rescue archives, the
  Windows and AppImage installers, the bundled runtime binaries and the bundle
  ownership check. `check-repo-invariants.mjs` refuses a bare read outside
  `bootShimEntry.ts`.
- **Reported app version after a fast layer**: the brain reports the version
  the installed app runs, not only the shell binary's version
  (`readInstalledDesktopAppEffective` in `nativeHelperPaths.ts`). It is used
  for `desktopAppVersion`, the sync `appVersion`, the clear of the Windows
  update block, the "app behind" check of `machine.updateAndRestart`,
  `daex doctor` and `daex setup`. For the updatable stable app on macOS and
  Windows, `resolveDesktopLayerVersionForShell` (`activeLayers.ts`) asks the
  desktop layer store with the shell's own `shell-compat.json` and baked keys.
  It reports the layer's version only when the boot shim loads that layer.
  A quarantined, invalid or superseded layer, a newer shell binary, or an
  Alpha or Beta app gives the shell binary's version. The answer is cached
  against `layers/desktop/state.json`. Paths, the macOS app swap and the
  Windows rescue still use the shell binary (`readInstalledDesktopApp`).

**Installing on quit**: with automatic install on, quitting installs a
downloaded update only when that stops nothing (`decideInstallOnQuit`,
`installOnQuit.ts`): the service brain runs no chat turn, CLI or terminal, or
the app runs the brain itself. Work is re-read right before the service stops.
The updater's own relaunch starts hidden, runs the transaction and closes
(windows of 10 minutes, 3 on macOS where Squirrel leaves no marker).

**Always-on closed-app quiet updates**: on always-on machines (e.g. a Mac Studio
driven remotely while the Desktop window is closed) with `automaticInstall` on,
the primary background Brain (`brainQuietAutoUpdater.ts`) checks Traffic Cop
periodically, syncs canonical account track changes, skips `DB_COMPAT_LEVEL`
changes, and applies quiet updates only after two consecutive truly-quiet
observations (zero active turns/PTYs/lane setups/watched terminals/PR
watches/recordings, no recent remote phone/web interaction, no imminent
scheduled wake, and Desktop window closed), keeping strictly one Brain running.

- **Automatic updates stay quiet on launch**: True Idle auto-apply,
  Install-on-Quit, and closed-app quiet Brain updates mark
  `PendingInstallUpdate.automatic` / `RecentlyInstalledUpdate.automatic = true`
  (propagated through `reconcilePersistedUpdateState` and `updatePolicyStore.ts`).
  Instead of auto-opening the full What's New overlay, `AutoUpdateControl.tsx`
  shows a quiet, dismissible **"Updated to vX · What's new"** pill for 24 hours
  that opens What's New on demand.
- **Multi-window and remote/SSH restart continuity**: `updateWorkspace.ts` and
  `withUpdateWorkspace` persist all open desktop windows (normal bounds,
  maximized/full-screen flags, focus, and ordered local + remote/SSH + cloud
  tabs) while keeping `localRoots` / `activeLocalRoot` populated for legacy
  downgrade compatibility. `restoreUpdateWorkspaceOnLaunch` restores all
  windows and tabs identically on macOS and Windows, and falls back gracefully
  on legacy `localRoots`-only snapshots. The tab that was in front stays in front,
  also when its folder is missing or can't open: its window says why, and no
  other project takes its place.
