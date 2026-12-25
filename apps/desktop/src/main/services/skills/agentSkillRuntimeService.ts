import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ADE_AGENT_SKILLS_DIRS_ENV,
  ADE_BUNDLED_AGENT_SKILLS_DIR_ENV,
  adeWithheldAgentSkills,
  getAdeAgentSkillRootsForPrompt,
  joinAdeAgentSkillRoots,
  setAgentSkillRootFilter,
  splitAdeAgentSkillRoots,
  withLegacyAgentSkillNames,
} from "../../../shared/agentSkillRoots";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { pathsEqual } from "../shared/pathCompare";
import { adeHomeDir } from "./cursorAgentSkillShim";

export type RuntimeAgentSkill = {
  name?: string;
  description?: string;
};

export type CodexSkillsListResponse = {
  skills?: RuntimeAgentSkill[];
  data?: Array<{ cwd?: string; skills?: RuntimeAgentSkill[] }>;
};

export function agentSkillRootExists(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function existingAgentSkillRoots(env: NodeJS.ProcessEnv): string[] {
  return splitAdeAgentSkillRoots(env[ADE_AGENT_SKILLS_DIRS_ENV]).filter(agentSkillRootExists);
}

/**
 * The prompt- and env-facing bundled skill roots, filtered against the disk.
 *
 * Every Node-side caller uses this instead of the shared helper. The shared
 * helper cannot stat, because the renderer bundles it, so a caller that skips
 * this wrapper advertises roots that may not exist.
 */
export function adePromptAgentSkillRoots(options: {
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string | null;
  cwd?: string | null;
  /** The env builder: the variable keeps every root, and each launch filters what it passes on. */
  includeWithheld?: boolean;
} = {}): string[] {
  return getAdeAgentSkillRootsForPrompt({ ...options, exists: agentSkillRootExists });
}

/**
 * `<adeHome>/agent-skill-shims/filtered`: the filtered mirrors' parent.
 *
 * Under the user's ADE home, never the shared temp dir: a mirror is loaded as
 * a Claude plugin (hooks included), so a predictable path another local user
 * could pre-create would hand them code execution in every chat.
 */
export function filteredAgentSkillMirrorParent(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(adeHomeDir(env), "agent-skill-shims", "filtered");
}

function mirrorParentTrustedRoot(dir: string): string {
  const defaultParent = filteredAgentSkillMirrorParent();
  return pathsEqual(dir, defaultParent) ? adeHomeDir() : path.dirname(dir);
}

/**
 * Creates `dir` owner-only, or proves an existing one is a real directory this
 * user owns and lives at its own place (no symlinked parent/target), and
 * tightens it to 0700. Throws otherwise. Windows has no POSIX owner or mode
 * here; the ADE home under the user profile is already private.
 */
function ensurePrivateMirrorParent(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !isAtOwnPlace(mirrorParentTrustedRoot(dir), dir)) {
    throw new Error(`Skill mirror parent is not a directory: ${dir}`);
  }
  if (process.platform === "win32") return;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Skill mirror parent is owned by another user: ${dir}`);
  }
  if ((stat.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

async function ensurePrivateMirrorParentAsync(dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.promises.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !isAtOwnPlace(mirrorParentTrustedRoot(dir), dir)) {
    throw new Error(`Skill mirror parent is not a directory: ${dir}`);
  }
  if (process.platform === "win32") return;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`Skill mirror parent is owned by another user: ${dir}`);
  }
  if ((stat.mode & 0o077) !== 0) await fs.promises.chmod(dir, 0o700);
}

async function removeMirrorTreeSafeAsync(mirrorParent: string, target: string): Promise<void> {
  if (!isAtOwnPlace(mirrorParentTrustedRoot(mirrorParent), mirrorParent)) return;
  if (!isAtOwnPlace(mirrorParent, target)) return;
  await fs.promises.rm(target, { recursive: true, force: true });
}

function removeMirrorTreeSafeSync(mirrorParent: string, target: string): void {
  if (!isAtOwnPlace(mirrorParentTrustedRoot(mirrorParent), mirrorParent)) return;
  if (!isAtOwnPlace(mirrorParent, target)) return;
  fs.rmSync(target, { recursive: true, force: true });
}

/** Latest mirror path per (canonical root, withheld set) in this process. */
const filteredSkillRootMirrors = new Map<string, string>();
/** In-flight async mirror builds keyed by versioned mirror path to deduplicate work. */
const pendingFilteredSkillRootMirrors = new Map<string, Promise<string>>();
/** In-flight async fingerprint refresh checks keyed by `(canonical, withheldKey)`. */
const pendingMirrorRefreshChecks = new Map<string, Promise<void>>();
/** Cooldown timestamps per `(canonical, withheldKey)` so rapid launches don't re-walk the tree repeatedly. */
const lastMirrorRefreshCheckAt = new Map<string, number>();
/** Last mtime touch per mirror path so active mirrors stay fresh against 7-day startup pruning. */
const lastMirrorTouchedAt = new Map<string, number>();
const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WINDOWS_RENAME_RETRY_DELAYS_MS = [25, 75, 150] as const;
const MAX_SKILL_FINGERPRINT_DEPTH = 6;
const MIRROR_REFRESH_CHECK_COOLDOWN_MS = 5_000;
const MIRROR_TOUCH_INTERVAL_MS = 60 * 60_000;
/** Only prune superseded mirror directories on startup once untouched for at least 7 days. */
const STALE_MIRROR_PRUNE_AGE_MS = 7 * 24 * 60 * 60_000;
const VERSIONED_MIRROR_NAME_RE = /^([0-9a-f]{16})-[0-9a-f]{12}$/;
let startupMirrorPruneDone = false;

function touchMirrorInUse(mirror: string): void {
  const now = Date.now();
  if (now - (lastMirrorTouchedAt.get(mirror) ?? 0) < MIRROR_TOUCH_INTERVAL_MS) return;
  lastMirrorTouchedAt.set(mirror, now);
  const ts = new Date(now);
  void fs.promises.utimes(mirror, ts, ts).catch(() => undefined);
}

function mirrorBaseHash(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function versionedMirrorPath(mirrorParent: string, baseHash: string, fingerprint: string): string {
  return path.join(mirrorParent, `${baseHash}-${fingerprint.slice(0, 12)}`);
}

function collectSkillTreeFingerprintSync(
  dir: string,
  relPrefix: string,
  withheldSet: ReadonlySet<string> | null,
  parts: string[],
  depth = 0,
): void {
  if (depth > MAX_SKILL_FINGERPRINT_DEPTH) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    parts.push(`${relPrefix}:?`);
    return;
  }
  const names = entries
    .map((entry) => entry.name)
    .filter((name) => !withheldSet || !withheldSet.has(name))
    .sort();
  for (const name of names) {
    const fullPath = path.join(dir, name);
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        parts.push(`${relPath}:l:${Math.floor(stat.mtimeMs)}:${stat.size}`);
      } else if (stat.isDirectory()) {
        parts.push(`${relPath}:d`);
        collectSkillTreeFingerprintSync(fullPath, relPath, null, parts, depth + 1);
      } else {
        parts.push(`${relPath}:f:${Math.floor(stat.mtimeMs)}:${stat.size}`);
      }
    } catch {
      parts.push(`${relPath}:?`);
    }
  }
}

async function collectSkillTreeFingerprintAsync(
  dir: string,
  relPrefix: string,
  withheldSet: ReadonlySet<string> | null,
  parts: string[],
  depth = 0,
): Promise<void> {
  if (depth > MAX_SKILL_FINGERPRINT_DEPTH) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    parts.push(`${relPrefix}:?`);
    return;
  }
  const names = entries
    .map((entry) => entry.name)
    .filter((name) => !withheldSet || !withheldSet.has(name))
    .sort();
  for (const name of names) {
    const fullPath = path.join(dir, name);
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    try {
      const stat = await fs.promises.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        parts.push(`${relPath}:l:${Math.floor(stat.mtimeMs)}:${stat.size}`);
      } else if (stat.isDirectory()) {
        parts.push(`${relPath}:d`);
        await collectSkillTreeFingerprintAsync(fullPath, relPath, null, parts, depth + 1);
      } else {
        parts.push(`${relPath}:f:${Math.floor(stat.mtimeMs)}:${stat.size}`);
      }
    } catch {
      parts.push(`${relPath}:?`);
    }
  }
}

function computeSkillRootFingerprintSync(
  canonical: string,
  withheldSet: ReadonlySet<string>,
): string {
  const parts: string[] = [];
  collectSkillTreeFingerprintSync(canonical, "", withheldSet, parts);
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

async function computeSkillRootFingerprintAsync(
  canonical: string,
  withheldSet: ReadonlySet<string>,
): Promise<string> {
  const parts: string[] = [];
  await collectSkillTreeFingerprintAsync(canonical, "", withheldSet, parts);
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

function findExistingVersionedMirrorSync(mirrorParent: string, baseHash: string): string | null {
  try {
    const prefix = `${baseHash}-`;
    let bestPath: string | null = null;
    let bestMtime = -1;
    for (const entry of fs.readdirSync(mirrorParent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!entry.name.startsWith(prefix) || entry.name.endsWith(".tmp")) continue;
      const candidate = path.join(mirrorParent, entry.name);
      try {
        const mtime = fs.statSync(candidate).mtimeMs;
        if (mtime > bestMtime) {
          bestMtime = mtime;
          bestPath = candidate;
        }
      } catch {
        // best effort
      }
    }
    return bestPath;
  } catch {
    return null;
  }
}

async function pruneStaleFilteredMirrorsAsync(
  mirrorParent: string,
  keepBasenames: ReadonlySet<string>,
): Promise<void> {
  if (!isAtOwnPlace(mirrorParentTrustedRoot(mirrorParent), mirrorParent)) return;
  try {
    const cutoff = Date.now() - STALE_MIRROR_PRUNE_AGE_MS;
    const activeBasenames = new Set<string>(keepBasenames);
    for (const active of filteredSkillRootMirrors.values()) {
      activeBasenames.add(path.basename(active));
    }
    const entries = await fs.promises.readdir(mirrorParent);
    // Group versioned mirrors by `baseHash` so every withheld-skill set
    // (including personal chats or other brains) always keeps its newest
    // version untouched regardless of age.
    const versionsByBase = new Map<string, Array<{ name: string; fullPath: string; mtimeMs: number }>>();
    const legacyByBase = new Map<string, Array<{ name: string; fullPath: string; mtimeMs: number }>>();
    for (const name of entries) {
      if (name.endsWith(".tmp")) continue;
      const fullPath = path.join(mirrorParent, name);
      if (!isAtOwnPlace(mirrorParent, fullPath)) continue;
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(fullPath);
      } catch {
        continue;
      }
      const versionMatch = VERSIONED_MIRROR_NAME_RE.exec(name);
      if (versionMatch) {
        const base = versionMatch[1]!;
        const list = versionsByBase.get(base) ?? [];
        list.push({ name, fullPath, mtimeMs: stat.mtimeMs });
        versionsByBase.set(base, list);
        continue;
      }
      const legacyBase = name.endsWith(".fingerprint") ? name.slice(0, -".fingerprint".length) : name;
      if (/^[0-9a-f]{16}$/.test(legacyBase)) {
        const list = legacyByBase.get(legacyBase) ?? [];
        list.push({ name, fullPath, mtimeMs: stat.mtimeMs });
        legacyByBase.set(legacyBase, list);
      }
    }
    for (const [base, versions] of versionsByBase) {
      versions.sort((a, b) => b.mtimeMs - a.mtimeMs);
      // Always retain index 0 (the newest mirror for this `baseHash`).
      for (const candidate of versions.slice(1)) {
        if (activeBasenames.has(candidate.name)) continue;
        if (candidate.mtimeMs > 0 && candidate.mtimeMs < cutoff) {
          await removeMirrorTreeSafeAsync(mirrorParent, candidate.fullPath).catch(() => undefined);
        }
      }
      for (const legacy of legacyByBase.get(base) ?? []) {
        if (activeBasenames.has(legacy.name)) continue;
        if (legacy.mtimeMs > 0 && legacy.mtimeMs < cutoff) {
          await removeMirrorTreeSafeAsync(mirrorParent, legacy.fullPath).catch(() => undefined);
        }
      }
    }
  } catch {
    // Best effort.
  }
}

async function renameMirrorWithRetryAsync(mirrorParent: string, staging: string, mirror: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rename(staging, mirror);
      return;
    } catch (error) {
      if (agentSkillRootExists(mirror)) {
        // Another process finished staging the exact same content-addressed mirror.
        await removeMirrorTreeSafeAsync(mirrorParent, staging).catch(() => undefined);
        return;
      }
      const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
      if (
        process.platform !== "win32"
        || !WINDOWS_RENAME_RETRY_CODES.has(code)
        || attempt >= WINDOWS_RENAME_RETRY_DELAYS_MS.length
      ) {
        throw error;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]!);
        timer.unref?.();
      });
    }
  }
}

async function stageFilteredSkillMirrorAsync(args: {
  root: string;
  canonical: string;
  key: string;
  baseHash: string;
  mirrorParent: string;
  mirror: string;
  fallbackMirror: string | null;
  withheldSet: ReadonlySet<string>;
}): Promise<string> {
  const existing = pendingFilteredSkillRootMirrors.get(args.mirror);
  if (existing) return await existing;
  let run!: Promise<string>;
  run = (async (): Promise<string> => {
    let staging: string | null = null;
    try {
      await ensurePrivateMirrorParentAsync(args.mirrorParent);
      if (agentSkillRootExists(args.mirror)) {
        filteredSkillRootMirrors.set(args.key, args.mirror);
        touchMirrorInUse(args.mirror);
        return args.mirror;
      }
      staging = `${args.mirror}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      await fs.promises.cp(args.canonical, staging, {
        recursive: true,
        filter: (source) => !args.withheldSet.has(path.relative(args.canonical, source).split(path.sep)[0] ?? ""),
      });
      await renameMirrorWithRetryAsync(args.mirrorParent, staging, args.mirror);
      staging = null;
      filteredSkillRootMirrors.set(args.key, args.mirror);
      touchMirrorInUse(args.mirror);
      return args.mirror;
    } catch (error) {
      console.warn("[skills] filtered skill mirror failed", error instanceof Error ? error.message : String(error));
      if (staging) {
        await removeMirrorTreeSafeAsync(args.mirrorParent, staging).catch(() => undefined);
      }
      if (agentSkillRootExists(args.mirror)) {
        filteredSkillRootMirrors.set(args.key, args.mirror);
        touchMirrorInUse(args.mirror);
        return args.mirror;
      }
      const cached = filteredSkillRootMirrors.get(args.key);
      if (cached && cached !== args.root && agentSkillRootExists(cached)) return cached;
      if (args.fallbackMirror && agentSkillRootExists(args.fallbackMirror)) {
        filteredSkillRootMirrors.set(args.key, args.fallbackMirror);
        return args.fallbackMirror;
      }
      return args.root;
    } finally {
      if (pendingFilteredSkillRootMirrors.get(args.mirror) === run) {
        pendingFilteredSkillRootMirrors.delete(args.mirror);
      }
    }
  })();
  pendingFilteredSkillRootMirrors.set(args.mirror, run);
  return await run;
}

