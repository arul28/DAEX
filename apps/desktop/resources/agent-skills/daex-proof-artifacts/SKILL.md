---
name: daex-proof-artifacts
description: "Before capturing anything people see: proof, demo, screenshots, video, image in your answer, post or show off, test evidence, computer-use captures, DAEX proof drawer."
---

# DAEX proof and artifacts

Keep scratch checks out of the drawer and PRs. Always invoke `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`). When asked for evidence, capture **fresh** proof for the active lane and chat (still for state, video for behavior, before/after for visible fixes; internal changes may need neither). Never capture the user's real screen as a fallback, never include secrets, never substitute old/duplicate files, and never use `.ade/secrets` or bypass path checks.

## Golden Loop
1. **Stage & clear** — inspect a scratch frame; dismiss unrelated overlays, toasts, popups, promos, menus and consent bars using **hide/dismiss controls only** (never Accept, Upgrade, Start trial, Subscribe, Enable, Sign in, or Delete); frame the whole subject at readable phone size with data loaded.
2. **Capture or record with `--caption`** — `browser proof`, `app-control proof`, `screen proof`, `apple proof`/`apple screenshot --caption`, `android screenshot --caption`; Cloud uses `apple screenshot --machine cloud` and `apple record start/stop --machine cloud` (`apple record stop --machine cloud`). Script 3–6 demo beats with `daex proof step "<caption>"` (<= 60 chars).
3. **File & confirm** — pass a path inside the current lane workspace or an authorized OS temporary directory to `daex proof attach` (stage non-sensitive captures you created from outside folders into `.ade/tmp/` inside the lane first; never copy files from credential, secret, settings, or private agent-data folders to bypass import-root checks). A picture or video in `~/Desktop` attaches by its path too; logs, links, and folders with credentials or agent data do not. Keep secrets out of captures and paths. Verify the filing confirmation (`Attached 1 artifact …` for `proof attach`, `proof: filed` + `cite:` for `android screenshot --caption`, or the returned `cite:` / proof ID for other surfaces) AND confirm the row exists in `daex proof list --text`.
4. **Visually review** — run `daex proof review <id> --text` and open the image before citing; recapture anything clipped, unreadable, or cluttered.
5. **Cite & clean stale** — paste `cite:` on its own line under each claim (or `proof-compare` for before/after), run `daex proof list --text`, and `daex proof rm <id> --text` stale/replaced proof of this work.

```bash
daex proof attach "$TMPDIR/checkout.png" --caption "Checkout completes" --text
daex proof list --text
daex proof review <id> --text
daex proof rm <stale-id> --text
```

`PROOF_DUPLICATE` on a file **you freshly captured and already filed in this chat or lane**: run `daex proof attach <file> --caption "..." --reuse --text` to get its `cite:` line again. Never use `--reuse` for stale proof; another chat's proof stays refused.

```proof-compare
before: <artifact-id> Previous state
after: <artifact-id> Current state
caption: What changed
```

For PRs use `daex prs create` / `daex prs body` (or `daex proof publish --pr`). Repeat any older-video warning; disclose demo data or limitations.

## Read on demand (`references/`)

| Topic | File |
|---|---|
| Scratch vs showcase, 4-step screen-clearing checklist, framing, demo beats (`--focus`), per-surface capture table, `--plain` | `references/staging-and-capture.md` |
| Allowed import roots, confirming attachment, `proof review`, `PROOF_DUPLICATE`/provenance, chat citations, PR publishing, drawer cleanup | `references/filing-review-and-prs.md` |
