import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type { Icon } from "@phosphor-icons/react";

import { isImeComposing } from "../../lib/imeComposition";
import { fixedFrameOf, fixedRect, fixedViewport } from "../../lib/webZoom";
import { ViewportOverlayHost } from "./ViewportOverlayHost";

/**
 * Hover *intent*, not hover. A menu is a list you scan by dragging the pointer
 * down it, so a submenu that opens the instant the cursor touches its row would
 * flash open on every row you merely pass over.
 */
export const SUBMENU_OPEN_DELAY_MS = 180;
/**
 * The diagonal-approach grace period. Leaving the trigger row toward the panel
 * necessarily crosses rows that are neither, so the submenu has to survive a
 * short gap with the pointer over nothing. A safe-triangle would be tighter but
 * needs continuous pointer tracking; a close delay buys the same forgiveness for
 * a fraction of the machinery, and it is what the row spacing here calls for.
 */
export const SUBMENU_CLOSE_DELAY_MS = 300;

/** Viewport gutter kept clear on every side when the panel is placed. */
const VIEWPORT_MARGIN = 8;
/** Panel overlaps its trigger row slightly so the pointer never crosses a gap. */
const PANEL_OVERLAP = 3;
/** Selector matching both `role="menu"` submenu panels and bespoke `ContextMenuSurface` menus. */
const MENU_SURFACE_SELECTOR = "[role='menu'], [data-menu-surface], .ade-liquid-glass-menu";

export type MenuSubmenuProps = {
  /** Row label. */
  label: ReactNode;
  /** Right-aligned trailing hint on the row, rendered before the chevron. */
  hint?: ReactNode;
  /** Optional leading glyph; hosts pass their own sized icon. */
  icon?: ReactNode;
  /** Trigger row classes — pass the host menu's own item class. */
  className?: string;
  /** Trigger row inline style, for menus (the lane menu) that style inline. */
  style?: CSSProperties;
  /**
   * Hover fill for inline-styled hosts. The lane menu paints its own hover in
   * JS rather than CSS, so the row has to be told what its hover looks like.
   */
  hoverBackground?: string;
  /** ARIA role for the row; menus with `role="menu"` should pass `menuitem`. */
  role?: string;
  panelClassName?: string;
  panelStyle?: CSSProperties;
  /** Minimum panel width; defaults to the session menu's own min width. */
  panelMinWidth?: number;
  /** Reposition an open panel when async entries change its size. */
  remeasureKey?: string;
  "data-testid"?: string;
  title?: string;
  disabled?: boolean;
  /**
   * Fired every time the panel opens, before its content renders. Content that
   * is a snapshot of the wall clock (snooze presets) resolves here so it is
   * correct at open time rather than at mount time.
   */
  onOpen?: () => void;
  children: ReactNode;
};

/**
 * A menu row that expands a second panel to its right on hover-intent, flipping
 * to the left when the viewport has no room.
 *
 * The viewport host escapes the parent menu's scroll clip. Keep it inline
 * so clicks in nested panels stay inside the menu's pointer-down guard.
 */
