import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { OpenCodeAccount } from "../../shared/types/config";
import type { AdeAccountMachine, OpenProjectBinding } from "../../shared/types";
import type { ConnectionHarness } from "../../shared/connectionPreferences";
import {
  DEFAULT_API_CREDENTIAL_ID,
  nativeKeyProvider,
  type AccountProviderKeySummary,
  type ApiCredentialSummary,
  type NativeKeyProvider,
} from "../../shared/types/apiCredentials";
import { providerAccountDisplayName, type ProviderInstance, type ProviderInstanceProvider } from "../../shared/types/providerInstances";
import { isUnsupportedAdeActionError } from "../../shared/codedError";
import { DAEX_CLOUD_WHERE_KEY } from "../../shared/whereScope";
import {
  buildPickerConnections,
  listedConsoleModels,
  type ModelPickerConnections,
  type PickerAccount,
  type PickerActiveConnection,
  type PickerKeptSeparateState,
  type PickerNativeKey,
} from "../components/shared/ModelPicker/pickerConnections";
import { pinnedProviderInstances, subscribeProviderAccounts } from "../components/settings/providers/accounts/useProviderInstances";
import {
  accountMachinesGeneration,
  freshAccountMachinesNow,
  fetchAccountMachines,
  onAccountMachinesInvalidated,
  onAccountMachinesRead,
} from "../lib/account";
import { signedOutOfAccount } from "../components/settings/providers/keys/useAccountProviderKeys";
import { isAdeAvailable } from "../lib/adeAvailability";
import { PLAN_PROVIDERS } from "../../shared/providerPlans";
import { refreshProviderPlans, useProviderPlans } from "../lib/providerPlanSwitch";
import type { CloudKeyStatus } from "../lib/readCloudKeys";
import { useStreamerMode } from "../lib/streamerMode";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { accountReadStamp, accountScopeGeneration, isAccountReadCurrent, useAccountScope } from "../state/accountScopedStorage";
import { useCloudModelCatalog } from "../state/cloudModelCatalog";
import { useRemoteConnectionRoutes } from "../state/projectMachines";
import { useConnectionPreferences } from "./useConnectionPreferences";

const ACCOUNT_PROVIDERS = ["claude", "codex"] as const satisfies readonly ProviderInstanceProvider[];
const KEY_HARNESSES = ["claude", "codex", "antigravity"] as const;
const LOCAL_KEY_HARNESSES = ["claude", "codex", "antigravity", "grok"] as const;
type KeyHarness = typeof KEY_HARNESSES[number];
/** Several tiles on one computer share a read this fresh. */
const FRESH_MS = 10_000;
/**
 * Max grace window to keep an already-verified `keptSeparate` read while
 * revalidating in the background after the 15s `accountMachines` TTL expires.
 * Past this age (e.g. a window left open for hours), fall back to `"loading"`
 * so a stale read cannot bypass a `keptSeparate` change made on another device.
 */
const MAX_KEPT_SEPARATE_STALE_MS = 120_000;

