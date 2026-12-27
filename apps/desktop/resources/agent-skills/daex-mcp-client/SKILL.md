---
name: daex-mcp-client
description: "External DAEX MCP server clients (cloud bot, hosted agent, claude.ai, ChatGPT, script): pick machine/project, use device, start chat with exact model, effort and permissions, follow chats to completion, read results and proof, view pictures, send pictures/files."
disable-model-invocation: true
---

# Using DAEX over MCP

DAEX was called ADE: the MCP tool `daex` was named `ade` (that name still runs), and old `ade-*` prompt names still open.

## What DAEX is

DAEX is a local-first development environment running on the person's own
computers (Mac, Windows, Linux, and optional DAEX Cloud machines), all reached
through one MCP URL:

- **Machines** (`machines_list`): computers signed in to the person's DAEX
  account. Every computer runs its own local repos, coding agents, simulators,
  and terminals.
- **Projects** (`projects_list`): git repositories open on a machine. The same
  repo across machines shares one portable `accountProjectId` (`ap_…`).
- **Lanes** (`lanes_list`, `lanes_create`): isolated git worktrees on their own
  branches inside a project so multiple coding tasks run in parallel without
  stepping on each other.
- **Chats** (`chat_start`, `chat_send`, `chat_read`, `chat_status`, `follow`,
  `events_poll`): real coding agents (Claude Code, Codex, Cursor, OpenCode,
  etc.) working inside a lane. They edit code, run tests, drive simulators or
  browsers, open PRs, and file visual proof.
- **Scouts** (`bots_list`, `bots_ask`): permanent account-wide helpers the
  person configured in DAEX (separate from lane chats).
- **Inbox** (`inbox`, `chat_respond`): approvals, questions, or secret cards a
  chat is waiting on.

Use **typed tools** whenever one fits; use the `daex` tool for every other CLI
command (`["<command>","--help"]` explains any command).

A script or bot sends its own `User-Agent` (e.g. `my-bot/1.0`): the relay's
Cloudflare front refuses default library user agents (Python's urllib) with
"Error 1010: Access denied".

## 1. Find the machine and project

1. `machines_list`: lists online machines by default (`include_offline: true`
   shows offline ones too). Pass its `key`, name, or `hostname` (`Mac.lan`) as
   `machine`. When multiple machines are online, machine-specific tools require
   `machine` (or `machine: "all"` on list tools); machine-agnostic tools
   (`machines_list`, `events_poll`, `follow`, `bots_list`, `bots_ask`, and
   chat-id tools) need none.
2. `projects_list` with that `machine`: pass `accountProjectId` (`ap_…`, same
   across every machine) or local `projectId` as `project`. If a machine has
   more than one checkout of the same `ap_…`, DAEX lists both local ids and
   paths so you can pick the right checkout.
   With full access, set `clone: true` on a project tool to reuse or add a
   missing GitHub or DAEX private project on one named computer. Set
   `cloneDir` to a parent directory there, or use its default Projects folder.
   The `daex` tool also accepts `--machine`, `--project`, `--clone` and
   `--clone-dir` in its args. The result shows the target project path.
3. A device there: `["devices","--text"]` through the `daex` tool with that
   `machine` lists them; device commands take `--lane <lane there>`.
   Passing `--machine <target>` inside `daex` args automatically routes through
   the tool's `machine` input (except `--machine cloud` on `chat create`,
   `lanes create`, `chat launch`, `chat launch-status`, and `chat launch-cancel`,
   for DAEX Cloud). Account-wide `daex cloud …` commands need no `machine`.
   `devices use` is refused.

**Device work (an iPhone simulator, an emulator) stays inside DAEX.** Best:
`chat_start` a chat whose prompt asks for it; the chat drives its own lane's
device and files proof. Driving it yourself: `["apple","start","--lane",
"<lane>"]`, then `apple` verbs with that same `--lane`, in ONE lane. Each lane
boots its own simulator, so never spread device work over many lanes. Never
pass `--window`, `--foreground` or `--open-simulator` (they open Simulator.app,
which gives every booted simulator a window on the person's screen; MCP
refuses them). `["apple","screenshot","--lane","<lane>"]` shows the screen;
`["apple","stop","--lane","<lane>"]` when done.

`chat_start` and `lanes_create` need `project`, because the last opened
project changes as the person works. Every other tool defaults `machine` to
the machine serving this URL and `project` to the last opened one. Every
result starts with `[machine: …]` and `[project: …]`, so check them.

