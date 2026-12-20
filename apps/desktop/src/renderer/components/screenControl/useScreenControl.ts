import { useCallback, useEffect, useRef, useState } from "react";
import type { BotId } from "../../../shared/types/bots";
import {
  readLiveScreenState,
  readScreenControlState,
  type LiveScreenActionArgs,
  type LiveScreenState,
  type ScreenControlMode,
  type ScreenControlState,
} from "../../../shared/types/screenControl";
import { showToast } from "../app/toast/toastStore";
import type { BotHomeView } from "../bots/botHome";

export type ScreenControlHandle = {
  /** Null until this computer's brain answers, and for a Scout that runs elsewhere. */
  state: ScreenControlState | null;
  pick: (mode: ScreenControlMode) => void;
  /** Live Screen voice/vision control state for this local Scout. */
  live: LiveScreenState | null;
  startLive: () => void;
  stopLive: () => void;
  toggleLive: () => void;
  toggleMute: () => void;
  stopAction: () => void;
  confirmLive: () => void;
  cancelLive: () => void;
  resumeLive: () => void;
  sendUtterance: (text: string, audioBase64?: string) => void;
};

const INACTIVE_LIVE: LiveScreenState = {
  active: false,
  phase: "off",
  muted: false,
  statusText: "",
};

function mergeLiveResult(current: ScreenControlState | null, raw: unknown): ScreenControlState | null {
  const full = readScreenControlState(raw);
  if (full) return full;
  const directLive = readLiveScreenState(raw);
  if (directLive) {
    return current
      ? { ...current, live: directLive }
      : { supported: true, choice: null, session: null, phase: null, problem: null, modes: [], live: directLive };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const nestedState = readScreenControlState(record.state);
    if (nestedState) return nestedState;
    const nestedLive = readLiveScreenState(record.live);
    if (nestedLive) {
      return current
        ? { ...current, live: nestedLive }
        : { supported: true, choice: null, session: null, phase: null, problem: null, modes: [], live: nestedLive };
    }
  }
  return null;
}

/**
 * A Scout's screen control, from the brain of this computer: read once, then
 * kept by its events. Nothing is asked for a Scout that runs somewhere else.
 */
