import { useCallback, useEffect, useRef, useState } from "react";
import type { BotId } from "../../../shared/types/bots";
import { readScreenControlState, type ScreenControlMode, type ScreenControlState } from "../../../shared/types/screenControl";
import { showToast } from "../app/toast/toastStore";
import type { BotHomeView } from "../bots/botHome";

export type ScreenControlHandle = {
  /** Null until this computer's brain answers, and for a Scout that runs elsewhere. */
  state: ScreenControlState | null;
  pick: (mode: ScreenControlMode) => void;
};

/**
 * A Scout's screen control, from the brain of this computer: read once, then
 * kept by its events. Nothing is asked for a Scout that runs somewhere else.
 */
export function useScreenControl(botId: BotId | null, home: BotHomeView): ScreenControlHandle {
  const [state, setState] = useState<ScreenControlState | null>(null);
  const target = home.kind === "this" && home.live ? home.target : null;
  const targetRef = useRef(target);
  targetRef.current = target;
  const here = target != null;

  useEffect(() => {
    setState(null);
    if (!here || !botId) return undefined;
    let cancelled = false;
    const read = () => {
      const to = targetRef.current;
      if (!to) return;
      void window.ade.bots.call({ botId, method: "getScreenControl" }, to)
        .then((raw) => {
          if (!cancelled) setState(readScreenControlState(raw));
        })
        .catch(() => {
          // A brain from before screen control: the pill stays quiet.
        });
    };
    const off = window.ade.bots.onEvent((event) => {
      if (event.kind === "screen" && event.botId === botId) setState(event.state);
      // Also what main sends after the brain came back.
      else if (event.kind === "registry") read();
    });
    read();
    return () => {
      cancelled = true;
      off();
    };
  }, [botId, here]);

  const pick = useCallback((mode: ScreenControlMode) => {
    const to = targetRef.current;
    if (!to || !botId) return;
    // Off answers at once on screen, and so does every other pick.
    setState((current) => (current ? { ...current, choice: mode, problem: null, ...(mode === "off" ? { session: null, phase: null } : {}) } : current));
    void window.ade.bots.call({ botId, method: "setScreenControl", args: { mode } }, to)
      .then((raw) => {
        const next = readScreenControlState(raw);
        if (next) setState(next);
      })
      .catch((error: unknown) => {
        showToast({ tone: "error", title: "Screen control did not change", message: error instanceof Error ? error.message : undefined });
        void window.ade.bots.call({ botId, method: "getScreenControl" }, to).then((raw) => setState(readScreenControlState(raw))).catch(() => undefined);
      });
  }, [botId]);

  return { state, pick };
}
