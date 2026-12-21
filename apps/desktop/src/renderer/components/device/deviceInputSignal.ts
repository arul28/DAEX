import { useCallback, useRef } from "react";
import type { DeviceDrawerActions } from "./deviceDrawerState";

/**
 * The one signal that a person's input actually went to the device: a touch
 * that begins on the screen, a wheel that scrolls it, a key it used, a pinch
 * the caller took (the Duo's hinge, a fold, even with the glass not taking
 * taps), and a pane control that sends something to it (a hardware button, a
 * turn, a fold, Power off). Never an orbit, a camera zoom, a click beside the
 * screen, an inspect-mode click, a view toggle, or a touch on the glass while
 * the view is not interactive (video lost, inspect on).
 *
 * The views dispatch it from their picture element, the panes from their body,
 * and it bubbles, so the Work tab's tools pane can take its quiet hold
 * (`useToolHandoff.touch`) from what reached the device rather than from any
 * event on the picture.
 */
export const DEVICE_INPUT_EVENT = "ade:device-input";

export type DeviceInputEventDetail = {
  /** A drag's moves, a wheel of a scroll, or one step of a pinch (throttled when extending an active hold timer). */
  continuous: boolean;
};

/**
 * Dispatch the signal from the view's picture element. Call it as the input
 * is handed to the pane, not after. `continuous`: the move of a drag, one wheel
 * of a scroll, one step of a pinch — never dropped before the hold listener
 * sees it, so the first wheel after an idle tap can still request take-over.
 */
export function noteDeviceInput(target: EventTarget | null | undefined, options: { continuous?: boolean } = {}): void {
  if (!target) return;
  const detail: DeviceInputEventDetail = { continuous: options.continuous === true };
  target.dispatchEvent(new CustomEvent<DeviceInputEventDetail>(DEVICE_INPUT_EVENT, { bubbles: true, detail }));
}

/**
 * A device drawer's commands (`act`, `actWithSettings`: a location, an
 * appearance, a permission, an app launched or a URL opened) as input on the
 * device: each one that runs calls `onDeviceInput` first. The pane passes its
 * own signal, sent from its body, because a drawer's or a chip's menu sits in
 * a portal outside the pane. Without one (a surface with no hold) nothing is said.
 */
export function useDeviceInputActions<S>(actions: DeviceDrawerActions<S>, onDeviceInput: (() => void) | undefined): DeviceDrawerActions<S> {
  const noteRef = useRef(onDeviceInput);
  noteRef.current = onDeviceInput;
  const { act: runAct, actWithSettings: runActWithSettings } = actions;
  const act = useCallback((work: () => Promise<unknown>) => runAct(() => {
    noteRef.current?.();
    return work();
  }), [runAct]);
  const actWithSettings = useCallback((work: () => Promise<S>) => runActWithSettings(() => {
    noteRef.current?.();
    return work();
  }), [runActWithSettings]);
  return { ...actions, act, actWithSettings };
}
