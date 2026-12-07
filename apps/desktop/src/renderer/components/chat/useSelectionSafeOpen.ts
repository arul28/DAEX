import type React from "react";
import { useCallback, useEffect, useRef } from "react";

/** How far the pointer may travel between press and release and still be a click. */
const CLICK_SLOP_PX = 4;
/**
 * How long a click waits for a second one before it opens. A double-click
 * selects a word; opening on its first click would throw the reader into Files
 * mid-selection.
 */
const OPEN_DELAY_MS = 300;

function selectionTouches(element: Element): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim() && selection.containsNode(element, true));
}

/**
 * Click handlers for a path link whose text the reader can also select. A drag
 * that selects part of the label, a double or triple click that selects a word,
 * and a modified click that extends a selection all keep the selection and do
 * not open Files; only a plain click does. Enter and Space open at once.
 */
export function useSelectionSafeOpen(onOpen: () => void): {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onClick: (event: React.MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
} {
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  const timerRef = useRef<number | null>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  const cancelPendingOpen = useCallback(() => {
    if (timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
  useEffect(() => cancelPendingOpen, [cancelPendingOpen]);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLElement>) => {
    pressRef.current = event.button === 0 ? { x: event.clientX, y: event.clientY } : null;
  }, []);

  const onClick = useCallback((event: React.MouseEvent<HTMLElement>) => {
    const press = pressRef.current;
    pressRef.current = null;
    event.preventDefault();
    if (event.detail > 1 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
      cancelPendingOpen();
      return;
    }
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_SLOP_PX) return;
    const element = event.currentTarget;
    if (selectionTouches(element)) return;
    cancelPendingOpen();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (!selectionTouches(element)) onOpenRef.current();
    }, OPEN_DELAY_MS);
  }, [cancelPendingOpen]);

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpenRef.current();
    }
  }, []);

  return { onPointerDown, onClick, onKeyDown };
}
