import crypto, { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPathInside, pathKey } from "../shared/pathCompare";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";

/**
 * Cursor's own agent-skill discovery, fed from an ADE-owned private directory.
 *
 * Cursor scans `<root>/.agents/skills/<name>/SKILL.md` for every workspace root
 * it is given (`LocalAgentOptions.dirs`, merged with `cwd`). ADE's bundled
 * skills live in the app's read-only resources, which is not a workspace root,
 * so they are copied into a private shim root that ADE then passes as an extra
 * `dirs` entry.
 *
 * Copies, not symlinks, on purpose:
 *   - Cursor's skill walker follows symlinks but then drops any skill whose
 *     `realpath` falls outside the allowed roots (the workspace roots
 *     themselves). A symlink into `/Applications/ADE.app/...` is discovered and
 *     then discarded unless the app's resources directory is ALSO handed over
 *     as a workspace root — which would widen Cursor's request-context
 *     workspace metadata and ADE's own path gates over the whole app bundle.
 *   - Symlink creation on Windows needs Developer Mode or SeCreateSymbolicLink.
 *     A copy behaves identically on every platform.
 *
 * The bundle is ~120 KB, so re-copying is cheap; it is still content-hashed so
 * an unchanged bundle does not rewrite the tree on every chat launch. The
 * hashing shape follows `legacySkillCleanupService.ts`, which is ADE's existing
 * precedent for "is this skill copy still the one we wrote?".
 *
 * This is NOT an install into a provider-global skill home (`~/.cursor/skills`
 * and friends). The shim root is ADE-owned and keyed per lane, so concurrent
 * chats cannot rebuild a tree another session is using; see
 * docs/features/agents/README.md, "Bundled skill distribution".
 */

/** Cursor's non-third-party project skill layout: `<root>/.agents/skills`. */
const SHIM_SKILLS_SEGMENTS = [".agents", "skills"] as const;
/**
 * Stamp lives at the shim root, never inside `.agents/skills` — Cursor reads
 * every child of the skills directory, so a manifest in there would be parsed
 * as a (broken) skill.
 */
const SHIM_STAMP_FILE = ".ade-cursor-skill-shim.json";
const SHIM_STAMP_VERSION = 2;
/**
 * Files modified within this window are treated as "racily clean" (same guard
 * as Git's index): on coarse-mtime filesystems like Linux ext4 (~4 ms jiffy),
 * back-to-back writes of equal length can share `(size, mtime, ctime, ino)`.
 * Re-hashing freshly written files avoids stale hits while unchanged bundled
 * and worktree skills (> 1 s old) skip `readFile` completely.
 */
const RACILY_CLEAN_WINDOW_MS = 1_000;
const MAX_SKILL_DIR_HASH_CACHE_ENTRIES = 512;
const MAX_BUNDLED_ROOT_CACHE_ENTRIES = 32;

type CachedSkillDirHash = {
  statSignature: string;
  digest: string;
};

type CachedBundledRoot = {
  skills: ReadonlyArray<{ name: string; dir: string; root: string; digest: string }>;
};

const skillDirHashCache = new Map<string, CachedSkillDirHash>();
const bundledRootCache = new Map<string, CachedBundledRoot>();
const shimBuildTails = new Map<string, Promise<void>>();

export function clearCursorAgentSkillShimCacheForTests(): void {
  skillDirHashCache.clear();
  bundledRootCache.clear();
}

function getCachedSkillDirDigest(cacheKey: string, statSignature: string): string | null {
  const cached = skillDirHashCache.get(cacheKey);
  if (!cached || cached.statSignature !== statSignature) return null;
  skillDirHashCache.delete(cacheKey);
  skillDirHashCache.set(cacheKey, cached);
  return cached.digest;
}

function setCachedSkillDirDigest(cacheKey: string, statSignature: string, digest: string): void {
  skillDirHashCache.delete(cacheKey);
  skillDirHashCache.set(cacheKey, { statSignature, digest });
  if (skillDirHashCache.size > MAX_SKILL_DIR_HASH_CACHE_ENTRIES) {
    const oldest = skillDirHashCache.keys().next();
    if (!oldest.done) skillDirHashCache.delete(oldest.value);
  }
}

