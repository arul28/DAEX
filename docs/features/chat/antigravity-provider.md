# Antigravity provider

DAEX runs Google's Antigravity CLI, `agy`, two ways: chats run `agy acp` on the
shared ACP host ([acp-providers-spec.md](acp-providers-spec.md)); terminals run
the `agy` TUI. ACP lives in the CLI since 1.5.0 (the old standalone
`agy_acp_server` is gone), so DAEX pins the CLI (tool `antigravity`, currently
1.6.4, checked signed in on Linux x64 on 2026-12-26: `initialize`,
`session/new`, the model list and one command approval; no terminal turn).
1.5.32 was checked signed in on Windows on 2026-12-16: edit and command approvals,
a subagent, a steer, usage, limits and the terminal's trust dialog. On
Windows, 1.5.30 reported matching token counts in the turn
update and the prompt result during a personal-account chat. Earlier checks
covered 1.5.6 and 1.5.19
(2026-11-28, Windows x64); 1.5.27's `initialize`, `--help`, and ACP/Swarm
capabilities were checked on 2026-12-09, and its model catalog
(`models.availableModels`), per-model effort tiers, and per-family quota
groups on 2026-12-11. Re-verify when the pin moves.

## Source file map

| Path | Role |
|---|---|
| `apps/desktop/src/main/services/chat/acpHost/acpDialects/antigravity.ts` | Dialect: spawn plan, capabilities, mode mapping, system prompt meta, account tier, usage fix. |
| `…/acpDialects/antigravityTurnOutcome.ts` | A turn's real outcome (quota and API errors) from the session log. |
| `…/acpDialects/antigravitySessionUpdates.ts` | Tool-call fixes: edit paths and hunks, new-file text, command output. |
| `…/acpDialects/antigravitySessionLog.ts` | Read-only, bounded reader of the SQLite session log. |
| `…/acpDialects/antigravityChildWork.ts` | Background subagents read from the logs. |
| `…/acpDialects/antigravityWorkflowParser.ts` | Read-only protobuf and SQLite parser for `run_workflow` steps and logs. |
| `…/acpDialects/antigravityWorkflowWork.ts` | Dynamic workflows (`run_workflow`) projected into `local_workflow` / `AgentChatWorkflowProgress`. |
| `…/acpDialects/antigravitySubagentTranscript.ts` | A subagent's or workflow child's transcript (thinking, replies, tools) from its own log. |
| `…/acpDialects/antigravitySwarmBoard.ts` | The chat's `/swarm` (board, roster, plan) for the team board (`chat.getTeamBoard`). |
| `apps/desktop/src/main/services/chat/teamBoard/` | The team board's shared tail reader and the Claude agent team reader. |
| `apps/desktop/src/renderer/components/chat/teamBoard/`, `apps/ios/ADE/Views/Work/WorkTeamBoardView.swift` | The team board on desktop, web and iPhone. |
| `apps/desktop/src/main/services/chat/acpHost/fixtures/antigravity.initialize.json` | Captured `initialize` (1.6.4). |
| `…/acpHost/acpProbeSession.ts` | The one saved session that model list reads and sign-in checks reuse. |
| `apps/desktop/src/main/services/chat/acpHost/acpScratchDirs.ts` | Per-launch temp dirs. |
| `apps/desktop/src/main/services/externalSessions/discoverAntigravity.ts`, `externalSessions/events/antigravity.ts` | Import of past agy conversations. |
| `apps/desktop/src/main/services/ai/antigravityAuth.ts` | Signed-in check, credential env, DAEX's own settings. |
| `apps/desktop/src/main/services/usage/antigravityLiveQuota.ts` | Usage limits and AI credits from headless `agy -p /usage` and `/credits`, read only while a usage surface is on screen. |
| `apps/desktop/src/main/services/ai/antigravitySignIn.ts` | Sign-in runner. |
| `apps/desktop/src/renderer/components/settings/providers/bodies/AntigravitySignIn.tsx` | Settings sign-in panel. |
| `apps/desktop/src/shared/cliLaunch.ts` (`antigravity`), `apps/desktop/src/main/services/pty/pinnedProviderCli.ts` | Terminal launch lines. |
| `apps/ade-cli/scripts/pins/antigravity.json` | The pin. |

## Gotchas

- **Google's terms set the line.** DAEX talks to Antigravity only through
  Google's own, unmodified `agy`, never with agy's OAuth token directly. The
  rewritten Additional Terms (section 6, antigravity.google/terms) permit
  running the unmodified harness through its supported interfaces, including
  the CLI in headless mode and calling it from another harness. So DAEX uses
  ACP (`agy acp`, the documented editor path) for chats, the model list and
  sign-in; the TUI in terminals; and headless `agy -p /usage` and
  `agy -p /credits` for the limits popover (below). The FAQ still says
  wrapping agy is not supported on consumer plans; the owner chose to read
  usage anyway (2026-11-30). DAEX runs no `agy models` and never accepts
  Google's terms for the person.
- **Google sign-in is shared with the terminal.** Chats bound to a saved
  Gemini API key use a private per-chat `--gemini-dir`. Automatic key use on
  a signed-out new chat leaves the computer’s login and later chats unchanged.
  DAEX reads that chat’s history and errors there, copies its history on
  fork, and removes the private directory when the chat is deleted.
- **Ambient Google keys never pick the account.** Google credential variables
  are stripped; only the recorded method's come back
  (`antigravityCredentialEnv`).
