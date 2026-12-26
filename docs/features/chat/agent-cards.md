# Agent cards: one shared "the agent needs you" card (agentCard v1)

The source of truth for the card a provider raises when the agent needs the
person: approve, answer, link, plan (and turn health, which stays an event).
Desktop (and the web client, which is the desktop renderer) and the iPhone both
follow this page. Swift cannot import the TypeScript constants, so the
[label table](#label-table) here is the contract both sides copy.

Owner decisions (2026-12-07) are in **bold**.

## Goals

- One card frame for every provider and every surface.
- Five bodies: **approve**, **answer**, **link**, **plan**, **turn_health**.
- The header always says who is asking: the provider logo, plus the MCP server
  or subagent name when there is one.
- The primary button names its effect.
- Every click changes the screen at once, and every card leaves exactly one
  receipt in the chat history.
- Shared code wherever providers do the same thing.

DAEX's own cards (secret, connect, mcp-server, machine-removal, login,
connection-approval, composio-connect, cloud-lane-approval) stay in
`shared/nativeInputCards.ts`. agentCard covers provider-raised cards.

## How a card looks

A card that asks for something sits at the prompt box, is solid, and takes its
colors from the theme. On top of its words it has a window onto the DAEX sky
with the thing it is about. A question's card is the sky as a whole, the same
in light and dark: who asks, the question and what it is about in white words,
the answers white paper under them.

- **Desktop:** `PromptCard.tsx` is the frame and `promptCardArt.tsx` the
  drawings. Inside `ChatComposerShell` the prompt box itself becomes the card,
  so there is never a box in a box; elsewhere (`CliAgentPane`) it draws its own
  edge. In a narrow pane the window becomes a strip on top. Every card in the
  prompt box uses it, and so does the Take over card in the transcript
  (`ade-pc-inline`: no float, no entrance).
- **iPhone:** `WorkPromptCard.swift` holds both. The window is a strip on top.
  Used by questions, DAEX Cloud computers, `daex apple plan` and the Take over
  card. The picture never costs an answer its place: it is left out when the
  card would have to scroll, while the person types, and at accessibility text
  sizes.
- **A drawing says something true:** the price, the app, who asks, whose turn it
  is. No price in the card's words, no price tag.
- **Real marks only.** An app, a computer's maker or a service wears its own
  logo, from the assets already in the app; with none, the object stays plain.
- **Every approval has its picture**, the owner's decision of 2026-12-26: a
  command, a file or a tool looks like the other cards. See
  [What an approval is about](#what-an-approval-is-about). Plans and settings
  have none.
- **Every option stays.** A new look never drops a control. Where the host
  recommends Deny (the action deletes), the filled button is never the one that
  allows it.

### What an approval is about

`shared/approvalAbout.ts` reads one kind from what the request already carries
(the command, the paths, the tool's name, the provider's own kind, the MCP
server), and with it the card's title and its drawing. It is the only place
that does: a provider's new card gets both with no work there. It is shown
only; nothing is allowed, denied or remembered from it.

| `about.kind` | Title after the agent's name | Drawing |
| --- | --- | --- |
| `command` | wants to run a command | A terminal with the program's name |
| `delete` | wants to delete a file, or wants to run a command that deletes files | A page over a bin |
| `edit` | wants to change a file (or `3 files`, or to move one) | A page with a pencil |
| `read` | wants to read a file | A page |
| `folder` | wants to look in a folder, search your files, work in another folder | A folder |
| `web` | wants to open a web page, search the web, use the internet | A browser on the site |
| `app` | wants to use `<tool>` in `<server>` | A slip with the app's icon |
| `screen` | wants to control your computer | The two pointers of the hand-off card |
| `agent` | wants to use `<tool>`, wants more access, needs your OK | The agent's mark |

- `about.label` is the one word on the drawing: the program, the file's name,
  the site.
- **The asker's own title** (a Pi extension's confirm) is never lost. It is the
  title when the request says nothing else, and else a line over the request's
  words. DAEX's own empty titles ("Copilot shell permission") are dropped.
- **Color:** Allow and the light in the sky are the asking agent's, as on a
  question. A scout keeps DAEX's.
