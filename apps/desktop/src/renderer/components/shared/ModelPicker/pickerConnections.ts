import { connectionModelOptions, consoleModelLabel, getModelNickname } from "../../../lib/connectionModelLabel";
import type { CloudKeyStatus } from "../../../lib/readCloudKeys";
import type { CloudModelCatalog } from "../../../../shared/accountCloudLaunches";
import { createDynamicOpenCodeModelDescriptor, decodeOpenCodeRegistryId, type ProviderFamily, type ModelDescriptor } from "../../../../shared/modelRegistry";
import { ADE_FREE_MODELS_SOURCE_ID, ADE_FREE_OPENCODE_PROVIDER_ID } from "../../../../shared/adeFreeModels";
import { isOpenCodeHouseProvider } from "../../../../shared/opencodeProviders";
import { freeModelEntry, freeModelSourceLabel } from "../../../../shared/freeModels";
import { matchesConsoleSource, openCodeConsoleModelSource, type ApiConnection } from "../../../../shared/apiConnections";
import { BRAND } from "../../../../shared/brand";
import type { PlanProvider } from "../../../../shared/providerPlans";
import {
  CONNECTION_HARNESSES,
  isConnectionEnabled,
  parseOpenCodeSelection,
  preferredConnection,
  type ConnectionHarness,
  type ConnectionId,
  type ConnectionPreferences,
  type ConnectionSelection,
} from "../../../../shared/connectionPreferences";
import { connectionSourceId, connectionSourceLabel, directConnectionReason } from "../../../../shared/connectionCompatibility";
import { encodeConnectionRoute } from "../../../../shared/connectionRoute";
import { sameNativeKey, type NativeKeySource } from "../../../../shared/nativeKeyLink";
import type { ApiKeyConnectTarget, NativeKeyProvider } from "../../../../shared/types/apiCredentials";
import { DEFAULT_API_CREDENTIAL_ID, nativeKeyProvider } from "../../../../shared/types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine } from "../../../../shared/whereScope";

/**
 * The payers a model picker can offer under each harness.
 *
 * Pure: no IPC and no React. The host reads the accounts, the keys and the
 * preferences; `buildPickerConnections` turns them into source tabs. A tab, a
 * key selector and a search result only ever change what the list shows. The one
 * thing that changes a payer is a press on a model row, and the row names it.
 */

export type PickerBlockKind = "off" | "rejected" | "machine" | "mode" | "missing" | "checking" | "unsupported";

/** Why a connection cannot start a chat here. Its tab stays visible, dimmed and clickable. */
export type PickerBlock = {
  kind: PickerBlockKind;
  reason: string;
  /** The label of the button that fixes it. No button without one. */
  actionLabel?: string;
  retryMachineMetadata?: boolean;
};

export type PickerConnection = {
  id: ConnectionId;
  harness: ConnectionHarness;
  source: string;
  sourceLabel: string;
  kind: "account" | "key" | "api";
  /** The account's email or the key's own name. Never used as an identity. */
  label: string;
  /** Plan, or the last characters of the key. */
  detail?: string;
  /** A replaced key changes this. The host refuses a selection with an old one. */
  keyVersion?: string;
  isDefaultAccount?: boolean;
  /** A running chat can keep a disabled payer. A new subagent cannot. */
  disabledForNewChats?: boolean;
  /** The key can be picked explicitly but cannot pay automatically on Cloud. */
  manualOnly?: boolean;
  /** The account exists here, but its login is gone. Undefined: use the provider's own status. */
  needsSignIn?: boolean;
  blocked: PickerBlock | null;
  /** Set for `kind: "api"` only. */
  api?: ApiConnection;
};

export type PickerSource = {
  id: string;
  label: string;
  kind: PickerConnection["kind"];
  /** Empty for a native sign-in whose accounts the host has not read: a pick then names no connection. */
  connections: readonly PickerConnection[];
  /** Used only when `connections` is empty. */
  blocked: PickerBlock | null;
};

export type PickerHarness = {
  harness: ConnectionHarness;
  sources: readonly PickerSource[];
  /** The source and connection a new chat on this target starts with, if the person chose one. */
  defaultSelection?: ConnectionSelection;
  /** The saved choice of each source tab, by source id. */
  preferred?: Readonly<Record<string, ConnectionSelection>>;
  /** OpenCode only: the paid plans with no Console key. A new chat there needs one, so their models are held. */
  missingPlans?: readonly PickerSource[];
  /** The agent's own API key, when the account has none. Its tab is left out unless a choice still names it. */
  addKey?: { provider: Exclude<NativeKeyProvider, "copilot">; label: string };
};

/** One OpenCode Console key can pay for either plan. They bill apart, so they never share a tab. */
export const CONSOLE_PLAN_LABELS = { opencode: "Zen pay-as-you-go", "opencode-go": "Go" } as const;
export type ConsolePlan = keyof typeof CONSOLE_PLAN_LABELS;
const CONSOLE_PLANS = Object.keys(CONSOLE_PLAN_LABELS) as ConsolePlan[];

/** `ModelPicker`'s `connections` prop. Omit it and the picker is unchanged. */
export type ModelPickerConnections = {
  /** Account machine key, or `__ade_cloud__`. Changing it drops every choice made in an open picker. */
  machineKey: string;
  harnesses: Partial<Record<ConnectionHarness, PickerHarness>>;
  /** Paid plan inventory for fresh picks only. Never replaces a key's saved model list. */
  consoleModels?: readonly ModelDescriptor[];
  /** Account `/cloud/models` listing status for OpenCode Console (Zen/Go) plans. */
  consoleCatalog?: { status: "loading" } | { status: "error"; reason: string; retry: () => void };
  /** What this draft or chat pays with now. Null: nothing explicit. */
  active: PickerActiveConnection | null;
  /** The chat already runs, so it keeps what pays for it now. */
  existingChat?: boolean;
  loading?: boolean;
  error?: string | null;
  /** Null until a live remote confirms whether it can launch a bound connection. */
  supportsConnectionRoutes?: boolean | null;
  /** Machine lists can fail independently of saved connections. Only retry those lists. */
  openCodeAccountBlock?: PickerBlock;
  machineRead?: { status: "pending" } | { status: "partial"; retry: () => void };
  /** Re-reads account machine metadata when `keptSeparate` could not be confirmed. */
  retryKeptSeparate?: () => void;
  /** Work supplies this only when it can open a draft or a handoff confirmation. */
  onOpenCloudCli?: (model: ModelDescriptor, target: CloudCliTarget) => void;
  /**
   * Opens the place that fixes a block. Without it, the button opens the
   * provider's Settings card for the picker's own computer. The picker closes first.
   */
  onFix?: (request: { harness: ConnectionHarness; source: string; id?: ConnectionId; kind: PickerBlockKind }) => void;
};

