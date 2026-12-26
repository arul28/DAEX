import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Where a page's own header controls go, on the title line. Null outside Settings. */
export const SettingsHeaderSlotContext = createContext<HTMLElement | null>(null);

/**
 * Controls for the whole page (check again, a scope switch), drawn on the title
 * line. Outside Settings they stay where the page puts them.
 */
export function SettingsHeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(SettingsHeaderSlotContext);
  return slot ? createPortal(children, slot) : <>{children}</>;
}