export function MenuSubmenu({
  label,
  hint,
  icon,
  className,
  style,
  hoverBackground,
  role,
  panelClassName,
  panelStyle,
  panelMinWidth = 180,
  remeasureKey,
  "data-testid": testId,
  title,
  disabled = false,
  onOpen,
  children,
}: MenuSubmenuProps) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set only when the panel was opened from the keyboard, so pointer users do
  // not get focus yanked off the row they are still hovering.
  const focusPanelRef = useRef(false);

  const clearTimers = useCallback(() => {
    if (openTimer.current) { clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  // Mirrors `open` so `onOpen` can fire exactly once per open without running
  // inside a state updater, where a caller's setState would land mid-render.
  const openRef = useRef(false);

  const openNow = useCallback(() => {
    clearTimers();
    if (openRef.current) return;
    openRef.current = true;
    onOpen?.();
    setOpen(true);
  }, [clearTimers, onOpen]);

  const closeNow = useCallback(() => {
    const restoreTriggerFocus = Boolean(
      panelRef.current
      && typeof document !== "undefined"
      && panelRef.current.contains(document.activeElement),
    );
    clearTimers();
    openRef.current = false;
    focusPanelRef.current = false;
    setOpen(false);
    setPosition(null);
    if (hoverBackground && triggerRef.current) {
      triggerRef.current.style.background = "transparent";
    }
    if (restoreTriggerFocus) triggerRef.current?.focus();
  }, [clearTimers, hoverBackground]);

  const scheduleOpen = useCallback(() => {
    if (disabled || open) return;
    // Don't open a sibling submenu over an inline text field (e.g. Rename or
    // Set tag) while the user is typing inside the same menu.
    if (hasActiveEditorIn(triggerRef.current?.closest(MENU_SURFACE_SELECTOR) ?? null)) return;
    clearTimers();
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      if (hasActiveEditorIn(triggerRef.current?.closest(MENU_SURFACE_SELECTOR) ?? null)) return;
      openNow();
    }, SUBMENU_OPEN_DELAY_MS);
  }, [clearTimers, disabled, open, openNow]);

  const scheduleClose = useCallback(() => {
    // Keep the panel open while an inline text field inside it (e.g. Rename or
    // Set tag) has focus; moving the pointer away while typing would otherwise
    // blur the field, commit half-typed text, and close the menu.
    if (hasActiveEditorIn(panelRef.current)) return;
    clearTimers();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      if (hasActiveEditorIn(panelRef.current)) return;
      closeNow();
    }, SUBMENU_CLOSE_DELAY_MS);
  }, [clearTimers, closeNow]);

  // Place after the panel has a measurable size, then reveal it. Measuring in a
  // layout effect keeps the flip decision in the same frame as the paint, so a
  // panel near the right edge never shows in the wrong place first.
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    // The panel is placed in the frame of the node it renders into (see `fixedFrameOf`).
    const frame = fixedFrameOf(panel.parentElement);
    const viewport = fixedViewport(frame);
    const rect = fixedRect(frame, trigger.getBoundingClientRect());
    const width = panel.offsetWidth || panelMinWidth;
    const height = panel.offsetHeight;

    let left = rect.right - PANEL_OVERLAP;
    if (left + width > viewport.right - VIEWPORT_MARGIN) {
      left = Math.max(viewport.left + VIEWPORT_MARGIN, rect.left - width + PANEL_OVERLAP);
    }
    let top = rect.top - 4;
    if (top + height > viewport.bottom - VIEWPORT_MARGIN) {
      top = Math.max(viewport.top + VIEWPORT_MARGIN, viewport.bottom - VIEWPORT_MARGIN - height);
    }
    setPosition({ left, top });
  }, [open, panelMinWidth, remeasureKey]);

  // A hidden panel cannot take focus, so this waits for the clamp to place it.
  useEffect(() => {
    if (!open || !position || !focusPanelRef.current) return;
    focusPanelRef.current = false;
    focusFirstItem(panelRef.current);
  }, [open, position]);

  const returnFocusAndClose = useCallback(() => {
    closeNow();
    triggerRef.current?.focus();
  }, [closeNow]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role={role}
        title={title}
        data-testid={testId}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        className={className}
        style={style}
        onPointerEnter={(event) => {
          if (hoverBackground) event.currentTarget.style.background = hoverBackground;
          scheduleOpen();
        }}
        onPointerLeave={(event) => {
          // The row keeps its fill while its panel is up: the open panel is the
          // row's state, and dropping the fill would read as "nothing selected"
          // while a whole panel hangs off it.
          if (hoverBackground && !open) event.currentTarget.style.background = "transparent";
          scheduleClose();
        }}
        onFocus={() => {
          // Pointer entry can schedule an open before the row takes focus.
          if (closeTimer.current) clearTimers();
        }}
        onClick={() => { if (!disabled) openNow(); }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || isImeComposing(event)) return;
          if (event.key === "ArrowRight" || event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openNow();
            if (position) focusFirstItem(panelRef.current);
            else focusPanelRef.current = true;
          } else if (event.key === "ArrowLeft" || event.key === "Escape") {
            if (!open) return;
            event.preventDefault();
            // Escape closes the submenu only; the host menu keeps its own
            // Escape handling for the level above.
            event.stopPropagation();
            closeNow();
          }
        }}
      >
        {icon}
        {label}
        {hint ? (
          <span className="ml-auto max-w-[10rem] shrink-0 truncate text-[11px] text-muted-fg">
            {hint}
          </span>
        ) : null}
        <span aria-hidden className={hint ? "shrink-0 opacity-45" : "ml-auto shrink-0 opacity-45"}>
          ›
        </span>
      </button>
      {open ? (
        <ViewportOverlayHost layer="menuPanel">
          <div
            ref={panelRef}
            role="menu"
            tabIndex={-1}
            className={panelClassName ?? "ade-liquid-glass-menu py-1"}
            style={{
              position: "absolute",
              pointerEvents: "auto",
              minWidth: panelMinWidth,
              maxHeight: `calc(100% - ${VIEWPORT_MARGIN * 2}px)`,
              overflowY: "auto",
              left: position?.left ?? 0,
              top: position?.top ?? 0,
              visibility: position ? "visible" : "hidden",
              ...panelStyle,
            }}
            onPointerOver={focusHoveredMenuItem}
            onPointerEnter={clearTimers}
            onPointerLeave={scheduleClose}
            onKeyDown={(event) => {
              // A nested submenu's panel sits inside this one and handles its
              // own keys; they bubble here but are not ours.
              if (event.target instanceof Element && event.target.closest("[role='menu']") !== panelRef.current) return;
              const inField = isEditableField(event.target);
              if (event.key === "Escape") {
                if (event.defaultPrevented || isImeComposing(event)) return;
                event.preventDefault();
                event.stopPropagation();
                returnFocusAndClose();
                return;
              }
              // An inline editable field (input, textarea, contenteditable) owns
              // caret-navigation keys so typing/editing never blurs or closes the
              // submenu mid-edit.
              if (inField) return;
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                event.stopPropagation();
                returnFocusAndClose();
                return;
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                moveFocus(panelRef.current, event.key === "ArrowDown" ? 1 : -1);
                return;
              }
              if (event.key === "Home" || event.key === "End") {
                event.preventDefault();
                const items = focusableItems(panelRef.current);
                items[event.key === "Home" ? 0 : items.length - 1]?.focus();
              }
            }}
          >
            {children}
          </div>
        </ViewportOverlayHost>
      ) : null}
    </>
  );
}

