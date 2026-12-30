import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Key, Warning } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { getDefaultModelDescriptor } from "../../../shared/modelRegistry";
import type { AutomationRuleDraft, OpenProjectBinding } from "../../../shared/types";
import { nativeKeyProvider, providerKeyEligible } from "../../../shared/types/apiCredentials";
import { usesClaudeCode, usesCodex } from "../../../shared/unattendedModel";
import { isWebClientMode } from "../../lib/webClientMode";
import { useAccountScope } from "../../state/accountScopedStorage";
import { isCloudChatPin, isSavedChatsPin } from "../../state/cloudSavedChats";
import { useRemoteTargetMachineKey } from "../../state/projectMachines";
import { ONLY_CLOUD, ProviderApiKeySheet } from "../settings/providers/keys/ProviderApiKeySheet";
import { useAccountProviderKeys, WHOLE_CLOUD_PLACE, type ProviderKeyState } from "../settings/providers/keys/useAccountProviderKeys";
import { isCloudPinSleeping } from "../settings/providers/signInTransport";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice/Banner";
import { ProviderLogo } from "./ProviderLogos";

export type SignInHome = "cloud" | OpenProjectBinding;

type Props = {
  selected: boolean;
  disabled?: boolean;
  /** Inside a row that already has its own box: no border, fill or icon. */
  compact?: boolean;
  onChange: (useApiKey: boolean) => void;
};

export type KeyStatus = "checking" | "unknown" | "none" | "elsewhere" | "endpoint" | "rejected" | "ready";

/** Whether the job's home can run on its default key, by the rule its launch uses for a key a person picked. */
function keyStatus(keys: ProviderKeyState, home: SignInHome | null): KeyStatus {
  if (!home) return "unknown";
  if (keys.loading) return "checking";
  if (keys.error) return "unknown";
  if (!keys.saved) {
    // Signed out of the account, nothing here can say what DAEX Cloud has.
    return home === "cloud" && !keys.sharing && !keys.cloudOnly ? "unknown" : "none";
  }
  if (!keys.saved.here) return "elsewhere";
  if (keys.saved.endpoint) return "endpoint";
  return providerKeyEligible(keys.saved, true) ? "ready" : "rejected";
}

function placeOf(home: SignInHome): string {
  if (home === "cloud") return BRAND.CLOUD_NAME;
  if (home.kind === "remote") return home.runtimeName || home.displayName;
  return isWebClientMode() ? "the connected computer" : "this computer";
}

/** What a Scout does now: its key is picked. */
function selectedText(status: KeyStatus, name: string, place: string | null): string {
  switch (status) {
    case "checking": return "Checking for a saved key…";
    case "unknown": return place ? `Couldn’t check the key on ${place}.` : "Couldn’t check this key.";
    case "none": return `No key on ${place}. This Scout is paused until you add one.`;
    case "elsewhere": return `Your key isn’t set up for ${place}. This Scout is paused until it is.`;
    case "endpoint": return "This key has its own endpoint, so Scouts can’t use it. Replace it to continue.";
    case "rejected": return `${name} rejected this key. Test or replace it to continue.`;
    case "ready": return "Usage is billed separately.";
  }
}

const KEY_ACTION: Partial<Record<KeyStatus, string>> = {
  none: "Add API key",
  elsewhere: "Set up key",
  endpoint: "Review key",
  rejected: "Review key",
  ready: "Manage key",
};

export type UnattendedProvider = "claude" | "codex";

/** The provider whose subscription this model would use, or null when it needs no key. */
export function unattendedProviderOf(modelId: string): UnattendedProvider | null {
  return usesClaudeCode(modelId) ? "claude" : usesCodex(modelId) ? "codex" : null;
}

const KEY_VENDOR: Record<UnattendedProvider, string> = { claude: "Anthropic", codex: "OpenAI" };
const SUBSCRIPTION: Record<UnattendedProvider, string> = { claude: "Claude", codex: "ChatGPT" };

function cloudOr(home: SignInHome | null): SignInHome | null {
  return home !== "cloud" && isCloudChatPin(home) ? "cloud" : home;
}

export type UnattendedKey = {
  status: KeyStatus;
  /** The computer's environment already supplies an API key, so no picked key is needed. */
  ownRoute: boolean;
  reload: () => Promise<void>;
};

