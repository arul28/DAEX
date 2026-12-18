# Fast `snapshot`, `frame`, `settle`, `touch-path`, `scroll-to` & controls (`daex android`)

## 1. Snapshot, persistent `frame`, `settle` & element queries

Points are **device pixels** (matching screenshots and snapshots). Snapshots reuse the `frameSeq`-keyed cache while the screen hasn't changed and invalidate immediately on input (`--fresh` forces a fresh read).

```bash
A="$DAEX_CLI_PATH"
"$A" android snapshot --no-screenshot --text                  # fast UI-tree only (frameSeq-cached; --screenshot adds PNG)
"$A" android frame --text                                     # persistent scrcpy frame (frameSeq, capturedAtMs, frameAgeMs)
"$A" android tap-element --ref text:sign-in --text            # also --identifier, --label, --text, --text-match, --role, --index
"$A" android tap-element --label "Photo" --hold-ms 1000 --text
"$A" android fill-element --identifier email --value "ada@example.com" --text
"$A" android scroll-to --text-match "Delete Account" --direction down --max-steps 8 --text
"$A" android settle --quiet-ms 300 --timeout-ms 8000 --poll-ms 100 --text  # scrcpy masked hashes + ADB fallback (exit 1 on timeout)
"$A" android wait-for-element --text "Welcome" --timeout-ms 20000 --text   # --gone waits for removal
"$A" android assert-visible --text "Hello, Ada" --text        # exits 1 when missing
```

- **Query flags:** `--ref <ref>` (`id:email`, `label:search`, `text:sign-in`), `--identifier <id>` (short or `com.example:id/email`), `--label <contentDescription>`, `--text "<str>"` or `--text-match "<str>"` (substring match), `--role <class>` (`Button`, `EditText`, `TextView`, `Switch`, `CheckBox`, …), `--index <n>` (0-based).
- **Scrolling offscreen items:** use `android scroll-to` with any query flag, `--direction <up|down|left|right>`, and `--max-steps <n>` (alias `--max-scrolls`).
- **`fill-element` read-back:** clears, types, and reads the field back. If it prints `the field does NOT show the text`, the emulator keyboard dropped non-ASCII characters.
- **Verify every step:** read `effect:` (`observed` / `unconfirmed` / `not checked` — status-bar-masked frame hash comparison) and confirm with `settle`, `assert-visible`, `wait-for-element`, or `snapshot`.

## 2. Continuous `touch-path`, gestures, keys & inspection

```bash
# 60 Hz continuous scrcpy touch path (JSON or x,y points; also reports dispatchMs & droppedMoves)
"$A" android touch-path --points '[[200,900],[380,820],[560,900],[740,820]]' --duration-ms 450 --no-record --text
"$A" android touch-path 200,900 450,820 700,900 --duration-ms 400 --text

"$A" android scroll --direction down --amount 0.6 --text      # optional --anchor-x/-y
"$A" android drag 200 900 800 900 --duration-ms 800 --text    # or: swipe
"$A" android tap 540 1200 --text                              # coordinate fallback (device pixels)
"$A" android type "coffee" --submit --text                    # add --allow-unfocused for custom/game input targets
"$A" android button back --text                               # back, home, recents
"$A" android key tab --text                                   # return, escape, delete, space, arrows, home/end, f1-f12, char
"$A" android key ctrl+a --text                                # or: key a --ctrl (--shift, --alt, --meta)
"$A" android inspect 540 1200 --text                          # element + Kotlin/Java/XML file:line (--screenshot adds crop)
```

## 3. Logs, settings, rotation, accessibility & split windows

```bash
"$A" android log --package com.example.app --level warn --text             # incremental: --since <cursor>
"$A" android appearance dark --text
"$A" android location 37.77 -122.42 --text                                 # clear with: location --clear
"$A" android permission grant camera --package com.example.app --text      # camera|location|microphone|notifications|contacts|photos|calendar|android.permission.*
"$A" android settings --airplane on --text                                 # one change/call; bare `settings` reads all (--wifi, --data, --battery, --charging, --text-size, --display-size, --animations, --show-taps, --layout-bounds)
"$A" android rotate landscape-left --text                                  # portrait, portrait-upside-down, landscape-left, landscape-right
"$A" android accessibility bold-text on --text                             # increase-contrast, bold-text, invert-colors, grayscale, color-correction, talkback
"$A" android status-bar --time 9:41 --wifi-bars 4 --battery-level 100 --text   # clear with: status-bar --clear
"$A" android window split --package <a> --with <b> --text                  # large screen: left|right|top|bottom|swap|freeform|size|move|fill|close|status
```
