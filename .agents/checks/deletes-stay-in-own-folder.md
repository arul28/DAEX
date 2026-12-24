---
files:
  - "apps/desktop/src/main/**/*.ts"
  - "apps/ade-cli/src/**/*.ts"
  - "!**/*.test.ts"
  - "!apps/ade-cli/src/test/**"
---

# Automatic deletes stay in the project's own folders

A delete that DAEX runs on its own (lane delete, reset, reclaim, a failed create
or restore, a cleanup, a sweep, a cache prune) must remove only files that are
really in the project's own folder and only the Git worktree record it means.
People link `node_modules`, `worktrees`, `.daex`/`.ade` or a cache folder to
another disk or to another project. A delete that follows such a link empties
someone's real files, and a Git record dropped by mistake makes the lane list
forget a lane. Neither can be undone.

Flag new or changed code that does any of the following:

1. **Runs `git worktree prune`.** It drops the record of every worktree whose
   folder is missing right now (a lane on an unplugged drive, a folder being
   moved), and the reconcile then takes those lanes off the list. Drop the
   record of the one path instead: `git worktree remove --force <path>` once
   its folder is gone, as `dropGoneWorktreeRecord` in `laneService.ts` and
   `dropCopyRecord` in `remoteWorkCopyService.ts` do. `gitLongPaths.ts` only
   mentions `prune` in a comment.
2. **Hands a folder that still exists to `git worktree remove` on Windows.**
   Git for Windows follows a junction inside it (a linked `node_modules`) and
   empties the folder behind it. Use `removeWorktreeCheckout`, or move the
   folder aside with `moveLaneFolderAsideWhenReleased` and drop the record
   after, or guard the call so Git only gets the path once the folder is gone
   (`if (fs.existsSync(target)) ...` before the call). A call that runs only
   on other platforms (`process.platform !== "win32"`) is fine.
3. **Empties or removes a folder below the project or its data folder without
   `isAtOwnPlace(projectRoot, folder)` first** (from
   `apps/desktop/src/shared/adeDirNames.ts`). This covers recursive
   `fs.rmSync`/`fs.promises.rm`, `removeTreeOffProcess`,
   `removeWorktreeDirectoryWithRecovery`, `removeWorktreeCheckout` (it keeps
   Git out of links inside the checkout, not out of a linked parent), and loops
   that `readdir` a folder and delete what they find. `isAtOwnPlace` is false
   when any folder between the project root and the target is a link that
   leads elsewhere, so the cleanup skips it. Checking only the target itself
   (`lstat(...).isSymbolicLink()`) or only its direct children is not enough:
   a linked parent such as `worktrees` still leads somewhere else.
   `isAtOwnPlace` is also false for a folder that is gone, so code that only
   drops the Git record of a missing folder (rule 1) does not need it.

Not in scope: deleting a single file DAEX just wrote, temp folders under
`os.tmpdir()` that the same code created, and deletes the person asked for on
a path they chose (those already go through the lane delete checks).

## Example

Incorrect: a sweep that trusts the path because it is built from the project
root.

```ts
export function pruneKeptChatFiles(layout: KeptChatLayout, keep: (id: string) => boolean): number {
  for (const entry of fs.readdirSync(keptRoot(layout), { withFileTypes: true })) {
    if (!keep(entry.name)) fs.rmSync(path.join(keptRoot(layout), entry.name), { recursive: true, force: true });
  }
  // ...
}
```

Correct (`apps/desktop/src/main/services/chat/deletedChatFiles.ts`):

```ts
export function pruneKeptChatFiles(layout: KeptChatLayout & Pick<AdeLayoutPaths, "projectRoot">, ...): number {
  if (!isAtOwnPlace(layout.projectRoot, keptRoot(layout))) return 0;
  // ...
}
```

Incorrect: clearing stale lane records.

```ts
await runGit(["worktree", "prune"], { cwd: projectRoot });
await runGit(["worktree", "remove", "--force", lane.path], { cwd: projectRoot }); // folder still there
```

Correct: drop only the record of a folder that is gone, and remove a checkout
that is still there only when it is really below the project, without letting
Git walk into its links.

```ts
if (!fs.existsSync(lane.path)) {
  await dropGoneWorktreeRecord(lane.path);
} else if (isAtOwnPlace(projectRoot, lane.path)) {
  await removeWorktreeCheckout(lane.path, projectRoot);
}
```