A `project` with no `machine` goes to a machine that has the project when the
one serving this URL has none; the result says which answered. A change
(`chat_start`, `chat_send`, …) goes only when exactly one machine has it;
when several do, it is refused with their names: pass `machine`. That holds
for the machine serving this URL too: `chat_start` and `lanes_create` with no
`machine` run there when it is the only machine with the project.

`chat_list` with `machine: "all"` and no `project` lists the recent chats of
every recent project on every machine, `limit` per machine, each with its
`project`; `more` says how many were left out.

A chat id finds its own project and machine. `chat_status`, `chat_read`,
`chat_send`, `chat_wait`, `chat_events` and the others need only `session`.

## 2. Start a chat

A helper works in its parent's lane: pass the parent's computer as `machine` and
its lane id as `lane`. With no `lane`, DAEX makes a new one.

```json
{"name":"chat_start","arguments":{
  "machine":"<key>", "project":"<projectId>",
  "prompt":"Fix the flaky checkout test",
  "provider":"claude", "model":"anthropic/claude-opus-5-5",
  "reasoning_effort":"high"
}}
```

- `model` is required: DAEX never picks one for you. `["chat","models",
  "--text"]` through the `daex` tool lists the ids, and `["harness","routes",
  "--text"]` lists every model each harness can reach. `provider` is the
  harness (`claude`, `codex`, `opencode`, …).
- `permission_mode` defaults to `full-auto`, the highest level for each
  provider. `bypass` and `bypassPermissions` mean the same thing.
- A new lane is made unless you pass `lane` (from `lanes_list` or
  `lanes_create`). `lane_name` and `base` shape a new one.
- `instance` picks the provider account (`usage_limits` lists them).
- `dry_run: true` shows what would launch and starts nothing.
- The answer gives the chat's real `model`, `reasoningEffort`,
  `permissionMode`, its account (`instanceLabel`), with `provider` its
  `access` (`plan`, `ask`, `auto-edit`, `full-auto` or `unknown`), `laneId`
  and a `link` to hand the person. `chat_status` shows `access` and
  `instanceLabel` too. On a new lane it also gives `branch` and `startedFrom`
  (`ref`, `sha`, and `notes`: e.g. a fetch that failed, or a main checkout
  with uncommitted files or behind its upstream when the lane starts from its
  branch locally). It waits up to 45 s; `phase: "setting_up"` means the lane
  is still being made: `chat_wait` next.
- `chat_update` changes model, effort or permissions in place; the id stays.
- A new lane goes where the person said, else on one of their own computers that
  is online and not busy. None fits: a lane on its own cloud computer, pass `machine: "cloud"` (and optional
  `size`, `os: "mac"`, `launch_id`) to `chat_start` or `lanes_create`, or run
  `daex cloud …` / `chat create --machine cloud` through the `daex` tool. When
  the `daex-cloud` prompt is listed, follow its steps and limits; actions that
  need a person's yes open a native approval card in the DAEX desktop app and
  on signed-in phones.

## 3. Know when it is done

**Keep up with chats: `follow`.** When the person says "track this", "tell me
when it's done" or "keep me posted", follow the chat. It lasts until stopped.

```json
{"name":"follow","arguments":{"session":"<id>"}}
```

- `session` follows one chat; `project` a project; neither follows every chat
  and PR you can read. `chat_start` and `chat_send` take `follow: true`.
- You get: turns ended (with the reply and `trigger`, who started the turn:
  `person`, `app`, `schedule`, `chat` or `daex`), questions waiting, chats it
  started finishing, notices from the agent, proof filed, usage-limit pauses
  and resumes, PR changes, and the chat's deletion. Each has a one-line
  `summary` you can tell the person as it is. Scheduled turns that found
  nothing to say are left out; `include_quiet: true` keeps them. `what` narrows
  the groups (`turns`, `input`, `children`, `notices`, `proof`, `limits`,
  `prs`).
