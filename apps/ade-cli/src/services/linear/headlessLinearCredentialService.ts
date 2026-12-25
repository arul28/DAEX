import path from "node:path";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { AccountVaultBridge } from "../../../../desktop/src/main/services/account/accountVaultBridge";
import {
  createLinearAccountSync,
  type LinearAccountCredential,
} from "../../../../desktop/src/main/services/cto/linearAccountSync";
import { ADE_LINEAR_APP_CLIENT_ID, type LinearOAuthClientSource } from "../../../../desktop/src/main/services/cto/linearAppClient";
import type { createLinearCredentialService } from "../../../../desktop/src/main/services/cto/linearCredentialService";
import { createCredentialProvenanceStore } from "../../../../desktop/src/shared/credentialProvenanceStore";
import { deviceCredentialProvenance, type CredentialProvenance } from "../../../../desktop/src/shared/types/credentialProvenance";
import { createLinearTokenRefresher } from "../../../../desktop/src/main/services/cto/linearTokenRefresher";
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
  /**
   * The stored token that the one in memory replaces, when the store refused
   * the change. `undefined`: the store could not be read then, so it is the
   * first token that the store shows again.
   */
  let unreplacedToken: string | null | undefined = null;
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

  /** Changes the token in memory, then in the store. If the store refuses, the one in memory stays in use. */
  const replaceToken = (
    token: string,
    write: () => void = () => writeCredential(tokenKey, token),
  ): void => {
    tokenOverride = token;
    const stored = readCredential(tokenKey);
    const unreadable = tokenDecryptionFailed || credentialStore.getLastReadState() === "unreadable";
    unreplacedToken = unreadable ? undefined : stored;
    write();
    unreplacedToken = null;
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

  /** One write: Linear has spent the old refresh token, so a half-saved renewal would lose the connection. */
  const writeStoredCredential = (record: LinearAccountCredential): void => {
    const oauth = record.authMode === "oauth" ? record : null;
    const next: Record<string, string | null | undefined> = {
      [tokenKey]: record.token,
      [authModeKey]: record.authMode,
      [refreshTokenKey]: oauth?.refreshToken,
      [tokenExpiresAtKey]: oauth?.expiresAt,
      [tokenClientIdKey]: oauth?.clientId,
    };
    replaceToken(record.token, () => {
      credentialStore.updateSync((values) => {
        for (const [key, value] of Object.entries(next)) {
          if (value?.trim()) values[key] = value.trim();
          else delete values[key];
        }
      });
    });
    tokenDecryptionFailed = false;
  };

  const clearStoredCredential = (): void => {
    // The access token goes first: after a stop halfway, no connection is left.
    replaceToken("");
    for (const key of [authModeKey, refreshTokenKey, tokenClientIdKey, tokenExpiresAtKey]) {
      writeCredential(key, null);
    }
    deleteCredentialProvenance(tokenKey);
    deleteCredentialProvenance(refreshTokenKey);
  };

  const accountSync = createLinearAccountSync({
    projectRoot: path.dirname(args.adeDir),
    getAccountVault: args.getAccountVault,
    getAccountUserId: args.getAccountUserId,
    getDeviceId: args.getDeviceId,
    logger: args.logger,
    readLocal: readStoredCredential,
    localIsFromAccount: () => getCredentialProvenance(tokenKey).source === "account",
    hasEnvToken: () => envToken("ADE_LINEAR_API", "LINEAR_API_KEY", "ADE_LINEAR_TOKEN", "LINEAR_TOKEN") !== null,
    writeFromAccount: (record, accountUserId) => {
      // Ownership first, so a failed value write cannot leave an account
      // credential that looks like this device's own.
      const provenance = accountProvenance(accountUserId);
      setCredentialProvenance(tokenKey, provenance);
      if (record.authMode === "oauth" && record.refreshToken) setCredentialProvenance(refreshTokenKey, provenance);
      else deleteCredentialProvenance(refreshTokenKey);
      writeStoredCredential(record);
      tokenRefresher.forgetOtherOwner();
    },
    clearFromAccount: clearStoredCredential,
  });

  const readToken = (): {
    token: string;
    source: "stored" | "env" | "override" | null;
  } => {
    if (tokenOverride != null) {
      return {
        token: tokenOverride,
        source: tokenOverride.trim().length > 0 ? "override" : null,
      };
    }
    const stored = readCredential(tokenKey);
    if (stored) return { token: stored, source: "stored" };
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

  /**
   * The connection in the store now. A sibling process can have renewed it, so
   * a token in memory follows it. With none in memory, every read opens the store.
   */
  const syncStoredCredential = (): LinearAccountCredential | null => {
    const stored = readStoredCredential();
    if (stored && unreplacedToken === undefined) unreplacedToken = stored.token;
    if (stored && tokenOverride !== null && stored.token !== unreplacedToken) tokenOverride = stored.token;
    return stored;
  };

  const tokenRefresher = createLinearTokenRefresher({
    logger: args.logger,
    accountSync,
    store: {
      read: syncStoredCredential,
      reload: syncStoredCredential,
      readClient: readOAuthClientCredentials,
      waitUntilWritable: () => credentialStore.waitUntilWritable(refreshTokenKey),
      lockDir: secretsDir,
      saveRenewed: writeStoredCredential,
      saveRevoked: ({ publish }) => {
        clearStoredCredential();
        if (publish) accountSync.publish(null);
      },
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
      return readCredential(authModeKey) === "oauth" ? readCredential(refreshTokenKey) : null;
    },
    getRefreshTokenProvenance() {
      return getCredentialProvenance(refreshTokenKey);
    },
    getStatus() {
      const { token, source } = readToken();
      const storedAuthMode = readCredential(authModeKey);
      const refreshTokenStored = Boolean(readCredential(refreshTokenKey));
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
        tokenExpiresAt: readCredential(tokenExpiresAtKey),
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
      tokenRefresher.forgetOtherOwner();
      const token = nextToken.trim();
      replaceToken(token);
      writeCredential(authModeKey, "manual");
      writeCredential(refreshTokenKey, null);
      writeCredential(tokenClientIdKey, null);
      writeCredential(tokenExpiresAtKey, null);
      setCredentialProvenance(tokenKey, deviceCredentialProvenance());
      deleteCredentialProvenance(refreshTokenKey);
      accountSync.publish(token ? { token, authMode: "manual", refreshToken: null, expiresAt: null } : null);
    },
    setOAuthToken(args: {
      accessToken: string;
      refreshToken?: string | null;
      expiresAt?: string | null;
      /** The client the code exchange went through with (proven). */
      clientId?: string | null;
    }) {
      tokenRefresher.forgetOtherOwner();
      const token = args.accessToken.trim();
      replaceToken(token);
      writeCredential(authModeKey, "oauth");
      writeCredential(refreshTokenKey, args.refreshToken);
      writeCredential(tokenExpiresAtKey, args.expiresAt);
      writeCredential(tokenClientIdKey, args.clientId?.trim() || null);
      setCredentialProvenance(tokenKey, deviceCredentialProvenance());
      if (args.refreshToken?.trim()) {
        setCredentialProvenance(refreshTokenKey, deviceCredentialProvenance());
      } else {
        deleteCredentialProvenance(refreshTokenKey);
      }
      // A sign-in here makes this machine the one that renews the grant.
      accountSync.publish(token ? {
        token,
        authMode: "oauth",
        refreshToken: args.refreshToken?.trim() || null,
        expiresAt: args.expiresAt?.trim() || null,
        clientId: args.clientId?.trim() || null,
      } : null);
    },
    clearToken() {
      tokenRefresher.forgetOtherOwner();
      clearStoredCredential();
      accountSync.publish(null);
    },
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
      const tokenSource = getCredentialProvenance(tokenKey);
      const refreshSource = getCredentialProvenance(refreshTokenKey);
      if (tokenSource.source === "account") {
        replaceToken("");
        writeCredential(authModeKey, null);
        writeCredential(tokenExpiresAtKey, null);
        deleteCredentialProvenance(tokenKey);
      }
      if (refreshSource.source === "account") {
        writeCredential(refreshTokenKey, null);
        writeCredential(tokenClientIdKey, null);
        deleteCredentialProvenance(refreshTokenKey);
      }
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