function scheduleAsyncMirrorRefresh(args: {
  root: string;
  canonical: string;
  key: string;
  baseHash: string;
  mirrorParent: string;
  currentMirror: string;
  withheldSet: ReadonlySet<string>;
}): void {
  if (pendingMirrorRefreshChecks.has(args.key)) return;
  const now = Date.now();
  if (now - (lastMirrorRefreshCheckAt.get(args.key) ?? 0) < MIRROR_REFRESH_CHECK_COOLDOWN_MS) return;
  lastMirrorRefreshCheckAt.set(args.key, now);
  let check!: Promise<void>;
  check = (async () => {
    try {
      const fingerprint = await computeSkillRootFingerprintAsync(args.canonical, args.withheldSet);
      const expectedMirror = versionedMirrorPath(args.mirrorParent, args.baseHash, fingerprint);
      if (pathsEqual(expectedMirror, args.currentMirror)) return;
      if (agentSkillRootExists(expectedMirror)) {
        filteredSkillRootMirrors.set(args.key, expectedMirror);
        touchMirrorInUse(expectedMirror);
        return;
      }
      await stageFilteredSkillMirrorAsync({
        root: args.root,
        canonical: args.canonical,
        key: args.key,
        baseHash: args.baseHash,
        mirrorParent: args.mirrorParent,
        mirror: expectedMirror,
        fallbackMirror: args.currentMirror,
        withheldSet: args.withheldSet,
      });
    } catch {
      // Best effort: the existing mirror remains valid and cached.
    } finally {
      if (pendingMirrorRefreshChecks.get(args.key) === check) {
        pendingMirrorRefreshChecks.delete(args.key);
      }
    }
  })();
  pendingMirrorRefreshChecks.set(args.key, check);
}

