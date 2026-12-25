/**
 * Canonical renderer Web Worker error wiring.
 *
 * Every browser Web Worker in the renderer must attach `error` (calling
 * `event.preventDefault()`) and `messageerror` listeners so handled worker
 * failures never bubble to `window.onerror` as opaque Sentry errors
 * (`ADE-DESKTOP-KJ`). Enforced by `checkRendererWorkerErrorHandlers` in
 * `scripts/check-repo-invariants.mjs`.
 */
const OPAQUE_WORKER_LOAD_ERROR = Symbol("ade.opaqueWorkerLoadError");

/**
 * True when a browser Web Worker emitted an `error` event with neither an
 * `Error` object nor a message (e.g. a stale/blocked worker script load).
 * Workers with a seamless main-thread fallback (such as syntax/diff
 * highlighters) can skip Sentry reporting for these opaque load failures
 * (ADE-WEB-12).
 */
export function isOpaqueWorkerLoadError(error: unknown): boolean {
  return error instanceof Error
    && (error as Error & { [OPAQUE_WORKER_LOAD_ERROR]?: boolean })[OPAQUE_WORKER_LOAD_ERROR] === true;
}

export function attachWorkerErrorHandlers(
  worker: Worker,
  label: string,
  onError: (error: Error, kind: "error" | "messageerror") => void,
): Worker {
  worker.addEventListener("error", (event: ErrorEvent) => {
    event.preventDefault();
    const message = typeof event.message === "string" ? event.message.trim() : "";
    const hasDetail = event.error instanceof Error || message.length > 0;
    const error = event.error instanceof Error
      ? event.error
      : new Error(message || `${label} failed`);
    if (!hasDetail) {
      (error as Error & { [OPAQUE_WORKER_LOAD_ERROR]?: boolean })[OPAQUE_WORKER_LOAD_ERROR] = true;
    }
    onError(error, "error");
  });
  worker.addEventListener("messageerror", () => {
    onError(new Error(`${label} message could not be deserialized`), "messageerror");
  });
  return worker;
}
