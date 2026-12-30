# Computer Use

DAEX keeps two jobs apart:

1. **Driving things.** Agents act through DAEX surfaces: the built-in browser
   (`daex browser`), App Control for Electron apps (`daex app-control`), the
   lane's own screen (`daex screen`, see [Mac](../mac-desktop/README.md),
   [Windows](../windows-desktop/README.md) and
   [Linux](../linux-desktop/README.md) Desktop), the Apple device tool
   (`daex apple`), the user's own Chromium browser (`daex browser attach`), and,
   on macOS, Codex's own signed Computer Use client. A Scout can also draw and
   act on the screen the person looks at, on the same computer
   (`daex copilot`, see [copilot.md](copilot.md); the person sets how far in
   [Screen control](screen-control.md)). `ade` still works for every command.
2. **Proof.** An agent files a screenshot, video, trace, verification or log on
   purpose. The artifact broker stores it, links it to owners (chat, lane, PR,
   Linear issue, automation run) and the chat renders the set. See
   [artifact-broker.md](artifact-broker.md) and [proof.md](../proof.md).

Capturing is not proof: only an explicit proof call files a record.

## Source file map

### Proof broker and serving (`apps/desktop/src/main/services/computerUse/`)

- `computerUseArtifactBrokerService.ts`: the broker (ingest, list, delete,
  broken/prune/recover, review compatibility, backend status, bounded preview
  and range reads). Details in [artifact-broker.md](artifact-broker.md).