- **A delete is not a toy.** The sky is the plain night, the drawing hangs
  straight, the card carries the red **Delete** chip on desktop, and Allow is
  red, as on an app's delete card. A command counts when it runs `rm`, `del`,
  `Remove-Item`, `find … -delete`, `git clean` and the like, also inside
  `bash -lc "…"`. The list is not complete, so a command without the red is
  not promised to be safe: the full command stays on the card.
- **Enter never allows a delete.** On other approvals the keyboard starts on
  Allow, so Enter allows. On a delete it starts on the card itself
  (`approvalKeyboardStart`), where Enter does nothing and Esc still says no:
  the person clicks Allow, or moves to it with Tab.
- **Room:** the words come first. In a pane of 480 px or less the picture goes
  away. On the iPhone the title stands on the strip itself, and the strip goes
  away at accessibility text sizes and while the person types a reason.

## Data: `providerMetadata.agentCard`

`apps/desktop/src/shared/agentCard.ts` holds the type, the reader and the
builders.

```ts
type AgentCardV1 = {
  v: 1;
  body: AgentCardBody;
  asker?: { serverName?: string | null; toolName?: string | null };
  headline: string;        // one line, plain text, never the raw URL
  detail?: string | null;  // the server's or agent's own words, rendered as text
};
type AgentCardBody =
  | { kind: "approve"; subject?: { label: string; verbatim?: string | null } | null;
      allowForChat?: { label: string; scope: "command" | "tool" | "server_session" | "server_always" } | null;
      choices?: Array<{ label: string; value: string; decision: "accept" | "accept_for_session" | "decline" }>;
      choiceQuestionId?: string | null; // where a choice's value goes back
      denyNote?: boolean;               // Deny can carry a typed reason
      allow?: false;                    // no option fits a plain Allow: none is drawn
      summary?: { label: string; text: string; note?: string | null } | null; // what the command does
      about?: { kind: ApprovalAboutKind; label?: string | null } } // the drawing
  | { kind: "answer" }     // fields = request.questions (unchanged)
  | { kind: "link"; url: string; host: string; openable: boolean; retriesOnAccept: boolean }
  | { kind: "plan"; handoffSupported: boolean }
  | { kind: "turn_health" }; // drawn from turn_health / turn_resumable events
```

- **Why `providerMetadata`:** `readPendingInputRequest` drops unknown top-level
  fields but keeps `providerMetadata` whole, and the iPhone reads it as a
  dictionary. The descriptor is additive; old clients ignore it. Never add a
  new top-level field for it.
- **Reader:** `readAgentCard(request)` is defensive. A missing, malformed or
  newer (`v` other than 1) descriptor is `null`, and the client falls back to
  today's behaviour for that request kind, so a new client works against an
  old brain. `openable` is re-derived from the URL: a peer cannot make a
  non-http(s) link openable.
