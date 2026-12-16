# Pop-out chat window

One chat or one Scout in its own small window that stays over every other app.
Desktop only: macOS, Windows and Linux. The web client has no windows, so it
offers nothing. There is no CLI or iPhone equivalent.

It is a real `BrowserWindow` with DAEX's own page (`#/popout`), never a portal
of another window. So copy, selection, editor shortcuts, menus, dictation and a
live Call work there as they do in DAEX. The page shows the standard
`AgentChatPane` and its prompt box.

## Where it opens

| Chat | Places |
|---|---|
| Work chat | The right-click menu of its card, the `⋯` menu of its prompt box, the fourth row of Chat Actions. Never the chat's top bar. |
| Scout (also a project's CTO) | The `↗` button in its header, the `⋯` menu of its prompt box, the menu of its row in the Scouts list. |
| Personal chat | The `⋯` menu of its prompt box, the menu of its row. |

The item says **Pop out chat**, or **Focus popped-out window** when the chat has
its window already. A side chat and a shared lane's guest chat have no item.

## Two sizes

- **Chat** (380 × 480 to start): the conversation and the prompt box.
- **Bar** (380 × 54): one capsule. At the left is the Scout's face, or a handle
  for other chats. In the middle is the prompt, with no box of its own. At the
  right are the call, dictation, stop and send buttons, then Show the chat and
  Close. The text grows to four lines (114) and then scrolls.

The bar shows more only when the person needs it:

| State | What the bar shows |
|---|---|
| The chat works | A dot in place of the handle, a light along the lower edge, the stop button. |
| The chat needs an answer | An amber edge and "Needs your answer" in place of the prompt. A click shows the chat. |
| Screen control is on | The edge and the dot on the face have the mode's colour. A click on the face opens the modes. |
| The Scout waits for an approval on the screen | An amber line over the prompt, with Stop. |
| The person has the screen | A crimson line over the prompt, with Resume and Stop. |
| A call | The call's strip in place of the prompt: the level, mute, end. |

The modes, the bar's own menu (right-click: Show the chat, Back to DAEX, Close)
and a message float next to the capsule. The window grows for them, up when the
bar is in the lower half of the display. A menu that has no room opens the chat
size.

The same React tree stays mounted in both sizes (the bar hides the conversation
with CSS, `renderer/popout/popout.css`), so a call or a dictation continues. The
bar keeps the left edge and the width, and stays on the window's nearer edge of
the display.

**Back to DAEX** closes the window and opens that exact chat or Scout in a
project window. **Close** only closes it. Both close the page in the normal way,
so it saves its draft and ends its call. The window and DAEX share one draft for
the chat. The windows close with the last
project window.

## When a Scout takes the screen

A Scout's window opens by itself, and DAEX's windows minimize, in two cases:

1. The person turns its [screen control](../computer-use/screen-control.md) on (`turnedOn` on the brain's `screen` event).
2. Its session starts while a DAEX window covers half of its display or more.

DAEX's windows minimize only after the Scout's window is on screen. Back to DAEX
restores the windows that it minimized, and no other. If the person types in
another app, that app keeps the keyboard.

## Source file map

- `shared/popout.ts`: the target, the sizes, the words, what Dock opens.
  `shared/popoutRoute.ts`: the route.
- `main/services/popout/popoutWindowController.ts`: which windows are open, the
  bounds in each size, dock, and the Scout's own rule. No Electron.
- `main/services/popout/popoutWindow.ts`: the `BrowserWindow` and each
  difference by platform. `registerPopout.ts`: IPC and the project windows.
- `renderer/popout/`: the page. `renderer/components/popout/`: the header, and
  what each place that offers the window uses.

## Gotchas

- A pop-out is not a project window. Main never picks it to show something in
  (`adeWindows()` leaves it out). Its window session is a copy of the project
  window's.
- The window is see-through, and the page draws its shape: the chat size clips
  the `body`, so a dialog's scrim keeps the round corners, and the bar has a
  capsule with nothing around it. A part that fills the whole window shows
  square corners. Only a Mac gets the system's shadow; elsewhere the system
  draws it around the window's rectangle.
- `useBarShape` (`PopoutWindow.tsx`) reads the prompt box from the page and
  tells main the height. The page also says which edge stays, because it draws
  the capsule on that edge.
- A page around a chat pane that is not a Work chat names its chat with
  `ChatHostContext`. Without it, the pane offers nothing.
- The bar's CSS names parts of the prompt box by their `data-` attributes and
  labels. If you rename one, look at the bar again.
