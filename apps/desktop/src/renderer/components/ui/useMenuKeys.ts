import { useEffect, useId, useRef, type RefObject } from "react";

import { moveMenuFocus } from "./ContextMenu";

/**
 * The keyboard for an `AnchoredMenu`: it opens on the picked item (else the
 * first), the arrows and Home/End move between items (`moveMenuFocus`), and
 * closing it puts focus back on its button when the focus was in the menu.
 */
export function useMenuKeys(open: boolean, anchorRef: RefObject<HTMLButtonElement | null>) {
  const id = useId();
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      const focusWasInMenu = document.activeElement == null || document.activeElement === document.body;
      if (wasOpen.current && focusWasInMenu) anchorRef.current?.focus();
      wasOpen.current = false;
      return undefined;
    }
    wasOpen.current = true;
    // The menu is portalled and placed after this render.
    const frame = window.requestAnimationFrame(() => {
      const items = [...(document.getElementById(id)?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
      (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [anchorRef, id, open]);
  return { id, onKeyDown: moveMenuFocus };
}
