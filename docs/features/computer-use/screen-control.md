# Screen control

Hands-free live screen control for a local Scout on the computer the person is
currently looking at.

The person toggles **Live Screen** from the Scout's header (next to the pop-out
button), the expanded [popped-out window](../chat/pop-out-window.md), or the
composer `⋯` menu. When Live Screen is active, the popped-out Scout collapses
into a sleek floating pill (`ScoutLivePill`) showing the Scout's animated
avatar, live status, mic mute/unmute, stop-action, expand-to-chat, and end
controls.

The underlying screen control service runs the native overlay stage, hardware
hand-brake, and protected-app gates. Agents invoke screen control via
`daex screen-control` (blocked on remote MCP).

## How Live Screen works

- **Scout-owned identity & memory.** Starting Live Screen builds a compact
  prompt-cached brief from the Scout's identity, `USER.md`, `MEMORY.md`,
  `RULES.md`, open work, story summary, and recent chat messages. Overlays
  (rings, arrows, captions) tint to the Scout's accent color (`setTheme`), while
  confirmation prompts stay amber and human takeover stays crimson.
- **Fast motor on the user's own subscription.** Layer 2 uses the predefined
  fast model from the Scout's provider family (`cuaMotorPolicy.ts`, user's own
  CLI subscription). Optional System-1 routing (`Gemini Decision 2`) runs when a
  Gemini key is configured.
- **Parameterized muscle memory.** Safe, repeated non-destructive workflows
  (like `"search {slot0}"`) are generalized into secret-free templates and
  verified against live accessibility fingerprints before replay, auto-pruning
  after 3 misses.
- **Layer-3 bridge & grouped recaps.** Mid-loop, the fast motor can call
  `ask_scout` to query the Scout's memory/archive or `handoff_scout` to
  delegate repo, lane, PR, Linear, or MCP work directly into the Scout's main
  chat thread. While Live Screen is running, the Scout chat shows a pinned live
  strip (`ScoutLiveStrip`) under its header (`Show pill` / `Mute` / `End`), and
  when a session ends (or right before a handoff), completed screen actions
  collapse into one tidy expandable `LiveScreenRecapCard` in the transcript.

## Native session modes (`daex screen-control`)

| Mode | What the Scout may do | Edge colour |
|---|---|---|
| Off | Stays off the screen | none |
| Show me (`teach`) | Draws highlights, arrows and notes. Never clicks. | Scout accent / cyan |
| Background (`background`) | Works inside a window, and leaves the person's mouse | indigo |
| Assist (`assist`) | Acts beside the person, shows each step, asks before risky ones | Scout accent / emerald |
| Drive (`drive`) | Full speed. The person's hand stops it. | Scout accent / emerald |

A risky step or external send confirmation turns the edge amber. The person's
hand on the mouse or keyboard trips the native hardware brake and turns the edge
crimson until the person resumes or sends a new command.

## Rules

- **This computer only.** Live Screen is disabled for Scouts on another computer
  or on DAEX Cloud: "Only available on the computer this Scout runs on". The
  brain enforces `caller.userClient && caller.thisDesktop` on both
  `bots.setScreenControl` and `bots.liveScreenAction`, and `actionPolicy.ts`
  blocks agents from calling them.
- **At most one active Live Screen session.** Starting Live Screen on a second
  Scout cleanly stops the first Scout's live session and disposes its motor.
- **Off** stops the session at once and refuses the Scout's own start. It stays
  off after a restart (`<adeHome>/screen-control-off.json`, never synced).

## Source file map

- `main/services/cua/screenControl/screenControl.ts`: the person's screen
  control policy, mode state, live state merge, and takeover/force-off hooks.
- `main/services/cua/screenControl/screenControlService.ts`: native overlay,
  capture, tree, input, and safety enforcement.
- `main/services/cua/live/scoutLiveScreenService.ts`: Scout Live Screen session
  lifecycle, provider-family motor selection, Layer-3 `ask_scout`/`handoff_scout`
  bridge, and one-line chat receipts.
- `main/services/cua/live/scoutBrief.ts`: bounded, secret-redacted prompt-cached
  Scout brief builder.
- `main/services/cua/live/paramTemplateMemory.ts` &
  `main/services/cua/muscleMemory/cuaMuscleMemory.ts`: secret-free parameterized
  template learning and fail-closed replay.
- `shared/types/screenControl.ts`: `ScreenControlMode`, `LiveScreenState`,
  `LiveScreenActionArgs`, and state readers.
- `apps/ade-cli/src/services/bots/botHostRouter.ts`: `getScreenControl`,
  `setScreenControl`, `liveScreenAction`, and the local-only `screen` event.
- `renderer/components/screenControl/`: `ScreenControlPill` (binary toggle),
  `ScoutLivePill` (floating capsule + mic/VAD capture), `useScreenControl`, and
  `screenControlCopy`.
