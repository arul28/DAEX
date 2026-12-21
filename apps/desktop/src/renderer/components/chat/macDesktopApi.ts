import type { OpenProjectBinding } from "../../../shared/types";
import type { MacDesktopPermissionKind } from "../../../shared/types/macDesktop";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { isWebClientMode } from "../../lib/webClientMode";

/**
 * The Mac Desktop namespace, or a stated absence.
 *
 * Every call the panel and its hooks make goes through here so that a surface
 * without the namespace shows an error line instead of throwing out of an
 * effect and taking the Work pane with it.
 */
export function macDesktopApi(): NonNullable<Window["ade"]["macDesktop"]> {
  const api = window.ade.macDesktop;
  if (!api) throw new Error("Mac Desktop is not available on this surface.");
  return api;
}

/** Only from a local person's click. Neither observation nor a remote lane can prompt. */
export async function requestLocalMacGrant(which: MacDesktopPermissionKind, pin: OpenProjectBinding | null) {
  if (pin?.kind === "remote" || isWebClientMode() || window.ade.app.runtimeTarget?.platform !== "darwin") return null;
  const ask = window.ade.macDesktop?.requestPermission;
  if (!isAdeAvailable(ask)) return null;
  return await ask({ which }, pin);
}
