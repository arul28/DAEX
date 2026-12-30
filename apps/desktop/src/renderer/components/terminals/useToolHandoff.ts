import { useCallback, useEffect, useMemo, useRef } from "react";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { isTrackedAgentCliToolType } from "../../../shared/types/sessions";
import { enqueueCliInput, setCliInputRoute } from "./cliInputBoxState";
import type { AgentChatSteerResult } from "../../../shared/types/chat";
import type { DeviceKind } from "../../../shared/types/deviceSources";
import { supportsActiveTurnDispatchMode } from "../../../shared/types/chat";
import type { WorkSidebarTab } from "../../state/appStore";
import { providerFromChatToolType } from "../../lib/sessions";
import { sendWithCloudWakeMark } from "../../state/cloudSavedChatsSync";
import { noteCloudAdsSentInChat } from "../../state/cloudAdsSent";
import { newClientSendId } from "../../../shared/adeCloud/chatQueue";
import { showToast } from "../app/toast/toastStore";
import { withChatPin } from "../chat/chatMachinePin";
import { useChatPaneScope } from "../chat/agentChatApi";
import { deviceSourceErrorText } from "./chatDeviceSources";
import { DEVICE_KINDS } from "./workToolCatalog";
import type { ToolHold, ToolHoldKind } from "../../../shared/types/toolHolds";
import { useChatToolHolds, useToolHoldFeed } from "../../state/toolHoldStore";
import { handBackChatTool, holdKindForWorkTool, takeOverChatTool } from "../../lib/toolHoldActions";
import type { CatalogCardView } from "./useWorkToolCatalog";
import type { ToolMachine } from "./useToolMachines";

/** A tap on a simulator takes it over; with no more taps for this long, it goes back to the agent. */
const TOUCH_HOLD_MS = 60_000;

/**
 * Whether a person's note reaches this chat's agent while it works: its
 * provider's profile joins a note to the live turn (`steer.inline`). A
 * queue-only provider (Qwen, Antigravity, Kimi, Droid) holds a note until the
 * turn ends. A take-over does not depend on it: the brain refuses the agent's
 * actions on a held tool whichever provider runs it.
 */
function agentTakesNotesMidTurn(session: TerminalSessionSummary | null): boolean {
  const provider = session ? providerFromChatToolType(session.toolType) : null;
  return Boolean(provider && supportsActiveTurnDispatchMode(provider, "inline"));
}

/**
 * Take over, hand back, and the machine-switch request of the rows above an
 * open tool (`WorkToolPanelBar`).
 *
 * Take over is a hold on the brain that runs the chat
 * (`shared/types/toolHolds.ts`): from the press until the hand back, every
 * agent action on that tool is refused there (`human_hold_active`), for every
 * provider. The brain tells a running turn that takes notes, and leaves the
 * hand back's note for the chat's next turn otherwise: no turn is ever started
 * to say either. The hold shows here, on the chat's hand-off card, on the
 * phone and on the web, whichever of them took it.
 *
 * The machine-switch request still goes on the chat's own send path: inline
 * into a running turn where the provider takes that, else queued for its next
 * turn, and the toast says which happened.
 *
 * `session` is the chat's row, only when it is the chat the pane serves.
 */
