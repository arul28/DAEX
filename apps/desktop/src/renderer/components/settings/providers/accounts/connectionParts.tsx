/**
 * The pieces every connection in Settings shares: its switch for new chats,
 * what "off" means with the chats that still use it, and the choice of a
 * default. An account card, a key row and a saved API connection all use them.
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import type { ConnectionId, ConnectionSelection } from "../../../../../shared/connectionPreferences";
import type { AgentChatSessionSummary } from "../../../../../shared/types";
import { listAgentChatSessionsCached } from "../../../../lib/agentChatSessionListCache";
import { openChatInWork } from "../../../../lib/workSessionRequests";
import { SettingsToggle } from "../../primitives/SettingsControls";
import { useSettingsProjectPin } from "../../ProjectCopyScope";
import { chatUsesConnection } from "./connectionChoices";
import type { HarnessConnections } from "./useHarnessConnections";
import "./connections.css";

/** Off stops new chats only. It never moves the default and never touches a running chat. */
export function ConnectionSwitch({ connections, id, name, blockedReason = null }: {
  connections: HarnessConnections;
  id: ConnectionId;
  name: string;
  /** It can't run here at all, so there is nothing to turn on. */
  blockedReason?: string | null;
}) {
  const reasonId = useId();
  const on = connections.enabled(id) && !blockedReason;
  const reason = blockedReason ?? connections.lockedReason;
  const scope = connections.onCloud ? "every cloud computer" : connections.placeName;
  return (
    <span className="ade-cx-switch" data-locked={reason ? "true" : undefined}
      title={reason ?? (on ? `New chats on ${scope} can use it.` : `New chats on ${scope} can't use it.`)}
      aria-describedby={reason ? reasonId : undefined}>
      <span>{on ? "On for new chats" : "Off for new chats"}</span>
      <SettingsToggle checked={on} label={`${name}: on for new chats on ${scope}`}
        disabled={reason !== null || connections.loading || connections.saving}
        onChange={(next) => void connections.setEnabled(id, next)} />
      {reason ? <span id={reasonId} className="sr-only">{reason}</span> : null}
    </span>
  );
}

const CHATS_SHOWN = 3;

/** Under a connection that is off: what that means, and the open chats that still run on it. */
export function ConnectionOffNote({ connections, id }: { connections: HarnessConnections; id: ConnectionId }) {
  const pin = useSettingsProjectPin();
  const pinKey = pin?.key ?? null;
  const { harness } = connections;
  const [chats, setChats] = useState<AgentChatSessionSummary[]>([]);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let live = true;
    setChats([]);
    setAll(false);
    // Only the open project's chats can be read. No answer means no list, never "none".
    if (pin) {
      void listAgentChatSessionsCached({ includeArchived: false }, { ttlMs: 15_000 }, pin).then(
        (rows) => { if (live) setChats(rows.filter((chat) => chatUsesConnection(chat, harness, id))); },
        () => undefined,
      );
    }
    return () => { live = false; };
    // Keyed on the computer: a rebuilt pin is the same one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [harness, id, pinKey]);
  const shown = all ? chats : chats.slice(0, CHATS_SHOWN);
  return (
    <div className="ade-cx-off">
      <span>
        New chats {connections.onCloud ? "on any cloud computer" : `on ${connections.placeName}`} can't use it.{" "}
        {chats.length ? `${chats.length === 1 ? "1 chat" : `${chats.length} chats`} in this project still ${chats.length === 1 ? "uses" : "use"} it and can continue:` : "Chats that already use it can continue."}
      </span>
      {shown.length ? (
        <ul>
          {shown.map((chat) => (
            <li key={chat.sessionId}>
              <button type="button" data-ph-mask="" onClick={() => openChatInWork({ chatSessionId: chat.sessionId, laneId: chat.laneId }, pin)}>
                {chat.title?.trim() || "Untitled chat"}
              </button>
            </li>
          ))}
          {shown.length < chats.length ? <li><button type="button" onClick={() => setAll(true)}>Show {chats.length - shown.length} more</button></li> : null}
        </ul>
      ) : null}
    </div>
  );
}

