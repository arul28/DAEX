import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { cn } from "../ui/cn";

export type CloudPhoneCardAction = {
  /** Stays the same while the label says it is running, so the button keeps its focus. */
  id: string;
  label: string;
  onClick: () => void;
  icon?: ReactNode;
  /** The one thing to do next. At most one per card. */
  primary?: boolean;
  disabled?: boolean;
  /** This action is running. */
  busy?: boolean;
};

/** One fact under the title: its number reads first, its words stay quiet. */
export function CloudPhoneFact({ value, before, after }: { value: string; before?: string; after?: string }) {
  return (
    <span className="whitespace-nowrap">
      {before ? `${before} ` : null}
      <span className="font-medium tabular-nums text-fg/85">{value}</span>
      {after ? ` ${after}` : null}
    </span>
  );
}

const URGENT_CLASS = "font-medium text-[var(--kit-warn)]";

const SayContext = createContext<(words: string) => void>(() => {});

/**
 * Says each card's `announce` to a screen reader. It stays mounted while the
 * cards inside it come and go: a live region that arrives with its words
 * already in it is often not read out.
 */
export function CloudPhoneStatusRegion({ children }: { children: ReactNode }) {
  const [said, setSaid] = useState("");
  return (
    <SayContext.Provider value={setSaid}>
      {children}
      <span role="status" className="sr-only">{said}</span>
    </SayContext.Provider>
  );
}

/**
 * The cloud iPhone's state, on a card that floats over the pane's backdrop with
 * the picture below it: two rows, what it is and what to do about it, then the
 * numbers. Each part keeps its place from one state to the next. A fact never
 * breaks inside itself, so a narrow pane moves a whole one down. `note` is a
 * third row, only for what is not a number: why the price is full, why the
 * phone ended.
 */
export function CloudPhoneStatusCard({
  tone,
  title,
  titleHint,
  since,
  urgent = false,
  actions,
  facts,
  rate,
  aside,
  note,
  error,
  announce,
}: {
  tone: "ok" | "warn" | "off";
  title: string;
  titleHint?: string;
  /** What it does now, beside the title: "on for 9 min". */
  since?: string | null;
  /**
   * `since` is a countdown to act on: amber, and never cut. With no room for
   * it between a long name and two buttons, it takes `aside`'s place.
   */
  urgent?: boolean;
  actions: CloudPhoneCardAction[];
  facts?: ReactNode;
  /** The price now: "1 credit/min". */
  rate?: string | null;
  /** The fact at the right edge, under the buttons. */
  aside?: ReactNode;
  note?: string | null;
  /** Takes the place of `facts` and `rate`, in red. */
  error?: string | null;
  /** The state in words, said by `CloudPhoneStatusRegion` when it changes. Never a number that ticks. */
  announce: string;
}) {
  const say = useContext(SayContext);
  useEffect(() => {
    say(announce);
    return () => say("");
  }, [announce, say]);
  const hasFacts = Boolean(error || facts || rate);
  return (
    <div
      data-apple-status-strip={tone === "warn" ? "warning" : "notice"}
      data-testid="cloud-iphone-status"
      data-float="true"
      // The stage below it starts under its lower edge in 3D: the card stays on top.
      className="kit-card @container z-10 mb-2.5 mt-3 w-[calc(100%-24px)] max-w-[520px] shrink-0 gap-1 self-center py-2 pl-3 pr-2"
      style={{ background: "color-mix(in srgb, var(--color-card, var(--color-bg)) 72%, transparent)" }}
    >
      <div className="flex min-h-[26px] min-w-0 items-center gap-2">
        <span className="kit-dot" data-state={tone === "off" ? undefined : tone} aria-hidden="true" />
        <p className="flex min-w-0 flex-1 items-baseline gap-1.5" title={titleHint ? `${title}. ${titleHint}` : title}>
          <span className="min-w-0 truncate text-[13px] font-medium leading-[18px] tabular-nums text-fg">{title}</span>
          {since ? (
            <span className={cn("shrink-0 whitespace-nowrap text-[11.5px] tabular-nums text-[var(--kit-text-3)]", urgent && "@max-[364px]:hidden")}>
              <span aria-hidden="true" className="mr-1.5">·</span>
              <span className={urgent ? URGENT_CLASS : undefined}>{since}</span>
            </span>
          ) : null}
        </p>
        <span className="flex shrink-0 items-center gap-1.5">
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              className={cn("kit-btn", action.primary && "kit-btn-primary")}
              data-size="sm"
              disabled={action.disabled}
              aria-busy={action.busy || undefined}
              onClick={action.onClick}
            >
              {action.icon}
              {action.label}
            </button>
          ))}
        </span>
      </div>
      {hasFacts || aside || urgent ? (
        <div className="flex min-h-[18px] min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 pl-3.5 pr-1 text-[11.5px] leading-[18px] text-[var(--kit-text-3)]">
          {error ? <span role="alert" className="min-w-0 break-words text-[var(--kit-crit)]">{error}</span> : (
            <>
              {facts}
              {rate ? <span className="kit-tag">{rate}</span> : null}
            </>
          )}
          {aside ? <span className={cn("ml-auto", urgent && "@max-[364px]:hidden")}>{aside}</span> : null}
          {urgent && since ? <span className={cn("ml-auto hidden whitespace-nowrap tabular-nums @max-[364px]:inline", URGENT_CLASS)}>{since}</span> : null}
        </div>
      ) : null}
      {note ? <p className="min-w-0 break-words pl-3.5 pr-1 text-[11.5px] leading-4 text-[var(--kit-text-3)]">{note}</p> : null}
    </div>
  );
}
