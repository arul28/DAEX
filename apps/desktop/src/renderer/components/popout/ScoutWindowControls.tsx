import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Monitor } from "@phosphor-icons/react";
import type { PopoutTarget } from "../../../shared/popout";
import type { BotId, BotLook } from "../../../shared/types/bots";
import { screenControlShownMode } from "../../../shared/types/screenControl";
import { showToast } from "../app/toast/toastStore";
import type { BotHomeView } from "../bots/botHome";
import { ScoutLivePill } from "../screenControl/ScoutLivePill";
import { ScreenControlPill } from "../screenControl/ScreenControlPill";
import {
  LIVE_SCREEN_NAME,
  screenControlBlockedReason,
  screenTone,
  type ScreenTone,
} from "../screenControl/screenControlCopy";
import { useScreenControl, type ScreenControlHandle } from "../screenControl/useScreenControl";
import type { PopoutBarParts, PopoutNotice } from "./PopoutBar";
import {
  popOutChat,
  popoutOffered,
  usePopoutAction,
  usePopoutFrame,
  type ChatHost,
  type ChatHostMenuItem,
} from "./popoutChats";

export type ScoutWindow = {
  /** For `ChatHostContext` around the Scout's chat pane. */
  host: ChatHost;
  screen: ScreenControlHandle;
  /** Explicit Allow or Cancel for a pending screen control review. */
  reviewDecision: (decision: "allow" | "cancel") => void;
  /** Null when this Scout can use this screen; else why not. */
  blockedReason: string | null;
  tone: ScreenTone;
  screenOpen: boolean;
  setScreenOpen: (open: boolean) => void;
  /** The Scout's identity for Live Screen UI. */
  scoutName: string;
  scoutLook: BotLook | null;
  /** Binary Live Screen toggle: starts + pops out into the floating capsule, or stops cleanly. */
  toggleLiveScreen: () => void;
};

/**
 * Screen control and the own window of one Scout, for each page that shows it:
 * its page, the project's CTO page, and the popped-out window. `scout` is null
 * while the page has none; `fallback` is what pops out then.
 */
export function useScoutWindow(
  scout: { id: BotId; name: string; look?: BotLook } | null,
  home: BotHomeView,
  fallback: PopoutTarget | null = null,
): ScoutWindow {
  const botId = scout?.id ?? null;
  const name = scout?.name ?? "";
  const look = scout?.look ?? null;
  const frame = usePopoutFrame();
  const screen = useScreenControl(botId, home);
  const [screenOpen, setScreenOpen] = useState(false);
  const blockedReason = screenControlBlockedReason(home, screen.state);
  const machineTarget = home.kind === "this" && home.live ? home.target : null;
  const machineTargetRef = useRef(machineTarget);
  machineTargetRef.current = machineTarget;

  const reviewDecision = useCallback((decision: "allow" | "cancel") => {
    const to = machineTargetRef.current;
    if (!to || !botId) return;
    void window.ade.bots.call({ botId, method: "reviewScreenControl", args: { decision } }, to)
      .catch((error: unknown) => {
        showToast({
          tone: "error",
          title: decision === "allow" ? "Could not allow step" : "Could not cancel step",
          message: error instanceof Error ? error.message : undefined,
        });
      });
  }, [botId]);

  const target = useMemo<PopoutTarget | null>(
    () => (botId ? { kind: "scout", botId, title: name } : fallback),
    [botId, fallback, name],
  );

  const liveActive = screen.live?.active === true;

  // When Live Screen transitions on in a popped-out Scout window, collapse straight into the sleek Live capsule.
  const prevLiveActiveRef = useRef(false);
  useEffect(() => {
    const wasActive = prevLiveActiveRef.current;
    prevLiveActiveRef.current = liveActive;
    if (liveActive && !wasActive && frame && frame.size === "chat") {
      frame.setSize("bar");
    }
  }, [frame, liveActive]);

  const { startLive, stopLive } = screen;
  const toggleLiveScreen = useCallback(() => {
    if (blockedReason) return;
    if (liveActive) {
      stopLive();
      return;
    }
    startLive();
    if (frame) {
      if (frame.size !== "bar") frame.setSize("bar");
    } else if (target && popoutOffered()) {
      void popOutChat(target);
    }
  }, [blockedReason, frame, liveActive, startLive, stopLive, target]);

  const menuItems = useMemo<readonly ChatHostMenuItem[]>(() => (botId ? [{
    id: "screen-control",
    label: liveActive ? `Stop ${LIVE_SCREEN_NAME}` : `Start ${LIVE_SCREEN_NAME}`,
    icon: <Monitor size={14} />,
    disabled: blockedReason != null,
    title: blockedReason ?? undefined,
    onSelect: toggleLiveScreen,
  }] : []), [blockedReason, botId, liveActive, toggleLiveScreen]);

  const host = useMemo<ChatHost>(() => ({ target, menuItems }), [menuItems, target]);
  return {
    host,
    screen,
    reviewDecision,
    blockedReason,
    tone: blockedReason ? "" : screenTone(screen.state),
    screenOpen,
    setScreenOpen,
    scoutName: name,
    scoutLook: look,
    toggleLiveScreen,
  };
}

