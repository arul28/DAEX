# Recording and proof details (`daex apple`)

## 1. Scratch vs proof commands

Launch the requested app and verify the expected screen with `apple snapshot` on the same destination before capturing proof (stop on a blank phone or wrong app; clear transient UI per **daex-proof-artifacts**). Repeat `--machine "<Mac>"` or `--machine cloud` (+ `--slot`) throughout, and verify the returned artifact ID in `daex proof list` + `daex proof review`.

```bash
# Scratch captures (never filed in the proof drawer)
"$DAEX_CLI_PATH" apple frame --out shot.png --text                   # works even without a live viewer stream
"$DAEX_CLI_PATH" apple screenshot --out shot.png --text              # --out without --caption = scratch!
"$DAEX_CLI_PATH" apple screenshot --no-proof --out /abs/tmp.png --text

# Filed proof on Mac Simulator (prints cite:)
"$DAEX_CLI_PATH" apple proof --caption "Home screen" --text
"$DAEX_CLI_PATH" apple screenshot --caption "Home screen" --text     # or with --out shot.png --caption "…"
"$DAEX_CLI_PATH" apple record-start --overlays on --label "flow" --text
"$DAEX_CLI_PATH" apple record-stop --keep --text

# Filed proof on DAEX Cloud iPhone
"$DAEX_CLI_PATH" apple screenshot --machine cloud --caption "Home" --text
"$DAEX_CLI_PATH" apple record start --machine cloud --text
"$DAEX_CLI_PATH" apple record stop --machine cloud --caption "Flow" --text
```

- **Scratch `--out` rule:** `apple screenshot --out <path>` **without `--caption`** writes a scratch PNG and does NOT file a generic proof row. Add `--caption "<what>"` (or use `apple proof --caption` / bare `apple screenshot`) to file proof, or promote a scratch shot later with `daex proof attach <path> --caption "…"`.
- `screenshot --out` resolves relative to cwd; `frame --out` must stay inside the lane/build root.
- Agent input auto-starts a recording unless `--no-record` or `apple auto-record off` is set.

## 2. Why capture through `daex apple` (not `simctl`)

Never capture proof with `xcrun simctl io … screenshot` or `recordVideo`:
- `daex apple` files proof against the active lane and chat so it appears in the user's drawer. Raw `simctl` files have no owner.
- **External / removable drives:** macOS blocks Simulator's service from writing directly to external volumes ("Operation not permitted"). `daex apple` captures on internal disk and moves into the lane safely.

## 3. How a recording becomes a demo

Stopping converts the recording into a demo: still time cut, waits sped up, tap rings drawn, under 10 MB. Phones do not zoom unless you pass `record-start --zoom` or `daex proof step --focus x,y,w,h`. Mark beats with `daex proof step "<what happens next>"` (captions + player chapters). `record-stop` reports `durationMs`, `wallDurationMs`, and `idleCutMs`. Pass `--plain` for real-time timing/animation checks or when the user asks.
