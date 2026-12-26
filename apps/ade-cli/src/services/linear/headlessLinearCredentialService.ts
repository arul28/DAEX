import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { AccountVaultBridge } from "../../../../desktop/src/main/services/account/accountVaultBridge";
import {
  createLinearAccountSync,
  LINEAR_SHARED_WITH_KEY,
  type LinearAccountCredential,
} from "../../../../desktop/src/main/services/cto/linearAccountSync";
import { ADE_LINEAR_APP_CLIENT_ID, type LinearOAuthClientSource } from "../../../../desktop/src/main/services/cto/linearAppClient";
import type { createLinearCredentialService } from "../../../../desktop/src/main/services/cto/linearCredentialService";
import { createCredentialProvenanceStore } from "../../../../desktop/src/shared/credentialProvenanceStore";
import { deviceCredentialProvenance, type CredentialProvenance } from "../../../../desktop/src/shared/types/credentialProvenance";
import { createLinearTokenRefresher } from "../../../../desktop/src/main/services/cto/linearTokenRefresher";
import { createLinearUnsavedDisconnect } from "../../../../desktop/src/main/services/cto/linearHomeFile";
import { createLinearUnsavedChange } from "../../../../desktop/src/main/services/cto/linearUnsavedChange";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";

// Keep headless runtimes aligned with the desktop credential service so packaged
// alpha builds can offer the same PKCE-based Linear sign-in flow.
const BUNDLED_LINEAR_OAUTH_CLIENT_ID =
  process.env.ADE_LINEAR_CLIENT_ID?.trim() || ADE_LINEAR_APP_CLIENT_ID;
const LINEAR_PROVENANCE_KEY = "linear.credentialProvenance.v1";

function envToken(...names: string[]): string | null {
  for (const name of names) {
    const value = process.env[name]?.trim() ?? "";
    if (value.length) return value;
  }
  return null;
}

export type HeadlessLinearCredentialService = ReturnType<typeof createLinearCredentialService>;

/**
 * Which auth mode a headless project is effectively in, in precedence order:
 * an environment token is always manual; a stored OAuth mode counts only when
 * a stored/override token or a refresh token backs it; any other token is
 * manual; no token is no mode.
 */
function resolveAuthMode(args: {
  source: "stored" | "env" | "override" | null;
  storedAuthMode: string | null | undefined;
  refreshTokenStored: boolean;
  hasToken: boolean;
}): "oauth" | "manual" | null {
  if (args.source === "env") return "manual";
  if (
    args.storedAuthMode === "oauth"
    && (args.source === "stored" || args.source === "override" || args.refreshTokenStored)
  ) {
    return "oauth";
  }
  if (args.hasToken) return "manual";
  return null;
}

