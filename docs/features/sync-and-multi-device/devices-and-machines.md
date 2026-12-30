# Devices and machines: one model for agents

An agent can use permitted devices here, on another personal computer or on
DAEX Cloud. This page covers the commands, MCP and the cloud phone. See
[cross-machine agents](cross-machine-agents.md) for implementation details.
The CLI is
`daex` (`ade` still works).

Code: `apps/ade-cli/src/cliDevices.ts` (the commands) and
`apps/desktop/src/shared/types/deviceSources.ts` (ids, sources, the chat's
choices, the subcommand parse DAEX MCP's check shares).

## The words

Use these, and only these, in help, skills, errors and UI.

| Word | Means | Not |
|---|---|---|
| **machine** | One of the person's computers on their DAEX account, or DAEX Cloud (one machine; its per-lane cloud computers are never named). | "computer" in commands, "host", "brain", "runtime" |
| **device** | What an agent drives and watches: an **iPhone** (simulator or the cloud iPhone), an **Android** emulator, a **screen** (Mac, Windows or Linux Desktop), an **app** (App Control). | "device" for a machine |
| **source** | Where a device is: **here**, **another machine** by name, or **cloud** (DAEX Cloud iPhone for `ios@cloud`, or a borrowed DAEX Cloud runner shared by this lane for `app@cloud`, `screen@cloud`, `android@cloud`, and `ios@cloud --os mac`; personal/non-lane chats stay chat-owned). | |
| **lane** | A branch with its own folder on a machine. | "worktree" in agent text |
| **your code there** | The shared workspace DAEX keeps for this lane on another machine (internally the "work copy"; personal/legacy flows stay per chat). | "work copy" in agent text |

Kinds as typed: `ios`, `android`, `screen`, `app`.

## The commands

### See what you can use

```bash
daex devices --text              # every device this chat can use, on every machine
daex devices --kind ios --text
```

One row per device: id, what it is, source, state, and what it needs first
("SDK missing there", "repository missing there: use --clone"). Machines that
do not answer within a few seconds are listed as such. It only reads. An `ios`
row is the chat's lane's own simulator there (`daex apple start` makes one, or
attaches an installed one with `--udid`).

A device id is `<kind>@<source>`: `ios@here`, `ios@MacBook Pro`,
`android@Windows PC`, `screen@build-box`, `ios@cloud`, `app@cloud`,
`screen@cloud`, `android@cloud`. Per-lane DAEX Cloud computers are never listed
in `daex devices` and are refused as `--machine` targets for remote borrowing.

### Route work to a machine

For a specific job, name the machine on the action. Keep the same machine
and device for follow-ups, including proof and cleanup.

```bash
daex apple screenshot --machine "MacBook Pro"
daex screen open Calculator --machine "MacBook Pro"
```

Use `daex devices current --text` to inspect this chat's choices.
`daex devices use "ios@MacBook Pro"` sets a persistent chat destination
for commands without an explicit machine. Use it only for an ongoing
choice. It survives restarts on the chat's machine.

Ids are only for `devices use`. `--device` on `daex apple` / `daex android`
still names one of the lane's simulators or emulators.

### Where iPhone, Android and Mac app work runs: the person's pick

The same approach applies to checks, shells, builds, apps and proof.
Device decisions go through `shared/devicePicks.ts` and
`main/services/devicePicks/`.

- **Intent.** “My Mac Studio is fine for this” means use that Mac within
  existing permissions. The agent resolves the request to a unique trusted
  machine and routes with `--machine "Mac Studio"`. DAEX does not scan chat
  text for names, answers or permission. A name cannot grant access, change
  account policy, clear a refusal or approve a price.
- **Limits.** “Only X” excludes all other machines. If X is unavailable,
  report why without offering a card or another destination. “Allow any
  machines” removes location restrictions within the person's permissions.
- **Each new job.** Within those limits, prefer the current computer if safe
  and capable, then an approved personal computer, then separately approved
  DAEX Cloud. Reassess load and capabilities between jobs. Keep the active
  session on its machine and device for retries, proof, cleanup and helpers.
- **Permission.** A person can approve checks on a personal Mac for this
  chat. That approval covers subsequent checks there in the chat and its
  helpers while valid. It does not bind unrelated jobs to that Mac. Only
  the person can enable automatic checks across chats. Desktop control,
  sensitive access and Cloud charges retain their own approvals.
- **Decisions.** Explain what is missing and the impact before requesting
  permission. For a real device choice, use `daex devices ask ios` (also
  `android` or `mac`). For a requested change use `--change --why "<reason>"`.
  Leave a pending card open and continue unrelated work. Closing grants
  nothing new. After **No**, stop until the person chooses again or explicitly
  requests a retry. For a retry, the original chat can check `daex devices
  current --text` and run `daex devices use "ios@Mac Studio" --retry` with
  the current iOS or Android computer. DAEX checks the same personal machine,
  existing permission and fresh load. A new message alone changes nothing.
  A helper, automation, different host or paid destination cannot resume
  work this way. Never reopen the picker if the retry fails.
- **Busy computers.** Follow DAEX's wait instruction for an active session.
  A read-only plan reports `wait` without starting a watcher. On that plan,
  `--ask` can start the wait (`answerWait.state = cooling`). A direct launch
  returns `device_pick_cooling`. Explain the wait once and continue other
  work. DAEX wakes the chat to retry on the same machine with
  normal authorization. Don't poll, switch or reopen the picker on your own.
  Closing an optional change card keeps the wait. No or Stop ends it.
  Taps, typing and gestures on the selected Mac's simulator can continue
  while a launch waits. The Mac must still belong to the account and allow
  checks. Changing the pick or stopping the chat cancels pending input.
- **The small line.** "iPhone work runs on Mac Studio · your pick for this
  lane · Change" (`ade_card` variant `device_pick`), one per kind, only when
  there was another place to run. "Switch now" changes the target and tells the
  agent. "Use next time" saves the pick and lets this run finish. Panel:
  `chat.getDevicePick` / `chat.setDevicePick`, on the desktop, the web client
  and the iPhone.

### Your code there

| Flag | Means |
|---|---|
| (none) | `--code synced` prepares the shared workspace for code tasks. With workspace sync v1, edits flow both ways, including unpushed file changes. Device-only actions skip code setup. |
| `--code as-is` | Reuse an existing copy without requesting a refresh. Other sessions and live sync can still edit it. |
| `--code fresh` | Legacy copies can discard remote changes. A shared workspace refuses destructive resets. |
| `--clone` | Clone the repository there first. |
| `--no-code` | No code needed: an empty folder, removed after (was `--scratch`). Shells only; `-- <command>` or `-c "<line>"`. |

See [private files and artifacts](cross-machine-agents.md#private-files-and-artifacts)
for target-specific opt-in and [conflict recovery](cross-machine-agents.md#conflicts-and-recovery)
for simultaneous edits. Deleting a single chat does not release a shared lane
runner. Use `daex shell clean --machine <name>`
only for a disposable copy you own after verifying all work has synced
and no session needs it.

### Run a command there

```bash
daex shell start --machine "Windows PC" --wait -- npm test
daex shell start --machine "Windows PC" --no-code --wait -- nvidia-smi
```

### Moving a chat, not using a device

`--machine` means "do this there". Moving an existing chat takes `--to`:

```bash
daex chat handoff <session> --to "Mac mini"
daex chat move --to "Mac Studio" <session>
```

`--machine` is a hidden alias on these two. A move onto DAEX Cloud is not built;
`--machine cloud` on `chat create`/`lanes create` starts a new cloud lane, while
`--machine cloud [--os linux|mac] [--size ...]` on `app-control`, `screen`,
`android`, `shell`, and `apple --os mac` runs that tool on a borrowed DAEX Cloud
runner shared by this lane (chat-owned for personal/non-lane chats; managed with
`daex cloud runner status|stop|delete` and resizable via `daex cloud resize
--request`). A chat on a DAEX Cloud computer borrows only the other system
(Linux borrows a Mac, a Mac borrows Linux).

## Over MCP

An MCP client has no chat on any machine, so no "your code there". It picks the
machine per call with the `daex` tool's `machine` input and works in a lane:
`machines_list`, `projects_list`, then `["devices","--text"]` and device
commands with `--lane <lane there>`. `--machine` (other than `cloud`) and
`devices use` are refused over MCP ("Pick the machine with the tool's `machine`
input").

## The DAEX Cloud iPhone

`ios@cloud` is the account's cloud iPhone, so Windows and Linux machines can use
it. `daex devices` lists it only when the account has it; otherwise
`devices use ios@cloud` says why: not on this account yet
(`ADE_CLOUD_IPHONE_UNAVAILABLE`), or this machine's DAEX predates it (1.2.131).
It spends DAEX Cloud credits while on and turns off when idle; a Mac of the
person's spends none. See the `daex-apple` skill for planning and consent.

## Rules for anything new

- A command that acts on a device takes `--machine` and reads the chat's choice
  when it is absent.
- Words outside the table do not go into agent-facing text.
- One skill page holds this model: `daex-computer-use`
  `references/other-machines.md`; other skills link to it.