export type PickerActiveConnection = ConnectionSelection & { harness: ConnectionHarness };

/** A bare account tab can open sign-in for an existing chat, never select a payer for a draft. */
export type CloudCliTarget = { harness: "claude" | "codex"; source: string; id?: ConnectionId };

export function cloudCliTarget(
  picker: ModelPickerConnections,
  harness: ConnectionHarness,
  source: string,
  id?: ConnectionId,
): CloudCliTarget | null {
  if (picker.machineKey !== DAEX_CLOUD_WHERE_KEY || picker.loading || picker.error || picker.machineRead?.status === "pending"
    || (harness !== "codex" && harness !== "claude") || source !== NATIVE_SOURCES[harness].account?.id) return null;
  const tab = picker.harnesses[harness]?.sources.find(item => item.id === source);
  if (tab?.kind !== "account" || tab.blocked?.kind !== "mode") return null;
  if (id === undefined) {
    return picker.existingChat && !tab.connections.length ? { harness, source } : null;
  }
  const account = tab.connections.find(item => item.id === id);
  return account?.kind === "account" && account.harness === harness && account.source === source
    && account.blocked?.kind === "mode" && !account.disabledForNewChats && !account.keyVersion && /^account:\S+$/.test(id)
    ? { harness, source, id } : null;
}

/** Set on `ModelPickerSelection.connection` when a pick names its payer. */
export type ModelPickerConnectionPick = {
  harness: ConnectionHarness;
  source: string;
  id: ConnectionId;
  /** Native key version, or API connection revision, that the person saw. */
  keyVersion?: string;
};

export type PickerAccount = {
  /** `ProviderInstance.id`; `google` for Antigravity's sign-in. */
  id: string;
  /** OpenCode sign-ins pair a credential id with their local integration. */
  source?: string;
  sourceLabel?: string;
  label: string;
  detail?: string;
  isDefault?: boolean;
  signedIn?: boolean;
};

export type PickerNativeKey = {
  status: CloudKeyStatus;
  label?: string;
  maskedTail?: string | null;
  keyVersion?: string;
};

/** Whether the target personal computer is marked "Keep this computer separate". */
export type PickerKeptSeparateState = boolean | "loading" | "unknown";

export type PickerConnectionInputs = {
  machineKey: string;
  /** Personal computers only. DAEX Cloud is never kept separate. */
  keptSeparate?: PickerKeptSeparateState;
  /** Retries reading account machine metadata when `keptSeparate` is unknown. */
  retryKeptSeparate?: () => void;
  /** A live remote reports null until its current handshake finishes. */
  supportsConnectionRoutes?: boolean | null;
  mode: "chat" | "cli";
  /** The providers whose subscription runs in Chat on DAEX Cloud (`useProviderPlans`). One left out: CLI only. */
  plansInChat?: readonly PlanProvider[];
  preferences: ConnectionPreferences;
  connections: readonly ApiConnection[];
  /** Backing scopes for `nativeKeyRef` links from the account list. */
  nativeKeySources?: readonly NativeKeySource[];
  /** An absent harness means its accounts are not read yet, not that it has none. */
  accounts: Partial<Record<ConnectionHarness, readonly PickerAccount[]>>;
  /** The one saved key of each provider as this target sees it. Absent: not read yet. */
  nativeKeys: Partial<Record<NativeKeyProvider, PickerNativeKey>>;
  active?: PickerActiveConnection | null;
  /** The chat already runs. On/off covers new chats only, so its own connection is never "off". */
  existingChat?: boolean;
  /**
   * The computer is not known yet, but it will be. Every source is held with
   * that reason, so no pick can name another computer's account or key. Not for
   * a person who is signed out: pass no `connections` then.
   */
  waiting?: boolean;
  loading?: boolean;
  error?: string | null;
  onFix?: ModelPickerConnections["onFix"];
};

const HARNESS_LABELS: Record<ConnectionHarness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  copilot: "Copilot",
  opencode: "OpenCode",
};

type NativeSource = {
  account: { id: string; label: string; plan: string } | null;
  key: { id: Exclude<NativeKeyProvider, "copilot">; label: string } | null;
};

/** OpenCode's own sign-ins, Zen and Go keep their catalog tabs, so they have no entry here. */
const NATIVE_SOURCES: Record<ConnectionHarness, NativeSource> = {
  claude: { account: { id: "claude", label: "Claude", plan: "Claude plans" }, key: { id: "anthropic", label: "Anthropic API" } },
  codex: { account: { id: "chatgpt", label: "ChatGPT", plan: "ChatGPT plans" }, key: { id: "openai", label: "OpenAI API" } },
  antigravity: { account: { id: "google", label: "Google", plan: "Google sign-in" }, key: { id: "antigravity-gemini", label: "Gemini API" } },
  copilot: { account: { id: "github", label: "GitHub", plan: "GitHub sign-in" }, key: null },
  opencode: { account: null, key: null },
};

const FAMILY_BY_HARNESS: Record<ConnectionHarness, ProviderFamily> = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "antigravity",
  copilot: "github-copilot",
  opencode: "opencode",
};

export function connectionHarnessFamily(harness: ConnectionHarness): ProviderFamily {
  return FAMILY_BY_HARNESS[harness];
}

