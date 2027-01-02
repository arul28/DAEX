/**
 * Shared layout shell for the Computers (`WhereScopePicker`) and Projects
 * (`ProjectScopePicker`) popover pickers so both render identical chrome,
 * segmented mode controls, optional search, keyboard navigation, Dialog-safe
 * Escape handling, removed-item rows, and footer messaging.
 */

import {
  useEffect,
  useId,
  useRef,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { CaretDown, MagnifyingGlass, X } from "@phosphor-icons/react";
import { isImeComposing } from "../../../lib/imeComposition";
import { AnchoredMenu } from "../../ui/AnchoredMenu";
import { usePortalContainer } from "../../ui/portalContainer";
import { Z_LAYERS } from "../../ui/zLayers";
import "./scopePicker.css";

export type ScopeModeOption<TMode extends string> = readonly [TMode, string];

export type ScopeMenuShellProps<TMode extends string> = {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  chipRef: MutableRefObject<HTMLButtonElement | null>;
  icon: ReactNode;
  label: string;
  /** Mask the trigger label in session replay when it can contain user names. */
  maskLabel?: boolean;
  disabled?: boolean;
  /** True while an async save is in flight: blocks overlapping edits without closing or dropping focus. */
  busy?: boolean;
  testId: string;
  menuAriaLabel: string;
  segmentAriaLabel: string;
  modes: readonly ScopeModeOption<TMode>[];
  /** Null while nothing is chosen yet: no mode is selected. */
  activeMode: TMode | null;
  onSelectMode: (mode: TMode) => void;
  /** Compact one-line explanation of the active mode and future-item rule. */
  modeSummary?: ReactNode;
  /** Inline search input shown for long lists. */
  showSearch?: boolean;
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  searchPlaceholder?: string;
  searchAriaLabel?: string;
  inDialog?: boolean;
  /** The edge of the chip the menu lines up with: "start" for a chip at the left of its form. */
  menuAlign?: "start" | "end";
  /** Changes when content height changes so `AnchoredMenu` re-places immediately. */
  remeasureKey?: unknown;
  children: ReactNode;
  removedKeys: readonly string[];
  removedLabel: string;
  removedAriaLabel: string;
  formatRemovedTitle?: (key: string) => string;
  onRemoveUnknown: (key: string) => void;
  afterList?: ReactNode;
  footer?: ReactNode;
};

export function ScopeMenuShell<TMode extends string>({
  open,
  onToggle,
  onClose,
  chipRef,
  icon,
  label,
  maskLabel = true,
  disabled,
  busy = false,
  testId,
  menuAriaLabel,
  segmentAriaLabel,
  modes,
  activeMode,
  onSelectMode,
  modeSummary,
  showSearch = false,
  searchQuery = "",
  onSearchChange,
  searchPlaceholder = "Search…",
  searchAriaLabel = "Search",
  inDialog = false,
  menuAlign = "end",
  remeasureKey,
  children,
  removedKeys,
  removedLabel,
  removedAriaLabel,
  formatRemovedTitle,
  onRemoveUnknown,
  afterList,
  footer,
}: ScopeMenuShellProps<TMode>) {
  const menuId = useId();
  const portalContainer = usePortalContainer();
  const menuRootRef = useRef<HTMLDivElement | null>(null);
  const segRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const prevQueryRef = useRef(searchQuery);
  const onCloseRef = useRef(onClose);
  const onSearchChangeRef = useRef(onSearchChange);

  useEffect(() => {
    onCloseRef.current = onClose;
    onSearchChangeRef.current = onSearchChange;
  }, [onClose, onSearchChange]);

  // If clearing the filter unmounts an empty-state "Clear" button, return
  // focus to the search field instead of letting it drop to `document.body`.
  useEffect(() => {
    const hadQuery = prevQueryRef.current.length > 0;
    prevQueryRef.current = searchQuery;
    if (!open || !hadQuery || searchQuery.length > 0) return;
    const root = menuRootRef.current;
    if (!root) return;
    const active = document.activeElement;
    if (!active || active === document.body || !root.contains(active)) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [open, searchQuery]);

  const getCheckboxes = (): HTMLButtonElement[] =>
    Array.from(menuRootRef.current?.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]:not(:disabled)') ?? []);

  const focusActiveMode = () => {
    const selected = segRef.current?.querySelector<HTMLButtonElement>('button[role="radio"][aria-checked="true"]:not(:disabled)');
    const first = segRef.current?.querySelector<HTMLButtonElement>('button[role="radio"]:not(:disabled)');
    (selected ?? first)?.focus({ preventScroll: true });
  };

  // Move focus into the popover once it has been measured and revealed.
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const root = menuRootRef.current;
      if (!root) return;
      const active = document.activeElement;
      if (active && root.contains(active)) return;
      const focusIsOurs =
        !active
        || active === document.body
        || chipRef.current?.contains(active);
      if (!focusIsOurs) return;
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
        return;
      }
      const selected = segRef.current?.querySelector<HTMLButtonElement>('button[role="radio"][aria-checked="true"]:not(:disabled)');
      const first = segRef.current?.querySelector<HTMLButtonElement>('button[role="radio"]:not(:disabled)');
      (selected ?? first ?? root).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [chipRef, open, showSearch]);

  // Capture Escape on `window` so an open picker inside a Radix Dialog closes
  // only the picker (Radix listens on `document`), never the host dialog.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (searchQuery && searchInputRef.current && document.activeElement === searchInputRef.current) {
        onSearchChangeRef.current?.("");
        return;
      }
      onCloseRef.current();
      chipRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [chipRef, open, searchQuery]);

  const handleSegmentKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (showSearch && searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
      } else {
        getCheckboxes()[0]?.focus({ preventScroll: true });
      }
      return;
    }
    let step = 0;
    if (event.key === "ArrowRight") step = 1;
    else if (event.key === "ArrowLeft") step = -1;
    else if (event.key !== "Home" && event.key !== "End") return;

    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="radio"]:not(:disabled)'),
    );
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    if (current < 0 || buttons.length === 0) return;
    event.preventDefault();
    let nextIndex = (current + step + buttons.length) % buttons.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = buttons.length - 1;
    const target = buttons[nextIndex];
    target?.focus({ preventScroll: true });
    if (!busy) target?.click();
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      getCheckboxes()[0]?.focus({ preventScroll: true });
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      focusActiveMode();
      return;
    }
    if (event.key === "Enter") {
      // Never submit an enclosing form (such as McpServerDialog) from search.
      event.preventDefault();
      if (!busy && searchQuery.trim().length > 0) {
        const firstMatch = listRef.current?.querySelector<HTMLButtonElement>('button[role="checkbox"]:not(:disabled)');
        firstMatch?.click();
      }
    }
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.getAttribute("role") !== "checkbox") return;
    if (
      event.key !== "ArrowDown"
      && event.key !== "ArrowUp"
      && event.key !== "Home"
      && event.key !== "End"
    ) {
      return;
    }
    const boxes = getCheckboxes();
    const current = boxes.indexOf(target as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    if (event.key === "Home") {
      boxes[0]?.focus();
      return;
    }
    if (event.key === "End") {
      boxes[boxes.length - 1]?.focus();
      return;
    }
    if (event.key === "ArrowUp") {
      if (current === 0) {
        if (showSearch && searchInputRef.current) searchInputRef.current.focus({ preventScroll: true });
        else focusActiveMode();
      } else {
        boxes[current - 1]?.focus();
      }
      return;
    }
    if (current + 1 < boxes.length) {
      boxes[current + 1]?.focus();
    }
  };

  const handleMenuBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && !event.currentTarget.contains(next) && !chipRef.current?.contains(next)) {
      onClose();
    }
  };

  const handleRemoveUnknown = (key: string) => {
    if (busy) return;
    onRemoveUnknown(key);
    requestAnimationFrame(() => {
      const root = menuRootRef.current;
      if (!root) return;
      const active = document.activeElement;
      if (!active || active === document.body || !root.contains(active)) {
        focusActiveMode();
      }
    });
  };

  const effectiveInDialog = inDialog || portalContainer !== null;

  return (
    <div className="ade-where-wrap ade-scope-wrap">
      <button
        ref={chipRef}
        type="button"
        className="ade-where-chip ade-scope-chip"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid={testId}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (disabled || open) return;
          if (event.key === "ArrowDown") {
            event.preventDefault();
            onToggle();
          }
        }}
      >
        {icon}
        <span className="ade-scope-chip-label" title={label} data-ph-mask={maskLabel ? "" : undefined}>
          {label}
        </span>
        <CaretDown size={11} weight="bold" aria-hidden />
      </button>

      <AnchoredMenu
        id={menuId}
        open={open}
        anchorRef={chipRef}
        onClose={onClose}
        placement={menuAlign === "start" ? "bottom-start" : "bottom-end"}
        offset={menuAlign === "start" ? 4 : 6}
        zIndex={effectiveInDialog ? Z_LAYERS.dialogPopover : Z_LAYERS.popover}
        remeasureKey={remeasureKey ?? `${activeMode ?? "none"}:${removedKeys.length}:${showSearch ? 1 : 0}`}
        className="ade-where-menu ade-scope-menu"
        role="dialog"
        aria-label={menuAriaLabel}
      >
        <div
          ref={menuRootRef}
          className="ade-scope-menu-inner"
          tabIndex={-1}
          aria-busy={busy || undefined}
          data-busy={busy ? "true" : undefined}
          onKeyDown={handleMenuKeyDown}
          onBlur={handleMenuBlur}
        >
          <div
            ref={segRef}
            className="kit-seg ade-scope-seg"
            data-case="sentence"
            role="radiogroup"
            aria-label={segmentAriaLabel}
            onKeyDown={handleSegmentKeyDown}
          >
            {modes.map(([mode, text], index) => {
              const checked = activeMode === mode;
              const isTabStop = checked || (activeMode === null && index === 0);
              return (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  aria-disabled={busy || undefined}
                  tabIndex={isTabStop ? 0 : -1}
                  onClick={() => {
                    if (!busy) onSelectMode(mode);
                  }}
                >
                  {text}
                </button>
              );
            })}
          </div>

          {modeSummary ? <div className="ade-scope-meta">{modeSummary}</div> : null}

          {showSearch && onSearchChange ? (
            <div className="ade-scope-search">
              <MagnifyingGlass size={12} weight="bold" className="ade-scope-search-icon" aria-hidden />
              <input
                ref={searchInputRef}
                type="text"
                className="kit-input ade-scope-search-input"
                data-size="sm"
                value={searchQuery}
                placeholder={searchPlaceholder}
                aria-label={searchAriaLabel}
                onChange={(event) => onSearchChange(event.target.value)}
                onKeyDown={handleSearchKeyDown}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="ade-scope-search-clear"
                  aria-label="Clear search"
                  onClick={() => {
                    onSearchChange("");
                    searchInputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <X size={11} weight="bold" aria-hidden />
                </button>
              ) : null}
            </div>
          ) : null}

          <div ref={listRef} className="ade-where-list ade-scope-list">
            {children}
            {removedKeys.map((key) => (
              <div key={key} className="ade-where-removed">
                <span
                  className="ade-where-item-name"
                  title={formatRemovedTitle ? formatRemovedTitle(key) : undefined}
                >
                  {removedLabel}
                </span>
                <button
                  type="button"
                  className="kit-btn kit-btn-ghost"
                  data-size="xs"
                  aria-label={removedAriaLabel}
                  aria-disabled={busy || undefined}
                  onClick={() => handleRemoveUnknown(key)}
                >
                  <X size={11} aria-hidden /> Remove
                </button>
              </div>
            ))}
          </div>

          {afterList}
          {footer}
        </div>
      </AnchoredMenu>
    </div>
  );
}
