import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Cpu } from "@phosphor-icons/react";
import { openCodeConsoleModelSource } from "../../../../../shared/apiConnections";
import { connectionSourceId, directConnectionReason } from "../../../../../shared/connectionCompatibility";
import { isConnectionEnabled, type ConnectionHarness } from "../../../../../shared/connectionPreferences";
import { connectionStartModel } from "../../../../lib/connectionLaunch";
import { decodeOpenCodeRegistryId } from "../../../../../shared/opencodeProviders";
import { DAEX_CLOUD_WHERE_KEY } from "../../../../../shared/whereScope";
import { useAccountScope } from "../../../../state/accountScopedStorage";
import { useAppStore } from "../../../../state/appStore";
import { useHomeComposerDraftStore } from "../../../home/homeLayout";
import { ModelRowLogo } from "../../../shared/ProviderLogos";
import { Dialog } from "../../../ui/dialog";
import { SettingsSelect } from "../../primitives/SettingsControls";
import { useLeaveSettingsForHome } from "../../useLeaveSettingsForHome";
import { connectionSelectStyle, getModelNickname, type ApiConnection, type ConnectionComputer } from "./apiConnection";
import { ApiConnections } from "./ApiConnections";
import { chatAgents } from "./ConnectionAgents";
import { computerHasKey } from "./ConnectionComputers";
import { consolePlanLabel, HARNESS_LABELS, modelLabel } from "./connectionProviders";
import { useNativeKeys } from "./NativeKeys";
import { unlinkedKeys, useApiConnections, useConnectionComputers } from "./useApiConnections";

export function AccountApiConnections() {
  const owner = useAccountScope();
  return <ConnectionPanel key={owner ?? "guest"} signedIn={!!owner} checkingAccount={owner === undefined} />;
}

function ConnectionPanel({ signedIn, checkingAccount }: { signedIn: boolean; checkingAccount: boolean }) {
  const { rows, nativeKeys, preferences, loading, hasData, error, refresh, change, isCurrent } = useApiConnections();
  const { computers, known, error: computersError, retry } = useConnectionComputers();
  const native = useNativeKeys();
  const [launch, setLaunch] = useState<ApiConnection | null>(null);
  const current = launch && rows.find(row => row.id === launch.id && row.revision === launch.revision);
  const sources = useMemo(() => unlinkedKeys(rows, nativeKeys), [nativeKeys, rows]);
  const failed = error ?? computersError;
  const retryRead = useCallback(() => {
    if (computersError) retry();
    refresh();
  }, [computersError, refresh, retry]);
  const context = { machines: computers, preferences, hasData, ready: hasData && known && !failed, change, readError: failed, retry: retryRead };
  return (
    <div id="api-connections" data-settings-anchor="api-connections">
      <ApiConnections connections={rows} sources={sources} native={native} context={context}
        loading={checkingAccount || (signedIn && !hasData && !error)} signedIn={signedIn} startChat={setLaunch}
        thisMachineKey={computers.find(m => m.isThisMachine)?.key ?? null}
        notice={checkingAccount ? null : !signedIn ? <p className="apc-info">Sign in to add API keys and use them on all your computers.</p>
          : failed ? <div className="apc-info apc-line" role="status">
            {failed} <button type="button" className="kit-btn" data-size="sm" onClick={retryRead}>Retry</button>
          </div> : null} />
      {launch && <StartChat row={current ?? launch} computers={computers} ready={context.ready && !!current}
        readError={failed} changed={!current}
        refreshing={loading} isCurrent={isCurrent} retry={retryRead}
        enabled={(machine, harness) => isConnectionEnabled(preferences, { machineKey: machine.key, harness }, `api:${launch.id}`)}
        onClose={() => setLaunch(null)} />}
    </div>
  );
}

type OpenChat = { row: ApiConnection; harness: ConnectionHarness; model: string; target: ConnectionComputer };

/** Home opens with this key, agent, computer and model. False: the choice can't be made exactly, so nothing was chosen. */
function openOnHome({ row, harness, model, target }: OpenChat): boolean {
  if (!row.revision || !row.models.includes(model) || directConnectionReason(row, harness, "chat", model)) return false;
  const source = row.openCodeConsole ? openCodeConsoleModelSource(model) : connectionSourceId(row);
  const route = source && connectionStartModel(row, harness, model, source);
  if (!source || !route) return false;
  const home = useHomeComposerDraftStore.getState();
  home.requestModel(route.modelId, target.key === DAEX_CLOUD_WHERE_KEY ? null : target.canCheck ? "local" : target.key, {
    by: "person", machineKey: target.key, presetId: route.presetId,
    connection: { harness, id: `api:${row.id}`, source, keyVersion: row.revision },
  });
  if (useHomeComposerDraftStore.getState().requestedPayer !== "invalid") return true;
  home.requestModel(null);
  return false;
}

