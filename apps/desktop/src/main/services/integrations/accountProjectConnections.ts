/**
 * A project's Linear and Jira connection while no computer that has the
 * project is on.
 *
 * The connection of a project is one item in the account vault, and every
 * computer that opens the project takes it from there. So this computer can
 * make, replace and remove it without a copy of the project. The calls are the
 * ones a computer with the project answers
 * (`shared/adeCloud/projectConnections.ts`).
 *
 * - Only the app's own window reaches this (a trusted IPC handler). It is not a
 *   runtime action, so no agent and no CLI has it, and no answer has a token.
 * - The project comes from the signed-in account's list, never from the
 *   caller. Each write names that account, so it never reaches another one.
 * - It touches only the addresses that this computer proved for the
 *   repository (`accountProjectCredentialKeys`).
 * - Nobody here keeps the connection, so a Linear grant has no `refreshOwner`:
 *   the account server, or the first computer that needs it, claims it.
 */
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AccountProjectConnectionAnswer, AccountProjectConnectionCall } from "../../../shared/adeCloud/projectConnections";
import { BRAND } from "../../../shared/brand";
import { isRecord } from "../../../shared/guards";
import type { CtoGetLinearOAuthSessionResult, CtoStartLinearOAuthResult } from "../../../shared/types";
import type { AccountVaultWriteOptions } from "../../../shared/types/accountVault";
import type { JiraConnectArgs } from "../../../shared/types/jira";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import { readAccountVaultItemAcross } from "../account/accountVaultRead";
import {
  accountProjectCredentialKeys,
  type AccountProjectCredentialKeys,
  type IntegrationCredentialStorage,
} from "../account/integrationCredentialStorage";
import { describeVaultFailure } from "../account/vaultWrite";
import { encodeLinearAccountCredential, type LinearAccountCredential } from "../cto/linearAccountSync";
import { ADE_LINEAR_APP_CLIENT_ID } from "../cto/linearAppClient";
import { createLinearOAuthService, type LinearOAuthService } from "../cto/linearOAuthService";
import {
  decodeJiraCredential,
  encodeJiraCredential,
  JIRA_ACCOUNT_VAULT_KEY,
  JIRA_ACCOUNT_VAULT_KIND,
} from "../jira/jiraCredentialService";
import { createJiraService } from "../jira/jiraService";
import type { Logger } from "../logging/logger";

const LINEAR = { kind: "integration", key: "linear", name: "Linear" } as const;
const JIRA = { kind: JIRA_ACCOUNT_VAULT_KIND, key: JIRA_ACCOUNT_VAULT_KEY, name: "Jira" } as const;
type Connection = typeof LINEAR | typeof JIRA;

