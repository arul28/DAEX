# Remote lanes, loopback tunnels, viewport & proof (`daex browser`)

## 1. Remote routing & where commands run

When the user drives your chat from another computer, `daex browser` automatically runs in the DAEX browser **where they sit** (using their sign-ins and pane). The first `--text` line tells you where it ran:
- `browser: on <machine>, the computer the user sits at.` — normal remote case.
- `browser: on this machine. The user drives this chat from another computer…` — their machine didn't answer (asleep/phone) or the named tab is local; mention this if they ask what you see.
- `browser: on <machine>, whose browser holds this tab.` — tab on a third machine reached via `--tab`.

One task stays on one machine: commands with `--tab` or `--browser-session` always route to the machine holding that tab.
- **Force local browser (`--here`):** needed to test on this OS, or for `upload`, `har`, and `record` (which read/write local files and are refused when routed to the user's computer). Those file operations require DAEX Desktop open here. If `--here` returns `ECONNREFUSED` / no desktop attached on a macOS or Windows computer running only headless DAEX Brain, launch DAEX Desktop in the background (e.g. `open -g -a /Applications/ADE.app` on macOS) and retry — opening DAEX Desktop is allowed and not a "repair" — or drop `--here` to route to another attached desktop.
- **Loopback & dev servers:** `daex browser open localhost:5173 --new-tab --text` tunnels to the user's computer (first use of a port asks their approval; `awaitingApproval: true` exits 0 — don't re-open while waiting). List/stop dev servers your chat started:
  ```bash
  daex browser dev-servers --text
  daex browser dev-servers stop <port> --text
  ```
- **Narrow Browser pane:** pages match the user's pane width. If under 640 px, `observe` adds a `note:` (`narrowPageHint`). To test desktop layout (or stage showcase proof):
  ```bash
  daex browser emulate --tab <id> --width 1280 --height 800 --scale 2 --text
  daex browser emulate --tab <id> --off --text               # restore when done
  ```
- **Headless Linux.** On DAEX Cloud Linux or Linux without a display, `daex browser open http://localhost:5173 --here --isolated --text` works without Desktop as a non-root user when sandboxed Chromium or Chrome (`DAEX_CHROMIUM_PATH` overrides) and Python 3 are installed. Each new local tab uses a temporary profile. Use the returned ID for `daex browser observe --tab <id> --text` and core page actions (`click`, `fill`, `type`, `press`, `scroll`, `wait`, `read-text`, `console`, `network`, `screenshot`, `close`). Finish with `daex browser close --tab <id> --text`. Visible panels, named profiles, downloads and Desktop-only commands (`emulate`, `find`, `drag`, `select-option`, `upload`, `har`, `settle`, `signin`, `handoff`) require Desktop.
- **Lane screen fallback.** To keep a loopback page on the lane screen, use `daex screen open http://localhost:5173 --text` directly. On machines without local browser support, `open` can fall back to the lane's own screen (`status: "opened_on_lane_screen"`, prints `opened: on this lane's own screen`). Drive that page with `daex screen observe/click/type` (**daex-computer-use**) — do not retry `daex browser` page actions there. The same is true for a Scout, which has its own screen. `browser status` says `unavailable`? Run `open` anyway: do not wait for DAEX Desktop and do not stop the task.

## 2. Scratch screenshots, proof & recording

Read **daex-proof-artifacts** before capturing anything people will see. Clear unrelated banners, toasts, popups, and consent bars with dismiss controls only (never Accept, Upgrade, Start trial, or Delete).

```bash
# Scratch inspection (never enters proof drawer)
daex browser screenshot --tab <id> --text

# Reviewer-visible proof (re-observes; read confirmation before citing)
daex browser proof --tab <id> --caption "Checkout confirmation is visible" --text
daex browser proof --tab <id> --caption "API 500 reproduced" --har --text   # only when `network on` is active

# Demo video recording (30 or 60 fps; --caption opts into proof drawer)
daex browser record start --tab <id> --fps 60 --caption "Checkout flow" --text
daex proof step "Submit order"
# ... act, wait for final state, confirm on screen ...
daex browser record stop --tab <id> --text
```

- `--har` attaches a redacted `browser_trace` alongside the screenshot; it fails if `network on` was not enabled first.
- Captioned browser recordings cap at 5 min (or 2 min idle / login handoff) and **auto-file into the proof drawer** even if stopped by cap/idle; inspect `trace` for `endedBy` and record longer flows in segments.
- Stopping converts the video into a **demo** (still time cut, loads sped up, zoom to clicks, pointer + click rings, < 10 MB). Use `--plain` only when explicitly asked.
