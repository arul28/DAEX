# Staging, screen-clearing & per-surface capture (`daex proof`)

## 1. Scratch vs showcase

- **Scratch:** captures for your own inspection (`observe`, `browser screenshot`, `screen screenshot`, `app-control screenshot`, `apple frame`, `android frame`, or mobile `screenshot --out <path>` without `--caption`). Keep out of the drawer and off PRs.
- **Showcase:** what a person sees in your reply or PR — quality bar: clean enough to post publicly as-is.
  - Visible fix → before + after (`proof-compare`).
  - Moving flow (drag, animation, filter, retry) → short demo video.
  - Static state → still capture. Internal/tiny change → may need neither.

## 2. Clear the screen (4 steps before EVERY capture)

The capture command takes everything on screen and removes nothing for you:
1. **Look:** take a scratch screenshot/observation and spot every non-subject item — banners, toasts, notifications, cookie/consent bars, "what's new"/tip/survey/onboarding popups, promo/upgrade/trial cards (including inline cards), chat/help popups, leftover hover menus/tooltips, dev overlays, inspectors, and unrelated windows/panels.
2. **Dismiss safely:** close each item **only** with hide/dismiss controls (`×`, Close, Dismiss, Got it, Not now, Maybe later, Skip, Escape, or empty-space click). **Never** click Accept, Upgrade, Start trial, Subscribe, Enable, Sign in, Take the tour, Delete, or change settings.
   - Cookie bar with no close button: on localhost/staging pick least-sharing ("Reject all", "Necessary only"); on a live signed-in site leave the choice to the user.
   - A small unclosable launcher button may stay; anything else unclosable → crop out or disclose in caption.
3. **Keep the subject:** if the claim IS about a toast, banner, or dialog, keep that one and clear everything else.
4. **Recheck & frame:** look again (toasts/popups reappear on timers), size window >= 1280 px wide at 2× scale (collapse sidebars, zoom so text reads at phone size, zero huge empty margins), start signed-in with data loaded, zero secrets (tokens, keys, passwords, private messages). State when using demo data.

## 3. Per-surface capture & recording commands

For Apple, reuse the selected computer and follow `daex apple plan preview --text`, launch and verify the screen with `apple snapshot` on the exact target (stop on blank/wrong app), keep `--machine` / `--slot` flags, and review that capture's own artifact ID.

```bash
# Mac iOS Simulator (note: `--out <path>` without `--caption` is scratch!)
daex apple proof --caption "Onboarding shows new step" --text
daex apple screenshot --caption "Onboarding shows new step" --text
daex apple record-start --text
# ... run the flow + `daex proof step "<beat>"`, verify final state ...
daex apple record-stop --keep --text

# DAEX Cloud iPhone
daex apple screenshot --machine cloud --caption "Onboarding shows new step" --text
daex apple record start --machine cloud --text
# ... run the flow + `daex proof step "<beat>"`, verify final state ...
daex apple record stop --machine cloud --caption "Onboarding flow" --text

# Android Emulator (`--out <path>` without `--caption` is scratch!)
daex android screenshot --caption "Checkout screen" --text
daex android record-start --label "Checkout flow" --text
# ... run the flow + `daex proof step "<beat>"`, verify final state ...
daex android record-stop --text

# Lane Desktop (`daex screen`)
daex screen proof --caption "Preferences shows new key" --text
daex screen record start --caption "Note saved in TextEdit" --text
# ... run the flow + `daex proof step "<beat>"`, verify final state ...
daex screen record stop --text

# App Control (`daex app-control`)
daex app-control proof --caption "Settings saved" --text
daex app-control record start --caption "Settings save API key" --text
# ... run the flow + `daex proof step "<beat>"`, verify final state ...
daex app-control record stop --text

# DAEX Browser (`daex browser`)
daex browser proof --tab <id> --caption "Verified" --text          # or --browser-session <id>
daex browser record start --tab <id> --caption "Checkout flow" --text
# ... run the flow + `daex proof step "<beat>"`, verify final state ...
daex browser record stop --tab <id> --text

# Direct lane display capture (refuses user's real screen unless explicitly requested with --real-screen)
daex proof capture --caption "Checkout visible" --text
daex proof record --seconds 20 --caption "Retry recovers" --text
```

## 4. Scripting demos & `--plain`

- **Script 3–6 beats:** before each beat run `daex proof step "<what happens>"` (<= 60 chars, user-facing action like *"Fold it. The app follows."*, not *"Click button 3"*). Add `--focus x,y,w,h` (normalized frame fractions) to hold camera zoom on a small region.
- **Record only the flow:** set up first, start, run beats, verify final state, stop. Mistakes → redo, don't carry on. Auto-stops at 5 min or 2 min idle.
- **Demo post-processing:** stopping trims still stretches, speeds waits, draws pointer/tap rings, zooms on desktop/web (phones only with `--zoom` or `--focus`), and caps under 10 MB (GitHub PR limit). Use `--plain` only when asked or for gameplay/animation timing checks.
