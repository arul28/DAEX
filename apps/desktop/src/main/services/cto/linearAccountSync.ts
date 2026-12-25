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
import type { RepositoryKeys } from "../../../shared/repositoryAliases";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import { readAccountVaultItem, readAccountVaultItemAcross, safeVault } from "../account/accountVaultRead";
import { describeVaultFailure, fireAndForgetVaultWrite } from "../account/vaultWrite";
import { decideRotatingRenewal } from "../account/rotatingCredentialOwner";
import { createLinearOwedRemoval, type LinearOwedRemoval } from "./linearOwedRemoval";
import {
  describeIntegrationCredentialStorage,
  projectCredentialAccountKeys,
  type IntegrationCredentialStorage,
} from "../account/integrationCredentialStorage";

const LINEAR_ACCOUNT_VAULT_KIND = "integration";
const LINEAR_ACCOUNT_VAULT_KEY = "linear";
/** The account-wide row ADE wrote before connections were per project. */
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
  /** An environment token stays authoritative on this machine. */
  hasEnvToken: () => boolean;
  /** Store a connection that came from the vault, marked account-origin. Never publishes. */
  writeFromAccount: (record: LinearAccountCredential, accountUserId: string) => void;
  /** Drop an account-origin connection another machine removed. Never publishes. */
  clearFromAccount: () => void;
};

function encodeLinearAccountCredential(record: LinearAccountCredential): string {
  return JSON.stringify({
    v: 1,
    authMode: record.authMode,
    token: record.token,
    refreshToken: record.authMode === "oauth" ? record.refreshToken : null,
    expiresAt: record.authMode === "oauth" ? record.expiresAt : null,
    ...(record.authMode === "oauth" && record.clientId?.trim() ? { clientId: record.clientId.trim() } : {}),
  });
}

