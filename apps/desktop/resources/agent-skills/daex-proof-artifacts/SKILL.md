---
name: daex-proof-artifacts
description: "Before capturing anything people see: proof, demo, screenshots, video, image in your answer, post or show off, test evidence, computer-use captures, DAEX proof drawer."
---

# DAEX proof and artifacts

Keep scratch checks out of the drawer and PRs. When asked for evidence, capture fresh proof for the active lane and chat. Show visible fixes before and after. Use a still for state and a video for behavior. Internal changes may need neither. Never capture the user's real screen as a fallback.

## Stage and capture

1. Inspect a scratch frame. Keep the subject, remove unrelated overlays, menus, notices and distractions using dismiss controls only. Never accept, subscribe, upgrade, enable, delete, sign in, change settings or start a trial to clear a screen. For consent on test sites choose least sharing. Leave live choices to the user. Crop or disclose unavoidable clutter. Recheck before every capture.
2. Frame the whole subject at readable phone size. Start with data loaded. No secrets, keys, tokens, passwords or private messages. State when using demo data.
3. Use `daex browser proof`, `daex app-control proof` or `daex screen proof` with `--caption "…"`. Use `apple screenshot` or `android screenshot` on devices. Cloud uses `apple screenshot --machine cloud`. Follow each surface skill.
4. For a demo use `record start --caption "…"` and `record stop` or mobile `record-start` and `record-stop`. Cloud uses `apple record start --machine cloud` and `apple record stop --machine cloud`. Script 3–6 beats and mark each with `daex proof step "<caption>"` (up to 60 characters). Verify the final state, stop and redo mistakes. Check the proof ID and report errors.

## File and verify

```bash
daex proof attach <file> --text
daex proof list --text
daex proof review <id> --text
```

Attach only unfiled evidence. Use a permitted project, worktree or temp path. Never use `.ade/secrets` or bypass path checks. Read the attachment confirmation, verify the correct lane and chat and find the row in the list. Check every still and video by opening the review image. Recapture failed, misleading or unreadable results. Never substitute old files or bypass duplicate detection. Repeat any older-video warning.

Paste the returned `cite:` line on its own beneath each claim. Explain limitations. Compare paired pictures with

```proof-compare
before: <artifact-id> Previous state
after: <artifact-id> Current state
caption: What changed
```

Before replying, list again. Remove failed, stale or replaced proof of this work only with `daex proof rm <id> --text`. Use `daex prs create` or `daex prs body` for PRs. Read `references/guide.md` for review criteria, allowed roots, imports, retention, recording options and PR publishing.
