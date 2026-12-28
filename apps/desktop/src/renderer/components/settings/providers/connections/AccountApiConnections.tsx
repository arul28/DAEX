import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Cpu } from "@phosphor-icons/react";
import { type ApiConnectionOperation, type ApiConnectionResult } from "../../../../../shared/apiConnections";
import { encodeOpenCodeRegistryId } from "../../../../../shared/modelRegistry";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine } from "../../../../../shared/whereScope";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../../../state/accountScopedStorage";
import { refreshCloudModelCatalog } from "../../../../state/cloudModelCatalog";
import { refreshRuntimeCatalogsForMachine } from "../../../shared/ModelPicker/sharedCatalogFetch";
import { ModelRowLogo } from "../../../shared/ProviderLogos";
import { registerAccountOwnedCache } from "../../../../state/accountOwnedCaches";
import { useAppStore } from "../../../../state/appStore";
import { useHomeComposerDraftStore } from "../../../home/homeLayout";
import { Dialog } from "../../../ui/dialog";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { useLeaveSettingsForHome } from "../../useLeaveSettingsForHome";
import { ConnectionError, getModelNickname, type ApiConnection, type ConnectionActions } from "./apiConnection";
import { ApiConnections } from "./ApiConnections";

async function request(operation: ApiConnectionOperation): Promise<ApiConnectionResult> {
  const stamp = accountReadStamp();
  const call = window.ade?.adeCloud?.accountCall;
  if (!call) throw new ConnectionError("Sign in to manage API connections.");
  const answer = await call({ call: "apiConnections", operation });
  if (!isAccountReadCurrent(stamp)) throw new ConnectionError("Your account changed. Reopen Providers.");
  if (!answer.ok) throw new ConnectionError(answer.message);
  return answer.result;
}

// Share a short-lived, redacted snapshot across Settings and OpenCode. No
// credentials or drafts in stores, persistent caches, or background polling.
let snapshot: { rows: ApiConnection[]; at: number } | null = null;
let readingList: Promise<ApiConnection[]> | null = null;
registerAccountOwnedCache("settings: api connections", () => {
  snapshot = null;
  readingList = null;
});

function loadConnections(): Promise<ApiConnection[]> {
  if (readingList) return readingList;
  const pending = request({ action: "list" }).then(r => {
    const rows = r.connections ?? [];
    if (pending === readingList) {
      snapshot = { rows, at: Date.now() };
      refreshCloudModelCatalog(rows);
    }
    return snapshot?.rows ?? [];
  }).finally(() => { if (pending === readingList) readingList = null; });
  readingList = pending;
  return pending;
}

function updateCatalogs(rows: ApiConnection[]) {
  snapshot = { rows, at: Date.now() };
  readingList = null;
  refreshCloudModelCatalog();
  if (!isWebClientMode()) {
    void refreshRuntimeCatalogsForMachine(null, { refreshProvider: "opencode" }).catch(() => {});
  }
}

export function AccountApiConnections() {
  const owner = useAccountScope();
  return <ConnectionPanel key={owner ?? "guest"} />;
}

