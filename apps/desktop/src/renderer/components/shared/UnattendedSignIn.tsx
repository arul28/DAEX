import { useEffect, useState } from "react";
import { Key, Warning } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { OpenProjectBinding } from "../../../shared/types";
import { nativeKeyProvider, providerKeyEligible } from "../../../shared/types/apiCredentials";
import { usesClaudeCode, usesCodex } from "../../../shared/unattendedModel";
import { isWebClientMode } from "../../lib/webClientMode";
import { useAccountScope } from "../../state/accountScopedStorage";
import { isCloudChatPin } from "../../state/cloudSavedChats";
import { useRemoteTargetMachineKey } from "../../state/projectMachines";
import { ONLY_CLOUD, ProviderApiKeySheet } from "../settings/providers/keys/ProviderApiKeySheet";
import { useAccountProviderKeys, WHOLE_CLOUD_PLACE, type ProviderKeyState } from "../settings/providers/keys/useAccountProviderKeys";
import { cn } from "../ui/cn";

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
    place: home === "cloud" ? WHOLE_CLOUD_PLACE : { kind: "computer", whereKey: machineKey, answerKey: machineKey },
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

/** What an automation's model picker needs to mark the models that take an API key. */
export type UnattendedKeyPolicy = {
  home: SignInHome | null;
  /** The provider whose saved key the job already uses. */
  usingKeyFor: UnattendedProvider | null;
  /** Add, set up or review the key, for a job that would run on this model. */
  onOpenKey: (provider: UnattendedProvider, modelId: string) => void;
};

/** One provider's rows in that picker. */
export type UnattendedKeyRow = { note: string; required: boolean; action: string | null; usesKey: boolean };

const ROW_ACTION: Partial<Record<KeyStatus, string>> = {
  none: "Add key",
  elsewhere: "Set up",
  endpoint: "Review",
  rejected: "Review",
  ready: "Use key",
};

export function unattendedKeyRow(key: UnattendedKey, using: boolean): UnattendedKeyRow | null {
  if (using && key.status === "ready") return { note: "Uses your API key", required: false, action: null, usesKey: false };
  if (key.ownRoute && !using) return null;
  return {
    note: using && key.status === "rejected" ? "API key rejected" : using ? "Check API key" : "No subscriptions",
    required: true,
    action: ROW_ACTION[key.status] ?? null,
    usesKey: key.status === "ready",
  };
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

function automationKeyText(status: KeyStatus, name: string, subscription: string, place: string | null): string {
  switch (status) {
    case "none":
    case "ready": return `${subscription} subscriptions can’t run automations.`;
    case "checking": return "Checking for a saved key…";
    case "unknown": return place ? `Couldn’t check for a key on ${place}.` : "Couldn’t check for a key.";
    case "elsewhere": return `Your ${name} key isn’t set up for ${place}.`;
    case "endpoint": return "The saved key has its own endpoint, so automations can’t use it.";
    case "rejected": return `${name} rejected the saved key.`;
  }
}

/** One line under an automation's model: the key it needs, or the key it uses. */
export function AutomationKeyLine({ provider, home, selected, onUse, onOpenKey }: {
  provider: UnattendedProvider;
  home: SignInHome | null;
  selected: boolean;
  onUse: () => void;
  onOpenKey: () => void;
}) {
  const key = useUnattendedKey(provider, home);
  const [rechecking, setRechecking] = useState(false);
  const { status } = key;
  if (!selected && key.ownRoute) return null;
  const name = KEY_VENDOR[provider];
  const using = selected && status === "ready";
  const button = (label: string, onClick: () => void, quiet = false, disabled = false) => (
    <button type="button" className={cn("kit-btn", quiet && "kit-btn-ghost")} data-size="sm" disabled={disabled} onClick={onClick}>
      {label}
    </button>
  );
  const action = using ? button("Manage key", onOpenKey, true)
    : status === "ready" ? button(`Use ${name} key`, onUse)
      : status === "unknown" ? (home ? button(rechecking ? "Checking…" : "Check again", () => {
          setRechecking(true);
          void key.reload().finally(() => setRechecking(false));
        }, false, rechecking) : null)
        : KEY_ACTION[status] ? button(KEY_ACTION[status], onOpenKey) : null;
  const Icon = using || status === "checking" ? Key : Warning;
  return (
    <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
      <span role="status" className="flex min-w-0 flex-1 items-center gap-2" style={{ flexBasis: 200 }}>
        <Icon size={14} className={cn("shrink-0", Icon === Warning ? "text-[var(--kit-warn)]" : "text-[var(--kit-text-3)]")} aria-hidden />
        <span className="min-w-0 text-[var(--kit-text-3)]">
          {using ? (
            <><span className="font-medium text-fg">Uses your {name} API key</span> · Usage is billed separately.</>
          ) : selected && status === "none" ? (
            <span className="font-medium text-fg">The selected {name} API key is missing.</span>
          ) : (
            <span className="font-medium text-fg">{automationKeyText(status, name, SUBSCRIPTION[provider], home ? placeOf(cloudOr(home)!) : null)}</span>
          )}
        </span>
      </span>
      {action}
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
