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

/**
 * `git -C <cwd> <args>`'s answer as a real path; null when git says the folder
 * is in no repository; undefined when git could not answer (missing, timed
 * out, refused), which the caller treats as "could not check", never as "no".
 */
export type AppleGitRead = (cwd: string, gitArgs: string[]) => Promise<string | null | undefined>;

/**
 * A network path (`\\host\share\app`, `//host/share`). Checked before any
 * disk access: reading one can start an SMB sign-in that sends this
 * computer's credentials to another machine. `\\?\C:\…` (Windows'
 * long-path spelling of a local drive) is not one.
 */
export function isNetworkPath(value: string): boolean {
  return /^[\\/]{2}/.test(value) && !/^[\\/]{2}[?.][\\/][A-Za-z]:[\\/]/.test(value);
}

export function appleNetworkPathRefusal(value: string): string {
  return `${value} is a network path; copy the app to this computer's disk first.`;
}

/** Git in English, so its "not a git repository" reads the same on a localized install. */
export const APPLE_GIT_ENV: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", LANGUAGE: "C" };

/** Git's own "this folder is in no repository" (exit 128), as opposed to git failing to answer. */
export function isNotAGitRepository(output: string): boolean {
  return /not a git repository/i.test(output);
}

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
/**
 * A DAEX project's own data: its database, or a committed `ade.yaml`. Not any
 * `.ade` or `.daex` folder: a standalone app gets `.daex/skills` from
 * `expo skills` and `.ade/cache` from a build, and must stay usable.
 */
function isProjectDataDir(cursor: string): boolean {
  return [".ade", ".daex"].some((name) => ["ade.db", "ade.yaml"].some((file) => fs.existsSync(path.join(cursor, name, file))));
}

export function findEnclosingDaexProject(dir: string): string | null {
  const shared = new Set([os.tmpdir(), "/tmp", "/private/tmp", "/var/tmp", os.homedir()]
    .flatMap((root) => [pathKey(path.resolve(root)), pathKey(realOf(root))]));
  // A machine's own DAEX folder (its project list) or a DAEX Cloud computer's
  // `~/drive/.daex` scripts, as `isAdeInstallHome` reads them: not a project.
  const installHome = (cursor: string): boolean =>
    [".ade", ".daex"].some((name) => fs.existsSync(path.join(cursor, name, "projects.json")))
    || (!fs.existsSync(path.join(cursor, ".git"))
      && fs.existsSync(path.join(cursor, ".daex", "boot.sh")) && fs.existsSync(path.join(cursor, ".daex", "env.sh")));
  for (let cursor = realOf(dir); ; cursor = path.dirname(cursor)) {
    if (!shared.has(pathKey(cursor)) && isProjectDataDir(cursor) && !installHome(cursor)) {
      return cursor;
    }
    if (path.dirname(cursor) === cursor) return null;
  }
}

/**
 * The DAEX lane worktree a folder is in, when it is one of any project's
 * lanes: a git linked worktree (its `.git` is a file naming the main
 * repository) under a `.ade/worktrees` or `.daex/worktrees` folder, or whose
 * main checkout is a DAEX project. Read from disk only, so it holds whether or
 * not this brain has the project registered. `mainCheckout` is that project's
 * own folder, the one a chat elsewhere may name instead.
 */