export function useToolHandoff(args: {
  sessionId: string | null;
  pin: OpenProjectBinding | null;
  session: TerminalSessionSummary | null;
  turnRunning: boolean;
  active: boolean;
  /** Tabs open in the strip, and the one on screen: closing the held tool's tab hands it back. */
  openTools: readonly WorkSidebarTab[];
  effectiveTool: WorkSidebarTab | null;
  /** The chat's lane: a screen or a device is the lane's, so its hold names it. */
  laneId?: string | null;
}) {
  const { sessionId, pin, session, turnRunning, active, openTools, effectiveTool } = args;
  const laneId = args.laneId ?? session?.laneId ?? null;
  const paneScope = useChatPaneScope();
  const proofSurface = paneScope?.kind === "personal" ? "personal" as const : undefined;
  const proofLaneId = proofSurface === "personal" ? null : laneId;
  const canTellAgent = agentTakesNotesMidTurn(session);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const turnRunningRef = useRef(turnRunning);
  turnRunningRef.current = turnRunning;
  const canTellRef = useRef(canTellAgent);
  canTellRef.current = canTellAgent;

  useToolHoldFeed(sessionId, pin, active, laneId);
  const holds = useChatToolHolds(sessionId, laneId);
  const holdsRef = useRef(holds);
  holdsRef.current = holds;
  /**
   * Holds this window took: only those are handed back when their tab, the
   * pane or the chat goes. `sessionId` owns the hold; `from` is the chat this
   * window showed (a lane-mate's hold differs).
   */
  const takenHereRef = useRef(new Map<ToolHoldKind, { sessionId: string; from: string; holdId: string | null; pin: OpenProjectBinding | null }>());

  const noteToAgent = useCallback(async (
    chatId: string,
    chatPin: OpenProjectBinding | null,
    text: string,
    dispatchMode: "inline" | undefined,
    sentByUser = false,
  ): Promise<AgentChatSteerResult | null> => {
    try {
      const result = await withChatPin(chatPin, (scopedPin) => window.ade.agentChat.steer(
        { sessionId: chatId, text, ...(dispatchMode ? { dispatchMode } : {}), ...(sentByUser ? { sentByUser } : {}) },
        scopedPin,
      ));
      if (result.reason === "queue_full") {
        showToast({ tone: "warning", title: "The agent's queue is full", message: "Send it again once the queue clears.", report: false });
        return null;
      }
      return result;
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't reach the agent", message: deviceSourceErrorText(error), report: false });
      return null;
    }
  }, []);

  const askMachine = useCallback((kind: DeviceKind, machine: ToolMachine) => {
    if (!sessionId) return;
    const noun = DEVICE_KINDS[kind].noun;
    const id = `${kind}@${machine.isCloudIphone ? "cloud" : machine.isChat ? "here" : machine.name}`;
    const inline = canTellRef.current && turnRunningRef.current;
    void noteToAgent(
      sessionId,
      pinRef.current,
      `Please switch the ${noun} to ${machine.name} (ade devices use "${id}").`,
      inline ? "inline" : undefined,
    ).then((result) => {
      if (!result) return;
      showToast({
        id: "work-tools-agent-note",
        tone: result.queued ? "info" : "success",
        title: result.queued ? "Queued for the agent's next turn" : "Sent to the agent",
        message: `Asked it to switch the ${noun} to ${machine.name}.`,
      });
    });
  }, [noteToAgent, sessionId]);

  /**
   * A request from an open tool's start screen ("Boot a simulator"), as the
   * person's own message: sent as a new turn when the chat is idle, joined to
   * the running turn where the provider takes that, else queued for its next
   * turn. Resolves whether the agent got it.
   */
  const askAgent = useCallback(async (text: string): Promise<boolean> => {
    if (!sessionId) return false;
    const chatPin = pinRef.current;
    if (session?.id === sessionId && session.tracked && isTrackedAgentCliToolType(session.toolType)) {
      if (!chatPin) return false;
      // Same serialized, prompt-aware delivery as the CLI input box.
      setCliInputRoute(sessionId, { pin: chatPin, offline: false });
      const saved = enqueueCliInput(sessionId, text, []);
      if (!saved) showToast({ tone: "warning", title: "Queued in this window only", message: "Storage is full. Keep this window open until the CLI receives your request." });
      return true;
    }
    if (turnRunningRef.current) {
      const result = await noteToAgent(sessionId, chatPin, text, canTellRef.current ? "inline" : undefined, true);
      if (!result) return false;
      // The person's own words: Pricing v3's proof, as the composer's steer.
      noteCloudAdsSentInChat(chatPin, sessionId, result.steerId, {
        laneId: proofLaneId,
        surface: proofSurface,
        remoteWork: session?.remoteWork,
      });
      showToast({
        id: "work-tools-agent-note",
        tone: result.queued ? "info" : "success",
        title: result.queued ? "Queued for the agent's next turn" : "Sent to the agent",
        message: text,
      });
      return true;
    }
    const clientSendId = newClientSendId();
    try {
      await sendWithCloudWakeMark(sessionId, chatPin, () => withChatPin(chatPin, (scopedPin) => (
        window.ade.agentChat.send({ sessionId, text, clientSendId, sentByUser: true }, scopedPin)
      )));
      noteCloudAdsSentInChat(chatPin, sessionId, clientSendId, {
        laneId: proofLaneId,
        surface: proofSurface,
        remoteWork: session?.remoteWork,
      });
      return true;
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't reach the agent", message: deviceSourceErrorText(error), report: false });
      return false;
    }
  }, [noteToAgent, proofLaneId, proofSurface, session, sessionId]);

  /**
   * Set while a tap, not the button, is what took a tool over: each tool's own
   * countdown to going back, so a touch on one never stops another's.
   * `endTouchHold()` with no kind stops them all.
   */
  const touchTimersRef = useRef(new Map<ToolHoldKind, number>());
  /** When each kind's touch timer was last armed, so continuous drags/wheels re-arm at most once a second. */
  const lastTouchExtendRef = useRef(new Map<ToolHoldKind, number>());
  const endTouchHold = useCallback((kind?: ToolHoldKind) => {
    const timers = touchTimersRef.current;
    for (const [timedKind, timer] of [...timers]) {
      if (kind && timedKind !== kind) continue;
      window.clearTimeout(timer);
      timers.delete(timedKind);
      lastTouchExtendRef.current.delete(timedKind);
    }
  }, []);

  /** `released`: nobody pressed Done, the tool or chat went away from this window. */
  const handBackKind = useCallback((kind: ToolHoldKind, note?: string | null, released = false) => {
    // Handed back, however: its touch countdown has nothing left to end.
    endTouchHold(kind);
    const taken = takenHereRef.current.get(kind);
    // Letting go is of this window's own take-over: with none recorded there is nothing of its to end.
    if (released && !taken) return undefined;
    takenHereRef.current.delete(kind);
    // A lane-mate's hold on the lane's screen or device is handed back as that chat's.
    const chatId = taken?.sessionId ?? holdsRef.current.get(kind)?.chatSessionId ?? sessionId;
    if (!chatId) return undefined;
    return handBackChatTool({
      chatSessionId: chatId,
      kind,
      note: note ?? null,
      pin: taken?.pin ?? pinRef.current,
      released,
      // Letting go ends only this window's own take-over, never a newer hold.
      ...(released && taken?.holdId ? { holdId: taken.holdId } : {}),
    });
  }, [endTouchHold, sessionId]);

  /** `quiet`: a touch on the picture, which tells the agent nothing (`ToolHold.quiet`). */
  const takeOver = useCallback((tile: CatalogCardView, options: { quiet?: boolean } = {}) => {
    if (!sessionId) return;
    const kind = holdKindForWorkTool(tile.tool);
    if (!kind) return;
    // The button keeps what a touch took: no countdown hands it back.
    endTouchHold(kind);
    // One hold at a time from this window: the tool held before is handed back
    // first, so the agent is never left waiting on a tool nobody watches.
    // A lane-mate's ask for the lane's screen or device is taken as that chat's.
    const asked = holdsRef.current.get(kind);
    const chatId = asked?.chatSessionId ?? sessionId;
    for (const [heldKind, taken] of takenHereRef.current) {
      if (heldKind !== kind || taken.sessionId !== chatId) handBackKind(heldKind, null, true);
    }
    // The agent's own hand-off is not this window's to let go of: it stays
    // the person's until they press Done, wherever they go meanwhile.
    const ownTake = asked?.origin !== "agent";
    if (ownTake) takenHereRef.current.set(kind, { sessionId: chatId, from: sessionId, holdId: null, pin: pinRef.current });
    void takeOverChatTool({ chatSessionId: chatId, kind, laneId, pin: pinRef.current, quiet: options.quiet === true })
      .then((hold) => {
        const taken = takenHereRef.current.get(kind);
        if (!taken || taken.sessionId !== chatId) return;
        // Not taken, or it turned out to be the agent's hand-off (this window had not heard of it yet).
        if (!hold || hold.origin === "agent") takenHereRef.current.delete(kind);
        else taken.holdId = hold.holdId;
      });
  }, [endTouchHold, handBackKind, laneId, sessionId]);

  const holdFor = useCallback((tool: WorkSidebarTab | null | undefined): ToolHold | null => {
    const kind = holdKindForWorkTool(tool);
    return kind ? holds.get(kind) ?? null : null;
  }, [holds]);

  /**
   * The person's input reached the device (`DEVICE_INPUT_EVENT`). While the
   * agent uses it (`agentUses`) that takes it over, so the two do not work on
   * it at once; each later input pushes the hand-back a minute on. A take-over
   * still on its way to the brain counts as taken, so a scroll's stream of
   * wheels asks once.
   */
  const touch = useCallback((tile: CatalogCardView, agentUses: boolean, options?: { continuous?: boolean }) => {
    const kind = holdKindForWorkTool(tile.tool);
    if (!kind) return;
    const timers = touchTimersRef.current;
    const needsTakeOver = agentUses && !holdsRef.current.get(kind) && !takenHereRef.current.has(kind);
    if (needsTakeOver) {
      takeOver(tile, { quiet: true });
    } else {
      if (!timers.has(kind)) return;
      const last = lastTouchExtendRef.current.get(kind) ?? 0;
      if (options?.continuous && Date.now() - last < 1_000) return;
    }
    endTouchHold(kind);
    lastTouchExtendRef.current.set(kind, Date.now());
    timers.set(kind, window.setTimeout(() => {
      timers.delete(kind);
      lastTouchExtendRef.current.delete(kind);
      handBackKind(kind, null, true);
    }, TOUCH_HOLD_MS));
  }, [endTouchHold, handBackKind, takeOver]);
  // A touch's countdown belongs to the chat it was made in: moving on stops it
  // (that chat's take-over is let go below), so it never ends a later one.
  useEffect(() => () => endTouchHold(), [endTouchHold, sessionId]);

  /** Hand back the tool on screen (or the one held), with the person's optional note. */
  const handBack = useCallback((note?: string | null) => {
    const onScreen = holdKindForWorkTool(effectiveTool);
    const kind = onScreen && holdsRef.current.get(onScreen)
      ? onScreen
      : [...holdsRef.current.keys()][0] ?? [...takenHereRef.current.keys()][0] ?? null;
    return kind ? handBackKind(kind, note) : undefined;
  }, [effectiveTool, handBackKind]);

  // Closing the tool's tab, the pane, or moving to another chat hands back
  // what this window took. A hold the agent asked for, or one the phone took,
  // stays until the person hands it back there.
  const openKinds = useMemo(() => new Set(
    [...openTools, effectiveTool].map((tool) => holdKindForWorkTool(tool)).filter(Boolean) as ToolHoldKind[],
  ), [effectiveTool, openTools]);
  useEffect(() => {
    for (const [kind, taken] of [...takenHereRef.current]) {
      if (!active || taken.from !== sessionId || !openKinds.has(kind)) handBackKind(kind, null, true);
    }
  }, [active, handBackKind, openKinds, sessionId]);
  // The brain ended it (the phone handed back, it timed out): nothing left to hand back from here.
  useEffect(() => {
    for (const [kind, taken] of [...takenHereRef.current]) {
      if (taken.holdId && taken.from === sessionId && holds.get(kind)?.holdId !== taken.holdId) takenHereRef.current.delete(kind);
    }
  }, [holds, sessionId]);
  useEffect(() => () => {
    for (const kind of [...takenHereRef.current.keys()]) handBackKind(kind, null, true);
  }, [handBackKind]);

  const heldTool = useMemo<WorkSidebarTab | null>(() => {
    for (const tool of [effectiveTool, ...openTools]) {
      const kind = holdKindForWorkTool(tool);
      if (tool && kind && holds.get(kind)?.phase === "held") return tool;
    }
    return null;
  }, [effectiveTool, holds, openTools]);

  return {
    /** The tool the person holds for the chat on screen. */
    heldTool,
    /** The hold behind a tool's tab: the person's, or a hand-off waiting for them. */
    holdFor,
    askMachine,
    askAgent,
    takeOver,
    touch,
    handBack,
  };
}
