import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../git/git";
import { isPathInside, pathKey } from "../shared/pathCompare";
import { writeFileAtomicAsync } from "../state/durableFile";
import type { Logger } from "../logging/logger";
import { defaultExpoGoCacheDir } from "./expoGoCache";
import { readJsonOrNull } from "./expoProjectDetect";
import pinnedSkillRepos from "../skills/pinnedSkillRepos.json";

/**
 * Expo's own agent skills (github.com/expo/skills, MIT), in an Expo
 * project only. DAEX lists `<project>/.daex/skills/*` to agents working in
 * that project, so a project with no Expo app never carries them in its
 * prompt.
 *
 * The skills come from one pinned commit, downloaded once per machine into
 * `<machine DAEX home>/cache/expo-skills/<commit>/` and copied into the
 * project. Only the open-source framework group is copied (EAS's paid
 * services have their own MCP). Each copied folder is listed in the git
 * repository's `info/exclude`, so it never shows as a change, and a skill
 * folder the project already had under the same name is left alone.
 */

const EXPO_SKILLS_PIN = pinnedSkillRepos["expo-skills"];
const EXPO_SKILLS_REPOSITORY = EXPO_SKILLS_PIN.repository;
/** Bump in `skills/pinnedSkillRepos.json` to take newer skills; every project updates on its next sync. */
export const EXPO_SKILLS_COMMIT = EXPO_SKILLS_PIN.commit;
/** The "Framework (open source)" group of the repository's `skills.sh.json`. */
export const EXPO_FRAMEWORK_SKILLS: readonly string[] = EXPO_SKILLS_PIN.skills;
const EXPO_SKILLS_PATH_SEGMENTS = EXPO_SKILLS_PIN.skillsPath.split("/").filter(Boolean);
const EXPO_SKILLS_LICENSE_SEGMENTS = EXPO_SKILLS_PIN.licensePath.split("/").filter(Boolean);

const MANIFEST_NAME = ".daex-expo-skills.json";
const EXCLUDE_MARKER = "# DAEX: Expo agent skills (daex expo skills)";
const COMPLETE_SENTINEL = ".complete";
const GIT_FETCH_TIMEOUT_MS = 120_000;

type Manifest = { commit: string; skills: string[]; source: string };

/** A name DAEX writes: one of the framework skills, never a path or a project's own skill name. */
const isDaexWrittenSkill = (value: unknown): value is string =>
  typeof value === "string" && (EXPO_FRAMEWORK_SKILLS as readonly string[]).includes(value);

type ExpoProjectSkillsResult = {
  skillsDir: string;
  commit: string;
  /** Skills written (or rewritten for a new commit) by this call. */
  installed: string[];
  /** Skills the project already had under these names, left as they were. */
  skipped: string[];
  /** Everything was already at this commit; nothing was written. */
  alreadyCurrent: boolean;
  /** The folders are listed in the repository's `info/exclude`. False outside a git repository. */
  gitExcluded: boolean;
};

/** `<machine DAEX home>/cache/expo-skills`, beside Expo Go's cache. */
function defaultExpoSkillsCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(defaultExpoGoCacheDir(env)), "expo-skills");
}

function cachedSkillsComplete(commitDir: string): boolean {
  return fs.existsSync(path.join(commitDir, COMPLETE_SENTINEL));
}

async function git(args: string[], cwd: string): Promise<void> {
  const result = await runGit(args, { cwd, timeoutMs: GIT_FETCH_TIMEOUT_MS });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
}

/**
 * The pinned commit's framework skills in the machine cache, fetched on
 * first use: one commit, only the skill folders and the license (a sparse,
 * blob-filtered fetch). Staged and renamed into place whole, so a second
 * process racing this one keeps whichever copy landed first.
 */
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const SYMLINK_MODE = "120000";

