# Tabs, targeting safety & page diagnostics (`daex browser`)

## 1. Tab ownership, background tabs & cleanup

```bash
daex browser status --text                           # tabs across reachable machines + route + fullness
daex browser tabs --text
daex browser open https://example.com --text         # reuses this chat's tab, or opens one
daex browser open https://example.com --background --text   # alias --bg: opens without activating or opening panel
daex browser claim --tab <tab-id> --text             # only for free or user-attached tabs (no --force)
daex browser close --tab <tab-id> --text
```

- **Pin `--tab <id>`** (copied from `opened:`/`navigated:`) on follow-up calls. Use `--new-tab` only when a second tab is needed, `--active-tab` for intentional same-tab navigation, `--panel` to show the Browser pane (your `open`, `new-tab` and `switch` keep it closed without it), `--background` (`--bg`) when it must open in DAEX Desktop's browser out of sight, or fail.
- The tab the user is looking at stays in front. `switch` picks the tab your next commands use; `--panel` shows it where this chat is open, or when the user next opens this chat.
- `open` never loads over a tab the user opened, clicked or typed in: it uses a tab of your own. The exception is a tab they attached to this chat, or handed back after a sign-in, and have not clicked or typed in since. `--background --tab <id>` on a tab of theirs is refused.
- **Owner column rules:**
  - `this chat` — yours; reuse and `close` when done.
  - `free` — unclaimed (or idle 10 min); `claim --tab <id>` (`--lane` defaults to `DAEX_LANE_ID`).
  - `free (the user's tab; ask first)` — user opened/used it; ask before claiming, driving, or closing.
  - `"<chat>" · lane <name> (held)` — another chat owns it. Never claim it unless the user explicitly attached it to this chat ("Attach to chat").
- **Auto-cleanup & sleeping tabs:** your tabs auto-close 15 min after chat idle (and immediately on chat end or lane delete), while user/kept tabs persist. Background tabs idle 30 min sleep (`sleeping`); any command wakes them automatically. Still close your own tabs when done (if a browser is full, close your own or free agent tabs, or ask the user to raise "Tabs per project" in Settings › Browser).
- **Presence:** automatic on every browser command (globe badge, expires 20 s after last call, held during recording). Never set presence manually.

## 2. Browser approval gate

If the user enabled per-lane or per-chat browser approval, the first call waits up to 2 min (`waiting for the user to allow this chat to use the DAEX browser`) — do not re-issue while waiting. A Block returns `approval_blocked` (never retry; ask the user). `effect: waiting` means a navigation is waiting for approval — observe again after they answer.

## 3. Observing, recycled-row `--handle` safety & covered targets

```bash
daex browser observe --tab <id> --text               # bounded DOM snapshot, handles, context, diagnostics
daex browser observe --tab <id> --map --text         # numbered visual element map
daex browser observe --tab <id> --screenshot --text  # includes scratch PNG
```

- **Row/container context binding & viewport scope:** `observe` lists interactive controls in the current viewport (scroll to surface below-the-fold controls) and includes a `context` column (row/card/container label) when elements repeat in lists or tables. Saved `--handle` actions verify the page URL, document `timeOrigin`, role/label/text/testId/href, `framePath`/`shadowPath`, **and** row/container `context`. If a virtualized or reordered row shifted underneath your handle, DAEX refuses with *"row or container context changed (recycled or reordered item)"* — re-observe before clicking so you never hit the wrong row.
- **Covered-target refusal (element targets):** Before clicking/hovering an element target (`--handle`, `--selector`, `--text-match`, `--test-id`, `--element`), DAEX checks center reachability (`targetReachable` / `targetBlocker`). If a modal, sticky header, or toast covers the control, DAEX refuses instead of silently clicking the blocker — dismiss the overlay or scroll first, then re-observe. (Raw `--x`/`--y` coordinate fallback bypasses this check and dispatches directly to whatever is on top at that point.)
- **Hidden / background tabs:** Detached tabs have no live compositor surface. For `--screenshot`, `--map`, `screenshot`, `proof`, and `record`, DAEX briefly parks the tab off-screen (~120 ms warm-up if never shown). This also works while the DAEX window is minimized or hidden (not on Linux). With no DAEX window open, optional image observes still return DOM + `screenshotUnavailable`, while `screenshot`/`proof` fail.
- **Read `hit:` and `effect:`** after every action (`observed`, `unconfirmed`, `not_checked`, `waiting`). On `unconfirmed`, re-observe before retrying.

## 4. Reading prose, console, find & network

Observations omit article prose; use the read-only inspection commands instead:

```bash
daex browser text --tab <id> --text                         # main prose (20k chars/page; --offset, --selector)
daex browser console --tab <id> --errors --limit 20 --text  # bounded, redacted (--level, --filter)
daex browser find --tab <id> "checkout" --text              # then: daex browser find-stop --tab <id>
daex browser network on --tab <id> --text                   # enable per-tab capture
daex browser network --tab <id> --failed --limit 20 --text  # inspect failures; turn off with `network off`
daex browser trace --tab <id> --text                        # inspect stuck actions / recording endedBy
```
