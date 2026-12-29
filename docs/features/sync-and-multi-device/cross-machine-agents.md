# Cross-machine agents

Agents and the `daex` CLI (`ade` still works) can find, start, message and wait
on chats on the account's other machines, run commands and drive devices there,
and hear back when a child they started finishes. The words agents see
(machine, device, "your code there", `--code`, `--to`) are specified in
[devices and machines](devices-and-machines.md); this page is how it works.

## Source file map

- `apps/ade-cli/src/cliMachineTargeting.ts`, `cliChatLocate.ts`,
  `cliRemoteWork.ts` — CLI targeting, chat location (and where a chat link
  opens, `linkOwnershipForMatches`), work-copy sends.
- `apps/ade-cli/src/cliCloudHealth.ts` — `daex doctor --machine`, `daex cloud
  health`, `daex cloud wake --wait`: one read-only look at another machine
  ([DAEX Cloud › Health](../ade-cloud/README.md#health-and-a-wake-that-waits)).
- `apps/ade-cli/src/cliFlagValueVerbs.ts` — a read-only command typed with a
  value flag before its subcommand (`chat --session <id> status`) is read
  subcommand-first; targeting hands on that order, so it reaches the same
  machine as the usual spelling. A command that changes anything is never
  reordered.
- `apps/ade-cli/src/services/account/machineBridge.ts`,
  `agentMachineBridge.ts` — brain-to-brain pools and `machines.call`.
- `apps/desktop/src/main/services/remoteWork/` — `remoteWorkCopyService.ts`
  (work copies), `remoteWorkFiles.ts` (file push/pull), `remoteWorkScratch.ts`
  (`--no-code` folders); limits in `apps/desktop/src/shared/types/remoteWork.ts`.
- `apps/desktop/src/main/services/chat/crossScopeChats.ts` — wake routing to a
  parent in another scope or on another machine.
- `apps/desktop/src/main/services/machineStats/machineStatsService.ts` — load
  stats; `renderer/components/lanes/laneMachines.ts` (`autoLaneMachine`).
  `memoryPressure.ts` and `memoryHogs.ts` beside it — memory stress and the
  biggest memory users; `apps/ade-cli/src/services/sync/machineStatsRemoteCommands.ts`
  serves `machine_stats.*` to paired phones and DAEX Web.
- `apps/desktop/src/shared/rpcLiveness.ts` — dead-link detection.

## What an agent can do

```bash
daex machines list --projects --text
daex chat list --all-machines --text
daex chat create --machine "Mac mini" --lane <lane there> --type subagent \
  --provider claude --model anthropic/claude-opus-5 --prompt "build and test"
daex chat launch "fix the flaky test" --machine "Mac mini"     # new lane there
daex chat wait <id> --machine "Mac mini" --for idle --timeout-ms 900000
daex apple proof --machine "Mac mini" --lane <lane there> --caption "Login works"
daex usage limits --all-machines --text
```

- `--machine` takes a machine key or an unambiguous name (then folded case and
  punctuation, then whole words; only a unique match counts;
  `selectAccountMachine`). A flag quoted together with its value is refused.
- The project there is `--project` (`--machine-project` where `--project` is
  taken): a project id, name or path there, an account project id, `owner/name`,
  or a GitHub or DAEX repository address. Else this repo's checkout by normalized origin. `--personal` targets
  projectless chats. This shell's lane is never sent.
- An offline machine fails at once with its last-seen time; nothing queues.
  `--all-machines` reports each failing machine as a row.
- `--all-machines` reads every clone of this repo on each machine, never a Git
  worktree registered beside it (`repositoryCheckouts` in `cliAllMachines.ts`),
  a session id once per machine. A second clone's rows name its folder.
  `projects.list` says of each folder `exists: true` or `false` (deleted), or
  `folderState`: `driveMissing` (its drive is not plugged in) or `unknown` (its
  disk does not answer now; with `exists: true` it did before). A clone that may
  be there is read in place of a deleted or `driveMissing` one. A clone here whose
  disk does not answer, and a `driveMissing` folder the command is for (by id, by
  path, or the one the shell stands in), are a row that says so, and the clones
  that can be read are listed beside it. The CLI looks at neither folder itself,
  nor at the shell's own folder when the command names another project: a blocked
  read there also keeps the process from ending. An id is never read as a folder;
  an `owner/name` is only inside a project here whose disk answers, by the brain's
  word (`selectorFolder`).
- `--all-machines` with `--project-root <project id|owner/name>` (or
  `--machine-project`) reads that project's folders here too, never the current
  folder's (`localSide`). With no folder of it here, only the other machines are
  read, and stderr says so. A project id of this computer means nothing on another
  one: a machine that sent no project list is asked by the repository's address.
- `--machine` without `--machine-project` goes to one folder there: the
  repository's main one, else the one a person opened last. A folder whose drive
  is not plugged in goes after every one that may be there; a slow disk keeps its
  place (`pickLiveCheckout`, which the desktop's copies follow too).
- A Git worktree registered as a project is used only when a command names it by
  its own id, path or name. When a machine has the repository only as a worktree,
  the command is refused with the worktree's path and id, and `--clone` makes a
  real copy there.
  `--project-root <project id|owner/name>` on this computer follows the same
  rule, and a worktree is never published as the account's copy.
- `--machine` works on `chat`, `lanes`, `groups`, `shell`, `terminal`,
  `projects`, `usage`, `drafts`, `apple`, `expo`, `android`, `asc`, `link`,
  `screen`, `app-control`, `files push|pull`, `providers status` and `secrets
  list|copy` (and aliases); other commands refuse it. Individual per-lane DAEX
  Cloud VMs are refused as `--machine` targets for remote work borrowing; pass
  `--machine cloud [--os linux|mac] [--size ...]` (or `daex devices use
  app@cloud|screen@cloud|android@cloud`) to offload tools to a borrowed DAEX
  Cloud runner shared by this lane (personal/non-lane chats stay chat-owned)
  while the agent stays where it is (from a DAEX Cloud
  computer, only the other OS). `daex doctor --machine
  <name>` reads that machine's health from here (one machine, read-only).
- `groups … --machine` (and `chat group --machine`): a group named without an
  id takes the id that machine already has for the name, else this machine's
  id for it (never an id that machine uses for another group), so the two
  machines never mint different `grp_*` ids for one workstream. A failed read
  sends the name alone.
- `usage limits` runs in this repo's checkout there, else the project that
  machine opened last (`anyProject`).

### A chat id without `--machine`

Chat ids are unique across the account. Chat commands first ask this brain
`chats.locate` (booted scopes, then transcripts on disk, never a boot), then
every online machine (5 s each). One match runs there and prints
`· on <machine>`; two matches fail. Matches are cached in
`<ADE_HOME>/cache/chat-machines.json` (24 h, 200). `daex chat locate <id>` prints
it. Through DAEX MCP the server does the lookup itself
([DAEX MCP](../ade-mcp/README.md)).

## Running a command in a work copy there

`daex shell start --machine <name> [--wait] -- <command>` runs one command on
another machine. With workspace sync v1, the source brain resolves the actual
lane from the calling chat or tracked CLI. Its worktree and the target machine
identify the workspace. A Lead, subagents and other sessions in that lane share
the same files, while shell ownership stays with the requesting session.

The source uses authenticated machine calls for both directions. The target
can start from a Git checkout or an empty managed folder. A file inventory
then accounts for unpushed and dirty content, including binaries larger than
the legacy patch limit. Git history, remote branches and the source index
are outside file sync. An empty folder has no Git history. Only Git-backed
borrowed workspaces use the target project's setup. Pure screen and device
operations skip code setup.

The first inventory is paged. Later syncs ask for changes since the last
cursor. A watcher on the source schedules updates and the source checks the
target for generated files while the session is live. Background reads cannot
wake the target. A new copy gets a new identity, so even a lost first reply
cannot turn an empty replacement into a request to delete local files. A
Cloud move that preserves the copy also preserves this identity.

### Private files and artifacts

Sync skips dependency and build trees, Git and DAEX metadata, ignored files
and recognized private files such as `.env`. These rules apply to file
transfer. A hosted Git clone can already include committed files and history.
Keep secrets out of the repository.

To opt in on the source machine, put a JSON array in
`<ADE_HOME>/remote-work/grants.json`. Use the lane ID and the exact target
machine key. Keep the file outside the checkout. For example, the following
entry shares one local configuration file and includes generated test reports.

```json
[
  {
    "laneId": "your-lane-id",
    "machineKey": "your-target-machine-key",
    "privateFiles": [".env.local"],
    "artifacts": ["test-results"]
  }
]
```

Paths are relative to the lane root. A directory includes its descendants.
Private grants go from the source to the runner only. Artifact paths sync both
ways. Every process sharing that workspace can read transferred files. Removing
a grant stops future transfers. It cannot recall copies already made. Remove
the remote file and rotate any exposed credential if needed. A new machine
key requires a new grant. Named external app folders exclude private files.

### Conflicts and recovery

If both versions change, DAEX leaves the checkout and runner files in place
and records the conflict outside the checkout. Other paths can keep syncing.
The error gives the location. Review the matching JSON record and the
`.local.bin` and `.bin` files for local and runner bytes respectively.
Deletions are null and links are recorded as data. Set the record's
`resolve` value to `"local"` or `"runner"` and run the command again. A change
to either version invalidates the choice. Both archived versions stay on disk.
Sync pauses during Git index changes, merges and rebases.

### Compatibility and command behavior

- **Background.** The shell is archived as soon as it starts, so no list there
  shows it; its owner chat still reads and stops it. Put all steps in one call.
- **Older source brains use the one-way Git path.** When `HEAD` is already on
  `origin/*`, the CLI takes a zero-overhead fast path (commit + remote branch +
  patch). When `HEAD` is not on `origin/*` yet (on your own local computers;
  omitted for `--no-code`, `--code as-is`, and `--machine cloud`), the CLI packs
  a single-head Git bundle (`HEAD --not origin/<default>`, retrying once with
  `--not --remotes=origin` if over cap) alongside the uncommitted patch under a
  shared 16 MiB raw cap (`REMOTE_WORK_MAX_SYNC_BYTES`). On the receiver,
  `remoteWorkCopyService.ts` validates base64 and size before decoding, owns
  its per-operation temp directory (`<ADE_HOME>/remote-work/bundles/<id>/`,
  including an empty `no-hooks` directory so hook blocking works on Windows too)
  inside `prepare()`'s own `try/finally`, verifies `# v2/v3 git bundle` + exact
  single `(source.head, "HEAD")` + `<= 200` prerequisites + `ensureBundleBase`
  + hardened `fetch --no-tags` into a DAEX-owned temp ref +
  `refuseUnportablePaths`, pins via detached checkout/worktree, cleans up with
  retries, and sweeps stale bundle dirs `> 1h` old. Poll retries on
  `work_copy_preparing` drop `bundleBase64` (re-attaching once if the target
  restarts and answers `commit_not_on_origin`). Peers without the
  `remoteWorkGitBundle` capability get a clear upgrade hint.
- **CTO / Scout cross-machine gate.** `ctoCrossMachineBridge.ts` enforces both
  `checkRemoteWorkTarget` (blocking private DAEX Cloud lane computers) and
  `authorizeDeviceWork` (device-pick & healthy local-computer checks) before
  forwarding remote work actions, matching `agentMachineBridge.ts`.
- **Live health & zero-nag local checks.** `machine.health` returns a compact,
  privacy-safe load snapshot (`memory.level`, CPU %, disk free, battery, active
  build counts, booted simulators) exposed in `daex machines list` and `daex
  devices`. Verified non-Cloud local computers auto-allow iOS Simulator and
  Android Emulator checks when healthy and `machine.checks-allowed.<machineKey>`
  (account scope `all`, default ON, person-only in Settings › Your computers)
  is not turned off; busy computers, opted-out computers, `mac_desktop` /
  `app_control`, and DAEX Cloud always ask.
- **Concurrent commands.** A dev server can run while another session
  prepares a test. The source joins concurrent sync requests for the same
  workspace. Use `--code as-is` to skip preparation on an existing copy.
  A live watcher may still change those files. Shared workspaces refuse
  destructive `--code fresh` resets. Older chat-owned Git copies retain their
  original reset and single-command rules.
- **Files.** `daex files push|pull --machine <name> <a> <b>` moves one file to or
  from the copy (4 MiB chunks, 256 MiB, sha256-checked, atomic rename). Remote
  paths are copy-relative; escapes, `.git`, device names and outward links are
  refused on every OS.
- **The run.** Once, in that machine's clean non-interactive shell
  (`remoteRunOnceShellLaunch` in `ptyService.ts`: `-c` on macOS/Linux,
  PowerShell `-EncodedCommand` on Windows, never cmd.exe). The CLI sends argv and
  the receiver renders it for its shell. `--wait` streams output and exits with
  the command's code. A Windows command line past 32,767 characters is refused
  (`command_too_long`).
- **Environment.** `ADE_LANE_ID=remote-work-<hash>`, `ADE_WORKSPACE_ROOT=<copy>`,
  and `ADE_CHAT_SESSION_ID` stays the caller's `remote:` id.
- **`--no-code`** (old `--scratch`) runs in an empty folder under
  `<ADE_HOME>/remote-work/scratch/`, removed when the shell ends. It never
  holds the chat's work copy, so a long one (a keep-awake loop, a log follow)
  does not refuse the chat's screen, Apple or App Control calls there. The
  command comes after `--`, or as one line with `-c`, which that machine's own
  shell reads.
- **Screenshots come back.** `daex screen screenshot --out <path> --machine`
  and `daex apple screenshot --out` take the shot there and copy it to
  `<path>` here.
- **Limits.** No submodules; with workspace sync v1, unpushed, dirty, and large
  files transfer in staged chunks (older peers on the legacy one-way Git path
  remain bound by the 16 MiB raw bundle/patch cap).
- **Cleanup.** `daex shell clean --machine <name>`; a week unused; the chat
  deleted or archived; low disk (oldest idle first). The brain sweeps
  `<ADE_HOME>/remote-work/projects.json` hourly (`sweepMachineRemoteWork`) and
  asks the chat's machine; silence never deletes. Copies holding unpushed work
  survive the soft cleanups; copies in use or whose device is in use are kept.
  An unreadable `copies.json` stops every change.
- **Cleanup by id.** `daex shell clean remote-work-<id> [--machine <name>]` (or
  `daex lanes delete remote-work-<id>`) deletes another chat's copy, in every
  project there (`remoteWorkCopyDelete.ts`). With `--machine` the brain here finds
  the chat by the id saved with it, lets that chat, a chat above it or the person
  through, and forwards the owner's own `release_remote_work_copy`. Without it,
  the machine that holds the copy decides (`delete_remote_work_copy`): the
  person, or a chat there above the owner (the one that started it, or one above
  that, in any project open there). Answer: `{ released, removed,
  kept? }`; each `kept` copy has its reason (unpushed work without `--force`, a
  command still running) and the CLI exits 1.
- **The simulator.** `daex apple … --machine <name>` with no `--lane` uses the
  copy as its lane (`remoteWorkLaneIdFor`) and makes a new simulator for it,
  held while the copy exists. It never takes one that is there already: a
  simulator another project's lane attached has no mark on it.
- **Where it shows.** The chat's brain records each forwarded shell and
  simulator call and saves it with the chat (`noteRemoteWork`), so a restart
  keeps it; the chat's row and header show
  that machine's mark ([tool-use marks](../terminals-and-sessions/ui-surfaces.md#tool-use-marks)),
  whose menu lists the commands and Stop. Settings › Your computers lists copies
  (`remote_work.list`, `remote_work.delete`).

## A person's own app folder there

`daex expo preview|apple launch … --machine <Mac> --project-root <folder>`
for a folder that is not a checkout of the shell's repository (often no git
repository, on a Windows PC with no simulator) cannot use the git work copy.
The CLI (`cliRemoteFolder.ts`) sends the folder itself instead. The folder is
the `--workspace-root` a planned step carries, or `--project-root` before or
after the verb (read as the command's workspace, so the shell keeps its lane
and its proof drawer); with neither, the folder the command runs in when it
has no git origin. A `.ade` folder directly in the temp folder never makes
the temp folder a project (`findProjectRoots`).

- **What may go.** The rule a build here uses (`resolveAppleNamedFolder`):
  never another lane or another project's lane, DAEX's own data, a drive
  root, the home folder or a temp folder (`TMPDIR`, `/tmp`, `/var/tmp`, or a
  folder above them). A folder inside the shell's own project (no git
  origin) is never under its `.ade`, `.daex` or `.git`, outside the shell's
  own lane.

- **What travels.** The cloud iPhone's packer lists and hashes the folder
  (`prepareNomacDeltaSync` in `cloudPhonePack.ts`): never `.env` files, keys,
  `node_modules`, a repository inside it or a link (also from a git
  repository, whose listing keeps tracked links and submodules); its
  `.gitignore` holds. A file saved again between its hash and its packing
  makes the sync plan again.
  Only files whose hash differs from the copy there go, as one `.tar.gz`
  pushed in chunks (`work_copy_file` ops `folder_state`, then the push
  steps, each with `folder`, then `folder_apply`), so the usual wake,
  keep-awake and permission rules apply. The first folder call goes to any
  project there; the CLI saves which one took it (a file in the temp folder,
  per folder and Mac account key, so a name and the key match), and every
  later call of the folder (a stop, the
  follower, a read) goes to that project, where its preview runs, until it
  is gone there.
  A warm run with nothing changed sends nothing. Every apply names the
  copy's `revision` it was planned against; a sync that lost a race (the
  follower and a command at once) changes nothing, answers `stale`, and is
  planned again. Deletes go before the unpack, so a rename that changes only
  case survives a disk that ignores case. Before the copy changes, the
  names it deletes or writes leave the saved list, so an apply that fails
  partway (a full disk) has them sent again next time.
