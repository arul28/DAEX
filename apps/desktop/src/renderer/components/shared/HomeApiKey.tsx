import { useEffect, useId, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Key, Warning } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { nativeKeyedProviderOf } from "../../../shared/backgroundModel";
import { planNeedsSignIn, savedPlanRuns } from "../../../shared/providerPlans";
import { settingsRouteFor } from "../../../shared/settingsManifest";
import type { OpenProjectBinding } from "../../../shared/types";
import { nativeKeyProvider, providerKeyEligible } from "../../../shared/types/apiCredentials";
import { useProviderPlan, type ProviderPlanState } from "../../lib/providerPlanSwitch";
import { isWebClientMode } from "../../lib/webClientMode";
import { useAccountScope } from "../../state/accountScopedStorage";
import { isCloudChatPin } from "../../state/cloudSavedChats";
import { useRemoteTargetMachineKey } from "../../state/projectMachines";
import { ONLY_CLOUD, ProviderApiKeySheet } from "../settings/providers/keys/ProviderApiKeySheet";
import { useAccountProviderKeys, WHOLE_CLOUD_PLACE, type ProviderKeyState } from "../settings/providers/keys/useAccountProviderKeys";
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

export type NativeKeyProvider = "claude" | "codex";

const KEY_VENDOR: Record<NativeKeyProvider, string> = { claude: "Anthropic", codex: "OpenAI" };
const SUBSCRIPTION: Record<NativeKeyProvider, string> = { claude: "Claude", codex: "ChatGPT" };

function cloudOr(home: SignInHome | null): SignInHome | null {
  return home !== "cloud" && isCloudChatPin(home) ? "cloud" : home;
}

export type HomeKey = {
  status: KeyStatus;
  reload: () => Promise<void>;
};

/** The API key a job could use at its home, read again when the window gets focus. */
export function useHomeKey(provider: NativeKeyProvider, target: SignInHome | null, enabled = true): HomeKey {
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
  return { status: keyStatus(keys, home), reload };
}

/**
 * How a Claude or Codex subscription stands for a job on DAEX Cloud, which
 * runs with nobody there to sign in (`providerPlans.ts`).
 * - `off`: its switch is off, so only a key runs the job.
 * - `ready`: saved for every Cloud computer.
 * - `missing` and `ended`: the job waits for a sign-in on its computer.
 */
type CloudPlan = "checking" | "off" | "ready" | "missing" | "ended";

function cloudPlanOf(plan: ProviderPlanState): CloudPlan {
  if (!plan.known) return "checking";
  if (!plan.enabled) return "off";
  return savedPlanRuns(plan) ? "ready" : planNeedsSignIn(plan) ? "ended" : "missing";
}

function connectPlanText(provider: NativeKeyProvider, plan: "missing" | "ended"): string {
  return plan === "ended"
    ? `${SUBSCRIPTION[provider]} ended your sign-in. Connect it again so this can run without you.`
    : `Connect ${SUBSCRIPTION[provider]} once for all your Cloud computers, so this can run without you.`;
}

/** What the model picker of an automation needs when its key matters: always on DAEX Cloud, where no computer sign-in can be assumed. */
export type AutomationKeyPolicy = {
  home: SignInHome | null;
  /** The providers whose saved key the person chose for this job. */
  keysInUse: readonly NativeKeyProvider[];
  onUseKey: (provider: NativeKeyProvider) => void;
  /** Add, set up or manage the key. */
  onOpenKey: (provider: NativeKeyProvider) => void;
};

export type AutomationKeyState = {
  provider: NativeKeyProvider;
  /** The subscription can't run the job here: only a key can. */
  needsKey: boolean;
  /** The provider's own models can't be picked until the person chooses a key. */
  blocked: boolean;
  /** A pick of the provider's own models carries the key. */
  usesKey: boolean;
  /** The picker's one explanation for the provider, and the step's. Null: nothing to say. */
  pickerText: string | null;
  stepText: string | null;
  needsPerson: boolean;
  action: { kind: "add" | "use" | "manage" | "recheck" | "connect"; label: string } | null;
  recheck: () => void;
};

