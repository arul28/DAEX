import { PRODUCT_NAME_PATTERN } from "./brandNames";

/**
 * What main answers when a window asks for a local folder it may not reach:
 * not one it shows, and not the same repository as its tab
 * (`resolveAuthorizedLocalRuntimeRootPath`). A refusal, not a failure: asking
 * again gets the same answer until the folder or the tab changes.
 */
export const LOCAL_RUNTIME_ROOT_REFUSED_MESSAGE = "Local runtime project is not available for this window.";

/** True for main's refusal of a local folder, also inside Electron's "Error invoking remote method" wrapper. */
export function isLocalRuntimeRootRefusal(message: string | null | undefined): boolean {
  return typeof message === "string" && message.includes(LOCAL_RUNTIME_ROOT_REFUSED_MESSAGE);
}

const LOCAL_RUNTIME_CONNECTION_MISSING = new RegExp(`Local ${PRODUCT_NAME_PATTERN} runtime connection is not available`, "i");

/**
 * True when this window has no local project to read from: main refused the
 * folder, or has no connection to the brain for it. Also what a window gets
 * while its project is still opening.
 */
export function isLocalRuntimeNotReady(message: string): boolean {
  return isLocalRuntimeRootRefusal(message) || LOCAL_RUNTIME_CONNECTION_MISSING.test(message);
}