function setCachedBundledRoot(rootKey: string, cachedRoot: CachedBundledRoot): void {
  if (cachedRoot.skills.length === 0) return;
  bundledRootCache.delete(rootKey);
  if (bundledRootCache.size >= MAX_BUNDLED_ROOT_CACHE_ENTRIES) {
    const oldest = bundledRootCache.keys().next();
    if (!oldest.done) bundledRootCache.delete(oldest.value);
  }
  bundledRootCache.set(rootKey, cachedRoot);
}

function isImmutableBundledSkillRoot(root: string): boolean {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath !== "string" || !resourcesPath.trim()) return false;
  try {
    return isPathInside(path.resolve(root), path.resolve(resourcesPath));
  } catch {
    return false;
  }
}

function statSignatureToken(stat: fs.Stats): string {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
}

function isRacilyClean(stat: fs.Stats, nowMs: number): boolean {
  return Math.abs(nowMs - stat.mtimeMs) < RACILY_CLEAN_WINDOW_MS;
}

async function serializeByShimRoot<T>(shimRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = pathKey(path.resolve(shimRoot));
  const prior = shimBuildTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.catch(() => {}).then(() => gate);
  shimBuildTails.set(key, tail);
  try {
    await prior.catch(() => {});
    return await fn();
  } finally {
    release();
    if (shimBuildTails.get(key) === tail) {
      shimBuildTails.delete(key);
    }
  }
}

export type CursorAgentSkillShim = {
  /** Workspace root to pass in `LocalAgentOptions.dirs`. */
  root: string;
  /** Skill directory names materialized under `<root>/.agents/skills`. */
  skillNames: string[];
  /** True when this call rewrote the tree; false when the stamp still matched. */
  refreshed: boolean;
};

export type CursorAgentSkillShimOutcome =
  | ({ ok: true } & CursorAgentSkillShim)
  | { ok: false; reason: string };

type DiscoveredSkill = { name: string; dir: string; root: string };
type DiscoveredSkillWithOptionalDigest = DiscoveredSkill & { digest?: string };

type StampFile = { version?: number; hash?: string; names?: unknown };

export function adeHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ADE_HOME?.trim() || resolveDefaultAdeHome(null);
}

/**
 * `<adeHome>/agent-skill-shims/cursor/<lane-key>`.
 *
 * Keyed per lane, not one shared root: two Cursor chats can be mid-launch at
 * once, and a rebuild replaces `skillsDir`. A shared root across lanes let one
 * launch delete the tree another live session had just been handed — on Windows
 * an open handle makes that `rmSync` throw `EPERM`, degrading a launch that
 * should have worked. Same rule and same `pathKey` input as
 * `qwenAdeSkillDefaultsPath`.
 */
export function cursorAgentSkillShimRoot(args: {
  env?: NodeJS.ProcessEnv;
  laneWorktreePath: string;
}): string {
  const env = args.env ?? process.env;
  const key = crypto
    .createHash("sha256")
    .update(pathKey(path.resolve(args.laneWorktreePath)))
    .digest("hex")
    .slice(0, 16);
  return path.join(adeHomeDir(env), "agent-skill-shims", "cursor", key);
}

export function cursorAgentSkillShimSkillsDir(shimRoot: string): string {
  return path.join(shimRoot, ...SHIM_SKILLS_SEGMENTS);
}

function assertInsideSkillRoot(resolvedPath: string, rootRealPath: string, sourceDir: string, entryName?: string): void {
  if (isPathInside(resolvedPath, rootRealPath)) return;
  if (entryName !== undefined) {
    throw new Error(`skill '${path.basename(sourceDir)}' links '${entryName}' outside its skill root`);
  }
  throw new Error(`skill '${path.basename(sourceDir)}' resolves outside its skill root`);
}

/**
 * Copy one skill directory into the shim, refusing to follow any link that
 * resolves outside the skill's own source root.
 *
 * `fs.cpSync(..., { dereference: true })` copies whatever a symlink points at.
 * A skill directory comes from a repo-controlled root (the lane's
 * `.agents/skills`), so a nested link to `~/.ssh/id_rsa` would otherwise be
 * materialized into the shim — a directory Cursor is then allowed to read.
 * Top-level skill directories may be links (that is why the copy dereferences),
 * so containment is checked against the root rather than banning links.
 */
