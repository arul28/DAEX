import type { Logger } from "../logging/logger";
import { getErrorMessage } from "../shared/utils";
import type { LinearAccountCredential, LinearAccountSync, LinearAccountTarget } from "./linearAccountSync";
import {
  LinearOAuthRefreshLockTimeoutError,
  withLinearOAuthRefreshLock,
} from "./linearOAuthRefreshLock";
import {
  LINEAR_REFRESH_OWNER_RECHECK_MS,
  linearInvalidGrantLikelyStaleRotation,
  linearTokenNeedsRefresh,
  refreshLinearOAuthAccessToken,
} from "./linearTokenRefresh";

/** Where a credential service keeps the connection that the refresher renews. */
export type LinearTokenRefreshStore = {
  /** The connection in use. The service can answer from its memory. */
  read: () => LinearAccountCredential | null;
  /** The connection in the store now. The service drops the copy in its memory first. */
  reload: () => LinearAccountCredential | null;
  readClient: () => { clientId: string; clientSecret?: string | null } | null;
  waitUntilWritable: () => Promise<boolean>;
  /** The directory of the lock that other DAEX processes use, or null when no other process shares the store. */
  lockDir: string | null;
  /** Never publishes: the refresher does that. */
  saveRenewed: (record: LinearAccountCredential) => void;
  saveRevoked: (options: { publish: boolean }) => void;
};

/**
 * Renews the OAuth access token of a project's Linear connection when it is at
 * or near expiry (Linear tokens expire about 24 hours after sign-in). Both
 * Linear credential services (desktop main and the headless brain) use it over
 * their own store. Linear spends a refresh token on each exchange, so one flow
 * decides who renews, when, and what a refusal means.
 *
 * Concurrent callers share one refresh. A manual token, an environment token
 * and a connection without a refresh token need none.
 */
