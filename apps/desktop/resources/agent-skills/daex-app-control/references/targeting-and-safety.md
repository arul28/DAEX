# Observing, targeting safety, forms, gestures & source context (`daex app-control`)

## 1. Observe & snapshot

```bash
daex app-control observe --text             # first 12 elements + handles + console/network diagnostics
daex app-control observe --map --text       # screenshot + numbered overlay + handles
daex app-control observe --no-dom --text    # screenshot only
daex app-control snapshot --text            # readable full outline in --text mode
```

Omit `--text` for full JSON (`dom.elements`, `dom.elementCount`, console, failed/in-flight network):

```bash
# POSIX shells
daex app-control observe --map | node -e 'const o = JSON.parse(require("fs").readFileSync(0,"utf8")); for (const e of o.dom?.elements ?? []) console.log(e.handle, e.role ?? e.tagName, JSON.stringify(e.label ?? e.text ?? ""), e.context ?? "", e.selector);'
```

```powershell
# Windows PowerShell
(& "$env:DAEX_CLI_PATH" app-control observe --map | ConvertFrom-Json).dom.elements | Select-Object handle, role, label, context, selector
```

- DAEX keeps the **newest 3 observations** per session; re-observe when a handle expires or after `switch-window`.
- **Recycled-row `--handle` safety & viewport scope:** `observe` lists interactive controls in the current viewport (scroll to surface below-the-fold controls) and includes `context` (row/container) when present. Saved `--handle` clicks/hovers/fills verify URL, document `timeOrigin`, role/label/text/testId/href, `framePath`/`shadowPath`, and `context`. If a list row recycled or reordered underneath your handle, DAEX refuses — re-observe before clicking.
- **Covered-target refusal (element targets):** Before clicking/hovering an element target (`--handle`, `--selector`, `--text-match`, `--test-id`, `--element`), DAEX checks reachability (`targetReachable` / `targetBlocker`). If an overlay covers the control's center, DAEX refuses instead of clicking the blocker — dismiss the overlay or scroll first. (Raw `--x`/`--y` coordinates bypass this check.)

## 2. Acting, forms, structured inputs & `--path` drags

Prefer `--handle`, `--selector`, `--text-match`, `--test-id`, or `--element <n>`; use `--x`/`--y` only as fallback. Disabled elements (including `aria-disabled="true"`) are refused.

```bash
daex app-control click --handle obs-...:e:7 --text
daex app-control click --text-match "Save" --text
daex app-control right-click --text-match "Row" --text         # same as: click --button right
daex app-control hover --test-id row-3 --text
daex app-control fill --selector "#name" --value "Ada" --text
daex app-control fill --selector "input[type=date]" --value "2026-12-20" --text
daex app-control fill --selector "[contenteditable=true]" --value "Draft" --text
daex app-control clear --selector "#name" --text
daex app-control type "hello" --text                           # into focused editable field
daex app-control press --key Enter --text                      # alias: key; modifiers: Alt, Control/Ctrl, Meta/Cmd, Shift
daex app-control press --key "Meta+n" --text
daex app-control scroll --down 600 --text                      # middle of the window; also --up/--left/--right <px>
daex app-control scroll --selector ".sidebar" --down 400 --text # the panel around an element (any element target)
daex app-control scroll --x 120 --y 420 --delta-y 600 --text   # the panel under a point
daex app-control drag --from-x 120 --from-y 240 --to-x 420 --to-y 240 --text
daex app-control drag --path "120,240;260,180;420,240" --text  # continuous polyline (2–128 viewport CSS points)
daex app-control wait --text-match "Saved" --timeout-ms 8000 --text
daex app-control wait --load-state network-idle --text
daex app-control trace --limit 20 --text
```

- `fill` and `type` support `<input type="date|time|datetime-local|month|week|color">` and `contenteditable` editors (including inside shadow roots and same-origin iframes).
- `scroll` takes an element target, both `--x` and `--y`, or neither, never a point and an element together, and at most 100,000 px at a time. An element target gets the same covered-target check as a click.
- There is no `eval`: App Control does not run JavaScript in the app for agents. Read with `observe`, `snapshot` or `logs`, then act with the commands above.
- Read `hit:` and `effect:` (`observed`, `unconfirmed`, `not_checked`) after every act. On `unconfirmed`, re-observe or `wait` before retrying.

## 3. Source-backed chat context

```bash
daex app-control inspect --x 120 --y 420 --text   # hit-test a point; attaches nothing
daex app-control select --x 120 --y 420 --text    # attaches screenshot-backed DOM, selector & source matches to chat
```
