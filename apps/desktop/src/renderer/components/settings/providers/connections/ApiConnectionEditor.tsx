/**
 * The API key editor for any screen: Settings' own list, an agent's page.
 * Mount it to open it. It reads the account's keys and computers itself.
 */
import { useEffect, useMemo, useState } from "react";
import type { ApiConnection } from "../../../../../shared/apiConnections";
import type { ConnectionHarness } from "../../../../../shared/connectionPreferences";
import type { NativeKeyRef } from "../../../../../shared/nativeKeyLink";
import type { NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { onAccountScopeChange } from "../../../../state/accountScopedStorage";
import { Dialog } from "../../../ui/dialog";
import { ApiConnectionDialog } from "./ApiConnectionDialog";
import type { ConnectionProviderId } from "./connectionProviders";
import { NativeKeySheet } from "./NativeKeys";
import { unlinkedKeys, useApiConnections, useConnectionComputers } from "./useApiConnections";

export type ApiConnectionEditorProps = {
  /** The key to edit. Left out: add one. The editor keeps the row it opened with, so a refresh never moves a draft. */
  connection?: ApiConnection;
  /** Adding from an agent's page: that agent is on from the start, and the person sees it before saving. */
  harness?: ConnectionHarness;
  /** Adding with the provider already chosen. */
  provider?: ConnectionProviderId;
  /** Adding a link to a key an agent already keeps, for other agents. */
  link?: NativeKeyRef;
  /** The agents that already hold a key of their own. */
  nativeKeys?: ReadonlySet<NativeKeyProvider>;
  onSaved?: (saved: ApiConnection) => void;
  onRemoved?: (id: string) => void;
  onClose: () => void;
};

export function ApiConnectionEditor({ connection, harness, provider, link, nativeKeys, onSaved, onRemoved, onClose }: ApiConnectionEditorProps) {
  const [existing] = useState(connection);
  const [native, setNative] = useState<NativeKeyProvider | null>(null);
  const { rows, actions, nativeKeys: sources, hasData, loaded, error, refresh } = useApiConnections();
  const { computers, known, error: computersError, retry } = useConnectionComputers();
  const names = useMemo(() => rows.filter(row => row.id !== existing?.id).map(row => row.name), [existing, rows]);
  // A key typed for one account must never be saved to another.
  useEffect(() => onAccountScopeChange(onClose), [onClose]);
  const linkable = useMemo(() => unlinkedKeys(rows, sources), [rows, sources]);
  if (native) return <NativeKeySheet provider={native} onClose={onClose} />;
  // Only wait for the first answer. Never unmount a draft during a refresh.
  if (!hasData) return <Dialog open title="API keys" onOpenChange={open => { if (!open) onClose(); }}
    actions={error ? [{ label: "Retry", onClick: refresh }] : []}>
    <p role="status">{error ?? "Checking keys…"}</p>
  </Dialog>;
  const current = existing && rows.find(row => row.id === existing.id);
  const replaced = !!existing && (!current?.revision || existing.revision !== current.revision);
  const staleLink = !!existing?.nativeKeyRef && current?.where.mode === "only" && !current.where.machines.length;
  const changed = replaced || (!!current && !staleLink && JSON.stringify(current.where) !== JSON.stringify(existing?.where));
  return <ApiConnectionDialog existing={existing} machines={computers} machinesKnown={known} machinesError={computersError} onRetryMachines={retry} actions={actions} names={names} startWith={provider} harness={harness}
    ready={loaded && !changed} readError={error ?? (changed ? "This key changed. Close the editor and choose it again." : null)}
    retryRead={refresh} staleLink={staleLink}
    sources={linkable} link={link} nativeKeys={nativeKeys} onNativeKey={setNative} onSaved={onSaved} onRemoved={onRemoved} onClose={onClose} />;
}
