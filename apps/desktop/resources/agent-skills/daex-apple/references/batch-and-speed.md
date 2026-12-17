# Guarded `batch`, multi-point `drag` (`touchPath`), `--diff` & Reflex `do` (`daex apple`)

## 1. Guarded `apple batch` & continuous touch paths

```bash
# POSIX shells (macOS / Linux / Git Bash)
"$DAEX_CLI_PATH" apple batch --steps '[{"action":"tap-element","label":"Search"},{"action":"type","text":"Ada"},{"action":"key","key":"return"}]' --text

# Continuous multi-point touch path (>2 points routes to single-IPC native touchPath!)
"$DAEX_CLI_PATH" apple batch --steps '[{"action":"drag","points":[[120,420],[180,360],[260,420],[310,360]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"tap-element","label":"Search"},{"action":"type","text":"Ada"}]' | & "$env:DAEX_CLI_PATH" apple batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 drag steps** (max 256 total polyline segments across the batch).
- **Supported step actions:**
  - `tap`: `{"action":"tap","x":200,"y":440}` (screen points)
  - `tap-element`: one of `label`, `identifier`, `text`, or `ref`
  - `type`: `{"action":"type","text":"Ada"}`
  - `key`: `{"action":"key","key":"return"}`
  - `drag`: `fromX`/`fromY`/`toX`/`toY` (2-point drag) or `points: [[x1,y1],[x2,y2],...]` (2–128 screen-point coordinates; **3+ points execute as a single continuous native `touchPath`** for smooth curves, drawing, or games!)
- **Guard rules:** Keep `--device`, `--machine`, `--slot`, and lane flags outside the array. If an unexpected alert/sheet appears or the accessibility tree is empty/truncated, the guard stops safely and prints `stoppedAt` (1-based), `completed`, and the diff. Snapshot before continuing. Never replay a batch after a disconnect; use single steps across expected navigation or alerts.

## 2. Compact diffs (`snapshot --diff`)

```bash
"$DAEX_CLI_PATH" apple snapshot --diff --text
```

- Compares against this caller's previous snapshot on the same target.
- First read returns all elements; later reads return `added`, `removed`, and `changed` (each replacing its `previousRef`).
- Expired refs need a fresh `snapshot`. Verify visual/state effects separately when `unchanged` is reported.

## 3. Bounded Reflex goals (`apple do`)

```bash
"$DAEX_CLI_PATH" apple do "Open Settings" --max-steps 4 --text
"$DAEX_CLI_PATH" apple do "Settings -> Appearance" --text    # exact visible control path
"$DAEX_CLI_PATH" apple do "Sign Out" --no-replay --json       # skip muscle-memory cache
```

- Default limit is 8 clicks (`--max-steps 1..32`). Only `status: "done"` exits 0.
- On `blocked_safety` or `escalate`, inspect live screen state before acting — never blindly repeat a partial goal.

## 4. Gameplay, animation & timing checks

- Always use `"$DAEX_CLI_PATH" apple record-start --plain --text` (and verify the saved duration on `record-stop --keep`) when checking animations, physics, or timing — the default demo pipeline cuts idle pauses and speeds up small movements.
- On **DAEX Cloud iPhone**, also chain fast text-driven flows with `daex apple act 'tap "Sign In"' 'fill #email a@b.c' 'tap "Continue"' --machine cloud` (`references/cloud-iphone.md`).
