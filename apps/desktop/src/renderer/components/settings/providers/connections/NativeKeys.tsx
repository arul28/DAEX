/**
 * The keys Claude Code, Codex and Antigravity keep for themselves, in the
 * same list as the API connections. A row only sums the key up: Manage opens
 * the provider's own sheet, which owns replacing, testing, Cloud use and
 * deleting it.
 */
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { ConnectionHarness } from "../../../../../shared/connectionPreferences";
import { machineScopePin, type MachineScopePin } from "../../../../../shared/machineScope";
import { DEFAULT_API_CREDENTIAL_ID, type NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import type { WhereScope } from "../../../../../shared/whereScope";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useThisMachineKeyRead } from "../../../../state/accountProjectListStore";
import { useAppStore } from "../../../../state/appStore";
import { useOwnWebComputers } from "../../../../state/ownComputers";
import { useRemoteTargetMachineKey } from "../../../../state/projectMachines";
import { useWebMachines } from "../../../../webclient/workspace/WebWorkspaceContext";
import { settingsRouteFor } from "../../settingsManifest";
import { ONLY_CLOUD, ProviderApiKeySheet } from "../keys/ProviderApiKeySheet";
import { endpointHost } from "../keys/providerKeySpecs";
import { rejectionText, useAccountProviderKeys, WHOLE_CLOUD_PLACE, type KeyPlace, type ProviderKeyState } from "../keys/useAccountProviderKeys";
import type { NativeKeySettingsProvider } from "../keys/useAccountProviderKeys";
import { ConnectionRow, type ConnectionRowContext } from "./ConnectionRow";

const NATIVE_MARK: Record<NativeKeySettingsProvider, string> = { claude: "anthropic", codex: "openai", antigravity: "gemini", copilot: "github-copilot", grok: "xai" };

/** DAEX Web: the connected computer the keys are read on, the tab's own when it is the person's. */
type WebKeyComputer = { pin: MachineScopePin; targetId: string };

function useWebKeyComputers(): WebKeyComputer[] {
  const own = useOwnWebComputers();
  const shown = useAppStore((state) => (state.projectBinding?.kind === "remote" ? state.projectBinding.targetId : null));
  return useMemo(() => own.flatMap((machine) => {
    const targetId = machine.status === "live" ? machine.environment?.envId : null;
    return targetId ? [{
      pin: machineScopePin({ kind: "remote", targetId, name: machine.name }), targetId, shown: targetId === shown,
    }] : [];
  }).sort((a, b) => Number(b.shown) - Number(a.shown)), [own, shown]);
}

/** DAEX Web with no computer of the person's own reads the key as DAEX Cloud has it, until the first one connects. */
function useNativeKeyPlace(): { wholeCloud: boolean; place: KeyPlace; settled: boolean; pin: MachineScopePin | null } {
  const web = isWebClientMode();
  const machines = useWebMachines();
  const computers = useWebKeyComputers();
  const [last, setLast] = useState<WebKeyComputer | null>(null);
  // Kept while it is offline too: a key on one computer is never shown, or changed, as another's.
  // Let go only when this browser no longer has it, or the account says it is a Cloud computer.
  const entry = last ? machines.find((machine) => machine.environment?.envId === last.targetId) : undefined;
  const kept = entry && (entry.status !== "live" || computers.some((computer) => computer.targetId === last?.targetId)) ? last : null;
  const picked = web ? kept ?? computers[0] ?? null : null;
  if (picked !== last) setLast(picked);
  const wholeCloud = web && !picked;
  const here = useThisMachineKeyRead(!web);
  // Followed, not kept: the account can name a computer after it connects.
  const pickedKey = useRemoteTargetMachineKey(picked?.targetId ?? null);
  const whereKey = picked ? pickedKey : here.machineKey;
  const place = useMemo<KeyPlace>(() => (wholeCloud ? WHOLE_CLOUD_PLACE : { kind: "computer", whereKey }), [wholeCloud, whereKey]);
  return { wholeCloud, place, settled: web || here.settled, pin: picked?.pin ?? null };
}

