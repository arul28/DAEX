import { BRAND } from "../../shared/brand";
import { READABLE_TOAST_DURATION_MS, showToast } from "../components/app/toast/toastStore";
import { isChunkLoadFailure, triggerManualChunkReload } from "./staleChunkReload";
import { isWebClientMode } from "./webClientMode";

const ACTION_CHUNK_TOAST_ID = "ade-web-action-chunk-update";

/**
 * Surfaces recovery UI via the existing toast system when an explicit
 * user-triggered dynamic import fails on hosted web. Returns true if handled.
 */
export function handleActionChunkFailure(error: unknown): boolean {
  if (!isWebClientMode() || !isChunkLoadFailure(error)) return false;
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  showToast({
    id: ACTION_CHUNK_TOAST_ID,
    tone: "warning",
    title: offline ? "You're offline" : `${BRAND.NAME} couldn't load this action`,
    message: offline
      ? "Reconnect to the internet and try again."
      : "Save any unfinished work, then reload this tab and try again.",
    durationMs: READABLE_TOAST_DURATION_MS,
    actions: offline
      ? undefined
      : [{ label: "Reload", variant: "primary", onClick: () => triggerManualChunkReload() }],
  });
  return true;
}

/**
 * Runs a click-initiated dynamic import and shows the existing reload toast on
 * web chunk-load failure instead of silently dropping the user's click.
 */
export function runActionChunkImport<T>(
  load: () => Promise<T>,
  onLoaded: (module: T) => void | Promise<void>,
): Promise<void> {
  return load().then(
    (module) => onLoaded(module),
    (error: unknown) => {
      if (handleActionChunkFailure(error)) return;
      throw error;
    },
  );
}
