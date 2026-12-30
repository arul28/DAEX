import { COMPOSER_DRAFT_STORAGE_KEY_PREFIX } from "../../lib/storedComposerDraft";
import { isWebClientMode } from "../../lib/webClientMode";
import {
  accountReadStamp,
  accountScope,
  isAccountReadCurrent,
  onAccountScopeChange,
  type AccountReadStamp,
  type AccountScope,
} from "../../state/accountScopedStorage";

/** Storage root used by unowned legacy personal drafts (and existing personal chats). */
export const PERSONAL_COMPOSER_DRAFT_ROOT = "personal";
/** Companion key for an unsent personal New Chat draft. */
export const PERSONAL_DRAFT_COMPANION_STATE_KEY = "personal:draft";
/** Companion key for an unsent Browser dock draft. */
export const BROWSER_DOCK_DRAFT_COMPANION_STATE_KEY = "personal:browser-dock-draft";
/** Prefix for desktop's remembered personal New Chat draft machine. */
export const PERSONAL_DRAFT_MACHINE_STORAGE_KEY_PREFIX = "ade.chats.draftMachine.v1";

const SIGNED_OUT_OWNER = "signed-out" as const;
const ACCOUNT_OWNER_PREFIX = "account:" as const;

/**
 * Durable owner token for an unsent personal New Chat or Browser dock draft:
 * - Signed-in account: `account:<uri-encoded userId>` (desktop & web).
 * - Signed-out desktop: `signed-out` (isolated from signed-in accounts and
 *   from unowned legacy entries).
 * - Signed-out web or unknown/loading identity: `null` (no persistent storage).
 */
export type PersonalDraftOwner = `${typeof ACCOUNT_OWNER_PREFIX}${string}` | typeof SIGNED_OUT_OWNER;

export type ParsedPersonalDraftKeyOwner = PersonalDraftOwner | "legacy-unowned" | null;

/** Shared composer-draft `localStorage` key builder reused across Work and personal drafts. */
export function buildComposerDraftStorageKey(scope: {
  projectRoot: string | null | undefined;
  companionStateKey: string;
  surfaceProfile: string;
  workDraftKind: string;
}): string {
  const scopeRoot = scope.projectRoot?.trim();
  if (!scopeRoot) return "";
  return [
    COMPOSER_DRAFT_STORAGE_KEY_PREFIX,
    scopeRoot,
    scope.companionStateKey,
    scope.surfaceProfile,
    scope.workDraftKind,
  ].map(encodeURIComponent).join(":");
}

export function resolvePersonalDraftOwner(
  scope: AccountScope,
  webClient: boolean = isWebClientMode(),
): PersonalDraftOwner | null {
  if (typeof scope === "string") {
    const trimmed = scope.trim();
    return trimmed.length > 0 ? `${ACCOUNT_OWNER_PREFIX}${encodeURIComponent(trimmed)}` : null;
  }
  if (scope === null && !webClient) return SIGNED_OUT_OWNER;
  return null;
}

export function personalDraftStorageRoot(owner: PersonalDraftOwner): string {
  return `${PERSONAL_COMPOSER_DRAFT_ROOT}:${owner}`;
}

export function isUnsentPersonalDraftCompanionKey(companionStateKey: string | null | undefined): boolean {
  return typeof companionStateKey === "string" && companionStateKey.startsWith("personal:");
}

/**
 * Single primary storage key (`work-start`) for an unsent personal New Chat or
 * Browser dock draft. Returns `""` when the owner is unknown/loading (or signed
 * out on web). Owner-scoped personal drafts never create `:chat`/`:cli` mirror
 * keys and never read, write, or delete unowned legacy `personal` keys.
 */
export function personalDraftStorageKey(scope: {
  owner: PersonalDraftOwner | null;
  companionStateKey: string;
  surfaceProfile: string;
  workDraftKind?: string;
}): string {
  if (!scope.owner) return "";
  return buildComposerDraftStorageKey({
    projectRoot: personalDraftStorageRoot(scope.owner),
    companionStateKey: scope.companionStateKey,
    surfaceProfile: scope.surfaceProfile,
    workDraftKind: scope.workDraftKind ?? "work-start",
  });
}

