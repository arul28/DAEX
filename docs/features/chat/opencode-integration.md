# OpenCode integration

How DAEX drives OpenCode 2.0 in chat: servers, data home, turns, steering,
permissions, subagents and background shells. Read before changing
`apps/desktop/src/main/services/opencode/**`, the OpenCode block of
`agentChatService.ts`, or `openCodeEventMapper.ts`.

DAEX pins `@opencode/cli` and `@opencode/client` at **2.7.0** exactly
(`apps/desktop/package.json`, `apps/ade-cli/package.json`). There is no 1.x
path.

## 2.6.7 to 2.7.0 (2026-12-29)

Checked against the [release notes](https://github.com/anomalyco/opencode/releases/tag/v2.7.0),
tagged source and published packages.

- **Code Mode can call the shared server.** DAEX denies `opencode_api` on
  every agent and session, including Full access and `config-toml`. This covers
  every `opencode://` method and route. A server `tool.use` policy also denies
  `opencode_api:*` for older children that copied their parent's rules before
  the upgrade. Changing the parent's rules leaves those copies in place.
- **Session and worktree tools now check permissions when called.** The
  existing session denies stay. Creating a worktree now checks `edit` on the
  project root. The lane guard denies `edit` on `.` and on parent directories
  (`..`, `../..`, and so on) when the session starts below the root.
  Full access retains its worktree permissions.
- **Web requests use Code Mode `fetch()`.** The standalone `webfetch` tool
  is gone. HTTP requests still check the `webfetch` permission, and the
  built-in `explore` agent now allows `execute`. DAEX keeps the configured
  web and shell approval rules. Live and stored tool results get their
  sources from completed `fetch` entries in `execute`'s `metadata.toolCalls`.
- **OpenCode protects its Console plugin from removal.** The
  [built-in plugin guard](https://github.com/anomalyco/opencode/blob/v2.7.0/packages/core/src/plugin/internal.ts#L310-L312)
  ignores `-opencode.provider.opencode`. DAEX denies new native Zen and Go
  connections with `integration.connect` and supplies only the launch preset
  for these providers, including `settings.apiKey: "public"` for Zen Free.
  A [saved connection can refresh at startup](https://github.com/anomalyco/opencode/blob/v2.7.0/packages/core/src/plugin/provider/opencode.ts#L239-L250)
  and take precedence over that key. The runtime must keep legacy Console
  credentials out of the server's active store before launch.
- **Paid chats keep their history.** A native Zen or Go chat without a valid
  payer stays readable. The host blocks sends until the user confirms a
  Console key for the saved model and plan. Reconnect checks the original
  session without prompting the model. A missing session requires a separate
  fork decision. A failed lookup can be retried. Neither action sends a turn.
- **Subagents wait for background work before reporting.** A shell marked
  `persistent: true` can keep running. Compaction keeps track of children
  and active jobs. The client events DAEX uses are unchanged.
- **OpenCode normalizes Git project IDs** for some remote URLs and moves
  associated sessions and saved permissions automatically. DAEX uses its
  existing isolated OpenCode store.

## 2.5.1 to 2.6.7 (2026-12-26)

Checked on the real 2.6.7 server with local stand-ins for opencode.ai and for a
model server, unless a line says otherwise.

- **Removing an opencode.ai login can revoke it** at `<server>/auth/oauth/revoke`
  (2.6.0). DAEX keeps retired logins out of the server's active integrations
  [without removing them](#accounts-and-cloud-logins).
  OpenCode finds the revoke only once the location of its own config folder has
  loaded, so a check must load that location first or it proves nothing.
- **`opencode.session.create` and `opencode.session.prompt`** are always on for
  local sessions and ask no permission (2.6.0). DAEX denies them in every mode,
  Full access too; see "Lane guard".
- **Subagents nest two levels** by default, up from one (release notes).
- **`provider.go-active`** is a new typed limit: a free model refused because
  OpenCode Go is active. DAEX shows OpenCode's sentence and does not try another
  free model, which would be refused too.
- **`generate_image` can save svg, heic, heif, avif, bmp and tiff** (source).
- **Kong and LiteLLM are always listed.** Their key form needs an address DAEX
  cannot ask for, so `OPENCODE_UNOFFERED_INTEGRATION_IDS` hides both. One set up
  in OpenCode's own config is still listed.
- **`/api/event` is gzipped** when the client asks, and Node's fetch does
  (2.6.4). Each frame is flushed: a streamed word reached DAEX's listener 2 to
  24 ms after the model server sent it.
- **The store migrates one way** on first start. A chat 2.5.1 wrote opened and
  continued on 2.6.7, and 2.5.1 then opened and continued the migrated store.
- **Shell commands run non-interactive** (`GIT_TERMINAL_PROMPT=0`, `PAGER=cat`,
  `NO_COLOR=1` and more), over any value DAEX sets. A foreground command moves
  to the background after 10 minutes (source); DAEX's tracker follows it.
- **Smaller context windows** (release notes): Claude models stop at 432,000
  tokens and OpenAI models at their first higher price step, so the context
  meter shows less and compaction comes earlier. DAEX keeps these caps.

## 2.4.2 to 2.4.3 (2026-11-29)

A patch release; no DAEX change. Checked against the packages: the
`@opencode/client` promise API DAEX imports only grew (new experimental
`space.*` writes, sync and events, a browser tunnel), the event list is a
superset (`experimental.space.updated` / `deleted` / `resync` added), and only
the unused experimental machine list changed shape (`status` union in place of
`online` / `paired`). `opencode serve --hostname --port` is unchanged, and the
Windows package still ships one `opencode.exe`. Fixes that reach DAEX: native
PTY cleanup on shell exit, `read` returns whole lines, `grep` caps output at
50 KB, MCP OAuth and pooled MCP connections, an ACP batch, and nested
permission metadata serialization. Request bodies OpenCode sends to its own
endpoints are now gzipped (the client sends DAEX's local calls as before).
Facts below marked "2.4.2" were checked on 2.4.2 and not re-measured.

## What changed from 2.0.29 to 2.4.2

- **The catalog loads after the server answers.** Right after a start the
  model, provider and integration lists hold only what has loaded (10 of 88
  models on 2.4.2), and `integration.list` no longer waits (2.2.7).
  `plugin.list` stays empty until the plugins, the built-in providers among
  them, have settled. `waitForOpenCodeCatalog` (`openCodeServer.ts`) waits for
  that, bounded at 10 s, before a server is handed out, before a sign-in reads
  its methods, and in the inventory probe. A probe that had to wait also lists
  again until two lists in a row agree (the first models.dev refresh lands
  about half a second later), and a list that never settles is not persisted.
- **Assistant parts are rows.** 2.4.0 stores each assistant part in
  `session_part` (`message_id`, `ordinal`, `type`, `call_id`, `data`) and leaves
  the message's `content` empty. DAEX's direct store reader
  (`externalSessions/openCodeStore.ts`) puts the rows back in ordinal order, as
  OpenCode does; a 2.0 store has no such table and reads unchanged. A 2.0.x
  binary opening a store 2.4 wrote sees those messages as empty.
- **Experimental client methods moved.** `session.wait`, instruction entries,
  export and import are called through `client.experimental.session.*`; the
  top-level names are deprecated aliases (same HTTP routes).
- **Subagents always run in the background** (2.3.0). The call returns at once
  with the child's session id, and each time the child goes idle the parent
  gets a `<background-result>` wake, which DAEX shows as a turn with no user
  message. A follow-up to an existing child passes its `sessionID` and starts
  no new session.
- **Shells on Windows run under `opencode-pty.exe`**, an unsigned helper 2.4.2
  extracts to `XDG_CACHE_HOME/opencode/bin/opencode-pty/<version>/`. The pid
  OpenCode reports is the shell's, so DAEX's tree kill still works, and the
  helper exits with the server.
- **`claude-agent`** (2.2.3) starts Claude Code on the same computer.
  OpenCode's `external` method `claude-login` uses that computer's
  `claude auth login`. `openCodeCloudReadiness.ts` checks
  that login on each machine (`.credentials.json`
  or the `oauthAccount` Claude records on macOS). The server env points
  `OPENCODE_CLAUDE_PATH` at DAEX's pinned Claude Code unless one is set. Its
  model rows keep the names OpenCode reports (Claude Code's own); only the
  `anthropic` provider's rows are renamed to DAEX's catalog names. DAEX's
  Claude settings (history, worktrees) do not reach these runs: OpenCode
  starts that Claude itself.
- **Retries** carry the provider's wait as `error.retryAfterMs` (2.1.2); the
  retry line uses it when present. A typed usage limit (`provider.free-limit`,
  `go-limit`, ...) keeps it too (`openCodeUsageLimit`), and the chat's
  auto-continue arms at that time.

## Source file map

| Path | Role |
|---|---|
| `apps/desktop/src/main/services/opencode/openCodeServer.ts` | `opencode serve` per profile: password auth, owned data home, config file, shared event stream and reconnect, idle shutdown, launch diagnostics. |
| `apps/desktop/src/main/services/opencode/openCodeServerOrphans.ts` | Orphan recovery (process listing incl. Windows, on-disk registry, stale config files). |
| `apps/desktop/src/main/services/opencode/openCodeConfig.ts` | Generated 2.0 config: providers, the `ade-plan` / `ade-edit` / `ade-full-auto` / `ade-helper` agents, MCP servers, skills, lane guard rules; profile selection (`sharedOpenCodeProfileFor`, `PERSONAL_OPENCODE_PROFILE`). |
| `apps/desktop/src/main/services/opencode/openCodeSession.ts` | Create/resume a session, instruction entry and shell env, personal-store guard, one-shot helper prompt. |
| `apps/desktop/src/main/services/chat/openCodeEventMapper.ts` | Pure mapping of execution events and stored messages to DAEX chat events. |
| `apps/desktop/src/main/services/chat/agentChatService.ts` (`startOpenCodeSessionRuntime`) | Chat runtime: session listener, turns, inbox rows, permission asks, forms, child sessions, reconnect reconciliation, server exit. |
| `apps/desktop/src/main/services/chat/openCodeBackgroundShells.ts` | Background shell tracker, one per runtime. |
| `apps/desktop/src/main/services/chat/openCodeTurnUsage.ts` | Turn usage and cost from step tokens. |
| `apps/desktop/src/main/services/opencode/openCodeAuthService.ts`, `openCodeInventory.ts` | Provider login via 2.0 integrations; model list with a disk cache. |
| `apps/desktop/src/main/services/opencode/openCodeAccounts.ts`, `openCodeCredentials.ts`, `openCodeCloudReadiness.ts` | Local accounts, redacted credential summaries and profile readiness on the selected computer. |
| `apps/desktop/src/main/services/opencode/openCodeAccountGuard.ts`, `openCodeLaunchBinding.ts` | Block conflicting account changes and check the active account or selected Console key at launch. |
| `apps/desktop/src/main/services/opencode/openCodeChatRecovery.ts` | Derive the recovery state of a paid chat and validate the model, action and previous key revision on reconnect or fork. |
| `apps/desktop/src/renderer/components/settings/OpenCodeProviderDetailModal.tsx`, `providers/opencode/` | Plans, Console key status, provider accounts and sign-in methods on desktop and web. |
| `apps/ios/ADE/Views/Settings/SettingsOpenCodeAccounts.swift` | Plans and per-computer accounts on iPhone. |

## Gotchas

- A model change starts a fresh OpenCode session with DAEX's reconstruction
  context.
- `session.wait`, instruction entries, export/import and `generate` are
  experimental upstream (`client.experimental.*` since 2.2.1); DAEX relies on
  events, not `wait`.
- Upstream issue [#49765](https://github.com/anomalyco/opencode/issues/49765):
  a subagent ignores its agent's configured model.
- An attached terminal TUI gets `OPENCODE_SERVER_PASSWORD` in its PTY env, and a
  wrapping shell keeps it after the TUI exits. Accepted: the server listens on
  127.0.0.1 only.
- The host advertises `openCodeInboxSteer` in `hello_ok.features`; iOS offers
  "send during turn" only when present. The desktop renderer does not check it;
  an older remote brain rejects inline and queue still works.

## Servers and profiles

- A **profile** is a set of chats that can share one config. Ordinary lane
  chats, inventory, auth and one-shot tasks use the shared profile for the
  project's OpenCode settings (`sharedOpenCodeProfileFor`). Projects with equal
  settings share a server. Personal chats use `shared:personal` (no DAEX
  skills). A chat that needs its own config (own MCP servers, harness preset
  provider, strict MCP) gets a profile keyed by that content.
- One `opencode serve --hostname=127.0.0.1` per profile. Idle shutdown: shared
  10 min, per-chat 1 min (`SHARED_SERVER_IDLE_MS`, `PROFILE_SERVER_IDLE_MS`).
  A shared server used only for one-off work, such as reading a terminal
  session or checking inventory on DAEX Cloud, stops after 30 s
  (`oneOff`, `ONE_OFF_SERVER_IDLE_MS`).
  Electron main and `daex serve` stop every server on exit.
- A chat's own profile holds a DAEX Free Models relay key or the chat's DAEX
  tool-server addresses, which end with its runtime. No later turn can match
  that profile, so the runtime's teardown stops the server at once
  (`stopServerOnClose`, `release({ stopIfUnused })`). A turn, a background
  command or a subagent still running at teardown keeps the 1 min window, so
  the interrupt and the kills reach the server.
- The ADE Cloud rest save exports each OpenCode chat's history just before
  the computer rests. Each export releases the shared server with
  `stopIfUnused` (`withOpenCodeClient`), so the last export stops it unless a
  chat or terminal still holds it. Otherwise it sleeps in memory, slows the
  next wake, and serves no chat. A scout adoption's export does the same.
- `OPENCODE_SERVER_PASSWORD` is random per start; the client sends Basic auth
  (user `opencode`). DAEX never uses `serve --service`.
- Config is a file named by `OPENCODE_CONFIG`
  (`<runtime root>/config-ade/<profile>.<pid>.<uuid>.json`), atomic, user-only.
  It holds provider keys, so it is deleted with its server (close, exit, failed
  launch, orphan recovery). OpenCode hot-reloads it. It layers over the user's
  global config; an isolated profile points `XDG_CONFIG_HOME` at an empty dir and
  sets `OPENCODE_DISABLE_PROJECT_CONFIG=1`.
- The config sets `automations: false`: DAEX has its own automations and stops
  its OpenCode servers when idle, so OpenCode's own (2.4+) would miss their
  runs. 2.0.29 ignores the key.
- One `/api/event` subscription per server fans out to every session while at
  least one listener is attached, and stops once all listeners detach. 2.0
  streams do not replay, so the loop resubscribes with backoff and tells
  listeners about the gap; a chat reconciles with `session.active` /
  `session.get`. A 45 s silence watchdog reconnects a stalled stream and raises
  one Sentry warning after 3 consecutive stalls with active listeners.

## Data home and credentials

- Servers use DAEX's owned data home under `<ADE_HOME>/opencode-runtime/xdg-v1`.
  OpenCode 2.0 migrates any v1 store it opens in place, so DAEX never starts it
  on the user's personal store. A chat whose session exists only in the
  personal store is readable but cannot take turns
  (`OpenCodeSessionInPersonalStoreError`).
- 2.0 keeps no event log, so DAEX runs no pruning.
- DAEX API keys go in the generated config. Third-party OAuth goes through the 2.0
  integration flow in `auto` mode (browser page or device code). `startOAuth`
  waits for the location's plugins (`waitForOpenCodeCatalog`), then reads the
  provider from `integration.list`; just after a server start, providers whose
  plugins have not loaded are missing (and `integration.connect.*` reports them
  missing).
- Seven providers' browser sign-ins come back to a localhost port that OpenCode
  opens (`shared/opencodeOAuth.ts` lists them). For another machine the desktop
  app [passes the callback on](../remote-runtime/README.md#provider-sign-ins-on-another-machine);
  DAEX Web and iPhone disable methods that need a local callback and explain why.
- The dialog lists the methods as rows, the suggested one first. Methods that
  OpenCode names "legacy" fold under **Other ways to sign in**; one that is off
  here stays, dimmed, with its reason. Cancel, Escape and closing the dialog stop
  the sign-in on the machine; one that was approved meanwhile still shows as
  signed in.

## Accounts and cloud logins

- **Zen Free** uses the public configuration without a login or key.
  **Go** uses a subscription and **Zen** bills the Console balance per use.
  Both paid options require an explicitly selected OpenCode Console API key.
  One key can cover both. DAEX Free Models use a separate chat relay.
- `openCodeLaunchBinding.ts` checks the model against the current listing
  for Zen (`opencode`) or Go (`opencode-go`). The chat record and terminal
  metadata keep the selection ID, source and key revision. The host checks
  them again on resume. If it cannot resolve that exact connection for the
  computer and model, launch stops. It never falls back to a local login or
  an environment key.
- OpenCode can refresh a saved Console login at startup and give a native
  key priority over a session's key, even on Zen Free. Before starting a server,
  DAEX isolates old Console logins and keys by prefixing their integration ID with
  `daex-retired-` in its own store. This keeps the credential values and
  sessions intact. It never revokes the login or changes a personal store.
  Even before startup, account reads ignore native Console keys. Old OAuth
  rows can supply a reconnect notice (`legacyHouseOAuthProviderIds`) only.
- Other sign-ins stay on the computer. Each integration can have several
  accounts and uses one at a time across projects. `ai.opencodeAccounts`
  lists them on the selected machine. A change that would switch the payer
  is blocked while a chat turn, background helper or tracked terminal uses
  that provider. A resumed chat with a saved account selection requires the
  same account to be active.
- The external methods `google-adc`, `aws-profile`, `azure-cli` and
  `claude-login` depend on that computer's credentials. Listing accounts
  does not copy or activate profiles from another computer.

## Lane guard

Agents make chats the DAEX way (owner's rule), so `OPENCODE_SESSION_TOOL_RULES`
deny `opencode_session_create`, `opencode_session_prompt`,
`opencode_session_interrupt` and `opencode_session_move` on every DAEX agent and
session, **Full access and `config-toml` included**. They reach any session on
the shared server without asking, and DAEX cannot show or stop a session they
start. The `subagent` tool is not one of them. A denied tool leaves the Code Mode
catalog, and a call answers OpenCode's own `Unknown tool 'opencode.session.create'`
(no text of DAEX's fits there, 2.6.7), so the OpenCode prompt names
`daex new chat`, `daex chat message` and `daex lanes create`
(`systemPrompt.ts`). OpenCode's own prompt still recommends `opencode.session.move` for a new worktree.

DAEX owns worktrees, so `OPENCODE_LANE_GUARD_RULES` go last in every mode except
Full access, which is `* allow` plus the session tool rules: they add denies for
`opencode_worktree_create`, `opencode_worktree_list` and `edit` on `.` (stops
`worktree_remove` removing the chat's own lane). 2.4 moved
the session tool to `tools.opencode.session.move` in Code Mode; its permission
name is still `opencode_session_move` (a namespaced tool
is named `<namespace>_<name>`, dots as underscores; 2.4.2 source). The `cd`
tool that changes a session's working directory exists only behind the
`machines` flag, which is off in releases.

## Custom providers

[Account API connections](../onboarding-and-settings/README.md#account-api-connections)
get separate `daex-<uuid>` providers in the generated configuration.
`openCodeApiConnections.ts` includes only models from connections scoped
to this machine with OpenCode enabled. A linked native key requires a fresh
vault read even when the connection is cached. Account model discovery works
on the web through the account directory.

The project endpoint editor uses a separate path.
**Load models** (`keys/ProviderModelsField.tsx`, `ai.loadProviderModels`,
`ai/providerModelList.ts`) lists the models of the provider's server, so nobody
types every name. The page machine's brain asks `<endpoint>/models` and nothing
else: no second path is tried and redirects are refused. A saved key is used
only at the address stored with it (host, path and query); a key that came
through the account has none, so the project's `customProviders` entry counts.
For another address the person types the key. The action is operator-only.
Answers carry model names or one sentence, never the key or the server's text. DAEX does
not use OpenCode's own `discovery` key: 2.6.7 asked a stand-in server nothing
when tested, and other harnesses read the names DAEX saves (`models` on the key, through
`harnessRouteCatalog.ts`). An edit that leaves the key empty writes the project's
entry only, not the key's `models`. The web client cannot ask; names are typed there.

Optional request compression (`settings.encoding`: gzip/zstd) and cache marker
style (`compatibility.cacheFormat`: anthropic/alibaba). Both off by default; an
endpoint that cannot read them rejects every request.

## Turns

- The runtime listens to its session for its whole life. **One OpenCode
  execution is one DAEX turn**: `session.execution.started` opens it (DAEX opens
  its own turn before sending), `succeeded | failed | interrupted` settles it.
- An execution DAEX did not start (a background child woke the parent) becomes a
  turn with no user message.
- Before a prompt, the runtime switches agent and model (with effort/Fast
  variant) only when changed, and updates the instruction entry when context
  changed.
- A prompt admitted but not started within 20 s
  (`OPENCODE_EXECUTION_START_TIMEOUT_MS`) is checked against the server.
- Server exit fails the open turn and tears the runtime down, keeping the
  session pointer; the next send starts a server and reopens it.
- A failed tool call is a failed tool row only; the turn continues, no chat
  `error` card.

## Steering and the queue

`ACTIVE_TURN_DISPATCH_MODES.opencode = ["inline", "queue"]`.

- A send during a turn goes to OpenCode's session inbox: inline =
  `delivery: "steer"` (next step boundary), queue = `delivery: "queue"` (after
  the current reply). Both land inside the running execution.
- The inbox is the source of truth; DAEX rows mirror it until
  `session.inbox.delivered` or `session.inbox.cancelled`. An outcome that
  arrives before the inbox id is held until the id arrives.
- Cancel = `inbox.cancel`; "send now" = `inbox.update(delivery: "steer")`.
  `stop_and_clear` cancels inbox rows then interrupts; `stop_only` keeps them.
- A steer reaches the model only at a step boundary. Subagents run in the
  background since 2.3.0, so a running child no longer holds the parent inside
  one step.

## System prompt and environment

- The agent's `system` text leads the system prompt. DAEX's per-chat context is
  the session instruction entry `ade` (`<context key="ade">`); later changes
  arrive as context messages, keeping the prompt cache stable.
- OpenCode 2.0 reads `AGENTS.md` and skills; no base prompt, no LSP. Since
  2.3.1 it also reads `CLAUDE.md` in any directory that has no `AGENTS.md`, and
  falls back to `~/.claude/CLAUDE.md` when there is no global `AGENTS.md`,
  nested files included. DAEX sets neither of OpenCode's off switches
  (`OPENCODE_DISABLE_CLAUDE_CODE`, `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT`), so an
  OpenCode chat can get the person's own Claude Code instructions.
- `session.environment` sets DAEX's agent env so `daex`/`ade` resolve to the
  chat, lane and workspace.

## Permissions and questions

- Rules are ordered, last match wins, after OpenCode's base policy.
  `ade-full-auto` = `* allow`; `ade-plan` denies edits and asks for shell, and the
  chat service answers a shell ask `once` when the command only reads
  (`shellCommandIsReadOnlyOnPlatform`). It judges the tool call's own `command` and
  `workdir` (from `session.tool.called`), because the ask leaves out every `cd` and
  the `workdir`; a call DAEX did not see, or a host policy, gets a card. `ade-edit` asks for edits and shell; `ade-helper` denies
  all side effects.
- Agent rules do not reach children (a child runs under its own agent), so the
  mode's rules are also set on the session (`openCodeSessionRulesFor`) and
  children inherit them. Config (`config-toml`) uses the user's project and
  global rules alongside the lane guards. Isolated servers cannot read those
  files. Zen Free, paid Zen and Go, pinned native accounts and strict MCP
  therefore require an explicit DAEX mode such as Plan or Edit. This also
  applies to terminal resumes and permission changes in a running chat.
- `permission.asked` (parent or child) becomes an approval card keyed by the
  tool call id; a child ask is attributed to the subagent and marks it blocked.
  The reply goes to `permission.reply` with the asking session and request id.
  OpenCode 2.4.4 added managed approval policies. When `metadata.required`
  is true, even a read-only Plan command needs a fresh answer. DAEX offers
  and reuses chat-wide approvals only when the request includes a nonempty
  `save` list and does not require a fresh answer.
- The `question` tool arrives as `form.created` and maps to the structured
  question card (options → single choice, multiselect → multiple, `custom` →
  free text, boolean → yes/no); the answer goes to `session.form.reply` by
  field `key`. A live turn draws no tool row for the `question` call
  (`openCodeEventMapper.ts`): the card is its only record. History read back
  from OpenCode has no card, so it keeps the row.

## Subagents

- `session.created` with `parentID` starts a child (nested too); the card links
  to the starting tool call. A call with a `sessionID` is a follow-up to that
  child: it creates no session, so DAEX does not hold it for the next new child
  (`rememberOpenCodeSubagentCall`).
- A parent turn's cost includes children's spend since the last turn
  (`takeUnbilledOpenCodeChildCost`). A background child outlives the parent's
  turn; its completion starts a new parent turn.
- Drill-in reads `message.list` and maps each part.

## Background shells

- `shell` with `background: true` returns `metadata: { status: "running",
  shellID }`. The runtime tracks it (`openCodeBackgroundShellStarted`) and
  projects it onto the same `scheduled_work_update {kind: "background_task"}`
  rows as Claude's background commands.
- The end is the server-wide `shell.exited` / `shell.deleted`
  (`openCodeBackgroundShellEnded`); OpenCode then wakes the session. No exit
  code means a signal: reads as stopped. After a stream gap, `shell.list`
  settles shells that ended unseen.
- Live shells and children count as background workload, so the idle sweep and
  runtime budget keep the chat connected.
- Stop (`agentChat.stopTask`) kills the process tree
  (`killOpenCodeShellProcessTree`, `taskkill /T` on Windows) and settles the row
  only once the process is gone (up to 3 s). `stopTask` with a child's session
  id interrupts that child.
- A teardown (close, delete, model/provider switch, shutdown) settles live
  shells and children as stopped at once, kills in the background, and posts a
  notice. Logs: `agent_chat.opencode_runtime_teardown`,
  `agent_chat.opencode_stop_shell_unconfirmed`.

## Fork and handoff

- Local fork: `session.fork`.
- Cross-machine: `session.export` on the source; `session.import`, then
  `session.fork` and `session.move` to the destination lane.
