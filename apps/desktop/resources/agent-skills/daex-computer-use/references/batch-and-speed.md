# Batching, compact `--diff` & multi-step Reflex `do` (`daex screen`)

Core `daex screen` verbs (`observe`, `click`, `type`, `press`, `key`, `drag`, `watch`, `settle`, `batch`, `do`) run on DAEX's low-latency CLI fast path with flexible `--text`/`--json` placement.

## 1. Unified guarded `screen batch`

```bash
# POSIX shells (macOS / Linux / Git Bash)
daex screen batch --steps '[{"action":"click","text":"Search"},{"action":"type","text":"Ada","submit":true},{"action":"settle","quietMs":300}]' --text

# Continuous multi-point drag inside a batch (up to 64 drags / 256 segments total)
daex screen batch --steps '[{"action":"drag","points":[[200,300],[320,340],[450,280]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"click","text":"Search"},{"action":"type","text":"Ada"}]' | & "$env:DAEX_CLI_PATH" screen batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 pure `drag`/`touchPath`/`swipe` steps** (max 256 total polyline segments).
- **Unified step actions on `screen`:**
  - `click` / `tap`: `handle` (or `ref`), `text` (or `label`), or `x` + `y` (optional `button`: `"left"|"right"`, `count`: `1..3`)
  - `fill`: `handle`/`ref`/`text`/`label` + `value` (optional `clear`, `submit`)
  - `type`: `text` (or `value`; optional `clear`, `submit`) — fails with `focus_required` if unfocused (on Windows private seat, verify an editable field is focused first)
  - `press` / `key`: `key` (optional `modifiers`: `["cmd","shift",...]`)
  - `drag` / `touchPath` / `swipe`: `points` or `path` (2–128 points), `from`/`to`, or `fromX`/`fromY`/`toX`/`toY` (optional `durationMs`)
  - `scroll`: `direction` (`up|down|left|right`) + `amount`, or `deltaX`/`deltaY` (optional `x`/`y` or target)
  - `wait`: `ms`/`durationMs` (`0..30000`) or condition (`text`/`label`/`gone`/`windowTitle`, `timeoutMs`)
  - `settle`: `quietMs`, `timeoutMs`, `ignoreOscillating`
- **Result & guards:** returns `{ ok, outcome, completedCount, failedStep, observation }`. Keep lane/window flags outside the array. On unexpected dialogs or empty/incomplete trees, the guard halts safely (`completedCount` = steps already executed, `stoppedAt` = next unsent step, `failedStep.index` = step that triggered the guard — check `completedCount` so you don't repeat an already-completed step) and returns the diff. Observe before continuing. Never replay a batch after a disconnect; use single steps across expected navigation or dialogs.

## 2. Compact `--diff` (and `--full`)

```bash
daex screen observe --diff --text
daex screen observe --full --text                     # opt out of compact diff
```

- `--diff` returns only `added`, `removed`, and `changed` (each replacing its `previousRef`) — up to 98–99% smaller on unchanged/single-element updates.
- Pass `--full` whenever you want the complete element table again; expired refs require a fresh `observe`.

## 3. Multi-step local Reflex (`screen do`)

```bash
daex screen do "Settings -> Appearance" --text              # exact click path (arrow-separated)
daex screen do "fill Search with Ada and click Go" --text   # chained imperative clauses
daex screen do "Export PDF" --max-steps 4 --no-replay --json
```

- Resolves exact click paths (`A -> B`) or **1–4 chained imperative clauses locally with 0 vision tokens**: `fill <field> with <value>` / `type <v> into <f>`, `select|pick|choose <opt> [from <f>]`, `click|tap|press|open|toggle <target>`, joined by `and`, `then`, `, `, or `; ` (reserve `->` for control-label paths; `press <target>` clicks a control, so send keyboard keys like Return with `screen press return` or `screen batch`).
- Only exact unique controls match; destructive-action checks still run. Default limit is 8 clicks (`--max-steps 1..32`). Only `status: "done"` exits 0. On `blocked_safety` or `escalate`, inspect live state before acting — never blindly repeat a partial goal.
