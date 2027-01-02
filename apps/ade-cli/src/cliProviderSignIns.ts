/**
 * `ade providers status`: every provider ADE runs, and whether it can start on
 * this machine (or `--machine`): signed in, needs a sign-in, not installed, or
 * unknown, each with the deeplink that opens its Settings page to sign in.
 *
 * Read from `ai.getStatus`, the status Settings shows, plus `ai.listAccountProviderApiKeys`
 * for the saved API keys. Neither starts an agent, an SDK process or a login: they read saved
 * logins and keys from disk, and the status cache serves repeat reads. A saved login nothing can
 * renew past its expiry is not a sign-in. A provider whose login ADE cannot read without a
 * process (an OS keychain that did not answer, Droid's encrypted login until
 * `droid doctor` answers in the background) is "unknown", never guessed.
 * A provider whose agent downloads right now also reads "initializing", with
 * the percentage when the download reports its size.
 *
 * A saved API key is never a sign-in. It is reported under `apiKey` as rejected (the provider
 * refused it) or saved (held here, not tested here). Nothing here calls a key verified: DAEX
 * records a refusal, but not a passed test.
 *
 * On DAEX Cloud the account server decides where a Claude or ChatGPT subscription runs
 * (`providerPlans.ts`, read from `cloud.cloud_sign_in_status`): in Chat and the CLI
 * (`cloudChat: "subscription"`, `cloudWorker: "chat_or_cli"`), or only in the CLI (`cli_only`).
 * `cloudPlan` lists the accounts saved for every Cloud computer. A list that did not answer reads
 * as the stricter rule, CLI only.
 */
import { CHAT_PROVIDER_IDS } from "../../desktop/src/shared/types/chat";
import { nativeKeyProvider } from "../../desktop/src/shared/types/apiCredentials";
import { buildDeeplink } from "../../desktop/src/shared/deeplinks";
import { settingsEntryById } from "../../desktop/src/shared/settingsManifest";
import { BRAND } from "../../desktop/src/shared/brand";
import { isPlanProvider, type ProviderPlanSummary } from "../../desktop/src/shared/providerPlans";
import { quoteShellArg } from "../../desktop/src/shared/shell";

export type ProviderSignInState = "configured" | "signed_in" | "needs_sign_in" | "not_installed" | "unknown";

/**
 * How a sign-in works. `subscription`: the provider's plan login on this computer
 * (Claude, Codex). `unknown`: signed in, and the status cannot tell the method.
 * Null when there is no sign-in (`state` is not signed_in).
 */
export type ProviderAuthMethod = "subscription" | "api_key" | "custom" | "google" | "unknown";

/** A saved API key for this provider. It is never a verified sign-in. */
export type ProviderApiKeyStatus = {
  /** `rejected`: the provider refused it. `saved`: held here, not tested here. `unknown`: the account's key list did not answer. */
  state: "rejected" | "saved" | "unknown";
  availableOnCloud: boolean | null;
  /** On for new interactive DAEX Cloud chats. Off unless the person turned it on. Null when unknown. */
  useForCloudChats: boolean | null;
  /** Whether this computer may use the key (the account's where setting). Null when unknown. */
  availableHere: boolean | null;
};

/**
 * How a new DAEX Cloud chat for this provider can run. `subscription`: on the
 * person's plan, in Chat or the CLI. `cli_only`: the plan runs there only as a CLI
 * session. `api_key`: a saved key the person turned on for Cloud chats, not refused
 * (saved, not tested here). `unknown`: not enough to say. `none`: no route yet.
 * Null for a provider this status does not cover.
 */
export type ProviderCloudChatRoute = "cli_only" | "subscription" | "api_key" | "unknown" | "none";

/** Keep the existing target on the usual command. Only the second form provisions a computer. */
export function cloudCliCommands(machineName: string | null) {
  const target = machineName && machineName.toLowerCase() !== "cloud"
    ? quoteShellArg(machineName, { platform: process.platform })
    : '"<computer>"';
  const worker = '--provider <claude|codex> --model <id> --prompt "…"';
  return {
    cloudCliCommand: `daex new cli --machine ${target} --lane <lane-id> ${worker}`,
    newCloudComputerCliCommand: `daex new cli --machine cloud --no-wait ${worker}`,
  };
}