/**
 * Async counterpart to {@link withoutAgentSkills} that stages content-addressed
 * filtered skill mirrors via `fs.promises.cp` without blocking the event loop
 * or deleting mirrors still in use by active chats.
 */
export async function withoutAgentSkillsAsync(
  roots: readonly string[],
  withheld: readonly string[],
  mirrorParent: string = filteredAgentSkillMirrorParent(),
): Promise<string[]> {
  if (!withheld.length) return [...roots];
  const withheldSet = new Set(withLegacyAgentSkillNames(withheld));
  const withheldKey = [...withheldSet].sort().join(",");
  return await Promise.all(roots.map(async (root) => {
    let target: { key: string; mirror: string; fallbackMirror: string | null } | null = null;
    try {
      const entries = await fs.promises.readdir(root, { withFileTypes: true });
      if (!entries.some((entry) => withheldSet.has(entry.name))) return root;
      const canonical = await fs.promises.realpath(root);
      const key = `${canonical}\0${withheldKey}`;
      const baseHash = mirrorBaseHash(key);
      const fingerprint = await computeSkillRootFingerprintAsync(canonical, withheldSet);
      const mirror = versionedMirrorPath(mirrorParent, baseHash, fingerprint);
      const cached = filteredSkillRootMirrors.get(key);
      if (cached === mirror && agentSkillRootExists(mirror)) {
        touchMirrorInUse(mirror);
        return mirror;
      }
      await ensurePrivateMirrorParentAsync(mirrorParent);
      const fallbackMirror = (cached && cached !== root && agentSkillRootExists(cached))
        ? cached
        : findExistingVersionedMirrorSync(mirrorParent, baseHash);
      target = { key, mirror, fallbackMirror };
      if (agentSkillRootExists(mirror)) {
        filteredSkillRootMirrors.set(key, mirror);
        touchMirrorInUse(mirror);
        return mirror;
      }
      return await stageFilteredSkillMirrorAsync({
        root,
        canonical,
        key,
        baseHash,
        mirrorParent,
        mirror,
        fallbackMirror,
        withheldSet,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (target || (code !== "ENOENT" && code !== "ENOTDIR")) {
        console.warn("[skills] filtered skill mirror failed", error instanceof Error ? error.message : String(error));
      }
      if (target && agentSkillRootExists(target.mirror)) {
        filteredSkillRootMirrors.set(target.key, target.mirror);
        return target.mirror;
      }
      if (target?.fallbackMirror && agentSkillRootExists(target.fallbackMirror)) {
        filteredSkillRootMirrors.set(target.key, target.fallbackMirror);
        return target.fallbackMirror;
      }
      return root;
    }
  }));
}

/** Pre-warms filtered skill root mirrors off the event loop via `fs.promises.cp`, and prunes superseded mirrors untouched for >7 days once at startup. */
export async function warmFilteredAgentSkillRootsAsync(
  roots: readonly string[],
  withheld: readonly string[],
  mirrorParent: string = filteredAgentSkillMirrorParent(),
): Promise<void> {
  try {
    const warmed = await withoutAgentSkillsAsync(roots, withheld, mirrorParent);
    if (!startupMirrorPruneDone && warmed.length > 0 && isAtOwnPlace(mirrorParentTrustedRoot(mirrorParent), mirrorParent)) {
      startupMirrorPruneDone = true;
      const keepBasenames = new Set(warmed.map((entry) => path.basename(entry)));
      void pruneStaleFilteredMirrorsAsync(mirrorParent, keepBasenames);
    }
  } catch {
    // Best effort: warming failure never schedules pruning.
  }
}

/**
 * The same skill roots with some skills withheld.
 *
 * A skill root is a directory of `<name>/SKILL.md` folders, and every provider
 * discovers whole roots — none of them takes a per-skill deny list. So a root
 * that holds a withheld skill is replaced by a private mirror that holds
 * everything else, `.claude-plugin/plugin.json` included, so the mirror is
 * still a valid Claude plugin. A root with nothing to withhold is returned as
 * is. Mirrors are content-addressed by a recursive tree fingerprint so edits
 * invalidate cleanly and active chats never lose a mirror out from under them.
 *
 * A root that cannot be read or copied is returned unfiltered rather than
 * dropped: an extra skill the agent may not need costs less than no skills.
 */
export function withoutAgentSkills(
  roots: readonly string[],
  withheld: readonly string[],
  mirrorParent: string = filteredAgentSkillMirrorParent(),
): string[] {
  if (!withheld.length) return [...roots];
  // Both names of each bundled skill (`daex-cloud`, `ade-cloud`): a root from
  // an older build still carries the old folder, and a caller may name either.
  const withheldSet = new Set(withLegacyAgentSkillNames(withheld));
  const withheldKey = [...withheldSet].sort().join(",");
  return roots.map((root) => {
    let staging: string | null = null;
    let target: { key: string; mirror: string; fallbackMirror: string | null } | null = null;
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      if (!entries.some((entry) => withheldSet.has(entry.name))) return root;
      const canonical = fs.realpathSync(root);
      const key = `${canonical}\0${withheldKey}`;
      const baseHash = mirrorBaseHash(key);
      // Fast warm path: serve the already-known valid mirror immediately without
      // recursively walking the skill tree synchronously, and validate/refresh
      // the fingerprint asynchronously off the event loop.
      const cached = filteredSkillRootMirrors.get(key);
      if (cached && cached !== root && agentSkillRootExists(cached)) {
        touchMirrorInUse(cached);
        scheduleAsyncMirrorRefresh({
          root,
          canonical,
          key,
          baseHash,
          mirrorParent,
          currentMirror: cached,
          withheldSet,
        });
        return cached;
      }
      ensurePrivateMirrorParent(mirrorParent);
      const existingOnDisk = findExistingVersionedMirrorSync(mirrorParent, baseHash);
      if (existingOnDisk) {
        filteredSkillRootMirrors.set(key, existingOnDisk);
        touchMirrorInUse(existingOnDisk);
        scheduleAsyncMirrorRefresh({
          root,
          canonical,
          key,
          baseHash,
          mirrorParent,
          currentMirror: existingOnDisk,
          withheldSet,
        });
        return existingOnDisk;
      }
      const fingerprint = computeSkillRootFingerprintSync(canonical, withheldSet);
      const mirror = versionedMirrorPath(mirrorParent, baseHash, fingerprint);
      target = { key, mirror, fallbackMirror: null };
      if (agentSkillRootExists(mirror)) {
        filteredSkillRootMirrors.set(key, mirror);
        touchMirrorInUse(mirror);
        return mirror;
      }
      const stagingDir = `${mirror}.${process.pid}.${Date.now()}.tmp`;
      staging = stagingDir;
      fs.cpSync(canonical, stagingDir, {
        recursive: true,
        filter: (source) => !withheldSet.has(path.relative(canonical, source).split(path.sep)[0] ?? ""),
      });
      try {
        fs.renameSync(stagingDir, mirror);
        staging = null;
      } catch (renameErr) {
        if (agentSkillRootExists(mirror)) {
          try { removeMirrorTreeSafeSync(mirrorParent, stagingDir); } catch { /* best effort */ }
          staging = null;
        } else {
          throw renameErr;
        }
      }
      filteredSkillRootMirrors.set(key, mirror);
      touchMirrorInUse(mirror);
      return mirror;
    } catch (error) {
      // Most candidate roots don't exist, or are a file: a checkout without
      // symlinks (Windows) writes a repo's `.claude/skills` link as one. Only a
      // real copy failure is worth a line.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (target || (code !== "ENOENT" && code !== "ENOTDIR")) {
        console.warn("[skills] filtered skill mirror failed", error instanceof Error ? error.message : String(error));
      }
      if (staging) {
        try { removeMirrorTreeSafeSync(mirrorParent, staging); } catch { /* best effort */ }
      }
      if (target && agentSkillRootExists(target.mirror)) {
        filteredSkillRootMirrors.set(target.key, target.mirror);
        return target.mirror;
      }
      if (target?.fallbackMirror && agentSkillRootExists(target.fallbackMirror)) {
        filteredSkillRootMirrors.set(target.key, target.fallbackMirror);
        return target.fallbackMirror;
      }
      return root;
    }
  });
}

