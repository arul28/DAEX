/**
 * A project's Jira site connection.
 *
 * Each ADE project has its own (`<project>/.ade/secrets`), and it follows the
 * project to every machine on the owner's ADE account: one vault item per
 * project, scope `repo:<host>/<owner>/<repo>`, kind `integration`, key `jira`.
 * A repository with several addresses (a rename, or a DAEX-hosted one that
 * moved to GitHub) has the item under each address this computer proved.
 * A project with no remote has no scope another machine would recognise, so
 * its connection stays here and the status says so.
 *
 * Jira used to be one connection per machine (`~/.ade/secrets`). A project
 * with no connection of its own adopts that one on first read, so nobody is
 * signed out by the move. The machine copy is left where it is: there is no
 * way to know when every project this machine will ever open has adopted it,
 * and an older ADE still reads it there.
 */

import { isDeepStrictEqual } from "node:util";
import type { SyncCredentialStore } from "../../../../../ade-cli/src/services/credentials/credentialStore";
import type { JiraConnectArgs } from "../../../shared/types/jira";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import { readAccountVaultItem, readAccountVaultItemAcross, safeVault } from "../account/accountVaultRead";
import { decodeSharedConnectionState, newerConnection, savedConnection, syncOwnChange, type SharedConnection } from "../account/sharedConnection";
import { isAccountVaultItemUploaded } from "../../../shared/types/accountVault";
import { describeVaultFailure, fireAndForgetVaultWrite } from "../account/vaultWrite";
import {
  describeIntegrationCredentialStorage,
  projectCredentialAccountKeys,
  type IntegrationCredentialStorage,
} from "../account/integrationCredentialStorage";
import { createJiraOwedRemoval, type JiraOwedRemoval } from "./jiraOwedRemoval";

export const JIRA_SITE_URL_KEY = "jira.siteUrl";
export const JIRA_EMAIL_KEY = "jira.email";
export const JIRA_API_TOKEN_KEY = "jira.apiToken";
/** Where the project's connection came from: "device", "account" (the vault) or "legacy" (the machine copy). */
const JIRA_SOURCE_KEY = "jira.credentialSource.v1";
/** How far a connection made here came on its way to the account (`SharedConnection`). It holds no part of the connection. */
const JIRA_SHARED_WITH_KEY = "jira.sharedWith.v1";
const JIRA_CONNECTION_KEYS = [JIRA_SITE_URL_KEY, JIRA_EMAIL_KEY, JIRA_API_TOKEN_KEY, JIRA_SOURCE_KEY, JIRA_SHARED_WITH_KEY] as const;
/** Set once a project has looked at the machine copy, so a disconnect is not undone by re-adopting it. */
const JIRA_LEGACY_ADOPTED_KEY = "jira.legacyAdopted.v1"; // gitleaks:allow — a store key name, not a secret
export const JIRA_ACCOUNT_VAULT_KIND = "integration";
export const JIRA_ACCOUNT_VAULT_KEY = "jira";

type JiraCredentialSource = "device" | "account" | "legacy";

type Logger = {
  info?(event: string, meta?: Record<string, unknown>): void;
  warn?(event: string, meta?: Record<string, unknown>): void;
} | null | undefined;

export type JiraCredentialService = ReturnType<typeof createJiraCredentialService>;

export function encodeJiraCredential(credentials: JiraConnectArgs): string {
  return JSON.stringify({ v: 1, siteUrl: credentials.siteUrl, email: credentials.email, apiToken: credentials.apiToken });
}

export function decodeJiraCredential(raw: string | null | undefined): JiraConnectArgs | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) return null;
    const siteUrl = typeof parsed.siteUrl === "string" ? parsed.siteUrl.trim() : "";
    const email = typeof parsed.email === "string" ? parsed.email.trim() : "";
    const apiToken = typeof parsed.apiToken === "string" ? parsed.apiToken : "";
    return siteUrl && email && apiToken ? { siteUrl, email, apiToken } : null;
  } catch {
    return null;
  }
}