export type ProviderSignInRow = {
  provider: string;
  label: string;
  state: ProviderSignInState;
  /** One short sentence: why, when ADE knows. */
  detail: string | null;
  /** Set while its agent is being set up on that machine. `percent` is null until the size is known. */
  initializing?: { percent: number | null };
  /** The signed-in account, when the provider records one locally. */
  account: string | null;
  /** Opens the provider's Settings page (sign in there). Null when ADE has no page for it. */
  signInLink: string | null;
  /** How the sign-in works. Null when there is no sign-in. */
  authMethod: ProviderAuthMethod | null;
  /** The saved API key, or null when none is saved (or the provider takes no key). */
  apiKey: ProviderApiKeyStatus | null;
  /** The Cloud route for a new chat, or null when this status does not cover the provider. */
  cloudChat: ProviderCloudChatRoute | null;
  /** What a Lead can do with the subscription, regardless of interactive defaults. */
  cloudWorker: "chat_or_cli" | "cli_only" | "google_chat" | "check_sign_in" | null;
  /** Claude and Codex: the plan switch, and the accounts saved for every Cloud computer. Null when the account did not answer. */
  cloudPlan?: { enabled: boolean; accounts: { id: string; name: string; needsSignIn: boolean }[] } | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function signInLinkFor(provider: string): string | null {
  const entryId = `agents.provider.${provider}`;
  return settingsEntryById(entryId) ? buildDeeplink({ kind: "settings", entryId }) : null;
}

/** Set while the machine downloads the provider's agent (`initializingProviders`). */
function initializingFor(status: Record<string, unknown>, provider: string): { percent: number | null } | null {
  const all = isRecord(status.initializingProviders) ? status.initializingProviders : {};
  const progress = all[provider];
  if (!isRecord(progress)) return null;
  const { receivedBytes, totalBytes } = progress;
  const percent = typeof receivedBytes === "number" && typeof totalBytes === "number" && totalBytes > 0
    ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100))
    : null;
  return { percent };
}

/** One CLI-backed provider's row, from its `providerConnections` arm. */
function connectionState(connection: Record<string, unknown>): { state: ProviderSignInState; detail: string | null } {
  const signIn = connection.signInState;
  const installed = connection.runtimeDetected === true
    || connection.runtimeAvailable === true
    || connection.runtimeDownloadPending === true;
  const blocker = text(connection.blocker);
  // An older brain has no `signInState`: `authAvailable` is its answer.
  if (signIn === "signed-in" || (signIn === undefined && connection.authAvailable === true)) {
    return { state: "signed_in", detail: connection.runtimeDownloadPending === true ? blocker : null };
  }
  if (!installed) return { state: "not_installed", detail: blocker };
  if (signIn === "signed-out" || (signIn === undefined && connection.authAvailable === false)) {
    return { state: "needs_sign_in", detail: blocker };
  }
  return { state: "unknown", detail: blocker ?? `${BRAND.NAME} can't tell from the saved login (a keychain that did not answer, say).` };
}

/** OpenCode keeps its own provider logins; `opencodeProviders` lists them. */
function openCodeState(status: Record<string, unknown>): { state: ProviderSignInState; detail: string | null } {
  if (status.opencodeBinaryInstalled === false || status.opencodeBinarySource === "missing") {
    return { state: "not_installed", detail: text(status.opencodeInventoryError) };
  }
  if (!Array.isArray(status.opencodeProviders)) {
    return { state: "unknown", detail: text(status.opencodeInventoryError) ?? "OpenCode's provider list was not read yet." };
  }
  const providers = status.opencodeProviders.filter(isRecord);
  // A cold status read starts no OpenCode: with no saved list, the empty list means "never read", not "no login".
  if (providers.length === 0 && status.opencodeProvidersStale === true) {
    return { state: "unknown", detail: text(status.opencodeInventoryError) ?? "OpenCode's provider list was not read yet. Open its model picker once." };
  }
  const signedIn = providers.filter((provider) => provider.signedIn === true || provider.credentialSource != null);
  if (signedIn.length > 0) {
    return { state: "signed_in", detail: `Through ${signedIn.map((provider) => text(provider.name) ?? text(provider.id)).filter(Boolean).join(", ")}.` };
  }
  const free = providers.some((provider) => provider.connected === true);
  return {
    state: "needs_sign_in",
    detail: free ? "No OpenCode login or key: only its free models run." : "No OpenCode login or key.",
  };
}