/**
 * An agent environment whose skill-root variables name {@link withoutAgentSkills}
 * mirrors, so every launch path that reads them (Claude's plugin root, Codex,
 * Cursor, OpenCode, Qwen, Pi, `ade skill list`) sees the same reduced catalog.
 */
export function withoutAgentSkillsEnv(
  env: NodeJS.ProcessEnv,
  withheld: readonly string[],
): NodeJS.ProcessEnv {
  const roots = splitAdeAgentSkillRoots(env[ADE_AGENT_SKILLS_DIRS_ENV]);
  const bundled = env[ADE_BUNDLED_AGENT_SKILLS_DIR_ENV]?.trim();
  if (!roots.length && !bundled) return env;
  const next: NodeJS.ProcessEnv = { ...env };
  if (roots.length) next[ADE_AGENT_SKILLS_DIRS_ENV] = joinAdeAgentSkillRoots(withoutAgentSkills(roots, withheld));
  if (bundled) next[ADE_BUNDLED_AGENT_SKILLS_DIR_ENV] = withoutAgentSkills([bundled], withheld)[0];
  return next;
}

/**
 * The roots minus the skills held back from every agent right now (`daex-cloud`
 * for an account not on the access list). Installed here because the shared
 * root helpers are bundled into the renderer and cannot touch the disk.
 */
