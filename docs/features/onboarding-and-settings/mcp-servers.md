# MCP servers

Use **Settings › Integrations** to connect a catalogue service or add a server
by URL, command or JSON. A first connection starts on all current and future
projects and computers, including **DAEX Cloud**. Review both choices before
saving or signing in. Computers determine where credentials sync. Projects
determine where DAEX offers that connection to agents.

**Settings › Your projects** shows how those choices apply to each project.
For example, connect Sentry as Work, then choose **Add another account**, name
it Personal and pick the Storefront project. Choose Personal alone to keep
Work out of Storefront, or keep both if the project needs both. Other projects
continue to use Work. If Personal expires or is removed, Storefront won't
switch to Work automatically.

This applies to direct MCP connections. GitHub, Linear, Jira and connected
apps have their own settings. Provider CLIs can also have independent
configuration files. The desktop app handles local checks and browser
sign-in. On iPhone, manage accounts and project access through the relay.
The web client shows the saved configuration. Use the desktop app to make
changes or check whether a connection works on a particular computer.

## Source file map

- `apps/desktop/src/shared/mcpRegistry.ts`: the model (list and off lists,
  state, vault key names, conversion to provider shapes). At most 32 servers.
- `apps/desktop/src/shared/mcpCatalogue.ts`, `mcpCatalogueEntries.ts`: the
  built-in catalogue of quick setups. The entries file's header lists vendors
  left out and why.
- `apps/desktop/src/shared/mcpServerImport.ts`: parse a provider config entry
  or pasted JSON; `mcpPlainTextSecretFindings`.
- `apps/desktop/src/main/services/mcp/mcpRegistryService.ts`
  (`window.ade.mcpRegistry`): this-computer checks, vault writes (with fail-closed
  `where` lookup and `syncWhere`), scan, import, sign-in. No call returns a secret value.
- `main/services/mcp/mcpOAuth.ts`, `mcpOAuthRenewal.ts`: the browser sign-in
  and single-owner token renewal (desktop timer plus one headless loop per
  `daex serve` brain for DAEX Cloud and headless machines).
- `apps/ade-cli/src/cliMcpBridge.ts`, `cliMcpBridgeHttp.ts`,
  `cliMcpBridgeRegistryTarget.ts`: secret-free stdio-to-HTTP/SSE bridge
  (`daex mcp stdio-bridge registry <name>`) reading targets from the cached
  registry and tokens/headers live from the local encrypted vault.
- `main/services/mcp/mcpConnectionCheck.ts`: the real handshake (`initialize`
  + `tools/list`) behind every "Connected", with the MCP SDK's Streamable
  HTTP → SSE fallback.
- `main/services/mcp/mcpSignInFailure.ts` (a failed tool call that says the
  server wants a sign-in) and `mcpTurnedAway.ts` (this computer's record of
  servers whose tools turned an agent away, `<ADE_HOME>/cache/mcp-turned-away.json`,
  names and URLs only).
- `main/services/mcp/mcpLaunchRecord.ts`: what a chat's runtime was started
  with per registry server (target and credential fingerprint, the names the
  provider runs it under), for refresh and sign-in checks.