function authMethodFor(
  provider: string,
  state: ProviderSignInState,
  connection: Record<string, unknown> | null,
): ProviderAuthMethod | null {
  if (state !== "signed_in") return null;
  const method = connection?.authMethod;
  if (method === "subscription" || method === "api_key" || method === "custom" || method === "google" || method === "unknown") return method;
  // Older hosts report the same presence bit for OAuth, keys and helpers.
  return isPlanProvider(provider) && text(connection?.accountPlan) ? "subscription" : "unknown";
}

/**
 * The saved key for `provider`, from the account's key list (`ai.listAccountProviderApiKeys`).
 * A list that did not answer reads "unknown", never "no key". Null when the provider takes no key
 * or none is saved.
 */
function apiKeyFor(provider: string, apiKeys: Record<string, unknown>[] | null): ProviderApiKeyStatus | null {
  const vendor = nativeKeyProvider(provider);
  if (!vendor) return null;
  if (!apiKeys) return { state: "unknown", availableOnCloud: null, useForCloudChats: null, availableHere: null };
  const row = apiKeys.find((key) => key.provider === vendor);
  if (!row) return null;
  // A separate Cloud slot wins on the server. Its settings cannot be
  // inferred from the key this computer uses.
  if (row.settingsIssue) return { state: "unknown", availableOnCloud: null, useForCloudChats: null, availableHere: null };
  return {
    state: text(row.rejectedAt) ? "rejected" : "saved",
    availableOnCloud: row.availableOnCloud === true,
    useForCloudChats: row.useForCloudChats === true,
    availableHere: row.availableHere === true,
  };
}

/** The Cloud route. A key counts only when the person turned it on and it was not refused. A plan saved for Cloud needs no sign-in here. */
function cloudChatFor(
  provider: string,
  state: ProviderSignInState,
  authMethod: ProviderAuthMethod | null,
  apiKey: ProviderApiKeyStatus | null,
  plan: ProviderPlan,
): ProviderCloudChatRoute | null {
  if (!isPlanProvider(provider) && provider !== "antigravity") return null;
  if (apiKey?.state === "unknown") return "unknown";
  if (apiKey?.state === "saved" && apiKey.availableOnCloud && apiKey.useForCloudChats === true) return "api_key";
  if (plan?.enabled && plan.accounts.some((account) => !account.needsSignIn)) return "subscription";
  if (state === "signed_in" && authMethod === "subscription") return plan?.enabled ? "subscription" : "cli_only";
  return state === "signed_in" ? "unknown" : "none";
}

type ProviderPlan = NonNullable<ProviderSignInRow["cloudPlan"]> | null;

/** From `cloud.cloud_sign_in_status`. A Cloud computer's own read of the switch stands in for a list that did not answer. */
function planFor(provider: string, signIns: unknown, status: Record<string, unknown>): ProviderPlan {
  if (!isPlanProvider(provider)) return null;
  const plans = isRecord(signIns) && Array.isArray(signIns.plans) ? signIns.plans.filter(isRecord) as Partial<ProviderPlanSummary>[] : [];
  const plan = plans.find((row) => row.provider === provider);
  if (plan) {
    return {
      enabled: plan.enabled === true,
      accounts: (plan.accounts ?? []).map(({ id, name, needsSignIn }) => ({ id, name, needsSignIn: needsSignIn === true })),
    };
  }
  return Array.isArray(status.cloudPlansInChat) ? { enabled: status.cloudPlansInChat.includes(provider), accounts: [] } : null;
}

