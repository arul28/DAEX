import { useLayoutEffect, useState } from "react";

/**
 * How much the composer's control row gives up when it runs out of room,
 * one step at a time until it fits:
 *
 * - `permission`: the permission picker shows only its badge.
 * - `tight`: also the thinking level shows only its meter and the machine
 *   only its icon, so the model keeps its name.
 * - `logo`: still no room even then, and the model name would be cut to a few
 *   letters: it shows only its logo (a clipped "Claud" reads worse than the
 *   mark; the name stays in the trigger's label and tooltip).
 *
 * The CSS for each level is under `[data-composer-fit]` in `index.css`.
 */
export type ComposerControlsFit = "permission" | "tight" | "logo";

/** Under this many pixels a truncated model name reads worse than its logo. */
const MIN_READABLE_MODEL_LABEL_PX = 48;

/**
 * `scrollWidth` rounds up and `clientWidth` down, so a label that fits can
 * still read a pixel over; only more than that is real clipping.
 */
const ROUNDING_PX = 1;

function clippedPx(el: HTMLElement): number {
  return Math.max(0, el.scrollWidth - el.clientWidth - ROUNDING_PX);
}

/** What the row's content would overflow by at the current density. */
function overflowPx(row: HTMLElement): number {
  let overflow = clippedPx(row);
  for (const el of row.querySelectorAll<HTMLElement>(
    ".ade-chat-composer-model-label, .ade-chat-composer-permission-label, [data-reasoning-effort-picker-trigger]",
  )) {
    if (el.offsetParent === null) continue;
    overflow += clippedPx(el);
  }
  return overflow;
}

function modelLabelUnreadable(row: HTMLElement): boolean {
  const label = row.querySelector<HTMLElement>(".ade-chat-composer-model-label");
  if (!label || label.offsetParent === null) return false;
  return clippedPx(label) > 0 && label.clientWidth < MIN_READABLE_MODEL_LABEL_PX;
}

/**
 * Sets `data-composer-fit` on the row from a measurement at full density, so a
 * roomy composer keeps every label and a crowded one (Copilot's mid-turn
 * context chip, a narrow dock) collapses in a fixed order instead of
 * truncating or overlapping whatever happens to shrink first.
 *
 * Every pass starts from full density and measures in the same frame, before
 * paint, so there is no flicker and no stale threshold to unwind.
 *
 * Returns a callback ref for the row: the row unmounts while a question card
 * holds the footer and a new one mounts after, and each new row is observed.
 */
export function useComposerControlsFit(): (row: HTMLElement | null) => void {
  const [row, setRow] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!row || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const apply = (fit: ComposerControlsFit | null) => {
      const current = row.getAttribute("data-composer-fit");
      if (fit) {
        if (current !== fit) row.setAttribute("data-composer-fit", fit);
      } else if (current !== null) {
        row.removeAttribute("data-composer-fit");
      }
    };
    const measure = () => {
      frame = 0;
      if (row.clientWidth <= 0) return;
      apply(null);
      if (overflowPx(row) <= 0) return;
      apply("permission");
      if (overflowPx(row) <= 0) return;
      apply("tight");
      if (modelLabelUnreadable(row)) apply("logo");
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(measure);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(row);
    // A chip appearing (Copilot's context chip at turn start), a model switch
    // or a label change alters the content width without resizing the row.
    const mutations = new MutationObserver(schedule);
    mutations.observe(row, { childList: true, subtree: true, characterData: true });
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
      row.removeAttribute("data-composer-fit");
    };
  }, [row]);
  return setRow;
}
