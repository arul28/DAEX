/**
 * Canonical renderer Web Worker error wiring.
 *
 * Every browser Web Worker in the renderer must attach `error` (calling
 * `event.preventDefault()`) and `messageerror` listeners so handled worker
 * failures never bubble to `window.onerror` as opaque Sentry errors
 * (`ADE-DESKTOP-KJ`). Enforced by `checkRendererWorkerErrorHandlers` in
 * `scripts/check-repo-invariants.mjs`.
 */
export function attachWorkerErrorHandlers(
  worker: Worker,
  label: string,
  onError: (error: Error, kind: "error" | "messageerror") => void,
): Worker {
  worker.addEventListener("error", (event: ErrorEvent) => {
    event.preventDefault();
    const error = event.error instanceof Error
      ? event.error
      : new Error(event.message || `${label} failed`);
    onError(error, "error");
  });
  worker.addEventListener("messageerror", () => {
    onError(new Error(`${label} message could not be deserialized`), "messageerror");
  });
  return worker;
}
