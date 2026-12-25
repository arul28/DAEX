import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nonAsarFs } from "../shared/nonAsarFs";
import { isPathInside, pathKey, pathsEqual } from "../shared/pathCompare";

/**
 * Dependency tree safety scanner and recursive integrity manifest.
 *
 * 1. `scanDepTreeSafety`: before cloning a dependency directory (e.g.
 *    `node_modules`, `.venv`) from a source checkout into a hot spare, verifies
 *    it contains no absolute symlinks (or escaping relative symlinks) pointing
 *    into the source checkout and no virtualenv `#!` shebangs hardcoded to the
 *    source checkout path. Unsafe directories are skipped so a lane can never
 *    mutate the base checkout.
 *
 * 2. `buildDepTreeManifest` / `verifyDepTreeManifest`: builds and verifies a
 *    100% recursive integrity snapshot of every file, directory, and symlink
 *    inside preserved dependency roots (`size`, `mtimeNs`, `ctimeNs`, `mode`,
 *    `ino`, and symlink target). Used during background lane recycling to prove
 *    no dependency file was added, removed, edited (even same-size with
 *    preserved mtime), chmod'd, atomically replaced, or retargeted.
 */

export type DepTreeSafetyResult =
  | { safe: true }
  | {
      safe: false;
      reason:
        | "source-missing"
        | "source-is-symlink"
        | "absolute-symlink-into-source"
        | "relative-symlink-escapes-to-source"
        | "venv-shebang-into-source"
        | "walk-error";
      offendingPath: string;
      detail: string;
    };

export type DepTreeDirEntry = readonly ["d", string, number];
export type DepTreeFileEntry = readonly ["f", string, string, string, string, number, string];
export type DepTreeSymlinkEntry = readonly ["l", string, string, string, string, number, string];
export type DepTreeManifestEntry = DepTreeDirEntry | DepTreeFileEntry | DepTreeSymlinkEntry;

export type DepTreeManifest = {
  version: 1;
  /** Relative POSIX paths of preserved dependency roots inside the worktree. */
  roots: string[];
  /** SHA-256 hex hashes of lockfiles relevant to `roots` at manifest build time. */
  lockfileHashes: Record<string, string>;
  /** Sorted manifest entries for all files, directories, and symlinks under `roots`. */
  entries: DepTreeManifestEntry[];
};

export type DepTreeVerifyResult =
  | {
      ok: true;
      checkedEntries: number;
      durationMs: number;
    }
  | {
      ok: false;
      reason:
        | "invalid-manifest"
        | "root-missing"
        | "root-not-directory"
        | "missing-entry"
        | "unexpected-entry"
        | "entry-mismatch"
        | "walk-error";
      path?: string;
      detail: string;
      durationMs: number;
    };

const WALK_CONCURRENCY = 64;
const SHEBANG_PROBE_BYTES = 512;

export const KNOWN_LOCKFILE_NAMES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;

function toPosixRelative(relPath: string): string {
  return relPath.split(path.sep).join("/");
}

/**
 * `depRoot` as a plain path below a worktree, or null when it isn't one. A colon
 * makes it a drive or an NTFS stream on Windows, so no path with one is taken.
 */
export function normalizeDepRootRelPath(depRoot: string): string | null {
  const trimmed = depRoot.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed || /[\0:]/.test(trimmed)) return null;
  const parts = trimmed.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return null;
  }
  return parts.join("/");
}

function pathIsInsideRoot(candidate: string, root: string): boolean {
  return pathsEqual(candidate, root) || isPathInside(candidate, root);
}

function safeRealpathSync(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Resolve symlinks along `targetPath`, falling back to the nearest existing
 * ancestor when the final leaf does not exist yet so dangling symlinks through
 * an outside alias into `sourceRoot` are still detected.
 */
function resolveRealpathOrNearestAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingTail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const realBase = fs.realpathSync.native(cursor);
      return missingTail.length === 0 ? realBase : path.join(realBase, ...missingTail.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  shouldStop?: () => boolean,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      if (shouldStop?.()) return;
      const idx = cursor++;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}

function looksLikeVenvDirName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".venv" || lower === "venv" || lower === ".virtualenv" || lower === "virtualenv";
}

function lineReferencesSourceRoot(text: string, sourceRootVariants: string[]): boolean {
  const isWin = process.platform === "win32";
  const normalizedText = isWin ? text.replace(/\\/g, "/").toLowerCase() : text;
  for (const variant of sourceRootVariants) {
    if (variant && normalizedText.includes(variant)) return true;
  }
  return false;
}

