/**
 * One tool's connections on one computer (or on DAEX Cloud), with the writes a
 * Settings page makes. Every write is one the person asked for. A failed one
 * leaves the page on the saved state and says why.
 */
import { useCallback, useMemo, useState } from "react";
import { BRAND } from "../../../../../shared/brand";
import {
  isConnectionEnabled, preferredConnection,
  type ConnectionChange, type ConnectionHarness, type ConnectionId, type ConnectionSelection, type ConnectionTarget,
} from "../../../../../shared/connectionPreferences";
import { DAEX_CLOUD_WHERE_KEY } from "../../../../../shared/whereScope";
import { useConnectionPreferences } from "../../../../hooks/useConnectionPreferences";
import { useAccountScope } from "../../../../state/accountScopedStorage";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { providerActionMessage } from "../providerErrorMessage";
import { apiDefaultSelection, defaultNeedsConfirm, harnessConnections, isSelectedConnection, type HarnessConnection, type LinkableKey } from "./connectionChoices";

type ChangeBody = ConnectionChange extends infer Change ? Change extends ConnectionTarget ? Omit<Change, keyof ConnectionTarget> : never : never;

export type HarnessConnections = {
  harness: ConnectionHarness;
  /** The place in a sentence. */
  placeName: string;
  onCloud: boolean;
  /** Saved API connections this tool may use. */
  used: HarnessConnection[];
  /** Saved API connections it could use, and nobody turned on for it. */
  addable: HarnessConnection[];
  /** Keys other tools keep, that it could use through a link nobody made yet. */
  linkable: LinkableKey[];
  /** The default for new chats when it is an API connection; null when the computer's own registry says it. */
  apiDefault: ConnectionSelection | null;
  /** The account's saved default of any kind. A computer whose own default differs starts no new chat by itself. */
  savedDefault: ConnectionSelection | null;
  /** That connection. Null when it was deleted or no longer allows this tool. */
  apiDefaultRow: HarnessConnection | null;
  /** The default names no version, or an older one: the person must confirm it before new chats use it. */
  apiDefaultStale: boolean;
  loading: boolean;
  signedIn: boolean;
  /** Why nothing can be changed now. The controls stay, dimmed. */
  lockedReason: string | null;
  /** The saved choices could not be read, so asking again can help. */
  readFailed: boolean;
  saving: boolean;
  error: string | null;
  refresh: () => void;
  enabled: (id: ConnectionId) => boolean;
  preferred: (source: string) => ConnectionSelection | null;
  /** A missing key version must leave the last confirmed choice intact. */
  setEnabled: (id: ConnectionId, enabled: boolean) => Promise<boolean>;
  makeDefault: (selection: ConnectionSelection) => Promise<boolean>;
  prefer: (selection: ConnectionSelection) => Promise<boolean>;
  clearDefault: (source: string) => Promise<boolean>;
};

export function useHarnessConnections({ harness, machineKey, placeName }: {
  harness: ConnectionHarness;
  /** `useKeyPlace().whereKey`: the account's key for the computer, or `DAEX_CLOUD_WHERE_KEY`. Null while unknown. */
  machineKey: string | null;
  placeName: string;
}): HarnessConnections {
  const { preferences, connections, nativeKeys, hasData, error, refresh, change } = useConnectionPreferences();
  const signedIn = Boolean(useAccountScope());
  const { machines, machinesLoading, machinesError, retryMachines } = useIntegrationScopes();
  const needsMachine = signedIn && !!machineKey && machineKey !== DAEX_CLOUD_WHERE_KEY;
  const readError = error ?? (needsMachine ? machinesError : null);
  // Before the first answer, nothing is known: an empty list is not "everything is on".
  const loading = signedIn && !readError && (!hasData || (needsMachine && machinesLoading));
  const keptSeparate = machines.some((entry) => entry.key === machineKey && entry.keptSeparate);
  const target = useMemo<ConnectionTarget | null>(() => (machineKey ? { machineKey, harness } : null), [harness, machineKey]);
  const [saving, setSaving] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);

  const { used, addable, linkable } = useMemo(
    () => harnessConnections(connections, nativeKeys, target, harness, { name: placeName, keptSeparate }),
    [connections, harness, keptSeparate, nativeKeys, placeName, target],
  );
  const apiDefault = useMemo(() => (target ? apiDefaultSelection(preferences, target) : null), [preferences, target]);
  const savedDefault = target ? preferredConnection(preferences, target) ?? null : null;
  const apiDefaultRow = apiDefault ? used.find((entry) => isSelectedConnection(apiDefault, entry)) ?? null : null;
  const lockedReason = readError ?? (loading ? "Checking connections…"
    : !signedIn ? `Sign in to ${BRAND.NAME} to choose which connections new chats can use.`
      : target ? null : `Sign in to ${BRAND.NAME} on ${placeName} to choose which connections new chats can use there.`);

  const write = useCallback(async (body: ChangeBody): Promise<boolean> => {
    if (!target || lockedReason) return false;
    setSaving(true);
    setWriteError(null);
    try {
      await change({ ...target, ...body } as ConnectionChange);
      return true;
    } catch (err) {
      setWriteError(providerActionMessage(err, "That change was not saved. Try again."));
      return false;
    } finally {
      setSaving(false);
    }
  }, [change, lockedReason, target]);

  const retry = useCallback(() => {
    setWriteError(null);
    if (needsMachine && machinesError) retryMachines();
    refresh();
  }, [machinesError, needsMachine, refresh, retryMachines]);

  return useMemo(() => ({
    harness, placeName, onCloud: machineKey === DAEX_CLOUD_WHERE_KEY, used, addable, linkable, apiDefault, savedDefault, apiDefaultRow,
    apiDefaultStale: Boolean(apiDefault && apiDefaultRow && defaultNeedsConfirm(apiDefault, apiDefaultRow.row.revision)),
    loading, signedIn, lockedReason, readFailed: readError !== null, saving, error: writeError, refresh: retry,
    enabled: (id) => !target || isConnectionEnabled(preferences, target, id),
    preferred: (source) => (target ? preferredConnection(preferences, target, source) ?? null : null),
    setEnabled: (id, enabled) => write({ kind: "enabled", id, enabled }),
    makeDefault: async (selection) => {
      if (selection.keyVersion || selection.id.startsWith("account:")) return write({ kind: "default", selection, forNewChats: true });
      setWriteError("Couldn’t verify this key. Check it again before making it the default.");
      return false;
    },
    prefer: (selection) => write({ kind: "default", selection, forNewChats: false }),
    clearDefault: (source) => write({ kind: "clearDefault", source }),
  }), [addable, apiDefault, apiDefaultRow, harness, linkable, loading, lockedReason, machineKey, placeName, preferences, readError, retry, savedDefault, saving, signedIn, target, used, write, writeError]);
}
