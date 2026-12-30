/**
 * Whether Zen and Go have a Console key on one computer.
 *
 * A Console key is an account API connection that the account itself marks as
 * one, for OpenCode only. Its chosen models say which service it is for, and
 * its computers say where it works. The account's preferences say if it is off
 * for new OpenCode chats there. The name or address of a connection, a key in
 * the environment and a login inside OpenCode say nothing here. Nor does the
 * key say what the Console account pays for: a Go plan can't be read from it.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { validConnectionModel, type ApiConnection, type ApiConnectionOperation } from "../../../../../shared/apiConnections";
import { modelOnlyRunsInOpenCode } from "../../../../../shared/harnessRoutes";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId } from "../../../../../shared/modelRegistry";
import { isOpenCodeHouseProvider, type OpenCodeHouseProviderId } from "../../../../../shared/opencodeProviders";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine, type WhereMachineOption } from "../../../../../shared/whereScope";
import { registerAccountOwnedCache } from "../../../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../../../state/accountScopedStorage";
import { useRemoteTargetMachineKey } from "../../../../state/projectMachines";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { useSettingsMachineScope } from "../../SettingsMachineScope";

/**
 * - `ready`: a key with models of this service works on this computer, and it is on for new chats.
 * - `off`: such a key is here, but it is off for new chats.
 * - `unchecked`: such a key is here, but the account did not say if it is on.
 * - `no-models`: a key works here, but no model of this service is chosen on it.
 * - `elsewhere`: the account has a key, but not for this computer.
 * - `none`: the account has no key.
 * - `unknown`: the account or its computers are not read.
 */
export type ConsoleKeyUse = "ready" | "off" | "unchecked" | "no-models" | "elsewhere" | "none" | "unknown";

export type ConsoleKeyState = Record<OpenCodeHouseProviderId, ConsoleKeyUse> & {
  /** The account has a Console key, for any computer. */
  connected: boolean;
  /** The signed-in account's list could not be read, so it may have a key. */
  failed: boolean;
  /** The reads finished, with an answer or without one. */
  settled: boolean;
};

/** The two fields of a Console key that a list from an older server lacks. */
export type ConsoleKeyRow = Pick<ApiConnection, "id" | "name" | "models" | "where" | "keyTail" | "revision"> & { openCodeConsole?: true; harnesses?: readonly string[] };

const isConsoleKey = (row: ConsoleKeyRow) =>
  row.openCodeConsole === true && row.harnesses?.length === 1 && row.harnesses[0] === "opencode";

/** The paid service a chosen model belongs to. Zen's free models need no key, so they count for none. */
function paidService(modelId: string): OpenCodeHouseProviderId | null {
  const model = decodeOpenCodeRegistryId(modelId);
  if (!model) return null;
  const { openCodeProviderId: service, openCodeModelId: raw } = model;
  return isOpenCodeHouseProvider(service) && validConnectionModel(raw)
    && encodeOpenCodeRegistryId(service, raw) === modelId && !modelOnlyRunsInOpenCode("opencode", raw) ? service : null;
}

/** The connections that are off for new chats, for each computer and harness. */
export type OffTarget = { machineKey: string; harness: string; disabled: readonly string[] };

/** Null for an answer that does not say: an older server or app has no preferences. */
function offTargets(result: unknown): OffTarget[] | null {
  const targets = (result as { preferences?: { targets?: unknown } } | null | undefined)?.preferences?.targets;
  if (!Array.isArray(targets)) return null;
  const valid = targets.every((row) => typeof row?.machineKey === "string" && typeof row.harness === "string" && Array.isArray(row.disabled));
  return valid ? targets as OffTarget[] : null;
}

function consoleKeyUse({ keys, off }: Read, machine: WhereMachineOption | null, service: OpenCodeHouseProviderId): ConsoleKeyUse {
  if (!keys) return "unknown";
  if (keys.length === 0) return "none";
  if (!machine) return "unknown";
  const here = keys.filter((key) => whereAllowsMachine(key.where, machine.key, machine.key === DAEX_CLOUD_WHERE_KEY, machine.keptSeparate));
  if (here.length === 0) return "elsewhere";
  const useful = here.filter((key) => key.models.some((model) => paidService(model) === service));
  if (useful.length === 0) return "no-models";
  if (!off) return "unchecked";
  const disabled = off.find((row) => row.machineKey === machine.key && row.harness === "opencode")?.disabled ?? [];
  return useful.every((key) => disabled.includes(`api:${key.id}`)) ? "off" : "ready";
}

type Read = { keys: readonly ConsoleKeyRow[] | null; off: readonly OffTarget[] | null; settled: boolean };
const UNREAD: Read = { keys: null, off: null, settled: false };
let read = UNREAD;
let reading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const snapshot = () => read;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function setRead(next: Read): void {
  read = next;
  for (const listener of listeners) listener();
}
registerAccountOwnedCache("settings: opencode console key", () => {
  reading = null;
  setRead(UNREAD);
});

