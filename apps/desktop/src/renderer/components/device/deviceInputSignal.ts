/**
 * The device views' one signal that a person's input actually went to the
 * device: a touch that begins on the screen, a wheel that scrolls it, a key it
 * used, a pinch the caller took (the Duo's hinge, a fold). Never an orbit, a
 * camera zoom, a click beside the screen, an inspect-mode click, or anything
 * while the view is not interactive (video lost, inspect on).
 *
 * The views dispatch it from their picture element and it bubbles, so the Work
 * tab's tools pane can take its quiet hold (`useToolHandoff.touch`) from what
 * reached the device rather than from any event on the picture.
 */
export const DEVICE_INPUT_EVENT = "ade:device-input";

/** A drag's moves and a scroll's wheels say so at most this often: enough to re-arm a minute's countdown. */
const CONTINUOUS_SIGNAL_MS = 1_000;
const lastSignalAt = new WeakMap<EventTarget, number>();

/**
 * Dispatch the signal from the view's picture element. Call it as the input
 * is handed to the pane, not after. `continuous`: the move of a drag, one wheel
 * of a scroll, one step of a pinch, which are thinned out.
 */
export function noteDeviceInput(target: EventTarget | null | undefined, options: { continuous?: boolean } = {}): void {
  if (!target) return;
  const now = Date.now();
  const last = lastSignalAt.get(target);
  if (options.continuous && last != null && now - last < CONTINUOUS_SIGNAL_MS) return;
  lastSignalAt.set(target, now);
  target.dispatchEvent(new CustomEvent(DEVICE_INPUT_EVENT, { bubbles: true }));
}
