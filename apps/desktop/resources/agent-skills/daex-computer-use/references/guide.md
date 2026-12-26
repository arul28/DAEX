# DAEX computer use — topic index

DAEX was called ADE (`ade …` still works; always invoke `"$DAEX_CLI_PATH"`, or `& "$env:DAEX_CLI_PATH"` in PowerShell). Read only the topic playbook you need (or `daex skill show daex-computer-use references/<file>`):

| Topic | Playbook |
|---|---|
| Deciding if a screen is needed, surface matrix, ownership, claims, `--real` & leases, cleanup/stop | `references/targeting-and-safety.md` |
| Guarded `screen batch` (1–32 steps / 64 drags), `observe --diff`, Reflex `screen do` | `references/batch-and-speed.md` |
| `screen wait`, frame-ring `screen settle`, zero-token `screen watch` / `watches` / `unwatch` | `references/watch-and-settle.md` |
| Clicks, `hover`/`move`, `type`, `press`, `scroll`, continuous `drag --path`, global vs `--local` coords | `references/gestures-and-forms.md` |
| `ui handoff` / `ui wait`, `human_hold_active`, permission prompts, Cloud Mac `nomac-permit`, `screen show` | `references/auth-and-handoff.md` |
| `next:` hints, `Unknown command`, error codes, runaway windows, recording failures | `references/troubleshooting.md` |
| Mac Desktop details (`next:`, global/local plane, documents, moving windows, panels/sheets) | `references/mac-screen-details.md` |
| Windows Desktop (private vs shared seats, user prompts, Notepad/browsers, proof) | `references/windows-desktop.md` |
| Linux Desktop (private X display, packages, browsers, Electron, stalled apps) | `references/linux-desktop.md` |
| Live Screen control on the person's computer (Scouts only: `daex screen-control` / `copilot`) | `references/copilot.md` |
| Driving devices on other machines (`daex devices`, `--machine`, remote sync & limits), read-only desktop capabilities (`daex machines list --capabilities`, `daex devices --kind screen`) | `references/other-machines.md` |
| Proof staging per surface, demo videos, `daex proof step`, `--plain` | `references/proof-staging-and-demos.md` |