export function createHeadlessLinearCredentialService(args: {
  adeDir: string;
  logger?: Logger;
  getAccountVault?: () => AccountVaultBridge | null | undefined;
  getAccountUserId?: () => string | null;
  /** See `LinearAccountSyncArgs`. */
  getAbsentAccountUserId?: () => string | null | undefined;
  getDeviceId?: () => string | null;
}): HeadlessLinearCredentialService {
  const secretsDir = path.join(args.adeDir, "secrets");
  const credentialStore = new EncryptedFileCredentialStore({
    secretsDir,
    projectRoot: path.dirname(args.adeDir),
  });
  const tokenKey = "linear.token.v1";
  const authModeKey = "linear.authMode.v1";
  const tokenExpiresAtKey = "linear.tokenExpiresAt.v1";
  const refreshTokenKey = "linear.refreshToken.v1";
  const oauthClientKey = "linear.oauthClient.v1";
  /**
   * The OAuth client a grant is proven to belong to: set only after a code
   * exchange or a refresh with that client went through, never from config
   * alone. The server renews a grant only when it names ADE's own client.
   */
  const tokenClientIdKey = "linear.tokenClientId.v1";
  let tokenOverride: string | null = null;
  /** This computer left the account while the store could not say whose connection it holds. None is in use until it can. */
  let purgeWhenReadable = false;
  let tokenDecryptionFailed = false;

  const readCredential = (key: string): string | null => {
    try {
      const stored = credentialStore.getSync(key);
      tokenDecryptionFailed = false;
      return stored?.trim() || null;
    } catch {
      tokenDecryptionFailed = true;
      return null;
    }
  };

  const writeCredential = (
    key: string,
    value: string | null | undefined,
  ): void => {
    if (value?.trim()) {
      credentialStore.setSync(key, value.trim());
    } else {
      credentialStore.deleteSync(key);
    }
    tokenDecryptionFailed = false;
  };

  /** After a read that found nothing: true when the store can still hold it (it did not open, or its drive is away). */
  const storeIsUnreadable = (): boolean =>
    tokenDecryptionFailed || credentialStore.getLastReadState() === "unreadable" || !fs.existsSync(path.dirname(args.adeDir));

  /** One write for all values. Unlike a delete of one key, it also throws while the project's drive is away. */
  const writeCredentials = (next: Record<string, string | null | undefined>): void => {
    credentialStore.updateSync((values) => {
      for (const [key, value] of Object.entries(next)) {
        if (value?.trim()) values[key] = value.trim();
        else delete values[key];
      }
    });
    tokenDecryptionFailed = false;
  };

  const provenanceStore = createCredentialProvenanceStore({
    read: () => readCredential(LINEAR_PROVENANCE_KEY),
    write: (value) => writeCredential(LINEAR_PROVENANCE_KEY, value),
  });
  const setCredentialProvenance = provenanceStore.set;
  const deleteCredentialProvenance = provenanceStore.remove;
  const getCredentialProvenance = provenanceStore.get;

  const accountProvenance = (accountUserId?: string | null): CredentialProvenance => {
    const normalized = accountUserId?.trim() || args.getAccountUserId?.()?.trim() || "";
    return normalized
      ? { source: "account", accountUserId: normalized }
      : deviceCredentialProvenance();
  };

  const readStoredCredential = (): LinearAccountCredential | null => {
    const token = readCredential(tokenKey);
    if (!token) return null;
    const authMode = readCredential(authModeKey) === "oauth" ? "oauth" : "manual";
    return {
      token,
      authMode,
      refreshToken: authMode === "oauth" ? readCredential(refreshTokenKey) : null,
      expiresAt: authMode === "oauth" ? readCredential(tokenExpiresAtKey) : null,
      clientId: authMode === "oauth" ? readCredential(tokenClientIdKey) : null,
    };
  };

  /** All of the connection leaves the store. */
  const writeDisconnect = (): void => {
    writeCredentials({ [tokenKey]: null, [authModeKey]: null, [refreshTokenKey]: null, [tokenClientIdKey]: null, [tokenExpiresAtKey]: null });
    for (const key of [tokenKey, refreshTokenKey, LINEAR_SHARED_WITH_KEY]) deleteCredentialProvenance(key);
  };

  const unsavedChange = createLinearUnsavedChange({
    readStored: readStoredCredential,
    storeIsUnreadable,
    disconnect: createLinearUnsavedDisconnect({
      projectRoot: path.dirname(args.adeDir),
      store: "brain",
      onFailure: (operation, error) => args.logger?.warn("linear_sync.unsaved_disconnect_failed", { operation, error: error instanceof Error ? error.message : String(error) }),
    }),
    writeDisconnect,
  });

  /** Changes the connection in memory, then in the store. If the store refuses, the one in memory stays in use. */
  const replaceCredential = (credential: LinearAccountCredential | null, write: () => void): void => {
    tokenOverride = credential?.token ?? null;
    unsavedChange.save(credential, write);
  };

  /** One write: Linear has spent the old refresh token, so a half-saved renewal would lose the connection. */
  const writeStoredCredential = (record: LinearAccountCredential, finish?: () => void): void => {
    const oauth = record.authMode === "oauth" ? record : null;
    replaceCredential(record, () => {
      writeCredentials({
        [tokenKey]: record.token,
        [authModeKey]: record.authMode,
        [refreshTokenKey]: oauth?.refreshToken,
        [tokenExpiresAtKey]: oauth?.expiresAt,
        [tokenClientIdKey]: oauth?.clientId,
      });
      finish?.();
    });
  };

  const clearStoredCredential = (): void => {
    accountSync.connectionReplaced();
    replaceCredential(null, writeDisconnect);
  };

  const accountSync = createLinearAccountSync({
    projectRoot: path.dirname(args.adeDir),
    store: "brain",
    getAccountVault: args.getAccountVault,
    getAccountUserId: args.getAccountUserId,
    getAbsentAccountUserId: args.getAbsentAccountUserId,
    getDeviceId: args.getDeviceId,
    logger: args.logger,
    readLocal: () => {
      syncStoredCredential();
      unsavedChange.assertSaved();
      return readStoredCredential();
    },
    localAccountUserId: () => getCredentialProvenance(tokenKey).accountUserId,
    holdsAccountCredential: () => [tokenKey, refreshTokenKey].some((key) => getCredentialProvenance(key).source === "account"),
    sharedWith: () => getCredentialProvenance(LINEAR_SHARED_WITH_KEY).accountUserId,
    setSharedWith: (accountUserId) => accountUserId
      ? setCredentialProvenance(LINEAR_SHARED_WITH_KEY, accountProvenance(accountUserId))
      : deleteCredentialProvenance(LINEAR_SHARED_WITH_KEY),
    hasEnvToken: () => envToken("ADE_LINEAR_API", "LINEAR_API_KEY", "ADE_LINEAR_TOKEN", "LINEAR_TOKEN") !== null,
    writeFromAccount: (record, accountUserId) => {
      // Ownership first, so a failed value write cannot leave an account
      // credential that looks like this device's own.
      const provenance = accountProvenance(accountUserId);
      setCredentialProvenance(tokenKey, provenance);
      if (record.authMode === "oauth" && record.refreshToken) setCredentialProvenance(refreshTokenKey, provenance);
      else deleteCredentialProvenance(refreshTokenKey);
      purgeWhenReadable = false;
      writeStoredCredential(record);
      tokenRefresher.forgetOtherOwner();
    },
    clearFromAccount: clearStoredCredential,
  });

  /** The store can still hold the connection of a sign-out that it has not taken. That connection is not in use. */
  const signOutIsUnsaved = (): boolean => purgeWhenReadable || unsavedChange.current()?.credential === null;

  const readToken = (): {
    token: string;
    source: "stored" | "env" | "override" | null;
  } => {
    if (!signOutIsUnsaved()) {
      if (tokenOverride) return { token: tokenOverride, source: "override" };
      const stored = readCredential(tokenKey);
      if (stored) return { token: stored, source: "stored" };
    }
    const envValue =
      envToken(
        "ADE_LINEAR_API",
        "LINEAR_API_KEY",
        "ADE_LINEAR_TOKEN",
        "LINEAR_TOKEN",
      ) ?? "";
    return {
      token: envValue,
      source: envValue.trim().length > 0 ? "env" : null,
    };
  };

  const readOAuthClientCredentials = (): {
    clientId: string;
    clientSecret: string | null;
  } | null => {
    const raw = readCredential(oauthClientKey);
    if (!raw) {
      return BUNDLED_LINEAR_OAUTH_CLIENT_ID
        ? { clientId: BUNDLED_LINEAR_OAUTH_CLIENT_ID, clientSecret: null }
        : null;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      const clientId = typeof record.clientId === "string" ? record.clientId.trim() : "";
      if (!clientId) return null;
      return {
        clientId,
        clientSecret:
          typeof record.clientSecret === "string" && record.clientSecret.trim().length > 0
            ? record.clientSecret.trim()
            : null,
      };
    } catch {
      return null;
    }
  };

  const purgeAccountCredentials = (): void => {
    const tokenSource = getCredentialProvenance(tokenKey).source;
    if (storeIsUnreadable()) {
      purgeWhenReadable = true;
      return;
    }
    const purgeRefreshToken = (): void => {
      if (getCredentialProvenance(refreshTokenKey).source !== "account") return;
      accountSync.connectionReplaced();
      writeCredentials({ [refreshTokenKey]: null, [tokenClientIdKey]: null });
      deleteCredentialProvenance(refreshTokenKey);
    };
    if (tokenSource !== "account") return purgeRefreshToken();
    accountSync.connectionReplaced();
    replaceCredential(null, () => {
      writeCredentials({ [tokenKey]: null, [authModeKey]: null, [tokenExpiresAtKey]: null });
      purgeRefreshToken();
      deleteCredentialProvenance(LINEAR_SHARED_WITH_KEY);
      // Last: a purge that stopped halfway starts again from here.
      deleteCredentialProvenance(tokenKey);
    });
  };

  /**
   * The connection in use now. A sibling process can have renewed or removed
   * the stored one, so the token in memory follows the store. A change that the
   * store refused stays in use until the store takes it or a sibling changes the store.
   */
  const syncStoredCredential = (): LinearAccountCredential | null => {
    if (purgeWhenReadable) {
      if (!readStoredCredential() && storeIsUnreadable()) return null;
      purgeWhenReadable = false;
      try {
        purgeAccountCredentials();
      } catch {
        // The store refused it, so the purge is the unsaved change now.
      }
    }
    const unsaved = unsavedChange.settle();
    if (unsaved) return unsaved.credential;
    const stored = readStoredCredential();
    if (!stored && storeIsUnreadable()) return null;
    if (tokenOverride !== null) tokenOverride = stored?.token ?? null;
    return stored;
  };

  /** What `getStatus` and `getRefreshToken` say about the connection in use. */
  const readConnectionDetails = () => {
    if (signOutIsUnsaved()) return { authMode: null, refreshToken: null, expiresAt: null };
    return unsavedChange.current()?.credential ?? {
      authMode: readCredential(authModeKey),
      refreshToken: readCredential(refreshTokenKey),
      expiresAt: readCredential(tokenExpiresAtKey),
    };
  };

  const clearEverywhere = (): void => accountSync.disconnect(clearStoredCredential);

  let disconnects = 0;
  const disconnect = (): void => {
    tokenRefresher.forgetOtherOwner();
    clearEverywhere();
  };

  /** Saves a sign-in made here, which makes this machine the one that renews the grant. */
  const saveDeviceCredential = (record: LinearAccountCredential): void => {
    if (!record.token) return disconnect();
    tokenRefresher.forgetOtherOwner();
    accountSync.connectionReplaced();
    purgeWhenReadable = false;
    writeStoredCredential(record, () => {
      setCredentialProvenance(tokenKey, deviceCredentialProvenance());
      if (record.refreshToken) setCredentialProvenance(refreshTokenKey, deviceCredentialProvenance());
      else deleteCredentialProvenance(refreshTokenKey);
    });
    // Never after a later save of a refused sign-in: the account can have a newer one then.
    accountSync.publish(record);
  };

  const tokenRefresher = createLinearTokenRefresher({
    logger: args.logger,
    accountSync,
    store: {
      // No renewal while the project folder is away: the lock would make it again.
      read: () => fs.existsSync(path.dirname(args.adeDir)) ? syncStoredCredential() : null,
      reload: syncStoredCredential,
      readClient: readOAuthClientCredentials,
      waitUntilWritable: () => credentialStore.waitUntilWritable(refreshTokenKey),
      lockDir: secretsDir,
      saveRenewed: (record) => writeStoredCredential(record),
      saveRevoked: ({ publish }) => (publish ? clearEverywhere() : clearStoredCredential()),
    },
  });

  const hydrateFromVault = async (): Promise<void> => {
    await accountSync.hydrate();
    tokenRefresher.forgetOtherOwner();
  };

  return {
    getToken() {
      const { token } = readToken();
      return token.trim() || null;
    },
    getRefreshToken() {
      if (readToken().source === "env") return null;
      const { authMode, refreshToken } = readConnectionDetails();
      return authMode === "oauth" ? refreshToken : null;
    },
    getRefreshTokenProvenance() {
      return getCredentialProvenance(refreshTokenKey);
    },
    getStatus() {
      const { token, source } = readToken();
      const { authMode: storedAuthMode, refreshToken, expiresAt } = readConnectionDetails();
      const refreshTokenStored = Boolean(refreshToken);
      const authMode = resolveAuthMode({ source, storedAuthMode, refreshTokenStored, hasToken: token.trim().length > 0 });
      return {
        tokenStored: token.trim().length > 0,
        tokenDecryptionFailed,
        storageScope: "app",
        repo: null,
        userLogin: null,
        scopes: [],
        checkedAt: token.trim().length > 0 ? new Date().toISOString() : null,
        authMode,
        tokenExpiresAt: expiresAt,
        refreshTokenStored,
        // The bundled ADE app client makes OAuth always available; a custom
        // client (if configured) takes precedence over it.
        oauthConfigured: true,
        credentialStorage: accountSync.storage(),
      };
    },
    getTokenOrThrow() {
      const { token } = readToken();
      if (!token.trim()) {
        throw new Error(
          "Linear token missing. Connect Linear in Settings > Linear, or set ADE_LINEAR_API, LINEAR_API_KEY, ADE_LINEAR_TOKEN, or LINEAR_TOKEN for headless mode.",
        );
      }
      return token.trim();
    },
    setToken(nextToken: string) {
      saveDeviceCredential({ token: nextToken.trim(), authMode: "manual", refreshToken: null, expiresAt: null });
    },
    setOAuthToken(args: {
      accessToken: string;
      refreshToken?: string | null;
      expiresAt?: string | null;
      /** The client the code exchange went through with (proven). */
      clientId?: string | null;
    }) {
      saveDeviceCredential({
        token: args.accessToken.trim(),
        authMode: "oauth",
        refreshToken: args.refreshToken?.trim() || null,
        expiresAt: args.expiresAt?.trim() || null,
        clientId: args.clientId?.trim() || null,
      });
    },
    clearToken() {
      disconnects += 1;
      disconnect();
    },
    /** How often the person disconnected here. A sign-in that started before the last time must not connect again (`linearOAuthService.ts`). */
    getDisconnects: () => disconnects,
    hydrateFromVault,
    setOAuthClientCredentials(args: {
      clientId: string;
      clientSecret?: string | null;
    }) {
      const clientId = args.clientId.trim();
      if (!clientId.length) {
        throw new Error("A Linear OAuth client ID is required.");
      }
      writeCredential(
        oauthClientKey,
        JSON.stringify({
          clientId,
          clientSecret: args.clientSecret?.trim() || null,
        }),
      );
    },
    clearOAuthClientCredentials() {
      writeCredential(oauthClientKey, null);
    },
    purgeAccountCredentials() {
      accountSync.accountLeft();
      purgeAccountCredentials();
    },
    getOAuthClientCredentials() {
      // Resolution order lives in readOAuthClientCredentials: user-configured
      // client, then the bundled ADE Linear app (PKCE — no secret ships).
      return readOAuthClientCredentials();
    },
    getOAuthClientSource(): LinearOAuthClientSource {
      // Compare by client id, not by which branch resolved: the bundled id is
      // the ADE app even when a user pasted it in as a "custom" client.
      return readOAuthClientCredentials()?.clientId === BUNDLED_LINEAR_OAUTH_CLIENT_ID ? "ade-app" : "custom";
    },
    ensureFreshToken: tokenRefresher.ensureFresh,
  };
}
