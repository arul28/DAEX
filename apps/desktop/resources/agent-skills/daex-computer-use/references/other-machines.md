# A device on another machine

You can use any device on any of the person's machines: an iPhone simulator,
an Android emulator, a screen (Mac, Windows or Linux Desktop), an app under
App Control.

**Where to run iPhone, Android or Mac app work**

- Read the person's intent in context. “Let's try the simulator on my Mac Studio” means use that computer. Match it to one trusted machine in `daex devices --text`. Run `daex devices use "ios@Mac Studio"` for this chat, or add `--machine "Mac Studio"` to one action. Use `android@<name>` for Android and `app@<name>` for App Control. Interpret the whole request, including polite questions. A mention, quotation or negation alone chooses nothing.
- Respect explicit picks. Reuse a valid choice for builds, tests, launches, proof and helpers. Keep the returned machine and slot flags. Never switch silently or use a shell to bypass a decision.
- **Default computer** in Settings can be Automatic, Ask me or a specific computer for this project or everywhere. Automatic can use a healthy, trusted personal computer with `checks: auto` for free device checks. A default grants no access or spending approval.
- If the target is ambiguous, Ask me applies or DAEX needs approval, let its card ask once. Leave pending work alone. Closing keeps any valid prior choice but approves nothing new. After **No**, stop that work until the person retries or chooses again through DAEX. A named computer never authorizes a new charge.

**A saved computer is busy.** If load alone blocks it, keep that choice. Tell the person once that you'll wait and that they can ask for other options. On `device_pick_cooling` or `answerWait.state = cooling`, continue other work. DAEX wakes the chat to retry there. If they ask to switch, run `daex devices ask ios --change --why "The selected computer is busy"` (use `android` for Android). Closing that optional picker keeps the original wait. A No or Stop ends it. Don't open another card while one is pending. Mac desktop access, lost permissions, unavailable computers and paid work retain their own checks.

**Remote shells (`daex shell start --machine`) and other actions:** a normal check on a `healthy` own computer that has the project runs with no question; say what ran where. When to ask first: daex-cli-control-plane, "Wrong operating system or missing hardware?". Put any step that needs their hands there (see **Limits** below) in the same question; for App Control let DAEX's card ask.

## Find a device, pick it once

```bash
daex devices --text                           # every device you can use, plus per-machine desktop capabilities
daex devices --kind screen --text             # desktop screens + read-only viewing, input and streaming summary
daex machines list --capabilities --text      # read-only per-machine capability summary (--json for structured fields)
daex devices --kind ios --text                # only iPhones
daex devices use "ios@Mac Studio"             # when the person requests this Mac for iPhone work
daex devices current --text                   # what this chat picked
daex devices use ios@here                     # back to this machine
```

### Check desktop capabilities before acting (read-only)

Before starting a screen, asking the user to switch machines, or assuming a
machine supports viewing, input or live streaming, run `daex devices --kind
screen --text` (or `daex devices --json`) or `daex machines list --capabilities
--text` (add `--projects` to include projects).

- **Strictly read-only:** never prompts the user, starts a screen, wakes a
  sleeping/cloud machine, grants permissions, or exposes personal contents
  (window titles, apps, screenshots).
- **Agent lane vs personal screen:** every machine reports `agentLane`
  (`daex screen` — isolated Mac virtual display, Windows private child seat,
  Linux Xvfb, or dedicated Cloud Mac/Linux) separately from `personalScreen`
  (owner's physical screen sharing to paired iPhone/iPad, local Scout
  `daex screen-control`, or local Windows `--shared`). Ordinary agents never
  have access to personal screen sharing.
- **Per-machine states (`available`, `blocked`, `unsupported`, `unknown`):**
  covers **screen viewing**, **input/control** (including whether `--real`
  input is `direct`, `lease_required`, or `refused_remote`), and **desktop
  streaming** on Mac, Windows and Linux. DAEX Cloud computers report their
  own screen capabilities only within their lane. From elsewhere, `devices`
  omits them and `machines list --capabilities` shows `capabilities: null` for them.
- **Treat `unknown` honestly:** offline/sleeping machines, online machines with
  no open DAEX project, older runtimes missing a status field, and remote
  Mac/Windows personal screen-sharing consent (readable only locally on that
  computer today) report `unknown`. Do not guess or assume support when a
  capability is `unknown`.

A device id is `<kind>@<source>`. Kinds: `ios`, `android`, `screen`, `app`.
The source is `here`, another machine's name or key, or `cloud` (DAEX Cloud iPhone for `ios@cloud`, or a borrowed DAEX Cloud runner shared by this lane for `app@cloud`, `screen@cloud`, `android@cloud`, and `ios@cloud --os mac` — personal/non-lane chats stay chat-owned; optional `--os linux|mac` and `--size small|medium|large|xlarge` — never target individual cloud-lane VMs, and never auto-start paid cloud compute without the person's ask or `@DAEX Cloud` tag). Each row says what the
device needs first ("SDK missing there", "repository missing there: use
--clone"). A machine that did not answer (asleep) is listed as such. Listing starts
and copies nothing. An `ios` row is never the Mac's already-booted simulator:
`daex apple start` there gives this chat's lane its own (or attaches one,
`--udid <udid>`), and `daex apple status` describes that one.

After `use`, the plain commands (`daex apple launch`, `daex apple tap …`,
`daex apple screenshot`) act on that device. The choice survives a restart.
For one command only, name the machine: `daex apple screenshot --machine "MacBook Pro"`.
(`--device` on `daex apple` and `daex android` still picks which simulator or
emulator, by name; it does not take an id.)
`--machine-project` picks the project there.

## Your code there