export function connectionHarnessForFamily(family: ProviderFamily | null | undefined): ConnectionHarness | null {
  return CONNECTION_HARNESSES.find((harness) => FAMILY_BY_HARNESS[harness] === family) ?? null;
}

export function connectionHarnessLabel(harness: ConnectionHarness): string {
  return HARNESS_LABELS[harness];
}

/**
 * The API keys sheet that fixes a block: the OpenCode Console key, or the
 * agent's own key. Null: the provider's Settings card (on/off lives there).
 */
export function apiKeyFixTarget(harness: ConnectionHarness, source: string, kind: PickerBlockKind, id?: ConnectionId): ApiKeyConnectTarget | null {
  if (kind === "off") return null;
  if (harness === "opencode") return !id && kind === "missing" && (source === "opencode" || source === "opencode-go") ? "opencode" : null;
  const key = NATIVE_SOURCES[harness].key;
  return key && source === key.id && (!id || id === `key:${key.id}:${DEFAULT_API_CREDENTIAL_ID}`) ? key.id : null;
}

/** The Settings card where the person can fix a block. */
export function connectionSettingsEntry(harness: ConnectionHarness): string {
  return `agents.provider.${harness}`;
}

function tailText(tail: string): string {
  // Normalize older masked suffixes without displaying an unexpected value.
  const suffix = tail.length === 4 ? tail : tail.replace(/^(?:••••|\*{4}|…|\.{3})/u, "");
  return suffix !== "••••" && /^\S{4}$/u.test(suffix) ? `••••${suffix}` : "••••";
}

function accountBlock(harness: ConnectionHarness, cloud: boolean, mode: "chat" | "cli", plansInChat: readonly PlanProvider[] = []): PickerBlock | null {
  if (!cloud || plansInChat.some((provider) => provider === harness)) return null;
  if (mode === "chat" && (harness === "claude" || harness === "codex")) {
    const plan = NATIVE_SOURCES[harness].account!.plan;
    return { kind: "mode", reason: `${plan} are CLI-only on ${BRAND.CLOUD_NAME}. Chat needs an API key.` };
  }
  return null;
}

export const ADD_API_KEY_LABEL = "Add API key";

/** "Anthropic API" → "Anthropic": how a button names the provider of a key. */
function keyProviderName(label: string): string {
  return label.replace(/ API$/, "");
}

function keyBlock(key: PickerNativeKey | undefined, label: string, cloud: boolean): PickerBlock | null {
  const here = cloud ? `on ${BRAND.CLOUD_NAME}` : "on this computer";
  const check = `Check ${keyProviderName(label)} key`;
  switch (key?.status) {
    case "saved":
    case "manual":
      return key.keyVersion ? null : {
        kind: "unsupported",
        reason: `This computer can’t confirm the version of this ${label} key. Update ${BRAND.NAME} and save the key again.`,
        actionLabel: check,
      };
    case "rejected":
      return { kind: "rejected", reason: `${label} key rejected.`, actionLabel: check };
    case "elsewhere":
      return { kind: "machine", reason: `This ${label} key isn’t available ${here}.`, actionLabel: cloud ? `Allow on ${BRAND.CLOUD_NAME}` : "Allow on this computer" };
    case "absent":
      return { kind: "missing", reason: `No ${label} key is saved.`, actionLabel: ADD_API_KEY_LABEL };
    case "unknown":
      return { kind: "checking", reason: `Couldn’t check the ${label} key.`, actionLabel: "Open settings" };
    default:
      return { kind: "checking", reason: `Checking for a saved ${label} key…` };
  }
}

function machineScopeBlock(
  row: ApiConnection,
  machineKey: string,
  cloud: boolean,
  keptSeparate: PickerKeptSeparateState | undefined,
  canRetryKeptSeparate: boolean,
  nativeKeySources: readonly NativeKeySource[] | undefined,
): PickerBlock | null {
  const sourceWhere = row.nativeKeyRef && nativeKeySources !== undefined
    ? nativeKeySources.find((entry) => sameNativeKey(entry.nativeKeyRef, row.nativeKeyRef))?.where ?? null
    : undefined;
  const allowed = (separate: boolean): boolean => {
    if (!whereAllowsMachine(row.where, machineKey, cloud, separate)) return false;
    if (sourceWhere === undefined) return true;
    return sourceWhere !== null && whereAllowsMachine(sourceWhere, machineKey, cloud, separate);
  };
  if (!allowed(false)) {
    return {
      kind: "machine",
      reason: `${row.name} isn’t available ${cloud ? `on ${BRAND.CLOUD_NAME}` : "on this computer"}.`,
      actionLabel: "Open settings",
    };
  }
  if (cloud) return null;
  if (allowed(true)) return null;
  if (keptSeparate === true) {
    return {
      kind: "machine",
      reason: `${row.name} isn’t available on this computer.`,
      actionLabel: "Open settings",
    };
  }
  if (keptSeparate === "loading") {
    return { kind: "checking", reason: "Checking whether this computer is kept separate…" };
  }
  if (keptSeparate === "unknown") {
    return {
      kind: "checking",
      reason: "Couldn’t confirm whether this computer is kept separate.",
      actionLabel: canRetryKeptSeparate ? "Try again" : "Open settings",
      retryMachineMetadata: canRetryKeptSeparate,
    };
  }
  return null;
}