setAgentSkillRootFilter((roots) => withoutAgentSkills(roots, adeWithheldAgentSkills()));

/** {@link withoutAgentSkillsEnv} for the skills no agent may see right now. */
export function withoutWithheldAgentSkillsEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withoutAgentSkillsEnv(env, adeWithheldAgentSkills());
}

export function claudeAgentSkillPluginRoots(env: NodeJS.ProcessEnv): string[] {
  const trustedRoot = env[ADE_BUNDLED_AGENT_SKILLS_DIR_ENV]?.trim();
  if (!trustedRoot) return [];

  try {
    const canonicalTrustedRoot = fs.realpathSync(trustedRoot);
    if (!fs.statSync(canonicalTrustedRoot).isDirectory()) return [];
    if (!fs.statSync(path.join(canonicalTrustedRoot, ".claude-plugin", "plugin.json")).isFile()) {
      return [];
    }

    const isCatalogRoot = existingAgentSkillRoots(env).some((root) => {
      try {
        return fs.realpathSync(root) === canonicalTrustedRoot;
      } catch {
        return false;
      }
    });
    return isCatalogRoot ? [canonicalTrustedRoot] : [];
  } catch {
    return [];
  }
}

export function codexSkillsListParams(cwd: string, extraUserRoots: readonly string[]) {
  return {
    cwds: [cwd],
    forceReload: true,
    ...(extraUserRoots.length
      ? { perCwdExtraUserRoots: [{ cwd, extraUserRoots }] }
      : {}),
  };
}