- **Where it lands.** `<ADE_HOME>/remote-work/folders/<key>/files` on that
  Mac (`remoteWorkFolders.ts`), never its projects. The key is the caller's
  device plus the folder's id (a hash of its real path, never sent as a
  path), so two computers never share a copy. The archive must list only
  names in the new manifest; names, deletes and the archive name are checked
  against the copy; a folder goes only when a delete leaves it empty (so a
  file may take its name), so `node_modules` there stays.
  Its lane id is `remoteWorkLaneIdFor("folder:<key>")`, so Apple calls use it
  like a work copy (`findRemoteWorkCopyForLane` falls back to it).
- **Edits follow.** After an Expo preview the CLI starts `daex expo follow`
  in the background (one per folder and Mac, a lock file in the temp
  folder, refreshed each minute and stale after five, removed on stop). It
  watches the folder and syncs each save (150 ms debounce), so Metro there
  Fast-Refreshes. It stops after 2 hours with no edit or 5
  failed syncs in a row, and `daex expo stop` stops it. It also syncs once
  when it starts, for saves made while the preview built. The copy records
  a fingerprint of the package lists its last install used
  (`folder_installed`), cleared before each install (one that fails partway
  still changes the packages); while the folder's differs, a preview or a
  save installs again there, one install per folder at a time (`expoPreview` with `reinstall`; after a failed
  install the follower tries again a minute later with the latest lists).
  The follower keeps the preview's mode (`--expo-go`, `--build`).
