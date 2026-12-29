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

type KeyStatus = "checking" | "unknown" | "none" | "elsewhere" | "endpoint" | "rejected" | "ready";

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

/** What the job does now: its key is picked. */
function selectedText(status: KeyStatus, name: string, place: string | null): string {
  switch (status) {
    case "checking": return "Checking for a saved key…";
    case "unknown": return place ? `Couldn’t check the key on ${place}.` : "Couldn’t check this key.";
    case "none": return `No key on ${place}. Runs pause until you add one.`;
    case "elsewhere": return `Your key isn’t set up for ${place}. Runs pause until it is.`;
    case "endpoint": return "This key has its own endpoint, so runs can’t use it. Replace it to continue.";
    case "rejected": return `${name} rejected this key. Runs pause until it passes a test or you replace it.`;
    case "ready": return `${name} bills usage separately.`;
  }
}

/** What the person can do: the job has no key picked. */
function offerText(status: KeyStatus, name: string, place: string | null): string {
  switch (status) {
    case "checking": return "Checking for a saved key…";
    case "unknown": return place ? `Couldn’t check for a key on ${place}.` : "Use an API key or a configured endpoint.";
    case "none": return "Use an API key or a configured endpoint.";
    case "elsewhere": return `Your ${name} API key isn’t set up for ${place}.`;
    case "endpoint": return "The saved key has its own endpoint, so runs can’t use it.";
    case "rejected": return `${name} rejected the saved key. Test or replace it.`;
    case "ready": return "API usage is billed separately.";
  }
}

const KEY_ACTION: Partial<Record<KeyStatus, string>> = {
  none: "Add API key",
  elsewhere: "Set up key",
  endpoint: "Review key",
  rejected: "Review key",
  ready: "Manage key",
};

/** An explicit key choice follows the job. No key or machine-specific account id travels with it. */
export function UnattendedSignIn({ modelId, home: target, ...props }: Props & { modelId: string; home: SignInHome | null }) {
  const account = useAccountScope();
  const provider = usesClaudeCode(modelId) ? "claude" : usesCodex(modelId) ? "codex" : null;
  if (!provider) return null;
  const home = target !== "cloud" && isCloudChatPin(target) ? "cloud" : target;
  // Another provider, home or account is another row: an open sheet closes, so
  // a key typed for one is never saved for the other.
  const scope = JSON.stringify([account, provider, home === "cloud" ? home : home?.key]);
  return <KeyRow key={scope} provider={provider} home={home} {...props} />;
}

function KeyRow({ provider, home, selected, disabled, compact = false, onChange }: Props & {
  provider: "claude" | "codex";
  home: SignInHome | null;
}) {
  const [editing, setEditing] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const cloud = home === "cloud";
  const remote = home && home !== "cloud" && home.kind === "remote" ? home : null;
  // Read before the sheet opens: it can only preselect a computer it already knows.
  const machineKey = useRemoteTargetMachineKey(remote?.targetId ?? null);
  // The same read as the sheet's, which announces every save, test and delete to it.
  const keys = useAccountProviderKeys({
    provider,
    pin: remote,
    place: cloud ? WHOLE_CLOUD_PLACE : { kind: "computer", whereKey: machineKey, answerKey: machineKey },
    enabled: home !== null,
  });
  const { reload } = keys;
  useEffect(() => {
    const again = () => void reload();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [reload]);

  const status = keyStatus(keys, home);
  const name = provider === "claude" ? "Anthropic" : "OpenAI";
  const place = home ? placeOf(home) : null;
  // The job is set to a key it can't run on: it needs the person.
  const needsKey = selected && status !== "ready" && status !== "checking";
  const keyAction = KEY_ACTION[status];
  const Icon = needsKey ? Warning : Key;
  return (
    <span
      className={cn(
        "flex basis-full min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-xs",
        !compact && "rounded-xl border border-[var(--kit-panel-edge)] bg-[var(--kit-panel-bg)] px-3 py-2",
      )}
      // A settings row never shrinks its control: without a cap one long line pushes the buttons out.
      style={compact ? { maxWidth: 320 } : undefined}
    >
      <span className="flex min-w-0 flex-1 items-start gap-2" style={{ flexBasis: 200 }}>
        {compact ? null : (
          <Icon size={16} className={cn("shrink-0", needsKey ? "text-[var(--kit-warn)]" : "text-accent")} aria-hidden />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-medium text-fg">{selected ? `${name} API key` : "Unattended runs"}</span>
          <span role="status" className={needsKey ? "text-[color-mix(in_srgb,var(--kit-warn)_85%,var(--color-fg))]" : "text-[var(--kit-text-3)]"}>
            {selected
              ? selectedText(status, name, place)
              : `${provider === "claude" ? "Claude" : "ChatGPT"} subscriptions can’t run unattended. ${offerText(status, name, place)}`}
          </span>
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
        {!selected && status === "ready" && (
          <button type="button" className="kit-btn" data-size="sm" disabled={disabled} onClick={() => onChange(true)}>
            Use {name} API key
          </button>
        )}
        {keyAction ? (
          <button
            type="button"
            className={cn("kit-btn", status === "ready" && !selected && "kit-btn-ghost")}
            data-size="sm"
            disabled={disabled}
            onClick={() => setEditing(true)}
          >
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
      {editing && home ? (
        // Saving a key never picks it for the job: the row then offers it.
        <ProviderApiKeySheet
          provider={nativeKeyProvider(provider)!}
          open
          pin={cloud ? null : home}
          defaultWhere={cloud ? ONLY_CLOUD : undefined}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </span>
  );
}
