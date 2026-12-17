# Screen control on the person's computer (Scouts only)

Call this feature **Screen control** and use the Scout's name when speaking. The CLI is `daex screen-control` (alias `daex copilot` — internal command names, don't expose them to the person).

Only a Scout in its own chat can help on the person's Mac or Windows screen when they ask for help here (full macOS ↔ Windows parity for `strokes`, `say`, `drag`, focus/target verification, and fast-path verbs `look`, `click`, `type`, `press`, `scroll`, `drag`, `do`, `status`). For your own work use `daex screen`.

## Teaching (drawing only)

```bash
daex screen-control start --mode teach
daex screen-control look --json
daex screen-control ring --on "Edit profile" --label "Press here"
daex screen-control arrow 412 220 --label "Your layers are here"
daex screen-control strokes --points '[[200,200],[260,230],[320,200]]' --label "Trace here"
daex screen-control say "Your profile is visible to everyone."
daex screen-control clear
```

- Draw only to point at something visible on the current screen (also supports `ripple`, `cursor`, and multi-stroke `--strokes '[[[x,y],...]]'`). Explain concepts and sequences in chat.
- A drawing ID confirms submission, not visibility. If the person says a drawing is missing, give the step in chat before retrying.
- Teaching draws only — show one step at a time and say it in chat too. A click or scroll clears pinned drawings; brief `say` replies fade after 4 seconds.
- Use `--on "<unique label>"` (Accessibility + local OCR). `look` returns a drawing-free screenshot, `elements`, and `texts` (pixel centers). For repeated labels, pick a coordinate from a fresh look. Re-look after any screen change.

## Acting with permission

Switch from teaching only when asked to act: `assist` (previews each step), `drive` (full speed), or `background` (leaves pointer and active window alone). All acting modes stop instantly on the person's hand. Risky steps trigger a countdown or explicit Allow card.

```bash
daex screen-control start --mode drive
daex screen-control open "Grokbot"
daex screen-control focus "Safari"
daex screen-control tile "Safari" right      # left, right, full, top-left, top-right, bottom-left, bottom-right
daex screen-control do "click Edit profile"
daex screen-control click --on "Next"       # --right, --double
daex screen-control drag 200 300 600 300    # or: drag --points '[[200,300],[400,260],[600,300]]'
daex screen-control scroll --on "Feed" --lines 5
daex screen-control type "Q3 report"
daex screen-control press return --intent "start the search"
```

- When DAEX covers an app, use `open` (installed app) or `focus` (running app) with exact app names — don't cycle windows or guess with Spotlight. On Windows use the executable name if the display name fails. Paths, arguments, and URLs are unsupported. `do "open Grokbot"` / `do "switch to Safari"` work too.
- Window commands report submission; confirm with a fresh `look`.
- `background` supports single clicks on visible controls and typing into supported editable fields (click the field first without stealing focus). Ask before switching to foreground modes — never silently retry a refused step.

## Holds, errors & cleanup

- `human_hold_active` → run `daex ui wait` and `look` again. Never repeat blindly.
- `copilot_cancelled` → ask what they want; don't try another route.
- `copilot_local_only` → ask them to message from the DAEX desktop app on this computer.
- `copilot_person_active` → wait until they finish using mouse/keyboard.
- `copilot_permission_needed` → tell them which System Settings switch the error names.
- Passwords, OS security prompts, and DAEX's own windows always belong to the person.
- Run `daex screen-control stop` when done.