/**
 * Every provider of `CHAT_PROVIDER_IDS`, from an `ai.getStatus` answer. A provider the answer leaves
 * out is unknown. `apiKeys` is the unwrapped `ai.listAccountProviderApiKeys` answer; omit it (or
 * pass a non-list) and each key-taking provider reads its key as unknown. `signIns` is the
 * unwrapped `cloud.cloud_sign_in_status` answer.
 */
export function providerSignInRows(status: unknown, apiKeys?: unknown, signIns?: unknown): ProviderSignInRow[] {
  const record = isRecord(status) ? status : {};
  const connections = isRecord(record.providerConnections) ? record.providerConnections : {};
  const keyRows = Array.isArray(apiKeys) ? apiKeys.filter(isRecord) : null;
  return CHAT_PROVIDER_IDS.map((provider) => {
    const connection = isRecord(connections[provider]) ? connections[provider] as Record<string, unknown> : null;
    const initializing = initializingFor(record, provider);
    const read = provider === "opencode"
      ? openCodeState(record)
      : connection
        ? connectionState(connection)
        : { state: "unknown" as const, detail: `This machine's ${BRAND.NAME} does not report this provider (an older version).` };
    // Its agent is on its way: "not installed" and "not downloaded yet" (a
    // cached reason from before the download) would both be wrong.
    const state = initializing && read.state === "not_installed" ? "unknown" : read.state;
    const detail = initializing ? "Chats with it start when it is ready." : read.detail;
    const authMethod = authMethodFor(provider, state, connection);
    const apiKey = apiKeyFor(provider, keyRows);
    const plan = planFor(provider, signIns, record);
    const planSaved = plan?.enabled === true && plan.accounts.some((account) => !account.needsSignIn);
    return {
      provider,
      label: settingsEntryById(`agents.provider.${provider}`)?.label ?? provider,
      state: authMethod === "api_key" || authMethod === "custom" ? "configured" : state,
      detail,
      ...(initializing ? { initializing } : {}),
      account: connection ? text(connection.accountEmail) : null,
      signInLink: signInLinkFor(provider),
      authMethod,
      apiKey,
      cloudChat: cloudChatFor(provider, state, authMethod, apiKey, plan),
      cloudWorker: isPlanProvider(provider)
        ? (!planSaved && authMethod !== "subscription" ? "check_sign_in" : plan?.enabled ? "chat_or_cli" : "cli_only")
        : provider === "antigravity" ? (authMethod === "google" ? "google_chat" : "check_sign_in") : null,
      ...(isPlanProvider(provider) ? { cloudPlan: plan } : {}),
    };
  });
}

const STATE_WORDS: Record<ProviderSignInState, string> = {
  configured: "configured",
  signed_in: "signed in",
  needs_sign_in: "needs sign-in",
  not_installed: "not installed",
  unknown: "unknown",
};

const CLOUD_CHAT_WORDS: Record<ProviderCloudChatRoute, string> = {
  subscription: "subscription, in Chat or the CLI",
  cli_only: "CLI session only",
  api_key: "new interactive chats use the saved API key (not tested here)",
  unknown: "unknown",
  none: "no route yet",
};

/** "initializing 42%, signed in". */
function initializingWords(percent: unknown, signIn: string | null): string {
  const progress = typeof percent === "number" ? `initializing ${percent}%` : "initializing";
  return signIn ? `${progress}, ${signIn}` : progress;
}

/** The key's own line under its provider. It never says a saved key is verified, and never prints a refusal's text (a provider may echo the key). */
function apiKeyLine(apiKey: Record<string, unknown>): string {
  const key = "API key";
  if (apiKey.state === "rejected") return `${key} refused by the provider. Not used. Replace it in Settings › Providers.`;
  if (apiKey.state === "unknown") return "Couldn’t confirm the Cloud API key. Check Settings › Providers.";
  return `${key} saved, not tested here · ${!apiKey.availableOnCloud ? "not on Cloud" : apiKey.useForCloudChats ? "default for new interactive Cloud chats" : "Cloud use requires a selection"}`;
}