function ConnectionPanel() {
  const [rows, setRows] = useState<ApiConnection[]>(() => snapshot?.rows ?? []);
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState(!snapshot);
  const [retry, setRetry] = useState(0);
  const [launch, setLaunch] = useState<ApiConnection>();
  const [runOn, setRunOn] = useState("");
  const [search, setSearch] = useState("");
  const { machines, machinesLoading, machinesError, retryMachines } = useIntegrationScopes();
  const choices = useMemo(() => machines.map(m => ({
    ...m, isThisMachine: !!m.isThisMachine && !isWebClientMode(), canCheck: !!m.isThisMachine && !isWebClientMode(),
  })), [machines]);
  const launchChoices = useMemo(() => {
    if (!launch) return [];
    const term = search.trim().toLowerCase();
    if (!term) return launch.models;
    return launch.models.filter(id => {
      if (id.toLowerCase().includes(term)) return true;
      const nickname = getModelNickname(launch.modelNicknames, id);
      return nickname ? nickname.toLowerCase().includes(term) : false;
    });
  }, [launch, search]);
  const leave = useLeaveSettingsForHome();
  const start = useCallback((row: ApiConnection) => { setSearch(""); setRunOn(""); setLaunch(row); }, []);
  const targets = useMemo(() => launch ? choices.filter(m =>
    whereAllowsMachine(launch.where, m.key, m.key === DAEX_CLOUD_WHERE_KEY, m.keptSeparate)
  ) : [], [choices, launch]);
  const target = runOn ? targets.find(m => m.key === runOn)
    : targets.find(m => m.canCheck) ?? targets.find(m => m.key === DAEX_CLOUD_WHERE_KEY) ?? targets[0];
  const open = (connection: ApiConnection, model: string) => {
    if (!target) return;
    useHomeComposerDraftStore.getState().requestModel(encodeOpenCodeRegistryId("daex-" + connection.id, model),
      target.key === DAEX_CLOUD_WHERE_KEY ? null : target.canCheck ? "local" : target.key);
    useAppStore.getState().setShowWelcome(true);
    setLaunch(undefined);
    leave();
  };

  useEffect(() => {
    if (!retry && snapshot && Date.now() - snapshot.at < 15_000) return;
    let live = true;
    setReading(!snapshot);
    setError(undefined);
    void loadConnections().then(result => {
      if (live) setRows(result);
    }).catch(err => {
      if (live) setError(err instanceof ConnectionError ? err.message : "Couldn’t load your API connections.");
    }).finally(() => { if (live) setReading(false); });
    return () => { live = false; };
  }, [retry]);

  const actions = useMemo<ConnectionActions>(() => ({
    async list(draft, _, signal) {
      signal.throwIfAborted();
      const result = await request({ action: "models", draft });
      return result.models ?? [];
    },
    async test(draft, _, model, signal) {
      signal.throwIfAborted();
      await request({ action: "test", draft, model });
    },
    async save(draft, models, modelNicknames, testedModel, revision) {
      const { connection } = await request({ action: "save", draft, models, modelNicknames, testedModel, revision });
      if (!connection) throw new ConnectionError("Refresh Providers to check whether this connection was saved.");
      const next = [connection, ...(snapshot?.rows ?? []).filter(r => r.id !== connection.id)];
      updateCatalogs(next);
      setRows(next);
    },
    async remove(connection) {
      if (!connection.revision) throw new ConnectionError("Refresh Providers to remove this connection.");
      await request({ action: "remove", id: connection.id, revision: connection.revision });
      const next = (snapshot?.rows ?? []).filter(r => r.id !== connection.id);
      updateCatalogs(next);
      setRows(next);
    },
  }), []);

  return (
    <div id="api-connections" data-settings-anchor="api-connections">
      <ApiConnections machines={choices} connections={rows} actions={actions}
        loading={reading || machinesLoading} startChat={start} />
      {(error || machinesError) && <div className="apc-info" role="status">
        {error || machinesError} <button type="button" className="kit-btn kit-btn-ghost" onClick={() => {
          if (error) setRetry(n => n + 1);
          if (machinesError) retryMachines();
        }}>Retry</button>
      </div>}
      {launch && <Dialog open title="Choose a model" icon={<Cpu size={20} />} width={440}
        description={launch.name + " · Runs with OpenCode"} onOpenChange={v => { if (!v) setLaunch(undefined); }}>
        <div className="apc-fields" data-ph-mask="">
          {targets.length > 1 ? <label>Run on
            <select className="kit-input" value={target?.key ?? ""} onChange={e => setRunOn(e.target.value)}>
              {targets.map(m => <option key={m.key} value={m.key}>{m.name}</option>)}
            </select>
          </label> : target ? <small>Runs on {target.name}</small> : null}
          {!target && <small>No available computer has access. Check this connection’s computer settings.</small>}
          {launch.models.length > 8 && <input type="search" className="kit-input" value={search} placeholder="Search models" aria-label="Search models" onChange={e => setSearch(e.target.value)} />}
          {launchChoices.length === 0 && <small>No matching models.</small>}
          {launchChoices.length > 100 && <small>Showing up to 100 matches. Search for a specific model.</small>}
          <div className="apc-launch-options">{launchChoices.slice(0, 100).map(id => {
            const nickname = getModelNickname(launch.modelNicknames, id);
            const showNickname = Boolean(nickname && nickname !== id);
            return <button key={id} type="button" className="kit-btn" disabled={!target} onClick={() => open(launch, id)}>
              <ModelRowLogo modelFamily="opencode" openCodeProviderId={"daex-" + launch.id} providerModelId={id} size={16} />
              <span className="apc-launch-label">
                <span className={showNickname ? "apc-launch-name" : "apc-code"}>{showNickname ? nickname : id}</span>
                {showNickname && <span className="apc-model-id apc-code">{id}</span>}
              </span>
              <ArrowUpRight />
            </button>;
          })}</div>
        </div>
      </Dialog>}
    </div>
  );
}
