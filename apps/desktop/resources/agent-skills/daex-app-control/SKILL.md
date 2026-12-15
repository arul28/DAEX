---
name: daex-app-control
description: "Run/drive local Electron or desktop app (`daex app-control`): launch/attach renderer, read logs, answer terminal prompts, click/type, record video, file proof, show user, screenshot-backed DOM/source context."
---

# DAEX App Control

Drive Electron through its renderer in the background. Use `"$DAEX_CLI_PATH"` for `daex`. One session per lane. Leave chat and lane implicit. Never drive another lane, use `--headless`, start or repair a brain, install a service or run npm install for DAEX errors. Retry an old CLI through the launched path and report persistent failures.

```bash
daex app-control status --text
daex app-control launch --command "npm run dev" --text
daex app-control observe --text
# daex app-control do "<goal>" — see references/guide.md
# Guarded batch and observe --diff in references/guide.md
daex app-control click --handle <handle> --text
daex app-control fill --selector "#name" --value "Ada" --text
daex app-control wait --text-match "Saved" --text
```

Reuse an existing session. Launch only if needed or `connect --cdp-port <port>` to an authorized running app. Only replace your own session intentionally with `--force`. Launch normally reuses its terminal. Check `windows` and `targets` before switching.

`observe --text` includes compact interactive elements. `snapshot --text` gives the outline. Add `--screenshot` for pixels, `--map` for numbered targets or `observe --no-dom` for just the picture. Use handles, `--text-match`, `--test-id` or `--selector`. Try `right-click`, `hover`, `clear`, `type`, `scroll`, `wait --load-state network-idle` and `trace`. Read hit, effect and resulting state after each step. Report only verified changes.

Use `logs` for terminal output, `terminal write --data "…" --submit` for ordinary prompts and `show` to display the session. Never type secrets or answer a personal prompt. Respect holds and wait for the person. See `references/guide.md` for debug flags, installed apps, terminal signals, source context, window placement, DAEX development builds and troubleshooting.

Use `screenshot --out shot.png` for scratch. For people read **daex-proof-artifacts** first. Dismiss distractions without accepting, upgrading, starting a trial or deleting. Use `proof --caption "…"` or `record start --caption "…"`, `record status`, verify the final screen and `record stop`. Check the resulting proof. Report failures and never substitute an older file.

Save needed work before `daex app-control stop --text`. This ends a launched process tree or detaches from a connected app. Leave other people's apps alone.