/** The accounts saved for every Cloud computer. Not shown while the switch is off: nothing can use them. */
function cloudPlanLine(plan: unknown): string | null {
  if (!isRecord(plan) || plan.enabled !== true || !Array.isArray(plan.accounts) || plan.accounts.length === 0) return null;
  const names = plan.accounts.filter(isRecord).map((account) => `${text(account.name) ?? "main account"}${account.needsSignIn === true ? " (must sign in again)" : ""}`);
  return `Saved for every Cloud computer: ${names.join(", ")}`;
}

/** `--text`: one line per provider, the link on the rows a person has to act on, and the Cloud rule once. */
export function formatProviderSignIns(value: unknown, machineName: string | null): string {
  const rows = isRecord(value) && Array.isArray(value.providers) ? value.providers.filter(isRecord) : [];
  const lines = rows.flatMap((row) => {
    const signIn = STATE_WORDS[row.state as ProviderSignInState] ?? String(row.state);
    const state = isRecord(row.initializing) ? initializingWords(row.initializing.percent, row.state === "unknown" ? null : signIn) : signIn;
    const account = text(row.account) ? ` (${text(row.account)})` : "";
    const method = row.authMethod === "subscription" ? " · subscription" : row.authMethod === "api_key" ? " · API key"
      : row.authMethod === "custom" ? " · custom provider" : row.authMethod === "google" ? " · Google sign-in" : "";
    const cloudRoute = typeof row.cloudChat === "string" ? CLOUD_CHAT_WORDS[row.cloudChat as ProviderCloudChatRoute] : null;
    const cloud = cloudRoute ? ` · on DAEX Cloud: ${cloudRoute}` : "";
    const detail = text(row.detail) ? `  ${text(row.detail)}` : "";
    const waits = row.state === "signed_in" || (row.state === "unknown" && isRecord(row.initializing));
    const link = !waits && text(row.signInLink) ? `  ${text(row.signInLink)}` : "";
    const head = `${String(row.label).padEnd(16)} ${state}${account}${method}${cloud}${detail}${link}`;
    return [head, ...[cloudPlanLine(row.cloudPlan), isRecord(row.apiKey) ? apiKeyLine(row.apiKey) : null]
      .flatMap((line) => (line ? [`${" ".repeat(17)}${line}`] : []))];
  });
  const where = machineName ? `on ${machineName}` : "on this machine";
  const needs = rows.filter((row) => row.state === "needs_sign_in").length;
  const planRows = rows.filter((row) => isPlanProvider(row.provider));
  const inChat = planRows.filter((row) => isRecord(row.cloudPlan) && row.cloudPlan.enabled === true);
  const planNames = (some: typeof rows) => some.map((row) => (row.provider === "codex" ? "ChatGPT" : "Claude")).join(" and ");
  const cliOnly = planRows.filter((row) => !inChat.includes(row));
  const commands = cloudCliCommands(machineName);
  return [
    `Providers ${where}:`,
    ...lines,
    needs > 0
      ? `A link opens that provider's page in ${BRAND.NAME} Settings (pick the machine there when it is not this one); the person signs in there.`
      : "",
    ...(planRows.length ? [
      inChat.length ? `On ${BRAND.CLOUD_NAME}, ${planNames(inChat)} subscriptions run in Chat and the CLI. A person signs in once for every Cloud computer in Settings › Providers › ${BRAND.CLOUD_NAME}, or on one computer.` : "",
      cliOnly.length ? `On ${BRAND.CLOUD_NAME}, ${planNames(cliOnly)} subscriptions require a CLI session. Sign in on the computer that runs it.` : "",
      `  Existing computer and lane    ${commands.cloudCliCommand}`,
      `  Create a new Cloud computer   ${commands.newCloudComputerCliCommand}`,
      "Workers do not inherit a personal Cloud key default. Use a key only with explicit permission. For invalid_api_key, test or replace the key instead of retrying sign-in.",
    ] : []),
  ].filter(Boolean).join("\n");
}