export function buildPickerConnections(input: PickerConnectionInputs): ModelPickerConnections {
  const { machineKey, mode, preferences, connections, accounts, nativeKeys, active = null, existingChat = false } = input;
  const cloud = machineKey === DAEX_CLOUD_WHERE_KEY;
  const harnesses: ModelPickerConnections["harnesses"] = {};
  const waiting: PickerBlock | null = input.waiting
    ? { kind: "checking", reason: "Checking which accounts and keys this chat can use…" }
    : null;
  const routeBlock: PickerBlock | null = input.supportsConnectionRoutes === false
    ? { kind: "unsupported", reason: `Update ${BRAND.NAME} on this computer to use this account or key.` }
    : input.supportsConnectionRoutes === null
      ? { kind: "checking", reason: "Checking which connections this computer supports…" }
      : null;

  for (const harness of CONNECTION_HARNESSES) {
    const target = { machineKey, harness };
    const native = NATIVE_SOURCES[harness];
    const newChatState = (id: ConnectionId) => isConnectionEnabled(preferences, target, id) ? {} : { disabledForNewChats: true };
    const offBlock = (id: ConnectionId, label: string, version?: string, plan?: string): PickerBlock | null => {
      if (isConnectionEnabled(preferences, target, id)) return null;
      // One Console key can pay for both Zen and Go. Continuing a chat
      // cannot enable the other plan or a replacement of a disabled key.
      if (existingChat && active?.harness === harness && active.id === id
        && (!plan || active.source === plan)
        && (id.startsWith("account:") || (version && active.keyVersion === version))) return null;
      return {
        kind: "off",
        reason: `${label} is off for new ${HARNESS_LABELS[harness]} chats ${cloud ? `on ${BRAND.CLOUD_NAME}` : "on this computer"}. Chats that use it keep running.`,
        actionLabel: "Turn on in Settings",
      };
    };
    const sources: PickerSource[] = [];

    if (harness === "opencode" && !cloud) {
      for (const account of accounts.opencode ?? []) {
        const { source } = account;
        const id: ConnectionId = `account:${account.id}`;
        if (!source || isOpenCodeHouseProvider(source.toLowerCase()) || source === ADE_FREE_OPENCODE_PROVIDER_ID
          || source.startsWith("daex-") || !parseOpenCodeSelection({ source, id })) continue;
        const sourceLabel = account.sourceLabel || source;
        const blocked = waiting ?? routeBlock ?? offBlock(id, account.label, undefined, source)
          ?? (account.signedIn === false ? { kind: "missing" as const, reason: account.isDefault === false ? "Switch to this account in OpenCode Settings." : `Sign in to ${sourceLabel} in OpenCode settings.`, actionLabel: "Open settings" } : null);
        const entry: PickerConnection = {
          ...newChatState(id), id, harness, source, sourceLabel, kind: "account", label: account.label, blocked,
          ...(account.detail ? { detail: account.detail } : {}),
          ...(account.isDefault ? { isDefaultAccount: true } : {}),
          ...(account.signedIn === false ? { needsSignIn: true } : {}),
        };
        const tab = sources.find(item => item.id === source);
        if (!tab) sources.push({ id: source, label: sourceLabel, kind: "account", blocked: null, connections: [entry] });
        else if (!tab.connections.some(item => item.id === id)) tab.connections = [...tab.connections, entry];
      }
    }

    if (native.account) {
      const { id: source, label: sourceLabel } = native.account;
      const targetBlock = waiting ?? accountBlock(harness, cloud, mode, input.plansInChat);
      sources.push({
        id: source,
        label: sourceLabel,
        kind: "account",
        blocked: targetBlock,
        connections: (accounts[harness] ?? []).map((account) => {
          const id: ConnectionId = `account:${account.id}`;
          return {
            ...newChatState(id), id, harness, source, sourceLabel, kind: "account" as const,
            label: account.label,
            ...(account.detail ? { detail: account.detail } : {}),
            ...(account.isDefault ? { isDefaultAccount: true } : {}),
            ...(account.signedIn === false ? { needsSignIn: true } : {}),
            blocked: targetBlock ?? (existingChat && (active?.harness !== harness || active.id !== id) ? routeBlock : null)
              ?? offBlock(id, account.label)
              ?? (account.signedIn === false ? {
                kind: "missing",
                reason: `${account.label} is signed out here. Sign in again or choose another account.`,
                actionLabel: "Sign in",
              } : null),
          };
        }),
      });
    }

    if (native.key) {
      const { id: source, label: sourceLabel } = native.key;
      const key = nativeKeys[source];
      const id: ConnectionId = `key:${source}:${DEFAULT_API_CREDENTIAL_ID}`;
      sources.push({
        id: source,
        label: sourceLabel,
        kind: "key",
        blocked: null,
        connections: [{
          ...newChatState(id), id, harness, source, sourceLabel, kind: "key",
          label: key?.label?.trim() || `${sourceLabel} key`,
          ...(key?.maskedTail ? { detail: tailText(key.maskedTail) } : {}),
          ...(key?.keyVersion ? { keyVersion: key.keyVersion } : {}),
          ...(cloud && key?.status === "manual" ? { manualOnly: true } : {}),
          // Older Cloud hosts already understand per-chat native key consent.
          blocked: waiting ?? (cloud && mode === "chat" && !existingChat ? null : routeBlock)
            ?? keyBlock(key, sourceLabel, cloud) ?? offBlock(id, `Your ${sourceLabel} key`, key?.keyVersion),
        }],
      });
    }

    for (const row of connections) {
      // Absent means a connection from before harnesses: OpenCode only.
      if (!(row.harnesses ?? ["opencode"]).includes(harness)) continue;
      // The agent's own key has its own row and its own billing choice.
      if (row.nativeKeyRef && row.nativeKeyRef.provider === nativeKeyProvider(harness)) continue;
      // One Console key may fund two plans. Keep their model lists separate
      // even when the provider uses the same raw model name for both.
      const plans = row.openCodeConsole ? CONSOLE_PLANS
        .filter(plan => harness === "opencode" && row.models.some(model => openCodeConsoleModelSource(model) === plan))
        : [connectionSourceId(row)];
      for (const source of plans) {
        const sourceLabel = row.openCodeConsole ? CONSOLE_PLAN_LABELS[source as ConsolePlan] : connectionSourceLabel(row);
        const id: ConnectionId = `api:${row.id}`;
        const unsupported = directConnectionReason(row, harness, mode);
        // The saved key behind a link was replaced or removed. "missing" would hide the row next to another key.
        const staleLink = row.nativeKeyRef && row.where.mode === "only" && row.where.machines.length === 0;
        const consoleCheck: PickerBlock | null = row.openCodeConsole && (input.loading || input.error)
          ? { kind: "checking", reason: input.error ? "Couldn’t check your saved keys." : "Checking your saved keys…" }
          : null;
        const whereBlock = machineScopeBlock(
          row, machineKey, cloud, input.keptSeparate, Boolean(input.retryKeptSeparate), input.nativeKeySources,
        );
        const blocked: PickerBlock | null = waiting ?? routeBlock ?? consoleCheck ?? (staleLink
          ? { kind: "rejected", reason: `The saved key behind ${row.name} changed or was removed. Remove this link in Settings, then add it again.`, actionLabel: "Open settings" }
          : whereBlock?.kind === "machine"
          ? whereBlock
          : unsupported
            ? { kind: "unsupported", reason: unsupported }
            : whereBlock ?? offBlock(id, row.name, row.revision, row.openCodeConsole ? source : undefined));
        const connection: PickerConnection = {
          ...newChatState(id), id, harness, source, sourceLabel, kind: "api",
          label: row.name,
          ...(row.keyTail && !row.nativeKeyRef ? { detail: tailText(row.keyTail) } : {}),
          ...(row.revision ? { keyVersion: row.revision } : {}),
          blocked,
          api: row,
        };
        const at = sources.findIndex((entry) => entry.id === source && entry.kind !== "account");
        const existing = sources[at];
        // A second key from the native provider (another OpenAI key) joins that tab's key selector.
        if (existing) sources[at] = { ...existing, connections: [...existing.connections, connection] };
        else sources.push({ id: source, label: sourceLabel, kind: "api", blocked: null, connections: [connection] });
      }
    }

    const defaultSelection = preferredConnection(preferences, target);
    const activeForHarness = active?.harness === harness ? active : null;
    const removedEntry = (
      id: ConnectionId,
      sourceId: string,
      sourceLabel: string,
      kind: PickerConnection["kind"],
      sourceBlock: PickerBlock | null,
    ): PickerConnection => {
      const noun = id.startsWith("account:") ? "account" : "key";
      return {
        id, harness, source: sourceId, sourceLabel, kind,
        label: `Removed ${noun}`,
        blocked: sourceBlock ?? {
          kind: "missing",
          reason: `The ${noun} you chose for ${sourceLabel} is no longer here. Choose another one.`,
          actionLabel: "Open settings",
        },
      };
    };
    const preferred: Record<string, ConnectionSelection> = {};
    // The account read says there is no key. Not an unread one: that stays as "Checking…".
    const addKey = native.key && !waiting && !input.loading && !input.error
      && nativeKeys[native.key.id]?.status === "absent" ? native.key : null;
    const listed = sources.flatMap((source): PickerSource[] => {
      const matchSource = (choice: ConnectionSelection | null | undefined) =>
        choice && choice.source === source.id && (source.kind === "account") === choice.id.startsWith("account:") ? choice : undefined;
      const saved = matchSource(preferredConnection(preferences, target, source.id));
      const pinnedDefault = matchSource(defaultSelection);
      const pinnedActive = matchSource(activeForHarness);
      const pinnedIds = new Set<ConnectionId>();
      if (pinnedActive) pinnedIds.add(pinnedActive.id);
      if (saved) pinnedIds.add(saved.id);
      if (pinnedDefault) pinnedIds.add(pinnedDefault.id);
      // Keep a missing native key visible if it was the saved, default, or active
      // choice. Otherwise another key on its tab could appear selected.
      // A signed-out account still exists and must keep its sign-in action.
      const others = source.connections.filter((entry) =>
        entry.kind !== "key" || entry.blocked?.kind !== "missing" || pinnedIds.has(entry.id));
      const kept = others.length > 0 ? others : source.connections;
      // No key and no choice names it: an empty tab says nothing that "Add API key" doesn't.
      // A key a chat, the default or a saved choice still names keeps its tab and its reason.
      if (addKey && source.kind === "key" && source.id === addKey.id && pinnedIds.size === 0
        && kept.every((entry) => entry.kind === "key" && !pinnedIds.has(entry.id))) return [];
      if (saved ?? pinnedDefault) preferred[source.id] = (saved ?? pinnedDefault)!;
      const unread = waiting || input.loading || input.error || (source.kind === "account" && !accounts[harness]);
      if (unread || pinnedIds.size === 0) return [{ ...source, connections: kept }];
      // A saved, default, or active choice is gone. Show that, so the tab does not open on another payer without a word.
      const missing: PickerConnection[] = [];
      for (const id of pinnedIds) {
        if (!kept.some((entry) => entry.id === id)) {
          missing.push(removedEntry(id, source.id, source.label, source.kind, source.blocked));
        }
      }
      return [missing.length > 0 ? { ...source, connections: [...kept, ...missing] } : { ...source, connections: kept }];
    });
    const consolePlanIds = new Set<string>(CONSOLE_PLANS);
    for (const pinned of [activeForHarness, defaultSelection]) {
      if (!pinned) continue;
      const isAccount = pinned.id.startsWith("account:");
      const unread = waiting || input.loading || input.error || (isAccount && !accounts[harness]);
      if (unread) continue;
      // Console plans without any key already get their own `missingPlans` tab.
      if (harness === "opencode" && !isAccount && consolePlanIds.has(pinned.source)) continue;
      // Cloud does not run local OpenCode accounts.
      if (harness === "opencode" && isAccount && cloud) continue;
      const alreadyListed = listed.some((source) =>
        (source.kind === "account") === isAccount
        && (source.id === pinned.source
          || (pinned.source.startsWith("custom:") && source.connections.some((entry) => entry.id === pinned.id))),
      );
      if (alreadyListed) continue;
      const kind: PickerConnection["kind"] = isAccount ? "account" : pinned.id.startsWith("key:") ? "key" : "api";
      const label = pinned.source.startsWith("custom:") ? (isAccount ? "Removed account" : "Removed key") : pinned.source;
      listed.push({
        id: pinned.source,
        label,
        kind,
        blocked: null,
        connections: [removedEntry(pinned.id, pinned.source, label, kind, waiting)],
      });
    }
    const missingPlans = harness === "opencode"
      ? CONSOLE_PLANS.filter((plan) => !listed.some((source) => source.id === plan)).map((plan): PickerSource => {
        const label = CONSOLE_PLAN_LABELS[plan];
        return {
          id: plan, label, kind: "api", connections: [],
          blocked: waiting ?? (input.loading
            ? { kind: "checking", reason: "Checking your saved keys…" }
            : input.error
              ? { kind: "checking", reason: "Couldn’t check your saved keys.", actionLabel: "Open settings" }
              : { kind: "missing", reason: `New chats on ${label} need an OpenCode Console key.`, actionLabel: ADD_API_KEY_LABEL }),
        };
      })
      : [];
    harnesses[harness] = {
      harness, sources: listed, preferred, ...(defaultSelection ? { defaultSelection } : {}),
      ...(missingPlans.length > 0 ? { missingPlans } : {}),
      ...(addKey ? { addKey: { provider: addKey.id, label: addKey.label } } : {}),
    };
  }

  return {
    machineKey, harnesses, active,
    ...(input.supportsConnectionRoutes !== undefined ? { supportsConnectionRoutes: input.supportsConnectionRoutes } : {}),
    ...(existingChat ? { existingChat } : {}),
    ...(input.loading ? { loading: true } : {}),
    ...(input.error ? { error: input.error } : {}),
    ...(input.retryKeptSeparate ? { retryKeptSeparate: input.retryKeptSeparate } : {}),
    ...(input.onFix ? { onFix: input.onFix } : {}),
  };
}