export type ConnectionOption = { id: ConnectionId; label: string; off: boolean; keyVersion?: string };
export type ConnectionSource = { id: string; label: string; options: ConnectionOption[] };

function ConnectionSelect({ value, placeholder, sources, label, disabled, title, onPick }: {
  value: ConnectionId | null;
  /** Said while nothing in the list is the choice. */
  placeholder: string;
  sources: readonly ConnectionSource[];
  label: string;
  disabled: boolean;
  title?: string;
  onPick: (selection: ConnectionSelection) => void;
}) {
  const choices = sources.flatMap((source) => source.options.map((option) => ({ ...option, source: source.id })));
  const known = choices.some((option) => option.id === value);
  const options = (source: ConnectionSource) => source.options.map((option) => (
    // An off connection stays in the list, so nobody has to look for it.
    <option key={option.id} value={option.id} disabled={option.off && option.id !== value}>{option.label}{option.off ? " (off)" : ""}</option>
  ));
  return (
    <select className="ade-settings-select ade-cx-select" aria-label={label} data-ph-mask="" disabled={disabled} title={title}
      value={known ? value! : ""}
      onChange={(event) => {
        const picked = choices.find((option) => option.id === event.target.value);
        if (picked) onPick({ source: picked.source, id: picked.id, ...(picked.keyVersion ? { keyVersion: picked.keyVersion } : {}) });
      }}>
      {known ? null : <option value="">{placeholder}</option>}
      {sources.length === 1 ? options(sources[0]!) : sources.map((source) => <optgroup key={source.id} label={source.label}>{options(source)}</optgroup>)}
    </select>
  );
}

/** "New chats use …", and which connection each other source starts with in the model picker. */
export function ConnectionDefaults({ connections, sources, current, placeholder = "Choose a connection", busy = false, onPick, children }: {
  connections: HarnessConnections;
  sources: readonly ConnectionSource[];
  current: ConnectionId | null;
  placeholder?: string;
  busy?: boolean;
  onPick: (selection: ConnectionSelection) => void;
  children?: ReactNode;
}) {
  const filled = sources.filter((source) => source.options.length > 0);
  const count = filled.reduce((sum, source) => sum + source.options.length, 0);
  const isCurrent = (source: ConnectionSource) => source.options.some((option) => option.id === current);
  // One connection that is already the default is nothing to pick.
  const showDefault = count > 1 || (count === 1 && !filled.some(isCurrent));
  // The default already says what its own source starts with, unless that tab has another first choice. With none, Smart balance picks or the choice comes first.
  const others = current === null ? [] : filled.filter((source) => source.options.length > 1
    && (!isCurrent(source) || (connections.preferred(source.id)?.id ?? current) !== current));
  if (!showDefault && !children) return null;
  return (
    <div className="ade-cx-defaults" role="group" aria-label="New chats">
      <div>
        {showDefault ? (
          <label>
            <span>New chats use</span>
            <ConnectionSelect value={current} placeholder={placeholder} sources={filled} disabled={busy}
              label={`The connection new chats use on ${connections.placeName}`} onPick={onPick} />
          </label>
        ) : null}
        {children}
      </div>
      {others.length ? (
        <details>
          <summary>First choice in other sources</summary>
          <p>In the model picker, each source starts with this connection. This doesn't change the default.</p>
          {others.map((source) => (
            <label key={source.id}>
              <span data-ph-mask="">{source.label}</span>
              <ConnectionSelect value={connections.preferred(source.id)?.id ?? null} placeholder="Not set" sources={[source]}
                disabled={connections.lockedReason !== null || connections.loading || connections.saving} title={connections.lockedReason ?? undefined}
                label={`First choice for ${source.label}`} onPick={(selection) => void connections.prefer(selection)} />
            </label>
          ))}
        </details>
      ) : null}
    </div>
  );
}