export function findDaexLaneWorktree(dir: string): { worktree: string; mainCheckout: string } | null {
  for (let cursor = realOf(dir); ; cursor = path.dirname(cursor)) {
    const dotGit = path.join(cursor, ".git");
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(dotGit);
    } catch {
      stat = null;
    }
    // A repository (or a plain worktree) inside a lane does not end the walk:
    // the lane may enclose it.
    if (stat?.isFile()) {
      let gitdir: string | null = null;
      try {
        gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1]?.trim() ?? null;
      } catch {
        gitdir = null;
      }
      // `<main>/.git/worktrees/<name>`: the main checkout is two folders above `worktrees`.
      const resolvedGitdir = gitdir ? path.resolve(cursor, gitdir) : null;
      const parts = resolvedGitdir ? resolvedGitdir.split(/[\\/]/) : [];
      const at = parts.lastIndexOf("worktrees");
      const mainCheckout = at >= 2 && parts[at - 1] === ".git" ? realOf(parts.slice(0, at - 1).join(path.sep) || path.sep) : null;
      const segments = cursor.split(/[\\/]/);
      const nestedLane = segments.some((part, index) => (part === ".ade" || part === ".daex") && segments[index + 1] === "worktrees");
      if (mainCheckout && (nestedLane || isProjectDataDir(mainCheckout))) return { worktree: cursor, mainCheckout };
    }
    if (path.dirname(cursor) === cursor) return null;
  }
}

/**
 * A path inside an app folder that reaches into DAEX's own data (`.ade` or
 * `.daex`, where lanes nest): an app's `--path` or `.ipa` never lives there,
 * and a lane there is another chat's work.
 */
export function entersDaexData(relative: string): boolean {
  return relative.split(/[\\/]/).some((part) => part === ".ade" || part === ".daex");
}

const defaultGitRead: AppleGitRead = (cwd, gitArgs) => new Promise((resolve) => {
  execFile("git", ["-C", cwd, ...gitArgs], { timeout: 5_000, windowsHide: true, env: APPLE_GIT_ENV }, (error, stdout, stderr) => {
    if (error) {
      resolve(isNotAGitRepository(`${String(stderr)} ${error.message}`) ? null : undefined);
      return;
    }
    const value = String(stdout).trim();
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
}): Promise<{ path: string; insideLane: boolean; repoTop: string | null }> {
  const { requested } = input;
  const gitRead = input.gitRead ?? defaultGitRead;
  const refuse = (message: string): never => {
    throw new AdeExpectedError(message, "user");
  };
  if (isNetworkPath(requested)) refuse(appleNetworkPathRefusal(requested));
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
  // Fail closed: a folder git could not be asked about may be another lane's worktree.
  if (realTop === undefined || realCommon === undefined || projectCommon === undefined) {
    refuse(`Couldn't check whether ${requested} belongs to another lane (git did not answer); try again.`);
  }
  /** Same folder, by the platform's case rules (Windows and macOS fold case). */
  const same = (left: string | null | undefined, right: string | null | undefined): boolean =>
    Boolean(left && right && pathKey(left) === pathKey(right));
  if (input.laneRoot) {
    const laneReal = realOf(input.laneRoot);
    // Inside the lane, and in the lane's own worktree (not a sibling nested under the primary checkout).
    if (exactlyInside(real, laneReal) && (realTop === null || realTop === laneReal)) return { path: real, insideLane: true, repoTop: realTop ?? null };
  }
  if (same(realCommon, projectCommon)) {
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
  if (realTop && !same(realTop, real) && input.mode === "write") {
    refuse(`${requested} is inside another git repository (${realTop}); name that repository's top folder, or run this from its own ${BRAND.NAME} project.`);
  }
  // Another DAEX project's lane is another chat's work in progress. Its main
  // checkout is the person's own app (they registered it): usable, so adding
  // a folder as a project never takes a route away.
  const otherLane = findDaexLaneWorktree(real);
  if (otherLane) {
    refuse(`${requested} is a lane of another ${BRAND.NAME} project, where another chat works. Name that project's own folder instead: --project-root ${otherLane.mainCheckout}`);
  }
  const otherProject = findEnclosingDaexProject(real);
  if (otherProject && path.relative(otherProject, real).split(path.sep).some((part) => part === ".ade" || part === ".daex")) {
    refuse(`${requested} is inside ${BRAND.NAME}'s own data for ${otherProject}; name the app's folder: --project-root ${otherProject}`);
  }
  return { path: real, insideLane: false, repoTop: realTop ?? null };
}
