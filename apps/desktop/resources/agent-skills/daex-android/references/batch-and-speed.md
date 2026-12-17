# Unified `batch`, continuous `touchPath`, compact `--diff` & multi-step `do` (`daex android`)

Core verbs (`snapshot`, `tap`, `tap-element`, `fill-element`, `swipe`, `scroll`, `scroll-to`, `frame`, `settle`, `batch`, `do`) run on DAEX's low-latency CLI fast path with flexible `--text`/`--json` placement.

## 1. Unified guarded `android batch`

```bash
# POSIX shells (macOS / Linux / Git Bash)
"$DAEX_CLI_PATH" android batch --steps '[
  {"action":"fill","identifier":"email","value":"ada@example.com"},
  {"action":"tap-element","label":"Sign in"},
  {"action":"settle","quietMs":300,"timeoutMs":5000}
]' --text

# 60 Hz continuous scrcpy touchPath inside a batch (up to 64 drags / 256 segments total)
"$DAEX_CLI_PATH" android batch --steps '[{"action":"touchPath","points":[[200,900],[420,820],[680,900]],"durationMs":400}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"tap-element","label":"Search"},{"action":"type","text":"Ada"}]' | & "$env:DAEX_CLI_PATH" android batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 pure `drag`/`touchPath`/`swipe` steps** (max 256 total polyline segments).
- **Unified step actions:**
  - `click` / `tap` / `tap-element`: `x` + `y` (device pixels), or element target (`ref`/`handle`, `label`, `identifier`, `text`, `role`, `index`, optional `holdMs`)
  - `fill`: element target + `value` (optional `focusFirst`)
  - `type`: `text` (or `value`; optional `submit`)
  - `press` / `key`: `key` (optional `modifiers`)
  - `drag` / `touchPath` / `swipe`: `points` or `path` (2–128 device-pixel points; **3+ points or `touchPath` run on 60 Hz continuous scrcpy `touchPath`**), `from`/`to`, or `fromX`/`fromY`/`toX`/`toY` (optional `durationMs`)
  - `scroll`: `direction` (`up|down|left|right`) + `amount`, or `deltaX`/`deltaY` (optional `anchorX`/`anchorY`)
  - `wait`: `ms`/`durationMs` (`0..30000`) or element target (`timeoutMs`, `gone`)
  - `settle`: `quietMs`, `timeoutMs`
- **Result & guards:** returns `{ ok, outcome, completedCount, failedStep, observation }`. Keep `--device`/`--machine`/lane flags outside the array. Unexpected dialogs or empty/incomplete trees halt safely (`completedCount` = steps already executed, `stoppedAt` = next unsent step, `failedStep.index` = step that triggered the guard — check `completedCount` so you don't repeat a completed step) and return the diff. Snapshot before continuing. Never replay a batch after a disconnect.

## 2. Compact `--diff` (and `--full`)

```bash
"$DAEX_CLI_PATH" android snapshot --diff --text
"$DAEX_CLI_PATH" android snapshot --full --text              # opt out of compact diff
```

- `--diff` returns only `added`, `removed`, and `changed` (replacing `previousRef`) — up to 98–99% smaller on unchanged/1-element updates. Pass `--full` for the complete list; expired refs need a fresh `snapshot`.

## 3. Multi-step local Reflex (`android do`) & timing checks

```bash
"$DAEX_CLI_PATH" android do "Settings -> Appearance" --text
"$DAEX_CLI_PATH" android do "fill Email with ada@example.com and tap Sign in" --text
"$DAEX_CLI_PATH" android do "Clear Cache" --max-steps 4 --no-replay --json
```

- Resolves exact click paths (`A -> B`) or **1–4 chained imperative clauses locally with 0 vision tokens** (`fill`/`type`, `select`/`pick`/`choose`, `click`/`tap`/`press`/`open`/`toggle`, joined by `and`/`then`/`,`/`;`; reserve `->` for control-label paths; exact unique controls only). Default limit 8 (`--max-steps 1..32`); only `status: "done"` exits 0. On `blocked_safety` or `escalate`, inspect live screen before acting.
- **Gameplay / animation timing:** always use `"$DAEX_CLI_PATH" android record-start --plain --text` and verify saved duration on `record-stop`.
