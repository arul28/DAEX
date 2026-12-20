import type { CSSProperties } from "react";
import { Microphone, MicrophoneSlash, Stop } from "@phosphor-icons/react";
import { botColorById } from "../../../shared/types/bots";
import { popOutChat, popoutOffered, usePopoutFrame } from "../popout/popoutChats";
import type { ScoutWindow } from "../popout/ScoutWindowControls";
import { liveScreenStatusLabel } from "./screenControlCopy";
import "./screenControl.css";

/**
 * Pinned active strip shown directly under a Scout's header (in both the main
 * Scout page and expanded pop-out chat) while Live Screen is running.
 * Zero footprint at rest.
 */
export function ScoutLiveStrip({ scout }: { scout: ScoutWindow }) {
  const frame = usePopoutFrame();
  const { screen, blockedReason, scoutLook, scoutName, host } = scout;
  const live = screen.live;

  if (!live?.active || blockedReason) return null;

  const accent = scoutLook ? botColorById(scoutLook.color) : null;
  const stripStyle = accent
    ? ({
        "--scout-accent": accent.dark,
        "--scout-accent-light": accent.light,
      } as CSSProperties)
    : undefined;

  const tone = live.phase === "paused" || live.phase === "error"
    ? "takeover"
    : live.phase === "confirm" || live.muted
      ? "review"
      : "live";

  const isPulsing = live.phase === "starting"
    || (live.phase === "listening" && !live.muted)
    || live.phase === "acting"
    || live.phase === "handoff";

  const displayName = scoutName || "Scout";
  const statusText = live.phase === "confirm" && live.confirm
    ? live.confirm.prompt
    : live.phase === "paused"
      ? "Paused — you have the mouse"
      : live.phase === "error" && live.error
        ? live.error
        : live.phase === "listening" && !live.muted
          ? `Live Screen active · ${displayName} is watching`
          : `Live Screen · ${liveScreenStatusLabel(live, displayName)}`;

  const canShowPill = Boolean(frame) || (Boolean(host.target) && popoutOffered());
  const handleShowPill = () => {
    if (frame) {
      frame.setSize("bar");
    } else if (host.target && popoutOffered()) {
      void popOutChat(host.target);
    }
  };

  return (
    <div
      className="ade-live-strip"
      style={stripStyle}
      data-tone={tone}
      data-live={isPulsing ? "" : undefined}
      role="status"
      aria-live="polite"
      data-testid="scout-live-strip"
    >
      <div className="ade-live-strip-info">
        <span className="ade-screen-pill-dot" aria-hidden />
        <span className="ade-live-strip-text" title={statusText}>{statusText}</span>
      </div>

      <div className="ade-live-strip-actions">
        {live.phase === "confirm" && live.confirm ? (
          <>
            <button
              type="button"
              className="ade-live-strip-btn"
              data-variant="primary"
              onClick={screen.confirmLive}
              data-testid="scout-live-strip-allow"
            >
              Allow
            </button>
            <button
              type="button"
              className="ade-live-strip-btn"
              onClick={screen.cancelLive}
              data-testid="scout-live-strip-cancel"
            >
              Cancel
            </button>
          </>
        ) : live.phase === "paused" ? (
          <>
            <button
              type="button"
              className="ade-live-strip-btn"
              data-variant="primary"
              onClick={screen.resumeLive}
              data-testid="scout-live-strip-resume"
            >
              Resume
            </button>
            <button
              type="button"
              className="ade-live-strip-btn"
              onClick={screen.stopLive}
              data-testid="scout-live-strip-end"
            >
              End
            </button>
          </>
        ) : (
          <>
            {live.phase === "acting" ? (
              <button
                type="button"
                className="ade-live-strip-btn"
                data-variant="danger"
                onClick={screen.stopAction}
                title="Stop current action"
                data-testid="scout-live-strip-stop"
              >
                <Stop size={11} weight="fill" aria-hidden />
                <span>Stop</span>
              </button>
            ) : null}
            <button
              type="button"
              className="ade-live-strip-btn ade-live-strip-icon"
              data-muted={live.muted ? "true" : undefined}
              aria-pressed={live.muted}
              aria-label={live.muted ? "Unmute microphone" : "Mute microphone"}
              title={live.muted ? "Unmute microphone" : "Mute microphone"}
              onClick={screen.toggleMute}
              data-testid="scout-live-strip-mute"
            >
              {live.muted ? <MicrophoneSlash size={12} weight="bold" aria-hidden /> : <Microphone size={12} aria-hidden />}
            </button>
            {canShowPill ? (
              <button
                type="button"
                className="ade-live-strip-btn"
                onClick={handleShowPill}
                data-testid="scout-live-strip-pill"
              >
                Show pill
              </button>
            ) : null}
            <button
              type="button"
              className="ade-live-strip-btn"
              onClick={screen.stopLive}
              data-testid="scout-live-strip-end"
            >
              End
            </button>
          </>
        )}
      </div>
    </div>
  );
}
