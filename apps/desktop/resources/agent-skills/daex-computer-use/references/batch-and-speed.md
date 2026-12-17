# Batching, diff observations & Reflex goals (`daex screen`)

Use these to cut round-trips and tokens when driving a lane screen across multiple predictable controls.

## 1. Guarded `screen batch`

```bash
# POSIX shells (macOS / Linux / Git Bash)
daex screen batch --steps '[{"action":"click","text":"Search"},{"action":"type","text":"Ada"},{"action":"press","key":"return"}]' --text

# Continuous multi-point drag inside a batch (up to 64 drags / 256 segments total)
daex screen batch --steps '[{"action":"drag","points":[[200,300],[320,340],[450,280]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"click","text":"Search"},{"action":"type","text":"Ada"}]' | & "$env:DAEX_CLI_PATH" screen batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 drag steps** (max 256 total polyline segments across the batch).
- **Supported step actions on `screen`:**
  - `click`: `{"action":"click","handle":"obs-...:e:3"}` or `{"action":"click","text":"Save"}` or `{"action":"click","x":900,"y":420}` (global screen points)
  - `type`: `{"action":"type","text":"Ada"}`
  - `press` (alias `key`): `{"action":"press","key":"return"}`
  - `drag`: `{"action":"drag","fromX":100,"fromY":200,"toX":400,"toY":200}` or `{"action":"drag","points":[[100,200],[250,260],[400,200]]}` (2–128 points)
- **Rules:**
  - Keep lane/window/routing flags outside the JSON array.
  - With `--window <id>`, `type` requires an already-focused field and key presses must run separately.
  - If an unexpected dialog/alert appears or the tree is empty/incomplete, the guard halts safely and reports `stoppedAt` (1-based), `completed`, and the diff. Observe before continuing.
  - **Never replay a batch after a disconnect**, and use individual steps across expected navigation or dialogs.

## 2. Compact diffs (`observe --diff`)

```bash
daex screen observe --diff --text
```

- Compares against this caller's previous observation on the same target.
- The first call returns all elements; later calls return only `added`, `removed`, and `changed` (each `changed` entry replaces its `previousRef`).
- `unchanged` summarizes the available observation (including live pixels when reported) — verify the intended UI effect separately.
- If a ref expires, run a fresh `observe`.

## 3. Bounded Reflex goals (`screen do`)

```bash
daex screen do "Open Settings" --max-steps 4 --text
daex screen do "Settings -> Appearance" --text        # exact visible control path in order
daex screen do "Export PDF" --no-replay --json        # skip muscle-memory read/write
```

- Default limit is 8 clicks (`--max-steps 1..32`). Only `status: "done"` exits 0.
- Reflex checks the live screen before every click (using saved muscle-memory flows, local OCR, Jev, or the chat's low-cost model).
- On `blocked_safety` or `escalate`, inspect the live screen before acting — never blindly repeat a partially delivered goal.