- `main/services/shared/esmWithCjsFallback.ts`: loads the MCP SDK in packaged
  Electron (ESM `import()`, falling back to the bundle's own `require`, which
  in a fast-update layer is the boot shim's locked require; never a require
  anchored at the layer's folder).
- `main/services/mcp/mcpProviderConfigScan.ts`: reads provider CLI configs.
- `main/services/mcp/mcpServerRequest.ts`: agent add/remove requests.
- `main/services/chat/mcpRegistryLaunch.ts` (`resolveMcpRegistryForLaunch`):
  the registry as one launch sees it.
- `main/services/mcp/chatUserMcp.ts`, `mcpUserServersForLaunch.ts`,
  `trackedCliUserMcp.ts`: per-launch server sets for chats, DAEX accounts and
  tracked CLIs.
- `main/services/mcp/laneMcpConfigFile.ts` (`LANE_MCP_SPECS`,
  `syncLaneMcpFile`), `antigravityWorkspaceMcp.ts`, `laneFileGit.ts`: the
  registry's servers in a CLI's own project MCP file in the lane folder (Kimi,
  Grok, Devin, Antigravity), add-only and kept out of Git.
- `main/services/mcp/cursorMcpPluginDir.ts`: where a Cursor terminal's private
  MCP plugin folder lives, removed with its session.
- `main/services/mcp/pathEnvKey.ts`, `main/services/shared/tomlLineScan.ts`:
  the one env entry a re-pointed `npx` server may carry; add-only text edits of
  Codex's and Grok's TOML files.
- `main/services/mcp/npxDirectLaunch.ts`: `npx` servers without npm's launcher.
- `main/services/mcp/codexMcpOff.ts`, `providerTaskMcpOff.ts`: no servers for
  background jobs.
- `apps/desktop/src/renderer/components/settings/mcp/`: the compact list page
  (`McpServersSection.tsx`), custom and catalogue setup (`McpServerDialog.tsx`,
  `McpAccountSetup.tsx`), `McpConnectionAccess.tsx`, `useMcpRegistry.ts`,
  `mcpServerStatus.ts` and `mcpSignIn.ts`.
- `renderer/components/settings/projects/ProjectConnections.tsx` shows
  project rules and a computer preview from a single settings snapshot.
- `shared/mcpProjectAccess.ts`, `shared/mcpRegistration.ts` and
  `main/services/mcp/mcpRegistryScope.ts` handle selection, registration
  and the scope used when starting an agent.
- `apps/desktop/src/renderer/components/settings/integrations/CustomMcpAppPage.tsx`,
  `VendorMcpAppPage.tsx`: unified detail pages for custom and catalogue MCP
  servers (Computers + Projects pickers, legacy off-list banners, credentials).
- `apps/desktop/src/renderer/components/settings/WebAccountCloudCards.tsx`:
  read-only hosted-web MCP cloud availability summary (`WebMcpServersCard`).
- `apps/ios/ADE/Services/McpRegistryModels.swift`, `McpRegistryRelayClient.swift`,
  `McpRegistryStore.swift` & `apps/ios/ADE/Views/Settings/SettingsMcp*.swift`:
  native iPhone MCP server management directly against the push-relay (works
  with no computer awake). `GET /attention/account/settings?mcp=1` pages
  through MCP rows and tombstones. With `conditionalMcpWrites`, the phone
  submits the registry and project selection together to
  `PUT /attention/account/settings/mcp`. A change to a reviewed revision
  returns `409` without applying either edit. Older relays allow reading
  settings. The phone waits for relay support before writing them.
  Vault changes remain separate and narrow computer access before widening it.
- `renderer/components/chat/McpRefreshChip.tsx` shows sign-in and CLI availability.
  `RefreshChatButton.tsx` handles the inline **Refresh chat** action.

## The data

Account settings hold the following rows.

| Row | Scope | Holds |
|---|---|---|
| `mcp.servers` | `all` | Stable tool name, optional account label, `connectionId`, optional `projectAccountId`, `catalogueId` or `groupId`, `where`, `projects`, transport and target, names of variables and headers, `enabled` and optional `pendingSince` |
| `mcp.access` | `repo:<remote>` | Project rule and explicit account selections for each service |
| `mcp.access.<machineKey>.<checkoutId>` | `all` | The same rule for a local project identified by machine and checkout |
| `device.<deviceId>.mcp.off` | `all` | Legacy names off on one computer |
| `mcp.off` | `repo:<remote>` | Legacy names off in one repository |

- **A tab on another computer.** Settings has no folder to read, so it passes
  the tab's git address (`mcpRegistry.context({ remoteOrigin })`) to find the
  project's `mcp.off` row. The scan of provider configs stays on this
  computer. A row saved under an older address of the repository still counts
  until the current address has one.

- **Account identity.** Catalogue services group by vendor and custom
  connections by their shared group or original name. Each new account gets
  a unique tool name, its own vault keys and a fresh `connectionId`. Existing
  entries without an ID use `legacy:<name>`. Matching a URL or package helps
  identify a service. It cannot select an account's sign-in. If a new
  destination and new credentials are saved together, the connection moves
  to a fresh vault slot. Its original ID stays in `projectAccountId` for
  project choices only. Removing and adding a connection starts fresh.
- **Project rule.** Version 1 stores `mode` (`all` or `only`) and `selections`.
  A missing service follows the rule. An empty array turns that service off.
  A list of IDs allows exactly those accounts, even if another account is
  added later. **Only selected connections** excludes new shared connections.
  Explicitly including a project through a connection's **Only** list also
  counts as a selection, unless a service choice overrides it.
  A project choice cannot expand the connection's own scope, override a
  legacy off list or reactivate a disabled account. Proved repository aliases
  carry decisions across renames. Clients need to support `mcp.access` to
  enforce project choices. Offline computers apply changes when they sync.
- **A server never carries a secret value.** Values live in the account vault
  (kind `secret`, key `mcp/<slot>/env/<NAME>`, `mcp/<slot>/header/<NAME>`,
  or `mcp/<slot>/oauth/token`, `mcpSecretVaultKey`). New connections use
  `_<connectionId>` as their slot. Older connections keep their tool name as
  their slot. A tool name cannot start with `_`, so removing and reusing a
  name never picks up an earlier account’s saved values, even while devices
  are still syncing. When a server's `where`
  scope excludes specific computers or DAEX Cloud, DAEX enforces `where_scope`
  directly on the push-relay vault (`PUT /attention/account/vault/where` and on
  every credential write), and excluded machines drop any locally cached value
  immediately upon seeing `withheld`.
- **Secret-free stdio bridge (`daex mcp stdio-bridge registry <name>`).** When
  a provider lacks native HTTP or SSE support (or cannot safely accept headers
  on argv or in a workspace file), DAEX delivers remote registry servers over
  stdio through `apps/ade-cli/src/cliMcpBridge.ts`. The bridge takes only the
  server name on argv, reads the target URL from the machine's cached registry,
  fetches headers and OAuth tokens live from the local encrypted vault, and
  speaks both Streamable HTTP and Legacy SSE (with HTTP→SSE fallback and
  same-origin redirect/endpoint checks). No secret ever lands in argv or a
  lane workspace file.
- **Arguments and URLs are not secret** and sync as written. The dialog warns
  (never blocks) when one looks like it holds a token
  (`mcpPlainTextSecretFindings`, a shape check) or a `${NAME}` reference, which
  DAEX passes as written.
- **A launch never puts a secret on a command line.** The Claude spawn
  (`claudeSubprocessReaper.spawnClaudeCodeProcess`, with
  `moveClaudeMcpConfigOffArgv` in `chat/claudeMcpConfigFile.ts`) moves the SDK's inline `--mcp-config <json>`
  into an owner-only file under `<ade home>/mcp-launch/chat/` and passes its
  path. The file is deleted on exit; a starting brain removes files no running
  process names (on Windows, files older than seven days). DAEX's own Claude
  binaries (bundled or tools cache) take the servers over stdin instead
  (`mcpServersDelivery: "initialize"`, SDK 0.3.326+,
  `claudeMcpServersDeliveryForSource`), so there is nothing to move; a binary
  from `CLAUDE_CODE_EXECUTABLE_PATH` keeps argv delivery and the private file.
- **The tool name is fixed.** Agents and legacy off lists use it. Editing the
  account label leaves the tool name, credentials and project choices intact.

## The page

- **In your account**: compact list rows (`McpServersSection.tsx`) showing
  transport, target, computer/project scope summary, and live status. Clicking
  any server opens its unified detail page (`CustomMcpAppPage.tsx` for custom
  servers, `VendorMcpAppPage.tsx` for catalogue vendors) with Computers +
  Projects pickers, Enable toggle, Sign-in & credentials, and Connection details.
- **Import** lists provider configurations by source and name. Copies with
  the same name in two tools are separate choices. Internal helpers and
  DAEX's own bridges and relay URLs are excluded. Review the source,
  computers and projects before any credentials are copied.
- **Add an MCP server** offers URL, Command and Paste JSON. All computers
  includes DAEX Cloud. **Only** with every current computer selected still
  excludes future ones. **All but** includes future computers. Both project
  and computer pickers support search on longer lists.
- **Add another account** keeps the first account's credentials separate.
  With a current project, setup starts there. Review whether to replace
  the project's current choice or keep both. A broader choice with
  overlapping accounts requires confirmation.
- **Your projects** shows the project rule, each account and access for
  a selected computer, including Cloud. This is a settings preview. It
  doesn't wake computers or check a remote login. Apply changes together
  or choose **Follow project rule** to remove a service choice.
- **Who gets them**: read off `registryMcpSupport`
  (`shared/callerMcpServers.ts`), which the launch path uses too.
- Row status covers missing values on this computer, a `stdio` command not found
  (`resolveExecutableFromKnownLocations`), browser sign-in state.
- **Connected is earned** (`mcpRegistry.connections`, `mcpServerStatus`). Each
  HTTP / SSE server that is on gets a real handshake after the list loads, with
  the headers and sign-in an agent gets: **Connected · N tools**, **Sign in
  to use its tools**, **Needs sign-in**, or **Can't connect: <reason>** with
  Retry. A server that lets anyone list its tools but publishes an OAuth
  sign-in for itself (RFC 9728 metadata; Product Hunt) is not Connected until
  someone signs in: its tools answer agents "connect your account". Its row
  says how many tools work signed out when the server says per tool (MCP
  `securitySchemes`), and it is still passed to agents for those. Once an
  agent's call on this computer is turned away for a missing sign-in, it reads
  **Needs sign-in** until a sign-in. A server whose own key in its headers is
  refused (401) is **Can't connect**, not a sign-in. A command server is
  not started just to look, so it says **On**, never Connected. Answers are
  reused for five minutes unless the headers or sign-in change; Retry (and the
  row's refresh button) skips that. The Connect apps grid shows the same
  state, and a **Sign in** button of its own beside a row that wants one.
- **Transport repair.** The handshake tries Streamable HTTP first and SSE only
  when the server turns that down with a 4xx (the MCP SDK's rule). When a full
  handshake (not a 401, which says nothing about the transport) answers on the
  transport that is not the saved one, the list is pulled from the account
  first and that one entry corrected, only if nobody changed it meanwhile. The
  desktop's background pass does the same once per run per server, so an HTTP
  server saved as SSE works again without the page being opened.
- When the brain cannot answer, the page shows this computer's cached copy
  read-only.
- **Add/edit** (`McpServerDialog.tsx`): URL (the default) or Command; a URL's
  connection type is **HTTP (most servers)** (the default) or **SSE (older
  servers)**, which DAEX corrects after the save if the server answers the
  other way. Saved values show as "Saved" and are never read back into the
  editor. Changing the destination URL or command requires confirmation to
  reuse saved headers or environment variables. When replacing values at a
  new destination, enter all the values you want to keep. They stay separate
  from the previous destination until the edit succeeds. Switching services
  requires a new connection so existing project rules stay in force.
  **Paste JSON** accepts the usual `mcpServers`, OpenCode's `mcp`, a bare map
  or one object.
- **Saving** checks the account and the last reviewed settings. Desktop Settings
  and chat reserve a disabled tool name before writing credentials or changing
  project selection. Only that registration can complete or roll back the
  reservation. After six minutes an interrupted setup appears as disabled
  and can be removed. Project-only edits leave vault distribution alone.
  Removing a connection clears the registry entry, local off-list entries
  and vault items. A project selection referencing it remains unavailable
  until the user chooses a replacement or resets the service.

## The catalogue

Quick setups, not the list of supported servers: any server can be added by
command or URL. `matchMcpCatalogue` matches by exact URL or package name and
gives the card a brand and **By <publisher>**; others say **Custom**. Every
`oauth` entry supports the dynamic client registration DAEX's sign-in needs.
Three entries are DAEX integrations (`native`: GitHub, Linear, Atlassian);
asking for one runs that integration's connect card instead.

Each non-native entry is also a settings entry (`integrations.mcp-<id>`, anchor
`#add-mcp-<id>`), so Settings search, Cmd-K and `daex settings find` find it.

## Agents adding and removing servers

An agent asks; the person answers on a card in the agent's chat, in every
permission mode. Both cards are user-only (`isUserOnlyConsentCard`). They run on
the chat's machine and write the account-wide list (`mcpServerRequest.ts`).

- `daex mcp servers add <name>` (`mcp_registry.request`): a catalogue name, a
  server another tool has (`--import`), or one the agent describes (`--url`, or
  a command after `--`). A one-word host with no port (`https://blurb/mcp`) is
  refused. Use `daex mcp servers add sentry --another Personal` to request a
  separate account at the same address. The person can adjust project and
  computer access on the approval card, including DAEX Cloud. When multiple
  providers have the same import name, choose the source in Settings.
- `daex mcp servers remove <name>` (`mcp_registry.remove`): only when the person
  asked. Removes the server, its off-list entries and its vault items. If
  another machine replaced the server under that name meanwhile, nothing is
  removed.

The chat loads changes on the next idle turn (see below).

## Browser sign-in

`mcpOAuth.ts` runs the MCP authorization flow once, instead of each CLI into
its own store:

1. Probe with an unauthenticated `initialize`, and when that gets through,
   `tools/list` with its session id (some servers gate the second request); a
   POST turned down with a 4xx is followed by an SSE `GET` (an older server
   challenges there). A `401` with a Bearer `resource_metadata` challenge means
   sign-in (cached per URL 10 minutes; a server with its own header is not
   probed). A server that lets an anonymous client in can still **offer** a
   sign-in through protected-resource metadata for its own URL; its row shows
   **Sign in to use its tools**, and it is not held back.
2. Read protected-resource metadata (RFC 9728), then authorization-server
   metadata (RFC 8414, then OpenID).
3. Register via dynamic client registration for
   `http://127.0.0.1:<random port>/callback`.
4. Open the browser (PKCE S256, `state`, `resource`); wait up to five minutes.
5. Exchange the authorization code for tokens. The browser confirms
   authorization after the exchange succeeds.
6. Save the tokens together in `mcp/<slot>/oauth/token` in the account vault.

The sign-in always runs in this desktop's main process (the browser and the
redirect listener must share a computer), even when the tab is bound to another
machine. DAEX finishes saving and checking the connection in the app. The
vault syncs the sign-in to the selected computers. At launch
`mcpRegistryToCallerServers` adds `Authorization: Bearer <token>` unless the
person set that header. When a server needs browser sign-in (detected via a
`401` probe or a runtime auth request such as Copilot's `onMcpAuthRequest` and
recorded account-wide in `mcp/<slot>/oauth/required` keyed to its URL) or its
stored token has expired without renewal, and this machine holds no hand-set
credential header for it (`Authorization`, `Cookie`, an API key or token
header; `isMcpAuthHeaderName`, so `X-Workspace-Id` does not count),
DAEX withholds that server from launched chats and tracked CLIs across all
providers instead of passing an unauthenticated URL that can trigger surprise
browser tabs. Settings shows **Needs sign-in** with a Sign in button and new chats note
the withheld server names until the person signs in once.

**In a chat.** When a registry server was held back from a running chat for a
sign-in, or a tool call to it failed with a sign-in answer (an
`mcp/www_authenticate` challenge in the result, an HTTP `401`,
`invalid_token`, "Authentication required", Claude Code's "needs you to sign
in again (run /mcp to re-authenticate)", a server's "connect your account";
only failed calls count; not for a server whose credential is the person's
own key), the composer shows **<server> needs sign-in · Sign in**
(`mcp_registry.chatStatus` `needsSignIn`). It runs this sign-in on this
computer; a launch records whether each remote server carried a sign-in, so
the next message restarts the agent with the token. The chip's X hides it for
that server in every chat on this device; other servers still show. It returns
once that server was signed in and needs a sign-in again: the brain sends an
opaque key per server (`signInKeys`, from its URL and the stored token's
`signedInAt`, which a renewal keeps), and the hide holds for that key only.
Settings › Integrations keeps its Sign in. Agents are told not to
send the person to `/mcp` (`adeCliGuidance.ts`). Tokens with a refresh token renew under 15 minutes left,
every five minutes while the desktop runs, one renewal per server at a time
(rotating refresh tokens break on reuse). Discovery refuses metadata for another
resource, requires HTTPS (except loopback) and never follows redirects.

## What the scan reads

`mcpProviderConfigScan.ts` reads each provider's user-level config,
best-effort: Claude (`~/.claude.json`, plus the open project's entry), Codex and
Grok (`[mcp_servers.<name>]` in `config.toml`), Copilot
(`~/.copilot/mcp-config.json`), Cursor, OpenCode (`mcp`), Droid, Pi (its agent
dir's `mcp.json`), Muse, Qwen (Gemini's shape), Kimi, Devin and Antigravity.

- Project files (`.mcp.json` and similar) are not scanned; they come with the
  repository.
- The same name in two providers is one row. Names outside `[A-Za-z0-9_-]` are
  listed as not offered. Reserved names (`computer_use`, `daex-cto`, `daex-apps`, and the
  pre-rename `ade-cto`, plus underscore/case variants) are skipped.
- Codex's `bearer_token_env_var` / `env_http_headers` are read from the
  desktop's environment; when unset, the header imports with no value.
- The Codex/Grok reader is not a full TOML parser: an inline
  `mcp_servers = { … }` table is not found.

## Who gets registry servers

Decided at launch by `resolveMcpRegistryForLaunch`
([Chat › The MCP registry](../chat/README.md#the-mcp-registry)).

| Agent | Gets |
|---|---|
| Claude, Cursor, Droid, OpenCode, Copilot | every server that is on natively (stdio, HTTP, SSE). Copilot can request a sign-in only for the exact account, tool name and URL DAEX supplied at launch ([Copilot › MCP servers](../chat/copilot-sdk-provider.md#mcp-servers)) |
| Antigravity | every server that is on (stdio directly through ACP; remote HTTP and SSE registry servers, including signed-in ones, via `daex mcp stdio-bridge registry <name>` over ACP in chats and `.agents/mcp_config.json` in terminals — no secrets written to the lane folder) |
| Codex | every server that is on (stdio & HTTP natively; SSE and secret-bearing terminal HTTP servers via `daex mcp stdio-bridge registry <name>`) |
| Pi | every server that is on (stdio & HTTP natively through `pi.registerMcpServer`; SSE via `daex mcp stdio-bridge registry <name>`); none in plan mode or a side chat ([Pi MCP servers](../chat/agent-routing.md#pi-mcp-servers)) |
| Muse | every server that is on (stdio & HTTP natively in chats; SSE in chats and all remote HTTP/SSE in terminals via `daex mcp stdio-bridge registry <name>`) |
| Kimi, Qwen, Grok, Devin (local) | every server that is on (stdio, HTTP, SSE over ACP with automatic stdio-bridge fallback if a build stops advertising HTTP/SSE; secret-bearing HTTP/SSE in Kimi/Grok/Devin terminals via `daex mcp stdio-bridge registry <name>` in the lane MCP file) |
| Devin Cloud chats | none (the cloud relay has no MCP injection) |
| Personal chats, side jobs, SDK chats | none |

A running chat picks a change up by itself: when a message starts a turn and
the chat is idle, with no background job and no open question, its machine ends
the agent's process first, so the turn starts with the current list and resumes
the conversation (`refreshIntegrationsBeforeTurn`). Nothing polls, and a new
integration wakes no idle chat. It is the same for every provider's chats, and
for scouts and personal chats (their one server is `daex-apps`). A provider's
own CLI in a terminal, and a cloud run of Cursor or Devin, keep the list they
started with.

When a requested tool is missing, the agent can check `mcp_registry.chatStatus`.
For a pending change, a standalone final line of `[[refresh-chat]]` in an
assistant reply offers **Refresh chat** on desktop, web and iPhone. The button
uses the viewing chat’s own machine and session. Its `chat.refreshIntegrations`
action rechecks the current list and releases only a stale, idle runtime.
The conversation stays intact. No message is sent and no model turn starts.
The next message loads the updated tools. Sign-in prompts remain separate.

Silent OAuth token renewals keep the launch's stable `signInKey` (`signedInAt ?? clientId`)
without triggering a change, expired/withheld OAuth servers stay in `needsSignIn`
rather than `removed`, and `composio-active.json` uses atomic writes plus a
last-known-good fallback so transient read races never report `daex-apps` as removed.

**Same-named servers.** Claude, Codex and Copilot replace a same-named config
server with the launch's; Cursor's inline server wins; OpenCode merges by name.
Droid, Muse, Qwen, Kimi, Grok, Devin and Antigravity cannot be shown to
replace their own copy, so a registry server whose name their own config
declares is left to that config (`providerOwnMcpServerNames`). Pi drops a
registered server whose name its own `mcp.json` defines, by its own rule.

## Your servers on DAEX accounts

A DAEX-made Claude or Codex account runs on its own config home, which lacks the
machine login's servers. So a chat on such an account also gets the login's
user-scope servers (Claude `.claude.json`, Codex `config.toml`) at launch
(`mcpUserServersForLaunch.ts`), minus names the account or project declares,
servers off for the folder, and everything in strict MCP mode. A Claude user
server at the same URL as a registry server under another name (a `claude mcp
add` of the same server) would be a second, signed-out copy: one the account
lacks is not handed over, and one Claude loads from its own config is replaced
by the registry's entry under that name, which is then not passed a second
time (`ClaudeUserServers.standIns`; the chat maps tool names back through
them). A registry server with a DAEX sign-in is never left to the user's copy
for Claude (`leftToProvider`), so the token reaches it, unless a project
`.mcp.json` names its URL (that copy outranks the user scope and is never
replaced). A launch name the user's config also has, or a caller's own
server, keeps its name. Keeping the user's
name keeps a sign-in Claude Code made itself for that server (its own `/mcp`)
working. A user copy carrying its own key header is kept when the registry's
entry has no sign-in, and several registry servers at one URL with none under
the user's name are left alone (which account it means is not known). Nothing is
written to either home. Routed Grok and Droid launches get the user's servers
copied into DAEX's own private config (`userGrokMcpServersToml`,
`mirrorUserDroidMcpConfig`).

### A server that is off here, in the CLI's own config

A registry server that is off for a project, computer or account can also sit in
`~/.claude.json` or Codex's `config.toml`, and the CLI would start that copy. So
Claude and Codex chats keep it out (`resolveNativeMcpBlock`,
`mcpRegistryLaunch.ts`):

- **Claude** gets its name in the query's `settings.deniedMcpServers`
  (`applyClaude`), and the process never starts. That list also covers servers
  the launch itself passes, so a name in the launch's `mcpServers` never goes on
  it. `disallowedTools` would only hide the tools of a running server.
- **Codex** gets `mcp_servers.<name> = { enabled = false }` in the thread config,
  only for names its `config.toml` has.
- Tracked Claude and Codex terminals also get per-launch exclusions. Other
  CLIs may still read their own configurations independently.

DAEX respects caller-supplied servers. A blocked registry name also blocks
a matching user configuration by name. DAEX can suppress an uncredentialed
alias of a managed target. An independently credentialed entry with another
name can be a different account. Missing credentials for a selected connection
cannot be filled from a sibling account at the same URL.

Only the person's own config is covered: `~/.claude.json` (user and local scope)
and `~/.codex/config.toml`, or a DAEX account's own copies of them. A server that
the repository itself sets up, in `.mcp.json` or `.codex/config.toml`, is left
untouched by design: that file belongs to the project and its team, and the CLI
asks before it trusts it. The scan for servers to import leaves those files out too.

`McpLaunchRecord.blocked` keeps what a launch left out, so switching such a
server on or off refreshes the chat on its next turn.

### Tracked CLI terminals

A tracked CLI (a Work terminal DAEX launches, resumes or reattaches) gets the
registry's servers from the same resolver (`resolveTrackedCliUserMcp`). A
terminal's command line is kept for resume, so no secret rides on it:

| CLI | How | What |
|---|---|---|
| Claude | `--mcp-config <file>`, a private file under `<ade home>/mcp-launch/` | every server that is on, values included |
| Copilot | `--additional-mcp-config=@<file>`, a private file there | every server that is on, values included |
| Codex | `-c mcp_servers.<name>.…` flags | every server that is on (plain stdio/HTTP directly; SSE and secret-bearing HTTP via `daex mcp stdio-bridge registry <name>`) |
| Qwen | `--mcp-config <file>`, a private file there | every server that is on |
| Droid | its `--settings` overlay (`mcp.mcpServers`), a private file there | every server that is on |
| Pi | a private `--extension` file that calls `pi.registerMcpServer` | every server that is on (SSE via `daex mcp stdio-bridge registry <name>`) |
| Cursor | a private plugin folder (`--plugin-dir`, `.mcp.json`), each value as `${env:…}` with the value in the terminal's env | all but a server with a deny list |
| Muse | `muse -c mcpServers.<name>=…` flags | stdio servers without secret env, plus every remote HTTP/SSE registry server via `daex mcp stdio-bridge registry <name>` |
| Kimi, Grok, Devin | the CLI's own project MCP file in the lane folder (`.kimi-code/mcp.json`, `.grok/config.toml`, `.devin/mcp_config.local.json`; `laneMcpConfigFile.ts`) | plain servers directly, plus secret-bearing HTTP/SSE registry servers via `daex mcp stdio-bridge registry <name>` |
| Antigravity | the lane's `.agents/mcp_config.json` | plain HTTP directly, plus secret-bearing HTTP and SSE registry servers via `daex mcp stdio-bridge registry <name>` |
| OpenCode | the config of the DAEX OpenCode server it attaches to, a server profile keyed by the set | all but a server with a tool filter |

The lane files are add-only: the person's entries are never changed, DAEX
records its own entries outside the file with the exact value written, a file
Git tracks, one that does not parse, or one that (or whose folder) links out
of the lane (a lane `.grok` linked to `~/.grok`) is left alone, and a file DAEX creates
goes in the checkout's `.git/info/exclude`. Deleting the lane forgets them
(`forgetLaneMcpFiles`).

Chats and tracked terminals leave out a server if its sign-in has expired or
any declared header or environment variable is missing. Even a workspace ID
can determine the account. Omit optional fields from the saved definition
if you don't need them. Tracked terminals read values through
`setTrackedCliRegistrySecretReader`, set by the brain at boot.

## `npx` servers start without npm's launcher

`npx <package>` keeps a whole npm process alive as the server's parent (about
95–190 MB and 1–1.5 s per server per chat). For chats DAEX starts,
`npxDirectLaunch.ts` runs the already-installed package with `node` directly,
only when that copy is provably what npx would run today: simple flags only; a
registry name with no version, an exact version or a dist-tag; npx's cache
records exactly that spec; nothing shadows it in the project or global prefix;
no other registry is configured; a tag matches the registry's current answer
(fetched by the brain, at most 1.5 s on the launch path); the bin is a plain
`node` script. The install's `.bin` goes first on `PATH`. Anything else launches
as written.

Registry `npx` servers are re-pointed for every provider. The user's own `npx`
servers are re-pointed for Codex, Claude, Copilot, Cursor and OpenCode (each
can replace a same-named config server); Droid, Muse, Qwen, Kimi, Grok, Devin,
Antigravity and Pi are left unchanged.

## Background jobs start no MCP servers

Background jobs (titles, summaries, one-shots) start none of the user's servers.

- **Have a switch**: Claude (`--strict-mcp-config`), Copilot (discovery off,
  every name disabled), Qwen (`--safe-mode`), Pi (`--no-extensions`), OpenCode
  (the shared server), Codex (`-c mcp_servers.<name>.enabled=false` per server,
  `codexMcpOff.ts`; `-c mcp_servers={}` does nothing because Codex merges
  tables).
- **No switch**: Droid, Kimi, Grok, Muse and Devin start every configured
  server. Their jobs run on a private copy of the config folder under `<ade
  home>/provider-task-homes/` with the MCP files left out or rewritten
  (`providerTaskMcpOff.ts`); every other entry is linked to the real one, and a
  file the CLI replaced by rename is copied back unless the real one changed.
  Kimi and Grok jobs also run in a scratch folder, since Grok starts a trusted
  project's servers.
- Cursor one-shots run on their own home,
  `<ade home>/provider-task-homes/cursor-home`.
- Servers a plugin adds are not in these files and still start.
