import { memo, useState } from "react";
import { ArrowUpRight, CheckCircle, Cloud, Desktop, Key, PlugsConnected, Plus, SlidersHorizontal } from "@phosphor-icons/react";
import { apiBase } from "../../../../../shared/apiConnections";
import { DAEX_CLOUD_WHERE_KEY, formatWhereLabel, whereAllowsMachine } from "../../../../../shared/whereScope";
import { useStreamerMode } from "../../../../lib/streamerMode";
import { ProviderLogo } from "../../../shared/ProviderLogos";
import { ApiConnectionDialog } from "./ApiConnectionDialog";
import { formatModelWithNickname, getModelNickname, type ApiConnection, type ConnectionActions, type ConnectionComputer } from "./apiConnection";
import "./apiConnections.css";

type Props = {
  connections: readonly ApiConnection[];
  loading?: boolean;
  machines: readonly ConnectionComputer[];
  actions: ConnectionActions;
  startChat?: (connection: ApiConnection) => void;
};

export function ApiConnections({ connections, machines, actions, startChat, loading }: Props) {
  const [editor, setEditor] = useState<{ existing?: ApiConnection } | null>(null);
  return (
    <section className="apc" aria-label="API connections">
      <div className="apc-head">
        <span className="apc-emblem"><PlugsConnected weight="duotone" size={26} /></span>
        <div>
          <h2>API connections</h2>
          <p>Use your own key with OpenAI-compatible APIs, Anthropic, Gemini and more.</p>
        </div>
        <button type="button" className="kit-btn kit-btn-primary" disabled={loading} onClick={() => setEditor({})}>
          <Plus weight="bold" /> Connect API provider
        </button>
      </div>
      {connections.length > 0 && <ConnectionRows connections={connections} machines={machines} startChat={startChat} edit={setEditor} />}
      {editor && <ApiConnectionDialog existing={editor.existing} machines={machines} actions={actions} onClose={() => setEditor(null)} />}
    </section>
  );
}

// The protocol alone doesn't identify a gateway's operator.
function connectionMark(host: string | undefined, format: ApiConnection["format"]) {
  switch (host) {
    case "generativelanguage.googleapis.com": return "gemini";
    case "api.anthropic.com": return "anthropic";
    case "api.openai.com": return "openai";
    case "openrouter.ai": return "openrouter";
    case "api.deepseek.com": return "deepseek";
    case "api.x.ai": return "xai";
    default: return format === "ollama" || format === "lmstudio" ? format : null;
  }
}

const ConnectionRows = memo(function ConnectionRows({ connections, machines, startChat, edit }: Omit<Props, "actions"> & {
  edit: (value: { existing: ApiConnection }) => void;
}) {
  const privateMode = useStreamerMode();
  return (
    <div className="apc-rows">
      {connections.map(connection => {
        const address = apiBase(connection.baseUrl);
        const mark = connectionMark(address?.hostname, connection.format);
        const cloud = whereAllowsMachine(connection.where, null, true);
        const pair = cloud && connection.where.mode === "only" && connection.where.machines.length === 2
          ? machines.find(m => m.key !== DAEX_CLOUD_WHERE_KEY && connection.where.machines.includes(m.key))
          : undefined;
        const access = pair ? pair.name + " + Cloud" : formatWhereLabel(connection.where, machines);
        const testedLabel = connection.testedModel
          ? formatModelWithNickname(connection.testedModel, getModelNickname(connection.modelNicknames, connection.testedModel))
          : undefined;
        return <div className="apc-row" key={connection.id}>
          <span className="apc-mark" data-format={connection.format} data-ph-mask="">
            {mark ? <ProviderLogo family={mark} size={23} /> : Array.from(connection.name)[0]?.toUpperCase()}
          </span>
          <div className="apc-identity" data-ph-mask="">
            <div><strong>{connection.name}</strong>
              {testedLabel
                ? <span className="apc-ok" title={testedLabel + " replied during setup"}><CheckCircle weight="fill" /> Tested</span>
                : <span>Untested</span>}
            </div>
            <div>
              {!privateMode && <span className="apc-host">{address?.host}</span>}
              {connection.keyTail && <span className="apc-code"><Key size={13} /> ••••{privateMode ? "" : connection.keyTail}</span>}
              <span>{connection.models.length} {connection.models.length === 1 ? "model" : "models"}</span>
              <span>{cloud ? <Cloud size={14} weight="duotone" /> : <Desktop size={14} />}{access}</span>
            </div>
          </div>
          <div className="apc-actions">
            <button type="button" className="kit-btn kit-btn-ghost" onClick={() => edit({ existing: connection })}> <SlidersHorizontal /> Manage</button>
            {startChat && <button type="button" className="kit-btn" onClick={() => startChat(connection)}>New chat <ArrowUpRight /></button>}
          </div>
        </div>;
      })}
    </div>
  );
});