async function assertNoSymlinksInGitTree(repo: string): Promise<void> {
  const listed = await runGit(["ls-tree", "-r", "-z", "FETCH_HEAD"], {
    cwd: repo,
    timeoutMs: GIT_FETCH_TIMEOUT_MS,
    maxOutputBytes: 8 * 1024 * 1024,
  });
  if (listed.exitCode !== 0) {
    throw new Error(`git ls-tree failed: ${listed.stderr.trim() || `exit ${listed.exitCode}`}`);
  }
  if (listed.stdoutTruncated) {
    throw new Error("Refusing pinned skills commit: git ls-tree output was truncated.");
  }
  const licenseRel = EXPO_SKILLS_PIN.licensePath.replace(/^\/+/, "");
  const skillsPrefix = `${EXPO_SKILLS_PIN.skillsPath.replace(/^\/+|\/+$/g, "")}/`;
  const allowlisted = new Set(EXPO_FRAMEWORK_SKILLS);
  const foundSkillDocs = new Set<string>();
  let hasRegularLicense = false;
  for (const entry of listed.stdout.split("\0")) {
    if (!entry) continue;
    const match = /^(\d{6}) (\S+) [0-9a-f]+\t(.*)$/s.exec(entry);
    if (!match) continue;
    const [, mode = "", type = "", relPath = ""] = match;
    if (relPath === licenseRel) {
      if (mode === SYMLINK_MODE || type !== "blob" || !REGULAR_FILE_MODES.has(mode)) {
        throw new Error(`Refusing pinned skills commit: license "${licenseRel}" is not a regular file (mode ${mode}).`);
      }
      hasRegularLicense = true;
      continue;
    }
    if (!relPath.startsWith(skillsPrefix)) continue;
    const rest = relPath.slice(skillsPrefix.length);
    const skillName = rest.split("/")[0] ?? "";
    if (!allowlisted.has(skillName)) continue;
    if (mode === SYMLINK_MODE || (type === "blob" && !REGULAR_FILE_MODES.has(mode))) {
      throw new Error(`Refusing pinned skills commit: disallowed entry "${relPath}" (mode ${mode}) inside allowlisted skill "${skillName}".`);
    }
    if (rest === `${skillName}/SKILL.md`) {
      foundSkillDocs.add(skillName);
    }
  }
  if (!hasRegularLicense) {
    throw new Error(`Refusing pinned skills commit: missing regular license file "${licenseRel}".`);
  }
  for (const requiredSkill of EXPO_FRAMEWORK_SKILLS) {
    if (!foundSkillDocs.has(requiredSkill)) {
      throw new Error(`Refusing pinned skills commit: missing regular SKILL.md for allowlisted skill "${requiredSkill}".`);
    }
  }
}

async function readRegularFileNoFollow(filePath: string): Promise<{ bytes: Buffer; mode: number }> {
  const st = await fs.promises.lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular file "${filePath}".`);
  }
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  const handle = await fs.promises.open(filePath, flags);
  try {
    const fdStat = await handle.stat();
    const devMismatch = fdStat.dev !== 0 && st.dev !== 0 && fdStat.dev !== st.dev;
    if (!fdStat.isFile() || fdStat.ino !== st.ino || devMismatch) {
      throw new Error(`Refusing non-regular or modified file "${filePath}".`);
    }
    const mode = process.platform !== "win32" && (fdStat.mode & 0o111) ? 0o755 : 0o644;
    return { bytes: await handle.readFile(), mode };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function assertDirAncestryNoSymlinks(boundaryDir: string, targetDir: string): Promise<void> {
  const absBoundary = path.resolve(boundaryDir);
  const absTarget = path.resolve(targetDir);
  if (!isPathInside(absTarget, absBoundary)) {
    throw new Error(`Refusing destination outside boundary: "${absTarget}".`);
  }
  const boundaryStat = await fs.promises.lstat(absBoundary).catch(() => null);
  if (boundaryStat && (boundaryStat.isSymbolicLink() || !boundaryStat.isDirectory())) {
    throw new Error(`Refusing symlinked directory boundary "${absBoundary}".`);
  }
  const rel = path.relative(absBoundary, absTarget);
  let cur = absBoundary;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, segment);
    const st = await fs.promises.lstat(cur).catch(() => null);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing symlink or non-directory ancestor "${cur}".`);
      }
    } else {
      await fs.promises.mkdir(cur);
    }
  }
}