const IN_ACCOUNT: IntegrationCredentialStorage = { storage: "account", reason: null, message: null };
/** A second sync that finds nothing left to upload answers without the network. */
const JUST_SYNCED_MS = 60_000;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function createAccountProjectConnections(deps: {
  vault: Pick<AccountVaultBridge, "list" | "get" | "set" | "remove" | "sync">;
  /** The account signed in now, or null. */
  accountUserId: () => string | null;
  /** Ends another Linear sign-in of this app that holds the callback port. */
  freeLinearCallbackPort?: () => Promise<void>;
  fetchImpl?: typeof fetch;
  logger?: Logger | null;
}) {
  const logFailure = (operation: string, detail: unknown): void => {
    deps.logger?.warn("account_project_connection.vault_failed", { operation, error: describeVaultFailure(detail) });
  };

  const keysOf = (projectId: string): AccountProjectCredentialKeys => {
    const accountUserId = deps.accountUserId();
    if (!accountUserId) {
      throw new AdeExpectedError(`Sign in to your ${BRAND.NAME} account to change this project's connections.`, "user");
    }
    const keys = accountProjectCredentialKeys(projectId, accountUserId);
    if (!keys) {
      throw new AdeExpectedError(
        `Your ${BRAND.NAME} account has no GitHub or ${BRAND.NAME}-hosted repository for this project. Change its connections on a computer that has it.`,
        "user",
      );
    }
    return keys;
  };

  /** The vault takes a write first on this computer. The panes and other computers read the account, so the upload is part of the change. */
  const upload = async (): Promise<void> => {
    // The first call can join a sync that started before the write.
    await deps.vault.sync();
    const synced = await deps.vault.sync({ maxAgeMs: JUST_SYNCED_MS });
    if (synced.ok && synced.value === "ready") return;
    logFailure("sync", synced.ok ? synced.value : synced);
    throw new AdeExpectedError(
      `${BRAND.NAME} saved this change on this computer, but could not reach your account. It uploads the change when the account answers.`,
      "network",
    );
  };

  const save = async (keys: AccountProjectCredentialKeys, connection: Connection, value: string, options: AccountVaultWriteOptions = {}): Promise<void> => {
    for (const address of keys.proved) {
      const written = await deps.vault.set(address, connection.kind, connection.key, value, { ...options, expectedAccountUserId: keys.accountUserId });
      if (written.ok) continue;
      logFailure("set", written);
      throw new AdeExpectedError(`${BRAND.NAME} could not save the ${connection.name} connection to your account. Try again.`, "environment");
    }
    await upload();
  };

  const remove = async (keys: AccountProjectCredentialKeys, connection: Connection): Promise<void> => {
    for (const address of keys.proved) {
      const removed = await deps.vault.remove(address, connection.kind, connection.key, { expectedAccountUserId: keys.accountUserId });
      if (removed.ok) continue;
      logFailure("remove", removed);
      throw new AdeExpectedError(`${BRAND.NAME} could not remove the ${connection.name} connection from your account. Try again.`, "environment");
    }
    await upload();
    // The account server also reads the repository's older addresses, so a
    // copy there still connects the project. Only a computer that proved the
    // address may remove it. The list names the item and has no value.
    for (const address of keys.unproved) {
      const listed = await deps.vault.list(address);
      if (!listed.ok || !listed.value.some((item) => item.kind === connection.kind && item.key === connection.key && item.deleted !== true)) continue;
      throw new AdeExpectedError(
        `${connection.name} is still connected through an earlier address of this repository. Disconnect it on a computer that has the project.`,
        "user",
      );
    }
  };

  const saveLinear = (keys: AccountProjectCredentialKeys, credential: LinearAccountCredential): Promise<void> =>
    save(keys, LINEAR, encodeLinearAccountCredential(credential), { refreshOwner: null });

  // ---- Linear's browser sign-in. The browser is on this computer, so this app takes the callback. ----

  /** The last one started. Each has its own service, so its token can go only to the project it started for. */
  let signIn: LinearOAuthService | null = null;
  let signInTail: Promise<unknown> = Promise.resolve();

  const endSignIn = async (): Promise<void> => {
    const ended = signIn;
    signIn = null;
    await ended?.dispose();
  };

  const startSignIn = (keys: AccountProjectCredentialKeys): Promise<CtoStartLinearOAuthResult> => {
    const work = signInTail.then(async () => {
      await endSignIn();
      await deps.freeLinearCallbackPort?.();
      signIn = createLinearOAuthService({
        credentials: {
          getOAuthClientCredentials: () => ({ clientId: ADE_LINEAR_APP_CLIENT_ID, clientSecret: null }),
          getOAuthClientSource: () => "ade-app",
          setOAuthToken: (token) => saveLinear(keys, {
            token: token.accessToken,
            authMode: "oauth",
            refreshToken: token.refreshToken ?? null,
            expiresAt: token.expiresAt ?? null,
            clientId: token.clientId ?? null,
          }),
        },
        logger: deps.logger,
        fetchImpl: deps.fetchImpl,
      });
      return await signIn.startSession();
    });
    signInTail = work.catch(() => undefined);
    return work;
  };

  const noSignIn: CtoGetLinearOAuthSessionResult = { status: "expired", error: "The Linear sign-in ended. Start it again." };

  // ---- Jira ----

  /** Jira's own checks and answers, over a connection that only this call holds. */
  const jiraWith = (credentials: JiraConnectArgs | null) => {
    let held = credentials;
    const service = createJiraService({
      credentials: {
        getCredentials: () => held,
        setCredentials: (next) => { held = next; },
        clearCredentials: () => { held = null; },
        storage: () => IN_ACCOUNT,
      },
      fetchImpl: deps.fetchImpl,
    });
    return { service, held: () => held };
  };

  const jiraStatus = async (projectId: string): Promise<AccountProjectConnectionAnswer> => {
    const keys = accountProjectCredentialKeys(projectId, deps.accountUserId());
    const read = keys && await readAccountVaultItemAcross(deps.vault, keys.proved, JIRA, decodeJiraCredential, logFailure);
    // Nothing here is no answer: the account can have a connection that this
    // computer did not get yet, or has at an address it did not prove.
    if (!read?.value) return { handled: false };
    return { handled: true, result: await jiraWith(read.value).service.getConnectionStatus() };
  };

  const answer = async (call: AccountProjectConnectionCall): Promise<AccountProjectConnectionAnswer> => {
    const projectId = text(call.projectId);
    const args = isRecord(call.args) ? call.args : {};
    switch (`${call.domain}.${call.action}`) {
      case "linear_credentials.setToken": {
        const token = text(call.arg);
        if (!token) throw new AdeExpectedError("Enter a Linear API key.", "user");
        await saveLinear(keysOf(projectId), { token, authMode: "manual", refreshToken: null, expiresAt: null });
        return { handled: true, result: null };
      }
      case "linear_credentials.clearToken":
        await remove(keysOf(projectId), LINEAR);
        return { handled: true, result: null };
      case "linear_oauth.startSession":
        return { handled: true, result: await startSignIn(keysOf(projectId)) };
      case "linear_oauth.getSession":
        return { handled: true, result: signIn?.getSession(text(call.arg)) ?? noSignIn };
      case "linear_oauth.cancelSession":
        return { handled: true, result: await signIn?.cancelSession(text(args.sessionId)) ?? noSignIn };
      case "jira.getConnectionStatus":
        return await jiraStatus(projectId);
      case "jira.connect": {
        const keys = keysOf(projectId);
        const jira = jiraWith(null);
        const status = await jira.service.connect({ siteUrl: text(args.siteUrl), email: text(args.email), apiToken: text(args.apiToken) });
        await save(keys, JIRA, encodeJiraCredential(jira.held()!));
        return { handled: true, result: status };
      }
      case "jira.disconnect":
        await remove(keysOf(projectId), JIRA);
        return { handled: true, result: jiraWith(null).service.disconnect() };
      default:
        return { handled: false };
    }
  };

  return {
    answer,
    /** Frees the callback port for a Linear sign-in that another part of this app starts. */
    endLinearSignIn: (): Promise<void> => {
      const work = signInTail.then(endSignIn);
      signInTail = work.catch(() => undefined);
      return work;
    },
  };
}
