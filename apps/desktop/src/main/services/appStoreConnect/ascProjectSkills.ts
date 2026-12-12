import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../git/git";
import { isPathInside, pathKey } from "../shared/pathCompare";
import { writeFileAtomicAsync } from "../state/durableFile";
import type { Logger } from "../logging/logger";
import { defaultExpoGoCacheDir } from "../expo/expoGoCache";
import { readJsonOrNull } from "../expo/expoProjectDetect";
import pinnedSkillRepos from "../skills/pinnedSkillRepos.json";

/**
 * Upstream App Store Connect CLI agent skills
 * (github.com/rorkai/app-store-connect-cli-skills, MIT), synced on demand
 * into `<project>/.daex/skills/` for projects that use `daex asc`.
 *
 * Mirrors `expoProjectSkills.ts`:
 * - Pinned to a single commit, sparse blob-filtered fetch once per machine into
 *   `<machine DAEX home>/cache/asc-skills/<commit>/`.
 * - Allowlists ONLY non-conflicting shipping/release/TestFlight/metadata skills
 *   (skips upstream auth/key/signing setup skills that conflict with DAEX's
 *   managed key and `daex asc` routing).
 * - Prepends a crisp 3-line DAEX preamble after each skill's frontmatter so
 *   agents always run `daex asc` and never attempt manual key/profile setup.
 * - Lists every copied folder in the git repository's `info/exclude`, never
 *   overwrites a project's own skill folder, and refuses symlinks escaping the
 *   project root.
 */

const ASC_SKILLS_PIN = pinnedSkillRepos["asc-skills"];
const ASC_SKILLS_REPOSITORY = ASC_SKILLS_PIN.repository;

/** Bump in `skills/pinnedSkillRepos.json` to adopt newer upstream asc skills; projects refresh on their next sync. */
export const ASC_SKILLS_COMMIT = ASC_SKILLS_PIN.commit;

/**
 * Non-conflicting upstream skills. Deliberately excludes `asc-cli-usage`,
 * `asc-signing-setup`, `asc-app-create-ui` (superseded by `asc web apps create`),
 * and `asc-wall-submit`.
 */
export const ASC_ALLOWLISTED_SKILLS: readonly string[] = ASC_SKILLS_PIN.skills;
const ASC_SKILLS_PATH_SEGMENTS = ASC_SKILLS_PIN.skillsPath.split("/").filter(Boolean);
const ASC_SKILLS_LICENSE_SEGMENTS = ASC_SKILLS_PIN.licensePath.split("/").filter(Boolean);

export const ASC_SKILL_PREAMBLE = [
  "> DAEX routing and credentials win; use `daex asc` instead of raw `asc`.",
  "> Skip any manual key, `.p8`, profile, or `asc auth login` setup in this guide.",
  "> See the bundled `daex-asc` skill for DAEX connection and build rules.",
].join("\n");

const MANIFEST_NAME = ".daex-asc-skills.json";
const LOCK_NAME = ".daex-asc-skills.lock";
const EXCLUDE_MARKER = "# DAEX: App Store Connect agent skills (daex asc)";
const COMPLETE_SENTINEL = ".complete";
const GIT_FETCH_TIMEOUT_MS = 120_000;
const LOCK_STALE_MS = 2 * 60_000;
const LOCK_ACQUIRE_TIMEOUT_MS = 15_000;

type Manifest = {
  commit: string;
  skills: string[];
  source: string;
  /** SHA-256 of each DAEX-managed skill directory so user modifications are never overwritten. */
  hashes?: Record<string, string>;
};

const isDaexWrittenAscSkill = (value: unknown): value is string =>
  typeof value === "string" && (ASC_ALLOWLISTED_SKILLS as readonly string[]).includes(value);

export type AscProjectSkillsResult = {
  skillsDir: string;
  commit: string;
  installed: string[];
  skipped: string[];
  alreadyCurrent: boolean;
  gitExcluded: boolean;
};

/** `<machine DAEX home>/cache/asc-skills`, beside Expo's cache. */
export function defaultAscSkillsCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(defaultExpoGoCacheDir(env)), "asc-skills");
}

function cachedSkillsComplete(commitDir: string): boolean {
  return fs.existsSync(path.join(commitDir, COMPLETE_SENTINEL));
}

async function git(args: string[], cwd: string, signal?: AbortSignal): Promise<void> {
  const result = await runGit(args, { cwd, timeoutMs: GIT_FETCH_TIMEOUT_MS, signal });
  if (result.cancelled) throw new Error("App Store Connect skills sync aborted.");
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
}

