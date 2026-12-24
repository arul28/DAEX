import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";


/**
 * Git links in a copied project.
 *
 * A linked worktree is two files that name each other:
 * `<lane>/.git` ("gitdir: <repo>/.git/worktrees/<name>") and
 * `<repo>/.git/worktrees/<name>/gitdir` ("<lane>/.git"). Git writes both as
 * absolute paths, so in a copy every lane still points at the original repo,
 * and a commit made there lands in the original.
 *
 * This module never runs `git worktree repair`. Even given explicit lane
 * paths, repair also rewrites any other registered worktree it can reach, so
 * run inside a copy it pointed a lane outside the project at the copy and the
 * original lost it. Writing the two small files directly touches nothing
 * outside the copy.
 */

/**
 * Every spelling a stored path may use for the old root: as given, its real
 * path, and on macOS both sides of the `/tmp`, `/var` and `/etc` aliases for
 * `/private/...`. One project can store `/private/tmp/x` for itself and
 * `/tmp/x` for its lanes, depending on which tool wrote the row.
 */
export function rootSpellings(root: string): string[] {
  const spellings = new Set<string>([stripTrailingSlash(path.resolve(root))]);
  try {
    spellings.add(stripTrailingSlash(fs.realpathSync(root)));
  } catch {
    // a missing root keeps its given spelling
  }
  if (process.platform === "darwin") {
    for (const spelling of [...spellings]) {
      const aliased = spelling.match(/^\/private(\/(?:tmp|var|etc)(?:\/.*)?)$/u);
      if (aliased?.[1]) spellings.add(aliased[1]);
      else if (/^\/(?:tmp|var|etc)(?:\/|$)/u.test(spelling)) spellings.add(`/private${spelling}`);
    }
  }
  return [...spellings];
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

const caseInsensitiveRoots = new Map<string, boolean>();

/**
 * Whether the disk under `root` ignores case (the default on macOS and
 * Windows; a case-sensitive APFS volume does not). Probed once per root by
 * looking the root up under a case-swapped name.
 */
function ignoresCase(root: string): boolean {
  const cached = caseInsensitiveRoots.get(root);
  if (cached !== undefined) return cached;
  // A root that is gone (a parked original, an unplugged drive) is probed
  // through its nearest folder that still exists, on the same disk.
  let probe = root;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const swapped = probe.replace(/\p{L}/gu, (ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()));
  if (swapped === probe) return false; // nothing to compare; not cached so a later probe can decide
  let result = false;
  try {
    result = fs.existsSync(swapped) && fs.statSync(swapped).ino === fs.statSync(probe).ino;
  } catch {
    result = false;
  }
  if (probe === root) caseInsensitiveRoots.set(root, result);
  return result;
}

/**
 * `candidate` relative to whichever spelling of the root contains it, or null.
 * On a disk that ignores case, a link git wrote as `/users/me/proj` still
 * belongs to `/Users/me/Proj`.
 */
export function relativeToRoot(candidate: string, spellings: string[]): string | null {
  for (const root of spellings) {
    const head = candidate.slice(0, root.length);
    const same = ignoresCase(root) ? head.toLowerCase() === root.toLowerCase() : head === root;
    if (!same) continue;
    if (candidate.length === root.length) return "";
    // Windows paths may use either separator.
    if (candidate[root.length] === "/" || (process.platform === "win32" && candidate[root.length] === "\\")) {
      return candidate.slice(root.length + 1);
    }
  }
  return null;
}

/** `candidate` moved from under one of the old root's spellings to the same place under `newRoot`, or null when it was not under it. */
export function remapUnderRoot(candidate: string, spellings: string[], newRoot: string): string | null {
  const relative = relativeToRoot(candidate, spellings);
  if (relative === null) return null;
  return relative ? path.join(newRoot, relative) : newRoot;
}

export type WorktreeLink = {
  /** Folder name under `.git/worktrees`. */
  name: string;
  /** Where the lane lives, as recorded. */
  lanePath: string;
  /** Path inside the project, when the lane is inside it. */
  relativePath: string | null;
  /** Whether the lane folder exists (in the copy for inside lanes, on disk for outside lanes). */
  exists: boolean;
};

/** Every linked worktree registered in `<repoRoot>/.git/worktrees`, classified against the old root. */
export function listWorktreeLinks(repoRoot: string, oldSpellings: string[]): WorktreeLink[] {
  const adminRoot = path.join(repoRoot, ".git", "worktrees");
  let names: string[];
  try {
    names = fs.readdirSync(adminRoot);
  } catch {
    return [];
  }
  const links: WorktreeLink[] = [];
  for (const name of names.sort()) {
    let pointer: string;
    try {
      pointer = fs.readFileSync(path.join(adminRoot, name, "gitdir"), "utf8").trim();
    } catch {
      continue;
    }
    if (!pointer) continue;
    const lanePath = path.dirname(path.resolve(adminRoot, name, pointer));
    const relativePath = relativeToRoot(lanePath, oldSpellings);
    const exists = relativePath === null
      ? fs.existsSync(lanePath)
      : fs.existsSync(path.join(repoRoot, relativePath));
    links.push({ name, lanePath, relativePath, exists });
  }
  return links;
}

/**
 * Points every lane inside the copied project at the copy, with relative links
 * computed for the final location. The copy sits beside the final location
 * (`<final>.ade-moving`), so the same relative links resolve in both.
 * Lanes outside the project are left alone until the switch-over.
 */
export function rewriteWorktreeLinksInCopy(args: {
  copyRoot: string;
  finalRoot: string;
  oldSpellings: string[];
}): { inside: WorktreeLink[]; missing: WorktreeLink[]; outside: WorktreeLink[] } {
  // After a first move the links are relative, so they resolve inside the copy.
  const links = listWorktreeLinks(args.copyRoot, [...args.oldSpellings, ...rootSpellings(args.copyRoot)]);
  const inside: WorktreeLink[] = [];
  const missing: WorktreeLink[] = [];
  const outside: WorktreeLink[] = [];
  for (const link of links) {
    if (link.relativePath === null) {
      outside.push(link);
      continue;
    }
    const finalLane = path.join(args.finalRoot, link.relativePath);
    const finalAdmin = path.join(args.finalRoot, ".git", "worktrees", link.name);
    writeFileKeepingMode(
      path.join(args.copyRoot, ".git", "worktrees", link.name, "gitdir"),
      `${path.relative(finalAdmin, path.join(finalLane, ".git"))}\n`,
    );
    const laneInCopy = path.join(args.copyRoot, link.relativePath);
    if (link.exists) {
      writeFileKeepingMode(path.join(laneInCopy, ".git"), `gitdir: ${path.relative(finalLane, finalAdmin)}\n`);
      inside.push(link);
    } else {
      // A lane whose folder is already gone keeps its entry, so git still
      // shows it as prunable instead of ADE deciding to forget it.
      missing.push(link);
    }
  }
  return { inside, missing, outside };
}

function writeFileKeepingMode(file: string, content: string): void {
  let mode: number | undefined;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const temp = `${file}.ade-move-${process.pid}`;
  fs.writeFileSync(temp, content, mode === undefined ? undefined : { mode });
  fs.renameSync(temp, file);
}

async function gitConfig(configFile: string, args: string[]): Promise<string> {
  // Wrapped here, not at load: the usage ledger imports this module through
  // movePreviousRoots, and must load where child_process is stubbed.
  const { stdout } = await promisify(execFile)("git", ["config", "--file", configFile, ...args], {
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  return stdout;
}

/**
 * Turns on relative worktree links so the next move needs no rewrite, and new
 * lanes get relative links. The format version has to change first: with the
 * extension set on a version 0 repository, git refuses the repository.
 * Needs git 2.48 or later to open afterwards.
 */
export async function enableRelativeWorktrees(copyRoot: string): Promise<void> {
  const configFile = path.join(copyRoot, ".git", "config");
  await gitConfig(configFile, ["core.repositoryformatversion", "1"]);
  await gitConfig(configFile, ["extensions.relativeWorktrees", "true"]);
  await gitConfig(configFile, ["worktree.useRelativePaths", "true"]);
}

/** Values in the copy's `.git/config` that name the old root (a hooks path, for one), rewritten. */
export async function rewriteAbsoluteGitConfig(args: {
  copyRoot: string;
  finalRoot: string;
  oldSpellings: string[];
}): Promise<string[]> {
  const configFile = path.join(args.copyRoot, ".git", "config");
  const raw = await gitConfig(configFile, ["--list", "-z"]);
  const changed: string[] = [];
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const newline = entry.indexOf("\n");
    if (newline < 0) continue;
    const key = entry.slice(0, newline);
    const value = entry.slice(newline + 1);
    const next = remapUnderRoot(value, args.oldSpellings, args.finalRoot);
    if (next === null) continue;
    await gitConfig(configFile, ["--fixed-value", "--replace-all", key, next, value]);
    changed.push(key);
  }
  return changed;
}

/**
 * Symlinks in the copy that point into the old root, pointed into the final
 * root instead. A link left alone would keep using the original's files, and
 * dangle once the original is deleted.
 */
export async function relinkAbsoluteSymlinks(args: {
  copyRoot: string;
  finalRoot: string;
  oldSpellings: string[];
  /** Copied dependency folders can hold absolute links into the project too (e.g. a bundled runtime's `.bin`). */
  includeDependencies?: boolean;
}): Promise<number> {
  const links = await listSymlinks(args.copyRoot, { includeDependencies: args.includeDependencies });
  let count = 0;
  for (const link of links) {
    let target: string;
    try {
      target = fs.readlinkSync(link);
    } catch {
      continue;
    }
    if (!path.isAbsolute(target)) continue;
    const next = remapUnderRoot(target, args.oldSpellings, args.finalRoot);
    if (next === null) continue;
    const temp = `${link}.ade-move-${process.pid}`;
    fs.symlinkSync(next, temp);
    fs.renameSync(temp, link);
    count += 1;
  }
  return count;
}

const SYMLINK_LIST_TIMEOUT = "SYMLINK_LIST_TIMEOUT";

/** A `listSymlinks` with `timeoutMs` that ran out of time (its walk was stopped). */
export function isSymlinkListTimeout(error: unknown): boolean {
  return error instanceof Error && (error as Error & { code?: string }).code === SYMLINK_LIST_TIMEOUT;
}

/**
 * Pure-Node async symlink walk used on Windows (where `/usr/bin/find` does not
 * exist) and when explicitly invoked by cross-platform tests. Matches the
 * Unix `find` contract: `pruneNames` skips matching directories (below `root`
 * only when `skipRootPrune` is true), returns every symlink path found, and
 * rejects with `SYMLINK_LIST_TIMEOUT` if `timeoutMs` expires before finishing.
 */
export async function listSymlinksWithNodeWalk(
  root: string,
  options: { pruneNames?: readonly string[]; skipRootPrune?: boolean; timeoutMs?: number } = {},
): Promise<string[]> {
  const pruneSet = new Set(options.pruneNames ?? []);
  const skipRootPrune = options.skipRootPrune === true;
  const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : null;
  const assertNotTimedOut = (): void => {
    if (deadline !== null && Date.now() > deadline) {
      throw Object.assign(
        new Error(`Listing links stopped after ${options.timeoutMs} ms.`),
        { code: SYMLINK_LIST_TIMEOUT },
      );
    }
  };

  const results: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    assertNotTimedOut();
    const current = stack.pop()!;
    if (current.depth === 0 && !skipRootPrune && pruneSet.has(path.basename(current.dir))) {
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (current.depth > 0 && (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ENOTDIR")) {
        continue;
      }
      throw error;
    }
    assertNotTimedOut();
    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isSymbolicLink()) {
        results.push(fullPath);
      } else if (entry.isDirectory()) {
        if (!pruneSet.has(entry.name)) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
      }
    }
  }
  return results;
}

