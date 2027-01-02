import { useEffect, useMemo, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowRight, CaretUpDown, Check, Key } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import type {
  AgentChatEventEnvelope,
  AgentChatPendingAccountSwitch,
  AgentChatRuntime,
  AgentChatUpdateSessionArgs,
  AgentChatUpdateSessionResult,
  AgentChatUsageAccount,
} from "../../../shared/types/chat";
import type { AiProviderConnectionStatus } from "../../../shared/types/config";
import type { HarnessPreset } from "../../../shared/harnessPresets";
import { openCodeConsoleModelSource } from "../../../shared/apiConnections";
import { decodeConnectionRoute, encodeConnectionRoute, isConnectionRoute } from "../../../shared/connectionRoute";
import { isConnectionHarness, type ConnectionSelection } from "../../../shared/connectionPreferences";
import { freeModelEntry, freeModelSourceLabel, isFreeModelId } from "../../../shared/freeModels";
import { decodeOpenCodeRegistryId } from "../../../shared/modelRegistry";
import { isOpenCodeHouseProvider } from "../../../shared/opencodeProviders";
import {
  DEFAULT_API_CREDENTIAL_ID,
  nativeKeyProvider,
  type ApiCredentialSummary,
} from "../../../shared/types/apiCredentials";
import {
  isProviderInstanceProvider,
  providerAccountCanTakeChats,
  providerAccountName,
  type ProviderInstance,
  type ProviderInstanceProvider,
} from "../../../shared/types/providerInstances";
import { providerDisplayName } from "../../../shared/pendingInputLabels";
import type { UsageSnapshot } from "../../../shared/types/usage";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { openCodeConnectionModel } from "../../lib/connectionLaunch";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { extractError } from "../../lib/format";
import { useStreamerMode } from "../../lib/streamerMode";
import { ProviderLogo } from "../shared/ProviderLogos";
import type { ModelPickerConnections, PickerConnection } from "../shared/ModelPicker/pickerConnections";
import { Banner } from "../ui/notice";
import { cn } from "../ui/cn";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_LABEL_CLASS } from "../ui/paneMenuTokens";
import { useAgentChatApi } from "./agentChatApi";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { usePinTargetsTab } from "../../state/crossMachineLanes";
import { saveChatPart, savedAccountOf, useSavedChatPart } from "../../state/chatActionsCache";
import { withChatPin } from "./chatMachinePin";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { useChatActionsAvailabilityContext } from "./chatActionsCloudState";

/**
 * Which login, API key, or source a chat runs on, as one quiet row pinned to
 * the bottom of the chat actions drawer — visible for every chat.
 *
 * Truth comes in order:
 * 1. Saved API connection route (`connection.<...>`) or OpenCode Console/API route
 * 2. Stored API key (`credentialId` / `turnAccount.kind === "api_key"` / keyed preset)
 * 3. Custom harness preset or local model endpoint
 * 4. Free models (`DAEX Free Models`, `OpenCode Zen`, etc.)
 * 5. Active provider account (latest finished turn, bound `instanceId`, or provider login email)
 * 6. Concrete source fallback (`Google sign-in`, `GitHub sign-in`, `<Provider> sign-in`)
 *
 * When a chat's provider supports switching accounts or compatible payers on
 * its computer (Claude/Codex accounts & keys, Antigravity Google <-> Gemini
 * API key on Gemini models, OpenCode compatible keys/accounts), clicking opens
 * a switcher menu. Switching mid-turn validates immediately and queues the
 * move to apply cleanly as soon as the current turn ends.
 */

export type ChatAccountNoteModel = {
  /** ProviderLogo family. */
  family: string;
  /** Account email/label, API key name, or source name. */
  primary: string;
  /** True when `primary` holds personal identity (email / custom name) to tag for streamer mode. */
  primarySensitive?: boolean;
  /** Starred-out key preview (e.g. `••••••••4816`, or `••••••••` in streamer mode). */
  starredKey?: string | null;
  /** Raw masked tail (e.g. `••••4816`), safe to persist in local cache (never the secret). */
  rawTail?: string | null;
  /** True when the model fell back to a generic sign-in label because live account/key metadata was unavailable. */
  isFallback?: boolean;
  /** Full detail for the hover title. */
  detail: string;
};

export type ChatAccountNoteInput = {
  provider: string;
  modelId?: string | null;
  /** The session's bound account. Absent on claude/codex means the default. */
  sessionInstanceId?: string | null;
  sessionCredentialId?: string | null;
  sessionPresetId?: string | null;
  antigravityGoogle?: true;
  openCodeSelection?: ConnectionSelection | null;
  connectionKeyVersion?: string | null;
  devinRuntime?: AgentChatRuntime | null;
  /** The latest finished turn's account, when one reported it. */
  turnAccount?: AgentChatUsageAccount | null;
  /** This provider's registry rows, or null while unread / unavailable. */
  instances: readonly ProviderInstance[] | null;
  /** The session's harness preset, when it launched under one. */
  preset?: HarnessPreset | null;
  /** Stored key metadata for `sessionCredentialId`, when it was read. */
  credentialSummary?: Pick<ApiCredentialSummary, "label" | "maskedTail"> | null;
  /** Live connection status for this provider on the chat's machine (email, authMethod). */
  providerConnectionStatus?: AiProviderConnectionStatus | null;
  /** Scoped launch connections for the chat's computer (accounts, native keys, saved API connections). */
  connections?: ModelPickerConnections;
  /** Redact emails, custom key tails, and local hosts. */
  streamerMode?: boolean;
  /** What the note describes, for the hover text. */
  subject?: "chat" | "CLI";
};

type ChatAccountSwitchOption = {
  id: string;
  groupId: string;
  groupLabel: string;
  label: string;
  streamerLabel: string;
  starredKey?: string | null;
  sideLabel?: string | null;
  isCurrent: boolean;
  sensitive?: boolean;
  action:
    | { kind: "switch_account"; instanceId: string }
    | { kind: "update_connection"; args: Omit<AgentChatUpdateSessionArgs, "sessionId" | "queueIfBusy"> };
};

function clean(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : null;
}

/** Extract up to 4 trailing non-mask characters from a stored masked tail. */
function extractKeySuffix(value: string | null | undefined): string | null {
  const suffix = value?.trim().replace(/^[•….*\s]+/u, "");
  return suffix && /^[\x21-\x7e]{1,4}$/.test(suffix) && /[a-z0-9]/i.test(suffix) ? suffix : null;
}

