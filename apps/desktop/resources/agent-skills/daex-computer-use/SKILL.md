---
name: daex-computer-use
description: "Any computer use: drive app, screen, simulator or web page, click, type, screenshot, record, prove UI changes. Use `daex apple`, `daex screen` (lane desktop), `daex app-control` or `daex browser`, never the user's screen (a Scout may use Screen control via `daex screen-control`)."
---

# DAEX computer use

Use CLI, APIs or tests when they establish the result. For visible behavior, use the requested backend. If unavailable, stop and report. Never switch to the user's screen or record it as a fallback. Use `"$DAEX_CLI_PATH"` for `daex` below, including on an unknown command. Never repair DAEX by installing dependencies or starting, stopping or installing a brain or service.

- For pages and localhost use **daex-browser**. Attach to a personal tab only on request, tell the person the machine and tab, then detach.
- For Electron use **daex-app-control**. Use a lane screen if the app refuses debugging. Open a specific browser there only on request.
- For iOS use **daex-apple** and `apple plan preview --ask`. For Expo use **daex-expo** and `expo plan preview --ask`. For Android use **daex-android** and its lane emulator. Never open Simulator.app or run a raw emulator.
- A Scout whose person asks for help on the screen in front of them uses Screen control (`daex screen-control`, alias `daex copilot`). Read `references/copilot.md` first. No other chat can.
- For other native UI use the lane's `screen`. Respect the chat's lane and machine. Before acting across machines (or when hardware/permissions are unclear), run read-only `daex machines list --capabilities --text` or `daex devices --kind screen --text` (or `daex devices --text` / `--json`) to check per-machine screen viewing, input/control and desktop streaming for agent lane vs personal screen without prompting, waking or starting anything. Treat `unknown` honestly (do not guess). Ask once naming the machine and why before `--machine`. If none fits, read **daex-cloud** and ask with the cost first. See `references/other-machines.md`.

## Private desktop

```bash
daex screen status --text
daex screen start --text
daex screen open Preview --text
daex screen observe --text
# daex screen do "<goal>" — see references/guide.md
# Guarded batch and observe --diff in references/guide.md
daex screen click "Save" --text
daex screen wait --label "Saved" --timeout 8000 --text
```

Use fresh handles. `observe --screenshot` adds pixels, `--map` adds targets. Use `type "Ada" --target <handle>`, `press return`, `scroll down`, `drag --from <handle> --to 900,420`. Screenshot coordinates need `--local`. Confirm hit, effect and resulting state after every step. Sent input alone proves nothing.

- Mac private displays may rearrange screens. Use Accessibility first. Real input requires `screen lease --reason "…"` and approval before `--real`. Never force a lease or fight a released window or another lane. On a Cloud Mac the primary display belongs to the lane. Read `references/guide.md` before cloud grants.
- Windows starts with `status` and its next step. Read `references/windows-desktop.md`. Shared desktop requires their yes via `start --shared --reason "…"`. Never pass `--consent`, `--allow-prompt` or `--role cto`. Leave setup, passwords, unlock and elevation to them. Open a blank file to avoid restored secrets.
- Linux has a private X display. Ask the user for missing packages. See `references/linux-desktop.md`.

## Ownership and proof

Never quit, reset, hide or touch someone else's app or windows. Open actual documents by absolute path. Warn before likely permission prompts. For hidden prompts `screen show`, then `chat ask` with the app and request. For passwords, CAPTCHA or permissions hand over an open tool with `daex ui handoff screen --reason "…"` (also `browser`, `apple`, `android`). Never ask for secrets. On `human_hold_active` or user control, wait with `daex ui wait --text` and observe again. Never retry through another route or hand back yourself.

Use **daex-proof-artifacts**. Never reuse an old recording when capture fails. `screen screenshot` is scratch. Use `screen proof --caption "…"` or `screen record start --caption "…"`, verify, then `screen record stop`. Cloud uses `apple screenshot --machine cloud` or `apple record start --machine cloud`.

Save requested work or discard your own scratch. Close your window with `screen press w --cmd` on macOS or `screen close --window <id>` on Windows. Release claimed windows or apps the person will keep. Check `screen status` and `screen windows` before `screen stop`. Stop after proof unless someone is watching, other windows, leases or recordings remain, or the user wants it open. Say when left running. Stop can force-quit lane apps with unsaved work and drop recordings. Only on explicit cleanup use `screen quit <app>` for a released app and report it. See `references/guide.md` for claims, input limits, recording and troubleshooting.
