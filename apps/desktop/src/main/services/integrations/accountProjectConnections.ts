/**
 * A project's Linear and Jira connection, its Linear agent and its GitHub
 * links while no computer that has the project is on.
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
 *   the account server, or the first computer that needs it, claims it. This
 *   module never renews one.
 * - The Linear agent belongs to the Linear workspace and the webhook relay
 *   holds it, so its status and its switches need the person's Linear token
 *   and no copy. A rule for it needs a computer: the rules shown here are the
 *   ones that the account keeps.
 * - A link on GitHub is one GitHub request for the repository of the project.
 */
import { AdeExpectedError } from "../../../shared/expectedError";
import type { AccountProjectConnectionAnswer, AccountProjectConnectionCall } from "../../../shared/adeCloud/projectConnections";
import { BRAND } from "../../../shared/brand";
import { isRecord } from "../../../shared/guards";
import { errorMessage } from "../../../shared/runtimeErrors";
import { AUTOMATION_RULE_KEY_PREFIX } from "../../../shared/automationHome";
import type { ConfigAutomationRule, CtoGetLinearOAuthSessionResult, CtoStartLinearOAuthResult, GitHubAutolink, LinearAgentOverview } from "../../../shared/types";
import type { AccountVaultWriteOptions } from "../../../shared/types/accountVault";
import type { JiraConnectArgs } from "../../../shared/types/jira";
import type { AccountSettingsSyncService } from "../account/accountSettingsSync";
import type { AccountVaultBridge } from "../account/accountVaultBridge";
import { readAccountVaultItemAcross } from "../account/accountVaultRead";
import {
  accountProjectCredentialKeys,
  requireAccountProjectKeys,
  type AccountProjectCredentialKeys,
  type IntegrationCredentialStorage,
} from "../account/integrationCredentialStorage";
import { describeVaultFailure } from "../account/vaultWrite";
import { resolveLinearRelayBaseUrl } from "../automations/linearRelayConfig";
import {
  decodeLinearAccountCredential,
  encodeLinearAccountCredential,
  LINEAR_ACCOUNT_VAULT_KEY,
  LINEAR_ACCOUNT_VAULT_KIND,
  type LinearAccountCredential,
} from "../cto/linearAccountSync";
import { createLinearAgentRelayClient, type LinearAgentRelayClient } from "../cto/linearAgentRelayClient";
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

const LINEAR = { kind: LINEAR_ACCOUNT_VAULT_KIND, key: LINEAR_ACCOUNT_VAULT_KEY, name: "Linear" } as const;
const JIRA = { kind: JIRA_ACCOUNT_VAULT_KIND, key: JIRA_ACCOUNT_VAULT_KEY, name: "Jira" } as const;
type Connection = typeof LINEAR | typeof JIRA;