/** Returns `picker.retryKeptSeparate` only when `choice` is blocked by an unconfirmed `keptSeparate` check matching `reason`. */
export function pickerConnectionRetryKeptSeparate(
  picker: ModelPickerConnections | undefined,
  choice: Pick<PickerActiveConnection, "harness" | "source" | "id"> | null | undefined,
  reason: string | null | undefined,
): (() => void) | undefined {
  if (!picker?.retryKeptSeparate || !choice || !reason) return undefined;
  const sources = picker.harnesses[choice.harness]?.sources;
  const source = sources?.find((item) => item.id === choice.source);
  const block = source?.connections.find((row) => row.id === choice.id)?.blocked;
  return block?.retryMachineMetadata && block.reason === reason ? picker.retryKeptSeparate : undefined;
}

/** Nothing in the source can start a chat, so its tab is dimmed. */
export function pickerSourceIsBlocked(source: PickerSource): boolean {
  if (source.connections.length === 0) return source.blocked !== null;
  return source.connections.every((entry) => entry.blocked);
}

/** The key or revision in `active` is the one the connection has now. */
export function pickerActiveIsCurrent(active: PickerActiveConnection, connection: PickerConnection): boolean {
  if (active.harness !== connection.harness || active.source !== connection.source || active.id !== connection.id) return false;
  return connection.kind === "account" || Boolean(active.keyVersion && active.keyVersion === connection.keyVersion);
}