A device on another machine runs your code from a shared workspace DAEX keeps
there for this lane (shared across Lead, subagents, and CLI sessions in the
lane). With unified workspace sync, unpushed commits, dirty edits, and large
files sync automatically to the target (including `--machine cloud`), and edits
created there sync back to your lane. Non-Git folders are supported for remote
shells (`daex shell start`) and Apple/Expo folder transfers; Android Gradle
builds and App Control launches require a Git checkout. A build
(`daex apple launch`, `daex android install --gradle`, `daex app-control launch`)
prepares and syncs the workspace first; pure screen actions, taps, screenshots,
and status reads skip code setup automatically.

| Flag | Means |
|---|---|
| (none) | `--code synced`: before a code task or build, syncs the shared workspace in both directions (device-only actions skip code setup) |
| `--code as-is` | skip preparation on an existing copy (other sessions and live sync may still edit it; on older chat-owned copies, runs on whatever commit is there and warns when it differs from HEAD) |
| `--code fresh` | older chat-owned copies only: discard remote changes first (shared workspaces refuse destructive resets and record conflicts instead) |
| `--clone` | the repository is missing there: clone it first |
| `--no-code` | `daex shell` only: an empty folder for a command that needs no code (`-- <command>`, or `-c "<line>"` for shell syntax) |

To use one of that machine's own lanes instead, `daex apple` and `daex android`
take `--lane <lane there>`; `daex screen` and `daex app-control` refuse it.

## Long builds, turn end, cleanup

A build or boot there can take minutes. The command waits (as long as it would
on that machine, plus a minute) and prints `still running …` every 30 s. Do
not run it again while it waits.

When your turn ends, DAEX releases what you hold there (the device's claim,
the screen's input). The simulator or emulator stays on for your next turn.
Turn it off with `daex apple stop` or `daex android stop` (add `--machine
<name>` if you did not pick it with `use`).
`daex shell clean --machine <name>` deletes your code there and everything it
held: its simulator session, emulator, screen and app. It names each folder it
deleted (in every checkout of the repository there), or says nothing was there.

A chat you started and that is done can leave code there too. Delete it by its
id (`workCopy.laneId` in that chat's `--machine` answers):
`daex shell clean remote-work-<id> --machine <name>`. Only that chat, a chat
above it, or the person may. Work nobody pushed and a copy where a command still
runs stay, each named with the reason, and the command exits 1. `--force`
deletes unpushed work too.

## Limits

- **A system-wide shortcut on a Mac there needs a person.** `daex screen
  press` sends keys to one app, and macOS does not match those against
  global shortcuts; App Control's keys go into the app's page. Real input
  needs `daex screen lease`, which is refused from another machine. So a
  feature opened by a global hotkey needs the person at that Mac to press it,
  or a way in the product to open it (a menu item, a command). Plan for that
  before you start.
- **An app App Control launches there opens on that machine's own display,**
  in front of whoever is using it, not on the lane screen. `daex screen
  windows` lists only the lane's windows and `claim` needs an id from it, so
  you cannot move that window onto the lane screen. App Control does not need
  it there: it drives and captures the app's own window. Say in your ask that
  a window will open on their screen. For a step that needs the lane screen
  (the menu bar, a real Open panel), start the app with `daex screen open`
  instead.
- **Your code there is inside the person's own checkout** (a git worktree in
  `<project>/.ade/remote-work/<id>`, or `.daex/`), and it runs as the person there, with
  their home folder and settings. An app you start from it reads and writes
  their real data on that machine. Before you start one, check what it opens;
  give it a throwaway data folder when it has a flag or variable for one, and
  say what it will touch in your ask.
- **"repository missing there: --clone" can be wrong after a rename.**
  `daex devices` matches a checkout there by its exact git remote address, so
  a checkout that still uses the repository's old address is listed as
  missing. The `--machine` commands also follow renames the account knows,
  and `--clone` uses a checkout they find; it clones only when none matches.
- **Concurrent edits to the same file record a conflict.** Runner edits (such
  as an install rewriting a lockfile) sync back to your lane automatically; if
  both sides modified the same file before syncing, DAEX preserves both
  versions outside the checkout and prints the conflicts directory (find the
  JSON record in that directory whose `"path"` matches the conflicted file, set
  `"resolve"` to `"local"` or `"runner"`, and rerun). Older peers using legacy
  chat-owned copies still refuse tracked-file edits there until restored or run
  with `--code as-is`.
- **From PowerShell, quotes inside the command after `--` are lost.** `daex`
  on PowerShell's PATH is a `.cmd` shim, and PowerShell does not escape embedded
  quotes for one, so `-- sh -c 'echo "a b"'` arrives split. Run it from Git
  Bash, or put the steps in a script, `daex files push` it, and run that file.
- **That machine's tools are its own.** Its Node, Python or SDK may not match
  yours or the repository's pin (`.nvmrc`, `.tool-versions`), and an install
  on the wrong one can fail partway. Check first: `daex shell start --machine
  <name> --no-code --wait -- node -v`.

## Who sees what

`proof`, Apple and Android screenshots and captioned recordings land in YOUR
proof drawer (`daex screen screenshot` files nothing, as here). The person at
that machine sees "Driven by an agent on <your machine>" and can end your
session; stop it yourself when done. `daex screen lease` and `daex screen start --shared` are refused
there; use the default input.

For more than a few commands there, start a subagent on that machine
(`daex chat create --machine …`, see daex-cli-control-plane). Let one agent
drive a device; other agents hand it work.

## DAEX Cloud iPhone

Use `daex apple plan preview --text` to inspect routes. Use `--ask` only for a
needed decision or approval. See **daex-apple** (`references/cloud-iphone.md`)
and **daex-expo** for details.
