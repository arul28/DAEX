import { useEffect, useState, type MouseEventHandler, type ReactNode } from "react";
import { ArrowLineDownLeft, ArrowsOutSimple, DotsSixVertical, X } from "@phosphor-icons/react";
import { POPOUT_COPY } from "../../../shared/popout";
import type { PopoutFrame } from "./popoutChats";

/** One line over the prompt, only while the person must know or do something. */
export type PopoutNotice = { text: string; actions: readonly { label: string; run: () => void }[] };

export function PopoutNoticeStrip({ notice, testId }: { notice: PopoutNotice; testId?: string }) {
  return (
    <div className="ade-popout-notice" role="status" data-testid={testId}>
      <span className="ade-popout-notice-text" title={notice.text}>{notice.text}</span>
      {notice.actions.map((action) => (
        <button key={action.label} type="button" className="ade-popout-notice-btn" onClick={action.run}>{action.label}</button>
      ))}
    </div>
  );
}

export type PopoutBarParts = {
  /** At the left end: a Scout's face. Without it, a handle that moves the window. */
  lead?: ReactNode;
  notice?: PopoutNotice | null;
  /** A menu that floats over the capsule, in the same window. */
  menu?: ReactNode;
  /** Renders the Scout-personalized Live Screen floating capsule instead of the default bar when live. */
  renderLiveBar?: (onContextMenu: MouseEventHandler<HTMLElement>) => ReactNode;
};

/**
 * The collapsed window: one capsule. This draws the surface, its left end and
 * the two window buttons; the chat's own prompt box lies on it without a box
 * of its own (`popout.css`). When Scout Live Screen is active, `renderLiveBar`
 * takes over as the sleek Scout-personalized floating capsule.
 */
export function PopoutBar({ frame, title, status, lead, notice = null, menu, renderLiveBar }: PopoutBarParts & {
  frame: PopoutFrame;
  title: string;
  status: string | null;
}) {
  const [windowMenu, setWindowMenu] = useState(false);
  const expand = () => frame.setSize("chat");
  const openContextMenu: MouseEventHandler<HTMLElement> = (event) => {
    event.preventDefault();
    setWindowMenu(true);
  };

  const contextMenuEl = windowMenu ? (
    <PopoutBarMenu label={title} onClose={() => setWindowMenu(false)}>
      <div className="ade-screen-modes" role="menu" aria-label={title}>
        {[
          { label: POPOUT_COPY.expand, icon: <ArrowsOutSimple size={14} aria-hidden />, run: expand },
          { label: POPOUT_COPY.dock, icon: <ArrowLineDownLeft size={14} aria-hidden />, run: frame.dock },
          { label: POPOUT_COPY.close, icon: <X size={14} aria-hidden />, run: frame.close },
        ].map((row) => (
          <button
            key={row.label}
            type="button"
            role="menuitem"
            className="ade-screen-mode"
            onClick={() => {
              setWindowMenu(false);
              row.run();
            }}
          >
            {row.icon}
            <span className="ade-screen-mode-label">{row.label}</span>
          </button>
        ))}
      </div>
    </PopoutBarMenu>
  ) : null;

  if (renderLiveBar) {
    return (
      <>
        {renderLiveBar(openContextMenu)}
        {menu}
        {contextMenuEl}
      </>
    );
  }

  return (
    <>
      <header
        className="ade-popout-bar"
        data-testid="popout-header"
        onContextMenu={openContextMenu}
      >
        {notice ? <PopoutNoticeStrip notice={notice} /> : null}
        <div className="ade-popout-bar-row">
          <div className="ade-popout-lead" title={status ? `${title}, ${status.toLowerCase()}` : title}>
            {lead ?? (
              <span className="ade-popout-grip" aria-hidden>
                <DotsSixVertical size={16} weight="bold" />
                <span className="ade-popout-live" />
              </span>
            )}
          </div>
          <button type="button" className="ade-popout-instead" onClick={expand}>
            <span className="ade-popout-instead-text">
              <span data-when="needs">Needs your answer</span>
              <span data-when="status">{status ?? title}</span>
            </span>
            <span className="ade-popout-instead-go">Open</span>
          </button>
          <div className="ade-popout-bar-actions">
            <button type="button" className="kit-icon-btn ade-popout-btn" aria-label={POPOUT_COPY.expand} title={POPOUT_COPY.expand} onClick={expand} data-testid="popout-size">
              <ArrowsOutSimple size={13} aria-hidden />
            </button>
            <button type="button" className="kit-icon-btn ade-popout-btn" aria-label={POPOUT_COPY.close} title={POPOUT_COPY.close} onClick={frame.close} data-testid="popout-close">
              <X size={13} aria-hidden />
            </button>
          </div>
        </div>
        <span className="ade-popout-progress" aria-hidden><span /></span>
      </header>
      {menu}
      {contextMenuEl}
    </>
  );
}

/** A menu of the bar. A menu in the page's own overlay layer has no room in a window this small. */
export function PopoutBarMenu({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      // Its opener closes it by itself.
      if (!(event.target as Element).closest?.(".ade-popout-float, [aria-haspopup='menu'][aria-expanded='true']")) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  return <div className="ade-popout-float" data-label={label}>{children}</div>;
}
