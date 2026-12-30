/**
 * Saved API keys for Settings: the account's rows from the shared connection
 * store, the writes, and the computers a key can be used on. Only redacted
 * rows pass through here. A typed key lives in the editor's own state.
 */
import { useEffect, useMemo } from "react";
import type { ApiConnection, ApiConnectionOperation, ApiConnectionResult } from "../../../../../shared/apiConnections";
import { nativeKeyStorageKey, type NativeKeySource } from "../../../../../shared/nativeKeyLink";
import { showConnectionWrite, useConnectionPreferences } from "../../../../hooks/useConnectionPreferences";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../../../state/accountScopedStorage";
import { refreshCloudModelCatalog } from "../../../../state/cloudModelCatalog";
import { refreshRuntimeCatalogsForMachine } from "../../../shared/ModelPicker/sharedCatalogFetch";
import { useThisMachineKeyRead } from "../../../../state/accountProjectListStore";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { ConnectionError, type ConnectionActions, type ConnectionComputer } from "./apiConnection";

async function request(operation: ApiConnectionOperation, owner: string | null | undefined): Promise<ApiConnectionResult> {
  const stamp = accountReadStamp();
  const call = window.ade?.adeCloud?.accountCall;
  if (!call || !owner) throw new ConnectionError("Sign in to manage API keys.");
  if (stamp.scope !== owner) throw new ConnectionError("Your account changed. Reopen Providers.");
  const answer = await call({ call: "apiConnections", operation, expectedUserId: owner });
  if (!isAccountReadCurrent(stamp)) throw new ConnectionError("Your account changed. Reopen Providers.");
  if (!answer.ok) throw new ConnectionError(answer.message);
  return answer.result;
}

function refreshCatalogs() {
  refreshCloudModelCatalog();
  if (!isWebClientMode()) {
    void refreshRuntimeCatalogsForMachine(null, { refreshProvider: "opencode" }).catch(() => {});
  }
}

export function useApiConnections() {
  const owner = useAccountScope();
  const store = useConnectionPreferences();
  const { connections, loaded, isCurrent, refresh } = store;
  // Another device can change these rows: the Cloud model list follows them.
  useEffect(() => {
    if (loaded) refreshCloudModelCatalog(connections);
  }, [connections, loaded]);

  const actions = useMemo<ConnectionActions>(() => {
    const check = (id?: string, revision?: string) => {
      if (!isCurrent()) throw new ConnectionError("Wait for the keys to refresh, then try again.");
      if (id && revision !== "absent" && (!revision || !connections.some(row => row.id === id && row.revision === revision))) {
        refresh();
        throw new ConnectionError("This key changed. Close the editor and choose it again.");
      }
    };
    return {
      async list(draft, _, signal) {
        signal.throwIfAborted();
        check();
        const { models = [], modelsByHarness } = await request({ action: "models", draft }, owner);
        return { models, ...(modelsByHarness ? { modelsByHarness } : {}) };
      },
      async test(draft, _, model, signal) {
        signal.throwIfAborted();
        check();
        await request({ action: "test", draft, model }, owner);
      },
      async save(draft, models, modelNicknames, testedModel, revision, modelsByHarness) {
        check(draft.id, revision);
        const { connection } = await request({ action: "save", draft, models, modelNicknames, testedModel, revision, ...(modelsByHarness ? { modelsByHarness } : {}) }, owner);
        if (!connection || connection.id !== draft.id || !connection.revision) {
          refresh();
          throw new ConnectionError("Couldn’t confirm the save. Check the API keys list before trying again.");
        }
        showConnectionWrite(connection.id, connection);
        refreshCatalogs();
        return connection;
      },
      async remove(connection) {
        if (!connection.revision) {
          refresh();
          throw new ConnectionError("Couldn’t verify this key. Reopen it before removing it.");
        }
        check(connection.id, connection.revision);
        await request({ action: "remove", id: connection.id, revision: connection.revision }, owner);
        showConnectionWrite(connection.id, null);
        refreshCatalogs();
      },
    };
  }, [connections, isCurrent, owner, refresh]);

  return { ...store, rows: connections, actions };
}

/** Keys agents keep for themselves that have no link yet. With one, the person edits that link. */
export function unlinkedKeys(rows: readonly ApiConnection[], sources: readonly NativeKeySource[]): NativeKeySource[] {
  const linked = new Set(rows.flatMap(row => row.nativeKeyRef ? [nativeKeyStorageKey(row.nativeKeyRef)] : []));
  return sources.filter(source => !linked.has(nativeKeyStorageKey(source.nativeKeyRef)));
}

/** The account's computers. Only this one can check a server on its own localhost. */
export function useConnectionComputers() {
  const { machines, machinesLoading, machinesError, retryMachines } = useIntegrationScopes();
  const web = isWebClientMode();
  const here = useThisMachineKeyRead(!web);
  const computers = useMemo<ConnectionComputer[]>(() => machines.map(machine => {
    const here = !!machine.isThisMachine && !isWebClientMode();
    return { ...machine, isThisMachine: here, canCheck: here };
  }), [machines]);
  return {
    computers, loading: machinesLoading, error: machinesError, retry: retryMachines,
    /** Whether this computer is kept separate is known, so a new key can't go to more computers than it may. */
    known: !machinesLoading && !machinesError && (web || here.settled),
  };
}
