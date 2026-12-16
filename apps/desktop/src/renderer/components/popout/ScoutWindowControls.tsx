import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Monitor } from "@phosphor-icons/react";
import type { PopoutTarget } from "../../../shared/popout";
import type { BotId, BotsCallMethod } from "../../../shared/types/bots";
import { screenControlShownMode } from "../../../shared/types/screenControl";
import { showToast } from "../app/toast/toastStore";
import type { BotHomeView } from "../bots/botHome";
import { ScreenControlModes, ScreenControlPill } from "../screenControl/ScreenControlPill";
import { SCREEN_CONTROL_NAME, SCREEN_MODE_INFO, screenControlBlockedReason, screenTone, type ScreenTone } from "../screenControl/screenControlCopy";
import { useScreenControl, type ScreenControlHandle } from "../screenControl/useScreenControl";
import { PopoutBarMenu, type PopoutBarParts, type PopoutNotice } from "./PopoutBar";
import { usePopoutAction, type ChatHost, type ChatHostMenuItem } from "./popoutChats";

export type ScoutWindow = {
  /** For `ChatHostContext` around the Scout's chat pane. */
  host: ChatHost;
  screen: ScreenControlHandle;
  /** Explicit Allow or Cancel for a pending screen control review. */
  reviewDecision?: (decision: "allow" | "cancel") => void;
  /** Null when this Scout can use this screen; else why not. */
  blockedReason: string | null;
  tone: ScreenTone;
  screenOpen: boolean;
  setScreenOpen: (open: boolean) => void;
};

/**
 * Screen control and the own window of one Scout, for each page that shows it:
 * its page, the project's CTO page, and the popped-out window. `scout` is null
 * while the page has none; `fallback` is what pops out then.
 */
export function useScoutWindow(scout: { id: BotId; name: string } | null, home: BotHomeView, fallback: PopoutTarget | null = null): ScoutWindow {
  const botId = scout?.id ?? null;
  const name = scout?.name ?? "";
  const screen = useScreenControl(botId, home);
  const [screenOpen, setScreenOpen] = useState(false);
  const blockedReason = screenControlBlockedReason(home, screen.state);
  const machineTarget = home.kind === "this" && home.live ? home.target : null;
  const machineTargetRef = useRef(machineTarget);
  machineTargetRef.current = machineTarget;
  const reviewDecision = useCallback((decision: "allow" | "cancel") => {
    const to = machineTargetRef.current;
    if (!to || !botId) return;
    void window.ade.bots.call({ botId, method: "reviewScreenControl" as BotsCallMethod, args: { decision } }, to)
      .catch((error: unknown) => {
        showToast({
          tone: "error",
          title: decision === "allow" ? "Could not allow step" : "Could not cancel step",
          message: error instanceof Error ? error.message : undefined,
        });
      });
  }, [botId]);
  const target = useMemo<PopoutTarget | null>(() => (botId ? { kind: "scout", botId, title: name } : fallback), [botId, fallback, name]);
  const menuItems = useMemo<readonly ChatHostMenuItem[]>(() => (botId ? [{
    id: "screen-control",
    label: `${SCREEN_CONTROL_NAME}…`,
    icon: <Monitor size={14} />,
    disabled: blockedReason != null,
    title: blockedReason ?? undefined,
    // The modes open next to the pill and take the focus.
    restoreFocus: false,
    onSelect: () => setScreenOpen(true),
  }] : []), [blockedReason, botId]);
  const host = useMemo<ChatHost>(() => ({ target, menuItems }), [menuItems, target]);
  return { host, screen, reviewDecision, blockedReason, tone: blockedReason ? "" : screenTone(screen.state), screenOpen, setScreenOpen };
}

/** The Screen pill, in a Scout's header and in its own window's header. */
export function ScoutScreenPill({ scout }: { scout: ScoutWindow }) {
  return (
    <ScreenControlPill
      state={scout.screen.state}
      blockedReason={scout.blockedReason}
      open={scout.screenOpen}
      onOpenChange={scout.setScreenOpen}
      onPick={scout.screen.pick}
    />
  );
}

/** What the popout window (both expanded and collapsed) says while the Scout's work on the screen waits for the person. */
function screenNotice({ screen, reviewDecision, blockedReason }: ScoutWindow): PopoutNotice | null {
  const { state, pick } = screen;
  if (!state || blockedReason) return null;
  const mode = screenControlShownMode(state);
  const stop = { label: "Stop", run: () => pick("off") };
  if (state.problem) return { text: state.problem, actions: [{ label: "Try again", run: () => pick(mode) }] };
  // A pick says that the person is here, so it also gives the screen back.
  if (state.phase === "takeover" || state.heldByPerson) {
    const resumeMode = mode === "off" ? "assist" : mode;
    return { text: "Paused. You're in control.", actions: [{ label: "Resume", run: () => pick(resumeMode) }, stop] };
  }
  if (state.phase === "review") {
    const text = state.reviewLabel ? `Approve: ${state.reviewLabel}` : "Needs your approval on the screen";
    const actions = reviewDecision
      ? [
          { label: "Allow", run: () => reviewDecision("allow") },
          { label: "Cancel", run: () => reviewDecision("cancel") },
        ]
      : [stop];
    return { text, actions };
  }
  return null;
}

/** A Scout's parts of the collapsed window: its face with a dot for the screen mode, which opens the modes. */
export function useScoutBar(scout: ScoutWindow, name: string, face: ReactNode): PopoutBarParts {
  const { screen, blockedReason, screenOpen, setScreenOpen } = scout;
  const close = useCallback(() => setScreenOpen(false), [setScreenOpen]);
  if (blockedReason) return { lead: face };
  const mode = SCREEN_MODE_INFO[screenControlShownMode(screen.state)].label;
  return {
    lead: (
      <button
        type="button"
        className="ade-popout-face"
        aria-haspopup="menu"
        aria-expanded={screenOpen}
        aria-label={`${name}. ${SCREEN_CONTROL_NAME}: ${mode}`}
        title={`${name}\n${SCREEN_CONTROL_NAME}: ${mode}`}
        onClick={() => setScreenOpen(!screenOpen)}
        data-testid="screen-control-face"
      >
        {face}
        <span className="ade-popout-dot" aria-hidden />
      </button>
    ),
    notice: screenNotice(scout),
    menu: screenOpen ? (
      <PopoutBarMenu label={SCREEN_CONTROL_NAME} onClose={close}>
        <ScreenControlModes
          state={screen.state}
          onPick={(next) => {
            close();
            screen.pick(next);
          }}
        />
      </PopoutBarMenu>
    ) : null,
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