- **Builders** (the only place a card's words are decided):
  - `buildMcpElicitationAgentCard` (called by `buildMcpElicitationCard`):
    `link` for a URL elicitation, `answer` for a form, `approve` for an
    approval riding the elicitation method (Codex's MCP tool approval).
  - `buildPlanApprovalRequest`: the one plan card for Claude (ExitPlanMode),
    Codex (plan item and plan text), Copilot (exit plan mode) and Qwen
    (`AcpDialect.ownPlanMode`). Every provider reads `plan_decision: approve | reject` (`planAnswerApproves`).
  - `buildToolApprovalAgentCard`: `approve` with the subject (the exact
    command, the file, or the tool), `allowForChat` only when the provider
    can honour a chat-wide answer for this ask, and `approveChoicesFor`: the
    provider's other options (`choices`, read through the shared chooser, so
    an option Allow, Allow for this chat or Deny already sends is never
    repeated) and whether Deny takes a typed reason (`denyNote`: Claude,
    Copilot, Cursor, and Muse when the choice Deny sends accepts feedback). When no option
    the provider offers fits a plain Allow (Droid's spec choices, an ACP
    request offering only refusals), the body says `allow: false` and drops
    `allowForChat`: desktop and the iPhone strip draw only the choices and
    Deny, so no Allow goes out as a cancel. A host that knows the choices
    always sends `choices`, even empty; its absence marks an older host.
    `providerMetadata.subjectText` replaces a file or tool subject's text: Cursor's
    own question puts the path with its diff there, or the tool's arguments.
    `approvalPlainWords` puts the same subject after Cursor's reason where no card
    is drawn: a text message, `daex chat pending` and inbox, a parent agent.
    `summary` says what a command does in the provider's own words: Copilot's
    `commandSummary` of a long command, or the `description` an agent sent
    with its command (Claude, Copilot's `intention`, and ACP agents that send
    one, such as Qwen). Its `label` says whose words they are, and its `note`
    keeps the request's other words, such as why it asks. It is shown only and
    never decides anything. Codex sends no description; its `reason` stays the
    card's prose. `about` and the headline come from
    [`approvalAbout.ts`](#what-an-approval-is-about); a host too old to send
    `about` gets both read by the client on desktop, and the agent's mark on
    the iPhone.
  - `deriveAgentCard`: applied once in `emitPendingInputRequest`, so every
    provider-raised card carries a descriptor even when no specific builder
    ran.

## Clients: which card draws what

- **Desktop** (`AgentCardComposer.tsx` on the frame in `PromptCard.tsx`):
  every provider's tool, command and file approval (`approve`), every MCP
  sign-in link (`link`), and an ask whose fields did not parse (`answer`,
  with only Not now). The old generic approval block is gone.
  - **An old host** sends no descriptor: the client derives the same one
    (`agentCardForRequest` = `readAgentCard ?? deriveAgentCard`, an MCP
    elicitation URL included), so every card still gets the frame.
  - The approve body shows the provider's words, then the exact subject,
    masked, with every character a screen would not draw named
    (`ApprovalText`); both scroll. With a `summary` it shows, in this order:
    the label, the summary in normal text, the `note`, then "Full command" and
    the command box, always. The iPhone strip draws the same. Both name any
    part of a command they leave out (over about 100,000 characters). The provider's own `choices` are extra
    buttons (ACP's "Reject always", Copilot's whole-site "Allow
    `*.example.com` for this chat", Droid's and Muse's own), and
    "Add a reason to Deny" opens a field when `denyNote` is set. An old
    host's descriptor without `choices` gets them read from the request
    (`agentCardForRequest`).
  - **A card answers its own item id** (`onApproval(..., targetItemId)`), so
    a second card that takes focus while a click is on its way is never the
    one answered.
  - Questions (`AskQuestionComposer`) keep their editor and pages and wear
    the same card: who asks, with the subagent and the MCP server as chips,
    then the question. An agent's card wears its own color, from
    `shared/providerColors.ts` (`agentCardColors`; iPhone
    `WorkAgentCardColor`): the clouds, the picks and the main button. A scout's
    keeps DAEX's, with an amber button. The answers show
    what they are about; see [Answers](composer-and-ui.md#what-an-answer-shows).
    Several questions are named tabs (numbers past five) with **Back** and
    **Next**; Next never needs an answer, and the last page asks for the
    skipped ones.
    A headline that only says who asks is not shown. Every ACP agent's question arrives here: an
    `elicitation/create` form (Devin, Antigravity), or Grok's own
    `_x.ai/ask_user_question`, which the host turns into the same form
    (`grokAskUserQuestion.ts`). A server named like the asker is not repeated. Their decline says **Not now**; Esc in a field only leaves
    the field.
  - The plan card (`ChatProposedPlanCard`) is the `plan` body: **Implement**,
    **Keep planning**, **Implement in a new chat** when offered, and Copy
    plan; the plan scrolls in place.
  - DAEX's secret card is a `PromptCard` like the other native cards and
    shows its own error (`cardShowsOwnError`).
- **Transcript:** one row per card (`AgentCardReceipt` in
  `CardAnswerReceipt.tsx`), in the line look of `CardReceipt`: the asker's
  logo, the headline, and the live state. Approvals, plans and open
  questions use it; an answered question keeps its expandable answers and
  goes live (Sent, `<agent>` continuing) while the agent picks the answer
  up. DAEX's own cards keep their own receipts.
- **Turn health** (`TurnHealthCard.tsx`, the iPhone's
  `WorkTurnHealthCardView`): the same frame in the transcript, with no close
  button; see [Turn health](#turn-health).
- **iPhone** (`WorkAgentCardStrip`): any provider's approval or permission
  with an `approve` or `link` descriptor; Details opens the whole request.
  The strip draws the descriptor's `choices` and, with `denyNote`, "Add a
  reason to Deny"; a choice or a reason goes out on `chat.respondToInput`
  (`answers[choiceQuestionId]` / `responseText`), a plain decision as
  before. So Claude's approvals (Deny with a reason included), ACP's reject
  always and Copilot's whole-site allow are on the strip. From an older host
  (no `choices`), an approval that offers its own choices stays on the
  question card, and one with no descriptor keeps
  `WorkApprovalComposerStrip` and `WorkPermissionCard`. The question card's header shows the headline and
  the server, its decline says Not now, and the plan strip says Implement /
  Keep planning under "Plan ready for review". `WorkAgentCardLabels` copies
  the label table.

## Answers (unchanged wire)

- `decision: accept | accept_for_session | decline | cancel`, plus `answers` /
  `responseText`. **No new answer path.**
- accept = the primary button. decline = **Not now** or **Deny**. cancel = the
  card closed without an answer (timeout, turn end, crash, Stop).
- **"Allow for this chat" is only offered in modes that ask** (full access
  shows no approve card, except for control of the computer).
  - Shell and command tools: the scope is **the exact command**.
  - Other tools: the tool, labelled honestly, "Allow `<tool>` for this chat".
  - Control of the computer (Devin's `computer` tool): the tool, labelled
    "Allow for this chat", under the title "Devin wants to control your
    computer". It asks in every mode, full access too.
  - Muse's shell choice saves a project rule, so the button says "Always allow
    `<command>` in this project" and carries `allowForChat.savesRule`: a
    subagent's card then drops the line that says it covers this chat.
  - Muse and the ACP agents get the button only when the answer is remembered.
  - The grant semantics belong to the session-grant code; the card only draws
    `allowForChat.label`.

## Which option an answer sends (`shared/providerOptionChooser.ts`)

Every provider that answers an approval with one of its own options goes
through one chooser: ACP agents, Muse, Droid, Pi, OpenCode, Cursor, Copilot
and Claude. Each provider's options are normalized to `allow_once`,
`allow_always`, `reject_once` and `reject_always`, in the order the provider
prefers them (`*ProviderOptions`, or `optionKinds` on the ACP and Muse cards),
then `chooseProviderOption(options, decision, picked)`:

- An explicit pick of an offered option wins, but a decline never selects an
  allow, and a reject pick beside an accept refuses (a contradiction fails
  closed). An allow pick wins over the decision it came with too: a "once"
  pick sent with `accept_for_session` allows once and grants nothing (owner
  decision: the narrower thing the person named stands).
- Otherwise `accept_for_session` prefers an "always" allow, `accept` a "once"
  allow, `decline` a "once" reject.
- Nothing fits: null, and the caller cancels or denies. Never a silent
  approve, and never an allow the provider did not offer.
- `explicitOnly` options (Copilot's whole-site allow, Droid's spec choices,
  Muse's abort) are sent only when picked.
- **A mode switch is never an answer** (owner decision, 2026-12-08). An
  approval allows or denies the one call; modes change in the picker. Devin's
  "Yes, switch to bypass mode" (`switch_bypass`) is dropped by the ACP bridge
  before any card, chooser or full-access answer sees it, and the bridge
  answers any id it did not offer with a cancel (`isModeSwitchOption`). The
  desktop and iPhone clients drop one an older host still sends.

The receipt and the chat-wide grant follow the option chosen, so a "Reject
once" sent with an accept reads Declined and grants nothing.

**Full access** is one gate (`fullAccessAutoAllow` → `chatRunsAtFullAccess` +
`fullAccessAllowOption`): DAEX answers a tool approval itself only with an
allow option (a "once" allow first), never a reject or the first option
blindly; a request with no allow option shows its card. When the provider
offers only an "always" allow (Droid without `proceed_once`), full access
sends that one (owner decision: full access means no prompts). For an ACP agent the
chat's mode now and the mode its runtime opened with must both be full access
(Devin's own `bypass` included), so lowering access takes effect on the next
request. Each provider's native full-access setting (OpenCode's `"*": allow`,
Pi's empty `approvalTools`, Claude's bypass, Copilot's full-auto) stays the
provider's own.

## Answers the provider refuses

A card whose answer has to reach a provider that can refuse it delivers first
and closes after (`localPendingInputs[].deliver`, OpenCode's permission
reply): Muse's `approval/decide` and `userInput/answer`/`cancel`, OpenCode's
question replies and permission replies. A refusal keeps the card open and
fails the answer call with the reason ("Muse didn't take this answer: …"), so
the client shows the card's error (desktop) or `reportCardAnswerError` (iPhone)
and the person can answer again; nothing closes over an agent that is still
parked. A decision the provider settled meanwhile closes the card on its own
event. OpenCode announces a reply (`form.replied`, `permission.replied`) before
its own call returns, so while DAEX's reply is on its way that event leaves
the card to the reply: it closes as answered, or, when OpenCode refuses ours
because someone answered elsewhere, on that other answer.

## Link flow (every provider that sends links)

1. **Open `<host>`** (primary), **Not now** (decline), and a small "Copy link".
2. After Open, the primary becomes **I've signed in — continue** (accept),
   with a small "Open again".
3. A non-http(s) link: no Open button, the reason shown, and the link as plain
   text with Copy.

Opening must not take the person off the chat: the browser opens in the side
tools pane when the chat is on Work, otherwise in the system browser.

## Feedback after every click

- **Composer:** the clicked button shows a spinner and its in-progress label at
  once; other buttons disable; errors show on the card (`CardError`).
- **Transcript receipt:** one row per card, `waiting on you` → `sent` →
  `<agent> continuing` → `done` / `declined` / `cancelled` / `failed`, driven by
  one shared answer-in-flight state used by both the composer and the
  transcript.
- An answer from another device closes the card with "Answered on `<device>`"
  when known, else "Answered elsewhere". Never silently.
- A cloud wake shows "Waking `<machine>`…" while the answer waits for it.
- Timing breadcrumbs: click → host accepted → card closed → the provider's
  first event after.

## Lifecycle (main), shared across providers

- **One way to close open cards:** `settleOpenCards(managed, { reason, runtime?,
  only?, codexPlanApprovals?, providerReason? })` in `agentChatService.ts`.
  Stop, turn failure, runtime teardown, worker / CLI exit and Restart use it
  for every provider. Each card is answered `cancel` and gets exactly one
  `pending_input_resolved` receipt. Codex keeps its JSON-RPC store
  (`settleCodexPendingInputs`), OpenCode answers its permission and form
  requests, Cursor and Droid answer their hook waiters; every other card waits
  in `localPendingInputs` and closes by source (the provider's own plus the
  `ade` cards DAEX's tools raised during the turn).
- **Claude parks on the shared path:** `parkClaudeCard` is a thin wrapper over
  `parkLocalPendingInput` (it keeps the idle-watchdog pause and the
  unattended refusal). A Claude tool approval answered with `accept` plus a
  "Deny" chip is read through the entry's `decide`.
- **Copilot has its own source**, `"copilot"`, on every card it raises.
- **Cards wait for the person; DAEX has no cutoff.** Claude's 5-minute MCP
  cutoff is gone. One agent has its own: see
  [A question its agent stops waiting on](#a-question-its-agent-stops-waiting-on).
- **A turn quiet on an open card:** after the normal quiet threshold the
  quiet watch raises the chat's Needs-you attention once (cleared when the
  chat owes no answer). It posts no card: the open card already says it
  waits. Older brains posted a "Still waiting on you" `turn_health`
  (`reason: "waiting_on_input"`, no actions); desktop, web and the iPhone
  skip it.
- Automation runs that nobody can answer still decline
  (`refuseCardNobodyCanAnswer`).
- **A card answered after a restart reads like any answer.** A DAEX Cloud
  computer that sleeps while a card waits, or a brain that restarts, takes the
  card's waiter with it. The card still takes the answer, and the answer goes
  to the agent as a message with `metadata.pendingInputAnswer`. No client draws
  that message as a bubble (desktop and web `transcriptEventDrawsNothing`, the
  iPhone `userMessageIsCardAnswer`), and no notice is written. The card keeps
  the person's choice (an allowed tool: the agent runs it again). Only a key
  that was not saved reads `cancelled`, with "This request ended when DAEX
  restarted, so nothing was saved". A Claude plan card says to send a message
  to go on, because its answer changes the chat's mode. Codex async questions
  use the same hidden message.
- **A turn that waited on the person is not "Interrupted".** Restart recovery
  closes it as `completed` with `done.waitedOnPerson` and writes no restart
  notice (only a line for background jobs the restart cut off). That end
  finishes no work (`doneFinishedWork`): no chime, no report to a parent chat,
  no snoozed-row wake, no side-chat forward, no scout reply, no next-step
  suggestion. The chat stays "Needs you" across any number of restarts:
  persists keep `awaitingInput` while `awaitingInputAtLoad` is set, and that
  clears when any card is resolved, the chat is settled, or a new turn starts.

## A question its agent stops waiting on

An Antigravity subagent waits 60 seconds for a permission answer, then goes on
without it. Only such a card has a time limit; every other card looks as it
always did.

- **The limit is data:** `providerMetadata.timeLimit = { askedAtMs, waitsMs }`
  (`shared/pendingInputTimeLimit.ts`), set from the dialect
  (`AcpDialect.childQuestions`). `askedAtMs` is the host's clock. A client reads
  it against the host's time, never its own: `hostClock.ts` (iPhone
  `WorkHostClock`) learns it when a card comes live and from `capturedAt` on a
  history read or a `chat_subscribe` snapshot. So a reload, a second device or
  a computer with a wrong clock still shows the right rest.
  Either clock can be set meanwhile, so an estimate that nothing confirmed for
  5 minutes gives way to the next stamp.
- **While it waits:** a 2 px line in the card's color along the top edge runs
  out, with a clock and `timeWaits` at the end of the buttons. For the last 15
  seconds both turn to the warning color, once, and the note says `timeEnding`.
  Nothing ticks, pulses or moves. With reduced motion the line stands still.
- **Only the agent's own word closes it,** never a timer in DAEX. The host
  drops the waiter (`acpPermissionBridge.stoppedWaiting`) and answers the agent
  nothing: a `cancelled` would stop the whole subagent. The receipt is
  `pending_input_resolved` `cancelled` with `answers.__closed: "timed_out"`, and
  reads `timedOut`. An older client reads "Cancelled". An answer that comes
  later, from any device or `daex chat respond`, is refused: it sends nothing,
  saves no "for this chat" grant, and adds no second receipt. A card whose
  runtime was replaced cannot hear the agent, so an answer after the limit
  closes it as timed out and is refused the same way.
- **After that** the card softens in place, with the chip `timedOut`, the line
  `stoppedWaiting`, and the buttons `askToRetry` and `dismiss`. Ask to retry
  sends a short message as the person (`askToRetryMessage`), into the running
  turn when the agent takes one. The composer is open again under the card, and
  the chat no longer "Needs you". The card leaves with the person's next
  message, the end of the turn, or the same subagent's next question. Dismiss
  closes it on that device only. Then only the receipt stays.
- Desktop and web: `CardTimeLimit.tsx`, `timedOutCard.ts`, and the `timedOut`
  entries of `derivePendingInputRequests`, which `resolvePendingInputs` leaves
  out. iPhone: `WorkAgentCardTimeLimit.swift`.

## Turn health

One card body, `turn_health` (`TurnHealthCard.tsx`, the iPhone's
`WorkTurnHealthCardView`): **one compact row in a box**, as wide as its
content. The provider's logo, the model ("Claude Haiku 5.5"; the provider's
name when the model is unknown or the card is a subagent's), what happened in
a few words ("No reply for 2 min", "Stopped mid-turn"), and the buttons:
Keep waiting, then the main one (Restart or Resume) in the provider's own
colour (`readableAccentOnAgentCard` / `ADEColor.readableAccentFill`, which
fall back to the card's ink when a brand colour such as Cursor's near-black
cannot be seen). Codex's nudge and retry sit behind More. A failure shows on
a small line under the row. On a narrow iPhone the buttons move under the
text and share its width. It draws two things:

- **The quiet card** (`turn_health`): Restart / Keep waiting for every
  provider, plus Codex's Send nudge and Retry same server. The quiet watch
  (`chatQuietTurn.ts`) posts it. It says how long nothing came ("Quiet for
  6 min"), or, when the provider's own log shows it, "Stopped responding.
  Antigravity is retrying" (`providerRetry`; "Could not answer." when the
  request failed instead of going silent).
- **Resume** (`turn_resumable`, ADE-350): a local Cursor turn that stopped,
  failed or lost its worker after Cursor started its run. Not offered after an
  auth or usage-limit failure.

Rules:

- **`supportedActions` is the only source of the buttons**, from
  `wait | nudge | retry_same_runtime | restart_resume | resume_turn`.
  `quietCardActions(provider)` decides the quiet card's list in one place.
- **`turn_resumable { turnId, reason, supportedActions, at }`** is a new event
  older clients ignore (a `turn_health` would draw a broken quiet card on
  iPhones in the field). The chat service announces it on every save
  (`announceResumableTurnIfChanged`): offered while the chat keeps a resumable
  record and no turn runs, withdrawn (empty `supportedActions`) when a later
  turn starts or the record goes. A newer offer replaces an older one; the
  offer is persisted, so a reload neither repeats it nor misses one a crash
  left unsaid.
- **The action** is `chat.recoverTurn { sessionId, turnId, action }`. Every
  provider emits `turn_recovery` `recovering` before doing any work, then
  `recovered` or `failed`; Keep waiting emits `recovered` at once. The card
  shows the in-progress label on the click (`runTurnRecoveryClick` in
  `closingPendingInputs.ts`, which survives scrolling and remounts), follows
  the `turn_recovery` events, shows a failure on the card, and becomes its
  own receipt once the action went through. A resumed turn's `status:
  started` carries `resumedFromTurnId`; the answer says `continued` or
  `re_asked`.
- **The legacy `codex_turn_stalled`** is built in one place on the host
  (`legacyCodexStallFor`) and still sent beside a Codex quiet card for
  iPhones that draw only it. Current clients ignore it.
- **A frozen Codex app-server:** when the app-server answers neither stall
  probe (`thread/read` and `thread/turns/list` both time out; an error reply
  counts as an answer), DAEX's own record of open
  work (a command it saw start) no longer holds the card off, since a frozen
  app-server never reports that work ending. The card goes up with `reason:
  "runtime_state_unknown"` ("Not responding for N min").
- **Codex's dead watch:** when Codex reports `waitingOnApproval` /
  `waitingOnUserInput` but no card is open, the watch re-arms once; still no
  card a threshold later, and the quiet card goes up (`reason:
  "waiting_on_approval" | "waiting_on_input"`, with Restart).
- **Scoped chats** (personal chats, scouts) act on the card through their
  scope's `recoverTurn`; a lane-share guest's adapter refuses with its
  reason, which the card shows.
- A quiet card nobody clicked becomes a receipt (in the chat and in an
  orchestration parent's copy) once the agent answers again or its turn
  ends, so it stops offering Restart on a working turn. A deadline the machine
  slept through starts the wait again instead of posting a card.
- The quiet card folds with its turn; a Resume card stays visible after it.

## Edge cases

- Two windows or devices answering at once: the first wins; the second shows
  "Answered elsewhere".
- An answer after the turn ended, after a worker crash, or after an app
  restart.
- Stop with cards open, for every provider.
- Several cards at once, and subagent cards: the right card is answered even
  if focus moves mid-answer.
- Esc never wipes typed text.
- Long messages and URLs: the body scrolls, the URL shows as its host, and the
  full URL is reachable via Copy.
- Secret fields are never echoed into receipts or drafts.
- Full access never shows approve cards, but always shows answer and link
  cards.
- Old clients against a new host, and new clients against an old host.

## Label table

`AGENT_CARD_LABELS` in `shared/agentCard.ts`. The iPhone copies these strings.

| Key | Text |
| --- | --- |
| `linkOpen` | Open `<host>` |
| `linkOpening` | Opening… |
| `linkContinue` | I've signed in — continue |
| `linkOpenAgain` | Open again |
| `linkCopy` | Copy link |
| `linkNotOpenable` | This link can't be opened from here. Copy it and open it yourself. |
| `linkRetriesOnAccept` | The agent retries the tool as soon as you continue, so finish on that page first. |
| `linkHeadline` | `<asker>` wants you to sign in |
| `notNow` | Not now |
| `deny` | Deny |
| `denyWithNote` | Add a reason to Deny |
| `denyNotePlaceholder` | Why not? The agent reads this. |
| `allow` | Allow |
| `allowCommandForChat` | Allow this command for this chat |
| `allowToolForChat` | Allow `<tool>` for this chat |
| `allowServerForChat` | Allow for this chat |
| `allowServerAlways` | Always allow |
| `commandSummary` | `<Agent>`'s summary |
| `commandDescription` | `<Agent>`'s description |
| `submit` | Send |
| `planImplement` | Implement |
| `planKeepPlanning` | Keep planning |
| `planHeadline` | Plan ready for review |
| `answerHeadline` | `<asker>` needs your input |
| `approveHeadline` | `<Agent>` wants to run a command, and the others in [the table above](#what-an-approval-is-about); `<Agent>` needs your OK when nothing says what |
| `sending` | Sending… |
| `restarting` | Restarting… |
| `receiptWaiting` | Waiting on you |
| `receiptSent` | Sent |
| `receiptContinuing` | `<agent>` continuing |
| `receiptDone` | Done |
| `receiptDeclined` | Declined |
| `receiptCancelled` | Cancelled |
| `receiptFailed` | Failed |
| `timeWaits` | Waits ~`<n>` min |
| `timeEnding` | Expires in ~15 s |
| `timedOut` | Timed out |
| `stoppedWaiting` | `<subagent>` stopped waiting after `<n>` s and continued without `<what>`. |
| `withoutCommand` | running this command |
| `withoutAnswer` | this permission |
| `askToRetry` | Ask to retry |
| `dismiss` | Dismiss |
| `answeredOn` | Answered on `<device>` |
| `answeredElsewhere` | Answered elsewhere |
| `waking` | Waking `<machine>`… |
| `endedOnRestart` | This request ended when DAEX restarted |
| `healthRestart` | Restart `<agent>` |
| `healthRestartShort` | Restart |
| `healthNoReplyShort` | No reply for `<n>` min |
| `healthQuietShort` | Quiet for `<n>` min |
| `healthNotRespondingShort` | Not responding for `<n>` min |
| `healthStuckWaitingShort` | Stuck waiting on a card that never came |
| `healthNoReplyNoTime` | No reply (iPhone, an older event with no timing) |
| `healthQuietNoTime` | Gone quiet (iPhone, as above) |
| `healthNotRespondingNoTime` | Not responding (iPhone, as above) |
| `resumeStoppedShort` | Stopped mid-turn |
| `resumeFailedShort` | Turn failed |
| `resumeWorkerExitShort` | Quit mid-turn |
| `healthKeepWaiting` | Keep waiting |
| `healthNudge` | Send nudge |
| `healthNudging` | Nudging… |
| `healthRetry` | Retry same server |
| `healthRetrying` | Retrying… |
| `healthResume` | Resume |
| `healthResuming` | Resuming… |
| `healthSlowHeadline` | `<agent>` is slow to answer |
| `healthQuietHeadline` | `<agent>` has gone quiet |
| `healthWaitingApprovalHeadline` | `<agent>` is waiting for approval |
| `healthWaitingInputHeadline` | `<agent>` is waiting for your input |
| `healthTurnEnded` | This turn ended. |
| `resumeStoppedHeadline` | `<agent>` stopped mid-turn |
| `resumeFailedHeadline` | `<agent>`'s turn failed |
| `resumeWorkerExitHeadline` | `<agent>` quit mid-turn |
| `resumeDetail` | Resume picks the turn up from its last saved step. |