function sameJiraCredential(left: JiraConnectArgs, right: JiraConnectArgs): boolean {
  return left.siteUrl === right.siteUrl && left.email === right.email && left.apiToken === right.apiToken;
}

function readFrom(store: SyncCredentialStore): JiraConnectArgs | null {
  const siteUrl = store.getSync(JIRA_SITE_URL_KEY)?.trim();
  const email = store.getSync(JIRA_EMAIL_KEY)?.trim();
  const apiToken = store.getSync(JIRA_API_TOKEN_KEY);
  return siteUrl && email && apiToken ? { siteUrl, email, apiToken } : null;
}

export function createJiraCredentialService(args: {
  /** This project's store (`<project>/.ade/secrets`). */
  credentialStore: SyncCredentialStore;
  /** The machine store that held the one Jira connection before it was per project. */
  legacyCredentialStore?: SyncCredentialStore | null;
  /** The project, for its account scope. Without it the connection never leaves this machine. */
  projectRoot?: string | null;
  getAccountVault?: () => AccountVaultBridge | null | undefined;
  getAccountUserId?: () => string | null;
  /**
   * Whose session it is while `getAccountUserId` gives nobody: the account of
   * an expired session, null after a sign-out, undefined when nobody can say.
   */
  getAbsentAccountUserId?: () => string | null | undefined;
  logger?: Logger;
}) {
  const store = args.credentialStore;
  /** The account that was here last, for when nobody can say whose session it is. */
  let lastUserId: string | null = null;
  const accountUserId = (): string | null => {
    const userId = args.getAccountUserId?.()?.trim() || null;
    if (userId) lastUserId = userId;
    return userId;
  };
  /** Whose account a connect or disconnect is for, also while the account can't be read. Null after a sign-out. */
  const ownerUserId = (): string | null => {
    const userId = accountUserId();
    if (userId) return userId;
    const absent = args.getAbsentAccountUserId?.();
    return absent === undefined ? lastUserId : absent;
  };
  /** The repository's keys: a connection is saved to, read from and removed at every address this computer proved. */
  const keys = (userId = accountUserId()) => (args.projectRoot ? projectCredentialAccountKeys(args.projectRoot, userId) : null);
  const scope = (): string | null => keys()?.write ?? null;
  const logFailure = (operation: string, detail: unknown): void => {
    args.logger?.warn?.("jira.account_vault_sync_failed", { operation, error: describeVaultFailure(detail) });
  };
  const resolveVault = (): AccountVaultBridge | null =>
    safeVault(args.getAccountVault, (error) => logFailure("resolve_vault", error));

  const readSource = (): JiraCredentialSource => {
    const raw = store.getSync(JIRA_SOURCE_KEY);
    return raw === "account" || raw === "legacy" ? raw : "device";
  };

  const writeLocal = (credentials: JiraConnectArgs | null, source: JiraCredentialSource, shared: SharedConnection | null = null): void => {
    const next: Record<(typeof JIRA_CONNECTION_KEYS)[number], string | null> = {
      [JIRA_SITE_URL_KEY]: credentials?.siteUrl ?? null,
      [JIRA_EMAIL_KEY]: credentials?.email ?? null,
      [JIRA_API_TOKEN_KEY]: credentials?.apiToken ?? null,
      [JIRA_SOURCE_KEY]: credentials ? source : null,
      [JIRA_SHARED_WITH_KEY]: credentials && shared ? JSON.stringify(shared) : null,
    };
    if (store.updateSync) {
      store.updateSync((values) => {
        for (const key of JIRA_CONNECTION_KEYS) {
          const value = next[key];
          if (value === null) delete values[key];
          else values[key] = value;
        }
        values[JIRA_LEGACY_ADOPTED_KEY] = "1";
      });
      return;
    }
    for (const key of JIRA_CONNECTION_KEYS) {
      const value = next[key];
      if (value === null) store.deleteSync(key);
      else store.setSync(key, value);
    }
    store.setSync(JIRA_LEGACY_ADOPTED_KEY, "1");
  };

  const readShared = (): SharedConnection | null => {
    try {
      const value = JSON.parse(store.getSync(JIRA_SHARED_WITH_KEY) ?? "null") as Record<string, unknown> | null;
      return typeof value?.userId === "string" && typeof value.at === "number"
        ? { userId: value.userId, at: value.at, ...decodeSharedConnectionState(value) }
        : null;
    } catch (error) {
      logFailure("read_shared_with", error);
      return null;
    }
  };
  const saveShared = (shared: SharedConnection): void => {
    try {
      if (!isDeepStrictEqual(readShared(), shared)) store.setSync(JIRA_SHARED_WITH_KEY, JSON.stringify(shared));
    } catch (error) {
      logFailure("save_shared_with", error);
    }
  };

  /** It was made here for another account. It works on this computer, and never goes to the account that is here now. */
  const isOfAnotherAccount = (userId: string): boolean => {
    const shared = readShared();
    return shared !== null && shared.userId !== userId;
  };

  /** The project's connection, adopting the machine's old one the first time a project has none. */
  const readLocal = (): JiraConnectArgs | null => {
    const own = readFrom(store);
    if (own) return own;
    const legacyStore = args.legacyCredentialStore;
    if (!legacyStore || store.getSync(JIRA_LEGACY_ADOPTED_KEY)) return null;
    let legacy: JiraConnectArgs | null = null;
    try {
      legacy = readFrom(legacyStore);
    } catch (error) {
      args.logger?.warn?.("jira.legacy_machine_credential_read_failed", { error: describeVaultFailure(error) });
      return null;
    }
    try {
      writeLocal(legacy, "legacy");
      if (legacy) args.logger?.info?.("jira.legacy_machine_credential_adopted", {});
    } catch (error) {
      args.logger?.warn?.("jira.legacy_machine_credential_adopt_failed", { error: describeVaultFailure(error) });
    }
    return legacy;
  };

  const vaultOptions = { getAccountVault: args.getAccountVault, logger: args.logger, logEvent: "jira.account_vault_sync_failed" };

  /** Counts the changes of the connection here, and the account sign-outs. Work that started before one of them must not undo it. */
  let connectionTurn = 0;
  /** The removal that the account has not taken at every address. The next sync tries it again. */
  const owedRemoval = args.projectRoot ? createJiraOwedRemoval({ projectRoot: args.projectRoot, onFailure: logFailure }) : null;

  /** Saves the connection under every proved address, so no computer reads an older one under another address. */
  const publish = (credentials: JiraConnectArgs): Promise<void> => {
    const userId = accountUserId();
    const scopes = userId ? keys(userId)?.read : null;
    if (!userId || !scopes) return Promise.resolve();
    const turn = connectionTurn;
    const owed = owedRemoval?.read(userId) ?? null;
    const before = readShared();
    // The time of the connect itself, also when a later sync tries it again.
    const at = before?.userId === userId && before.state !== "saved" ? before.at : Date.now();
    const writes = scopes.map((address) => fireAndForgetVaultWrite(vaultOptions, "set", async (vault) => {
      if (turn !== connectionTurn) return { ok: false, stale: true };
      const written = await vault.set(address, JIRA_ACCOUNT_VAULT_KIND, JIRA_ACCOUNT_VAULT_KEY, encodeJiraCredential(credentials), { expectedAccountUserId: userId });
      if (written.ok && turn === connectionTurn) saveShared({ userId, scopes, at, state: "sent" });
      return written;
    }));
    return Promise.all(writes).then((saved) => {
      // It replaced what the disconnect before it still had to remove.
      if (owed && saved.every(Boolean)) owedRemoval?.clear(owed);
    });
  };

  /**
   * Removes the connection from the account under every proved address, or an
   * older copy would come back. It stays owed, also over a restart and a
   * sign-out, until a sync saw that the account has all of it. Only the try at
   * the disconnect itself removes what is there; a later one names the
   * revision that it saw (`seen`).
   */
  const remove = (owed: JiraOwedRemoval, seen?: ReadonlyMap<string, string | undefined>): Promise<unknown> => {
    owedRemoval?.save(owed);
    // One try: the next sync looks at the account again before another one.
    const removals = (seen ? [...seen.keys()] : owed.scopes).map((address) => {
      const expectedRevision = seen?.get(address);
      return fireAndForgetVaultWrite({ ...vaultOptions, maxAttempts: 1 }, "remove", (vault) => vault.remove(
        address,
        JIRA_ACCOUNT_VAULT_KIND,
        JIRA_ACCOUNT_VAULT_KEY,
        { expectedAccountUserId: owed.userId, ...(expectedRevision ? { expectedRevision } : {}) },
      ));
    });
    return Promise.all(removals);
  };

  /**
   * Tries the removal that this account still owes again. True when none is
   * left, so the sync can go on: before that, it would adopt the connection
   * that the person disconnected.
   */
  const settleOwedRemoval = async (vault: AccountVaultBridge, userId: string, isCurrent: () => boolean): Promise<boolean> => {
    const owed = owedRemoval?.read(userId);
    if (!owed) return true;
    const local = readLocal();
    const isFromAccount = local !== null && readSource() === "account";
    const connectedAgain = local && !isFromAccount && !isOfAnotherAccount(userId) && owed.connectedAt !== undefined ? { local, at: owed.connectedAt } : null;
    const current = keys(userId)?.read ?? [];
    // The folder can have another repository now, and nobody disconnected that one.
    const isSameRepository = current.some((address) => owed.scopes.includes(address));
    const revisions = new Map<string, string | undefined>();
    let isReplaced = false;
    let isWaiting = false;
    let othersAt = 0;
    for (const address of new Set([...owed.scopes, ...(isSameRepository ? current : [])])) {
      const read = await readAccountVaultItem(
        vault,
        { scope: address, kind: JIRA_ACCOUNT_VAULT_KIND, key: JIRA_ACCOUNT_VAULT_KEY },
        decodeJiraCredential,
        logFailure,
      );
      if (!read) return false;
      if (read.item?.deleted === true && !isAccountVaultItemUploaded(read.item)) isWaiting = true;
      if (!read.item || read.item.deleted === true) continue;
      const updatedAt = Date.parse(read.item.updatedAt);
      if (!connectedAgain || !read.value || !sameJiraCredential(connectedAgain.local, read.value)) othersAt = Math.max(othersAt, updatedAt);
      if (updatedAt > owed.askedAt) isReplaced = true;
      else revisions.set(address, read.item.revision);
    }
    if (!isCurrent() || owedRemoval?.read(userId)?.askedAt !== owed.askedAt) return false;
    if (connectedAgain && othersAt <= connectedAgain.at) {
      void publish(connectedAgain.local);
      return false;
    }
    // Only this computer has the removal so far, and a sign-out deletes what waits for its upload.
    if (isWaiting && !isReplaced && revisions.size === 0) return false;
    // An item saved after the disconnect is a new connection of another computer. An older copy at another
    // address stays then too: its removal would be the newest entry, and would hide the new connection.
    if (isReplaced || revisions.size === 0) {
      owedRemoval?.clear(owed);
      return true;
    }
    // Another process can have adopted it while this one disconnected.
    if (isFromAccount) writeLocal(null, "device");
    void remove(owed, revisions);
    return false;
  };

  /**
   * Reconcile with the vault, at account sign-in and on vault sync ticks.
   *
   * - The newest change wins, a disconnect included, for a connection from the
   *   account and for one made here that the account took (`newerConnection`).
   * - A connect made here that is newer than the account's item goes to the account.
   * - A connection made here goes to an account that has none, but not when it
   *   was made for another account.
   * - A connection made here that this account never had stays on this
   *   computer. The collision is logged, without values.
   *
   * A removal that is still owed comes first.
   */
  const hydrateFromVault = async (): Promise<void> => {
    const userId = accountUserId();
    const accountScope = scope();
    const vault = resolveVault();
    if (!userId || !accountScope || !vault) return;
    const turn = connectionTurn;
    /** A connect, a disconnect or another account since the start of this sync decides, not what the vault said before it. */
    const isCurrent = (): boolean => turn === connectionTurn && accountUserId() === userId;
    try {
      if (!(await settleOwedRemoval(vault, userId, isCurrent))) return;
    } catch (error) {
      logFailure("owed_removal", error);
      return;
    }
    // The newest across the repository's proved addresses (a rename keeps the old one).
    const read = await readAccountVaultItemAcross(
      vault,
      keys()?.read ?? [accountScope],
      { kind: JIRA_ACCOUNT_VAULT_KIND, key: JIRA_ACCOUNT_VAULT_KEY },
      decodeJiraCredential,
      logFailure,
    );
    if (!read || !isCurrent()) return;
    const { item, raw: remoteRaw, value: remote } = read;

    try {
      const local = readLocal();
      const source = local ? readSource() : "device";
      const scopes = keys()?.read ?? [accountScope];
      const newer = source === "account"
        ? "account"
        : newerConnection(readShared(), { userId, scopes, changedAt: Date.parse(item?.updatedAt ?? "") });
      /** A publish that still tries must not bring the connection before this one back. */
      const follow = (next: JiraConnectArgs | null): void => {
        connectionTurn += 1;
        writeLocal(next, "account");
        args.logger?.info?.(next ? "jira.account_vault_adopted" : "jira.account_vault_removed_elsewhere", {});
      };
      if (item?.deleted === true) {
        if (local && newer === "account") follow(null);
        else if (local && newer === "here") void publish(local);
        return;
      }
      if (!remote) {
        // An item ADE cannot read may be a newer format; never write over it.
        if (item && remoteRaw !== null) return;
        if (local && source !== "account" && !isOfAnotherAccount(userId)) void publish(local);
        return;
      }
      if (local && sameJiraCredential(local, remote)) {
        const saved = source === "device" ? savedConnection(userId, scopes, item) : null;
        if (source === "legacy") writeLocal(local, "account");
        else if (saved) saveShared(saved);
        return;
      }
      if (!local || source === "legacy" || newer === "account") follow(remote);
      else if (newer === "here") void publish(local);
      else args.logger?.warn?.("jira.account_vault_collision", {});
    } catch (error) {
      logFailure("hydrate", error);
    }
  };

  /** After a connect or a disconnect here. */
  const syncChange = (change: Promise<unknown>): void => {
    void change
      .then(() => syncOwnChange(resolveVault(), hydrateFromVault))
      .catch((error: unknown) => logFailure("sync_change", error));
  };

  return {
    getCredentials(): JiraConnectArgs | null {
      return readLocal();
    },
    setCredentials(credentials: JiraConnectArgs): void {
      const userId = ownerUserId();
      const scopes = userId ? keys(userId)?.read : null;
      const at = Date.now();
      writeLocal(credentials, "device", userId && scopes ? { userId, scopes, at, state: "waiting" } : null);
      connectionTurn += 1;
      const owed = userId ? owedRemoval?.read(userId) : null;
      if (owed) owedRemoval?.save({ ...owed, connectedAt: at });
      syncChange(publish(credentials));
    },
    clearCredentials(): void {
      writeLocal(null, "device");
      connectionTurn += 1;
      const userId = ownerUserId();
      const scopes = userId ? keys(userId)?.read : null;
      if (userId && scopes) syncChange(remove({ userId, scopes, askedAt: Date.now() }));
    },
    hydrateFromVault,
    /** Drop a connection that came from the account, at sign-out; keep this machine's own. */
    purgeAccountCredentials(): void {
      connectionTurn += 1;
      if (readFrom(store) && readSource() === "account") writeLocal(null, "device");
    },
    storage(): IntegrationCredentialStorage {
      return describeIntegrationCredentialStorage({
        scope: scope(),
        perProject: true,
        signedIn: Boolean(accountUserId()),
        hasVault: Boolean(resolveVault()),
      });
    },
  };
}