/** Format an API key tail as a clean starred-out badge, respecting Streamer Mode. */
export function formatStarredKey(value: string | null | undefined, streamerMode = false): string {
  if (streamerMode) return "••••••••";
  const suffix = extractKeySuffix(value);
  return suffix ? `••••••••${suffix}` : "••••••••";
}

function isAntigravityGeminiModel(modelId: string | null | undefined): boolean {
  const id = clean(modelId);
  if (!id) return false;
  const raw = id.startsWith("antigravity/") ? id.slice("antigravity/".length) : id;
  return /^gemini-/i.test(raw);
}

function nativeKeySourceLabel(provider: string): string {
  switch (provider.toLowerCase()) {
    case "claude":
      return "Anthropic API";
    case "codex":
      return "OpenAI API";
    case "antigravity":
      return "Gemini API";
    case "grok":
      return "xAI API";
    case "copilot":
      return "Copilot API key";
    default:
      return `${providerDisplayName(provider)} API key`;
  }
}

function defaultSourceSignInLabel(
  provider: string,
  options?: { devinRuntime?: AgentChatRuntime | null },
): string {
  switch (provider.toLowerCase()) {
    case "claude":
      return "Claude sign-in";
    case "codex":
      return "ChatGPT sign-in";
    case "antigravity":
      return "Google sign-in";
    case "copilot":
      return "GitHub sign-in";
    case "grok":
      return "Grok Build";
    case "devin":
      return options?.devinRuntime === "cloud" ? "Devin Cloud" : "Devin sign-in";
    case "opencode":
      return "OpenCode";
    default:
      return `${providerDisplayName(provider)} sign-in`;
  }
}

/** The registry row a chat bound to `instanceId` actually launches on. */
function findInstance(
  instances: readonly ProviderInstance[] | null,
  provider: ProviderInstanceProvider,
  instanceId: string,
): ProviderInstance | null {
  if (!instances) return null;
  const forProvider = instances.filter((instance) => instance.provider === provider);
  // An id that no longer names an account falls back to the default at launch.
  return forProvider.find((instance) => instance.id === instanceId)
    ?? forProvider.find((instance) => instance.isDefault)
    ?? null;
}

function findPickerConnection(
  connections: ModelPickerConnections | undefined,
  provider: string,
  predicate: (connection: PickerConnection) => boolean,
): PickerConnection | null {
  if (!connections || !isConnectionHarness(provider)) return null;
  const harness = connections.harnesses[provider];
  if (!harness) return null;
  for (const source of harness.sources) {
    const match = source.connections.find(predicate);
    if (match) return match;
  }
  return null;
}

/** The key name behind a keyed run: the preset's name, else the stored key's label. */
function keyName(input: ChatAccountNoteInput): string | null {
  const preset = input.preset ?? null;
  if (preset) return clean(preset.name) ?? (preset.source.kind === "key" ? clean(preset.source.label) : null);
  return clean(input.credentialSummary?.label);
}