- **MCP is stdio and native HTTP over ACP** (1.5.26+ advertises
  `mcpCapabilities.http: true` in default single-process mode, with per-session
  isolation and separate `Authorization` headers). Servers in agy's own
  `mcp_config.json` also load; 1.5.26+ prevents client server names from
  colliding with or hiding them. DAEX's per-session HTTP MCP leases (such as
  `daex-cto` for scouts) and registry HTTP servers ride ACP `session/new`
  natively over HTTP; legacy SSE servers still bridge through
  `daex mcp stdio-bridge registry <name>`. Because 1.5.26+ loads client MCP
  tools lazily through `call_mcp_tool` by default, DAEX passes
  `_meta.antigravity.eagerMcpServers` only for compact DAEX servers such as
  `daex-apps` (connected apps, shrunk by `composioMcpCompact.ts` to at most
  670 UTF-8 bytes per meta tool) whenever the session has it. `daex-cto`
  (155 tools, ~91 KiB) stays out of `eagerMcpServers` and instead marks its
  curated hot-core tools with per-tool `_meta["antigravity/alwaysLoad"]: true`
  (`antigravityCtoTools.ts`) while leaving the rest on the same server as native
  `Lazy:` entries (~10 est. tokens/tool) reachable via `call_mcp_tool`, keeping
  total customization usage comfortably under agy's shared 20k-token non-rules
  budget (overflowing eager tools are appended to `DisabledTools` with no
  `call_mcp_tool` fallback). `antigravitySessionUpdates.ts` normalizes lazy
  `call_mcp_tool` frames (`kind: "execute"` → `"other"`, canonical
  `mcp__<server>__<tool>`) and single-underscore `mcp_daex-*` names. User/registry
  servers keep lazy loading. Builds before 1.5.26 (DAEX pinned 1.5.20) load
  every client tool eagerly under that budget, so a large server such as
  HIGGSFIELD pushed the uncompacted `daex-apps` out entirely. Chats leave `.agents/mcp_config.json` untouched so they neither
  double-inject HTTP servers nor clobber Antigravity terminals in the same lane;
  Antigravity terminals still sync `.agents/mcp_config.json` via
  `trackedCliUserMcp.ts`.
- **Scouts / CTO:** Antigravity is eligible for scouts (`CTO_LIVE_REDIRECT_PROVIDERS`),
  using concurrent `session/prompt` mid-turn steering and native HTTP `daex-cto`
  with per-tool `_meta["antigravity/alwaysLoad"]: true` on the hot core (`antigravityCtoTools.ts`).
- **Media goes inline from 1.5.27.** That build advertises
  `promptCapabilities.audio` and reads audio, video and PDF resource blobs
  (`embeddedMediaKinds`). Before it a PDF resource never reached the model, so
  older builds get a path hint, which agy's `read_file` can read.
- **Failed turns look like answers** over ACP; the session log is the truth
  (below).
- **The status check never reads the secret or prompts**, and the ACP auth probe
  never sends `authenticate`.
- `/logout` is hidden from the slash picker: it signs out every client on the
  machine.

## Pinned copy and spawn

- From GitHub releases of `google-antigravity/antigravity-cli`; one binary per
  archive. Resolution: `ANTIGRAVITY_CLI_EXECUTABLE` (or old
  `ANTIGRAVITY_ACP_EXECUTABLE`), then current pin, then previous pin; a miss
  downloads. Status and Download/Retry use `ai.pinnedToolStatus` /
  `ai.pinnedToolDownload`.
- Every spawn gets `AGY_CLI_DISABLE_AUTO_UPDATE=true` (`pinnedToolSpawnEnv.ts`).
  `true` stops the updater; before 1.6.2 any other value (`1`) is ignored, so
  DAEX keeps `true` for the previous pin. Only the TUI runs it (`agy acp` never
  does). Left running, it replaces the running binary in its own folder, which is DAEX's tools cache,
  and keeps the old one as `antigravity.exe.<n>.old` (seen live: a 1.5.6 copy
  became 1.5.19).
- Chat command: `acp --disable-telemetry`. `TMPDIR`/`TEMP`/`TMP` point at a
  per-launch dir removed on exit. `BROWSER` is a no-op command.
- DAEX's background tasks on Antigravity (a chat title, a summary) start
  `agy acp` for one prompt (`acpOneShotPrompt.ts`). The session runs in
  `default` (DAEX sets it if the session opened in another mode) and every
  permission request is refused, so nothing it does writes or runs.

## Capabilities

- `authMethods`: `oauth-personal`, `gemini-api-key`,
  `agent-platform`. Unauthenticated `session/new` → `-32000`.
- `loadSession`; session `resume`, `close`, `load`, `list`,
  `additionalDirectories`, and `fork` (1.5.23+; wired into `chatProviderFork.ts`,
  `HANDOFF_FORK_PROVIDERS`, and side chats on desktop and iOS). Antigravity
  supports multiple sessions, but ACP shells inherit the process environment.
  DAEX reserves each chat’s process for that chat so CLI calls keep the
  correct session ID. Only the same chat can reuse a warm process.
- Rejoin: DAEX resumes a chat's session with `session/resume`. A session agy
  cannot read answers -32603 "Failed to read session …; retry, or load it with
  session/load" (1.5.19, 1.5.20), so DAEX tries `session/load` once; its
  -32002 (gone, or since 1.5.20 "belongs to another app", a different
  `--app-data-dir` such as the desktop app's) opens a new session with the
  earlier turns summarized and a notice in the chat. So does a load agy fails
  with -32603, and a load during which agy exits: the new session then opens
  on a fresh process, once, and the chat stores its id instead of the dead
  one. Those two fallbacks are Antigravity's own (`loadFailureOpensNewSession`
  on its dialect); other ACP providers keep the stored session and fail the
  open. DAEX never passes `--app-data-dir`, so its own chats are never
  "another app's".
- Images and embedded context. Audio from 1.5.27 (`promptCapabilities.audio`).
- `_meta.antigravity.systemPrompt.append` carries DAEX's lane guidance on every
  `session/new`, `resume` and `load` (`systemPromptMeta`).
- Models are the `model` config option; `thought_level` (1.5.19: low, medium,
  high, xhigh) carries effort. A chat
  started without a model takes agy's current one from `session/new`.