type MachineRead = {
  openCode?: OpenCodeAccount[];
  accounts: Partial<Record<ProviderInstanceProvider, ProviderInstance[]>>;
  keys: Partial<Record<NativeKeyProvider, ApiCredentialSummary | null>>;
  /**
   * Account keys, read only when this computer's store has none. A key scoped
   * off this computer is missing from the store, not from the account.
   * `null` means that account read failed.
   */
  accountKeys?: AccountProviderKeySummary[] | null;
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
    ...(isAdeAvailable(credentials) && isAdeAvailable(credentials?.list) ? LOCAL_KEY_HARNESSES.map((harness) => attempt(async () => {
      const provider = nativeKeyProvider(harness)!;
      const rows = await credentials!.list({ provider }, keyPin);
      result.keys[provider] = rows.find((row) => row.provider === provider && row.credentialId === DEFAULT_API_CREDENTIAL_ID) ?? null;
    })) : []),
  ]);
  const missingHere = KEY_HARNESSES.some((harness) => {
    const provider = nativeKeyProvider(harness)!;
    const row = result.keys[provider];
    // A failed local read stays unknown. An environment key is not the account key.
    return row !== undefined && pickerKey(row).status === "absent";
  });
  if (missingHere && isAdeAvailable(credentials?.listAccount)) {
    try {
      const rows = await credentials!.listAccount(keyPin);
      result.accountKeys = Array.isArray(rows) ? rows : null;
      if (result.accountKeys === null) result.failed = true;
    } catch (error) {
      // Signed out, or a computer too old to share keys: its own store is all there is.
      if (!isUnsupportedAdeActionError(error) && !signedOutOfAccount(error)) {
        result.accountKeys = null;
        result.failed = true;
      }
    }
  }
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
    ...(localAccess && !row.cloudToken ? { detail: row.apiKeyLogin ? "Local API key" : "Environment login" }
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

/**
 * The store drops a key this computer is not allowed to use. The account list
 * still has it, so the picker can offer Allow instead of Add.
 */
function computerNativeKey(
  row: ApiCredentialSummary | null | undefined,
  provider: NativeKeyProvider,
  accountKeys: AccountProviderKeySummary[] | null | undefined,
): PickerNativeKey {
  if (row === undefined) return { status: "unknown" };
  const local = pickerKey(row);
  if (local.status !== "absent") return local;
  if (accountKeys === undefined) return local;
  if (accountKeys === null) return { status: "unknown" };
  const account = accountKeys.find((entry) => entry.provider === provider);
  if (!account) return { status: "absent" };
  if (account.settingsIssue) return { status: "unknown" };
  if (!account.availableHere) return { status: "elsewhere" };
  // The account says the key is here, but this computer's store does not have it yet.
  return { status: "unknown" };
}

type AccountMachinesRead = {
  generation: number;
  status: "loading" | "ok" | "failed";
  machineKey: string;
  machines: readonly AdeAccountMachine[];
  fetchedAtMs: number | null;
  revalidating?: boolean;
};

function isWithinKeptSeparateStaleGrace(read: AccountMachinesRead | null, nowMs = Date.now()): boolean {
  return read?.status === "ok"
    && read.fetchedAtMs !== null
    && nowMs - read.fetchedAtMs <= MAX_KEPT_SEPARATE_STALE_MS;
}

export type LaunchConnections = {
  /** `ModelPicker`'s `connections`. Undefined where the picker keeps its old form. */
  picker: ModelPickerConnections | undefined;
  /** This place's accounts or keys are not all read yet. */
  reading: boolean;
  /** Verified xAI key version for Grok Build (kept independent of multi-account preferences). */
  grokKeyVersion: string | null;
  /** Summary of the xAI API key on this target for single-provider Grok Build billing control. */
  grokKey: { status: "available" | "rejected" | "unavailable"; version: string | null; tail: string | null };
  refresh: () => void;
};

export type CloudLaunchKeys = Record<KeyHarness, CloudKeyStatus> & { grok?: CloudKeyStatus; versions?: Partial<Record<KeyHarness | "grok", string>> };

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
  const {
    preferences, connections, nativeKeys: nativeKeySources, loading, loaded, error, refresh: refreshPreferences,
  } = useConnectionPreferences();
  const owner = useAccountScope();
  const plans = useProviderPlans();
  const hasConsoleKey = connections.some(row => row.openCodeConsole);
  // Mentions can open without the picker, even on a local computer. Only
  // prefetch for saved Console keys. The picker also loads the missing plans.
  const { catalog, loading: listing, error: listingError, retry: retryConsoleCatalog } = useCloudModelCatalog(
    Boolean(enabled && owner && machineKey && hasConsoleKey),
  );
  const consoleModels = useMemo(() => listedConsoleModels(listing || listingError ? null : catalog),
    [catalog, listing, listingError]);
  const waiting = Boolean(owner) && !loaded && !error;
  const streamerMode = useStreamerMode();
  const cloud = machineKey === DAEX_CLOUD_WHERE_KEY;
  const needsKeptSeparate = Boolean(enabled && owner && machineKey && !cloud);
  const generation = accountScopeGeneration();
  const machinesGen = accountMachinesGeneration();
  const [accountMachines, setAccountMachines] = useState<AccountMachinesRead | null>(null);
  const machineMetaRequest = useRef(0);
  const cancelMachineMeta = useCallback(() => { machineMetaRequest.current++; }, []);
  const loadAccountMachines = useCallback((force: boolean) => {
    if (!needsKeptSeparate || !machineKey) return;
    const stamp = accountReadStamp();
    if (!stamp.scope || stamp.generation !== generation) return;
    const startedFor = accountMachinesGeneration();
    const request = ++machineMetaRequest.current;
    const cached = freshAccountMachinesNow();
    if (!force && cached?.some(entry => entry.machineKey.trim() === machineKey)) {
      const nowMs = Date.now();
      setAccountMachines((current) => (
        current?.generation === startedFor && current.machineKey === machineKey
        && current.status === "ok" && current.machines === cached
          ? current
          : { generation: startedFor, machineKey, status: "ok", machines: cached, fetchedAtMs: nowMs }
      ));
      return;
    }
    // A warm list can predate a newly added computer. A failed fetch must not
    // reuse cached metadata to authorize a key after a forced retry or expiry.
    // On background revalidation after the 15s cache expires (`!force`), keep
    // a recently verified `"ok"` read for the same generation + machineKey
    // stale-while-revalidate up to `MAX_KEPT_SEPARATE_STALE_MS` so sends don't
    // flash "Checking whether this computer is kept separate…" mid-send, while
    // falling back to `"loading"` past the grace cap.
    const nowMs = Date.now();
    setAccountMachines((current) => (
      !force
      && current?.generation === startedFor
      && current.machineKey === machineKey
      && isWithinKeptSeparateStaleGrace(current, nowMs)
      && current.machines.some((entry) => entry.machineKey.trim() === machineKey)
        ? (current.revalidating ? current : { ...current, revalidating: true })
        : { generation: startedFor, machineKey, status: "loading", machines: [], fetchedAtMs: null }
    ));
    void fetchAccountMachines({ force: force || cached !== null, noStaleFallback: true }).catch(() => null).then(result => {
      if (request !== machineMetaRequest.current || !isAccountReadCurrent(stamp) || startedFor !== accountMachinesGeneration()) return;
      const current = result?.state === "ok" ? freshAccountMachinesNow() : null;
      setAccountMachines({
        generation: startedFor,
        machineKey,
        status: current ? "ok" : "failed",
        machines: current ?? [],
        fetchedAtMs: current ? Date.now() : null,
      });
    });
  }, [generation, machineKey, needsKeptSeparate]);
  useEffect(() => {
    if (!needsKeptSeparate || !machineKey) return undefined;
    const unsubMachines = onAccountMachinesRead((machines) => {
      cancelMachineMeta();
      setAccountMachines({
        generation: accountMachinesGeneration(),
        machineKey,
        status: "ok",
        machines,
        fetchedAtMs: Date.now(),
      });
    });
    const unsubInvalidated = onAccountMachinesInvalidated(() => {
      cancelMachineMeta();
      loadAccountMachines(true);
    });
    const onFocus = () => loadAccountMachines(false);
    window.addEventListener("focus", onFocus);
    loadAccountMachines(false);
    return () => {
      cancelMachineMeta();
      window.removeEventListener("focus", onFocus);
      unsubInvalidated();
      unsubMachines();
    };
  }, [cancelMachineMeta, loadAccountMachines, machineKey, needsKeptSeparate]);
  const retryKeptSeparate = useCallback(() => loadAccountMachines(true), [loadAccountMachines]);
  const currentAccountMachines = accountMachines?.generation === machinesGen && accountMachines.machineKey === machineKey
    ? accountMachines : null;
  const freshMachines = needsKeptSeparate ? freshAccountMachinesNow() : null;
  const staleGraceOk = isWithinKeptSeparateStaleGrace(currentAccountMachines);
  const expiredOk = needsKeptSeparate && currentAccountMachines?.status === "ok" && freshMachines === null;
  useEffect(() => {
    if (expiredOk && !currentAccountMachines?.revalidating) loadAccountMachines(false);
  }, [currentAccountMachines?.revalidating, expiredOk, loadAccountMachines]);
  // Never trust a failed forced retry, a different account/machine generation,
  // or an `"ok"` read past `MAX_KEPT_SEPARATE_STALE_MS`. Keep a recently
  // verified `"ok"` read for this generation + machineKey while revalidating
  // in the background after the 15s cache expires.
  const knownMachines = !needsKeptSeparate
    ? null
    : currentAccountMachines?.status === "loading" || currentAccountMachines?.status === "failed"
      ? null
      : freshMachines ?? (staleGraceOk ? currentAccountMachines!.machines : null);
  const matchedMachine = needsKeptSeparate && machineKey && knownMachines
    ? knownMachines.find((entry) => entry.machineKey.trim() === machineKey)
    : undefined;
  const keptSeparate: PickerKeptSeparateState = !needsKeptSeparate
    ? false
    : matchedMachine
      ? matchedMachine.keptSeparate === true
      : !currentAccountMachines || currentAccountMachines.status === "loading" || expiredOk ? "loading" : "unknown";
  const targetId = enabled && readsMachine && pin?.kind === "remote" ? pin.targetId : null;
  const remoteRoutes = useRemoteConnectionRoutes(targetId);
  // Saved Cloud choices have no live host to ask. A disconnected remote
  // computer, on the other hand, needs a fresh handshake before a pick.
  const supportsConnectionRoutes = pin?.kind !== "remote" || (cloud && !readsMachine) ? true : remoteRoutes;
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
      // A new DAEX Cloud computer has one sign-in for each provider, the account's own, and the accounts added to it (`providerPlans.ts`).
      if (cloud && !readsMachine) {
        const plan = plans[provider];
        const name = plan.enabled && plan.name ? (streamerMode ? "Account 1" : plan.name) : null;
        accounts[provider] = [
          { id: provider, label: name ?? (provider === "claude" ? "Claude" : "ChatGPT"), isDefault: true, ...(plan.enabled && plan.needsSignIn ? { signedIn: false } : {}) },
          ...(plan.enabled ? plan.accounts.map((row, index) => ({
            id: row.id, label: streamerMode ? `Account ${index + 2}` : row.name, ...(row.needsSignIn ? { signedIn: false } : {}),
          })) : []),
        ];
      }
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
        nativeKeys[provider] = computerNativeKey(machine.keys[provider], provider, machine.accountKeys);
      }
    }
    const choices = buildPickerConnections({
      machineKey, keptSeparate, ...(needsKeptSeparate ? { retryKeptSeparate } : {}),
      mode, preferences, connections, nativeKeySources, accounts, nativeKeys, active: activeRef.current, existingChat,
      waiting, supportsConnectionRoutes, plansInChat: PLAN_PROVIDERS.filter((provider) => plans[provider].enabled),
      ...(waiting || (loading && !loaded) ? { loading: true } : {}),
      ...(error ? { error } : {}),
    });
    choices.consoleModels = consoleModels;
    if (hasConsoleKey) {
      if (listing) choices.consoleCatalog = { status: "loading" };
      else if (listingError) choices.consoleCatalog = { status: "error", reason: listingError, retry: retryConsoleCatalog };
    }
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
  }, [activeKey, cloud, plans, cloudKeysKey, connections, consoleModels, enabled, error, existingChat, hasConsoleKey, keptSeparate, listing, listingError, load, loaded, loading, machine, machineKey, mode, nativeKeySources, needsKeptSeparate, preferences, readKey, readsMachine, retryConsoleCatalog, retryKeptSeparate, streamerMode, supportsConnectionRoutes, waiting]);

  const refresh = useCallback(() => {
    refreshPreferences();
    load(true);
    if (cloud || !plans.claude.known || !plans.codex.known) void refreshProviderPlans().catch(() => undefined);
    if (needsKeptSeparate) loadAccountMachines(true);
    if (hasConsoleKey && (listingError || !catalog)) retryConsoleCatalog();
  }, [catalog, cloud, hasConsoleKey, listingError, load, loadAccountMachines, needsKeptSeparate, plans.claude.known, plans.codex.known, refreshPreferences, retryConsoleCatalog]);
  const grokKey = useMemo<LaunchConnections["grokKey"]>(() => {
    if (!enabled) return { status: "unavailable", version: null, tail: null };
    if (cloud) {
      const status = cloudKeys?.grok;
      if (status === "rejected") return { status: "rejected", version: null, tail: null };
      if ((status === "saved" || status === "manual") && cloudKeys?.versions?.grok) {
        return { status: "available", version: cloudKeys.versions.grok, tail: null };
      }
      return { status: "unavailable", version: null, tail: null };
    }
    const row = machine?.keys.xai;
    if (!row || row.source !== "store" || row.baseUrl) return { status: "unavailable", version: null, tail: null };
    if (row.rejectedAt) return { status: "rejected", version: null, tail: row.maskedTail ?? null };
    if (row.keyVersion) return { status: "available", version: row.keyVersion, tail: row.maskedTail ?? null };
    return { status: "unavailable", version: null, tail: row.maskedTail ?? null };
  }, [cloud, cloudKeys?.grok, cloudKeys?.versions?.grok, enabled, machine]);
  const grokKeyVersion = grokKey.status === "available" ? grokKey.version : null;

  return { picker, reading: (enabled && waiting) || (Boolean(readKey) && !machine), grokKeyVersion, grokKey, refresh };
}