/** The API key an unattended run could use at its home, read again when the window gets focus. */
export function useUnattendedKey(provider: UnattendedProvider, target: SignInHome | null, enabled = true): UnattendedKey {
  const home = cloudOr(target);
  const on = enabled && home !== null;
  const remote = home && home !== "cloud" && home.kind === "remote" ? home : null;
  const machineKey = useRemoteTargetMachineKey(remote?.targetId ?? null);
  const keys = useAccountProviderKeys({
    provider,
    pin: remote,
    place: home === "cloud" ? WHOLE_CLOUD_PLACE : { kind: "computer", whereKey: machineKey },
    enabled: on,
  });
  const { reload } = keys;
  useEffect(() => {
    if (!on) return undefined;
    const again = () => void reload();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [on, reload]);
  return {
    status: keyStatus(keys, home),
    // A saved ChatGPT login wins over OPENAI_API_KEY, so only Claude can count on its environment's key.
    ownRoute: provider === "claude" && home !== "cloud" && keys.environment.length > 0,
    reload,
  };
}

/**
 * Whether the job's computer can run this provider with no key picked:
 * `refused` when only a subscription (or nothing) is there, `allowed` for
 * Bedrock, Vertex AI, a key helper, or an endpoint in its own settings.
 */
export type UnattendedRoute = "checking" | "allowed" | "refused" | "unknown";

const ROUTE_FRESH_MS = 30_000;
const routeReads = new Map<string, { at: number; read: Promise<UnattendedRoute>; route?: UnattendedRoute }>();

/** Compatibility with hosts that predate the structured route refusal. */
const SUBSCRIPTION_REFUSAL = /can[’']t use a (?:Claude|ChatGPT or Codex) subscription/;

/**
 * Asks the computer to check a draft that is never saved. That runs the same
 * check as a save and a launch, which alone sees the computer's environment
 * and config. Any other answer is no answer: the models stay selectable, and
 * the save still checks them.
 */
async function readUnattendedRoute(provider: UnattendedProvider, pin: OpenProjectBinding, laneId: string | null): Promise<UnattendedRoute> {
  const modelId = getDefaultModelDescriptor(provider)?.id;
  const validateDraft = window.ade?.automations?.validateDraft;
  if (!modelId || typeof validateDraft !== "function") return "unknown";
  const draft = {
    name: "Model check",
    enabled: false,
    mode: "review",
    triggers: [{ type: "manual" }],
    execution: { kind: "agent-session", ...(laneId ? { targetLaneId: laneId } : {}) },
    modelConfig: { modelId },
    prompt: "Model check",
    actions: [],
  } as unknown as AutomationRuleDraft;
  try {
    const { issues } = await validateDraft({ draft }, pin);
    const errors = issues.filter((issue) => issue.level === "error" && issue.path !== "confirmations");
    if (errors.length === 0) return "allowed";
    const subscriptionBlocked = errors.some((issue) => issue.path === "modelConfig.modelId"
      && (issue.code === "subscription_not_allowed" || (!issue.code && SUBSCRIPTION_REFUSAL.test(issue.message))));
    return subscriptionBlocked ? "refused" : "unknown";
  } catch {
    return "unknown";
  }
}

function useUnattendedRoute(provider: UnattendedProvider, target: SignInHome | null, laneId: string | null, enabled: boolean) {
  // A sleeping computer is not woken for this.
  const pin = !enabled || !target || target === "cloud" || isSavedChatsPin(target) || isCloudPinSleeping(target) ? null : target;
  const scope = pin ? JSON.stringify([pin.key, provider, laneId]) : null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [answer, setAnswer] = useState<{ scope: string; route: UnattendedRoute } | null>(null);
  const read = useCallback((force: boolean) => {
    const to = pinRef.current;
    if (!scope || !to) return;
    let entry = routeReads.get(scope);
    if (!entry || force || Date.now() - entry.at > ROUTE_FRESH_MS) {
      const next: { at: number; read: Promise<UnattendedRoute>; route?: UnattendedRoute } = {
        at: Date.now(),
        read: readUnattendedRoute(provider, to, laneId),
      };
      entry = next;
      routeReads.set(scope, next);
      void next.read.then((route) => { next.route = route; });
    }
    const current = entry;
    void current.read.then((route) => {
      // A newer read of the same computer owns the answer.
      if (routeReads.get(scope) === current) setAnswer({ scope, route });
    });
  }, [laneId, provider, scope]);
  useEffect(() => {
    if (!scope) return undefined;
    read(false);
    const again = () => read(false);
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [read, scope]);
  // An answer for the last computer is never shown for this one.
  const route: UnattendedRoute = target === "cloud" ? "refused" : !scope ? "unknown"
    : answer?.scope === scope ? answer.route : routeReads.get(scope)?.route ?? "checking";
  return { route, recheck: read };
}

/** What an automation's model picker needs to hold back the models that would run on a subscription. */
export type UnattendedKeyPolicy = {
  home: SignInHome | null;
  /** The lane the step runs in, whose own settings can name a route. */
  laneId?: string | null;
  /** The providers whose saved key the person chose for this job. */
  keysInUse: readonly UnattendedProvider[];
  onUseKey: (provider: UnattendedProvider) => void;
  /** Add, set up or manage the key. */
  onOpenKey: (provider: UnattendedProvider) => void;
};

export type AutomationKeyState = {
  provider: UnattendedProvider;
  /** The provider's own models can't be picked until the person chooses a key. */
  blocked: boolean;
  /** A pick of the provider's own models carries the key. */
  usesKey: boolean;
  /** The computer already has a route of its own. */
  ownRoute: boolean;
  /** The picker's one explanation for the provider, and the step's. Null: nothing to say. */
  pickerText: string | null;
  stepText: string | null;
  needsPerson: boolean;
  action: { kind: "add" | "use" | "manage" | "recheck"; label: string } | null;
  recheck: () => void;
};

const AGENT: Record<UnattendedProvider, string> = { claude: "Claude", codex: "Codex" };

function automationKeyState(provider: UnattendedProvider, status: KeyStatus, route: UnattendedRoute, using: boolean, place: string | null): Omit<AutomationKeyState, "recheck"> {
  const name = `${KEY_VENDOR[provider]} API key`;
  // An automation runs on a key with its own endpoint too; only Scouts don't.
  const usable = status === "ready" || status === "endpoint";
  const broken = status === "none" || status === "elsewhere" || status === "rejected";
  const problem = status === "none" ? `Your ${name} is missing.`
    : status === "elsewhere" ? `Your ${name} isn’t set up for ${place}.`
      : status === "rejected" ? `${KEY_VENDOR[provider]} rejected your API key.`
        : status === "unknown" ? `Couldn’t check your ${name}.` : null;
  const base = {
    provider,
    usesKey: using && !broken,
    ownRoute: route === "allowed",
    blocked: using ? broken && route !== "allowed" : route === "refused",
  };
  const action: AutomationKeyState["action"] = status === "checking" || !place ? null
    : status === "none" ? { kind: "add", label: "Add key" }
      : status === "unknown" ? { kind: "recheck", label: "Check again" }
        : usable && !using ? { kind: "use", label: "Use key" }
          : { kind: "manage", label: "Manage" };
  if (using) {
    const inUse = status === "endpoint" ? `${AGENT[provider]} runs on your saved key and its endpoint.`
      : `${AGENT[provider]} runs on your ${name}, billed separately.`;
    return {
      ...base, action, needsPerson: problem !== null,
      pickerText: problem ?? inUse,
      stepText: problem ?? (status === "endpoint" ? "Uses your saved key and its endpoint" : status === "ready" ? `Billed to your ${name}` : null),
    };
  }
  if (route === "allowed") return { ...base, action: null, needsPerson: false, pickerText: null, stepText: null };
  if (route === "checking") return { ...base, action: null, needsPerson: false, pickerText: `Checking ${AGENT[provider]}…`, stepText: null };
  const next = status === "elsewhere" ? `Your API key isn’t set up for ${place}.`
    : status === "rejected" ? `${KEY_VENDOR[provider]} rejected your API key.`
      : status === "unknown" ? "Couldn’t check for an API key." : "Use an API key instead.";
  return {
    ...base, action, needsPerson: true,
    pickerText: `${SUBSCRIPTION[provider]} subscriptions can’t run automations. ${next}`,
    // Only a computer that said no is worth a line on the step.
    stepText: route !== "refused" ? null : status === "elsewhere" || status === "rejected" || status === "unknown" ? problem : "This model needs an API key.",
  };
}

/** One provider's key in an automation: what its computer allows, and what the person can do. */
export function useAutomationKey(provider: UnattendedProvider, target: SignInHome | null, options: { using: boolean; laneId?: string | null; enabled?: boolean }): AutomationKeyState {
  const { using, laneId = null, enabled = true } = options;
  const key = useUnattendedKey(provider, target, enabled);
  const { route, recheck: recheckRoute } = useUnattendedRoute(provider, target, laneId, enabled);
  const { reload } = key;
  const recheck = useCallback(() => {
    recheckRoute(true);
    void reload();
  }, [recheckRoute, reload]);
  const home = cloudOr(target);
  const place = home ? placeOf(home) : null;
  const { status } = key;
  // An older computer can't answer for its route, but it lists the key in its environment.
  const known = route === "unknown" && key.ownRoute ? "allowed" : route;
  return useMemo(() => ({ ...automationKeyState(provider, status, known, using, place), recheck }), [known, place, provider, recheck, status, using]);
}

function automationKeyAction(state: AutomationKeyState, onUse: () => void, onOpenKey: () => void) {
  const { action, provider } = state;
  if (!action) return null;
  const name = KEY_VENDOR[provider];
  return {
    label: action.label,
    ariaLabel: action.kind === "recheck" ? `Check the ${name} API key again` : `${action.label.replace(/ key$/, "")} ${name} API key`,
    onClick: action.kind === "use" ? onUse : action.kind === "recheck" ? state.recheck : onOpenKey,
  };
}

/** Above an automation picker's models: one line for each provider in the list. */
export function AutomationKeyNotice({ states, nudged, onNudgeEnd, onUseKey, onOpenKey }: {
  states: readonly AutomationKeyState[];
  nudged: UnattendedProvider | null;
  onNudgeEnd: () => void;
  onUseKey: (provider: UnattendedProvider) => void;
  onOpenKey: (provider: UnattendedProvider) => void;
}) {
  const shown = states.filter((state) => state.pickerText);
  if (shown.length === 0) return null;
  return (
    <div data-automation-key-notice="true" className="mx-2.5 mb-2 grid shrink-0 gap-1">
      {shown.map((state) => {
        const { provider } = state;
        const action = automationKeyAction(state, () => onUseKey(provider), () => onOpenKey(provider));
        return (
          <div
            key={provider}
            data-automation-key-action={provider}
            className={cn("min-w-0 rounded-[10px]", nudged === provider && "ring-2 ring-accent")}
            onBlur={onNudgeEnd}
          >
            <Banner
              layout="inline"
              model={{
                id: `automation-key-${provider}`,
                tone: state.needsPerson && state.action?.kind !== "use" ? "error" : "neutral",
                report: false,
                icon: <ProviderLogo family={provider === "claude" ? "anthropic" : "openai"} size={14} />,
                title: state.pickerText,
                actions: action ? [action] : undefined,
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

/** The key sheet for a job's home. Saving a key never picks it for the job. */
export function UnattendedKeySheet({ provider, home: target, onSaved, onClose }: {
  provider: UnattendedProvider;
  home: SignInHome;
  onSaved?: () => void;
  onClose: () => void;
}) {
  const home = cloudOr(target);
  return (
    <ProviderApiKeySheet
      provider={nativeKeyProvider(provider)!}
      open
      pin={home === "cloud" ? null : home}
      defaultWhere={home === "cloud" ? ONLY_CLOUD : undefined}
      {...(onSaved ? { onSaved } : {})}
      onClose={onClose}
    />
  );
}

/** Under an automation step's model: the key it is billed to, or the one thing to fix. */
export function AutomationKeyLine({ provider, home, laneId, selected, onUse, onOpenKey }: {
  provider: UnattendedProvider;
  home: SignInHome | null;
  laneId?: string | null;
  selected: boolean;
  onUse: () => void;
  onOpenKey: () => void;
}) {
  const id = useId();
  const state = useAutomationKey(provider, home, { using: selected, laneId });
  const action = automationKeyAction(state, onUse, onOpenKey);
  if (!state.stepText) return null;
  if (!state.needsPerson) return <p role="status" className="text-xs text-[var(--kit-text-3)]">{state.stepText}</p>;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs">
      <Warning size={14} className="shrink-0 text-[var(--kit-warn)]" aria-hidden />
      <span id={id} role="status" className="min-w-0 text-fg">{state.stepText}</span>
      {action && (
        <button type="button" className="kit-btn shrink-0"
          data-size="sm" aria-label={action.ariaLabel} aria-describedby={id} onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}

/**
 * A Scout's API key. It shows for a Scout on DAEX Cloud, where a subscription
 * works only in the CLI, and for a Scout that already uses a key. An explicit
 * choice follows the Scout; no key or machine-specific account id travels with it.
 */
export function UnattendedSignIn({ modelId, home: target, ...props }: Props & { modelId: string; home: SignInHome | null }) {
  const account = useAccountScope();
  const provider = unattendedProviderOf(modelId);
  const home = cloudOr(target);
  if (!provider || (home !== "cloud" && !props.selected)) return null;
  // Another provider, home or account is another row: an open sheet closes, so
  // a key typed for one is never saved for the other.
  const scope = JSON.stringify([account, provider, home === "cloud" ? home : home?.key]);
  return <KeyRow key={scope} provider={provider} home={home} {...props} />;
}

function KeyRow({ provider, home, selected, disabled, compact = false, onChange }: Props & {
  provider: UnattendedProvider;
  home: SignInHome | null;
}) {
  const [editing, setEditing] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const { status, reload } = useUnattendedKey(provider, home);
  const name = KEY_VENDOR[provider];
  // The Scout is set to a key it can't run on: it needs the person.
  const needsKey = selected && status !== "ready" && status !== "checking";
  const keyAction = KEY_ACTION[status];
  const Icon = needsKey ? Warning : Key;
  return (
    <span
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 text-xs",
        !compact && "rounded-xl border border-[var(--kit-panel-edge)] bg-[var(--kit-panel-bg)] px-3 py-2",
      )}
      // A settings row never shrinks its control, so one long line must not widen it:
      // the line wraps to the width the pickers above it already take.
      style={compact ? { flexBasis: "100%", maxWidth: 320 } : { flex: "0 0 auto", width: 0, minWidth: "100%" }}
    >
      <span className="flex min-w-0 flex-1 items-start gap-2" style={{ flexBasis: 200 }}>
        {compact ? null : (
          <Icon size={16} className={cn("shrink-0", needsKey ? "text-[var(--kit-warn)]" : "text-accent")} aria-hidden />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {selected ? <span className="font-medium text-fg">{name} API key</span> : null}
          <span role="status" className={needsKey ? "text-[color-mix(in_srgb,var(--kit-warn)_85%,var(--color-fg))]" : "text-[var(--kit-text-3)]"}>
            {selected
              ? selectedText(status, name, home ? placeOf(home) : null)
              : `On ${BRAND.CLOUD_NAME}, ${SUBSCRIPTION[provider]} sign-in works in the CLI. Scouts run in Chat.${status === "unknown" ? " Couldn’t check for an API key." : ""}`}
          </span>
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
        {!selected && status === "ready" ? (
          <button type="button" className="kit-btn" data-size="sm" disabled={disabled} onClick={() => onChange(true)}>
            Use {name} API key
          </button>
        ) : keyAction ? (
          <button type="button" className="kit-btn" data-size="sm" disabled={disabled} onClick={() => setEditing(true)}>
            {keyAction}
          </button>
        ) : status === "unknown" && home ? (
          <button
            type="button"
            className="kit-btn"
            data-size="sm"
            disabled={disabled || rechecking}
            onClick={() => { setRechecking(true); void reload().finally(() => setRechecking(false)); }}
          >
            {rechecking ? "Checking…" : "Check again"}
          </button>
        ) : null}
        {selected && (
          <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={disabled} onClick={() => onChange(false)}>
            Stop using API key
          </button>
        )}
      </span>
      {editing && home ? <UnattendedKeySheet provider={provider} home={home} onClose={() => setEditing(false)} /> : null}
    </span>
  );
}