function copySkillTree(sourceDir: string, destDir: string, rootRealPath: string): void {
  assertInsideSkillRoot(fs.realpathSync(sourceDir), rootRealPath, sourceDir);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    const dest = path.join(destDir, entry.name);
    let real: string;
    try {
      real = fs.realpathSync(source);
    } catch {
      throw new Error(`skill '${path.basename(sourceDir)}' has an unresolvable link at '${entry.name}'`);
    }
    assertInsideSkillRoot(real, rootRealPath, sourceDir, entry.name);
    const stat = fs.statSync(source);
    if (stat.isDirectory()) {
      copySkillTree(source, dest, rootRealPath);
      continue;
    }
    // A link to a directory is already recursed above; only regular files are
    // copied. Sockets/devices are skipped.
    if (stat.isFile()) fs.copyFileSync(source, dest);
  }
}

async function copySkillTreeAsync(sourceDir: string, destDir: string, rootRealPath: string): Promise<void> {
  assertInsideSkillRoot(await fs.promises.realpath(sourceDir), rootRealPath, sourceDir);
  await fs.promises.mkdir(destDir, { recursive: true });
  for (const entry of await fs.promises.readdir(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    const dest = path.join(destDir, entry.name);
    let real: string;
    try {
      real = await fs.promises.realpath(source);
    } catch {
      throw new Error(`skill '${path.basename(sourceDir)}' has an unresolvable link at '${entry.name}'`);
    }
    assertInsideSkillRoot(real, rootRealPath, sourceDir, entry.name);
    const stat = await fs.promises.stat(source);
    if (stat.isDirectory()) {
      await copySkillTreeAsync(source, dest, rootRealPath);
      continue;
    }
    if (stat.isFile()) await fs.promises.copyFile(source, dest);
  }
}

type SkillStatEntry =
  | { kind: "dir"; rel: string }
  | { kind: "file"; rel: string; full: string; sig: string }
  | { kind: "missing"; rel: string }
  | { kind: "unreadable"; rel: string };

function buildStatSignature(entries: readonly SkillStatEntry[]): string {
  return entries
    .map((entry) => (entry.kind === "file" ? `f:${entry.rel}:${entry.sig}` : `${entry.kind}:${entry.rel}`))
    .join("\n");
}

function assembleSkillsHash(skills: readonly DiscoveredSkill[], digests: readonly string[]): string {
  const hash = crypto.createHash("sha256");
  hash.update(`v${SHIM_STAMP_VERSION}\0`);
  for (let i = 0; i < skills.length; i += 1) {
    hash.update(`skill\0${skills[i]!.name}\0${digests[i]!}\0`);
  }
  return hash.digest("hex");
}

function collectSkillStatEntriesSync(
  dir: string,
  relative: string,
  nowMs: number,
  out: SkillStatEntry[],
  state: { cacheable: boolean },
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    state.cacheable = false;
    out.push({ kind: "unreadable", rel: relative });
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    let stat: fs.Stats;
    try {
      // `statSync`, not `lstatSync`: the copy dereferences, so the hash has to
      // describe what lands in the shim, not the link that produced it.
      stat = fs.statSync(full);
    } catch {
      state.cacheable = false;
      out.push({ kind: "missing", rel: childRelative });
      continue;
    }
    if (stat.isDirectory()) {
      out.push({ kind: "dir", rel: childRelative });
      collectSkillStatEntriesSync(full, childRelative, nowMs, out, state);
      continue;
    }
    if (!stat.isFile()) continue;
    if (isRacilyClean(stat, nowMs)) state.cacheable = false;
    out.push({ kind: "file", rel: childRelative, full, sig: statSignatureToken(stat) });
  }
}

