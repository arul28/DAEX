/**
 * The one API key Claude Code, Codex or Antigravity can use, as a provider's
 * page shows it: the account's key with the computers it is for, or a key that
 * only the page's computer holds, plus the keys that computer's environment
 * supplies (read-only).
 *
 * `place` says what the page is about: a computer, one of DAEX Cloud's
 * computers, or DAEX Cloud as a whole. Reads go through `pin`, the computer
 * that answers. For DAEX Cloud as a whole that is any computer of the
 * person's that is online, because the key belongs to the account. DAEX Web
 * finds one that can read the account (`readAccountKeysOnWeb`), and every
 * change goes to the computer whose answer is on screen.
 *
 * An older host, or a computer that is signed out of the account, has no
 * account keys. Its key stays on that computer (`sharing` false).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { isCloudKeyVersion } from "../../../../../../../account-directory/src/cloud/contract";
import type { OpenProjectBinding } from "../../../../../shared/types";
import type { CloudSignInId } from "../../../../../shared/cloudSignIns";
import {
  DEFAULT_API_CREDENTIAL_ID,
  type AccountProviderKeySummary,
  type ApiCredentialRemoveArgs,
  type ApiCredentialSummary,
  type NativeKeyProvider,
  type ProviderKeyTestResult,
  cloudProviderKeyEligible,
  providerKeyEligible,
} from "../../../../../shared/types/apiCredentials";
import { isUnsupportedAdeActionError, parseCodedErrorMessage } from "../../../../../shared/codedError";
import {
  DAEX_CLOUD_WHERE_KEY,
  formatWhereLabel,
  whereAllowsMachine,
  type WhereMachineOption,
  type WhereScope,
} from "../../../../../shared/whereScope";
import { accountKeyHosts, readAccountKeysOnWeb } from "../../../../lib/accountKeyHosts";
import { isAdeAvailable, isAdeUnavailableError } from "../../../../lib/adeAvailability";
import { readCloudProviderKeys } from "../../../../lib/readCloudKeys";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { linkEpoch, useLinkEpochs, useRemoteConnectionSnapshot } from "../../../../state/projectMachines";
import { accountReadStamp, accountScopedKey, isAccountReadCurrent, onAccountScopeChange, type AccountReadStamp } from "../../../../state/accountScopedStorage";
import { BRAND } from "../../../../../shared/brand";
import { captureError } from "../../../../../shared/sentry/capture";
import { providerActionMessage } from "../providerErrorMessage";
import type { MachineFirstSettingsProvider } from "../providerPageModel";

/** Providers whose page or sheet manages one native API key. Grok Build is not machine-first. */
export type NativeKeySettingsProvider = MachineFirstSettingsProvider | "grok";

/** Key support is independent of which layout the provider settings page uses. */
export function hasAccountKeySheet(id: string): id is NativeKeySettingsProvider {
  return Object.prototype.hasOwnProperty.call(NATIVE_KEYS, id);
}

type NativeKeySpec = {
  store: NativeKeyProvider;
  /** What the key is called where the person makes it. */
  name: string;
  /** Who bills a chat on the key. */
  billing: string;
  url: string;
  /** The label the host gives a key that was saved with none. */
  hostLabel: string;
  /** DAEX Cloud's own store for this key, from before keys had a list of computers. */
  cloudId: Extract<CloudSignInId, "codex" | "antigravity" | "copilot"> | null;
};

export const NATIVE_KEYS: Record<NativeKeySettingsProvider, NativeKeySpec> = {
  claude: { store: "anthropic", name: "Anthropic API key", billing: "Anthropic API account", url: "https://console.anthropic.com/settings/keys", hostLabel: "Claude Code", cloudId: null },
  codex: { store: "openai", name: "OpenAI API key", billing: "OpenAI API account", url: "https://platform.openai.com/api-keys", hostLabel: "Codex", cloudId: "codex" },
  antigravity: { store: "antigravity-gemini", name: "Gemini API key", billing: "Gemini API account", url: "https://aistudio.google.com/apikey", hostLabel: "Antigravity", cloudId: "antigravity" },
  copilot: { store: "copilot", name: "Copilot token", billing: "GitHub Copilot plan", url: "https://github.com/settings/personal-access-tokens/new", hostLabel: "GitHub Copilot", cloudId: "copilot" },
  grok: { store: "xai", name: "xAI API key", billing: "xAI API account", url: "https://console.x.ai", hostLabel: "Grok Build", cloudId: null },
};