- **Reads.** `apple status` and the device list name the folder's copy
  (`remoteWorkFolder`), else the machine's; a capture is read back from the
  project there that made it. Proof files in the chat's own lane here.
- **Paths.** Answers name the person's folder, not the copy's path there.
- **Cleanup.** The hourly sweep removes a copy unused for 7 days whose
  simulator is not in use (`sweepRemoteFolderCopies`).

## Choosing a machine for new work

Nothing moves by itself; "Least loaded" picks only when someone starts new work.

- `machine_stats.get` (domain `machine_stats`, agent-readable, through the
  machine's pin) reports CPU over a 200 ms sample, available memory (`vm_stat` on
  macOS), disk, running builds, battery, keep-awake, and (every 3 minutes at
  most) signed-in CLIs, Xcode and work copies. Cached 5 s; nothing runs unless
  asked.
- `machine_stats.getMemoryPressure` (cached 15 s) and `machine_stats.listMemoryHogs`
  (on-demand) report early memory/commit/swap pressure and top memory-using app
  groups for any online machine (Windows, macOS, Linux). `machine_stats.stopProcessGroup`
  is person-only (refused for agents and automations) and enforces a server-side
  denylist protecting OS, remote-access, WSL, Docker, and DAEX processes.
- Each machine has a preference (Prefer, Normal, Less often, Manual only) in the
  account settings store (`machine.placement.<machineKey>`), with localStorage
  first for signed-out or SSH machines.