/**
 * The connection a source tab opens on. A saved choice stays selected when it
 * cannot run, so the tab explains it instead of moving to another payer.
 */
export function initialSourceConnection(
  source: PickerSource,
  options: { active: PickerActiveConnection | null; harness: ConnectionHarness; preferred?: ConnectionSelection },
): PickerConnection | null {
  const find = (id: ConnectionId | undefined) => source.connections.find((entry) => entry.id === id);
  return (options.active?.harness === options.harness && options.active.source === source.id ? find(options.active.id) : undefined)
    ?? find(options.preferred?.id)
    ?? source.connections.find((entry) => entry.isDefaultAccount)
    ?? source.connections.find((entry) => !entry.blocked)
    ?? source.connections[0]
    ?? null;
}

/** A catalog row plus the payer a press on it uses. */
export type PickerModelRow = ModelDescriptor & {
  pickerConnection?: PickerConnection;
  pickerRowKey?: string;
  /** Holds a row whose payer cannot be named yet (the accounts are not read). */
  pickerBlock?: PickerBlock | null;
};

export function pickerConnectionOf(model: ModelDescriptor): PickerConnection | undefined {
  return (model as PickerModelRow).pickerConnection;
}

/** The row's identity. Two payers of one model are two rows. */
export function pickerRowKey(model: ModelDescriptor): string {
  return (model as PickerModelRow).pickerRowKey ?? model.id;
}

/** The model ID the host gets, exactly as the provider spells it. */
export function pickerModelId(model: ModelDescriptor): string {
  const connection = pickerConnectionOf(model);
  return connection?.kind === "api" && connection.harness !== "opencode" ? model.providerModelId : model.id;
}

/** Google sign-in can expose other models in Antigravity. A Gemini key cannot run those. */
export function supportsPickerModel(connection: PickerConnection, model: ModelDescriptor): boolean {
  return connection.kind !== "key" || connection.source !== "antigravity-gemini"
    || /^gemini-/i.test(model.providerModelId);
}

export function withPickerConnection(model: ModelDescriptor, connection: PickerConnection): PickerModelRow {
  return { ...model, pickerConnection: connection, pickerRowKey: `${connection.harness}|${connection.id}|${model.id}` };
}

/**
 * Rows for a saved API connection under a harness other than OpenCode, whose own
 * catalog lists it. A model that the provider does not list for this harness is
 * left out; a connection with no such list keeps every saved model. That is a
 * hint for the list only: the launch checks the model again.
 * `every` also gives those models, to name the one that a chat already runs.
 */
