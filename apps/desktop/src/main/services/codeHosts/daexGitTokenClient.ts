import { pathKey } from "../shared/pathCompare";
import fs from "node:fs";
import path from "node:path";
import { DAEX_SLUG_PATTERN, daexSlugFromRemote } from "../../../shared/codeHost";
import { resolveTrustedAccountDirectoryBaseUrl } from "../../../shared/accountDirectory";

/**
 * In-memory client and cache for short-lived (1-hour) `daex_git_v1_` Git proxy
 * tokens minted by `POST /account/projects/:id/git-token`.
 *
 * Security invariants:
 * - Tokens are kept strictly in process memory (`Map`), NEVER written to disk,
 *   OS keychain, account vault, or `.git/config`.
 * - Tokens are refreshed when fewer than 5 minutes remain.
 * - `clear()` wipes the entire cache on sign-out or account switch.
 */

export type DaexGitTokenScope = "read" | "write";

export type DaexGitTokenResult = {
  token: string;
  expiresAtMs: number;
  remoteUrl: string;
  scope: DaexGitTokenScope;
};

type CachedEntry = {
  result: DaexGitTokenResult;
  slug: string;
  projectId: string;
};

const REFRESH_MARGIN_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const DAEX_GIT_TOKEN_PATTERN = /^daex_git_v\d+_[A-Za-z0-9_-]{24,}$/;

export type DaexGitTokenClientDeps = {
  getAccountAccessToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  getAccountDirectoryBaseUrl: () => string | null | undefined;
  getMachineKey: () => string | null | undefined;
  /** Resolve a DAEX repository slug (`^[a-z0-9]{24}$`) to its `ap_...` account project id. */
  resolveProjectIdBySlug: (slug: string) => Promise<string | null> | string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: {
    info?(event: string, meta?: Record<string, unknown>): void;
    warn?(event: string, meta?: Record<string, unknown>): void;
  };
};