const AGENT: Record<NativeKeyProvider, string> = { claude: "Claude", codex: "Codex" };

/** `plan`: null off DAEX Cloud, where the computer's own sign-in runs the job. */
function automationKeyState(provider: NativeKeyProvider, status: KeyStatus, plan: CloudPlan | null, using: boolean, place: string | null): Omit<AutomationKeyState, "recheck"> {
  const needsKey = plan === "off";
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
    needsKey,
    usesKey: using && !broken,
    blocked: needsKey && (!using || broken),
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
  if (plan === "checking") {
    return { ...base, action: null, needsPerson: false, pickerText: null, stepText: "Checking your sign-ins…" };
  }
  if (plan === "missing" || plan === "ended") {
    return { ...base, action: { kind: "connect", label: `Connect ${SUBSCRIPTION[provider]}` }, needsPerson: true, pickerText: null, stepText: connectPlanText(provider, plan) };
  }
  // The plan runs here or, on a computer of the person's own, that computer's setup (a plan, or its own key or endpoint). A saved key is only offered under the step.
  if (!needsKey) return { ...base, action: usable ? action : null, needsPerson: false, pickerText: null, stepText: !usable ? null : plan ? `Uses your ${SUBSCRIPTION[provider]} subscription` : `Uses the ${AGENT[provider]} setup on ${place}` };
  const next = status === "elsewhere" ? `Your API key isn’t set up for ${place}.`
    : status === "rejected" ? `${KEY_VENDOR[provider]} rejected your API key.`
      : status === "unknown" ? "Couldn’t check for an API key." : "Use an API key instead.";
  return {
    ...base, action, needsPerson: true,
    pickerText: `On ${BRAND.CLOUD_NAME}, ${SUBSCRIPTION[provider]} sign-in works in the CLI, not in automations. ${next}`,
    stepText: status === "elsewhere" || status === "rejected" || status === "unknown" ? problem : `This model needs an API key on ${BRAND.CLOUD_NAME}.`,
  };
}

/** One provider's sign-in in an automation: whether it needs a key at its home, and what the person can do. */
export function useAutomationKey(provider: NativeKeyProvider, target: SignInHome | null, options: { using: boolean; enabled?: boolean }): AutomationKeyState {
  const { using, enabled = true } = options;
  const home = cloudOr(target);
  const saved = useProviderPlan(provider);
  const plan = home === "cloud" ? cloudPlanOf(saved) : null;
  const { status, reload } = useHomeKey(provider, target, enabled);
  const place = home ? placeOf(home) : null;
  return useMemo(() => ({
    ...automationKeyState(provider, status, plan, using, place),
    recheck: () => void reload(),
  }), [place, plan, provider, reload, status, using]);
}

