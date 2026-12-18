import type { OpenProjectBinding } from "../../../shared/types";

/**
 * Symbol exposed on the Web client's `window.ade` surface so renderer hooks and
 * components can check whether the connected DAEX host advertises a remote
 * action before offering a button that would fail on an older host.
 *
 * Absent on Desktop (Electron), where `checkWebHostActionSupport` returns
 * `{ supported: null, machineName }`.
 */
export const WEB_HOST_CAPABILITIES = Symbol.for("daex.web.hostCapabilities");

export type WebHostActionSupport = {
  /**
   * `true` when the connected host advertises `action`, `false` when the host
   * has advertised its action set and does NOT include `action`, or `null` when
   * unknown (Desktop mode, offline, or host hello not yet received).
   */
  supported: boolean | null;
  /** Friendly name of the connected host machine when known. */
  machineName: string | null;
};

export type WebHostCapabilities = {
  checkAction: (action: string, pin?: OpenProjectBinding | null) => WebHostActionSupport;
};

type WindowAdeWithCapabilities = Window["ade"] & {
  [WEB_HOST_CAPABILITIES]?: WebHostCapabilities;
};

export function checkWebHostActionSupport(
  action: string,
  pin?: OpenProjectBinding | null,
): WebHostActionSupport {
  const pinMachineName = pin?.kind === "remote" && pin.runtimeName.trim()
    ? pin.runtimeName.trim()
    : null;
  if (typeof window === "undefined") {
    return { supported: null, machineName: pinMachineName };
  }
  const ade = window.ade as WindowAdeWithCapabilities | undefined;
  const capabilities = ade?.[WEB_HOST_CAPABILITIES];
  if (!capabilities || typeof capabilities.checkAction !== "function") {
    return { supported: null, machineName: pinMachineName };
  }
  const result = capabilities.checkAction(action, pin);
  return {
    supported: result.supported,
    machineName: result.machineName?.trim() || pinMachineName,
  };
}