- `proofFingerprint.ts`: the attach judge (SHA-256 + size, `PROOF_DUPLICATE`,
  videos made before the chat's turn, capture-to-attach downgrade).
- `mediaCreationTime.ts`: reads `creation_time` from an MP4/QuickTime `mvhd`
  box without loading the file.
- `controlPlane.ts`: `buildComputerUseOwnerSnapshot` (owner-scoped artifacts,
  latest backend, summary, artifact-derived activity).
- `localComputerUse.ts`: macOS capability descriptor, `createComputerUseArtifactPath`,
  `createComputerUseScratchPath`, `toProjectArtifactUri`.
- `artifactMediaServer.ts`: the token-guarded `127.0.0.1` HTTP server that
  plays proof videos with Range support, local and remote.
- `artifactStreamProtocol.ts`: MIME table, Range parse and the one containment
  check, shared by `ade-artifact://`, the media server and the broker.
- `artifactByteRange.ts`: one bounded slice (≤ 2 MiB) for `readArtifactRange`.
- `artifactDisplayCopy.ts`: JPEG display copies of large pictures for remote
  tiles. `proofPlayableVideo.ts`: playable-video checks.
- Shared: `apps/desktop/src/shared/proofProvenance.ts` (`proofSource`,
  broker-only metadata keys), `artifactStreamUrl.ts` (`ade-artifact://project/…`
  and media-server URLs), `pathCase.ts`, `proofArtifacts.ts`
  (`normalizeComputerUseArtifactKind`).
- `apps/ade-cli/src/services/proof/adeCaptureRegistry.ts`: files DAEX's own
  capture actions wrote (path + hash, one-shot), so only those ingest as DAEX's
  capture.

### The user's own browser

- `apps/desktop/src/main/services/userBrowser/userBrowserDiscovery.ts`: which
  Chromium browsers (Chrome, Edge, Brave, Arc, Helium, Chromium) have remote
  debugging on, from each profile's `DevToolsActivePort` (reads files only);
  `chooseUserBrowserTab`.
- `userBrowserAttachService.ts`: `attach` / `detach` / `status`, one CDP
  connection per chat attachment, App Control's action engine for page commands.
- `apps/desktop/src/main/services/shared/cdpClient.ts`,
  `cdpPageDiagnostics.ts`, `withTimeout.ts`: shared with App Control.
- `apps/desktop/src/shared/userBrowserLabels.ts`: `attached:`, `detached:`,
  `target:` words shared by printer and transcript.
- `apps/ade-cli/src/services/builtInBrowser/userBrowserRouting.ts`: routes the
  runtime's page commands to the attachment.

### Reflex goals

`daex <surface> do "<goal>"` runs in the brain through the existing action bus.
Choose `browser` (pin `--tab`), `app-control`, `screen` (macOS, Windows or Linux),
`apple` or `android`. The CLI supports `--max-steps 1..32` (default 8),
`--no-replay`, `--json` and `--text`. Exact control paths (`Settings -> Appearance`)
and **1–4 chained imperative clauses** (`fill <field> with <value>` / `type <v> into <f>`,
`select|pick|choose <opt> [from <f>]`, `click|tap|press|open|toggle <target>`,
joined by `and`/`then`/`,`/`;`, reserving `->` for control-label paths) resolve locally with zero vision tokens.
Free-form goals can send control labels to Jev or the chat’s utility model, and
vision can send a frame to Jev. Analytics receive only closed categories and numbers.

The adapter in `apps/ade-cli/src/services/cuaGoal.ts` pins the observed target,
checks the live revision and routes each input through the ordinary caller and
hold checks. An unexpected dialog, ambiguous action or stale observation stops
the run. Check the live result before resuming. The cache records a whole flow
only after success, binds muscle memory to row `context` and document `timeOrigin`,
and stores a validated risk score per step.

### CLI fast path, unified `batch` & live eval harness

- **Fast path (`apps/ade-cli/src/lib/cliCua.ts`):** core verbs across `browser`,
  `app-control`, `screen`, `apple`, `android`, and `screen-control` bypass full
  CLI bootstrap with flexible `--text`/`--json` placement.
- **Unified cross-surface `batch` (`apps/ade-cli/src/services/cuaActions.ts`):**
  1–32 mixed steps or up to 64 pure `drag`/`touchPath`/`swipe` steps (256 total
  segments): `click`/`tap`/`tap-element`, `fill`, `type`, `press`/`key`,
  `drag`/`touchPath`/`swipe`, `scroll`, `wait`, `settle`, `clear`, returning
  `{ ok, outcome, completedCount, failedStep, observation }`. Compact `--diff`
  strips unchanged trees (98–99% smaller); `--full` opts out.
  With `daex screen batch --window <id>` and `daex screen wait --window <id>`,
  a text wait checks the selected window's accessibility observation. A title
  wait checks the selected window itself. Mac text checks include attached
  sheets and app-modal panels from the same process. Target a separate system
  panel by its own window ID. On Linux, move the window fully on screen and
  separate overlapping windows of the same app if a match is ambiguous.
  A missing window, empty tree or reported partial read cannot confirm `--gone`.
  This checks text exposed to accessibility. Verify saved data separately.
- **Event-driven `settle` & fast mobile capture:** `built_in_browser.settle` and
  `app_control.settle` (also usable as `{"action":"settle"}` in `batch`) wait on
  DOM mutations, paint frames, and pending network; `apple snapshot --no-screenshot`,
  `apple settle`, and `apple watch`/`watch-frame` reuse `frameSeq`/`frameHash`;
  `android frame`, `android snapshot --no-screenshot`, `android settle`,
  `android touch-path`, `android scroll-to --direction`, and `android type --allow-unfocused`
  run over persistent scrcpy.
- **Live black-box eval (`scripts/cua-eval/`):** `fixture-server.mjs`, `run-eval.mjs`,
  `run-cross-os-smoke.mjs`, `blackbox-tasks.json`, and `verify-ledger.mjs` verify
  real end-to-end CUA accuracy against an independent server ledger. The smoke
  run includes a sign-in on a lane screen (on a Mac in `web-page-app.swift`, so the
  person's own browser stays out of it).

### Muscle memory (`apps/desktop/src/main/services/cua/muscleMemory/`)

- `cuaMuscleMemory.ts`: flows an agent finished once, kept to replay without a
  model (`lookupFlow`, `recordFlow`, `recordHealedStep`, `recordReplayOutcome`,
  `pruneStaleFlows`). One file per flow in `ADE_HOME/cache/cua-muscle-memory/`,
  named by the surface and a hash of scope and goal. At most 500 flows; 30 days
  unused or three failed runs in a row drops one.
- `stepFingerprint.ts`: `fingerprintElement` names a target by role, label, app
  id, row and open dialogs, never by position; `matchStep` finds it again or
  refuses (`unexpected_modal`, `missing_target`, `ambiguous_target`,
  `dialogs_unknown`). Only the macOS and Windows desktop lists show dialogs, so
  a caller on any other surface passes the open ones. A `toggle` step saves the
  wanted state, and the match says when the switch is set already.
- Shared: `apps/desktop/src/shared/types/cuaMuscleMemory.ts`.

### Action rows in the transcript

- `apps/desktop/src/shared/computerUseActionSummary.ts`: parses one shell
  command (`daex screen|browser|apple …`, also via `"$DAEX_CLI_PATH"` or `"$ADE_CLI_PATH"`) into
  verb, element, app, surface, effect; null when unsure. Splits unquoted
  redirections off words. A global `--machine <name>`, before or after the
  domain, is kept on the summary and names that computer in the row ("Took a
  screenshot on launch ad filming mac") instead of "the lane screen".
- `computerUseActionOutput.ts`, `computerUseActionPresentation.ts`,
  `guards.ts`: output parsing, words and run layout.
- `apps/desktop/src/renderer/components/chat/chatComputerUseRows.ts`,
  `ChatComputerUseActions.tsx`, `ChatViewedImages.tsx`: the rows.
- `apps/desktop/src/main/services/apps/appIcons.ts`: app icons for rows
  (`ade.app.getAppIcon`, macOS only).
- iOS: `apps/ios/ADE/Views/Work/WorkComputerUseSummary.swift`,
  `WorkComputerUsePresentation.swift`, `WorkComputerUseActions.swift`.
- How rows fold: [chat/transcript-and-turns.md](../chat/transcript-and-turns.md).

### Direct Codex Computer Use

- `apps/desktop/src/main/utils/codexComputerUse.ts`: resolves and verifies the
  standalone OpenAI client and returns the MCP launch config.
- `apps/desktop/src/main/services/chat/agentChatService.ts`: merges the
  `computer_use` server into Codex `thread/start` / `thread/resume` and maps
  its tool events and elicitations.
- `apps/desktop/src/shared/cliLaunch.ts` (plus `agentChatCliLaunch.ts`,
  `ptyService.ts`, `externalSessionsService.ts`): the same server as
  `-c mcp_servers.computer_use.*` flags for tracked Codex CLI start, resume,
  imported resume and fork, resolved at each launch.

### Renderer

- `apps/desktop/src/renderer/components/chat/ChatComputerUsePanel.tsx`: proof
  card, lightbox, drawer, availability states, delete.
- `useArtifactPreview.ts`: preview source and failure cause (`offline`,
  `unsent`, `unplayable`).
- `apps/desktop/src/renderer/lib/playableMedia.ts`: relabels `video/quicktime`
  as `video/mp4` for Chromium (stored metadata keeps the true type).
- `AgentChatMessageList.tsx`, `chatCardPrimitives.tsx`, `ChatProofCitation.tsx`:
  per-turn "N proof filed" (`ChatProofCount`) and `ProofActionThumbnail`.

### IPC and runtime RPC

`window.ade.computerUse`: `listArtifacts`, `getOwnerSnapshot`,
`deleteArtifacts`, `listBrokenArtifacts`, `pruneBrokenArtifacts`,
`recoverArtifact`, `updateArtifactReview`, `readArtifactPreview`, the push
`event`, and `mediaBaseUrl` (answered by main, never the runtime). The rest
route renderer → preload → the project's runtime → broker, over the SSH
JSON-RPC for remote projects (`remoteRuntime/runtimeRpcClient.ts`). The CLI's
RPC tools (`screenshot_environment`, `record_environment`,
`ingest_computer_use_artifacts`, `list_…`, `delete_…`, `list_broken_…`,
`prune_broken_…`, `recover_computer_use_artifact`) in `adeRpcServer.ts` use the
same broker.

## Gotchas / fragile areas

- **Muscle memory never stores typed text.** A `fill` step names the field and
  the caller brings the value. A password, code, card or token field, or a
  label that holds a key, refuses the whole flow. Windows and web lists do not
  say that a field hides its text, so there only its name gives it away; a
  caller that knows sets `sensitive` or `password`. A later label can repeat
  what was typed (a search result), so pass the typed text as `typed`: it is
  compared, never stored. It is a cache, not a skill: keep it out of projects
  and prompts.
- **Capture is not proof.** `screenshot_environment` / `record_environment`
  take `proof: false` by default and write to `.ade/cache/tmp/computer-use/`;
  `daex proof capture` / `record` set it. `daex browser record` and
  `daex app-control record` file only with `--caption` (captioned auto-stopped
  browser recordings auto-file too). On iOS and Android, `screenshot --out <path>`
  without `--caption` writes a scratch file instead of auto-filing a generic
  proof row. Owner claims are resolved only on the proof branch.
  `daex proof attach <path>` promotes a scratch file later.
- **The `computer_use_artifacts` action domain has no `ingest`.** Ingest goes
  only through `ingest_computer_use_artifacts`, which runs
  `validateComputerUseOwnerClaims` and caller-root resolution.
- **Proof must be new bytes.** The broker refuses bytes already filed
  (`PROOF_DUPLICATE`), flags a video recorded before the chat's turn, and
  stamps `metadata.proofSource`. In-process recorders pass `provenance` and skip
  both; a CLI capture counts as DAEX's only if `adeCaptureRegistry` still holds
  it with the same hash.
- CLI observations and action follow-ups read elements by default. Request
  `--screenshot` for pixels or `--map` for a numbered overlay on browser,
  App Control and lane desktop observations. Handles still resolve against
  recent observations. Browser actions that start a new main document wait
  for DOM readiness and paint within a bounded budget.
- **An agent never moves the person's browser.** The tab in front changes for an
  agent only from that chat's own tab (`agentMayTakeFront`), popups come forward
  only from a tab in front, and a page nobody sees gives the keyboard back
  (`returnStrayFocus`). `--panel` and handoffs emit `open-request` with
  `laneId`/`chatSessionId`; the pane that shows that chat opens the tab, or the
  request waits up to 10 min for it (`renderer/lib/agentBrowserOpens.ts`).
  An AI app outside DAEX has no chat but follows the same rules, in tabs of its
  own (`outsideAppTabs`). Its `--panel`, which the CLI sends for it by default,
  shows at once.
- **Hidden browser tabs have no compositor surface.** Opening a tab with
  `--background` (`--bg`) keeps it inactive and leaves the Browser panel closed.
  With no DAEX Desktop to hold it, that open fails; other opens fall back to the
  lane's screen.
  Image observations, `screenshot`, `proof` and `record` park a hidden tab
  attached just past every display for the capture (warmed ~120 ms if never
  shown), then detached. A minimized or hidden window draws nothing, so on macOS
  and Windows the page moves to a transparent stand-in window until the DAEX
  window is back (`builtInBrowserStandInWindow.ts`). It is never shown while the
  Mac app is hidden: showing any window un-hides the app. With no window open,
  or on Linux with the window minimized, optional image requests answer with the
  DOM and `screenshotUnavailable`; `screenshot` and `proof`
  (`requireScreenshot: true`) fail. A `--keep-rendering` tab off screen is always
  drawn in the stand-in window. Electron's throttling switch applies to one page,
  so each navigation sends it again (`keepNavigatedPageDrawing`): without that, a
  page in a covered window draws nothing.
- **Continuous paths & mobile helpers.** `drag --path "x1,y1;x2,y2;..."` (2–128
  points) works across browser, App Control, and lane screens; `batch` accepts
  up to 64 drag steps (256 total segments), routing >2-point mobile drags to
  native `touchPath`. `apple scroll-to` and `android scroll-to` (`--max-steps`)
  scroll offscreen elements into view, and iOS snapshots expose Safari
  `webDiagnostics` (`loaded`, `blank`, `loading_stalled`, `error`).
- **Videos stream from main's loopback server**, not `protocol.handle`, which
  cannot answer the second Range read an end-indexed MP4 needs. URLs carry a
  per-launch token and `?root=<project>`; main serves only projects open on this
  computer, jailed to `.ade/artifacts`, never the focused window's project.
  Refusals log `computer_use.artifact_serve_refused` with a reason.
- **Remote bytes are never synced back.** Remote images use
  `readArtifactPreview` (10 MiB data URL); remote videos are read in ≤ 2 MiB
  `readArtifactRange` slices (CTO role) sized to the measured link; large
  pictures get a cached JPEG display copy (`.ade/cache/artifact-display/`, 400
  max) for tiles only. See
  [Remote runtime](../remote-runtime/README.md#a-slow-or-dropping-link).
- **Codex Computer Use needs explicit opt-in and a verified binary.** Only on
  macOS, only with `[plugins."computer-use@openai-bundled"] enabled = true` or
  a `[mcp_servers.computer_use]` section not set `enabled = false`. The
  resolver checks `$CODEX_HOME/computer-use/` then bundled plugin caches; a
  candidate must pass `codesign --verify --strict` with OpenAI team
  `2DC432GLL2` and bundle id `com.openai.sky.CUAService.cli`. DAEX launches
  the signed helper directly so the OS entitlement is the helper's, not a
  wrapper's. Elicitations become Allow once / Deny cards (Always allow only
  when `_meta.persist` permits); full-auto never approves them silently.
- **Windows has no Codex Computer Use or native capture** and reports
  `blocked_by_capability`; App Control, Windows Desktop and proof ingestion
  still work.
- **Do not re-add** the passive `proofObserver.ts`, `ComputerUsePolicy`
  modes, readiness gates, the Settings > Computer Use panel or Ghost OS probes.
  They were removed on purpose.

## Browser use is visible

Every `daex browser …` command from a chat marks that chat as using the
browser: a globe on its session card and header, a live dot on the Browser
tool, and the same on the phone. The mark expires about 20 s after the last
command (held while recording). See
[An agent is using the browser](../chat/README.md#an-agent-is-using-the-browser).

**Who can use the DAEX browser.** One machine-wide setting, in the browser's ⋯
menu and Settings → Browser: **All agents, all lanes** (default), **Agents in
lanes I approve** (asked once per lane) or **Chats I approve** (once per chat).
One answer covers every site. Keys in the dialog's first 0.6 s are ignored.
Grants live in the desktop's global state. Electron main decides for every
caller (local chat, brain bridge, remote runtime). When asked, an agent command
waits up to two minutes; each desktop call returns `approval_pending` after
15 s (within the bridge's 60 s for opening a page) and the CLI re-runs it. A Block fails
with `approval_blocked`. Unanswered prompts close after 10 minutes. Protocol
blocks, site-permission prompts, login handoffs, chat/lane tagging and tab
leases do not change with the setting.

## Attach to the user's own browser

When the user asks for their own browser ("the tab I have open"),
`daex browser attach` connects to it. The request is the consent; the browser
shows its own "Allow remote debugging?" prompt.

- Runs inside the chat's runtime, so it works headless or remote. Output names
  machine and tab: `attached: Google Chrome on <machine>, tab "<title>" (<url>)`.
- Finds `DevToolsActivePort` in each profile dir (newest wins; stale files
  skipped). Only `attach` connects, so `status` never triggers the prompt.
  With none enabled, it names the page to turn it on
  (`chrome://inspect/#remote-debugging`, …). `--browser`, `--user-data-dir`,
  `--tab <text>` narrow it; ambiguous tabs are listed for the agent to ask.
- While attached, `observe`, `click`, `fill`, `clear`, `type`, `key`, `scroll`,
  `hover`, `wait`, `open`, `reload`, `back`, `forward`, `screenshot`, `proof`
  and `trace` act in that tab with the same handles and `hit:`/`effect:` lines;
  every answer starts `target: your <browser> on <machine>`. Only http(s)
  navigation. New tabs, isolated sign-ins, handoff, recording, network logging,
  drag and upload stay DAEX-browser-only.
- Observations go to `.ade/cache/user-browser-observations/` and the capture
  registry, so `daex browser proof` files them as DAEX's capture.
- Ends on `daex browser detach`, tab close, browser quit, 30 idle minutes, or
  chat end. Detach during the pending prompt aborts the handshake
  (`CdpClient.connect` takes an `AbortSignal`), which removes the prompt.
- Only the attaching chat may act in it. The runtime decides once per call and
  the router obeys, so a call never falls through to DAEX's browser unchecked.
  The chat id is a reported label, not a token (same-user processes are
  trusted, as with the built-in browser).

## Lane screens

Mac, Windows and Linux Desktop give each lane its own screen
(`daex screen`, the `mac_desktop` action domain). They change nothing above:
`daex screen proof --caption "…"` is the only call that files a record
(`backendName: "ade-mac-desktop"`, `backendStyle: "manual"`, owners lane,
chat and the lane's primary PR); a bare `screenshot` writes scratch. DAEX ships
its own driver (`ade-desktop-driver`) rather than embedding OpenAI's signed
binary.

## App Control

App Control drives developer-owned Electron apps over CDP, one session per
lane, with the same observe/act loop as the browser, window recording, and
screenshot-backed context chips. Proof: `daex app-control proof --caption`
(backend `ade-app-control`) and captioned recordings (provenance
`ade-recorder`). Full surface: [app-control.md](app-control.md).

## One action answer

Every acting command on the browser, App Control, lane screens and the Apple
device tool answers with two facts first (`--text`):

```
hit: button "Save" (obs-…:e:12)
effect: observed — the URL changed
```

- `hit` names the resolved element and its reusable handle, or where input went
  (`no element; acted on a point`, `… sent to whatever had focus`,
  `no element matched`).
- `effect`: `observed` (something changed; reason names it), `unconfirmed`
  (nothing visible changed; ends "observe again before you continue"),
  `not checked` (no compare; reason says why), `waiting` (browser only,
  `waiting_for_approval` in JSON: a navigation waits on the browser-use prompt).

JSON carries `resolved` and `effect` (`ComputerUseActionEffect` in
`shared/types/agentObservation.ts`). Per surface: browser and App Control
compare the locate-time DOM snapshot with the post-action observation (`wait`
and `--no-observe` answer `not checked`); lane screens compare with the lane's
newest observation; Apple simulator and Android emulator acting verbs compare
status-bar-masked frame hashes across a bounded settle window (reporting
`observed`, `unconfirmed`, or `not checked` with the reason).
`compareAgentEffectFingerprints` (`shared/agentObservation.ts`) checks URL,
title, windows, scroll, elements, count, focus and a frame hash; element hashes
ignore reordering, sub-4-point jitter, whitespace and busy indicators, and only
the shared prefix of capped lists is compared.

An action that opens a page reads the new page: Chromium never answers a
screenshot of a page that is being replaced, so `capturePageScreenshotForObservation`
listens for `Page.frameNavigated` and takes it again.

## Take over and hand back

A person can take any of a chat's hands-on tools (built-in browser, a lane
screen on Mac/Windows/Linux, the iOS Simulator or DAEX Cloud iPhone, the
Android emulator) from Work, Chats, a scout's Browser and Screen tabs, the web
client or the phone, and an agent can hand one to them (`daex ui handoff <tool>
--reason`, also `daex screen|apple|android handoff`).

- **Offered only from someone.** An open tool has one row: its machine menu on
  the left; on the right what the agent does and **Take over**, or the hold with
  **Done** ("Return to agent" on the phone). With no agent on the device the
  right side is empty (the person just uses it), and while the device is off or
  boots there is nothing to take, so neither shows. `ToolHoldBar.tsx` and
  `WorkToolPanelBar.tsx` (`deviceLive`), `WorkDeviceSourceBar` on the phone.
- **One gate for every provider.** The brain keeps the holds
  (`apps/ade-cli/src/services/workTools/toolHolds.ts`, contract in
  `shared/types/toolHolds.ts`). `adeRpcServer.ts` refuses an agent's acting
  call on a held tool's action domain with `human_hold_active` before it
  reaches the domain service, so Claude, Codex, Cursor and queue-only
  providers (Droid, Qwen, Kimi, Antigravity) are stopped alike.
  `toolHoldKindForAction` maps the call to a tool: a tool domain, a saved login
  typed into the chat's tab (passwords sign-in/sign-up: browser), App Control
  input, or a step of the [co-pilot](copilot.md) on the person's own screen
  (both: screen). Reads and releases stay allowed. A browser hold stops
  one chat; a screen, simulator or emulator hold stops every chat in the lane.
  `machines.call` (`multiProjectRpcServer.ts`) refuses the same way.
- **Refusal, not replay.** A queued action replayed after the hand-back would
  land on a screen the person changed, so the agent gets a typed refusal and
  waits with `daex ui wait` (a blocking call: no turn, no tokens). It prints the
  hand-back note; an end in the last 10 minutes still answers a late wait.
- **No stray turns.** The note reaches the agent through the waiter if one is
  waiting, else an inline steer naming the running turn (`expectedTurnId`,
  providers that take notes mid-turn), else it stays for the chat's next turn
  (`toolHolds.test.ts`). One case starts that turn at once: the person presses
  Hand back and the chat is a scout's (`noteHandBack` and `startHandBackWake`
  in `agentChatService.ts`). A scout works alone, so nobody writes the next
  message. A timeout or a let-go never starts a turn. A browser sign-in the
  person hands back does the same when the scout's turn already ended. The note
  is DAEX's words, not the person's: it carries `hostContinuation.reason: "tool_hold"`,
  and every client hides it.
- **Ends.** Hand back (person only), timeout (30 min for a take-over, 15 for an
  agent's hand-off, 2 h at most), or released: the agent withdrew a hand-off
  nobody took yet, the window that took it let go (it names its hold, so a newer
  take-over stays open), the tool went away (a lane screen closing tells the
  agent to open it again), or the chat ended (released quietly: no card, no
  note, so nothing writes into a deleted chat). An agent hand-off raises the
  chat's hand and a phone alert; an end lowers it once no other hand-off of the
  chat still waits. A take-over the person made on their own goes back when
  they leave its pane; an agent's hand-off stays theirs until Done. Input
  that reaches a device while the agent uses it (a touch that starts on the
  screen, a scroll over it, a key it takes, a hinge pinch, or a pane control
  that sends to it: a hardware button, a turn, a fold from the hinge dock or a
  posture, store screenshots that fold it, Power off, Switch device, a Tools
  drawer or quick-chip command such as a location, appearance, setting,
  permission, app launch, opened URL or test run) takes a
  quiet hold (`ToolHold.quiet`, from `DEVICE_INPUT_EVENT` in
  `device/deviceInputSignal.ts`): refused the same, but no card and no note,
  and it goes back a minute after the last such input, each tool on its own
  countdown. Turning or zooming the 3D body, view and inspect toggles, inspect
  clicks, screenshots, recordings, and a touch on a picture with no live video
  take nothing.
- **Analytics.** `ade_feature_used` `work`/`tool_hold`
  (`toolHoldProductAnalytics.ts`, `docs/logging.md`).
- **Surfaces.** The chat gets a `tool_handoff` card (`ToolHandoffCard.tsx`,
  also drawn for `browser_login_handoff`). The tool's pane shows `ToolHoldBar`
  ("You're in control", elapsed time, note, Done — hand back) in Work
  (`WorkToolPanelBar`), scouts (`ChatToolHoldStrip` in `BotComputerTools.tsx`) and Chats
  (`ChatToolHoldStrip`). The renderer copy is `state/toolHoldStore.ts`: one
  `listHolds` read when a pane opens, then `tool_hold_changed` events and the
  cards; nothing polls, and a resting DAEX Cloud scout is never asked. The
  chat reads its cards from the events, not only the ones on screen
  (`useHandoffCardFeed`): a card that ended out of view must end in the store
  too. Phone and web client use `workTools.listHolds|takeOver|handBack` sync
  commands.
- **A browser sign-in hand-off** lives on the desktop's tab, not in the brain's
  table. The desktop sends its start and end to the brain
  (`chats.browserHandoff`), which writes the card, wakes the chat and works for a
  chat no project window has open. A hand-off that was open when the desktop
  quit ends at its next start (`endBrowserHandoffsOfLastRun`). The web client
  and the phone end it with the `handBack` tab input of
  `workTools.sendBrowserTabInput`, which names the chat and the start time.

## Cross-links

- [proof.md](../proof.md): `daex proof` and the drawer contract.
- [artifact-broker.md](artifact-broker.md): records, ingestion, deletion.
- [app-control.md](app-control.md): App Control.
- [Mac](../mac-desktop/README.md), [Windows](../windows-desktop/README.md),
  [Linux](../linux-desktop/README.md) Desktop.
- [Automations](../automations/README.md): no automation-level proof policy;
  agents file their own proof.