- A chat follow covers that chat even when another chat started it, and its
  lane's PRs when DAEX can see the chat from the machine that answers; when it
  can't, the answer's list leaves `prs` out. A project or every-chat follow
  leaves out chats another chat started (their parent's `children` covers them).
- **With a webhook** (instant push, no polling): the person can paste your
  webhook URL + secret once in DAEX Settings → DAEX MCP (supports Bearer
  tokens, Standard Webhooks `whsec_…`, or a secret URL, with no custom
  handshake), or you can pass `url` once in `follow` (public https, echoing
  DAEX's signed `{"type":"verification","challenge":"…"}` as
  `{"challenge":"<the same value>"}`). Once set, every `follow` or
  `follow: true` POSTs each event immediately:

  ```json
  {"eventId":"evt_…","name":"chat.turn_ended","timestamp":"2026-12-01T12:00:00.000Z",
   "data":{"sessionId":"…","title":"Fix login","outcome":"completed","trigger":"schedule",
   "reply":"…","summary":"Fix login ran on schedule: All 240 tests pass.","machine":{"key":"…","name":"…"}},
   "cursor":"ade1_…"}
  ```

  Verify deliveries according to the configured auth mode:
  - **Standard Webhooks (`whsec_…`)**: HMAC-SHA256 with key = base64-decode(the
    secret after `whsec_`) over `<webhook-id>.<webhook-timestamp>.<raw body>`,
    base64 it, and compare with each `v1,…` value in `webhook-signature`;
    refuse a timestamp more than 5 minutes off (`standardwebhooks` handles this).
  - **Bearer key**: compare the `Authorization: Bearer <token>` header against
    the saved secret in constant time.
  - **No header (secret URL)**: treat the unguessable URL path/query token as
    the capability (no `webhook-signature` or `Authorization` header is sent).

  When a follow ends without you asking (its chat was deleted, the connection
  was removed, or POSTs kept failing for 14 days with none getting through) one
  `{"type":"ended","reason":"…"}` POST comes.
- **No webhook** (stateless scheduled poller, claude.ai, ChatGPT, scripts):
  the `follow` answer gives an ISO `since` timestamp (and a `cursor`). Call
  `events_poll` with `since` (stateless — dedupe overlapping polls by each
  event's stable `eventId`; output is byte-identical when nothing new happened)
  or pass back each answer's `cursor`. With no filters it reads everything you
  follow. Such a follow lasts 14 days past your last `follow` or `events_poll`
  call.
- `{"list":true}` shows your follows; the same scope with `"stop":true` ends
  one.

**Wait a moment for one turn: `chat_wait`.** It waits 25 s by default and at
most 45 s a call, under the 60 s most
clients put on one request. When the time runs out the answer says
`waitAgain: true`: call it again, or follow the chat. Cancelling a call from
your client stops it on DAEX too.

**What happened since a point: `chat_events`.** It answers at once. Pass an ISO
8601 `since` timestamp (stateless) or the returned integer `cursor`:

```json
{"name":"chat_events","arguments":{"session":"<id>","since":"2026-12-09T22:30:00Z"}}
```

Each answer has `phase` (`running`, `waiting`, `blocked`, `idle`) and `events`
(each with stable `eventId`, `sequence`, `at`, and `kind`: `turn_started`,
`turn_completed`, `turn_failed`, `turn_interrupted`, `input_needed`,
`input_resolved`, `error`); without `since` or `cursor`, the newest.
`truncated: true`: more follow, call again with `cursor`. `gap: true`:
some events were missed; trust `phase`, and use `chat_read`.

**One chat's webhook: `notify_url`.** Pass a public https URL and, when it
needs one, `notify_token` (sent as `Authorization: Bearer …`) to `chat_start`.
The chat's machine POSTs each time the chat goes idle, needs input or fails:

```json
{"event":"chat.idle","sessionId":"…","laneId":"…","title":"…","status":"idle","at":"2026-11-09T13:00:00.000Z"}
```

It lasts 7 days past the chat's last activity. When the chat is deleted it
POSTs `{"event":"chat.deleted",…}` once; when its time runs out,
`{"event":"chat.webhook_ended","reason":"expired",…}` once. The machine must
be awake to send it. If it can't be armed, the chat still starts, and the
answer says `notify: {armed: false}`.

**Every chat at once: `events_poll`** with `names`, `project` or `session`
reads those events on every machine since `cursor`; with no filters it reads
what you follow. A client with MCP Events support gets the same through
`events/poll`, or `events/subscribe` for signed webhooks that end after a TTL.

When a chat waits on the person, `inbox` shows the question and `chat_respond`
answers it, if the person told you to. With full access that is approvals,
questions, and a secret card (its answer is saved to the project's secrets,
not to the chat). Screen-control consent stays with the person: they answer it
in DAEX.

A chat that is gone says why: `state: "deleted"` with `deletedAt` and
`reopenable` (null when DAEX could not check), or `state: "not_found"`.

## 4. Read results and proof

- `chat_read` for what it said, `diff_changes` and `diff_patch` for what it
  changed, `prs_*` for its pull request.
- A watcher that relays reports: `chat_read` with `final: true` gives only the
  last reply. Each message has `timestamp`, `turnId` and `messageId`: keep the
  last `messageId` you relayed, and pass its `timestamp` as `since` next time.
  `before: 0` gives the newest page and a `nextCursor`; pass that as `before`
  for older messages.
- `proof_review` with `session` returns the image inline. A video comes as a
  sheet of key frames. A tall page comes one page at a time: the result says
  `page` and `pages`, and `page: 2` shows the next. `y_from` and `y_to` cut any
  band. `ade-proof://` links open only inside DAEX, so don't try to fetch them.

## 5. Pictures and files

- **See a picture** in a lane: `files_read` with its path. A PNG, JPEG, WebP
  or GIF comes back as an image you see, up to 2.5 MB. SVG reads as text.
  A picture a chat made: `proof_review` with `session`. A picture a message
  carried: `chat_read` lists it in that entry's `attachments` (`path`,
  `type`); `files_read` with the chat's lane and that path shows it.
- **Show a picture to a chat**: `chat_send` (or `chat_start`) with `images`,
  each `{"data":"<base64>","name":"bug.png"}`, up to 700 KB in all per call.
  DAEX tells the type from the bytes, and
  the agent gets it as a picture pasted in DAEX.

  ```json
  {"name":"chat_send","arguments":{"session":"<id>","text":"This is what I see",
   "images":[{"data":"iVBORw0KGgo…"}]}}
  ```
- **Show a file already in the lane**: `attach` with its path from the
  lane's root, e.g. `"attach":["shots/bug.png"]`. At most 10 pictures and
  files a message.
- **Send a larger picture or any file**: `files_write` takes `lane`, `path`
  and `text` (base64 with `base64: true`), up to 256 KB a call. For more, send
  chunks with `offset` set to the bytes already written; with `base64`, split
  the bytes, then encode each chunk on its own. Each answer gives `bytes` and
  `sha256`: compare the last with yours. A chunk at the wrong offset is refused
  and names the file's real size. Then `chat_send` with `attach` and that path.
- Sending pictures needs full access.

## 6. Deep capability skills (shared with DAEX)

DAEX ships one shared set of capability skills alongside this guide. Every
`daex` CLI command in them runs through the `daex` MCP tool (pass the target
`machine` and `project` on the tool call). Read any skill on demand with
`daex` `["skill","show","<name>","--text"]` (or `["skill","list","--text"]` for
all project + bundled skills):

- `daex-lanes-git`: create, sync, commit, push, rebase, or archive lanes.
- `daex-pr-workflows`: open/update PRs (`daex prs create`, `daex prs body`), checks, reviews, stacks, rebases.
- `daex-apple` / `daex-android`: iOS simulators (Mac or Cloud iPhone) and Android emulators.
- `daex-expo`: new Expo or SwiftUI apps from offline starters, and Expo apps in Expo Go with Fast Refresh (`daex expo preview`).
- `daex-browser` / `daex-app-control` / `daex-computer-use`: drive DAEX's browser, local Electron/desktop apps, or a lane's private screen.
- `daex-proof-artifacts`: capture and attach screenshots/videos as proof.
- `daex-harnesses`: pick models, providers, harnesses (`--via`), and accounts.
- `daex-cloud`: DAEX Cloud plan, credits, cloud lanes, and cloud computers (when enabled on the account).
- `daex-linear`: read/update Linear issues via DAEX's built-in connection.
- `daex-asc`: App Store Connect (TestFlight, releases, signing) through `daex asc` with the account's key.
- `daex-webhooks`: inbound HTTP/email webhooks that trigger DAEX agents.
- `daex-search` / `daex-deeplinks` / `daex-cli-control-plane`: search chats/PRs/files, build `daex` links, inspect terminals/groups/scouts.

## Limits

- Secrets an agent printed are removed from what `chat_read` returns, but don't
  ask an agent to print one.
- Secrets, with full access, through the `daex` tool: `["secrets","list"]`,
  `["secrets","get","NAME"]`, `["secrets","set","NAME","--stdin"]` with the
  value as `stdin`, and `["secrets","request","NAME","--reason","…"]` to ask
  the person with a card. Read only can list names, never values.
- A machine that is offline can't answer; the error names the ones that can.
- Lane scratch files belong in `.ade/tmp`.
