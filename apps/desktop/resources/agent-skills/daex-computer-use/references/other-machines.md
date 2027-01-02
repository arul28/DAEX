# Choosing a machine for work

Apply the person's instructions to the whole job, including shells, builds,
devices, apps, proof and helpers. Read the current request in context. Never
scan chat history for machine names or approval.

- “My Mac Studio is fine for this” expresses intent to use that Mac within
  existing permissions. Match it to one trusted machine. A passing mention
  or quoted example alone selects nothing.
- “Only X” rules out every other machine. If X is unavailable, report the
  actual reason and stop that work. Never offer a picker or fallback card.
  “Allow any machines” removes location restrictions within existing permissions.
- Otherwise prefer this computer when safe and capable, then a personal
  computer the person allows. Consider DAEX Cloud last with separate approval
  (**daex-cloud**). Reassess capability, load and permissions between jobs.
  Keep an active run on the same machine and device through retries, proof
  and cleanup. Give helpers the same target and slot.
- Use `--machine "<name>"` for explicit routing. A chat approval for checks
  on a personal Mac covers later checks on that Mac in this chat and its
  helpers while valid. It neither fixes the destination for unrelated jobs
  nor changes the account's automatic checks policy. Never bypass security
  or infer permission for sensitive access, publishing or a price.

## When a decision is needed

Check the facts first. For example, “This PC lacks Xcode. Mac Studio has it,
but a build there would compete with two running builds.” Explain the impact
before requesting the missing permission. Use `daex devices ask ios` (also
`android` or `mac`) only for a real device decision, such as two matching Macs.
For a requested change, include `--change --why "<reason>"`. Let DAEX handle
required approvals once. Never ask again in chat or reroute around a refusal.

Continue unrelated work while a card is pending. Closing grants nothing new.
After **No**, stop. Only if the person explicitly asks to retry, check `daex devices current --text`. For the same approved personal computer, run `daex devices use "ios@Mac Studio" --retry` with the actual iOS or Android device ID. This rechecks permission and load without a card. If refused, explain why and leave it stopped. Never retry automatically, change hosts or infer spending consent.
On `device_pick_cooling` or `answerWait.state = cooling`, explain the wait
once and resume there when DAEX wakes the chat. Don't poll or reopen the card.

## Find a device

```bash
daex devices --text                           # every device you can use, plus per-machine desktop capabilities
daex devices --kind screen --text             # desktop screens + read-only viewing, input and streaming summary
daex machines list --capabilities --text      # read-only per-machine capability summary (--json for structured fields)
daex devices --kind ios --text                # only iPhones
daex apple status --machine "Mac Studio" --text  # inspect the requested Mac
daex devices current --text                   # what this chat picked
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
The source is `here`, another machine's name or key, or `cloud`. After Cloud
approval, `ios@cloud` targets the DAEX Cloud iPhone. A borrowed runner
supports `app@cloud`, `screen@cloud`, `android@cloud` and `ios@cloud --os mac`.
Never target individual cloud lane machines. See **daex-cloud** for runner
sizes and sharing.

Each row says what the
device needs first ("SDK missing there", "repository missing there: use
--clone"). A machine that did not answer (asleep) is listed as such. Listing starts
and copies nothing. An `ios` row is never the Mac's already-booted simulator:
`daex apple start` there gives this chat's lane its own (or attaches one,
`--udid <udid>`), and `daex apple status` describes that one.

For a deliberate chat-wide device choice, `daex devices use "ios@Mac Studio"`
persists across restarts. For a particular job use `--machine` and keep the
same target for follow-up actions, e.g. `daex apple screenshot --machine "Mac Studio"`.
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

Turn end releases input and device claims. A running device can still be in
use. When finished, stop only resources you started and nobody else needs.
Keep the original machine and slot for cleanup. Use `daex apple stop`,
`daex android stop`, `daex screen stop` or `daex app-control stop` as
appropriate. Check shared runner use before `daex cloud runner stop`.

`daex shell clean --machine <name>` removes remote code and its sessions.
Reserve it for a confirmed disposable copy. Verify ownership, synced work
and idle status first. To target a finished helper's copy, use its returned
`workCopy.laneId` with `daex shell clean remote-work-<id> --machine <name>`.
Report anything DAEX kept. Never force cleanup or delete a shared workspace
just because a job ended.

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

Let one agent drive a device at a time. Helpers can use the same session in turn.

## DAEX Cloud iPhone

Use `daex apple plan preview --text` to inspect routes. Use `--ask` only for a
needed decision or approval. See **daex-apple** (`references/cloud-iphone.md`)
and **daex-expo** for details.
