# DAEX browser — topic index

DAEX was called ADE (`ade …` still works; always invoke `"$DAEX_CLI_PATH"`, or `& "$env:DAEX_CLI_PATH"` in PowerShell). For native apps, Electron apps, or simulators see **daex-computer-use**. Read only the topic playbook you need (or `daex skill show daex-browser references/<file>`):

| Topic | Playbook |
|---|---|
| Tab ownership & lifecycle, `--background` / hidden-tab rules, approvals, recycled-row `--handle` & covered-target errors, `text` / `console` / `find` / `network` | `references/targeting-and-safety.md` |
| `session start`, guarded `browser batch`, `observe --diff`, Reflex `browser do`, `wait` & `--fast` | `references/batch-and-speed.md` |
| Form inputs (`date`/`time`/`color`, `contenteditable`), `select-option`, `drag --path`, `upload` (`--selector`/`--trigger`), `drop`, `clipboard`/`paste`, downloads, JS dialogs | `references/gestures-and-forms.md` |
| `signin` / `signup` / `code wait`, `handoff` / `ui wait` / `human_hold_active`, self-signed certs, `--profile` / `--isolated` test accounts, `attach` user browser | `references/auth-and-handoff.md` |
| Remote lanes & user computer routing, `--here`, narrow-pane `emulate`, `dev-servers`, headless screen fallback, `proof` (`--har`) & recording | `references/remote-and-proof.md` |
