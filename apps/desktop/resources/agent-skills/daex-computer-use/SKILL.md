---
name: daex-computer-use
description: "Any computer use: drive app, screen, simulator or web page, click, type, screenshot, record, prove UI changes. Use `daex apple`, `daex screen` (lane desktop), `daex app-control` or `daex browser`, never the user's screen (a Scout may use Screen control via `daex screen-control`)."
---

# DAEX computer use

Use CLI, APIs or tests first. For visible behavior use the requested backend; if unavailable, stop and report — never switch to or record the user's screen, never quit/hide/touch others' apps, never pass `--consent`, `--allow-prompt` or `--role cto`, and never repair DAEX (no installing deps or restarting a brain/service). Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`) for `daex`.

**Pick the surface:** web/localhost → **daex-browser** (`attach` only on request) · Electron → **daex-app-control** · iOS → **daex-apple** (`apple plan preview --ask`) · Expo → **daex-expo** (`expo plan preview --ask`) · Android → **daex-android** (never Simulator.app or raw emulator) · Scout helping on user's screen → `daex screen-control` (`references/copilot.md`, Scouts only) · other native UI → `daex screen` below · wrong OS/hardware or overloaded local machine → `daex machines list --projects --capabilities --text` & `daex devices --text` (shows live load `healthy` vs `busy`, `checks` policy, and read-only viewing/input/streaming per machine; run normal checks directly on a healthy own local computer without nagging, ask first when busy/invasive/setting off or for paid DAEX Cloud via `app@cloud`/`screen@cloud`/`android@cloud`/`--machine cloud` in **daex-cloud** — never auto-start Cloud; `references/other-machines.md`).

## Golden Loop (`daex screen`)
1. **Start & observe** (`status` → `start` → `open` → `observe`) before acting; use fresh handles.
2. **Verify target & context** (handle, window, panel/sheet, display-local `--local` vs global points).
3. **Act or batch** (`click`, `type`, `press`, `drag --path`, `batch`, or `do "<goal>"`).
4. **Settle & verify** (`hit:`/`effect:`/`next:`, `wait`, `settle`, `watch`) — sent input alone proves nothing.
5. **Proof & cleanup** (`proof --caption` / `record start|stop`; close your window, check `status`/`windows`, `stop` when done).

```bash
daex screen status --text && daex screen start --text
daex screen open "Preview" --text && daex screen observe --text
daex screen click "Save" --text && daex screen settle --quiet-ms 400 --text
daex screen proof --caption "Saved dialog confirmed" --text
```

Cloud iPhone proof uses `apple screenshot --machine cloud` or `apple record start --machine cloud`. On `human_hold_active` / `MAC_DESKTOP_USER_HAS_CONTROL`, run `daex ui wait --text`, then re-observe; hand off passwords/CAPTCHA/prompts with `daex ui handoff screen --reason "…"` (also `browser`, `apple`, `android`). Never force leases, bypass holds, or reuse old captures when recording fails (**daex-proof-artifacts**).

## Read on demand (`references/`)

| Topic | File |
|---|---|
| Surface routing, ownership, claims, real input & leases, cleanup | `references/targeting-and-safety.md` |
| Guarded `batch`, `observe --diff`, Reflex `do "<goal>"` | `references/batch-and-speed.md` |
| `wait`, frame-ring `settle`, zero-token `watch` / `watches` / `unwatch` | `references/watch-and-settle.md` |
| Coordinates (`--local`), `drag --path`, hover, keys, typing, scrolling | `references/gestures-and-forms.md` |
| `ui handoff` / `ui wait`, permission prompts, Cloud Mac grants, `show` | `references/auth-and-handoff.md` |
| `next:` recovery, error codes, stalled/leaving windows, recording failures | `references/troubleshooting.md` |
| OS & extras: Mac / Windows / Linux / Scout / Other machines / Proof demos | `references/mac-screen-details.md`, `windows-desktop.md`, `linux-desktop.md`, `copilot.md`, `other-machines.md`, `proof-staging-and-demos.md` |
