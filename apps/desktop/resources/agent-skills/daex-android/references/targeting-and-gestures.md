# Targeting, `scroll-to`, gestures, inspection & device controls (`daex android`)

## 1. Snapshot & element queries

Points are **device pixels** (matching screenshots and snapshots). Snapshots cache for 5 s and invalidate on any input (pass `--fresh` to force a fresh read).

```bash
A="$DAEX_CLI_PATH"
"$A" android snapshot --text                                  # elements with ref, role, name, center
"$A" android tap-element --ref text:sign-in --text            # also --identifier, --label, --text, --text-match, --role, --index
"$A" android tap-element --label "Photo" --hold-ms 1000 --text
"$A" android fill-element --identifier email --value "ada@example.com" --text
"$A" android scroll-to --text-match "Delete Account" --max-steps 8 --text
"$A" android wait-for-element --text "Welcome" --timeout-ms 20000 --text   # --gone waits for removal
"$A" android assert-visible --text "Hello, Ada" --text        # exits 1 when missing
```

- **Query flags:** `--ref <ref>` (`id:email`, `label:search`, `text:sign-in`), `--identifier <id>` (short or `com.example:id/email`), `--label <contentDescription>`, `--text "<str>"` or `--text-match "<str>"` (substring match), `--role <class>` (`Button`, `EditText`, `TextView`, `Switch`, `CheckBox`, …), `--index <n>` (0-based).
- **Scrolling offscreen items into view:** use `android scroll-to` with any query flag and `--max-steps <n>` (alias `--max-scrolls`).
- **`fill-element` read-back:** clears, types, and reads the field back. If it prints `the field does NOT show the text`, the emulator keyboard dropped non-ASCII characters.
- **Verify every step:** read `effect:` (`observed` / `unconfirmed` / `not checked` — status-bar-masked frame hash comparison) and confirm with `assert-visible`, `wait-for-element`, or `snapshot`.

## 2. Direct gestures, keys & code inspection

```bash
"$A" android scroll --direction down --amount 0.6 --text      # optional --anchor-x/-y
"$A" android drag 200 900 800 900 --duration-ms 800 --text    # or: swipe
"$A" android tap 540 1200 --text                              # coordinate fallback (device pixels)
"$A" android type "coffee" --submit --text                    # Enter after text (`type --submit` alone presses Enter)
"$A" android button back --text                               # back, home, recents
"$A" android key tab --text                                   # return, escape, delete, space, arrows, home/end, f1-f12, char
"$A" android key ctrl+a --text                                # or: key a --ctrl (--shift, --alt, --meta)
"$A" android inspect 540 1200 --text                          # element + Kotlin/Java/XML file:line (--screenshot adds crop)
```

## 3. Logs, settings, rotation, accessibility & split windows

```bash
# App logs (use --since <cursor> for incremental reads)
"$A" android log --package com.example.app --level warn --text

# Appearance, GPS & runtime permissions
"$A" android appearance dark --text
"$A" android location 37.77 -122.42 --text                    # clear with: location --clear
"$A" android permission grant camera --package com.example.app --text  # camera|location|microphone|notifications|contacts|photos|calendar|android.permission.*

# Device settings (one change per call; bare `settings` reads all)
"$A" android settings --airplane on --text                    # --wifi, --data, --battery 5, --charging off, --text-size largest, --display-size large, --animations off, --show-taps on, --layout-bounds on
"$A" android rotate landscape-left --text                     # portrait, portrait-upside-down, landscape-left, landscape-right
"$A" android accessibility bold-text on --text                # increase-contrast, bold-text, invert-colors, grayscale, color-correction, talkback

# Clean status bar for showcase screenshots
"$A" android status-bar --time 9:41 --wifi-bars 4 --battery-level 100 --text   # clear with: status-bar --clear

# Large-screen split / freeform windows (exits 1 if Android didn't apply)
"$A" android window split --package <a> --with <b> --text     # left, right, top, bottom, swap, freeform, size --size 1200x900, move --move 100,200, fill, close, status
```
