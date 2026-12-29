# Working on another machine

## Running one command on another machine

To run tests, a build, or a CLI signed in only there, keep this chat where it
is and run the command there. It runs in **your code there**: a shared workspace
for this lane on that machine (a Lead, subagents, and CLI sessions in the same
lane share one copy, while shell ownership stays with the requesting session).
Unpushed commits, dirty edits, non-Git folders, and large files sync
automatically, and edits generated on the runner (lockfiles, codegen, test
outputs) sync back to your lane. On a borrowed DAEX Cloud runner, Git-backed
code workspaces also reuse warm per-repo snapshots and run the lane setup
template; on your own machines, install deps there when a command needs them
and they stay for the next run.

```bash
daex shell start --machine "Windows PC" --wait -- npm test   # two-way workspace sync (unpushed + dirty + runner edits)
daex terminal list --machine "Windows PC" --text   # this chat's shells there
daex shell clean --machine "Windows PC"            # delete your code there when done
daex shell clean remote-work-<id> --machine "Windows PC"   # delete what a chat you started left there
```

- A command that needs no code (`nvidia-smi`, a GPU job, a system check):
  `daex shell start --machine "Windows PC" --no-code --wait -- nvidia-smi`
  runs in an empty folder there, removed when the shell ends. No commit,
  push or checkout needed. Pure screen and device-only commands also skip code
  setup automatically. For one line with shell syntax, use
  `-c "df -h | tail -1"` in place of `--`: that machine's own shell runs it
  (PowerShell on Windows). For a GitHub or DAEX private project, `--clone`
  confirms setup on the target. DAEX reuses a checkout or clones under its
  default Projects folder. Use `--clone-dir <path>` for another parent there.
  Example: `daex lanes list --machine Studio --project web --clone --clone-dir /work --json`.
  The `projectFolders` field gives the actual folder on each computer.
- Put all the steps in one call: `--wait -- sh -c "npm ci && npm test"`, or
  write a script and run it once. Multiple commands can share one workspace
  concurrently (for example a dev server alongside tests), though batching
  related steps into one shell is still faster.
- The shell runs in the background there: no list on that machine shows it
  (it is archived from the start). Read it with `daex terminal read --machine …`.
- The command uses that machine's shell (PowerShell on Windows).
- **Bidirectional sync & conflicts:** Files created or modified on the runner
  sync back to your local lane automatically. If both sides edit the same file,
  DAEX preserves both versions outside the checkout and prints the conflicts
  directory while other files keep syncing; find the JSON record in that
  directory whose `"path"` matches the conflicted file, set `"resolve"` to
  `"local"` or `"runner"`, and rerun. Sync pauses during local Git index
  changes, merges, and rebases. `--code as-is` skips preparation on an existing
  copy (live sync and other sessions can still touch it). Shared workspaces
  refuse destructive `--code fresh` resets (older chat-owned copies on older
  DAEX peers still support `--code fresh` and use the older 16 MiB one-way Git
  bundle/patch path).
- **Private files & artifacts:** Sync skips `node_modules`/build trees, `.git`,
  ignored files, and private files like `.env`. To opt in for a specific lane
  and target machine, add a grant in `<ADE_HOME>/remote-work/grants.json`
  (`privateFiles` sync one-way source → runner; `artifacts` sync both ways).
- Desktop capabilities before acting: run read-only `daex machines list --capabilities --text`
  (or `--json`) or `daex devices --kind screen --text` to check per-machine screen viewing,
  input/control and desktop streaming separately for agent lane vs personal screen (`unknown`
  when offline, missing, or local-only on another machine). Never prompts or starts a screen.
- Devices work the same way: `daex devices --text`, then `daex devices use`, or
  `--machine <name>` on one command; see daex-computer-use
  `references/other-machines.md`.
- To move a single ignored or build-artifact file (a fixture, a build log, a
  screenshot), use `daex files push --machine "Windows PC" ./local.bin test/fixtures/`
  and `daex files pull --machine "Windows PC" build/out.log ./logs/`. Paths
  there are relative to your code there; up to 256 MiB, checked by sha256.
  Never send a file as base64 or `echo` inside shell commands: that takes
  several shells per file.
