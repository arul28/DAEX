# Devices and machines: one model for agents

An agent on any machine can use any device on any of the person's machines (an
iPhone simulator on the Mac, an Android emulator on the Windows PC, a Linux
screen, an app under App Control) or the account's DAEX Cloud iPhone. This page
is the model agents learn: words, commands, MCP and the cloud phone. The
implementation is [cross-machine agents](cross-machine-agents.md). The CLI is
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

### Pick a device once per chat

```bash
daex devices use "ios@Mac Studio"
daex devices use ios@here
daex devices current --text
```

After `use`, plain commands (`daex apple launch`, `tap`, `screenshot`) go there;
a build sends your code first. The chat's own machine keeps the choice across
restarts.

### Or name the machine on one command

```bash
daex apple screenshot --machine "MacBook Pro"
daex screen open Calculator --machine "MacBook Pro"
```

Ids are only for `devices use`. `--device` on `daex apple` / `daex android`
still names one of the lane's simulators or emulators.

### Where iPhone, Android and Mac app work runs: the person's pick

A choice covers builds, runs and tests of the same kind (`shared/devicePicks.ts`,
`main/services/devicePicks/`). Helpers follow the chat that started them.

- **A named computer.** The model interprets “try the simulator on my Mac Studio”
  in context. It matches one trusted computer in `daex devices --text` and runs
  `daex devices use "ios@Mac Studio"` for ongoing work or adds
  `--machine "Mac Studio"` to one action. Android uses `android@<name>`, App
  Control uses `app@<name>`. For Mac app work, add `--mac-app` to each
  `app-control` or `screen` command before any `--` to use the Mac default.
  Other desktop work keeps its own route. DAEX checks the target and permissions. Chat text
  is never parsed by regex to answer a card, lift a refusal or authorize a charge.
- **Reuse.** Respect the person's explicit pick, including a switch in the tool
  or **Change** panel. Keep a valid route across subsequent commands, restarts
  and helpers. A command flag cannot override a conflicting pick
  (`device_pick_elsewhere`). If a change is needed, explain why with
  `daex devices ask ios --change --why "Mac Studio needs Xcode"` (also
  `android` and `mac`). Don't reopen a picker for an ordinary retry.
- **Scope.** The closest choice wins in order of chat, lane, project, everywhere.
  [Default computer](../onboarding-and-settings/README.md#default-computer)
  sets project and account preferences. Automatic lets DAEX choose. Ask me
  requests a decision when there is no closer pick. Neither a default nor an
  agent's route grants permission.
- **When a decision is needed.** If several computers match, the choice is
  unclear, Ask me applies or approval is required, let DAEX ask once. A card
  holds only that kind of work. Continue other tasks while it waits. The card
  survives the turn and the answer reaches the chat automatically.
- **Closing and No.** Closing approves nothing new. An existing valid choice
  can still run without a new charge. **No** suspends that work everywhere
  for this chat and its helpers. Wait for the person to explicitly retry or
  change the choice through DAEX. A new message or default alone cannot
  clear a refusal. Paid work still needs valid approval at the current price.
- **Free checks.** DAEX can run iOS Simulator and Android Emulator checks on
  a verified, healthy personal computer with `checks: auto` when allowed by
  the choices above. The person controls **Let agents run checks here without
  asking** in Settings › Your computers. Mac desktop and App Control access
  and DAEX Cloud spending have separate checks.
- **Busy computers.** When load alone blocks a saved or previously used
  automatic route, keep it. A read-only plan reports `wait` without starting
  a watcher. On that plan, `--ask` can start the wait
  (`answerWait.state = cooling`). A direct launch returns
  `device_pick_cooling`. Tell the person
  once and continue other work. DAEX wakes the chat to retry there with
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

Not held: a plain `daex shell start --machine` that runs a build by hand, and
App Control on another Windows or Linux computer.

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
runner. `daex shell clean --machine <name>` also handles legacy chat copies.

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
