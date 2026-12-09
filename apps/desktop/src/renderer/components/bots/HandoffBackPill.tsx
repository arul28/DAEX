import React, { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, X } from "@phosphor-icons/react";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useAppStore } from "../../state/appStore";
import { forgetHandoffReturn, routeTab, useHandoffReturn } from "./handoffReturn";

const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

/**
 * "Back to <thread>" in the top bar after a handoff card or an "Asked by"
 * line opened another thread (`rememberHandoffReturn`). It sits in the bar's
 * own row, so it never covers a page's header. It goes when it is used,
 * closed, or the person moves to an unrelated tab, and hides while the thread
 * it returns to is still the one on screen (an open that did not land).
 */
export function HandoffBackPill() {
  const pending = useHandoffReturn();
  const location = useLocation();
  const navigate = useNavigate();
  const focusedSessionId = useAppStore((s) => s.focusedSessionId);
  const here = `${location.pathname}${location.search}`;
  const tab = routeTab(location.pathname);

  useEffect(() => {
    if (!pending) return;
    const related = new Set([routeTab(pending.path.split("?", 1)[0] ?? ""), pending.openedPath ? routeTab(pending.openedPath) : tab]);
    if (!related.has(tab)) forgetHandoffReturn();
  }, [pending, tab]);

  if (!pending) return null;
  const stillThere = pending.sessionId
    ? tab === routeTab(pending.path.split("?", 1)[0] ?? "") && focusedSessionId === pending.sessionId
    : here === pending.path;
  if (stillThere) return null;

  const goBack = () => {
    const target = pending;
    forgetHandoffReturn();
    if (target.sessionId) navigateToAppTarget({ kind: "chat", sessionId: target.sessionId, laneId: target.laneId });
    else navigate(target.path);
  };

  return (
    <div
      className="flex h-[24px] min-w-0 max-w-[280px] shrink items-center rounded-full border border-fg/[0.12] bg-fg/[0.06] font-sans text-[11.5px] text-fg/80"
      style={NO_DRAG}
      data-testid="handoff-back-pill"
    >
      <button
        type="button"
        onClick={goBack}
        className="inline-flex h-full min-w-0 items-center gap-1.5 rounded-full pl-2 pr-1 transition-colors hover:bg-fg/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/40"
        title={`Back to ${pending.label}`}
      >
        <ArrowLeft size={11} weight="bold" className="shrink-0" aria-hidden />
        <span className="shrink-0 text-fg/55">Back to</span>
        <span className="min-w-0 truncate font-medium">{pending.label}</span>
      </button>
      <button
        type="button"
        onClick={forgetHandoffReturn}
        className="mr-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-fg/40 transition-colors hover:bg-fg/[0.08] hover:text-fg/75 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/40"
        aria-label="Dismiss"
      >
        <X size={10} weight="bold" aria-hidden />
      </button>
    </div>
  );
}