export type NativeKeys = { pin: MachineScopePin | null; list: ProviderKeyState[]; wholeCloud: boolean; loading: boolean; saved: ReadonlySet<NativeKeyProvider> };

export function useNativeKeys(): NativeKeys {
  const { wholeCloud, place, settled, pin } = useNativeKeyPlace();
  const claude = useAccountProviderKeys({ provider: "claude", pin, place, enabled: settled });
  const codex = useAccountProviderKeys({ provider: "codex", pin, place, enabled: settled });
  const antigravity = useAccountProviderKeys({ provider: "antigravity", pin, place, enabled: settled });
  const grok = useAccountProviderKeys({ provider: "grok", pin, place, enabled: settled });
  const list = [claude, codex, antigravity, grok];
  return {
    pin, list, wholeCloud, loading: !settled || list.some(keys => keys.loading),
    saved: new Set(list.filter(keys => keys.saved).map(keys => keys.spec.store)),
  };
}

/** A key, or a state only the provider's sheet can explain and repair. */
export function nativeKeyShows(keys: ProviderKeyState): boolean {
  return Boolean(keys.saved || keys.cloudReplacementId || keys.personalCloudAccess || keys.extra.length);
}

export function NativeKeyRow({ keys, context, onLink, onManage }: {
  keys: ProviderKeyState;
  context: ConnectionRowContext;
  /** Set while other agents could use this key and none does yet. */
  onLink?: () => void;
  onManage: () => void;
}) {
  const navigate = useNavigate();
  const { saved, spec, provider } = keys;
  const harness: ConnectionHarness | null = provider === "grok" ? null : provider;
  // A key with no list of computers is only on the one that answered.
  const where: WhereScope = saved?.where ?? { mode: "only", machines: keys.place.whereKey ? [keys.place.whereKey] : [] };
  const computer = keys.pin?.kind === "remote" ? keys.pin.runtimeName || keys.pin.displayName : "this computer";
  const problem = keys.error ?? (saved?.rejectedAt ? rejectionText(saved.rejectedReason) : null);
  const openPage = () => navigate(settingsRouteFor(`agents.provider.${provider}`));
  return (
    <ConnectionRow
      id={`key:${spec.store}:${DEFAULT_API_CREDENTIAL_ID}`}
      name={saved?.label ?? spec.name}
      mark={NATIVE_MARK[provider]}
      keyTail={saved?.maskedTail ?? undefined}
      facts={[
        ...(!harness ? [spec.hostLabel] : []),
        ...(saved?.endpoint ? [endpointHost(saved.endpoint) ?? saved.endpoint] : []),
        ...(saved && saved.where === null ? [`Only ${computer}`] : []),
        ...(saved?.otherKeyWhere ? ["Your account has a different key"] : []),
        ...(keys.extra.length ? [`${keys.extra.length} more on ${computer}`] : []),
      ]}
      where={where}
      harnesses={harness ? [harness] : []}
      hideAccess={!harness}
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

/** `on`: the keys the person opened it from, so the sheet asks the same computer. Kept while it is open, also when the list moves to another. */
export function NativeKeySheet({ provider, forCloud, on, onClose }: {
  provider: NativeKeyProvider;
  /** Opened for a DAEX Cloud chat: show the Cloud chats switch even from a computer. */
  forCloud?: boolean;
  on?: NativeKeys;
  onClose: () => void;
}) {
  const own = useNativeKeyPlace();
  const [{ wholeCloud, pin }] = useState(on ?? own);
  // A Cloud chat's key is the account's Cloud key: every computer and Cloud,
  // and no automatic use on personal computers until the person says so.
  const cloud = Boolean(forCloud) || wholeCloud;
  return <ProviderApiKeySheet open provider={provider} pin={cloud ? null : pin} defaultWhere={cloud ? ONLY_CLOUD : undefined}
    showCloudChats={forCloud} onClose={onClose} />;
}
