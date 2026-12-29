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
daex devices use "ios@MacBook Pro"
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

One card asks it, "Where should iPhone work run?", and the answer covers
building, running and testing (`shared/devicePicks.ts`,
`main/services/devicePicks/`). Android and Mac apps have the same card.

- **Who picks.** Only a person: on the card, on the small line's Change, by
  switching a tool to another computer in the app, or by typing the answer
  while the card is open (a typed yes counts for the price the card shows).
  An agent can only ask: `daex devices ask <ios|android|mac> [--change --why "<reason>"] [--recommend <machine|here|cloud>]`.
  Its own `daex devices use` is refused when the person picked another place,
  in an automation too; there, one command can still name a place with `--machine`.
- **How far it reaches.** This chat, this lane, this project or everywhere;
  the nearest one wins. The default is the lane, and the chat for Mac apps. A
  helper follows the chat that started it. Kept in the chat's file, in the
  project's `apple_plan_preferences` (`sim_target`, `android_target`,
  `mac_target`) and in the account setting `device-pick:<kind>`. A pick for one
  chat stays behind when the chat moves to another computer: it asks again there.
- **What it holds.** The card blocks that one kind of work, never the chat or
  the text box. Every agent command that starts the work goes through
  `picks.authorize`: one aimed at another place is refused
  (`device_pick_elsewhere`), also with `--machine`. It stays open after the
  turn ends or stops, and the late answer starts the agent's next turn (after
  a Stop it waits for the person's next message).
- **When it asks again.** The picked place can't do it, is off or gone, its price went up, or
  the person pressed Change. Restarts and lower prices don't ask. Closing the
  card leaves it unanswered. An existing choice still works for the same
  computer when no new charge is needed. **No** suspends that choice until
  the person asks to retry or names a new choice.
  After a restart or the 30-minute answer window, you can still name a computer
  from the card or give an explicit order to use a newly available one. DAEX
  checks its current identity and availability. An offered Expo Go choice applies
  to previews only. The app decides whether it can run in Expo Go.
  You can quote a free computer's name. Quoted instructions, conflicting
  destinations and replies to unrelated questions leave the refusal in place.
  “Show the iPhone picker” requests a fresh card the next time iPhone work needs
  a choice. A previous paid choice still needs fresh confirmation after **No**.
- **When it doesn't ask.** An automation, an always-allowed cloud computer,
  work on the chat's own computer with nothing picked, or iOS Simulator /
  Android Emulator checks on a verified non-Cloud local computer that has
  healthy live headroom (`machine.health`: memory `ok`, CPU `< 85%`, `< 2`
  active builds, not low battery/disk) and has *"Let agents run checks here
  without asking"* (`machine.checks-allowed.<machineKey>`, default ON, person-only
  in Settings › Your computers) enabled — unless the person already picked
  another place or clicked No. Mac app work (`mac_desktop`, `app_control`)
  and paid Cloud work keep their own consent checks.
- **When the saved computer is busy.** A first choice can still show the load.
  After the immediate approval window, if load alone blocks the saved computer,
  planning and launching both wait. The agent tells the person once and offers
  to show other places on request. DAEX checks again after 15 seconds, then
  30 seconds, then once a minute. After ten minutes it checks every five
  minutes. Once healthy it wakes the chat to retry with
  normal authorization. A Stop, a new pick or chat teardown cancels the wait.
  A read-only plan reports `wait` without starting a check loop. A chat plan
  with `--ask` reports `answerWait.state = cooling`. A direct launch returns
  `device_pick_cooling`. Neither opens a picker or selects a fallback.
  Taps, typing and gestures on the selected Mac's simulator can continue
  while a launch waits. The Mac must still belong to the account and allow
  checks. Changing the pick or stopping the chat cancels pending input.
- **The small line.** "iPhone work runs on Mac Studio · your pick for this
  lane · Change" (`ade_card` variant `device_pick`), one per kind, only when
  there was another place to run. "Switch now" moves the chat and tells the
  agent; "Use next time" saves the pick and lets this run finish. Panel:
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
person's spends none, and `here` stays the default on a Mac with nothing picked. Agent guidance is
in the `daex-apple` skill.

## Rules for anything new

- A command that acts on a device takes `--machine` and reads the chat's choice
  when it is absent.
- Words outside the table do not go into agent-facing text.
- One skill page holds this model: `daex-computer-use`
  `references/other-machines.md`; other skills link to it.
