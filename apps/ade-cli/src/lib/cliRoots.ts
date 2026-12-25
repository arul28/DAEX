import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathInside, pathsEqual } from "../../../desktop/src/main/services/shared/pathCompare";
import { ADE_DIR_NAMES, hasAdeDirIn, projectAdeDirHoldsState } from "../../../desktop/src/shared/adeDirNames";
import { gitOwnershipMessage, parseGitOwnershipError } from "../services/projects/gitOwnership";
import { findAdeManagedWorktreeRoot, findLinkedLaneWorktreeRoot, isAdeInstallHome, realpathIfExists } from "../services/projects/projectRoots";

// Which project and checkout a command runs in. Apart from `cli.ts` so the
// fast path answers the same without loading the full CLI.

/**
 * A `.daex`/`.ade` below a registered project marks a nested project only
 * when it holds a project's own state (its database). A repository can carry
 * a stray `.ade` folder (a tool's notes, a committed skill) in an app
 * subfolder; that folder is still the parent project's app.
 */
export function holdsNestedProjectState(folder: string): boolean {
  return ADE_DIR_NAMES.some((name) => projectAdeDirHoldsState(path.join(folder, name)));
}

/** The OS temp folder itself (`os.tmpdir()`, and `/tmp` on macOS and Linux), by real path. */
function isTempFolderRoot(dir: string): boolean {
  const temps = [os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"])];
  return temps.some((temp) => pathsEqual(realpathIfExists(temp), realpathIfExists(dir)));
}

/** The project and checkout a folder is in, or the folder itself outside both. */
export function findProjectRoots(startDir: string): {
  projectRoot: string;
  workspaceRoot: string;
} {
  const canonicalStart = realpathIfExists(startDir);
  const managedWorktree = findAdeManagedWorktreeRoot(canonicalStart);
  if (managedWorktree) return managedWorktree;
  // Checked before the walk up for `.ade`: a lane outside `.ade/worktrees/` has
  // its own `.ade` folder whenever the repository commits `.ade/ade.yaml`.
  const linkedLane = findLinkedLaneWorktreeRoot(canonicalStart);
  if (linkedLane) return linkedLane;

  let cursor = canonicalStart;
  // A `.ade` folder that holds no project (a tool's notes committed in an app
  // subfolder, as `apps/ios/.ade/`) is passed over for the project above it,
  // as the fast path's registry walk does, but never past a repository of its
  // own: an app inside a nested repository is that repository's.
  let stray: string | null = null;
  while (true) {
    // A repo under a Windows profile from WSL or under a DAEX Cloud Mac's `~/drive`
    // (which holds `~/drive/.ade` and `~/drive/.daex/{boot,env}.sh`) must not resolve there.
    // Nor the temp folder itself: a stray `.ade` there (a throwaway run) made all of it the project of an app in it.
    if (hasAdeDirIn(cursor) && !isAdeInstallHome(cursor) && !isTempFolderRoot(cursor)) {
      if (!holdsNestedProjectState(cursor) && !fs.existsSync(path.join(cursor, ".git"))) {
        stray ??= cursor;
      } else {
        return { projectRoot: cursor, workspaceRoot: cursor };
      }
    } else if (stray && fs.existsSync(path.join(cursor, ".git"))) {
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: startDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const gitRoot = git.status === 0 ? git.stdout.trim() : "";
  if (git.status !== 0) {
    // Git refuses folders that belong to another account; say so instead of
    // silently treating the cwd as the project. Trusting is the user's call.
    const ownership = parseGitOwnershipError(String(git.stderr ?? ""));
    if (ownership) process.stderr.write(`daex: ${gitOwnershipMessage(ownership)}\n`);
  }
  // The stray folder stands for its project only when no repository holds it.
  const realGitRoot = gitRoot ? realpathIfExists(path.resolve(gitRoot)) : null;
  if (stray && !(realGitRoot && isPathInside(stray, realGitRoot) && !pathsEqual(stray, realGitRoot))) {
    return { projectRoot: stray, workspaceRoot: stray };
  }
  const fallback = gitRoot ? path.resolve(gitRoot) : path.resolve(startDir);
  return { projectRoot: fallback, workspaceRoot: fallback };
}

/** The project and workspace a command runs in: its options, else the environment, else the shell's folder. */
export function resolveRoots(options: { projectRoot: string | null; workspaceRoot?: string | null }): {
  projectRoot: string;
  workspaceRoot: string;
} {
  // Both named: the shell's folder decides nothing, and it can be on a disk that never answers.
  if (options.projectRoot != null && options.workspaceRoot != null) {
    return { projectRoot: options.projectRoot, workspaceRoot: options.workspaceRoot };
  }
  const discovered = findProjectRoots(process.cwd());
  const projectFromEnv = process.env.ADE_PROJECT_ROOT?.trim()
    ? path.resolve(process.env.ADE_PROJECT_ROOT.trim())
    : null;
  const workspaceFromEnv = process.env.ADE_WORKSPACE_ROOT?.trim()
    ? path.resolve(process.env.ADE_WORKSPACE_ROOT.trim())
    : null;

  const projectRoot =
    options.projectRoot ?? projectFromEnv ?? discovered.projectRoot;
  const projectExplicitlyOverridden =
    options.projectRoot != null || projectFromEnv != null;
  // A lane terminal carries ADE_PROJECT_ROOT (the main checkout) but no
  // ADE_WORKSPACE_ROOT, while its cwd is the lane worktree. When the cwd is a
  // checkout of that same project, the cwd is the workspace: otherwise
  // `ade shell --machine` read the main checkout's commit and changes. A cwd
  // in another project never overrides the named one.
  const cwdIsSameProject = projectExplicitlyOverridden
    && pathsEqual(realpathIfExists(discovered.projectRoot), realpathIfExists(projectRoot));

  const workspaceRoot =
    options.workspaceRoot ??
    workspaceFromEnv ??
    (projectExplicitlyOverridden && !cwdIsSameProject ? projectRoot : discovered.workspaceRoot);

  return { projectRoot, workspaceRoot };
}