export function createDaexGitTokenClient(deps: DaexGitTokenClientDeps) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const cache = new Map<string, CachedEntry>();
  const inFlight = new Map<string, Promise<DaexGitTokenResult | null>>();
  // A request that was sent before a sign-out or an invalidation must not put
  // its token back: `signIn` drops the answer, `cacheAge` only keeps it uncached.
  let signIn = 0;
  let cacheAge = 0;

  const cacheKey = (projectId: string, scope: DaexGitTokenScope): string => `${projectId}:${scope}`;

  const isFresh = (entry: CachedEntry): boolean => entry.result.expiresAtMs - now() > REFRESH_MARGIN_MS;

  const fetchToken = async (
    projectId: string,
    slug: string,
    scope: DaexGitTokenScope,
  ): Promise<DaexGitTokenResult | null> => {
    const sentIn = { signIn, cacheAge };
    let baseUrl: string | null = null;
    try {
      baseUrl = resolveTrustedAccountDirectoryBaseUrl(deps.getAccountDirectoryBaseUrl() ?? null);
    } catch {
      baseUrl = null;
    }
    if (!baseUrl) return null;

    const bearer = (await deps.getAccountAccessToken().catch(() => null))?.trim() ?? "";
    if (!bearer) return null;

    const machineKey = deps.getMachineKey()?.trim();
    if (!machineKey) return null;
    const url = `${baseUrl.replace(/\/+$/, "")}/account/projects/${encodeURIComponent(projectId)}/git-token`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();

    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
      };
      headers["x-ade-machine-key"] = machineKey;

      const response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ scope, machineKey }),
        // A redirect would send the account's bearer token to another address.
        redirect: "error",
        signal: controller.signal,
      });

      if (!response.ok) {
        deps.logger?.warn?.("daex_git_token.mint_rejected", {
          status: response.status,
          scope,
        });
        return null;
      }

      const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const token = typeof payload?.token === "string" ? payload.token.trim() : "";
      if (!token || !DAEX_GIT_TOKEN_PATTERN.test(token)) return null;

      const rawExpiresAt = typeof payload?.expiresAt === "number" && Number.isFinite(payload.expiresAt)
        ? payload.expiresAt
        : typeof payload?.useForSec === "number" && Number.isFinite(payload.useForSec)
          ? now() + payload.useForSec * 1_000
          : now() + 3_600_000;
      const remoteUrl = typeof payload?.remoteUrl === "string" ? payload.remoteUrl : "";
      const grantedScope: DaexGitTokenScope = payload?.scope === "read" ? "read" : scope;

      const result: DaexGitTokenResult = {
        token,
        expiresAtMs: rawExpiresAt,
        remoteUrl,
        scope: grantedScope,
      };
      if (sentIn.signIn !== signIn) return null;
      if (sentIn.cacheAge === cacheAge) cache.set(cacheKey(projectId, scope), { result, slug, projectId });
      return result;
    } catch (error) {
      deps.logger?.warn?.("daex_git_token.mint_failed", {
        scope,
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const getToken = async (
    projectId: string,
    scope: DaexGitTokenScope,
    options: { slug?: string; forceRefresh?: boolean } = {},
  ): Promise<DaexGitTokenResult | null> => {
    const cleanProjectId = projectId.trim();
    if (!cleanProjectId) return null;
    const key = cacheKey(cleanProjectId, scope);

    if (!options.forceRefresh) {
      const existing = cache.get(key);
      if (existing && isFresh(existing)) return existing.result;
      // A fresh write token also satisfies a read request without an extra mint.
      if (scope === "read") {
        const writeEntry = cache.get(cacheKey(cleanProjectId, "write"));
        if (writeEntry && isFresh(writeEntry)) return writeEntry.result;
      }
    } else {
      cache.delete(key);
    }

    const pending = inFlight.get(key);
    if (pending) return await pending;

    const promise = fetchToken(cleanProjectId, options.slug ?? "", scope).finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return await promise;
  };

  // A just-created hosted project may not have reached the local sync cache.
  const resolveProjectIdBySlug = async (slug: string): Promise<string | null> => {
    if (!DAEX_SLUG_PATTERN.test(slug)) return null;
    const cached = await deps.resolveProjectIdBySlug(slug);
    if (cached) return cached;
    const base = resolveTrustedAccountDirectoryBaseUrl(deps.getAccountDirectoryBaseUrl() ?? null);
    const bearer = await deps.getAccountAccessToken();
    if (!base || !bearer) return null;
    const response = await fetchImpl(new URL("/account/projects?hosted=1", base), {
      headers: { authorization: `Bearer ${bearer}` }, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const page = await response.json() as { projects?: Array<{ id: string; host: string; stableId: string; aliases?: string[]; removedAt: number | null; mergedInto: string | null }> };
    return page.projects?.find((p) => p.mergedInto == null
      && ((p.host === "daex" && p.stableId === slug) || p.aliases?.some((key) => daexSlugFromRemote(key) === slug)))?.id ?? null;
  };

  const getTokenForSlug = async (
    slug: string,
    scope: DaexGitTokenScope,
    options: { forceRefresh?: boolean } = {},
  ): Promise<DaexGitTokenResult | null> => {
    const cleanSlug = slug.trim().toLowerCase();
    if (!DAEX_SLUG_PATTERN.test(cleanSlug)) return null;

    if (!options.forceRefresh) {
      for (const entry of cache.values()) {
        if (entry.slug !== cleanSlug || !isFresh(entry)) continue;
        if (entry.result.scope === scope || (scope === "read" && entry.result.scope === "write")) {
          return entry.result;
        }
      }
    }

    const projectId = (await resolveProjectIdBySlug(cleanSlug))?.trim() ?? "";
    if (!projectId) return null;
    return await getToken(projectId, scope, { slug: cleanSlug, forceRefresh: options.forceRefresh });
  };

  const startNewCacheAge = (): void => {
    cacheAge += 1;
    // The next caller sends its own request instead of joining an older one.
    inFlight.clear();
  };

  const invalidate = (projectId: string, scope?: DaexGitTokenScope): void => {
    startNewCacheAge();
    if (scope) {
      cache.delete(cacheKey(projectId, scope));
      return;
    }
    cache.delete(cacheKey(projectId, "read"));
    cache.delete(cacheKey(projectId, "write"));
  };

  const invalidateSlug = (slug: string, scope?: DaexGitTokenScope): void => {
    startNewCacheAge();
    const cleanSlug = slug.trim().toLowerCase();
    for (const [key, entry] of cache.entries()) {
      if (entry.slug !== cleanSlug) continue;
      if (!scope || entry.result.scope === scope) cache.delete(key);
    }
  };

  /** Git refused this exact token. A newer one for the same project stays. */
  const forgetToken = (slug: string, token: string): void => {
    for (const [key, entry] of cache.entries()) {
      if (entry.slug === slug && entry.result.token === token) cache.delete(key);
    }
  };

  const clear = (): void => {
    signIn += 1;
    startNewCacheAge();
    cache.clear();
  };

  return {
    getToken,
    getTokenForSlug,
    resolveProjectIdBySlug,
    invalidate,
    invalidateSlug,
    forgetToken,
    clear,
  };
}

export type DaexGitTokenClient = ReturnType<typeof createDaexGitTokenClient>;

let defaultClient: DaexGitTokenClient | null = null;

/** Register this process's in-memory DAEX Git token client (cleared on sign-out). */
export function setDefaultDaexGitTokenClient(client: DaexGitTokenClient | null): void {
  if (defaultClient && defaultClient !== client) {
    defaultClient.clear();
  }
  defaultClient = client;
}

/** Current process-wide DAEX Git token client, or null when signed out / unconfigured. */
export function getDefaultDaexGitTokenClient(): DaexGitTokenClient | null {
  return defaultClient;
}

/**
 * Resolve an `ap_...` account project id for a DAEX slug (`^[a-z0-9]{24}$`)
 * from the cached `<adeDir>/account-projects.json` state file.
 */
export function resolveAccountProjectIdByDaexSlugFromCache(
  adeDir: string,
  accountUserId: string | null,
  slug: string,
): string | null {
  const cleanSlug = slug.trim().toLowerCase();
  if (!cleanSlug || !DAEX_SLUG_PATTERN.test(cleanSlug)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(adeDir, "account-projects.json"), "utf8")) as {
      userId?: unknown;
      projects?: Record<string, {
        id?: unknown;
        stableId?: unknown;
        repoKey?: unknown;
        aliases?: unknown;
        removedAt?: unknown;
        mergedInto?: unknown;
      }>;
    };
    if (!raw || typeof raw !== "object" || !raw.projects || typeof raw.projects !== "object") return null;
    if (accountUserId && raw.userId !== accountUserId) return null;
    for (const project of Object.values(raw.projects)) {
      if (!project || typeof project !== "object") continue;
      if (project.removedAt != null || project.mergedInto != null) continue;
      const id = typeof project.id === "string" ? project.id.trim() : "";
      if (!id) continue;
      if (typeof project.stableId === "string" && project.stableId.trim().toLowerCase() === cleanSlug) return id;
      if (typeof project.repoKey === "string" && daexSlugFromRemote(project.repoKey) === cleanSlug) return id;
      if (Array.isArray(project.aliases) && project.aliases.some((a) => typeof a === "string" && daexSlugFromRemote(a) === cleanSlug)) {
        return id;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function localAccountProjectId(adeDir: string, userId: string, machineKey: string | null | undefined, root: string): string | null {
  if (!machineKey) return null;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(adeDir, "account-projects.json"), "utf8")) as {
      userId: string;
      projects: Record<string, { id: string; host: string; removedAt: number | null; mergedInto: string | null;
        copies: Array<{ machineKey: string; rootPath: string }> }>;
    };
    if (state.userId !== userId) return null;
    return Object.values(state.projects).find((p) => p.host === "local" && p.removedAt == null && p.mergedInto == null
      && p.copies.some((copy) => copy.machineKey === machineKey && pathKey(copy.rootPath) === pathKey(root)))?.id ?? null;
  } catch {
    return null;
  }
}
