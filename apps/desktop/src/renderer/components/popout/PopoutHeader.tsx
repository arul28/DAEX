import { useEffect, type ReactNode } from "react";
import { ArrowLineDownLeft, ArrowsOutSimple, Minus, X } from "@phosphor-icons/react";
import { POPOUT_COPY } from "../../../shared/popout";
import type { PopoutFrame } from "./popoutChats";

/**
 * The one header of a popped-out window, in both sizes. It moves the window.
 * `children`: what this chat adds before the window's own buttons (a Scout's
 * Screen pill).
 */
export function PopoutHeader({ frame, title, status, leading, children }: {
  frame: PopoutFrame;
  title: string;
  status: string | null;
  leading?: ReactNode;
  children?: ReactNode;
}) {
  // The taskbar and the window list name it after its chat.
  useEffect(() => {
    document.title = title;
  }, [title]);
  const bar = frame.size === "bar";
  return (
    <header className="ade-popout-header" data-testid="popout-header">
      {leading}
      <div className="ade-popout-name" title={status ? `${title}, ${status.toLowerCase()}` : title} aria-live="polite">
        <span className="ade-popout-title">{title}</span>
        {status ? <span className="ade-popout-status">{status}</span> : null}
      </div>
      <div className="ade-popout-actions">
        {children}
        <button
          type="button"
          className="kit-icon-btn ade-popout-btn"
          aria-label={bar ? POPOUT_COPY.expand : POPOUT_COPY.collapse}
          title={bar ? POPOUT_COPY.expand : POPOUT_COPY.collapse}
          onClick={() => frame.setSize(bar ? "chat" : "bar")}
          data-testid="popout-size"
        >
          {bar ? <ArrowsOutSimple size={13} aria-hidden /> : <Minus size={13} aria-hidden />}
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
  );
}
