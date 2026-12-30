---
name: daex-app-control
description: "Run/drive local Electron or desktop app (`daex app-control`): launch/attach renderer, read logs, answer terminal prompts, click/type, record video, file proof, show user, screenshot-backed DOM/source context."
---

# DAEX App Control

Drive Electron apps through their CDP renderer in the background (no cursor, no focus stealing). Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`). One session per lane; leave chat and lane implicit. Never drive another lane, use `--headless`, type secrets/answer personal prompts, start/repair a brain, install a service, or run `npm install` for DAEX errors.

For Mac app work, put `--mac-app` on launch and each follow-up, before any `--`, to use the saved Mac. If the person names a Mac, use `--machine "Mac Studio"` when it matches one trusted Mac. Keep the selected computer for later commands and helpers. Follow **daex-computer-use** `references/other-machines.md` for ambiguity, Ask me and required approvals. A default grants no desktop access.

## Golden Loop
1. **Check, launch or connect** (`status` → reuse existing session, else `launch` or `connect --cdp-port`). Use `--force` only to replace your own lane's session intentionally.
2. **Observe & verify handle + row context** (`observe --text` / `--diff` / `snapshot --text` — fresh handles verify URL, `timeOrigin`, row/container `context`, and overlay coverage; newest 3 observations kept).
3. **Act or batch** (`click`, `right-click`, `fill`, `drag --path`, unified `batch` with `settle`, or multi-step local `do "<clauses>"`).
4. **Settle & verify** (`hit:`/`effect:`, `batch` `settle`, `wait --text-match` / `--load-state network-idle`, `logs`, `trace`) — report only verified changes.
5. **Proof & cleanup** (`proof --caption` / `record start|stop` per **daex-proof-artifacts**; save needed work before `stop`).

```bash
daex app-control status --text
daex app-control launch --command "npm run dev" --text
daex app-control observe --text                       # --diff for compact delta, --map for targets
daex app-control click --handle <handle> --text
daex app-control fill --selector "#name" --value "Ada" --text
daex app-control wait --text-match "Saved" --text
```

Use `logs` for terminal output, `terminal write --data "y" --submit` for ordinary prompts, and `show` (`--floating`) to display the app. Respect holds (`human_hold_active` → `daex ui wait --text`). `screenshot --out shot.png` is scratch; dismiss distractions only with controls that hide them before `proof` or `record start`. `stop` kills a launched process tree or detaches a connected app. To offload a heavy local Electron app to a borrowed DAEX Cloud runner while keeping the agent local, use `daex devices use app@cloud [--os linux|mac] [--size ...]` or `--machine cloud` (only when the person asks or tags `@DAEX Cloud`; if the local machine is busy, offer in the chat first — see **daex-cloud**).

## Read on demand (`references/`)

| Topic | File |
|---|---|
| `launch`, `connect`, debug flags, installed apps, windows/targets, `logs`/terminal, `show`, DAEX dev builds | `references/launch-and-lifecycle.md` |
| `observe`/`snapshot`, recycled-row `--handle` & covered-target safety, forms (`date`/`contenteditable`), `drag --path`, `inspect`/`select` | `references/targeting-and-safety.md` |
| Unified `batch` + event-driven `settle`, compact `--diff`/`--full`, multi-step local `do`, `--fast`/`--session` | `references/batch-and-speed.md` |
| `proof`, `record start|status|stop` (demo videos & `--plain`), CDP & restart troubleshooting | `references/proof-and-troubleshooting.md` |
