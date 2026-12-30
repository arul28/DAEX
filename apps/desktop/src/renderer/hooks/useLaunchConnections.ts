import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OpenCodeAccount } from "../../shared/types/config";
import type { OpenProjectBinding } from "../../shared/types";
import type { ConnectionHarness } from "../../shared/connectionPreferences";
import {
  DEFAULT_API_CREDENTIAL_ID,
  nativeKeyProvider,
  type ApiCredentialSummary,
  type NativeKeyProvider,
} from "../../shared/types/apiCredentials";
import { providerAccountDisplayName, type ProviderInstance, type ProviderInstanceProvider } from "../../shared/types/providerInstances";
import { DAEX_CLOUD_WHERE_KEY } from "../../shared/whereScope";
import {
  buildPickerConnections,
  listedConsoleModels,
  type ModelPickerConnections,
  type PickerAccount,
  type PickerActiveConnection,
  type PickerNativeKey,
} from "../components/shared/ModelPicker/pickerConnections";
import { pinnedProviderInstances, subscribeProviderAccounts } from "../components/settings/providers/accounts/useProviderInstances";
import { isAdeAvailable } from "../lib/adeAvailability";
import type { CloudKeyStatus } from "../lib/readCloudKeys";
import { useStreamerMode } from "../lib/streamerMode";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { accountReadStamp, accountScopeGeneration, isAccountReadCurrent, useAccountScope } from "../state/accountScopedStorage";
import { useCloudModelCatalog } from "../state/cloudModelCatalog";
import { useRemoteConnectionRoutes } from "../state/projectMachines";
import { useConnectionPreferences } from "./useConnectionPreferences";

const ACCOUNT_PROVIDERS = ["claude", "codex"] as const satisfies readonly ProviderInstanceProvider[];
const KEY_HARNESSES = ["claude", "codex", "antigravity"] as const;
type KeyHarness = typeof KEY_HARNESSES[number];
/** Several tiles on one computer share a read this fresh. */
const FRESH_MS = 10_000;

type MachineRead = {
  openCode?: OpenCodeAccount[];
  accounts: Partial<Record<ProviderInstanceProvider, ProviderInstance[]>>;
  keys: Partial<Record<NativeKeyProvider, ApiCredentialSummary | null>>;
  /** Something could not be read. What is missing above stays unknown, never "none". */
  failed: boolean;
};

type SharedRead = {
  at: number;
  answer: Promise<MachineRead>;
  supersededBy?: Promise<MachineRead>;
};
const reads = new Map<string, SharedRead>();
registerAccountOwnedCache("launch connections", () => reads.clear());

async function readMachine(pin: OpenProjectBinding | null, personal: boolean): Promise<MachineRead> {
  const result: MachineRead = { accounts: {}, keys: {}, failed: false };
  const instances = pinnedProviderInstances(pin);
  const credentials = window.ade?.apiCredentials;
  // This computer's keys are in the desktop's own store, which a local pin does not name.
  const keyPin = pin?.kind === "local" ? null : pin;
  const attempt = async (read: () => Promise<void>) => {
    try {
      await read();
    } catch {
      result.failed = true;
    }
  };
  await Promise.all([
    ...(personal && isAdeAvailable(window.ade?.ai?.opencodeAccounts) ? [attempt(async () => {
      const { accounts } = await window.ade.ai.opencodeAccounts({}, pin);
      if (!Array.isArray(accounts)) throw new Error("OpenCode account list unavailable");
      result.openCode = accounts.filter(row => row.kind === "subscription" || row.kind === "cloud");
    })] : []),
    ...(instances && isAdeAvailable(instances.list) ? ACCOUNT_PROVIDERS.map((provider) => attempt(async () => {
      const rows = await instances.list({ provider });
      if (!Array.isArray(rows)) throw new Error("Account list unavailable");
      result.accounts[provider] = rows;
    })) : []),
    ...(isAdeAvailable(credentials) && isAdeAvailable(credentials?.list) ? KEY_HARNESSES.map((harness) => attempt(async () => {
      const provider = nativeKeyProvider(harness)!;
      const rows = await credentials!.list({ provider }, keyPin);
      result.keys[provider] = rows.find((row) => row.provider === provider && row.credentialId === DEFAULT_API_CREDENTIAL_ID) ?? null;
    })) : []),
  ]);
  return result;
}

function sharedRead(key: string, pin: OpenProjectBinding | null, force: boolean, personal: boolean): Promise<MachineRead> {
  const kept = reads.get(key);
  if (kept && !force && Date.now() - kept.at < FRESH_MS) return kept.answer;
  const next: SharedRead = {
    at: Date.now(),
    answer: readMachine(pin, personal)
      .catch((): MachineRead => ({ accounts: {}, keys: {}, failed: true }))
      .then(value => {
        // A forced refresh in another tile may already have replaced this
        // read. Its old result must neither publish a payer nor evict the new one.
        if (next.supersededBy) return next.supersededBy;
        if (value.failed && reads.get(key) === next) reads.delete(key);
        return value;
      }),
  };
  if (kept) kept.supersededBy = next.answer;
  reads.set(key, next);
  return next.answer;
}

