import { useLocation } from "react-router-dom";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { upstreamChatOfRoute } from "../../../shared/upstreamRoutes";
import { rootAppStoreApi, selectActiveProjectRoot, type WorkSidebarTab } from "../../state/appStore";
import { createPendingRequestChannel } from "../../lib/pendingRequestChannel";

/**
 * "Open this tool in the Work tools pane" — a one-shot request channel.
 *
 * The active tool is stored per LANE, and only the Work page knows which lane
 * the pane is currently following (it blends the focused session's lane, the
 * draft lane, and the selection). Surfaces outside that page — the app shell's
 * `builtInBrowser` open-request handler, the command palette — therefore cannot
 * write the state themselves without guessing the scope.
 *
 * They ask instead. A live Work page answers immediately; a Work page that has
 * not mounted yet (the request arrived while another tab was open, and the
 * handler navigated to /work) drains the held request on mount. The mechanics
 * are `createPendingRequestChannel`; only the payload is this module's.
 */
export type WorkToolRequest = {
  /** The tool to open, or null to return the pane to its picker page. */
  tool: WorkSidebarTab | null;
  /** Originating project surface scope (`projectBinding.key ?? projectRoot`) for warm-surface isolation. */
  projectScopeKey?: string | null;
  /**
   * Distinguishes two requests for the same tool, so asking twice re-opens it
   * rather than being swallowed as a duplicate.
   */
  nonce: string;
};

function activeRootProjectScopeKey(): string | null {
  try {
    const state = rootAppStoreApi.getState();
    return state.projectBinding?.key?.trim() || selectActiveProjectRoot(state)?.trim() || null;
  } catch {
    return null;
  }
}

const channel = createPendingRequestChannel<{ tool: WorkSidebarTab | null; projectScopeKey?: string | null }>("work-tool");

export function requestWorkTool(tool: WorkSidebarTab | null, projectScopeKey?: string | null): void {
  const resolvedScope = projectScopeKey !== undefined
    ? (projectScopeKey?.trim() || null)
    : activeRootProjectScopeKey();
  channel.request({ tool, ...(resolvedScope ? { projectScopeKey: resolvedScope } : {}) });
}

/**
 * Whether a request here opens a tool now: only a page with the tools pane
 * answers (Work, and a chat of a DAEX Upstream task). The same chat header
 * elsewhere (an automation run's) offers no viewer button.
 */
export function useWorkToolsReachable(): boolean {
  const { pathname } = useLocation();
  return pathname === "/work" || pathname.startsWith("/work/") || upstreamChatOfRoute(pathname) != null;
}

/**
 * Consume whatever was requested before the Work page mounted. Returns null
 * when nothing is waiting, so a normal mount costs nothing.
 */
export const takePendingWorkToolRequest = channel.takePending;

/**
 * Called by a live consumer that has already handled a broadcast request, so
 * the hold does not survive it and the next Work page to mount does not reopen
 * a tool nobody asked for.
 */
export const clearPendingWorkToolRequest = channel.clearPending;

export const subscribeWorkToolRequests = channel.subscribe;

/**
 * "Open this file's diff in the Work tab's Git panel" — a one-shot request channel
 * mirroring `filesOpenRequests`, drained by `LaneGitActionsPane` once changes load.
 */
export type GitDiffOpenRequest = {
  /** Workspace-relative forward-slash path, or null to open the lane's general Git view. */
  path: string | null;
  /** Lane that owns the diff, or null to match the active lane. */
  laneId: string | null;
  /** Originating runtime pin (null = window's active tab machine). Lane IDs are only unique per machine. */
  pin: OpenProjectBinding | null;
  /** Originating project surface scope (`projectBinding.key ?? projectRoot`) when `pin` is null. */
  projectScopeKey?: string | null;
  nonce: string;
};

const gitDiffListeners = new Set<(request: GitDiffOpenRequest) => void>();
let pendingGitDiff: GitDiffOpenRequest | null = null;
let gitDiffNonce = 0;

export function requestGitDiffOpenInTools(
  path: string | null,
  laneId: string | null,
  pin: OpenProjectBinding | null = null,
  options?: { openTool?: boolean; projectScopeKey?: string | null },
): void {
  const normalized = path ? path.replace(/\\/g, "/").replace(/^\.\//, "").trim() || null : null;
  const projectScopeKey = options?.projectScopeKey !== undefined
    ? (options.projectScopeKey?.trim() || null)
    : activeRootProjectScopeKey();
  gitDiffNonce += 1;
  const req: GitDiffOpenRequest = {
    path: normalized,
    laneId,
    pin,
    ...(projectScopeKey ? { projectScopeKey } : {}),
    nonce: `git-diff-open-${gitDiffNonce}`,
  };
  pendingGitDiff = req;
  for (const listener of gitDiffListeners) listener(req);
  if (options?.openTool !== false) {
    requestWorkTool("git", projectScopeKey);
  }
}

export function hasPendingGitDiffOpenRequest(
  matches: (request: GitDiffOpenRequest) => boolean,
): boolean {
  return Boolean(pendingGitDiff && matches(pendingGitDiff));
}

export function takePendingGitDiffOpenRequest(
  matches: (request: GitDiffOpenRequest) => boolean,
): GitDiffOpenRequest | null {
  if (!pendingGitDiff || !matches(pendingGitDiff)) return null;
  const req = pendingGitDiff;
  pendingGitDiff = null;
  return req;
}

export function clearPendingGitDiffOpenRequest(nonce?: string): void {
  if (!nonce || pendingGitDiff?.nonce === nonce) {
    pendingGitDiff = null;
  }
}

export function subscribeGitDiffOpenInTools(listener: (request: GitDiffOpenRequest) => void): () => void {
  gitDiffListeners.add(listener);
  return () => {
    gitDiffListeners.delete(listener);
  };
}

/** Test seam: drops queued state so one test cannot leak into the next. */
export const resetWorkToolRequestsForTests = () => {
  channel.resetForTests();
  gitDiffListeners.clear();
  pendingGitDiff = null;
  gitDiffNonce = 0;
};