function decodeKeySegment(segment: string | undefined): string | null {
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Extracts the owner encoded in a composer-draft `localStorage` key:
 * - `account:<id>` or `signed-out` for owner-scoped personal draft keys
 * - `"legacy-unowned"` for historical unscoped `personal` keys
 * - `null` for non-personal keys (Work drafts, project/session drafts, etc.)
 */
export function parsePersonalDraftOwnerFromStorageKey(storageKey: string): ParsedPersonalDraftKeyOwner {
  if (!storageKey) return null;
  const parts = storageKey.split(":");
  if (parts.length < 5 || decodeKeySegment(parts[0]) !== COMPOSER_DRAFT_STORAGE_KEY_PREFIX) return null;
  const scopeRoot = decodeKeySegment(parts[1]);
  if (!scopeRoot) return null;
  if (scopeRoot === PERSONAL_COMPOSER_DRAFT_ROOT) return "legacy-unowned";
  const prefix = `${PERSONAL_COMPOSER_DRAFT_ROOT}:`;
  if (!scopeRoot.startsWith(prefix)) return null;
  const rest = scopeRoot.slice(prefix.length);
  if (rest === SIGNED_OUT_OWNER) return SIGNED_OUT_OWNER;
  if (rest.startsWith(ACCOUNT_OWNER_PREFIX) && rest.length > ACCOUNT_OWNER_PREFIX.length) {
    return rest as PersonalDraftOwner;
  }
  return null;
}

/** True when `storageKey` is a legacy unowned unsent personal New Chat or Browser dock draft key. */
export function isLegacyUnownedPersonalDraftStorageKey(storageKey: string): boolean {
  if (parsePersonalDraftOwnerFromStorageKey(storageKey) !== "legacy-unowned") return false;
  return isUnsentPersonalDraftCompanionKey(decodeKeySegment(storageKey.split(":")[2]));
}

/** True when `storageKey` belongs to an unsent personal draft (owned or legacy) and should never seed session presence. */
export function isPersonalDraftPresenceStorageKey(storageKey: string): boolean {
  const owner = parsePersonalDraftOwnerFromStorageKey(storageKey);
  if (owner === null) return false;
  if (owner !== "legacy-unowned") return true;
  return isUnsentPersonalDraftCompanionKey(decodeKeySegment(storageKey.split(":")[2]));
}

export function personalDraftStorageKeyMatchesOwner(
  storageKey: string,
  owner: PersonalDraftOwner | null,
): boolean {
  return owner !== null && parsePersonalDraftOwnerFromStorageKey(storageKey) === owner;
}

export function personalDraftStorageKeyMatchesCurrentAccount(
  storageKey: string,
  webClient: boolean = isWebClientMode(),
): boolean {
  return personalDraftStorageKeyMatchesOwner(storageKey, resolvePersonalDraftOwner(accountScope(), webClient));
}

export function normalizeStoredDraftOwner(value: unknown): PersonalDraftOwner | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === SIGNED_OUT_OWNER) return SIGNED_OUT_OWNER;
  if (trimmed.startsWith(ACCOUNT_OWNER_PREFIX) && trimmed.length > ACCOUNT_OWNER_PREFIX.length) {
    return trimmed as PersonalDraftOwner;
  }
  return undefined;
}

/**
 * Decides whether a pending debounced personal draft write may flush to its
 * own owner-scoped key synchronously as `previousScope` leaves on sign-out or
 * account switch. Only the outgoing owner's own key may ever receive the flush.
 */
export function shouldFlushPendingPersonalDraftForOutgoingScope(args: {
  storageKey: string;
  pendingOwner: PersonalDraftOwner | null;
  pendingAccountScope: AccountScope;
  previousScope: AccountScope;
  webClient?: boolean;
}): boolean {
  if (args.previousScope === undefined || !args.storageKey) return false;
  const outgoingOwner = resolvePersonalDraftOwner(args.previousScope, args.webClient);
  if (!outgoingOwner || args.pendingOwner !== outgoingOwner) return false;
  if (!personalDraftStorageKeyMatchesOwner(args.storageKey, outgoingOwner)) return false;
  return args.pendingAccountScope === args.previousScope || args.pendingAccountScope === undefined;
}

