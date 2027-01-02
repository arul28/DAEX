/** One saved key in the list: what it is, who can use it, and, when opened, the computers it is on for. */
import { useId, type ReactNode } from "react";
import { CaretDown, Warning } from "@phosphor-icons/react";
import type { ConnectionChange, ConnectionHarness, ConnectionId, ConnectionPreferences } from "../../../../../shared/connectionPreferences";
import type { WhereScope } from "../../../../../shared/whereScope";
import { useStreamerMode } from "../../../../lib/streamerMode";
import { keyWhereLabel } from "../keys/useAccountProviderKeys";
import { maskedKeyTail, type ConnectionComputer } from "./apiConnection";
import { ConnectionComputers } from "./ConnectionComputers";
import { ConnectionMark } from "./connectionProviders";

export type ConnectionRowContext = {
  expanded: ConnectionId | null;
  expand: (key: ConnectionId | null) => void;
  machines: readonly ConnectionComputer[];
  preferences: ConnectionPreferences;
  signedIn: boolean;
  hasData: boolean;
  ready: boolean;
  readError: string | null;
  retry: () => void;
  change: (change: ConnectionChange) => Promise<void>;
};

export function ConnectionRow({ id, name, mark, host, keyTail, facts, where, harnesses, problem, context, onManage, extras = [], chat, hideAccess = false }: {
  id: ConnectionId;
  name: string;
  mark: string | null;
  /** Hidden in streamer mode. */
  host?: string;
  /** Any masked form; only its last characters show. */
  keyTail?: string;
  facts: readonly string[];
  where: WhereScope;
  harnesses: readonly ConnectionHarness[];
  problem?: string | null;
  context: ConnectionRowContext;
  onManage: () => void;
  extras?: readonly { label: string; run: () => void }[];
  chat?: ReactNode;
  /** Hide the per-agent Access panel for native keys whose provider is not a connection harness (e.g. Grok Build). */
  hideAccess?: boolean;
}) {
  const privateMode = useStreamerMode();
  const open = !hideAccess && context.signedIn && context.expanded === id;
  const panel = useId();
  const { machines, preferences, ready, change } = context;
  const tail = privateMode ? null : maskedKeyTail(keyTail);
  return (
    <div className="apc-row" data-open={open || undefined}>
      <div className="apc-row-main">
        <span className="apc-mark" aria-hidden><ConnectionMark mark={mark} name={name} /></span>
        <div className="apc-identity" data-ph-mask="">
          <strong title={name}>{name}</strong>
          <div className="apc-facts">
            {host && !privateMode && <span>{host}</span>}
            {tail && <span className="apc-code" data-streamer-private="">{tail}</span>}
            {facts.map(fact => <span key={fact}>{fact}</span>)}
            {machines.length > 0 && where.mode !== "everywhere" && where.machines.length > 0 && !facts.some(fact => fact.startsWith("Only "))
              && <span>{keyWhereLabel(where, machines)}</span>}
          </div>
          {problem && <div className="apc-problem"><Warning weight="fill" aria-hidden /> {problem}</div>}
        </div>
        <div className="apc-actions">
          {!hideAccess && context.signedIn && !problem && <button type="button" className="apc-uses" aria-expanded={open} aria-controls={open ? panel : undefined}
            onClick={() => context.expand(open ? null : id)} aria-label={`Access for ${name}`}>
            Access <CaretDown className="apc-caret" aria-hidden />
          </button>}
          {!problem && chat}
          {extras.map(({ label, run }) => <button key={label} type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={run}>{label}</button>)}
          <button type="button" className="kit-btn" data-size="sm" aria-label={`Manage ${name}`} onClick={onManage}>Manage</button>
        </div>
      </div>
      {open && !problem && <div id={panel} className="apc-row-panel">
        {context.hasData ? <ConnectionComputers id={id} name={name} where={where} harnesses={harnesses} machines={machines} preferences={preferences}
          ready={ready} change={change} readError={context.readError} retry={context.retry} />
          : <div className="apc-info apc-line" role="status">
            {context.readError ?? "Checking access…"}
            {context.readError && <button type="button" className="kit-btn" data-size="sm" onClick={context.retry}>Retry</button>}
          </div>}
      </div>}
    </div>
  );
}
