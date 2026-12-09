import React, { createContext, useContext, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

/**
 * Allows a detail view inside the Scouts / Personal Chats shell (such as Scout
 * Settings) to take over the left sidebar cleanly — hiding the Scouts & Chats
 * rail until the user clicks "Back to chat" — matching Main Settings.
 */

type PersonalSidebarSlotContextValue = {
  slotElement: HTMLElement | null;
  setSlotElement: (element: HTMLElement | null) => void;
  claimCount: number;
  claim: () => () => void;
  closeMobileDrawer: () => void;
};

const PersonalSidebarSlotContext = createContext<PersonalSidebarSlotContextValue | null>(null);

export function PersonalSidebarSlotProvider({
  onCloseMobileDrawer,
  children,
}: {
  onCloseMobileDrawer: () => void;
  children: React.ReactNode;
}) {
  const [slotElement, setSlotElement] = useState<HTMLElement | null>(null);
  const [claimCount, setClaimCount] = useState(0);
  const claim = useMemo(() => {
    return () => {
      setClaimCount((count) => count + 1);
      return () => setClaimCount((count) => count - 1);
    };
  }, []);
  const value = useMemo(
    () => ({ slotElement, setSlotElement, claimCount, claim, closeMobileDrawer: onCloseMobileDrawer }),
    [slotElement, claimCount, claim, onCloseMobileDrawer],
  );
  return <PersonalSidebarSlotContext.Provider value={value}>{children}</PersonalSidebarSlotContext.Provider>;
}

export function usePersonalSidebarSlotTarget(): {
  setSlotTarget: (element: HTMLElement | null) => void;
  active: boolean;
} {
  const ctx = useContext(PersonalSidebarSlotContext);
  return {
    setSlotTarget: ctx?.setSlotElement ?? noopSetSlot,
    active: (ctx?.claimCount ?? 0) > 0,
  };
}

export function useHasPersonalSidebar(): boolean {
  return useContext(PersonalSidebarSlotContext) != null;
}

export function useClosePersonalSidebarMobileDrawer(): (() => void) | null {
  return useContext(PersonalSidebarSlotContext)?.closeMobileDrawer ?? null;
}

function noopSetSlot(): void {}

export function PersonalSidebarSlot({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) {
  const ctx = useContext(PersonalSidebarSlotContext);
  const slotElement = ctx?.slotElement ?? null;
  const claim = ctx?.claim;

  useLayoutEffect(() => {
    if (!active || !claim) return;
    return claim();
  }, [active, claim]);

  if (!active || !slotElement) return null;
  return createPortal(children, slotElement);
}