/**
 * Owner-scoped storage key for desktop's remembered personal New Chat draft
 * machine. Returns `null` while the account is unknown/loading (or on web).
 * Unowned legacy `ade.chats.draftMachine.v1` stays intact and is never read.
 */
export function personalDraftMachineStorageKey(
  scope: AccountScope,
  webClient: boolean = isWebClientMode(),
): string | null {
  const owner = resolvePersonalDraftOwner(scope, webClient);
  return owner ? `${PERSONAL_DRAFT_MACHINE_STORAGE_KEY_PREFIX}:${owner}` : null;
}

/**
 * Guard for reading a composer draft from `localStorage`.
 * - Legacy unowned unsent personal draft keys are never read.
 * - Owner-scoped personal draft keys reject payloads stamped with another `draftOwner`.
 * - Non-personal (Work / session) keys pass through unchanged.
 */
export function canReadComposerDraftStorageKey(
  storageKey: string,
  storedDraftOwner?: PersonalDraftOwner,
): boolean {
  if (!storageKey || isLegacyUnownedPersonalDraftStorageKey(storageKey)) return false;
  const keyOwner = parsePersonalDraftOwnerFromStorageKey(storageKey);
  if (keyOwner && keyOwner !== "legacy-unowned" && storedDraftOwner && storedDraftOwner !== keyOwner) {
    return false;
  }
  return true;
}

/**
 * Guard + owner stamp for writing a composer draft to `localStorage`.
 * - Legacy unowned unsent personal draft keys are never written.
 * - Owner-scoped personal draft keys refuse snapshots tagged for another owner
 *   and always stamp `draftOwner` with the key's owner.
 * - Non-personal (Work / session) keys pass through with no `draftOwner` field.
 */
export function prepareComposerDraftWrite(
  storageKey: string,
  snapshotDraftOwner?: PersonalDraftOwner,
): { allowed: false } | { allowed: true; draftOwner?: PersonalDraftOwner } {
  if (!storageKey || isLegacyUnownedPersonalDraftStorageKey(storageKey)) return { allowed: false };
  const keyOwner = parsePersonalDraftOwnerFromStorageKey(storageKey);
  if (keyOwner && keyOwner !== "legacy-unowned") {
    if (snapshotDraftOwner && snapshotDraftOwner !== keyOwner) return { allowed: false };
    return { allowed: true, draftOwner: keyOwner };
  }
  return { allowed: true };
}

/**
 * Guard for cross-window `storage` events and same-window unsent-restore
 * events targeting an unsent personal draft. Checks both the pane's current
 * key set and live `accountScope()`.
 */
export function canAcceptPersonalDraftWindowEvent(
  storageKey: string | null | undefined,
  expectedKeys: ReadonlySet<string>,
  webClient: boolean = isWebClientMode(),
): boolean {
  if (!storageKey || !expectedKeys.has(storageKey)) return false;
  return personalDraftStorageKeyMatchesCurrentAccount(storageKey, webClient);
}

/**
 * Guard for putting an unsent or failed send back into a saved draft key.
 * Rejects empty keys, legacy unowned personal draft keys, and owner-scoped
 * personal draft keys that do not match the currently active account.
 */
export function canRestoreUnsentPersonalDraftToKey(
  storageKey: string,
  webClient: boolean = isWebClientMode(),
): boolean {
  if (!storageKey || isLegacyUnownedPersonalDraftStorageKey(storageKey)) return false;
  const keyOwner = parsePersonalDraftOwnerFromStorageKey(storageKey);
  if (keyOwner && keyOwner !== "legacy-unowned") {
    return personalDraftStorageKeyMatchesCurrentAccount(storageKey, webClient);
  }
  return true;
}