/** Not in `ApiConnectionOperation` yet. An app without it refuses, and then nothing is known. */
const PREFERENCES = { action: "preferences" } as unknown as ApiConnectionOperation;

/** Null when the read failed. The API keys page shows the error. */
async function readConnections(operation: ApiConnectionOperation) {
  try {
    const answer = await window.ade?.adeCloud?.accountCall?.({ call: "apiConnections", operation });
    return answer?.ok ? answer.result : null;
  } catch {
    return null;
  }
}

async function load(): Promise<void> {
  const stamp = accountReadStamp();
  const [list, preferences] = await Promise.all([readConnections({ action: "list" }), readConnections(PREFERENCES)]);
  if (!isAccountReadCurrent(stamp)) return;
  setRead({
    // The last list stays when a read fails. Old preferences do not: they are no proof that a key is on now.
    keys: list ? ((list.connections ?? []) as ConsoleKeyRow[]).filter(isConsoleKey) : read.keys,
    off: offTargets(preferences),
    settled: true,
  });
}

export type ConsoleKeyList = { keys: readonly ConsoleKeyRow[]; off: readonly OffTarget[] };

/**
 * The account's Console keys as they are now, for a choice that decides who
 * pays. Null when any part could not be read: an old list is no base for it.
 */
export async function readConsoleKeys(): Promise<ConsoleKeyList | null> {
  const stamp = accountReadStamp();
  const [list, preferences] = await Promise.all([readConnections({ action: "list" }), readConnections(PREFERENCES)]);
  const off = offTargets(preferences);
  if (!isAccountReadCurrent(stamp) || !Array.isArray(list?.connections) || !off) return null;
  return { keys: (list.connections as ConsoleKeyRow[]).filter(isConsoleKey), off };
}

/** The keys that can pay for one exact model in a new choice on one computer, or why there are none. */
export function consoleKeysForModel({ keys, off }: ConsoleKeyList, machine: WhereMachineOption, modelId: string): {
  usable: ConsoleKeyRow[];
  empty: "none" | "elsewhere" | "no-model" | "off" | null;
} {
  const here = keys.filter((key) => key.revision
    && whereAllowsMachine(key.where, machine.key, machine.key === DAEX_CLOUD_WHERE_KEY, machine.keptSeparate));
  const useful = here.filter((key) => key.models.includes(modelId));
  const disabled = off.find((row) => row.machineKey === machine.key && row.harness === "opencode")?.disabled ?? [];
  const usable = useful.filter((key) => !disabled.includes(`api:${key.id}`));
  return {
    usable,
    empty: usable.length ? null : !keys.length ? "none" : !here.length ? "elsewhere" : !useful.length ? "no-model" : "off",
  };
}

/**
 * The Console key on the computer this page shows, or on every cloud computer.
 * It reads again each time a page or sheet opens: the key is added on another page.
 */
export function useConsoleKey({ enabled = true, cloud = false }: { enabled?: boolean; cloud?: boolean } = {}): ConsoleKeyState {
  const owner = useAccountScope();
  useEffect(() => {
    if (!enabled || reading) return;
    const current = load().finally(() => { if (reading === current) reading = null; });
    reading = current;
  }, [enabled, owner]);
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);

  const { machineId, isThisMachine, isCloudComputer } = useSettingsMachineScope();
  const { machines, machinesLoading, thisMachineKey } = useIntegrationScopes({ enabled });
  const remoteKey = useRemoteTargetMachineKey(enabled && !isThisMachine ? machineId : null);
  const machineKey = cloud || isCloudComputer ? DAEX_CLOUD_WHERE_KEY : isThisMachine ? thisMachineKey : remoteKey;
  return useMemo(() => {
    // A computer missing from the account's list may be kept separate, so nothing is claimed for it.
    const machine = machines.find((entry) => entry.key === machineKey) ?? null;
    return {
      opencode: consoleKeyUse(current, machine, "opencode"),
      "opencode-go": consoleKeyUse(current, machine, "opencode-go"),
      connected: (current.keys?.length ?? 0) > 0,
      failed: Boolean(owner) && current.settled && current.keys === null,
      settled: current.settled && !machinesLoading,
    };
  }, [current, machineKey, machines, machinesLoading, owner]);
}

/**
 * What keeps a connected key from working in one place, in one short line. Null
 * when nothing does. A key whose switch could not be read is not a problem to show.
 */
export function consoleKeyNote(state: ConsoleKeyState, where: string): string | null {
  const services = [{ name: "Zen", use: state.opencode }, { name: "Go", use: state["opencode-go"] }];
  if (services.some(({ use }) => use === "elsewhere")) return `Your key isn't allowed on ${where}. Choose Manage to change that.`;
  const named = (use: ConsoleKeyUse) => services.filter((service) => service.use === use).map(({ name }) => name).join(" and ");
  const off = named("off");
  if (off) return `${off} ${off.includes(" ") ? "are" : "is"} off for new chats on ${where}.`;
  const empty = named("no-models");
  return empty ? `No ${empty.replace(" and ", " or ")} models chosen yet.` : null;
}
