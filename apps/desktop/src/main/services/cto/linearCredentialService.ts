import fs from "node:fs";
import path from "node:path";
import { YAML } from "../shared/lazyPackages";
import { safeStorage } from "electron";
import { isSecureStorageAvailable, isSecureStorageCheckPending } from "../shared/secureStorage";
import type { Logger } from "../logging/logger";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import { createLinearAccountSync, LINEAR_SHARED_WITH_KEY, type LinearAccountCredential } from "./linearAccountSync";
import type { IntegrationCredentialStorage } from "../account/integrationCredentialStorage";
import { ADE_LINEAR_APP_CLIENT_ID, type LinearOAuthClientSource } from "./linearAppClient";
import {
  deviceCredentialProvenance,
  type CredentialProvenance,
} from "../../../shared/types/credentialProvenance";
import { createCredentialProvenanceStore } from "../../../shared/credentialProvenanceStore";
import { isRecord, getErrorMessage, isEnoentError } from "../shared/utils";
import type { SyncCredentialStore } from "../../../../../ade-cli/src/services/credentials/credentialStore";
import { findProjectHome } from "../projects/projectHome";
import { createLinearTokenRefresher } from "./linearTokenRefresher";
import { createLinearUnsavedChange } from "./linearUnsavedChange";
import { createLinearUnsavedDisconnect } from "./linearHomeFile";
import { writeFileAtomic } from "../state/durableFile";
import { BRAND } from "../../../shared/brand";

// Bundled OAuth client ID — ships with ADE so users get "Sign in with Linear"
// out of the box without configuring their own OAuth app.
// This is a public value (visible in the auth URL); no secret is bundled (we use PKCE).
const BUNDLED_LINEAR_OAUTH_CLIENT_ID: string | null =
  process.env.ADE_LINEAR_CLIENT_ID || ADE_LINEAR_APP_CLIENT_ID;

const TOKEN_FILE = "linear-token.v1.bin";
const OAUTH_CLIENT_FILE = "linear-oauth-client.v1.bin";
const PROVENANCE_FILE = "linear-credential-provenance.v1.bin";
const IMPORT_SENTINEL = "linear-token.imported.v1";
const MACHINE_TOKEN_KEY = "linear.token.v1";
const MACHINE_AUTH_MODE_KEY = "linear.authMode.v1";
const MACHINE_TOKEN_EXPIRES_AT_KEY = "linear.tokenExpiresAt.v1";
const MACHINE_REFRESH_TOKEN_KEY = "linear.refreshToken.v1";
/** The OAuth client the stored grant is proven to belong to (`LinearAccountCredential.clientId`). */
const MACHINE_TOKEN_CLIENT_ID_KEY = "linear.tokenClientId.v1";
const MACHINE_OAUTH_CLIENT_KEY = "linear.oauthClient.v1";
const MACHINE_PROVENANCE_KEY = "linear.credentialProvenance.v1";
const MACHINE_LEGACY_PROJECTS_MIGRATED_KEY = "linear.legacy_projects_migrated.v1";
const OAUTH_CONFIG_FILES = [
  "linear-oauth.v1.json",
  "linear-oauth.json",
  "linear-oauth.v1.yaml",
  "linear-oauth.yaml",
  "linear-oauth.yml",
] as const;
const ENV_LINEAR_TOKEN_KEYS = ["ADE_LINEAR_API", "LINEAR_API_KEY", "ADE_LINEAR_TOKEN", "LINEAR_TOKEN"] as const;

type LinearCredentialServiceArgs = {
  adeDir: string;
  logger?: Logger | null;
  credentialStore?: SyncCredentialStore | null;
  getAccountVault?: () => AccountVaultBridge | null | undefined;
  getAccountUserId?: () => string | null;
  /** See `LinearAccountSyncArgs`. */
  getAbsentAccountUserId?: () => string | null | undefined;
  getDeviceId?: () => string | null;
  fetchImpl?: typeof fetch;
};

type StoredLinearToken = {
  token: string;
  authMode?: "manual" | "oauth" | null;
  refreshToken?: string | null;
  expiresAt?: string | null;
  /** See `LinearAccountCredential.clientId`: set only when proven. */
  clientId?: string | null;
};

type LinearOAuthClientCredentials = {
  clientId: string;
  clientSecret?: string | null;
};

function extractLegacyToken(raw: string): string | null {
  try {
    const parsed = YAML.parse(raw);
    if (!isRecord(parsed)) return null;
    const linear = isRecord(parsed.linear) ? parsed.linear : null;
    if (!linear) return null;
    let token = "";
    if (typeof linear.token === "string") {
      token = linear.token.trim();
    } else if (typeof linear.apiKey === "string") {
      token = linear.apiKey.trim();
    }
    return token.length ? token : null;
  } catch {
    return null;
  }
}