- `thought_level` lists only the current model's levels and is absent for a
  model with none (an Orchestrator). Claude used to take none; 1.5.27's Claude
  Opus 5.5 and Sonnet 5.5 take low, medium and high. The model list comes over
  ACP only: a chat's `session/new` reports it (and counts as a fresh list), and
  with no chat open the shared probe opens its saved session, reads the `model`
  option and closes it with `session/close` (`acpModelDiscovery.ts`; 6 h TTL,
  failure backoff and the person's Refresh as for every ACP provider). Close
  does not delete and there is no ACP delete, so agy keeps every session, even
  an empty one, in its own history. The model list read, the sign-in check and
  the check that ends a sign-in therefore share one saved session
  (`acpProbeSession.ts`, id in `acp-probe-sessions.json`), reopened with
  `session/resume`. Each DAEX data folder keeps its own, so a computer with
  Stable and Beta has two. A session that takes agy down is given up for a new
  one. DAEX's import skips them, as they have no prompt. The `session/new` or
  `session/resume` answer also reports every model's full ids under
  `models.availableModels` (`claude-opus-5-5-high`); `antigravityModelEfforts`
  reads each model's levels from them, so a model has its effort picker
  before it is selected (Gemini 4 Carbon stops at high, an Orchestrator takes
  none).
- Usage limits: `agy acp` reports no quota, so DAEX runs agy's own
  `agy -p /usage --output-format json` and then `agy -p /credits` headless,
  from the pinned copy in a temp folder (`usage/antigravityLiveQuota.ts`).
  Neither sends a prompt or opens a conversation (`num_turns` 0, every token
  count 0; rechecked on 1.5.20, 2026-11-30). agy meters each model family as
  its own quota: "Gemini Models" and "Claude and GPT models" each have a
  weekly and a 5-hour bucket, and time spent on one does not move the other.
  Every bucket becomes its own window, labelled with its group ("Weekly ·
  Gemini", "5-hour · Claude & GPT"), so both allowances are visible and no
  client merges them into one bar. A credit balance above 0 is a line on the
  row.
  - **Only while someone looks.** The read runs when the limits popover, the
    welcome usage band or Settings › Usage is on screen (each notes demand;
    the poll context's `onScreen`) or the person presses Refresh, never on the
    tracker's timer or at launch. A reading (or a failed read) is kept 5 min;
    Refresh reads again after 1 min. One read at a time, each `agy -p` killed
    with its process tree after 20 s. Every other poll keeps the snapshot's
    reading and its age, with no I/O.
  - **Per machine.** The reader runs in the brain of the machine whose agy
    sign-in it reads, like Claude's and Codex's; a reading belongs to that
    machine's sign-in method and a sign-out drops it. Nothing is stored on
    the account server.
  - **Fallback.** With no reading (agy not downloaded, a key sign-in with no
    account quota, or a failed read), a signed-in Antigravity shows a line
    and links to Google's own places instead of an error: Google's AI credits
    page (`one.google.com/ai/credits`) and agy's `/usage`
    (`antigravity.google/docs/cli/commands/usage`) (`USAGE_READ_ELSEWHERE` in
    `shared/types/usage.ts`). The header link opens `one.google.com/ai/credits`,
    and the top-bar chip shows the last reading.
- `session/new` returns `_meta.antigravity.tier` (`{ name, id, upgradeUri }`);
  its name is the turn account's plan.
- Usage arrives on the prompt result. agy's `inputTokens` excludes cached
  tokens (still so on 1.5.19), so `antigravityUsage` adds them back. Since
  1.5.8 `usage_update` (`used`, `size`) also comes, at session start and after
  each model call; a turn's last one arrives before the prompt result, so the
  context meter shows that turn.
- Gaps: no rewind or edit of earlier turns. agy 1.5.19's own rewind
  (transcript `r`, `/rewind`) is chat-only and leaves files alone; it is a TUI
  feature, not an ACP call. DAEX's Undo is files only (`rewindFilesOnly`): it
  restores the files and says agy still remembers the later messages.

### What each surface offers (checked 2026-11-29)

Sources: the 1.5.20 binary (its ACP handler names, strings and embedded
changelog), `agy --help`, antigravity.google/docs (customization-discovery,
subagents, mcp, commands/goal, commands/compact, faq), and the Python SDK
`google-antigravity` 0.1.24 (PyPI wheel, read, not run). 1.5.20 is the newest
agy release checked then; 0.1.24 the newest SDK. Rechecked live on 1.5.27
(2026-12-11): native HTTP MCP, the entry call's `models.availableModels`
listing every model's effort variants, and Claude Opus 5.5 / Sonnet 5.5
taking low/medium/high through `thought_level`.

`agy acp` handles `initialize`, `authenticate`, `logout`, and `session/new`,
`load`, `resume`, `list`, `close`, `cancel`, `prompt`, `set_mode`,
`set_model` and `set_config_option` (`server.handle*`). It has no vendor
request methods: no subagent, goal, compact or rewind calls. Its `_meta`
extensions are `antigravity.systemPrompt.append` and `antigravity.tier`; a
prompt's `_meta` can also add a workspace folder (the key is not in the
strings; not used).

| Capability | `agy acp` | agy TUI / headless | Python SDK 0.1.24 | DAEX now |
|---|---|---|---|---|
| Mid-turn steer | A second `session/prompt` steers the running turn (1.5.0); refused while the turn waits on an answer | Typed prompts queue behind the turn | None: `send` waits out the turn; `automated_trigger` injects a system message | Concurrent prompt (`midTurnMessage`, `style: "prompt"`); the turn follows the steer to its end (live, 1.5.20) |
| Native skills | Workspace folders (`additionalDirectories`) are scanned for `.agents/skills`; skills list in `/` | `--add-dir`, same scan | `skills_paths`, `inline_skills`, per-subagent skills | Shim folder on `session/new` and `--add-dir` in terminals |
| Subagents | Only their tool calls that need approval; Cancel/close stops them all (1.5.10) | `/agents` list, `k` stop, `@<name> msg` | Steps carry `trajectory_id` / `parent_trajectory_id` (child transcript); no stop or message input | Cards and child transcripts from agy's logs |
| Goals | `/goal <objective>` as a prompt; the reply ends with `<!-- GOAL_COMPLETE -->` or `<!-- GOAL_CANCELLED -->` | Same; a new `/goal` replaces the old | No goal API | Set, edit, clear (a stop request); markers settle it |
| MCP | stdio, and native Streamable HTTP from 1.5.26 (`mcpCapabilities.http`, per-session headers) | `mcp_config.json`: stdio and Streamable HTTP (`serverUrl`); no SSE | stdio and Streamable HTTP | stdio and native HTTP; legacy SSE bridges over `daex mcp stdio-bridge` |
| Plan approval | `plan` mode; plan review goes through `exit_plan_mode` | Same | Policies and hooks | Plan mode (unchanged) |
| Compact | `/compact` runs as a slash command over ACP (1.5.15) | `/compact [message]` | `compaction_config` | Typed `/compact` reaches agy; no meter control (no completion event to wait on) |
| Rewind | None | Chat-only `/rewind` | None | Files only: DAEX restores the files; agy keeps the conversation |

So the remaining gaps are Google's, not DAEX's, apart from what needs a live
check. The SDK adds a child transcript, per-subagent skills and Streamable
HTTP MCP, but it signs in only with a Gemini API key or Vertex (no Google
account, so no Antigravity plan quota) and has no steering, subagent stop or
goals.

### Failed turns

agy reports quota, rate-limit and API errors as a chat message plus `end_turn`
(1.5.19: an empty message; an exhausted quota can also be `stopReason:
"refusal"`). Every session is a SQLite file,
`~/.gemini/antigravity-cli/conversations/<sessionId>.db`; a failed turn ends
with an error step (`step_type` 17; on 1.5.19 its text starts "Agent execution
terminated due to error." and then the API error). DAEX notes the last step
before each prompt and reads only the newest new step after it
(`dialect.turnOutcome`).

- Quota / 429 → usage-limit card, and the named reset time arms auto-resume; so
  do agy's own "You have exhausted your quota on this model." and a Gemini
  Enterprise `…_QUOTA_EXHAUSTED` reason.
- A turn the account cannot pay for (agy's "Your organization's prepaid balance
  is insufficient…" from 1.5.17, "Your AI credits balance is too low to
  continue.", or a Gemini API spend cap or depleted prepaid credits) fails with
  a usage-limit card in agy's words and no auto-resume, since waiting does not
  fix it.
- agy refuses a final answer with no text and no tool call. Right after a
  completed tool call that is how a scout ends a turn on purpose (`noReply`,
  `react`), so the turn ends clean (`endedEmptyAfterToolCall`). With no
  completed tool call before it, the turn still fails.
- Other API errors fail the turn with the agent's message. An unreadable log
  leaves the turn as answered.

### Tool calls

- Permission options are only `allow_once` and `reject_once`, so agy cannot
  remember "Allow for this chat". DAEX does (`acpSessionGrantFor` in
  `acpToolApproval.ts`): the exact command with its folder and every field that
  is not display text (`BypassSandbox` counts), the exact set of files of an
  edit, or one tool of one MCP server, each only in the permission mode it was
  given in. A call DAEX cannot read whole (an edit with a field that is not a
  file, its text or display text) gets no such button and always asks. agy sends
  each input twice, as `rawInput` and `args` (1.6.4): two that differ always ask.
- In plan mode and side chats a command that only reads runs without a card
  (`acpToolCallOnlyReads`). It reads the command from `command`, `cmd` or
  `CommandLine`. If they differ, or the call has any field DAEX does not know,
  the card is shown. So is one for a read of DAEX's own data: a `..` path from a
  lane counts, the folder DAEX made for a personal chat or a scout does not. A
  host policy of `ask` or `deny` outranks this: the card is shown, or the call is
  refused.
- Since 1.5.25, `auto` and `accept-edits` escalations carry
  `_meta.antigravity.autoReview` metadata; `acpPermissionBridge.ts` extracts its escalation reason into the
  permission card's `decisionReason` and description.
- Edit paths like `/C:/Users/…` lose the leading slash. Multi-hunk `edit_file`
  updates (1.5.22+, one `diff` item per hunk) are coalesced per path in
  `antigravitySessionUpdates.ts` so earlier hunks are not overwritten, and
  unique non-overlapping hunks are placed onto their real lines in files ≤ 512 KB.
- `write_file`: new-file text comes from the `Content` argument (the diff had an
  extra newline until 1.5.9).
- `run_command`: agy's header is stripped (a command that went to the
  background has no time lines); `rawOutput.exit_code` goes on the row. Its
  input names the command `CommandLine`, copied to `command` so the row opens
  while it runs; a command that outlives the turn completes on that row when
  agy reports it.
- Since 1.5.19 file reads and MCP tools put their output in the finished
  update. agy bounds both itself: a read returns at most 800 lines, and MCP
  output past about 10 KB becomes a note naming the file that holds all of it.
  DAEX's stored transcript bounds tool results as for every provider.
- `ask_question` ends the turn; DAEX raises a question card from the tool call
  (`dialect.asyncQuestions`), every question in the call's order, and sends
  the answer as the next message. A multi-select's own answer is the card's
  free text on the same step. DAEX advertises ACP elicitation (form and URL)
  on chat processes, and agy 1.5.20 then also sends `elicitation/create` for
  the same call (`toolCallId`, a `qN` field with `oneOf` options and a
  `qN_other` free-text field; measured live). That form replaces the question
  card and is answered in the turn (`answerAcpElicitation`); `qN_other` folds
  into `qN` as its free-text answer. A cancelled form tells agy the question
  was skipped.

### Prompt size

agy keeps the first 192,000 UTF-8 bytes of a prompt's text and drops the rest
with no error (`ANTIGRAVITY_PROMPT_MAX_BYTES`, `dialect.promptTextMaxBytes`).
`runAcpTurn` measures the message with DAEX's guidance and its attachments first,
and the earlier conversation gets the room that is left:

1. Text files go as paths when they do not fit.
2. DAEX's guidance waits for the next message when only it does not fit.
3. A message still over the limit is refused before anything is sent.
4. The replay drops its oldest turns, then the middle of its newest turn, with a
   warning in the chat. With no room at all it waits for the next message.

A steer over the limit goes to the queue.

### Skills, steering and goals

- **Skills.** A chat DAEX opens gets the lane's skill shim as
  `additionalDirectories` on `session/new` (`dialect.nativeSkillDirs`, logged
  as `antigravity-additional-directories`); personal chats get none. agy lists
  the skills in its `/` menu, so `/daex-*` runs as agy's own skill
  (`nativeBundledSkillInvocation`); otherwise DAEX sends the skill's text.
  1.5.20 logs "Backend already running with other MCP servers or project
  directories; this session's are not added to its configuration", so a chat
  that joins a lane process started without the folder may not get it.
- **Steering.** A message sent during a turn goes as a second `session/prompt`
  (`dialect.midTurnMessage`). The steer takes the turn over: agy answers the
  running prompt `end_turn` at once, with no usage, and the work and reply
  that follow end with the steer's own answer, which carries the whole
  turn's usage (1.5.20, checked live 2026-12-02). So the turn ends only when
  every prompt sent into it has answered, and its usage is the last answer's
  (`followSteers` in `acpSession.ts`). Ending at the first answer cut the
  turn short and left the rest of it (text, tools, the finished state) outside
  any turn. agy refuses a steer while the turn waits on a permission or
  question answer; DAEX then sends it after the turn and stops trying for
  that chat.
- **Goals.** `/goal <objective>` sets or replaces the goal. Clear sends
  `ANTIGRAVITY_GOAL_STOP_MESSAGE` (agy's documented way to cancel). agy's goal
  prompt makes the model end with `<!-- GOAL_COMPLETE -->` or
  `<!-- GOAL_CANCELLED -->`; at each turn end DAEX reads the turn's reply for
  them (`antigravityGoalOutcome`) and marks the goal reached or drops it. A
  typed `/goal clear` is still sent as is, and agy reads it as a goal named
  "clear".

### Modes

| DAEX permission | `agy acp` mode |
|---|---|
| Plan | `plan` |
| Ask | `default` |
| Accept edits | `accept-edits` |
| Auto | `auto` (not for Gemini Enterprise accounts, which stay `default`) |
| Full access | `default`, with DAEX answering every request (`hostAnswersFullAccess`) |

A new ACP session opens in `default` (1.5.19, also with Auto saved in agy's
`/config`), and DAEX sets the chat's mode on every session it opens.

Only Auto runs commands in agy's terminal sandbox, and only then does
`run_command` have a `BypassSandbox` option (checked live in all four modes,
1.5.32). The sandbox opens the workspace folders only. A lane that is a linked
worktree keeps its Git data in the main checkout, so git in the sandbox fails
with `not a git repository`, and agy runs it a second time outside. DAEX's lane
guidance tells agy to run everyday git commands outside on the first try, and to
ask the person before a command that changes Git settings or hooks
(`antigravityWorktreeGitGuidance`). Auto's own review does not stop such a
command, and the setting applies to the main checkout and every lane.

Do not add the main checkout's `.git` as an `additionalDirectories` folder. agy
write-protects `hooks`, `config` and `info` only in a workspace folder's own
`.git`. With the shared one added, a command in the sandbox can write all three,
and the next git command outside the sandbox runs what they name.

### Subagents

`invoke_subagent` returns at once; the child runs in agy's process with its
own log. What comes over ACP (verified 1.5.19, Windows):

- The turn stays open until its non-daemon subagents and background commands
  finish (1.5.15). The subagent's result goes to agy as a message, and agy's
  reply streams in the same turn.
- A subagent's own steps never come over ACP. Its tool calls that need approval
  do, on the parent's session, with a `<childId>:<callId>` tool call id, and so
  does their `session/request_permission` (with the parent's `sessionId`), so
  they show as rows and cards in the running turn, under the parent chat's
  permission policy (rechecked 1.5.20).
- Refusing a subagent's call, with "deny" or a `cancelled` answer, makes agy
  cancel that whole subagent at once (`CancelCascadeInvocation`, 1.5.20). It
  never reports back.
- The main agent's permission question waits without a limit. A subagent's runs
  out after 60 seconds (1.6.4): agy sends no cancel, only a `tool_call_update`
  for that id that goes to `failed`, with "timed out waiting for user response".
  The subagent goes on, and a later answer is ignored without an error.
  `antigravityChildQuestions` reads that frame, and the card says "Timed out"
  ([agent cards](agent-cards.md#a-question-its-agent-stops-waiting-on)).
- A subagent's card carries its name while the turn is still open: DAEX reads
  the launch from the parent's log (`backgroundWork.subagentName`).
- Work after a turn (a daemon command, `IsDaemon`, that wakes agy when it
  finishes) comes over ACP as it happens (1.5.10): the tool's update and agy's
  reply, outside any turn.

So DAEX reads the logs for subagent cards only (`dialect.backgroundWork`,
`antigravityChildWork.ts`):

- At turn end, each launch in the new steps becomes a subagent card (child id in
  the launch's result), and a child that already reported settles its card
  once its own log is done: it ends on a finished reply, or stays unchanged for
  one poll (30 s at most), since agy can write the child's closing reply just
  after its result. A subagent the turn waited for shows its card already
  finished. The card is
  titled with the launch's `Role` ("Secret Word Reader"); its prompt stays on
  the parent's `invoke_subagent` row.
- While a child is open (and for 90 s after one settles), a 2 s poll reads the
  child's log for progress and the parent's for its result and any later
  launch, skipping unchanged files. agy's own replies and tool calls are never
  read from the log, since ACP already carried them.
- An open child keeps the chat from idling out. A child agy stopped is
  reported stopped from its log: at once when it ends on a refused call
  (status 7 with "user denied permission" in `error_details`, then any
  cancelled siblings), saying which call was refused; after 10 s unchanged
  when it ends on cancelled calls with no refusal. A child silent for 30 min,
  or every open child when agy exits, is reported stopped too. agy settles a
  step in place, so the poll reads a child again from its first step that was
  still running or waiting for approval.
- A card's transcript is the child's own log (`dialect.storedSubagentTranscript`,
  `antigravitySubagentTranscript.ts`): the parent's task and later messages,
  its thinking, replies, tool calls and results (a tool still running shows
  its call only). It is read from the file on the chat's machine each time
  the drawer asks, so it is the same while the child runs, after it ended, and
  with agy's process closed. Only a child conversation's log is served (step 0
  is a parent message `101`, or `trajectory_metadata_blob` carries parent
  linkage via `parent_conversation_id` / `source_metadata`, as for `run_workflow`
  agents); the newest steps up to 4 MB are read, and a longer log says its start
  is cut.
- **Silent model stream.** agy gives up on a model stream after 5 silent
  minutes and tries again within seconds, up to three times. Nothing of it
  comes over ACP; each failed try is an error step in the conversation's own
  log ("API error (attempt 1): … stream idle timeout (5m0s)…", 1.5.32).
  `quietEvidence` reads that step (`readAntigravityRetry`) and the newest step
  of each helper when the quiet watch fires, so the quiet card says "Antigravity
  is retrying" only when agy's log does: a failed try of this turn, with no
  words after it. DAEX retries nothing itself.
- **Dynamic workflows (`run_workflow`).** `antigravityWorkflowWork.ts` reads
  `run_workflow` `CortexStepGeneric` (`step_type` 132) steps from the parent
  conversation log (waking its 2 s poll during an open turn as soon as ACP
  emits a `run_workflow` tool call, and continuing after the turn for
  background workflows). It extracts named phases (`### <Phase>`), logs, and
  linked child `AgentRef`s from `StepRenderInfo` (`140.2.3`) plus structured
  `Logs:` lines (`140.2.1` and `101` task notifications), polls each child's own
  `.db` for live tool activity, token usage (`5.9`), duration, and `finish`
  outcomes, and projects them onto DAEX's shared `local_workflow` +
  `AgentChatWorkflowProgress` contract (`ChatWorkflowActiveCard.tsx`,
  `SubagentWorkflowRunView.tsx`, and `WorkflowScriptRow.tsx` for inline Python
  scripts). Active workflows and their running children count toward
  `hasOpenWork()` / `runningCount()`, protecting the chat from idle close.
- A daemon command still running when the turn ends (its `run_command` step
  left at status 2, flipped to 3 in place when it ends, verified 1.5.19) also
  keeps the chat from idling out: the idle close sends `session/close`, which
  cancels the command (status 6) and loses its wake-up. While one runs, the
  poll re-reads only that step's status when the parent's log changed; its
  output and the reply it wakes still come only over ACP. One still running
  after 3 h (`SESSION_STALE_AFTER_MS`, the stale bar) is let go, so a dev
  server left up does not hold agy's process forever.
- **Swarm (`/swarm`) & nested subagents (`/boost`, `/teamwork`):**
  `antigravityChildWork.ts` also watches
  `<cliDir>/brain/<sessionId>/.system_generated/swarm/members.json` (read-only)
  for native `/swarm` workers, surfacing each non-coordinator worker as a
  subagent card (`@<name>`, `agentType: "swarm"`) with full transcripts
  authorized via `parentSessionId` in `antigravitySubagentTranscript.ts`.
  - **Whether a worker works comes from its own log, not from the roster.** agy
    keeps `phase: "RUNNING"` on a worker parked in `swarm_wait` (seen 1.5.32).
    `antigravitySwarmWorkerState` is the one rule, for the cards, the counts,
    keep-awake and the Team panel: a log that ends in `swarm_wait` or a closing
    reply waits; one that ends mid-work works only when its newest step is from
    this process and under 30 min old (3 hours inside a tool, which can be a long
    command). While the chat's agent runs, the Team
    panel asks it (`swarmWorkerState`), which also leaves out the time the
    computer slept. The roster only says who is on the swarm
    and who was taken off (and `wake_mode` while a worker has no log yet).
  - Working workers keep `hasOpenWork()` true, so DAEX never idle-kills an
    active swarm; parked ones show as standing by and hold nothing open.
  - Steps written before this process opened are history: they are never fresh
    activity (a step's own time counts, `5.6.1`), and a roster found at open is
    watched without a word. A worker that goes back to work gets a
    `subagent_started` with `resumed: true`.
  - A worker's board notices in the coordinator's inbox (`101`) settle nothing.

  `readChild` also discovers nested `invoke_subagent`
  grandchildren (bounded to depth 4 / 64 children) so `/boost` and `/teamwork`
  nested workers appear as live subagent cards.
- `steps.status`: 3 done, 6 cancelled (also a command stopped by
  `session/cancel`), 12 interrupted (read as cancelled), 7 failed/denied
  (a refusal names itself in `error_details`), 9 awaiting approval, else
  running.

### Swarm (team board)

`agy acp` carries nothing of a `/swarm`. agy keeps the whole swarm in the
coordinator's conversation folder, and its own Swarm UI (the `swarm_board`
sidecar) reads the same files (verified 1.5.22 and 1.5.27):
`<cliDir>/brain/<coordinator id>/.system_generated/swarm/`.

- `board.jsonl`: one `{seq, agent, text, time, channel?, control?}` per line,
  append-only. `time` is local `YYYY-MM-DD HH:MM:SS`. An empty or absent
  `channel` is main. A line with `control` is a channel change, not a post.
- `members.json`: `{title, members: {name: {conversation_id, model, role,
  wake_mode, wait_since, last_read_seq, killed, ...}}}`. The coordinator is a
  member (role `coordinator`, its id is the chat's).
- `plan.json` (optional): `{goal: {title, line}, tasks: {name: text},
  threads: [{id, title, goal, tasks}]}`.

`chat.getTeamBoard` reads these on the chat's machine
(`antigravitySwarmBoard.ts`). The first read returns the newest 256 KB of the
board; each later read passes the cursor back and gets only the bytes the board
gained (`teamBoard/teamBoardTail.ts`). A member is retired when `killed` (or a
remote board's `desired_state`/`phase` says KILLED). Otherwise the rule the
cards use decides (`antigravitySwarmWorkerState`, above).
Mentions follow agy's `board/mentions.go`. A plan task counts as done once its
owner posted agy's `[done]` tag on the board; the reader keeps who posted it per
board file, read on from where it stopped, so a `[done]` older than the posts a
view holds still counts. A retired owner alone does not make a task done. The
cursor holds a hash of the team it was read for (no team name, so the redaction
of outgoing text never changes it) and, per feed, the byte offset and a hash of
the file's first line. A cursor from another team is ignored and the new team is
read fresh; a board rewritten since the last read (shorter, or with another
first line) is read fresh with `reset`. A Claude team's post names its
recipient and every member its text names with `@`, as on agy's board.

The desktop reads only while the team board or the chat actions pane is open,
every 2 s; the iPhone reads only while its board is on screen. On the web client, a chat whose computer runs a DAEX with no
`chat.getTeamBoard` shows a line asking for an update there instead of the board. A worker's
transcript opens through `chat.getSubagentTranscript`: an id on the chat's swarm
roster is checked first, and the dialect reads the worker's log once it finds
the worker on the coordinator's roster (`readAntigravitySwarmRoster`). The coordinator's
`[Open the Swarm UI](sidecar://swarm/swarm_board/...)` link opens DAEX's board,
on desktop, web and iPhone. The call that starts the team (agy's
`manage_swarm`, Claude's `TeamCreate`, or a Claude `Agent` call with a
`team_name`) gets one "Open team board" card in the transcript
(`teamBoardModel.readTeamStart`); on iPhone, the first such call's tool
card has the button (`workTeamStartProvider`). Every way in is hidden where no
board can be read: a chat whose API has no `getTeamBoard` (personal, scout and
shared-lane chats; `TeamBoardAvailableContext` on desktop) and, on iPhone, a
host that does not serve `chat.getTeamBoard` (`workTeamBoardServed`).
"Open in Antigravity CLI" starts `agy --conversation <coordinator id>` in a
lane terminal, where the person can message one worker (`@worker ...`).

The same board shows a Claude agent team (`teamBoard/claudeTeamBoard.ts`):
teammates' transcripts and `.meta.json` files under the lead session's
`subagents/` folder, `teams/<team>/config.json` for the live roster, and
`tasks/<team>/` for the task list. Each `SendMessage` call is a post. A
team's `config.json` counts as its live roster only when its `leadSessionId`
is this chat's Claude session: Claude Code leaves old team folders behind, and
a name can repeat. The lead's transcript holds every team the chat ran, so its
messages from before the newest team's first teammate joined are left out.

### Session log

`antigravitySessionLog.ts` reads the `.db` read-only (`busy_timeout` 50 ms,
payloads ≤ 256 KB) and never throws. The protobuf fields it reads are listed in
its header; `trajectory_metadata_blob` holds the workspace, creation time and an
ACP client's system prompt.

### Saved conversations

agy keeps every conversation in `conversations/`, each one's artifacts in
`brain/<id>/`, and (1.5.20) the backups `agy conversations compact` makes in
`conversations_precompact/`. Settings › Health › "Provider history on this
machine" measures those three folders. agy manages them: `agy conversations
clean` deletes old ones and `compact` shrinks idle ones.

### Import

The importer lists conversations as "Antigravity" by recorded workspace (none →
only in an unscoped import). It skips subagents and conversations a DAEX chat
opened (DAEX system prompt, or a live chat's `acpSessionId`). agy writes its
index late, so the importer orders by each conversation file's own time and does
not trust the index's step count. CLI continue runs
`agy --conversation <id>`; agy has no fork, so no CLI copy. Chat copy replays
into a new DAEX chat. Chat continue opens the same conversation with ACP
`session/resume` (checked with a conversation from agy 1.6.2 in the 1.5.32 pin).
The model and thinking level come from the last `gen_metadata` row: field 3.28
is the full id, such as `gemini-4-neon-high`.

## Terminals

The `antigravity` profile runs the TUI from the same pin. DAEX adds
`--add-dir <lane skill shim>` for its bundled skills (`pty/cliNativeSkills.ts`)
and `AGY_CLI_OSC7501=on`, so agy reports its turn state over OSC 7501 without
the support probe DAEX's PTY cannot answer (`antigravityOscTurnSignal`; the
person's own value wins). `AGY_CLI_OSC7501_MESSAGES=brief` keeps those reports
short: since 1.6.1 each one also carries the conversation title. `--no-server`
keeps the terminal in its own process whatever agy's `Shared Server` setting
(1.6.0) says. Permission →
`--mode plan|accept-edits|auto` or `--dangerously-skip-permissions`. Ask
(Default) has no `--mode` value (`--mode default` is ignored with a warning),
and since 1.5.7 a TUI with no saved mode starts in Auto, so DAEX passes
`--settings '{"agentMode":""}'`, the session-only overlay of what `/config`
saves for Default. Verified on 1.5.19: with it the TUI asks before running a
command (without it, the same command runs and the status line says "auto");
edits inside the workspace go through, as in 1.5.6's Default; the overlay
merges over the user's own `settings.json` (their `toolPermission` stays); and
it holds on a resumed conversation that was in Auto. Model and effort →
`--model <id>` (the model option's id, `gemini-3.8-flash`) and `--effort`,
which is sent only when the model's row lists that level: agy drops a model
given an effort it does not take (any effort on an Orchestrator, `xhigh` on
Gemini 4 Carbon) and runs the account's default instead (1.5.6 and 1.5.19). With
no row for the model yet, the effort goes as chosen. Every start logs "failed to apply
model override: … not recognized" for any id, full ids included: agy tries
before its model list has loaded, then applies the model (the status line and
the later "Propagating selected model override" line show it); the line is
harmless. Prompt → `-i`. Resume is `--conversation <id>`
when known (read from the TUI's exit line by `terminalSessionSignals.ts`), else
`--continue`. There is no default resume line (`agy -c` may pick a chat's
conversation). The TUI rejects `--disable-telemetry`. On a machine where
agy's onboarding never finished (`~/.gemini/antigravity-cli/cache/onboarding.json`,
not `settings.json`), the TUI opens on its wizard before DAEX's first prompt.
Signed out, 1.5.20 shows sign-in first ("Welcome to the Antigravity CLI. You
are currently not signed in." / "Select login method:", captured on a fresh
DAEX Cloud computer); DAEX's sign-in gate keeps a signed-out agy from starting,
never answers that screen, and never types a message into it. After sign-in
come the theme, then the terms with the data-use consent, which agy saves with
the account. No flag, `--settings` key or variable skips them, and DAEX never
answers them: Google's terms are the person's to accept, so DAEX types
nothing into the wizard (not the theme either). While it shows, the Work row
says "Antigravity needs you to accept Google's terms once on this computer",
a first message waits (however long the wizard takes) and goes in once agy's
prompt opens, and a message sent meanwhile is refused untyped
(`runStep` in `pty/launchDialogAnswerer.ts`). It happens once per computer and
Google account (agy saves the answer with the account). DAEX still answers
agy's folder-trust dialog ("Yes, I trust this folder"), a safety prompt it
cannot pre-trust, also when it follows the wizard. The sign-in and color
scheme screens are captured; the terms layout is not. In a plain shell only
`agy` is swapped for the pinned binary (`antigravity` is also the editor's
launcher).

## Sign-in

Settings › Providers › Antigravity (also the chat sign-in card and first-run
rail), on the machine the page shows. Actions `ai.antigravitySignInStatus`,
`…Start`, `…Complete`, `…Cancel` are remote-reachable; preload takes `pin` via
`callPinnedOrBoundRuntimeActionOr`; the panel passes
`useSettingsMachineScope().pin`. Every method ends by opening the probe session,
which proves the login; a flow times out after 5 min. The panel lists the
methods as rows (`providers/SignInMethodRows.tsx`), Google account first; a
method this screen or machine cannot finish stays, dimmed, with the reason.

| Method | What DAEX does |
|---|---|
| Google account on local Desktop (`oauth-personal`, default) | `agy login` opens the browser and receives the loopback callback on that computer. If the browser or callback fails, the person can retry with a pasted code. |
| Google account on another computer, hosted Web, iOS or DAEX Cloud | The target runs `agy acp --login` (`url_paste` on Cloud). Open the Google link, then paste the code from `https://antigravity.google/oauth-callback` or the callback URL. DAEX validates the link and the pasted value before sending the code to agy. |
| Gemini Enterprise (`oauth-business`) | Older machines can still offer this method. Version 1.5.30 no longer advertises it. DAEX keeps the recorded account and requires an explicit choice to change methods. Enterprise access through Google sign-in remains unverified. |
| Gemini API key (`gemini-api-key`) | `GEMINI_API_KEY` from DAEX's key store (slot `antigravity-gemini`), passed only for this method. agy's `modelProvider: "gemini"` setting outranks `auth.type`, so DAEX reads it as this method. |
| Optional Gemini API key on DAEX Cloud | Select the key for a chat or enable it as the default for new Cloud chats. DAEX runs those chats with a private `--gemini-dir` and supplies `GEMINI_API_KEY` from the store. Usage is billed to the Gemini API account. |
| Agent Platform (`agent-platform`) | `GOOGLE_API_KEY` (slot `antigravity-agent-platform`), or ADC variables plus a project and location kept in `<ADE_HOME>/providers/antigravity.json`. |

The link, `state`, code and tokens are never logged.

### Where the login lives

- Each computer keeps its own Google login. DAEX never copies it into the
  account vault or to another computer. Explicit sign-out on that computer
  removes the local login. Cancelling a sign-in leaves existing logins alone.
- agy uses the OS keyring (service `gemini`, user `antigravity-unified` or
  `antigravity`) or a file under `~/.gemini/antigravity-cli/` on headless
  hosts. DAEX checks both item names without requesting their contents.
  An explicit sign-out removes both copies on that computer. DAEX recognizes
  `antigravity-oauth-token` and `antigravity-oauth-token-unified`.
- agy's `settings.json` takes precedence over `cache/acp-auth-state.json`.
  A Google sign-in switches a stale key method to `oauth-personal`
  (`pointAntigravitySettingsAtGoogle`). An explicit `modelProvider: "gemini"`
  takes precedence and must be changed by the person. If either setting
  selects Gemini on a Cloud computer, a terminal or a chat without its own
  key binding stops before launch. This also applies when resuming a chat.

### Status and account identity

`inspectAntigravityCredentials` checks settings and the local login without
starting agy. For Google or Enterprise it checks the token files, then keyring
attributes only (`security find-generic-password` without `-w`, `cmdkey /list`,
or Secret Service via `gdbus`). A locked or unreadable store leaves the status
unknown. For key methods it checks the key store or environment and the Agent
Platform project and location. The ACP auth probe needs an installed pin.

For quota attribution, `antigravityLiveQuota.ts` uses the file login's email
or asks the pinned CLI for the keyring login's address with
`agy login --status` (`antigravityStatusEmail.ts`). DAEX never reads the
keyring secret. An unidentified reading stays local to that computer.

## Surfaces

Settings descriptor and logo, model picker, `daex chat models --provider
antigravity`, terminals and CLI sessions (`start_cli_session` provider
`antigravity`), web client, iOS (`WorkModelCatalog.swift`, provider
label/color, CLI launches).
