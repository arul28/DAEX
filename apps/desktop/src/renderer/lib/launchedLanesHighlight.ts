import { rootAppStoreApi, selectActiveProjectRoot } from "../state/appStore";

/**
 * Cross-page signal for "these lanes were just launched" so the Lanes tab can
 * open its stack drawer and pulse/highlight the new agents after a batch launch
 * reroutes from the Linear quick view. Mirrors the lightweight pending-context
 * pattern used by `linearIssueQuickViewNavigation`.
 */

export type LaunchedLanesHighlight = {
  laneIds: string[];
  sessionIds: string[];
  /** Project surface scope (`projectBinding.key ?? projectRoot`) that owns this launch. */
  projectScopeKey?: string | null;
  requestedAt: number;
};

const PENDING_TTL_MS = 30_000;
const MAX_PENDING_HIGHLIGHTS = 16;

let pendingHighlights: LaunchedLanesHighlight[] = [];
const listeners = new Set<(highlight: LaunchedLanesHighlight) => void>();

function activeRootProjectScopeKey(): string | null {
  try {
    const state = rootAppStoreApi.getState();
    return state.projectBinding?.key?.trim() || selectActiveProjectRoot(state)?.trim() || null;
  } catch {
    return null;
  }
}

export function matchesLaunchedLanesScope(
  entryScopeKey: string | null | undefined,
  consumerScopeKey: string | null | undefined,
): boolean {
  const entry = entryScopeKey?.trim() || null;
  if (!entry) return true;
  const consumer = consumerScopeKey?.trim() || null;
  return Boolean(consumer && consumer === entry);
}

function isExpired(highlight: LaunchedLanesHighlight): boolean {
  return Date.now() - highlight.requestedAt > PENDING_TTL_MS;
}

export function rememberLaunchedLanes(args: {
  laneIds: string[];
  sessionIds: string[];
  projectScopeKey?: string | null;
}): void {
  const sessionIds = [...args.sessionIds];
  // Lane ids drive the Lanes tab's "creating" overlay while a launched agent
  // session materializes. Lane-only creates have no session to wait for, so do
  // not publish their lane ids into that loading path.
  const laneIds = sessionIds.length > 0 ? [...args.laneIds] : [];
  if (!laneIds.length && !sessionIds.length) return;
  const projectScopeKey = args.projectScopeKey !== undefined
    ? (args.projectScopeKey?.trim() || null)
    : activeRootProjectScopeKey();
  const next: LaunchedLanesHighlight = {
    laneIds,
    sessionIds,
    ...(projectScopeKey ? { projectScopeKey } : {}),
    requestedAt: Date.now(),
  };
  pendingHighlights = pendingHighlights.filter((entry) => (
    !isExpired(entry)
    && (!projectScopeKey || entry.projectScopeKey !== projectScopeKey)
  ));
  pendingHighlights.push(next);
  if (pendingHighlights.length > MAX_PENDING_HIGHLIGHTS) {
    pendingHighlights = pendingHighlights.slice(-MAX_PENDING_HIGHLIGHTS);
  }
  for (const listener of listeners) listener(next);
}

/** Consumes the pending highlight (one-shot) if it is still fresh and matches `projectScopeKey`. */
export function consumeLaunchedLanesHighlight(projectScopeKey?: string | null): LaunchedLanesHighlight | null {
  pendingHighlights = pendingHighlights.filter((entry) => !isExpired(entry));
  if (projectScopeKey === undefined) {
    const latest = pendingHighlights.pop() ?? null;
    pendingHighlights = [];
    return latest;
  }
  for (let i = pendingHighlights.length - 1; i >= 0; i -= 1) {
    const candidate = pendingHighlights[i]!;
    if (matchesLaunchedLanesScope(candidate.projectScopeKey, projectScopeKey)) {
      pendingHighlights.splice(i, 1);
      return candidate;
    }
  }
  return null;
}