- `autoLaneMachine` scores headroom × preference (1.5 / 1 / 0.5); low disk loses
  first; **Manual only is never picked automatically**. Menus read stats only
  while open and only with two or more eligible machines.

## Moving a chat to another machine

`daex chat handoff <session> --to <name>` moves a chat **from** this machine; it
is never forwarded, and `--to` with `--cancel`, `--retry` or `--options` is an
error. Same move as the desktop and phone; see
[cross-machine session handoff](cross-machine-session-handoff.md).

```bash
daex chat handoff <session> --options --json      # machines, blockers with fixes
daex chat handoff <session> --to "Mac mini" --model … [--fork] [--include-changes] [--clone] [--when-turn-ends]
daex chat handoff <session> --cancel | --retry
```

The call returns the move record at once. An agent moving its own chat mid-turn
needs `--when-turn-ends`. Agents may move their own chat and descendants without
approval at each chat's own permission level (permission flags are dropped); an
unrelated chat waits for the person. Blockers come back one line each with a
fix.

## Policy

An agent on another machine is an **agent** there: clamped to `agent`, subject
to that machine's action policy, refused CTO-only, user-only and secret-bearing
actions and anything machine-wide. The account pairing is the trust boundary.

## How it works

- **Transport.** The CLI talks only to its own brain, wrapping requests in
  `machines.call`; the brain forwards over the agents' own paired connection
  (`agentMachineBridge.ts`), separate from the CTO's. One hop only.
