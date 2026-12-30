// Opens a web link or a pull request named in a chat, from a chip or from a plain link.

import type { LaneSummary, TerminalSessionSummary } from "../../../shared/types";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { POPOUT_ROUTE_HASH } from "../../../shared/popoutRoute";
import type { LinkOpenModifiers } from "../../lib/linkOpenTarget";
import { navigateToAppTarget, openLinkFromUi } from "../../lib/openExternal";
import { requestWorkTool } from "../terminals/workToolRequests";
import type { ChatRuntimeScope } from "./ChatRuntimeScope";
import { openPrInChatToolsPane } from "./chatPrPaneRequests";
import { findListedPrs, findPrOnOtherMachines, githubReaderPins, readGitHubPr, type PrLookupTarget } from "./chatPrLocator";
import { githubPullFromUrl, openPrInFrontProject, openScoutTranscriptLink } from "./chatPrProjectOpen";
import { canHostVisitingPr, githubVisitingPrId, openVisitingPr, visitingPrHostOnScreen } from "./chatVisitingPrs";

/** The chat (or terminal session) the click is in. */
export type PullRequestOpenScope = Pick<ChatRuntimeScope, "sessionId" | "laneId" | "pin" | "binding" | "rootPath"> & {
  homePin?: ChatRuntimeScope["homePin"];
};

/** Where the click is, with the lanes and sessions of its machine. */
export type PullRequestOpenContext = {
  scope: PullRequestOpenScope;
  lanes: LaneSummary[] | null;
  sessions: TerminalSessionSummary[] | null;
};

let latestLinkOpen = 0;

/**
 * Marks a link click. The result tells whether it is still the last one: a slow
 * lookup for an earlier click must not replace what a later click opened.
 */
export function startLinkOpen(): () => boolean {
  const linkOpen = ++latestLinkOpen;
  return () => linkOpen === latestLinkOpen;
}

/** Mod+Click and Shift+Click ask for the web page, in one browser or the other. */
function asksForWebPage(modifiers: LinkOpenModifiers | null | undefined): boolean {
  return Boolean(modifiers?.metaKey || modifiers?.ctrlKey || modifiers?.shiftKey);
}

/** The pull request a plain click on the link names. */
export function clickedPullRequest(url: string, modifiers: LinkOpenModifiers | null | undefined): PrLookupTarget | null {
  const pull = asksForWebPage(modifiers) ? null : githubPullFromUrl(url);
  return pull ? { number: pull.number, owner: pull.repo.owner, repo: pull.repo.repo } : null;
}

/**
 * A web link in a chat. A pull request opens in DAEX's PR view and an issue in
 * DAEX's issue viewer (`openLinkFromUi`). Every other page follows the person's
 * link setting. Mod+Click and Shift+Click always open the web page.
 */
export function openChatWebLink(
  url: string,
  modifiers: LinkOpenModifiers | null | undefined,
  context: PullRequestOpenContext & {
    /** A scout's chat, which has no PR tool beside it (`openScoutTranscriptLink`). */
    scout: boolean;
    onScoutsTab: boolean;
  },
): void {
  const runtimePin = context.scope.homePin !== undefined ? context.scope.homePin : context.scope.pin;
  const isLatest = startLinkOpen();
  if (context.scout && !asksForWebPage(modifiers)
    && openScoutTranscriptLink(url, { onScoutsTab: context.onScoutsTab, runtimePin })) return;
  const openPage = () => openLinkFromUi(url, modifiers, { runtimePin });
  const pull = clickedPullRequest(url, modifiers);
  if (pull) void openPullRequest(pull, context, openPage, isLatest);
  else openPage();
}

/** A popped-out chat's window has no Work page: a project window opens what it asks for (`RouteForwarder`). */
function isPoppedOutWindow(): boolean {
  return window.location.hash.startsWith(POPOUT_ROUTE_HASH);
}

/**
 * A PR opens without taking the person out of the chat they are reading: this
 * chat's PR in its own PR tool, and another lane's PR as a visiting tab in the
 * same tool (`chatVisitingPrs`), with a button to that lane's chat. The PR may
 * live on another machine (a DAEX Cloud chat's PR) or on none: the visiting tab
 * then reads it through that machine, or straight from GitHub. Another lane's PR
 * clicked where no PR tool is on screen (another page) opens that lane's most
 * recent chat with the PR. DAEX's PR page opens when that lane has no chat, or
 * when the chat itself is outside Work (a popped-out chat, an automation's run).
 * Else GitHub.
 */
