import { useEffect, useLayoutEffect, useRef, type MutableRefObject } from "react";
import type { ChatLaunchSnapshot } from "../../../../shared/types";
import { isChatLaunchPending, isChatLaunchSucceeded } from "../../../../shared/chatLaunch";
import { dismissChatLaunches, useChatLaunchForPane, watchChatLaunch } from "../../../state/chatLaunchStore";

export type ChatLaunchPaneState = {
  /** The chat launch behind this pane (never a CLI or cancelled launch), or null. */
  chatLaunch: ChatLaunchSnapshot | null;
  /**
   * The session id is reserved but the brain has not created the chat yet:
   * there is no summary or transcript to read, so the pane renders the launch
   * (prompt bubble, setup card, queued messages) and holds every session read.
   */
  launchAwaitingSession: boolean;
  /** The launch still owns the chat's first moments (see `isChatLaunchPending`). */
  launchQueuesComposer: boolean;
  /**
   * Sends go through the launch's queue rather than straight to the chat:
   * while it is pending, and after the agent started for as long as earlier
   * queued messages still wait for delivery — so a new message never jumps
   * ahead of them, and sending it is the host's cue to retry them.
   */
  launchRoutesSends: boolean;
};

/**
 * The new-lane launch seam of a chat pane: which launch (if any) owns the
 * chat the pane shows. Re-renders only on what the pane acts on (see
 * `useChatLaunchForPane`), never on stage progress.
 */
export function useChatLaunchPaneState(
  lockSessionId: string | null | undefined,
  renderedSessionId: string | null | undefined,
): ChatLaunchPaneState {
  const paneSessionId = lockSessionId ?? renderedSessionId ?? null;
  const snapshot = useChatLaunchForPane(paneSessionId);
  const chatLaunch = snapshot
    && snapshot.kind === "chat"
    && snapshot.phase !== "cancelled"
    && snapshot.sessionId === paneSessionId
    ? snapshot
    : null;
  const launchQueuesComposer = Boolean(chatLaunch && isChatLaunchPending(chatLaunch));
  return {
    chatLaunch,
    launchAwaitingSession: Boolean(chatLaunch && !chatLaunch.sessionCreated),
    launchQueuesComposer,
    launchRoutesSends: launchQueuesComposer
      || Boolean(chatLaunch?.agentStarted && chatLaunch.queuedMessages.length > 0),
  };
}

/**
 * What a pane does as its launch moves along. Called where the pane's other
 * session effects run (after its model-fallback effect), because effect order
 * decides which `setModelId` of a commit wins.
 */
export function useChatLaunchPaneLifecycle({
  chatLaunch,
  launchAwaitingSession,
  hasSelectedSession = false,
  refreshSessions,
  setModelId,
  seedComposer,
  optimisticSessionIdsRef,
  knownSessionIdsRef,
  onReservedSessionId,
}: {
  chatLaunch: ChatLaunchSnapshot | null;
  launchAwaitingSession: boolean;
  /** Whether the real hydrated session summary is already loaded in the pane. */
  hasSelectedSession?: boolean;
  refreshSessions: (options?: { force?: boolean }) => Promise<unknown>;
  setModelId: (modelId: string) => void;
  /**
   * Puts the whole pick this window launched with (model, effort, permission
   * mode) back in the composer; false when this window has none (a launch
   * started elsewhere), and then only the model is shown.
   */
  seedComposer?: (launch: ChatLaunchSnapshot) => boolean;
  optimisticSessionIdsRef: MutableRefObject<Set<string>>;
  knownSessionIdsRef: MutableRefObject<Set<string>>;
  onReservedSessionId?: (sessionId: string) => void;
}): void {
  // The launch's chat now exists on the host: read its summary so the header,
  // model and turn state come from the real session, in this same pane.
  const launchAwaitedSessionRef = useRef(launchAwaitingSession);
  useEffect(() => {
    const wasAwaiting = launchAwaitedSessionRef.current;
    launchAwaitedSessionRef.current = launchAwaitingSession;
    if (wasAwaiting && !launchAwaitingSession) {
      void refreshSessions({ force: true }).catch(() => undefined);
    }
  }, [launchAwaitingSession, refreshSessions]);

  // Until the hydrated session summary arrives, keep showing what the launch
  // runs with (once per visit to the launch — the user can still change it).
  // Resetting the mark when leaving the launch ensures navigating away to
  // another chat and back re-seeds the launch's model and permissions instead
  // of inheriting the previous chat's composer state.
  const seededLaunchModelRef = useRef<string | null>(null);
  const seedComposerRef = useRef(seedComposer);
  seedComposerRef.current = seedComposer;
  useEffect(() => {
    if (!chatLaunch || hasSelectedSession) {
      seededLaunchModelRef.current = null;
      return;
    }
    if (!chatLaunch.modelId) return;
    // Again when the launch's model changes (a move to a free model in its sign-in step).
    const seedKey = `${chatLaunch.launchId}\n${chatLaunch.modelId}`;
    if (seededLaunchModelRef.current === seedKey) return;
    seededLaunchModelRef.current = seedKey;
    if (seedComposerRef.current?.(chatLaunch)) return;
    setModelId(chatLaunch.modelId);
  }, [chatLaunch, hasSelectedSession, setModelId]);

  // Accept live events for the reserved id before the summary lists it.
  const reservedSessionId = chatLaunch?.sessionId ?? null;
  const onReservedSessionIdRef = useRef(onReservedSessionId);
  onReservedSessionIdRef.current = onReservedSessionId;
  useEffect(() => {
    if (!reservedSessionId) return;
    optimisticSessionIdsRef.current.add(reservedSessionId);
    knownSessionIdsRef.current.add(reservedSessionId);
    onReservedSessionIdRef.current?.(reservedSessionId);
  }, [knownSessionIdsRef, optimisticSessionIdsRef, reservedSessionId]);
}

/**
 * While this pane is on screen (`onScreen`: its page and tab are shown and the
 * pane is the shown chat or a visible grid tile) and shows its launch, the
 * corner slide-out leaves that launch out: the person is watching its setup
 * here. Keyed on the launch id, and set before paint, so the slide-out never
 * flashes a launch its own chat just opened. A launch the person saw finish
 * here is done for the slide-out too: leaving the chat later does not bring
 * it back as "ready". If it fails later (its host restarted before setup
 * ended), that dismissal ends and the slide-out shows it again, for its Retry.
 */
export function useWatchChatLaunch(chatLaunch: ChatLaunchSnapshot | null, onScreen: boolean): void {
  const launchId = chatLaunch?.launchId ?? null;
  const succeeded = chatLaunch ? isChatLaunchSucceeded(chatLaunch) : false;
  useLayoutEffect(() => {
    if (!launchId || !onScreen) return undefined;
    return watchChatLaunch(launchId);
  }, [launchId, onScreen]);
  useEffect(() => {
    if (launchId && onScreen && succeeded) dismissChatLaunches([launchId], "automatic");
  }, [launchId, onScreen, succeeded]);
}
