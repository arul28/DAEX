import type { IosScreenElement } from "../../../shared/types/iosSimulator";
import { isEditableField, isUnplacedElement } from "./iosSemanticActions";

/** Controls that answer a tap themselves, wherever on them it falls. */
const PRESS_ROLE_RE = /button|link|tabitem|menuitem|switch|toggle|checkbox|radio|segment|popup/iu;
/** Other things a tap is meant for: a row can hold its own button, a field its own controls. */
const TAP_TARGET_ROLE_RE = /cell|slider|stepper|combobox|textfield|searchfield|textarea|statictext|heading/iu;
/** Of those, and beside them, what a tap changes: a row opens, a field takes the focus, a web page can do anything. */
const ACTIVE_ROLE_RE = /cell|slider|stepper|combobox|textfield|searchfield|textarea|textview|picker|incrementor|webview|webarea/iu;
/** Bars and keyboard keys take the touch; what is behind them does not. */
const BAR_ROLE_RE = /toolbar|tabbar|navigationbar/iu;
const KEY_ROLE_RE = /^(?:key|keyboard\w*)$/iu;
const FRAME_SLACK = 2;

const hasRole = (element: IosScreenElement, pattern: RegExp): boolean =>
  [element.role, element.elementType].some((value) => Boolean(value && pattern.test(value.trim())));

/** Whether an element answers a tap itself. */
export const isPressControl = (element: IosScreenElement): boolean => hasRole(element, PRESS_ROLE_RE);

const labelOf = (element: IosScreenElement): string =>
  (element.label ?? "").trim().toLowerCase().replace(/\s+/g, " ");

function frameHolds(outer: IosScreenElement["frame"], inner: IosScreenElement["frame"]): boolean {
  return inner.x >= outer.x - FRAME_SLACK
    && inner.y >= outer.y - FRAME_SLACK
    && inner.x + inner.width <= outer.x + outer.width + FRAME_SLACK
    && inner.y + inner.height <= outer.y + outer.height + FRAME_SLACK;
}

/** Whether a tap at `point` falls on `element`. */
export const holdsPoint = (element: IosScreenElement, point: { x: number; y: number }): boolean =>
  frameHolds(element.frame, { ...point, width: 0, height: 0 });

/** Whether a tap at `point` falls on no control, so it does nothing but close the keyboard. */
export const isInertPoint = (elements: IosScreenElement[], point: { x: number; y: number }): boolean =>
  !elements.some((element) =>
    (hasRole(element, PRESS_ROLE_RE) || hasRole(element, KEY_ROLE_RE) || hasRole(element, ACTIVE_ROLE_RE)) && holdsPoint(element, point));

/** Whether one of the two frames holds the other. */
export const nested = (a: IosScreenElement, b: IosScreenElement): boolean =>
  frameHolds(a.frame, b.frame) || frameHolds(b.frame, a.frame);

/**
 * Whether two elements that share a name are still two controls: each answers
 * a tap, they only partly overlap, and they differ in size. (The same size
 * somewhere else is the same control in a list that moved.)
 */
export function areTwoControls(a: IosScreenElement, b: IosScreenElement): boolean {
  return hasRole(a, PRESS_ROLE_RE)
    && hasRole(b, PRESS_ROLE_RE)
    && !nested(a, b)
    && (Math.abs(a.frame.width - b.frame.width) > FRAME_SLACK || Math.abs(a.frame.height - b.frame.height) > FRAME_SLACK);
}

/** Whether `a` and `b` are parent and child in one snapshot (an id holds its parent's). */
const sameBranch = (a: IosScreenElement, b: IosScreenElement): boolean =>
  a.id.startsWith(`${b.id}.`) || b.id.startsWith(`${a.id}.`);

/**
 * The element that takes a tap meant for `target` at `point`, or null when
 * that is not certain. `hits` is the point read (what is on top there, then
 * its children), already known not to name the target; `elements` is the
 * snapshot the target came from.
 *
 * A wrong answer here refuses a good tap, so only another named control, a bar
 * or a key counts. A parent, a child and a control that shares the target's
 * words are the target's own. When one frame holds the other, the two can be
 * a row and its own button, so that counts only between two controls that each
 * answer a tap themselves. A bar that holds the target can be the target's own
 * unless the snapshot shows the target outside it, and so can a button that
 * holds a field; a key never holds a target.
 */
export function coveringElement(
  target: IosScreenElement,
  hits: IosScreenElement[],
  point: { x: number; y: number },
  elements: IosScreenElement[],
): IosScreenElement | null {
  const hit = hits[0];
  if (!hit || target.source !== "accessibility" || isUnplacedElement(hit)) return null;
  if (!holdsPoint(hit, point)) return null;
  const targetPresses = hasRole(target, PRESS_ROLE_RE);
  if (!targetPresses && !hasRole(target, TAP_TARGET_ROLE_RE)) return null;

  const isBar = hasRole(hit, BAR_ROLE_RE);
  const isKey = hasRole(hit, KEY_ROLE_RE);
  if (!isBar && !isKey) {
    if (!hasRole(hit, PRESS_ROLE_RE)) return null;
    const [targetLabel, hitLabel] = [labelOf(target), labelOf(hit)];
    if (!hitLabel && !hit.identifier?.trim()) return null;
    // One letter is a keyboard key's label, not a shared word.
    const shareWords = targetLabel && hitLabel.length > 1 && (hitLabel.includes(targetLabel) || targetLabel.includes(hitLabel));
    if (shareWords && !areTwoControls(target, hit)) return null;
  }

  // The ids of a point read are its own; the same element in the snapshot has the place in the tree.
  const inTree = elements.find((element) =>
    element.id !== target.id
    && element.role === hit.role
    && element.label === hit.label
    && element.identifier === hit.identifier
    && frameHolds(element.frame, hit.frame)
    && frameHolds(hit.frame, element.frame));
  if (inTree && sameBranch(inTree, target)) return null;
  if (isKey || !nested(hit, target)) return hit;
  if (isBar) return inTree ? hit : null;
  return targetPresses || (inTree && isEditableField(target) && frameHolds(hit.frame, target.frame)) ? hit : null;
}
