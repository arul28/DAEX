import React, { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, X } from "@phosphor-icons/react";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useAppStore } from "../../state/appStore";
import { forgetHandoffReturn, HANDOFF_LANDING_MS, routeTab, settleHandoffReturn, useHandoffReturn, type HandoffReturn } from "./handoffNavigation";

const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

/**
 * "Back to <thread>" in the top bar after a handoff row or a sender's ↗
 * opened another thread (`handoffNavigation`). It sits in the bar's own row,
 * so it never covers a page's header. It goes when it is used, closed, or the
 * person moves to an unrelated tab, and hides while the thread it returns to
 * is still the one on screen (an open that did not land). Nothing to return
 * to: it reads no route at all.
 */
export function HandoffBackPill() {
  const pending = useHandoffReturn();
  return pending ? <HandoffBackPillShown pending={pending} /> : null;
}

function HandoffBackPillShown({ pending }: { pending: HandoffReturn }) {
  const location = useLocation();
  const navigate = useNavigate();
  const focusedSessionId = useAppStore((s) => s.focusedSessionId);
  const here = `${location.pathname}${location.search}`;
  const tab = routeTab(location.pathname);
  const originTab = routeTab(pending.path.split("?", 1)[0] ?? "");
  // Bumped once when the landing window closes, so an open that never landed is judged then.
  const [landingClosed, setLandingClosed] = useState(0);

  useEffect(() => {
    if (pending.openedPath === null) {
      // An open whose route the app picked (a chat link): the route changes
      // first and the chat is focused a moment later. Where it landed, with
      // that chat on screen, is its tab. Until the window closes it may still
      // be landing; after it, an open that never landed settles nowhere.
      const left = pending.at + HANDOFF_LANDING_MS - Date.now();
      if (left > 0) {
        if (here !== pending.path && focusedSessionId === pending.openedSessionId) {
          settleHandoffReturn(location.pathname);
          return;
        }
        const timer = window.setTimeout(() => setLandingClosed((count) => count + 1), left);
        return () => window.clearTimeout(timer);
      }
      if (tab !== originTab) forgetHandoffReturn();
      return;
    }
    if (tab !== originTab && tab !== routeTab(pending.openedPath)) forgetHandoffReturn();
  }, [focusedSessionId, here, landingClosed, location.pathname, originTab, pending, tab]);

  const stillThere = pending.sessionId
    ? tab === originTab && focusedSessionId === pending.sessionId
    : here === pending.path;
  if (stillThere) return null;

  const goBack = () => {
    forgetHandoffReturn();
    if (pending.sessionId) navigateToAppTarget({ kind: "chat", sessionId: pending.sessionId, laneId: pending.laneId });
    else navigate(pending.path);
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