async function collectSkillStatEntriesAsync(
  dir: string,
  relative: string,
  nowMs: number,
  out: SkillStatEntry[],
  state: { cacheable: boolean },
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    state.cacheable = false;
    out.push({ kind: "unreadable", rel: relative });
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(full);
    } catch {
      state.cacheable = false;
      out.push({ kind: "missing", rel: childRelative });
      continue;
    }
    if (stat.isDirectory()) {
      out.push({ kind: "dir", rel: childRelative });
      await collectSkillStatEntriesAsync(full, childRelative, nowMs, out, state);
      continue;
    }
    if (!stat.isFile()) continue;
    if (isRacilyClean(stat, nowMs)) state.cacheable = false;
    out.push({ kind: "file", rel: childRelative, full, sig: statSignatureToken(stat) });
  }
}

function computeSkillDirDigestSync(dir: string, nowMs: number): string {
  const entries: SkillStatEntry[] = [];
  const state = { cacheable: true };
  collectSkillStatEntriesSync(dir, "", nowMs, entries, state);
  const cacheKey = pathKey(path.resolve(dir));
  const statSignature = state.cacheable ? buildStatSignature(entries) : "";
  if (state.cacheable) {
    const cached = getCachedSkillDirDigest(cacheKey, statSignature);
    if (cached !== null) return cached;
  }

  const hash = crypto.createHash("sha256");
  let readFailed = false;
  for (const entry of entries) {
    if (entry.kind === "file") {
      hash.update(`file\0${entry.rel}\0`);
      try {
        hash.update(fs.readFileSync(entry.full));
      } catch {
        readFailed = true;
        hash.update("unreadable\0");
      }
      hash.update("\0");
    } else {
      hash.update(`${entry.kind}\0${entry.rel}\0`);
    }
  }
  const digest = hash.digest("hex");
  if (state.cacheable && !readFailed) {
    setCachedSkillDirDigest(cacheKey, statSignature, digest);
  }
  return digest;
}

async function computeSkillDirDigestAsync(dir: string, nowMs: number): Promise<string> {
  const entries: SkillStatEntry[] = [];
  const state = { cacheable: true };
  await collectSkillStatEntriesAsync(dir, "", nowMs, entries, state);
  const cacheKey = pathKey(path.resolve(dir));
  const statSignature = state.cacheable ? buildStatSignature(entries) : "";
  if (state.cacheable) {
    const cached = getCachedSkillDirDigest(cacheKey, statSignature);
    if (cached !== null) return cached;
  }

  const hash = crypto.createHash("sha256");
  let readFailed = false;
  for (const entry of entries) {
    if (entry.kind === "file") {
      hash.update(`file\0${entry.rel}\0`);
      try {
        hash.update(await fs.promises.readFile(entry.full));
      } catch {
        readFailed = true;
        hash.update("unreadable\0");
      }
      hash.update("\0");
    } else {
      hash.update(`${entry.kind}\0${entry.rel}\0`);
    }
  }
  const digest = hash.digest("hex");
  if (state.cacheable && !readFailed) {
    setCachedSkillDirDigest(cacheKey, statSignature, digest);
  }
  return digest;
}

/**
 * The skill directories Cursor can load from a single root, in sorted order.
 * A candidate must be a real directory holding a real `SKILL.md`; anything else
 * would materialize into a root Cursor silently skips.
 */
function discoverSkillsInRootSync(root: string): DiscoveredSkill[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: DiscoveredSkill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const name = entry.name;
    // `.claude-plugin` and other dotted siblings are packaging metadata, not
    // skills, and a dotted directory is pruned by Cursor's own scan anyway.
    if (name.startsWith(".")) continue;
    const dir = path.join(root, name);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      if (!fs.statSync(path.join(dir, "SKILL.md")).isFile()) continue;
    } catch {
      continue;
    }
    found.push({ name, dir, root });
  }
  return found;
}

async function discoverSkillsInRootAsync(root: string): Promise<DiscoveredSkill[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: DiscoveredSkill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const name = entry.name;
    if (name.startsWith(".")) continue;
    const dir = path.join(root, name);
    try {
      if (!(await fs.promises.stat(dir)).isDirectory()) continue;
      if (!(await fs.promises.stat(path.join(dir, "SKILL.md"))).isFile()) continue;
    } catch {
      continue;
    }
    found.push({ name, dir, root });
  }
  return found;
}

