# Screen control

How far a Scout may go on the screen that the person looks at. The person picks
it in the Scout's header, next to the pop-out button, and in the same header of
its [popped-out window](../chat/pop-out-window.md). The `⋯` menu of the prompt
box opens the same list.

The screen control service ([screen-control.md](screen-control.md)) runs the session and keeps its
rules. Agents invoke it via `daex screen-control` (, blocked
on remote MCP). "Co-pilot" is an internal code/CLI name only; no text in the app
says it.

## The modes

| Mode | What the Scout may do | Edge colour |
|---|---|---|
| Off | Stays off the screen | none |
| Show me (`teach`) | Draws highlights, arrows and notes. Never clicks. | cyan |
| Background (`background`) | Works inside a window, and leaves the person's mouse | indigo |
| Assist (`assist`) | Acts beside the person, shows each step, asks before risky ones | emerald |
| Drive (`drive`) | Full speed. The person's hand stops it. | emerald |

A risky step that waits turns the edge amber. The person's hand on the mouse or
keyboard turns it crimson until the person sends a message or picks a mode. A
mode that this build's co-pilot does not have (`COPILOT_MODES`) is dimmed.

## Rules

- **This computer only.** The pill is dimmed for a Scout on another computer or
  on DAEX Cloud: "Only available on the computer this Scout runs on". The brain
  checks it again: `bots.setScreenControl` needs the DAEX app of this computer
  (`thisDesktop`), and the action policy refuses an agent.
- **Off** stops the session at once and refuses the Scout's own start. It stays
  off after a restart. This computer keeps it in its own file
  (`<adeHome>/screen-control-off.json`), not in the project database, which syncs.
- **Another mode** starts or changes the session during a turn. A quieter one
  also ends the step in progress at once, with one that waits for its
  countdown. Between turns no session can run, so the next turn starts with the
  mode.
- **The pick is the most that the Scout may take.** The Scout can start a
  quieter mode.
- **No pick yet:** the Scout can start by itself when the person asks it to.

## Source file map

- `main/services/cua/screenControl/screenControl.ts`: the pick around the
  screen control service, and the state that the app shows. Runs in the brain.
- `shared/types/screenControl.ts`: modes, phases, the state and its reader.
- `apps/ade-cli/src/services/bots/botHostRouter.ts`: `getScreenControl`,
  `setScreenControl` and the `screen` event. Sync sends that event to no other
  computer.
- `renderer/components/screenControl/`: the words, the colours, the pill.