/**
 * Retires the exact saved personal draft record captured at first-send
 * dispatch once the host ACKs the message (single `work-start` key per owner,
 * no compatibility mirror keys).
 * - On the same account, matching drafts (including another window's reopen of
 *   the same unedited content) are removed.
 * - After an account change, only the exact byte-for-byte record captured at
 *   dispatch for the submitting owner's own key may be removed.
 */
export function retirePersonalFirstSendStorage(args: {
  storageKey: string;
  saved: ReadonlyMap<string, string | null>;
  accountChanged: boolean;
  storage: Pick<Storage, "getItem" | "removeItem">;
  inspect: (raw: string) => { updatedAtMs: number; matchesSent: boolean } | null;
}): { retiredPrimaryAt: number | null; removedKeys: string[] } {
  let retiredPrimaryAt: number | null = null;
  const removedKeys: string[] = [];
  for (const [key, raw] of args.saved) {
    if (!key || isLegacyUnownedPersonalDraftStorageKey(key)) continue;
    try {
      const current = args.storage.getItem(key);
      if (current == null || (current !== raw && args.accountChanged)) continue;
      const inspected = args.inspect(current);
      if (!inspected?.matchesSent) continue;
      if (args.storage.getItem(key) !== current) continue;
      args.storage.removeItem(key);
      removedKeys.push(key);
      if (key === args.storageKey) retiredPrimaryAt = inspected.updatedAtMs;
    } catch {
      // Keep unreadable drafts intact.
    }
  }
  return { retiredPrimaryAt, removedKeys };
}

// ---------------------------------------------------------------------------
// Window-local memory used ONLY while `accountScope() === undefined` (before
// the first account identity resolves). Never written to `localStorage`,
// adopted ONLY on first resolution (`isAccountReadCurrent`), and cleared
// immediately on any switch between known accounts.
// ---------------------------------------------------------------------------

type UnknownWindowEntry<T> = { value: T; account: AccountReadStamp };

const unknownPersonalDrafts = new Map<string, UnknownWindowEntry<unknown>>();
let unknownDraftMachinePick: UnknownWindowEntry<string> | null = null;

onAccountScopeChange(() => {
  unknownPersonalDrafts.clear();
  unknownDraftMachinePick = null;
});

/** Keeps an unsent personal draft in window memory while the account is unknown. */
export function rememberUnknownPersonalDraft<T>(companionKey: string, value: T): void {
  if (accountScope() !== undefined || !companionKey) return;
  unknownPersonalDrafts.set(companionKey, { value, account: accountReadStamp() });
}

/** Reads an unknown-startup draft while still unknown or during the first identity resolution. */
export function peekUnknownPersonalDraft<T>(companionKey: string): T | null {
  const entry = unknownPersonalDrafts.get(companionKey);
  if (!entry) return null;
  if (!isAccountReadCurrent(entry.account)) {
    unknownPersonalDrafts.delete(companionKey);
    return null;
  }
  return entry.value as T;
}

/** Takes and removes the unknown-startup draft once the first identity resolves. */
export function consumeUnknownPersonalDraft<T>(companionKey: string): T | null {
  const value = peekUnknownPersonalDraft<T>(companionKey);
  unknownPersonalDrafts.delete(companionKey);
  return value;
}

export function clearUnknownPersonalDraft(companionKey: string): void {
  unknownPersonalDrafts.delete(companionKey);
}

/** Keeps an early desktop draft machine pick in window memory while the account is unknown. */
export function rememberUnknownPersonalDraftMachine(machineId: string): void {
  if (accountScope() !== undefined || !machineId.trim()) return;
  unknownDraftMachinePick = { value: machineId.trim(), account: accountReadStamp() };
}

export function peekUnknownPersonalDraftMachine(): string | null {
  if (!unknownDraftMachinePick) return null;
  if (!isAccountReadCurrent(unknownDraftMachinePick.account)) {
    unknownDraftMachinePick = null;
    return null;
  }
  return unknownDraftMachinePick.value;
}

export function consumeUnknownPersonalDraftMachine(): string | null {
  const value = peekUnknownPersonalDraftMachine();
  unknownDraftMachinePick = null;
  return value;
}
