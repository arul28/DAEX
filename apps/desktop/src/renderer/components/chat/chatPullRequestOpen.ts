// Opens a pull request named in a chat, from a chip or from a plain link.

import type { LaneSummary, TerminalSessionSummary } from "../../../shared/types";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { navigateToAppTarget } from "../../lib/openExternal";
import { requestWorkTool } from "../terminals/workToolRequests";
import type { ChatRuntimeScope } from "./ChatRuntimeScope";
import { openPrInChatToolsPane } from "./chatPrPaneRequests";
import { findListedPrs, findPrOnOtherMachines, githubReaderPins, readGitHubPr, type PrLookupTarget } from "./chatPrLocator";
import { openPrInFrontProject } from "./chatPrProjectOpen";
import { canHostVisitingPr, githubVisitingPrId, openVisitingPr } from "./chatVisitingPrs";

/** The chat (or terminal session) the click is in. */
export type PullRequestOpenScope = Pick<ChatRuntimeScope, "sessionId" | "laneId" | "pin" | "binding" | "rootPath">;

/** Where the click is, with the lanes and sessions of its machine. */
export type PullRequestOpenContext = {
  scope: PullRequestOpenScope;
  lanes: LaneSummary[] | null;
  sessions: TerminalSessionSummary[] | null;
};

/**
 * A PR opens without taking the person out of the chat they are reading: this
 * chat's PR in its own PR tool, and another lane's PR as a visiting tab in the
 * same tool (`chatVisitingPrs`), with a button to that lane's chat. The PR may
 * live on another machine (a DAEX Cloud chat's PR) or on none: the visiting tab
 * then reads it through that machine, or straight from GitHub. A chat whose PR
 * tool is not on screen (another page, a side chat) opens the lane's most
 * recent chat with the PR; with no chat there, DAEX's PR page; else GitHub.
 */
export async function openPullRequest(
  target: PrLookupTarget,
  context: PullRequestOpenContext,
  /** Where the PR opens when neither DAEX nor GitHub can show it here. */
  fallback: () => void,
): Promise<void> {
  const { scope } = context;
  const [pr] = await findListedPrs(target, { pin: scope.pin, projectRoot: scope.rootPath }).catch((error: unknown) => {
    // The PR still opens (GitHub, or the caller's route); note why it skipped ADE.
    console.warn("[chips] PR lookup failed; opening the link directly", error);
    return [];
  });
  if (!pr) {
    if (scope.sessionId && canHostVisitingPr(scope.sessionId)) {
      if (await openPrFromElsewhere(scope.sessionId, target, scope)) return;
    } else if (target.owner && target.repo
      && openPrInFrontProject({ owner: target.owner, repo: target.repo }, target.number)) return;
    fallback();
    return;
  }
  const lane = context.lanes?.find((row) => row.id === pr.laneId) ?? null;
  if (lane) {
    const chats = (context.sessions ?? []).filter((row) => row.laneId === lane.id && !row.ptyId);
    const latestChat = [...chats].sort((a, b) =>
      Date.parse(b.lastActivityAt ?? b.startedAt) - Date.parse(a.lastActivityAt ?? a.startedAt))[0] ?? null;
    if (scope.sessionId && scope.laneId !== lane.id && canHostVisitingPr(scope.sessionId)) {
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
    const session = scope.sessionId && scope.laneId === lane.id ? { id: scope.sessionId } : latestChat;
    if (session) {
      if (session.id !== scope.sessionId) navigateToAppTarget({ kind: "chat", sessionId: session.id, laneId: lane.id });
      openPrInChatToolsPane({ laneId: lane.id, sessionId: session.id, prId: pr.id });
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
): Promise<boolean> {
  const found = await findPrOnOtherMachines(target, scope.binding).catch((error: unknown) => {
    console.warn("[chips] PR lookup on other machines failed", error);
    return null;
  });
  // The person may have moved to another chat while the lookup ran: that chat's
  // tools are not this click's to change.
  if (!canHostVisitingPr(hostSessionId)) return true;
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
  if (!canHostVisitingPr(hostSessionId)) return true;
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
    mergeBlockedReason: found?.blockedReason ?? null,
  });
  requestWorkTool("pr");
  return true;
}