function automationKeyAction(state: AutomationKeyState, onUse: () => void, onOpenKey: () => void, onConnect?: () => void) {
  const { action, provider } = state;
  if (!action) return null;
  if (action.kind === "connect") return onConnect ? { label: action.label, ariaLabel: `${action.label} for all Cloud computers`, onClick: onConnect } : null;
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
  nudged: NativeKeyProvider | null;
  onNudgeEnd: () => void;
  onUseKey: (provider: NativeKeyProvider) => void;
  onOpenKey: (provider: NativeKeyProvider) => void;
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
export function HomeKeySheet({ provider, home: target, onSaved, onClose }: {
  provider: NativeKeyProvider;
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

/** Where a subscription is connected once for every Cloud computer. */
function useConnectPlan(): () => void {
  const navigate = useNavigate();
  return () => navigate(settingsRouteFor("integrations.ade-cloud-sign-ins"));
}

/** Under an automation step's model: the key it is billed to, or the one thing to fix. */
export function AutomationKeyLine({ provider, home, selected, onUse, onStop, onOpenKey }: {
  provider: NativeKeyProvider;
  home: SignInHome | null;
  selected: boolean;
  onUse: () => void;
  /** Back to the sign-in. Offered only where the sign-in works. */
  onStop: () => void;
  onOpenKey: () => void;
}) {
  const id = useId();
  const state = useAutomationKey(provider, home, { using: selected });
  const action = automationKeyAction(state, onUse, onOpenKey, useConnectPlan());
  if (!state.stepText) return null;
  const canStop = selected && !state.needsKey;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs">
      {state.needsPerson ? <Warning size={14} className="shrink-0 text-[var(--kit-warn)]" aria-hidden /> : null}
      <span id={id} role="status" className={cn("min-w-0", state.needsPerson ? "text-fg" : "text-[var(--kit-text-3)]")}>{state.stepText}</span>
      {action && (state.needsPerson || state.action?.kind === "use") && (
        <button type="button" className="kit-btn shrink-0"
          data-size="sm" aria-label={action.ariaLabel} aria-describedby={id} onClick={action.onClick}>
          {action.label}
        </button>
      )}
      {canStop && (
        <button type="button" className="kit-btn kit-btn-ghost shrink-0" data-size="sm" aria-describedby={id} onClick={onStop}>
          Stop using key
        </button>
      )}
    </div>
  );
}

/**
 * What a Scout on DAEX Cloud signs in with: its subscription, or an API key.
 * It also shows for a Scout on another computer that already uses a key. An
 * explicit key choice follows the Scout; no key or machine-specific account id
 * travels with it.
 */
export function ScoutKeyChoice({ modelId, home: target, ...props }: Props & { modelId: string; home: SignInHome | null }) {
  const account = useAccountScope();
  const provider = nativeKeyedProviderOf(modelId);
  const home = cloudOr(target);
  if (!provider || (home !== "cloud" && !props.selected)) return null;
  // Another provider, home or account is another row: an open sheet closes, so
  // a key typed for one is never saved for the other.
  const scope = JSON.stringify([account, provider, home === "cloud" ? home : home?.key]);
  return <KeyRow key={scope} provider={provider} home={home} {...props} />;
}

function KeyRow({ provider, home, selected, disabled, compact = false, onChange }: Props & {
  provider: NativeKeyProvider;
  home: SignInHome | null;
}) {
  const [editing, setEditing] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const { status, reload } = useHomeKey(provider, home);
  const connect = useConnectPlan();
  const saved = useProviderPlan(provider);
  const plan = cloudPlanOf(saved);
  const name = KEY_VENDOR[provider];
  const unsaved = !selected && (plan === "missing" || plan === "ended");
  // The Scout is set to a key it can't run on, or has no sign-in to run on: it needs the person.
  const needsPerson = unsaved || (selected && status !== "ready" && status !== "checking");
  const keyAction = KEY_ACTION[status];
  const Icon = needsPerson ? Warning : Key;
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
          <Icon size={16} className={cn("shrink-0", needsPerson ? "text-[var(--kit-warn)]" : "text-accent")} aria-hidden />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {selected ? <span className="font-medium text-fg">{name} API key</span> : null}
          <span role="status" className={needsPerson ? "text-[color-mix(in_srgb,var(--kit-warn)_85%,var(--color-fg))]" : "text-[var(--kit-text-3)]"}>
            {selected
              ? selectedText(status, name, home ? placeOf(home) : null)
              : plan === "ready" ? `Runs on your ${SUBSCRIPTION[provider]} subscription.`
                : plan === "missing" || plan === "ended" ? connectPlanText(provider, plan)
                  : plan === "checking" ? "Checking your sign-ins…"
                  : `On ${BRAND.CLOUD_NAME}, ${SUBSCRIPTION[provider]} sign-in works in the CLI. Scouts run in Chat.${status === "unknown" ? " Couldn’t check for an API key." : ""}`}
          </span>
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
        {unsaved ? (
          <button type="button" className="kit-btn" data-size="sm" onClick={connect}>Connect {SUBSCRIPTION[provider]}</button>
        ) : null}
        {plan === "checking" ? null : !selected && status === "ready" ? (
          <button type="button" className={cn("kit-btn", plan !== "off" && "kit-btn-ghost")} data-size="sm" disabled={disabled} onClick={() => onChange(true)}>
            Use {name} API key
          </button>
        ) : !selected && plan !== "off" ? null : keyAction ? (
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
      {editing && home ? <HomeKeySheet provider={provider} home={home} onClose={() => setEditing(false)} /> : null}
    </span>
  );
}
