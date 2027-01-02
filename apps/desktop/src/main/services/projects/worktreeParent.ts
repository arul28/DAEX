import fs from "node:fs";
import path from "node:path";
import type { WorktreeParentRef } from "../../../shared/types";
import {
  findAdeManagedWorktreeRoot,
  findLinkedLaneWorktreeRoot,
  gitCommonDirOf,
  linkedWorktreeParentRoot,
  parseGitDirPointer,
  readGitDirPointer,
  readLinkedWorktreeParentRoot,
  realpathIfExists,
} from "../../../../../ade-cli/src/services/projects/projectRoots";
import { pathsEqual } from "../shared/pathCompare";

export { gitCommonDirOf, readLinkedWorktreeParentRoot };

const MAX_GIT_DIR_POINTER_BYTES = 64 * 1024;

export async function resolveGitMetadataDirectoryAsync(projectRoot: string): Promise<string | null> {
  try {
    const gitPath = path.join(projectRoot, ".git");
    const stat = await fs.promises.stat(gitPath);
    return stat.isDirectory() ? gitPath
      : stat.isFile() && stat.size > 0 && stat.size <= MAX_GIT_DIR_POINTER_BYTES
        ? parseGitDirPointer(await fs.promises.readFile(gitPath, "utf8"), projectRoot)
        : null;
  } catch {
    return null;
  }
}

export function resolveGitMetadataDirectory(projectRoot: string): string | null {
  try {
    const gitPath = path.join(projectRoot, ".git");
    const stat = fs.statSync(gitPath);
    if (stat.isDirectory()) return gitPath;
    if (!stat.isFile()) return null;
    return readGitDirPointer(projectRoot);
  } catch {
    return null;
  }
}

/**
 * The linked worktrees Git records for the repository at `projectRoot` that
 * belong to this ADE project, read from `<common>/worktrees/<name>/gitdir` (the
 * path of that checkout's `.git` file) without spawning git. The shared Git
 * directory is used, not the project's own, so a project that is itself a
 * linked worktree (or a checkout of a bare repository) still finds its lanes. Lanes are not only
 * under `.ade/worktrees/`: a sibling `repo-worktrees/feature` checkout is a
 * lane too. Missing folders are left out, and so is a worktree opened as an ADE
 * project of its own — the same rule the CLI uses to pick a checkout's project.
 */
export function listLinkedLaneWorktreeRoots(projectRoot: string): string[] {
  const commonGitDir = gitCommonDirOf(projectRoot);
  if (!commonGitDir) return [];
  const project = realpathIfExists(projectRoot);
  const adminRoot = path.join(commonGitDir, "worktrees");
  let names: string[];
  try {
    names = fs.readdirSync(adminRoot);
  } catch {
    return [];
  }
  const roots: string[] = [];
  for (const name of names) {
    try {
      const pointer = fs.readFileSync(path.join(adminRoot, name, "gitdir"), "utf8").trim();
      if (!pointer) continue;
      const worktreeRoot = path.dirname(path.resolve(adminRoot, name, pointer));
      if (!fs.statSync(worktreeRoot).isDirectory() || pathsEqual(realpathIfExists(worktreeRoot), project)) continue;
      const owner = findLinkedLaneWorktreeRoot(worktreeRoot);
      if (owner && pathsEqual(owner.projectRoot, project)) roots.push(worktreeRoot);
    } catch {
      // pruned or unreadable entry
    }
  }
  return roots;
}

/**
 * The main checkout of a Git worktree, for a label and to tell a worktree from
 * a clone. It may not be there: its drive is not plugged in, or its path is
 * Windows' (`Q:\app`) while this is WSL. `missing` says so.
 */
export function resolveWorktreeParentRef(worktreeRoot: string): WorktreeParentRef | null {
  const managedWorktree = findAdeManagedWorktreeRoot(worktreeRoot);
  if (managedWorktree) {
    return {
      rootPath: managedWorktree.projectRoot,
      displayName: path.basename(managedWorktree.projectRoot),
    };
  }

  const parentRoot = linkedWorktreeParentRoot(worktreeRoot);
  if (!parentRoot) return null;
  // Another OS's path is not looked for: here it would read as a relative one.
  if (!path.isAbsolute(parentRoot)) return { rootPath: parentRoot, displayName: path.win32.basename(parentRoot), missing: true };
  let missing = false;
  try {
    if (!fs.statSync(parentRoot).isDirectory()) return null;
  } catch (error) {
    // Not there now: the folder is still its worktree, never a checkout of its own.
    const { code } = error as NodeJS.ErrnoException;
    missing = code === "ENOENT" || code === "ENOTDIR";
  }

  // Canonicalize the same way projectPathInspector's toParentInfo does, so a
  // repo under a symlinked directory resolves to the identical rootPath in both
  // paths — the badge label and the inspection-driven merge/open gate compare
  // these strings, and a mismatch produces wrong labels and broken equality.
  const resolvedParentRoot = realpathIfExists(parentRoot);
  return {
    rootPath: resolvedParentRoot,
    displayName: path.basename(resolvedParentRoot),
    ...(missing ? { missing: true } : {}),
  };
}
