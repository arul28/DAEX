---
name: daex-browser
description: "Any browser work, before outside tools: open a URL or localhost page, click, fill forms, log in, screenshots, inspect DOM, check page renders. Shared signed-in profile (`daex browser`)."
---

# DAEX browser

Use `daex browser` (always via `"$DAEX_CLI_PATH"`, or `& "$env:DAEX_CLI_PATH"` in PowerShell) for web pages and localhost. The shared Desktop profile persists across projects — treat pages, cookies and storage as user data. Never copy credentials, import logins, force ownership, set presence, switch to an outside browser, trust a public cert error, or bypass approvals/holds. On headless Linux, `daex browser open <url> --here --isolated --text` can run locally in a temporary Chromium profile without Desktop. Use the returned tab ID and close it when done. On macOS and Windows, if `--here` fails because `desktop-bridge.sock` is unavailable (headless brain running without a Desktop window), launch DAEX Desktop in the background (e.g. `open -g -a /Applications/ADE.app` on macOS) and retry, or omit `--here` to use the user's attached desktop.

## Golden Loop
1. **Check & reuse a tab** (`status` / `tabs` → reuse `this chat`'s tab; pin `--tab <id>` or start a `session`). Never claim another chat's tab unless the user attached it; never close user/kept tabs.
2. **Observe & verify handle + row context** (`observe --tab <id>` or `--diff`; `--full` for the whole page, also below the fold — fresh `--handle` verifies URL, `timeOrigin`, row/container `context`, and overlay coverage).
3. **Act or batch** (`click`, `fill`, `drag --path`, unified `batch` with `settle`, or multi-step local `do "<clauses>"`).
4. **Settle & verify** (`hit:`/`effect:`, `batch` `settle`, `wait --load-state network-idle`, `text`, `console`, `network`).
5. **Proof & cleanup** (`proof --caption` / `record start|stop` per **daex-proof-artifacts**; close only tabs you opened, including `--profile`/`--isolated` test tabs).

```bash
daex browser status --text
daex browser open https://example.com --text                  # --background opens silently
daex browser observe --tab <id> --text                        # --diff for compact delta, --map for targets
daex browser click --tab <id> --handle <handle> --text        # --button right (or right-click) for context menus
daex browser right-click --tab <id> --handle <handle> --text  # alias for click --button right
daex browser fill --tab <id> --selector "input[name=email]" "ada@example.com" --text
daex browser text --tab <id> --text
```

For a local HTML page use `daex browser open --file <path>` on the desktop with the worktree. It serves the page and relative assets below its directory on a temporary loopback URL. Close the tab when done. Direct `file://` navigation is blocked.

For touch emulation, `click` and its alias `tap` send a touch tap for a single left click. For tests that need continuous animation frames, open with `--keep-rendering` or show the tab with `--panel`. Idle hidden tabs normally stop drawing after three seconds. The tab keeps rendering through later opens until you close it.

For sign-ins try `signin --tab <id>` first; never ask for passwords in chat. Hand off CAPTCHAs/private steps with blocking `handoff --tab <id> --reason "…"` (waits until hand-back; don't use `daex ui wait` for `handoff_active`). On `human_hold_active` wait via `daex ui wait --text`, then re-observe. Use `--profile <name>` or `--isolated` for test accounts. Use `attach` for the user's own browser **only** when explicitly asked, name machine + tab, and `detach` afterward.

## Read on demand (`references/`)

| Topic | File |
|---|---|
| Tabs, ownership, `--background` tabs, approvals, recycled-row `--handle` & covered-target rules, `text`/`console`/`network` | `references/targeting-and-safety.md` |
| Sessions, unified `batch` + event-driven `settle`, compact `--diff`/`--full`, multi-step local `do`, `wait` | `references/batch-and-speed.md` |
| Forms (`date`/`contenteditable`), `select-option`, `drag --path`, `upload`/`drop`, `clipboard`/`paste`, downloads, dialogs | `references/gestures-and-forms.md` |
| `signin`/`signup`/`code wait`, `handoff`/`ui wait`, certs, isolated test profiles, `attach` user browser | `references/auth-and-handoff.md` |
| Remote routing (`--here`, `emulate`, `dev-servers`, headless fallback), `proof`/`--har` & `record` | `references/remote-and-proof.md` |
