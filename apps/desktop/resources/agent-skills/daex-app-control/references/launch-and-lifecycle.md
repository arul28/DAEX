# Launch, connect, windows, logs & DAEX dev builds (`daex app-control`)

## 1. Launch or connect (one session per lane)

```bash
daex app-control status --text
daex app-control launch --command "npm run dev" --text
daex app-control launch pnpm dev --text                     # words after launch are the command
daex app-control launch --command "pnpm dev" --cwd apps/desktop --text
daex app-control connect --cdp-port 9222 --text             # attach to running CDP app
daex app-control claim --lane <lane-id> --text              # attribute an attached app to your lane
```

- `launch` runs in a visible chat-owned terminal and exports `DAEX_APP_CONTROL_CDP_PORT` and `DAEX_APP_CONTROL_DEBUG_FLAGS` (auto-forwarded for npm/pnpm/yarn/bun scripts and direct `electron`). `--cwd` resolves relative to your cwd.
- **Installed Electron app** (Slack, packaged build — must not already be running; quit user's copy only if asked):
  ```bash
  daex app-control launch --command '/Applications/Slack.app/Contents/MacOS/Slack $DAEX_APP_CONTROL_DEBUG_FLAGS' --text
  ```
- **Relaunch & `--force`:** `launch` refuses if this lane already has a live session — reuse it, `stop` it, or pass `--force` (replaces only your own lane's session). Relaunch reuses the launch terminal unless someone typed in it or you pass `--new-shell`.
- **Stop:** `daex app-control stop --text` kills a launched app's process tree or detaches from a `connect`ed app. Save work first.

## 2. Windows, targets, logs, show & optional lane screen

```bash
# Windows & raw CDP targets (switching clears trace and invalidates old handles — re-observe!)
daex app-control windows --text
daex app-control switch-window --target <id> --text
daex app-control targets --text
daex app-control attach-target --target <id> --text
daex app-control drivers --text                             # `cdp` live; `computer_use` is unavailable

# Launch terminal logs & signals
daex app-control logs --text --max-bytes 8388608
daex app-control terminal write --data "y" --submit --text  # never type secrets or answer personal prompts
daex app-control terminal signal --signal SIGINT --text

# Show the app to the user (reports `shown`, `held`, or `no_desktop` exit 1)
daex app-control show --text                                # tools pane (same as: daex ui show app-control)
daex app-control show --floating --text                     # floating card
```

- Use `daex terminal list`/`read` only when no App Control terminal is active.
- **Optional (macOS):** to park the Electron window off the user's screen while still driving it via `daex app-control`, claim it onto the lane screen: `daex screen start --text`, `daex screen windows --text`, `daex screen claim --window <id> --text`.

## 3. Launching DAEX itself from inside DAEX

`npm run dev` uses its own socket (`/tmp/ade-runtime-dev.sock`) and Electron profile (`ade-desktop-dev`). Always set `NO_DEVTOOLS=1` (you already have CDP), run one at a time, check `memory_pressure | tail -1` first (wait if free memory < ~30%), and `stop` when done:

```bash
# macOS / Linux
daex app-control launch --command "NO_DEVTOOLS=1 npm run dev" --text
daex app-control launch --command "NO_DEVTOOLS=1 npm run dev:desktop -- --socket /tmp/ade-runtime-app.sock {DAEX_APP_CONTROL_DEBUG_FLAGS}" --text
```

```powershell
# Windows PowerShell (named pipe socket)
& "$env:DAEX_CLI_PATH" app-control launch --command '$env:NO_DEVTOOLS="1"; npm run dev:desktop -- --socket //./pipe/ade-runtime-app {DAEX_APP_CONTROL_DEBUG_FLAGS}' --text
```
