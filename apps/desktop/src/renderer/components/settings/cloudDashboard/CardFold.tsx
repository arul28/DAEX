import { useCallback, useState } from "react";
import { CaretDown } from "@phosphor-icons/react";
import "./cardFold.css";

const storageKey = (key: string) => `ade.cloud.fold.${key}`;

function readOpen(key: string, startOpen: boolean): boolean {
  try {
    const saved = window.localStorage.getItem(storageKey(key));
    return saved === "1" ? true : saved === "0" ? false : startOpen;
  } catch {
    return startOpen;
  }
}

/** Whether a fold on Settings › DAEX Cloud is open, remembered on this device. */
export function useCardFold(key: string, startOpen: boolean): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(() => readOpen(key, startOpen));
  const set = useCallback((next: boolean) => {
    setOpen(next);
    try {
      window.localStorage.setItem(storageKey(key), next ? "1" : "0");
    } catch {
      // Best effort: with no storage the fold still works, it only isn't remembered.
    }
  }, [key]);
  return [open, set];
}

/**
 * The one fold control of Settings › DAEX Cloud: a quiet text button on the
 * right of a card's header. The caller mounts the content (with `controls` as
 * its id) only while it is open.
 */
export function CardFold({ open, onToggle, controls, more, less }: {
  open: boolean;
  onToggle: () => void;
  /** The id of the content it opens. */
  controls: string;
  /** What it says while closed: what opens. */
  more: string;
  /** What it says while open. */
  less: string;
}) {
  return (
    // The id is on the page only while the content is.
    <button type="button" className="kit-card-head-action adecd-fold" aria-expanded={open} aria-controls={open ? controls : undefined} onClick={onToggle}>
      {open ? less : more}
      <CaretDown size={11} weight="bold" aria-hidden />
    </button>
  );
}