function decodeLinearAccountCredential(raw: string | null | undefined): LinearAccountCredential | null {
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

/** The account, and its keys for this repository, that a write belongs to from the moment the work for it starts. */
export type LinearAccountTarget = { userId: string; scopes: readonly string[] };

export type LinearRefreshPlan = {
  /** May this machine exchange the refresh token now? */
  renew: boolean;
  /** Nobody could say who renews. Ask again at the next read. */
  undecided?: boolean;
  /** Should a renewed (or cleared) connection be published for other machines? */
  publish: boolean;
};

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
  /** A check that stays true until the connection is replaced. Take it before an `await`. */
  const watchConnection = (): (() => boolean) => {
    const turn = connectionTurn;
    return () => turn === connectionTurn;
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

  let publishTurn = 0;
  /** Removals from the account that still run or wait for another try. */
  let removalsPending = 0;
  /** The removal that the account has not taken at every address. The next sync tries it again. */
  const owedRemoval = createLinearOwedRemoval({ projectRoot: args.projectRoot, onFailure: logFailure });
  type VaultWrite = () => Promise<{ ok: boolean; message?: string }>;
  /**
   * Guards the writes of one publish. A later publish or a different account
   * ends it, so a write that waits or tries again never undoes a later
   * sign-out. No account is only a failed try: an account store that cannot be
   * read for a moment also reads as signed out.
   */
  const startPublish = (target: LinearAccountTarget): ((write: VaultWrite) => ReturnType<VaultWrite>) => {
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
   * or by the owner after it renews.
   */
  const publish = (record: LinearAccountCredential, target = accountTarget()): void => {
    // The new connection replaces the one that had to go. Another account still owes its own.
    if (!target || owedRemoval.read()?.userId === target.userId) owedRemoval.clear();
    if (!target) return;
    const guarded = startPublish(target);
    const owner = record.authMode === "oauth" ? deviceId() : null;
    for (const address of target.scopes) {
      void fireAndForgetVaultWrite(vaultWriteOptions, "set", (vault) => guarded(() => vault.set(
        address,
        LINEAR_ACCOUNT_VAULT_KIND,
        LINEAR_ACCOUNT_VAULT_KEY,
        encodeLinearAccountCredential(record),
        { refreshOwner: owner, expectedAccountUserId: target.userId },
      )));
    }
  };

  /**
   * Remove the connection from the vault: under every proved address, or an
   * older copy would come back. It stays owed, also over a restart, until the
   * account took all of it. A later try gives `revisions`: the items that it
   * saw, so it removes nothing that came after them.
   */
  const remove = (owed: LinearOwedRemoval, revisions?: ReadonlyMap<string, string | undefined>): void => {
    owedRemoval.save(owed);
    const addresses = revisions ? [...revisions.keys()] : owed.scopes;
    const guarded = startPublish({ userId: owed.userId, scopes: addresses });
    let left = addresses.length;
    for (const address of addresses) {
      const expectedRevision = revisions?.get(address);
      removalsPending += 1;
      void fireAndForgetVaultWrite(vaultWriteOptions, "remove", (vault) => guarded(async () => {
        const removed = await vault.remove(address, LINEAR_ACCOUNT_VAULT_KIND, LINEAR_ACCOUNT_VAULT_KEY, {
          expectedAccountUserId: owed.userId,
          ...(expectedRevision ? { expectedRevision } : {}),
        });
        if (removed.ok) left -= 1;
        return removed;
      })).then(() => {
        removalsPending -= 1;
        if (left === 0) owedRemoval.clear(owed);
      });
    }
  };

  /** Whose connection a disconnect ends now, also while the account can't be read. Null after a sign-out: the account keeps its own. */
  const removalToAsk = (): LinearOwedRemoval | null => {
    let userId = accountUserId();
    if (!userId) {
      const absent = args.getAbsentAccountUserId?.();
      const known = absent === undefined ? lastUserId : absent;
      userId = known === undefined ? args.localAccountUserId() : known;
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
    try {
      clear();
    } finally {
      if (owed) remove(owed);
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
    const owed = owedRemoval.read();
    if (owed?.userId !== userId) return true;
    const revisions = new Map<string, string | undefined>();
    let isReplaced = false;
    // Every address, not only that of the newest copy: a computer can read just one of them.
    for (const address of new Set([...owed.scopes, ...(keys()?.read ?? [])])) {
      const read = await readAccountVaultItem(
        vault,
        { scope: address, kind: LINEAR_ACCOUNT_VAULT_KIND, key: LINEAR_ACCOUNT_VAULT_KEY },
        decodeLinearAccountCredential,
        logFailure,
      );
      if (!read) return false;
      if (!read.item || read.item.deleted === true) continue;
      if (Date.parse(read.item.updatedAt) > owed.askedAt) isReplaced = true;
      else revisions.set(address, read.item.revision);
    }
    // A sync that ran at the same time can have started it again, and a sign-in, also in another process, ends it.
    if (!mayGoOn() || removalsPending > 0 || owedRemoval.read()?.askedAt !== owed.askedAt) return false;
    // An item saved after the sign-out here is a new sign-in, or a renewal, of another computer. An older copy at
    // another address stays then too: its removal would be the newest entry, and would hide the new sign-in.
    if (isReplaced || revisions.size === 0) {
      owedRemoval.clear(owed);
      return true;
    }
    try {
      // After a restart, the store can still hold the copy that the disconnect could not remove.
      if (args.readLocal() && localIsFromAccount()) args.clearFromAccount();
    } catch (error) {
      logFailure("owed_removal_clear_local", error);
    }
    remove(owed, revisions);
    return false;
  };

  /**
   * Reconcile this project's connection with the vault. Runs at account
   * sign-in and on vault sync ticks, never on a request path.
   *
   * - Vault has it, this machine does not: adopt it (the second machine is now connected).
   * - This machine has it, the vault does not: publish it (existing users start syncing).
   * - Both, different: an account-origin copy takes the vault's newer turn; this
   *   machine's own connection is kept and the collision logged, unless this
   *   machine is the item's owner, in which case it republishes its own.
   * - A tombstone drops an account-origin copy, never this machine's own.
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
      if (remote.item?.deleted === true) {
        if (local && fromAccount) {
          // A publish that still tries must not bring it back.
          publishTurn += 1;
          args.clearFromAccount();
          args.logger?.info?.("linear_sync.account_vault_removed_elsewhere", {});
        }
        return;
      }
      if (!remote.value) {
        if (remote.item && remote.raw !== null) {
          // An item ADE cannot read is never overwritten: it may be a newer format.
          args.logger?.warn?.("linear_sync.account_vault_unreadable", {});
          return;
        }
        if (local && !fromAccount) {
          publish(local);
          await retireLegacyRowIfMine(vault, local);
        }
        return;
      }
      if (!local) {
        if (args.hasEnvToken()) return;
        args.writeFromAccount(remote.value, userId);
        args.logger?.info?.("linear_sync.account_vault_adopted", { authMode: remote.value.authMode });
        return;
      }
      const me = deviceId();
      const owner = remote.item?.refreshOwner?.trim() || "";
      if (sameCredential(local, remote.value)) {
        // Another computer renews it now, so this copy is the account's: without the account, it must not be renewed here.
        if (!fromAccount && me && owner && owner !== me) args.writeFromAccount(remote.value, userId);
        return;
      }
      if (fromAccount) {
        if (remote.value.authMode === "manual" || local.authMode === "manual" || vaultIsNewerOAuth(local, remote.value)) {
          args.writeFromAccount(remote.value, userId);
          args.logger?.info?.("linear_sync.account_vault_adopted", { authMode: remote.value.authMode });
        }
        return;
      }
      if (me && owner === me && local.authMode === "oauth") {
        // This machine renews this connection; its copy is the newest turn.
        if (!vaultIsNewerOAuth(local, remote.value)) publish(local);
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
   * the account waits while nobody can say who owns it (the DAEX session
   * expired, the vault does not answer): an exchange would spend the owner's
   * only refresh token.
   */
  const isShared = (local: LinearAccountCredential, remote: LinearAccountCredential): boolean =>
    localIsFromAccount() || (remote.refreshToken !== null && remote.refreshToken === local.refreshToken);

  const planRefresh = async (local: LinearAccountCredential): Promise<LinearRefreshPlan> => {
    const accountScope = scope();
    const userId = accountUserId();
    const vault = resolveVault();
    const fromAccount = localIsFromAccount();
    const undecided: LinearRefreshPlan = { renew: false, publish: false, undecided: true };
    /** Without the account's answer, only this machine's own connection renews. Hydrate shares it, on its own schedule. */
    const withoutOwner: LinearRefreshPlan = fromAccount ? undecided : { renew: true, publish: false };
    if (!accountScope || !userId || !vault) return withoutOwner;
    const isSameConnection = watchConnection();
    const mayAdopt = watchAdoption();
    /** The account changed during the plan. While it can't be read, an exchange could spend a grant that it shares. */
    const planWithoutAccount = (): LinearRefreshPlan => (accountUserId() === null && isSameConnection() ? undecided : withoutOwner);
    const remote = await readRemote(vault, accountScope);
    if (!mayAdopt()) return planWithoutAccount();
    if (!remote || remote.item?.deleted === true || !remote.value || !remote.raw) return withoutOwner;
    if (!isShared(local, remote.value)) return { renew: true, publish: false };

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
    if (verdict.renew) return fromAccount && !verdict.shared ? undecided : { renew: true, publish: true };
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
    if (!mayAdopt() || !remote?.value || !isShared(local, remote.value) || !vaultIsNewerOAuth(local, remote.value)) return false;
    args.writeFromAccount(remote.value, userId);
    return true;
  };

  /**
   * Publish a renewed turn and wait for the first attempt, so a sibling
   * process waiting on the refresh lock finds it. Falls back to the retried
   * fire-and-forget write.
   */
  const publishNow = async (record: LinearAccountCredential, target: LinearAccountTarget): Promise<void> => {
    const owner = deviceId();
    const vault = resolveVault();
    if (vault) {
      const guarded = startPublish(target);
      const turn = publishTurn;
      try {
        // The renewed turn, under every proved address (`publishScopes`).
        let allWritten = true;
        for (const address of target.scopes) {
          const written = await guarded(() => vault.set(
            address,
            LINEAR_ACCOUNT_VAULT_KIND,
            LINEAR_ACCOUNT_VAULT_KEY,
            encodeLinearAccountCredential(record),
            { refreshOwner: owner, expectedAccountUserId: target.userId },
          ));
          allWritten = allWritten && written.ok;
        }
        if (allWritten) return;
      } catch {
        // Retried below.
      }
      if (turn !== publishTurn) return;
    }
    publish(record, target);
  };

  const storage = (): IntegrationCredentialStorage => describeIntegrationCredentialStorage({
    scope: scope(),
    perProject: true,
    signedIn: Boolean(accountUserId()),
    hasVault: Boolean(resolveVault()),
  });

  return {
    publish,
    disconnect,
    publishNow,
    hydrate,
    planRefresh,
    adoptNewerTurn,
    storage,
    watchConnection,
    accountTarget,
    /** A sign-in or a sign-out here. A vault read or a renewal of the connection before it, still running, must not bring that one back. */
    connectionReplaced(): void {
      connectionTurn += 1;
    },
    /** This computer signed out of the account. A later disconnect is not for that account. */
    accountLeft(): void {
      lastUserId = null;
    },
  };
}

export type LinearAccountSync = ReturnType<typeof createLinearAccountSync>;
