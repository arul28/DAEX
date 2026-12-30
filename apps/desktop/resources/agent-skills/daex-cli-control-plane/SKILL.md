---
name: daex-cli-control-plane
description: "DAEX state (`daex`): hand work to another agent, wait/check, ask or make scouts (permanent helpers), set up or fix texting a scout from iMessage, read another agent's transcript, Work-row status/question, organize Workstream Groups, wake-ups, later chat messages, rename chat, create lanes, secrets, MCP servers, runtime/socket status."
---

# DAEX CLI control plane

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.

## Core rule

Use normal shell commands for local repo edits, tests, and local Git. Push, pull and fetch with `daex git` (see daex-lanes-git). Use `daex` when you need DAEX state or DAEX-owned services: lanes, chats, PR metadata, proof/artifacts, managed terminals, App Control, iOS Simulator, browser, settings, project secrets, usage, updates, or service actions.

Do not route ordinary repo commands through DAEX chat-attached terminals. Those
terminals exist so DAEX Work chats can expose long-running process logs or let a
user inspect/control a chat-owned shell. In a tracked CLI session, run normal
shell commands through the CLI's own shell/tooling; use `daex terminal ...` only
to inspect or control an existing DAEX-owned terminal session.

## First checks

1. Run `daex doctor --text` when the DAEX environment is unclear.
2. Run `daex help <command>` or `daex help <command> <subcommand>` before guessing flags.
3. Prefer `--text` for human-readable output and JSON output when scripting.
4. Use `daex actions list --text` or `daex actions list --domain <domain> --text` as the escape hatch for service methods without a typed command.
5. Before running an action, `daex actions describe <domain.action> --text` prints its read/write access, description, documented input fields and an example (actions without a documented contract say so).

## Wrong operating system or missing hardware?

When a check needs a system or hardware this machine does not have (Mac
window behaviour from Windows, a Windows installer from a Mac, an iPhone build
with no Mac), do not stop at "cannot be verified from here". Look first:

```bash
daex machines list --projects --capabilities --text  # online machines, live load, checks policy, projects & capabilities
daex devices --text                                  # simulators, emulators, screens, live load & per-machine capabilities
```

Run a normal check on a healthy computer the person owns that has this project
(`daex shell start --machine "<name>"` syncs unpushed commits, dirty edits, and
files created on the runner automatically in both directions).
Say what ran where. For shell checks, ask first and explain why if it is busy,
low on memory or battery, has `checks: ask`, needs `--clone`, or the work is
heavy or opens windows. See `references/machines.md`.

For iPhone, Android and Mac apps, follow the person's explicit choice.
“Try the simulator on my Mac Studio” means `daex devices use "ios@Mac Studio"`
when that uniquely identifies a trusted Mac, or `--machine "Mac Studio"` for
one action. Reuse valid choices across commands and helpers. Let DAEX ask
once for ambiguity, Ask me or required approval. Closing grants nothing.
After No wait for an explicit retry or new choice. On `device_pick_cooling`
or `answerWait.state = cooling`, tell them once you'll wait, continue other
work and resume there when DAEX wakes the chat. Don't poll or switch on
your own. See **daex-computer-use** `references/other-machines.md`.

None fits: the lists end with what this account can run on DAEX Cloud. Read
**daex-cloud**. DAEX's card asks about credits, so don't ask in chat.

## Detail files

Rarely needed detail lives next to this file. Read one when its topic comes
up (or `daex skill show daex-cli-control-plane references/<file>`):

| Topic | File |
| --- | --- |
| Secrets: request, get, set, file delivery; webhooks | `references/secrets-and-webhooks.md` |
| Claiming and showing drawer surfaces; runtime vs desktop bridge | `references/app-surfaces.md` |
| Work board columns, Workstream Groups, activity labels, card drags | `references/work-board.md` |
| Usage limits: early resume, switching accounts, what to tell the user | `references/usage-limits.md` |
| Scheduled work in full; drafts | `references/scheduled-work.md` |
| Running a command on another machine; moving this chat there | `references/machines.md` |
| Lane branch drift; archived lanes, chats and shells | `references/lanes-and-archives.md` |

## Secrets

**Never ask the user to paste a secret into chat.** Ask with the private card:
`daex secrets request NAME --reason "<why>"` (add `--generate` to suggest a
strong one). Use a stored secret by name; you never read its value:
`daex secrets exec --env NAME -- sh -c 'gh secret set X --body "$NAME"'` runs
the command with it in the environment and masks it in the output. `--cwd <dir>`
runs it in a folder of this project or its lanes; `--raw` prints only its masked
stdout (stderr to stderr, exit code kept), no JSON. Use
secrets only when the user names one or the task plainly needs it.
Saved logins are **daex-browser**'s `daex browser signin`; sign-in codes are
`daex code wait --site <host>`. The person's texts (on their Mac, when they
connected Messages): `daex messages recent|chats --text`; `daex messages send
--to <number> --text "…"` shows them a card to approve each text. Webhooks (run an agent when another service does
something) are the **daex-webhooks** skill. Full detail:
`references/secrets-and-webhooks.md`.

