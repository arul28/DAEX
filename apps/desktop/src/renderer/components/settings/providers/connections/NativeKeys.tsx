/**
 * The keys Claude Code, Codex and Antigravity keep for themselves, in the
 * same list as the API connections. A row only sums the key up: Manage opens
 * the provider's own sheet, which owns replacing, testing, Cloud use and
 * deleting it.
 */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ConnectionHarness } from "../../../../../shared/connectionPreferences";
import { DEFAULT_API_CREDENTIAL_ID, type NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import type { WhereScope } from "../../../../../shared/whereScope";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useThisMachineKeyRead } from "../../../../state/accountProjectListStore";
import { settingsRouteFor } from "../../settingsManifest";
import { useOwnComputerOnline } from "../../useAccountProviders";
import { ONLY_CLOUD, ProviderApiKeySheet } from "../keys/ProviderApiKeySheet";
import { endpointHost } from "../keys/providerKeySpecs";
import { rejectionText, useAccountProviderKeys, WHOLE_CLOUD_PLACE, type KeyPlace, type ProviderKeyState } from "../keys/useAccountProviderKeys";
import type { MachineFirstSettingsProvider } from "../providerPageModel";
import { ConnectionRow, type ConnectionRowContext } from "./ConnectionRow";

const NATIVE_MARK: Record<MachineFirstSettingsProvider, string> = { claude: "anthropic", codex: "openai", antigravity: "gemini", copilot: "github-copilot" };

/** DAEX Web with no computer of the person's own reads the key as DAEX Cloud has it. Decided once: a reconnect must not reload an open sheet. */
function useNativeKeyPlace(): { wholeCloud: boolean; place: KeyPlace; settled: boolean } {
  const ownOnline = useOwnComputerOnline();
  const [wholeCloud] = useState(() => isWebClientMode() && !ownOnline);
  const here = useThisMachineKeyRead(!wholeCloud);
  return {
    wholeCloud,
    place: wholeCloud ? WHOLE_CLOUD_PLACE : { kind: "computer", whereKey: here.machineKey },
    settled: wholeCloud || here.settled,
  };
}

export type NativeKeys = { list: ProviderKeyState[]; wholeCloud: boolean; loading: boolean; saved: ReadonlySet<NativeKeyProvider> };

export function useNativeKeys(): NativeKeys {
  const { wholeCloud, place, settled } = useNativeKeyPlace();
  const claude = useAccountProviderKeys({ provider: "claude", pin: null, place, enabled: settled });
  const codex = useAccountProviderKeys({ provider: "codex", pin: null, place, enabled: settled });
  const antigravity = useAccountProviderKeys({ provider: "antigravity", pin: null, place, enabled: settled });
  const list = [claude, codex, antigravity];
  return {
    list, wholeCloud, loading: !settled || list.some(keys => keys.loading),
    saved: new Set(list.filter(keys => keys.saved).map(keys => keys.spec.store)),
  };
}

/** A key, or a state only the provider's sheet can explain and repair. */
export function nativeKeyShows(keys: ProviderKeyState): boolean {
  return Boolean(keys.saved || keys.cloudReplacementId || keys.personalCloudAccess || keys.extra.length);
}

export function NativeKeyRow({ keys, context, thisMachineKey, onLink, onManage }: {
  keys: ProviderKeyState;
  context: ConnectionRowContext;
  thisMachineKey: string | null;
  /** Set while other agents could use this key and none does yet. */
  onLink?: () => void;
  onManage: () => void;
}) {
  const navigate = useNavigate();
  const { saved, spec, provider } = keys;
  const harness: ConnectionHarness = provider;
  // A key with no list of computers is only on the one that answered.
  const where: WhereScope = saved?.where ?? { mode: "only", machines: thisMachineKey ? [thisMachineKey] : [] };
  const problem = keys.error ?? (saved?.rejectedAt ? rejectionText(saved.rejectedReason) : null);
  const openPage = () => navigate(settingsRouteFor(`agents.provider.${provider}`));
  return (
    <ConnectionRow
      id={`key:${spec.store}:${DEFAULT_API_CREDENTIAL_ID}`}
      name={saved?.label ?? spec.name}
      mark={NATIVE_MARK[provider]}
      keyTail={saved?.maskedTail ?? undefined}
      facts={[
        ...(saved?.endpoint ? [endpointHost(saved.endpoint) ?? saved.endpoint] : []),
        ...(saved && saved.where === null ? ["Only this computer"] : []),
        ...(saved?.otherKeyWhere ? ["Your account has a different key"] : []),
        ...(keys.extra.length ? [`${keys.extra.length} more on this computer`] : []),
      ]}
      where={where}
      harnesses={[harness]}
      problem={problem}
      context={context}
      // Keys with their own endpoint live on the provider's page, not in its sheet.
      onManage={saved || keys.cloudReplacementId || keys.personalCloudAccess ? onManage : openPage}
      extras={[
        ...(onLink ? [{ label: "Use in other agents", run: onLink }] : []),
        ...(keys.extra.length && saved ? [{ label: "Other keys", run: openPage }] : []),
      ]}
    />
  );
}

export function NativeKeySheet({ provider, onClose }: { provider: NativeKeyProvider; onClose: () => void }) {
  const ownOnline = useOwnComputerOnline();
  const [cloud] = useState(() => isWebClientMode() && !ownOnline);
  return <ProviderApiKeySheet open provider={provider} defaultWhere={cloud ? ONLY_CLOUD : undefined} onClose={onClose} />;
}
