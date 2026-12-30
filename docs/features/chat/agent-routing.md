# Agent routing, permissions and model registry

Every chat resolves to a provider, a model and a permission mode before a turn
runs. This doc covers how, and where the code lives.

## Source file map

Paths are under `apps/desktop/src/`.

| Path | Role |
|---|---|
| `shared/modelRegistry.ts` | `MODEL_REGISTRY` (`ModelDescriptor` rows), aliases, defaults, resolution helpers, `selectSupportedReasoningEffort`, `shorthandModelNameRefusal`. The model tables live here, not in docs. |
| `shared/model-manifest.json`, `shared/modelManifest.ts`, `main/services/ai/modelManifestService.ts` | Model changes without a release. |
| `shared/connectionCompatibility.ts`, `connectionPreferences.ts`, `connectionRoute.ts` | Endpoint formats, preferences and exact connection IDs. |
| `renderer/components/shared/ModelPicker/pickerConnections.ts`, `renderer/lib/connectionLaunch.ts` | Sources, accounts, keys and the draft’s launch fields. |
| `main/services/chat/sessionConnectionAdmission.ts`, `trackedCliSelection.ts` | Validate new sessions and recheck pinned routes. |
| `main/services/opencode/openCodeApiConnections.ts`, `nativeKeyLinks.ts` | Resolve scoped vault entries and linked native keys on the destination. |
| `shared/chatModelSwitching.ts` | Mid-session model list rules. |
| `shared/permissionLadder.ts` | The four autonomy levels mapped onto every family. |
| `main/services/chat/permissionMapping.ts` | Abstract `AgentChatPermissionMode` → native fields (one way only). |
| `main/services/chat/sessionPermissionControls.ts` | When a provider's own mode and the word disagree: plan wins at create, Droid and Muse plan reads, the word rebuilt after a native-only update. |
| `shared/codexApprovalPolicy.ts` | Which approval policies each Codex interface accepts. |
| `main/services/chat/identitySessionPolicy.ts` | CTO permission pin and lane resolution. |
| `main/services/chat/crossProviderReplayFork.ts`, `claudeReplayOverflowRecovery.ts` | Replays for provider switches and forks (compact, missed turns, budget); Claude overflow retry. |
| `main/services/chat/parkedProviderThreads.ts` | [Kept provider threads](README.md#switching-models-and-providers): what a move keeps, when a move back may resume it. |
| `main/services/chat/chatToolResultLookup.ts` | Stored tool results by row id (the phone's "Show full result") and by transcript sequence (`daex chat read --tool`). |
| `main/services/chat/providerThreadContinuity.ts` | Which provider thread a chat talks to; staged prompt sections. |
| `main/services/chat/sessionTurnHealth.ts` | Durable turn health reducers. |
| `main/services/chat/servedModelMismatch.ts` | `isServedModelMismatch`, `isServedRouteMismatch`. |
| `main/services/shared/providerConfigHomes.ts` | Provider config homes and the config-ownership rule. |
| `main/services/ai/authDetector.ts`, `providerConnectionStatus.ts`, `providerRuntimeHealth.ts` | Credential discovery, connection status, degraded states. |
| `main/services/ai/apiKeyStore.ts`, `main/services/account/accountVaultBridge.ts` | DAEX provider keys, account vault mirror, purge on account change. |
| `main/services/ai/codexExecutable.ts`, `droidExecutable.ts`, `claudeCodeExecutable.ts` | Pinned CLI resolution (never PATH). See [agent tools cache](../onboarding-and-settings/agent-tools-cache.md#resolution-order). |
| `main/services/chat/codexAppServerPool.ts` | Shared `codex app-server` processes. |
| `main/services/chat/cursorSdk*.ts`, `cursorModelSelection.ts`, `cursorModelsDiscovery.ts`, `shared/cursorModes.ts` | Cursor adapter, model params, catalog, modes. |
| `main/services/chat/droidSdk*.ts`, `droidModelsDiscovery.ts` | Droid adapter (forked worker per session) and models. |
| `main/services/chat/piSdk*.ts`, `piSession*.ts`, `main/services/ai/piInstallation.ts`, `piAuthService.ts` | Pi adapter, session store/lease/ownership, install resolution, sign-in. |
| `main/services/chat/museSdkHost.ts`, `museSdkEventMapper.ts`, `museSessionSupport.ts` | Muse adapter. |
| `main/services/chat/openCodeTurnUsage.ts`, `claudeTurnUsage.ts`, `codexSubagentUsage.ts`, `providerUsageAccount.ts` | Turn telemetry per provider. |
| `main/services/ai/providerTaskRunner.ts`, `pinnedCliTaskRunners.ts`, `providerTaskCommon.ts` | One-shot tasks (titles, summaries). |
| `shared/cliLaunch.ts` | Tracked CLI start/resume builders; `LAUNCH_PROFILE_TOOL_TYPE`; Pi tool policies. |

## Gotchas

- **Model discovery changes the registry.** `localModelDiscovery.ts` adds and
  removes descriptors; anything caching the registry must re-read.
- **Cursor discovery is per surface** (`cursorSource`: `"sdk" | "cli" | "all"`).
  Chat uses the SDK (fast); Work CLI drafts use `cursor-agent` (slow). The other
  source is served from last-known-good (`runtimeCatalogCache.ts`).
- **Claude account skills download first.** A claude.ai account syncs skills and
  plugins into `<config>/skills/synced` on its first session, which changes the
  skill list (and prompt cache) of a chat started meanwhile.
  `claudeAccountSkillSync.ts` starts one prompt-less session (max 15 s) when the
  base home has no `.last-complete-round`; chat starts wait at most 5 s
  (`waitForClaudeAccountSkillSync`).
- **Permission mapping is one way.** Changing a native field without the
  abstract one desyncs them.
- **CTO compaction** must re-inject identity and memory
  (`refreshReconstructionContext`).
- **OAuth redirect ports** (`oauthRedirectService.ts`) are ephemeral; a port
  stolen before the callback fails the flow silently.

## Supported providers

`AgentChatProvider` (`shared/types/chat.ts`) lists 13 providers plus an open
string branch for discovered runtimes. User-facing copy names the local Cursor
and Grok surfaces **Grok Build**. Frozen ids stay `cursor`, `grok`,
`cursor-cli`, and `grok-acp`. Grok Build Cloud and Cursor Cloud stay in the
code and stay hidden (`GROK_BUILD_CLOUD_VISIBLE` /
`Brand.grokBuildCloudVisible`). Each provider has two surfaces: **chat** (DAEX
drives an SDK or protocol and gets typed events) and **CLI** (the provider's own
program in a DAEX terminal; profile in `LAUNCH_PROFILE_TOOL_TYPE`). CLI turn
status comes from `main/services/pty/cliTurnSignals.ts` (a barrel over
`pty/turnSignals/*`). Exact sources: Claude Code hooks (`claude-hooks`),
Copilot's HTTP hooks (`copilot-hooks`), Codex OSC 7501 (`codex-osc`),
Antigravity OSC 7501 (`antigravity-osc`, with `AGY_CLI_OSC7501=on`), the
vendor OSC 7501 reports of Droid, Pi, Muse, Qwen, Kimi, Grok and Devin
(`vendor-osc`), and OpenCode's server events (`opencode-events`). Cursor is
`heuristic` (output and quiet time). See
[Exact turn status](../terminals-and-sessions/pty-and-sessions.md#exact-turn-status-for-agent-clis).

| Provider | Chat runtime | Adapter |
|---|---|---|
| `claude` | `@anthropic-ai/claude-agent-sdk` `query()` on DAEX's pinned Claude Code (with [fall-forward](../onboarding-and-settings/agent-tools-cache.md#claude-fall-forward)) | `agentChatService.ts` (inline) |
| `codex` | Pinned `@openai/codex` `codex app-server` (JSON-RPC), shared per launch shape | `agentChatService.ts`, `codexAppServerPool.ts` |
| `cursor` | `@cursor/sdk` in a worker pool; DAEX owns permissions, hooks, system prompt | `cursorSdk*.ts` |
| `droid` | `@factory/droid-sdk` in a forked worker | `droidSdk*.ts` |
| `opencode` | Pinned OpenCode server ([opencode-integration.md](opencode-integration.md)) | `services/opencode/*`, `agentChatService.ts` |
| `pi` | Pinned Pi package loaded as a library in a forked worker | `piSdk*.ts` |
| `muse` | `muse serve` over the Muse Session Protocol (`@muse-code/sdk` framing) | `museSdkHost.ts` |
| `copilot` | `@microsoft/copilot-sdk` on the pinned Copilot runtime ([copilot-sdk-provider.md](copilot-sdk-provider.md)) | `copilotSdk*.ts` |
| `qwen`, `kimi`, `grok`, `devin` | Pinned CLIs on the shared ACP host ([acp-providers-spec.md](acp-providers-spec.md)); Devin Cloud via `devin acp --cloud` | `acpHost/`, `acpHost/acpDialects/` |
| `antigravity` | `agy acp` on the ACP host ([antigravity-provider.md](antigravity-provider.md)) | `acpDialects/antigravity*.ts` |

## Model registry

`MODEL_REGISTRY` rows carry id, aliases, family, auth types, window, efforts,
`serviceTiers` (`"fast"`; `"ultrafast"` from Codex), route and prices. Read
`shared/modelRegistry.ts` for the current Claude and Codex rows and aliases.

- `shorthandModelNameRefusal`: `run_ade_action`, `start_cli_session` and
  `spawn_agent` must name a model by full name, registry id or wire id; short
  and retired names are refused with the name to use. Saved chats, presets and
  automations still resolve aliases.
- `selectSupportedReasoningEffort`: keep a valid explicit effort, then the
  model's default, then a surface fallback, then Medium or the first tier. Every
  launch surface and handoff uses it; iOS mirrors it.
- Picker order is registry order; defaults are not hoisted.
- Codex pickers show only rows the app server's `model/list` reports for the
  account. Deprecated rows resolve for saved chats but are not offered.
- `localModelDiscovery.ts` adds LM Studio and Ollama models with
  `harnessProfile: "guarded"` unless whitelisted.

### Model manifest (models without a release)

`shared/model-manifest.json` is bundled and also fetched from GitHub `main` by
`modelManifestService.ts` (URL in `shared/modelManifest.ts`), so a merge reaches
running installs within minutes.

- It can add a model, patch whitelisted fields (price, window, aliases,
  efforts, `deprecated`), and set `defaults.app`, `defaults.providers` and
  `defaults.free` (see [Free models](composer-and-ui.md#free-models)). One
  invalid field rejects the file; a collision rolls back.
- **Trust boundary:** unsigned, so only allowlisted routes
  (`MODEL_MANIFEST_ROUTE_CLI`), families, auth types, efforts and tiers; routing
  fields only on models it adds.
- `minAdeVersion` / `maxAdeVersionExclusive` gate entries.
- Freshness: GitHub copy, then `~/.ade/model-manifest.json`, then bundled; older
  than bundled is ignored (bump `updatedAt`). Polls every 10 min, re-checks on a
  catalog read after 3 min, backs off 5 min. Nothing waits on the network.
- Catalog responses carry `modelManifest`; pickers adopt newer ones
  (`adoptHostModelManifest`).
- Add a model to the manifest first, to `MODEL_REGISTRY` later if code depends on
  it. Check the wire id against the real runtime. A default without a `models`
  entry is not enough: a build that lacks the row can't run it (Claude builds up
  to 1.2.151 ran an older Claude model instead). When a new model takes a short
  name (`opus`), give the row that had it its new `shortId` and `aliases` in the
  same change, and gate both to releases that have that row.

### Codex thread behavior

- A resumed thread's `collaborationMode` becomes the chat's mode unless
  `codexPendingCollaborationMode` holds one not yet run.
- DAEX always enables `tools.update_plan`, copies the thread's model and effort
  into the session, and treats non-blocking `item/tool/requestUserInput` as live
  steering.
- Computer Use MCP is added on macOS only, unless a host `permissionPolicy`
  refuses it.
- Plus/Team chats get one quiet `Approaching Codex plan limit` notice at 50% of
  the five-hour window.

## Auth and credentials

`detectAllAuth` (`authDetector.ts`):

- `installed` / `path` come from the pinned resolvers, never PATH. Disk-only
  sign-ins (Copilot, ACP) are read before the download. Cache keyed on
  `pinnedToolInstallGeneration()`.
- Cursor chat signs in via the SDK; the pinned `cursor-cli` is probed for CLI
  models once downloaded.
- API-key providers check `apiKeyStore.ts`, then env. DAEX keys are
  account-owned (`provider_api_key` in the account vault) or device-only.
- OpenCode's catalog comes from the live server; DAEX passes only credential
  env-var names and a source marker, never a key.
- The account vault is not a provider config home: env vars, provider CLI stores
  and Pi's `auth.json` stay local.

### API connections

[Settings](../onboarding-and-settings/README.md#account-api-connections) chooses
the allowed agents. `directConnectionReason` checks the endpoint, mode and
saved model independently of those permissions.

| Agent | Accepted format for an account connection | Mode |
| --- | --- | --- |
| Claude Code | Anthropic Messages with a normalized base ending in `/v1` | Chat and CLI |
| Codex | OpenAI Responses | Chat and CLI |
| Copilot | Chat Completions, Responses, Messages, Azure OpenAI Chat or Responses at `https://<resource>.openai.azure.com/openai/v1`, keyed Ollama or LM Studio | Chat only |
| OpenCode | All generic formats, including Gemini and Azure OpenAI | Chat and CLI |
| Antigravity | Native Gemini key only, configured on the agent page | No generic connection |

Only the exact normalized OpenRouter base `https://openrouter.ai/api/v1`
supports all three direct protocols through one connection. Only OpenCode
handles custom headers or a keyless local server. Its generic connections
use a `daex-<uuid>` provider in the registry model plus `connectionKeyVersion`.
A native OpenCode account uses `openCodeSelection` to bind the active login
on that computer. Zen and Go require an explicit Console key, its revision
and a model listed under the selected plan. A matching URL or model never
authorizes a plan. Zen Free uses the public configuration without a key.

Claude Code, Codex and Copilot use a reserved `connection.` value in
`presetId`. It binds the agent, connection UUID, vault revision and exact
model ID. The model can be absent from the registry or collide with an alias.
Resolve it for the session only. Reject malformed IDs, a conflicting model,
an account, another credential or a preset snapshot on the same request.

The destination checks account ownership, scope, agent, model and revision,
including on warm starts. A new session also checks the target’s switches.
Continuing the same session skips only that preference check. Changing a
connection or replacing its underlying key can therefore block the next
turn even if the process is still running. Never retry on a different key or
an ambient sign-in.

For a signed-in personal computer the picker needs confirmed machine
settings before it can offer a key shared everywhere or by exclusion.
On iPhone, when a draft outlasts the 15-second cache, its next update
rechecks the computer without resetting the chosen model or account.
A failed refresh leaves the last list usable for display. An explicit list
of allowed computers uses the named identities directly. DAEX Cloud checks
its own scope without looking up a personal computer.

A Copilot chat or CLI with a saved GitHub account keeps it across model
changes and restarts. Turning the account off for new chats still allows
continuation. A fork or side chat checks new-session availability first.
OpenCode forks on the same generic connection carry its key revision.
A move with a pinned key revision or GitHub account requires the destination
to confirm that exact choice before the lane advances. Upgrade an older
destination that cannot confirm the choice.

### Pi sign-in

`piAuthService.ts` drives Pi's `ModelRuntime.login` on an inventory-only worker;
Settings renders what Pi asks for (URL, device code, text/secret, choice).

- DAEX never holds the credential: the worker relays prompts, Pi's
  `AuthStorage` writes `auth.json`, and `registerIpc.ts` redacts
  `ade.ai.piLoginSubmit` values.
- One flow per provider; a new start supersedes. Ten-minute bound; Cancel waits
  `PI_LOGIN_CANCEL_GRACE_MS`.
- A loopback `baseUrl` makes a provider `local`, not a sign-in.

### Session store

SDK chat, tracked Pi CLI and discovery share one store
(`piSessionStoreForEnvironment`): `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`,
the profile's `sessionDir`, then `<agentDir>/sessions`.

- A checkout's `.pi/settings.json` is never read (a cloned repo cannot redirect
  sessions); `repositoryOverridesPiSessionDir` warns when Pi's CLI would.
- Pi writes a session file only at the first assistant message;
  `classifyPiSessionFile` answers `pending` and the chat leases that path at
  once.
- `<session>.ade-lease` (`piSessionLease.ts`): who writes now (pid + start time,
  reclaimable). `<session>.ade-owner` (`piSessionOwnership.ts`): durable owner
  claim. A CLI launch holds `piSessionCreationLeaseTarget(sessionRoot, cwd)`
  before Pi writes.

## Provider config ownership

DAEX's settings land at the highest precedence tier each SDK offers, so:

> Name a config key only when DAEX owns it (DAEX UI exists and DAEX's value is
> the truth). Otherwise leave it absent and let the provider resolve it.

A substituted default is a real value that wins. The rule lives in
`main/services/shared/providerConfigHomes.ts`. **A new provider starts here.**

| Provider | Where DAEX's settings land | Omitted key | Explicit `null` / `false` |
|---|---|---|---|
| Claude | Agent SDK `settings` (flag tier) | user's settings chain | `"Default"` is a real output style |
| Codex | `thread/start` + `turn/start` args | `config.toml` | `null` reports `"default"`, a downgrade |
| Droid | `createSession` / `updateSettings` | `~/.factory/settings.json` | `null` wedges Droid RPC for 30 s; never send |
| Cursor | `local.sandboxOptions` | `~/.cursor/sandbox.json` | DAEX always sends `false` |
| OpenCode | `OPENCODE_CONFIG` (generated) | user's `opencode.json` outside isolated profiles | isolated profiles for a selected account or Console key disable project config |

### Provider config homes

| Helper | Env override | Shape | Default |
|---|---|---|---|
| `claudeConfigHome()` | `CLAUDE_CONFIG_DIR` | directory | `~/.claude` |
| `codexConfigHome()` | `CODEX_HOME` | directory | `~/.codex` |
| `factoryConfigHome()` | `FACTORY_HOME_OVERRIDE` | HOME (`.factory` appended) | `~/.factory` |

Every path into a config home goes through these helpers; a hardcoded path reads
a different folder than the spawned process.

### What each adapter states

- **Claude:** `enabledPlugins`, `fastMode`; `outputStyle` only when a settings
  file names one; `workflowSizeGuideline: "medium"` only when none does
  (`claudeOutputStyles.ts` resolves keys in the SDK's order and honours
  `CLAUDE_CONFIG_DIR`). A per-account prompt-cache TTL setting becomes
  `CLAUDE_CODE_PROMPT_CACHE_TTL` env (`claudeAccountPromptCacheEnv`) unless the
  env or a preset already states one.
- **Codex:** service tier only when Fast is on. Effort, compaction point and
  chat identity go **per thread** (`codexThreadConfigArgs`), never as process
  `-c` flags.
- **Droid:** `resolveSessionDroidPermissionModeOrNull` returns `null` to omit
  autonomy and let `settings.json` decide (Droid's own default is read-only).
  Spec pairs with `autonomyLevel: "off"`; the worker exits Spec once
  (`enteredSpecMode`). `reasoningEffort` is not nullable, so clearing restates
  the model's catalog default (`resolveDroidReasoningEffortUpdate`).
- **Cursor:** local workers always get `sandboxOptions: { enabled: false }`;
  DAEX's hook denials are the guard.
- **OpenCode:** `share: "disabled"`, `update: "disable"`,
  `OPENCODE_DISABLE_AUTOUPDATE=1`; local provider blocks only when configured or
  discovered; DAEX agents are `hidden: true`. Only a confirmed 404 on
  `session.get` makes a new session.

#### One app-server for many Codex chats

Chats share one `codex app-server` when it would launch the same way (build,
account, preset, skill roots, env). `codexAppServerPool.ts` owns the process;
each chat keeps its own `CodexRuntime`. Costs:
[macOS baseline](../../perf/macos-baseline.md#codex-chats-app-server-processes).

- Per-chat env (`ADE_CHAT_SESSION_ID`, `ADE_LANE_ID`, `ADE_WORKSPACE_ROOT`,
  `ADE_PARENT_CHAT_SESSION_ID`, `ADE_SPAWN_KIND`, `ADE_PARENT_MACHINE`, Linear
  vars, `PWD`) goes as `shell_environment_policy.set` on thread
  start/resume/fork; native subagents inherit it.
- The pool routes by `threadId`; lines for a new thread wait up to 10 s for its
  owner. Process-wide notices go to every chat; startup warnings replay to late
  joiners.
- When a chat leaves a shared process, interrupt its turn and unload its
  thread and subagent threads in parallel. `thread/unsubscribe` requests
  release. `thread/closed` confirms the writer lock is free
  (`thread_unload_delay_secs=0`). A timeout retires that process from
  sharing. Its other chats keep running until the last one leaves.
- A resume blocked by a writer can ask DAEX’s live processes, including
  retired ones, to release a departed chat’s thread. A thread another
  chat still owns and external Codex processes are left alone.
- A crash hits every chat; each resumes on a new process with its next message.
- Off switch: `ADE_CODEX_SHARED_APP_SERVER=0`. One-off processes are never
  shared.

## Compaction per provider

Every harness compacts by itself. DAEX sets its compaction config, renders one
`context_compact` lifecycle, and adds a guarded Claude fallback at 97%.

| Provider | DAEX setting applied as | `/compact` in DAEX |
|---|---|---|
| Claude | SDK `settings.autoCompactWindow`; subagents per `agents` entry | SDK slash command |
| Codex | `model_auto_compact_token_limit` in thread config | `thread/compact/start` |
| OpenCode | `compaction: { buffer, keep }` | `session.command` when listed |
| Pi | `settingsManager.applyOverrides({ compaction })` | `sdk.compact()` |
| Cursor | Compact first only | local `agent.summarize()`; Cloud refuses |
| Copilot | `backgroundCompactionThreshold` | Copilot's own compaction |
| Droid, Muse, ACP | none | sent as a prompt where accepted |

Settings: `ai.compaction.<provider>` (`shared/compactionSettings.ts`):
`atTokens` (`null` = Auto), `subagentAtTokens` (Claude), `reserveTokens`,
`keepRecentTokens`, `idleMode`.

- **Compact first** (`idleMode`) waits out the prompt-cache window
  (`compactFirstIdleMs`) and offers to compact before the next send. Claude
  defaults to `ask`, others to `never`.
- Compaction has no off switch.
- `subagentAtTokens` can only lower a window. Unreplaced built-in subagents get
  DAEX's copy of their definition (`withClaudeSubagentCompactWindow`,
  `shared/claudeBuiltinAgentPrompts.ts`).
- Claude and Codex accounts can override fields (`ProviderInstance.compaction`).
- DAEX never writes `~/.claude/settings.json` and never sets
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`.

## Permission modes

Controls are provider-native; the session also carries an abstract
`permissionMode`.

### One source for a configured default

`ai.permissions.providers.*` (`AiProviderPermissions`) is the only per-provider
default (plus `codexSandbox`). `resolveChatConfig` always ends in a concrete
mode, since launches that send nothing (automations, CLI) depend on it.

### Claude

`AgentChatClaudePermissionMode`: `default | auto | plan | acceptEdits |
bypassPermissions`; `auto` uses the SDK's automatic gate. Changes mid-session via
`query.setPermissionMode`.

- **What asks** (`claudeToolNeedsApproval`, `claudeToolGate.ts`; chats with no
  host permission policy). Claude's own allow rules (the person's
  `permissions.allow`) and permission mode answer first; `canUseTool` only
  hears what Claude would ask about. Manual (`default`) asks for every tool not
  on `CLAUDE_NO_APPROVAL_TOOLS`, an exact-name allowlist built from the pinned
  CLI's tool list (reads, Claude's own task and to-do bookkeeping, `Skill`,
  `ToolSearch`, subagent spawns (`Agent` / `Task`, whose own calls are gated),
  the `/loop` wake-up `ScheduleWakeup`, and the plan and question tools, which
  keep their own cards; `CronCreate` and `CronDelete` still ask);
  each entry says why in the code. A tool Claude adds later asks until it is
  added there. Accept edits also runs the file-edit tools (`Write`, `Edit`,
  `MultiEdit`, `NotebookEdit`); everything else off the list asks, like the
  shells. Every MCP tool call gets a card in both modes, as the Claude CLI
  does, except DAEX's own servers by exact name: `daex-cto` (only as the
  host's in-process `sdk` server) and `daex-apps` (it raises its own approval
  card per action). `auto` keeps the older rule (shells, writes, edits and
  agents ask), `plan` has its own fence, and `bypassPermissions` never asks.
- **Built-ins the CLI runs unasked.** The CLI never calls `canUseTool` for
  most built-ins (measured on CLI 2.1.332: `CronCreate`, `PushNotification`,
  `RemoteTrigger`, `SendMessage`, `EnterWorktree`, and `Agent` and
  `ScheduleWakeup`, which are on the list), so a lane chat's PreToolUse hook answers "ask" for any
  tool `claudeToolNeedsHostAsk` names: Manual or Accept edits, off the
  allowlist, and not a shell, file edit or MCP tool (the CLI already routes
  those through its own check). A hook's "ask" outranks the person's allow
  rules in the CLI, so the hook first reads the `permissions.allow` rules of
  the layers the chat's `settingSources` load (`readClaudeAllowRules`: `user`
  is the Claude config dir's `settings.json`, `project` and `local` the working
  folder's `.claude/settings.json` and `.claude/settings.local.json`; the CLI
  reads no ancestor folder's) and lets a bare-name or `Name(*)` rule run the
  tool. The read is asynchronous and gives up after 2 s, which shows the card.
  Managed (enterprise) settings are not read, so their allow rules still get a
  card.
- **Allow for this chat** remembers a shell call by its exact command
  (`toolSessionApprovalKey`, `sessionApprovalGrants.ts`) and passes Claude no
  suggested rule for it (that rule can be a whole prefix); any other tool is
  remembered by name. The button says which (`shared/sessionAllowLabel.ts`).

- Turn telemetry (`claudeTurnUsage.ts`, `extractClaudeResultMetadata`): turn
  total usage plus `cacheWrite1hTokens`, `requestCount` from main-thread
  `message_start`s, `servedModel` from `modelUsage`, `costUsd` list price.
- `done.account.kind` from `system/init.apiKeySource`; cloud routes, keyed
  presets and custom endpoints are `unknown` with `routedAway`.

### Codex

- Approval policy `untrusted | on-request | on-failure | auto-review | never` (type);
  sandbox `read-only | workspace-write | danger-full-access`;
  `config-toml` defers both to `.codex/config.toml`. Each Codex interface
  accepts a different policy set (`shared/codexApprovalPolicy.ts`); the
  app-server refuses `on-failure`, so it becomes `on-request`. `auto-review` is
  DAEX's word for Auto: it goes out as `on-request` plus
  `approvalsReviewer: "auto_review"`. Leaving Auto sets the thread's reviewer
  back to `user`, unless the person's Codex config chose `auto_review`
  (`codexTurnReviewerArgs`). Codex 0.180 makes that reviewer its default for
  `on-request` + `workspace-write`, so outside Auto (in `config-toml` too) DAEX
  also names `user` on `thread/start`, and passes `-c approvals_reviewer=user`
  to terminals and background `codex exec` runs (`codexPersonReviewerArgs`),
  again unless the config names another reviewer. Those two read only the
  person's own `config.toml`: DAEX trusts every lane for a terminal, so a
  repository's `.codex/config.toml` must not hand approvals away there.
- Codex starts a goal's turns and its queued messages itself, so DAEX puts the
  mode on the thread (`thread/settings/update`, `syncCodexThreadPolicy`) after
  each resume and each mode change, and before it sets or resumes a goal. When
  Codex refuses it, a running goal pauses. A turn in `config-toml` names no
  mode, so the same update carries what Codex picks from the config: a
  throwaway thread says it (`readCodexConfigModePolicy`), because `config/read`
  answers null for a key nobody set. A `[permissions]` profile goes back by its
  name (`permissions`), never as the `sandbox` next to it: that is a wider copy.
- **Network** is on in every chat mode (`sandboxPolicy.networkAccess: true`,
  `codexTurnSandboxPolicy`) and in terminal Default/Edit; terminal Plan stays
  offline.
- Kebab-case values are camel-cased at the JSON-RPC boundary.
  `applyCodexEffectiveThreadState` copies what the runtime applied into the
  session; in flag modes the sent policy stays authoritative.
- A chat with no controls and no project setting runs `never` +
  `danger-full-access`.
- **Plan mode** uses the native planning flow; completed `plan` items become
  plan-approval cards. Accepting moves to full access
  (`stageCodexPlanApprovalFollowup`) and emits `session_meta_updated`.
- Server requests: `mcpServer/elicitation/request` → pending input;
  `serverRequest/resolved` clears a card answered elsewhere; full-auto never
  approves an elicitation.
- Telemetry: tokens from `thread/tokenUsage/updated` per thread
  (`codex_token_usage` ledger); subagent usage stays on the subagent card, with
  a rollout read-back when no live counter exists (`codexSubagentUsage.ts`).
  `model/rerouted` sets `servedModel` and posts a notice. `account/read` once
  after `initialized` gives `done.account`.

#### Codex rewind and 0.145 readiness

- Servers ≥ 0.148.0 with a turn id: `thread/revert { threadId, beforeTurnId }`
  (`codexServerSupportsThreadRevert`), else ≥ 0.145.0
  `thread/fork { threadId, beforeTurnId }` (`codexServerSupportsForkBeforeTurn`).
  Either reaches any earlier user message, not only the latest; the files of
  every later turn are restored with it.
- Older servers or no turn id: `thread/rollback { numTurns: 1 }`, so only the
  latest message; from 0.156 `codexServerSupportsThreadRollback` is false and
  such a target fails clearly.
- File restore uses `git restore --source=<beforeSha> --staged --worktree`;
  created files are removed. Unsafe files go to `skippedFiles` ("Left as they
  are"): `dirty_before_turn`, `other_chat`, `unknown_start_state`. Refused while
  another chat in the worktree is mid-turn.

#### Provider service tiers (Fast Mode)

**Fast is account-gated and off by default:** account setting
`chat.fastModeEnabled` (scope `all`), read by the brain on every create, update,
`/fast` and turn start.

- Every new chat starts Standard; Fast is per chat and never remembered.
- Clients get `fastModeAllowed` (session summary, `chat.getLaunchDefaults`);
  with `false` they hide Fast and point to Settings → Chat → Fast mode.
- Refused, not downgraded: `daex chat create --fast` answers
  `FAST_MODE_DISABLED_MESSAGE` (automations run Standard); a live chat loses
  Fast at its next turn start.
- The chip shows when `modelSupportsFastMode(descriptor)`. A model switch keeps
  Fast only if the new model has a tier (`sessionModelSupportsFastMode`); the
  newer-version strip ends "without Fast" when switching would drop it.

| Provider | How Fast is sent |
|---|---|
| Codex | `serviceTier: "fast"` / `"ultrafast"` on every turn and thread start; explicit `null` when off (beats `config.toml`). `/fast` handled inline. |
| Cursor | `fastMode: false` whenever off (the catalog default can be Fast); CLI uses `*-fast` aliases. |
| Claude | `settings.fastMode`; CLI `--settings '{"fastMode":…}'`. Only models advertising `["fast"]`; Opus 5.6 has none (Anthropic runs it fast only on Google Cloud, and Claude Code 2.1.354 sends it at standard speed). |
| OpenCode | A models.dev fast mode becomes a `<id>-fast` sibling (`resolveOpenCodeFastEffortSelection`); if no route keeps both effort and Fast, effort wins and the chip says why. |
| Droid | Factory's fast model ids; fast-capable Anthropic rows get the toggle. |

**Ultrafast** (Codex only, per account) rides `fastTier: "ultrafast"` beside
`fastMode`; only Codex `model/list` can grant it. The chip cycles Off → Fast →
Ultrafast where offered. CLI: `-c service_tier="ultrafast"` with
`-c features.fast_mode=true`.

### OpenCode

Agents `ade-plan`, `ade-edit`, `ade-full-auto` and the one-shot `ade-helper`
(`openCodeConfig.ts`); see
[OpenCode integration › Permissions and questions](./opencode-integration.md#permissions-and-questions).
`openCodeTurnUsage.ts` sums `step-finish` parts, records the provider's cost
and sets `servedModel` when the fast sibling served. For Zen and Go, the
served provider and model determine [billing](../onboarding-and-settings/usage-tracking.md#live-limits-beyond-claude-and-codex).
Only third-party providers use account details from DAEX's `opencode.db`.

### Pi

Built-ins: `read`, `bash`, `edit`, `write`, `grep`, `find`, `ls` (and
`powershell` on Windows, granted like `bash`). Chat uses
`piSdkToolPolicyForPermissionMode`; terminals `piToolsForPermissionMode`
(`shared/cliLaunch.ts`).

| Mode | `tools` | Behind an approval card | MCP | `readOnly` |
|---|---|---|---|:-:|
| `plan`, side chats | `read`, `grep`, `find`, `ls`, `bash` for commands that only read | — | off | yes |
| `edit` | + `edit`, `write` | MCP tools | ask | no |
| `full-auto` | + `bash`, `edit`, `write` | — | allow | no |
| `default` (also `auto`, `config-toml`) | + `bash`, `edit`, `write` | `bash`, `edit`, `write`, MCP | ask | no |

- The gate rebuilds `bash`/`edit`/`write` from Pi's factories; a missing factory
  withholds the tool (`ungateableTools`). See [tool-system](tool-system.md#pi-tools).
- `resolvePiExactModel` (`piSdkSelection.ts`) matches provider and id exactly.
  Thinking levels per model (`piSupportedThinkingLevels`); none means Pi's
  default.
- DAEX never writes Pi's settings (`createPiReadOnlySettingsStorage`), except
  letting Pi create its `deviceId` for ChatGPT sign-in.
- `grep`/`find` need `rg`/`fd`; the chat worker drops a tool whose binary is
  missing (`withoutMissingSearchBinaries`).
- `toolPolicyKey` changes restart the worker; MCP servers are not in the key.
- Fork: `SessionManager.createBranchedSession` from a private snapshot of the
  source; the source is never written.
- Account: `createPiAccountReader` (`"turn"` rules in `piSdkAuth.ts`).

#### Pi MCP servers

With `mcp` on, the worker adds `createMcpExtension()`,
`createCodemodeExtension({ models: false })` and `createToolSearchExtension()`.

- Servers: the agent dir's `mcp.json`, a project's `.pi/mcp.json` only when the
  folder is trusted in Pi, and the MCP registry's servers
  (`registryMcpServersForLaunch`, values escaped).
- `piMcpModeFor`: none in plan mode, side chats, strict-MCP chats, the light
  profile or an SDK host's personal chat. Registry read only at worker start.
- When the mode asks, the `ade-mcp-approval` extension routes every `mcp__*` and
  resource call through the `bash` gate; if it fails to load, the chat start
  fails.
- Worker env is an allowlist (`buildPiWorkerEnvironment`). Pi's `/mcp login` is
  not reachable from chat; registry sign-ins bring their header.

### Cursor

- Modes in `shared/cursorModes.ts`; the session keeps a `cursorModeSnapshot`.
- `cursorAvailability`: SDK rows serve chat, CLI rows Work CLI. Before the SDK
  list loads, a start waits up to 3 s then lets the model through (Auto is never
  refused).
- `resolveCursorSdkPolicy` (`cursorSdkPolicy.ts`): hard guards refuse paths
  outside the lane, with read-only exceptions for this lane's
  `~/.cursor/projects/<slug>/` folders and the project's `.ade/attachments`.
  `fullAuto` only partitions the pool; it is not the SDK's `local.force`.
  Links count by where they lead, also when the target does not exist yet. A
  command may name a link outside the lane only as the folder to run in (`cd`,
  `git -C`), only when the link leads into the lane, and only when the command
  has no `..` (a git range such as `@{u}..` is no `..`). With a second `cd` or a
  `popd`, the link must lead to the lane's own folder, or the `cd` must have
  `-P`. A command that a shell can read as text (`shellTextMarks.ts`: quotes,
  `${…}`, comments, here-documents) gets no exception, and neither does one that
  can name the link again (`$_`, or `$PWD` after a `cd` without `-P`). The guard
  judges each command twice, as written and as the programs get it (joined lines,
  no quotes, no escapes): a path must pass in both.
- A worker answers calls by the access it starts with. When the chat's access or
  model changes while a worker starts, `ensureCursorSdkRuntime` releases it and
  starts again; a chat that left Cursor opens none. A chat has one start at a
  time, which all callers join. A Stop ends that start only: a Stop of an idle
  chat does not end its next message.
- Hook timeout: the gate entry states `timeout: 86400`, the script denies 15 s
  earlier; an abandoned hook retires the card
  (`agent_chat.cursor_permission_hook_abandoned`).
- **Cursor's own question** (`cursorSdkToolApproval.ts`): in Agent mode Cursor
  checks each call after the hook allowed it (Auto-review, team and project
  rules, protected files such as `.vscode/`). A call it wants a person for comes
  through `local.onToolApproval` and gets its own card, "Cursor asks before …",
  with Cursor's reason, Allow and Deny. Without a handler Cursor refuses the call.
  - **Agent mode only.** With Auto-review off the SDK reads a handler as "ask
    about every call", so Full access, Ask and Plan pass none. A chat switched to
    Full access in the middle of a run answers the rest of its questions itself.
  - **A flagged call has two cards**, DAEX's and then Cursor's. DAEX must answer
    its hook before Cursor checks, so the first card cannot hold Cursor's reason,
    and "allow for this chat" on the first never answers the second.
  - **A delete has one.** Cursor asks about every delete and gives no reason, so
    an Allow on DAEX's card answers Cursor too, for that call and that file, once
    (`sdkAllowedDeletes`).
  - The end of the run, a Stop, or the worker's death closes an open card.
- **Cursor's rules** (SDK 1.7.0): Auto-review reads `autoRun` in
  `.cursor/permissions.json` (project and user); the team's dashboard
  instructions replace them. A team that turns Auto-review off gets the first
  mode it leaves on: Allowlist, Run Everything, or ask before every call.
- **Fork is a replay** (no SDK fork); `providerForkReplaysTranscript` marks it
  and cross-machine fork excludes it.
- **Sending during a turn:** inline via `Run.steer`, local or Cursor Cloud
  (SDK 1.5.2 `steerRun` by the run's id; an account without cloud steering
  refuses and the message is staged with a notice). Interrupt stops, settles and
  sends the message as the next turn ("Interrupt & continue"). Refused steers
  never throw (`tryCursorInlineSteer`): the row moves to queued or is sent as
  its own turn.
- Telemetry: `turnEnded` usage (no per-request figure); a `preCompact` hook in
  `~/.cursor/hooks.json` (`ensureCursorSdkUserHook`, scripts always answer `{}`)
  plus summary messages give compaction; `scheduleCursorDashboardReconcile`
  fills served model and charge later for turns without a hook payload.

#### Model params: local, cloud, and model options

`ModelSelection { id, params }` from `cursorModelSelection.ts`.

- Local sends are best-effort: load the catalog once if needed; without it, run
  without params and post one notice.
- Cloud create accepts only a fully verified selection
  (`verifyExplicitCursorModelSelection`); follow-ups refuse only an unlisted
  model and note what was not applied.
- Model options (`cursorConfigValues`) send only user-set keys the model
  declares; they never override effort or Fast.

### Muse

Muse approval modes map from the ladder (`MUSE_BY_LEVEL`): plan →
`denyUnmatched` (plus DAEX plan guidance and no write or shell tools), ask →
`promptUnmatched`, auto-edit and auto → `onRequest`, full-auto → `allowAll`.

Plan mode for Droid and Muse is read from the provider's own fields, not from
the generic `permissionMode` beside them (`droidSessionInPlanMode`,
`museSessionInPlanMode`). Droid plans exactly when its level is `read-only`;
`agi` never plans (its word is `full-auto`). Muse plans when `interactionMode`
is `plan`; Read-only travels as `interactionMode: default` +
`denyUnmatched` + `plan` (the desktop) or `default` (newer phones), and both
stay Read-only. The `default` form needs a brain whose create parser keeps
`musePermissionMode` (`chatLaunchArgs.ts`); an older brain drops it and runs
`default` as `onRequest`. When the fields disagree, the narrower mode wins. An update
that sends only the native field rebuilds the stored word first
(`syncPermissionWordAfterNativeUpdate`), so a stale `plan` never comes back.
Copilot, the ACP providers and Devin let their own mode win over the word, so
`createSession` keeps one beside a generic `plan` only when it also reads as
plan (`nativeModeBesideWord`; Devin's Ask does), and the chat starts in plan.
These rules live in `sessionPermissionControls.ts` and run on every create
path: a launch, the phone, a DAEX Cloud computer and the renderer's direct
create.

#### Muse approvals and session end (1.5.5)

- Muse's reviewer can take back an approval it already handed over
  (`approval/reviewing` for an open card). DAEX closes that card and keeps the
  approval open. When Muse asks again, with a reason, the card gets a new id
  (`muse-approval:<id>:2`), because clients keep the first request and the
  first receipt of an id. The `approval/request` server request can arrive
  before the older `approval/reviewing` event; that event takes nothing back.
- `session/start` can warn `approval_mode_ceiling`: the permission profile in
  the person's Muse settings does not allow the mode DAEX asked for. The chat
  takes the mode Muse runs, says so once, and does not ask for the refused one
  again. A refused `session/setApprovalMode` with that reason does the same.
- `session/closed` ends every turn still open, because no `turn/completed`
  follows. `journalError` means Muse could not save its log. The next turn
  starts a fresh host, which resumes the session.
- Since 1.5.4 every tool call also streams a `toolCallArguments` item, a draft
  of its arguments. The event mapper hides it.
- More actions reach Muse's reviewer in auto-edit and auto: forced
  `git checkout`/`git switch`, `git push --mirror`/`--prune`, and commands that
  print a credential. The reviewer allows, refuses or asks. No Muse setting
  turns these checks off one by one. Full access never asks. Muse's "Always
  allow in this workspace: git checkout ..." choice saves a rule that covers
  the forced form too.
- For a shell command that choice is the only lasting one, so the card's second
  button sends it and says "Always allow git checkout in this project"
  (`savesProjectRule` in `buildMuseApprovalCard`, read by
  `sessionAllowButtonLabel`; "Always allow this in this project" when Muse's
  preview names no command). MCP tools and network hosts also offer a choice for
  the session: the button sends that one and keeps "for this chat". A command
  Muse will not remember (a loop, `python3 -c`) gets no second button.

#### Muse in Plan and Read-only (1.5.5)

- `denyUnmatched` holds back only shell commands. `write_file`, `edit_file`, a
  project memory note and a workflow helper's writes run in every approval mode
  with no question, and a saved "always allow" rule lets a shell write through.
  Muse has no way to ask for its file tools, so DAEX takes the tools away: the
  chat host starts with `--disable-write --disable-shell`
  (`museAccessServeArgs`). Reading and searching files need no question.
- Muse cannot tell an always-allowed read (`git status`) from an always-allowed
  write, so neither runs. An always-allowed MCP tool still runs.
- The flags are part of the host's reuse key. Leaving Plan starts a new host at
  the next turn, which resumes the same session and can write again. A mode
  change during a turn sends the approval mode at once; the flags wait for the
  next turn, so the running turn keeps its file tools and the chat says so.
  Queued messages move to the new host. A message sent into that running turn
  waits for the next one instead of joining it (`museHostKeepsTools`). What Muse
  does by itself (a goal's turn, a background subagent or task) is stopped and
  its host replaced at once, or when that turn ends (`endMuseOwnWorkWithTools`).
- The chat's model wins over the one a resumed session last ran.
- Each turn tells the agent that the tools are off (`museReadOnlyDirective`).
- `--disable-shell` also refuses the person's own `!command`, so that command
  gets a host with only `--disable-write`; the next message takes the shell
  away again, and ends a `!command` that still runs.
- A Muse terminal starts with `--permission-profile :read-only` instead: file
  tools are refused and a shell command asks. A project memory note still runs
  there. It keeps the profile because the mode can be changed inside Muse, and
  the flags cannot.

#### Muse rewind (1.4.25, 1.4.28 and 1.5.5)

- Muse's rewind is MSP-experimental, so the chat host's `initialize` sends
  `experimentalApi: true`; without it every `session/rewind*` call answers
  `experimentalRequired`.
- `rewindMuseChat`: `session/rewindPoints` (newest first, no turn id or time;
  a message matches a point by its `displayText` and its place from the
  newest), then `session/rewind` with `backgroundTasks: "keep"` and a
  DAEX-minted `childSessionId`, a `session/rewindRead` poll to phase `ready`,
  then `session/rewindAttach`. The chat moves to the child session on the same
  host; a failure after admission restarts the host on the old session.
- 1.5.x would rewind past an image that is gone and put a marker in its place.
  DAEX sends `missingInputAssets: "fail"`, so the rewind is refused, as on
  1.4.x.
- Muse rewinds the conversation only; files go back through DAEX's Git restore,
  as for Codex. Muse's experimental `skillProvider` needs its internal
  `MUSE_EXPERIMENTAL_SKILL_PROVIDER` gate, so DAEX does not offer it.
- On resume or rewind, Muse (since 1.4.28) can include a checkpoint summary of older
  subagents. DAEX fills gaps in the roster from terminal records and ended
  workflows, without starting tasks or granting control of those children.

### The permission ladder

`shared/permissionLadder.ts` maps five levels onto every family so a family
switch keeps the user's level.

| Level | Claude | Codex | OpenCode | Droid | ACP | Cursor | Muse | Copilot |
|---|---|---|---|---|---|---|---|---|
| `plan` | `plan` | `untrusted` + `read-only` | `plan` | `read-only` | `plan` | `ask` | `denyUnmatched` | `plan` |
| `ask` | `default` | `on-request` + `workspace-write` | `edit` | `auto-low` | `default` | `agent` | `promptUnmatched` | `ask` |
| `auto-edit` | `acceptEdits` | — | — | `auto-medium` | `auto-edit` | — | `onRequest` | `auto-edit` |
| `auto` | `auto` | `auto-review` + `workspace-write` | — | — | `auto` | — | `onRequest` | `assisted` |
| `full-auto` | `bypassPermissions` | `never` + `danger-full-access` | `full-auto` | `auto-high` | `yolo` | `full-auto` | `allowAll` | `full-auto` |

- A miss resolves to the nearest **lower** rung (`downgraded: true`). Codex has
  no auto-edit rung (`on-failure` was removed by Codex).
- The ladder only picks where an **unvisited** family starts; exact per-family
  choices are remembered (Droid restores `agi`).
- New chats: the desktop composer and batch/Linear launchers start on
  `full-auto` (`defaultNativeControls`) unless the lane remembers a config;
  ask-first launches use `askFirstNativeControls`; chats with no controls take
  `resolveChatConfig` (full access when the project sets nothing; Droid lets
  `settings.json` decide). An agent's subagent with no mode inherits a parent in
  Auto or Full access.
- **Keep the ladder separate from `AgentChatPermissionMode`** (`plan | default |
  edit | auto | full-auto`, what `daex --permission-mode` and saved sessions speak).
  There `edit` is the cautious tier (Droid `auto-low`). Do not "fix" it; the
  ceiling (`clampGenericPermissionMode`) reads `edit` as `auto-edit`.

### Auto

`--permissions auto` hands a chat's requests to the provider's own reviewer: it
runs what it judges safe and asks about (or refuses) the rest.
`PROVIDER_AUTO_PERMISSION` (`providerCapabilityTables.ts`) is the gate.

| Provider | Auto in a chat |
|---|---|
| Claude | `auto` |
| Codex | Auto-review, in the workspace-write sandbox |
| Cursor | Agent mode, which always runs Cursor's Auto-review |
| Muse | `onRequest` |
| Qwen, Grok | `auto` |
| Kimi | Kimi's `yolo`, which still asks before dangerous commands |
| Copilot | Assisted; Ask where the plan lacks it |
| Devin | Smart |
| Antigravity | `auto`; Gemini Enterprise accounts do not offer it |
| Droid, OpenCode, Pi | none |

Droid, OpenCode and Pi refuse the word at the CLI. Where it is only carried
over (a handoff, a synced default), they run the level below, never more.

### Full access has no limits

The owner's rule: Full access (`full-auto`) means no sandbox, no approval
prompts and no DAEX guard that refuses an action, for every provider, in chat
and in its terminal. Lower levels keep their limits. The level is read on the
lane's machine from the session's own fields (no new IPC); a pin still routes
every call.

| Provider | Chat at Full access | Terminal at Full access |
|---|---|---|
| Claude | `bypassPermissions` + `allowDangerouslySkipPermissions`; flag setting `sandbox.enabled: false` | `--dangerously-skip-permissions`; `--settings` with `sandbox.enabled: false` |
| Codex | `approvalPolicy: never`, `danger-full-access` (thread and turn) | `--dangerously-bypass-approvals-and-sandbox` |
| Cursor | approval `never`, no lane path guard or `.ade/secrets` fence (`hardGuards: false`) | `--force --sandbox disabled --approve-mcps` |
| Droid | `autonomyLevel: high`; DAEX allows each request Droid still raises, once (not plan or mission reviews) | `--auto high` through `--settings` |
| OpenCode | `ade-full-auto` = `* allow`, no lane guard; only OpenCode's tools for other chats are off | same agent and session rules |
| Pi | every tool, MCP allowed, nothing gated | `--tools read,bash,edit,write,grep,find,ls` |
| Muse | `allowAll` on a host started with `--disable-sandbox` | `--approval-mode never --disable-sandbox` |
| Qwen | `mode` = `yolo`, `--sandbox false`; DAEX allows any request | `--approval-mode yolo --sandbox false` |
| Kimi | `mode` = `auto` (Kimi's Never Ask: no dangerous-command guard, no questions); DAEX allows any request | `--auto` |
| Grok | `--permission-mode bypassPermissions --sandbox off`; DAEX allows any request | same flags |
| Copilot | `allow-all`; DAEX approves every request but an organization-required one | `--allow-all` (tools, paths, URLs) |
| Devin | `bypass` mode; DAEX allows any request | `--permission-mode dangerous` |
| Antigravity | DAEX allows every request (`default` mode underneath) | `--dangerously-skip-permissions` |

What still holds at Full access: an organization's managed policy (Claude
managed settings, Copilot `managedApprovalRequired`, Devin or Grok
requirements); Claude's refusal to bypass as root until the person allows it
for the machine (`claudeRootFullAccess.ts`); vendor sign-in, consent and
first-run questions, which DAEX never answers; secrets are not logged. Droid's
terminal has no switch past `--auto high`, so its own denylist still asks there.

### Permission ceiling for agents and spawned chats

An agent never gives a chat more freedom than its own, and a spawned chat
(`orchestrationParentSessionId`) is capped at its parent, in any provider.
`sessionPermissionLevel` reads, `permissionCeilingClamp` /
`permissionFieldsForLevel` write. Unreadable parent/caller = `ask`; unreadable
child (Codex `config-toml`) = above any ceiling.

Cursor's Agent mode and Muse's `onRequest` each cover two levels. A chat a
person started in one may start Auto workers (`sessionGrantLevel`); a chat an
agent started may not.

- `runtimeActor` is stamped by `adeRpcServer` (`stampChatRuntimeActor`) on
  create/update/handoff/headless/launch calls from any non-user caller
  (`{ kind: "cto" }` or `{ kind: "agent", chatSessionId }`); a sent value is
  dropped first.
- Create clamps with one info notice; updates that would exceed the ceiling are
  refused; CLI children (`start_cli_session`, `spawn_agent`, `chat.launchCli`)
  clamp the word with `clampGenericPermissionMode` and the provider's own mode
  (`droidPermissionMode`, `musePermissionMode`, `devinPermissionMode`) with
  `clampCliNativePermissionModes`. A tracked CLI launch lets that own mode win
  over the word, so clamping only the word is not enough. An agent's own mode
  that is not one of the provider's values is dropped.
- Not capped: the CTO (`callerIsTrustedCto`), a person, a caller with no
  `runtimeActor`. A tracked CLI caller takes its terminal's launch permission.
  Callers from another project or machine use `externalChatContext`
  (unrecorded = `ask`).

### Abstract-to-native mapping

`AgentChatPermissionMode` (`default | auto | plan | edit | full-auto |
config-toml`) → native via `permissionMapping.ts`: Claude
`claudePermissionMode`; Codex policy + sandbox; OpenCode
`opencodePermissionMode`; Cursor `cursorModeId` (derived only for `full-auto` and
`plan`, so a derived `agent` is never saved); Droid `droidPermissionMode` or
absent; Devin `devinPermissionMode` (Devin's own modes; Ask and Plan read as
`plan`, see [acp-providers-spec.md](acp-providers-spec.md)); Pi uses the
abstract field directly. The abstract field is saved beside the native ones.

### Interaction mode

`AgentChatInteractionMode` `default | plan`. Claude plan mode
(`applyClaudePlanModeTransition`, `claudePlanMode.ts`) sets
`claudePermissionMode = "plan"` and saves the old mode in
`claudePrePlanAccessMode`. While in plan, `canUseTool` refuses anything not in
`CLAUDE_PLAN_MODE_ALLOWED_TOOLS` (`claudeToolGate.ts`, a literal allowlist;
unknown and MCP tools refused), except a `Bash` or `PowerShell` call whose
command only reads (`claudeToolCallAllowedInPlanMode`). An approved `ExitPlanMode` returns
`{ behavior: "allow", updatedInput }` and DAEX also calls `setPermissionMode`.
The stale-session auto-approve branch must not be widened.

The CLI runs a call that a user's allow rule covers without `canUseTool`, in plan
mode too. So every Claude query, SDK and lightweight chats included, also has the
fence in its `PreToolUse` and `PreSkillShellCommand` hooks
(`buildClaudeFenceHooks`, `claudePlanModeFence`), with `onFailure: "block"`. It is
read on every call, holds when either the session or the CLI's own
`permission_mode` says plan, and never reads the allow rules. It leaves one kind
of call to the CLI: the main agent's file edit while the CLI itself is in plan
mode, which writes the plan file and sends any other edit to `canUseTool`. It
also refuses `ExitPlanMode` and `AskUserQuestion` while the CLI is still in
bypass (it would answer them itself), a subagent started with a `mode` that makes
changes or with an `isolation` (its own worktree or a remote machine, where plan mode
would not hold it), and `EnterPlanMode` from a pinned identity. A side chat's stricter
hooks come first.

**Plan still reads, on every provider.** One check, `shellCommandIsReadOnly`
(`readOnlyShellCommand.ts`), decides whether a shell command only reads: known
readers, git and `gh` reads, and DAEX's own reads (`daex linear issue`, `daex prs
show`, `daex help`, any `--help`; the `ade` alias too), plus a chat's own status
(`daex chat note`, `ask`, `no-reply`; not in a side chat), joined by pipes or `&&`,
with output only to the null device. A status report may carry only the options in
`ADE_OWN_STATUS_OPTIONS`: anything that names another chat or wakes the Lead is
refused, and the brain checks it again (`assertOwnStatusReport`). `sed` reads only with a script of
print-only commands (`sed -n '1,50p' f`, `s///` with flags among `gpiImM`):
`-i`, `-f`, `w`, `W`, `r`, `R`, `e` and the `w`/`e` flags of `s` are refused.
Anything else is refused, so a wrong
answer refuses a read rather than letting a write through. A read that names
the data folder (`.daex`, `.ade`) is refused, and so is a recursive read that
can walk into it without naming it: `grep -r` unless `--exclude-dir` skips every
name of the folder (`.*`, or `.daex*` and `.ade*`), any `grep -R` (it follows
links), `rg --hidden`, `-.`, `-uu` or a glob whose last part can match the folder
(`-g '*'`, `-g 'src/**'`), `git grep --no-index`, a `git diff` that can compare
two folders, and a PowerShell listing piped into `Select-String`. Where git sees
no repository, `git diff a b` compares the folders and prints their files, also
with `--` and without `--no-index`. Git needs both to exist, so two operands pass
when one of them is not on the disk. No operand, `-C` or earlier `cd` may leave the
folder.

The folder a command runs in counts too: a lane's checkout is inside the data
folder, and a link or a repository in the project changes what a command does. So
the check needs that folder (`cwd`), and an earlier `cd` can move a shell that stays
open:

- Claude's shell stays open. Its `PreToolUse` hook says where the shell is, and
  `canUseTool` finds the folder by the call's tool use id. Without it, a command is
  refused.
- Cursor's shell stays open, and its hook does not say where the shell is. In plan
  and ask, the answer sets the call's `cwd` to the folder that DAEX judged
  (`allowCursorCall`).
- Copilot, Kimi, Qwen, Antigravity, OpenCode, Pi and Grok's `Bash` tool start a new
  shell in the chat's folder for each command, or in the folder that the call names.
- A Devin call, or a call of another Grok tool, that names no absolute folder gets a
  card.

From inside the data folder a `..` path is refused, and so is a `cd` from the main
checkout into a lane. `reachesPastItsText` then looks at the disk: it refuses a link
that leads into the data folder (also as `~/x`, or straight after an option's letter),
`~+` and `~name`, and a `cd`, `git -C` or start folder that git takes for a repository
although it is an ordinary folder of the project (its `config` can name a program that
`git status` runs). For git it looks from each `-C` folder and from the top of the
checkout, where `git blame` opens the files that its options name. An unquoted `^` or `#`
(`HEAD^`) is refused when a file exists that zsh can put there (option `EXTENDED_GLOB`).
A `cd` in a POSIX shell must name a real folder from where the shell then is, because
`CDPATH` can name another one. When a `CDPATH` that DAEX passes on
does not start with the shell's own folder, only a place that starts with `/`, `./` or `../`
passes. A `CDPATH` that only a shell profile sets is not seen. After `ls && cd a; cd b` the shell can be in two folders, and
`b` must be in both.
`rg` opens `.ignore`, `.rgignore` and `.gitignore` on its own and prints each line that is
no pattern, so `rg` is refused when such a file is a link into the data folder: in or above
the searched folder, or tracked by git in the checkout. An untracked link below the searched
folder is not seen, for example one from a separate clone in the project or from an unpacked
archive. To find it, the check must read each folder, and the brain does not answer in that
time. A `!` pattern in an ignore file shows a hidden folder to `rg`. It also cancels an
`--exclude-dir` in `ugrep`, which is the `grep` of Claude's shell. So `rg` and a `grep` that skips
folders are refused when one can match the data folder itself (`ignorePatterns.ts`): `!.ade`, but
also `*` with `!*/`. For `rg` the check reads the ignore files in and above the folder that has the data
folder, and the ones of git (`info/exclude`, `core.excludesFile`). `ugrep` reads only the
`.gitignore` files from the searched folder down, but it compares a pattern with the path as the
command line writes it. So only the last part of a pattern counts there (`ugrepPatternMayMatch`),
and a line such as `!src/lib/**` or `!pro**` refuses the `grep`. An ignore file in UTF-16 refuses both. It looks for a data folder in the searched
folder, and from there down to the chat's folder, but not in other folders below the searched
one. `git blame` does the same with the file of the setting `blame.ignoreRevsFile`, so it is
refused when a tracked link, or the file that the setting names, leads to a file there. `gitIndexLinks.ts` reads the tracked links
from git's index file, and `gitPathSettings.ts` reads the settings from the config files of
the checkout and the person (not from the system's file). Git is refused when its folder of hooks (`core.hooksPath`,
or its own) has a `post-index-change` hook, because `git status` runs that one. Only the exact name
counts (on Windows also with `.exe` or an ending of `PATHEXT`): git puts `post-index-change.sample` in new
repositories and never runs it. Other settings
of the person can also name a program that a read runs, for example `core.fsmonitor`,
`filter.<name>.clean` and `diff.external`. The check does not judge these, also when the
program is a file of the project. The check starts no program: that
would hold up the brain, and Windows would start a `git.exe` of the project.
The services behind `daex files read`, `daex diff file` and `daex skill show` refuse such
a link themselves, because they do not start in the shell's folder. For a link, the
file and diff services refuse the whole data folder except the folders that a project shares
(`linkLeadsToAdeState`), also the logs that a direct path can open. A skill's second file
(`daex skill show <name> <file>`) has the same rule as its `SKILL.md`, in project folders and
in bundled ones. Only a link is judged there, because a remote computer keeps the bundled
skills in its own data folder (`~/.daex/agent-skills`).
It looks at 2,000 places at most and refuses a command with more. On Windows a path to
another computer (`\\host\share`), another name of a file (`x::$DATA`) and a start folder
whose name ends in a dot or a space are refused.

A `jq` or `gh --jq` filter that
reads the environment or another file is refused (`modulemeta` prints the first line of a file
in its error), and so are the `jq` options that name one (`-f`, `-L`, `--library-path`),
`/proc/<process>` and `gh auth status -t`. `gh` passes only when each address and each
repository in the line is on github.com (`ghMayAskOtherHost`), because the request takes the
text of the line with it. A chat for GitHub Enterprise gets a card for these. `find`, `rg`, `grep`, `uniq`, `sort`,
`tree`, `date` and `git grep` pass only with the options in `READING_OPTIONS`,
each word judged on its own; add a harmless option there when a read needs it.
Claude applies it in
the `canUseTool` fence; Codex's plan guard accepts a read once when its
programs are only the CLI, `gh` and `cd` (on Windows the sandbox user cannot
open the brain's pipe, so every CLI command must leave the sandbox); Cursor's
plan/ask gets `shell` behind the read-only hook, which refuses a call that names two
folders (`cwd`, `workingDirectory`, `working_directory`) and answers with only the
`cwd` that it judged; Pi gets `bash` (and
`powershell` on Windows) behind `withPiReadOnlyShell`, where a shell that DAEX does not
know must read in every dialect of the computer (`shellCommandIsReadOnlyInShell`); OpenCode and Copilot
answer a plan's shell ask `once` when it reads, but not when a host policy says
`ask` (on OpenCode, any host policy); Grok, Kimi, Qwen, Devin and
Antigravity allow an `execute` request once when it reads. Droid and Muse keep
their own read-only modes. On Windows DAEX does not know which shell runs a
Cursor or OpenCode command, so it must read under PowerShell, a POSIX shell and
`cmd.exe` (`shellCommandIsReadOnlyOnPlatform`). A command inside a shell call
(`powershell -Command "…"`, `bash -lc '…'`) is read only when every shell that can
run the outer line sees one call with the same words
(`shellInvocationIsReadOnly`). Text that a shell or a program can split again is
refused: a PowerShell word with a `"` inside, a comma list with quotes or spaces
for a program (`a,"b --output=x"` is two arguments), a word with `'`, `{`, `}` or a
first `@` for a program that Git for Windows may bring (it reads its arguments
again), `%NAME%` in `cmd.exe`, and
`&`, `|`, `<`, `>`, `^`, `%` in the words of a `.cmd` file, which `daex` is on
Windows. PowerShell also refuses a cmdlet option that stores its output in a
variable, and a line that starts with a variable without `&`. After `&`, the CLI's
variable counts only when PowerShell expands it: `& '$env:DAEX_CLI_PATH'` names a file of
the project. In `$env:DAEX_CLI_BIN"_DIR/daex"` the name ends at the quote, so this is another
variable. `$null` as a target counts only without quotes, because `> '$null'` writes a
file with that name. `shellWords.ts`
splits the line, `shellFolders.ts` looks at the disk.
To `cmd.exe` a `'` is a part of a name. It starts `'git'.cmd` of the project for `'git' status`,
so a program's name with a `'` is refused on Windows. It also runs what follows the `|` in
`'a|b'`, and takes the one in `^|` for a letter. So a word with `&`, `|`, `<`, `>` or a `"` in
it is refused there, also in a read such as `rg "a|b" src`. `argumentsFromCmd` reads the
names that a program can get, and the disk is looked at for all of them. Codex starts the
shell itself and only shows its arguments, so its call can have an operator in `'…'`
(`joinedArguments`). In a POSIX shell the CLI's
variable counts only by its exact name, with no quote or `\` in the name, and when the shell
expands it (`posixShellRunsCli`):
`$daex_cli_path` disappears there, and the next word is the program. That also happens to
`$DAEX_CLI_PATH` without quotes when it is not set, and a value with a space starts the part
before the space. So a POSIX shell line needs the quotes: `"$DAEX_CLI_PATH" lanes list` or
`"$DAEX_CLI_BIN_DIR/daex" lanes list`. `cmd.exe` looks for a program in its own folder before `PATH`, so a line is
refused when a folder where the shell can be has a file such as `git.cmd` for one of its
programs. The `bash.exe` of Git for Windows reads two `\` as one in the line that another
program gives it, so on Windows a bash line must read as written and in that form
(`lineForGitBash`). `bash` can also be the one of WSL, so the script of a `bash -lc` call
has no quotes and no `\` there, except from Codex. `node-pty`, which Qwen uses, adds no
quotes around a line that starts and ends with a `"`, so such a line is refused when it has
an operator, a tab or a `$` after its first word, also around a PowerShell call. An example is
`"$DAEX_CLI_PATH" linear issue X | rg "foo"`.


## Model selection flow

The renderer resolves a `ModelDescriptor`; `createSession` stores `shortId` as
`model` and the canonical id as `modelId`.

| Provider | Start | Mid-chat switch | Effort |
|---|---|---|---|
| Claude | `buildClaudeQueryOptions` (`resolveClaudeCliModel`) | teardown + new query (`setModel` on a live one) | change resets the query |
| Codex | thread start/resume send model + effort | `thread/settings/update`; `turn/start` sends both every turn | every turn |
| Cursor | `{ id, params }` in the pool key | teardown, deferred to turn end while busy | params every turn |
| OpenCode | model + `variant` every prompt | fresh session with reconstruction context | reported variants only |
| Droid | `modelId` + `reasoningEffort` every turn | teardown | `ultracode` → `xhigh` |
| Pi | exact model, then `setThinkingLevel` | teardown (restart waits for the old worker, `piWorkerExits.ts`) | Pi's levels |
| Copilot | `session.setModel` live | live | live |
| ACP | coordinator after every entry ([acp spec](acp-providers-spec.md#model-and-effort-selection)) | teardown + rejoin | config option |

- An ACP agent runs an unknown model on its own default with no error. So a start and
  a switch refuse a name that is not on the account's list (`resolveAcpModelByName`).
  `default`, a saved key's model and the model that the chat already runs pass. That
  last one is checked again when the switch drops the key or the preset that brought it.
- Live ACP model reports merge into curated rows
  (`replaceDynamicAcpModelDescriptors`, `resolveAcpModelDescriptor`).
- **Served-model mismatch** (`servedModelMismatch.ts`): spellings, context tiers,
  snapshots and effort variants are the same model; `auto` never counts. Logged
  once per chat and model pair as `agent_chat.served_model_mismatch`.

## Fork from an earlier turn

`handoffSession({ throughTurnId })`, fork or brief ("Fork from here";
`daex chat fork --through-turn <id>`). `sliceTranscriptThroughTurn` refuses a
turn without `done`; a brief summarizes only the kept turns. Native cuts in the
source lane: Codex → Codex (`beforeTurnId`), Copilot, Pi → Pi
(`piForkCutBeforePrompt`). Elsewhere (Kimi included), and always into another
lane, the kept turns replay. The source chat never changes.

## Machine launch defaults

The model and settings a person last launched are kept per machine in
`<ADE_HOME>/chat-launch-defaults.json` (`chatLaunchDefaults.ts`). Written by a
person's top-level chat creation or settings change; never by `runtimeActor`
calls, subagents, identity chats or automations. Clients read
`chat.getLaunchDefaults` (desktop draft composer, iOS new chat).

## Model switching mid-session

Another model means a handoff: **fork** (Claude → Claude, `forkSession`
through `forkFromSdkSessionId`) or **brief** (any other pair:
`generateHandoffBrief()` over the last 12 messages, fallback
`buildDeterministicHandoffBrief()`).

### Switching a chat's model in place

For an ordinary idle chat, the composer keeps a new account or key choice
in the draft until send. Before dispatch it applies the change and checks
the host’s reply against the selection. A host that cannot confirm the
chosen key or account gets no message. A Cloud queue entry cannot change
the saved direct route.

`updateSession` with a model of another provider keeps the same chat (the
picker, `daex chat update --model`, a fallback chain move):

- The thread the chat leaves is kept (`parkedProviderThreads.ts`); every
  other pointer goes, in memory and on disk (ACP config options included).
  A move to a provider the chat never ran on starts a new thread with a
  compact replay of the whole chat. A move back resumes that provider's kept
  thread and sends only the turns it missed (Claude → Codex → Claude reopens
  the first Claude session), unless the rules in the chat README's
  [Switching models and providers](README.md#switching-models-and-providers)
  refuse it. The next send confirms the provider really reopened it; an empty
  session gets the whole chat.
- Another model on the same provider, account and route keeps the thread on
  every provider, with the same reopen check.
- A first turn that fails before the provider got the message keeps the replay
  for the next send (every provider).
- A switch that names no permission level never raises the chat's level
  (`capPermissionsForProviderSwitch`, `shared/permissionLadder.ts`); Kimi has
  no auto-edit, so it lands on its ask mode. The reasoning effort is checked
  against the new model, else the model's default.
- Codex → Codex with no live thread keeps its thread (the next `turn/start`
  names the new model); a preset with its own endpoint starts a new thread
  with the replay.
- A Cursor run still going on a switch to another provider is stopped (a
  Cursor Cloud run is cancelled); every other teardown only releases the
  worker, so a Cloud run lives on and a shutdown leaves a local turn for
  restart recovery.
- The CTO may only move to a provider that can steer a live turn; any other
  switch is refused.

### Replay budget and the handoff notice

`crossProviderReplayFork.ts`: 3 chars per token, hold back max(32k tokens, 15%
of window), cap at 60%. Providers with their own input limit get less
(`replayMaxCharsForProvider`): Codex 1,000,000 characters, Antigravity 120,000
UTF-8 bytes, because agy keeps the first 192,000 bytes of a prompt and silently
drops the end, where the new message is. A newest turn over that limit by
itself keeps its message (or the start of one that is too long) and its last
lines, with a warning in the chat. A send that needs more of the 192,000 bytes
trims the replay again (see
[Antigravity › Prompt size](antigravity-provider.md#prompt-size)). Dropped turns
produce a notice; the first user message always stays ahead of the newest turns. A streamed answer replays as one entry,
a command as its settled row, and tool calls (a call's last row before its
result), file changes and attachments as one line each. Every replay DAEX
stages now is compact: no tool output, a `#n` on each tool or command line
whose output `daex chat read <id> --tool <n>` reads back
(`chat.readToolOutput`), and a note naming `daex chat read <id> --page` for
turns a trim left out. Codex and Copilot take a resumed thread's missed turns
as native history instead (`thread/inject_items`, `importConversation`). Missed
turns for a resumed thread fit in the room that thread leaves (unknown size
counts as 80% full); a long message that later trims a staged replay logs
`agent_chat.turn_replay_trimmed`. Claude-only overflow
recovery (`claudeReplayOverflowRecovery.ts`): "prompt is too long" halves the
budget (floor 2,000 chars) and re-sends once on a fresh provider session.

## Auto-title generation

Titles and lane names run on a cheap model of the chat's own provider and
account (`shared/backgroundUtilityModel.ts`, `sessionNaming.ts`). Any model
vendor that provider serves may name the chat:

| Chat provider | Model | Runs via |
|---|---|---|
| Claude | `BACKGROUND_UTILITY_CLAUDE_CLI_MODEL` (low) | pinned `claude -p` |
| Codex | `BACKGROUND_UTILITY_CODEX_CLI_MODEL` (low) | pinned `codex exec` |
| Cursor | `BACKGROUND_UTILITY_CURSOR_MODEL_ID` | Cursor SDK pool |
| Copilot | MAI Code 2 Flash when the account lists it, else its cheapest `low` price band; Auto-only plans (Free, Student) use Auto (`copilotHelperModelId`) | Copilot SDK one-shot |
| Muse, Qwen, Kimi, Grok, Antigravity | cheapest or lighter model the provider lists, else the chat's model | each runtime's one-shot mode |
| Droid, Devin, Pi | chat's model | pinned CLI print mode, read-only/no tools |
| OpenCode, API-key, OpenRouter, local | chat's model | `runOpenCodeTextPrompt` |

- `providerTaskRunner.ts` dispatches on `resolveCliProviderForModel`; runners in
  `pinnedCliTaskRunners.ts`. Timeouts SIGTERM then SIGKILL after 1.5 s
  (`taskkill /T /F` on Windows). No runner starts user MCP servers.
- One-shots for Qwen, Kimi, Grok, Droid, Devin, Pi, Antigravity and Copilot are
  text only.
- Helpers run as the chat's own provider account.
- No automatic call runs on a self-hosted model (`chat/selfHostedModel.ts`):
  LM Studio, Ollama, a local Pi provider, a DAEX custom provider on a private
  or local address, or an `opencode.json`-only provider with no price
  (`openCodeSelfDefined` from the OpenCode inventory). Such a server often
  holds one model at a time, and a late title or status call reloads the old
  model over the next chat's (#2712). The chat keeps a title from its words and
  the agent's own `daex chat note`; the automatic status line, the auto title,
  and CLI auto titles are skipped. A rename the user asks for still runs.
- DAEX chats wait ~8 s for a native title, then name a still-default one. Cursor
  Cloud names stay Cursor's. `manuallyNamed: true` stops auto-titles. A CTO's
  or scout's chat is never named from a message, its runtime or
  `generate-names`; only a rename sets its title.
  `daex chat generate-names` regenerates.

## One-shot utility tasks

DAEX does not write commit messages, PR text or issues. Every one-off goes
through `runProviderTask`. Cursor one-offs run on the pooled worker
(`runCursorSdkLocalPrompt`) under `CURSOR_SDK_ONESHOT_POLICY` (denies every
tool), capped at `CURSOR_SDK_LOCAL_ONESHOT_MAX_WORKERS`; never `Agent.create` in
the host process.

## CTO vs. regular chat routing

CTO sessions (`identityKey: "cto"`):

1. Identity, notes, open work and project state are rebuilt into the volatile
   turn prefix each send; the static prompt is staged once per provider thread.
2. CTO tools reach the session through `createCtoRuntimeToolMap` (see
   [tool-system](tool-system.md#registration-on-a-live-session)).
3. `normalizeIdentityPermissionMode` pins `full-auto`.
4. The provider thread is disposable: `refreshCtoProviderThread` opens a new
   one at 55% occupancy (`CTO_REFRESH_OCCUPANCY_PCT`), after compaction or
   overflow, on model fallback, or on request.
5. CTO-launched work never runs on the main checkout
   (`resolveCtoExecutionLane`). See
   [CTO](../cto/README.md#where-cto-launched-work-runs).

## Related docs

[Chat README](README.md), [Composer and UI](composer-and-ui.md),
[CTO](../cto/README.md).
