import { useContext, useMemo, type ReactNode } from "react";
import { UNSAFE_NavigationContext as RouterNavigationContext, parsePath, type Navigator, type To } from "react-router-dom";
import type { AppNavigationTarget } from "../../../shared/types/core";
import type { OpenProjectBinding } from "../../../shared/types";
import { upstreamChatRoute, type UpstreamChatRef } from "../../../shared/upstreamRoutes";
import { openExternalUrl } from "../../lib/openExternal";
import { useLatestCallback } from "../../lib/stableIdentity";
import { openPrInChatToolsPane } from "../chat/chatPrPaneRequests";
import { nextFilesOpenNonce, requestFilesOpenInTools } from "../files/v2/filesOpenRequests";
import { requestWorkTool } from "../terminals/workToolRequests";

/**
 * The repository of an Upstream chat has no project tab, so DAEX's Files,
 * Lanes and PRs pages can't show it. Every link of the chat to one of them
 * opens the same thing in the tools beside the chat, or on GitHub.
 */

type FileState = {
  openFilePath?: string;
  openPathType?: string;
  laneId?: string | null;
  filesPin?: OpenProjectBinding | null;
  startLine?: number;
  startColumn?: number;
};

function openFileBeside(chat: UpstreamChatRef, state: FileState, pin: OpenProjectBinding | null): void {
  if (!state.openFilePath) {
    requestWorkTool("files");
    return;
  }
  requestFilesOpenInTools({
    path: state.openFilePath,
    laneId: state.laneId ?? chat.laneId,
    pin: state.filesPin ?? pin,
    pathType: state.openPathType === "directory" ? "directory" : "file",
    line: state.startLine,
    column: state.startColumn,
    nonce: nextFilesOpenNonce(),
  });
}

/** What the chat's own code opens with the router. True when it opened here. */
function openRouteBeside(chat: UpstreamChatRef, to: To, state: unknown, pin: OpenProjectBinding | null, openChat: (sessionId: string) => void): boolean {
  const { pathname, search } = typeof to === "string" ? parsePath(to) : to;
  const page = /^\/(files|prs|lanes|history|work)(?:\/|$)/.exec(pathname ?? "")?.[1];
  if (!page) return false;
  const sessionId = new URLSearchParams(search ?? "").get("sessionId");
  if (page === "files") openFileBeside(chat, (state ?? {}) as FileState, pin);
  else if (page === "prs") requestWorkTool("pr");
  else if (sessionId) openChat(sessionId);
  else if (page !== "work") requestWorkTool("git");
  return true;
}

/** A link of the app (a chip, a menu) to something of the task in front. True when it opened here. */
export function openTargetBesideUpstreamChat(chat: UpstreamChatRef, target: AppNavigationTarget): boolean {
  switch (target.kind) {
    case "file":
      if (target.laneId !== chat.laneId) return false;
      openFileBeside(chat, { openFilePath: target.path, filesPin: target.filesPin, startLine: target.line ?? undefined }, null);
      return true;
    case "commit":
    case "lane":
      if (target.laneId !== chat.laneId) return false;
      requestWorkTool("git");
      return true;
    case "pr": {
      const repo = target.repoOwner && target.repoName ? `${target.repoOwner}/${target.repoName}` : chat.repo;
      if (target.prId && (target.laneId ?? chat.laneId) === chat.laneId) {
        openPrInChatToolsPane({ laneId: chat.laneId, sessionId: chat.sessionId, prId: target.prId });
        return true;
      }
      if (!target.prNumber) return false;
      openExternalUrl(`https://github.com/${repo}/pull/${target.prNumber}`);
      return true;
    }
    case "branch":
      openExternalUrl(`https://github.com/${target.repoOwner}/${target.repoName}/tree/${target.branch}`);
      return true;
    default:
      return false;
  }
}

/** Keeps the links of the chat inside it on this page. Other pages (Settings) open as always. */
export function UpstreamChatLinks({ chat, pin, children }: { chat: UpstreamChatRef; pin: OpenProjectBinding | null; children: ReactNode }) {
  const router = useContext(RouterNavigationContext);
  const { navigator } = router;
  const stays = useLatestCallback((to: To, state: unknown) =>
    openRouteBeside(chat, to, state, pin, (sessionId) => navigator.push(upstreamChatRoute(chat, sessionId))));
  const value = useMemo(() => ({
    ...router,
    navigator: {
      createHref: (to) => navigator.createHref(to),
      encodeLocation: navigator.encodeLocation?.bind(navigator),
      go: (delta) => navigator.go(delta),
      push: (to, state, options) => { if (!stays(to, state)) navigator.push(to, state, options); },
      replace: (to, state, options) => { if (!stays(to, state)) navigator.replace(to, state, options); },
    } satisfies Navigator,
  }), [navigator, router, stays]);
  return <RouterNavigationContext.Provider value={value}>{children}</RouterNavigationContext.Provider>;
}
