# Live Screen Co-Pilot

A Scout draws and acts on the screen the person looks at, on the same
computer, with `daex screen-control` (alias `daex copilot`). The person's hand
stops it at once.

It is the one computer-use surface that uses the person's own screen. Every
other surface has a screen of its own (`daex screen`, `daex apple`, …).

## Who may use it

`authorizeLocalScoutCopilot` runs on every call and fails closed. It needs all
of these:

1. The chat is a Scout's. `agentChatService.scoutIdOfThread` says so; the
   caller's word does not count. The RPC server stamps the chat.
2. The person sits at this computer. The Scout's last message must come from
   the DAEX app on this computer (`SessionInputOrigin`, `local: true`), at most
   10 minutes before a session starts. A phone, the web, another computer, a
   schedule and another agent all make it unknown, and unknown is refused.
   When such a message arrives during a session, the session ends at once, also
   in the middle of a step.
3. The brain does not run on a DAEX Cloud computer, and the system is macOS or
   Windows.

A session starts, looks, draws and acts only during the Scout's turn, so a
command that a turn left running does nothing later.

An automation step and a connected AI app (DAEX MCP) cannot use it. Any model works: no model takes part
in a safety decision.

## Modes

| Mode | Input | Border |
|---|---|---|
| `teach` | None. Drawing only. Double Escape ends it. | cyan |
| `assist` | Each step is shown first (180 ms) while the person is active (idle < 5 s). | emerald |
| `drive` | Full speed. | emerald |

An acting session ends with the chat's turn. A lesson's drawings stay for 10
minutes after it.

## The brake

Two native processes, and shared memory between them:

- The **brake** watches for input that DAEX did not post (untagged: more than
  6 px of mouse movement, a click, a scroll, a key). The first one writes the
  *latch*, the number of the stopped epoch, from inside the event callback.
- The **stage** draws, and posts each gesture behind a *gate*. The gate reads
  the latch before every event. A stopped epoch never posts again, and no brake
  process means no input.

On Windows the hooks do not see a finger on a touch screen or input for an
administrator's window. The brake compares them with the system's last-input
time (within about 130 ms), and reports a *lost brake*. That is a takeover too.

So a stop does not wait for a pipe, for the brain or for a model. Then the
stage flashes crimson, and the service drops each step in progress and opens a
[tool hold](README.md#take-over-and-hand-back) (`human_hold_active`). The Scout runs
`daex ui wait`. **Done** on the card gives the screen back, and so does a new
message from this computer.

| | macOS | Windows |
|---|---|---|
| Brake | `ade-capture-helper --copilot-brake-v1`: a listen-only event tap | `ade-capture-helper.exe --copilot-brake-v1`: `WH_MOUSE_LL` + `WH_KEYBOARD_LL` |
| Stage | `ade-notch-helper --copilot-stage-v1`: AppKit panels, `CGEvent` | `ade-capture-helper.exe --copilot-stage-v1`: layered windows, `SendInput` |
| Out of captures | `sharingType = .none`, and its windows are left out of each look | `WDA_EXCLUDEFROMCAPTURE` (Windows 10 2004+) |
| Grants | Input Monitoring, Accessibility, Screen Recording | none; a window that runs as administrator refuses the input |

The overlay takes no clicks, except the close button of a drawing and the
countdown card. `getStatus().overlayWindowIds` lists its windows.

For a labelled arrow the native helper tries four positions for its tail
and keeps the tip fixed. An explicit starting point takes priority. Crowded
labels can still overlap. Prefer one visible target at a time. For a keyboard
action the review card stays visible without marking an arbitrary rectangle.

## Risky steps

`copilotRisk.ts` is code, not a model. It reads the control's name from the
system (accessibility API), the text on the screen (local OCR) and the Scout's
`--intent`. The Scout's words can only make a step more careful. A step that can
send, buy, delete or allow something, or a control DAEX cannot name, waits 3
seconds with a Cancel button. When nobody touched the computer for 5 minutes,
silence is not a yes: it waits for **Allow**, and only a real click counts.
After the countdown DAEX reads the control again, and stops if it changed.

Typing and keys take no position: they go to the control that has the keyboard,
and DAEX checks that control.

Refused in every mode: password fields (a click too), the system's security questions, and
DAEX's own windows (a Scout must not answer its own cards).

## Source file map

- `apps/desktop/src/shared/types/cuaCopilot.ts`: the closed words and the wire types.
- `apps/desktop/src/main/services/cua/copilot/`
  - `authorizeLocalScoutCopilot.ts`: the rule above.
  - `copilotService.ts`: the session. One per computer, shared by all runtimes.
  - `copilotNative.ts`: starts the two processes; an old helper is read for the
    mode's flag and never started to find out.
  - `copilotRisk.ts`, `copilotActionDomain.ts` (the `copilot` domain), `copilotTelemetry.ts`.
- `apps/ade-cli/src/cliCopilot.ts`: `daex screen-control` (alias `daex copilot`),
  with macOS ↔ Windows parity for `strokes` (freehand overlay paths), `say`,
  `drag` (2-point or multi-point `--points`), and focus/target inspection (`Inspect`/`VerifyFocus`).
- `apps/desktop/native/ADECaptureHelper/…/Copilot*.swift` (brake),
  `ADENotchHelper/…/Copilot*` (stage), `ADECaptureHelperWin/src/copilot_*.h`
  (`core` the wire and the rules, `brake`, `eyes`, `hands`, `stage`).
- `do "<goal>"` runs Reflex (`cua/reflex`) with surface `own_screen`: local OCR,
  then Jev or the chat's small model. Each click takes the same path as any other.

## Tests

- `copilotService.test.ts`: who may use it, teaching posts nothing, a cancelled
  countdown posts nothing, and 200 random takeovers with no later input.
- `apps/desktop/scripts/copilot-native-fuzz.mjs`: the real native processes
  against each other, with no window and no event. On Windows CI it also runs
  `--live` (real hooks, real input, and a pixel check of the captures).
- `swift test` in both native packages.

Never test it on a screen that a person uses. `--simulate` (brake) and
`--dry-run` (stage) open no tap and no window, and post nothing.
