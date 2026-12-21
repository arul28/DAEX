# Sign-in, handoffs, isolated test profiles & user-browser attach

## 1. Sign-in with saved Passwords & 2FA

Never ask the person to paste a password in chat, and never copy or log credentials.

```bash
daex browser signin --tab <tab-id> --text
daex browser signin --tab <tab-id> --account me@example.com --text
daex code wait --site <host> --text                  # saved TOTP or next SMS code (when Messages connected)
```

- `signin` fills saved Passwords directly into the page — you never see the password. If no login is saved, DAEX shows a secure sign-in card in chat and waits (the person saves a login or chooses to type it themselves; if they type it, run `handoff`).
- On a 2FA code prompt, run `signin` again (fills saved TOTP), or `daex code wait --site <host>`. For email OTPs, open Gmail/Outlook in DAEX browser (already signed in) or use connected Gmail tools. Passkeys saved in DAEX work with Touch ID confirmation.
- **Creating an account (`signup`):** fill the email/username yourself, run `daex browser signup --tab <id> [--account <email>] --text` (DAEX generates a strong password, fills password + confirm, and saves to Passwords), then submit the form yourself.

## 2. Human handoffs, holds & certificates

Stop and hand off the exact tab for CAPTCHAs, HTTP/proxy auth, client certs, or manual sign-in:

```bash
daex browser handoff --tab <tab-id> --reason "Sign in to staging" --timeout 5m --text
```

- Raises "Needs you" (with phone alert) and shows an amber **Hand back** bar. `handoff` waits for hand-back by default (15 min; `--timeout` up to 2h; `--no-wait` returns immediately). Recording and network logging stop automatically on handoff — re-arm after hand-back if needed.
- On `handoff_active`: never retry, open another tab, or hand back yourself — use the default blocking `daex browser handoff` to wait (`daex ui wait` tracks tool holds, not browser handoffs).
- On `human_hold_active` (person clicked **Take over**): never retry or open another tab — block with zero tokens via:
  ```bash
  daex ui wait --text          # blocks until Take over ends; prints hand-back note
  daex ui holds --text         # inspect active holds
  ```
  Then **observe again** before acting.
- **Certificates:** Self-signed local HTTPS certs show `loadError.certificate` (host + fingerprint). Only the person can click **Trust and reload** — hand off with reason *"Trust the dev server's certificate"*, then retry. Never trust a public site's certificate error.

## 3. Isolated tabs for test accounts

Signing in as a test user in a normal tab signs the user out of that site (and every `localhost` port). Use an isolated tab instead — in-memory cookies/storage, detective icon in the Browser pane, wiped when its last tab closes:

```bash
daex browser open localhost:3000/login --profile owner --text
daex browser open localhost:3000/login --profile viewer --text
daex browser open localhost:3000/login --isolated --text       # profile "default"
```

- Profiles are scoped per chat; repeat `--profile <name>` or pass `--tab <id>` to keep using that sign-in (`sign-in:` prints which profile a tab uses).
- Close isolated tabs when done. Never use a headless or outside browser to get a separate sign-in.
- **Cloud lanes (no DAEX Desktop on that machine):** an isolated tab still opens in the DAEX browser where the user sits. If that computer does not answer, the command is refused and is **not** moved to the lane's screen the way a normal `open` is. The lane screen has its own browser, already apart from the user's sign-ins, so use it for a test account:
  ```bash
  daex screen open http://localhost:3000/login --text    # then daex screen observe / click / type
  ```
  It has one sign-in per lane, not one per `--profile`: for a second account there, sign out first.

## 4. User's own browser (`attach` / `detach` — only on request)

Use **only** when the person explicitly asks (*"look at the tab I have open"*, *"use my Chrome"*). Never attach on your own or to bypass DAEX browser sign-in.

```bash
daex browser attach --text                           # front tab of their browser
daex browser attach --tab "Stripe" --browser chrome --text   # chrome|edge|brave|arc|helium|chromium
daex browser detach --text
```

- Tell the person the exact machine and tab from `attached: <browser> on <machine>, tab "<title>" (<url>)`. If multiple tabs match, ask before passing `--tab`.
- If remote debugging is off, ask them to open the printed URL (e.g. `chrome://inspect/#remote-debugging`) and enable it.
- Supported while attached: `observe`, `click`, `fill`, `clear`, `type`, `key`, `scroll`, `hover`, `wait`, `open`, `reload`, `back`, `forward`, `screenshot`, `proof`, `trace` (prints `target: your <browser> on <machine>`). New tabs, handoff, recording, network, drag, and upload are DAEX-browser-only.
- Do only what they asked (real accounts) and run `daex browser detach` when done.
