import type { OpenProjectBinding } from "../../../shared/types";
import type { LinkOpenModifiers } from "../../lib/linkOpenTarget";
import { openLinkFromUi } from "../../lib/openExternal";
import { useLatestCallback } from "../../lib/stableIdentity";
import { useAppStoreApi } from "../../state/appStore";
import { readMachineRowsForPin } from "../../state/crossMachineLanes";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { useScoutTranscriptLinks } from "./chatPrProjectOpen";
import { clickedPullRequest, openChatWebLink, openPullRequest, startLinkOpen, type PullRequestOpenScope } from "./chatPullRequestOpen";
import { visitingPrHostOnScreen } from "./chatVisitingPrs";

export type ChatLinkOpener = (url: string | null | undefined, modifiers?: LinkOpenModifiers | null) => void;

/**
 * The click on a web link in a chat (`openChatWebLink`): a reply, a tool row, a
 * source, a scene.
 *
 * The opener keeps its identity and reads the chat at the click, so a long
 * transcript of links holds no store subscription.
 */
export function useChatLinkOpener(): ChatLinkOpener {
  const scope = useChatRuntimeScope();
  const scoutLinks = useScoutTranscriptLinks();
  const appStore = useAppStoreApi();
  return useLatestCallback<ChatLinkOpener>((url, modifiers) => {
    if (!url) return;
    // The same text outside a chat (a PR's description) has no PR tool beside it.
    if (!scope.sessionId && !scoutLinks.scout) {
      openLinkFromUi(url, modifiers, { runtimePin: scope.homePin });
      return;
    }
    openChatWebLink(url, modifiers, {
      scope,
      ...readMachineRowsForPin(appStore.getState(), scope.binding),
      ...scoutLinks,
    });
  });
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
    const isLatest = startLinkOpen();
    if (!pull) {
      openPage();
      return;
    }
    void (async () => {
      const host = visitingPrHostOnScreen();
      // A session without a pin runs on the tab's own machine.
      const atClick = appStore.getState();
      const binding = runtimePin ?? atClick.projectBinding ?? null;
      const laneId = chat.sessionId ? null : await readLaneId();
      // The person clicked another link or chose another session while the lane was read.
      if (!isLatest() || (host && visitingPrHostOnScreen() !== host)) return;
      const scope: PullRequestOpenScope = chat.sessionId ? chat : {
        sessionId: host ?? sessionId,
        laneId,
        pin: runtimePin,
        binding,
        rootPath: binding?.rootPath ?? null,
      };
      await openPullRequest(pull, { scope, ...readMachineRowsForPin(appStore.getState(), scope.binding) }, openPage, isLatest);
    })();
  });
}