function pickerAccount(row: ProviderInstance): PickerAccount {
  const localAccess = !row.signedIn && (row.apiKeyLogin || row.environmentLogin);
  return {
    id: row.id,
    label: providerAccountDisplayName(row),
    ...(localAccess ? { detail: row.apiKeyLogin ? "Local API key" : "Environment login" }
      : row.account?.plan ? { detail: row.account.plan } : {}),
    ...(row.isDefault ? { isDefault: true } : {}),
    signedIn: Boolean(row.signedIn || localAccess) && row.loginBroken !== true,
  };
}

/** One key as this computer holds it. A key kept outside DAEX can't be named by a launch. */
function pickerKey(row: ApiCredentialSummary | null): PickerNativeKey {
  if (!row || row.source !== "store" || row.baseUrl) return { status: "absent" };
  return {
    status: row.rejectedAt ? "rejected" : "manual",
    ...(row.label ? { label: row.label } : {}),
    ...(row.maskedTail ? { maskedTail: row.maskedTail } : {}),
    ...(row.keyVersion ? { keyVersion: row.keyVersion } : {}),
  };
}

export type LaunchConnections = {
  /** `ModelPicker`'s `connections`. Undefined where the picker keeps its old form. */
  picker: ModelPickerConnections | undefined;
  /** This place's accounts or keys are not all read yet. */
  reading: boolean;
  refresh: () => void;
};

export type CloudLaunchKeys = Record<KeyHarness, CloudKeyStatus> & { versions?: Partial<Record<KeyHarness, string>> };

/**
 * Every account and key that a draft or chat can pay with in one place, for
 * the model picker and for the check before a send.
 */
