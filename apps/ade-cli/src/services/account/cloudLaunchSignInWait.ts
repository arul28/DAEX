import { refreshProviderPlan } from "../../../../desktop/src/main/services/adeCloud/providerPlanSwitch";
import { cloudClaudeSetupToken, type CloudClaudeVault } from "../../../../desktop/src/main/services/adeCloud/cloudClaudeSetup";
/**
 * A server launch's wait for its chat's provider sign-in (C8), on the cloud
 * computer: whether the provider can run here, and the wait that shows the
 * person what to do until it can. `cloudBootLaunch.ts` runs it before the
 * chat starts.
 */

import { BRAND } from "../../../../desktop/src/shared/brand";
import { isPlanAccountId } from "../../../../desktop/src/shared/providerPlans";
import { isAdeCloudComputer } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { stripUnboundCloudKeys } from "../../../../desktop/src/main/services/adeCloud/cloudSignInBoot";
import { readEnvCaseInsensitive } from "../../../../desktop/src/main/services/shared/providerConfigHomes";
import { GROK_SIGN_IN_ENV } from "../../../../desktop/src/shared/grokSupervision";
import { nativeKeyProvider, cloudProviderKeyEligible, providerKeyEligible, providerKeyErrorName } from "../../../../desktop/src/shared/types/apiCredentials";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  CloudLaunchRecord,
  CloudSendConnection,
  CloudLaunchSignIn,
  CloudLaunchStage,
  CloudRemoteSignInStatus,
} from "../../../../account-directory/src/cloud/contract";
import {
  CLOUD_LAUNCH_SIGN_IN_TIMED_OUT,
  CLOUD_SIGN_IN_CODE_EXPIRED,
  CLOUD_SIGN_IN_CODE_REFUSED,
  CLOUD_SIGN_IN_LINK_CHANGED,
  CLOUD_SIGN_IN_WAIT_MS,
  cloudRemoteSignInOf,
  cloudRemoteSignInRefusal,
  cloudRemoteSignInRuns,
} from "../../../../account-directory/src/cloud/contract";
import { credentialStoreProviderForHarness, isHarnessPresetBody } from "../../../../desktop/src/shared/harnessCredentialProviders";
import { cliPresetGateReason } from "../../../../desktop/src/shared/harnessPresetCliGate";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../../desktop/src/shared/types/apiCredentials";
import { defaultProviderInstanceId } from "../../../../desktop/src/shared/types/providerInstances";
import type { DetectedAuth } from "../../../../desktop/src/main/services/ai/authDetector";
import type { SessionConnection } from "../../../../desktop/src/main/services/chat/sessionConnectionAdmission";
import { cloudSignInSpec } from "../../../../desktop/src/shared/cloudSignIns";
import { isFreeModelId } from "../../../../desktop/src/shared/freeModels";
import { decodeConnectionRoute, isConnectionRoute, isOpenCodeConnectionModel, savedOpenCodeConnection } from "../../../../desktop/src/shared/connectionRoute";
import { expectedErrorKind } from "../../../../desktop/src/shared/expectedError";
import { CLOUD_CONNECTION_MISMATCH, cloudConsoleSelection, cloudOpenCodeSource, needsCloudConsoleKey, sameConsoleSelection } from "../../../../desktop/src/shared/cloudConnectionRoute";
import type { CliSessionRoute } from "../../../../desktop/src/shared/cliSessionRoute";
import type { ConnectionSelection } from "../../../../desktop/src/shared/connectionPreferences";
import { ADE_FREE_OPENCODE_PROVIDER_ID } from "../../../../desktop/src/shared/adeFreeModels";
import { isOpenCodeHouseProvider } from "../../../../desktop/src/shared/opencodeProviders";
import { isSafeIdentifier } from "../../../../desktop/src/shared/safeIdentifier";
import { withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import { cliOnlySubscriptionSentence } from "../../../../desktop/src/shared/cloudSignIns";
export { cliOnlySubscriptionSentence } from "../../../../desktop/src/shared/cloudSignIns";
import type { CloudBootLaunchDeps, ReportStages } from "./cloudBootLaunch";

/**
 * How long a wait lasts unless the launch's request says otherwise (a cloud
 * Mac: `cloudSignInWaitMsFor`). The server ends the launch at its `expiresAt`
 * plus a grace (`failUnjoinedLaunches`).
 */
export const SIGN_IN_WAIT_MS = CLOUD_SIGN_IN_WAIT_MS;
/** How long, reads included, a launch read that fails right after the login-sync wait is retried before the launch goes on. */
const CANCEL_READ_BUDGET_MS = 20_000;
const CANCEL_READ_RETRY_MS = 2_000;
/** How often the wait reads the sign-in's progress (local: the runner and the provider's status). */
const SIGN_IN_POLL_MS = 5_000;
/** How often the wait pulls the account vault and reads the launch (a cancel ends the wait). */
const SIGN_IN_REFRESH_MS = 30_000;
/**
 * Maximum time `waitForSignIn` waits for the account's synced provider logins
 * to finish applying on boot/wake before showing a sign-in card.
 */
export const INITIAL_PROVIDER_LOGIN_SYNC_WAIT_MS = 35_000;
/** A sign-in that failed (a code that expired) is started again this many times. */
const SIGN_IN_RESTARTS = 5;
/** The stage row the wait shows. */
export const SIGN_IN_STAGE = "sign_in";

type InvalidRoute = { kind: "failed"; error: string; reasonCode?: string };
export type ProviderReadiness = "ready" | "missing" | "unknown" | InvalidRoute;

/**
 * With the provider's plan switch off, a signed-in subscription on an SDK
 * route is a refusal, not a sign-in to wait for: signing in again can't
 * unblock it, so the launch fails at boot.
 */
function cliOnlySubscriptionRefusal(provider: string): InvalidRoute {
  return { kind: "failed", reasonCode: "subscription-cli-only", error: cliOnlySubscriptionSentence(provider) };
}

/** An added account that is not on this Cloud computer. Never start on another one instead. */
function planAccountGone(label: string): InvalidRoute {
  return { kind: "failed", error: `That ${label} account isn't available on ${BRAND.CLOUD_NAME}. Check it in Settings › Providers, or choose another account.` };
}

/**
 * `fresh` drops the cached sign-in reads first; the wait asks for it once, not on every poll.
 * `model` is the chat's model: a free one (OpenCode Zen's, or an ADE Free Model) needs no sign-in.
 */
export type LaunchRoute = {
  githubOnly?: boolean;
  openCodeSelection?: ConnectionSelection;
  connectionKeyVersion?: string;
  continuing?: boolean;
  preferApiKey?: boolean;
  presetId?: string | null;
  credentialId?: string | null;
  cloudKeyVersion?: string;
  onKeyVersion?: (version: string) => void;
  instanceId?: string | null;
  cli?: boolean;
  onResolvedInstance?: (id: string) => void;
  useStoredKey?: (credentialId: string) => void;
};
export type ProviderReady = (provider: string, options?: LaunchRoute & {
  fresh?: boolean;
  model?: string | null;
  /** A retained Linux terminal can resume only on its verified subscription. */
  subscriptionOnly?: boolean;
  projectRoot?: string | null;
  /** Distinguish an independently selected key from the token left by a failed Google login. */
  onAntigravityKeyReady?: () => void;
}) => Promise<ProviderReadiness>;
export type CloudConnectionReaders = {
  chatRoute: (projectId: string, sessionId: string) => Promise<({
    provider: string; modelId?: string | null; model?: string | null;
  } & Pick<LaunchRoute, "presetId" | "credentialId" | "instanceId" | "openCodeSelection" | "connectionKeyVersion">) | null>;
  cliRoute?: (projectId: string, sessionId: string) => Promise<CliSessionRoute | undefined>;
};

/** A launch follow-up and an offline send must still reach the selected payer after any wait. */
export async function verifyCloudSendConnection(readers: CloudConnectionReaders | undefined, providerReady: ProviderReady | undefined,
  message: CloudSendConnection, projectId: string, chatId: string, cli: boolean): Promise<void> {
  const presetId = message.connectionPresetId;
  const choice = message.openCodeSelection;
  if (presetId === undefined && choice === undefined && message.connectionKeyVersion === undefined) {
    const current = cli ? await readers?.cliRoute?.(projectId, chatId) : await readers?.chatRoute(projectId, chatId);
    if ((cli && current?.connectionKeyVersion !== undefined) || current?.openCodeSelection
      || isOpenCodeConnectionModel(message.modelId) || isOpenCodeConnectionModel(current?.model)
      || (current && "modelId" in current && isOpenCodeConnectionModel(current.modelId))
      || isConnectionRoute(current?.presetId) || isConnectionRoute(message.settings?.presetId)) {
      throw new Error(CLOUD_CONNECTION_MISMATCH);
    }
    return;
  }
  const route = decodeConnectionRoute(presetId);
  const model = message.modelId;
  if (!model || !message.provider
    || (message.settings?.presetId !== undefined && (message.settings.presetId ?? undefined) !== presetId)
    || (message.targetKind === "cli") !== cli) throw new Error(CLOUD_CONNECTION_MISMATCH);
  if (choice) {
    if (presetId !== undefined || message.provider !== "opencode") throw new Error(CLOUD_CONNECTION_MISMATCH);
    cloudConsoleSelection(choice, message.connectionKeyVersion, model);
  } else if (message.provider === "opencode" && presetId === undefined && choice === undefined) {
    if (!savedOpenCodeConnection(model, message.connectionKeyVersion)) throw new Error(CLOUD_CONNECTION_MISMATCH);
  } else if (!route || route.harness !== message.provider || route.model !== model || (cli && route.harness === "copilot")
    || choice !== undefined || message.connectionKeyVersion !== undefined) {
    throw new Error(CLOUD_CONNECTION_MISMATCH);
  }
  const ready = await providerReady?.(message.provider, {
    cli, fresh: true, model, presetId, continuing: true,
    openCodeSelection: choice, connectionKeyVersion: message.connectionKeyVersion,
  });
  if (ready !== "ready") throw new Error(typeof ready === "object" ? ready.error : CLOUD_CONNECTION_MISMATCH);
  // Re-read after the idle wait, downloads and vault pull, immediately before delivery.
  if (cli) {
    const current = await readers?.cliRoute?.(projectId, chatId);
    if (!current || current.requiresLocalKey || current.presetId !== presetId || current.credentialId
      || !sameConsoleSelection(current.openCodeSelection, choice) || current.connectionKeyVersion !== message.connectionKeyVersion
      || current.model !== model) throw new Error(CLOUD_CONNECTION_MISMATCH);
  } else {
    const current = await readers?.chatRoute(projectId, chatId);
    if (!current || (current.presetId ?? undefined) !== presetId || current.provider !== message.provider || (current.modelId ?? current.model) !== model
      || !sameConsoleSelection(current.openCodeSelection, choice) || current.connectionKeyVersion !== message.connectionKeyVersion
      || current.instanceId || current.credentialId) throw new Error(CLOUD_CONNECTION_MISMATCH);
  }
}

type DetectAuth = (options: { force: boolean; skipCliAuthProbe: true }) => Promise<DetectedAuth[]>;
/**
 * Each agent CLI's sign-in as read from disk and the environment, whether
 * DAEX's copy of the CLI is here yet or still to be downloaded on first use
 * (`detectCliAuthStatuses`, and Muse's own read). `verified` only when the
 * read is sure (a key).
 */
export type ReadCliSignIns = (options: { force: boolean }) => Promise<Array<{ cli: string; authenticated: boolean; verified: boolean }>>;
/**
 * The agent CLIs whose sign-in a disk read sees with no CLI installed: a new
 * cloud computer downloads them at the first turn, so before that their
 * signed-out state reads `missing` here, not `unknown`.
 */
const CLI_SIGN_IN_PROVIDERS: ReadonlySet<string> = new Set(["copilot", "grok", "kimi", "muse", "droid", "devin", "qwen"]);

type WarnLogger = { warn: (event: string, meta?: Record<string, unknown>) => void };

function envHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || (env === process.env ? os.homedir() : "");
}

