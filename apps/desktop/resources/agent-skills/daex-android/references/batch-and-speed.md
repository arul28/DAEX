# Guarded `batch`, multi-point `drag`, `--diff` & Reflex `do` (`daex android`)

## 1. Guarded `android batch`

```bash
# POSIX shells (macOS / Linux / Git Bash)
"$DAEX_CLI_PATH" android batch --steps '[{"action":"tap-element","label":"Search"},{"action":"type","text":"Ada"},{"action":"key","key":"return"}]' --text

# Multi-point drag polyline inside a batch (up to 64 drags / 256 segments total)
"$DAEX_CLI_PATH" android batch --steps '[{"action":"drag","points":[[200,900],[420,820],[680,900]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"tap-element","label":"Search"},{"action":"type","text":"Ada"}]' | & "$env:DAEX_CLI_PATH" android batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 drag steps** (max 256 total polyline segments across the batch).
- **Supported step actions:**
  - `tap`: `{"action":"tap","x":540,"y":1200}` (device pixels)
  - `tap-element`: one of `ref`, `label`, `identifier`, or `text`
  - `type`: `{"action":"type","text":"Ada"}`
  - `key`: `{"action":"key","key":"return"}`
  - `drag`: `fromX`/`fromY`/`toX`/`toY` (2-point swipe) or `points: [[x1,y1],[x2,y2],...]` (2–128 device-pixel points)
- **Guard rules:** Keep `--device`, `--machine`, and lane options outside the array. If an unexpected dialog appears or the UI tree is empty/incomplete, the guard stops safely and reports `stoppedAt` (1-based), `completed`, and the diff. Snapshot before continuing. Never replay a batch after a disconnect; use single steps across expected navigation or dialogs.

## 2. Compact diffs (`snapshot --diff`)

```bash
"$DAEX_CLI_PATH" android snapshot --diff --text
```

- Compares against this caller's previous snapshot on the same target.
- First read returns all elements; later reads return `added`, `removed`, and `changed` (each replacing its `previousRef`).
- Expired refs require a fresh `snapshot`. Verify visual/state effects separately when `unchanged` is reported.

## 3. Bounded Reflex goals (`android do`)

```bash
"$DAEX_CLI_PATH" android do "Open Settings" --max-steps 4 --text
"$DAEX_CLI_PATH" android do "Settings -> Appearance" --text    # exact visible control path
"$DAEX_CLI_PATH" android do "Clear Cache" --no-replay --json   # skip muscle-memory cache
```

- Default limit is 8 clicks (`--max-steps 1..32`). Only `status: "done"` exits 0.
- On `blocked_safety` or `escalate`, inspect live screen state before acting — never blindly repeat a partial goal.

## 4. Gameplay, animation & timing checks

- Always use `"$DAEX_CLI_PATH" android record-start --plain --text` and verify the saved duration on `record-stop` — the default demo pipeline cuts idle pauses and speeds up small movements.
