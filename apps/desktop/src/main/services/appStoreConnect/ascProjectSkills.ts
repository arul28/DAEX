import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit } from "../git/git";
import { isPathInside, pathKey } from "../shared/pathCompare";
import { writeFileAtomicAsync } from "../state/durableFile";
import type { Logger } from "../logging/logger";
import { defaultExpoGoCacheDir } from "../expo/expoGoCache";
import { readJsonOrNull } from "../expo/expoProjectDetect";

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

const ASC_SKILLS_REPOSITORY = "https://github.com/rorkai/app-store-connect-cli-skills";

/** Bump to adopt newer upstream asc skills; projects refresh on their next sync. */
export const ASC_SKILLS_COMMIT = "945adb1c60371a792bf10c7fdc2c4dbae3d5795f";

/**
 * Non-conflicting upstream skills. Deliberately excludes `asc-cli-usage`,
 * `asc-signing-setup`, `asc-app-create-ui` (superseded by `asc web apps create`),
 * and `asc-wall-submit`.
 */
export const ASC_ALLOWLISTED_SKILLS = [
  "asc-ad-hoc-distribution",
  "asc-analytics-reports",
  "asc-aso-audit",
  "asc-build-lifecycle",
  "asc-crash-triage",
  "asc-id-resolver",
  "asc-in-app-events",
  "asc-localize-metadata",
  "asc-metadata-sync",
  "asc-notarization",
  "asc-ppp-pricing",
  "asc-release-flow",
  "asc-revenuecat-catalog-sync",
  "asc-screenshot-resize",
  "asc-shots-pipeline",
  "asc-submission-health",
  "asc-subscription-localization",
  "asc-testflight-orchestration",
  "asc-whats-new-writer",
  "asc-workflow",
  "asc-xcode-build",
] as const;

export const ASC_SKILL_PREAMBLE = [
  "> DAEX routing and credentials win; use `daex asc` instead of raw `asc`.",
  "> Skip any manual key, `.p8`, profile, or `asc auth login` setup in this guide.",
  "> See the bundled `daex-asc` skill for DAEX connection and build rules.",
].join("\n");

const MANIFEST_NAME = ".daex-asc-skills.json";
const EXCLUDE_MARKER = "# DAEX: App Store Connect agent skills (daex asc)";
const COMPLETE_SENTINEL = ".complete";
const GIT_FETCH_TIMEOUT_MS = 120_000;

type Manifest = { commit: string; skills: string[]; source: string };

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

async function git(args: string[], cwd: string): Promise<void> {
  const result = await runGit(args, { cwd, timeoutMs: GIT_FETCH_TIMEOUT_MS });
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

async function ensureCachedSkills(cacheDir: string): Promise<string> {
  const commitDir = path.join(cacheDir, ASC_SKILLS_COMMIT);
  if (cachedSkillsComplete(commitDir)) return commitDir;
  const staging = path.join(cacheDir, ".staging", `${ASC_SKILLS_COMMIT}-${process.pid}-${randomUUID()}`);
  const repo = path.join(staging, "repo");
  const out = path.join(staging, "out");
  try {
    await fs.promises.mkdir(repo, { recursive: true });
    await git(["init", "--quiet"], repo);
    await git(["sparse-checkout", "set", "--no-cone", "/skills/", "/LICENSE"], repo);
    await git(["fetch", "--quiet", "--depth", "1", "--filter=blob:none", ASC_SKILLS_REPOSITORY, ASC_SKILLS_COMMIT], repo);
    await git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"], repo);
    const licenseSrc = path.join(repo, "LICENSE");
    const hasLicense = fs.existsSync(licenseSrc);
    for (const name of ASC_ALLOWLISTED_SKILLS) {
      const from = path.join(repo, "skills", name);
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
  options: { cacheDir?: string; logger?: Logger } = {},
): Promise<AscProjectSkillsResult> {
  const root = path.resolve(projectRoot);
  const key = pathKey(root);
  const pending = syncsInFlight.get(key);
  if (pending) return pending;
  const started = syncProjectSkills(root, options).finally(() => syncsInFlight.delete(key));
  syncsInFlight.set(key, started);
  return started;
}

function writeManifest(file: string, commit: string, skills: string[]): Promise<void> {
  return writeFileAtomicAsync(
    file,
    `${JSON.stringify({ commit, skills, source: ASC_SKILLS_REPOSITORY } satisfies Manifest, null, 2)}\n`,
    { renameOnly: true },
  );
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
  options: { cacheDir?: string; logger?: Logger },
): Promise<AscProjectSkillsResult> {
  const skillsDir = path.join(root, ".daex", "skills");
  const manifestPath = path.join(skillsDir, MANIFEST_NAME);
  await assertSkillsFolderInProject(root, skillsDir, manifestPath);
  const manifest = await readJsonOrNull<Manifest>(manifestPath);
  const managed = new Set((Array.isArray(manifest?.skills) ? manifest.skills : []).filter(isDaexWrittenAscSkill));

  const pathExistsOrSymlink = (targetPath: string): boolean => {
    try {
      fs.lstatSync(targetPath);
      return true;
    } catch {
      return false;
    }
  };
  const ours = (name: string) => managed.has(name) || !pathExistsOrSymlink(path.join(skillsDir, name));
  const wanted = ASC_ALLOWLISTED_SKILLS.filter(ours);
  const skipped = ASC_ALLOWLISTED_SKILLS.filter((name) => !ours(name));
  const current = manifest?.commit === ASC_SKILLS_COMMIT
    && [...managed].every((name) => fs.existsSync(path.join(skillsDir, name, "SKILL.md")));

  let installed: string[] = [];
  if (!current) {
    const cached = await ensureCachedSkills(path.resolve(options.cacheDir ?? defaultAscSkillsCacheDir()));
    await fs.promises.mkdir(skillsDir, { recursive: true });
    await writeManifest(manifestPath, "", [...new Set([...managed, ...wanted])]);
    await excludeFromGit(root, wanted).catch((error: unknown) => {
      options.logger?.warn("asc.skills_exclude_failed", { root, error: error instanceof Error ? error.message : String(error) });
    });
    const written: string[] = [];
    for (const name of wanted) {
      const from = path.join(cached, name);
      if (!fs.existsSync(from)) continue;
      const to = path.join(skillsDir, name);
      await fs.promises.rm(to, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await fs.promises.cp(from, to, { recursive: true });
      written.push(name);
    }
    for (const name of managed) {
      if (!written.includes(name)) await fs.promises.rm(path.join(skillsDir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    await writeManifest(manifestPath, ASC_SKILLS_COMMIT, written);
    installed = written;
  }
  const gitExcluded = await excludeFromGit(root, current ? [...managed] : installed).catch((error: unknown) => {
    options.logger?.warn("asc.skills_exclude_failed", { root, error: error instanceof Error ? error.message : String(error) });
    return false;
  });
  options.logger?.info("asc.skills_synced", { root, installed: installed.length, skipped: skipped.length, alreadyCurrent: current });
  return { skillsDir, commit: ASC_SKILLS_COMMIT, installed, skipped, alreadyCurrent: current, gitExcluded };
}
