# Driving details (`daex apple`)

## Element queries, `scroll-to` & `webDiagnostics`

- When several elements match, the answer says which one it used and why, lists the others with their points, and names the `--index` that picks the next. A control holding the matching text wins over static text inside it.
- Offscreen elements in long lists: run `"$DAEX_CLI_PATH" apple scroll-to --label "<text>" --max-steps 8 --text` (alias `scroll-to-element`, `--max-scrolls`) before tapping.
- **A miss sends nothing.** When the keyboard is open, the answer says so: the keyboard can hide the element. Close it or scroll, then look again.
- **Covered element:** a tap, a long press and a fill on an element that another control covers are refused, and the answer names both. Close what covers it.
- `snapshot --text` prints `#identifier` after a label: use it with `--identifier`.
- **Switches:** use `tap-element` with the row's label, not a point: it taps the end that holds the switch and says `the switch is now on` or `off`. Exit 1 with `still reads off` means it did not flip (or the app disabled it).
- **Fields with no label:** `fill-element --label "<placeholder>"` finds the one field that shows that placeholder. Taps and waits need its real label or identifier.
- `effect: unconfirmed — no change seen yet` after a tap means 800 ms passed with no change; take a snapshot before you tap again.
- A row marked `(inferred)` is a SwiftUI tab DAEX placed from source because the Tab Bar exposed no tab items. Its frame is a guess, so `tap-element` refuses it and prints the point to `tap` instead. A real tab item carries its source file and line.
- `snapshot` says `truncated` when the accessibility walk hit its cap (500 elements, depth 80, 600 probe points). Elements past it are missing from `find` and `tap-element` too — scroll or open the section you need, then snapshot again.
- **Safari / WebView checks:** read `webDiagnostics` in `snapshot` JSON (`loaded`, `blank`, `loading_stalled`, `error` with `errorText`/`reason`) so you catch failed loads instead of mistaking a blank page for a missing element.

## Close an app the way a person does

Bottom-edge swipes do not work: the helper sends ordinary touches, so iOS never triggers the home-indicator gesture. Use the App Switcher instead:

```bash
"$DAEX_CLI_PATH" apple button app-switcher --text
"$DAEX_CLI_PATH" apple frame --out switcher.png --text        # scratch check that switcher opened
"$DAEX_CLI_PATH" apple swipe 201 480 201 80 --duration-ms 150 --text
"$DAEX_CLI_PATH" apple button home --text
```

- Coordinates are points. Read screen size from `apple snapshot` (`screen: 402x874 @3x`, works without a stream) or `apple stream-status` (`pointWidth` × `pointHeight`).
- The front app's card sits in the middle of the switcher. Swipe it up fast (150 ms) from `(W/2, 0.55 H)` to `(W/2, 0.09 H)` — a slow drag only lifts the card.
- Check the scratch frame after `app-switcher`. If the switcher did not open, do not keep swiping — use `apple terminate --bundle-id <id>` (Safari: `com.apple.mobilesafari`).
- While recording, every failed try is captured — verify each step before repeating a gesture.
