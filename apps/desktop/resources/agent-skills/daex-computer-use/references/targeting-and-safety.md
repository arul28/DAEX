# Targeting, surface choice, ownership & cleanup

## 1. Do you need a screen?

Stop at the first step that answers the question:
1. **No screen:** CLI, API, test, log, or file output.
2. **Background surface (no screen opened):** Web/localhost → `daex browser` (**daex-browser**); Electron → `daex app-control` (**daex-app-control**); iOS/iPadOS → `daex apple plan preview --ask` (**daex-apple**) or `daex expo plan preview --ask` (**daex-expo**); Android → `daex android` (**daex-android**).
3. **Lane screen (`daex screen`, macOS/Windows/Linux):** only when steps 1–2 cannot reach it — native/custom-drawn apps (DAWs, games, canvas, OpenGL/Unity), macOS Open/Save panels or menu bar, Safari/WebKit or real-browser extensions on request, or an Electron app refusing a debug port.

Only DAEX surfaces stay off the user's screen. Never use MCP computer-use servers, `osascript`/System Events, `cliclick`, `screencapture`, external browser CLIs, or your own Chrome for task work unless explicitly requested. Note: `daex desktop` launches the DAEX app itself, not a lane screen.

- **No desktop attached (Cloud computer / headless Linux):** `daex browser` has no desktop window, so browse via `daex screen open https://… --text` and drive with `daex screen`.
- **Scouts:** a Scout owns its own screen (`daex screen` without `--lane`). With a desktop attached use `daex browser`; otherwise `daex screen open <url>`. Stop when done.
- **Wrong OS / missing hardware:** run `daex machines list --projects --text` and `daex devices --text`, ask once naming machine & why (`references/other-machines.md`), or read **daex-cloud** and ask with cost first.

## 2. Starting, opening & observing

```bash
daex screen status --text
daex screen start --text
daex screen open "Preview" --text              # app name, bundle id, abs path, or URL; argv after --
daex screen windows --text
daex screen observe --text                     # elements + handles
daex screen observe --window <id> --map --limit 80 --text
```

- Always run `start` before `open`. `--lane` defaults to `DAEX_LANE_ID` and is pinned to this chat's lane.
- `open` launches a separate blank copy (no restored windows/tabs, though app data like cookies/history is shared). Open actual documents by absolute path (`open "/abs/path"` or `open TextEdit -- "/abs/path"`); never retype a file into a blank doc.
- `open` returns before the window appears (`watching: yes`): wait with `daex screen wait --window-title "<title>" --timeout 8000 --text` or re-run `windows`. Bare Preview opens no window — pass a file or `press n --cmd`.
- Window IDs die with their process — re-run `windows` instead of caching. Panels, alerts, and sheets (`[panel]`, `[modal panel]`, `[sheet of #<id>]`) list elements first and receive untargeted `press`.
- **Act by fresh handle** (`obs-…:e:3`) from the last observation whenever one exists. Add `--screenshot` for pixels or `--map` for a numbered overlay. `--window <id>` (and `--window <id> --map`) crops identically across macOS, Windows, and Linux and emits `imageWidth`, `imageHeight`, `screenshotScale`, and `windowBounds` (for a cropped window image, divide pixels by `screenshotScale` and add `windowBounds.x`/`y` as global points rather than `--local`). For full-display screenshots, pass `--local`.
- **Focus, abort & teardown safety across all 3 OSes:** untargeted `type` refuses with `focus_required` when no editable control has focus on macOS/Linux (on Windows private seat it checks lane-window focus, so focus an editable field first); polyline `drag --path` always releases `mouseUp` on abort/timeout; closing or tearing down a lane immediately cancels in-flight driver input (`cancelLane`).

## 3. Reading action answers (`hit:` / `effect:` / `next:`)

Every acting command re-observes and prints:
- `hit:` — the resolved element (or point/focus target).
- `effect:` — `observed` (change seen), `unconfirmed` (no change seen — re-observe before retrying!), `not_checked`, or `waiting` (browser approval pending).
- `next:` (Mac Desktop) — the exact next input method (`observe`, `background_input`, `real_input`, `lease`, `browser`). Follow `next:` instead of guessing (`references/mac-screen-details.md`).

`ok` only proves input was sent. Confirm the screen state before reporting or stopping a recording.

## 4. Background input vs `--real` & leases

Default clicks, right/double clicks, scrolls, drags, keys and typing go straight to the target app (`mode background`) and never move the user's pointer.
- **`--real` and `hover`/`move`** move the real pointer.
  - **Cloud Mac, Windows private seat, Linux:** the lane owns the display — **no lease needed**.
  - **Local Mac:** requires a one-time-per-chat lease. Warn the user their pointer will move first:
    ```bash
    daex screen lease --reason "drag file onto the Dock" --text
    daex screen drag --from obs-a1b2:e:3 --to 1200,1400 --real --text
    ```
    `lease` waits ~3 min; non-grant exits 1 (avoid piping without `set -o pipefail`).
  - **Windows shared seat:** user consent covers real clicks/drags/keys; `hover`/`move` requires a private seat (`references/windows-desktop.md`).
- Acting on a claimed window of an app the user is actively typing in is refused (would steal keyboard focus) — request a lease + `--real` or open a separate copy.

## 5. Ownership, claims, release & stopping cleanly

- **Never quit, reset, hide or touch someone else's app/windows.** `⌘Q` quits only lane-opened apps; `⌘W` (macOS) and `Alt+F4` (Windows) refuse claimed user windows (`MAC_DESKTOP_WINDOW_BELONGS_TO_USER`).
- **Claim / release:** `daex screen claim --window <id> --text` adopts an existing window; `release --window <id>` gives it back (for a lane-opened app, releases the whole app to the user's screen so `stop` won't quit it).
- **Unsaved work:** save requested work or discard scratch (`press w --cmd` → "Don't Save"; Windows/Linux: `close --window <id>`) before stopping — `stop` force-quits lane apps after ~3 s.
- **Before `daex screen stop --text`:** check `screen status` and `screen windows`. Leave it up (and say so) if another chat's window, recording, lease, or live viewer stream is active, or the user wants to inspect/keep working.
- **Explicit cleanup only:** when asked to close everything you opened (including released apps), run `daex screen quit [<app>] --text` then `daex screen stop --text`, and report what quit.
- **Single-instance apps** (Xcode, Finder, Simulator.app) belong to one lane at a time (`MAC_DESKTOP_APP_OWNED_BY_OTHER_LANE`). Do not fight a window that keeps leaving the display — it auto-releases to the user; report it.