export function codexSkillsForCwd(
  response: CodexSkillsListResponse,
  cwd: string,
): RuntimeAgentSkill[] {
  if (!Array.isArray(response.data)) {
    return Array.isArray(response.skills) ? response.skills : [];
  }
  const matchingEntry = response.data.find((entry) => entry.cwd === cwd);
  const legacySingleEntry = response.data.length === 1 && response.data[0]?.cwd == null
    ? response.data[0]
    : undefined;
  const skills = matchingEntry?.skills ?? legacySingleEntry?.skills;
  return Array.isArray(skills) ? skills : [];
}

/**
 * Poll a Codex skill count until it reaches `expected` or `deadlineMs` passes.
 * Each `list` call gets the time left as its timeout, so the deadline bounds
 * the whole wait. `seen` is the last count read (null when none was read).
 */
export async function waitForCodexSkillCount(args: {
  list: (timeoutMs: number) => Promise<number>;
  expected: number;
  deadlineMs: number;
  pollMs: number;
}): Promise<{ settled: boolean; seen: number | null }> {
  const deadline = Date.now() + args.deadlineMs;
  let seen: number | null = null;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { settled: false, seen };
    seen = await args.list(remaining);
    if (seen >= args.expected) return { settled: true, seen };
    const remainingAfterList = deadline - Date.now();
    if (remainingAfterList <= 0) return { settled: false, seen };
    await new Promise((resolve) => setTimeout(resolve, Math.min(args.pollMs, remainingAfterList)));
  }
}

export function agentSkillSlashCommands(
  skills: readonly RuntimeAgentSkill[],
): Array<{ name: string; description: string }> {
  return skills
    .filter((skill): skill is { name: string; description?: string } =>
      typeof skill?.name === "string" && skill.name.length > 0
    )
    .map((skill) => ({
      name: skill.name.startsWith("/") ? skill.name : `/${skill.name}`,
      description: skill.description ?? "",
    }));
}