function discoverAndHashSkillsSync(roots: readonly string[]): { skills: DiscoveredSkill[]; hash: string } {
  const nowMs = Date.now();
  const byName = new Map<string, DiscoveredSkillWithOptionalDigest>();
  for (const root of roots) {
    const rootKey = pathKey(path.resolve(root));
    if (isImmutableBundledSkillRoot(root)) {
      let cachedRoot = bundledRootCache.get(rootKey);
      if (!cachedRoot) {
        cachedRoot = {
          skills: discoverSkillsInRootSync(root).map((skill) => ({
            ...skill,
            digest: computeSkillDirDigestSync(skill.dir, nowMs),
          })),
        };
        setCachedBundledRoot(rootKey, cachedRoot);
      }
      for (const skill of cachedRoot.skills) {
        if (!byName.has(skill.name)) byName.set(skill.name, skill);
      }
      continue;
    }
    for (const skill of discoverSkillsInRootSync(root)) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }
  }
  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const digests = skills.map((skill) => skill.digest ?? computeSkillDirDigestSync(skill.dir, nowMs));
  return { skills, hash: assembleSkillsHash(skills, digests) };
}

async function discoverAndHashSkillsAsync(roots: readonly string[]): Promise<{ skills: DiscoveredSkill[]; hash: string }> {
  const nowMs = Date.now();
  const byName = new Map<string, DiscoveredSkillWithOptionalDigest>();
  for (const root of roots) {
    const rootKey = pathKey(path.resolve(root));
    if (isImmutableBundledSkillRoot(root)) {
      let cachedRoot = bundledRootCache.get(rootKey);
      if (!cachedRoot) {
        const discovered = await discoverSkillsInRootAsync(root);
        const withDigests = await Promise.all(
          discovered.map(async (skill) => ({
            ...skill,
            digest: await computeSkillDirDigestAsync(skill.dir, nowMs),
          })),
        );
        cachedRoot = { skills: withDigests };
        setCachedBundledRoot(rootKey, cachedRoot);
      }
      for (const skill of cachedRoot.skills) {
        if (!byName.has(skill.name)) byName.set(skill.name, skill);
      }
      continue;
    }
    for (const skill of await discoverSkillsInRootAsync(root)) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }
  }
  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const digests = await Promise.all(
    skills.map(async (skill) => skill.digest ?? computeSkillDirDigestAsync(skill.dir, nowMs)),
  );
  return { skills, hash: assembleSkillsHash(skills, digests) };
}