export function useScreenControl(botId: BotId | null, home: BotHomeView): ScreenControlHandle {
  const [state, setState] = useState<ScreenControlState | null>(null);
  const target = home.kind === "this" && home.live ? home.target : null;
  const targetRef = useRef(target);
  targetRef.current = target;
  const liveRef = useRef<LiveScreenState | null>(null);
  liveRef.current = state?.live ?? null;
  const reqSeqRef = useRef(0);
  const here = target != null;

  useEffect(() => {
    reqSeqRef.current += 1;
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

  const runLiveAction = useCallback((
    args: LiveScreenActionArgs,
    options: {
      errorTitle: string;
      optimistic?: (prev: LiveScreenState | null) => LiveScreenState;
    },
  ) => {
    const to = targetRef.current;
    if (!to || !botId) return;
    const seq = ++reqSeqRef.current;
    const previousLive = liveRef.current;
    if (options.optimistic) {
      const nextLive = options.optimistic(previousLive);
      setState((current) => (
        current
          ? { ...current, problem: null, live: nextLive }
          : { supported: true, choice: null, session: null, phase: null, problem: null, modes: [], live: nextLive }
      ));
    }
    void window.ade.bots.call({ botId, method: "liveScreenAction", args }, to)
      .then((raw) => {
        if (reqSeqRef.current !== seq) return;
        setState((current) => mergeLiveResult(current, raw) ?? current);
      })
      .catch((error: unknown) => {
        showToast({
          tone: "error",
          title: options.errorTitle,
          message: error instanceof Error ? error.message : undefined,
        });
        void window.ade.bots.call({ botId, method: "getScreenControl" }, to)
          .then((raw) => {
            if (reqSeqRef.current !== seq) return;
            const refreshed = readScreenControlState(raw);
            if (refreshed) setState(refreshed);
            else setState((current) => (current ? { ...current, live: previousLive } : current));
          })
          .catch(() => {
            if (reqSeqRef.current !== seq) return;
            setState((current) => (current ? { ...current, live: previousLive } : current));
          });
      });
  }, [botId]);

  const startLive = useCallback(() => {
    runLiveAction({ action: "start" }, {
      errorTitle: "Live Screen did not start",
      optimistic: (prev) => ({
        ...(prev ?? INACTIVE_LIVE),
        active: true,
        phase: "starting",
        muted: false,
        statusText: "Starting…",
        confirm: null,
        error: null,
      }),
    });
  }, [runLiveAction]);

  const stopLive = useCallback(() => {
    runLiveAction({ action: "stop" }, {
      errorTitle: "Could not stop Live Screen",
      optimistic: (prev) => ({
        ...(prev ?? INACTIVE_LIVE),
        active: false,
        phase: "off",
        statusText: "",
        confirm: null,
        error: null,
      }),
    });
  }, [runLiveAction]);

  const toggleLive = useCallback(() => {
    if (liveRef.current?.active) stopLive();
    else startLive();
  }, [startLive, stopLive]);

  const toggleMute = useCallback(() => {
    const wasMuted = liveRef.current?.muted === true;
    const nextMuted = !wasMuted;
    runLiveAction({ action: nextMuted ? "mute" : "unmute" }, {
      errorTitle: nextMuted ? "Could not mute microphone" : "Could not unmute microphone",
      optimistic: (prev) => ({
        ...(prev ?? INACTIVE_LIVE),
        active: true,
        muted: nextMuted,
        statusText: nextMuted ? "Muted" : (prev?.phase === "listening" ? "Listening…" : prev?.statusText ?? "Listening…"),
      }),
    });
  }, [runLiveAction]);

  const stopAction = useCallback(() => {
    runLiveAction({ action: "stop_action" }, {
      errorTitle: "Could not stop action",
      optimistic: (prev) => ({
        ...(prev ?? INACTIVE_LIVE),
        active: true,
        phase: "listening",
        statusText: prev?.muted ? "Muted" : "Stopped",
        confirm: null,
      }),
    });
  }, [runLiveAction]);

  const confirmLive = useCallback(() => {
    runLiveAction({ action: "confirm" }, {
      errorTitle: "Could not allow action",
      optimistic: (prev) => ({
        ...(prev ?? INACTIVE_LIVE),
        active: true,
        phase: "acting",
        statusText: prev?.confirm?.prompt ? `Running…` : "Running…",
        confirm: null,
      }),
    });
  }, [runLiveAction]);

  const cancelLive = useCallback(() => {
    runLiveAction({ action: "cancel" }, {
      errorTitle: "Could not cancel action",
      optimistic: (prev) => ({
        ...(prev ?? INACTIVE_LIVE),
        active: true,
        phase: "listening",
        statusText: prev?.muted ? "Muted" : "Cancelled",
        confirm: null,
      }),
    });
  }, [runLiveAction]);

  const resumeLive = useCallback(() => {
    runLiveAction({ action: "resume" }, {
      errorTitle: "Could not resume Live Screen",
      optimistic: (prev) => ({
        ...(prev ?? INACTIVE_LIVE),
        active: true,
        phase: "listening",
        statusText: prev?.muted ? "Muted" : "Listening…",
        error: null,
      }),
    });
  }, [runLiveAction]);

  const sendUtterance = useCallback((text: string, audioBase64?: string) => {
    const trimmed = text.trim();
    if (!trimmed && !audioBase64) return;
    runLiveAction(
      { action: "utterance", text: trimmed, ...(audioBase64 ? { audioBase64 } : {}) },
      {
        errorTitle: "Could not send command",
        optimistic: (prev) => ({
          ...(prev ?? INACTIVE_LIVE),
          active: true,
          phase: "acting",
          lastUtterance: trimmed || prev?.lastUtterance || null,
          statusText: trimmed || "Working…",
          confirm: null,
          error: null,
        }),
      },
    );
  }, [runLiveAction]);

  return {
    state,
    pick,
    live: state?.live ?? null,
    startLive,
    stopLive,
    toggleLive,
    toggleMute,
    stopAction,
    confirmLive,
    cancelLive,
    resumeLive,
    sendUtterance,
  };
}
