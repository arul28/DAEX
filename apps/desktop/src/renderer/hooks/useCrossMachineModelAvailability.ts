/**
 * Cross-machine model/provider availability from cached account metadata ONLY.
 *
 * Strictly read-only against cached account state:
 * - `accountMachines` (`GET /account/machines` directory cache, including each
 *   machine's last heartbeat `inventory`, `online`, `lastSeenAt`, `keptSeparate`)
 * - `useConnectionPreferences()` (`apiConnections` and `nativeKeys` `where` scopes)
 * - Optional synced `provider_logins` read ONLY from an already-online current
 *   machine (never by contacting or waking any sleeping/remote computer).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiConnection } from "../../shared/apiConnections";
import { BRAND } from "../../shared/brand";
import { directConnectionReason } from "../../shared/connectionCompatibility";
import { CONNECTION_HARNESSES, type ConnectionHarness } from "../../shared/connectionPreferences";
import { accountMachinePresence, machineIsAwake } from "../../shared/machinePresence";
import { sameNativeKey, type NativeKeySource } from "../../shared/nativeKeyLink";
import type { AdeAccountMachine, OpenProjectBinding } from "../../shared/types";
import type { ProviderLoginSignIn, ProviderLoginStatus } from "../../shared/types/providerLogins";
import { DAEX_CLOUD_WHERE_KEY, WHERE_AS_BEFORE_KEY, whereAllowsMachine } from "../../shared/whereScope";
import {
  fetchAccountMachines,
  freshAccountMachinesNow,
  onAccountMachinesInvalidated,
  onAccountMachinesRead,
} from "../lib/account";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../state/accountScopedStorage";
import { useConnectionPreferences } from "./useConnectionPreferences";

export type CrossMachineTarget = {
  machineKey: string;
  name: string;
  online: boolean;
  lastSeenAt: number | null;
  isCloud: boolean;
};

export type CrossMachineAvailability = {
  /** Other connected DAEX machines (personal + Cloud) that have each provider/harness ready. */
  byProvider: Readonly<Record<string, readonly CrossMachineTarget[]>>;
  /** Lookup helper for a provider/harness (optionally scoped to a specific modelId for API connections). */
  machinesForProvider: (provider: string | null | undefined, modelId?: string | null) => readonly CrossMachineTarget[];
  /** Lookup helper for a known machineKey. */
  machineByKey: (machineKey: string | null | undefined) => CrossMachineTarget | null;
};

const EMPTY_TARGETS: readonly CrossMachineTarget[] = [];

export const EMPTY_CROSS_MACHINE_AVAILABILITY: CrossMachineAvailability = {
  byProvider: {},
  machinesForProvider: () => EMPTY_TARGETS,
  machineByKey: () => null,
};

function nativeKeyHarness(provider: string): ConnectionHarness | "grok" | null {
  switch (provider) {
    case "anthropic": return "claude";
    case "openai": return "codex";
    case "openrouter": return "opencode";
    case "xai": return "grok";
    default: return null;
  }
}

function isAntigravityGeminiModel(modelId: string | null | undefined): boolean {
  const raw = modelId?.trim().toLowerCase() ?? "";
  if (!raw) return false;
  const bare = raw.startsWith("antigravity/") ? raw.slice("antigravity/".length) : raw;
  return bare.startsWith("gemini-");
}

function normalizeProviderId(provider: string): string {
  const lower = provider.trim().toLowerCase();
  if (lower === "anthropic") return "claude";
  if (lower === "openai") return "codex";
  if (lower === "github-copilot") return "copilot";
  if (lower === "xai") return "grok";
  return lower;
}

function machineDisplayName(machine: AdeAccountMachine): string {
  return machine.customName?.trim() || machine.name?.trim() || machine.machineKey;
}

function sortTargets(targets: CrossMachineTarget[]): CrossMachineTarget[] {
  return targets.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isCloud !== b.isCloud) return a.isCloud ? 1 : -1;
    const aSeen = a.lastSeenAt ?? 0;
    const bSeen = b.lastSeenAt ?? 0;
    if (aSeen !== bSeen) return bSeen - aSeen;
    return a.name.localeCompare(b.name);
  });
}

function apiConnectionAllowedOnMachine(
  row: ApiConnection,
  machineKey: string,
  isCloud: boolean,
  keptSeparate: boolean,
  nativeKeys: readonly NativeKeySource[],
): boolean {
  if (!whereAllowsMachine(row.where, machineKey, isCloud, keptSeparate)) return false;
  if (!row.nativeKeyRef) return true;
  const source = nativeKeys.find((entry) => sameNativeKey(entry.nativeKeyRef, row.nativeKeyRef));
  if (!source) return false;
  return whereAllowsMachine(source.where, machineKey, isCloud, keptSeparate);
}