export const ONLY_CLOUD: WhereScope = { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] };

export const whereReachesCloud = (where: WhereScope): boolean => whereAllowsMachine(where, null, true);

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
  keyVersion?: string;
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
  /** New chats on DAEX Cloud start on it, also when a subscription is signed in. Only the person turns this on. */
  useForCloudChats: boolean;
  /** The host that answers for the account's key is too old to have that setting. */
  cloudChatsUnsupported: boolean;
  /** When the provider refused the key. No chat starts on it until a test passes or it is replaced. */
  rejectedAt: string | null;
  rejectedReason: string | null;
  /** The computer that answers for this place holds the key, so it can test it. */
  testable: boolean;
};

export type ProviderKeyDraft = { key: string; label: string; where: WhereScope; useWhenSignedOut: boolean; useForCloudChats: boolean };

export type ProviderKeyUse = { useWhenSignedOut?: boolean; useForCloudChats?: boolean; expectedKeyVersion?: string };

const REJECTED_TEXT = "The provider rejected this API key.";

/** Why the provider refused the key, in a sentence. A host may store only the provider's error code. */
export function rejectionText(reason: string | null | undefined, copilot = false): string {
  const text = reason?.trim() ?? "";
  return /\s/.test(text) ? text : copilot ? "GitHub rejected this token." : REJECTED_TEXT;
}

/** Whether the place has the key an account summary describes. The answer is the host's own, never worked out from the list of computers. */
export function savedKeyIsHere(place: KeyPlace, saved: Pick<AccountProviderKeySummary, "availableHere" | "availableOnCloud">): boolean {
  return place.kind === "cloud" ? saved.availableOnCloud : saved.availableHere;
}

/** Whether new chats at the place start on the key with nobody picking it. A key on DAEX Cloud is only available until it is turned on there. */
export function keyStartsChats(place: KeyPlace, saved: AccountProviderKeySummary): boolean {
  return place.kind === "computer" ? providerKeyEligible(saved) : cloudProviderKeyEligible(saved);
}

/** An older host says nothing about it, and that is off. */
const cloudChatsUse = (row: AccountProviderKeySummary | null): boolean => row?.useForCloudChats === true && whereReachesCloud(row.where);

const cloudChatSettings = (row: AccountProviderKeySummary | null) => ({
  keyVersion: row && isCloudKeyVersion(row.keyVersion) ? row.keyVersion : undefined,
  useForCloudChats: cloudChatsUse(row),
  cloudChatsUnsupported: row !== null && row.useForCloudChats === undefined,
});

function keySettings(row: Partial<Pick<AccountProviderKeySummary, "useWhenSignedOut" | "rejectedAt" | "rejectedReason">> | null) {
  return { useWhenSignedOut: row?.useWhenSignedOut !== false, rejectedAt: row?.rejectedAt ?? null, rejectedReason: row?.rejectedReason ?? null };
}

/** The key is saved, but the host can't turn on its use for new Cloud chats. */
export class CloudChatsUnsupportedError extends Error {}

/** An older host accepts a setting it doesn't know, saves nothing and answers without it. */
function requireKeyUse(saved: AccountProviderKeySummary, wanted: ProviderKeyUse): AccountProviderKeySummary {
  if (wanted.expectedKeyVersion && saved.keyVersion !== wanted.expectedKeyVersion) {
    throw new Error("The saved key changed. Reopen its settings to check which key starts Cloud chats.");
  }
  if (wanted.useForCloudChats === true && !cloudChatsUse(saved)) {
    throw new CloudChatsUnsupportedError(`The key is saved, but new Cloud chats don't use it. Update ${BRAND.NAME} on the computer that saved it to turn that on.`);
  }
  if (wanted.useForCloudChats === false && cloudChatsUse(saved)) {
    throw new Error("The key is saved, but new Cloud chats still use it. Try to turn that off again.");
  }
  if (wanted.useWhenSignedOut === false && saved.useWhenSignedOut !== false) {
    throw new Error(`The key is saved, but new chats can still use it by themselves. Update ${BRAND.NAME} on the computer that saved it, then turn this off again.`);
  }
  return { ...saved, ...keySettings(saved) };
}

