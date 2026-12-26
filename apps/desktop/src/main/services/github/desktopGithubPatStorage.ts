import fs from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";
import { resolveAdeLayout } from "../../../shared/adeLayout";
import type { Logger } from "../logging/logger";
import { isSecureStorageAvailable, isSecureStorageCheckPending } from "../shared/secureStorage";
import { asString } from "../shared/utils";
import { readCredentialWithState } from "./credentialReadState";
import type { GithubPatStorage, GithubServiceHost } from "./githubService";

const AUTH_STORE_FILE_NAME = "github-token.v1.bin";
const MACHINE_TOKEN_KEY = "github.token.v1";

/**
 * The desktop app's copy of the pasted GitHub token: a file sealed with
 * `safeStorage`, and the machine credential store that the brain reads too.
 */
export function createDesktopGithubPatStorage({ logger, projectRoot, appDataDir, credentialStore }: {
  logger: Logger;
  projectRoot: string;
  appDataDir: string;
  credentialStore: GithubServiceHost["credentialStore"];
}): GithubPatStorage {
  const legacyGithubStateDir = resolveAdeLayout(projectRoot).githubSecretsDir;
  const legacyTokenPath = path.join(legacyGithubStateDir, AUTH_STORE_FILE_NAME);
  const githubStateDir = path.join(appDataDir, "secrets", "github");
  const tokenPath = path.join(githubStateDir, AUTH_STORE_FILE_NAME);

  let tokenDecryptionFailed = false;
  let machineTokenReadFailed = false;
  // Sticky across reads so the status can report it, and so the log line below
  // fires on the transition instead of on every cached status refresh.
  let credentialStoreUnreadable = false;

  /**
   * Records whether the credential file was readable on the read that just ran,
   * warning once per transition into unreadable.
   */
  const noteCredentialStoreReadState = (unreadable: boolean): boolean => {
    if (unreadable !== credentialStoreUnreadable) {
      credentialStoreUnreadable = unreadable;
      if (unreadable) {
        const fields = { reason: credentialStore?.getLastReadFailureReason?.() ?? null };
        // The keychain's prompt is up: an expected wait, not a failure.
        if (isSecureStorageCheckPending()) logger.info("github.credential_store_waiting_for_keychain", fields);
        else logger.warn("github.credential_store_unreadable", fields);
      }
    }
    return unreadable;
  };

  const readMachineToken = (): string | null => {
    if (!credentialStore) return null;
    // The read and the readability verdict come back together: an undecryptable
    // store returns an EMPTY view instead of throwing, so an absent token means
    // either "never connected" or "connected, but ADE cannot read it", and only
    // the store's own read state tells the two apart.
    const read = readCredentialWithState(credentialStore, MACHINE_TOKEN_KEY, {
      onError: (error) => {
        logger.warn("github.machine_token_read_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
    const unreadable = noteCredentialStoreReadState(read.unreadable);
    if (read.value) {
      machineTokenReadFailed = false;
      return read.value;
    }
    machineTokenReadFailed = unreadable;
    return null;
  };

  const persistMachineToken = (token: string | null): void => {
    if (!credentialStore) return;
    try {
      const clean = (token ?? "").trim();
      if (clean) {
        credentialStore.setSync(MACHINE_TOKEN_KEY, clean);
      } else {
        credentialStore.deleteSync(MACHINE_TOKEN_KEY);
      }
      machineTokenReadFailed = false;
      // A write that landed re-sealed the store with a key this process holds,
      // so whatever made the previous read unreadable no longer applies.
      credentialStoreUnreadable = false;
    } catch (error) {
      machineTokenReadFailed = true;
      logger.warn("github.machine_token_write_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const syncMachineToken = (token: string | null): void => {
    try {
      persistMachineToken(token);
    } catch {
      // persistMachineToken already logged the write failure.
    }
  };

  const readEncryptedToken = (candidatePath: string): string | null => {
    if (!fs.existsSync(candidatePath)) return null;
    try {
      const bytes = fs.readFileSync(candidatePath);
      if (!isSecureStorageAvailable(safeStorage)) {
        // The keychain's prompt is up: not a decrypt failure, read again later.
        if (isSecureStorageCheckPending()) return null;
        tokenDecryptionFailed = true;
        logger.warn("github.token_decryption_failed", {
          reason: "os_secure_storage_unavailable",
          message: "OS secure storage is unavailable; GitHub token cannot be decrypted. Please re-authenticate."
        });
        return null;
      }
      const decrypted = safeStorage.decryptString(bytes);
      const parsed = JSON.parse(decrypted) as { token?: unknown };
      const token = asString(parsed?.token);
      tokenDecryptionFailed = false;
      return token.trim().length ? token.trim() : null;
    } catch (error) {
      tokenDecryptionFailed = true;
      logger.warn("github.token_decryption_failed", {
        reason: "decrypt_or_parse_error",
        message: "GitHub token exists but could not be decrypted. The token may be corrupted — please re-authenticate.",
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  };

  const removeTokenFile = (candidatePath: string): void => {
    try {
      if (fs.existsSync(candidatePath)) fs.unlinkSync(candidatePath);
    } catch {
      // ignore
    }
  };

  const persistEncryptedToken = (candidatePath: string, token: string | null): void => {
    const clean = (token ?? "").trim();
    if (!clean) {
      removeTokenFile(candidatePath);
      return;
    }

    if (!isSecureStorageAvailable(safeStorage)) {
      // The machine credential store holds it instead (Linux with no keyring).
      // The old file stays: this save can still fail, and it may become
      // readable when the keyring is back.
      if (credentialStore) return;
      throw new Error("OS secure storage is unavailable. Cannot persist GitHub token.");
    }

    fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
    const encrypted = safeStorage.encryptString(JSON.stringify({ token: clean }));
    fs.writeFileSync(candidatePath, encrypted);
    try {
      fs.chmodSync(candidatePath, 0o600);
    } catch {
      // ignore best-effort chmod
    }
  };

  let migrationDone = false;
  const migrateLegacyTokenIfNeeded = (): string | null => {
    const globalToken = readEncryptedToken(tokenPath);
    if (globalToken) {
      syncMachineToken(globalToken);
      tokenDecryptionFailed = false;
      migrationDone = true;
      return globalToken;
    }

    if (migrationDone) return null;
    // The OS credential store has not answered: this file cannot be opened
    // yet, so its silence now is "not readable yet", not "none there". Left
    // unlatched, the read after the keychain answers migrates it as usual.
    if (isSecureStorageCheckPending()) return null;

    const legacyToken = readEncryptedToken(legacyTokenPath);
    if (!legacyToken) { migrationDone = true; return null; }

    try {
      persistEncryptedToken(tokenPath, legacyToken);
      syncMachineToken(legacyToken);
      removeTokenFile(legacyTokenPath);
      logger.info("github.token_migrated_to_global_store", { projectRoot });
    } catch (error) {
      logger.warn("github.token_migration_failed", {
        projectRoot,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    tokenDecryptionFailed = false;
    migrationDone = true;
    return legacyToken;
  };

  const readStoredPatToken = (): string | null => {
    const machineToken = readMachineToken();
    if (machineToken) {
      tokenDecryptionFailed = false;
      return machineToken;
    }
    // Reset, so only this read's legacy file can report itself unreadable.
    tokenDecryptionFailed = false;
    const token = migrateLegacyTokenIfNeeded();
    if (token) return token;
    tokenDecryptionFailed = tokenDecryptionFailed || machineTokenReadFailed;
    return null;
  };

  return {
    read: readStoredPatToken,
    readWithState: async () => {
      const token = readStoredPatToken();
      return { token, storeUnreadable: credentialStoreUnreadable };
    },
    peek: readStoredPatToken,
    save(token) {
      persistEncryptedToken(tokenPath, token);
      persistMachineToken(token);
      removeTokenFile(legacyTokenPath);
      tokenDecryptionFailed = false;
    },
    remove() {
      removeTokenFile(tokenPath);
      persistMachineToken(null);
      removeTokenFile(legacyTokenPath);
      tokenDecryptionFailed = false;
    },
    // Nothing is kept in memory: every read opens the store.
    forget: () => null,
    decryptionFailed: () => tokenDecryptionFailed,
  };
}