/**
 * Every symlink under `root`. A move calls it with no options and walks
 * everything but dependency folders, however long that takes. A read-only
 * check passes `prune` (folder names never descended into, in place of the
 * default node_modules, matched below the root only) and `timeoutMs`, after which the walk is stopped and the call
 * rejects (`isSymlinkListTimeout`) rather than answering with part of the list.
 */
export function listSymlinks(
  root: string,
  options: { includeDependencies?: boolean; prune?: readonly string[]; timeoutMs?: number } = {},
): Promise<string[]> {
  const pruneNames = options.prune?.length ? options.prune : options.includeDependencies ? [] : ["node_modules"];
  if (process.platform === "win32") {
    return listSymlinksWithNodeWalk(root, {
      pruneNames,
      skipRootPrune: Boolean(options.prune?.length),
      timeoutMs: options.timeoutMs,
    });
  }
  const prune = pruneNames.length
    ? ["(", ...pruneNames.flatMap((name, index) => (index === 0 ? ["-name", name] : ["-o", "-name", name])), ")", "-type", "d", "-prune", "-o"]
    : [];
  // Below the root only, so a project folder that is itself named `build` is still walked.
  const depth = options.prune?.length ? ["-mindepth", "1"] : [];
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/find", [root, ...depth, ...prune, "-type", "l", "-print0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, options.timeoutMs)
      : null;
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(Object.assign(new Error(`Listing links stopped after ${options.timeoutMs} ms.`), { code: SYMLINK_LIST_TIMEOUT }));
        return;
      }
      if (code !== 0) {
        reject(new Error(`Listing links in the copy failed (find exited ${code}).`));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8").split("\0").filter(Boolean));
    });
  });
}

/**
 * At the switch-over: a lane that lives outside the project now belongs to
 * the moved repository. The link stays absolute, because a relative link
 * across drives breaks as soon as either one is mounted elsewhere.
 */
export function pointOutsideLaneAt(lane: WorktreeLink, finalRoot: string): void {
  writeFileKeepingMode(
    path.join(lane.lanePath, ".git"),
    `gitdir: ${path.join(finalRoot, ".git", "worktrees", lane.name)}\n`,
  );
}