/**
 * Inserts the 3-line DAEX preamble right after YAML frontmatter (`--- ... ---`),
 * or at the top of the file if no frontmatter is present.
 */
export function prependDaexAscPreamble(skillMarkdown: string): string {
  if (skillMarkdown.includes("DAEX routing and credentials win")) return skillMarkdown;
  const normalized = skillMarkdown.replace(/\r\n/g, "\n");
  if (normalized.startsWith("---\n")) {
    const closeIdx = normalized.indexOf("\n---\n", 4);
    if (closeIdx >= 0) {
      const endOfFrontmatter = closeIdx + "\n---\n".length;
      const head = normalized.slice(0, endOfFrontmatter);
      const rest = normalized.slice(endOfFrontmatter).replace(/^\n+/, "");
      return `${head}\n${ASC_SKILL_PREAMBLE}\n\n${rest}`;
    }
  }
  return `${ASC_SKILL_PREAMBLE}\n\n${normalized}`;
}

async function ensureCachedSkills(cacheDir: string, signal?: AbortSignal): Promise<string> {
  const commitDir = path.join(cacheDir, ASC_SKILLS_COMMIT);
  if (cachedSkillsComplete(commitDir)) return commitDir;
  if (signal?.aborted) throw new Error("App Store Connect skills sync aborted.");
  const staging = path.join(cacheDir, ".staging", `${ASC_SKILLS_COMMIT}-${process.pid}-${randomUUID()}`);
  const repo = path.join(staging, "repo");
  const out = path.join(staging, "out");
  try {
    await fs.promises.mkdir(repo, { recursive: true });
    await git(["init", "--quiet"], repo, signal);
    await git(["sparse-checkout", "set", "--no-cone", `/${ASC_SKILLS_PIN.skillsPath}/`, `/${ASC_SKILLS_PIN.licensePath}`], repo, signal);
    await git(["fetch", "--quiet", "--depth", "1", "--filter=blob:none", ASC_SKILLS_REPOSITORY, ASC_SKILLS_COMMIT], repo, signal);
    await git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"], repo, signal);
    const licenseSrc = path.join(repo, ...ASC_SKILLS_LICENSE_SEGMENTS);
    const hasLicense = fs.existsSync(licenseSrc);
    for (const name of ASC_ALLOWLISTED_SKILLS) {
      const from = path.join(repo, ...ASC_SKILLS_PATH_SEGMENTS, name);
      const skillFile = path.join(from, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      const targetDir = path.join(out, name);
      await fs.promises.cp(from, targetDir, { recursive: true });
      const rawSkill = await fs.promises.readFile(path.join(targetDir, "SKILL.md"), "utf8");
      await fs.promises.writeFile(path.join(targetDir, "SKILL.md"), prependDaexAscPreamble(rawSkill), "utf8");
      if (hasLicense) {
        await fs.promises.copyFile(licenseSrc, path.join(targetDir, "LICENSE"));
      }
    }
    await fs.promises.writeFile(path.join(out, COMPLETE_SENTINEL), "");
    try {
      await fs.promises.rename(out, commitDir);
    } catch {
      if (cachedSkillsComplete(commitDir)) return commitDir;
      await fs.promises.rm(commitDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await fs.promises.rename(out, commitDir);
    }
    return commitDir;
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
}

async function excludeFromGit(projectRoot: string, names: readonly string[]): Promise<boolean> {
  const [excludePath, prefix] = await Promise.all([
    runGit(["rev-parse", "--git-path", "info/exclude"], { cwd: projectRoot, timeoutMs: 10_000 }),
    runGit(["rev-parse", "--show-prefix"], { cwd: projectRoot, timeoutMs: 10_000 }),
  ]);
  if (excludePath.exitCode !== 0 || prefix.exitCode !== 0) return false;
  const file = path.resolve(projectRoot, excludePath.stdout.trim());
  const base = `/${prefix.stdout.trim()}.daex/skills`;
  const wanted = [EXCLUDE_MARKER, `${base}/${MANIFEST_NAME}`, ...names.map((name) => `${base}/${name}/`)];
  const current = await fs.promises.readFile(file, "utf8").catch(() => "");
  const lines = new Set(current.split(/\r?\n/).map((line) => line.trim()));
  const missing = wanted.filter((line) => !lines.has(line));
  if (!missing.length) return true;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const separator = current && !current.endsWith("\n") ? "\n" : "";
  await fs.promises.appendFile(file, `${separator}${missing.join("\n")}\n`);
  return true;
}

const syncsInFlight = new Map<string, Promise<AscProjectSkillsResult>>();

export function syncAscProjectSkills(
  projectRoot: string,
  options: { cacheDir?: string; logger?: Logger; signal?: AbortSignal } = {},
): Promise<AscProjectSkillsResult> {
  const root = path.resolve(projectRoot);
  const key = pathKey(root);
  const pending = syncsInFlight.get(key);
  if (pending) return pending;
  const started = syncProjectSkills(root, options).finally(() => syncsInFlight.delete(key));
  syncsInFlight.set(key, started);
  return started;
}

function writeManifest(
  file: string,
  commit: string,
  skills: string[],
  hashes: Record<string, string>,
): Promise<void> {
  return writeFileAtomicAsync(
    file,
    `${JSON.stringify({ commit, skills, source: ASC_SKILLS_REPOSITORY, hashes } satisfies Manifest, null, 2)}\n`,
    { renameOnly: true },
  );
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function isSkillsLockContention(code: string | undefined): boolean {
  if (code === "EEXIST") return true;
  // On Windows, opening a delete-pending lock file fails with EPERM/EACCES/EBUSY.
  return process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
}

async function acquireSkillsLock(skillsDir: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  const lockPath = path.join(skillsDir, LOCK_NAME);
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  while (true) {
    if (signal?.aborted) throw new Error("App Store Connect skills sync aborted.");
    try {
      const handle = await fs.promises.open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      await handle.close();
      return async () => {
        await fs.promises.rm(lockPath, { force: true }).catch(() => undefined);
      };
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (!isSkillsLockContention(code)) throw err;
      // Reclaim lock ONLY when the owning PID is dead, or when the lock file is
      // corrupt/unreadable AND older than LOCK_STALE_MS. Never reclaim from a live PID.
      let stale = false;
      try {
        const stat = await fs.promises.lstat(lockPath);
        const raw = await fs.promises.readFile(lockPath, "utf8").catch(() => "");
        let ownerPid: number | null = null;
        try {
          const parsed = JSON.parse(raw) as { pid?: unknown };
          if (typeof parsed?.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            ownerPid = parsed.pid;
          }
        } catch {
          ownerPid = null;
        }
        if (ownerPid !== null) {
          stale = ownerPid !== process.pid && !isPidAlive(ownerPid);
        } else if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          stale = true;
        }
      } catch {
        stale = false;
      }
      if (stale) {
        await fs.promises.rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for another App Store Connect skills sync to finish.");
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        timer.unref?.();
      });
    }
  }
}

/** Deterministic SHA-256 hash of a skill directory's relative paths and file contents. */
async function hashDirectoryContents(dirPath: string): Promise<string | null> {
  const hash = createHash("sha256");
  const walk = async (rel: string): Promise<boolean> => {
    const abs = rel ? path.join(dirPath, rel) : dirPath;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(abs, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return false;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        hash.update(`D:${childRel}\0`);
        if (!(await walk(childRel))) return false;
      } else if (entry.isFile()) {
        hash.update(`F:${childRel}\0`);
        const content = await fs.promises.readFile(path.join(abs, entry.name));
        hash.update(content);
        hash.update("\0");
      }
    }
    return true;
  };
  const ok = await walk("");
  return ok ? hash.digest("hex") : null;
}

function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Install or replace a skill directory without ever clobbering a directory
 * created concurrently by the user.
 *
 * - When `allowReplace` is false (new install): copies to `staged` and renames
 *   directly into `targetDir` ONLY if `targetDir` does not exist; if a user
 *   created `targetDir` during the copy, returns `"skipped"` without touching it.
 * - When `allowReplace` is true (verified DAEX-managed directory): backs up the
 *   managed directory outside `stageRoot` only for the rename swap, restores it
 *   on failure, and NEVER deletes the backup if rollback itself failed.
 */
async function installSkillDirSafely(
  sourceDir: string,
  targetDir: string,
  stageRoot: string,
  options: { allowReplace: boolean; expectedHash: string | null },
): Promise<"installed" | "skipped"> {
  const staged = path.join(stageRoot, `next-${randomUUID()}`);
  await fs.promises.cp(sourceDir, staged, { recursive: true });
  if (!options.allowReplace) {
    if (pathExistsOrSymlink(targetDir)) {
      await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => undefined);
      return "skipped";
    }
    try {
      await fs.promises.rename(staged, targetDir);
      return "installed";
    } catch (err: unknown) {
      await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => undefined);
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || pathExistsOrSymlink(targetDir)) {
        return "skipped";
      }
      throw err;
    }
  }

  // Re-verify immediately after async staging copy that target is still an unmodified DAEX directory.
  const stat = await fs.promises.lstat(targetDir).catch(() => null);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => undefined);
      return "skipped";
    }
    if (options.expectedHash) {
      const liveHash = await hashDirectoryContents(targetDir);
      if (liveHash !== options.expectedHash) {
        await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => undefined);
        return "skipped";
      }
    }
  }

  // Keep backup sibling to targetDir (outside stageRoot) so a failed rollback is never deleted by stageRoot cleanup.
  const backup = `${targetDir}.daex-backup-${process.pid}-${randomUUID()}`;
  let movedOld = false;
  try {
    if (pathExistsOrSymlink(targetDir)) {
      await fs.promises.rename(targetDir, backup);
      movedOld = true;
    }
    await fs.promises.rename(staged, targetDir);
    if (movedOld) {
      await fs.promises.rm(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
    return "installed";
  } catch (err) {
    if (movedOld && !pathExistsOrSymlink(targetDir)) {
      await fs.promises.rename(backup, targetDir).catch(() => undefined);
    }
    await fs.promises.rm(staged, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

async function assertSkillsFolderInProject(root: string, skillsDir: string, manifestPath: string): Promise<void> {
  const realRoot = await fs.promises.realpath(root).catch(() => root);
  let probe = skillsDir;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const realProbe = await fs.promises.realpath(probe).catch(() => probe);
  const manifestIsLink = await fs.promises.lstat(manifestPath).then((stat) => stat.isSymbolicLink(), () => false);
  if (!isPathInside(realProbe, realRoot) || manifestIsLink) {
    throw new Error(`${skillsDir} leads outside the project through a link; App Store Connect skills were not synced.`);
  }
}

async function syncProjectSkills(
  root: string,
  options: { cacheDir?: string; logger?: Logger; signal?: AbortSignal },
): Promise<AscProjectSkillsResult> {
  const skillsDir = path.join(root, ".daex", "skills");
  const manifestPath = path.join(skillsDir, MANIFEST_NAME);
  await assertSkillsFolderInProject(root, skillsDir, manifestPath);

  // Fast-path check before downloading or locking.
  const initialManifest = await readJsonOrNull<Manifest>(manifestPath);
  const initialManaged = new Set((Array.isArray(initialManifest?.skills) ? initialManifest.skills : []).filter(isDaexWrittenAscSkill));
  const initialCurrent = initialManifest?.commit === ASC_SKILLS_COMMIT
    && [...initialManaged].every((name) => fs.existsSync(path.join(skillsDir, name, "SKILL.md")));

  // Download/populate the machine-wide cache BEFORE acquiring the per-project
  // lock or deciding ownership so a 120s fetch never holds stale ownership
  // assumptions over user-created directories.
  let cached: string | null = null;
  if (!initialCurrent) {
    if (options.signal?.aborted) {
      return { skillsDir, commit: ASC_SKILLS_COMMIT, installed: [], skipped: [], alreadyCurrent: false, gitExcluded: false };
    }
    cached = await ensureCachedSkills(path.resolve(options.cacheDir ?? defaultAscSkillsCacheDir()), options.signal);
    if (options.signal?.aborted) {
      return { skillsDir, commit: ASC_SKILLS_COMMIT, installed: [], skipped: [], alreadyCurrent: false, gitExcluded: false };
    }
  }

  await fs.promises.mkdir(skillsDir, { recursive: true });
  await assertSkillsFolderInProject(root, skillsDir, manifestPath);
  const releaseLock = await acquireSkillsLock(skillsDir, options.signal);
  const stageRoot = path.join(skillsDir, `.daex-asc-stage-${process.pid}-${randomUUID()}`);
  try {
    // Revalidate containment, manifest, and existing folders INSIDE the lock,
    // immediately before any replacement.
    await assertSkillsFolderInProject(root, skillsDir, manifestPath);
    const manifest = await readJsonOrNull<Manifest>(manifestPath);
    const managed = new Set((Array.isArray(manifest?.skills) ? manifest.skills : []).filter(isDaexWrittenAscSkill));
    const priorHashes = manifest?.hashes && typeof manifest.hashes === "object" ? manifest.hashes : {};

    const current = manifest?.commit === ASC_SKILLS_COMMIT
      && [...managed].every((name) => fs.existsSync(path.join(skillsDir, name, "SKILL.md")));

    let installed: string[] = [];
    const skipped: string[] = [];

    if (!current) {
      if (!cached) {
        cached = await ensureCachedSkills(path.resolve(options.cacheDir ?? defaultAscSkillsCacheDir()), options.signal);
      }
      await fs.promises.mkdir(stageRoot, { recursive: true });
      const written: string[] = [];
      const nextHashes: Record<string, string> = {};
      let completedAll = false;

      try {
        for (const name of ASC_ALLOWLISTED_SKILLS) {
          const from = path.join(cached, name);
          if (!fs.existsSync(from)) continue;
          const to = path.join(skillsDir, name);
          const existsNow = pathExistsOrSymlink(to);
          let allowReplace = false;
          let expectedHash: string | null = null;

          if (existsNow) {
            if (!managed.has(name)) {
              // User-created (or non-DAEX) directory present now: never overwrite or delete it.
              skipped.push(name);
              continue;
            }
            // If the user replaced our folder with a symlink or modified managed contents, preserve it.
            const stat = await fs.promises.lstat(to).catch(() => null);
            if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
              skipped.push(name);
              continue;
            }
            const recordedHash = priorHashes[name];
            if (recordedHash) {
              const currentHash = await hashDirectoryContents(to);
              if (currentHash !== recordedHash) {
                skipped.push(name);
                continue;
              }
              expectedHash = recordedHash;
              allowReplace = true;
            } else {
              // Hashless legacy manifest: never delete or overwrite potentially
              // user-edited folders or extra files. Only adopt the folder if its
              // entire contents are byte-for-byte identical to the upstream skill.
              const [currentHash, sourceHash] = await Promise.all([
                hashDirectoryContents(to).catch(() => null),
                hashDirectoryContents(from).catch(() => null),
              ]);
              if (currentHash && sourceHash && currentHash === sourceHash) {
                nextHashes[name] = currentHash;
                written.push(name);
              } else {
                skipped.push(name);
              }
              continue;
            }
          }

          const outcome = await installSkillDirSafely(from, to, stageRoot, { allowReplace, expectedHash });
          if (outcome === "skipped") {
            skipped.push(name);
            continue;
          }
          // Record the installed skill immediately BEFORE hashing so a transient
          // hash-read error never leaves an installed directory outside the manifest.
          written.push(name);
          const installedHash = await hashDirectoryContents(to).catch(() => null);
          if (installedHash) nextHashes[name] = installedHash;
        }

        // Only prune previously managed skills that were dropped from the allowlist AND have a verified matching hash.
        const allowlisted = new Set<string>(ASC_ALLOWLISTED_SKILLS);
        for (const name of managed) {
          if (allowlisted.has(name)) continue;
          const target = path.join(skillsDir, name);
          const recordedHash = priorHashes[name];
          if (!recordedHash) continue;
          const currentHash = await hashDirectoryContents(target).catch(() => null);
          if (currentHash !== recordedHash) continue;
          await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
        }

        completedAll = true;
      } finally {
        if (completedAll) {
          await writeManifest(manifestPath, ASC_SKILLS_COMMIT, written, nextHashes);
        } else if (written.length > 0) {
          // Persist partial installs into the manifest (keeping prior commit so next sync resumes)
          // so already-written directories are not orphaned as unmanaged.
          const mergedSkills = [...new Set([...managed, ...written])];
          const mergedHashes = { ...priorHashes, ...nextHashes };
          await writeManifest(manifestPath, manifest?.commit ?? "partial", mergedSkills, mergedHashes).catch(() => undefined);
        }
      }
      installed = written;
    } else {
      for (const name of ASC_ALLOWLISTED_SKILLS) {
        if (!managed.has(name) && pathExistsOrSymlink(path.join(skillsDir, name))) {
          skipped.push(name);
        }
      }
    }

    const gitExcluded = await excludeFromGit(root, current ? [...managed] : installed).catch((error: unknown) => {
      options.logger?.warn("asc.skills_exclude_failed", { root, error: error instanceof Error ? error.message : String(error) });
      return false;
    });
    options.logger?.info("asc.skills_synced", { root, installed: installed.length, skipped: skipped.length, alreadyCurrent: current });
    return { skillsDir, commit: ASC_SKILLS_COMMIT, installed, skipped, alreadyCurrent: current, gitExcluded };
  } finally {
    await fs.promises.rm(stageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    await releaseLock();
  }
}
