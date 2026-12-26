/**
 * A project's Linear connection, following the project to every machine on the
 * owner's ADE account.
 *
 * One vault item per project: scope `repo:<host>/<owner>/<repo>`, kind
 * `integration`, key `linear`, value the whole connection (auth mode, access
 * token, refresh token, expiry). An API key (manual) is copied as-is. An OAuth
 * connection rotates its refresh token on every exchange, so it follows "one
 * owner renews, everyone else reads" (account/rotatingCredentialOwner.ts): the
 * item's `refreshOwner` machine renews and publishes; the others adopt what it
 * publishes and never exchange, until the owner goes quiet and one takes over.
 *
 * A project without a remote has no scope that means the same thing on another
 * machine, so its connection stays on this one, and the status says so.
 *
 * Both Linear credential services (desktop main and the headless brain) use
 * this through a small adapter over their own local store.
 */

import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { RepositoryKeys } from "../../../shared/repositoryAliases";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import { readAccountVaultItem, readAccountVaultItemAcross, safeVault } from "../account/accountVaultRead";
import { newerConnection, savedConnection, syncOwnChange } from "../account/sharedConnection";
import { isAccountVaultItemUploaded } from "../../../shared/types/accountVault";
import { describeVaultFailure, fireAndForgetVaultWrite } from "../account/vaultWrite";
import { decideRotatingRenewal } from "../account/rotatingCredentialOwner";
import { createLinearDoneRemoval, createLinearSignInNote, LINEAR_STORES, type LinearSignInNote, type LinearStoreName } from "./linearHomeFile";
import { createLinearOwedRemoval, type LinearOwedRemoval } from "./linearOwedRemoval";
import {
  describeIntegrationCredentialStorage,
  projectCredentialAccountKeys,
  type IntegrationCredentialStorage,
} from "../account/integrationCredentialStorage";

const LINEAR_ACCOUNT_VAULT_KIND = "integration";
const LINEAR_ACCOUNT_VAULT_KEY = "linear";
/** The account-wide row ADE wrote before connections were per project. */
/** The provenance entry that names the account a device's own connection was given to. It holds no credential. */
export const LINEAR_SHARED_WITH_KEY = "linear.sharedWith.v1";
const LEGACY_SCOPE = "all";
const LEGACY_KIND = "linear_refresh_token";
const LEGACY_KEY = "default";

export type LinearAccountCredential = {
  token: string;
  authMode: "manual" | "oauth";
  refreshToken: string | null;
  expiresAt: string | null;
  /**
   * The OAuth client that issued the grant. Set only when it is proven: a
   * sign-in or a refresh with that client succeeded, or the vault said so.
   * ADE Cloud's server renews a grant only when this names ADE's own public
   * client (account-directory `linearRenewal.ts`); without it, it never does.
   */
  clientId?: string | null;
};

type Logger = {
  info?(event: string, meta?: Record<string, unknown>): void;
  warn?(event: string, meta?: Record<string, unknown>): void;
} | null | undefined;

export type LinearAccountSyncArgs = {
  projectRoot: string;
  /** Whose store of the connection this is. */
  store: LinearStoreName;
  getAccountVault?: () => AccountVaultBridge | null | undefined;
  getAccountUserId?: () => string | null;
  /**
   * Whose session it is while `getAccountUserId` gives nobody: the account of
   * an expired session, null after a sign-out, undefined when nobody can say.
   */
  getAbsentAccountUserId?: () => string | null | undefined;
  getDeviceId?: () => string | null;
  logger?: Logger;
  /** The project's stored connection, never an environment token. */
  readLocal: () => LinearAccountCredential | null;
  /** The account whose vault the stored connection was copied from, or null for this machine's own. */
  localAccountUserId: () => string | null;
  /** True when a part of the stored connection came from the account: its access token or its refresh token. */
  holdsAccountCredential: () => boolean;
  /** The account that got the connection made on this machine. Its refresh token is then shared, also while nobody can read that account. */
  sharedWith: () => string | null;
  setSharedWith: (accountUserId: string | null) => void;
  /** An environment token stays authoritative on this machine. */
  hasEnvToken: () => boolean;
  /** Store a connection that came from the vault, marked account-origin. Never publishes. */
  writeFromAccount: (record: LinearAccountCredential, accountUserId: string) => void;
  /** Drop a connection that the account had and another machine removed. Never publishes. */
  clearFromAccount: () => void;
};

export function encodeLinearAccountCredential(record: LinearAccountCredential): string {
  return JSON.stringify({
    v: 1,
    authMode: record.authMode,
    token: record.token,
    refreshToken: record.authMode === "oauth" ? record.refreshToken : null,
    expiresAt: record.authMode === "oauth" ? record.expiresAt : null,
    ...(record.authMode === "oauth" && record.clientId?.trim() ? { clientId: record.clientId.trim() } : {}),
  });
}

export function decodeLinearAccountCredential(raw: string | null | undefined): LinearAccountCredential | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) return null;
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    const authMode = parsed.authMode === "oauth" ? "oauth" : parsed.authMode === "manual" ? "manual" : null;
    if (!token || !authMode) return null;
    const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
    return {
      token,
      authMode,
      refreshToken: authMode === "oauth" ? text(parsed.refreshToken) : null,
      expiresAt: authMode === "oauth" ? text(parsed.expiresAt) : null,
      clientId: authMode === "oauth" ? text(parsed.clientId) : null,
    };
  } catch {
    return null;
  }
}

