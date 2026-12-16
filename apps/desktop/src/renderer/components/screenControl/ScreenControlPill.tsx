import { useLayoutEffect, useRef } from "react";
import { CaretDown, Monitor } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { SCREEN_CONTROL_MODES, screenControlShownMode, type ScreenControlMode, type ScreenControlState } from "../../../shared/types/screenControl";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { SCREEN_CONTROL_NAME, SCREEN_MODE_INFO, screenPhaseLine, screenTone } from "./screenControlCopy";
import "./screenControl.css";

/** The five modes: the pill's menu, and the menu of a collapsed window. */
export function ScreenControlModes({ state, onPick }: { state: ScreenControlState | null; onPick: (mode: ScreenControlMode) => void }) {
  const shown = screenControlShownMode(state);
  const listRef = useRef<HTMLDivElement | null>(null);
  // The list takes the keyboard, and gives it back to what opened it.
  useLayoutEffect(() => {
    const list = listRef.current;
    const opener = document.activeElement;
    // A frame later: a menu is hidden until it has its place, and cannot take focus before.
    const placed = requestAnimationFrame(() => list?.querySelector<HTMLElement>("[aria-checked='true']")?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(placed);
      if (list?.contains(document.activeElement) && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  const line = screenPhaseLine(state);
  return (
    <div
      ref={listRef}
      role="menu"
      aria-label={SCREEN_CONTROL_NAME}
      className="ade-screen-modes"
      data-testid="screen-control-modes"
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([aria-disabled='true'])")];
        const at = rows.indexOf(document.activeElement as HTMLButtonElement);
        rows[(at + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]?.focus();
      }}
    >
      {SCREEN_CONTROL_MODES.map((mode) => {
        const info = SCREEN_MODE_INFO[mode];
        const missing = mode !== "off" && state != null && !state.modes.includes(mode);
        const ModeIcon = info.icon;
        return (
          <button
            key={mode}
            type="button"
            role="menuitemradio"
            aria-checked={shown === mode}
            aria-disabled={missing || undefined}
            data-mode={mode}
            className="ade-screen-mode"
            onClick={() => {
              if (!missing) onPick(mode);
            }}
          >
            <ModeIcon size={15} weight={shown === mode ? "fill" : "regular"} aria-hidden />
            <span className="ade-screen-mode-text">
              <span className="ade-screen-mode-label">{info.label}</span>
              <span className="ade-screen-mode-hint">{missing ? `Needs a newer ${BRAND.NAME}` : info.hint}</span>
            </span>
          </button>
        );
      })}
      {line ? <p className="ade-screen-modes-line" data-problem={state?.problem ? "" : undefined} role="status">{line}</p> : null}
    </div>
  );
}

/**
 * Screen control in a Scout's header. `open` belongs to the page, because the
 * Scout's `⋯` menu opens it too.
 */
export function ScreenControlPill({
  state,
  blockedReason,
  open,
  onOpenChange,
  onPick,
}: {
  state: ScreenControlState | null;
  blockedReason: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (mode: ScreenControlMode) => void;
}) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const mode = screenControlShownMode(state);
  const blocked = blockedReason != null;
  const line = screenPhaseLine(state);
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="ade-screen-pill"
        data-testid="screen-control-pill"
        data-tone={blocked ? "" : screenTone(state)}
        data-live={!blocked && state?.phase === "acting" ? "" : undefined}
        aria-haspopup="menu"
        aria-expanded={open && !blocked}
        aria-disabled={blocked || undefined}
        aria-label={`${SCREEN_CONTROL_NAME}: ${blocked ? blockedReason : SCREEN_MODE_INFO[mode].label}`}
        title={blockedReason ?? line ?? `${SCREEN_CONTROL_NAME}: ${SCREEN_MODE_INFO[mode].hint}`}
        onClick={() => {
          if (!blocked) onOpenChange(!open);
        }}
      >
        <Monitor size={13} weight={mode === "off" || blocked ? "regular" : "fill"} aria-hidden />
        <span className="ade-screen-pill-label">{blocked ? "Screen" : SCREEN_MODE_INFO[mode].pill}</span>
        <CaretDown size={9} weight="bold" aria-hidden />
      </button>
      <AnchoredMenu
        open={open && !blocked}
        anchorRef={buttonRef}
        onClose={() => onOpenChange(false)}
        placement="bottom-end"
        className="ade-liquid-glass ade-liquid-glass-menu ade-screen-menu"
        remeasureKey={line}
      >
        <ScreenControlModes
          state={state}
          onPick={(next) => {
            onOpenChange(false);
            onPick(next);
            buttonRef.current?.focus();
          }}
        />
      </AnchoredMenu>
    </>
  );
}
