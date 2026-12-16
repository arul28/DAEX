import { useEffect, type ReactNode } from "react";
import { ArrowLineDownLeft, Minus, X } from "@phosphor-icons/react";
import { POPOUT_COPY } from "../../../shared/popout";
import { GlobalVoiceCaptureIndicator } from "../voice/GlobalVoiceCaptureIndicator";
import { PopoutBar, type PopoutBarParts } from "./PopoutBar";
import type { PopoutFrame } from "./popoutChats";

/**
 * The one header of a popped-out window. It moves the window. In the bar it is
 * the capsule itself (`PopoutBar`). `children`: what this chat adds before the
 * window's own buttons (a Scout's Screen pill); `bar`: what it adds there.
 */
export function PopoutHeader({ frame, title, status, leading, bar, children }: {
  frame: PopoutFrame;
  title: string;
  status: string | null;
  leading?: ReactNode;
  bar?: PopoutBarParts;
  children?: ReactNode;
}) {
  // The taskbar and the window list name it after its chat.
  useEffect(() => {
    document.title = title;
  }, [title]);
  if (frame.size === "bar") return <PopoutBar frame={frame} title={title} status={status} {...bar} />;
  return (
    <>
      <header className="ade-popout-header" data-testid="popout-header">
        {leading}
        <div className="ade-popout-name" title={status ? `${title}, ${status.toLowerCase()}` : title} aria-live="polite">
          <span className="ade-popout-title">{title}</span>
          {status ? <span className="ade-popout-status">{status}</span> : null}
        </div>
        <div className="ade-popout-actions">
          <GlobalVoiceCaptureIndicator />
          {children}
          <button
            type="button"
            className="kit-icon-btn ade-popout-btn"
            aria-label={POPOUT_COPY.collapse}
            title={POPOUT_COPY.collapse}
            onClick={() => frame.setSize("bar")}
            data-testid="popout-size"
          >
            <Minus size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="kit-icon-btn ade-popout-btn"
            aria-label={POPOUT_COPY.dock}
            title={POPOUT_COPY.dock}
            onClick={frame.dock}
            data-testid="popout-dock"
          >
            <ArrowLineDownLeft size={13} aria-hidden />
          </button>
          <button
            type="button"
            className="kit-icon-btn ade-popout-btn"
            aria-label={POPOUT_COPY.close}
            title={POPOUT_COPY.close}
            onClick={frame.close}
            data-testid="popout-close"
          >
            <X size={13} aria-hidden />
          </button>
        </div>
      </header>
      {bar?.notice ? (
        <div className="ade-popout-notice" role="status" data-testid="popout-screen-notice">
          <span className="ade-popout-notice-text" title={bar.notice.text}>{bar.notice.text}</span>
          {bar.notice.actions.map((action) => (
            <button key={action.label} type="button" className="ade-popout-notice-btn" onClick={action.run}>{action.label}</button>
          ))}
        </div>
      ) : null}
    </>
  );
}