/** The same turn of the same grant. `clientId` is metadata about the grant, not a turn of it. */
function sameCredential(left: LinearAccountCredential, right: LinearAccountCredential): boolean {
  return left.token === right.token
    && left.authMode === right.authMode
    && (left.refreshToken ?? null) === (right.refreshToken ?? null)
    && (left.expiresAt ?? null) === (right.expiresAt ?? null);
}

function expiryMs(record: LinearAccountCredential | null): number | null {
  const parsed = record?.expiresAt ? Date.parse(record.expiresAt) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/** True when the vault copy is a later turn of the same OAuth grant than the local one. */
function vaultIsNewerOAuth(local: LinearAccountCredential, remote: LinearAccountCredential): boolean {
  if (local.authMode !== "oauth" || remote.authMode !== "oauth") return false;
  const localExpiry = expiryMs(local);
  const remoteExpiry = expiryMs(remote);
  if (remoteExpiry === null) return false;
  return localExpiry === null || remoteExpiry > localExpiry;
}

/**
 * True when the vault copy can be an earlier turn of the local OAuth grant: this
 * machine renewed it, and the account missed that. The refresh token of that
 * copy is then spent, so it must not replace the local one.
 */
function vaultCanBeOlderTurn(local: LinearAccountCredential, remote: LinearAccountCredential): boolean {
  return Boolean(local.refreshToken && remote.refreshToken) && !vaultIsNewerOAuth(local, remote);
}

/** The account, and its keys for this repository, that a write belongs to from the moment the work for it starts. */
export type LinearAccountTarget = { userId: string; scopes: readonly string[] };

export type LinearRefreshPlan = {
  /** May this machine exchange the refresh token now? */
  renew: boolean;
  /** Nobody could say who renews. Ask again at the next read. */
  undecided?: boolean;
  /** Should a renewed (or cleared) connection be published for other machines? */
  publish: boolean;
  /** With `publish`: what the account has now. */
  inAccount?: LinearInAccount;
};

/** The refresh token in the account before a renewal, and when it was written. It can be an older turn, when an earlier publish failed. */
export type LinearInAccount = { refreshToken: string | null; at: number };

export function createLinearAccountSync(args: LinearAccountSyncArgs) {
  const deviceId = (): string | null => args.getDeviceId?.()?.trim() || null;
  /** The account that was here last. Null after it signed out, undefined when none was seen. */
  let lastUserId: string | null | undefined;
  const accountUserId = (): string | null => {
    const userId = args.getAccountUserId?.()?.trim() || null;
    if (userId) lastUserId = userId;
    return userId;
  };
  const localIsFromAccount = (): boolean => args.localAccountUserId() !== null;
  /** The repository's keys: written to the current address, read from every proved one. */
  const keys = (userId = accountUserId()): RepositoryKeys | null => {
    const current = projectCredentialAccountKeys(args.projectRoot, userId);
    if (current || projectIsThere()) lastKeys.set(userId, current);
    // A folder that is away names no repository, and a sign-out must still reach the account.
    return lastKeys.get(userId) ?? null;
  };
  const projectIsThere = (): boolean => fs.existsSync(args.projectRoot);
  const lastKeys = new Map<string | null, RepositoryKeys | null>();
  const scope = (): string | null => keys()?.write ?? null;
  const logFailure = (operation: string, detail: unknown): void => {
    args.logger?.warn?.("linear_sync.account_vault_sync_failed", { operation, error: describeVaultFailure(detail) });
  };
  const resolveVault = (): AccountVaultBridge | null =>
    safeVault(args.getAccountVault, (error) => logFailure("resolve_vault", error));

  /**
   * The vault item and its decoded value for this project, the newest across
   * its repository's proved addresses, or null when the vault cannot say.
   */
  const readRemote = (vault: AccountVaultBridge, _accountScope: string) => readAccountVaultItemAcross(
    vault,
    keys()?.read ?? [_accountScope],
    { kind: LINEAR_ACCOUNT_VAULT_KIND, key: LINEAR_ACCOUNT_VAULT_KEY },
    decodeLinearAccountCredential,
    logFailure,
  );

  /**
   * Where a connection is published: every address of the repository this
   * computer proved, the current one first. An OAuth refresh token rotates on
   * every exchange, and the renewal claim is made on the item that was read
   * (which can sit under an earlier address): publishing the new turn to
   * every proved address keeps the claimed item and every copy another
   * computer reads on the same turn, so nobody renews again with a spent
   * token. A computer that proved only one address sees it there too.
   */
  const publishScopes = (accountScope: string): readonly string[] => keys()?.read ?? [accountScope];

  /** Counts the sign-ins and sign-outs that ended or replaced the connection on this machine. */
  let connectionTurn = 0;
  /** Counts the times that this computer left the account. */
  let accountTurn = 0;
  /**
   * A check that stays true until the connection is replaced. Take it before an
   * `await`. What came from the account ends when this computer leaves it, also
   * while the store can't be read and still holds it. A connection made here
   * stays: Linear has spent its old refresh token, so its renewal must be saved.
   */
  const watchConnection = (): (() => boolean) => {
    const turn = connectionTurn;
    const accountTurnAtStart = args.holdsAccountCredential() ? accountTurn : null;
    return () => turn === connectionTurn && (accountTurnAtStart === null || accountTurnAtStart === accountTurn);
  };
  /** What the vault answered is adopted only when no sign-in or sign-out, of Linear or of the account, came during the read. */
  const watchAdoption = (): (() => boolean) => {
    const isSameConnection = watchConnection();
    const userId = accountUserId();
    return () => isSameConnection() && accountUserId() === userId;
  };

  const accountTarget = (): LinearAccountTarget | null => {
    const accountScope = scope();
    const userId = accountUserId();
    return accountScope && userId ? { userId, scopes: publishScopes(accountScope) } : null;
  };

  /** Only in memory: the refresh token of the account's copy that Linear refused here. */
  let refusedRefreshToken: string | null = null;
  /** The account has a later turn of the connection that this machine gave to it, or a sign-in that replaced it. */
  const isTurnOfShared = (local: LinearAccountCredential, remote: LinearAccountCredential, userId: string): boolean =>
    args.sharedWith() === userId && vaultIsNewerOAuth(local, remote);

  let publishTurn = 0;
  /** Removals from the account that still run or wait for another try. */
  let removalsPending = 0;
  /** The removal that the account has not taken at every address. The next sync tries it again. */
  const owedRemoval = createLinearOwedRemoval({ projectRoot: args.projectRoot, onFailure: logFailure });
  type VaultWrite = () => Promise<{ ok: boolean; message?: string; stale?: boolean }>;
  /**
   * Guards the writes of one publish. A later publish or a different account
   * ends it, so a write that waits or tries again never undoes a later
   * sign-out. No account is only a failed try: an account store that cannot be
   * read for a moment also reads as signed out.
   */
  const startPublish = (target: { userId: string }): ((write: VaultWrite) => ReturnType<VaultWrite>) => {
    publishTurn += 1;
    const turn = publishTurn;
    return async (write) => {
      const userId = accountUserId();
      if (turn !== publishTurn || (userId && userId !== target.userId)) return { ok: true };
      return userId ? await write() : { ok: false, message: "The account can't be read now." };
    };
  };

  const vaultWriteOptions = { getAccountVault: args.getAccountVault, logger: args.logger, logEvent: "linear_sync.account_vault_sync_failed" };

  /**
   * Put this machine's connection in the vault. An OAuth connection names this
   * machine as the one that renews it: it is published only on a sign-in here
   * or by the owner after it renews. The answer comes when no write tries any
   * more, and never rejects.
   */
  const publish = (record: LinearAccountCredential, target: LinearAccountTarget): Promise<unknown> => {
    const guarded = startPublish(target);
    const turn = publishTurn;
    const startedAt = Date.now();
    let left = target.scopes.length;
    const owner = record.authMode === "oauth" ? deviceId() : null;
    return Promise.all(target.scopes.map((address) =>
      fireAndForgetVaultWrite(vaultWriteOptions, "set", (vault) => guarded(async () => {
        const written = await vault.set(
          address,
          LINEAR_ACCOUNT_VAULT_KIND,
          LINEAR_ACCOUNT_VAULT_KEY,
          encodeLinearAccountCredential(record),
          { refreshOwner: owner, expectedAccountUserId: target.userId },
        );
        if (written.ok && turn === publishTurn) {
          recordSharedWith(target.userId);
          left -= 1;
          if (left === 0) {
            // A sign-in replaced the connection that still had to go, but not one that the person disconnected after it.
            const signIn = waitingSignInFor(target.userId);
            const owed = owedRemoval.read(target.userId);
            if (signIn && owed && owed.askedAt <= signIn.at) owedRemoval.clear(target.userId, owed);
            signInNote.save({ userId: target.userId, scopes: target.scopes, at: signIn?.at ?? startedAt, state: "sent" });
            doneRemoval.clear();
          }
        }
        return written;
      }))));
  };

  const recordSharedWith = (userId: string | null): void => {
    try {
      if (args.sharedWith() !== userId) args.setSharedWith(userId);
    } catch (error) {
      logFailure("record_shared_with", error);
    }
  };

  const signInNotes = LINEAR_STORES.map((store) => ({ store, note: createLinearSignInNote({ projectRoot: args.projectRoot, store, onFailure: logFailure }) }));
  /** How far the sign-in in this store came on its way to the account. */
  const signInNote = signInNotes.find(({ store }) => store === args.store)!.note;
  const doneRemoval = createLinearDoneRemoval({ projectRoot: args.projectRoot, onFailure: logFailure });
  /** The sign-in in this store that the account has not taken at every address. */
  const waitingSignInFor = (userId: string): LinearSignInNote | null => {
    const signIn = signInNote.read();
    return signIn?.state === "waiting" && (signIn.userId ?? userId) === userId ? signIn : null;
  };
  /** `newerConnection` for a connection made here and the account's newest item. */
  const newerForSignIn = (note: LinearSignInNote | null, account: { userId: string; scopes: readonly string[]; changedAt: number }): ReturnType<typeof newerConnection> => {
    const isTaken = args.sharedWith() === account.userId;
    // The account took it before DAEX kept these notes, or a disconnect in the other process here ended the note.
    if (!note) return isTaken ? "account" : "unknown";
    // One address is enough for the account to have it. The others still wait.
    const state = note.state === "waiting" && isTaken ? "sent" : note.state;
    return newerConnection(note.userId === null ? null : { ...note, userId: note.userId, state }, account);
  };
  /** Another computer, or the other process here, removed the connection from the account after the account got it. */
  const removedElsewhere = (): void => {
    // A publish that still tries must not bring it back.
    publishTurn += 1;
    signInNote.clear();
    args.clearFromAccount();
    args.logger?.info?.("linear_sync.account_vault_removed_elsewhere", {});
  };
  /** Shares a sign-in made here. A removal that is still owed stays owed until the account took the new connection. */
  const publishSignIn = (record: LinearAccountCredential, at = Date.now()): Promise<unknown> => {
    // A publish of the connection before it that still tries must not bring that one back.
    publishTurn += 1;
    recordSharedWith(null);
    const target = accountTarget();
    const userId = accountUserId() ?? absentUserId() ?? null;
    signInNote.save({ userId, scopes: keys(userId)?.read ?? [], at, state: "waiting" });
    return target ? publish(record, target) : Promise.resolve();
  };
  /** After a sign-in or a disconnect here. */
  const syncChange = (change: Promise<unknown>): void => {
    void change
      .then(() => syncOwnChange(resolveVault(), hydrate))
      .catch((error: unknown) => logFailure("sync_change", error));
  };

  /**
   * What the account still has of an owed removal: the revision for each
   * address, or that a later connection replaced it. Null when the account
   * can't say. `othersAt`: when the newest one that is not `own` was saved.
   * `isWaiting`: a removal of this computer still waits for its upload.
   */
  const readOwed = async (vault: AccountVaultBridge, owed: LinearOwedRemoval, own: LinearAccountCredential | null = null) => {
    const revisions = new Map<string, string | undefined>();
    let isReplaced = false;
    let isWaiting = false;
    let othersAt = 0;
    // The folder can have another repository now, and nobody disconnected that one.
    const current = keys(owed.userId)?.read ?? [];
    const isSameRepository = owed.scopes.length === 0 || current.some((address) => owed.scopes.includes(address));
    // Every address, not only that of the newest copy: a computer can read just one of them.
    for (const address of new Set([...owed.scopes, ...(isSameRepository ? current : [])])) {
      const read = await readAccountVaultItem(
        vault,
        { scope: address, kind: LINEAR_ACCOUNT_VAULT_KIND, key: LINEAR_ACCOUNT_VAULT_KEY },
        decodeLinearAccountCredential,
        logFailure,
      );
      if (!read) return null;
      if (read.item?.deleted === true && !isAccountVaultItemUploaded(read.item)) isWaiting = true;
      if (!read.item || read.item.deleted === true) continue;
      const updatedAt = Date.parse(read.item.updatedAt);
      if (!own || !read.value || !sameCredential(own, read.value)) othersAt = Math.max(othersAt, updatedAt);
      if (updatedAt > owed.askedAt) isReplaced = true;
      else revisions.set(address, read.item.revision);
    }
    return { revisions, isReplaced, isWaiting, othersAt };
  };

  /**
   * Remove the connection from the vault: under every proved address, or an
   * older copy would come back. It stays owed, also over a restart and a
   * sign-out, until a sync saw that the account has all of it. Only the try at
   * the disconnect itself removes what is there. A later one names the
   * revision that it saw (`seen`, or its own read), so it removes nothing that
   * came after the disconnect.
   */
  const remove = (owed: LinearOwedRemoval, seen?: ReadonlyMap<string, string | undefined>): Promise<unknown> => {
    owedRemoval.save(owed);
    const addresses = seen ? [...seen.keys()] : owed.scopes;
    const guarded = startPublish(owed);
    let left = addresses.length;
    let isDisconnectItself = !seen;
    const removals = addresses.map((address) => {
      removalsPending += 1;
      return fireAndForgetVaultWrite(vaultWriteOptions, "remove", (vault) => guarded(async () => {
        let revisions = seen;
        if (!revisions && !isDisconnectItself) {
          const now = await readOwed(vault, owed);
          if (!now) return { ok: false, message: "The account can't be read now." };
          // The next sync decides again.
          if (now.isReplaced || owedRemoval.read(owed.userId)?.askedAt !== owed.askedAt) return { ok: false, stale: true };
          revisions = now.revisions;
          if (!revisions.has(address)) {
            left -= 1;
            return { ok: true };
          }
        }
        const expectedRevision = revisions?.get(address);
        const removed = await vault.remove(address, LINEAR_ACCOUNT_VAULT_KIND, LINEAR_ACCOUNT_VAULT_KEY, {
          expectedAccountUserId: owed.userId,
          ...(expectedRevision ? { expectedRevision } : {}),
        });
        if (removed.ok) left -= 1;
        return removed;
      })).then(() => {
        removalsPending -= 1;
        if (left === 0) doneRemoval.save({ userId: owed.userId });
      });
    });
    isDisconnectItself = false;
    return Promise.all(removals);
  };

  /** Whose session it is while nobody can read the account: null after a sign-out, undefined when nobody can say. */
  const absentUserId = (): string | null | undefined => {
    const absent = args.getAbsentAccountUserId?.();
    return absent === undefined ? lastUserId : absent;
  };

  /** Whose connection a disconnect ends now, also while the account can't be read. Null after a sign-out: the account keeps its own. */
  const removalToAsk = (): LinearOwedRemoval | null => {
    let userId = accountUserId();
    if (!userId) {
      const known = absentUserId();
      userId = known === undefined ? args.localAccountUserId() ?? args.sharedWith() : known;
    }
    if (!userId) return null;
    const addresses = keys(userId);
    // Without a remote, the connection never left this machine.
    if (!addresses && projectIsThere()) return null;
    return { userId, scopes: addresses?.read ?? [], askedAt: Date.now() };
  };

  /** Ends the connection here and in the account. `clear` ends it here, and can throw: the account's copy goes also then, or the next sync would connect this machine again. */
  const disconnect = (clear: () => void): void => {
    // Before the clear: that one forgets whose connection it was.
    const owed = removalToAsk();
    // It also ends a sign-in before it that still waits for the account, in both processes here.
    for (const { note } of signInNotes) note.clear();
    try {
      clear();
    } finally {
      if (owed) syncChange(remove(owed));
      // A publish that still tries must not bring it back.
      else publishTurn += 1;
    }
  };

  /**
   * The account-wide `all/linear_refresh_token/default` row is from before
   * connections were per project. The machine that owns it moves it to the
   * project whose OAuth refresh token it is, then drops it. A row this machine
   * does not own, or no project here matches, is left for its owner.
   */
  const retireLegacyRowIfMine = async (vault: AccountVaultBridge, local: LinearAccountCredential): Promise<void> => {
    const me = deviceId();
    if (!me || local.authMode !== "oauth" || !local.refreshToken) return;
    try {
      const listed = await vault.list(LEGACY_SCOPE);
      if (!listed.ok) return;
      const legacy = listed.value.find((entry) => entry.scope === LEGACY_SCOPE && entry.kind === LEGACY_KIND && entry.key === LEGACY_KEY);
      if (!legacy || legacy.deleted === true) return;
      const owner = legacy.refreshOwner?.trim() || "";
      if (owner && owner !== me) return;
      const got = await vault.get(LEGACY_SCOPE, LEGACY_KIND, LEGACY_KEY);
      if (!got.ok || got.value?.trim() !== local.refreshToken) return;
      const removed = await vault.remove(LEGACY_SCOPE, LEGACY_KIND, LEGACY_KEY);
      if (removed.ok) args.logger?.info?.("linear_sync.account_vault_legacy_row_retired", {});
    } catch (error) {
      logFailure("legacy_retire", error);
    }
  };

  /**
   * Tries the removal that this account still owes again. True when none is
   * left, so the sync can go on.
   */
  const settleOwedRemoval = async (vault: AccountVaultBridge, userId: string, mayGoOn: () => boolean): Promise<boolean> => {
    const owed = owedRemoval.read(userId);
    if (!owed) return true;
    let local: LinearAccountCredential | null = null;
    try {
      const stored = args.readLocal();
      if (stored && !localIsFromAccount()) local = stored;
    } catch (error) {
      logFailure("owed_removal_read_local", error);
    }
    const now = await readOwed(vault, owed, local);
    // A sync that ran at the same time can have started it again, and a sign-in, also in another process, ends it.
    if (!now || !mayGoOn() || removalsPending > 0 || owedRemoval.read(userId)?.askedAt !== owed.askedAt) return false;
    const { revisions, isReplaced, isWaiting, othersAt } = now;
    const signIn = waitingSignInFor(userId);
    if (local && signIn && signIn.at >= owed.askedAt && othersAt <= signIn.at) {
      // The person signed in here again before the account could take the removal. The new connection replaces
      // the old one, also when another computer renewed that one between the disconnect and the sign-in.
      void publishSignIn(local, signIn.at);
      return false;
    }
    // Only this computer has the removal so far, and a sign-out of the account deletes what waits for its upload.
    if (isWaiting && !isReplaced && revisions.size === 0) return false;
    // An item saved after the sign-out here is a new sign-in, or a renewal, of another computer. An older copy at
    // another address stays then too: its removal would be the newest entry, and would hide the new sign-in.
    if (isReplaced || revisions.size === 0) {
      owedRemoval.clear(userId, owed);
      if (!isReplaced) doneRemoval.save({ userId });
      return true;
    }
    try {
      // After a restart, the store can still hold the copy that the disconnect could not remove.
      if (args.readLocal() && localIsFromAccount()) args.clearFromAccount();
    } catch (error) {
      logFailure("owed_removal_clear_local", error);
    }
    void remove(owed, revisions);
    return false;
  };

  /**
   * Reconcile this project's connection with the vault. Runs at account
   * sign-in and on vault sync ticks, never on a request path.
   *
   * - Vault has it, this machine does not: adopt it (the second machine is now connected).
   * - This machine has it, the vault does not: publish it (existing users start
   *   syncing), but not when it was made for another account.
   * - Both, different: the newest change wins for an account-origin copy, and for
   *   a connection made here that the account took (`newerConnection`). A
   *   sign-in here that is newer than the vault's item goes to the account. An
   *   earlier turn of the local OAuth grant is no change, and the item's owner
   *   then publishes its own again.
   * - A connection made here that this account never had is kept, and the
   *   collision logged.
   * - A tombstone follows the same rule: it is the newest change, or older than
   *   the sign-in here, or not about this connection.
   *
   * A removal that is still owed comes first.
   */
  const hydrate = async (): Promise<void> => {
    const userId = accountUserId();
    const accountScope = scope();
    if (!userId || !accountScope || !projectIsThere()) return;
    // The vault still has the connection that was removed here.
    if (removalsPending > 0) return;
    const vault = resolveVault();
    if (!vault) return;
    const mayAdopt = watchAdoption();
    if (!(await settleOwedRemoval(vault, userId, mayAdopt))) return;
    const remote = await readRemote(vault, accountScope);
    if (!remote || !mayAdopt() || removalsPending > 0) return;

    let local: LinearAccountCredential | null;
    let fromAccount: boolean;
    try {
      local = args.readLocal();
      fromAccount = localIsFromAccount();
    } catch (error) {
      logFailure("hydrate_read_local", error);
      return;
    }

    try {
      const note = local && !fromAccount ? signInNote.read() : null;
      const signIn = local && !fromAccount ? waitingSignInFor(userId) : null;
      const remoteAt = Date.parse(remote.item?.updatedAt ?? "");
      const scopes = publishScopes(accountScope);
      const madeFor = note?.userId ?? (fromAccount ? null : args.sharedWith());
      const isOfAnotherAccount = madeFor !== null && madeFor !== userId;
      const newer = fromAccount ? "account" : newerForSignIn(note, { userId, scopes, changedAt: remoteAt });
      if (remote.item?.deleted === true) {
        if (!local) return;
        if (signIn && (remoteAt <= signIn.at || doneRemoval.read()?.userId === userId)) {
          // The removal was for the connection before this sign-in.
          void publishSignIn(local, signIn.at);
        } else if (note && newer === "here") {
          void publishSignIn(local, note.at);
        } else if (newer === "account") {
          removedElsewhere();
        } else if (signIn) {
          // This account never had it, and the removal came later. It stays on this machine only.
          signInNote.clear();
        }
        return;
      }
      if (remote.item) doneRemoval.clear();
      if (!remote.value) {
        if (remote.item) {
          // An item ADE cannot read is never overwritten: it may be a newer format, or withheld from this computer.
          args.logger?.warn?.("linear_sync.account_vault_unreadable", {});
          return;
        }
        const target = accountTarget();
        if (local && !fromAccount && !isOfAnotherAccount && target) {
          void publish(local, target);
          await retireLegacyRowIfMine(vault, local);
        }
        return;
      }
      if (!local) {
        // Linear refused this one here. The account gets another turn or another sign-in first.
        if (args.hasEnvToken() || (refusedRefreshToken !== null && remote.value.refreshToken === refusedRefreshToken)) return;
        args.writeFromAccount(remote.value, userId);
        args.logger?.info?.("linear_sync.account_vault_adopted", { authMode: remote.value.authMode });
        return;
      }
      if (signIn && sameCredential(local, remote.value)) {
        // An address has not taken this sign-in yet.
        void publishSignIn(local, signIn.at);
        return;
      }
      // A sign-in of another computer came after the one here, so a removal after that one is not for this one.
      if (signIn && remoteAt > signIn.at) signInNote.clear();
      const me = deviceId();
      const owner = remote.item?.refreshOwner?.trim() || "";
      if (sameCredential(local, remote.value)) {
        // Another computer renews it now, so this copy is the account's: without the account, it must not be renewed here.
        if (!fromAccount && me && owner && owner !== me) args.writeFromAccount(remote.value, userId);
        else if (!fromAccount) {
          recordSharedWith(userId);
          const saved = savedConnection(userId, scopes, remote.item);
          if (saved && !isDeepStrictEqual(signInNote.read(), saved)) signInNote.save(saved);
        }
        return;
      }
      if (note && newer === "here") {
        // The account missed this sign-in: it could not take it then, or a sign-out came before the upload.
        void publishSignIn(local, note.at);
        return;
      }
      if (newer === "account" ? !vaultCanBeOlderTurn(local, remote.value) : isTurnOfShared(local, remote.value, userId)) {
        // A publish that still tries must not bring the connection before this one back.
        publishTurn += 1;
        // This one is no turn of a grant that a renewal here can still exchange, so that renewal ends too.
        if (!remote.value.refreshToken) connectionTurn += 1;
        args.writeFromAccount(remote.value, userId);
        args.logger?.info?.("linear_sync.account_vault_adopted", { authMode: remote.value.authMode });
        return;
      }
      if (fromAccount) return;
      if (me && owner === me && local.authMode === "oauth" && !isOfAnotherAccount) {
        // This machine renews this connection; its copy is the newest turn.
        const target = accountTarget();
        if (target && !vaultIsNewerOAuth(local, remote.value)) void publish(local, target);
        return;
      }
      args.logger?.warn?.("linear_sync.account_vault_collision", {
        localAuthMode: local.authMode,
        accountAuthMode: remote.value.authMode,
      });
    } catch (error) {
      logFailure("hydrate", error);
    }
  };

  /**
   * Before an OAuth refresh: may this machine exchange its refresh token, and
   * should the result be shared?
   *
   * The shared grant is the vault's when this machine's copy came from it or
   * carries the same refresh token. On it, only the owner renews; a non-owner
   * adopts the owner's newer turn instead. A grant made on this machine alone
   * (a collision, or no DAEX account) renews freely and stays here. A copy from
   * the account, and a connection that this machine gave to the account, waits
   * while nobody can say who owns it (the DAEX session expired, the vault does
   * not answer): an exchange would spend the only refresh token of all
   * machines, and the new one could not be shared.
   */
  const isShared = (local: LinearAccountCredential, remote: LinearAccountCredential, userId: string): boolean =>
    localIsFromAccount()
    || (remote.refreshToken !== null && remote.refreshToken === local.refreshToken)
    || isTurnOfShared(local, remote, userId);

  const planRefresh = async (local: LinearAccountCredential): Promise<LinearRefreshPlan> => {
    const accountScope = scope();
    const userId = accountUserId();
    const vault = resolveVault();
    const fromAccount = args.holdsAccountCredential();
    const undecided: LinearRefreshPlan = { renew: false, publish: false, undecided: true };
    /** The account has no owner for it: only this machine's own connection renews. Hydrate shares it, on its own schedule. */
    const withoutOwner: LinearRefreshPlan = fromAccount ? undecided : { renew: true, publish: false };
    /** The account of this session, or of one that expired, has this connection. After a sign-out, and with another account, it is on its own. */
    const isGivenToAccount = (): boolean => {
      const sharedWith = args.sharedWith();
      const userId = accountUserId() ?? args.getAbsentAccountUserId?.();
      return sharedWith !== null && (userId === undefined || userId === sharedWith);
    };
    const withoutAnswer = (): LinearRefreshPlan => (isGivenToAccount() ? undecided : withoutOwner);
    if (!accountScope || !userId || !vault) return withoutAnswer();
    // Its removal is still owed. A renewed turn, or a claim, would look like a new sign-in and stop that.
    if (owedRemoval.read(userId)) return withoutAnswer();
    const isSameConnection = watchConnection();
    const mayAdopt = watchAdoption();
    /** The account changed during the plan. While it can't be read, an exchange could spend a grant that it shares. */
    const planWithoutAccount = (): LinearRefreshPlan => (accountUserId() === null && isSameConnection() ? undecided : withoutAnswer());
    let remote = await readRemote(vault, accountScope);
    if (remote && !remote.item && !fromAccount && isGivenToAccount() && mayAdopt()) {
      // The list is not here yet, or the folder has another repository now. Only a list that is up to date says that
      // the account has no connection for it. Then this one renews, and the account gets the new turn.
      const synced = await vault.sync({ maxAgeMs: 0 });
      if (synced.ok && synced.value === "ready") {
        remote = await readRemote(vault, accountScope);
        if (remote && !remote.item && mayAdopt()) return { renew: true, publish: true, inAccount: { refreshToken: null, at: 0 } };
      }
    }
    if (!mayAdopt()) return planWithoutAccount();
    if (!remote) return withoutAnswer();
    if (remote.item?.deleted === true) return withoutOwner;
    // The list is not here yet, or the item can't be read: that does not say that nobody else has it.
    if (!remote.item || !remote.value || !remote.raw) return withoutAnswer();
    if (!isShared(local, remote.value, userId)) return { renew: true, publish: false };

    if (vaultIsNewerOAuth(local, remote.value)) {
      // The owner already renewed; take its turn rather than exchanging an old token.
      args.writeFromAccount(remote.value, userId);
      return { renew: false, publish: false };
    }
    const verdict = await decideRotatingRenewal({
      vault,
      deviceId: deviceId(),
      // The claim is made on the item that was read, wherever it lives.
      ref: { scope: remote.scope, kind: LINEAR_ACCOUNT_VAULT_KIND, key: LINEAR_ACCOUNT_VAULT_KEY },
      expiresAtMs: expiryMs(remote.value),
      currentValue: remote.raw,
      logger: args.logger,
      logContext: { source: "linear_oauth" },
    });
    if (!mayAdopt()) return planWithoutAccount();
    if (verdict.renew) {
      // Without a sync identity, this machine is the only one that renews its own connection.
      const mustKnowOwner = fromAccount || (deviceId() !== null && isGivenToAccount());
      return mustKnowOwner && !verdict.shared ? undecided : { renew: true, publish: true, inAccount: { refreshToken: remote.value.refreshToken, at: Date.parse(remote.item.updatedAt) } };
    }
    // The vault may have moved while deciding; pick up the owner's turn. Its grant is the account's here, also before that turn.
    const after = await readRemote(vault, accountScope);
    const isOthers = !fromAccount && verdict.reason === "other_owner";
    if (mayAdopt() && after?.value && (vaultIsNewerOAuth(local, after.value) || (isOthers && sameCredential(local, after.value)))) {
      args.writeFromAccount(after.value, userId);
    }
    return { renew: false, publish: false };
  };

  /**
   * Inside the machine-local refresh lock, just before exchanging: has a
   * sibling process here (or the owner elsewhere) already published a newer
   * turn of this grant? Then take it and do not exchange. Reads the local vault
   * cache only, so the lock is held for one round trip to the brain.
   */
  const adoptNewerTurn = async (local: LinearAccountCredential): Promise<boolean> => {
    const accountScope = scope();
    const userId = accountUserId();
    const vault = resolveVault();
    if (!accountScope || !userId || !vault) return false;
    const mayAdopt = watchAdoption();
    const remote = await readRemote(vault, accountScope);
    if (!mayAdopt() || !remote?.value || !isShared(local, remote.value, userId) || !vaultIsNewerOAuth(local, remote.value)) return false;
    args.writeFromAccount(remote.value, userId);
    return true;
  };

  /**
   * One try to give the account a renewed turn, under every proved address
   * (`publishScopes`). It replaces only what was there when the renewal began
   * (`spent`, and `inAccount`). A sign-in or a disconnect that reached the
   * account during the exchange stays, and the shared connection follows it here.
   */
  const writeRenewed = async (vault: AccountVaultBridge, record: LinearAccountCredential, target: LinearAccountTarget, spent: string, inAccount: LinearInAccount): ReturnType<VaultWrite> => {
    const isCurrent = watchConnection();
    const ref = { kind: LINEAR_ACCOUNT_VAULT_KIND, key: LINEAR_ACCOUNT_VAULT_KEY };
    const seen: Array<{ address: string; revision: string | undefined; at: number; value: LinearAccountCredential | null; deleted: boolean }> = [];
    for (const address of target.scopes) {
      const read = await readAccountVaultItem(vault, { scope: address, ...ref }, decodeLinearAccountCredential, logFailure);
      if (!read) return { ok: false, message: "The account can't be read now." };
      seen.push({ address, revision: read.revision, at: read.item ? Date.parse(read.item.updatedAt) : 0, value: read.value, deleted: read.item?.deleted === true });
    }
    // The person disconnected it during the renewal, in another process.
    if (!isCurrent() || owedRemoval.read(target.userId)) return { ok: true };
    const newestAt = Math.max(...seen.map(({ at }) => at));
    // An older entry at another address is not news. It gets the new turn too.
    const news = seen
      .filter(({ at, value }) => at > 0 && (at === newestAt || at > inAccount.at)
        && (!value?.refreshToken || ![spent, inAccount.refreshToken, record.refreshToken].includes(value.refreshToken)))
      .sort((left, right) => right.at - left.at)[0];
    if (news) {
      if (news.deleted) {
        // As in hydrate: the removal is for this connection only when the account had it.
        if (localIsFromAccount() || args.sharedWith() === target.userId) removedElsewhere();
      } else if (news.value && (localIsFromAccount() || args.sharedWith() === target.userId)) {
        args.writeFromAccount(news.value, target.userId);
      }
      return { ok: true };
    }
    for (const { address, revision } of seen) {
      const written = await vault.set(address, ref.kind, ref.key, encodeLinearAccountCredential(record), {
        refreshOwner: deviceId(),
        expectedAccountUserId: target.userId,
        ...(revision ? { expectedRevision: revision } : {}),
      });
      // Also when the item changed after the read: the next try looks at the new one.
      if (!written.ok) return { ok: false, message: written.message };
      if (isCurrent() && !localIsFromAccount()) recordSharedWith(target.userId);
    }
    return { ok: true };
  };

  /**
   * Publish a renewed turn and wait for the first attempt, so a sibling
   * process waiting on the refresh lock finds it. Falls back to the retried
   * fire-and-forget write.
   */
  const publishNow = async (record: LinearAccountCredential, target: LinearAccountTarget, spent: string, inAccount: LinearInAccount): Promise<void> => {
    const guarded = startPublish(target);
    const turn = publishTurn;
    const vault = resolveVault();
    if (vault) {
      try {
        if ((await guarded(() => writeRenewed(vault, record, target, spent, inAccount))).ok) return;
      } catch (error) {
        logFailure("publish_renewed", error);
      }
      if (turn !== publishTurn) return;
    }
    void fireAndForgetVaultWrite(vaultWriteOptions, "set", (again) => guarded(() => writeRenewed(again, record, target, spent, inAccount)));
  };

  const storage = (): IntegrationCredentialStorage => describeIntegrationCredentialStorage({
    scope: scope(),
    perProject: true,
    signedIn: Boolean(accountUserId()),
    hasVault: Boolean(resolveVault()),
  });

  return {
    publish: (record: LinearAccountCredential): void => syncChange(publishSignIn(record)),
    disconnect,
    publishNow,
    hydrate,
    planRefresh,
    adoptNewerTurn,
    storage,
    watchConnection,
    accountTarget,
    localIsFromAccount,
    /** Linear refused this refresh token of the account's copy. Hydrate does not bring that copy back. */
    refused(refreshToken: string): void {
      refusedRefreshToken = refreshToken;
    },
    /** A sign-in or a sign-out here. A vault read or a renewal of the connection before it, still running, must not bring that one back. */
    connectionReplaced(): void {
      connectionTurn += 1;
    },
    /** This computer signed out of the account. A later disconnect is not for that account, and what came from it is no longer in use. */
    accountLeft(): void {
      lastUserId = null;
      accountTurn += 1;
    },
  };
}

export type LinearAccountSync = ReturnType<typeof createLinearAccountSync>;
