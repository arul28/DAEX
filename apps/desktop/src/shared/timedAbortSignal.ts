/**
 * Combines a timeout with an optional parent `AbortSignal` using a dedicated
 * `AbortController` and clearable `setTimeout`. Works identically across every
 * browser/Node runtime (including Safari 16 where `AbortSignal.any` is absent)
 * and never leaves dangling 55s timeout timers alive after early completion.
 */
export function createTimedAbortSignal(
  timeoutMs: number,
  parent?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (parent?.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const onParentAbort = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    const error = new Error("The operation timed out.");
    error.name = "TimeoutError";
    controller.abort(error);
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}