export function createLinearCredentialService(args: LinearCredentialServiceArgs) {
  const projectRoot = path.dirname(args.adeDir);
  const secretsDir = path.join(args.adeDir, "secrets");
  const tokenPath = path.join(secretsDir, TOKEN_FILE);
  const oauthClientPath = path.join(secretsDir, OAUTH_CLIENT_FILE);
  const importSentinelPath = path.join(secretsDir, IMPORT_SENTINEL);
  const credentialStore = args.credentialStore ?? null;

  /**
   * A store on a drive that is away takes a delete as done, or makes an empty
   * folder in the drive's place and writes there. What it held comes back with the drive.
   */
  const projectIsThere = (): boolean => fs.existsSync(projectRoot);
  const assertProjectIsThere = (): void => {
    if (projectIsThere()) return;
    throw Object.assign(
      new Error(`The project folder ${projectRoot} isn't there. Plug its drive in or move it back; ${BRAND.NAME} has not changed its saved Linear sign-in.`),
      { code: "project_data_missing" },
    );
  };

  const unlinkIfExists = (filePath: string): void => {
    try {
      fs.unlinkSync(filePath);
    } catch (error: unknown) {
      if (isEnoentError(error)) return;
      args.logger?.warn("linear_sync.legacy_credential_cleanup_failed", {
        filePath,
        error: getErrorMessage(error),
      });
    }
  };

  const readEnvToken = (): string | null => {
    for (const key of ENV_LINEAR_TOKEN_KEYS) {
      const value = (process.env[key] ?? "").trim();
      if (value.length > 0) return value;
    }
    return null;
  };

  const normalizeStoredToken = (value: unknown): StoredLinearToken | null => {
    if (!isRecord(value)) return null;
    const token = typeof value.token === "string" ? value.token.trim() : "";
    if (!token.length) return null;
    return {
      token,
      authMode: value.authMode === "manual" || value.authMode === "oauth" ? value.authMode : null,
      refreshToken:
        typeof value.refreshToken === "string" && value.refreshToken.trim().length > 0
          ? value.refreshToken.trim()
          : null,
      expiresAt:
        typeof value.expiresAt === "string" && value.expiresAt.trim().length > 0
          ? value.expiresAt.trim()
          : null,
      clientId:
        typeof value.clientId === "string" && value.clientId.trim().length > 0
          ? value.clientId.trim()
          : null,
    };
  };

  const toAccountCredential = (record: StoredLinearToken | null | undefined): LinearAccountCredential | null => {
    const token = record?.token?.trim() ?? "";
    if (!token) return null;
    const authMode = record?.authMode === "oauth" ? "oauth" : "manual";
    return {
      token,
      authMode,
      refreshToken: authMode === "oauth" ? record?.refreshToken?.trim() || null : null,
      expiresAt: authMode === "oauth" ? record?.expiresAt?.trim() || null : null,
      clientId: authMode === "oauth" ? record?.clientId?.trim() || null : null,
    };
  };

  const readEncryptedToken = (): StoredLinearToken | null => {
    try {
      if (!isSecureStorageAvailable(safeStorage)) {
        // The keychain's prompt is up: an expected wait, read again later.
        if (isSecureStorageCheckPending()) return null;
        args.logger?.warn("linear_sync.token_store_unavailable", {
          message: "OS secure storage unavailable; cannot decrypt Linear token."
        });
        return null;
      }
      const encrypted = fs.readFileSync(tokenPath);
      const decrypted = safeStorage.decryptString(encrypted);
      const parsed = JSON.parse(decrypted) as StoredLinearToken;
      return normalizeStoredToken(parsed);
    } catch (error: unknown) {
      if (isEnoentError(error)) return null;
      args.logger?.warn("linear_sync.token_store_read_failed", {
        error: getErrorMessage(error)
      });
      return null;
    }
  };

  const normalizeOAuthClientCredentials = (value: unknown): LinearOAuthClientCredentials | null => {
    if (!isRecord(value)) return null;
    const rawClientId = typeof value.clientId === "string" ? value.clientId : typeof value.client_id === "string" ? value.client_id : "";
    const clientId = rawClientId.trim();
    if (!clientId.length) return null;
    const rawSecret = typeof value.clientSecret === "string" ? value.clientSecret : typeof value.client_secret === "string" ? value.client_secret : "";
    const clientSecret = rawSecret.trim();
    return {
      clientId,
      clientSecret: clientSecret.length ? clientSecret : null,
    };
  };

  const readStoredOAuthClientCredentials = (): LinearOAuthClientCredentials | null => {
    try {
      if (!isSecureStorageAvailable(safeStorage)) {
        // The keychain's prompt is up: an expected wait, read again later.
        if (isSecureStorageCheckPending()) return null;
        args.logger?.warn("linear_sync.oauth_client_store_unavailable", {
          message: "OS secure storage unavailable; cannot decrypt Linear OAuth client config."
        });
        return null;
      }
      const encrypted = fs.readFileSync(oauthClientPath);
      const decrypted = safeStorage.decryptString(encrypted);
      return normalizeOAuthClientCredentials(JSON.parse(decrypted));
    } catch (error: unknown) {
      if (isEnoentError(error)) return null;
      args.logger?.warn("linear_sync.oauth_client_store_read_failed", {
        error: getErrorMessage(error)
      });
      return null;
    }
  };

  let machineReadFailed = false;
  const readMachineCredential = (key: string): string | null => {
    if (!credentialStore) return null;
    try {
      const value = credentialStore.getSync(key)?.trim() || null;
      machineReadFailed = false;
      return value;
    } catch (error: unknown) {
      machineReadFailed = true;
      args.logger?.warn("linear_sync.machine_credential_read_failed", {
        key,
        error: getErrorMessage(error),
      });
      return null;
    }
  };

  const writeMachineCredential = (key: string, value: string | null | undefined): void => {
    if (!credentialStore) return;
    try {
      if (value?.trim()) {
        credentialStore.setSync(key, value.trim());
      } else {
        credentialStore.deleteSync(key);
      }
    } catch (error: unknown) {
      args.logger?.warn("linear_sync.machine_credential_write_failed", {
        key,
        error: getErrorMessage(error),
      });
      throw error;
    }
  };

  const provenanceStore = createCredentialProvenanceStore({
    read: () => {
      if (credentialStore) return readMachineCredential(MACHINE_PROVENANCE_KEY);
      const provenancePath = path.join(secretsDir, PROVENANCE_FILE);
      if (!fs.existsSync(provenancePath) || !isSecureStorageAvailable(safeStorage)) return null;
      return safeStorage.decryptString(fs.readFileSync(provenancePath));
    },
    write: (value) => {
      if (credentialStore) {
        writeMachineCredential(MACHINE_PROVENANCE_KEY, value);
        return;
      }
      if (!isSecureStorageAvailable(safeStorage)) return;
      fs.mkdirSync(secretsDir, { recursive: true });
      writeFileAtomic(
        path.join(secretsDir, PROVENANCE_FILE),
        safeStorage.encryptString(value),
        { mode: 0o600 },
      );
    },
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

  const readMachineToken = (): StoredLinearToken | null => {
    const token = readMachineCredential(MACHINE_TOKEN_KEY);
    if (!token) return null;
    const authMode = readMachineCredential(MACHINE_AUTH_MODE_KEY);
    return {
      token,
      authMode: authMode === "oauth" ? "oauth" : "manual",
      refreshToken: readMachineCredential(MACHINE_REFRESH_TOKEN_KEY),
      expiresAt: readMachineCredential(MACHINE_TOKEN_EXPIRES_AT_KEY),
      clientId: authMode === "oauth" ? readMachineCredential(MACHINE_TOKEN_CLIENT_ID_KEY) : null,
    };
  };

  const readMachineOAuthClientCredentials = (): LinearOAuthClientCredentials | null => {
    const raw = readMachineCredential(MACHINE_OAUTH_CLIENT_KEY);
    if (!raw) return null;
    try {
      return normalizeOAuthClientCredentials(JSON.parse(raw));
    } catch {
      return null;
    }
  };

  const readMigratedProjectRoots = (): Set<string> => {
    const raw = readMachineCredential(MACHINE_LEGACY_PROJECTS_MIGRATED_KEY);
    if (!raw) return new Set();
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return new Set();
      return new Set(
        parsed
          .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
          .map((entry) => path.resolve(entry)),
      );
    } catch {
      return new Set();
    }
  };

  const markProjectMigrated = (): void => {
    if (!credentialStore) return;
    const roots = readMigratedProjectRoots();
    roots.add(path.resolve(path.dirname(args.adeDir)));
    writeMachineCredential(MACHINE_LEGACY_PROJECTS_MIGRATED_KEY, JSON.stringify(Array.from(roots).sort()));
  };

  const readOAuthConfigFileCredentials = (): LinearOAuthClientCredentials | null => {
    for (const filename of OAUTH_CONFIG_FILES) {
      const configPath = path.join(secretsDir, filename);
      try {
        const raw = fs.readFileSync(configPath, "utf8");
        const parsed = filename.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw);
        const credentials = normalizeOAuthClientCredentials(parsed);
        if (credentials) return credentials;
      } catch (error: unknown) {
        if (isEnoentError(error)) {
          continue;
        }
        args.logger?.warn("linear_sync.oauth_config_read_failed", {
          filename,
          error: getErrorMessage(error),
        });
      }
    }
    return null;
  };

  const persistMachineTokenLocally = (
    record: StoredLinearToken | null,
    source: CredentialProvenance = deviceCredentialProvenance(),
    refreshSource: CredentialProvenance = source,
  ): void => {
    const hasToken = Boolean(record?.token?.trim());
    const hasRefreshToken = Boolean(record?.refreshToken?.trim());
    // The ownership record must land before an account-origin value. If a
    // later credential write fails, the stale metadata is conservative (it
    // cannot be migrated as a device value), while the reverse ordering would
    // leave an account credential eligible for migration.
    if (hasToken && source.source === "account") setCredentialProvenance(MACHINE_TOKEN_KEY, source);
    if (hasRefreshToken && refreshSource.source === "account") {
      setCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY, refreshSource);
    }
    writeMachineCredential(MACHINE_TOKEN_KEY, record?.token ?? null);
    writeMachineCredential(MACHINE_AUTH_MODE_KEY, record?.authMode ?? null);
    writeMachineCredential(MACHINE_REFRESH_TOKEN_KEY, record?.refreshToken ?? null);
    writeMachineCredential(MACHINE_TOKEN_EXPIRES_AT_KEY, record?.expiresAt ?? null);
    writeMachineCredential(MACHINE_TOKEN_CLIENT_ID_KEY, record?.authMode === "oauth" ? record.clientId?.trim() || null : null);
    if (hasToken) {
      if (source.source !== "account") setCredentialProvenance(MACHINE_TOKEN_KEY, source);
    } else {
      deleteCredentialProvenance(MACHINE_TOKEN_KEY);
    }
    if (hasRefreshToken) {
      if (refreshSource.source !== "account") {
        setCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY, refreshSource);
      }
    } else {
      deleteCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY);
    }
  };

  const persistMachineOAuthClientCredentials = (
    record: LinearOAuthClientCredentials | null,
    source: CredentialProvenance = deviceCredentialProvenance(),
  ): void => {
    if (!record?.clientId?.trim()) {
      writeMachineCredential(MACHINE_OAUTH_CLIENT_KEY, null);
      deleteCredentialProvenance(MACHINE_OAUTH_CLIENT_KEY);
      return;
    }
    writeMachineCredential(MACHINE_OAUTH_CLIENT_KEY, JSON.stringify({
      clientId: record.clientId.trim(),
      clientSecret: record.clientSecret?.trim() || null,
    }));
    setCredentialProvenance(MACHINE_OAUTH_CLIENT_KEY, source);
  };

  /** The oldest place of the token: the project's settings on this computer, never a file in the project. */
  const legacySecretPath = (): string => {
    const home = findProjectHome(path.dirname(args.adeDir));
    return home ? path.join(home, "local.secret.yaml") : "";
  };

  const migrateLegacyProjectCredentialsIfNeeded = (): void => {
    if (!credentialStore) return;
    // The migration ends in a write (the migrated-roots record), and a write
    // through the lazy store throws while the OS credential store has not
    // answered, or the project folder is away. Defer it: this runs on a read path, and the next read retries.
    if (isSecureStorageCheckPending() || !projectIsThere()) return;
    const projectRoot = path.resolve(path.dirname(args.adeDir));
    const migratedRoots = readMigratedProjectRoots();
    if (migratedRoots.has(projectRoot)) return;
    const hadEncryptedLegacyStore = fs.existsSync(tokenPath) || fs.existsSync(oauthClientPath);

    if (!readMachineToken()) {
      const legacyToken = readEncryptedToken();
      if (legacyToken) {
        persistToken(legacyToken);
        unlinkIfExists(tokenPath);
      } else {
        const legacyPath = legacySecretPath();
        try {
          const raw = fs.readFileSync(legacyPath, "utf8");
          const token = extractLegacyToken(raw);
          // Saving removes the encrypted file, and that file may hold a newer
          // token this launch could not read. Never trade it for the old one.
          if (token && !fs.existsSync(tokenPath)) {
            persistToken({ token, authMode: "manual" });
          }
        } catch (error: unknown) {
          if (!isEnoentError(error)) {
            args.logger?.warn("linear_sync.token_import_failed", {
              legacyPath,
              error: getErrorMessage(error),
            });
          }
        }
      }
    }

    if (!readMachineOAuthClientCredentials()) {
      const storedOAuth = readStoredOAuthClientCredentials();
      const legacyOAuth = storedOAuth ?? readOAuthConfigFileCredentials();
      if (legacyOAuth) {
        persistMachineOAuthClientCredentials(legacyOAuth);
        if (storedOAuth) unlinkIfExists(oauthClientPath);
      }
    }

    if (!hadEncryptedLegacyStore || isSecureStorageAvailable(safeStorage)) {
      markProjectMigrated();
    }
  };

  const persistTokenLocally = (
    record: StoredLinearToken | null,
    source: CredentialProvenance = deviceCredentialProvenance(),
    refreshSource: CredentialProvenance = source,
  ): void => {
    tokenRefresher.forgetOtherOwner();
    assertProjectIsThere();
    if (!record) deleteCredentialProvenance(LINEAR_SHARED_WITH_KEY);
    if (credentialStore) {
      persistMachineTokenLocally(record, source, refreshSource);
      unlinkIfExists(tokenPath);
      return;
    }

    const token = record?.token?.trim() ?? "";
    if (!token.length) {
      try {
        fs.unlinkSync(tokenPath);
      } catch (error: unknown) {
        if (!isEnoentError(error)) throw error;
      }
      deleteCredentialProvenance(MACHINE_TOKEN_KEY);
      deleteCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY);
      return;
    }

    if (!isSecureStorageAvailable(safeStorage)) {
      throw new Error("OS secure storage is unavailable. Cannot store Linear token.");
    }

    if (source.source === "account") setCredentialProvenance(MACHINE_TOKEN_KEY, source);
    if (refreshSource.source === "account" && record?.refreshToken?.trim()) {
      setCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY, refreshSource);
    }
    fs.mkdirSync(secretsDir, { recursive: true });
    const encrypted = safeStorage.encryptString(JSON.stringify({
      token,
      authMode: record?.authMode ?? null,
      refreshToken: record?.refreshToken ?? null,
      expiresAt: record?.expiresAt ?? null,
      clientId: record?.authMode === "oauth" ? record.clientId?.trim() || null : null,
    } satisfies StoredLinearToken));
    fs.writeFileSync(tokenPath, encrypted);
    try {
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // best effort
    }
    if (record?.token?.trim()) {
      if (source.source !== "account") setCredentialProvenance(MACHINE_TOKEN_KEY, source);
    } else {
      deleteCredentialProvenance(MACHINE_TOKEN_KEY);
    }
    if (record?.refreshToken?.trim()) {
      if (refreshSource.source !== "account") setCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY, refreshSource);
    } else {
      deleteCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY);
    }
  };

  function persistToken(
    record: StoredLinearToken,
    source: CredentialProvenance = getCredentialProvenance(MACHINE_TOKEN_KEY),
    refreshSource: CredentialProvenance = getCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY),
    options: { publish?: boolean } = {},
  ): void {
    persistTokenLocally(record, source, refreshSource);
    // The project's connection follows it to the account's other machines.
    const credential = options.publish === false ? null : toAccountCredential(record);
    if (credential) accountSync.publish(credential);
  }

  const persistOAuthClientCredentials = (
    record: LinearOAuthClientCredentials | null,
    source: CredentialProvenance = deviceCredentialProvenance(),
  ): void => {
    if (credentialStore) {
      persistMachineOAuthClientCredentials(record, source);
      unlinkIfExists(oauthClientPath);
      return;
    }

    const clientId = record?.clientId?.trim() ?? "";
    if (!clientId.length) {
      try {
        fs.unlinkSync(oauthClientPath);
      } catch {
        // best effort — file may not exist
      }
      return;
    }

    if (!isSecureStorageAvailable(safeStorage)) {
      throw new Error("OS secure storage is unavailable. Cannot store Linear OAuth client settings.");
    }

    fs.mkdirSync(secretsDir, { recursive: true });
    const encrypted = safeStorage.encryptString(JSON.stringify({
      clientId,
      clientSecret: record?.clientSecret?.trim() || null,
    }));
    fs.writeFileSync(oauthClientPath, encrypted);
    try {
      fs.chmodSync(oauthClientPath, 0o600);
    } catch {
      // best effort
    }
    if (record?.clientId?.trim()) setCredentialProvenance(MACHINE_OAUTH_CLIENT_KEY, source);
    else deleteCredentialProvenance(MACHINE_OAUTH_CLIENT_KEY);
  };

  let legacyImportDone = false;

  const importLegacyTokenIfNeeded = (): void => {
    if (legacyImportDone) return;
    // The import ends in a write that cannot run while the OS credential store
    // has not answered. Leave the flag unset so the next read retries, instead
    // of recording an import that never happened.
    if (isSecureStorageCheckPending()) return;
    legacyImportDone = true;
    const legacyPath = legacySecretPath();
    try {
      // If token already exists or import sentinel is present, skip
      fs.accessSync(tokenPath);
      return;
    } catch {
      // token file doesn't exist — continue
    }
    try {
      fs.accessSync(importSentinelPath);
      return;
    } catch {
      // sentinel doesn't exist — continue
    }
    try {
      const raw = fs.readFileSync(legacyPath, "utf8");
      const token = extractLegacyToken(raw);
      if (!token) {
        fs.mkdirSync(secretsDir, { recursive: true });
        fs.writeFileSync(importSentinelPath, "no_token", "utf8");
        return;
      }
      persistToken({ token, authMode: "manual" });
      fs.mkdirSync(secretsDir, { recursive: true });
      fs.writeFileSync(importSentinelPath, "imported", "utf8");
      args.logger?.info("linear_sync.token_imported_legacy", { legacyPath });
    } catch (error: unknown) {
      if (isEnoentError(error)) return;
      args.logger?.warn("linear_sync.token_import_failed", {
        legacyPath,
        error: getErrorMessage(error)
      });
    }
  };

  /** This computer left the account, and the store has not given up all that came from it. */
  let purgeOwed = false;
  let cachedToken: StoredLinearToken | null | undefined;
  let cachedOAuthCreds: LinearOAuthClientCredentials | null | undefined;

  /**
   * A read while the OS credential store has not answered cannot open an
   * encrypted token file, so "nothing" then is "not readable yet". The answer
   * is not cached in that state: the next read after the keychain answers
   * finds the saved token without a restart or a reconnect. The same is true
   * while the project folder is away. A change that the store has not taken is
   * not cached either, so each read tries it again.
   */
  const getStoredToken = (): StoredLinearToken | null => {
    if (cachedToken !== undefined) return cachedToken;
    const envToken = readEnvToken();
    const token = readConnection() ?? (envToken ? { token: envToken, authMode: "manual" as const } : null);
    if (!isSecureStorageCheckPending() && projectIsThere() && !purgeOwed && !unsavedChange.current()) cachedToken = token;
    return token;
  };

  const invalidateCache = (): void => {
    cachedToken = undefined;
    cachedOAuthCreds = undefined;
  };

  const readLocalStoredToken = (): StoredLinearToken | null => {
    if (credentialStore) {
      migrateLegacyProjectCredentialsIfNeeded();
      return readMachineToken();
    }
    importLegacyTokenIfNeeded();
    return readEncryptedToken();
  };

  /** After a read that found nothing: true when the store can still hold it. */
  const storeIsUnreadable = (): boolean => machineReadFailed
    || isSecureStorageCheckPending()
    || credentialStore?.getLastReadState?.() === "unreadable"
    || !projectIsThere();

  const unsavedChange = createLinearUnsavedChange({
    readStored: () => {
      assertProjectIsThere();
      return toAccountCredential(readLocalStoredToken());
    },
    storeIsUnreadable,
    disconnect: createLinearUnsavedDisconnect({
      projectRoot,
      store: "desktop",
      onFailure: (operation, error) => args.logger?.warn("linear_sync.unsaved_disconnect_failed", { operation, error: getErrorMessage(error) }),
    }),
    writeDisconnect: () => persistTokenLocally(null),
  });

  /** A sign-out counts at once. If the store refuses it, it stays in use and is saved later. */
  const replaceConnection = (credential: LinearAccountCredential | null, write: () => void): void => {
    accountSync.connectionReplaced();
    try {
      unsavedChange.save(credential, write);
    } finally {
      invalidateCache();
    }
  };

  const clearConnection = (): void => replaceConnection(null, () => persistTokenLocally(null));

  const clearEverywhere = (): void => accountSync.disconnect(clearConnection);
  let disconnects = 0;

  /** Removes what came from the account, and keeps what is this device's own. `purgeOwed` stays true until all of it is gone. */
  const purge = (): void => {
    purgeOwed = true;
    invalidateCache();
    if (!projectIsThere()) return;
    const tokenSource = getCredentialProvenance(MACHINE_TOKEN_KEY);
    if (storeIsUnreadable()) return;
    const tokenIsFromAccount = tokenSource.source === "account";
    if (tokenIsFromAccount || getCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY).source === "account") {
      const unsaved = unsavedChange.current();
      const inUse = unsaved ? unsaved.credential : toAccountCredential(readLocalStoredToken());
      const kept = tokenIsFromAccount || !inUse ? null : { ...inUse, refreshToken: null };
      replaceConnection(kept, () => persistTokenLocally(kept, tokenSource, deviceCredentialProvenance()));
    }
    if (getCredentialProvenance(MACHINE_OAUTH_CLIENT_KEY).source === "account") persistOAuthClientCredentials(null);
    purgeOwed = false;
  };

  /** The connection in use, never an environment token. It tries a change that the store has not taken again. */
  const readConnection = (): StoredLinearToken | null => {
    if (purgeOwed) {
      try {
        purge();
      } catch {
        // The write logged it, and the purge stays owed.
      }
      // Nobody can say whose connection the store holds.
      if (purgeOwed && storeIsUnreadable()) return null;
    }
    const unsaved = unsavedChange.settle();
    return unsaved ? unsaved.credential : readLocalStoredToken();
  };

  const accountSync = createLinearAccountSync({
    projectRoot,
    store: "desktop",
    getAccountVault: args.getAccountVault,
    getAccountUserId: args.getAccountUserId,
    getAbsentAccountUserId: args.getAbsentAccountUserId,
    getDeviceId: args.getDeviceId,
    logger: args.logger,
    readLocal: () => {
      readConnection();
      if (purgeOwed) throw new Error("The Linear connection of the earlier account is not removed yet.");
      unsavedChange.assertSaved();
      return toAccountCredential(readLocalStoredToken());
    },
    localAccountUserId: () => getCredentialProvenance(MACHINE_TOKEN_KEY).accountUserId,
    holdsAccountCredential: () => [MACHINE_TOKEN_KEY, MACHINE_REFRESH_TOKEN_KEY].some((key) => getCredentialProvenance(key).source === "account"),
    sharedWith: () => getCredentialProvenance(LINEAR_SHARED_WITH_KEY).accountUserId,
    setSharedWith: (accountUserId) => accountUserId
      ? setCredentialProvenance(LINEAR_SHARED_WITH_KEY, accountProvenance(accountUserId))
      : deleteCredentialProvenance(LINEAR_SHARED_WITH_KEY),
    hasEnvToken: () => readEnvToken() !== null,
    writeFromAccount: (record, accountUserId) => {
      const provenance = accountProvenance(accountUserId);
      persistTokenLocally(record, provenance, provenance);
      unsavedChange.forget();
      invalidateCache();
    },
    clearFromAccount: clearConnection,
  });

  const readOAuthClientCredentials = (): LinearOAuthClientCredentials | null => {
    if (cachedOAuthCreds !== undefined) return cachedOAuthCreds;
    // Same rule as `getStoredToken`: an unreadable-yet answer is not kept.
    const credentials = readOAuthClientCredentialsUncached();
    if (!isSecureStorageCheckPending() && projectIsThere()) cachedOAuthCreds = credentials;
    return credentials;
  };

  function readOAuthClientCredentialsUncached(): LinearOAuthClientCredentials | null {
    if (credentialStore) {
      migrateLegacyProjectCredentialsIfNeeded();
      const stored = readMachineOAuthClientCredentials();
      if (stored) return stored;
      const configFileCredentials = readOAuthConfigFileCredentials();
      if (configFileCredentials) return configFileCredentials;
      if (BUNDLED_LINEAR_OAUTH_CLIENT_ID) {
        return { clientId: BUNDLED_LINEAR_OAUTH_CLIENT_ID, clientSecret: null };
      }
      return null;
    }
    // Priority 1: User-configured credentials (encrypted store)
    const stored = readStoredOAuthClientCredentials();
    if (stored) return stored;
    // Priority 2: Config files in secrets dir
    const configFileCredentials = readOAuthConfigFileCredentials();
    if (configFileCredentials) return configFileCredentials;
    // Priority 3: Bundled client ID (ships with ADE, no secret — uses PKCE)
    if (BUNDLED_LINEAR_OAUTH_CLIENT_ID) {
      return { clientId: BUNDLED_LINEAR_OAUTH_CLIENT_ID, clientSecret: null };
    }
    return null;
  }

  const reloadStoredCredential = (): LinearAccountCredential | null => {
    invalidateCache();
    return toAccountCredential(getStoredToken());
  };

  const tokenRefresher = createLinearTokenRefresher({
    logger: args.logger,
    accountSync,
    fetchImpl: args.fetchImpl,
    store: {
      // No renewal while the drive is away: the new grant could not be saved, and the lock would make the folder again.
      read: () => projectIsThere() ? toAccountCredential(getStoredToken()) : null,
      reload: reloadStoredCredential,
      readClient: readOAuthClientCredentials,
      waitUntilWritable: async () => await credentialStore?.waitUntilWritable?.(MACHINE_REFRESH_TOKEN_KEY) ?? true,
      lockDir: credentialStore ? secretsDir : null,
      saveRenewed: (record) => {
        try {
          unsavedChange.save(record, () => persistToken(record, undefined, undefined, { publish: false }));
        } finally {
          invalidateCache();
        }
      },
      saveRevoked: ({ publish }) => (publish ? clearEverywhere() : clearConnection()),
    },
  });

  const hydrateFromVault = async (): Promise<void> => {
    await accountSync.hydrate();
    tokenRefresher.forgetOtherOwner();
  };

  /** The store took a sign-in made here. Nothing of the connection before it is in use or waits for a save. */
  const afterDeviceSignIn = (): void => {
    accountSync.connectionReplaced();
    unsavedChange.forget();
    invalidateCache();
  };

  return {
    getToken(): string | null {
      return getStoredToken()?.token ?? null;
    },

    /** The local OAuth refresh credential, for the silent account migration. */
    getRefreshToken(): string | null {
      const stored = getStoredToken();
      return stored?.authMode === "oauth" ? stored.refreshToken ?? null : null;
    },

    getRefreshTokenProvenance(): CredentialProvenance {
      return getCredentialProvenance(MACHINE_REFRESH_TOKEN_KEY);
    },

    getTokenOrThrow(): string {
      const token = getStoredToken()?.token ?? null;
      if (!token) throw new Error("Linear token missing. Set it in Settings > Linear.");
      return token;
    },

    setToken(token: string): void {
      persistToken({ token, authMode: "manual" }, deviceCredentialProvenance());
      afterDeviceSignIn();
    },

    setOAuthToken(args: {
      accessToken: string;
      refreshToken?: string | null;
      expiresAt?: string | null;
      /** The client whose code exchange returned this token. */
      clientId?: string | null;
    }): void {
      persistToken(
        {
          token: args.accessToken,
          authMode: "oauth",
          refreshToken: args.refreshToken ?? null,
          expiresAt: args.expiresAt ?? null,
          clientId: args.clientId?.trim() || null,
        },
        deviceCredentialProvenance(),
        deviceCredentialProvenance(),
      );
      afterDeviceSignIn();
    },

    clearToken(): void {
      disconnects += 1;
      clearEverywhere();
    },
    /** How often the person disconnected here. A sign-in that started before the last time must not connect again (`linearOAuthService.ts`). */
    getDisconnects: (): number => disconnects,

    setOAuthClientCredentials(args: {
      clientId: string;
      clientSecret?: string | null;
    }): void {
      const clientId = args.clientId.trim();
      if (!clientId.length) {
        throw new Error("A Linear OAuth client ID is required.");
      }
      persistOAuthClientCredentials({
        clientId,
        clientSecret: args.clientSecret?.trim() || null,
      });
      invalidateCache();
    },

    clearOAuthClientCredentials(): void {
      persistOAuthClientCredentials(null);
      invalidateCache();
    },

    /** Remove account-hydrated Linear values while retaining device values. */
    purgeAccountCredentials(): void {
      accountSync.accountLeft();
      purge();
      if (purgeOwed) args.logger?.warn("linear_sync.account_purge_deferred", {});
    },

    getStatus(): {
      tokenStored: boolean;
      authMode: "manual" | "oauth" | null;
      tokenExpiresAt: string | null;
      refreshTokenStored: boolean;
      oauthConfigured: boolean;
      credentialStorage: IntegrationCredentialStorage;
    } {
      const stored = getStoredToken();
      return {
        credentialStorage: accountSync.storage(),
        tokenStored: stored != null,
        authMode: stored?.authMode ?? null,
        tokenExpiresAt: stored?.expiresAt ?? null,
        refreshTokenStored: Boolean(stored?.refreshToken),
        // The bundled ADE app client makes OAuth always available; a custom
        // client (if configured) takes precedence over it.
        oauthConfigured: true,
      };
    },

    getOAuthClientCredentials(): LinearOAuthClientCredentials | null {
      // Resolution order lives in readOAuthClientCredentials: user-configured
      // client, then config file, then the bundled ADE Linear app (PKCE — no
      // client secret ships with ADE).
      return readOAuthClientCredentials();
    },

    getOAuthClientSource(): LinearOAuthClientSource {
      // Compare by client id, not by which branch resolved: the bundled id is
      // the ADE app even when a user pasted it in as a "custom" client.
      const credentials = readOAuthClientCredentials();
      return credentials?.clientId === BUNDLED_LINEAR_OAUTH_CLIENT_ID ? "ade-app" : "custom";
    },

    ensureFreshToken: tokenRefresher.ensureFresh,
    hydrateFromVault,
  };
}

export type LinearCredentialService = ReturnType<typeof createLinearCredentialService>;
