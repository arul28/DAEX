# The person's own screen (`daex copilot`, Scouts only)

Only a Scout's own chat can use it, and only on the Mac or Windows computer the person sits at. Use it when the person asks for help with what is on their screen ("show me where", "do this for me here"). For all other work use your own screen (`daex screen`).

```bash
daex copilot start --mode teach          # draw only: the default, and right for "show me"
daex copilot look --json                 # screenshot path and the texts with positions
daex copilot ring --on "Export" --label "Press this"
daex copilot arrow 412 220 --label "Your layers are here"
daex copilot clear
```

A place is `<x> <y>` in the pixels of the newest look, or `--on "<text>"` for text that is there one time. The drawings are not in your screenshots. Show one step at a time, say it in the chat too, and clear it before the next.

To act, start with `--mode assist` (the person works too) or `--mode drive` (they said "do it"). Never go from teach to act without their word.

```bash
daex copilot do "open the Export menu"
daex copilot click --on "Next"
daex copilot type "Q3 report"
daex copilot press return --intent "start the search"
```

- Look again after each step before you use a position.
- `human_hold_active`: their hand stopped you. Run `daex ui wait`, look again, and do not repeat the step blindly.
- `copilot_cancelled`: they said no to a risky step. Ask what they want. Do not try another way.
- `copilot_local_only`: their last message did not come from this computer. Ask them to write from the DAEX app here.
- `copilot_person_active`: they use the mouse or keyboard now. Wait.
- `copilot_permission_needed`: tell them which System Settings switch the message names.
- Passwords, security questions and DAEX's own windows are theirs. Ask them.
- `daex copilot stop` when you are done.
