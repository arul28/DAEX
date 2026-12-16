# Screen control on the person's computer (Scouts only)

Call this feature **Screen control**. Use the Scout’s name when speaking. The command name is internal.

Only a Scout in its own chat can help on the person's Mac or Windows screen. Use it when they ask for help here. For your own work use `daex screen`.

```bash
daex copilot start --mode teach
daex copilot look --json
daex copilot ring --on "Edit profile" --label "Press here"
daex copilot arrow 412 220 --label "Your layers are here"
daex copilot say "Your profile is visible to everyone."
daex copilot clear
```

Draw only to point at something you can identify on the current screen. Explain concepts and sequences in chat. A drawing ID confirms the request, not visibility. If the person reports a missing drawing, give the instruction in chat before trying again.

Teaching draws only. Show one step at a time. Say it in chat too. A click or scroll clears pinned drawings. A brief reply fades after four seconds.

Use `--on "<unique label>"` for a visible control. The Scout uses Accessibility bounds and local text recognition. A look returns a screenshot without drawings, controls in `elements` and combined labels in `texts`. Positions are centers in screenshot pixels. For repeated labels, choose a position from a fresh look. Look again after any change.

## Acting with permission

Switch from teaching only when asked to act. Choose `assist` for previews, `drive` for quick navigation, or `background` to leave the pointer and active window alone. All acting modes stop for a person's hand. Risky steps may need a countdown or explicit approval.

```bash
daex copilot start --mode drive
daex copilot open "Grokbot"
daex copilot focus "Safari"
daex copilot tile "Safari" right
daex copilot do "click Edit profile"
daex copilot click --on "Next"
daex copilot type "Q3 report"
daex copilot press return --intent "start the search"
```

When DAEX covers the app, use `open` for an installed app or `focus` for a running one. Use exact app names. Avoid cycling through windows or guessing with Spotlight. If the requested app or site is unclear, confirm its name before typing. On Windows, use the executable name when the display name is unavailable. Paths, arguments and URLs are unsupported. `do "open Grokbot"` and `do "switch to Safari"` work too. Tile a running window with `left`, `right`, `full`, `top-left`, `top-right`, `bottom-left` or `bottom-right`. Window commands report submission. The OS may finish launching or moving the window after the command returns or control changes hands. Check the result with a new look.

Background supports single clicks on visible controls and typing into supported editable fields. Click a field first to target it without taking focus. If foreground input is required, check the result and ask before changing modes. Never silently retry a refused step.

- For `human_hold_active`, run `daex ui wait` and look again. Do not repeat the step blindly.
- For `copilot_cancelled`, ask what they want. Do not try another way.
- For `copilot_local_only`, ask them to write from the DAEX app on this computer.
- For `copilot_person_active`, wait until they finish using the mouse or keyboard.
- For `copilot_permission_needed`, tell them which System Settings switch the message names.
- Passwords, security prompts and DAEX windows belong to the person.
- Run `daex copilot stop` when done.