## Connecting an integration

GitHub, Linear, Jira and App Store Connect are DAEX integrations: DAEX holds
the credential, and you use them through `daex prs`, `daex github`,
`daex linear`, `daex jira` and `daex asc` (the **daex-asc** skill).
Never ask for a key in chat. Check, then ask with the connect card:

```
daex integrations status --text
daex integrations connect linear --reason "To read the issues you mentioned and move them to In Review"
```

The card offers a browser sign-in where the provider has one, otherwise the
key fields; DAEX checks the key, then saves it. The command blocks and prints
only the outcome: `{provider, connected: true, method, account, next}` or
`{provider, connected: false, declined: true}` (`method: "already"` when it was
connected). If the person named the integration, raise the card at once; if it
was your own idea, ask in words first.

## The running app

Browser, App Control, Apple device and proof commands talk to the running DAEX
app. They find it on their own; you do not need `--socket`. When DAEX is not
running they fail with a clear error instead of acting on a copy.
`daex` never makes a folder a project by itself: in a folder that isn't one it
refuses and names `daex projects add <path>` (the same as Add project in the
app). Run that only when the person asks for the project.
To show a surface to the user: `daex ui show browser|apple|proof`. To take over
a surface you did not start: that surface's `claim` command. Detail:
`references/app-surfaces.md`.

## Linear issues attached to your session

**daex-linear** has the commands (no Linear token needed). Two more attach an issue:

```
daex chat attach-linear-issue <session> --issue-id ENG-431
daex lanes link-linear-issue <lane> --linear-issue-json '{...}'
```

## Sync and pairing

- `daex sync web [--open]` — print + copy the web-client pairing link and code (pair a browser to this machine).

## Starting chats

Do the user's work in this chat and this lane. Start another chat only when the
user asks, when they ask another model to do part of the work (below), or when
you are a Lead. `daex new chat` is the launch command:

```
daex new chat --mode chat --provider codex --model openai/gpt-5.6-sol --reasoning-effort xhigh --prompt "Fix the issue"
daex new chat --mode chat --lane auto --lane-name fix-issue --provider codex --model <m> --prompt "Fix the issue"   # a new lane: see Which lane a child goes in
daex lanes create --name ENG-431 --issue-id ENG-431 --start-chat --provider codex --model <m>   # a lane for an issue, when asked
```

Always use `--mode chat`. `--mode cli` starts the provider's own CLI in a
terminal instead (a "CLI session"); use it only when the user asks for a
terminal. It is still your subagent and reports back, but it can do less than
a chat: see **Chats and CLI sessions** below.

### Spawning agents

When the user asks you to have another model or agent do work, start a
subagent. Do this unless they ask for a separate chat:

```
daex new chat --mode chat --provider <p> --model <m> --prompt "<task>"
```

From an agent this is your subagent. It runs in your lane, under your chat,
and reports back after every turn by default. Give it the overall goal, its
deliverable, decisions it can make, when you need to hear from it and who takes
the next step. Adapt those instructions if the user changes course. Keep
responsibility for delivery while the person collaborates in a child chat.
Two launch options apply only when the user asks:

- `--no-report`: linked to you, but it does not report back. Nothing is posted
  to you when it finishes.
- `--no-parent`: a separate top-level chat that does not report back.

`--lead` starts the chat as a DAEX Lead, for a mission with its own crew; it
keeps your access limits. `daex chat lead` makes your own chat one. Neither
needs an approval. Only the user changes or ends a Lead, and a Lead can't be
settled or snoozed.

