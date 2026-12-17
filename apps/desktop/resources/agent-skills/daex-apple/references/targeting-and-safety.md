# Launching, fast `snapshot`, `settle`/`watch`, `scroll-to` & handoffs (`daex apple`)

## 1. Launch, test & device lifecycle

- **Native / Xcode app:** one command finds/creates the lane simulator, boots, builds (runs XcodeGen if only `project.yml` exists), installs, launches, and claims the drawer:
  ```bash
  "$DAEX_CLI_PATH" apple launch --follow --open-drawer --text
  "$DAEX_CLI_PATH" apple launch --configuration Release --text   # when Debug hits test backend
  "$DAEX_CLI_PATH" apple launch --no-build --text -- -Flag YES   # put --text before --
  ```
  Use `apple apps --text` only when disambiguating multiple targets.
- **Expo Go app on Mac:** use `"$DAEX_CLI_PATH" expo preview --text` (**daex-expo**), never `apple launch`.
- **Tests:** `"$DAEX_CLI_PATH" apple test --scheme <scheme> --text` (filter with `--only Target/Class/test`; see `references/tests.md`). Expo apps use Jest/Vitest, not `apple test`. Passing unit tests never replace requested visual proof.
- **One device per lane:** `apple start --text` creates/boots the lane's own simulator (never `xcrun simctl create`). A busy simulator held by another chat is not a blocker — boot your lane's own, or coordinate with `apple lease`.
- **Stop vs shutdown:** `apple stop` powers the simulator off (and stops Cloud iPhone billing); `apple shutdown` releases only this chat's claim. Never open/script Simulator.app (`open -a Simulator`, `--foreground`, `--window`).

## 2. Fast `snapshot`, `settle`, `watch` & element targeting

```bash
A="$DAEX_CLI_PATH"
"$A" apple snapshot --no-screenshot --text                      # ultra-fast AX-only tree (~7.5 ms RPC; cached by frameSeq)
"$A" apple snapshot --screenshot --text                         # adds scratch PNG (reuses IOSurface frameHash when unchanged)
"$A" apple tap-element --label "Sign in" --text                 # --identifier, --text-match, --role, --index
"$A" apple tap-element --label "Item" --hold-ms 1000 --text     # long-press element
"$A" apple fill-element --identifier email-field --value ada@example.com --text
"$A" apple scroll-to --label "Delete Account" --max-steps 8 --text
"$A" apple settle --quiet-ms 300 --timeout-ms 8000 --text       # wait for visual quiet (--wait-for-change / --after-change)
"$A" apple watch --timeout-ms 8000 --settle-ms 250 --text       # alias watch-frame (--since-hash, --since-seq)
"$A" apple wait-for-element --label Welcome --timeout-ms 8000 --text
"$A" apple assert-visible --label Welcome --text
"$A" apple foreground --text
```

- **AX-only & frame-cache speed:** use `snapshot --no-screenshot` whenever you only need UI elements. `snapshot`, `screenshot`, and `frame` expose `frameSeq`, `frameHash`, and `unchanged` for zero-rework cache reuse.
- **Adaptive `settle` & `watch`:** use `apple settle` (`--quiet-ms` / `--settle-ms`, `--timeout-ms`, `--wait-for-change` / `--after-change`, `--ignore-oscillating`) instead of `sleep` after transitions/animations; use `apple watch` (alias `watch-frame`, with `--since-hash` / `--since-seq` / `--settle-ms`) to block cleanly until the next settled frame change.
- **Confirm every state change:** `ok` only means input was sent. Read `effect:` (`observed` / `unconfirmed` / `not checked` — status-bar-masked frame hash comparison) and confirm with `foreground`, `assert-visible`, `wait-for-element`, or `snapshot`.
- **Safari / WebView `webDiagnostics`:** `snapshot` surfaces `webDiagnostics` (`state`: `loaded`, `blank`, `loading_stalled`, or `error` with `errorText`/`reason`) so failed or blank pages are never confused with missing controls.
- **Other controls:**
  - App lifecycle: `relaunch --bundle-id <id>`, `open-url "https://…"`, `terminate --bundle-id <id>`, `uninstall --bundle-id <id>`.
  - Focused input: tap field first, then `apple type "text" --submit --text` or `apple key return --text` (`escape`, `delete`, `space`, arrows, `--cmd`/`--shift`).
  - Coordinate fallback (points, only when no element query matches): `tap x y`, `long-press x y --duration-ms 1000`, `swipe x1 y1 x2 y2`, `drag`, `scroll`, `select`.
  - Hardware & layout: `apple button home|lock|app-switcher`, `apple rotate portrait|landscape-left|landscape-right`, `apple fold closed|book|open|laptop|tent`, `apple posture`, `apple window --left|--split|--fill`, `apple show [--floating]`.

## 3. Human handoffs & holds

- For Apple ID passwords, 2FA, or manual verification: `"$DAEX_CLI_PATH" apple handoff --reason "Sign in with your Apple ID" --text` (same as `ui handoff apple`).
- On `human_hold_active` (person clicked **Take over**): never retry or switch to raw `xcrun`. Run `"$DAEX_CLI_PATH" ui wait --text`, then re-snapshot before acting.