async function readHeadBytes(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await nonAsarFs.promises.open(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/**
 * Inspect `dirPath` before cloning it from `sourceRoot` into a hot spare.
 * Fails closed on any symlink pointing into `sourceRoot`, any escaping relative
 * symlink into `sourceRoot`, or any virtualenv `#!` shebang / `pyvenv.cfg`
 * referencing `sourceRoot`.
 */
export async function scanDepTreeSafety(dirPath: string, sourceRoot: string): Promise<DepTreeSafetyResult> {
  const absDir = path.resolve(dirPath);
  const absSource = path.resolve(sourceRoot);
  const realDir = safeRealpathSync(absDir);
  const realSource = safeRealpathSync(absSource);

  let rootStat: fs.Stats;
  try {
    rootStat = await nonAsarFs.promises.lstat(absDir);
  } catch (error) {
    return {
      safe: false,
      reason: "source-missing",
      offendingPath: absDir,
      detail: `Dependency directory cannot be inspected: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (rootStat.isSymbolicLink()) {
    return {
      safe: false,
      reason: "source-is-symlink",
      offendingPath: absDir,
      detail: "Dependency root itself is a symbolic link.",
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      safe: false,
      reason: "source-missing",
      offendingPath: absDir,
      detail: "Dependency root is not a directory.",
    };
  }

  const isWin = process.platform === "win32";
  const sourceRootVariants = Array.from(
    new Set(
      [absSource, realSource, absDir, realDir].map((v) =>
        isWin ? v.replace(/\\/g, "/").toLowerCase() : v,
      ),
    ),
  );

  let violation: DepTreeSafetyResult | null = null;
  const queue: Array<{ dir: string; inVenvBin: boolean; inVenvRoot: boolean }> = [
    {
      dir: absDir,
      inVenvBin: false,
      inVenvRoot: looksLikeVenvDirName(path.basename(absDir)) || fs.existsSync(path.join(absDir, "pyvenv.cfg")),
    },
  ];

  while (queue.length > 0 && !violation) {
    const batch = queue.splice(0, WALK_CONCURRENCY);
    await runPool(
      batch,
      WALK_CONCURRENCY,
      async ({ dir, inVenvBin, inVenvRoot }) => {
        if (violation) return;
        let dirents: fs.Dirent[];
        try {
          dirents = await nonAsarFs.promises.readdir(dir, { withFileTypes: true });
        } catch (error) {
          violation ??= {
            safe: false,
            reason: "walk-error",
            offendingPath: dir,
            detail: `Failed reading directory: ${error instanceof Error ? error.message : String(error)}`,
          };
          return;
        }

        const dirHasPyvenvCfg = inVenvRoot || dirents.some((d) => d.name === "pyvenv.cfg");

        for (const entry of dirents) {
          if (violation) return;
          const fullPath = path.join(dir, entry.name);

          if (entry.isSymbolicLink()) {
            let linkTarget: string;
            try {
              linkTarget = await nonAsarFs.promises.readlink(fullPath);
            } catch (error) {
              violation ??= {
                safe: false,
                reason: "walk-error",
                offendingPath: fullPath,
                detail: `Failed reading symlink: ${error instanceof Error ? error.message : String(error)}`,
              };
              return;
            }
            if (path.isAbsolute(linkTarget)) {
              const targetReal = resolveRealpathOrNearestAncestor(linkTarget);
              if (
                pathIsInsideRoot(linkTarget, absSource) ||
                pathIsInsideRoot(linkTarget, realSource) ||
                pathIsInsideRoot(targetReal, absSource) ||
                pathIsInsideRoot(targetReal, realSource)
              ) {
                violation ??= {
                  safe: false,
                  reason: "absolute-symlink-into-source",
                  offendingPath: fullPath,
                  detail: `Absolute symlink targets source tree: ${linkTarget}`,
                };
                return;
              }
            } else {
              const resolvedTarget = path.resolve(dir, linkTarget);
              const resolvedReal = resolveRealpathOrNearestAncestor(resolvedTarget);
              const staysInDepDir =
                (pathIsInsideRoot(resolvedTarget, absDir) || pathIsInsideRoot(resolvedTarget, realDir)) &&
                (pathIsInsideRoot(resolvedReal, absDir) || pathIsInsideRoot(resolvedReal, realDir));
              if (
                !staysInDepDir &&
                (pathIsInsideRoot(resolvedTarget, absSource) ||
                  pathIsInsideRoot(resolvedTarget, realSource) ||
                  pathIsInsideRoot(resolvedReal, absSource) ||
                  pathIsInsideRoot(resolvedReal, realSource))
              ) {
                violation ??= {
                  safe: false,
                  reason: "relative-symlink-escapes-to-source",
                  offendingPath: fullPath,
                  detail: `Relative symlink escapes dependency root into source tree: ${linkTarget}`,
                };
                return;
              }
            }
            continue;
          }

          if (entry.isDirectory()) {
            const childNameLower = entry.name.toLowerCase();
            const childInVenvRoot = looksLikeVenvDirName(entry.name);
            const childInVenvBin =
              dirHasPyvenvCfg && (childNameLower === "bin" || childNameLower === "scripts");
            queue.push({ dir: fullPath, inVenvBin: childInVenvBin, inVenvRoot: childInVenvRoot });
            continue;
          }

          if (entry.isFile() && (inVenvBin || (dirHasPyvenvCfg && entry.name === "pyvenv.cfg"))) {
            const head = await readHeadBytes(fullPath, SHEBANG_PROBE_BYTES);
            if (!head) continue;
            const text = head.toString("utf8");
            if (entry.name === "pyvenv.cfg") {
              if (lineReferencesSourceRoot(text, sourceRootVariants)) {
                violation ??= {
                  safe: false,
                  reason: "venv-shebang-into-source",
                  offendingPath: fullPath,
                  detail: "pyvenv.cfg references source checkout path.",
                };
                return;
              }
            } else if (text.startsWith("#!")) {
              const nl = text.indexOf("\n");
              const firstLine = nl === -1 ? text : text.slice(0, nl);
              if (lineReferencesSourceRoot(firstLine, sourceRootVariants)) {
                violation ??= {
                  safe: false,
                  reason: "venv-shebang-into-source",
                  offendingPath: fullPath,
                  detail: `Virtualenv script shebang references source checkout: ${firstLine.trim()}`,
                };
                return;
              }
            }
          }
        }
      },
      () => violation !== null,
    );
  }

  return violation ?? { safe: true };
}

/**
 * Compute SHA-256 hashes of lockfiles relevant to the worktree root and each
 * dependency root's parent directory.
 */
export async function computeLockfileHashes(
  worktreeRoot: string,
  depRoots: string[],
): Promise<Record<string, string>> {
  const dirsToCheck = new Set<string>([""]);
  for (const rawRoot of depRoots) {
    const norm = normalizeDepRootRelPath(rawRoot);
    if (!norm) continue;
    const parent = path.posix.dirname(norm);
    dirsToCheck.add(parent === "." ? "" : parent);
  }

  const candidateRelPaths: string[] = [];
  for (const relDir of dirsToCheck) {
    for (const fileName of KNOWN_LOCKFILE_NAMES) {
      candidateRelPaths.push(relDir ? `${relDir}/${fileName}` : fileName);
    }
  }
  candidateRelPaths.sort();

  const hashes: Record<string, string> = {};
  for (const relPath of candidateRelPaths) {
    const fullPath = path.join(worktreeRoot, ...relPath.split("/"));
    try {
      const stat = await nonAsarFs.promises.lstat(fullPath);
      if (!stat.isFile()) continue;
      const content = await nonAsarFs.promises.readFile(fullPath);
      hashes[relPath] = createHash("sha256").update(content).digest("hex");
    } catch {
      // Lockfile not present at this location.
    }
  }
  return hashes;
}

async function walkDepRootEntries(
  worktreeRoot: string,
  depRootRel: string,
): Promise<DepTreeManifestEntry[]> {
  const rootFullPath = path.join(worktreeRoot, ...depRootRel.split("/"));
  const rootStat = await nonAsarFs.promises.lstat(rootFullPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Dependency root is not a real directory: ${depRootRel}`);
  }

  const entries: DepTreeManifestEntry[] = [];
  const queue: Array<{ absDir: string; relDir: string }> = [
    { absDir: rootFullPath, relDir: depRootRel },
  ];

  while (queue.length > 0) {
    const batch = queue.splice(0, WALK_CONCURRENCY);
    await runPool(batch, WALK_CONCURRENCY, async ({ absDir, relDir }) => {
      const dirents = await nonAsarFs.promises.readdir(absDir, { withFileTypes: true });
      const fileStatTasks: Array<{ fullPath: string; relPath: string; isSymlink: boolean }> = [];

      for (const dirent of dirents) {
        const fullPath = path.join(absDir, dirent.name);
        const relPath = `${relDir}/${toPosixRelative(dirent.name)}`;
        if (dirent.isSymbolicLink()) {
          fileStatTasks.push({ fullPath, relPath, isSymlink: true });
        } else if (dirent.isDirectory()) {
          const stat = await nonAsarFs.promises.lstat(fullPath, { bigint: true });
          entries.push(["d", relPath, Number(stat.mode)]);
          queue.push({ absDir: fullPath, relDir: relPath });
        } else {
          fileStatTasks.push({ fullPath, relPath, isSymlink: false });
        }
      }

      if (fileStatTasks.length > 0) {
        await runPool(fileStatTasks, WALK_CONCURRENCY, async (task) => {
          const stat = await nonAsarFs.promises.lstat(task.fullPath, { bigint: true });
          if (task.isSymlink || stat.isSymbolicLink()) {
            const linkTarget = await nonAsarFs.promises.readlink(task.fullPath);
            entries.push([
              "l",
              task.relPath,
              linkTarget,
              stat.mtimeNs.toString(),
              stat.ctimeNs.toString(),
              Number(stat.mode),
              stat.ino.toString(),
            ]);
          } else if (stat.isFile()) {
            entries.push([
              "f",
              task.relPath,
              stat.size.toString(),
              stat.mtimeNs.toString(),
              stat.ctimeNs.toString(),
              Number(stat.mode),
              stat.ino.toString(),
            ]);
          } else {
            throw new Error(`Unsupported special file inside dependency root: ${task.relPath}`);
          }
        });
      }
    });
  }

  return entries;
}

function byEntryPath(a: DepTreeManifestEntry, b: DepTreeManifestEntry): number {
  return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}

/** The lockfiles that say what `depRoot` holds, out of `hashes`: see `computeLockfileHashes`. */
export function lockfileHashesOf(hashes: Record<string, string>, depRoot: string): Record<string, string> {
  const dirs = [".", path.posix.dirname(depRoot)];
  return Object.fromEntries(Object.entries(hashes).filter(([file]) => dirs.includes(path.posix.dirname(file))));
}

/** What `manifest` says about those of its roots that are in `roots`, however these spell them, and nothing else. */
export function pickDepTreeRoots(manifest: DepTreeManifest, roots: readonly string[]): DepTreeManifest {
  const picked = manifest.roots.filter((root) => roots.some((other) => pathsEqual(root, other)));
  return {
    version: 1,
    roots: picked,
    lockfileHashes: Object.assign({}, ...picked.map((root) => lockfileHashesOf(manifest.lockfileHashes, root))),
    entries: manifest.entries.filter(([, file]) => picked.some((root) => file === root || file.startsWith(`${root}/`))),
  };
}

/** One manifest for the roots of both. No root of one may be in a root of the other. */
export function mergeDepTreeManifests(a: DepTreeManifest, b: DepTreeManifest): DepTreeManifest {
  return {
    version: 1,
    roots: [...a.roots, ...b.roots].sort(),
    lockfileHashes: { ...a.lockfileHashes, ...b.lockfileHashes },
    entries: [...a.entries, ...b.entries].sort(byEntryPath),
  };
}

/**
 * Build a complete recursive integrity manifest for `depRoots` inside `worktreeRoot`.
 * Its lockfile hashes are read once, for `alsoHashedFor` too, so they fit together.
 */
export async function buildDepTreeManifest(
  worktreeRoot: string,
  depRoots: string[],
  alsoHashedFor: readonly string[] = [],
): Promise<DepTreeManifest> {
  const normalizedRoots: string[] = [];
  const seen = new Set<string>();
  for (const raw of depRoots) {
    const norm = normalizeDepRootRelPath(raw);
    if (!norm) {
      throw new Error(`Invalid dependency root path: ${raw}`);
    }
    if (!seen.has(pathKey(norm))) {
      seen.add(pathKey(norm));
      normalizedRoots.push(norm);
    }
  }
  normalizedRoots.sort();

  const allEntries: DepTreeManifestEntry[] = [];
  for (const root of normalizedRoots) {
    const rootEntries = await walkDepRootEntries(worktreeRoot, root);
    for (const entry of rootEntries) {
      allEntries.push(entry);
    }
  }
  allEntries.sort(byEntryPath);

  const lockfileHashes = await computeLockfileHashes(worktreeRoot, [...normalizedRoots, ...alsoHashedFor]);

  return {
    version: 1,
    roots: normalizedRoots,
    lockfileHashes,
    entries: allEntries,
  };
}

/**
 * Verify `worktreeRoot` against a recorded `DepTreeManifest`.
 * Fails closed on any added, missing, edited (including same-size with
 * preserved mtime via `ctimeNs`/`ino`), chmod'd, atomically replaced, or
 * retargeted symlink entry anywhere inside `manifest.roots`.
 */
export async function verifyDepTreeManifest(
  worktreeRoot: string,
  manifest: DepTreeManifest,
): Promise<DepTreeVerifyResult> {
  const startedAt = performance.now();
  const ms = () => Math.round((performance.now() - startedAt) * 100) / 100;

  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.roots) || !Array.isArray(manifest.entries)) {
    return {
      ok: false,
      reason: "invalid-manifest",
      detail: "Malformed dependency integrity manifest.",
      durationMs: ms(),
    };
  }

  for (const root of manifest.roots) {
    const norm = normalizeDepRootRelPath(root);
    if (!norm || norm !== root) {
      return {
        ok: false,
        reason: "invalid-manifest",
        path: root,
        detail: `Unsafe dependency root in manifest: ${root}`,
        durationMs: ms(),
      };
    }
    const rootFullPath = path.join(worktreeRoot, ...root.split("/"));
    let stat: fs.Stats;
    try {
      stat = await nonAsarFs.promises.lstat(rootFullPath);
    } catch {
      return {
        ok: false,
        reason: "root-missing",
        path: root,
        detail: `Preserved dependency root missing: ${root}`,
        durationMs: ms(),
      };
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        ok: false,
        reason: "root-not-directory",
        path: root,
        detail: `Preserved dependency root is not a real directory: ${root}`,
        durationMs: ms(),
      };
    }
  }

  const expectedByPath = new Map<string, DepTreeManifestEntry>();
  for (const entry of manifest.entries) {
    expectedByPath.set(entry[1], entry);
  }

  let actualEntries: DepTreeManifestEntry[];
  try {
    actualEntries = [];
    for (const root of manifest.roots) {
      const walked = await walkDepRootEntries(worktreeRoot, root);
      for (const entry of walked) {
        actualEntries.push(entry);
      }
    }
  } catch (error) {
    return {
      ok: false,
      reason: "walk-error",
      detail: error instanceof Error ? error.message : String(error),
      durationMs: ms(),
    };
  }

  const seenPaths = new Set<string>();
  for (const actual of actualEntries) {
    const relPath = actual[1];
    seenPaths.add(relPath);
    const expected = expectedByPath.get(relPath);
    if (!expected) {
      return {
        ok: false,
        reason: "unexpected-entry",
        path: relPath,
        detail: `Unexpected file or directory added in dependency tree: ${relPath}`,
        durationMs: ms(),
      };
    }
    if (actual[0] !== expected[0]) {
      return {
        ok: false,
        reason: "entry-mismatch",
        path: relPath,
        detail: `Entry type changed (${expected[0]} -> ${actual[0]}): ${relPath}`,
        durationMs: ms(),
      };
    }
    if (actual[0] === "d" && expected[0] === "d") {
      if (actual[2] !== expected[2]) {
        return {
          ok: false,
          reason: "entry-mismatch",
          path: relPath,
          detail: `Directory mode changed: ${relPath}`,
          durationMs: ms(),
        };
      }
      continue;
    }
    if (actual[0] === "f" && expected[0] === "f") {
      if (
        actual[2] !== expected[2] || // size
        actual[3] !== expected[3] || // mtimeNs
        actual[4] !== expected[4] || // ctimeNs
        actual[5] !== expected[5] || // mode
        actual[6] !== expected[6] // ino
      ) {
        return {
          ok: false,
          reason: "entry-mismatch",
          path: relPath,
          detail: `File metadata changed (size/mtime/ctime/mode/ino): ${relPath}`,
          durationMs: ms(),
        };
      }
      continue;
    }
    if (actual[0] === "l" && expected[0] === "l") {
      if (
        actual[2] !== expected[2] || // linkTarget
        actual[3] !== expected[3] || // mtimeNs
        actual[4] !== expected[4] || // ctimeNs
        actual[5] !== expected[5] || // mode
        actual[6] !== expected[6] // ino
      ) {
        return {
          ok: false,
          reason: "entry-mismatch",
          path: relPath,
          detail: `Symlink target or metadata changed: ${relPath}`,
          durationMs: ms(),
        };
      }
    }
  }

  if (seenPaths.size !== expectedByPath.size) {
    for (const expectedPath of expectedByPath.keys()) {
      if (!seenPaths.has(expectedPath)) {
        return {
          ok: false,
          reason: "missing-entry",
          path: expectedPath,
          detail: `Expected dependency entry missing: ${expectedPath}`,
          durationMs: ms(),
        };
      }
    }
  }

  return {
    ok: true,
    checkedEntries: actualEntries.length,
    durationMs: ms(),
  };
}