export function apiConnectionModelRows(connection: PickerConnection, options?: { every?: boolean }): PickerModelRow[] {
  const { api, harness } = connection;
  if (!api || harness === "opencode") return [];
  // A reason about the whole connection is its own notice: the rows then stay, dimmed.
  const perModel = !options?.every && directConnectionReason(api, harness, "chat") === null;
  const models = perModel ? api.models.filter((id) => directConnectionReason(api, harness, "chat", id) === null) : api.models;
  return connectionModelOptions(models, api.modelNicknames).map(({ value: id, label }) => {
    // Only what the connection states. A registry row with the same ID describes another provider's
    // limits and speeds, and an ID such as "copilot/x" must not pick up that harness's behavior.
    return withPickerConnection({
      // Not the raw ID: rules that read an ID (free models, Pi, newer versions) would take a paid
      // "opencode/…" or "pi/…" row for their own. `pickerModelId` gives the raw one back.
      id: `connection-model/${api.id}/${id}`,
      shortId: id,
      displayName: label,
      family: FAMILY_BY_HARNESS[harness],
      authTypes: ["api-key"],
      contextWindow: 0,
      maxOutputTokens: 0,
      capabilities: { tools: true, vision: false, reasoning: false, streaming: true },
      color: "#6B7280",
      providerRoute: "api-connection",
      providerModelId: id,
      isCliWrapped: false,
    }, connection);
  });
}

/** Only the account's current OpenCode listings describe what Zen and Go offer.
 * Build descriptors from that answer, without consulting prices or a machine's registry. */
export function listedConsoleModels(catalog: CloudModelCatalog | null): ModelDescriptor[] {
  const rows = new Map<string, ModelDescriptor>();
  for (const model of catalog?.providers.find(group => group.provider === "opencode")?.models ?? []) {
    if (model.free || rows.has(model.id) || !openCodeConsoleModelSource(model.id)) continue;
    const ids = decodeOpenCodeRegistryId(model.id);
    if (!ids) continue;
    rows.set(model.id, createDynamicOpenCodeModelDescriptor("", {
      ...ids, displayName: consoleModelLabel(model), reportedTiers: true,
      reasoningTiers: model.reasoningTiers, defaultReasoningEffort: model.defaultReasoningEffort ?? undefined,
    }));
  }
  return [...rows.values()];
}

/** The machine, registry, favorites and current selection can all still name delisted models. */
export function withConsoleInventory(models: readonly ModelDescriptor[], listed: readonly ModelDescriptor[]): ModelDescriptor[] {
  return [...models.filter(model => !openCodeConsoleModelSource(model.id)), ...listed];
}

/** A listed plan model on a specific saved key. Only picking the row can select the payer. */
export function withConsoleKey(model: ModelDescriptor, connection: PickerConnection): PickerModelRow {
  const nickname = getModelNickname(connection.api?.modelNicknames, model.id);
  const row = {
    ...model, displayName: nickname ?? consoleModelLabel(model),
    pickerConnection: connection, pickerRowKey: model.id, catalogRequiresConfiguration: false,
  };
  return row;
}

/** A fresh pick needs both the exact saved plan/model and a current listing. */
export function consoleModelRows(connection: PickerConnection, catalog: readonly ModelDescriptor[]): PickerModelRow[] {
  const { api, source } = connection;
  if (!api?.openCodeConsole || !matchesConsoleSource(api, connection.harness, source)) return [];
  const saved = new Set(api.models);
  return catalog.filter(model => saved.has(model.id) && openCodeConsoleModelSource(model.id) === source)
    .map(model => withConsoleKey(model, connection));
}

/**
 * The tab of a model that OpenCode's own services run: its free tier, DAEX Free
 * Models and the two paid plans. Null for a model of another provider.
 */
export function openCodeServiceGroup(model: ModelDescriptor): { key: string; label: string } | null {
  const free = freeModelEntry(model);
  if (free) {
    return free.source === ADE_FREE_MODELS_SOURCE_ID
      ? { key: OPENCODE_DAEX_FREE_TAB, label: freeModelSourceLabel(free.source) }
      : { key: OPENCODE_ZEN_FREE_TAB, label: "Zen Free" };
  }
  const plan = openCodeConsoleModelSource(model.id);
  return plan ? { key: `opencode-plan:${plan}`, label: CONSOLE_PLAN_LABELS[plan] } : null;
}

// Not the keys of the Free page: a tab that is open there must not decide the tab here.
export const OPENCODE_ZEN_FREE_TAB = "opencode-free:zen";
export const OPENCODE_DAEX_FREE_TAB = "opencode-free:daex";
const OPENCODE_TAB_ORDER = [OPENCODE_ZEN_FREE_TAB, OPENCODE_DAEX_FREE_TAB, "opencode", "opencode-go"];

/** Free tabs, the two plans, the providers connected in OpenCode, then the saved keys. */
export function orderOpenCodeTabs<T extends { key: string; source?: PickerSource }>(tabs: readonly T[]): T[] {
  const rank = (tab: T) => {
    const at = OPENCODE_TAB_ORDER.indexOf(tab.source?.id ?? tab.key.replace(/^opencode-plan:/, ""));
    return at >= 0 ? at : tab.source && tab.source.kind !== "account" ? OPENCODE_TAB_ORDER.length + 1 : OPENCODE_TAB_ORDER.length;
  };
  return [...tabs].sort((a, b) => rank(a) - rank(b));
}

/** Why this one model cannot run on its connection, or null. */
export function pickerRowBlock(model: ModelDescriptor, mode: "chat" | "cli"): PickerBlock | null {
  const held = (model as PickerModelRow).pickerBlock;
  if (held) return held;
  const connection = pickerConnectionOf(model);
  if (!connection) return null;
  if (connection.blocked) return connection.blocked;
  if (connection.api?.openCodeConsole) {
    const { api, harness, id, source, keyVersion } = connection;
    if (!matchesConsoleSource(api, harness, source) || openCodeConsoleModelSource(model.id) !== source
      || !api.models.includes(model.id) || id !== `api:${api.id}` || !api.keyTail
      || keyVersion !== api.revision || !parseOpenCodeSelection(connection)) {
      return { kind: "checking", reason: "Check this Console key and its models in Settings.", actionLabel: "Open settings" };
    }
  }
  if (!supportsPickerModel(connection, model)) {
    return { kind: "unsupported", reason: "Use Google sign-in for this model. Gemini API keys only work with Gemini models." };
  }
  if (!connection.api || connection.harness === "opencode") return null;
  const reason = directConnectionReason(connection.api, connection.harness, mode, pickerModelId(model));
  if (reason) return { kind: "unsupported", reason };
  if (!connection.api.revision) return { kind: "checking", reason: `Refresh ${connection.label} before you use it.` };
  return pickerConnectionSelection(model) ? null : { kind: "unsupported", reason: "This model cannot be used here. Choose another model." };
}

