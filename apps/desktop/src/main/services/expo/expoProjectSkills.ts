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
const EXPO_FRAMEWORK_SKILLS: readonly string[] = EXPO_SKILLS_PIN.skills;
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
async function ensureCachedSkills(cacheDir: string): Promise<string> {
  const commitDir = path.join(cacheDir, EXPO_SKILLS_COMMIT);
  if (cachedSkillsComplete(commitDir)) return commitDir;
  const staging = path.join(cacheDir, ".staging", `${EXPO_SKILLS_COMMIT}-${process.pid}-${randomUUID()}`);
  const repo = path.join(staging, "repo");
  const out = path.join(staging, "out");
  try {
    await fs.promises.mkdir(repo, { recursive: true });
    await git(["init", "--quiet"], repo);
    await git(["sparse-checkout", "set", "--no-cone", `/${EXPO_SKILLS_PIN.skillsPath}/`, `/${EXPO_SKILLS_PIN.licensePath}`], repo);
    await git(["fetch", "--quiet", "--depth", "1", "--filter=blob:none", EXPO_SKILLS_REPOSITORY, EXPO_SKILLS_COMMIT], repo);
    await git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"], repo);
    for (const name of EXPO_FRAMEWORK_SKILLS) {
      const from = path.join(repo, ...EXPO_SKILLS_PATH_SEGMENTS, name);
      if (!fs.existsSync(path.join(from, "SKILL.md"))) continue;
      await fs.promises.cp(from, path.join(out, name), { recursive: true });
      // MIT: the notice travels with each copy.
      await fs.promises.copyFile(path.join(repo, ...EXPO_SKILLS_LICENSE_SEGMENTS), path.join(out, name, "LICENSE"));
    }
    await fs.promises.writeFile(path.join(out, COMPLETE_SENTINEL), "");
    try {
      await fs.promises.rename(out, commitDir);
    } catch {
      // Another process placed the same commit first: keep theirs.
      if (cachedSkillsComplete(commitDir)) return commitDir;
      // A folder without its sentinel (a crash mid-copy) is not a copy.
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
  // The last sync wrote this commit and its skills are all still there.
  const current = manifest?.commit === EXPO_SKILLS_COMMIT
    && [...managed].every((name) => fs.existsSync(path.join(skillsDir, name, "SKILL.md")));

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
      await fs.promises.cp(from, to, { recursive: true });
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