export function resolveChatAccountNote(input: ChatAccountNoteInput): ChatAccountNoteModel | null {
  const provider = clean(input.provider);
  if (!provider) return null;
  const streamerMode = input.streamerMode === true;
  const providerName = providerDisplayName(provider);
  const multi = isProviderInstanceProvider(provider) ? provider : null;
  const boundInstanceId = multi ? (clean(input.sessionInstanceId) ?? multi) : null;
  const modelId = clean(input.modelId);
  const presetId = clean(input.sessionPresetId);

  // A turn from before a provider handoff, a usage-limit move to another
  // account, or an explicit switch between an account and an API key/route
  // no longer describes where the next turn runs.
  let turn = input.turnAccount && input.turnAccount.provider === provider ? input.turnAccount : null;
  const turnInstanceId = clean(turn?.instanceId);
  if (turn && multi && turnInstanceId && turnInstanceId !== boundInstanceId) turn = null;
  const explicitKeyBinding = Boolean(clean(input.sessionCredentialId))
    || input.preset?.source.kind === "key"
    || isConnectionRoute(presetId)
    || input.openCodeSelection?.id.startsWith("api:") === true;
  const explicitAccountBinding = !explicitKeyBinding && (
    input.antigravityGoogle === true
    || (multi !== null && Boolean(clean(input.sessionInstanceId)))
    || input.openCodeSelection?.id.startsWith("account:") === true
  );
  if (turn) {
    if (explicitKeyBinding && turn.kind !== "api_key") turn = null;
    else if (explicitAccountBinding && turn.kind === "api_key") turn = null;
    else if (input.preset && input.preset.source.kind !== "key" && turn.kind === "api_key") turn = null;
  }

  const sourceLine = turn ? "Ran the latest turn." : `Bound to this ${input.subject ?? "chat"}; no turn has reported its account yet.`;

  // 1. Direct saved API connection route (`connection.<...>`)
  if (isConnectionRoute(presetId)) {
    const route = decodeConnectionRoute(presetId);
    const matched = route
      ? findPickerConnection(input.connections, provider, (conn) => conn.id === `api:${route.id}`)
      : null;
    const rawTail = clean(matched?.api?.keyTail) ?? clean(matched?.detail);
    const sourceName = clean(matched?.sourceLabel) ?? "API connection";
    const customName = clean(matched?.api?.name) ?? clean(matched?.label);
    const name = streamerMode ? sourceName : (customName ?? sourceName);
    const starredKey = formatStarredKey(rawTail, streamerMode);
    return {
      family: provider,
      primary: name,
      primarySensitive: !streamerMode && Boolean(customName && customName !== sourceName),
      starredKey,
      rawTail,
      detail: [
        `${providerName} · ${name}`,
        `Key: ${starredKey}`,
        sourceLine,
      ].join("\n"),
    };
  }

  // 2. OpenCode saved API connection or Console key (`openCodeSelection` / `daex-<id>`)
  if (provider === "opencode") {
    const freeEntry = modelId ? freeModelEntry({ id: modelId }) : null;
    if (freeEntry && !input.openCodeSelection && !clean(input.sessionCredentialId) && !presetId) {
      const label = freeModelSourceLabel(freeEntry.source);
      return {
        family: provider,
        primary: label,
        detail: [`${providerName} · ${label}`, sourceLine].join("\n"),
      };
    }
    const ocSelection = input.openCodeSelection ?? null;
    const ocApiModel = openCodeConnectionModel(modelId);
    if (ocSelection?.id.startsWith("api:") || ocApiModel) {
      const connId = ocSelection?.id ?? (ocApiModel ? `api:${ocApiModel.connectionId}` : "");
      const matched = findPickerConnection(
        input.connections,
        "opencode",
        (conn) => conn.id === connId && (!ocSelection || conn.source === ocSelection.source),
      ) ?? findPickerConnection(input.connections, "opencode", (conn) => conn.id === connId);
      const planLabel = ocSelection?.source === "opencode"
        ? "OpenCode Zen"
        : ocSelection?.source === "opencode-go"
          ? "OpenCode Go"
          : null;
      const sourceName = planLabel ?? clean(matched?.sourceLabel) ?? "OpenCode API";
      const customName = clean(matched?.api?.name) ?? clean(matched?.label);
      const name = streamerMode ? sourceName : (customName ?? sourceName);
      const rawTail = clean(matched?.api?.keyTail) ?? clean(matched?.detail);
      const starredKey = formatStarredKey(rawTail, streamerMode);
      return {
        family: provider,
        primary: name,
        primarySensitive: !streamerMode && Boolean(customName && customName !== sourceName),
        starredKey,
        rawTail,
        detail: [
          planLabel && planLabel !== name ? `${planLabel} · ${name}` : `${providerName} · ${name}`,
          `Key: ${starredKey}`,
          sourceLine,
        ].join("\n"),
      };
    }
    if (ocSelection?.id.startsWith("account:")) {
      const matched = findPickerConnection(
        input.connections,
        "opencode",
        (conn) => conn.id === ocSelection.id && conn.source === ocSelection.source,
      );
      const label = clean(matched?.label) ?? clean(matched?.sourceLabel) ?? ocSelection.source;
      const display = streamerMode ? (clean(matched?.sourceLabel) ?? "OpenCode account") : label;
      return {
        family: provider,
        primary: display,
        primarySensitive: !streamerMode && Boolean(matched?.label),
        detail: [`${providerName} · ${display}`, sourceLine].join("\n"),
      };
    }
  }

  // 3. Stored native API key (`credentialId`, `turn.kind === "api_key"`, or keyed harness preset)
  const nativeVendor = nativeKeyProvider(provider);
  const pickerNativeKey = nativeVendor
    ? findPickerConnection(input.connections, provider, (conn) => conn.id === `key:${nativeVendor}:${DEFAULT_API_CREDENTIAL_ID}`)
    : null;
  const isApiKeyRun = turn?.kind === "api_key"
    || (!turn && (Boolean(clean(input.sessionCredentialId)) || input.preset?.source.kind === "key"))
    || (!turn && !multi && !input.antigravityGoogle && input.providerConnectionStatus?.authMethod === "api_key");
  if (isApiKeyRun) {
    const sourceName = nativeKeySourceLabel(provider);
    const customName = keyName(input) ?? clean(pickerNativeKey?.label);
    const name = streamerMode ? sourceName : (customName ?? sourceName);
    const rawTail = clean(input.credentialSummary?.maskedTail) ?? clean(pickerNativeKey?.detail);
    const starredKey = formatStarredKey(rawTail, streamerMode);
    const upstream = clean(turn?.upstream);
    return {
      family: provider,
      primary: name,
      primarySensitive: !streamerMode && Boolean(customName && customName !== sourceName),
      starredKey,
      rawTail,
      detail: [
        `${providerName} · API key`,
        name,
        `Key: ${starredKey}`,
        upstream ? `Model vendor: ${upstream}` : null,
        sourceLine,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  // 4. Non-key custom harness preset
  if (input.preset) {
    const name = clean(input.preset.name) ?? "Custom provider";
    return {
      family: provider,
      primary: name,
      detail: [`${providerName} · ${name}`, sourceLine].join("\n"),
    };
  }

  // 5. Local model endpoint
  if (turn?.kind === "local") {
    const endpoint = clean(turn.endpoint);
    const upstream = clean(turn.upstream);
    return {
      family: provider,
      primary: streamerMode ? "Local model" : (endpoint ?? "Local model"),
      primarySensitive: !streamerMode && Boolean(endpoint),
      detail: [
        `${providerName} · local model`,
        streamerMode ? null : endpoint,
        upstream ? `Server: ${upstream}` : null,
        sourceLine,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  // 6. Multi-account provider (`claude`, `codex`)
  if (multi && boundInstanceId) {
    const instance = findInstance(input.instances, multi, (turn ? turnInstanceId : null) ?? boundInstanceId);
    if (multi === "codex" && !input.preset && clean(input.sessionInstanceId) && input.instances && (!instance || instance.id !== boundInstanceId || instance.ownLoginRemoved)) {
      return { family: provider, primary: "Choose an account", detail: "This Codex account was removed." };
    }
    const email = clean(turn?.email) ?? clean(instance?.account?.email);
    const plan = clean(turn?.plan) ?? clean(instance?.account?.plan);
    const rawPrimary = email ?? (instance ? accountName(instance) : null);
    if (rawPrimary) {
      const anonymousIdx = input.instances
        ? input.instances.filter((item) => item.provider === multi).findIndex((item) => item.id === instance?.id)
        : -1;
      const primary = streamerMode
        ? (anonymousIdx >= 0 ? `${providerName} account ${anonymousIdx + 1}` : `${providerName} account`)
        : rawPrimary;
      return {
        family: provider,
        primary,
        primarySensitive: !streamerMode,
        detail: [
          `${providerName} account`,
          streamerMode ? null : email,
          instance?.isDefault ? "Default for new chats" : null,
          plan ? `Plan: ${plan}` : null,
          instance && instance.loginBroken ? "Not signed in: this account needs a new sign-in." : null,
          sourceLine,
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }
  }

  // 7. OpenCode house / generic provider fallback (Zen / Go / provider id)
  if (provider === "opencode" && modelId) {
    const decoded = decodeOpenCodeRegistryId(modelId);
    if (decoded) {
      const ocProvider = decoded.openCodeProviderId.toLowerCase();
      if (isOpenCodeHouseProvider(ocProvider)) {
        const label = ocProvider === "opencode-go" ? "OpenCode Go" : "OpenCode Zen";
        return {
          family: provider,
          primary: label,
          detail: [`${providerName} · ${label}`, sourceLine].join("\n"),
        };
      }
      const label = `OpenCode · ${providerDisplayName(ocProvider)}`;
      return {
        family: provider,
        primary: label,
        detail: [label, sourceLine].join("\n"),
      };
    }
  }

  // 8. Single-identity / source-only providers (Antigravity, Copilot, Cursor, Droid, Pi, Muse, Devin, etc.)
  const statusEmail = clean(input.providerConnectionStatus?.accountEmail);
  const resolvedEmail = clean(turn?.email) ?? statusEmail;
  const fallbackSource = defaultSourceSignInLabel(provider, {
    devinRuntime: input.devinRuntime,
  });
  const plan = clean(turn?.plan);
  if (resolvedEmail) {
    const display = streamerMode ? fallbackSource : resolvedEmail;
    return {
      family: provider,
      primary: display,
      primarySensitive: !streamerMode,
      detail: [
        `${providerName} · ${fallbackSource}`,
        streamerMode ? null : resolvedEmail,
        plan ? `Plan: ${plan}` : null,
        sourceLine,
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }
  return {
    family: provider,
    primary: fallbackSource,
    isFallback: true,
    detail: [
      `${providerName} · ${fallbackSource}`,
      plan ? `Plan: ${plan}` : null,
      sourceLine,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

/** Prefer the email reported by the provider, then the account label. */
function accountName(instance: ProviderInstance): string {
  return instance.account?.email?.trim() || instance.label?.trim() || providerAccountName(instance);
}

/** The account the latest finished turn reported, scanning back from the end. */
function latestTurnAccount(events: readonly AgentChatEventEnvelope[]): AgentChatUsageAccount | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]?.event;
    if (event?.type === "done" && event.account) return event.account;
  }
  return null;
}

/** Other signed-in accounts this chat can move to. Copies of one login are one account. */
function switchTargets(
  instances: readonly ProviderInstance[] | null,
  provider: ProviderInstanceProvider | null,
  currentId: string | null,
): ProviderInstance[] {
  if (!instances || !provider || !currentId) return [];
  return instances.filter((instance) =>
    instance.provider === provider
    && instance.id !== currentId
    && providerAccountCanTakeChats(instance));
}

/** The tighter of an account's five-hour and weekly room, in percent, when known. */
function roomLeft(snapshot: UsageSnapshot | null, provider: string, instanceId: string): number | null {
  if (!snapshot) return null;
  const accountId = snapshot.accounts?.find(
    (account) => account.provider === provider && account.instanceId === instanceId,
  )?.id ?? `${provider}:${instanceId}`;
  const left = (snapshot.windows ?? [])
    .filter((window) => window.provider === provider && window.accountId === accountId
      && (window.windowType === "five_hour" || window.windowType === "weekly")
      && Number.isFinite(window.percentUsed))
    .map((window) => 100 - Math.min(100, Math.max(0, window.percentUsed)));
  return left.length ? Math.min(...left) : null;
}

/**
 * Last answer per key (machine plus provider, or machine plus key id). A chat
 * switch renders the previous answer at once and reads again behind it, so
 * the note does not blink.
 */
const readCache = new Map<string, unknown>();

registerAccountOwnedCache("chatAccountNoteReads", () => {
  readCache.clear();
});

function pinScopeKey(pin: OpenProjectBinding | null): string {
  return pin?.key ?? "bound";
}

function useCachedRead<T>(
  cacheKey: string | null,
  read: () => Promise<T> | null,
  /** `remote`: another computer answers, so the answer goes when the DAEX account changes. */
  options: { remote: boolean; rereadToken?: string | null; once?: boolean; enabled?: boolean },
): T | null {
  const { remote } = options;
  const accountEpoch = useAccountOwnedDropEpoch(remote);
  const [answer, setAnswer] = useState<{ epoch: number; key: string; value: T } | null>(null);
  const enabled = options.enabled !== false;
  useEffect(() => {
    if (!cacheKey || !enabled || (options.once && readCache.has(cacheKey))) return;
    const stamp = accountReadStamp();
    const pending = read();
    if (!pending) return;
    let cancelled = false;
    pending.then((value) => {
      if (cancelled || (remote && !isAccountReadCurrent(stamp))) return;
      readCache.set(cacheKey, value);
      setAnswer({ epoch: accountEpoch, key: cacheKey, value });
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // `read` is rebuilt each render; the key, account epoch, enabled flag and token say when to call it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountEpoch, cacheKey, enabled, options.rereadToken, remote]);
  if (!cacheKey) return null;
  if (answer?.epoch === accountEpoch && answer.key === cacheKey) return answer.value;
  return (readCache.get(cacheKey) as T | undefined) ?? null;
}

export function ChatAccountNote({
  sessionId,
  provider,
  modelId = null,
  instanceId,
  credentialId,
  presetId = null,
  preset,
  antigravityGoogle,
  openCodeSelection = null,
  connectionKeyVersion = null,
  pendingAccountSwitch = null,
  devinRuntime = null,
  providerConnectionStatus = null,
  connections,
  allowConnectionSwitch = true,
  events,
  runtimePin,
  busy = false,
  subject = "chat",
  onSwitched,
}: {
  sessionId: string;
  provider: string;
  modelId?: string | null;
  instanceId?: string | null;
  credentialId?: string | null;
  presetId?: string | null;
  preset?: HarnessPreset | null;
  antigravityGoogle?: true;
  openCodeSelection?: ConnectionSelection | null;
  connectionKeyVersion?: string | null;
  pendingAccountSwitch?: AgentChatPendingAccountSwitch | null;
  devinRuntime?: AgentChatRuntime | null;
  providerConnectionStatus?: AiProviderConnectionStatus | null;
  /** Scoped launch connections for this chat's own computer/Cloud (never local-only on remote). */
  connections?: ModelPickerConnections;
  /** False for side chats, scouts, unattended chats, or off-registry CLI sessions. */
  allowConnectionSwitch?: boolean;
  events: readonly AgentChatEventEnvelope[];
  /** The chat's copy, the tab's own included; null when unknown (the tab's machine). */
  runtimePin: OpenProjectBinding | null;
  /** A turn is running; chat switches queue for the next turn, CLI switches wait. */
  busy?: boolean;
  /** What moves: a chat, or a CLI session (relaunched and resumed there). */
  subject?: "chat" | "CLI";
  onSwitched?: () => void;
}) {
  const agentChatApi = useAgentChatApi();
  const scope = useChatRuntimeScope();
  const availability = useChatActionsAvailabilityContext();
  const streamerMode = useStreamerMode();
  const runsOnTab = usePinTargetsTab(runtimePin);
  const computerAway = scope.computerGone || scope.machineRests || !scope.online;
  const turnAccount = useMemo(() => latestTurnAccount(events), [events]);
  const multi = isProviderInstanceProvider(provider) ? provider : null;
  const boundInstanceId = multi ? (clean(instanceId) ?? multi) : null;
  const accountEpoch = useAccountOwnedDropEpoch(scope.isRemote);
  const [wokenRegistry, setWokenRegistry] = useState<{
    epoch: number;
    sessionId: string;
    pin: OpenProjectBinding | null;
    instances: ProviderInstance[];
  } | null>(null);
  const liveInstances = useCachedRead<ProviderInstance[]>(
    multi ? `accounts|${pinScopeKey(runtimePin)}|${multi}` : null,
    () => (multi ? window.ade?.providerInstances?.list({ provider: multi }, runtimePin) ?? null : null),
    { remote: scope.isRemote, rereadToken: `${boundInstanceId ?? ""}|${computerAway ? "away" : "live"}`, enabled: !computerAway },
  );
  const instances = liveInstances
    ?? (wokenRegistry?.epoch === accountEpoch && wokenRegistry.sessionId === sessionId ? wokenRegistry.instances : null);
  const activeSwitchPin = liveInstances
    ? runtimePin
    : (wokenRegistry?.epoch === accountEpoch && wokenRegistry.sessionId === sessionId ? wokenRegistry.pin : runtimePin);
  const keyId = !preset ? clean(credentialId) : null;
  const keyProvider = nativeKeyProvider(provider);
  const credentialSummary = useCachedRead<Pick<ApiCredentialSummary, "label" | "maskedTail"> | null>(
    keyId ? `key-summary|${pinScopeKey(runtimePin)}|${keyProvider ?? provider}|${keyId}` : null,
    () => isAdeAvailable(window.ade?.apiCredentials?.list)
      ? window.ade.apiCredentials.list(keyProvider ? { provider: keyProvider } : {}, runtimePin)
        .then((rows) => {
          const match = rows.find((row) =>
            row.credentialId === keyId && (!keyProvider || row.provider === keyProvider),
          ) ?? rows.find((row) => row.credentialId === keyId);
          return match ? { label: match.label, maskedTail: match.maskedTail } : null;
        })
      : null,
    { remote: scope.isRemote, rereadToken: `${connectionKeyVersion ?? ""}|${computerAway ? "away" : "live"}`, enabled: !computerAway },
  );
  const liveModel = useMemo(
    () => resolveChatAccountNote({
      provider,
      modelId,
      sessionInstanceId: instanceId,
      sessionCredentialId: credentialId,
      sessionPresetId: presetId,
      antigravityGoogle,
      openCodeSelection,
      connectionKeyVersion,
      devinRuntime,
      turnAccount,
      instances,
      preset,
      credentialSummary,
      providerConnectionStatus,
      connections,
      streamerMode,
      subject,
    }),
    [
      antigravityGoogle,
      connectionKeyVersion,
      connections,
      credentialId,
      credentialSummary,
      devinRuntime,
      instanceId,
      instances,
      modelId,
      openCodeSelection,
      preset,
      presetId,
      provider,
      providerConnectionStatus,
      streamerMode,
      subject,
      turnAccount,
    ],
  );
  const livePrimary = scope.isRemote && !computerAway && !streamerMode && liveModel && !liveModel.isFallback
    ? liveModel.primary
    : null;
  const liveDetail = liveModel?.detail ?? "";
  const liveRawTail = liveModel?.rawTail ?? null;
  useEffect(() => {
    if (!sessionId || !livePrimary) return;
    void saveChatPart(
      sessionId,
      "account",
      savedAccountOf({ provider, primary: livePrimary, detail: liveDetail, ...(liveRawTail ? { starredKey: liveRawTail } : {}) }),
      { atMs: Date.now(), account: accountReadStamp() },
    );
  }, [liveDetail, livePrimary, liveRawTail, provider, sessionId]);
  const preferSaved = computerAway && (!liveModel || liveModel.isFallback === true);
  const saved = useSavedChatPart(sessionId, "account", preferSaved);
  const savedModel: ChatAccountNoteModel | null = saved && (!clean(provider) || saved.provider === clean(provider))
    ? {
      family: saved.provider,
      primary: streamerMode ? defaultSourceSignInLabel(saved.provider) : saved.primary,
      starredKey: saved.starredKey ? formatStarredKey(saved.starredKey, streamerMode) : null,
      detail: streamerMode ? defaultSourceSignInLabel(saved.provider) : saved.detail,
    }
    : null;
  const model = preferSaved ? (savedModel ?? liveModel) : (liveModel ?? savedModel);
  const current = instances?.find((item) => item.provider === multi && item.id === boundInstanceId && !item.ownLoginRemoved);
  const targets = useMemo(
    () => switchTargets(instances, multi, boundInstanceId),
    [instances, multi, boundInstanceId],
  );
  const [open, setOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const [optimisticPending, setOptimisticPending] = useState<{
    sessionId: string;
    value: AgentChatPendingAccountSwitch | null;
  } | null>(null);
  const wakingAccount = availability.isRowWaking("account");
  useEffect(() => {
    setOpen(false);
    setError(null);
    setUsage(null);
    setOptimisticPending(null);
  }, [accountEpoch, sessionId]);

  // Clear local optimistic state once the turn settles or the host confirms.
  useEffect(() => {
    if (!busy && optimisticPending?.sessionId === sessionId) {
      setOptimisticPending(null);
    }
  }, [busy, optimisticPending, sessionId]);
  useEffect(() => {
    if (pendingAccountSwitch !== undefined && optimisticPending?.sessionId === sessionId) {
      setOptimisticPending(null);
    }
  }, [optimisticPending, pendingAccountSwitch, sessionId]);

  const effectivePendingSwitch = optimisticPending?.sessionId === sessionId
    ? optimisticPending.value
    : pendingAccountSwitch ?? null;

  const keyed = Boolean(preset) || Boolean(clean(presetId)) || Boolean(clean(credentialId));
  const canSwitchAccountApi = Boolean(multi) && typeof agentChatApi?.switchAccount === "function";
  const canUpdateSessionApi = subject === "chat" && allowConnectionSwitch && typeof agentChatApi?.updateSession === "function";

  // Build unified list of valid switch options scoped strictly to this chat's own computer.
  const switchOptions = useMemo<ChatAccountSwitchOption[]>(() => {
    if (availability.blockedReason) return [];
    const list: ChatAccountSwitchOption[] = [];
    const seen = new Set<string>();
    const addOption = (option: ChatAccountSwitchOption) => {
      if (seen.has(option.id)) return;
      seen.add(option.id);
      list.push(option);
    };

    // 1. Multi-account Claude / Codex subscription accounts (preserving thread via `switchAccount`)
    if (multi && canSwitchAccountApi && !keyed && allowConnectionSwitch) {
      const accountGroupLabel = multi === "claude" ? "Claude plans" : "ChatGPT plans";
      const allAccounts = [
        ...(current ? [current] : []),
        ...targets,
      ];
      allAccounts.forEach((inst, idx) => {
        const isCurr = inst.id === current?.id;
        const left = roomLeft(usage, inst.provider, inst.id);
        addOption({
          id: `account:${inst.id}`,
          groupId: multi === "claude" ? "claude" : "chatgpt",
          groupLabel: accountGroupLabel,
          label: accountName(inst),
          streamerLabel: `${providerDisplayName(multi)} account ${idx + 1}`,
          sideLabel: left === null ? (inst.account?.plan ?? null) : `${Math.round(left)}% left`,
          isCurrent: isCurr,
          sensitive: true,
          action: { kind: "switch_account", instanceId: inst.id },
        });
      });
    }

    // 2. Compatible payers from the chat computer's scoped `ModelPickerConnections`
    //    (Antigravity Google <-> Gemini API key, Claude/Codex account <-> API key,
    //    OpenCode compatible Console keys / sign-ins). Never mixes local-only keys on remote.
    if (
      canUpdateSessionApi
      && !computerAway
      && connections
      && !connections.loading
      && !connections.error
      && modelId
      && isConnectionHarness(provider)
      && !isFreeModelId(modelId)
    ) {
      const harness = connections.harnesses[provider];
      const isCloudTarget = connections.machineKey === DAEX_CLOUD_WHERE_KEY;
      const activeId = connections.active?.harness === provider ? connections.active.id : null;
      const directRoute = isConnectionRoute(presetId) ? decodeConnectionRoute(presetId) : null;
      const rawModel = directRoute?.model
        ?? (provider === "opencode" ? openCodeConnectionModel(modelId)?.model ?? modelId : modelId);

      if (harness) {
        for (const source of harness.sources) {
          for (const conn of source.connections) {
            const isCurr = activeId === conn.id
              && (conn.kind !== "api" || !openCodeSelection || openCodeSelection.source === conn.source)
              && (!conn.keyVersion || !connectionKeyVersion || conn.keyVersion === connectionKeyVersion);

            if (conn.blocked && !isCurr) continue;

            // A. Native accounts (when currently keyed on Claude/Codex, or Antigravity Google sign-in, or OpenCode sign-in)
            if (conn.kind === "account") {
              if (conn.needsSignIn && !isCurr) continue;
              if (multi) {
                // On Claude/Codex subscription-to-subscription, section 1 already added them via `switchAccount` (which copies the thread!).
                if (!keyed) continue;
                // While its Cloud switch is off, a Claude plan is already out as blocked.
                if (isCloudTarget && provider !== "claude") continue;
                addOption({
                  id: conn.id,
                  groupId: source.id,
                  groupLabel: source.label,
                  label: conn.label,
                  streamerLabel: `${providerDisplayName(provider)} account`,
                  sideLabel: conn.detail ?? null,
                  isCurrent: isCurr,
                  sensitive: true,
                  action: { kind: "update_connection", args: { modelId, connection: { id: conn.id } } },
                });
                continue;
              }
              if (provider === "antigravity" && conn.id === "account:google") {
                const email = clean(providerConnectionStatus?.accountEmail);
                addOption({
                  id: "account:google",
                  groupId: "google",
                  groupLabel: "Google sign-in",
                  label: email ?? "Google sign-in",
                  streamerLabel: "Google sign-in",
                  isCurrent: isCurr || (!clean(credentialId) && !clean(presetId)),
                  sensitive: Boolean(email),
                  action: { kind: "update_connection", args: { modelId, connection: { id: "account:google" } } },
                });
                continue;
              }
              if (provider === "opencode") {
                const decoded = decodeOpenCodeRegistryId(modelId);
                if (!decoded || decoded.openCodeProviderId !== conn.source || isOpenCodeHouseProvider(conn.source)) continue;
                addOption({
                  id: conn.id,
                  groupId: source.id,
                  groupLabel: source.label,
                  label: conn.label,
                  streamerLabel: source.label,
                  isCurrent: isCurr,
                  sensitive: true,
                  action: {
                    kind: "update_connection",
                    args: {
                      modelId,
                      openCodeSelection: { source: conn.source, id: conn.id },
                    },
                  },
                });
              }
              continue;
            }

            // B. Native saved API key (Anthropic API, OpenAI API, Gemini API)
            if (conn.kind === "key") {
              if (!conn.keyVersion) continue;
              if (provider === "antigravity" && !isAntigravityGeminiModel(modelId)) continue;
              if (provider === "copilot") continue;
              const starredKey = formatStarredKey(conn.detail, streamerMode);
              const updateArgs: Omit<AgentChatUpdateSessionArgs, "sessionId" | "queueIfBusy"> = isCloudTarget && multi
                ? { modelId, cloudApiKey: multi, cloudKeyVersion: conn.keyVersion }
                : { modelId, connection: { id: conn.id, keyVersion: conn.keyVersion } };
              addOption({
                id: conn.id,
                groupId: source.id,
                groupLabel: source.label,
                label: conn.label || source.label,
                streamerLabel: source.label,
                starredKey,
                isCurrent: isCurr,
                action: { kind: "update_connection", args: updateArgs },
              });
              continue;
            }

            // C. Saved API connections (OpenCode Console Zen/Go keys, or direct API routes for the exact model)
            if (conn.kind === "api" && conn.api && conn.keyVersion) {
              const starredKey = formatStarredKey(conn.api.keyTail ?? conn.detail, streamerMode);
              if (provider === "opencode" && conn.api.openCodeConsole) {
                const consoleSource = openCodeConsoleModelSource(modelId);
                if (!consoleSource || consoleSource !== conn.source) continue;
                addOption({
                  id: `${conn.source}:${conn.id}`,
                  groupId: source.id,
                  groupLabel: source.label,
                  label: conn.api.name || conn.label || source.label,
                  streamerLabel: source.label,
                  starredKey,
                  isCurrent: isCurr,
                  action: {
                    kind: "update_connection",
                    args: {
                      modelId,
                      openCodeSelection: { source: conn.source, id: conn.id, keyVersion: conn.keyVersion },
                      connectionKeyVersion: conn.keyVersion,
                    },
                  },
                });
                continue;
              }
              if (provider !== "opencode" && connections.supportsConnectionRoutes === true && conn.api.models.includes(rawModel)) {
                const encoded = encodeConnectionRoute({
                  harness: provider,
                  id: conn.api.id,
                  model: rawModel,
                  revision: conn.keyVersion,
                });
                addOption({
                  id: conn.id,
                  groupId: source.id,
                  groupLabel: source.label,
                  label: conn.api.name || conn.label || source.label,
                  streamerLabel: source.label,
                  starredKey,
                  isCurrent: isCurr || presetId === encoded,
                  action: {
                    kind: "update_connection",
                    args: { modelId: rawModel, presetId: encoded },
                  },
                });
              }
            }
          }
        }
      }
    }

    return list;
  }, [
    allowConnectionSwitch,
    availability.blockedReason,
    canSwitchAccountApi,
    canUpdateSessionApi,
    computerAway,
    connectionKeyVersion,
    connections,
    credentialId,
    current,
    keyed,
    modelId,
    multi,
    openCodeSelection,
    presetId,
    provider,
    providerConnectionStatus?.accountEmail,
    streamerMode,
    targets,
    usage,
  ]);

  if (!model) return null;

  const hasAlternativeOption = switchOptions.some((option) => !option.isCurrent);
  const canWakeToLoadAccounts = computerAway
    && !keyed
    && Boolean(multi)
    && allowConnectionSwitch
    && canSwitchAccountApi
    && instances === null
    && availability.canWake
    && !availability.blockedReason;
  const canOpenSwitcher = (hasAlternativeOption || Boolean(effectivePendingSwitch && switchOptions.length > 0))
    && !availability.blockedReason;

  const pendingDisplay = effectivePendingSwitch
    ? {
      label: streamerMode ? "Queued switch" : effectivePendingSwitch.label,
      starredKey: effectivePendingSwitch.maskedTail
        ? formatStarredKey(effectivePendingSwitch.maskedTail, streamerMode)
        : null,
    }
    : null;

  const row = (
    <>
      <span className="flex shrink-0 items-center opacity-80" aria-hidden>
        <ProviderLogo family={model.family} size={13} />
      </span>
      <span
        className="min-w-0 truncate text-fg/65"
        data-streamer-private={model.primarySensitive ? "" : undefined}
      >
        {model.primary}
      </span>
      {model.starredKey ? (
        <span
          data-testid="chat-account-starred-key"
          data-streamer-private=""
          className="inline-flex shrink-0 items-center gap-1 rounded bg-fg/[0.06] px-1.5 py-px font-mono text-[10px] leading-4 tracking-[0.03em] text-fg/55 tabular-nums"
        >
          <Key size={9} weight="bold" className="opacity-65" aria-hidden />
          {model.starredKey}
        </span>
      ) : null}
      {wakingAccount ? (
        <span className="ml-auto shrink-0 text-fg/45">{availability.wakingLabel}</span>
      ) : null}
    </>
  );

  const pendingBar = pendingDisplay ? (
    <div
      data-testid="chat-account-pending-switch"
      className="flex min-w-0 items-center gap-1.5 px-4 pb-1.5 -mt-0.5 font-sans text-[10px] leading-3.5 text-amber-300/85"
    >
      <ArrowRight size={10} weight="bold" className="shrink-0 opacity-75" aria-hidden />
      <span className="shrink-0 text-fg/45">Next turn</span>
      <span className="min-w-0 truncate font-medium" data-streamer-private="">
        {pendingDisplay.label}
      </span>
      {pendingDisplay.starredKey ? (
        <span
          data-streamer-private=""
          className="shrink-0 rounded bg-fg/[0.06] px-1 py-px font-mono text-[9.5px] text-fg/55 tabular-nums"
        >
          {pendingDisplay.starredKey}
        </span>
      ) : null}
    </div>
  ) : null;

  const rowClass = "flex h-[30px] w-full min-w-0 items-center gap-2 px-4 font-sans text-[11px] leading-4";

  if (!canOpenSwitcher && !canWakeToLoadAccounts) {
    return (
      <div data-testid="chat-account-note-wrap" className="flex flex-col">
        <div data-testid="chat-account-note" className={rowClass} title={model.detail}>
          {row}
        </div>
        {pendingBar}
      </div>
    );
  }

  if (canWakeToLoadAccounts && !canOpenSwitcher) {
    return (
      <div data-testid="chat-account-note-wrap" className="flex flex-col">
        <button
          type="button"
          data-testid="chat-account-note"
          disabled={wakingAccount}
          onClick={() => {
            const stamp = accountReadStamp();
            void availability.runOnAwakeComputer("account", async ({ livePin, isCurrent }) => {
              const targetPin = livePin ?? runtimePin;
              if (multi && window.ade?.providerInstances?.list) {
                const list = await window.ade.providerInstances.list({ provider: multi }, targetPin);
                if (list && isCurrent() && isAccountReadCurrent(stamp)) {
                  readCache.set(`accounts|${pinScopeKey(targetPin)}|${multi}`, list);
                  setWokenRegistry({ epoch: accountEpoch, sessionId, pin: targetPin, instances: list });
                  if (switchTargets(list, multi, boundInstanceId).length > 0) {
                    setOpen(true);
                  }
                }
              }
            }, { itemId: "load", errorTitle: availability.isMac ? "Couldn't start" : "Couldn't wake" });
          }}
          className={cn(
            rowClass,
            "group cursor-pointer text-left outline-none transition-colors hover:bg-fg/[0.03] focus-visible:bg-fg/[0.05] disabled:cursor-default disabled:opacity-60",
          )}
          title={`${model.detail}\n${availability.isMac ? "Start computer to switch accounts." : "Wake computer to switch accounts."}`}
        >
          {row}
          {!wakingAccount ? (
            <CaretUpDown
              size={11}
              className="ml-auto shrink-0 text-fg/30 transition-colors group-hover:text-fg/60"
              aria-hidden
            />
          ) : null}
        </button>
        {pendingBar}
      </div>
    );
  }

  const onOpenChange = (next: boolean) => {
    if (pendingId || wakingAccount) return;
    setOpen(next);
    setError(null);
    // Usage numbers are this machine's; a chat on another machine shows none.
    if (next && runsOnTab && !computerAway) {
      window.ade?.usage?.getSnapshot().then(setUsage).catch(() => undefined);
    }
  };

  const canQueueMidTurn = subject === "chat";

  const selectOption = (option: ChatAccountSwitchOption) => {
    if (pendingId || wakingAccount) return;
    if (busy && !canQueueMidTurn) return;
    // Clicking the active option while nothing is queued is a no-op; when a switch IS queued, it cancels it.
    if (option.isCurrent && !effectivePendingSwitch) {
      setOpen(false);
      return;
    }
    setPendingId(option.id);
    setError(null);
    const runSwitch = async (pin: OpenProjectBinding | null) => {
      const action = option.action;
      if (action.kind === "switch_account") {
        const result = await withChatPin(pin, (chatPin) =>
          agentChatApi.switchAccount(
            {
              sessionId,
              instanceId: action.instanceId,
              ...(canQueueMidTurn ? { queueIfBusy: true } : {}),
            },
            chatPin,
          ),
        );
        if (!result.ok) {
          setError(result.message);
          return;
        }
        if (result.queued) {
          setOptimisticPending({
            sessionId,
            value: result.pendingAccountSwitch ?? { targetId: option.id, label: option.label },
          });
        } else {
          setOptimisticPending({ sessionId, value: null });
          onSwitched?.();
        }
        setOpen(false);
        return;
      }

      const updated = await withChatPin(pin, (chatPin) =>
        agentChatApi.updateSession(
          {
            sessionId,
            ...action.args,
            ...(canQueueMidTurn ? { queueIfBusy: true } : {}),
          },
          chatPin,
        ),
      ) as AgentChatUpdateSessionResult;
      if (updated.queued) {
        setOptimisticPending({
          sessionId,
          value: updated.pendingAccountSwitch ?? {
            targetId: option.id,
            label: option.label,
            ...(option.starredKey ? { maskedTail: option.starredKey } : {}),
          },
        });
      } else {
        setOptimisticPending({ sessionId, value: null });
        onSwitched?.();
      }
      setOpen(false);
    };

    const task = computerAway
      ? availability.runOnAwakeComputer("account", ({ livePin, isCurrent }) => {
          if (!isCurrent()) return;
          return runSwitch(livePin);
        }, { itemId: option.id, onError: setError })
      : runSwitch(activeSwitchPin);
    void task
      .catch((cause: unknown) => setError(extractError(cause)))
      .finally(() => setPendingId(null));
  };

  // Group options by source when >1 source group exists (e.g. Claude plans + Anthropic API, Google sign-in + Gemini API).
  const groups = (() => {
    const map = new Map<string, { id: string; label: string; items: ChatAccountSwitchOption[] }>();
    for (const option of switchOptions) {
      let group = map.get(option.groupId);
      if (!group) {
        group = { id: option.groupId, label: option.groupLabel, items: [] };
        map.set(option.groupId, group);
      }
      group.items.push(option);
    }
    return [...map.values()];
  })();
  const showGroupHeaders = groups.length > 1;

  const renderOptionRow = (option: ChatAccountSwitchOption) => {
    const isQueuedTarget = effectivePendingSwitch?.targetId === option.id
      || (effectivePendingSwitch?.targetId && option.id.endsWith(`:${effectivePendingSwitch.targetId}`));
    const displayLabel = streamerMode ? option.streamerLabel : option.label;
    let side: string | null = option.sideLabel ?? null;
    if (pendingId === option.id) side = wakingAccount ? availability.wakingLabel : (busy && canQueueMidTurn ? "Queueing…" : "Switching…");
    else if (isQueuedTarget) side = "Next turn";
    return (
      <>
        <span className="flex w-3.5 shrink-0 justify-center text-fg/70">
          {option.isCurrent ? <Check size={12} weight="bold" /> : isQueuedTarget ? <ArrowRight size={11} weight="bold" className="text-amber-300/90" /> : null}
        </span>
        <span
          className="min-w-0 flex-1 truncate"
          title={displayLabel}
          data-streamer-private={option.sensitive ? "" : undefined}
        >
          {displayLabel}
        </span>
        {option.starredKey ? (
          <span
            data-streamer-private=""
            className="shrink-0 rounded bg-fg/[0.06] px-1 py-px font-mono text-[9.5px] text-fg/55 tabular-nums"
          >
            {option.starredKey}
          </span>
        ) : null}
        {side ? (
          <span
            title={side}
            className={cn(
              "max-w-[45%] shrink-0 truncate tabular-nums",
              isQueuedTarget ? "text-amber-300/85" : "text-fg/45",
            )}
          >
            {side}
          </span>
        ) : null}
      </>
    );
  };

  return (
    <div data-testid="chat-account-note-wrap" className="flex flex-col">
      <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            data-testid="chat-account-note"
            className={cn(rowClass, "group cursor-pointer text-left outline-none transition-colors hover:bg-fg/[0.03] focus-visible:bg-fg/[0.05]")}
            title={model.detail}
          >
            {row}
            <CaretUpDown
              size={11}
              className="ml-auto shrink-0 text-fg/30 transition-colors group-hover:text-fg/60"
              aria-hidden
            />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            side="top"
            align="start"
            sideOffset={4}
            className={cn(MENU_CONTENT_CLASS, "min-w-[230px] max-w-[300px]")}
          >
            <div className={MENU_LABEL_CLASS}>Run this {subject} on</div>
            {groups.map((group, groupIndex) => (
              <div key={group.id}>
                {showGroupHeaders ? (
                  <div
                    className={cn(
                      "px-2 pb-0.5 text-[10px] font-medium text-fg/40",
                      groupIndex > 0 ? "mt-1 border-t border-fg/[0.06] pt-1.5" : "pt-0.5",
                    )}
                  >
                    {group.label}
                  </div>
                ) : null}
                {group.items.map((option) => (
                  <DropdownMenu.Item
                    key={option.id}
                    className={MENU_ITEM_CLASS}
                    disabled={(busy && !canQueueMidTurn) || (pendingId !== null && pendingId !== option.id)}
                    onSelect={(event) => {
                      event.preventDefault();
                      selectOption(option);
                    }}
                  >
                    {renderOptionRow(option)}
                  </DropdownMenu.Item>
                ))}
              </div>
            ))}
            {error ? (
              <Banner
                layout="inline"
                style={{ margin: "6px 4px 2px" }}
                model={{
                  id: "chat-account-switch-error",
                  tone: "error",
                  title: error,
                  report: { surface: "chat_account_switch" },
                  dismiss: { onDismiss: () => setError(null) },
                }}
              />
            ) : busy ? (
              <div className="px-2 pb-1 pt-1.5 text-[10.5px] leading-4 text-fg/45">
                {canQueueMidTurn
                  ? effectivePendingSwitch
                    ? "Queued for next turn. Pick current to cancel."
                    : "Applies when this turn finishes."
                  : "Wait for this turn to finish."}
              </div>
            ) : null}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {pendingBar}
    </div>
  );
}