- **Dead links redial.** The pool pings quiet connections every 20 s and checks a
  timed-out call once (`probeRpcLiveness`); a silent connection is dropped
  (`<prefix>.connection_dead`). Idle connections close after 90 s.
- **A dropped call.** A write whose connection drops mid-call is never sent
  again: it "may or may not have run there". A read the runtime pools would
  replay (`isReplaySafeAdeAction`) runs again while the machine comes back,
  for about a minute (a cloud computer restarting for a disk grow takes about
  15 s), then answers or fails with the last error.
- **A cloud computer that sleeps under a call** (`throughSleep`). Its connection
  looks open for a while. So before a call that may start it goes out on a
  connection quiet for 2 s, one ping must come back in 3 s (`answersNow`; 15 s
  with other calls under way on it). If
  not, the connection is dropped, a sleeping computer is started, and the call
  goes once. A refusal with `computer_sleeping` comes before anything runs, so
  the call is tried again: for 45 s while the computer only does not answer,
  after a refusal for a minute (a Mac: 5). The command says so. What went out
  and got no answer may have run and is never sent again, except a child's
  report (the parent keeps one per turn). A plain read and `--no-wake` start
  nothing.
- **Identity.** Each request carries a `remoteCaller` claim; the target binds it
  to the authenticated paired device as `remote:<device>:<chat>`
  (`foreignCallerSessionId`). A local process claiming `ade-agent-remote` without
  a paired peer is refused. `<device>` is the caller's pairing id, which the
  account directory does not list. So `daex chat message
  $ADE_PARENT_CHAT_SESSION_ID` in a child here asks the brain for the machine
  key the caller stamped when it called (`chats.foreignMachine`, local callers
  only) and sends the chat there (`routedFromForeignChatId`). An explicit
  `--machine` must name that same machine or the command is refused.
