# Proof, recording & troubleshooting (`daex app-control`)

## 1. Scratch screenshots, proof & demo recordings

Read **daex-proof-artifacts** before filing anything a person will see. Dismiss unrelated banners, toasts, popups, and menus with close/dismiss controls only (never Accept, Upgrade, Start trial, or Delete).

```bash
# Scratch capture (never filed as proof)
daex app-control screenshot --out shot.png --text

# Still proof (observes and files screenshot with caption — verify it matches before citing)
daex app-control proof --caption "Settings shows the saved key" --text

# Video demo (captures only the app's own window; --caption files it on stop)
daex app-control record start --caption "Settings save the API key" --text
daex proof step "Open Settings"
# ... drive the app, confirm final state on screen ...
daex app-control record status --text
daex app-control record stop --text
```

- **Demo conversion:** Stopping converts the recording into a demo (still time cut, waits sped up, zoom to actions, pointer + click rings, < 10 MB). Use `--plain` only when explicitly asked.
- **Limits:** Auto-stops at 5 min (`--max-seconds <n>` for shorter), 2 min without action, low disk, or app close (`stopped: the app closed`). Confirm the final state before `record stop`.
- **Errors:** If `record stop` prints an `error` line, report it — never substitute an older file. On macOS the first recording may require the Screen Recording grant (the error says so).
- **No DAEX Desktop on a Linux machine (DAEX Cloud, a server):** `record start` is refused with `APP_CONTROL_RECORDING_NEEDS_DESKTOP`. The app runs on the lane's own screen there, so record that screen instead (`proof` works as usual):
  ```bash
  daex screen record start --caption "Settings save the API key" --text
  # ... drive the app with daex app-control as before ...
  daex screen record stop --text
  ```

## 2. Troubleshooting

| Symptom / error | Fix |
|---|---|
| `ade: Unknown command 'app-control'` or no brain answered | Shell PATH resolved an older `daex`. Invoke `"$DAEX_CLI_PATH" app-control …` (PowerShell: `& "$env:DAEX_CLI_PATH" …`). Never pass `--headless`, never start/stop a brain, and never run `npm install` to fix DAEX. |
| `Waiting for CDP on 127.0.0.1:<port>` never clears | Custom launchers (scripts, wrappers, `concurrently`) must forward `DAEX_APP_CONTROL_DEBUG_FLAGS` or pass `--remote-debugging-port=$DAEX_APP_CONTROL_CDP_PORT`. Or put the placeholder in the command: `launch --command "/path/script.sh {DAEX_APP_CONTROL_DEBUG_FLAGS}"`. Check `daex app-control logs --text`. |
| Chrome / Edge never opens CDP port | Pass an absolute `--user-data-dir=/tmp/ade-profile` (Windows: `--user-data-dir="$env:TEMP\ade-profile"`). Relative paths exit silently on Windows. On headless Linux, the app opens on the lane's own screen automatically. |
| Port already taken | `stop` the old session, or pass `--cdp-port <free-port>`. |
| App restarted (main-process rebuild) & session looks stale | Re-attach to the new renderer target, then re-observe:<br>`daex app-control targets --text`<br>`daex app-control attach-target --target <id> --text`<br>`daex app-control observe --text` |
| `launch` refused: lane already has a session | Check `status`. Reuse it, run `stop`, or pass `--force` to replace your lane's session. |
| `human_hold_active` | Person took control. Run `daex ui wait --text`, then re-observe. |