function StartChat({ row, computers, ready, refreshing, isCurrent, changed, readError, retry, enabled, onClose }: {
  row: ApiConnection;
  computers: readonly ConnectionComputer[];
  /** Where the key is on was read. Until then nothing starts on a guess. */
  ready: boolean;
  refreshing: boolean;
  changed: boolean;
  isCurrent: () => boolean;
  readError: string | null;
  retry: () => void;
  enabled: (machine: ConnectionComputer, harness: ConnectionHarness) => boolean;
  onClose: () => void;
}) {
  const agents = useMemo(() => chatAgents(row), [row]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const leave = useLeaveSettingsForHome();
  const targets = useMemo(() => computers.filter(machine => computerHasKey(row.where, machine)), [computers, row]);
  const [harness, setAgent] = useState(() =>
    agents.find(entry => targets.some(machine => enabled(machine, entry))) ?? agents[0] ?? null);
  const on = (machine: ConnectionComputer) => harness !== null && enabled(machine, harness);
  const usable = targets.filter(on);
  // A refresh must never move a selection to another computer or agent.
  const [runOn, setRunOn] = useState(() => (usable.find(m => m.canCheck)
    ?? usable.find(m => m.key === DAEX_CLOUD_WHERE_KEY) ?? usable[0])?.key ?? "");
  const selected = targets.find(m => m.key === runOn);
  const target = selected && on(selected) ? selected : undefined;
  const term = search.trim().toLowerCase();
  const models = useMemo(() => row.models
    .map(id => ({
      id, name: getModelNickname(row.modelNicknames, id) ?? modelLabel(id), plan: row.openCodeConsole ? consolePlanLabel(id) : null,
      reason: harness && directConnectionReason(row, harness, "chat", id),
    }))
    .filter(({ id, name }) => !term || id.toLowerCase().includes(term) || name.toLowerCase().includes(term))
    .sort((a, b) => Number(!!a.reason) - Number(!!b.reason)), [harness, row, term]);
  // Keep the choices usable during a focus refresh. Commit the exact choice
  // only after the read succeeds and while this dialog is still open.
  useEffect(() => {
    if (!pending || refreshing) return;
    setPending(null);
    if (!ready || !target || !harness) return;
    if (!isCurrent() || !openOnHome({ row, harness, model: pending, target })) {
      setError("Couldn’t start this model with the selected key.");
      return;
    }
    useAppStore.getState().setShowWelcome(true);
    onClose();
    leave();
  }, [pending, refreshing, ready, target, harness, isCurrent, row, onClose, leave]);
  const label = harness ? HARNESS_LABELS[harness] : "agent";
  return (
    <Dialog open title="New chat" icon={<Cpu size={20} />} width={460}
      description={<span className="apc-launch-key" data-ph-mask="" title={row.name}>{row.name}</span>}
      onOpenChange={value => { if (!value) onClose(); }}>
      <div className="apc-fields apc-launch" data-ph-mask="">
        <div className="apc-destination">
          <label>Agent
            <SettingsSelect<ConnectionHarness | ""> style={connectionSelectStyle} value={harness ?? ""} disabled={agents.length < 2 || !!pending}
              options={agents.map(value => ({ value, label: HARNESS_LABELS[value] }))}
              onChange={next => { if (next) setAgent(next); setError(null); }} />
          </label>
          <label>Computer
            <SettingsSelect style={connectionSelectStyle} value={selected?.key ?? ""} disabled={!!pending || (targets.length < 2 && !!selected)}
              options={[...(!selected ? [{ value: "", label: "Choose a computer" }] : []),
                ...targets.map(m => ({ value: m.key, label: on(m) ? m.name : `${m.name} (off)` }))]}
              onChange={key => { setRunOn(key); setError(null); }} />
          </label>
        </div>
        {changed ? <div className="apc-error apc-line" role="alert">
          This key changed. Choose it again.
          <button type="button" className="kit-btn" data-size="sm" onClick={onClose}>Close</button>
        </div> : readError || error ? <div className="apc-error apc-line" role="alert">
          {readError ?? error}
          <button type="button" className="kit-btn" data-size="sm" onClick={() => { setError(null); retry(); }}>Retry</button>
        </div> : (!ready || !target || pending) && <small role="status">{!ready || pending ? "Checking access…"
          : !targets.length ? "No available computer has this key."
          : usable.length ? `Choose a computer where ${label} can use this key.`
          : `Enable ${label} under Access for this key.`}</small>}
        {row.models.length > 8 && <input type="search" className="kit-input" value={search} placeholder="Search models" aria-label="Search models" onChange={e => setSearch(e.target.value)} />}
        {models.length === 0 && <small>No matching models.</small>}
        {models.length > 100 && <small>Showing up to 100 matches. Search for a specific model.</small>}
        <div className="apc-launch-options">{models.slice(0, 100).map(({ id, name, plan, reason }) => {
          const route = row.openCodeConsole ? decodeOpenCodeRegistryId(id) : null;
          return (
            <button key={id} type="button" className="kit-btn" disabled={!ready || !target || !!pending || reason !== null} title={reason ?? id}
              onClick={() => { setError(null); setPending(id); }}>
              <ModelRowLogo modelFamily="opencode" openCodeProviderId={route?.openCodeProviderId ?? "daex-" + row.id} providerModelId={route?.openCodeModelId ?? id} size={16} />
              <span className="apc-option-name">
                <span>{name}</span>
                {name !== id && <span className="apc-code">{id}</span>}
              </span>
              {plan && <span className="kit-tag">{plan}</span>}
              {reason ? <small>Not in {label}</small> : target ? <ArrowUpRight aria-hidden /> : null}
            </button>
          );
        })}</div>
      </div>
    </Dialog>
  );
}
