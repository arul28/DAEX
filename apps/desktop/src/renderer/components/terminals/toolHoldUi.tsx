import { createContext, useContext, useState, type CSSProperties } from "react";
import { HandPalm } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import { TOOL_HOLD_NOTE_MAX_CHARS } from "../../../shared/types/toolHolds";
import { cn } from "../ui/cn";

/**
 * What every surface that shows a held tool shares: the clock, the tint, the
 * brain a card acts on, and the one-line note with Done — hand back.
 */

/** `m:ss`, then `h:mm:ss`. */
export function formatHoldDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** How long the person has had the tool (or the agent has waited). */
export function holdElapsedText(sinceIso: string | null | undefined, nowMs: number): string {
  const since = sinceIso ? Date.parse(sinceIso) : NaN;
  return Number.isFinite(since) ? formatHoldDuration(nowMs - since) : "0:00";
}

/** The tool colour, mixed: the held row's tint and the frame around the tool. */
export function holdTint(color: string, percent: number): string {
  return `color-mix(in srgb, ${color} ${percent}%, transparent)`;
}

/** The frame a held tool sits in, so "the person has it" reads at a glance from across the pane. */
export function heldFrameStyle(color: string): CSSProperties {
  return { boxShadow: `inset 0 0 0 2px ${holdTint(color, 70)}, inset 0 0 24px ${holdTint(color, 14)}` };
}

/**
 * The brain a chat surface's hand-off card takes a hold on when the chat pane
 * itself names none: a scout's home, a personal chat's runtime.
 */
export const ToolHoldPinContext = createContext<OpenProjectBinding | null>(null);

export function useToolHoldPin(fallback: OpenProjectBinding | null): OpenProjectBinding | null {
  return useContext(ToolHoldPinContext) ?? fallback;
}

/** A hand-back press: a promise of whether the brain took it keeps the note on a failure. */
export type HandBackHandler = (note: string | null) => void | Promise<boolean>;

/**
 * The optional one-line note and Done — hand back. Enter in the note hands
 * back too. `withNote` false (a browser sign-in, which carries no note) shows
 * the button alone. A card keeps the note behind "Add a note", so its buttons
 * stay on one row in a narrow chat; the field then takes a row of its own.
 */
export function HandBackNote({
  onHandBack,
  disabled = false,
  withNote = true,
  size,
  accent,
  title,
  testIdPrefix,
}: {
  onHandBack: HandBackHandler;
  disabled?: boolean;
  withNote?: boolean;
  /** `bar`: the tool's own row. `card`: the chat's hand-off card. */
  size: "bar" | "card";
  /** The button's colour (a CSS colour or variable). */
  accent: string;
  title?: string;
  testIdPrefix: string;
}) {
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState(size === "bar");
  const handBack = () => {
    if (disabled) return;
    const text = note.trim();
    const result = onHandBack(text || null);
    if (!result) {
      setNote("");
      return;
    }
    void result.then((ok) => { if (ok) setNote(""); });
  };
  const height = size === "bar" ? "h-7 rounded-[7px]" : "h-8 rounded-[8px]";
  return (
    <>
      {withNote && !noteOpen ? (
        <button
          type="button"
          onClick={() => setNoteOpen(true)}
          className={cn("inline-flex shrink-0 items-center px-2 font-sans text-[12px] font-medium text-fg/60 transition-colors hover:text-fg", height)}
          data-testid={`${testIdPrefix}-add-note`}
        >
          Add a note
        </button>
      ) : null}
      {withNote && noteOpen ? (
        <input
          value={note}
          autoFocus={size === "card"}
          onChange={(event) => setNote(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              handBack();
            }
          }}
          maxLength={TOOL_HOLD_NOTE_MAX_CHARS}
          placeholder={size === "bar" ? "Note (optional)" : "What should the agent know?"}
          aria-label="Note for the agent"
          className={cn(
            "min-w-0 flex-1 border border-fg/[0.10] font-sans text-[12px] text-fg placeholder:text-fg/38 focus:border-[color:var(--hand-back-accent)] focus:outline-none",
            height,
            size === "bar" ? "bg-bg/60 px-2" : "order-first basis-full bg-bg/50 px-2.5",
          )}
          style={{ ["--hand-back-accent" as string]: accent }}
          data-testid={`${testIdPrefix}-note`}
        />
      ) : null}
      <button
        type="button"
        onClick={handBack}
        disabled={disabled}
        className={cn(
          "inline-flex shrink-0 items-center gap-1.5 font-sans font-semibold text-white shadow-sm transition-[filter] duration-[120ms] hover:brightness-110 disabled:opacity-60",
          height,
          size === "bar" ? "px-2.5 text-[12px]" : "ml-auto px-3 text-[12.5px]",
        )}
        style={{ background: accent }}
        title={title}
        data-testid={testIdPrefix}
      >
        <HandPalm size={size === "bar" ? 13 : 14} weight="fill" aria-hidden="true" />
        Done — hand back
      </button>
    </>
  );
}
