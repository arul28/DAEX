import { createHash } from "node:crypto";
import {
  readGitConfigOriginUrl,
  readGitOriginUrlAsync,
  readGitOriginUrlWithoutGit,
} from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import { gitRemoteIdentity } from "../../../../desktop/src/main/services/github/githubSshAlias";

// Refresh on demand so a running brain picks up a new or changed origin.
const PROJECT_SETTINGS_KEY_MAX_AGE_MS = 60_000;
const PROJECT_SETTINGS_KEY_CACHE_LIMIT = 512;

/** The settings key of the repository at this origin (`gitRemoteIdentity`); null without one. */
export function repositorySettingsKey(origin: string | null): string | null {
  return origin ? `repo_${createHash("sha256").update(origin).digest("hex").slice(0, 24)}` : null;
}

/** Reads a folder's origin as an identity (`gitRemoteIdentity`), kept for a minute; null without one. */
export function createOriginIdentityReader() {
  const byRoot = new Map<string, { identity: string | null; expiresAt: number }>();
  const inFlight = new Set<string>();

  const store = (rootPath: string, identity: string | null, now: number): void => {
    if (!byRoot.has(rootPath) && byRoot.size >= PROJECT_SETTINGS_KEY_CACHE_LIMIT) {
      const oldest = byRoot.keys().next().value;
      if (oldest !== undefined) byRoot.delete(oldest);
    }
    byRoot.set(rootPath, { identity, expiresAt: now + PROJECT_SETTINGS_KEY_MAX_AGE_MS });
  };

  // Cold fallback without spawning `git`: parse `[remote "origin"]` directly
  // from `.git/config` (mtime-cached) so repos with `[include]`, `worktreeConfig`,
  // or quoted URLs still resolve on the very first read
  // while `readGitOriginUrlAsync` finishes verifying any overrides off-thread.
  const coldFallback = (rootPath: string): string | null => gitRemoteIdentity(readGitConfigOriginUrl(rootPath));

  const refreshInBackground = (rootPath: string): void => {
    if (inFlight.has(rootPath)) return;
    inFlight.add(rootPath);
    void readGitOriginUrlAsync(rootPath)
      .then((origin) => {
        store(rootPath, gitRemoteIdentity(origin), Date.now());
      })
      .catch(() => {
        // `readGitOriginUrlAsync` already handles expected git/config errors;
        // back off until the next TTL window rather than hot-looping.
        const prior = byRoot.get(rootPath);
        store(rootPath, prior?.identity ?? null, Date.now());
      })
      .finally(() => {
        inFlight.delete(rootPath);
      });
  };

  return (rootPath: string): string | null => {
    const now = Date.now();
    const cached = byRoot.get(rootPath);
    if (cached && cached.expiresAt > now) return cached.identity;
    if (inFlight.has(rootPath)) return cached ? cached.identity : coldFallback(rootPath);

    // Config-only fast path (never calls spawnSync): settles standard repos
    // immediately without waiting for a background pass.
    const directOrigin = readGitOriginUrlWithoutGit(rootPath);
    if (directOrigin !== undefined) {
      const identity = gitRemoteIdentity(directOrigin);
      store(rootPath, identity, now);
      return identity;
    }

    // Stale-while-revalidate off the event loop for local-only repos,
    // `[include]`/`[includeIf]` configs, quoted values, or unreadable files.
    refreshInBackground(rootPath);
    return cached ? cached.identity : coldFallback(rootPath);
  };
}

export function createProjectSettingsKeyReader(readIdentity = createOriginIdentityReader()) {
  return (rootPath: string, folderId: string | null): string | null =>
    repositorySettingsKey(readIdentity(rootPath)) ?? folderId;
}