function normalizeApiModelLookupKeys(modelId: string | null | undefined): string[] {
  const raw = modelId?.trim().toLowerCase() ?? "";
  if (!raw) return [];
  const keys = new Set<string>([raw]);
  const slashIdx = raw.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < raw.length) {
    keys.add(raw.slice(slashIdx + 1));
  }
  return [...keys];
}

function recordApiConnectionModels(
  api: ApiConnection,
  harness: ConnectionHarness,
  target: CrossMachineTarget,
  apiModelSets: Map<string, Map<string, CrossMachineTarget>>,
) {
  const normHarness = normalizeProviderId(harness);
  const models = Array.isArray(api.models) ? api.models : [];
  for (const model of models) {
    for (const key of normalizeApiModelLookupKeys(model)) {
      const composite = `${normHarness}::${key}`;
      let map = apiModelSets.get(composite);
      if (!map) {
        map = new Map<string, CrossMachineTarget>();
        apiModelSets.set(composite, map);
      }
      if (!map.has(target.machineKey)) {
        map.set(target.machineKey, target);
      }
    }
  }
}

/**
 * Pure computation of cross-machine availability from cached account metadata.
 * Exported for deterministic unit testing and reuse.
 */
export function computeCrossMachineAvailability(input: {
  currentMachineKey: string | null;
  machines: readonly AdeAccountMachine[];
  connections: readonly ApiConnection[];
  nativeKeys: readonly NativeKeySource[];
  signIns: readonly ProviderLoginSignIn[];
}): CrossMachineAvailability {
  const currentKey = input.currentMachineKey?.trim() || null;
  const personalMachines: Array<{ target: CrossMachineTarget; machine: AdeAccountMachine }> = [];
  const cloudMachines: AdeAccountMachine[] = [];
  const byMachineKey = new Map<string, CrossMachineTarget>();

  for (const machine of input.machines) {
    const key = machine.machineKey?.trim();
    if (!key) continue;
    if (machine.cloud) {
      cloudMachines.push(machine);
      continue;
    }
    const target: CrossMachineTarget = {
      machineKey: key,
      name: machineDisplayName(machine),
      online: machineIsAwake(accountMachinePresence(machine)),
      lastSeenAt: machine.lastSeenAt ?? null,
      isCloud: false,
    };
    byMachineKey.set(key, target);
    if (key !== currentKey) {
      personalMachines.push({ target, machine });
    }
  }

  const cloudTarget: CrossMachineTarget | null = cloudMachines.length > 0 ? {
    machineKey: DAEX_CLOUD_WHERE_KEY,
    name: BRAND.CLOUD_NAME,
    online: cloudMachines.some((m) => machineIsAwake(accountMachinePresence(m)) || m.cloud?.state === "running"),
    lastSeenAt: cloudMachines.reduce<number | null>((max, m) => {
      if (m.lastSeenAt == null) return max;
      return max == null || m.lastSeenAt > max ? m.lastSeenAt : max;
    }, null),
    isCloud: true,
  } : null;

  if (cloudTarget) {
    byMachineKey.set(DAEX_CLOUD_WHERE_KEY, cloudTarget);
  }

  const providerSets = new Map<string, Map<string, CrossMachineTarget>>();
  const apiModelSets = new Map<string, Map<string, CrossMachineTarget>>();
  const antigravityGeminiKeyTargets = new Map<string, CrossMachineTarget>();
  const record = (provider: string, target: CrossMachineTarget) => {
    const norm = normalizeProviderId(provider);
    if (!norm) return;
    let map = providerSets.get(norm);
    if (!map) {
      map = new Map<string, CrossMachineTarget>();
      providerSets.set(norm, map);
    }
    if (!map.has(target.machineKey)) {
      map.set(target.machineKey, target);
    }
  };

  // 1. Personal machines: heartbeat inventory, synced provider logins, native keys, and per-model API connections.
  for (const { target, machine } of personalMachines) {
    // Fail-closed when `keptSeparate` is omitted by an older directory response.
    const keptSeparate = machine.keptSeparate !== false;

    // Machine's own last-reported inventory (always belongs to that machine even when keptSeparate).
    for (const entry of machine.inventory?.providers ?? []) {
      if (entry.accounts > 0 || entry.models > 0) {
        record(entry.provider, target);
      }
    }

    // Synced provider logins allowed on this machine (respecting keptSeparate & where scope).
    for (const signIn of input.signIns) {
      if (signIn.where && !signIn.where.machines.includes(WHERE_AS_BEFORE_KEY)) {
        if (whereAllowsMachine(signIn.where, target.machineKey, false, keptSeparate)) {
          record(signIn.provider, target);
        }
        continue;
      }
      if (signIn.origin.machineKey?.trim() === target.machineKey) {
        if (signIn.where?.mode === "except" && signIn.where.machines.includes(target.machineKey)) continue;
        record(signIn.provider, target);
      }
    }

    // Native keys scoped to this machine (respecting keptSeparate).
    // `antigravity-gemini` only covers Gemini models on Antigravity (never Claude/GPT-OSS).
    for (const nk of input.nativeKeys) {
      if (!whereAllowsMachine(nk.where, target.machineKey, false, keptSeparate)) continue;
      if (nk.nativeKeyRef.provider === "antigravity-gemini") {
        if (!antigravityGeminiKeyTargets.has(target.machineKey)) {
          antigravityGeminiKeyTargets.set(target.machineKey, target);
        }
        continue;
      }
      const harness = nativeKeyHarness(nk.nativeKeyRef.provider);
      if (harness) record(harness, target);
    }

    // Active API connections scoped to this machine: attribute ONLY the models
    // explicitly configured on each connection (so a DeepSeek custom key never
    // marks every Claude model as available on that machine).
    for (const api of input.connections) {
      if (!apiConnectionAllowedOnMachine(api, target.machineKey, false, keptSeparate, input.nativeKeys)) continue;
      for (const harness of CONNECTION_HARNESSES) {
        if (!directConnectionReason(api, harness, "chat")) {
          recordApiConnectionModels(api, harness, target, apiModelSets);
        }
      }
    }
  }

  // 2. DAEX Cloud as an alternative target when the current machine is NOT DAEX Cloud.
  if (cloudTarget && currentKey !== DAEX_CLOUD_WHERE_KEY) {
    for (const cloudMachine of cloudMachines) {
      for (const entry of cloudMachine.inventory?.providers ?? []) {
        if (entry.accounts > 0 || entry.models > 0) {
          record(entry.provider, cloudTarget);
        }
      }
    }
    for (const signIn of input.signIns) {
      if (signIn.onForCloud || signIn.inUseOnCloud) {
        record(signIn.provider, cloudTarget);
      }
    }
    for (const nk of input.nativeKeys) {
      if (!whereAllowsMachine(nk.where, DAEX_CLOUD_WHERE_KEY, true, false)) continue;
      if (nk.nativeKeyRef.provider === "antigravity-gemini") {
        if (!antigravityGeminiKeyTargets.has(cloudTarget.machineKey)) {
          antigravityGeminiKeyTargets.set(cloudTarget.machineKey, cloudTarget);
        }
        continue;
      }
      const harness = nativeKeyHarness(nk.nativeKeyRef.provider);
      if (harness) record(harness, cloudTarget);
    }
    for (const api of input.connections) {
      if (!apiConnectionAllowedOnMachine(api, DAEX_CLOUD_WHERE_KEY, true, false, input.nativeKeys)) continue;
      for (const harness of CONNECTION_HARNESSES) {
        if (!directConnectionReason(api, harness, "chat")) {
          recordApiConnectionModels(api, harness, cloudTarget, apiModelSets);
        }
      }
    }
  }

  const byProvider: Record<string, readonly CrossMachineTarget[]> = {};
  for (const [provider, map] of providerSets) {
    byProvider[provider] = sortTargets([...map.values()]);
  }

  return {
    byProvider,
    machinesForProvider: (provider, modelId) => {
      if (!provider) return EMPTY_TARGETS;
      const norm = normalizeProviderId(provider);
      const base = byProvider[norm] ?? EMPTY_TARGETS;
      if (!modelId) return base;
      const lookupKeys = normalizeApiModelLookupKeys(modelId);
      let extra: Map<string, CrossMachineTarget> | null = null;
      const mergeTargets = (
        current: Map<string, CrossMachineTarget> | null,
        targets: ReadonlyMap<string, CrossMachineTarget>,
      ): Map<string, CrossMachineTarget> => {
        const next = current ?? new Map<string, CrossMachineTarget>(base.map((target) => [target.machineKey, target]));
        for (const [machineKey, target] of targets) {
          if (!next.has(machineKey)) next.set(machineKey, target);
        }
        return next;
      };
      if (norm === "antigravity" && isAntigravityGeminiModel(modelId) && antigravityGeminiKeyTargets.size > 0) {
        extra = mergeTargets(extra, antigravityGeminiKeyTargets);
      }
      for (const key of lookupKeys) {
        const hit = apiModelSets.get(`${norm}::${key}`);
        if (hit) extra = mergeTargets(extra, hit);
      }
      return extra ? sortTargets([...extra.values()]) : base;
    },
    machineByKey: (key) => {
      const trimmed = key?.trim();
      return trimmed ? byMachineKey.get(trimmed) ?? null : null;
    },
  };
}

