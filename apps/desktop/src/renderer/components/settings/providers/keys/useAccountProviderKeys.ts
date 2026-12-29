/**
 * The one API key Claude Code, Codex or Antigravity can use, as a provider's
 * page shows it: the account's key with the computers it is for, or a key that
 * only the page's computer holds, plus the keys that computer's environment
 * supplies (read-only).
 *
 * `place` says what the page is about: a computer, one of DAEX Cloud's
 * computers, or DAEX Cloud as a whole. Reads go through `pin`, the computer
 * that answers. For DAEX Cloud as a whole that is any computer of the
 * person's that is online, because the key belongs to the account.
 *
 * An older host, or a computer that is signed out of the account, has no
 * account keys. Its key stays on that computer (`sharing` false).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../../../shared/types";
import type { CloudSignInId } from "../../../../../shared/cloudSignIns";
import {
  DEFAULT_API_CREDENTIAL_ID,
  type AccountProviderKeySummary,
  type ApiCredentialRemoveArgs,
  type ApiCredentialSummary,
  type NativeKeyProvider,
  type ProviderKeyTestResult,
} from "../../../../../shared/types/apiCredentials";
import { isUnsupportedAdeActionError, parseCodedErrorMessage } from "../../../../../shared/codedError";
import {
  DAEX_CLOUD_WHERE_KEY,
  formatWhereLabel,
  type WhereMachineOption,
  type WhereScope,
} from "../../../../../shared/whereScope";
import { isAdeUnavailableError } from "../../../../lib/adeAvailability";
import { accountReadStamp, accountScopedKey, isAccountReadCurrent, onAccountScopeChange } from "../../../../state/accountScopedStorage";
import { BRAND } from "../../../../../shared/brand";
import { captureError } from "../../../../../shared/sentry/capture";
import { providerActionMessage } from "../providerErrorMessage";
import type { MachineFirstSettingsProvider } from "../providerPageModel";

type NativeKeySpec = {
  store: NativeKeyProvider;
  /** What the key is called where the person makes it. */
  name: string;
  url: string;
  /** The label the host gives a key that was saved with none. */
  hostLabel: string;
  /** DAEX Cloud's own store for this key, from before keys had a list of computers. */
  cloudId: Extract<CloudSignInId, "codex" | "antigravity" | "copilot"> | null;
};

export const NATIVE_KEYS: Record<MachineFirstSettingsProvider, NativeKeySpec> = {
  claude: { store: "anthropic", name: "Anthropic API key", url: "https://console.anthropic.com/settings/keys", hostLabel: "Claude Code", cloudId: null },
  codex: { store: "openai", name: "OpenAI API key", url: "https://platform.openai.com/api-keys", hostLabel: "Codex", cloudId: "codex" },
  antigravity: { store: "antigravity-gemini", name: "Gemini API key", url: "https://aistudio.google.com/apikey", hostLabel: "Antigravity", cloudId: "antigravity" },
  copilot: { store: "copilot", name: "Copilot token", url: "https://github.com/settings/personal-access-tokens/new", hostLabel: "GitHub Copilot", cloudId: "copilot" },
};

export const ONLY_CLOUD: WhereScope = { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] };

/** `where` with one more computer. An "except" list that ends up empty is every computer. */
export function whereWith(where: WhereScope, key: string): WhereScope {
  if (where.mode === "only") return where.machines.includes(key) ? where : { mode: "only", machines: [...where.machines, key] };
  if (where.mode === "everywhere") return where;
  const machines = where.machines.filter((entry) => entry !== key);
  return machines.length ? { mode: "except", machines } : { mode: "everywhere", machines: [] };
}

/** The scope badge: two computers by name, more as a count. */
export function keyWhereLabel(where: WhereScope, machines: readonly WhereMachineOption[]): string {
  const names = where.machines.map((key) => machines.find((entry) => entry.key === key)?.name ?? null);
  return where.mode === "only" && names.length === 2 && names.every(Boolean)
    ? names.join(" + ")
    : formatWhereLabel(where, machines);
}

export function sameWhere(a: WhereScope, b: WhereScope): boolean {
  return a.mode === b.mode && a.machines.length === b.machines.length && a.machines.every((key) => b.machines.includes(key));
}