- That computer runs other people's and other chats' work too. Stop only a
  process you started, by its PID (`kill <pid>`, `Stop-Process -Id <pid>`).
  Never stop by name (`pkill -f electron`, `taskkill /IM node.exe`): it ends
  DAEX and every other chat's processes there.
- Your code there goes by itself after a week unused, or when the owning lane
  (or personal chat) is deleted; deleting a single chat does not drop a shared
  lane workspace or runner. A whole task with its own lane there is
  `daex chat create --machine`.

## Moving this chat to another machine

When the user says "continue this on the Mac mini" (or you need hardware
another machine has), move the chat itself rather than starting a child:

```bash
daex chat handoff <session> --options --json        # where it can go, blockers and their fixes
daex chat handoff <session> --to "Mac mini" --model <model> \
  --prompt "what to do first there" --when-turn-ends
daex chat move --to "Mac Studio" <session> [<session>…]
daex chat move --to "Mac Studio" --all               # every active Work chat on this machine
daex chat move --status <batch-id>                    # progress for every lane and chat
daex chat move --retry <batch-id>                     # resume remaining items in dependency order
```

- `--to` names where the chat goes; the command runs on this machine.
  Brief by default; `--fork` carries full history (same provider only).
  Don't add `--to` to `--cancel`/`--retry`/`--options`; it is refused.
- On DAEX Cloud a Claude or ChatGPT/Codex subscription runs only as a CLI
  session (DAEX's rule, see **daex-cloud**). Move a subscription chat there
  only as a CLI session; for an SDK chat, pick an API key route or another
  model, or move it to one of the person's own computers.
- Moving your own chat or a descendant you started needs no approval, at any
  permission level. Moving another chat always needs the person's approval,
  including when that chat is full-auto. The moved chat runs there at its own
  permission level mapped to the target model's provider, never broader: any
  `--permissions`/`--sandbox` you pass is dropped.
- If the last move is `unknown` (its answer was lost), a new move is refused.
  Tell the user to check the other machine; `--retry` resends it, `--cancel`
  dismisses it. A retry is refused when the chat changed since it was sent.
- From inside your own turn you need `--when-turn-ends`: the move starts when
  your turn ends, and any new message from the user cancels it.
- `--include-changes` brings uncommitted and unpushed work; otherwise push
  first (`daex git push --lane <lane>`). `--clone` sets a missing repo up there.
- For an unrelated single chat, the user approves your request from that
  chat's banner. Say that you asked, and stop; do not retry while it waits. If
  they deny it, don't ask again (a new request is refused for two minutes).
- Your `--prompt` is the first message the chat gets there, so write it as the
  next instruction to yourself.
- `chat move` is a batch: selected chats expand to descendants by default, and
  their lanes plus ancestor lanes arrive root first. Fork is the default;
  `--brief` requests briefs, while a chat that cannot fork falls back to a
  brief with the reason recorded in its arrival. Use `--no-descendants` to
  select only the named chats, `--no-changes` to leave local changes behind,
  `--interrupt` to stop active turns before moving, and `--note` for a note
  every arrived chat receives. `--all` selects active Work chats in this
  project on this machine. Busy chats otherwise wait for their turn to
  end. A lost answer or failed item can leave its dependents blocked; check
  `--status`, then retry the batch after resolving the reported issue.
  An agent batch that includes any chat outside its own subtree waits for one
  approval on the caller's chat, with a card listing every chat in the batch.
  Approve starts the whole batch; deny cancels it. Self/descendant-only agent
  batches and a person's batch need no approval.
- After the destination starts, the source chat cannot start turns or deliver
  automatic work until the person chooses **Work here instead**. Its scheduled
  work moves with it (the destination recreates it); anything the destination
  did not take stays pending while the source is locked. A chat that continues
  on another machine can't be moved again (`--all` and descendants skip it, a
  named one is refused) until the person chooses **Work here instead**.