const NO_TARGETS: readonly string[] = [];

const changeListeners = new Set<() => void>();

/** Every open view of a key reads it again (the key is the account's, so it can show in several). */
export function announceProviderKeys(): void {
  for (const listener of changeListeners) listener();
}

const pause = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

export function signedOutOfAccount(error: unknown): boolean {
  return /^Sign in to your account\b/i.test(parseCodedErrorMessage(error).message);
}

/** Reports a failed step the person is not told about. An older host, a window without the action, or a computer signed out of the account is no failure. */
function reportKeyFailure(step: "delete_confirmation", provider: NativeKeyProvider, error: unknown): void {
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

async function removeLegacyCloudKey(id: NonNullable<NativeKeySpec["cloudId"]>): Promise<void> {
  if (window.ade?.cloudLaunches?.removeSignIn) await window.ade.cloudLaunches.removeSignIn(id);
  else await window.ade?.cloud?.cloudSignInRemove?.(id);
}

type Read = {
  /** The account it was read for. */
  stamp?: AccountReadStamp;
  /** DAEX Web, DAEX Cloud as a whole: the computer that answered for the account. */
  host?: OpenProjectBinding;
  issue?: string;
  cloudReplacementId?: string;
  personalCloudAccess?: AccountProviderKeySummary["personalCloudAccess"];
  account: AccountProviderKeySummary | null;
  local: ApiCredentialSummary[];
  legacyCloud: boolean;
  sharing: boolean;
  /** No computer answered; only DAEX Cloud's own store can take a key from here. */
  cloudOnly: boolean;
};

export type ProviderKeyState = {
  provider: NativeKeySettingsProvider;
  spec: NativeKeySpec;
  place: KeyPlace;
  pin: OpenProjectBinding | null;
  /** The key a page shows as a card, here or not. Null when there is none. */
  saved: SavedProviderKey | null;
  /** The version of the key this computer's own store holds: what a default is pinned to. `saved.keyVersion` is the account's key, which can be another one. */
  storedKeyVersion: string | null;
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
  cloudReplacementId?: string;
  personalCloudAccess?: AccountProviderKeySummary["personalCloudAccess"];
  changePersonalAccess: (expectedAccessId: string, allowCloud: boolean) => Promise<void>;
  replaceCloudKey: (key: string, expectedCloudReplacementId: string) => Promise<AccountProviderKeySummary>;
  /** Answers with the key as the host saved it, so a caller can see whether its own computer has it. */
  save: (draft: ProviderKeyDraft) => Promise<AccountProviderKeySummary>;
  /** A setting that is left out stays as it is. */
  setWhere: (where: WhereScope, use?: ProviderKeyUse) => Promise<AccountProviderKeySummary>;
  remove: () => Promise<void>;
  /** Asks the provider about the saved key, then reads the key again. A failed call is an answer too. */
  testConnection: () => Promise<ProviderKeyTestResult>;
  removeExtra: (credential: ApiCredentialSummary) => Promise<void>;
};

export function useAccountProviderKeys({ provider, pin, place, enabled = true, known = null }: {
  provider: NativeKeySettingsProvider;
  /** Null for this computer: its keys are read through desktop IPC. For DAEX Cloud as a whole in DAEX Web: the computer to ask first. */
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
  const anyHost = wholeCloud && isWebClientMode();
  const [read, setRead] = useState<Read | null>(null);
  const answeredBy = anyHost ? read?.host ?? null : pin;
  const askFirst = useRef(pin);
  askFirst.current = pin;
  const lastHost = useRef<string | null>(null);
  const pinRef = useRef(answeredBy);
  pinRef.current = answeredBy;
  const pinKey = answeredBy?.key ?? null;
  const routeKey = anyHost ? "account" : pinKey;
  const readFor = read?.stamp;
  /** A change is for the account whose key the person saw, also when they confirm it after a switch. */
  const requireSameAccount = useCallback(() => {
    if (readFor && !isAccountReadCurrent(readFor)) throw new Error("Your account changed. Check this key again before changing it.");
  }, [readFor]);
  /** Where a change goes: only to the computer whose answer the person saw, never to one that replaced it. */
  const changeTo = useCallback((): OpenProjectBinding | null => {
    requireSameAccount();
    const now = pinRef.current;
    if ((anyHost && !now) || (now?.key ?? null) !== pinKey) throw new Error("The connection changed. Check this key again before changing it.");
    return now;
  }, [anyHost, pinKey, requireSameAccount]);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);
  // One computer's link, and the link its last read went out on.
  const link = useLinkEpochs(!anyHost && enabled && pin?.kind === "remote" ? [pin.targetId] : NO_TARGETS);
  const linkRef = useRef(link);
  linkRef.current = link;
  const readAtLink = useRef(link);

  const readAll = useCallback(async (): Promise<Read> => {
    const api = window.ade?.apiCredentials;
    const to = pinRef.current;
    let account: AccountProviderKeySummary | null = null;
    let host: OpenProjectBinding | undefined;
    const listAnyHost = async () => {
      const first = askFirst.current;
      const answer = await readAccountKeysOnWeb({ preferred: [lastHost.current, first?.kind === "remote" ? first.targetId : null] });
      host = answer.pin;
      return answer.rows;
    };
    let sharing = isAdeAvailable(api?.listAccount);
    const [accountRows, localRows, legacy] = await Promise.allSettled([
      !sharing ? Promise.resolve([]) : anyHost ? listAnyHost() : api!.listAccount(to),
      !wholeCloud && typeof api?.list === "function" ? api.list({ provider: spec.store }, to) : Promise.resolve([]),
      wholeCloud ? readCloudProviderKeys() : Promise.resolve(null),
    ]);
    if (accountRows.status === "fulfilled") {
      if (!Array.isArray(accountRows.value)) throw new Error(`Could not check your saved ${spec.name}.`);
      account = accountRows.value.find((row) => row.provider === spec.store) ?? null;
    } else if (isUnsupportedAdeActionError(accountRows.reason) || (!wholeCloud && signedOutOfAccount(accountRows.reason))) {
      sharing = false;
    } else {
      // A local credential says nothing about the account's other slots.
      throw accountRows.reason;
    }
    const cloudRows = legacy.status === "fulfilled" ? legacy.value : null;
    const matches = cloudRows?.filter(entry => entry.id === provider);
    const cloud = matches?.[0];
    const legacyRead = spec.cloudId ? cloud?.saved ?? null : null;
    const blocked = (issue: string): Read => ({ account: null, local: [], legacyCloud: false, sharing: false, cloudOnly: false, issue, host });
    if (account?.settingsIssue === "separate_cloud_key") {
      if (account.cloudSlotExcluded) return blocked(`The separate key excludes ${BRAND.CLOUD_NAME}. Its access must be restored before replacing it.`);
      const issue = account.personalCloudAccess?.allowed === false
        ? `Your personal key excludes ${BRAND.CLOUD_NAME}. This also blocks your separate Cloud key.`
        : account.cloudReplacementId
          ? `Your account has a separate ${BRAND.CLOUD_NAME} key. You can replace it without changing your personal key.`
          : `Your account has a separate ${BRAND.CLOUD_NAME} key. To replace it, open Providers on an updated Cloud computer with access to the key.`;
      return {
        ...blocked(issue),
        personalCloudAccess: account.personalCloudAccess,
        cloudReplacementId: account.cloudReplacementId,
      };
    }
    if (account?.settingsIssue || (matches && matches.length > 1)
      || (wholeCloud && !account && !cloudRows)
      || (sharing && cloud?.saved && (!account || !isCloudKeyVersion(cloud.keyVersion) || cloud.keyVersion !== account.keyVersion))) {
      return blocked(`Couldn't confirm which ${spec.name} is saved. Check again before changing it.`);
    }
    // Only an older host can use the legacy editor. A failed account read
    // must never authorize a second key that would shadow the shared key.
    const cloudOnly = wholeCloud && !sharing && legacyRead !== null;
    if (wholeCloud && !sharing && !cloudOnly) {
      throw new Error(`Open a project in the latest ${BRAND.NAME} to check your saved ${spec.name}.`);
    }
    if (wholeCloud && spec.cloudId && !account && legacyRead === null) {
      throw new Error(`Could not check whether ${BRAND.CLOUD_NAME} already has your ${spec.name}. Try again.`);
    }
    return {
      account,
      local: (localRows.status === "fulfilled" ? localRows.value ?? [] : []).filter((row) => row.provider === spec.store),
      legacyCloud: legacyRead === true,
      sharing: sharing && !cloudOnly,
      cloudOnly,
      host,
    };
  }, [anyHost, provider, spec, wholeCloud]);

  const reload = useCallback(async () => {
    if (!enabled) return;
    const request = ++requestRef.current;
    const stamp = accountReadStamp();
    readAtLink.current = linkRef.current;
    try {
      const next = await readAll();
      if (request !== requestRef.current || !isAccountReadCurrent(stamp)) return;
      lastHost.current = next.host?.kind === "remote" ? next.host.targetId : null;
      setRead({ ...next, stamp });
      setError(next.issue ?? null);
    } catch (err) {
      if (request !== requestRef.current || !isAccountReadCurrent(stamp)) return;
      if (wholeCloud) setRead(null);
      const message = providerActionMessage(err, `Could not read the saved ${spec.name}.`);
      setError(/account vault is unavailable/i.test(message)
        ? `${BRAND.NAME} couldn't reach your account to check for a saved ${spec.name}. Try again before adding or replacing a key.`
        : message);
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [enabled, readAll, spec.name, wholeCloud]);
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
    // DAEX Web listens to the computer that answered, below.
    const offLogins = anyHost ? undefined : window.ade?.providerLogins?.onChanged?.(again, pinRef.current);
    const offCloud = wholeCloud ? window.ade?.cloud?.onCloudSignInChanged?.(again) : undefined;
    const offAccount = onAccountScopeChange(() => {
      requestRef.current += 1;
      lastHost.current = null;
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
  }, [anyHost, enabled, routeKey, reload, wholeCloud]);

  useEffect(() => {
    if (!anyHost || !enabled || !pinKey) return undefined;
    return window.ade?.providerLogins?.onChanged?.(() => void reloadRef.current(), pinRef.current);
  }, [anyHost, enabled, pinKey]);

  // A read that failed runs again once that computer's link is back.
  useEffect(() => {
    if (!error || !link || link.endsWith("-") || readAtLink.current === link) return;
    void reloadRef.current();
  }, [error, link]);

  // A computer that connects can answer after a failed read. The one that
  // answered stays in use while it is connected, so another never replaces it.
  const { snapshot } = useRemoteConnectionSnapshot(anyHost && enabled);
  const hosts = useMemo(() => (anyHost ? accountKeyHosts(snapshot) : []), [anyHost, snapshot]);
  const hostsKey = hosts.map((entry) => `${entry.key}@${entry.kind === "remote" ? linkEpoch(entry.targetId) : ""}`).sort().join("\n");
  const answering = read !== null && error === null && hosts.some((entry) => entry.key === pinKey);
  const answeringRef = useRef(answering);
  answeringRef.current = answering;
  const seenHosts = useRef(hostsKey);
  useEffect(() => {
    if (seenHosts.current === hostsKey) return;
    seenHosts.current = hostsKey;
    if (anyHost && enabled && !answeringRef.current) void reloadRef.current();
  }, [anyHost, enabled, hostsKey]);

  const stand = !read && error && !wholeCloud && !known?.settingsIssue ? known : null;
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
        ...keySettings(localDefault), ...cloudChatSettings(account), testable: !localDefault?.baseUrl,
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
        ...keySettings(account), ...cloudChatSettings(account),
        // For DAEX Cloud as a whole, the computer that answers may not have the key itself, or use its own different one.
        testable: account.availableHere && !account.localDiffers && !localDefault?.baseUrl,
      };
    }
    if (localDefault) {
      return {
        label: named(localDefault.label), maskedTail: localDefault.maskedTail ?? null, where: null, here: true,
        endpoint: localDefault.baseUrl ?? null, onAccount: account !== null, otherKeyWhere: account?.where ?? null,
        ...keySettings(localDefault), ...cloudChatSettings(account), testable: !localDefault.baseUrl,
      };
    }
    return legacyCloud ? {
      label: spec.name, maskedTail: null, where: ONLY_CLOUD, here: true, endpoint: null, onAccount: true, otherKeyWhere: null,
      ...keySettings(null), ...cloudChatSettings(null), testable: false,
    } : null;
  }, [account, legacyCloud, localDefault, localDiffers, spec, wholeCloud]);

  /** After a write: this view shows the new state before the write counts as done, then the others read it. */
  const settled = useCallback(async () => {
    // The view may be about another provider by now: a write that ends late must not read the old one into it.
    await reloadRef.current();
    announceProviderKeys();
  }, []);

  const sharing = !error && read?.sharing === true;
  const cloudOnly = read?.cloudOnly === true;
  const personalCloudAccess = read?.issue === error ? read?.personalCloudAccess : undefined;
  const changePersonalAccess = useCallback(async (expectedAccessId: string, allowCloud: boolean) => {
    if (!expectedAccessId || expectedAccessId !== personalCloudAccess?.id) throw new Error("Reopen Providers to review this key.");
    const stamp = accountReadStamp();
    const result = await window.ade.apiCredentials.setWhere({
      provider: spec.store, credentialId: "personal-cloud-access", expectedAccessId, allowCloud,
    }, changeTo());
    if (!isAccountReadCurrent(stamp) || result?.provider !== spec.store || result.personalCloudAccess?.allowed !== allowCloud) {
      throw new Error("Couldn't confirm access for this key. Check Providers again.");
    }
    await settled();
  }, [changeTo, personalCloudAccess, settled, spec.store]);
  const cloudReplacementId = read?.issue === error ? read?.cloudReplacementId : undefined;
  const replaceCloudKey = useCallback(async (key: string, expectedCloudReplacementId: string) => {
    if (!expectedCloudReplacementId || expectedCloudReplacementId !== cloudReplacementId) {
      throw new Error("This key changed. Open its settings again before replacing it.");
    }
    const stamp = accountReadStamp();
    const result = await window.ade.apiCredentials.saveAccount({
      provider: spec.store, credentialId: "cloud-only", expectedCloudReplacementId, key,
    }, changeTo());
    if (!isAccountReadCurrent(stamp) || result?.provider !== spec.store || result.settingsIssue !== "separate_cloud_key"
      || result.availableOnCloud !== true || result.useForCloudChats !== false || result.rejectedAt || !sameWhere(result.where, ONLY_CLOUD)) {
      throw new Error("Couldn't confirm the Cloud key replacement. Check its settings again.");
    }
    await settled();
    return result;
  }, [changeTo, cloudReplacementId, settled, spec.store]);

  const save = useCallback(async ({ key, label, where, useWhenSignedOut, useForCloudChats }: ProviderKeyDraft) => {
    if (error) throw new Error(error);
    requireSameAccount();
    const api = window.ade?.apiCredentials;
    const name = label.trim() || spec.name;
    // What a key saved outside the account amounts to: this one place has it, and nowhere else.
    const only = (at: Pick<AccountProviderKeySummary, "where" | "availableHere" | "availableOnCloud">, automatic: boolean): AccountProviderKeySummary => ({
      provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, label: name, maskedTail: `••••${key.slice(-4)}`,
      useWhenSignedOut: automatic, useForCloudChats: false, rejectedAt: null, rejectedReason: null, ...at,
    });
    let saved: AccountProviderKeySummary;
    if (cloudOnly && spec.cloudId) {
      if (window.ade?.cloudLaunches?.saveSignIn) await window.ade.cloudLaunches.saveSignIn(spec.cloudId, key);
      else if (window.ade?.cloud?.cloudSignInSaveKey) await window.ade.cloud.cloudSignInSaveKey(spec.cloudId, key);
      else throw new Error("This window cannot save API keys.");
      saved = only({ where: ONLY_CLOUD, availableHere: false, availableOnCloud: true }, true);
    } else if (sharing && api?.saveAccount) {
      saved = await api.saveAccount({ provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, key, label: name, where, useWhenSignedOut, useForCloudChats }, changeTo());
    } else {
      if (wholeCloud) throw new Error(`Sign in to ${BRAND.NAME} on an updated computer to save a key for ${BRAND.CLOUD_NAME}.`);
      if (!api?.store) throw new Error("This window cannot save API keys.");
      // Always the default slot: a second key would sit unused beside the first.
      const stored = await api.store({ provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, key, label: name }, changeTo());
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
    // DAEX Cloud's own store keeps the key alone: neither setting goes with it.
    return requireKeyUse(saved, cloudOnly ? {} : { useWhenSignedOut, useForCloudChats });
  }, [changeTo, cloudOnly, error, kind, localDefault, requireSameAccount, settled, sharing, spec, whereKey, wholeCloud]);

  const setWhere = useCallback(async (where: WhereScope, use: ProviderKeyUse = {}) => {
    const api = window.ade?.apiCredentials;
    if (!api?.setWhere) throw new Error("This window cannot change where a key is used.");
    if (error) throw new Error(error);
    if (use.useForCloudChats && (!use.expectedKeyVersion || use.expectedKeyVersion !== account?.keyVersion)) {
      throw new Error("The saved key changed or could not be checked. Reopen its settings and try again.");
    }
    const saved = await api.setWhere({
      provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID, where, ...use,
    }, changeTo());
    await settled();
    return requireKeyUse(saved, use);
  }, [account, changeTo, error, settled, spec.store]);

  const testConnection = useCallback(async (): Promise<ProviderKeyTestResult> => {
    const failed = (message: string): ProviderKeyTestResult => ({ ok: false, kind: "error", message });
    const update = `Update ${BRAND.NAME} on the computer that has this key to test it.`;
    const test = window.ade?.apiCredentials?.testConnection;
    if (typeof test !== "function") return failed(update);
    try {
      return await test({ provider: spec.store, credentialId: DEFAULT_API_CREDENTIAL_ID }, changeTo()) ?? failed(update);
    } catch (err) {
      return failed(isUnsupportedAdeActionError(err) ? update : providerActionMessage(err, "This key could not be tested."));
    } finally {
      // The test marks a refused key and clears the mark on one that works.
      await settled();
    }
  }, [changeTo, settled, spec.store]);

  const remove = useCallback(async () => {
    if (error) throw new Error(error);
    requireSameAccount();
    const api = window.ade?.apiCredentials;
    const to = account || localDefault ? changeTo() : pinRef.current;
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
      if (spec.cloudId && legacyCloud && !account) {
        await removeLegacyCloudKey(spec.cloudId);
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
  }, [account, changeTo, error, legacyCloud, localDefault, requireSameAccount, settled, spec, wholeCloud]);

  const removeExtra = useCallback(async (credential: ApiCredentialSummary) => {
    try {
      await removeKeyOn({ provider: credential.provider, credentialId: credential.credentialId }, credential.label, changeTo());
    } finally {
      await settled();
    }
  }, [changeTo, settled]);

  const extra = useMemo(() => (read?.local ?? []).filter((row) => row.source === "store" && row.credentialId !== DEFAULT_API_CREDENTIAL_ID), [read]);
  const environment = useMemo(() => (read?.local ?? []).filter((row) => row.source !== "store"), [read]);

  const storedKeyVersion = localDefault?.keyVersion ?? null;

  return useMemo(
    () => ({ provider, spec, place: { kind, whereKey }, pin: answeredBy, saved, storedKeyVersion, extra, environment, sharing, cloudOnly, loading, error, reload, personalCloudAccess, changePersonalAccess, cloudReplacementId, replaceCloudKey, save, setWhere, remove, testConnection, removeExtra }),
    // `answeredBy` by its key: a rebuilt pin is the same computer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, spec, kind, whereKey, pinKey, saved, storedKeyVersion, extra, environment, sharing, cloudOnly, loading, error, reload, personalCloudAccess, changePersonalAccess, cloudReplacementId, replaceCloudKey, save, setWhere, remove, testConnection, removeExtra],
  );
}

/** "×" on a key that is not on this computer: the suggestion stays hidden for this account, computer and provider. */
export function useKeySuggestionDismissed(provider: NativeKeySettingsProvider, placeId: string): { dismissed: boolean; dismiss: () => void } {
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