- **Children and wakes.** A remote caller may parent a child only to itself. The
  brain's `externalChats` registry remembers the parent's machine and level.
  Completions go through `crossScopeChats.ts` and a durable outbox, over
  `machines.deliverWake` (retry 30 s → 5 min, give up after 24 h). Each remote
  child gets a random wake token; only a report carrying it for a child started
  there is accepted.
- **Devices and proof.** Device commands run there under the foreign owner. A
  proof capture's bytes are read back (`read_remote_caller_capture`, own
  captures, 15 minutes) and filed in this chat's drawer
  (`fileRemoteAppleProofHere`). The device pane there says "An agent on
  <machine> is driving this device" with **Free device**.
- **Clone.** `--clone` asks the target to set up the repo
  (`machines.cloneForAgent`; GitHub only, handoff storage preflight, its own
  credentials).
- **Long calls.** Three minutes by default; long verbs get their own budget plus
  a minute (`remoteMachineLongCallBudgetMs`), with `· still running …` progress
  every 30 s.
- **End of turn.** The chat service sends `release_remote_work_devices` to each
  machine whose devices the turn used (`onRemoteWorkTurnSettled`): leases and
  automatic recordings end, sessions stay running unowned. Every call carries the
  current `turnId`, so a late release is skipped. Offline machines are skipped;
  leases there expire in 10 minutes. This covers every chat provider; a
  provider's CLI using `--machine` relies on lease timeouts.

## Limits

- An agent's `daex machines list` is the agent-safe roster. It and `daex
  devices` end with what the account can run on DAEX Cloud when no machine fits
  (`cloudCanRun` in the JSON, from the account's own cloud list).
- A person's terminal with no chat starts remote children at `ask`.
- `--personal` children on another machine do not report back.
- A remote `chat create` that lost its answer leaves a child whose reports are
  refused.
- Children silent for a month are forgotten.
- Both machines need a DAEX with `agentRemoteCallers`.
- An App Control session started from another machine is not stopped at turn
  end.
- Builds run where the lane is (start a subagent on the Mac to build iOS).
- Windows: no new transports; paths compare by the target's platform rules.
