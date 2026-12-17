# Proof staging, capture commands & demo videos

## 1. Proof commands per surface

Read **daex-proof-artifacts** before filing anything a person will see. Clear unrelated banners, toasts, popups and windows using dismiss controls only (never Accept, Upgrade, Start trial, or Delete). `screenshot` on `screen`/`app-control`/`browser` is scratch; on Apple/Android, `screenshot --out <path>` without `--caption` is also scratch.

| Surface | Still proof | Video proof |
|---|---|---|
| Mac iOS Simulator | `daex apple proof --caption "<what>"` | `daex apple record-start`, then `daex apple record-stop --keep` |
| Cloud iPhone | `daex apple screenshot --machine cloud --caption "<what>"` | `daex apple record start --machine cloud`, then `record stop --machine cloud` |
| Android Emulator | `daex android screenshot --caption "<what>"` | `daex android record-start --label "<what>"`, then `record-stop` |
| Lane Desktop (`daex screen`) | `daex screen proof --caption "<what>"` | `daex screen record start --caption "<what>"`, then `record stop` |
| App Control | `daex app-control proof --caption "<what>"` | `daex app-control record start --caption "<what>"`, then `record stop` |
| Browser | `daex browser proof --tab <id> --caption "<what>"` | `daex browser record start --tab <id> --caption "<what>"`, then `record stop --tab <id>` |

- `daex proof capture` and `daex proof record` capture the lane's display and refuse the user's real screen unless `--real-screen` is explicitly requested by the user.
- For Apple work, follow `daex apple plan preview --ask` or `share --ask`, verify the expected screen with `apple snapshot` on the same target before capture, and keep the plan's machine/slot flags.
- `screen screenshot --out <path>` must land inside the lane worktree or `$TMPDIR`. `screen proof` refuses without `--caption` and prints the re-observed state — confirm it matches your caption before citing.

## 2. Stage before showcase proof

| Surface | Stage |
|---|---|
| Apple | `daex apple status-bar --time 9:41 --wifi-bars 3 --battery-level 100`; use an unpaired device (no push banners). Optional hero shot: `daex apple render --angles three-quarter-left`. |
| Mac / Windows / Linux Desktop | `daex screen windows --text`, then `close` or `minimize --window <id>` everything except the subject. |
| App Control | Make the subject fill the app window (collapse sidebars, open panel); use `daex proof step --focus x,y,w,h` for small regions. |
| Browser | `daex browser emulate --tab <id> --width 1280 --height 800 --scale 2` (and `zoom --factor 1.25` for small text). |

## 3. Recording & demo conversion

```bash
daex screen record start --caption "Preferences saves the API key" --text
daex proof step "Open Preferences"
# ... act ...
daex proof step "Save the key"
# ... act, then wait/settle and confirm final state ...
daex screen record stop --text
```

- Stopping a recording converts it into a **demo** (still time cut, waits sped up with a `4×` badge, zoom to actions on desktop/web, pointer + click rings, < 10 MB; phones don't zoom unless `--zoom` or `--focus`).
- Record only the flow that proves the claim (set up first, stop as soon as the final state is verified). Auto-stops at 5 min (or 2 min idle; `--max-seconds <n>` for shorter).
- Pass `--plain` only when asked (or for gameplay/animation timing checks) to keep real-time unedited frames.
- Paste the printed `cite:` line directly under the claim it proves (or `proof-compare` for before/after). Never attach an old or copied file if recording fails.
