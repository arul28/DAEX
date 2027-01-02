# Waiting, frame-ring `settle`, and zero-token `watch`

Never use `sleep` to wait for UI updates. Use `screen wait` to block on a label or `screen settle` to block on visual quiet so your step finishes the moment the screen is ready (and recordings end crisply). All four verbs (`wait`, `settle`, `watch`, `watches`/`unwatch`) work identically across **macOS, Windows, and Linux** lane screens via the native 64×64 FNV-1a tile frame ring with monotonic `frameSeq`.

## 1. Wait for a label (`screen wait`)

```bash
daex screen wait --label "Saved" --timeout 8000 --text
daex screen wait --window 42 --gone "Saving" --text
```

Use after `open`, clicks, or form submits when you know the label or window title that will appear.
Use the window ID from `screen windows` when another window could show the same text.
This applies to waits in `screen batch --window` too. An incomplete or empty read cannot confirm `--gone`.

## 2. Wait for visual quiet (`screen settle`)

Backed by the native frame ring (no video stored, no polling loop):

```bash
daex screen settle --quiet-ms 500 --timeout-ms 10000 --text
daex screen settle --quiet-ms 400 --ignore-oscillating --text   # ignore blinking carets / spinners
```

- **`--quiet-ms` (alias `--require-settled-ms`):** continuous quiet duration before returning.
- **`--timeout-ms` (alias `--timeout`):** maximum wait before timing out.
- **`--ignore-oscillating`:** ignores repeating small animations (loading spinners, blinking carets).
- Use `settle` after heavy transitions, redraws, or animations before `observe`, `screenshot`, or `proof`. Also usable directly inside `screen batch` as `{"action":"settle","quietMs":400,"timeoutMs":10000,"ignoreOscillating":true}`.

## 3. Background frame-ring watches (`screen watch` / `watches` / `unwatch`)

Registers a low-cost background watch (returns immediately — does **not** block your command and watch fires do **not** yet wake a chat autonomously). For blocking until text appears or the screen quiets, use `screen wait` or `screen settle` above. While the screen is still, only lightweight idle tile checks run — no accessibility walk executes until pixels change inside your target region.

```bash
# Watch for text matching a regex after the screen settles
daex screen watch --pattern "Build succeeded|Done" --require-settled-ms 400 --ttl-ms 300000 --text

# Scope to one app, window title, or pixel region (x,y,width,height)
daex screen watch \
  --app "com.apple.Preview" \
  --window-title "Export.*" \
  --pattern "Saved" \
  --region 0,0,1280,800 \
  --debounce-ms 250 \
  --cooldown-ms 5000 \
  --max-fires 1 \
  --text

# Inspect and remove active watches
daex screen watches --text
daex screen unwatch <watch-id> --text
```

### Flags & limits
- **Predicates:** `--pattern` (aliases `--text-regex`, `--text`, `--label`), `--app` (`--bundle-id`), `--window-title`, `--region x,y,width,height`.
- **Timing:** `--debounce-ms` (default 250 ms), `--require-settled-ms` (`--quiet-ms`), `--cooldown-ms` (default 5 s), `--max-fires` (default 1), `--ttl-ms` (`--timeout-ms`, default 30 min, max 24 h).
- **Regex guard:** max 256 chars (`imsu`); catastrophic nested quantifiers/back-references are refused, and slow patterns abort (`pattern_too_slow`).
- **Safety:** up to 16 watches per lane; watch reads run in the background without expiring your current element handles or extending idle power-off timers.
