# Launching, targeting, scrolling, Safari diagnostics & handoffs (`daex apple`)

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
- **Stop vs shutdown:** `apple stop` powers the simulator off (and stops Cloud iPhone billing); `apple shutdown` releases only this chat's claim.
- **Never** open/script Simulator.app (`open -a Simulator`, `--foreground`, `--window`).

## 2. Observing, `webDiagnostics` & targeting

```bash
A="$DAEX_CLI_PATH"
"$A" apple snapshot --text                                      # elements + screen points + webDiagnostics
"$A" apple snapshot --screenshot --text                         # adds scratch PNG path
"$A" apple tap-element --label "Sign in" --text                 # --identifier, --text-match, --role, --index
"$A" apple tap-element --label "Item" --hold-ms 1000 --text     # long-press element
"$A" apple fill-element --identifier email-field --value ada@example.com --text
"$A" apple scroll-to --label "Delete Account" --max-steps 8 --text
"$A" apple wait-for-element --label Welcome --timeout-ms 8000 --text
"$A" apple assert-visible --label Welcome --text
"$A" apple foreground --text
```

- **Confirm every state change:** `ok` only means input was sent. Read the returned `effect:` (`observed` / `unconfirmed` / `not checked` — status-bar-masked frame hash check across a settle window) and verify with `foreground`, `assert-visible`, `wait-for-element`, or `snapshot`.
- **Scrolling offscreen items into view:** use `apple scroll-to --label "<text>" --max-steps <n>` (alias `scroll-to-element`, `--max-scrolls`) instead of manual swipe loops.
- **Safari / WebView `webDiagnostics`:** `snapshot` (and JSON output) surfaces `webDiagnostics` (`state`: `loaded`, `blank`, `loading_stalled`, or `error` with `errorText`/`reason`) so you can distinguish a failed or blank Safari page from a slow render.
- **Other controls:**
  - App lifecycle: `relaunch --bundle-id <id>`, `open-url "https://…"`, `terminate --bundle-id <id>`, `uninstall --bundle-id <id>`.
  - Focused input: tap field first, then `apple type "text" --submit --text` or `apple key return --text` (`escape`, `delete`, `space`, arrows, `--cmd`/`--shift`).
  - Coordinate fallback (points, only when no element query matches): `tap x y`, `long-press x y --duration-ms 1000`, `swipe x1 y1 x2 y2`, `drag`, `scroll`, `select`.
  - Hardware & layout: `apple button home|lock|app-switcher`, `apple rotate portrait|landscape-left|landscape-right`, `apple fold closed|book|open|laptop|tent`, `apple posture`, `apple window --left|--split|--fill`.
  - Show device: `apple show --text` (tools pane) or `apple show --floating --text`.

## 3. Human handoffs & holds

- For Apple ID passwords, 2FA, or manual verification: `"$DAEX_CLI_PATH" apple handoff --reason "Sign in with your Apple ID" --text` (same as `ui handoff apple`).
- On `human_hold_active` (person clicked **Take over**): never retry or switch to raw `xcrun`. Run `"$DAEX_CLI_PATH" ui wait --text`, then re-snapshot before acting.