function isEditableField(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLElement && target.isContentEditable;
}

function hasActiveEditorIn(container: Element | null): boolean {
  if (!container || typeof document === "undefined") return false;
  const active = document.activeElement;
  // A Radix editor such as the lane emoji picker can live in a portal. Its
  // trigger stays here even when neither pointer nor focus is in the panel.
  return Boolean(active && container.contains(active) && isEditableField(active))
    || container.querySelector('[aria-haspopup="dialog"][aria-expanded="true"]') != null;
}

/** Let Enter act on the row under the pointer. Nested panels handle their own rows. */
export function focusHoveredMenuItem(event: React.PointerEvent<HTMLDivElement>): void {
  if (event.pointerType === "touch" || !(event.target instanceof Element)) return;
  const panel = event.currentTarget;
  const row = event.target.closest<HTMLElement>('button, [role="menuitem"]');
  if (!row || row.closest(MENU_SURFACE_SELECTOR) !== panel) return;
  // A disabled row cannot take focus. Keep arrow navigation in this panel
  // without leaving Enter armed on the previously hovered command.
  const target = row.matches(':disabled, [aria-disabled="true"]') ? panel : row;
  if (target === document.activeElement || hasActiveEditorIn(panel)) return;
  target.focus({ preventScroll: true });
}