function parseStampText(raw: string): StampFile | null {
  try {
    const parsed = JSON.parse(raw) as StampFile;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function serializeStamp(hash: string, skillNames: readonly string[]): string {
  return `${JSON.stringify({ version: SHIM_STAMP_VERSION, hash, names: skillNames }, null, 2)}\n`;
}

function stampHeaderMatches(stamp: StampFile | null, hash: string, skills: readonly DiscoveredSkill[]): boolean {
  if (!stamp || stamp.version !== SHIM_STAMP_VERSION || stamp.hash !== hash) return false;
  const names = Array.isArray(stamp.names) ? stamp.names : null;
  if (!names || names.length !== skills.length) return false;
  const nameSet = new Set(names);
  return skills.every((skill) => nameSet.has(skill.name));
}

function readStamp(stampPath: string): StampFile | null {
  try {
    return parseStampText(fs.readFileSync(stampPath, "utf8"));
  } catch {
    return null;
  }
}

async function readStampAsync(stampPath: string): Promise<StampFile | null> {
  try {
    return parseStampText(await fs.promises.readFile(stampPath, "utf8"));
  } catch {
    return null;
  }
}

function stampMatches(stamp: StampFile | null, hash: string, skills: readonly DiscoveredSkill[], skillsDir: string): boolean {
  if (!stampHeaderMatches(stamp, hash, skills)) return false;
  for (const skill of skills) {
    // A matching stamp over a tree someone deleted underneath us is not a
    // reason to hand Cursor an empty root.
    try {
      if (!fs.statSync(path.join(skillsDir, skill.name, "SKILL.md")).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function stampMatchesAsync(
  stamp: StampFile | null,
  hash: string,
  skills: readonly DiscoveredSkill[],
  skillsDir: string,
): Promise<boolean> {
  if (!stampHeaderMatches(stamp, hash, skills)) return false;
  const checks = await Promise.all(
    skills.map(async (skill) => {
      try {
        return (await fs.promises.stat(path.join(skillsDir, skill.name, "SKILL.md"))).isFile();
      } catch {
        return false;
      }
    }),
  );
  return checks.every(Boolean);
}

/**
 * Materialize the bundled skills into the shim root and return the root to pass
 * as an extra Cursor workspace dir.
 *
 * Never throws: a shim ADE cannot write is a degraded chat launch, not a failed
 * one. The caller logs `reason` and falls back to the env var plus prompt
 * pointer it shipped before this existed.
 */
export function prepareCursorAgentSkillShim(args: {
  skillRoots: readonly string[];
  shimRoot: string;
}): CursorAgentSkillShimOutcome {
  try {
    const { skills, hash } = discoverAndHashSkillsSync(args.skillRoots);
    if (!skills.length) return { ok: false, reason: "no_bundled_skills" };

    const skillsDir = cursorAgentSkillShimSkillsDir(args.shimRoot);
    const stampPath = path.join(args.shimRoot, SHIM_STAMP_FILE);
    const skillNames = skills.map((skill) => skill.name);

    if (stampMatches(readStamp(stampPath), hash, skills, skillsDir)) {
      return { ok: true, root: args.shimRoot, skillNames, refreshed: false };
    }

    // The stamp is written last, so an interrupted rebuild leaves a stale or
    // absent stamp and the next launch redoes the copy rather than advertising
    // a half-written tree.
    fs.rmSync(stampPath, { force: true });
    fs.rmSync(skillsDir, { recursive: true, force: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    for (const skill of skills) {
      // Real copies, resolved link-by-link with containment: Cursor drops any
      // skill whose realpath escapes the roots it was given, and Windows cannot
      // recreate symlinks — but a link that escapes the skill's own root is
      // refused rather than materialized into a Cursor-readable directory.
      copySkillTree(skill.dir, path.join(skillsDir, skill.name), fs.realpathSync(skill.root));
    }
    fs.writeFileSync(stampPath, serializeStamp(hash, skillNames));
    return { ok: true, root: args.shimRoot, skillNames, refreshed: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Non-blocking counterpart to `prepareCursorAgentSkillShim` for async agent
 * launch paths (Cursor SDK, Antigravity, Devin). Serializes per `shimRoot` and
 * stages copies into a sibling directory before publishing so concurrent
 * launches in the same lane cannot interleave deletions and copies. Never throws.
 */
export async function prepareCursorAgentSkillShimAsync(args: {
  skillRoots: readonly string[];
  shimRoot: string;
}): Promise<CursorAgentSkillShimOutcome> {
  return await serializeByShimRoot(args.shimRoot, async () => {
    try {
      const { skills, hash } = await discoverAndHashSkillsAsync(args.skillRoots);
      if (!skills.length) return { ok: false, reason: "no_bundled_skills" };

      const skillsDir = cursorAgentSkillShimSkillsDir(args.shimRoot);
      const stampPath = path.join(args.shimRoot, SHIM_STAMP_FILE);
      const skillNames = skills.map((skill) => skill.name);

      if (await stampMatchesAsync(await readStampAsync(stampPath), hash, skills, skillsDir)) {
        return { ok: true, root: args.shimRoot, skillNames, refreshed: false };
      }

      const stagingDir = path.join(path.dirname(skillsDir), `skills.staging-${process.pid}-${randomUUID()}`);
      try {
        await fs.promises.mkdir(stagingDir, { recursive: true });
        for (const skill of skills) {
          await copySkillTreeAsync(
            skill.dir,
            path.join(stagingDir, skill.name),
            await fs.promises.realpath(skill.root),
          );
        }
        await fs.promises.rm(stampPath, { force: true });
        await fs.promises.rm(skillsDir, { recursive: true, force: true });
        await fs.promises.rename(stagingDir, skillsDir);
        await fs.promises.writeFile(stampPath, serializeStamp(hash, skillNames));
      } catch (rebuildError) {
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        throw rebuildError;
      }
      return { ok: true, root: args.shimRoot, skillNames, refreshed: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  });
}

export type CursorAgentSkillDirsDecision = {
  /** Value for `LocalAgentOptions.dirs`. Empty when nothing is delivered. */
  dirs: string[];
  delivered: boolean;
  /** Count of ADE skill roots considered, for `agent_chat.skill_delivery`. */
  rootCount: number;
  skillCount: number;
  refreshed: boolean;
  reason?: string;
};

/**
 * Whether Cursor will actually load project-layer extensibility for a session.
 *
 * `LocalAgentOptions.dirs` only reaches the skill walker when the SDK resolves
 * `includeProjectExtensibility` true, and it derives that from
 * `local.settingSources` containing `project` (or `all`). Orchestration leads
 * run on `["user","team","mdm"]` (`cursorSdkSettingSources`), so handing them
 * `dirs` would materialize a shim that Cursor then ignores.
 */
export function cursorLoadsProjectSkills(settingSources: readonly string[]): boolean {
  return settingSources.includes("all") || settingSources.includes("project");
}

function declineSkillDirsDecision(args: {
  personalSession: boolean;
  settingSources: readonly string[];
  skillRoots: readonly string[];
}): CursorAgentSkillDirsDecision | null {
  const base = { dirs: [] as string[], delivered: false, rootCount: args.skillRoots.length, skillCount: 0, refreshed: false };
  // A personal chat has no project, lane, or repository identity; ADE's skills
  // are all project work tools. Same rule Codex runs (`agentSkillRoots`).
  if (args.personalSession) return { ...base, reason: "personal_session" };
  if (!cursorLoadsProjectSkills(args.settingSources)) {
    return { ...base, reason: "project_setting_source_disabled" };
  }
  if (!args.skillRoots.length) return { ...base, reason: "no_existing_roots" };
  return null;
}

function outcomeToSkillDirsDecision(
  rootCount: number,
  outcome: CursorAgentSkillShimOutcome,
): CursorAgentSkillDirsDecision {
  if (!outcome.ok) {
    return { dirs: [], delivered: false, rootCount, skillCount: 0, refreshed: false, reason: outcome.reason };
  }
  return {
    dirs: [outcome.root],
    delivered: true,
    rootCount,
    skillCount: outcome.skillNames.length,
    refreshed: outcome.refreshed,
  };
}

/**
 * The full decision for one Cursor chat launch: who gets ADE's bundled skills
 * through Cursor's native discovery, and what `dirs` to pass.
 *
 * Never throws. Every "no" carries a `reason` so a chat that silently loses its
 * skills is visible in `agent_chat.skill_delivery` instead of being inferred
 * from transcripts.
 */
export function resolveCursorAgentSkillDirs(args: {
  personalSession: boolean;
  settingSources: readonly string[];
  skillRoots: readonly string[];
  shimRoot: string;
}): CursorAgentSkillDirsDecision {
  const declined = declineSkillDirsDecision(args);
  if (declined) return declined;
  const outcome = prepareCursorAgentSkillShim({ skillRoots: args.skillRoots, shimRoot: args.shimRoot });
  return outcomeToSkillDirsDecision(args.skillRoots.length, outcome);
}

/**
 * Async counterpart to `resolveCursorAgentSkillDirs` for non-blocking chat
 * launches (Cursor SDK, Antigravity, Devin). Never throws.
 */
export async function resolveCursorAgentSkillDirsAsync(args: {
  personalSession: boolean;
  settingSources: readonly string[];
  skillRoots: readonly string[];
  shimRoot: string;
}): Promise<CursorAgentSkillDirsDecision> {
  const declined = declineSkillDirsDecision(args);
  if (declined) return declined;
  const outcome = await prepareCursorAgentSkillShimAsync({ skillRoots: args.skillRoots, shimRoot: args.shimRoot });
  return outcomeToSkillDirsDecision(args.skillRoots.length, outcome);
}
