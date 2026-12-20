import { arePathsEqual } from "../../lib/pathUtils";
import { isValidRepoRelativePath, parseDeeplink } from "../../../shared/deeplinks";
import type { AppNavigationTarget, OpenProjectBinding } from "../../../shared/types/core";
import type { OpenSearchResultRequest } from "../../../shared/windowRepositoryTabs";
import { useAppStore } from "../../state/appStore";
import { setPendingSessionAnchor } from "../terminals/pendingSessionAnchors";
import { setPendingChatFind } from "../chat/chatFindTargets";

function isDestination(binding: OpenProjectBinding | null, pin: OpenProjectBinding) {
  if (pin.kind === "local") return binding?.kind === "local" && arePathsEqual(binding.rootPath, pin.rootPath);
  return binding?.kind === "remote" && binding.rootPath === pin.rootPath
    && binding.targetId === pin.targetId && binding.projectId === pin.projectId;
}

/** The new window can receive IPC before its first project has hydrated. */
export function waitForSearchProject(pin: OpenProjectBinding, signal: AbortSignal): Promise<boolean> {
  const ready = () => {
    const state = useAppStore.getState();
    if (state.projectBinding && !isDestination(state.projectBinding, pin)) return false;
    return state.projectBinding && state.projectHydrated && !state.projectTransition ? true : null;
  };
  const initial = ready();
  if (initial != null || signal.aborted) return Promise.resolve(initial === true && !signal.aborted);
  return new Promise((resolve) => {
    function finish(ok: boolean) {
      unsubscribe();
      signal.removeEventListener("abort", cancel);
      window.clearTimeout(timer);
      resolve(ok);
    }
    const cancel = () => finish(false);
    const timer = window.setTimeout(cancel, 8000);
    const unsubscribe = useAppStore.subscribe(() => {
      const outcome = ready();
      if (outcome != null) finish(outcome);
    });
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function selectSession({ item, query }: OpenSearchResultRequest, binding?: OpenProjectBinding) {
  const sessionId = item.sessionId;
  if (!sessionId) return null;
  const parsed = item.deepLink ? parseDeeplink(item.deepLink) : null;
  const target = parsed?.ok ? parsed.target : null;
  const anchor = target?.kind === "session" && target.sessionId === sessionId ? target : null;
  if (anchor) setPendingSessionAnchor(sessionId, { event: anchor.event, offset: anchor.offset });
  if (query && item.kind === "chat") setPendingChatFind(sessionId, query, anchor?.event ?? null);
  window.dispatchEvent(new CustomEvent("ade:work:select-session", {
    detail: { sessionId, laneId: item.laneId ?? undefined, ...(binding ? { binding } : {}) },
  }));
  return sessionId;
}

/** Files and Work can target a different copy in place. Other web screens
 * use the foreground project, so switch through the store before dispatch. */
export async function landHostedSearchResult(
  request: OpenSearchResultRequest,
  navigate: (target: AppNavigationTarget) => void,
): Promise<boolean> {
  const { item, pin } = request;
  const state = useAppStore.getState();
  if (!isDestination(state.projectBinding, pin)) {
    if (item.kind === "file") {
      const parsed = parseDeeplink(item.deepLink);
      if (!parsed.ok || parsed.target.kind !== "file" || !isValidRepoRelativePath(parsed.target.path)) return false;
      const { path, line, laneId } = parsed.target;
      navigate({ kind: "file", path, line, laneId: laneId ?? item.laneId, filesPin: pin });
      return true;
    }
    if (item.kind === "chat" || item.kind === "terminal") {
      if (!selectSession(request, pin)) return false;
      // A URL session id would be resolved against the foreground copy.
      navigate({ kind: "route", route: "/work" });
      return true;
    }
    if (pin.kind === "remote") await state.switchRemoteProject(pin.targetId, pin.projectId);
    else await state.switchProjectToPath(pin.rootPath);
  }
  return landSearchResult(request, async (target) => {
    navigate(target);
    return true;
  });
}

/** Interpret only the payload matching the result kind. Never navigate an arbitrary index URL. */
export async function landSearchResult(
  request: OpenSearchResultRequest,
  dispatch: (target: AppNavigationTarget) => Promise<boolean>,
): Promise<boolean> {
  const { item, pin } = request;
  const state = useAppStore.getState();
  if (!isDestination(state.projectBinding, pin)) return false;
  state.cancelNewTab();
  if (item.kind === "chat" || item.kind === "terminal") {
    const sessionId = selectSession(request);
    return !!sessionId && dispatch({ kind: "work", sessionId, laneId: item.laneId });
  }
  const parsed = item.deepLink ? parseDeeplink(item.deepLink) : null;
  const target = parsed?.ok ? parsed.target : null;
  switch (item.kind) {
    case "project":
      return true;
    case "file":
      return target?.kind === "file" && isValidRepoRelativePath(target.path)
        && dispatch({ kind: "file", path: target.path, line: target.line, laneId: target.laneId ?? item.laneId, filesPin: pin });
    case "pr":
      return dispatch({ kind: "pr", prId: item.id.replace(/^pr:/, "") });
    case "lane":
      return !!item.laneId && dispatch({ kind: "lane", laneId: item.laneId });
    case "commit":
      return target?.kind === "commit" && !!(target.laneId ?? item.laneId)
        && dispatch({ kind: "commit", laneId: target.laneId ?? item.laneId, sha: target.sha });
    case "branch": {
      const lane = state.lanes.find((row) => row.branchRef === item.title);
      if (lane) return dispatch({ kind: "lane", laneId: lane.id });
      if (target?.kind === "branch") return dispatch(target);
      // A checkout without an origin indexes local branches against its lane.
      return !!item.laneId && dispatch({ kind: "lane", laneId: item.laneId });
    }
    case "linear":
      return dispatch({ kind: "linear-issue", issueIdentifier: item.id.replace(/^linear:/, "") });
    case "artifact":
      return dispatch({ kind: "artifact", artifactId: item.id.replace(/^artifact:/, "") });
    case "automation":
      if (target?.kind === "automation-run") return dispatch(target);
      return item.id.startsWith("automation:") && dispatch({
        kind: "route", route: `/automations?rule=${encodeURIComponent(item.id.slice("automation:".length))}`,
      });
  }
}