/** The place a page's key actions are about. */
export type KeyPlace = {
  /** `cloud`: DAEX Cloud as a whole. `cloud-computer`: one of its computers. */
  kind: "computer" | "cloud-computer" | "cloud";
  /** The place in a list of computers; null while unknown. */
  whereKey: string | null;
};

export const CLOUD_COMPUTER_PLACE: KeyPlace = { kind: "cloud-computer", whereKey: DAEX_CLOUD_WHERE_KEY };

/** DAEX Cloud as a whole. */
export const WHOLE_CLOUD_PLACE: KeyPlace = { kind: "cloud", whereKey: DAEX_CLOUD_WHERE_KEY };

const KeyPlaceContext = createContext<KeyPlace>({ kind: "computer", whereKey: null });
export const KeyPlaceProvider = KeyPlaceContext.Provider;
export const useKeyPlace = (): KeyPlace => useContext(KeyPlaceContext);

export type SavedProviderKey = {
  label: string;
  maskedTail: string | null;
  /** The computers the key is for; null when only this computer holds it. */
  where: WhereScope | null;
  /** The place has it now. */
  here: boolean;
  /** Set for a key that goes to its own endpoint: it can't be the one new chats use. */
  endpoint: string | null;
  /** The account holds a key: a delete reaches every computer that uses it. */
  onAccount: boolean;
  /** Set when this computer uses its own key and the account holds another one: the computers that one is for. */
  otherKeyWhere: WhereScope | null;
  /** New chats start on it by themselves when no subscription is signed in. Off: only when a person picks it. */
  useWhenSignedOut: boolean;
  /** When the provider refused the key. No chat starts on it until a test passes or it is replaced. */
  rejectedAt: string | null;
  rejectedReason: string | null;
  /** The computer that answers for this place holds the key, so it can test it. */
  testable: boolean;
};

export type ProviderKeyDraft = { key: string; label: string; where: WhereScope; useWhenSignedOut: boolean };

const REJECTED_TEXT = "The provider rejected this API key.";

/** Why the provider refused the key, in a sentence. A host may store only the provider's error code. */
export function rejectionText(reason: string | null | undefined): string {
  const text = reason?.trim() ?? "";
  return /\s/.test(text) ? text : REJECTED_TEXT;
}

/** Whether the place has the key an account summary describes. The answer is the host's own, never worked out from the list of computers. */
export function savedKeyIsHere(place: KeyPlace, saved: Pick<AccountProviderKeySummary, "availableHere" | "availableOnCloud">): boolean {
  return place.kind === "cloud" ? saved.availableOnCloud : saved.availableHere;
}

function keySettings(row: Partial<Pick<AccountProviderKeySummary, "useWhenSignedOut" | "rejectedAt" | "rejectedReason">> | null) {
  return { useWhenSignedOut: row?.useWhenSignedOut !== false, rejectedAt: row?.rejectedAt ?? null, rejectedReason: row?.rejectedReason ?? null };
}

/** An older host accepts the setting, saves nothing and answers without it. */
function requireAutomaticUse(saved: AccountProviderKeySummary, wanted: boolean | undefined): AccountProviderKeySummary {
  if (wanted === false && saved.useWhenSignedOut !== false) {
    throw new Error(`The key is saved, but new chats can still use it by themselves. Update ${BRAND.NAME} on the computer that saved it, then turn this off again.`);
  }
  return { ...saved, ...keySettings(saved) };
}

const changeListeners = new Set<() => void>();

/** Every open view of a key reads it again (the key is the account's, so it can show in several). */
export function announceProviderKeys(): void {
  for (const listener of changeListeners) listener();
}

const pause = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

function signedOutOfAccount(error: unknown): boolean {
  return /^Sign in to your account\b/i.test(parseCodedErrorMessage(error).message);
}

/** Reports a failed step the person is not told about. An older host, a window without the action, or a computer signed out of the account is no failure. */
function reportKeyFailure(step: "legacy_cloud_cleanup" | "delete_confirmation", provider: NativeKeyProvider, error: unknown): void {
  if (isUnsupportedAdeActionError(error) || isAdeUnavailableError(error) || signedOutOfAccount(error)) return;
  captureError(error, {
    level: "warning",
    handled: true,
    tags: { area: "provider_keys", step, provider },
    fingerprint: ["provider-keys", step],
  });
}

