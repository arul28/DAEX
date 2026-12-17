# Guarded `batch`, `--diff`, Reflex `do` & speed flags (`daex app-control`)

## 1. Guarded `app-control batch`

```bash
# POSIX shells (macOS / Linux / Git Bash)
daex app-control batch --steps '[{"action":"fill","selector":"#name","value":"Ada"},{"action":"click","text":"Save"}]' --text

# Multi-point drag polyline inside a batch (up to 64 drags / 256 segments total)
daex app-control batch --steps '[{"action":"drag","points":[[120,200],[260,260],[400,200]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"fill","selector":"#name","value":"Ada"},{"action":"click","text":"Save"}]' | & "$env:DAEX_CLI_PATH" app-control batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 drag steps** (max 256 total polyline segments).
- **Supported step actions:**
  - `click`: `handle`, `selector`, `testId`, `text`, or `x` + `y`
  - `fill`: one target (`handle`, `selector`, `testId`, `text`) + `value`
  - `clear`: one target (`handle`, `selector`, `testId`, `text`)
  - `type`: `text` (into focused editable field)
  - `key`: `key`
  - `drag`: `fromX`/`fromY`/`toX`/`toY` or `points: [[x1,y1],[x2,y2],...]` (2–128 viewport CSS points)
- **Guard rules:** Keep lane/session options outside the array. If URL, document, or dialogs change mid-batch, DAEX stops safely and prints `stoppedAt` (1-based), `completed`, and the diff. Observe before continuing. Never replay a batch after a disconnect; use single steps across expected navigation or dialogs.

## 2. Compact diffs (`observe --diff`)

```bash
daex app-control observe --diff --text
```

- Compares against this caller's previous read. First read returns all elements; subsequent reads return `added`, `removed`, and `changed` (each replacing its `previousRef`).
- Expired refs require a fresh `observe`. Verify intended UI state separately when `unchanged` is reported.

## 3. Bounded Reflex goals (`app-control do`)

```bash
daex app-control do "Open Settings" --max-steps 4 --text
daex app-control do "Settings -> Appearance" --text    # exact visible control path
daex app-control do "Export JSON" --no-replay --json   # skip muscle-memory cache
```

- Default limit is 8 clicks (`--max-steps 1..32`). Only `status: "done"` exits 0.
- On `blocked_safety` or `escalate`, inspect live state before acting — never blindly repeat a partial goal.

## 4. Per-call speed & session guards

- `--fast` — skips the default 150 ms post-action settle delay.
- `--no-observe` — skips the post-action observation (you must verify state yourself).
- `--session <id>` — fails safely if the lane's App Control session changed underneath you.
