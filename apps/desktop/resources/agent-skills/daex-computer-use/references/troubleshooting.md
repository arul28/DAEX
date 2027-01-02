# Troubleshooting (`daex screen`)

## 1. CLI & runtime errors

- **`ade: Unknown command 'screen'`** — your shell's PATH resolved an older installed CLI ahead of the launched DAEX. Always invoke `"$DAEX_CLI_PATH" screen …` (PowerShell: `& "$env:DAEX_CLI_PATH" screen …`) for the rest of the task.
- **Never repair DAEX from a task.** Do not start, stop, or install a brain/service, and never run `npm install` in the user's repo to fix DAEX errors. Report the error. (Launching DAEX Desktop in the background — e.g. `open -g -a /Applications/ADE.app` on macOS — when `daex browser --here` fails because only headless DAEX Brain is running is fine and not a repair.)
- **Persistent `daex screen` refusal:** stop and report it. Never fall back to the user's real screen or `daex proof record --real-screen`.
- **Requested backend unavailable:** if the user explicitly named a backend (e.g., Ghost OS, lane screen, their Chrome) and it is unavailable, stop and report — never silently substitute another backend.

## 2. Common error codes & fixes

| Error / symptom | Fix |
|---|---|
| `Start one first` | Run `daex screen start --text` before `open` or `observe` (viewing does not start it, and idle empty screens auto-close). |
| `MAC_DESKTOP_NO_WINDOW` | Display is running but empty. Run `daex screen open <app>` or `claim --window <id>` — do **not** run `start` again. |
| `MAC_DESKTOP_USER_HAS_CONTROL` / `human_hold_active` | Person took control. Run `"$DAEX_CLI_PATH" ui wait --text`, then re-observe. Never force or switch routes. |
| `MAC_DESKTOP_APP_OWNED_BY_OTHER_LANE` | Single-instance app (Xcode, Finder, Simulator.app) is held by the named lane. Wait or coordinate; do not force. |
| `effect: unconfirmed` | Do not blindly repeat. Read the `next:` line (Mac) or run `observe` / `wait` / `settle` first. |
| Expired handle | Handles expire as new observations arrive. Run `daex screen observe --text` and target the fresh handle. |
| Window keeps leaving the display | DAEX auto-releases it to the user (whole app if lane-opened). Do not fight it — report it. |
| `Warning:` at end of `observe` | A panel/alert opened on the user's screen and could not be moved. Do not act on it; ask the user to close or drag it onto the lane display. |
| Recording `error` on `record stop` | Report the error and partial path printed by `record stop`. Never substitute an older recording or copied file (`PROOF_DUPLICATE`). |

## 3. Following Mac Desktop `next:` hints

When an action returns `effect: unconfirmed`, Mac Desktop often prints a `next:` line naming the single right escalation:
- `observe` — re-observe or `wait`/`settle` (effect may still be settling, or control is disabled).
- `background_input` — run the printed point-click command (delivered to the app alone; no pointer move).
- `real_input` — retry the same action with `--real`.
- `lease` — run the printed `daex screen lease --reason "…"` command first, then retry with `--real`.
- `browser` — target is web content; switch to `daex browser` unless that specific browser was requested.
