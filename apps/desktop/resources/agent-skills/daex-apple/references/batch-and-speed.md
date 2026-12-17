# Unified `batch`, multi-point `touchPath`, compact `--diff` & multi-step `do` (`daex apple`)

Core verbs (`snapshot`, `tap`, `tap-element`, `fill-element`, `swipe`, `scroll`, `scroll-to`, `frame`, `settle`, `batch`, `do`) run on DAEX's low-latency CLI fast path with flexible `--text`/`--json` placement.

## 1. Unified guarded `apple batch` & continuous `touchPath`

```bash
# POSIX shells (macOS / Linux / Git Bash)
"$DAEX_CLI_PATH" apple batch --steps '[
  {"action":"fill","identifier":"email-field","value":"ada@example.com"},
  {"action":"tap-element","label":"Sign in"},
  {"action":"settle","quietMs":250,"timeoutMs":5000}
]' --text

# Continuous multi-point touch path (>2 points or action:"touchPath" routes to native touchPath!)
"$DAEX_CLI_PATH" apple batch --steps '[{"action":"touchPath","points":[[120,420],[180,360],[260,420],[310,360]],"durationMs":400}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"tap-element","label":"Search"},{"action":"type","text":"Ada"}]' | & "$env:DAEX_CLI_PATH" apple batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 pure `drag`/`touchPath`/`swipe` steps** (max 256 total polyline segments).
- **Unified step actions:**
  - `click` / `tap` / `tap-element`: `x` + `y` (screen points), or element target (`ref`/`handle`, `label`, `identifier`, `text`, `role`, `index`, optional `holdMs`)
  - `fill`: element target + `value` (optional `focusFirst`)
  - `type`: `text` (or `value`; optional `submit`)
  - `press` / `key`: `key` (optional `modifiers`)
  - `drag` / `touchPath` / `swipe`: `points` or `path` (2–128 screen-point coordinates; **3+ points or `touchPath` execute as a single continuous native `touchPath`**), `from`/`to`, or `startX`/`startY`/`endX`/`endY` (optional `durationMs`)
  - `scroll`: `direction` (`up|down|left|right`) + `amount`, or `deltaX`/`deltaY` (optional `anchorX`/`anchorY`)
  - `wait`: `ms`/`durationMs` (`0..30000`) or element target (`timeoutMs`, `gone`)
  - `settle`: `quietMs`, `timeoutMs`
- **Result & guards:** returns `{ ok, outcome, completedCount, failedStep, observation }`. Keep `--device`/`--machine`/`--slot`/lane flags outside the array. Unexpected alerts/sheets or empty/truncated trees halt safely (`completedCount` = steps already executed, `stoppedAt` = next unsent step, `failedStep.index` = step that triggered the guard — check `completedCount` so you don't repeat a completed step) and return the diff. Snapshot before continuing. Never replay a batch after a disconnect.

## 2. Compact `--diff` (and `--full`)

```bash
"$DAEX_CLI_PATH" apple snapshot --diff --text
"$DAEX_CLI_PATH" apple snapshot --full --text                # opt out of compact diff
```

- `--diff` returns only `added`, `removed`, and `changed` (replacing `previousRef`) — up to 98–99% smaller on unchanged/1-element updates. Pass `--full` for the complete list; expired refs need a fresh `snapshot`.

## 3. Multi-step local Reflex (`apple do`) & timing checks

```bash
"$DAEX_CLI_PATH" apple do "Settings -> Appearance" --text
"$DAEX_CLI_PATH" apple do "fill Email with ada@example.com and tap Sign in" --text
"$DAEX_CLI_PATH" apple do "Sign Out" --max-steps 4 --no-replay --json
```

- Resolves exact click paths (`A -> B`) or **1–4 chained imperative clauses locally with 0 vision tokens** (`fill`/`type`, `select`/`pick`/`choose`, `click`/`tap`/`press`/`open`/`toggle`, joined by `and`/`then`/`,`/`;`; reserve `->` for control-label paths; exact unique controls only). Default limit 8 (`--max-steps 1..32`); only `status: "done"` exits 0. On `blocked_safety` or `escalate`, inspect live screen before acting.
- **Gameplay / animation timing:** always use `apple record-start --plain --text` (verify saved duration on `record-stop --keep`) so demo speed-up doesn't compress motion. On Cloud iPhone, chain text flows with `daex apple act ... --machine cloud` (`references/cloud-iphone.md`).
