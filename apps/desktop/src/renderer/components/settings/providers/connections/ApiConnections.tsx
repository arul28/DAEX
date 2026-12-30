/** The one list of the account's API keys: connections made here, and the keys agents keep for themselves. */
import { useEffect, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowUpRight, Plus } from "@phosphor-icons/react";
import type { NativeKeyRef, NativeKeySource } from "../../../../../shared/nativeKeyLink";
import { parseApiKeyConnectTarget, type NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import type { ConnectionId } from "../../../../../shared/connectionPreferences";
import type { ApiConnection } from "./apiConnection";
import { ApiConnectionEditor } from "./ApiConnectionEditor";
import { ProviderChoices } from "./ApiConnectionDialog";
import { chatAgents } from "./ConnectionAgents";
import { ConnectionRow, type ConnectionRowContext } from "./ConnectionRow";
import { ConnectionSearch } from "./ConnectionSearch";
import { HARNESS_LABELS, connectionHarnesses, connectionHost, linkedKeyLabel, providerOfConnection, type ConnectionProviderId } from "./connectionProviders";
import { NativeKeyRow, nativeKeyShows, NativeKeySheet, type NativeKeys } from "./NativeKeys";
import "./apiConnections.css";

export function ApiConnections({ connections, sources, native, context, loading, signedIn, startChat, notice }: {
  connections: readonly ApiConnection[];
  /** Keys agents keep for themselves that have no link yet. */
  sources: readonly NativeKeySource[];
  native: NativeKeys;
  context: Omit<ConnectionRowContext, "expanded" | "expand" | "signedIn">;
  loading: boolean;
  signedIn: boolean;
  startChat: (connection: ApiConnection) => void;
  notice?: ReactNode;
}) {
  const [editor, setEditor] = useState<{ existing?: ApiConnection; provider?: ConnectionProviderId; link?: NativeKeyRef } | null>(null);
  const [managing, setManaging] = useState<{ provider: NativeKeyProvider; forCloud?: boolean } | null>(null);
  const location = useLocation();
  const navigate = useNavigate();
  // Consume the request once. Refreshing the list or closing the sheet must
  // not reopen it, and a link must never overwrite an editor already in use.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const connect = parseApiKeyConnectTarget(params.get("connect"));
    if (!signedIn || !connect) return;
    const forCloud = params.get("for") === "cloud";
    params.delete("connect");
    params.delete("for");
    navigate({ pathname: location.pathname, search: params.toString(), hash: location.hash },
      { replace: true, state: location.state });
    if (managing || editor) return;
    if (connect === "opencode") setEditor({ provider: "opencode-console" });
    else setManaging({ provider: connect, forCloud });
  }, [editor, location, managing, navigate, signedIn]);
  const nativeRows = native.list.filter(nativeKeyShows);
  const total = connections.length + nativeRows.length;
  const [expanded, expand] = useState<ConnectionId | null>(null);
  const rowContext = { ...context, signedIn, expanded, expand };
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const matches = (...labels: (string | undefined)[]) => labels.some(label => label?.toLowerCase().includes(query));
  const saved = query ? connections.filter(row => matches(row.name, providerOfConnection(row).label,
    row.nativeKeyRef && linkedKeyLabel(row.nativeKeyRef), ...connectionHarnesses(row).map(agent => HARNESS_LABELS[agent]))) : connections;
  const builtIn = query ? nativeRows.filter(keys => matches(keys.saved?.label, keys.spec.name, HARNESS_LABELS[keys.provider])) : nativeRows;
  // DAEX Web with no computer connected can't read these at all: that is no fault to report.
  const unread = native.wholeCloud ? [] : native.list.filter(keys => keys.error && !nativeKeyShows(keys));
  const empty = signedIn && !loading && !native.loading && !context.readError && !unread.length && total === 0;
  return (
    <section className="apc" aria-label="API keys">
      <div className="apc-toolbar">
        {total > 5 || search ? <ConnectionSearch label="Search keys, providers or agents" value={search}
          onChange={value => { expand(null); setSearch(value); }} /> :
          <span>{total ? `${total} saved ${total === 1 ? "key" : "keys"}` : empty ? "Choose a provider"
            : loading || (signedIn && native.loading && !context.readError) ? "Checking keys…" : "API keys"}</span>}
        {signedIn && <button type="button" className="kit-btn kit-btn-primary" disabled={loading} onClick={() => setEditor({})}><Plus weight="bold" aria-hidden /> Add API key</button>}
      </div>
      {notice}
      {query && !loading && !context.readError && !native.loading && !saved.length && !builtIn.length && <p className="apc-info" role="status">
        No matching keys.
      </p>}
      {saved.length + builtIn.length > 0 && <div className="ade-modern-rows apc-rows">
        {saved.map(row => {
          const canChat = chatAgents(row).length > 0;
          return <ConnectionRow key={row.id} id={`api:${row.id}`} name={row.name} mark={providerOfConnection(row).mark}
            host={connectionHost(row.baseUrl)} keyTail={row.nativeKeyRef ? undefined : row.keyTail}
            facts={[...(row.nativeKeyRef ? [`Uses ${linkedKeyLabel(row.nativeKeyRef)}`] : []), `${row.models.length} ${row.models.length === 1 ? "model" : "models"}`]}
            problem={row.nativeKeyRef && row.where.mode === "only" && !row.where.machines.length
              ? `${linkedKeyLabel(row.nativeKeyRef)} changed. Remove this link and add it again.` : null}
            where={row.where} harnesses={connectionHarnesses(row)} context={rowContext}
            onManage={() => setEditor({ existing: row })}
            chat={canChat ? <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => startChat(row)}>New chat <ArrowUpRight aria-hidden /></button> : undefined} />;
        })}
        {builtIn.map(keys => {
          const link = sources.find(({ nativeKeyRef }) => nativeKeyRef.provider === keys.spec.store && nativeKeyRef.credentialId === "default")?.nativeKeyRef;
          return <NativeKeyRow key={keys.provider} keys={keys} context={rowContext}
            onLink={link && !keys.error && !keys.saved?.rejectedAt ? () => setEditor({ link }) : undefined}
            onManage={() => setManaging({ provider: keys.spec.store })} />;
        })}
      </div>}
      {signedIn && unread.length > 0 && <div className="apc-info apc-line" role="status">
        Couldn’t check your saved {unread.map(keys => keys.spec.name).join(", ")}.
        <button type="button" className="kit-btn" data-size="sm" onClick={() => { for (const keys of unread) void keys.reload(); }}>Retry</button>
      </div>}
      {empty && <ProviderChoices compact onPick={provider => setEditor({ provider })} />}
      {editor && <ApiConnectionEditor connection={editor.existing} provider={editor.provider} link={editor.link} nativeKeys={native.saved} onSaved={() => setSearch("")} onClose={() => setEditor(null)} />}
      {managing && <NativeKeySheet provider={managing.provider} forCloud={managing.forCloud} on={native} onClose={() => setManaging(null)} />}
    </section>
  );
}
