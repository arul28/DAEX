# Human handoffs, holds, permission prompts & showing the screen

## 1. Handing off private or interactive steps (`ui handoff`)

Never ask for passwords, 2FA secrets, or personal approvals in chat. When a step belongs to the person (password, CAPTCHA, hardware key, OS permission prompt), hand over the open tool directly:

```bash
"$DAEX_CLI_PATH" ui handoff screen --reason "Approve the Screen Recording prompt" --text
"$DAEX_CLI_PATH" ui handoff apple --reason "Sign in with your Apple ID" --timeout 20m --text
"$DAEX_CLI_PATH" ui handoff android --reason "Solve the CAPTCHA" --text
"$DAEX_CLI_PATH" ui handoff browser --reason "Sign in to staging" --text   # same as daex browser handoff
```

- Raises "Needs you" (with phone alert) and posts a **Take over** card in chat.
- Waits for hand-back by default (15 min; `--timeout` up to 2h) and prints the person's note. Pass `--no-wait` only if doing unrelated work (wait later with `daex ui wait --text`).
- Withdraw an unused handoff with `daex ui cancel-handoff`. **Never hand a tool back yourself** — only the person can.
- Only hand off a tool that is already open (handing off an unopened screen/device is refused).

## 2. When the person takes control (`human_hold_active`)

The person can click **Take over** on any tool (Desktop, Web, Phone). DAEX then refuses all agent input on that tool with `human_hold_active` (or `MAC_DESKTOP_USER_HAS_CONTROL` on a lane screen) across every provider:
- Screen, simulator, and emulator holds pause all chats in the lane; browser holds pause only this chat.
- **Never retry and never switch routes** (no raw `xcrun`, `adb`, `osascript`, or another browser).
- Block cleanly with zero token cost:
  ```bash
  "$DAEX_CLI_PATH" ui wait --text
  ```
- When they hand back, **observe again before acting** — the screen may have changed.

## 3. macOS permission prompts & Cloud Mac grants

- **Local Mac:** A macOS privacy prompt (Accessibility, Screen Recording, camera, microphone, files) can open on the hidden lane display. Warn the user before opening an app likely to ask. If one appears, show the screen and ask clearly:
  ```bash
  daex screen show --text
  daex chat ask "<App> is requesting <permission> on the lane screen." --session "$DAEX_CHAT_SESSION_ID"
  ```
- **DAEX Cloud Mac (`cloudMac: true` in `screen status --json`):** the primary display belongs to the lane and streams live to the viewer. Pre-grant macOS privacy permissions *before* launching the app so system dialogs don't block it:
  ```bash
  nomac-permit <bundleId> camera microphone   # or: nomac-permit <bundleId> all
  ```

## 4. Showing the screen to the user (`screen show`)

```bash
daex screen show --text              # Tools pane (same as: daex ui show mac-desktop)
daex screen show --floating --text   # Floating card (same as: daex ui show floating-mac-desktop)
```

`show` does not start the screen (run `screen start` first). Read the real outcome:
- `shown` — visible to the user now.
- `held` — desktop window has this project open, but the chat isn't frontmost/visible yet (tell the user).
- `no_desktop` (exit 1) — no desktop window open; never claim you opened it.
