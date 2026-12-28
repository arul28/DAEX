/**
 * Tiny machine-local cache (`<adeHome>/composio-active.json`) so chat and
 * tracked-CLI launches synchronously know whether to inject the secret-free
 * `daex-apps` stdio MCP bridge without making a network call on the hot
 * launch path (obeys DAEX's performance budget).
 *
 * Holds no secrets — only active toolkit slugs, scope rules, and the last sync timestamp.
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PROJECTS_SCOPE,
  DEFAULT_WHERE_SCOPE,
  normalizeProjectsScope,
  normalizeWhereScope,
  type ComposioConnectionRecord,
  type ComposioProjectsScope,
  type ComposioWhereScope,
} from "../../../shared/composioConnections";
import { scopeAllows, type ScopeContext } from "../../../shared/whereScope";
import { canonicalizePosixPath, pathKey } from "../shared/pathCompare";
import { writeFileAtomic } from "../state/durableFile";

export type ComposioCachedEntry = {
  id: string;
  toolkitSlug: string;
  where: ComposioWhereScope;
  projects: ComposioProjectsScope;
};

export type ComposioActiveCache = {
  activeCount: number;
  toolkits: string[];
  entries?: ComposioCachedEntry[];
  updatedAt: number;
};

export type ComposioLaunchScope = ScopeContext;

const CACHE_FILE = "composio-active.json";

/**
 * The last good cache read or written in this process, per normalized adeHome.
 * A concurrent partial read (a writer racing us) or a transient read error must
 * not make a connected app look disconnected: the chat would attach no
 * `daex-apps` bridge and report the integration as removed.
 */
const lastKnownGoodByHome = new Map<string, ComposioActiveCache>();

function homeKey(adeHome: string): string {
  return pathKey(canonicalizePosixPath(adeHome));
}

function copyCache(cache: ComposioActiveCache): ComposioActiveCache {
  const entries = cache.entries?.map((entry) => ({
    ...entry,
    where: { ...entry.where, machines: [...entry.where.machines] },
    projects: { ...entry.projects, projects: [...entry.projects.projects] },
  }));
  return {
    activeCount: cache.activeCount,
    toolkits: [...cache.toolkits],
    ...(entries ? { entries } : {}),
    updatedAt: cache.updatedAt,
  };
}

function emptyCache(): ComposioActiveCache {
  return { activeCount: 0, toolkits: [], updatedAt: 0 };
}

function parseCache(raw: string): ComposioActiveCache | null {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Partial<ComposioActiveCache>;
  if (typeof record.activeCount !== "number" || !Number.isFinite(record.activeCount)) return null;
  if (!Array.isArray(record.toolkits)) return null;
  const entries = Array.isArray(record.entries)
    ? record.entries
        .filter((item): item is ComposioCachedEntry => Boolean(item && typeof item === "object" && typeof item.toolkitSlug === "string"))
        .map((item) => ({
          id: typeof item.id === "string" ? item.id : "",
          toolkitSlug: item.toolkitSlug,
          where: normalizeWhereScope(item.where),
          projects: normalizeProjectsScope(item.projects),
        }))
    : undefined;
  return {
    activeCount: record.activeCount,
    toolkits: record.toolkits.filter((t): t is string => typeof t === "string"),
    ...(entries ? { entries } : {}),
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
  };
}

export function readComposioActiveCache(adeHome: string): ComposioActiveCache {
  const key = homeKey(adeHome);
  const filePath = path.join(adeHome, CACHE_FILE);
  try {
    const cache = parseCache(fs.readFileSync(filePath, "utf8"));
    if (!cache) {
      const previous = lastKnownGoodByHome.get(key);
      return previous ? copyCache(previous) : emptyCache();
    }
    lastKnownGoodByHome.set(key, copyCache(cache));
    return cache;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      // Genuinely absent (never written or cleared): forget any old snapshot.
      lastKnownGoodByHome.delete(key);
      return emptyCache();
    }
    if (code) {
      console.warn("[composio] failed to read active cache:", error instanceof Error ? error.message : String(error));
    }
    const previous = lastKnownGoodByHome.get(key);
    return previous ? copyCache(previous) : emptyCache();
  }
}

export function writeComposioActiveCache(adeHome: string, connections: readonly ComposioConnectionRecord[]): void {
  const active = connections.filter((c) => c.status === "active");
  const payload: ComposioActiveCache = {
    activeCount: active.length,
    toolkits: [...new Set(active.map((c) => c.toolkitSlug))].sort(),
    entries: active.map((c) => ({
      id: c.id,
      toolkitSlug: c.toolkitSlug,
      where: normalizeWhereScope(c.where ?? DEFAULT_WHERE_SCOPE),
      projects: normalizeProjectsScope(c.projects ?? DEFAULT_PROJECTS_SCOPE),
    })),
    updatedAt: Date.now(),
  };
  try {
    fs.mkdirSync(adeHome, { recursive: true });
    // Unique sibling temp file and rename (with Windows retry/fallback and
    // temp-file cleanup on failure), so a reader never sees a half-written JSON.
    writeFileAtomic(path.join(adeHome, CACHE_FILE), JSON.stringify(payload, null, 2), { mode: 0o600 });
    lastKnownGoodByHome.set(homeKey(adeHome), copyCache(payload));
  } catch (error) {
    console.warn("[composio] failed to write active cache:", error instanceof Error ? error.message : String(error));
  }
}

export function clearComposioActiveCache(adeHome: string): void {
  lastKnownGoodByHome.delete(homeKey(adeHome));
  try {
    fs.rmSync(path.join(adeHome, CACHE_FILE), { force: true });
  } catch (error) {
    console.warn("[composio] failed to clear active cache:", error instanceof Error ? error.message : String(error));
  }
}

export function hasActiveComposioApps(adeHome: string, scope?: ComposioLaunchScope): boolean {
  const cache = readComposioActiveCache(adeHome);
  if (cache.activeCount <= 0) return false;
  if (!scope || !cache.entries) return true;
  return cache.entries.some((entry) => scopeAllows(entry.where, entry.projects, scope));
}

export type ComposioWarmRunner = (options?: { force?: boolean }) => Promise<void> | null;
const composioWarmRunners = new Map<string, ComposioWarmRunner>();

export function registerComposioAppsWarm(adeHome: string, runner: ComposioWarmRunner): void {
  const key = adeHome.trim();
  if (key) composioWarmRunners.set(key, runner);
}

export function triggerComposioAppsWarm(adeHome: string, options?: { force?: boolean }): Promise<void> | null {
  const runner = composioWarmRunners.get(adeHome.trim());
  return runner ? runner(options) : null;
}

/**
 * Wait briefly (at most `timeoutMs`) for the connected-apps cache to warm,
 * ONLY when `composio-active.json` does not exist yet on this computer.
 * Returns null synchronously when the file already exists or no warm runner is active.
 */
export function waitForComposioAppsWarm(adeHome: string, timeoutMs = 3_000): Promise<void> | null {
  const key = adeHome.trim();
  if (!key) return null;
  if (fs.existsSync(path.join(key, CACHE_FILE))) return null;
  const runner = composioWarmRunners.get(key);
  if (!runner) return null;
  const pending = runner();
  if (!pending) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    pending.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
