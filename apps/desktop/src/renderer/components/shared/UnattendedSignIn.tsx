import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Key, Warning } from "@phosphor-icons/react";
import { HARNESS_CREDENTIAL_STORE_PROVIDER } from "../../../shared/harnessCredentialProviders";
import { isCloudChatPin } from "../../state/cloudSavedChats";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../shared/types/apiCredentials";
import type { OpenProjectBinding } from "../../../shared/types";
import { usesClaudeCode, usesCodex } from "../../../shared/unattendedModel";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { readCloudKeys } from "../../lib/readCloudKeys";
import { cn } from "../ui/cn";
import { useAccountScope } from "../../state/accountScopedStorage";
import { adeCloudSettingsSearch, openProviderOn } from "../settings/SettingsMachineScope";

export type SignInHome = "cloud" | OpenProjectBinding;

async function hasStoredKey(provider: "claude" | "codex", home: SignInHome) {
  if (home === "cloud") {
    const rows = await readCloudKeys();
    return rows ? rows.some(row => row.id === provider && row.saved) : null;
  }
  const store = HARNESS_CREDENTIAL_STORE_PROVIDER[provider];
  // Hosted Web exposes machine-scoped, non-secret summaries through AI.
  const keys = isAdeAvailable(window.ade.apiCredentials?.list)
    ? await window.ade.apiCredentials.list({ provider: store }, home)
    : isAdeAvailable(window.ade.ai?.listProviderApiKeys)
      ? await window.ade.ai.listProviderApiKeys!(store, home) : null;
  if (!keys) return null;
  return keys.some(row => row.provider === store && row.credentialId === DEFAULT_API_CREDENTIAL_ID && row.source === "store");
}

/** An explicit key choice follows the job. No key or machine-specific account id travels with it. */
export function UnattendedSignIn({ modelId, home: target, selected, disabled, compact = false, onChange }: {
  modelId: string;
  home: SignInHome | null;
  selected: boolean;
  disabled?: boolean;
  /** Inside a row that already has its own box: no border, fill or icon. */
  compact?: boolean;
  onChange: (useApiKey: boolean) => void;
}) {
  const onCloud: boolean = target === "cloud" || isCloudChatPin(target);
  const home = onCloud ? "cloud" : target;
  const provider = usesClaudeCode(modelId) ? "claude" : usesCodex(modelId) ? "codex" : null;
  const account = useAccountScope();
  const navigate = useNavigate();
  const scope = JSON.stringify([account, provider, home === "cloud" ? home : home?.key]);
  const [result, setResult] = useState<{ scope: string; saved: boolean | null }>();
  useEffect(() => {
    if (!provider || !home || account === undefined) return;
    let request = 0;
    const refresh = () => {
      const id = ++request;
      void hasStoredKey(provider, home).catch(() => null).then(saved => {
        if (request === id) setResult({ scope, saved });
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    const off = home === "cloud" ? window.ade.cloud?.onCloudSignInChanged?.(refresh) : undefined;
    return () => {
      request++;
      off?.();
      window.removeEventListener("focus", refresh);
    };
  }, [account, scope, home, provider]);
  if (!provider) return null;
  // true or false once read; undefined while checking, null when it could not be read.
  const saved = !home ? null : result?.scope === scope ? result.saved : undefined;
  const name = provider === "claude" ? "Anthropic" : "OpenAI";
  const openSettings = () => {
    if (!home) return;
    if (home === "cloud") return navigate(`/settings${adeCloudSettingsSearch({ provider })}`);
    const params = new URLSearchParams({ tab: "agents", provider });
    openProviderOn(params, home.kind === "remote" ? home.targetId : THIS_MACHINE_ID, null);
    navigate(`/settings?${params}`);
  };
  // The job is set to a key it may not have: it needs the person.
  const needsKey = selected && (saved === false || saved === null);
  const status = selected
    ? saved === false ? "Key missing here. Runs pause until a key is available."
      : saved === null ? "Couldn’t check this key on the selected computer."
      : saved === undefined ? "Checking for a saved key…" : `${name} bills usage separately.`
    : `${provider === "claude" ? "Claude" : "ChatGPT"} subscriptions can’t run unattended. ${
      saved ? "API usage is billed separately."
        : saved === undefined ? "Checking for a saved key…"
        : saved === null && home ? "Couldn’t check for a saved key."
        : "Use an API key or a configured endpoint."}`;
  const Icon = needsKey ? Warning : Key;
  return (
    <span className={cn(
      "flex basis-full min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-xs",
      !compact && "rounded-xl border border-[var(--kit-panel-edge)] bg-[var(--kit-panel-bg)] px-3 py-2",
    )}>
      <span className="flex min-w-0 flex-1 items-start gap-2" style={{ flexBasis: 200 }}>
        {compact ? null : (
          <Icon size={16} className={cn("shrink-0", needsKey ? "text-[var(--kit-warn)]" : "text-accent")} aria-hidden />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-medium text-fg">{selected ? `${name} API key` : "Unattended runs"}</span>
          <span role="status" className={needsKey ? "text-[color-mix(in_srgb,var(--kit-warn)_85%,var(--color-fg))]" : "text-[var(--kit-text-3)]"}>{status}</span>
        </span>
      </span>
      <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
        {home && saved !== undefined && !saved ? (
          <button type="button" className="kit-btn" data-size="sm" disabled={disabled} onClick={openSettings}>
            Provider settings
          </button>
        ) : null}
        {saved || selected ? (
          <button
            type="button"
            className={cn("kit-btn", needsKey && "kit-btn-ghost")}
            data-size="sm"
            disabled={disabled}
            onClick={() => onChange(!selected)}
          >
            {selected ? "Stop using API key" : `Use ${name} API key`}
          </button>
        ) : null}
      </span>
    </span>
  );
}