/** Concise badge text for a cross-machine model row or chip. Honest about offline state. */
export function formatCrossMachineBadge(targets: readonly CrossMachineTarget[]): string | null {
  if (!targets.length) return null;
  const first = targets[0]!;
  const extra = targets.length > 1 ? ` +${targets.length - 1}` : "";
  if (first.online) return `on ${first.name}${extra}`;
  return `last seen on ${first.name}${extra}`;
}

/** Full tooltip listing each known machine and its honest online/offline status. */
export function formatCrossMachineTooltip(targets: readonly CrossMachineTarget[]): string | null {
  if (!targets.length) return null;
  const parts = targets.map((t) => `${t.name} (${t.online ? "online" : "offline"})`);
  return `Available on ${parts.join(", ")}`;
}

/**
 * React hook returning cached cross-machine model availability.
 * Never wakes sleeping/offline computers.
 */
export function useCrossMachineModelAvailability({
  enabled,
  currentMachineKey,
  localProviderLoginsPin,
  canReadLocalProviderLogins = false,
}: {
  enabled: boolean;
  currentMachineKey: string | null;
  /** Pin for reading synced provider_logins ONLY when the current machine is already awake/local. */
  localProviderLoginsPin?: OpenProjectBinding | null;
  canReadLocalProviderLogins?: boolean;
}): CrossMachineAvailability {
  const owner = useAccountScope();
  const { connections, nativeKeys } = useConnectionPreferences();
  const [machines, setMachines] = useState<readonly AdeAccountMachine[]>(() => freshAccountMachinesNow() ?? []);
  const [signIns, setSignIns] = useState<readonly ProviderLoginSignIn[]>([]);
  const pinRef = useRef(localProviderLoginsPin ?? null);
  pinRef.current = localProviderLoginsPin ?? null;
  const pinKey = localProviderLoginsPin?.key ?? null;

  // Read cached accountMachines from the account directory (never wakes any machine).
  useEffect(() => {
    if (!enabled || !owner) {
      setMachines([]);
      return undefined;
    }
    const stamp = accountReadStamp();
    const cached = freshAccountMachinesNow();
    if (cached) {
      setMachines(cached);
    } else {
      setMachines([]);
      void fetchAccountMachines({ force: false })
        .then((res) => {
          if (res.state === "ok" && isAccountReadCurrent(stamp)) {
            setMachines(res.machines);
          }
        })
        .catch(() => {});
    }
    const offRead = onAccountMachinesRead((next) => {
      if (isAccountReadCurrent(stamp)) setMachines(next);
    });
    const offInvalidated = onAccountMachinesInvalidated(() => {
      void fetchAccountMachines({ force: false })
        .then((res) => {
          if (res.state === "ok" && isAccountReadCurrent(stamp)) {
            setMachines(res.machines);
          }
        })
        .catch(() => {});
    });
    return () => {
      offRead();
      offInvalidated();
    };
  }, [enabled, owner]);

  // Read synced provider_logins metadata ONLY if the current machine is awake/local.
  useEffect(() => {
    if (!enabled || !owner || !canReadLocalProviderLogins) {
      setSignIns([]);
      return undefined;
    }
    const statusFn = window.ade?.providerLogins?.status;
    if (typeof statusFn !== "function") return undefined;
    let cancelled = false;
    const stamp = accountReadStamp();
    const load = () => {
      void statusFn({}, pinRef.current)
        .then((status: ProviderLoginStatus | null) => {
          if (cancelled || !isAccountReadCurrent(stamp)) return;
          setSignIns(Array.isArray(status?.signIns) ? status.signIns : []);
        })
        .catch(() => {});
    };
    load();
    const off = window.ade?.providerLogins?.onChanged?.(load, pinRef.current);
    return () => {
      cancelled = true;
      off?.();
    };
  }, [canReadLocalProviderLogins, enabled, owner, pinKey]);

  return useMemo(() => {
    if (!enabled || !owner) return EMPTY_CROSS_MACHINE_AVAILABILITY;
    return computeCrossMachineAvailability({
      currentMachineKey,
      machines,
      connections,
      nativeKeys,
      signIns,
    });
  }, [connections, currentMachineKey, enabled, machines, nativeKeys, owner, signIns]);
}
