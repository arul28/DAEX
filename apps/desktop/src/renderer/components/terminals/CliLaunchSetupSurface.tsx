import type { MouseEvent } from "react";
import { isCloudCliSignInLaunch } from "../../../shared/cloudLaunchCard";
import type { LaneSummary, TerminalSessionSummary } from "../../../shared/types";
import { getChatLaunchEntry, useChatLaunchSnapshot } from "../../state/chatLaunchStore";
import { ChatRuntimeScopeProvider } from "../chat/ChatRuntimeScope";
import { hideChatLaunch } from "../chat/launch/chatLaunchActions";
import { CloudCliLaunchCard } from "../chat/launch/CloudCliLaunchCard";
import { LaneSetupCard } from "../chat/launch/LaneSetupCard";
import { useWatchChatLaunch } from "../chat/launch/useChatLaunchPaneState";
import { CliSessionWorkSurfaceHeader } from "./CliSessionWorkSurfaceHeader";

/**
 * A CLI's tab from the send until its terminal starts, on any computer: what
 * was sent and the same setup card a chat shows, with the sign-in in place
 * when its computer needs one.
 */
export function CliLaunchSetupSurface({
  session,
  lanes,
  compact,
  onScreen,
  onContextMenu,
  onToggleToolsPane,
  toolsPaneOpen,
  onOpenFullView,
}: {
  session: TerminalSessionSummary;
  lanes: LaneSummary[];
  compact: boolean;
  onScreen: boolean;
  onContextMenu?: (session: TerminalSessionSummary, event: MouseEvent<HTMLElement>) => void;
  onToggleToolsPane?: () => void;
  toolsPaneOpen?: boolean;
  onOpenFullView?: () => void;
}) {
  const snapshot = useChatLaunchSnapshot(session.id);
  useWatchChatLaunch(snapshot, onScreen);
  if (!snapshot) return null;
  // The computer this launch runs on, for what its card saves there ("Add secrets").
  const host = snapshot.cloud ? snapshot.cloud.binding : getChatLaunchEntry(snapshot.launchId)?.binding ?? null;
  const prompt = snapshot.prompt.displayText?.trim() || snapshot.prompt.text.trim();
  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      <CliSessionWorkSurfaceHeader
        settingUp
        compact={compact}
        session={session}
        lanes={lanes}
        onContextMenu={onContextMenu}
        onToggleToolsPane={onToggleToolsPane}
        toolsPaneOpen={toolsPaneOpen}
        onOpenFullView={onOpenFullView}
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto flex max-w-2xl flex-col gap-4">
          {prompt ? (
            <p className="ml-auto line-clamp-6 max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-fg/[0.06] px-3.5 py-2 text-[13px] text-fg/90">{prompt}</p>
          ) : null}
          {isCloudCliSignInLaunch(snapshot)
            ? <CloudCliLaunchCard snapshot={snapshot} onDismiss={() => hideChatLaunch(snapshot.launchId)} />
            : <ChatRuntimeScopeProvider pin={host} binding={host} laneId={snapshot.laneId} sessionId={null}>
                <LaneSetupCard variant="thread" snapshot={snapshot} inlineTerminalSignIn />
              </ChatRuntimeScopeProvider>}
        </div>
      </div>
    </div>
  );
}
