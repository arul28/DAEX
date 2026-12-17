# Sessions, guarded `batch`, `--diff`, Reflex `do` & waiting (`daex browser`)

## 1. Lightweight sessions & waiting

Start a session for multi-step work so you pass one `--browser-session <id>` and can wait cleanly on network idle:

```bash
daex browser session start --tab <tab-id> --text
daex browser observe --browser-session <session-id> --map --text
daex browser session wait <session-id> --network-idle --text
daex browser wait --tab <id> --load-state network-idle --network-idle-ms 750 --text
daex browser wait --tab <id> --selector ".confirmation" --timeout-ms 8000 --text
```

- After navigation actions, use `wait` (`--load-state network-idle`, `--selector`, `--text-match`, `--test-id`, `--url`) rather than `sleep`.
- Navigation controls: `reload`, `back`, `forward`, `stop`.
- Pass `--fast` only when the page does not need the default post-action settle and re-observation.

## 2. Guarded `browser batch`

```bash
# POSIX shells (macOS / Linux / Git Bash)
daex browser batch --tab <id> --steps '[{"action":"fill","selector":"#name","value":"Ada"},{"action":"click","text":"Save"}]' --text

# Multi-point drag polyline inside a batch (up to 64 drags / 256 segments total)
daex browser batch --tab <id> --steps '[{"action":"drag","points":[[120,200],[240,260],[360,200]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"fill","selector":"#name","value":"Ada"},{"action":"click","text":"Save"}]' | & "$env:DAEX_CLI_PATH" browser batch --tab <id> --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 drag steps** (max 256 total polyline segments).
- **Supported step actions:**
  - `click`: `handle`, `selector`, `testId`, `text`, or `x` + `y`
  - `fill`: one target (`handle`, `selector`, `testId`, `text`) + `value`
  - `clear`: one target (`handle`, `selector`, `testId`, `text`)
  - `type`: `text` (into focused editable field)
  - `key`: `key`
  - `drag`: `fromX`/`fromY`/`toX`/`toY` or `points: [[x1,y1],[x2,y2],...]` (2–128 viewport CSS points)
- **Guard rules:** Keep `--tab`, `--browser-session`, and lane flags outside the array. If URL, document, or dialogs change mid-batch, DAEX stops safely and prints `stoppedAt` (1-based), `completed`, and the diff. Observe before continuing. Never replay a batch after a disconnect; use single steps across expected navigation or dialogs.

## 3. Compact diffs (`observe --diff`)

```bash
daex browser observe --tab <id> --diff --text
```

- Compares with this caller's previous observation on the same tab.
- First call lists all elements; subsequent calls return `added`, `removed`, and `changed` (each replacing its `previousRef`).
- An expired ref requires a fresh `observe`. `unchanged` summarizes the available observation — verify visual/state effects separately.

## 4. Bounded Reflex goals (`browser do`)

```bash
daex browser do "Open Settings" --tab <id> --max-steps 4 --text
daex browser do "Settings -> Appearance" --tab <id> --text    # exact visible control path
daex browser do "Export CSV" --tab <id> --no-replay --json    # skip muscle-memory cache
```

- Default limit is 8 clicks (`--max-steps 1..32`). Only `status: "done"` exits 0.
- On `blocked_safety` or `escalate`, inspect the live page before acting — never blindly retry a partial goal.
