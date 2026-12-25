# Unified `batch`, event-driven `settle`, compact `--diff` & multi-step `do` (`daex app-control`)

Core verbs (`observe`, `click`, `fill`, `type`, `press`, `key`, `scroll`, `drag`, `wait`, `batch`, `do`) run on DAEX's low-latency CLI fast path with flexible `--text`/`--json` placement.

## 1. Unified guarded `app-control batch` & event-driven `settle`

```bash
# Multi-step form + event-driven settle + submit in one round-trip
daex app-control batch --steps '[
  {"action":"fill","selector":"#name","value":"Ada"},
  {"action":"click","text":"Save"},
  {"action":"settle","quietMs":120,"timeoutMs":5000,"ignoreNetwork":false}
]' --text

# Continuous multi-point drag polyline inside a batch (up to 64 drags / 256 segments total)
daex app-control batch --steps '[{"action":"drag","points":[[120,200],[260,260],[400,200]]}]' --text
```

```powershell
# Windows PowerShell — pipe JSON via `--steps -` to preserve quotes
'[{"action":"fill","selector":"#name","value":"Ada"},{"action":"click","text":"Save"}]' | & "$env:DAEX_CLI_PATH" app-control batch --steps - --text
```

- **Capacity:** 1–32 mixed steps, or up to **64 pure `drag`/`touchPath`/`swipe` steps** (max 256 total polyline segments). Both `obs-…:e:N` handles and `cua-…` diff refs work anywhere `handle`/`ref` is accepted (including standalone `--handle`).
- **Unified step actions:**
  - `click` / `tap`: `handle`/`ref`, `selector`, `testId`, `text`/`label`, or `x` + `y` (optional `button`, `clickCount`)
  - `fill`: one target (`handle`/`ref`/`selector`/`testId`/`text`/`label`) + `value`
  - `clear`: one target (`handle`/`ref`/`selector`/`testId`/`text`/`label`)
  - `type`: `text` (or `value`, into focused editable field)
  - `press` / `key`: `key` (optional single target)
  - `drag` / `touchPath` / `swipe`: `points` or `path` (2–128 viewport CSS points), `from`/`to`, or `fromX`/`fromY`/`toX`/`toY`
  - `scroll`: `direction` (`up|down|left|right`) + `amount`, or `deltaX`/`deltaY` (optional `x` + `y`, or one target; neither scrolls the middle of the window)
  - `wait`: `ms`/`durationMs` (`0..30000`) or condition (`selector`/`text`/`label`/`testId`/`handle`/`ref`/`url`/`loadState`, `timeoutMs`, `networkIdleMs`)
  - `settle`: event-driven DOM mutation + paint + network idle settle (`quietMs` 16–5000 default 120, `timeoutMs` 50–30000 default 5000, `ignoreNetwork` default `false` → reports `{ settled, reason, elapsedMs, mutationCount, pendingNetworkCount, framesPainted }`)
- **Result & guards:** returns `{ ok, outcome, completedCount, failedStep, observation }`. Keep lane/session flags outside the array. On URL/document/dialog change mid-batch, DAEX stops safely (`completedCount` = steps already executed, `stoppedAt` = next unsent step, `failedStep.index` = step that triggered the guard — check `completedCount` so you don't repeat a completed step) and returns the diff. Observe before continuing. Never replay a batch after a disconnect; use single steps across expected navigations/dialogs.

## 2. Compact `--diff` (and `--full`)

```bash
daex app-control observe --diff --text
daex app-control observe --full --text                # opt out of compact diff
```

- `--diff` returns only `added`, `removed`, and `changed` (replacing `previousRef`) — up to 98–99% smaller on unchanged or 1-element updates. Acting commands already advance the generation and emit the post-action diff, so an immediate `observe --diff` reports `unchanged` (unchanged handles stay valid; pass `--full` to reprint all handles). Expired refs need a fresh `observe`.

## 3. Multi-step local Reflex (`app-control do`)

```bash
daex app-control do "Settings -> Appearance" --text
daex app-control do "fill Name with Ada and click Save" --text
daex app-control do "Export JSON" --max-steps 4 --no-replay --json
```

- Resolves exact click paths (`A -> B`) or **1–4 chained imperative clauses locally with 0 vision tokens**: `fill <field> with <value>` / `type <v> into <f>`, `select|pick|choose <opt> [from <f>]`, `click|tap|press|open|toggle <target>`, chained with `and`, `then`, `, `, or `; ` (reserve `->` for control-label paths; only exact unique controls match; destructive-action checks still run).
- Saved muscle memory binds to row `context` and document `timeOrigin`. Default limit is 8 clicks (`--max-steps 1..32`); only `status: "done"` exits 0. On `blocked_safety` or `escalate`, inspect live state before acting.

## 4. Per-call speed & session guards

- `--fast` — skips the default 150 ms post-action settle delay.
- `--no-observe` — skips the post-action observation (you must verify state yourself).
- `--session <id>` — fails safely if the lane's App Control session changed underneath you.
