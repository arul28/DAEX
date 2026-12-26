# A device on another machine

You can use any device on any of the person's machines: an iPhone simulator,
an Android emulator, a screen (Mac, Windows or Linux Desktop), an app under
App Control.

**iPhone and Android checks on your own local computers ($0):** When an online local computer owned by the person has healthy headroom (`healthy`, `checks: auto` in `daex machines list` / `daex devices`), DAEX lets iOS Simulator and Android Emulator checks run there automatically without nagging with an approval card (and leaves a quiet one-line notice with **Change** in chat). DAEX automatically asks with a card ("Where should iPhone/Android work run?") if that computer is `busy` (low memory, high CPU, >= 2 active builds, low battery, low disk), if the person turned off *"Let agents run checks here without asking"* in Settings › Your computers, if Mac desktop / App Control is involved, or if paid DAEX Cloud is needed. Just run the command (or `daex apple plan preview --ask`); don't nag in chat when a healthy own local computer fits. A refusal names the place they picked: use it. If it can't do the job, ask once with `daex devices ask ios --change --why "<reason>"` (or `android`, `mac`); `--recommend "<machine>"` highlights the place you suggest. While a card is open, leave that work alone and carry on with everything else.

**Remote shells (`daex shell start --machine`) and other actions:** Check `daex machines list --projects --text` first. When an own local computer already has this project, is `healthy`, and the command is a normal, non-invasive check (unit tests, typecheck, build verification), run it there directly without nagging and briefly say what ran where. **Ask the person first** (quoting the live load or trade-off, and offering alternatives like another local computer or DAEX Cloud) when the computer is `busy` / low on memory / low battery, does not have the project checked out yet (needs `--clone`), when the job itself is heavy or disruptive (huge clean rebuild, long stress test), when it opens windows on their desktop (App Control — let the picker card ask rather than asking twice), or whenever paid DAEX Cloud is needed. Put any step that needs their hands there (see **Limits** below) in the same question.

## Find a device, pick it once

```bash
daex devices --text                           # every device you can use, plus per-machine desktop capabilities
daex devices --kind screen --text             # desktop screens + read-only viewing, input and streaming summary
daex machines list --capabilities --text      # read-only per-machine capability summary (--json for structured fields)
daex devices --kind ios --text                # only iPhones
daex devices use "ios@MacBook Pro"            # this chat's iPhone is on the MacBook from now on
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
The source is `here`, another machine's name or key, or `cloud` (DAEX Cloud iPhone for `ios@cloud`, or a private per-chat borrowed DAEX Cloud runner for `app@cloud`, `screen@cloud`, `android@cloud`, and `ios@cloud --os mac`; optional `--os linux|mac` and `--size small|medium|large|xlarge` — never target individual cloud-lane VMs, and never start a cloud Mac without the person's ask or `@cloud:mac` tag; **daex-cloud** says when to borrow). Each row says what the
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

A device on another machine runs your code from a copy DAEX keeps there,
made on first use. Unpushed commits travel automatically in a single-head Git
bundle alongside uncommitted changes (shared 16 MiB raw cap; push first only
when over 16 MiB, in a shallow clone, with submodules/LFS, or on `--machine cloud`).
A build (`daex apple launch`, `daex android install --gradle`, `daex app-control launch`)
brings that copy up to your checkout, uncommitted changes included. Taps,
screenshots and status reads use it as it is.

| Flag | Means |
|---|---|
| (none) | `--code synced`: before a build, the copy matches your checkout |
| `--code as-is` | send nothing: run on whatever commit the copy is on (often older), not your files; stderr warns when it is not your HEAD |
| `--code fresh` | throw away changes made there first |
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
- **An install there can block the next sync.** An install that rewrites a
  tracked lockfile (`npm install`) is a change made there, and the next sync
  refuses it ("not committed and pushed"). Install from the lockfile as it is
  (`npm ci`), restore the lockfile, or pass `--code as-is`.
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

For any iOS/iPadOS work across local Macs, peer Macs, or the DAEX Cloud iPhone
(`ios@cloud`), start with `daex apple plan preview --ask --text` so DAEX picks
a free Mac when available and asks cleanly before spending credits. See
**daex-apple** (`references/cloud-iphone.md`) and **daex-expo** for details.
