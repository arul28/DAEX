# Filing, review, provenance, chat citations & PRs (`daex proof`)

## 1. Allowed import roots & caller directory

`daex proof attach <file> --caption "…" --text` imports any file from:
- Project root, lane worktree, `.ade/artifacts`, `.ade/cache`, `.ade/tmp`
- OS temp dir (`$TMPDIR` on macOS/Linux; `%TEMP%` / `$env:TEMP` on Windows), POSIX `/tmp` (`/private/tmp`), and `~/.agent-browser`

From anywhere else on this computer (`~/Desktop`, `/Volumes/Dev/scratch`) it takes only a real picture or video (PNG, JPEG, WebP, GIF, HEIC, AVIF, MP4, MOV, WebM, up to 512 MiB), judged by its contents, and copies it in. A log or archive, a link, a network share, and a folder with credentials or agent data (`.ssh`, `.env*`, `.ade`, `.daex`, `.claude`, …) are refused. `proof ingest` and `proof attach --machine` take only the folders above. `.ade/secrets` is always denied (checked after symlink resolution).

- You don't need to `cd` into the lane worktree (`DAEX_WORKSPACE_ROOT` / `DAEX_LANE_ID` resolve it). For an app outside your lane (e.g. `/tmp/x/my-app`), pass `--project-root` to `daex apple proof` from your chat; if a shell has no lane, save with `--no-proof --out /tmp/shot.png` and `daex proof attach` from your lane's chat.

## 2. Attach, confirm & visually review

Never report proof filed without reading the confirmation AND seeing the row:

```bash
daex proof attach "$TMPDIR/checkout.png" --caption "Checkout completes" --text
daex proof list --text                                # verify lane/chat owner + row exists
daex proof review <id> --text                         # prints picture or video contact sheet
daex proof review <id> --from 12 --to 18 --text       # zoom into a specific video window
```

- Success ends with `Attached 1 artifact to lane <id> / chat <id> (<title>)` and a `cite:` line above it (exit 0). Any `failed` line exits non-zero — fix immediately.
- **Open the image printed by `proof review <id>` and inspect it yourself.** If any clutter from staging remains, or the subject is clipped/tiny/wrong, recapture and delete the old artifact with `daex proof rm <id> --text`. (Filed artifacts live in the project root's shared `.ade/artifacts` or `.daex/artifacts`, not inside the lane worktree.)
- Artifacts worth filing: UI screenshots/videos, browser/App Control/mobile captures, or test output/log bundles when visual proof isn't appropriate.

## 3. Freshness & provenance

- **Duplicate refusal (`PROOF_DUPLICATE`):** attaching bytes already filed (e.g. a renamed copy of an older recording) is refused. Record fresh proof or report the recording failure — never work around it.
- **Citing the same file again (`--reuse`):** `daex proof attach <file> --caption "..." --reuse --text` exits 0 with the existing `cite:` line instead of `PROOF_DUPLICATE`. Use it only to re-cite the same freshly captured file you already filed in this chat or lane. Never use it to pass off stale proof as new. Duplicates of another chat's or lane's proof you are not authorized to read stay refused.
- **Older-video warning:** attaching an MP4/MOV created before the current request files with `warning: This video was recorded at …, before this request.` Always repeat that warning to the user.
- **Provenance:** fresh, unchanged DAEX captures keep DAEX's capture/recorder label; anything else is labeled *"attached by the agent"*.

## 4. Citing in chat & publishing on PRs

The user reads your answer, not the drawer. Paste each `cite:` line **on its own line** (never inside a sentence or bullet — mobile renders citations only on standalone lines) directly under the claim it proves:

```
![Preferences shows the new key](ade-proof://3f2c9a41-…)
```

For before/after, always use one `proof-compare` block (never two loose pictures):

````
```proof-compare
before: <artifact-id> The old sidebar
after: <artifact-id> The new sidebar
caption: The rows now use the lane color.
```
````

- Copy artifact IDs verbatim from `cite:` (a missing ID renders `"DAEX has no proof with the id …"`).
- With `--json`, `cite` is always one string (the first item, or null when there is no picture or video to cite) and `cites` is always the list of all of them, also for a reused or duplicate file.
- Caption what each item shows, add honest caveats (demo data, partial state, unchecked step), and prefer DAEX captures over self-composed files.
- **PRs:** cite proof in the PR body and publish via `daex prs create` or `daex prs body` (they upload the artifacts; see **daex-pr-workflows**). Only proof captured after the PR body is final goes in a comment via `daex proof publish --pr <num|url> <id> …` (`--replace` to update).

## 5. Keep the drawer clean

Before your final reply, run `daex proof list --text` and remove failed, superseded, or pre-edit proof **of this work only** (never delete another task's proof):

```bash
daex proof rm <id> --text
```
