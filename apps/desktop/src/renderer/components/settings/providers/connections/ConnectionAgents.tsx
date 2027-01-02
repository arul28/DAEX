/** Which agents may use a key. Every agent stays visible; one that can't use it says why. */
import { useId } from "react";
import type { ApiConnection } from "../../../../../shared/apiConnections";
import { directConnectionReason } from "../../../../../shared/connectionCompatibility";
import { CONNECTION_HARNESSES, type ConnectionHarness } from "../../../../../shared/connectionPreferences";
import { SettingsToggle } from "../../primitives/SettingsControls";
import { connectionHarnesses, harnessMark, HARNESS_LABELS, LINKED_KEYS } from "./connectionProviders";

/** Where an agent can use the key, from the shared rules. Both reasons set: nowhere. */
export function harnessFit(row: ApiConnection, harness: ConnectionHarness) {
  // A linked key's own agent uses the key itself: a link back to it would be a second way to the same bill.
  if (row.nativeKeyRef && LINKED_KEYS[row.nativeKeyRef.provider].harness === harness) {
    return { blocked: `${HARNESS_LABELS[harness]} already uses this key itself.`, chatOnly: false, models: 0 };
  }
  if (row.openCodeConsole && harness !== "opencode") {
    return { blocked: "Zen and Go models run only in OpenCode.", chatOnly: false, models: 0 };
  }
  const chat = directConnectionReason(row, harness, "chat");
  const cli = directConnectionReason(row, harness, "cli");
  return {
    blocked: chat !== null && cli !== null ? chat : null,
    chatOnly: chat === null && cli !== null,
    models: row.models.filter(model => directConnectionReason(row, harness, "chat", model) === null
      || directConnectionReason(row, harness, "cli", model) === null).length,
  };
}

/** The agents a new chat can start in with this key. Antigravity takes only its own key. A stale link has no computer left. */
export function chatAgents(row: ApiConnection): ConnectionHarness[] {
  if (row.where.mode === "only" && !row.where.machines.length) return [];
  return connectionHarnesses(row).filter(harness => harnessFit(row, harness).blocked === null && directConnectionReason(row, harness, "chat") === null);
}

export function ConnectionAgents({ row, selected, disabled, onChange }: {
  row: ApiConnection;
  selected: readonly ConnectionHarness[];
  disabled: boolean;
  onChange: (next: ConnectionHarness[]) => void;
}) {
  const id = useId();
  return (
    <div className="apc-agents" role="group" aria-label="Agents that can use this key">
      {CONNECTION_HARNESSES.map(harness => {
        const on = selected.includes(harness);
        const fit = harnessFit(row, harness);
        const detail = fit.blocked ?? [
          fit.chatOnly ? "Chat only" : "Chat + CLI",
          ...(row.models.length > 0 && fit.models < row.models.length ? [`${fit.models} of ${row.models.length} models`] : []),
        ].join(" · ");
        return (
          <div key={harness} className="apc-agent" data-blocked={fit.blocked && !on ? "true" : undefined}>
            <span className="apc-agent-mark" aria-hidden>{harnessMark(harness, 20)}</span>
            <label htmlFor={`${id}-${harness}`}>
              <strong>{HARNESS_LABELS[harness]}</strong>
              <small data-tone={fit.blocked && on ? "crit" : undefined}>{detail}</small>
            </label>
            {/* One that no longer fits (its API format changed) can still be turned off. */}
            <SettingsToggle id={`${id}-${harness}`} checked={on} label={HARNESS_LABELS[harness]}
              disabled={disabled || row.openCodeConsole === true || (fit.blocked !== null && !on)}
              onChange={checked => onChange(CONNECTION_HARNESSES.filter(entry => entry === harness ? checked : selected.includes(entry)))} />
          </div>
        );
      })}
    </div>
  );
}