function readJsonObjectSync(filePath: string, logger?: WarnLogger): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logger?.warn("cloud_sign_in.carried_file_read_failed", { error: errorText(error) });
    }
    return null;
  }
}

function hasCarriedPiSignIn(env: NodeJS.ProcessEnv, logger?: WarnLogger): boolean {
  const home = envHomeDir(env);
  const piDir = env.PI_CODING_AGENT_DIR?.trim() || (home ? path.join(home, ".pi", "agent") : "");
  if (!piDir) return false;
  const auth = readJsonObjectSync(path.join(piDir, "auth.json"), logger);
  return Boolean(auth && Object.keys(auth).length > 0);
}

/** Only the named third-party integration in this computer's DAEX-owned store. */
async function hasLocalOpenCodeAccount(source: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const id = source.toLowerCase();
  if (!isSafeIdentifier(source) || isOpenCodeHouseProvider(id) || id === ADE_FREE_OPENCODE_PROVIDER_ID
    || id === "default" || id === "daex" || id.startsWith("daex-")) return false;
  // An injected environment without a store must never fall through to the host's home.
  if (env !== process.env && !env.ADE_HOME?.trim() && !env.ADE_OPENCODE_XDG_ROOT?.trim()) return false;
  try {
    const { readOpenCodeCredentials, resolveAdeOpenCodeDbPath } = await import(
      "../../../../desktop/src/main/services/opencode/openCodeCredentials"
    );
    // Active first, newest if unmarked. An unusable first row cannot promote a backup.
    const account = readOpenCodeCredentials(resolveAdeOpenCodeDbPath(env)).find(row => row.integrationId === source);
    if (!account?.type || account.methodId === "daex-removed") return false;
    if (account.type === "external") {
      if (!account.methodId) return false;
      const { openCodeCloudReadiness } = await import("../../../../desktop/src/main/services/opencode/openCodeCloudReadiness");
      return openCodeCloudReadiness(account.methodId, account.externalDetails).state === "ready";
    }
    const { isHiddenGoogleAddonOAuth } = await import("../../../../desktop/src/main/services/opencode/openCodeAuthMethods");
    return !isHiddenGoogleAddonOAuth(source, { type: account.type, id: account.methodId });
  } catch {
    // A thrown probe becomes "unknown" in the wait, which would let a queued message proceed.
    return false;
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function connectionFailure(error: unknown): InvalidRoute {
  return { kind: "failed", error: expectedErrorKind(error) && error instanceof Error
    ? error.message : "DAEX couldn't verify this API connection. Check the key and model in Providers." };
}

/** Dry-run the same route that the chat or tracked terminal will materialize. */
async function launchPlan(provider: string, route: LaunchRoute & { model?: string | null }) {
  const gate = route.cli && cliPresetGateReason(provider);
  if (gate) return { status: "unsupported" as const, unsupported: gate };
  const continuing = route.continuing === true;
  const input: SessionConnection = {
    provider, mode: route.cli ? "cli" : "chat", model: route.model ?? null,
    presetId: route.presetId,
    ...(route.credentialId ? { credentialId: route.credentialId } : {}),
    ...(route.instanceId ? { instanceId: route.instanceId } : {}),
  };
  const { assertNewSessionConnection, sessionHarnessSelection, requireDirectConnectionPlan } = await import(
    "../../../../desktop/src/main/services/chat/sessionConnectionAdmission"
  );
  const { prepareHarnessLaunch } = await import("../../../../desktop/src/main/services/chat/harnessLaunchPrepare");
  const { resolveLaunchBrain } = await import("../../../../desktop/src/main/services/chat/harnessPresetLaunch");
  const selection = sessionHarnessSelection(input);
  const direct = decodeConnectionRoute(selection.presetId);
  // A clone can outlive the server's revision and preference checks. An
  // existing session keeps its payer even if disabled for new sessions.
  const recheck = direct && !continuing ? await assertNewSessionConnection(input) : undefined;
  // Preparation can invalidate a warm plan. Always resolve anew, including on wake.
  await prepareHarnessLaunch(selection);
  recheck?.();
  const plan = resolveLaunchBrain(selection, { writeConfig: false });
  if (direct) return requireDirectConnectionPlan(direct, plan);
  if (plan?.status === "unsupported" && plan.reasonCode === "proxy-not-ready") {
    // The project registers its proxy starter after clone, before the real launch.
    return { status: "ready" as const, instanceId: null };
  }
  if (plan?.status === "unsupported" || plan?.provider === provider) return plan;
  return { status: "unsupported" as const, unsupported: "The selected route cannot run with this provider." };
}

/**
 * Whether a chat's provider can run on this computer, read with no CLI
 * started. Checks include Claude's local sign-in, Codex's saved sign-in
 * on disk, keys from the vault, the OpenRouter key for OpenCode and Pi,
 * Cursor's key. For the other CLIs, a status read only guesses "signed in"
 * (it never runs the CLI), so that reads as `unknown`, never `ready`.
 * OpenCode on a free model is ready with no key: Zen's free models need none,
 * and an ADE Free Model runs on the computer's ADE account.
 */
export function createProviderReady(
  detectAuth: DetectAuth,
  env: NodeJS.ProcessEnv = process.env,
  readCliSignIns?: ReadCliSignIns,
  logger?: WarnLogger,
  getVault?: () => Promise<CloudClaudeVault | null | undefined>,
): ProviderReady {
  return async (provider, options) => {
    if (options?.subscriptionOnly) {
      const id = options.instanceId;
      if (!options.cli || !options.fresh || !id || (provider !== "claude" && provider !== "codex")
        || options.credentialId || options.presetId || options.preferApiKey || options.cloudKeyVersion !== undefined
        || options.connectionKeyVersion !== undefined || options.openCodeSelection !== undefined) return "missing";
      const { getMachineProviderInstanceStore } = await import("../providerInstances/providerInstanceStore");
      const account = getMachineProviderInstanceStore(env).get(id);
      if (!account || account.id !== id || account.provider !== provider || account.ownLoginRemoved
        || account.loginBroken || !account.configHome) return "missing";
      // Never accept the general CLI gate's gateway, helper, environment key
      // or a different default account as proof of the person's terminal login.
      const { claudeRouteConfigured, probeSavedCodexLogin } = await import(
        "../../../../desktop/src/main/services/ai/providerConnectionStatus"
      );
      if (provider === "claude") {
        const loginEnv = { ...env, CLAUDE_CONFIG_DIR: account.configHome };
        if (await claudeRouteConfigured(loginEnv, options.projectRoot ?? undefined)) return "missing";
        const { readClaudeFileLogin } = await import("../../../../desktop/src/main/services/ai/providerCredentialSources");
        return await readClaudeFileLogin(account.configHome) ? "ready" : "missing";
      }
      const loginEnv = { ...env, CODEX_HOME: account.configHome };
      const { codexCustomProviderRouteConfiguredSync } = await import(
        "../../../../desktop/src/main/services/ai/codexCustomProviderRoute"
      );
      if (codexCustomProviderRouteConfiguredSync(loginEnv)) return "missing";
      const login = await probeSavedCodexLogin(loginEnv, { fresh: true, requireSubscriptionFile: true });
      return login === "present" ? "ready" : "missing";
    }
    if (options?.openCodeSelection !== undefined || options?.connectionKeyVersion !== undefined) {
      if (provider !== "opencode" || !options.model || !options.connectionKeyVersion || options.presetId
        || options.credentialId || options.instanceId || options.cloudKeyVersion !== undefined || options.preferApiKey) {
        return { kind: "failed", error: CLOUD_CONNECTION_MISMATCH };
      }
      try {
        const model = options.model;
        const keyVersion = options.connectionKeyVersion;
        const openCodeSelection = options.openCodeSelection === undefined ? undefined
          : cloudConsoleSelection(options.openCodeSelection, keyVersion, model);
        const selection: SessionConnection = {
          provider, mode: options.cli ? "cli" : "chat", modelId: model, model, openCodeSelection, keyVersion,
        };
        const { assertOpeningKey, assertNewSessionConnection } = await import("../../../../desktop/src/main/services/chat/sessionConnectionAdmission");
        if (options.continuing) {
          // Recheck the saved revision and runtime's per-session binding
          // without applying a switch that governs only new chats.
          await assertOpeningKey(selection, keyVersion);
        } else {
          const check = await assertNewSessionConnection(selection);
          check();
        }
        return "ready";
      } catch (error) {
        return connectionFailure(error);
      }
    }
    // No Console selection reaches this branch. A sign-in or a default key
    // cannot authorize either paid plan, even on a continued Chat or CLI.
    if (needsCloudConsoleKey(provider, options?.model)) {
      return { kind: "failed", error: "Choose a Console key and plan in OpenCode before continuing." };
    }
    if (options && isConnectionRoute(options.presetId)) {
      const direct = decodeConnectionRoute(options.presetId);
      if (!direct || direct.harness !== provider || direct.model !== options.model || options.credentialId
        || options.instanceId || options.cloudKeyVersion !== undefined || options.preferApiKey || (options.cli && provider === "copilot")) {
        return { kind: "failed", error: CLOUD_CONNECTION_MISMATCH };
      }
      // Direct keys are never candidates for subscription sign-in or the
      // legacy proxy-ready exception. Refresh the scoped vault and dry-run
      // the exact harness plan before pronouncing it ready.
      try {
        const plan = await launchPlan(provider, options);
        return plan.status === "ready" ? "ready" : { kind: "failed", error: plan.unsupported };
      } catch (error) {
        return connectionFailure(error);
      }
    }
    const model = provider === "opencode" && !options?.presetId?.trim() ? options?.model?.trim() : undefined;
    const openCodeSource = model ? cloudOpenCodeSource(model) : undefined;
    let instanceId = options?.instanceId?.trim();
    const native = nativeKeyProvider(provider);
    const selected = options?.credentialId?.trim();
    const storedKey = native ? await import("../../../../desktop/src/main/services/ai/apiKeyStore").then(store => {
      try { return store.getApiCredentialSummary(native, selected || DEFAULT_API_CREDENTIAL_ID); }
      catch (error) {
        logger?.warn("cloud_launch.key_summary_unavailable", { reason: "store_error", name: providerKeyErrorName(error) });
        return null;
      }
    }) : null;
    const key = storedKey;
    const explicit = Boolean(selected || options?.preferApiKey);
    // Only a new interactive Chat receives this callback. The Cloud default
    // is independent of the fallback for signed-out personal computers.
    const useCloudDefault = !explicit && !options?.githubOnly && options?.cli === false && !!options.useStoredKey
      && !instanceId && !options.presetId && key?.source === "store" && key.useForCloudChats === true;
    // Check OAuth before committing the automatic PAT's billing choice or
    // reporting its rejection. A launch already bound to a key keeps that key.
    if (provider === "copilot" && useCloudDefault && !options?.cloudKeyVersion) {
      const { listCopilotOAuthAccounts } = await import("../../../../desktop/src/main/services/ai/copilotAccountAuth");
      const listed = await listCopilotOAuthAccounts({ isCloud: true });
      if (listed?.accounts.some(account => account.state === "active" && account.availableOnCloud)) return "ready";
    }
    const useKey = explicit || useCloudDefault;
    const blocked = key?.source === "store" && !cloudProviderKeyEligible(key, explicit);
    const refusal = { kind: "failed" as const, reasonCode: "key-ineligible", error: key?.rejectedAt
      ? "Test or replace the rejected API key before using it."
      : "Automatic use of this API key is off. Select the key explicitly to use it." };
    if (options?.cloudKeyVersion && !options.presetId && native && (!useKey || key?.source !== "store"
      || key.keyVersion !== options.cloudKeyVersion)) {
      return { kind: "failed", reasonCode: "key-ineligible", error: "The selected Cloud key changed or is unavailable. Start a new launch to choose a key." };
    }
    if (!options?.presetId && blocked && useKey) return refusal;
    if (useKey && !options?.presetId && native && (instanceId || key?.baseUrl)) {
      return { kind: "failed", error: "Choose one account or a native API key for this chat." };
    }
    if (useKey && !options?.presetId && key?.source === "store" && key.keyVersion) options?.onKeyVersion?.(key.keyVersion);
    if (options && (options.presetId?.trim() || (selected && provider !== "antigravity"))) {
      const plan = await launchPlan(provider, options);
      if (plan.status === "unsupported") {
        return { kind: "failed", error: plan.unsupported, reasonCode: "reasonCode" in plan ? plan.reasonCode : undefined };
      }
      if (!plan.instanceId) return "ready";
      instanceId = plan.instanceId;
      options.onResolvedInstance?.(instanceId);
    } else if (provider === "opencode" && /^(?:opencode\/)?daex-/.test(options?.model ?? "")) {
      const { apiConnectionModel, openCodeApiConnectionReadiness } = await import(
        "../../../../desktop/src/main/services/opencode/openCodeApiConnections"
      );
      if (apiConnectionModel(options?.model)) {
        // `unknown` on a new computer: the account's connections are bound when the
        // project opens, after this check. The chat's own start checks again.
        return await openCodeApiConnectionReadiness(options?.model);
      }
    } else if (provider === "opencode" && isFreeModelId(options?.model)) return "ready";
    // agy strips ambient Gemini keys unless its own settings select that method.
    if (provider === "antigravity") {
      const { inspectAntigravityCredentials, storedAntigravityGeminiKey } = await import("../../../../desktop/src/main/services/ai/antigravityAuth");
      if (useKey) {
        if (options?.cli || (selected && selected !== DEFAULT_API_CREDENTIAL_ID)
          || key?.source !== "store" || !storedAntigravityGeminiKey()) {
          return { kind: "failed", error: "The selected Gemini API key is unavailable. Check it in Provider settings." };
        }
        if (!selected) options?.useStoredKey?.(DEFAULT_API_CREDENTIAL_ID);
        options?.onAntigravityKeyReady?.();
        return "ready";
      }
      const auth = await inspectAntigravityCredentials(env);
      // An older Cloud build may have left a Gemini selector on disk.
      // Its presence, or a key in the store, is not a billing choice.
      if (auth.effectiveMethod === "gemini-api-key") return "missing";
      if (auth.authenticated && auth.effectiveMethod === "agent-platform") options?.onAntigravityKeyReady?.();
      return auth.authenticated ? "ready" : auth.authUnknown ? "unknown" : "missing";
    }
    if (provider === "copilot") {
      const { resolveCopilotSessionAuth } = await import("../../../../desktop/src/main/services/ai/copilotAccountAuth");
      if (useKey) {
        if (blocked) return refusal;
        const patAuth = await resolveCopilotSessionAuth({ env, credentialId: selected || DEFAULT_API_CREDENTIAL_ID, explicitPat: true });
        if (patAuth.kind === "pat") {
          if (!selected) options?.useStoredKey?.(patAuth.credentialId);
          return "ready";
        }
        return { kind: "failed", error: "The selected Copilot token is unavailable on this computer." };
      }
      const auth = await resolveCopilotSessionAuth({
        env, allowAutomaticPat: !options?.githubOnly,
        ...(options?.githubOnly ? { forExistingChat: false } : {}),
      });
      if (auth.kind === "oauth") return "ready";
      if (auth.kind === "local") return "ready";
      if (options?.githubOnly) return "missing";
      if (blocked && !instanceId && !options?.presetId) return "missing";
      if (readCliSignIns) {
        const status = (await readCliSignIns({ force: options?.fresh === true })).find((entry) => entry.cli === "copilot");
        if (status) return !status.authenticated ? "missing" : status.verified ? "ready" : "unknown";
      }
      return "missing";
    }
    if (provider === "grok") {
      if (useKey) {
        if (blocked) return refusal;
        if (key?.source === "store" && !key.baseUrl
          && (await launchPlan("grok", { cli: options?.cli, model: options?.model, credentialId: selected || DEFAULT_API_CREDENTIAL_ID })).status === "ready") {
          if (!selected) options?.useStoredKey?.(DEFAULT_API_CREDENTIAL_ID);
          return "ready";
        }
        return { kind: "failed", error: "The selected xAI API key is unavailable on this computer." };
      }
      const loginEnv = { ...env };
      if (isAdeCloudComputer(env)) stripUnboundCloudKeys("grok", loginEnv);
      if (GROK_SIGN_IN_ENV.some((name) => Boolean(readEnvCaseInsensitive(loginEnv, name)?.trim()))) return "ready";
      if (readCliSignIns) {
        const status = (await readCliSignIns({ force: options?.fresh === true })).find((entry) => entry.cli === "grok");
        if (status) return !status.authenticated ? "missing" : status.verified ? "ready" : "unknown";
      }
      const auth = await detectAuth({ force: options?.fresh === true, skipCliAuthProbe: true });
      const cli = auth.find((entry) => entry.type === "cli-subscription" && entry.cli === "grok");
      if (cli?.type !== "cli-subscription") return "unknown";
      if (!cli.authenticated) return "missing";
      return cli.verified ? "ready" : "unknown";
    }
    const row = cloudRemoteSignInOf(provider);
    const spec = row?.accountSignIn ? cloudSignInSpec(row.accountSignIn) : null;
    let codexTarget: { configHome: string; isBase: boolean } | null = null;
    if (provider === "codex") {
      const { getMachineProviderInstanceStore } = await import("../providerInstances/providerInstanceStore");
      const store = getMachineProviderInstanceStore(env);
      // The read puts the DAEX account's ChatGPT sign-ins in place, also one saved while a launch waits.
      if (!useKey && !options?.presetId) await refreshProviderPlan("codex", undefined, 5_000);
      const added = isPlanAccountId(instanceId);
      if (added && instanceId && !store.get(instanceId)) await refreshProviderPlan("codex", undefined, 0);
      const resolved = instanceId ? store.get(instanceId) : store.getDefault("codex");
      if (instanceId && (resolved?.provider !== "codex" || resolved.id !== instanceId)) {
        return added ? planAccountGone("Codex") : "missing";
      }
      const target = resolved ?? store.getDefault("codex");
      codexTarget = {
        configHome: target.configHome,
        isBase: target.id === defaultProviderInstanceId("codex"),
      };
      if (!instanceId && !useKey && !options?.presetId && !codexTarget.isBase) options?.onResolvedInstance?.(target.id);
    }
    const isBaseTarget = provider === "codex"
      ? codexTarget!.isBase
      : (!instanceId || instanceId === provider);
    const tryStoredKey = async (): Promise<boolean> => {
      if (blocked || !options?.useStoredKey || options.presetId || options.credentialId
        || (!useKey && !isBaseTarget) || !isHarnessPresetBody(provider)) {
        return false;
      }
      const { getApiCredentialSummary } = await import("../../../../desktop/src/main/services/ai/apiKeyStore");
      let stored: ReturnType<typeof getApiCredentialSummary>;
      try {
        stored = getApiCredentialSummary(credentialStoreProviderForHarness(provider), DEFAULT_API_CREDENTIAL_ID);
      } catch {
        return false;
      }
      if (stored?.source === "store" && !stored.baseUrl
        && (!native || stored.keyVersion === key?.keyVersion)
        && (native ? cloudProviderKeyEligible(stored, explicit) : providerKeyEligible(stored, explicit))
        && (await launchPlan(provider, { cli: options.cli, model: options.model, credentialId: stored.credentialId })).status === "ready") {
        options.useStoredKey(stored.credentialId);
        return true;
      }
      return false;
    };
    // Only a deliberate key choice can take precedence over an account.
    if ((provider === "codex" || provider === "claude") && useKey) {
      if (await tryStoredKey()) return "ready";
      return { kind: "failed", error: "The selected API key is unavailable on this computer." };
    }
    if (provider === "claude" || provider === "codex") {
      const { cloudCodexKeyFileRefusal, savedSignInPresent, cloudClaudeCliRouteConfigured } = await import(
        "../../../../desktop/src/main/services/ai/providerConnectionStatus"
      );
      const loginEnv = { ...env };
      if (provider === "claude") {
        const { getMachineProviderInstanceStore } = await import("../providerInstances/providerInstanceStore");
        // A launch that names no account starts on the default one, which may be a named account.
        if (!instanceId && !options?.presetId && await refreshProviderPlan("claude")) {
          instanceId = getMachineProviderInstanceStore(env).getDefault("claude").id;
          // The sign-in step then asks for that account, not the computer's own.
          if (instanceId !== "claude") options?.onResolvedInstance?.(instanceId);
        }
        if (instanceId && instanceId !== "claude") {
          // An added account exists here only once its saved token was read.
          const added = isPlanAccountId(instanceId);
          let planOn = added && await refreshProviderPlan("claude");
          let instance = getMachineProviderInstanceStore(env).get(instanceId);
          if (added && !instance) {
            // It may have been saved after the last read.
            planOn = await refreshProviderPlan("claude", undefined, 0);
            instance = getMachineProviderInstanceStore(env).get(instanceId);
          }
          if (instance?.provider !== "claude" || instance.id !== instanceId) {
            return added ? planAccountGone("Claude") : "missing";
          }
          if (planOn && !options?.presetId) {
            const accountEnv: NodeJS.ProcessEnv = { ...env, CLAUDE_CONFIG_DIR: instance.configHome };
            if (isAdeCloudComputer(env)) stripUnboundCloudKeys(provider, accountEnv);
            if (await cloudClaudeSetupToken(accountEnv, options?.projectRoot, getVault, { instanceId, maxAgeMs: 5_000 })) return "ready";
          }
          const { readClaudeFileLogin, probeClaudeKeychainLogin } = await import("../../../../desktop/src/main/services/ai/providerCredentialSources");
          const loggedIn = await readClaudeFileLogin(instance.configHome)
            || (process.platform === "darwin" && await probeClaudeKeychainLogin(instance.configHome) === "present");
          if (!loggedIn) return "missing";
          // Chat creation still refuses an account preset, so it is not ready here either.
          if (options?.cli !== false || (!options.presetId && await refreshProviderPlan("claude"))) return "ready";
          // A named subscription cannot take the base account's API route.
          return cliOnlySubscriptionRefusal(provider);
        }
      } else {
        loginEnv.CODEX_HOME = codexTarget!.configHome;
        const staleLogin = await cloudCodexKeyFileRefusal(loginEnv);
        if (staleLogin) return { kind: "failed", reasonCode: "unselected-api-key", error: staleLogin };
      }
      if (isAdeCloudComputer(env)) stripUnboundCloudKeys(provider, loginEnv);
      const signedIn = await savedSignInPresent(provider, loginEnv);
      if (provider === "claude" && !options?.presetId && !signedIn
        && await cloudClaudeSetupToken(loginEnv, options?.projectRoot, getVault, { maxAgeMs: 5_000 })) return "ready";
      if (options?.cli === false && !options.presetId && signedIn && await refreshProviderPlan(provider)) return "ready";
      if (options?.cli === false) {
        // A subscription that cannot run in SDK Chat is still a login. Never
        // substitute a paid key for it. Existing non-subscription routes work.
        const { claudeUsesApiRoute, codexUsesApiRoute } = await import("../../../../desktop/src/main/services/ai/apiBilledRoute");
        const checkEnv: NodeJS.ProcessEnv = { ...loginEnv };
        if (!isBaseTarget) {
          delete checkEnv.OPENAI_API_KEY;
          delete checkEnv.CODEX_API_KEY;
        }
        if (await (provider === "claude" ? claudeUsesApiRoute(checkEnv) : codexUsesApiRoute(checkEnv))) return "ready";
        if (signedIn) return cliOnlySubscriptionRefusal(provider);
      } else if (signedIn) {
        return "ready";
      } else if (provider === "codex") {
        const { codexCustomProviderRouteConfigured } = await import("../../../../desktop/src/main/services/ai/codexCustomProviderRoute");
        const routeEnv: NodeJS.ProcessEnv = { ...loginEnv };
        if (!isBaseTarget) {
          delete routeEnv.OPENAI_API_KEY;
          delete routeEnv.CODEX_API_KEY;
        }
        if (await codexCustomProviderRouteConfigured(routeEnv)) return "ready";
      }
      if (provider === "claude" && options?.cli !== false && isAdeCloudComputer(env)
        && await cloudClaudeCliRouteConfigured(loginEnv)) return "ready";
      // Unselected keys never authorize a native Chat or a CLI session.
      if (options?.cli === false) return "missing";
      return spec && isBaseTarget && loginEnv[spec.env]?.trim() ? "ready" : "missing";
    }
    if (blocked) return refusal;
    if (!openCodeSource && await tryStoredKey()) return "ready";
    if (spec && isBaseTarget && (!openCodeSource || openCodeSource === spec.id) && env[spec.env]?.trim()) {
      return "ready";
    }
    // An agent CLI not downloaded yet: its sign-in on disk (a shared one, a saved key) still reads.
    // Signed in, a guess is `unknown` (the chat goes on); nothing at all is `missing` (the step shows).
    if (readCliSignIns && CLI_SIGN_IN_PROVIDERS.has(provider)) {
      const status = (await readCliSignIns({ force: options?.fresh === true })).find((entry) => entry.cli === provider);
      if (status) return !status.authenticated ? "missing" : status.verified ? "ready" : "unknown";
    }
    const auth = await detectAuth({ force: options?.fresh === true, skipCliAuthProbe: true });
    // OpenCode sign-ins stay on their own computer. Only Pi uses a carried login.
    if (row?.accountSignIn === "openrouter") {
      if (auth.some(entry => entry.type === "api-key"
        ? !openCodeSource || entry.provider === openCodeSource
        : entry.type === "openrouter" && (!openCodeSource || openCodeSource === "openrouter"))) return "ready";
      if (openCodeSource && !model?.endsWith("/") && isBaseTarget && !explicit && !options?.cloudKeyVersion
        && await hasLocalOpenCodeAccount(openCodeSource, env)) return "ready";
      if (provider === "pi" && hasCarriedPiSignIn(env, logger)) return "ready";
      return "missing";
    }
    const cli = auth.find((entry) => entry.type === "cli-subscription" && entry.cli === provider);
    if (cli?.type !== "cli-subscription") return "unknown";
    if (!cli.authenticated) return "missing";
    return cli.verified ? "ready" : "unknown";
  };
}

/** Brain's standard `ProviderReady` wired to `detectAllAuth`, `detectCliAuthStatuses`, and Muse's read. */
export function createBrainProviderReady(env: NodeJS.ProcessEnv = process.env, logger?: WarnLogger, getVault?: () => Promise<CloudClaudeVault | null | undefined>): ProviderReady {
  const ready = createProviderReady(
    async (options) => (await import("../../../../desktop/src/main/services/ai/authDetector")).detectAllAuth(undefined, options),
    env,
    // Each agent CLI's sign-in on disk, also before its first download, and Muse's own read.
    async ({ force }) => {
      const { detectCliAuthStatuses } = await import("../../../../desktop/src/main/services/ai/authDetector");
      const { inspectMuseCredentials } = await import("../../../../desktop/src/main/services/ai/museAuth");
      const statuses = await detectCliAuthStatuses({ force, skipAuthProbe: true });
      const muse = inspectMuseCredentials();
      return [
        ...statuses.map((status) => ({ cli: status.cli, authenticated: status.authenticated, verified: status.verified })),
        { cli: "muse", authenticated: muse.source != null, verified: false },
      ];
    },
    logger, getVault,
  );
  return async (provider, options) => {
    const state = await ready(provider, options);
    if (state === "ready" && options?.subscriptionOnly && options.instanceId) {
      // Check this computer's new-session permissions before consuming a
      // one-time claim. The PTY repeats admission at the spawn boundary.
      const { assertNewSessionConnection } = await import(
        "../../../../desktop/src/main/services/chat/sessionConnectionAdmission"
      );
      await assertNewSessionConnection({ provider, mode: "cli", instanceId: options.instanceId, model: options.model });
    }
    return state;
  };
}

export type SignInWait =
  | { kind: "ready"; waited: boolean }
  /** The person moved the chat to a DAEX Free Model from the step (`POST .../free-model`): it starts on that. */
  | { kind: "switched"; provider: string; model: string; credentialId?: "default"; cloudKeyVersion?: string }
  | InvalidRoute
  | { kind: "cancelled" };

/** What the launch shows while it waits: the provider's own sign-in, a key to save, or ADE desktop. */
function signInOf(provider: string, started: CloudRemoteSignInStatus | null, startError: string | null, expiresAt: number | null = null): CloudLaunchSignIn {
  const row = cloudRemoteSignInOf(provider);
  const kind = row?.remoteSignIn ?? "desktop";
  return {
    provider: row?.provider ?? provider,
    label: row?.label ?? provider,
    kind,
    jobId: started?.jobId ?? null,
    url: started?.url ?? null,
    userCode: started?.userCode ?? null,
    needsPastedCode: started?.needsPastedCode === true,
    signInId: row?.accountSignIn ?? null,
    reason: startError ?? started?.reason ?? (row && kind !== "terminal" && !cloudRemoteSignInRuns(row) ? cloudRemoteSignInRefusal(row) : null),
    ...(expiresAt != null ? { expiresAt } : {}),
  };
}

/**
 * Why a sign-in started again, for the step: a device code the provider let
 * expire, a code the provider refused, or a link that ended some other way.
 */
function restartReasonOf(kind: CloudLaunchSignIn["kind"], status: CloudRemoteSignInStatus): string {
  if (kind === "device") return CLOUD_SIGN_IN_CODE_EXPIRED;
  return status.codeSent || status.verdict === "refused" ? CLOUD_SIGN_IN_CODE_REFUSED : CLOUD_SIGN_IN_LINK_CHANGED;
}

/** What the wait needs from the brain: the readiness read, the provider's own sign-in, the vault pull, and the initial login-sync wait. */
export type SignInWaitDeps = Pick<CloudBootLaunchDeps, "logger" | "providerReady" | "remoteSignIn" | "refreshVault" | "waitForProviderLoginSync">;

/**
 * Where a wait shows itself. A launch reports stage rows; a queued chat
 * message reports `waiting_for_sign_in` on the message.
 */
export type SignInWaitHooks = {
  route?: LaunchRoute;
  deadline?: number;
  signal?: AbortSignal;
  /** Shows the sign-in; true once the report landed (a lost one is sent again). */
  show: (signIn: CloudLaunchSignIn) => Promise<boolean>;
  /** The provider can run now. */
  ready?: (signIn: CloudLaunchSignIn) => Promise<void>;
  /** How long this wait lasts (`cloudSignInWaitMsFor` of the launch's request); `SIGN_IN_WAIT_MS` when left out. */
  waitMs?: number;
  /** Upper bound on waiting for the initial provider-login sync before showing a sign-in card. */
  initialSyncWaitMs?: number;
  /** Read at each refresh: true ends the wait (a cancelled launch); null when the launch could not be read. */
  isCancelled?: () => Promise<boolean | null>;
  /** Read right after `isCancelled`: the person moved the chat to a DAEX Free Model, so the wait ends with it. */
  switchedTo?: () => { provider: string; model: string; credentialId?: "default"; cloudKeyVersion?: string } | null;
  /** Names the wait in log lines (a launch id or a message id). Never chat text. */
  logMeta: Record<string, unknown>;
};

/**
 * Reports `waiting_for_sign_in` until the provider is ready, the person
 * cancels or the computer's sign-in deadline passes. Claude needs a confirmed
 * local login. Other providers can accept an unknown status or a key saved
 * on another screen.
 */
export async function waitForProviderSignIn(
  deps: CloudBootLaunchDeps,
  provider: string,
  report: ReportStages,
  stages: CloudLaunchStage[],
  sleep: (ms: number) => Promise<void>,
  model?: string | null,
  waitMs: number = SIGN_IN_WAIT_MS,
  signal?: AbortSignal,
  route?: LaunchRoute,
): Promise<SignInWait> {
  const { launchId, logger } = deps;
  // The launch as last read for a cancel: it also says whether the chat moved to a free model.
  let latest: CloudLaunchRecord | null = null;
  return await waitForSignIn(deps, provider, {
    signal, route, deadline: Date.now() + waitMs,
    show: async (signIn) => await report({
      state: "waiting_for_sign_in",
      stages: [...stages, { id: SIGN_IN_STAGE, status: "running", detail: signIn.label }],
      signIn,
    }),
    ready: async (signIn) => {
      await report({ state: "joined", stages: [...stages, { id: SIGN_IN_STAGE, status: "done", detail: signIn.label }] });
    },
    isCancelled: async () => {
      const record = await deps.api()?.launchStatus(launchId).catch((error: unknown) => {
        logger.warn("cloud_boot_launch.sign_in_launch_read_failed", { launchId, error: errorText(error) });
        return null;
      });
      if (!record) return null;
      latest = record;
      return record.state === "cancelled" || record.state === "done" || record.state === "failed";
    },
    switchedTo: () => {
      const chat = latest?.request?.chat ?? latest?.request?.cli;
      // Any move to a different provider or model from the sign-in wait card.
      if (!chat || !chat.provider || !chat.modelId) return null;
      const { credentialId, cloudKeyVersion } = latest?.request?.chat ?? {};
      if (chat.provider === provider && chat.modelId === model && (!credentialId || (credentialId === route?.credentialId && cloudKeyVersion === route?.cloudKeyVersion))) return null;
      return { provider: chat.provider, model: chat.modelId, ...(credentialId ? { credentialId, cloudKeyVersion } : {}) };
    },
    logMeta: { launchId },
    waitMs,
  }, sleep, model);
}

/** The wait itself, for a launch or a queued chat message (`SignInWaitHooks`). */
export async function waitForSignIn(
  deps: SignInWaitDeps,
  provider: string,
  hooks: SignInWaitHooks,
  sleep: (ms: number) => Promise<void>,
  /** The chat's model: a free one needs no sign-in (`createProviderReady`). */
  model?: string | null,
): Promise<SignInWait> {
  const { logger } = deps;
  const meta = hooks.logMeta;
  const providerReady = deps.providerReady;
  if (isConnectionRoute(hooks.route?.presetId?.trim()) || hooks.route?.openCodeSelection !== undefined
    || hooks.route?.connectionKeyVersion !== undefined) {
    // A subscription or the Cloud default can never repair a missing direct key.
    const state = await providerReady?.(provider, {
      ...hooks.route, fresh: true, model, useStoredKey: undefined,
    }).catch(connectionFailure);
    if (state === "ready") return { kind: "ready", waited: false };
    if (state && typeof state !== "string") return state;
    return connectionFailure(undefined);
  }
  if (!providerReady) return { kind: "ready", waited: false };
  // An initial unknown lets the chat try authentication itself. Only the
  // native terminal providers require positive evidence before showing a card.
  const terminalProvider = provider === "claude" || provider === "codex";
  const ready = (state: ProviderReadiness) => terminalProvider ? state === "ready" : state !== "missing";
  let accountId = hooks.route?.instanceId?.trim();
  // A failed ACP probe can leave a token on disk across multiple replacement
  // links. Only a successful job or an independent credential clears that wait.
  let googleFailed = false;
  const readiness = async (fresh: boolean): Promise<ProviderReadiness> => {
    let independentKey = false;
    try {
      const result = await providerReady(provider, {
        ...hooks.route, fresh, model,
        // After the card appears, saving a key or changing a default must
        // never submit the waiting prompt. Only the launch switch can do that.
        ...(!fresh ? { useStoredKey: undefined } : {}),
        onResolvedInstance: id => { accountId = id; },
        ...(googleFailed ? { onAntigravityKeyReady: () => { independentKey = true; } } : {}),
      });
      return googleFailed && result === "ready" && !independentKey ? "missing" : result;
    } catch (error) {
      logger.warn("cloud_boot_launch.provider_ready_failed", { ...meta, provider, error: errorText(error) });
      if (hooks.route?.credentialId || hooks.route?.preferApiKey) return { kind: "failed", error: errorText(error) };
      return fresh ? "unknown" : "missing";
    }
  };
  // The saved sign-in is read over the network. A launch cancelled during a slow read never starts.
  const cancelledSince = async (began: number): Promise<boolean> => terminalProvider
    && (hooks.signal?.aborted === true || (Date.now() - began > 2_000 && await hooks.isCancelled?.() === true));
  let began = Date.now();
  let state = await readiness(true);
  const retryKey = typeof state !== "string" && state.reasonCode === "key-ineligible" && deps.waitForProviderLoginSync;
  if (typeof state !== "string" && !retryKey) return state;
  if (typeof state === "string" && ready(state)) {
    return await cancelledSince(began) ? { kind: "cancelled" } : { kind: "ready", waited: false };
  }
  // On a fresh boot or wake, wait (bounded) for the account's synced provider
  // logins to finish applying before deciding a sign-in is
  // needed and showing a sign-in card to the person.
  if ((provider !== "claude" || retryKey) && deps.waitForProviderLoginSync) {
    const syncWaitMs = Math.max(0, Math.min(hooks.initialSyncWaitMs ?? INITIAL_PROVIDER_LOGIN_SYNC_WAIT_MS, (hooks.deadline ?? Infinity) - Date.now()));
    const finished = await withTimeout(
      deps.waitForProviderLoginSync(provider).then(() => true, (error: unknown) => {
        logger.warn("cloud_boot_launch.provider_login_sync_wait_failed", { ...meta, provider, error: errorText(error) });
        return true;
      }),
      syncWaitMs,
    );
    if (finished === null) {
      logger.warn("cloud_boot_launch.provider_login_sync_wait_timed_out", { ...meta, provider, limitMs: syncWaitMs });
    }
    // The person may have cancelled during that wait: never start the launch then.
    // A read that fails is not "not cancelled": it is tried again first.
    // One deadline for every read and pause: a read that hangs counts against it.
    const cancelReadBy = Math.min(hooks.deadline ?? Infinity, Date.now() + CANCEL_READ_BUDGET_MS);
    const readCancelled = async (): Promise<boolean | null> => {
      if (!hooks.isCancelled) return false;
      const left = cancelReadBy - Date.now();
      return left > 0 ? await withTimeout(hooks.isCancelled(), left) : null;
    };
    let cancelled = await readCancelled();
    while (cancelled === null && Date.now() + CANCEL_READ_RETRY_MS < cancelReadBy) {
      await new Promise((resolve) => setTimeout(resolve, CANCEL_READ_RETRY_MS));
      cancelled = await readCancelled();
    }
    if (cancelled) return { kind: "cancelled" };
    // Unreadable for the whole retry window: the account server is down, so a
    // cancel could not have been recorded through it meanwhile either. Logged.
    if (cancelled === null) logger.warn("cloud_boot_launch.cancel_read_unavailable", { ...meta, provider });
    state = await readiness(true);
    if (typeof state !== "string") return state;
    if (ready(state)) return { kind: "ready", waited: false };
  }
  const row = cloudRemoteSignInOf(provider);
  if (provider === "opencode" && /^(?:opencode\/)?daex-/.test(model ?? "")) {
    const { apiConnectionModel } = await import("../../../../desktop/src/main/services/opencode/openCodeApiConnections");
    if (apiConnectionModel(model)) {
      return { kind: "failed", error: "This model is unavailable on DAEX Cloud. Check the model and computer access in Settings → Providers → API connections." };
    }
  }
  const remoteSignIn = row && cloudRemoteSignInRuns(row) ? deps.remoteSignIn : undefined;
  // One deadline from the start, shown on the step, so the person knows how long they have.
  const deadline = hooks.deadline ?? Date.now() + (hooks.waitMs ?? SIGN_IN_WAIT_MS);
  if (Date.now() >= deadline) return { kind: "failed", error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT };
  // Why the last restart happened: kept on the step until a new code goes or the next restart.
  let carried: string | null = null;
  // A start that threw (the runner wasn't ready): tried again at each refresh, a few times.
  let startFailed = false;
  let startRetries = 0;
  // Stable across start retries, distinct for each launch or queued message.
  const waiterId = provider === "antigravity" ? randomUUID() : undefined;
  const start = async (): Promise<CloudLaunchSignIn> => {
    startFailed = false;
    if (!remoteSignIn) {
      const step = signInOf(provider, null, null, deadline);
      if (terminalProvider && accountId && (provider === "codex" || accountId !== "claude")) {
        step.providerInstanceId = accountId;
      }
      return step;
    }
    try {
      // One link for the whole wait: the runner lives until the wait's own end.
      const job = await remoteSignIn.start(provider, {
        timeoutMs: Math.max(60_000, deadline - Date.now()),
        ...(waiterId ? { waiterId } : {}),
      });
      if (provider === "antigravity" && job.state === "failed") googleFailed = true;
      const started = signInOf(provider, job, null, deadline);
      return carried && !started.reason ? { ...started, reason: carried } : started;
    } catch (error) {
      startFailed = true;
      logger.warn("cloud_boot_launch.sign_in_start_failed", { ...meta, provider, error: errorText(error) });
      return signInOf(provider, null, errorText(error).slice(0, 300), deadline);
    }
  };
  if (hooks.signal?.aborted) return { kind: "cancelled" };
  let signIn = await start();
  let shown = "";
  // Counted as shown only once the report landed, so a lost one is sent again.
  const show = async () => {
    const shape = JSON.stringify(signIn);
    if (shape === shown) return;
    if (await hooks.show(signIn)) shown = shape;
  };
  logger.info("cloud_boot_launch.waiting_for_sign_in", { ...meta, provider, kind: signIn.kind });
  await show();
  // The provider's sign-in this wait started ends with it, whatever ended the wait.
  const stopSignIn = async () => {
    if (!signIn.jobId || !remoteSignIn?.cancel) return;
    await remoteSignIn.cancel(signIn.jobId, waiterId).catch((error: unknown) => logger.warn("cloud_boot_launch.sign_in_cancel_failed", { ...meta, provider, error: errorText(error) }));
  };
  /** The person took another model on the step: this provider's wait ends. */
  const takeSwitch = async () => {
    const switched = hooks.switchedTo?.() ?? null;
    if (!switched) return null;
    logger.info("cloud_boot_launch.sign_in_switched_model", {
      ...meta,
      provider,
      toProvider: switched.provider,
      toModel: switched.model,
    });
    await stopSignIn();
    // Do NOT call `hooks.ready` here: the new provider may still require
    // sign-in (calling `ready` would prematurely bill the wait and exit
    // `waiting_for_sign_in`). `cloudBootLaunch` re-verifies readiness next.
    return { kind: "switched" as const, ...switched };
  };
  let restarts = 0;
  // Claude and Codex check their local login every two seconds. Only the
  // slower refresh reads cancellation and model changes from the account server.
  const refreshMs = terminalProvider ? 12_000 : SIGN_IN_REFRESH_MS;
  let nextRefresh = Date.now() + refreshMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(deadline - Date.now(), terminalProvider ? 2_000 : SIGN_IN_POLL_MS));
    if (Date.now() >= deadline) break;
    if (hooks.signal?.aborted) {
      await stopSignIn();
      return { kind: "cancelled" };
    }
    let checkingGoogle = false;
    let verifiedGoogle = false;
    if (signIn.jobId && remoteSignIn) {
      let status: CloudRemoteSignInStatus | null = null;
      try {
        status = await remoteSignIn.status(signIn.jobId);
      } catch (error) {
        logger.warn("cloud_boot_launch.sign_in_status_failed", { ...meta, provider, error: errorText(error) });
      }
      // agy writes the token before its verification session finishes. Do not
      // cancel that session just because the disk check can already see it.
      if (provider === "antigravity") {
        verifiedGoogle = status?.state === "done";
        checkingGoogle = !status || status.state === "verifying" || (status.state === "running" && status.codeSent === true);
        if (status?.state === "failed") googleFailed = true;
      }
      if (status?.state === "failed" && restarts < SIGN_IN_RESTARTS) {
        restarts += 1;
        // The new link comes with why: the person never pastes into a page that changed without a word.
        carried = restartReasonOf(signIn.kind, status);
        logger.info("cloud_boot_launch.sign_in_restarted", { ...meta, provider, why: carried === CLOUD_SIGN_IN_CODE_REFUSED ? "code_refused" : carried === CLOUD_SIGN_IN_CODE_EXPIRED ? "code_expired" : "link_changed" });
        signIn = await start();
      } else if (status) {
        // A code sent on the new link: the change sentence has done its work.
        if (status.codeSent) carried = null;
        signIn = { ...signIn, url: status.url ?? signIn.url, userCode: status.userCode ?? signIn.userCode, needsPastedCode: status.needsPastedCode, reason: status.reason ?? carried };
      }
      await show();
    }
    if (Date.now() >= nextRefresh) {
      nextRefresh = Date.now() + refreshMs;
      if (startFailed && startRetries < SIGN_IN_RESTARTS) {
        startRetries += 1;
        signIn = await start();
      }
      // A key or a desktop sign-in has no job to poll: a report that didn't land goes again here.
      if (!signIn.jobId) await show();
      await deps.refreshVault?.().catch((error: unknown) => logger.warn("cloud_boot_launch.vault_refresh_failed", { ...meta, error: errorText(error) }));
      if (await hooks.isCancelled?.()) {
        await stopSignIn();
        return { kind: "cancelled" };
      }
      const switched = await takeSwitch();
      if (switched) return switched;
    }
    if (checkingGoogle) continue;
    // The agy session probe succeeded even if the keyring cannot be read.
    began = Date.now();
    state = verifiedGoogle ? "ready" : await readiness(false);
    if (typeof state !== "string") {
      await stopSignIn();
      return state;
    }
    // Once a Google sign-in is underway, an unreadable keyring cannot
    // release the wait or cancel the job before verification finishes.
    if (provider === "antigravity" ? state === "ready" : ready(state)) {
      if (await cancelledSince(began)) {
        await stopSignIn();
        return { kind: "cancelled" };
      }
      // That read may have brought a model change: the old provider must not start.
      const switched = await takeSwitch();
      if (switched) return switched;
      logger.info("cloud_boot_launch.signed_in", { ...meta, provider });
      await stopSignIn();
      await hooks.ready?.(signIn);
      return { kind: "ready", waited: true };
    }
  }
  // The server's own timeout error: its cleanup then deletes this unused computer.
  logger.info("cloud_boot_launch.sign_in_timed_out", { ...meta, provider });
  await stopSignIn();
  return { kind: "failed", error: CLOUD_LAUNCH_SIGN_IN_TIMED_OUT };
}