export function useLaunchConnections({
  enabled, machineKey, pin, mode, active, existingChat = false, cloudKeys, readsMachine = true,
}: {
  enabled: boolean;
  /** Account machine key, or `DAEX_CLOUD_WHERE_KEY`. Null while it is not known. */
  machineKey: string | null;
  /** The computer whose accounts and keys these are. */
  pin: OpenProjectBinding | null;
  mode: "chat" | "cli";
  active: PickerActiveConnection | null;
  existingChat?: boolean;
  /** The account's DAEX Cloud keys. Required when `machineKey` is DAEX Cloud. */
  cloudKeys?: CloudLaunchKeys;
  /** False for a computer that rests or that this draft still has to create: nothing here may wake it. */
  readsMachine?: boolean;
}): LaunchConnections {
  const { preferences, connections, loading, loaded, error, refresh: refreshPreferences } = useConnectionPreferences();
  const owner = useAccountScope();
  // Mentions can open without the picker, even on a local computer. Only
  // prefetch for saved Console keys. The picker also loads the missing plans.
  const { catalog, loading: listing, error: listingError } = useCloudModelCatalog(
    Boolean(enabled && owner && machineKey && connections.some(row => row.openCodeConsole)),
  );
  const consoleModels = useMemo(() => listedConsoleModels(listing || listingError ? null : catalog),
    [catalog, listing, listingError]);
  const waiting = Boolean(owner) && !loaded && !error;
  const streamerMode = useStreamerMode();
  const cloud = machineKey === DAEX_CLOUD_WHERE_KEY;
  const targetId = enabled && readsMachine && pin?.kind === "remote" ? pin.targetId : null;
  const remoteRoutes = useRemoteConnectionRoutes(targetId);
  // Saved Cloud choices have no live host to ask. A disconnected remote
  // computer, on the other hand, needs a fresh handshake before a pick.
  const supportsConnectionRoutes = pin?.kind !== "remote" || (cloud && !readsMachine) ? true : remoteRoutes;
  const generation = accountScopeGeneration();
  const readKey = enabled && readsMachine && machineKey
    ? JSON.stringify([generation, machineKey, pin?.key]) : null;
  const [read, setRead] = useState<{ key: string; value: MachineRead } | null>(null);
  const target = useRef({ readKey, pin });
  target.current = { readKey, pin };
  const latest = useRef(0);
  const load = useCallback((force: boolean) => {
    if (!readKey || target.current.readKey !== readKey) return;
    const stamp = accountReadStamp();
    if (stamp.generation !== generation) return;
    const request = ++latest.current;
    void sharedRead(readKey, target.current.pin, force, !cloud).then((value) => {
      if (request === latest.current && target.current.readKey === readKey && isAccountReadCurrent(stamp)) {
        setRead({ key: readKey, value });
      }
    });
  }, [cloud, generation, readKey]);
  useEffect(() => {
    // A closed CLI menu can disable the reader. Do not revive its old
    // accounts while a new read for the same computer is still pending.
    setRead(previous => previous?.key === readKey ? previous : null);
    if (!readKey) return undefined;
    load(false);
    const onFocus = () => load(false);
    const again = () => load(true);
    window.addEventListener("focus", onFocus);
    const offs = ACCOUNT_PROVIDERS.map((provider) => subscribeProviderAccounts(target.current.pin, provider, again));
    const offLogins = window.ade?.providerLogins?.onChanged?.(again);
    return () => {
      latest.current++;
      window.removeEventListener("focus", onFocus);
      for (const off of offs) off();
      offLogins?.();
    };
  }, [load, readKey]);

  const machine = read && read.key === readKey ? read.value : null;
  const cloudKeysKey = JSON.stringify(cloudKeys
    ? [cloudKeys.claude, cloudKeys.codex, cloudKeys.antigravity, cloudKeys.versions] : null);
  const cloudKeysRef = useRef(cloudKeys);
  cloudKeysRef.current = cloudKeys;
  const activeKey = JSON.stringify(active);
  const activeRef = useRef(active);
  activeRef.current = active;

  const picker = useMemo<ModelPickerConnections | undefined>(() => {
    if (!enabled || !machineKey) return undefined;
    const accounts: Partial<Record<ConnectionHarness, readonly PickerAccount[]>> = {
      antigravity: [{ id: "google", label: "Google" }],
      copilot: [{ id: "github", label: "GitHub" }],
      opencode: !cloud ? machine?.openCode?.map((row, index) => ({
        id: row.id, source: row.providerId, isDefault: row.active,
        label: streamerMode ? `Account ${index + 1}` : row.label || row.providerId,
        signedIn: row.active && (row.kind !== "cloud" || row.cloud?.readiness.state === "ready"),
      })) : undefined,
    };
    for (const provider of ACCOUNT_PROVIDERS) {
      const rows = machine?.accounts[provider];
      // A new DAEX Cloud computer has one sign-in for each provider, the account's own.
      if (cloud && !readsMachine) accounts[provider] = [{ id: provider, label: provider === "claude" ? "Claude" : "ChatGPT", isDefault: true }];
      // A copy of another account's login is not one more choice.
      else if (rows) {
        accounts[provider] = rows
          .filter((row) => !row.sameLoginAs && (row.signedIn || row.loginBroken || row.apiKeyLogin || row.environmentLogin))
          .map((row, index) => (streamerMode ? { ...pickerAccount(row), label: `Account ${index + 1}` } : pickerAccount(row)));
      }
    }
    const nativeKeys: Partial<Record<NativeKeyProvider, PickerNativeKey>> = {};
    for (const harness of KEY_HARNESSES) {
      const provider = nativeKeyProvider(harness)!;
      const keys = cloudKeysRef.current;
      if (cloud) {
        const keyVersion = keys?.versions?.[harness];
        nativeKeys[provider] = { status: keys?.[harness] ?? "unknown", ...(keyVersion ? { keyVersion } : {}) };
      } else if (machine) {
        const row = machine.keys[provider];
        nativeKeys[provider] = row === undefined ? { status: "unknown" } : pickerKey(row);
      }
    }
    const choices = buildPickerConnections({
      machineKey, mode, preferences, connections, accounts, nativeKeys, active: activeRef.current, existingChat,
      waiting, supportsConnectionRoutes,
      ...(waiting || (loading && !loaded) ? { loading: true } : {}),
      ...(error ? { error } : {}),
    });
    choices.consoleModels = consoleModels;
    if (readKey && !cloud && !machine?.openCode && isAdeAvailable(window.ade?.ai?.opencodeAccounts)) {
      choices.openCodeAccountBlock = machine
        ? { kind: "missing", reason: "Couldn’t read OpenCode accounts. Try again." }
        : { kind: "checking", reason: "Checking OpenCode accounts…" };
    }
    // Neither flag is a preferences error. API connections and each list
    // that did answer remain usable, including during a machine-only retry.
    if (readKey && !machine) return { ...choices, machineRead: { status: "pending" } };
    if (machine?.failed) return { ...choices, machineRead: { status: "partial", retry: () => load(false) } };
    return choices;
    // The two keys stand for `cloudKeys` and `active`, which are new objects on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, cloud, cloudKeysKey, connections, consoleModels, enabled, error, existingChat, load, loaded, loading, machine, machineKey, mode, preferences, readKey, readsMachine, streamerMode, supportsConnectionRoutes, waiting]);

  const refresh = useCallback(() => {
    refreshPreferences();
    load(true);
  }, [load, refreshPreferences]);
  return { picker, reading: (enabled && waiting) || (Boolean(readKey) && !machine), refresh };
}