/** The panel's own enabled rows; a nested submenu's rows are its own. */
function focusableItems(panel: HTMLElement | null): HTMLElement[] {
  if (!panel) return [];
  return Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled, [aria-disabled="true"])'))
    .filter((item) => item.closest("[role='menu']") === panel);
}

function focusFirstItem(panel: HTMLElement | null): void {
  focusableItems(panel)[0]?.focus();
}

function moveFocus(panel: HTMLElement | null, delta: number): void {
  const items = focusableItems(panel);
  if (!items.length) return;
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next = current < 0
    ? (delta > 0 ? 0 : items.length - 1)
    : (current + delta + items.length) % items.length;
  items[next]?.focus();
}

/**
 * Quiet section label. Deliberately the same weight as the sidebar's shelf
 * labels: a menu heading is a wayfinding aid, not a row, and must never compete
 * with the items under it.
 */
export function MenuSectionLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 pb-0.5 pt-1.5 text-[9px] font-semibold uppercase tracking-[0.12em] text-muted-fg/55">
      {children}
    </div>
  );
}

export function MenuSeparator() {
  return <div className="my-0.5 h-px bg-border/10" />;
}

/**
 * A quiet line inside a submenu panel, for the states that are not choices:
 * still detecting, nothing found, or a failure worth naming.
 *
 * Both "Open in" submenus show these, and they had drifted apart — one in the
 * menu's own sans type and tokens, one in mono with a raw rose — so the
 * primitive owns the single appearance now.
 */
export function MenuSubmenuStatus({
  tone = "muted",
  children,
}: {
  tone?: "muted" | "danger";
  children: ReactNode;
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : undefined}
      className={
        tone === "danger"
          ? "px-3 py-2 text-[11px] text-[color:var(--color-error)]"
          : "px-3 py-2 text-[11px] text-muted-fg/55"
      }
    >
      {children}
    </div>
  );
}

/* `hover:bg-muted/40` used to be the hover here and read as nothing at all:
   `--color-muted` is #1E1B28, a near-black purple, so 40% of it over an already
   dark menu is imperceptible. Menu rows now use the same foreground-alpha fill
   every other hoverable surface in the sidebar uses — `bg-fg/…`, not an alpha of
   white, so the row still reads as hovered on the light theme too. */
export const MENU_ITEM_CLASS =
  "flex w-full items-center gap-2 rounded px-3 py-1.5 text-left text-xs transition-colors hover:bg-fg/[0.07] focus-visible:bg-fg/[0.07] outline-none";
export const DESTRUCTIVE_ITEM_CLASS =
  "flex w-full items-center gap-2 rounded px-3 py-1.5 text-left text-xs text-[color:var(--menu-danger,var(--color-error))] transition-colors hover:bg-red-500/10";

/**
 * Icon colours a menu row may take. A tinted icon tells the rows apart at a
 * glance (open is blue, copy is quiet, GitHub is the GitHub grey); the label
 * stays the normal text colour, so the menu still reads as one list.
 */
export type MenuIconTone = "blue" | "sky" | "green" | "violet" | "amber" | "rose" | "teal";

const MENU_ICON_TONE_CLASS: Record<MenuIconTone, string> = {
  blue: "text-blue-300/90",
  sky: "text-sky-300/90",
  green: "text-emerald-300/90",
  violet: "text-violet-300/90",
  amber: "text-amber-300/90",
  rose: "text-rose-300/90",
  teal: "text-teal-300/90",
};

export function MenuRowIcon({ icon: Icon, danger = false, tone }: { icon: Icon; danger?: boolean; tone?: MenuIconTone }) {
  const colorClass = danger ? "text-[color:var(--menu-danger,var(--color-error))]" : tone ? MENU_ICON_TONE_CLASS[tone] : "text-fg/45";
  return (
    <span
      aria-hidden
      data-menu-icon=""
      className={`inline-flex shrink-0 ${colorClass}`}
    >
      <Icon size={13} weight="duotone" />
    </span>
  );
}