async function writeNewFileNoFollow(destPath: string, bytes: Buffer, mode = 0o644): Promise<void> {
  const existing = await fs.promises.lstat(destPath).catch(() => null);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink destination "${destPath}".`);
    }
    await fs.promises.rm(destPath, { force: true });
  }
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  const handle = await fs.promises.open(destPath, flags, mode);
  try {
    await handle.writeFile(bytes);
    if (process.platform !== "win32" && mode === 0o755) {
      await handle.chmod(0o755);
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Recursively copies a skill directory rejecting any symlink, junction, or non-regular entry while preserving executable modes. */
export async function copySkillTreeNoSymlinks(srcDir: string, destDir: string, destBoundary?: string): Promise<void> {
  const srcStat = await fs.promises.lstat(srcDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Refusing non-directory skill source "${srcDir}".`);
  }
  const boundary = destBoundary ?? path.dirname(path.resolve(destDir));
  await assertDirAncestryNoSymlinks(boundary, destDir);
  const entries = await fs.promises.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const st = await fs.promises.lstat(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink "${srcPath}" in skill directory.`);
    }
    if (st.isDirectory()) {
      await copySkillTreeNoSymlinks(srcPath, destPath, boundary);
    } else if (st.isFile()) {
      const { bytes, mode } = await readRegularFileNoFollow(srcPath);
      await writeNewFileNoFollow(destPath, bytes, mode);
    } else {
      throw new Error(`Refusing unsupported entry "${srcPath}" in skill directory.`);
    }
  }
}

async function validateTreeNoSymlinks(dir: string): Promise<boolean> {
  const st = await fs.promises.lstat(dir).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return false;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const child = await fs.promises.lstat(full).catch(() => null);
    if (!child || child.isSymbolicLink()) return false;
    if (child.isDirectory()) {
      if (!(await validateTreeNoSymlinks(full))) return false;
    } else if (!child.isFile()) {
      return false;
    }
  }
  return true;
}

async function cachedSkillsValid(cacheDir: string, commitDir: string): Promise<boolean> {
  if (!cachedSkillsComplete(commitDir)) return false;
  // Verify cache directory ancestry contains no symlinks before trusting cached contents (#35).
  try {
    await assertDirAncestryNoSymlinks(path.resolve(cacheDir), path.resolve(commitDir));
  } catch {
    return false;
  }
  if (!(await validateTreeNoSymlinks(commitDir))) return false;
  // Require EVERY allowlisted skill to exist with a regular SKILL.md AND regular LICENSE (#35).
  for (const name of EXPO_FRAMEWORK_SKILLS) {
    const dir = path.join(commitDir, name);
    const dirStat = await fs.promises.lstat(dir).catch(() => null);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    const doc = await fs.promises.lstat(path.join(dir, "SKILL.md")).catch(() => null);
    const lic = await fs.promises.lstat(path.join(dir, "LICENSE")).catch(() => null);
    if (!doc || doc.isSymbolicLink() || !doc.isFile()) return false;
    if (!lic || lic.isSymbolicLink() || !lic.isFile()) return false;
  }
  return true;
}

async function ensureCachedSkills(cacheDir: string): Promise<string> {
  const absCacheDir = path.resolve(cacheDir);
  // Validate cache root itself is not a symlink BEFORE any recursive delete or staging creation (#35).
  const cacheStat = await fs.promises.lstat(absCacheDir).catch(() => null);
  if (cacheStat && (cacheStat.isSymbolicLink() || !cacheStat.isDirectory())) {
    throw new Error(`Refusing symlinked or non-directory Expo skills cache root "${absCacheDir}".`);
  }
  const commitDir = path.join(absCacheDir, EXPO_SKILLS_COMMIT);
  if (await cachedSkillsValid(absCacheDir, commitDir)) return commitDir;
  // Never rm through a symlinked commitDir entry; unlink the symlink safely instead (#35).
  const existingCommitStat = await fs.promises.lstat(commitDir).catch(() => null);
  if (existingCommitStat?.isSymbolicLink()) {
    await fs.promises.unlink(commitDir).catch(() => undefined);
  } else if (existingCommitStat) {
    await fs.promises.rm(commitDir, { recursive: true, force: true }).catch(() => undefined);
  }
  const stagingRoot = path.join(absCacheDir, ".staging");
  const stagingRootStat = await fs.promises.lstat(stagingRoot).catch(() => null);
  if (stagingRootStat && (stagingRootStat.isSymbolicLink() || !stagingRootStat.isDirectory())) {
    throw new Error(`Refusing symlinked Expo skills staging directory "${stagingRoot}".`);
  }
  const staging = path.join(stagingRoot, `${EXPO_SKILLS_COMMIT}-${process.pid}-${randomUUID()}`);
  const repo = path.join(staging, "repo");
  const out = path.join(staging, "out");
  try {
    await fs.promises.mkdir(repo, { recursive: true });
    await git(["init", "--quiet"], repo);
    await git(["sparse-checkout", "set", "--no-cone", `/${EXPO_SKILLS_PIN.skillsPath}/`, `/${EXPO_SKILLS_PIN.licensePath}`], repo);
    await git(["fetch", "--quiet", "--depth", "1", "--filter=blob:none", EXPO_SKILLS_REPOSITORY, EXPO_SKILLS_COMMIT], repo);
    await assertNoSymlinksInGitTree(repo);
    await git(["-c", "advice.detachedHead=false", "-c", "core.symlinks=false", "checkout", "--quiet", "FETCH_HEAD"], repo);
    const { bytes: licenseBytes } = await readRegularFileNoFollow(path.join(repo, ...EXPO_SKILLS_LICENSE_SEGMENTS));
    await fs.promises.mkdir(out, { recursive: true });
    for (const name of EXPO_FRAMEWORK_SKILLS) {
      const from = path.join(repo, ...EXPO_SKILLS_PATH_SEGMENTS, name);
      const skillDocStat = await fs.promises.lstat(path.join(from, "SKILL.md")).catch(() => null);
      if (!skillDocStat || skillDocStat.isSymbolicLink() || !skillDocStat.isFile()) {
        throw new Error(`Refusing pinned skills commit: missing regular SKILL.md for "${name}".`);
      }
      const destSkillDir = path.join(out, name);
      await copySkillTreeNoSymlinks(from, destSkillDir, out);
      // MIT: the notice travels with each copy (written without following destination symlinks).
      await writeNewFileNoFollow(path.join(destSkillDir, "LICENSE"), licenseBytes, 0o644);
    }
    await fs.promises.writeFile(path.join(out, COMPLETE_SENTINEL), "");
    try {
      await fs.promises.rename(out, commitDir);
    } catch {
      // Another process placed the same commit first: keep theirs only if it passes safety validation.
      if (await cachedSkillsValid(cacheDir, commitDir)) return commitDir;
      await fs.promises.rm(commitDir, { recursive: true, force: true });
      await fs.promises.rename(out, commitDir);
    }
    return commitDir;
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Lists the copied folders in the repository's `info/exclude` (shared by every worktree). */
async function excludeFromGit(projectRoot: string, names: readonly string[]): Promise<boolean> {
  const [excludePath, prefix] = await Promise.all([
    runGit(["rev-parse", "--git-path", "info/exclude"], { cwd: projectRoot, timeoutMs: 10_000 }),
    runGit(["rev-parse", "--show-prefix"], { cwd: projectRoot, timeoutMs: 10_000 }),
  ]);
  if (excludePath.exitCode !== 0 || prefix.exitCode !== 0) return false;
  const file = path.resolve(projectRoot, excludePath.stdout.trim());
  // Never through a link: a repository whose `info/exclude` (or `info/`)
  // points elsewhere would have DAEX append to another checkout's file.
  const linked = async (target: string): Promise<boolean> =>
    fs.promises.lstat(target).then((stat) => stat.isSymbolicLink(), () => false);
  if (await linked(file) || await linked(path.dirname(file))) return false;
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

/**
 * Puts Expo's framework skills into `<projectRoot>/.daex/skills/`. Call it
 * only for a project that holds an Expo app. Idempotent: a project already
 * at the pinned commit is answered from its manifest without a download.
 */
export function syncExpoProjectSkills(
  projectRoot: string,
  options: { cacheDir?: string; logger?: Logger } = {},
): Promise<ExpoProjectSkillsResult> {
  // One sync per project at a time: a second one started mid-copy would read
  // the folders the first wrote, before its manifest names them, as the
  // project's own, and skip them for good.
  const root = path.resolve(projectRoot);
  // `C:\Work\App` and `c:\work\app` are one folder on Windows.
  const key = pathKey(root);
  const pending = syncsInFlight.get(key);
  if (pending) return pending;
  const started = syncProjectSkills(root, options).finally(() => syncsInFlight.delete(key));
  syncsInFlight.set(key, started);
  return started;
}

const syncsInFlight = new Map<string, Promise<ExpoProjectSkillsResult>>();

/** Replaced whole by a rename: a failed write never leaves the ownership record empty. */
function writeManifest(file: string, commit: string, skills: string[]): Promise<void> {
  return writeFileAtomicAsync(file, `${JSON.stringify({ commit, skills, source: EXPO_SKILLS_REPOSITORY } satisfies Manifest, null, 2)}\n`, { renameOnly: true });
}

/**
 * The skills folder and its manifest are the project's own files: a link in
 * either (a repository can commit one) could send DAEX's writes and deletes
 * outside the project, so a link that leaves the project is refused.
 */
async function assertSkillsFolderInProject(root: string, skillsDir: string, manifestPath: string): Promise<void> {
  const realRoot = await fs.promises.realpath(root).catch(() => root);
  let probe = skillsDir;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const realProbe = await fs.promises.realpath(probe).catch(() => probe);
  const manifestIsLink = await fs.promises.lstat(manifestPath).then((stat) => stat.isSymbolicLink(), () => false);
  if (!isPathInside(realProbe, realRoot) || manifestIsLink) {
    throw new Error(`${skillsDir} leads outside the project through a link; Expo skills were not synced.`);
  }
}

async function syncProjectSkills(root: string, options: { cacheDir?: string; logger?: Logger }): Promise<ExpoProjectSkillsResult> {
  const skillsDir = path.join(root, ".daex", "skills");
  const manifestPath = path.join(skillsDir, MANIFEST_NAME);
  await assertSkillsFolderInProject(root, skillsDir, manifestPath);
  const manifest = await readJsonOrNull<Manifest>(manifestPath);
  // The manifest is a file in the project, which a repository can commit: only
  // a framework skill name may come from it, never a path or another skill's name.
  const managed = new Set((Array.isArray(manifest?.skills) ? manifest.skills : []).filter(isDaexWrittenSkill));

  const ours = (name: string) => managed.has(name) || !fs.existsSync(path.join(skillsDir, name));
  const wanted = EXPO_FRAMEWORK_SKILLS.filter(ours);
  const skipped = EXPO_FRAMEWORK_SKILLS.filter((name) => !ours(name));
  // The last sync wrote this commit and every managed skill is still a symlink-free regular install (#35).
  let current = manifest?.commit === EXPO_SKILLS_COMMIT && managed.size === wanted.length;
  if (current) {
    for (const name of managed) {
      const skillDir = path.join(skillsDir, name);
      const doc = await fs.promises.lstat(path.join(skillDir, "SKILL.md")).catch(() => null);
      if (!doc || doc.isSymbolicLink() || !doc.isFile() || !(await validateTreeNoSymlinks(skillDir))) {
        current = false;
        break;
      }
    }
  }

  let installed: string[] = [];
  if (!current) {
    const cached = await ensureCachedSkills(path.resolve(options.cacheDir ?? defaultExpoSkillsCacheDir()));
    await fs.promises.mkdir(skillsDir, { recursive: true });
    // Ownership first, with no commit: a copy cut short stays DAEX's, and the
    // next sync (not current without the commit) finishes it.
    await writeManifest(manifestPath, "", [...new Set([...managed, ...wanted])]);
    // Excluded before the copy, so git never lists a folder mid-copy.
    await excludeFromGit(root, wanted).catch((error: unknown) => {
      options.logger?.warn("expo.skills_exclude_failed", { root, error: error instanceof Error ? error.message : String(error) });
    });
    const written: string[] = [];
    for (const name of wanted) {
      const from = path.join(cached, name);
      if (!fs.existsSync(from)) continue;
      const to = path.join(skillsDir, name);
      await fs.promises.rm(to, { recursive: true, force: true });
      await copySkillTreeNoSymlinks(from, to, skillsDir);
      written.push(name);
    }
    // A skill DAEX wrote before and did not write now (the pinned commit or the
    // list dropped it) goes; left on disk, it would read as the project's own.
    for (const name of managed) {
      if (!written.includes(name)) await fs.promises.rm(path.join(skillsDir, name), { recursive: true, force: true });
    }
    await writeManifest(manifestPath, EXPO_SKILLS_COMMIT, written);
    installed = written;
  }
  const gitExcluded = await excludeFromGit(root, current ? [...managed] : installed).catch((error: unknown) => {
    options.logger?.warn("expo.skills_exclude_failed", { root, error: error instanceof Error ? error.message : String(error) });
    return false;
  });
  options.logger?.info("expo.skills_synced", { root, installed: installed.length, skipped: skipped.length, alreadyCurrent: current });
  return { skillsDir, commit: EXPO_SKILLS_COMMIT, installed, skipped, alreadyCurrent: current, gitExcluded };
}
