# Sessions, unified `batch`, `settle`, compact `--diff` & multi-step `do` (`daex browser`)

Core verbs (`observe`, `click`, `fill`, `type`, `press`, `key`, `scroll`, `wait`, `drag`, `text`, `tabs`, `close`, `open`, `batch`, `do`) run on DAEX's low-latency CLI fast path with flexible `--text`/`--json` placement.

## 1. Lightweight sessions & waiting

```bash
daex browser session start --tab <tab-id> --text
daex browser observe --browser-session <session-id> --map --text
daex browser session wait <session-id> --network-idle --text
daex browser wait --tab <id> --load-state network-idle --network-idle-ms 750 --text
daex browser wait --tab <id> --selector ".confirmation" --timeout-ms 8000 --text
```

- After navigations or delayed UI, prefer `wait` or a `settle` batch step over `sleep`. Navigation verbs: `reload`, `back`, `forward`, `stop`. Pass `--fast` only when default post-action settle/observe is unnecessary.

## 2. Unified guarded `browser batch` & event-driven `settle`

```bash
# Multi-field form + event-driven settle + submit in one round-trip
daex browser batch --tab <id> --steps '[
  {"action":"fill","selector":"#email","value":"ada@example.com"},
  {"action":"click","text":"Continue"},
  {"action":"settle","quietMs":120,"timeoutMs":5000,"ignoreNetwork":false},
  {"action":"click","text":"Confirm"}
]' --text

# Continuous multi-point drag polyline inside a batch (up to 64 drags / 256 segments total)
daex browser batch --tab <id> --steps '[{"action":"drag","points":[[120,200],[240,260],[360,200]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"fill","selector":"#name","value":"Ada"},{"action":"click","text":"Save"}]' | & "$env:DAEX_CLI_PATH" browser batch --tab <id> --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 pure `drag`/`touchPath`/`swipe` steps** (max 256 total polyline segments). Both `obs-…:e:N` handles and `cua-…` diff refs work anywhere `handle`/`ref` is accepted (including standalone `--handle`). For native `<select>`, use `select-option` or `browser do` (`select <opt> from <field>`) rather than `batch` `fill`.
- **Unified step actions:**
  - `click` / `tap`: `handle`/`ref`, `selector`, `testId`, `text`/`label`, or `x` + `y` (optional `button`, `clickCount`)
  - `fill`: one target (`handle`/`ref`/`selector`/`testId`/`text`/`label`) + `value`
  - `clear`: one target (`handle`/`ref`/`selector`/`testId`/`text`/`label`)
  - `type`: `text` (or `value`, into focused editable field)
  - `press` / `key`: `key` (optional single target)
  - `drag` / `touchPath` / `swipe`: `points` or `path` (2–128 viewport CSS points), `from`/`to`, or `fromX`/`fromY`/`toX`/`toY` (optional `steps` 1..100)
  - `scroll`: `direction` (`up|down|left|right`) + `amount`, or `deltaX`/`deltaY` (optional target or `x`/`y`)
  - `wait`: `ms`/`durationMs` (`0..30000`) or condition (`selector`/`text`/`label`/`testId`/`handle`/`ref`/`url`/`loadState`, `timeoutMs`, `networkIdleMs`)
  - `settle`: event-driven DOM mutation + paint + network idle settle (`quietMs` 16–5000 default 120, `timeoutMs` 50–30000 default 5000, `ignoreNetwork` default `false` → reports `{ settled, reason, elapsedMs, mutationCount, pendingNetworkCount, framesPainted }`)
- **Result & guards:** returns `{ ok, outcome, completedCount, failedStep, observation }`. Keep `--tab`/`--browser-session`/lane flags outside the array. On URL/document/dialog change mid-batch, DAEX stops safely (`completedCount` = steps already executed, `stoppedAt` = next unsent step, `failedStep.index` = step that triggered the guard — e.g. a completed click that opened an unexpected dialog, so check `completedCount` before retrying) and returns the diff. Observe before continuing. Never replay a batch after a disconnect; use single steps across expected navigations/dialogs.

## 3. Compact `--diff` (and `--full`)

```bash
daex browser observe --tab <id> --diff --text
daex browser observe --tab <id> --full --text                 # whole page, no diff
```

- `--diff` returns only `added`, `removed`, and `changed` (replacing `previousRef`) — up to 98–99% smaller on unchanged or 1-element updates. Acting commands (`click`, `fill`, `batch`) already advance the generation and emit the post-action diff, so an immediate `observe --diff` reports `unchanged` (unchanged handles stay valid; pass `--full` to reprint all handles). Expired refs need a fresh `observe`.
- `--full` lists controls on the whole page, not only the visible part; those outside the window are marked `(off screen)`. Their handles work: a click scrolls to them first.

## 4. Multi-step local Reflex (`browser do`)

```bash
daex browser do "Settings -> Appearance" --tab <id> --text
daex browser do "fill Email with ada@example.com, select Pro from Plan, and click Save" --tab <id> --text
daex browser do "Export CSV" --tab <id> --max-steps 4 --no-replay --json
```

- Resolves exact click paths (`A -> B`) or **1–4 chained imperative clauses locally with 0 vision tokens**: `fill <field> with <value>` / `type <v> into <f>`, `select|pick|choose <opt> [from <f>]`, `click|tap|press|open|toggle <target>`, chained with `and`, `then`, `, `, or `; ` (reserve `->` for control-label paths; only exact unique controls match; destructive-action checks still run).
- Saved muscle memory binds to both row `context` and document `timeOrigin`. Default limit is 8 clicks (`--max-steps 1..32`); only `status: "done"` exits 0. On `blocked_safety` or `escalate`, inspect live state before acting.