const IN_ACCOUNT: IntegrationCredentialStorage = { storage: "account", reason: null, message: null };
/** A second sync that finds nothing left to upload answers without the network. */
const JUST_SYNCED_MS = 60_000;
/** The reads of one page share one sync. */
const FRESH_READ_MS = 10_000;
/** A Linear token this close to its end counts as ended. */
const LINEAR_EXPIRY_MARGIN_MS = 60_000;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export function createAccountProjectConnections(deps: {
  vault: Pick<AccountVaultBridge, "list" | "get" | "set" | "remove" | "sync">;
  /** The account signed in now, or null. */
  accountUserId: () => string | null;
  /** The DAEX account's token, for the relay that holds the Linear agent. */
  accountAccessToken: () => Promise<string | null>;
  /** The account's settings rows, for the automation rules that follow it. */
  settings: Pick<AccountSettingsSyncService, "list">;
  /** GitHub, with this computer's sign-in. */
  github: () => {
    listRepoAutolinks: (owner: string, name: string) => Promise<GitHubAutolink[]>;
    createRepoAutolink: (owner: string, name: string, args: { keyPrefix: string; urlTemplate: string; isAlphanumeric?: boolean }) => Promise<GitHubAutolink>;
  };
  /** Ends another Linear sign-in of this app that holds the callback port. */
  freeLinearCallbackPort?: () => Promise<void>;
  fetchImpl?: typeof fetch;
  logger?: Logger | null;
}) {
  const logFailure = (operation: string, detail: unknown): void => {
    deps.logger?.warn("account_project_connection.vault_failed", { operation, error: describeVaultFailure(detail) });
  };

  const keysOf = (projectId: string): AccountProjectCredentialKeys => requireAccountProjectKeys(projectId, deps.accountUserId(), {
    signedOut: `Sign in to your ${BRAND.NAME} account to change this project's connections.`,
    noRepository: `Your ${BRAND.NAME} account has no GitHub or ${BRAND.NAME}-hosted repository for this project. Change its connections on a computer that has it.`,
  });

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

  /**
   * The changes of the projects' connections, in the order a person asked for
   * them. The newest one wins, also when the sign-in or the check of an
   * earlier one ends after it.
   */
  let lastChangeAsked = 0;
  const lastChangeMade = new Map<string, number>();
  const changeKey = (keys: AccountProjectCredentialKeys, connection: Connection): string => `${connection.key} ${keys.accountUserId} ${keys.proved[0]}`;

  const remove = async (keys: AccountProjectCredentialKeys, connection: Connection): Promise<void> => {
    lastChangeMade.set(changeKey(keys, connection), ++lastChangeAsked);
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
      if (!listed.ok) {
        logFailure("list", listed);
        throw new AdeExpectedError(
          `${BRAND.NAME} disconnected ${connection.name}, but could not check the earlier addresses of this repository. Look at this page again in a minute.`,
          "environment",
        );
      }
      if (!listed.value.some((item) => item.kind === connection.kind && item.key === connection.key && item.deleted !== true)) continue;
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

  /** The person's own sign-in, or (with `installAgent`) the approval that adds the agent to a workspace. */
  const startSignIn = (keys: AccountProjectCredentialKeys, installAgent?: LinearAgentRelayClient["install"]): Promise<CtoStartLinearOAuthResult> => {
    const work = signInTail.then(async () => {
      await endSignIn();
      await deps.freeLinearCallbackPort?.();
      signIn = createLinearOAuthService({
        credentials: {
          getOAuthClientCredentials: () => ({ clientId: ADE_LINEAR_APP_CLIENT_ID, clientSecret: null }),
          getOAuthClientSource: () => "ade-app",
          // Only a disconnect counts for Linear, so its number changes with each one.
          getDisconnects: () => lastChangeMade.get(changeKey(keys, LINEAR)) ?? 0,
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
      if (!installAgent) return await signIn.startSession();
      signIn.setAgentTokenHandler(async (token) => { await installAgent(token); });
      return await signIn.startSession({ purpose: "agent-install" });
    });
    signInTail = work.catch(() => undefined);
    return work;
  };

  const noSignIn: CtoGetLinearOAuthSessionResult = { status: "expired", error: "The Linear sign-in ended. Start it again." };

  // ---- The Linear agent ----

  /**
   * The project's Linear connection as the account has it now, never renewed
   * here. Another computer can have connected another workspace since the last
   * sync, so a change of the agent needs an answer from the account first.
   */
  const readLinear = async (keys: AccountProjectCredentialKeys, isForChange: boolean): Promise<LinearAccountCredential | null> => {
    const synced = await deps.vault.sync(isForChange ? undefined : { maxAgeMs: FRESH_READ_MS });
    if (isForChange && !(synced.ok && synced.value === "ready")) {
      logFailure("sync", synced.ok ? synced.value : synced);
      throw new AdeExpectedError(`${BRAND.NAME} could not reach your account to check which Linear workspace this project uses. Try again.`, "network");
    }
    const held = (await readAccountVaultItemAcross(deps.vault, keys.proved, LINEAR, decodeLinearAccountCredential, logFailure))?.value ?? null;
    // The account server renews a sign-in that ended.
    if (held?.authMode === "oauth" && held.expiresAt !== null && Date.parse(held.expiresAt) <= Date.now() + LINEAR_EXPIRY_MARGIN_MS) {
      throw new AdeExpectedError("Your Linear sign-in is being renewed. Try again in a minute.", "environment");
    }
    return held;
  };

  const linearAgent = (keys: AccountProjectCredentialKeys, isForChange: boolean): LinearAgentRelayClient => createLinearAgentRelayClient({
    getRelayBaseUrl: resolveLinearRelayBaseUrl,
    // As every computer sends it (`createLinearAccessTokenGetter`): a sign-in as a Bearer token, an API key as it is.
    getLinearAccessToken: async () => {
      const credential = await readLinear(keys, isForChange);
      if (!credential) return null;
      const token = credential.token.replace(/^bearer\s+/i, "");
      return credential.authMode === "oauth" ? `Bearer ${token}` : token;
    },
    getAccountAccessToken: deps.accountAccessToken,
    fetchImpl: deps.fetchImpl,
  });

  /** The automation rules for the agent that follow the account. */
  const agentRules = async (keys: AccountProjectCredentialKeys): Promise<LinearAgentOverview["rules"]> => {
    const rules = new Map<string, LinearAgentOverview["rules"][number]>();
    for (const address of keys.proved) {
      const listed = await deps.settings.list(address);
      if (!listed.ok) continue;
      for (const row of listed.value) {
        if (!row.key.startsWith(AUTOMATION_RULE_KEY_PREFIX) || !isRecord(row.value)) continue;
        const id = row.key.slice(AUTOMATION_RULE_KEY_PREFIX.length);
        const rule = row.value as Partial<ConfigAutomationRule>;
        const triggers = Array.isArray(rule.triggers) ? rule.triggers : rule.trigger ? [rule.trigger] : [];
        const triggerTypes = triggers.flatMap((trigger) => (trigger?.type ? [trigger.type] : []));
        if (rules.has(id) || !triggerTypes.some((type) => type.startsWith("linear.agent_"))) continue;
        rules.set(id, {
          id,
          name: text(rule.name) || "Untitled automation",
          enabled: rule.enabled !== false,
          triggerTypes,
          modelId: rule.modelConfig?.modelId ?? null,
          laneMode: rule.execution?.laneMode ?? null,
        });
      }
    }
    return [...rules.values()];
  };

  /** Empty sessions: the chats are on the computers that run them. */
  const agentOverview = async (keys: AccountProjectCredentialKeys): Promise<LinearAgentOverview> => {
    const rules = await agentRules(keys);
    try {
      return { available: true, message: null, status: await linearAgent(keys, false).getStatus(), rules, activeSessions: [] };
    } catch (error) {
      return { available: false, message: errorMessage(error), status: null, rules, activeSessions: [] };
    }
  };

  // ---- Links on GitHub ----

  /** The project's repository on GitHub, or null for one that is not on GitHub. */
  const githubRepo = (projectId: string): { owner: string; name: string } | null => {
    const [host, owner, name, ...rest] = (keysOf(projectId).proved[0] ?? "").slice("repo:".length).split("/");
    return host === "github.com" && owner && name && rest.length === 0 ? { owner, name } : null;
  };

  /** The project's own repository: one that the caller names is not used. */
  const githubRepoOrThrow = (projectId: string): { owner: string; name: string } => {
    const repo = githubRepo(projectId);
    if (!repo) throw new AdeExpectedError("This project is not on GitHub.", "user");
    return repo;
  };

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

  /**
   * An answer from Jira with the project's connection. No connection here is
   * no answer: the account can have one at an address that this computer did
   * not prove. A vault that is not in sync is none either: another computer
   * can have replaced or removed the connection.
   */
  const askJira = async (
    projectId: string,
    ask: (service: ReturnType<typeof createJiraService>) => Promise<unknown>,
  ): Promise<AccountProjectConnectionAnswer> => {
    const keys = accountProjectCredentialKeys(projectId, deps.accountUserId());
    if (!keys) return { handled: false };
    const synced = await deps.vault.sync({ maxAgeMs: FRESH_READ_MS });
    if (!synced.ok || synced.value !== "ready") return { handled: false };
    const read = await readAccountVaultItemAcross(deps.vault, keys.proved, JIRA, decodeJiraCredential, logFailure);
    if (!read?.value) return { handled: false };
    return { handled: true, result: await ask(jiraWith(read.value).service) };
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
        return await askJira(projectId, (jira) => jira.getConnectionStatus());
      case "jira.listProjects":
        return await askJira(projectId, (jira) => jira.listProjects({ query: text(args.query) }));
      case "jira.connect": {
        const keys = keysOf(projectId);
        const jira = jiraWith(null);
        const change = ++lastChangeAsked;
        const status = await jira.service.connect({ siteUrl: text(args.siteUrl), email: text(args.email), apiToken: text(args.apiToken) });
        if (change < (lastChangeMade.get(changeKey(keys, JIRA)) ?? 0)) {
          throw new AdeExpectedError("Jira was connected or disconnected again during this check. That later change stays.", "user");
        }
        lastChangeMade.set(changeKey(keys, JIRA), change);
        await save(keys, JIRA, encodeJiraCredential(jira.held()!));
        return { handled: true, result: status };
      }
      case "jira.disconnect":
        await remove(keysOf(projectId), JIRA);
        return { handled: true, result: jiraWith(null).service.disconnect() };
      case "linear_agent.getOverview":
        return { handled: true, result: await agentOverview(keysOf(projectId)) };
      case "linear_agent.startInstall": {
        const keys = keysOf(projectId);
        return { handled: true, result: await startSignIn(keys, linearAgent(keys, true).install) };
      }
      case "linear_agent.getInstallSession":
        return { handled: true, result: signIn?.getSession(text(args.sessionId)) ?? noSignIn };
      case "linear_agent.registerMember":
      case "linear_agent.unregisterMember":
      case "linear_agent.updateSettings":
      case "linear_agent.uninstall": {
        const keys = keysOf(projectId);
        const agent = linearAgent(keys, true);
        if (call.action === "registerMember") await agent.registerMember({ replace: args.replace === true });
        else if (call.action === "unregisterMember") await agent.unregisterMember();
        else if (call.action === "uninstall") await agent.uninstall();
        else await agent.updateSettings({ fallbackMode: args.fallbackMode === "runner" ? "runner" : "reply", runner: args.runner === "self" ? "self" : null });
        return { handled: true, result: await agentOverview(keys) };
      }
      case "github.detectRepo":
        return { handled: true, result: githubRepo(projectId) };
      case "github.listRepoAutolinks": {
        const { owner, name } = githubRepoOrThrow(projectId);
        return { handled: true, result: await deps.github().listRepoAutolinks(owner, name) };
      }
      case "github.createRepoAutolink": {
        const { owner, name } = githubRepoOrThrow(projectId);
        const keyPrefix = text(args.keyPrefix);
        const urlTemplate = text(args.urlTemplate);
        if (!keyPrefix || !urlTemplate.includes("<num>")) throw new AdeExpectedError("A link on GitHub needs a prefix and an address with <num>.", "user");
        return { handled: true, result: await deps.github().createRepoAutolink(owner, name, { keyPrefix, urlTemplate, isAlphanumeric: args.isAlphanumeric === true }) };
      }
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
