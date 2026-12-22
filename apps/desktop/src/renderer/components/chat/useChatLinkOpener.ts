import { useCallback, useRef } from "react";

import type { OpenProjectBinding } from "../../../shared/types";
import type { LinkOpenModifiers } from "../../lib/linkOpenTarget";
import { openLinkFromUi } from "../../lib/openExternal";
import { useLatestCallback } from "../../lib/stableIdentity";
import { useAppStoreApi } from "../../state/appStore";
import { readMachineRowsForPin } from "../../state/crossMachineLanes";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { githubPullFromUrl, openScoutTranscriptLink, useScoutTranscriptLinks } from "./chatPrProjectOpen";
import type { PrLookupTarget } from "./chatPrLocator";
import { openPullRequest, type PullRequestOpenScope } from "./chatPullRequestOpen";
import { visitingPrHostOnScreen } from "./chatVisitingPrs";

export type ChatLinkOpener = (url: string | null | undefined, modifiers?: LinkOpenModifiers | null) => void;

/** The pull request a plain click names. Mod+Click and Shift+Click want the web page, so they name none. */
function clickedPullRequest(url: string, modifiers: LinkOpenModifiers | null | undefined): PrLookupTarget | null {
  if (modifiers?.metaKey || modifiers?.ctrlKey || modifiers?.shiftKey) return null;
  const pull = githubPullFromUrl(url);
  return pull ? { number: pull.number, owner: pull.repo.owner, repo: pull.repo.repo } : null;
}

/**
 * The click on a web link in a chat: a reply, a tool row, a source, a scene.
 *
 * A pull request opens in DAEX's PR view and an issue in DAEX's issue viewer
 * (`openLinkFromUi`). Every other page follows the person's link setting.
 * Mod+Click and Shift+Click always open the web page.
 *
 * The opener keeps its identity and reads the chat at the click, so a long
 * transcript of links holds no store subscription.
 */
export function useChatLinkOpener(): ChatLinkOpener {
  const scope = useChatRuntimeScope();
  const scoutLinks = useScoutTranscriptLinks();
  const appStore = useAppStoreApi();
  const latestRef = useRef({ scope, scoutLinks });
  latestRef.current = { scope, scoutLinks };
  return useCallback<ChatLinkOpener>((url, modifiers) => {
    if (!url) return;
    const { scope: chat, scoutLinks: { scout, onScoutsTab } } = latestRef.current;
    if (scout && openScoutTranscriptLink(url, { onScoutsTab, runtimePin: chat.pin })) return;
    const openPage = () => openLinkFromUi(url, modifiers, { runtimePin: chat.pin });
    const pull = chat.sessionId ? clickedPullRequest(url, modifiers) : null;
    if (!pull) {
      openPage();
      return;
    }
    void openPullRequest(
      pull,
      { scope: chat, ...readMachineRowsForPin(appStore.getState(), chat.binding) },
      openPage,
    );
  }, [appStore]);
}

/**
 * The same click in a terminal: a CLI session, or a chat's shell. A pull
 * request opens in the PR tool beside the session on screen. `runtimePin` is
 * the terminal's machine, whose `localhost` its other links mean.
 */
export function useTerminalLinkOpener({ sessionId, runtimePin, readLaneId }: {
  sessionId: string;
  runtimePin: OpenProjectBinding | null;
  readLaneId: () => Promise<string | null>;
}): (url: string, modifiers: LinkOpenModifiers) => void {
  const chat = useChatRuntimeScope();
  const appStore = useAppStoreApi();
  return useLatestCallback((url: string, modifiers: LinkOpenModifiers) => {
    const openPage = () => openLinkFromUi(url, modifiers, { runtimePin });
    const pull = clickedPullRequest(url, modifiers);
    if (!pull) {
      openPage();
      return;
    }
    void (async () => {
      const laneId = chat.sessionId ? null : await readLaneId();
      const state = appStore.getState();
      const binding = runtimePin ?? state.projectBinding ?? null;
      const scope: PullRequestOpenScope = chat.sessionId ? chat : {
        sessionId: visitingPrHostOnScreen() ?? sessionId,
        laneId,
        pin: runtimePin,
        binding,
        rootPath: binding?.rootPath ?? null,
      };
      await openPullRequest(pull, { scope, ...readMachineRowsForPin(state, scope.binding) }, openPage);
    })();
  });
}