export async function openPullRequest(
  target: PrLookupTarget,
  context: PullRequestOpenContext,
  /** Where the PR opens when neither DAEX nor GitHub can show it here. */
  fallback: () => void,
  /** The click's own mark, from a caller that waits before this call. */
  isLatest: () => boolean = startLinkOpen(),
): Promise<void> {
  const { scope } = context;
  const hostAtClick = visitingPrHostOnScreen();
  const [pr] = await findListedPrs(target, { pin: scope.pin, projectRoot: scope.rootPath }).catch((error: unknown) => {
    // The PR still opens (GitHub, or the caller's route); note why it skipped ADE.
    console.warn("[chips] PR lookup failed; opening the link directly", error);
    return [];
  });
  // The person went to another chat in Work while the lookup ran: the PR must
  // not take them away from it.
  if (!isLatest() || (hostAtClick && visitingPrHostOnScreen() !== hostAtClick)) return;
  if (!pr) {
    if (scope.sessionId && canHostVisitingPr(scope.sessionId)) {
      if (await openPrFromElsewhere(scope.sessionId, target, scope, isLatest)) return;
    } else if (target.owner && target.repo
      && openPrInFrontProject({ owner: target.owner, repo: target.repo }, target.number)) return;
    fallback();
    return;
  }
  const lane = context.lanes?.find((row) => row.id === pr.laneId) ?? null;
  // The chat's own PR needs no lane row: the window's lists leave some lanes out (`state/upstreamLanes`).
  const ownPr = Boolean(scope.sessionId) && scope.laneId === pr.laneId;
  const host = ownPr ? visitingPrHostOnScreen() : null;
  if (host) {
    // A side chat has no tools of its own: the chat of this lane beside it takes the PR.
    openPrInChatToolsPane({ laneId: pr.laneId, sessionId: host === scope.sessionId ? host : null, prId: pr.id });
    return;
  }
  if (lane && !ownPr) {
    const chats = (context.sessions ?? []).filter((row) => row.laneId === lane.id && !row.ptyId);
    const latestChat = [...chats].sort((a, b) =>
      Date.parse(b.lastActivityAt ?? b.startedAt) - Date.parse(a.lastActivityAt ?? a.startedAt))[0] ?? null;
    if (scope.sessionId && canHostVisitingPr(scope.sessionId)) {
      // Another lane's PR: a tab in THIS chat's PR tool, on this chat's machine.
      openVisitingPr(scope.sessionId, {
        prId: pr.id,
        prNumber: pr.githubPrNumber,
        prPin: null,
        github: null,
        mergeBlockedReason: null,
        laneId: lane.id,
        laneMachineId: null,
        sourceKeys: [],
        laneName: laneDisplayName(lane),
        ownerSessionId: latestChat?.id ?? null,
        ownerTitle: latestChat?.title?.trim() || null,
        pinKey: scope.binding?.key ?? null,
      });
      requestWorkTool("pr");
      return;
    }
    if (latestChat && !isPoppedOutWindow()) {
      navigateToAppTarget({ kind: "chat", sessionId: latestChat.id, laneId: lane.id });
      openPrInChatToolsPane({ laneId: lane.id, sessionId: latestChat.id, prId: pr.id });
      return;
    }
  }
  navigateToAppTarget({ kind: "pr", prId: pr.id, prNumber: pr.githubPrNumber, repoOwner: pr.repoOwner, repoName: pr.repoName });
}

/**
 * A PR the chat's machine has no row for, shown beside the chat anyway: through
 * the machine that holds its row when that machine is reachable, else from
 * GitHub (an offline owner only holds back the merge). False when GitHub does
 * not know it as a pull request either: the caller's own route takes over.
 */
async function openPrFromElsewhere(
  hostSessionId: string,
  target: PrLookupTarget,
  scope: PullRequestOpenScope,
  isLatest: () => boolean,
): Promise<boolean> {
  const found = await findPrOnOtherMachines(target, scope.binding).catch((error: unknown) => {
    console.warn("[chips] PR lookup on other machines failed", error);
    return null;
  });
  // The person may have moved to another chat or clicked another link while the
  // lookup ran: the tools on screen are not this click's to change.
  if (!isLatest() || !canHostVisitingPr(hostSessionId)) return true;
  const owner = found?.laneChats[0] ?? null;
  const common = {
    prNumber: target.number,
    laneId: found?.pr.laneId ?? null,
    laneMachineId: found?.machine.machineId ?? null,
    sourceKeys: found?.machine.pin ? [found.machine.pin.key] : [],
    laneName: found?.lane ? laneDisplayName(found.lane) : null,
    ownerSessionId: owner?.id ?? null,
    ownerTitle: owner?.title?.trim() || null,
    pinKey: scope.binding?.key ?? null,
  };
  if (found && !found.blockedReason && found.machine.pin) {
    openVisitingPr(hostSessionId, {
      ...common,
      prId: found.pr.id,
      prPin: found.machine.pin,
      github: null,
      mergeBlockedReason: null,
    });
    requestWorkTool("pr");
    return true;
  }
  const facts = await readGitHubPr(
    found ? { number: target.number, owner: found.pr.repoOwner, repo: found.pr.repoName } : target,
    scope.rootPath,
    githubReaderPins(scope.binding),
  ).catch((error: unknown) => {
    console.warn("[chips] GitHub read of the PR failed", error);
    return null;
  });
  if (!isLatest() || !canHostVisitingPr(hostSessionId)) return true;
  if (!facts) return false;
  openVisitingPr(hostSessionId, {
    ...common,
    sourceKeys: [...common.sourceKeys, ...(facts.readerKey ? [facts.readerKey] : [])],
    prId: githubVisitingPrId(facts.owner, facts.repo, target.number),
    prPin: null,
    github: {
      owner: facts.owner,
      repo: facts.repo,
      title: facts.title ?? found?.pr.title ?? null,
      state: facts.state ?? found?.pr.state ?? "open",
    },
    // Merging runs through the online repository reader even when the lane's
    // owning machine is asleep or offline.
    mergeBlockedReason: null,
  });
  requestWorkTool("pr");
  return true;
}
