import { BRAND } from "../../../desktop/src/shared/brand";
import { normalizeAdeRuntimeRole } from "../runtimeRoles";
import { asString } from "./cliRequest";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export type MachineRuntimeInfo = {
  version: string | null;
  buildHash: string | null;
  defaultRole: string | null;
  packageChannel: string | null;
  projectRoot: string | null;
  pid: number | null;
  uptimeMs: number | null;
  /** What the brain runs (its SEA `ade` or cli.cjs); null from brains before v1.2.126. */
  cliEntryPath?: string | null;
  /** The runtime protocol range the brain speaks (`isRuntimeProtocolCompatible`). */
  minCompatibleProtocol?: number | null;
  protocolVersion?: number | null;
  /** The installed desktop app's version; null with no app, or from brains before v1.2.126. */
  desktopAppVersion?: string | null;
  /** Whether this brain supports Claude/ChatGPT plans saved for every DAEX Cloud computer. */
  cloudProviderPlans?: boolean;
};

export function readMachineRuntimeInfo(value: unknown): MachineRuntimeInfo {
  if (!isRecord(value) || !isRecord(value.runtimeInfo)) {
    return {
      version: null,
      buildHash: null,
      defaultRole: null,
      packageChannel: null,
      projectRoot: null,
      pid: null,
      uptimeMs: null,
      cliEntryPath: null,
    };
  }
  const pid = value.runtimeInfo.pid;
  const uptimeMs = value.runtimeInfo.uptimeMs;
  return {
    version: asString(value.runtimeInfo.version),
    buildHash: asString(value.runtimeInfo.buildHash),
    defaultRole: normalizeAdeRuntimeRole(value.runtimeInfo.defaultRole),
    packageChannel: asString(value.runtimeInfo.packageChannel),
    projectRoot: asString(value.runtimeInfo.projectRoot),
    pid:
      typeof pid === "number" && Number.isFinite(pid) && pid > 0
        ? Math.floor(pid)
        : null,
    uptimeMs:
      typeof uptimeMs === "number" && Number.isFinite(uptimeMs) && uptimeMs >= 0
        ? Math.floor(uptimeMs)
        : null,
    cliEntryPath: asString(value.runtimeInfo.cliEntryPath),
    minCompatibleProtocol: finiteRuntimeInteger(value.runtimeInfo.minCompatibleProtocol),
    protocolVersion: finiteRuntimeInteger(value.runtimeInfo.protocolVersion),
    desktopAppVersion: asString(value.runtimeInfo.desktopAppVersion),
    ...(isRecord(value.capabilities) && value.capabilities.cloudProviderPlans === true
      ? { cloudProviderPlans: true }
      : {}),
  };
}

function finiteRuntimeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : null;
}

export function runningRuntimeStatus(runtimeInfo: MachineRuntimeInfo, socketPath: string, endpointNote?: { text: string } | null) {
  return {
    ok: true,
    running: true,
    socketPath,
    ...(endpointNote ? { endpointNote: endpointNote.text } : {}),
    version: runtimeInfo.version,
    desktopAppVersion: runtimeInfo.desktopAppVersion ?? null,
    buildHash: runtimeInfo.buildHash,
    defaultRole: runtimeInfo.defaultRole,
    packageChannel: runtimeInfo.packageChannel,
    projectRoot: runtimeInfo.projectRoot,
    pid: runtimeInfo.pid,
    ...(runtimeInfo.cloudProviderPlans ? { cloudProviderPlans: true } : {}),
    message: `${BRAND.NAME} runtime endpoint is running.`,
  };
}
