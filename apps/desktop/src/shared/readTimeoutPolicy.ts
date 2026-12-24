// ---------------------------------------------------------------------------
// One read timeout rule across desktop main, renderer, web client, and CLI.
//
// Two read tiers, decided by what the call actually does on the host:
// - `light`: in-memory / SQLite / small-file / status metadata reads. Fails
//   fast (8 s on a healthy link, 15 s on a slow link) so a broken link never
//   feels like a 25-30 s hang for a small read.
// - `heavy`: git / ripgrep / directory-tree / large transcript / PR / usage
//   reads that can legitimately take longer on a large repository or 3G link
//   (25 s).
// ---------------------------------------------------------------------------

export type RemoteReadTier = "light" | "heavy";

/** Light / metadata read timeout on a normal link (matches REMOTE_PENDING_SILENCE_CHECK_MS). */
export const LIGHT_REMOTE_READ_TIMEOUT_MS = 8_000;

/** Light / metadata read timeout while the connection is in slow-link mode. */
export const SLOW_LINK_LIGHT_REMOTE_READ_TIMEOUT_MS = 15_000;

/** Heavy read timeout (git diffs, file trees, transcripts, PRs, usage, search). */
export const HEAVY_REMOTE_READ_TIMEOUT_MS = 25_000;

/**
 * The check before a lane move deletes its DAEX Cloud computer: one fetch per
 * project, then a read of every lane. A read cut short keeps the computer.
 */
export const BATCH_SOURCE_CHECK_TIMEOUT_MS = 180_000;

/** Domains whose reads spawn git/ripgrep/fs walks or aggregate large payloads. */
const HEAVY_READ_DOMAINS: ReadonlySet<string> = new Set([
  "diff",
  "git",
  "pr",
  "search",
  "usage",
  "test",
]);

/** Specific actions in otherwise light domains that perform heavy host work. */
const HEAVY_READ_ACTIONS: ReadonlySet<string> = new Set([
  "file.listTree",
  "file.listTreeChildren",
  "file.search",
  "file.refreshGitDecorations",
  "chat.getChatEventHistory",
  "chat.openBundle",
  "chat.getToolResult",
  "history.listOperations",
  "projects.copySize",
  "projects.browseDirectories",
  "projects.listMyGitHubRepos",
  "ai.getStatus",
  "work_tools.scanListeningProcesses",
  "external-sessions.list",
  "external-sessions.getDetail",
]);

/** Classifies a runtime action read into `light` (8 s / 15 s slow) or `heavy` (25 s). */
export function classifyRemoteReadTier(
  domain: string,
  action: string,
  args?: Record<string, unknown> | null,
): RemoteReadTier {
  if (HEAVY_READ_DOMAINS.has(domain)) return "heavy";
  const key = `${domain}.${action}`;
  if (HEAVY_READ_ACTIONS.has(key)) return "heavy";
  // `lane.list` defaults `includeStatus` to `true` on the host (runs git status
  // across worktrees); only explicit `includeStatus: false` is a pure SQLite read.
  if (key === "lane.list" && args?.includeStatus !== false) return "heavy";
  return "light";
}

/** Timeout in ms for a read of `tier`, accounting for slow-link mode. */
export function remoteReadTimeoutMs(tier: RemoteReadTier, slowLink = false): number {
  if (tier === "heavy") {
    return HEAVY_REMOTE_READ_TIMEOUT_MS;
  }
  return slowLink ? SLOW_LINK_LIGHT_REMOTE_READ_TIMEOUT_MS : LIGHT_REMOTE_READ_TIMEOUT_MS;
}

/** Timeout in ms for a specific runtime action read. */
export function remoteActionReadTimeoutMs(
  domain: string,
  action: string,
  args?: Record<string, unknown> | null,
  slowLink = false,
): number {
  return remoteReadTimeoutMs(classifyRemoteReadTier(domain, action, args), slowLink);
}
