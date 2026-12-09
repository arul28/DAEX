import React, { createContext, useContext, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

/**
 * The project sidebar owns an empty body element. Each tab page renders its
 * list into that element through `ProjectSidebarSlot`, a portal. The list
 * stays in the page's React tree, so it keeps the page's state, context and
 * callbacks; only its DOM moves into the sidebar.
 *
 * The Scouts tab (`PersonalChatsPage`) has no project sidebar; it mounts its
 * own provider around its rail, so Scout Settings takes over either sidebar
 * through the same overlay slot.
 */

type ProjectSidebarSlotContextValue = {
  slotElement: HTMLElement | null;
  setSlotElement: (element: HTMLElement | null) => void;
  /** Slots that passed `active`. A held list yields while this is non-zero. */
  activeClaimCount: number;
  claimSidebar: () => () => void;
  /** Overlay slots (e.g. Scout Settings inside Work) that replace every non-overlay slot while active. */
  overlayClaimCount: number;
  claimOverlay: () => () => void;
  /** Closes the host's phone-width drawer; null when the host has none to close. */
  closeDrawer: (() => void) | null;
};

const ProjectSidebarSlotContext = createContext<ProjectSidebarSlotContextValue | null>(null);

export function ProjectSidebarSlotProvider({
  onCloseDrawer,
  children,
}: {
  onCloseDrawer?: () => void;
  children: React.ReactNode;
}) {
  const [slotElement, setSlotElement] = useState<HTMLElement | null>(null);
  const [activeClaimCount, setActiveClaimCount] = useState(0);
  const [overlayClaimCount, setOverlayClaimCount] = useState(0);
  const claimSidebar = useMemo(() => {
    return () => {
      setActiveClaimCount((count) => count + 1);
      return () => setActiveClaimCount((count) => count - 1);
    };
  }, []);
  const claimOverlay = useMemo(() => {
    return () => {
      setOverlayClaimCount((count) => count + 1);
      return () => setOverlayClaimCount((count) => count - 1);
    };
  }, []);
  const value = useMemo(
    () => ({
      slotElement,
      setSlotElement,
      activeClaimCount,
      claimSidebar,
      overlayClaimCount,
      claimOverlay,
      closeDrawer: onCloseDrawer ?? null,
    }),
    [slotElement, activeClaimCount, claimSidebar, overlayClaimCount, claimOverlay, onCloseDrawer],
  );
  return <ProjectSidebarSlotContext.Provider value={value}>{children}</ProjectSidebarSlotContext.Provider>;
}

/** Ref callback for the sidebar body that receives the portals. */
export function useProjectSidebarSlotTarget(): (element: HTMLElement | null) => void {
  return useContext(ProjectSidebarSlotContext)?.setSlotElement ?? noopSetSlot;
}

/** True when a project sidebar exists above this component. */
export function useHasProjectSidebar(): boolean {
  return useContext(ProjectSidebarSlotContext) != null;
}

/** True while an overlay slot (such as Scout Settings) currently owns the project sidebar. */
export function useProjectSidebarOverlayActive(): boolean {
  return (useContext(ProjectSidebarSlotContext)?.overlayClaimCount ?? 0) > 0;
}

/** Closes the host's phone-width drawer after a pick in an overlay slot; null when there is none. */
export function useCloseSidebarDrawer(): (() => void) | null {
  return useContext(ProjectSidebarSlotContext)?.closeDrawer ?? null;
}

function noopSetSlot(): void {}

/**
 * CTO and History open over the page you were on. That page stays mounted
 * behind them, inactive, and this keeps its sidebar list on screen so the
 * sidebar looks exactly as you left it.
 */
const ProjectSidebarHoldContext = createContext(false);
const ShowHeldPageContext = createContext<(() => void) | null>(null);

/** True while this page is held under CTO or History, with its list still in the sidebar. */
export function useProjectSidebarHeld(): boolean {
  return useContext(ProjectSidebarHoldContext);
}

/**
 * Brings the held page back on screen; null when the page is not held. A
 * control in the held list that opens something on its page (a new chat
 * draft, the new-lane dialog) calls it first: the page draws nothing while
 * CTO or History covers it, so the press would otherwise do nothing visible.
 */
export function useShowHeldPage(): (() => void) | null {
  return useContext(ShowHeldPageContext);
}

export function ProjectSidebarHold({
  held,
  onShowPage,
  children,
}: {
  held: boolean;
  /** Navigates back to the held page. */
  onShowPage?: () => void;
  children: React.ReactNode;
}) {
  return (
    <ProjectSidebarHoldContext.Provider value={held}>
      <ShowHeldPageContext.Provider value={held ? onShowPage ?? null : null}>{children}</ShowHeldPageContext.Provider>
    </ProjectSidebarHoldContext.Provider>
  );
}

/**
 * Renders `children` in the project sidebar body.
 *
 * Each slot gets its own container in the body. The container shows only
 * while `active` is true, so a page that stays mounted while hidden (Work)
 * keeps its list mounted too, and a return to that tab does not remount it.
 * Only the page that is on screen may pass `active`. A page held under CTO
 * or History (`ProjectSidebarHold`) shows its list while inactive, and hides
 * it again while another slot is active (CTO settings takes the sidebar).
 *
 * Outside a project sidebar (tests, the Work tools pane) nothing renders, so a
 * page must keep its own fallback column when `useHasProjectSidebar()` is false.
 */
export function ProjectSidebarSlot({
  active,
  overlay = false,
  children,
}: {
  active: boolean;
  /** When true, hides every non-overlay slot (e.g. Work sessions list) while active. */
  overlay?: boolean;
  children: React.ReactNode;
}) {
  const slotContext = useContext(ProjectSidebarSlotContext);
  const slotElement = slotContext?.slotElement ?? null;
  const claimSidebar = slotContext?.claimSidebar;
  const claimOverlay = slotContext?.claimOverlay;
  const held = useContext(ProjectSidebarHoldContext);
  const claimed = (slotContext?.activeClaimCount ?? 0) > 0;
  const overlayClaimed = (slotContext?.overlayClaimCount ?? 0) > 0;
  const shown = overlay ? active : !overlayClaimed && (active || (held && !claimed));

  useLayoutEffect(() => {
    if (!active || !claimSidebar) return;
    return claimSidebar();
  }, [active, claimSidebar]);
  useLayoutEffect(() => {
    if (!active || !overlay || !claimOverlay) return;
    return claimOverlay();
  }, [active, overlay, claimOverlay]);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!slotElement) return;
    const element = document.createElement("div");
    element.className = "ade-project-sidebar-slot";
    slotElement.appendChild(element);
    setContainer(element);
    return () => {
      element.remove();
      setContainer(null);
    };
  }, [slotElement]);

  useLayoutEffect(() => {
    if (!container) return;
    container.hidden = !shown;
    if (shown) container.removeAttribute("inert");
    else container.setAttribute("inert", "");
  }, [shown, container]);

  if (!container) return null;
  return createPortal(children, container);
}
