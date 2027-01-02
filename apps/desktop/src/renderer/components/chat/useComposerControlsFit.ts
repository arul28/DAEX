import { useLayoutEffect, useState } from "react";

/**
 * How much the composer's control row gives up when it runs out of room,
 * one step at a time until it fits:
 *
 * - `key`: hides the secondary API-key / route label inside the model trigger
 *   first so Permission, Effort and Machine keep their labels.
 * - `permission`: the permission picker shows only its badge.
 * - `tight`: also the thinking level shows only its meter and the machine
 *   only its icon, so the model keeps its name.
 * - `logo`: still no room even then, and the model name would be cut to a few
 *   letters: it shows only its logo (a clipped "Claud" reads worse than the
 *   mark; the name stays in the trigger's label and tooltip).
 *
 * The CSS for each level is under `[data-composer-fit]` in `index.css`.
 */
export type ComposerControlsFit = "key" | "permission" | "tight" | "logo";

/** Under this many pixels a truncated model name reads worse than its logo. */
const MIN_READABLE_MODEL_LABEL_PX = 48;

/**
 * Under this many pixels a truncated model name is genuinely squeezed by
 * sibling controls (rather than gracefully truncating a long model name at a
 * comfortable width), so siblings should step down to give it room.
 */
const MIN_COMFORTABLE_MODEL_LABEL_PX = 120;

/**
 * `scrollWidth` rounds up and `clientWidth` down, so a label that fits can
 * still read a pixel over; only more than that is real clipping.
 */
const ROUNDING_PX = 1;

function clippedPx(el: HTMLElement): number {
  return Math.max(0, el.scrollWidth - el.clientWidth - ROUNDING_PX);
}

/**
 * True when the flex row has unused trailing space. By CSS flexbox rules, no
 * child is shrunk while free space remains, so any truncation inside the model
 * trigger is its own `max-width` cap and collapsing siblings cannot widen it.
 */
function rowHasSlack(row: HTMLElement): boolean {
  const rowRect = row.getBoundingClientRect();
  if (rowRect.width <= 0) return false;
  let maxRight = rowRect.left;
  for (const child of Array.from(row.children)) {
    if (!(child instanceof HTMLElement) || child.offsetParent === null) continue;
    const rect = child.getBoundingClientRect();
    if (rect.width <= 0) continue;
    if (rect.right > maxRight) maxRight = rect.right;
  }
  if (maxRight <= rowRect.left) return false;
  return rowRect.left + row.clientWidth - maxRight > ROUNDING_PX;
}

/**
 * True when an element has already hit its own CSS `max-width` cap, so
 * collapsing sibling controls cannot give it more width.
 */
function isAtMaxWidth(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return false;
  const raw = window.getComputedStyle(el).maxWidth;
  if (!raw || raw === "none") return false;
  const maxPx = Number.parseFloat(raw);
  if (!Number.isFinite(maxPx) || maxPx <= 0) return false;
  return rect.width >= maxPx - ROUNDING_PX;
}

function hasVisibleKeyLabel(row: HTMLElement): boolean {
  const key = row.querySelector<HTMLElement>(".ade-chat-composer-model-key");
  return Boolean(key && key.offsetParent !== null);
}

function modelLabelSqueezed(row: HTMLElement): boolean {
  const label = row.querySelector<HTMLElement>(".ade-chat-composer-model-label");
  if (!label || label.offsetParent === null) return false;
  if (clippedPx(label) <= 0) return false;
  if (rowHasSlack(row)) return false;
  const trigger = label.closest<HTMLElement>(".ade-chat-composer-model-trigger");
  if (trigger && isAtMaxWidth(trigger)) return false;
  return label.clientWidth < MIN_COMFORTABLE_MODEL_LABEL_PX;
}

/** True when the row overflows or a control is squeezed beyond graceful truncation. */
function rowNeedsCollapse(row: HTMLElement): boolean {
  if (clippedPx(row) > 0) return true;
  for (const el of row.querySelectorAll<HTMLElement>(
    ".ade-chat-composer-permission-label, [data-reasoning-effort-picker-trigger]",
  )) {
    if (el.offsetParent === null) continue;
    if (clippedPx(el) > 0) return true;
  }
  return modelLabelSqueezed(row);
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
      if (fit) row.setAttribute("data-composer-fit", fit);
      else row.removeAttribute("data-composer-fit");
    };
    const measure = () => {
      frame = 0;
      if (row.clientWidth <= 0) return;
      apply(null);
      if (!rowNeedsCollapse(row)) {
        if (modelLabelUnreadable(row)) apply("logo");
        return;
      }
      if (hasVisibleKeyLabel(row)) {
        apply("key");
        if (!rowNeedsCollapse(row)) {
          if (modelLabelUnreadable(row)) apply("logo");
          return;
        }
      }
      apply("permission");
      if (!rowNeedsCollapse(row)) {
        if (modelLabelUnreadable(row)) apply("logo");
        return;
      }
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
    measure();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      resize.disconnect();
      mutations.disconnect();
      row.removeAttribute("data-composer-fit");
    };
  }, [row]);
  return setRow;
}
