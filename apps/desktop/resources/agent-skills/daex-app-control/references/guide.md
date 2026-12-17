# DAEX App Control — topic index

DAEX was called ADE (`ade …` still works; always invoke `"$DAEX_CLI_PATH"`, or `& "$env:DAEX_CLI_PATH"` in PowerShell). Not sure App Control is the right surface? See **daex-computer-use**. Read only the topic playbook you need (or `daex skill show daex-app-control references/<file>`):

| Topic | Playbook |
|---|---|
| `launch`, `connect`, `$DAEX_APP_CONTROL_DEBUG_FLAGS`, installed apps, windows/targets, `logs`/terminal, `show`, Mac Desktop claim, launching DAEX dev builds | `references/launch-and-lifecycle.md` |
| `observe` / `snapshot`, JSON element parsing, recycled-row `--handle` & covered-target checks, forms (`date`/`contenteditable`), `drag --path`, `inspect`/`select` | `references/targeting-and-safety.md` |
| Guarded `app-control batch` (1–32 steps / 64 drags), `observe --diff`, Reflex `app-control do`, `--fast`/`--no-observe`/`--session` | `references/batch-and-speed.md` |
| Scratch vs `proof`, `record start|status|stop`, demo conversion, CDP & restart troubleshooting | `references/proof-and-troubleshooting.md` |