/** Deletes a key on the computer behind `pin`. Some hosts answer that nothing was deleted instead of failing. */
async function removeKeyOn(args: ApiCredentialRemoveArgs, name: string, pin: OpenProjectBinding | null): Promise<void> {
  const answer = await window.ade.apiCredentials.remove(args, pin);
  // An older host answers nothing: the account's list says whether the key is gone.
  if (answer?.removed === false) throw new Error(`${name} was not deleted. Try again.`);
}

/** Whether DAEX Cloud's own store has the key; null when it could not be read here. */
async function readLegacyCloudKey(id: NativeKeySpec["cloudId"]): Promise<boolean | null> {
  if (!id) return null;
  if (window.ade?.cloudLaunches?.signIns) {
    const answer = await window.ade.cloudLaunches.signIns();
    return answer.unknown ? null : answer.signIns.some((entry) => entry.id === id && entry.saved);
  }
  const answer = await window.ade?.cloud?.cloudSignInStatus?.();
  return !answer || answer.unknown ? null : answer.saved.some((entry) => entry.id === id && entry.saved);
}

async function removeLegacyCloudKey(id: NonNullable<NativeKeySpec["cloudId"]>): Promise<void> {
  if (window.ade?.cloudLaunches?.removeSignIn) await window.ade.cloudLaunches.removeSignIn(id);
  else await window.ade?.cloud?.cloudSignInRemove?.(id);
}

type Read = {
  account: AccountProviderKeySummary | null;
  local: ApiCredentialSummary[];
  legacyCloud: boolean;
  sharing: boolean;
  /** No computer answered; only DAEX Cloud's own store can take a key from here. */
  cloudOnly: boolean;
};

export type ProviderKeyState = {
  provider: MachineFirstSettingsProvider;
  spec: NativeKeySpec;
  place: KeyPlace;
  pin: OpenProjectBinding | null;
  /** The key a page shows as a card, here or not. Null when there is none. */
  saved: SavedProviderKey | null;
  /** More keys this computer holds (a second key, one with its own endpoint). */
  extra: ApiCredentialSummary[];
  /** Keys this computer's environment or config supplies. Read-only. */
  environment: ApiCredentialSummary[];
  /** The key can go to other computers. */
  sharing: boolean;
  cloudOnly: boolean;
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** Answers with the key as the host saved it, so a caller can see whether its own computer has it. */
  save: (draft: ProviderKeyDraft) => Promise<AccountProviderKeySummary>;
  /** Without `useWhenSignedOut` the key keeps that setting. */
  setWhere: (where: WhereScope, useWhenSignedOut?: boolean) => Promise<AccountProviderKeySummary>;
  remove: () => Promise<void>;
  /** Asks the provider about the saved key, then reads the key again. A failed call is an answer too. */
  testConnection: () => Promise<ProviderKeyTestResult>;
  removeExtra: (credential: ApiCredentialSummary) => Promise<void>;
};

