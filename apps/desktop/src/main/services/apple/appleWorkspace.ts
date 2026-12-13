import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AdeExpectedError } from "../../../shared/expectedError";
import { BRAND } from "../../../shared/brand";
import { isPathInside, pathKey } from "../shared/pathCompare";
import { isForeignUncPath, resolveWithinAllowedRoots } from "../shared/utils";

/** The refusal for a path that leaves the lane's worktree. */
export const APPLE_WORKSPACE_ESCAPE_MESSAGE = "Path escapes the workspace root.";

/** Resolve from the trusted worktree, never the runtime process's cwd. */
export function appleWorkspacePath(root: string, input: string, kind: "directory" | "file" = "directory"): string {
  const refusal = APPLE_WORKSPACE_ESCAPE_MESSAGE;
  if (!input.trim()) throw new AdeExpectedError("Specify a path.", "user");
  if (isForeignUncPath(root, input) || (/^[a-z]:/i.test(input) && !path.isAbsolute(input))
    || (process.platform !== "win32" && input.includes("\\"))) {
    throw new AdeExpectedError(refusal, "user");
  }
  const resolved = resolveWithinAllowedRoots([root], input, refusal);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new AdeExpectedError(`No such ${kind}: ${input}`, "user");
  }
  if (kind === "directory" ? !stat.isDirectory() : !stat.isFile()) {
    throw new AdeExpectedError(`Expected a ${kind}: ${input}`, "user");
  }
  return resolved;
}

export async function applePlanWorkspace(
  host: { projectRoot: string | null; resolveLaneRoot?: (laneId: string) => Promise<string | null> },
  laneId: string | null,
): Promise<string> {
  const root = laneId ? await host.resolveLaneRoot?.(laneId) : host.projectRoot;
  if (!root?.trim()) throw new AdeExpectedError(laneId ? `Lane not found: ${laneId}` : "No project folder.", "user");
  return root;
}

/** `git -C <cwd> <args>`'s first line as a real path, or null when git says no. */
export type AppleGitRead = (cwd: string, gitArgs: string[]) => Promise<string | null>;

function realOf(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * The DAEX project a folder is in: the nearest folder at or above it with a
 * `.ade` or `.daex` folder. The temp roots and the home folder never count:
 * an older DAEX registered `/private/tmp` itself as a project when a command
 * ran there, and its leftover `.daex` must not make every app under `/tmp`
 * "another project" (nor `~/.daex`, the install's own folder).
 */
export function findEnclosingDaexProject(dir: string): string | null {
  const shared = new Set([os.tmpdir(), "/tmp", "/private/tmp", "/var/tmp", os.homedir()]
    .flatMap((root) => [pathKey(path.resolve(root)), pathKey(realOf(root))]));
  for (let cursor = realOf(dir); ; cursor = path.dirname(cursor)) {
    if (!shared.has(pathKey(cursor)) && (fs.existsSync(path.join(cursor, ".ade")) || fs.existsSync(path.join(cursor, ".daex")))) {
      return cursor;
    }
    if (path.dirname(cursor) === cursor) return null;
  }
}

const defaultGitRead: AppleGitRead = (cwd, gitArgs) => new Promise((resolve) => {
  execFile("git", ["-C", cwd, ...gitArgs], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
    const value = error ? "" : String(stdout).trim();
    resolve(value ? realOf(path.resolve(cwd, value)) : null);
  });
});

/**
 * The one rule for an Apple or Expo folder named outside the caller's lane
 * worktree (`--project-root /tmp/x/my-app`, `expo skills <dir>`, a plan run
 * from the app's own folder).
 *
 * A person's own app folder is a normal case: `expo init` makes one wherever
 * they ask. What stays refused is everything that belongs to someone else on
 * this machine: another lane's worktree (nested under the project or attached
 * elsewhere), the primary checkout, another git worktree of this project's
 * repository, another DAEX project, a filesystem root and the home folder (too
 * broad to be "the app"). The folder must exist and is used by its real path,
 * so a symlink into another lane is judged where it lands.
 *
 * `mode: "write"` (skills sync writes files into the folder) also refuses a
 * subfolder of an unrelated repository: name that repository's top instead.
 * A read or a preview (`mode: "read"`) may use the subfolder.
 *
 * Who may call this is the caller's decision: the service only applies it to
 * a person's own calls and to agents the brain marked as on this computer
 * (`localCaller`), never to a chat on another machine or an outside AI app.
 */
export async function resolveAppleNamedFolder(input: {
  requested: string;
  /** The caller's own lane worktree, when it has one. */
  laneRoot: string | null;
  /** The DAEX project's primary checkout. */
  projectRoot: string;
  mode?: "read" | "write";
  gitRead?: AppleGitRead;
}): Promise<{ path: string; insideLane: boolean }> {
  const { requested } = input;
  const gitRead = input.gitRead ?? defaultGitRead;
  const refuse = (message: string): never => {
    throw new AdeExpectedError(message, "user");
  };
  if (!path.isAbsolute(requested)) refuse(`${requested} is not an absolute folder path.`);
  let real: string;
  try {
    real = fs.realpathSync.native(path.resolve(requested));
  } catch {
    return refuse(`Folder ${requested} does not exist.`);
  }
  // Later steps trim paths: a real path they would change could land somewhere else.
  if (real !== real.trim()) refuse(`${requested} resolves to a folder name with leading or trailing spaces; rename it.`);
  if (!fs.statSync(real).isDirectory()) refuse(`${requested} is not a folder.`);
  /** Exact, case-sensitive containment of two real paths (a case-sensitive volume may hold `Feature` and `feature`). */
  const exactlyInside = (candidate: string, parent: string): boolean =>
    candidate === parent || candidate.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`);
  const [realTop, realCommon, projectCommon] = await Promise.all([
    gitRead(real, ["rev-parse", "--show-toplevel"]),
    gitRead(real, ["rev-parse", "--git-common-dir"]),
    gitRead(input.projectRoot, ["rev-parse", "--git-common-dir"]),
  ]);
  if (input.laneRoot) {
    const laneReal = realOf(input.laneRoot);
    // Inside the lane, and in the lane's own worktree (not a sibling nested under the primary checkout).
    if (exactlyInside(real, laneReal) && (realTop === null || realTop === laneReal)) return { path: real, insideLane: true };
  }
  if (realCommon && projectCommon && realCommon === projectCommon) {
    refuse(`${requested} is a worktree of this ${BRAND.NAME} project's repository but not your lane's; an agent uses only its own lane or a folder outside the project.`);
  }
  const projectReal = realOf(input.projectRoot);
  if (isPathInside(real, projectReal) || isPathInside(projectReal, real)) {
    refuse(`${requested} is inside this ${BRAND.NAME} project but not your lane's worktree; an agent uses only its own lane or a folder outside the project.`);
  }
  if (real === path.parse(real).root || isPathInside(realOf(os.homedir()), real)) {
    refuse(`${requested} is too broad: name the app's own folder.`);
  }
  // A standalone folder is its own repository's top (or no repository at all),
  // and not another DAEX project: those belong to other chats and projects.
  if (realTop !== null && realTop !== real && input.mode === "write") {
    refuse(`${requested} is inside another git repository (${realTop}); name that repository's top folder, or run this from its own ${BRAND.NAME} project.`);
  }
  const otherProject = findEnclosingDaexProject(real);
  if (otherProject) {
    refuse(`${requested} is in another ${BRAND.NAME} project (${otherProject}); run this from a chat in that project.`);
  }
  return { path: real, insideLane: false };
}