export function subscribeLaunchedLanesHighlight(
  listener: (highlight: LaunchedLanesHighlight) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * ──────────────────────────────────────────────────────────────────────────
 * Creating-lane placeholders (optimistic, keyed by ISSUE id).
 *
 * When a batch launch reroutes to the Lanes tab, the real lanes don't exist
 * yet (their ids are minted as `runBatchLaunch` materializes each worktree).
 * To show spinner tabs immediately, the launcher records one placeholder per
 * selected ISSUE *before* running the batch; the Lanes page renders a fake
 * spinner tab per placeholder and clears each one when the real lane carrying
 * that `linearIssue.id` appears (or via {@link clearCreatingIssue} once the
 * batch reports the lane id).
 *
 * Consumer contract (Lanes page):
 *  1. On mount / when the launched-lanes highlight fires, call
 *     {@link consumeCreatingIssues} to seed initial placeholders, then
 *     {@link subscribeCreatingIssues} for live updates.
 *  2. Render a spinner tab for each placeholder whose `issueId` is not yet
 *     matched by a real lane (`lane.linearIssue?.id === issueId`).
 *  3. When a real lane materializes for an issue, the placeholder is cleared
 *     by the launcher via {@link clearCreatingIssue}; the page may also drop it
 *     defensively once it sees the matching lane.
 *
 * Placeholders expire after {@link PENDING_TTL_MS} so a failed/abandoned launch
 * never leaves a permanent spinner.
 * ──────────────────────────────────────────────────────────────────────────
 */

export type CreatingIssuePlaceholder = {
  /** Tracker issue id (qualified by tracker when needed) the lane is being created for. */
  issueId: string;
  tracker?: "linear" | "github" | "jira";
  /** Display name for the spinner tab (the prospective lane name). */
  name: string;
  /** Project surface scope (`projectBinding.key ?? projectRoot`) that owns this placeholder. */
  projectScopeKey?: string | null;
  /** When the placeholder was recorded (for TTL expiry). */
  requestedAt: number;
};

const creating = new Map<string, CreatingIssuePlaceholder>();
const creatingListeners = new Set<(placeholders: CreatingIssuePlaceholder[]) => void>();

function creatingPlaceholderKey(issueId: string, projectScopeKey?: string | null): string {
  const scope = projectScopeKey?.trim() || "";
  return `${scope}\u0000${issueId}`;
}

function pruneExpiredCreating(): void {
  const now = Date.now();
  for (const [key, placeholder] of creating) {
    if (now - placeholder.requestedAt > PENDING_TTL_MS) creating.delete(key);
  }
}

function emitCreating(): void {
  const snapshot = [...creating.values()];
  for (const listener of creatingListeners) listener(snapshot);
}

/**
 * Record optimistic "creating lane" placeholders for the given issues. Call
 * this BEFORE running the batch launch so spinner tabs appear immediately on
 * reroute to the Lanes tab. Re-recording an already-pending issue refreshes its
 * TTL and name.
 */
export function rememberCreatingIssues(args: {
  issues: Array<{ issueId: string; name: string; tracker?: "linear" | "github" | "jira" }>;
  projectScopeKey?: string | null;
}): void {
  if (!args.issues.length) return;
  const projectScopeKey = args.projectScopeKey !== undefined
    ? (args.projectScopeKey?.trim() || null)
    : activeRootProjectScopeKey();
  const now = Date.now();
  for (const { issueId, name, tracker } of args.issues) {
    if (!issueId) continue;
    creating.set(creatingPlaceholderKey(issueId, projectScopeKey), {
      issueId,
      name,
      ...(tracker ? { tracker } : {}),
      ...(projectScopeKey ? { projectScopeKey } : {}),
      requestedAt: now,
    });
  }
  emitCreating();
}

/** Clear one placeholder once its lane has materialized (or its launch failed). */
export function clearCreatingIssue(issueId: string, projectScopeKey?: string | null): void {
  if (projectScopeKey !== undefined) {
    if (creating.delete(creatingPlaceholderKey(issueId, projectScopeKey))) emitCreating();
    return;
  }
  let removed = false;
  for (const [key, placeholder] of creating) {
    if (placeholder.issueId === issueId) {
      creating.delete(key);
      removed = true;
    }
  }
  if (removed) emitCreating();
}

/**
 * Snapshot the current fresh placeholders (does NOT clear them — placeholders
 * are cleared per-issue as lanes materialize). Expired entries are pruned.
 * When `projectScopeKey` is supplied, only matching placeholders are returned.
 */
export function consumeCreatingIssues(projectScopeKey?: string | null): CreatingIssuePlaceholder[] {
  pruneExpiredCreating();
  const all = [...creating.values()];
  if (projectScopeKey === undefined) return all;
  return all.filter((entry) => matchesLaunchedLanesScope(entry.projectScopeKey, projectScopeKey));
}

/** Subscribe to placeholder changes; fires with the full current snapshot. */
export function subscribeCreatingIssues(
  listener: (placeholders: CreatingIssuePlaceholder[]) => void,
): () => void {
  creatingListeners.add(listener);
  return () => creatingListeners.delete(listener);
}