export function useAccountProviderKeys({ provider, pin, place, enabled = true, known = null }: {
  provider: MachineFirstSettingsProvider;
  /** Null for this computer: its keys are read through desktop IPC. */
  pin: OpenProjectBinding | null;
  place: KeyPlace;
  enabled?: boolean;
  /** The account's key as the caller last read it. Stands in only while this computer's own read has failed. */
  known?: AccountProviderKeySummary | null;
}): ProviderKeyState {
  const spec = NATIVE_KEYS[provider];
  const { kind, whereKey } = place;
  // DAEX Cloud as a whole has no key store of its own; one of its computers does.
  const wholeCloud = kind === "cloud";
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const [read, setRead] = useState<Read | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const readAll = useCallback(async (): Promise<Read> => {
    const api = window.ade?.apiCredentials;
    const to = pinRef.current;
    let account: AccountProviderKeySummary | null = null;
    let sharing = typeof api?.listAccount === "function";
    let failure: unknown = null;
    const [accountRows, localRows, legacy] = await Promise.allSettled([
      sharing ? api!.listAccount(to) : Promise.resolve([]),
      !wholeCloud && typeof api?.list === "function" ? api.list({ provider: spec.store }, to) : Promise.resolve([]),
      wholeCloud ? readLegacyCloudKey(spec.cloudId) : Promise.resolve(null),
    ]);
    if (accountRows.status === "fulfilled") account = accountRows.value?.find((row) => row.provider === spec.store) ?? null;
    else if (isUnsupportedAdeActionError(accountRows.reason) || signedOutOfAccount(accountRows.reason)) sharing = false;
    else failure = accountRows.reason;
    const legacyRead = legacy.status === "fulfilled" ? legacy.value : null;
    // With no computer to answer, DAEX Cloud's own store is the one place left.
    const cloudOnly = wholeCloud && accountRows.status === "rejected" && legacyRead !== null;
    if (failure && !cloudOnly) {
      const local = localRows.status === "fulfilled" ? localRows.value ?? [] : [];
      if (!local.length) throw failure;
    }
    return {
      account,
      local: (localRows.status === "fulfilled" ? localRows.value ?? [] : []).filter((row) => row.provider === spec.store),
      legacyCloud: legacyRead === true,
      sharing: sharing && !cloudOnly,
      cloudOnly,
    };
  }, [spec, wholeCloud]);

  const reload = useCallback(async () => {
    if (!enabled) return;
    const request = ++requestRef.current;
    const stamp = accountReadStamp();
    try {
      const next = await readAll();
      if (request !== requestRef.current || !isAccountReadCurrent(stamp)) return;
      setRead(next);
      setError(null);
    } catch (err) {
      if (request !== requestRef.current || !isAccountReadCurrent(stamp)) return;
      setError(providerActionMessage(err, `Could not read the saved ${spec.name}.`));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [enabled, readAll, spec.name]);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return undefined;
    }
    setRead(null);
    setError(null);
    setLoading(true);
    void reload();
    const again = () => void reload();
    changeListeners.add(again);
    const offLogins = window.ade?.providerLogins?.onChanged?.(again, pinRef.current);
    const offCloud = wholeCloud ? window.ade?.cloud?.onCloudSignInChanged?.(again) : undefined;
    const offAccount = onAccountScopeChange(() => {
      requestRef.current += 1;
      setRead(null);
      setError(null);
      setLoading(true);
      void reload();
    });
    return () => {
      requestRef.current += 1;
      changeListeners.delete(again);
      offLogins?.();
      offCloud?.();
      offAccount();
    };
    // Keyed on the computer, not the pin object: a rebuilt pin keeps its key.
  }, [enabled, pinKey, reload, wholeCloud]);

  const stand = !read && error ? known : null;
  const account = read ? read.account : stand;
  const localDefault = read?.local.find((row) => row.source === "store" && row.credentialId === DEFAULT_API_CREDENTIAL_ID) ?? null;
  const legacyCloud = read?.legacyCloud === true;
  const localDiffers = account?.localDiffers === true && !wholeCloud;

  const saved = useMemo<SavedProviderKey | null>(() => {
    const named = (label: string | undefined) => (!label?.trim() || label.trim() === spec.hostLabel ? spec.name : label.trim());
    // A key this computer holds for itself is its own key: the account's is for other computers, or is a different one.
    if (account && localDiffers) {
      return {
        label: named(localDefault?.label),
        maskedTail: account.localKeyHint ?? localDefault?.maskedTail ?? null,
        where: null, here: true, endpoint: localDefault?.baseUrl ?? null, onAccount: true, otherKeyWhere: account.where,
        // The account's settings are for the account's key.
        ...keySettings(localDefault), testable: !localDefault?.baseUrl,
      };
    }
    if (account && (wholeCloud || account.availableHere || !localDefault)) {
      const here = wholeCloud ? account.availableOnCloud : account.availableHere;
      return {
        label: named(account.label),
        maskedTail: account.maskedTail ?? (here ? localDefault?.maskedTail ?? null : null),
        where: account.where,
        here,
        endpoint: here ? localDefault?.baseUrl ?? null : null,
        onAccount: true,
        otherKeyWhere: null,
        ...keySettings(account),
        // For DAEX Cloud as a whole, the computer that answers may not have the key itself, or use its own different one.
        testable: account.availableHere && !account.localDiffers && !localDefault?.baseUrl,
      };
    }
    if (localDefault) {
      return {
        label: named(localDefault.label), maskedTail: localDefault.maskedTail ?? null, where: null, here: true,
        endpoint: localDefault.baseUrl ?? null, onAccount: account !== null, otherKeyWhere: account?.where ?? null,
        ...keySettings(localDefault), testable: !localDefault.baseUrl,
      };
    }
    return legacyCloud ? {
      label: spec.name, maskedTail: null, where: ONLY_CLOUD, here: true, endpoint: null, onAccount: true, otherKeyWhere: null,
      ...keySettings(null), testable: false,
    } : null;
  }, [account, legacyCloud, localDefault, localDiffers, spec, wholeCloud]);

  /** After a write: this view shows the new state before the write counts as done, then the others read it. */
  const settled = useCallback(async () => {
    // The view may be about another provider by now: a write that ends late must not read the old one into it.
    await reloadRef.current();
    announceProviderKeys();
  }, []);

  const sharing = read ? read.sharing : stand !== null;
  const cloudOnly = read?.cloudOnly === true;

  const save = useCallback(async ({ key, label, where, useWhenSignedOut }: ProviderKeyDraft) => {
    const api = window.ade?.apiCredentials;
    const name = label.trim() || spec.name;
    // What a key saved outside the account amounts to: this one place has it, and nowhere else.
    const only = (at: Pick<AccountProviderKeySummary, "where" | "availableHere" | "availableOnCloud">, automatic: boolean): AccountProviderKeySummary => ({
      provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, label: name, maskedTail: `••••${key.slice(-4)}`,
      useWhenSignedOut: automatic, rejectedAt: null, rejectedReason: null, ...at,
    });
    let saved: AccountProviderKeySummary;
    if (cloudOnly && spec.cloudId) {
      if (window.ade?.cloudLaunches?.saveSignIn) await window.ade.cloudLaunches.saveSignIn(spec.cloudId, key);
      else if (window.ade?.cloud?.cloudSignInSaveKey) await window.ade.cloud.cloudSignInSaveKey(spec.cloudId, key);
      else throw new Error("This window cannot save API keys.");
      saved = only({ where: ONLY_CLOUD, availableHere: false, availableOnCloud: true }, true);
    } else if (sharing && api?.saveAccount) {
      saved = await api.saveAccount({ provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, key, label: name, where, useWhenSignedOut }, pinRef.current);
      // The new key replaces DAEX Cloud's old copy, or it would come back once this one is deleted.
      if (legacyCloud && !account && spec.cloudId) {
        await removeLegacyCloudKey(spec.cloudId).catch((err: unknown) => reportKeyFailure("legacy_cloud_cleanup", spec.store, err));
      }
    } else {
      if (wholeCloud) throw new Error(`Sign in to ${BRAND.NAME} on an updated computer to save a key for ${BRAND.CLOUD_NAME}.`);
      if (!api?.store) throw new Error("This window cannot save API keys.");
      // Always the default slot: a second key would sit unused beside the first.
      const stored = await api.store({ provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, key, label: name }, pinRef.current);
      // This store has no such setting of its own; the host says what the key ended up with.
      const automatic = (stored ?? localDefault)?.useWhenSignedOut !== false;
      saved = only({
        // One cloud computer is not all of DAEX Cloud.
        where: { mode: "only", machines: kind === "computer" && whereKey ? [whereKey] : [] }, availableHere: true, availableOnCloud: false,
      }, automatic);
      await settled();
      return saved;
    }
    await settled();
    return requireAutomaticUse(saved, cloudOnly ? undefined : useWhenSignedOut);
  }, [account, cloudOnly, kind, legacyCloud, localDefault, settled, sharing, spec, whereKey, wholeCloud]);

  const setWhere = useCallback(async (where: WhereScope, useWhenSignedOut?: boolean) => {
    const api = window.ade?.apiCredentials;
    if (!api?.setWhere) throw new Error("This window cannot change where a key is used.");
    const saved = await api.setWhere({
      provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, where,
      ...(useWhenSignedOut === undefined ? {} : { useWhenSignedOut }),
    }, pinRef.current);
    await settled();
    return requireAutomaticUse(saved, useWhenSignedOut);
  }, [settled, spec.store]);

  const testConnection = useCallback(async (): Promise<ProviderKeyTestResult> => {
    const failed = (message: string): ProviderKeyTestResult => ({ ok: false, kind: "error", message });
    const update = `Update ${BRAND.NAME} on the computer that has this key to test it.`;
    const test = window.ade?.apiCredentials?.testConnection;
    if (typeof test !== "function") return failed(update);
    try {
      return await test({ provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID }, pinRef.current) ?? failed(update);
    } catch (err) {
      return failed(isUnsupportedAdeActionError(err) ? update : providerActionMessage(err, "This key could not be tested."));
    } finally {
      // The test marks a refused key and clears the mark on one that works.
      await settled();
    }
  }, [settled, spec.store]);

  const remove = useCallback(async () => {
    const api = window.ade?.apiCredentials;
    const to = pinRef.current;
    try {
      if (account || localDefault) {
        if (!api?.remove) throw new Error("This window cannot remove API keys.");
        // A host that lists the account's keys also deletes one it can't use itself (a key only for DAEX Cloud).
        // The computer's own different key goes only when the dialog named it: never from DAEX Cloud's page, nor when no key was seen here.
        const accountOnly = account !== null && ((wholeCloud && account.localDiffers === true) || (!account.availableHere && !localDefault));
        await removeKeyOn({
          provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID,
          // Left out, the host keeps a key of its own; `false` is the person's yes to delete both.
          accountOnly,
        }, `The ${spec.name}`, to);
      }
      if (spec.cloudId && (legacyCloud || account?.availableOnCloud)) {
        const cleared = removeLegacyCloudKey(spec.cloudId);
        // A copy DAEX Cloud is known to hold must go too. With none known, this only makes sure.
        await (legacyCloud ? cleared : cleared.catch((err: unknown) => reportKeyFailure("legacy_cloud_cleanup", spec.store, err)));
      }
      // The account hears a delete a moment after the computer does.
      if (account && api?.listAccount) {
        // Null until a list is read: a read that failed says nothing about the key.
        let listed: boolean | null = null;
        let failure: unknown = null;
        for (let attempt = 0; attempt < 4 && listed !== false; attempt += 1) {
          if (attempt > 0) await pause(500);
          try {
            listed = (await api.listAccount(to)).some((row) => row.provider === spec.store);
          } catch (err) {
            failure = err;
          }
        }
        // The host said it deleted the key, so the delete stands; only the check is missing.
        if (listed === null) reportKeyFailure("delete_confirmation", spec.store, failure);
        if (listed) throw new Error(`Your account still has this ${spec.name}. Try to delete it again.`);
      }
    } finally {
      await settled();
    }
  }, [account, legacyCloud, localDefault, settled, spec, wholeCloud]);

  const removeExtra = useCallback(async (credential: ApiCredentialSummary) => {
    try {
      await removeKeyOn({ provider: credential.provider, credentialId: credential.credentialId }, credential.label, pinRef.current);
    } finally {
      await settled();
    }
  }, [settled]);

  const extra = useMemo(() => (read?.local ?? []).filter((row) => row.source === "store" && row.credentialId !== DEFAULT_API_CREDENTIAL_ID), [read]);
  const environment = useMemo(() => (read?.local ?? []).filter((row) => row.source !== "store"), [read]);

  return useMemo(
    () => ({ provider, spec, place: { kind, whereKey }, pin, saved, extra, environment, sharing, cloudOnly, loading, error, reload, save, setWhere, remove, testConnection, removeExtra }),
    // `pin` by its key: a rebuilt pin is the same computer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, spec, kind, whereKey, pinKey, saved, extra, environment, sharing, cloudOnly, loading, error, reload, save, setWhere, remove, testConnection, removeExtra],
  );
}

/** "×" on a key that is not on this computer: the suggestion stays hidden for this account, computer and provider. */
export function useKeySuggestionDismissed(provider: MachineFirstSettingsProvider, placeId: string): { dismissed: boolean; dismiss: () => void } {
  const [, redraw] = useState(0);
  const storageKey = accountScopedKey("ade.providers.key-suggestion-hidden", provider, placeId);
  let dismissed = storageKey === null;
  try {
    if (storageKey) dismissed = window.localStorage.getItem(storageKey) === "1";
  } catch {
    // Storage is blocked: the suggestion shows.
  }
  const dismiss = useCallback(() => {
    try {
      if (storageKey) window.localStorage.setItem(storageKey, "1");
    } catch {
      // Storage is blocked: the suggestion comes back.
    }
    redraw((value) => value + 1);
  }, [storageKey]);
  return { dismissed, dismiss };
}