/** What a press on a row hands the host. Never a secret, and never a fallback payer. */
export function pickerConnectionSelection(model: ModelDescriptor): {
  connection: ModelPickerConnectionPick;
  credentialId?: string;
  presetId?: string;
} | null {
  const entry = pickerConnectionOf(model);
  if (!entry) return null;
  const connection: ModelPickerConnectionPick = {
    harness: entry.harness, source: entry.source, id: entry.id,
    ...(entry.keyVersion ? { keyVersion: entry.keyVersion } : {}),
  };
  if (entry.kind === "account") return { connection };
  if (entry.kind === "key") return { connection, credentialId: DEFAULT_API_CREDENTIAL_ID };
  if (entry.harness === "opencode") return { connection };
  if (!entry.api?.revision) return null;
  try {
    return {
      connection,
      presetId: encodeConnectionRoute({ harness: entry.harness, id: entry.api.id, revision: entry.api.revision, model: pickerModelId(model) }),
    };
  } catch {
    return null;
  }
}

/** Whether a row is the model and the payer that `value` and `active` name. */
export function pickerRowIsActive(model: ModelDescriptor, value: string, active: PickerActiveConnection | null): boolean {
  if (!value || pickerModelId(model) !== value) return false;
  const connection = pickerConnectionOf(model);
  if (connection) return active ? pickerActiveIsCurrent(active, connection) : connection.kind === "account";
  return !active || active.id.startsWith("account:") || FAMILY_BY_HARNESS[active.harness] !== model.family;
}

/**
 * The payer of a native model on a page that mixes providers (Favorites,
 * Recents): this chat's own, else the default for new chats, else the sign-in.
 * A saved API connection is never chosen here, because it has its own models.
 */
export function mixedPageConnection(view: PickerHarness, active: PickerActiveConnection | null): PickerConnection | null {
  const native = view.sources.flatMap((source) => source.connections).filter((entry) => entry.kind !== "api");
  const find = (id: ConnectionId | undefined) => native.find((entry) => entry.id === id);
  const own = active?.harness === view.harness ? find(active.id) : undefined;
  if (own) return own;
  const saved = find(view.defaultSelection?.id);
  if (saved) return saved;
  const signIn = view.sources.find((source) => source.kind === "account");
  return signIn
    ? initialSourceConnection(signIn, { active: null, harness: view.harness, preferred: view.preferred?.[signIn.id] })
    : null;
}

/** "OpenAI API", or "OpenRouter · Work" when the source has more than one key or account. */
export function pickerRouteLabel(view: PickerHarness | undefined, connection: PickerConnection): string {
  const source = view?.sources.find((entry) => entry.id === connection.source && entry.connections.some(item => item.id === connection.id));
  return (source?.connections.length ?? 0) > 1 && connection.label !== connection.sourceLabel
    ? `${connection.sourceLabel} · ${connection.label}`
    : connection.sourceLabel;
}

const ROW_BLOCK_LINES: Record<PickerBlockKind, string> = {
  off: "Off for new chats",
  rejected: "Key rejected",
  machine: "Not available here",
  mode: "Works in the CLI",
  missing: "No key or account",
  checking: "Not checked yet",
  unsupported: "Can’t run here",
};

/** The short form of a block for a row. The full reason is in the notice above the list. */
export function pickerRowBlockLine(block: PickerBlock, routeLabel: string | null, needsSignIn = false): string {
  const reason = block.kind === "missing" && needsSignIn ? "Signed out" : ROW_BLOCK_LINES[block.kind];
  return [routeLabel, reason].filter(Boolean).join(" · ");
}

/**
 * When the user picks a valid, unblocked account or key in `ConnectionSelector`,
 * check whether the currently selected model (`value`) is valid and unblocked
 * under `connection`. If so, return the target row and selection route so the
 * picker can commit immediately (without closing the popover).
 */
export function connectionSelectorModelTarget(args: {
  connection: PickerConnection;
  value: string;
  harnessLaunchMode: "chat" | "cli";
  rowsForConnection: readonly ModelDescriptor[];
  activePresetId?: string | null;
  activeConnectionId?: string | null;
  activeModelFamily?: ProviderFamily | null;
  targetFamily?: ProviderFamily | null;
}): {
  target: ModelDescriptor;
  route: NonNullable<ReturnType<typeof pickerConnectionSelection>>;
} | null {
  const {
    connection,
    value,
    harnessLaunchMode,
    rowsForConnection,
    activePresetId,
    activeConnectionId,
    activeModelFamily,
    targetFamily,
  } = args;
  if (!value || connection.blocked || connection.needsSignIn || connection.disabledForNewChats) {
    return null;
  }
  // Never overwrite an active harness preset or direct-API connection route when
  // picking a non-API account/key in ConnectionSelector.
  if (connection.kind !== "api" && (Boolean(activePresetId) || activeConnectionId?.startsWith("api:"))) {
    return null;
  }
  const expectedFamily = targetFamily ?? connectionHarnessFamily(connection.harness);
  if (activeModelFamily && expectedFamily && activeModelFamily !== expectedFamily) {
    return null;
  }
  const target = rowsForConnection.find((row) => pickerModelId(row) === value || row.id === value);
  if (!target) return null;
  if (pickerRowBlock(target, harnessLaunchMode) !== null) return null;
  try {
    const route = pickerConnectionSelection(target);
    return route ? { target, route } : null;
  } catch {
    return null;
  }
}
