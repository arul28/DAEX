# Gestures, typing, coordinates & continuous `--path`

## 1. Clicks, hover, typing & keys

```bash
# By handle or visible text (Accessibility first — no pointer movement)
daex screen click obs-a1b2:e:3 --text
daex screen click --text "Sign in" --text

# By point (global points by default; --local for full-display screenshot coords — see Coordinate rules below for --window crops)
daex screen click --x 900 --y 420 --text
daex screen click --x 300 --y 200 --local --text
daex screen click --x 900 --y 420 --right --text       # context menu; --double for double-click

# Hover / move real pointer (alias: move; no lease on Cloud Mac, Windows private, Linux)
daex screen hover --x 300 --y 200 --local --text

# Type & keys (alias: key)
daex screen type "ada@example.com" --clear --target obs-a1b2:e:7 --text
daex screen type "search query" --submit --target obs-a1b2:e:4 --text
daex screen type "into focused field" --text
daex screen press return --text                        # return, tab, escape, f5, or single char
daex screen press s --cmd --text                       # Windows/Linux: --ctrl (--cmd maps to Ctrl)

# Scroll
daex screen scroll down --amount 5 --text
daex screen scroll down --x 900 --y 420 --amount 5 --text
```

- `type --submit` presses Return after typing. On Windows private seat / `--real`, typing is ~25 ms/char and capped at 4,000 chars per call (split longer text).
- On macOS/Windows/Linux, `--cmd`, `--ctrl`, `--alt`, `--shift`, `--win` apply modifiers (`--cmd` sends Ctrl on Windows/Linux).

## 2. Simple drags & continuous `--path` polylines

Use `drag` for sliders, drag-and-drop, canvas drawing, or smooth multi-point curves:

```bash
# Point/handle to point/handle
daex screen drag --from obs-a1b2:e:3 --to 900,420 --text
daex screen drag --from-x 200 --from-y 300 --to-x 600 --to-y 300 --local --duration-ms 400 --text

# Continuous polyline (2–128 points: semicolon, pipe, space, or JSON array)
daex screen drag --path "200,300;320,240;460,320;580,260" --local --duration-ms 600 --text
daex screen drag --path '[{"x":200,"y":300},{"x":350,"y":240},{"x":500,"y":300}]' --local --text

# Cross-app or Dock drop on local Mac (requires `daex screen lease` first)
daex screen drag --from obs-a1b2:e:3 --to 1200,1400 --real --text
```

- `drag` stays inside the source window in background mode; pass `--real` only when dropping onto another app or the Dock.
- `drag` cannot move macOS windows (only macOS moves windows — use `claim` or `present main|display`; see `references/mac-screen-details.md`).

## 3. Coordinate rules (global vs `--local`)

- Element lists use **global screen points**; macOS virtual displays often sit at negative `x` (e.g., `-2560..0`).
- Coordinates read off a **full-display** screenshot are display-local — pass `--local` so DAEX adds the display origin automatically.
- Coordinates read off a **`--window <id>` cropped** screenshot are **window-local**, not display-local: divide screenshot pixels by `screenshotScale` and add `windowBounds.x` / `windowBounds.y`, then pass global `--x`/`--y` (without `--local`).
- Points off the lane's display are refused with the valid range.
- For small windows on a 2560×1440 screen, use `--window <id>` on `observe`/`screenshot`, or `daex proof step --focus x,y,w,h` when recording.