A DAEX Free Model (`opencode/ade-free/<alias>`) runs only in a chat of its own:
a chat you start under yourself on one is refused at creation (with or
without `--no-report`), and so is your message to such a chat linked to you.
Use `--no-parent` for one, and only when the user asks. They share one daily
allowance: `daex cloud hours --text` says what is left and when it resets; at
0% none of them runs until then. GPT-6.2 Sol and GPT-6.1 Terra can stop sooner
(no ad, or unverified Free's smaller daily limit): pass on the refusal.

DAEX is a mesh. You can read, message, interrupt, or stop any chat, whoever
started it, but act on a chat that is not yours only when the user asks.
Stop a chat with `daex chat interrupt <session>`. A chat with no parent can be
made your subagent with `daex chat set-parent <session> --parent
$DAEX_CHAT_SESSION_ID`.

For a managed Work chat, DAEX delivers the final reply to its parent and
normally steers a busy parent or wakes an idle one. For routine progress
where the parent needs no action and you already have a PR watch or scheduled
wake to continue this work, add `--quiet-report` to an already planned
`daex chat note`. Never make an extra call just to silence a report. Give a short final reply
with what changed and what will resume the work. DAEX saves that reply in the
parent chat. If the continuation is missing, the normal report goes out.
Never create a timer just to keep a report quiet. Report decisions, blockers,
failures, handoffs, final results and requested check-ins normally. When in
doubt, use normal reporting.

Talking directly to a child leaves reporting on. In the child chat, when the
person explicitly takes over or says to stop reporting, run `daex chat demote`
on yourself. Respect that even if the parent sends another message. When the
person asks to hand back, run `daex chat promote` on yourself and report the
current state and next step. As a parent, relay an explicit user request to
the child or point the person to its reporting menu. These commands are
self-scoped for ordinary agents. A takeover never grants permission
to answer a user-only question. Keep the original question open for the person.
A missing parent or failed delivery is surfaced in the child.

A `--mode cli` child reports after every turn it finishes, like a chat child
(DAEX reads the CLI's closing message), and it is also told to send its own
report with `daex chat message`; a turn it reported on wakes you once. Check
any child with `daex chat status <id>` (running / blocked / waiting / idle;
`waiting` means its turn ended but work it started still runs, so it is not
done yet) and read it with `daex chat read <id>` (`daex terminal read <id>` for
the full output). Give a CLI child a new instruction with `daex chat send <id>
--text "…"`, as you would a chat: DAEX types it at the CLI's prompt, or queues
it until the running turn ends.

### Scouts: the person's permanent helpers

A **scout** is a helper the person keeps: a name, an animal face, one home
computer (this one, another machine, or DAEX Cloud), an optional project, and
one long chat with its own memory. It is not a subagent or a lane. Those are
throwaway work for one task; a scout stays until the person deletes it.

```bash
daex scouts list --text                       # every scout on the account, wherever it lives
daex scouts show <id|name> --text             # home, project, model, and its chat id
daex scouts ask <id|name> --text "<question>" # the answer comes back into your chat as a message
```

- **Ask before you redo.** When a question fits a scout the person already
  has ("Research" for the market, "Release Notes" for the changelog), ask it
  instead of starting a subagent. From a chat, end your turn after the ask; the
  answer wakes you. From a script, add `--wait` to get it on stdout.
- **Make one only when the person asks** for a scout, a helper they keep, or
  "a team". Then make scouts, not subagents: a team they asked to keep is
  not a set of throwaway children. A scout's own chat has a `createBot`
  tool. Anywhere else, tell the person to press **+** on the Scouts tab or
  run `daex scouts create` in their own terminal (a chat's terminal is
  refused).
- **Change one only when the person asks** (`daex scouts model`, or a scout's
  `updateBot` tool: name, model, project, mute). Never move a scout's home on
  your own. To move one to DAEX Cloud on a Claude or ChatGPT/Codex subscription
  model, change its model first (`daex scouts model <id|name> --model <id>`, to
  a non-subscription model), then `daex scouts home <id|name> cloud`; the move is
  refused while it still runs a subscription there (**daex-cloud**).
- **Which sign-in a scout uses.** On the person's own computer it uses that
  computer's ordinary Chat sign-in, even when they reach it remotely. On DAEX
  Cloud it is Chat only, never a CLI session, so it needs an eligible API key or
  another provider. A subscription runs on DAEX Cloud only as a CLI session,
  which a scout is not (**daex-cloud**).
- **Never delete a scout.** Only the person can, in the DAEX app. The CLI and
  every agent tool refuse.
- `daex chat read <chat id from show>` reads a scout's chat like any other.
  Do not `send` to a scout's chat as if you were the person; `ask` it.
- **Tell a scout when something happens** with an event trigger made from its
  own chat: `daex automations webhook create --service <github|stripe|linear|sentry|email|generic> --in-this-chat`
  (**daex-webhooks**). It costs 0 tokens while quiet; the scout's Routines page
  shows it with Pause, Send test and Delete.
- **A scout's memory tidies itself** after enough of the person's messages once
  it is three-quarters full, never on a timer, and only ever gets smaller; the
  chat shows a "Tidied memory" row with Undo. Asked to tidy now, its
  `tidyMemory` tool does it; Settings › Memory has Tidy now.

### Chats and CLI sessions

Every `daex chat` command takes a chat id or a CLI-session id. A chat is DAEX's own
agent runtime; a CLI session is a provider's CLI (Claude Code, Codex, Cursor,
...) running in a DAEX terminal, which DAEX drives by typing into it. You can
be either: `$DAEX_CHAT_SESSION_ID` names yours.

The same for both: send, steer, interrupt, restart, `update` (pin, title,
model, effort, permissions), `generate-names`, delete and Reopen from Recently
deleted, archive, hand off or fork into a chat, move to another machine,
subagents in either direction (a CLI parent gets each child report typed at
its prompt), `daex chat wait --async`, cards (`daex secrets request`, `daex
integrations connect`, `daex mcp servers add`), proof, and `daex chat
scheduled-work`.

What differs for a CLI session:

- **Turn status is exact only for Claude Code and Codex.** For other CLIs DAEX
  reads the screen, so `status`, the turn-end report and when a queued message
  is typed can lag by several seconds.
- **Text only.** No images or attachments; put a file's path in the message.
- **Model, effort, permissions and account change by relaunch.** `daex chat
  update` restarts the CLI and resumes its conversation. A change made inside
  the CLI (its own `/model`) is not seen by DAEX, so `daex chat show` keeps
  what DAEX last launched.
- **Its own permission prompts stay in the terminal.** `daex chat respond
  --approve|--deny` presses the CLI's key for Claude Code, Codex and Cursor;
  for other CLIs answer with `daex terminal write <id> --data "1" --submit`
  (`--submit` presses Enter; `--data` reads `\r`, `\n`, `\t`, `\\` and
  `\xNN`, and `--raw` sends it as typed).
- **No DAEX transcript.** `daex chat read` gives its last message;
  `daex terminal read` the full output. `daex chat subagents` lists the CLI's
  own built-in agents; the DAEX sessions it started are the ones whose parent
  it is.
- **Wake-ups:** Claude Code's own `ScheduleWakeup` and `/loop` are saved in
  DAEX and survive a restart; other CLIs have none, so use `daex chat
  scheduled-work create`.
- **MCP servers:** your DAEX MCP servers reach Claude Code and Copilot; Codex
  gets only those with no secret in them; other CLIs get none.
- **Moving machines:** Claude Code and Codex take their conversation along;
  other CLIs start fresh there with a brief. The other machine must run a DAEX
  that accepts CLI moves. On DAEX Cloud a Claude or ChatGPT/Codex subscription
  runs only as a CLI session (DAEX's rule, see **daex-cloud**): move a
  subscription chat there only as a CLI session, or use an API key route or
  another model.

**Which lane a child goes in.** Yours: a child works where a native subagent
would. Leaving `--lane` out picks your lane when `DAEX_LANE_ID` is set (it is
in a DAEX chat or lane shell); elsewhere pass `--lane <your lane>`. Give a part
its own lane only when the user asks or it needs separate code: its own branch
or PR, or edits that collide. Put small parts together before you add lanes.
Agents in one lane share its Apple device: let one agent drive it and hand that
agent the device work (see daex-apple).

**Where a new lane goes.** Where the user said. Else to the cheapest place that
fits, also when you run on DAEX Cloud. Before you make one, run
`daex machines list --projects --text`: each computer's system, load and projects.

1. **The user's own computers**, this one included: they cost nothing, and one
   can hold several lanes. One fits when it is online, has the project and the
   right system, is not busy or low on memory, and will stay on for the work
   (not a laptop on a low battery). No load shown means unknown: prefer an
   online one that shows it; if none does, take one that is online. When `checks`
   says `ask`, or the project needs `--clone`, ask the user once first.
2. **DAEX Cloud**, when none of them fits, at the smallest size that does
   (**daex-cloud**). DAEX's card asks the user, so don't ask in chat. A cloud
   computer holds one lane: a second never goes on the one you run on.

```bash
daex new chat --machine "Mac mini" --lane auto --lane-name fix-login --provider <p> --model <id> --prompt "<task>"   # no --machine: this computer
```

It returns after the lane's setup there, often minutes: run it in the
background and keep its output. If it fails, do what its error says; never run
the same start again. The lane starts from the project's saved start, normally
the pushed default branch. For a part that needs your branch, push it and add
`--from <branch> --on remote`. On DAEX Cloud that takes two commands, the second
with the computer and lane id the first prints:

```bash
daex lanes create --machine cloud --size <size> --name fix-login --from <branch> --on remote
daex new <mode> --machine "<computer>" --lane <lane id> --provider <p> --model <id> --prompt "<task>"
```

On DAEX Cloud, Claude and ChatGPT subscriptions require CLI sessions. Check
`daex providers status --machine "<computer>" --json` on the target. Follow
`cloudWorker` to choose `<mode>`. For `cli_only` use `cli` and the existing
lane's ID in `cloudCliCommand`. Only `newCloudComputerCliCommand` provisions
a new computer. For `google_chat` use `chat`. For `check_sign_in`, verify the sign-in.
A saved key and the person's interactive `cloudChat` default never authorize
a helper to use API billing. A rejected key (`invalid_api_key`) needs a test
or replacement in Providers. Do not retry OAuth. See **daex-cloud** §2b for
new and existing computer commands and alternatives.

When the new work must carry the current lane's unmerged commits, use
`daex lanes create --name <n> --from <your branch> --on local`, or `--on uncommitted` to
copy uncommitted changes too.

Transcript reads are silent and available for any project-backed chat in any
registered project on this machine. Personal/no-project chats remain on the
separate `--personal` surface and are not included. Reads are bounded by
default; inspect a recent window, then page older content deliberately:

```bash
daex chat read <session> --limit 20 --max-chars 8000 --text
daex chat read <session> --page --cursor <nextCursor> --limit 20 --max-chars 8000 --text
```

The first read returns `truncated` when more content exists. A paged read
returns `nextCursor`; repeat only while you actually need older context. Do not
dump an entire long transcript into the model context. `--max-chars` is a hard
response ceiling; a single oversized entry is visibly clipped and the response
sets `truncated`. This machine-wide route is read-only; it does not broaden
cross-project message or mutation routing.

#### Claude models in a Claude chat

In a Claude chat, run another Claude model (Opus, Sonnet, Haiku) with the
native `Agent` tool and its `model` override. It is a subagent in the same
chat. Use a DAEX subagent chat for a model from another provider.

A raw background CLI (`codex exec` in a shell) is not tracked by DAEX. Prefer
a DAEX subagent chat. If you must, close its stdin (`</dev/null`), capture the
PID, and `wait "$PID"` for its exit status; never use a bare `pgrep`, which
matches your own shell.

### Messaging and stopping other chats

Any chat, whoever started it. Act on a chat you did not start only when the
user asks.

- **Send:** `daex chat message <session> --text "..."`. DAEX picks the route: an
  active chat is steered, an idle one gets a new turn. This is the only send
  verb you need.
- **Stop:** `daex chat interrupt <session>`. To redirect, stop it, then
  `daex chat message` the new instruction.
- **Long or multi-line text** goes through `--text-file -` (stdin) or a path,
  never an argument. A long first prompt for a new chat is `--prompt-file -`:

  ```bash
  daex chat message "$DAEX_PARENT_CHAT_SESSION_ID" --text-file - <<'REPORT_END'
  ...the report...
  REPORT_END
  ```

  On Windows, never pass multi-line text to `ade.cmd` (cmd.exe cuts it at the
  first line break). In PowerShell, write the text to a file and pass
  `--text-file $f`, or call `& $env:DAEX_CLI_PATH`. In Git Bash, call `daex`
  with a here-doc.
- **A chat waiting on a question or approval** refuses messages (error
  -32011). When your subagent asks a question, DAEX forwards it to you with the
  options. See it with `daex chat pending <session> --text`, then answer with
  `daex chat respond <session> --option 2` (or `--text "<answer>"`;
  `--answer 1=<v> --answer 2=<v>` for several; `--item <id>` when more than
  one is open). Questions that need the person (money, credentials, a product
  call) and every approval are theirs: tell them, and do not start a second
  chat for the same work.
- **Restart:** only when the user asks (to pick up new skills, plugins, MCP
  servers or instructions), run `daex chat restart`. It restarts your chat
  after this turn; finish your reply first.

### Waiting for work to finish

Never poll and never block on a long wait. Match the thing you wait on:

| Waiting on | Do this, then end your turn or keep working |
| --- | --- |
| A subagent chat | Nothing. Its report wakes you. |
| A specific merge (both by default) | `daex prs watch 3608,3610 --on merge --base main` or MCP `waitForEvent` |
| GitHub, Linear or a private webhook once | `daex chat wait-event <event>`, see `daex chat events-list` and **daex-webhooks**. End the turn. Inspect or cancel with `daex chat event-waits [--cancel <id>]`. |
| A PR the user asked you to watch or land | `daex prs watch <pr>` (or `daex prs ship <pr>` to land it) |
| A dev server, build or log | `daex terminal watch <terminal-id> [--match "ready"]` |
| A chat that does not report back (`--no-report`) | `daex chat wait <id> --async [--for idle]` |
| A chat, from a script or outside DAEX | `daex chat events <id> --since <cursor> --json` answers at once; `daex chat notify <id> --url https://…` POSTs when it goes idle, needs input or fails |
| Anything else, later | `daex chat scheduled-work create --in 20m --prompt "<what to check>"` (see Scheduled work) |

Scratch files belong in the lane's `.ade/tmp` (git-ignored). Apps connected
to DAEX over MCP can read a chat, so never print a secret or a `.env` file into
one.

Claude's own `ScheduleWakeup`, `CronCreate` and `/loop` are mirrored into the
same scheduler, so in a Claude chat they are equivalent.

**Terminals.** Watch one instead of polling `daex terminal read`:
`daex terminal watch <terminal-id> [--machine <name>] [--match error |
--match "ready|listening"] [--lifetime 30m]`, then end your turn. DAEX wakes
you with the new output (last ~4 KB, colors and redraws removed) once it goes
quiet, and once more when the terminal exits (with the exit code). Output
already on screen never wakes you. `daex terminal watch --command "npm run dev"`
starts the command in a new shell in your lane and watches it from the first
byte (local only; on another machine, start the shell with `daex shell start
--machine <name> -- <command>`, then watch its terminal id with `--machine
<name>`). `daex terminal watches` lists yours (including remote watches);
`daex terminal unwatch <watch-id>` stops one. A watch ends after 2h by default
(max 24h), after 20 wakes in an hour, or if that machine's DAEX restarts;
re-arm it then.

### Finishing: settling is not yours

**You cannot settle or unsettle a session.** `daex chat settle`, `daex chat unsettle`,
`daex session settle`, and `daex session unsettle` were removed: whether work is
actually finished is a subjective judgment, and a chat that settles itself
disappears from the user's active list on your say-so. A row leaves the active
list only when the user settles it, or when its PR merges.

What to do instead when you finish: say so in your final message, and use
`daex chat note "<one-line status>"` to leave a durable status line on the Work
row. When you need the person (an answer, a choice, a sign-in, their hands),
ask with your question tool if you have one: it shows a card in the chat and
already raises the row's hand. Otherwise say it in your reply and run
`daex chat ask "<what you need>"`. Update the note along the way as the state changes; do not wait until the end.

Lane and chat names are yours to keep accurate. When the work changes
direction or moves to a new branch, rename the lane or the chat without asking.
A lane keeps its name when its branch changes, so a name that still describes
the old work is yours to fix:

```bash
daex chat generate-names                      # title, lane name, and status line
daex chat generate-names --title --status     # subset of fields
daex chat update --title "Better chat title"  # defaults to $DAEX_CHAT_SESSION_ID
daex lanes rename <lane> --name "Better name"
```

#### What `note` and `ask` do to the Work row

They are two separate signals on the row the user is looking at:

- **`daex chat note` sets the row's status line.** It shows a durable one-line
  summary of the current state; it does not change the row's phase. Keep it to six words or fewer with the decisive state first; DAEX cuts a note at 72 characters.
  Good: `CI green; awaiting Codex review`
  Bad: `Working`, `Still looking`, `Blocked`, or `Done`.
- **`daex chat ask` raises the row's hand**, moving it to **Needs you**. It shows
  **no card in the chat**: the person sees the flag and its text only on the
  Work row, so never tell them you "sent a card". Put what you need in your
  reply too. A question tool (Claude's `AskUserQuestion`, Codex's
  `request_user_input`, DAEX's `ask_user`) does show a card and raises the hand
  by itself, so prefer it when you need an answer. Because a note alone never
  changes the phase, an idle row with only a note can read as **Done**: whenever
  you need the person, call `note` for the context and then ask.
- **Subagents do not ask the user.** A subagent asks in its report instead of
  `daex chat ask`: put the question in your final reply; it reaches your parent,
  which asks the user if it cannot answer.
- **Ask even while background work runs.** A chat whose subagents or monitors
  are still running reads as **Working**, so a question at the end of your turn
  is invisible unless you `ask`. "Ship this, or keep building?" and "Want me to
  run the test now?" are asks; "Both agents are running, I'll report when they
  land" is not, so do not `ask` for progress updates. If you forget, DAEX may
  raise the hand itself when it reads a question at the end of your turn.
- **The next accepted user message clears the hand-raise** and the row returns
  to **Working** while the reply is handled. If the reply does not unblock you,
  leave an updated note and `ask` again.
- **Take the hand down when you moved on without an answer.**
  `daex chat ask --clear` drops the marker this chat raised (alias
  `daex chat unask`, TUI `/chat unask`). Use it the moment the question stops
  being the thing you are waiting on: a coordinator or another chat sent new
  instructions, or you decided and kept working. Otherwise the row keeps saying
  **Needs you** for the rest of the run, and the person reads a live "blocked on
  you" badge about a decision that was already made. It clears only an
  agent-raised ask — never one the user raised, never a provider question card.
  When you answered a subagent's question yourself, take its hand down too:
  `daex chat ask --clear --session <subagent>` (only chats you started).
  A message from another agent is not a user answer, so it does not clear the
  hand on its own.
- **`daex notify --title "<t>" [--body "<b>"]` tells the user something they
  asked to hear about**, and only then: "tell me when the deploy is done",
  "ping me if the tests fail". Never on your own initiative; DAEX already alerts
  the user when you need them, fail, or finish. Run from your chat, it is your
  chat's message: the chat shows "Notified you", Activity's Inbox lists it on
  every device, a tap opens your chat, and the phone stays quiet while the user
  is at the computer or has muted the chat. Lead with what they would act on
  ("Deploy failed on step 3, rolling back"), not "Done". A chat may send 6 an
  hour, and the same words twice within ten minutes go out once; past the limit
  the command exits non-zero and says when to try again. It is not a question:
  if you need an answer, `ask`.
- **`daex scouts text "<words>" [--file <path>]`** is for a scout whose person
  texts it from their phone, from the scout's own chat only. The last message of
  a turn that answers a text is texted by itself, so use this only for something
  sooner than that, or to send a picture. Never text a password or a key.

**Texting a scout from iMessage** (scouts only; not SMS, not Android, no calls yet):

- **When the person asks for it** ("set up texting"), run
  `daex scouts texting setup` in the background from your own chat. It shows
  them a card, waits up to 30 minutes, and answers once it is on. On the card
  they type their iPhone's number and send you the first text; you text back a
  hello and your contact card to save. Say one short line ("Fill in the card
  below"), don't explain the steps, and never ask for or repeat their number.
- **When something is off, or they ask how it works**, run `daex scouts texting`
  first. It says whether texting is `on`, the number they text, the last text
  each way, whether this computer is picking texts up, what went wrong, and in
  `next` what to do. Tell them that one thing in plain words.
- How it works: the number is theirs to text, and only the phone they entered
  gets an answer. One scout at a time; switching keeps the number. Your last
  message of a turn is texted back. You answer only while your computer is on
  (a DAEX Cloud computer wakes by itself). A password, a key or a purchase never
  goes by text: they get a link to open DAEX. 200 texts a day each way. After 10
  and 14 quiet days they get an email, and on day 15 the number goes back.
- To turn it off they text STOP, or use your settings, under Texting.

#### The Work board

DAEX puts your row in a column (Needs you, Working, Waiting, Done) from what
you do; there is no command to move it, so never claim one. Keep the inputs
true: a current `note`, and `ask` when you need the user. DAEX detects your
activity label (Implementing, Testing, …) by itself.

**When the user drags your card you get one message. Act on it:**
- **Done → Working:** they reopened the work. Re-read the recent transcript
  and continue.
- **→ Needs you:** stop, summarise where you are in one short message, and
  list exactly what you need from them.

Snoozing a row is the user's call; do not snooze. Detail:
`references/work-board.md`.

#### Workstream Groups

Organize related chats or lanes across the Work sidebar and board with
`daex groups list --text`, `daex groups show <id-or-name> --text`,
`daex groups add "<name>" [<session-id...>] [--lane <lane-id>]`,
`daex groups remove [<session-id...>] [--lane <lane-id>]`, `daex groups rename|update|dissolve`,
or `daex chat group "<name>" | --clear`. Add `--machine <name>` to group chats
on another machine; a group name keeps one id on both machines.
Your current group is in `$DAEX_WORK_GROUP_NAME` / `$DAEX_WORK_GROUP_ID` (unset if ungrouped)
and shown by `daex chat list --text` / `daex chat show --text`. Run `daex help groups` or read `references/work-board.md`.

### Usage limits

When a provider hits a usage limit, DAEX parks the chat and resumes it on its
own when the limit resets. Nothing is lost, so the default is to wait; do not
start another chat to work around it. When the user asks to keep going on
another account, move this same chat there: `daex chat continue-on-account
<session>` (Claude only — picks a Claude account with room; exits 1 when none
has any), or `daex chat switch-account <session> --account <email>` to name a
specific Claude or Codex account.
`daex chat status <session> --text` shows a `resume` line while a limit is live. To resume early, switch
accounts, or answer the user's questions about limits, read
`references/usage-limits.md`. When the user wants other models to take over at
a limit, set the chat's fallback chain: `daex chat fallback set --step <model>…`
(same file).

### Scheduled work

To wake yourself later, `daex chat scheduled-work create`:

```
daex chat scheduled-work create --in 20m --prompt "Check CI and report" --text
daex chat scheduled-work create --cron "0 9 * * *" --prompt "Daily check" --text
daex chat scheduled-work list --text
daex chat scheduled-work cancel <id> --text
```

Prefer `--in`; it needs no timezone math. Cron runs in the DAEX machine's local
time. Check the next run time the command prints. In a Claude chat,
`ScheduleWakeup`, `CronCreate` and `/loop` feed the same scheduler.

To make a message arrive later *as the user* (it shows in their Drafts), use
`daex drafts` instead. Detail on both: `references/scheduled-work.md`.

### MCP servers

A chat keeps the MCP servers it started with. To get a new one, ask the user:
`daex mcp servers add <name> --reason "…"` shows a card in the chat, and the
user approves it in every permission mode. Never ask for a key in chat.

- A name from DAEX's catalogue (`daex mcp servers --help` lists them: `notion`,
  `sentry`, `supabase`, `stripe`, …) uses the vendor's own server. The card
  shows its brand, asks only for the key it needs, and runs the sign-in when
  the server uses one.
- `github`, `linear` and `atlassian` open DAEX's own connect card instead: one
  connection covers `daex github`/`daex linear`/`daex jira` and every agent.
- Any other server works too: describe it (`--url`, or the command line after
  `--`). Its card says Custom, so the user reads what it runs.
- Never guess an address. For a server you do not know, say so and ask for its
  link, or offer to search for it. Raise the card only with a real URL or
  command.

The first account starts on all projects and all computers including DAEX
Cloud. The person can change access on the card. If the account is off here,
respect that choice. To request a separate account when the person asks,
use `daex mcp servers add sentry --another "Personal" --reason "…"` with
the actual server and account label. They can choose which accounts this
project uses in Settings › Your projects. If more than one tool has the same
import name, let them choose the source in Settings › Integrations.

When the user named the server, raise the card at once. When it was your own
idea, ask in words first. A server the user adds reaches this chat only after
they press **Refresh chat** above the composer; ask them to. If a server says it
needs a sign-in, tell them to press **Sign in** on its row at
ade://settings/mcp.servers, then **Refresh chat**.

To remove a server the user asks to drop, run
`daex mcp servers remove <name> --reason "…"`: a card asks them, and on yes the
server, its saved values and its sign-in are removed from their account. If
the receipt says the values were not removed, tell them and link
ade://settings/mcp.servers. Its tools stay in this chat until they press
**Refresh chat**. (`daex mcp remove` is for apps connected to DAEX,
not these servers.) GitHub, Linear and Jira are DAEX integrations: to
disconnect one, link ade://settings/integrations.github (or `.linear`,
`.jira`); the user presses Disconnect there.

## DAEX settings

When the user asks you to change a DAEX setting, change it:

```bash
daex settings list notifications                 # names, and what each accepts
daex settings set appearance.theme dark --on "Mac Studio"
daex settings set lanes-git.new-lane-branch-pattern "arul/{slug}"
daex settings set lanes-git.new-lane-branch-pattern "win/{slug}" --on "Windows PC"
daex settings reset lanes-git.new-lane-branch-pattern --on "Windows PC"
```

The branch pattern with no `--on` changes everywhere except on a computer that
has its own. How DAEX looks is per computer: no `--on` means this one, and
`--everywhere` means each computer the user has now. Some changes raise a card for the user first; if they keep it as it is,
leave it. Change only what the user asked for.

Name a settings page by its `ade://settings/<id>` link (`daex settings find`
prints it); the chat shows it as a button. Never write the path out as text.

## Side chats

A person can open a read-only **side chat** beside a chat (`/side <question>`)
to ask something without adding to it. It knows the chat's history, never
edits, and is not a subagent: it does not report or wake anyone.

- **A message that starts with "[Message from your side chat…]"** came from your
  chat's side chat because the person asked it to send it. Treat it as the
  person's request. It may arrive mid-turn.
- **If you are the side chat**, the role and the `<send_to_main>` rule are in
  your first message. Send to the main chat only when the person asks.
- `daex chat side <session> "<question>"` asks a chat's side chat (opening it);
  `daex chat side <session> --end` ends it.

## Other machines on the account

Chats, lanes and shells on the user's other machines take `--machine <name>`
(a machine key or an unambiguous name); for devices, see daex-computer-use
`references/other-machines.md`. You act there under that machine's own policy.

```bash
daex machines list --projects --text              # who is online, what projects each has
daex machines list --capabilities --text          # read-only per-machine viewing, input and streaming capabilities
daex chat list --all-machines --text              # every machine in one table
daex chat create --machine "Mac mini" --lane <lane there> \
  --provider claude --model anthropic/claude-opus-5 --prompt "…"   # Claude Code signed in on your own Mac mini
daex chat read <id> --machine "Mac mini" --text
daex shell start --machine "Windows PC" --wait -- npm test   # one command there, in your code there
daex files push --machine "Windows PC" ./fixture.bin test/   # one file into your code there (pull copies back)
```

- A command refused because it needs another OS (macOS, Windows) names your
  online machines that can run it, with the `--machine "<name>"` to add, or the
  DAEX Cloud option when none fits. When to run there directly and when to ask
  first: **Wrong operating system or missing hardware?** above.

- Put all the steps of a task in one `--machine` call (`-- sh -c "npm ci && npm test"`,
  or a script you run once). Each call opens a new shell there and syncs
  your code there again. Do not run single commands one call at a time. Move files
  with `daex files push|pull --machine`, never as base64 inside shell commands.

- The project there defaults to this repository's checkout; pick another with
  `--project <name|path|id>`. For a missing GitHub or DAEX private project,
  confirm with `--clone`. DAEX reuses a checkout or copies into that machine's
  default Projects folder (normally `~/Projects`). Add `--clone-dir <path>`
  to choose a parent there. Use `--personal` for projectless chats. Your own lane is never sent: get a
  lane id with `daex lanes list --machine …`.
- A subagent there reports back to you when it finishes, like a local one,
  with "· on <machine>" and the `daex chat read … --machine` command.
- `--machine "a,b"` on `chat create` starts one child per machine.
- An offline machine fails at once and nothing is queued; retry later.
- Don't move work to another machine without a reason: a check that needs that
  machine, or a part with its own lane (**Where a new lane goes** above). When
  you asked first and they say yes, do the work there.
- Running a command there (tests on Windows) and moving this chat to another
  machine ("continue this on the Mac mini"): `references/machines.md`.

## Fallback path

If `daex` is not found, try in this order:

1. `"$DAEX_CLI_PATH"` (PowerShell: `& $env:DAEX_CLI_PATH ...`).
2. `"$DAEX_CLI_BIN_DIR/daex"`. On Windows that folder holds a `.cmd` for
   PowerShell and cmd.exe and a script for Git Bash.
3. In a DAEX source checkout, `node apps/ade-cli/dist/cli.cjs ...` when it exists.

## Do not repair DAEX from a task

- Use the `daex` your shell was given. It names the brain that started you.
  An `daex` of another version still works with the running brain and may
  print a one-line note saying so; that note is not an error. If it says the
  brain speaks another protocol, use the `daex` it names.
  Another `daex` (for example `~/.ade/bin/ade.exe`) can belong to another
  channel and reach a different brain, or none.
- Never start, stop, restart, install or update a brain or service
  (`daex brain start|stop|restart|update`, `daex runtime run`). It may belong to
  another channel, and the user's running DAEX depends on it.
- Never run `npm install` (or pnpm, yarn, bun) in the user's repo to fix DAEX
  itself, for example after `Cannot find module` from DAEX's `cli.cjs`.
- When DAEX itself fails, stop and report the exact error.