export function createLinearTokenRefresher(args: {
  logger?: Logger | null;
  accountSync: LinearAccountSync;
  store: LinearTokenRefreshStore;
  fetchImpl?: typeof fetch;
}) {
  const { accountSync, store } = args;
  /** Until when another machine is known to own the refresh grant (see LINEAR_REFRESH_OWNER_RECHECK_MS). */
  let ownedElsewhereUntilMs = 0;
  let inFlight: Promise<void> | null = null;

  const exchange = async (
    refreshToken: string,
    client: { clientId: string; clientSecret?: string | null },
    /** `shared`: the account that shares this grant, when this machine renews it for the account. `inAccount`: the refresh token there before the exchange. */
    options: { shared: LinearAccountTarget | null; inAccount: string | null; force: boolean; isCurrent: () => boolean },
  ): Promise<void> => {
    /** The answer for a connection that is gone must not bring it back, here or in the account. */
    const isReplaced = (): boolean => {
      if (options.isCurrent()) return false;
      args.logger?.info("linear_sync.oauth_refresh_dropped_connection_replaced", {});
      return true;
    };
    // The exchange spends the stored refresh token, so it waits for a free store before and after.
    if (!(await store.waitUntilWritable())) {
      args.logger?.warn("linear_sync.oauth_refresh_store_busy", {});
      return;
    }
    if (isReplaced()) return;
    // The account can't be read now, so nobody can say that this turn of its grant is not spent.
    if (options.shared && accountSync.accountTarget()?.userId !== options.shared.userId) return;
    const result = await refreshLinearOAuthAccessToken({
      refreshToken,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      fetchImpl: args.fetchImpl,
    });
    if (result.ok) {
      const renewed: LinearAccountCredential = {
        token: result.accessToken,
        authMode: "oauth",
        refreshToken: result.refreshToken ?? refreshToken,
        expiresAt: result.expiresAt,
        // The exchange with this client went through: the grant is proven to be its.
        clientId: client.clientId,
      };
      await store.waitUntilWritable();
      if (isReplaced()) return;
      try {
        store.saveRenewed(renewed);
      } catch (error: unknown) {
        args.logger?.warn("linear_sync.oauth_refresh_save_failed", { error: getErrorMessage(error) });
        throw error;
      } finally {
        // The owner publishes each turn before the lock opens, so a sibling
        // process here (or another machine) reads it instead of exchanging.
        // Also when the store refused it: the spent refresh token must not stay
        // the shared one, or the next process to send it ends the connection everywhere.
        if (options.shared) await accountSync.publishNow(renewed, options.shared, options.inAccount ? [refreshToken, options.inAccount] : [refreshToken]);
      }
      args.logger?.info("linear_sync.oauth_token_refreshed", { expiresAt: result.expiresAt });
      return;
    }
    if (isReplaced()) return;
    const failure = { status: result.status, message: result.message };
    if (!result.invalidGrant) {
      args.logger?.warn("linear_sync.oauth_refresh_failed", failure);
      return;
    }
    const reread = store.reload();
    if (
      linearInvalidGrantLikelyStaleRotation({
        attemptedRefreshToken: refreshToken,
        rereadRefreshToken: reread?.refreshToken,
        rereadExpiresAt: reread?.expiresAt,
        trustFreshExpiresAt: !options.force,
      })
    ) {
      args.logger?.info("linear_sync.oauth_refresh_rotated_elsewhere", failure);
      return;
    }
    // Only the computer that made a shared grant may say it is dead everywhere. A copy from the account can be
    // an old turn: its owner, also another process here, can have a newer one that the account does not have yet.
    const isCopy = accountSync.localIsFromAccount();
    if (isCopy) accountSync.refused(refreshToken);
    store.saveRevoked({ publish: !isCopy && options.shared !== null && accountSync.accountTarget()?.userId === options.shared.userId });
    args.logger?.warn("linear_sync.oauth_refresh_invalid_grant", failure);
  };

  const refresh = async (
    current: LinearAccountCredential & { refreshToken: string },
    client: { clientId: string; clientSecret?: string | null },
    force: boolean,
  ): Promise<void> => {
    const isCurrent = accountSync.watchConnection();
    const target = accountSync.accountTarget();
    const plan = await accountSync.planRefresh(current);
    if (!plan.renew) {
      if (!plan.undecided) ownedElsewhereUntilMs = Date.now() + LINEAR_REFRESH_OWNER_RECHECK_MS;
      store.reload();
      args.logger?.info(plan.undecided ? "linear_sync.oauth_refresh_skipped_account_unreadable" : "linear_sync.oauth_refresh_skipped_other_owner", {});
      return;
    }
    const options = { shared: plan.publish ? target : null, inAccount: plan.inAccount ?? null, force, isCurrent };
    if (!store.lockDir) {
      await exchange(current.refreshToken, client, options);
      return;
    }
    // The connection or the project folder can go while the vault answers, and the lock makes a missing folder again.
    if (!store.read()) return;
    try {
      await withLinearOAuthRefreshLock(store.lockDir, async () => {
        const latest = store.reload();
        if (!isRenewable(latest)) return;
        if (!force && !linearTokenNeedsRefresh(latest.expiresAt, Date.now())) return;
        if (await accountSync.adoptNewerTurn(latest)) return;
        await exchange(latest.refreshToken, client, options);
      });
    } catch (error: unknown) {
      if (!(error instanceof LinearOAuthRefreshLockTimeoutError)) throw error;
      args.logger?.warn("linear_sync.oauth_refresh_lock_timeout", { message: error.message });
    }
  };

  return {
    async ensureFresh(options?: { force?: boolean }): Promise<void> {
      const force = options?.force === true;
      const current = store.read();
      if (!isRenewable(current)) return;
      if (!force && !linearTokenNeedsRefresh(current.expiresAt, Date.now())) return;
      // A forced refresh follows a 401, which is worth asking the vault about again.
      if (!force && Date.now() < ownedElsewhereUntilMs) return;
      if (!inFlight) {
        const client = store.readClient();
        if (!client) return;
        inFlight = refresh(current, client, force).finally(() => {
          inFlight = null;
        });
      }
      await inFlight;
    },
    /** A new or cleared sign-in, or an adopted one, can move the refresh grant: ask the vault again. */
    forgetOtherOwner(): void {
      ownedElsewhereUntilMs = 0;
    },
  };
}

function isRenewable(
  record: LinearAccountCredential | null,
): record is LinearAccountCredential & { refreshToken: string } {
  return record?.authMode === "oauth" && Boolean(record.refreshToken);
}
