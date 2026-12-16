import { useCallback, useMemo, useState } from "react";
import { ArrowUpRight, Monitor } from "@phosphor-icons/react";
import type { PopoutTarget } from "../../../shared/popout";
import type { BotId } from "../../../shared/types/bots";
import type { BotHomeView } from "../bots/botHome";
import { ScreenControlModes, ScreenControlPill } from "../screenControl/ScreenControlPill";
import { SCREEN_CONTROL_NAME, screenControlBlockedReason, screenTone, type ScreenTone } from "../screenControl/screenControlCopy";
import { useScreenControl, type ScreenControlHandle } from "../screenControl/useScreenControl";
import { usePopoutAction, usePopoutFrame, type ChatHost, type ChatHostMenuItem } from "./popoutChats";

export type ScoutWindow = {
  /** For `ChatHostContext` around the Scout's chat pane. */
  host: ChatHost;
  screen: ScreenControlHandle;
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
  return { host, screen, blockedReason, tone: blockedReason ? "" : screenTone(screen.state), screenOpen, setScreenOpen };
}

/** The Screen pill, in a Scout's header and in its own window's header. */
export function ScoutScreenPill({ scout }: { scout: ScoutWindow }) {
  const bar = usePopoutFrame()?.size === "bar";
  return (
    <ScreenControlPill
      state={scout.screen.state}
      blockedReason={scout.blockedReason}
      open={scout.screenOpen}
      onOpenChange={scout.setScreenOpen}
      onPick={scout.screen.pick}
      inline={bar}
    />
  );
}

/** The modes in the collapsed bar's own window, under its header; a floating menu has no room there. */
export function ScoutBarModes({ scout }: { scout: ScoutWindow }) {
  const bar = usePopoutFrame()?.size === "bar";
  const { screen, setScreenOpen } = scout;
  const pick = useCallback((mode: Parameters<ScreenControlHandle["pick"]>[0]) => {
    setScreenOpen(false);
    screen.pick(mode);
  }, [screen, setScreenOpen]);
  if (!bar || !scout.screenOpen || scout.blockedReason) return null;
  return (
    <div
      className="ade-popout-modes"
      onKeyDown={(event) => {
        if (event.key === "Escape") setScreenOpen(false);
      }}
    >
      <ScreenControlModes state={screen.state} onPick={pick} />
    </div>
  );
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