/** The Live Screen toggle pill, in a Scout's header and in its own window's header. */
export function ScoutScreenPill({ scout }: { scout: ScoutWindow }) {
  return (
    <ScreenControlPill
      state={scout.screen.state}
      blockedReason={scout.blockedReason}
      look={scout.scoutLook}
      scoutName={scout.scoutName}
      onToggle={scout.toggleLiveScreen}
    />
  );
}

/** What the expanded popout window says while the Scout's screen work waits for the person. */
function screenNotice({ screen, reviewDecision, blockedReason }: ScoutWindow): PopoutNotice | null {
  const { state, pick, live } = screen;
  if (!state || blockedReason) return null;
  if (live?.active) {
    if (live.phase === "confirm" && live.confirm) {
      return {
        text: live.confirm.prompt,
        actions: [
          { label: "Allow", run: screen.confirmLive },
          { label: "Cancel", run: screen.cancelLive },
        ],
      };
    }
    if (live.phase === "paused") {
      return {
        text: "Paused — you have the mouse",
        actions: [
          { label: "Resume", run: screen.resumeLive },
          { label: "End", run: screen.stopLive },
        ],
      };
    }
    if (live.phase === "error" && live.error) {
      return {
        text: live.error,
        actions: [{ label: "End", run: screen.stopLive }],
      };
    }
    return null;
  }
  const mode = screenControlShownMode(state);
  const stop = { label: "Stop", run: () => pick("off") };
  if (state.problem) return { text: state.problem, actions: [{ label: "Try again", run: () => pick(mode) }] };
  if (state.phase === "takeover" || state.heldByPerson) {
    const resumeMode = mode === "off" ? "assist" : mode;
    return { text: "Paused. You're in control.", actions: [{ label: "Resume", run: () => pick(resumeMode) }, stop] };
  }
  if (state.phase === "review") {
    const text = state.reviewLabel ? `Approve: ${state.reviewLabel}` : "Needs your approval on the screen";
    return {
      text,
      actions: [
        { label: "Allow", run: () => reviewDecision("allow") },
        { label: "Cancel", run: () => reviewDecision("cancel") },
      ],
    };
  }
  return null;
}

/**
 * A Scout's parts of the collapsed window.
 * When `scout.screen.live?.active` is true, renders the redesigned Scout-personalized
 * `ScoutLivePill` floating capsule; otherwise keeps the compact collapsed prompt bar
 * with clicking the Scout's face starting Live Screen directly.
 */
export function useScoutBar(scout: ScoutWindow, name: string, face: ReactNode): PopoutBarParts {
  const frame = usePopoutFrame();
  const { screen, blockedReason, scoutLook, toggleLiveScreen } = scout;
  const live = screen.live;

  if (blockedReason) return { lead: face };

  if (live?.active) {
    return {
      notice: screenNotice(scout),
      renderLiveBar: (onContextMenu) => (
        <ScoutLivePill
          name={name}
          look={scoutLook}
          live={live}
          onToggleMute={screen.toggleMute}
          onStopAction={screen.stopAction}
          onOpenChat={() => frame?.setSize("chat")}
          onEndLive={screen.stopLive}
          onConfirm={screen.confirmLive}
          onCancel={screen.cancelLive}
          onResume={screen.resumeLive}
          onSendUtterance={screen.sendUtterance}
          onContextMenu={onContextMenu}
        />
      ),
    };
  }

  return {
    lead: (
      <button
        type="button"
        className="ade-popout-face"
        aria-label={`${name}. Start ${LIVE_SCREEN_NAME}`}
        title={`${name} — Start ${LIVE_SCREEN_NAME}`}
        onClick={toggleLiveScreen}
        data-testid="screen-control-face"
      >
        {face}
        <span className="ade-popout-dot" aria-hidden />
      </button>
    ),
    notice: screenNotice(scout),
  };
}

/** What a Scout's header adds before its panel and settings buttons. `hasScout`: this header shows a Scout, not a plain chat. */
export function ScoutHeaderControls({ scout, hasScout = true }: { scout: ScoutWindow; hasScout?: boolean }) {
  const action = usePopoutAction(scout.host.target);
  return (
    <>
      {hasScout ? <ScoutScreenPill scout={scout} /> : null}
      {action ? (
        <button
          type="button"
          className="kit-icon-btn ade-cto-header-btn"
          aria-label={action.label}
          title={action.label}
          onClick={action.run}
          data-testid="scout-pop-out"
        >
          <ArrowUpRight size={14} />
        </button>
      ) : null}
    </>
  );
}
