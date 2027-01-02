/** Edit access for one computer at a time. Existing chats keep their key. */
import { useId, useState } from "react";
import { BRAND } from "../../../../../shared/brand";
import {
  isConnectionEnabled, preferredConnection, type ConnectionChange, type ConnectionHarness, type ConnectionId, type ConnectionPreferences,
} from "../../../../../shared/connectionPreferences";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine, type WhereScope } from "../../../../../shared/whereScope";
import { CloudMark } from "../../../remoteTargets/cloudBrand";
import { MachineAvatar, machineFormFactor } from "../../../remoteTargets/MachineIdentity";
import { SettingsSelect, SettingsToggle } from "../../primitives/SettingsControls";
import type { ConnectionComputer } from "./apiConnection";
import { harnessMark, HARNESS_LABELS } from "./connectionProviders";
import "./apiConnections.css";

export function computerHasKey(where: WhereScope, machine: ConnectionComputer): boolean {
  return whereAllowsMachine(where, machine.key, machine.key === DAEX_CLOUD_WHERE_KEY, machine.keptSeparate);
}

export function ConnectionComputers({ id, name, where, harnesses, machines, preferences, ready, readError, retry, change }: {
  id: ConnectionId;
  name: string;
  where: WhereScope;
  harnesses: readonly ConnectionHarness[];
  machines: readonly ConnectionComputer[];
  preferences: ConnectionPreferences;
  /** The choices were read. Until then no switch shows a guess the person could act on. */
  ready: boolean;
  readError: string | null;
  retry: () => void;
  change: (change: ConnectionChange) => Promise<void>;
}) {
  const [selected, select] = useState<string>();
  const [saving, setSaving] = useState<{ machineKey: string; harness: ConnectionHarness; enabled: boolean }>();
  const [error, setError] = useState<string>();
  const switchId = useId();
  const available = machines.filter(m => computerHasKey(where, m));
  const machine = selected === undefined
    ? available.find(m => m.isThisMachine) ?? available[0]
    : available.find(m => m.key === selected);
  const label = (m: ConnectionComputer) => m.key === DAEX_CLOUD_WHERE_KEY ? BRAND.CLOUD_NAME : m.name;
  const choose = (key: string) => { setError(undefined); select(key); };
  const update = async (machineKey: string, harness: ConnectionHarness, enabled: boolean) => {
    if (saving || !ready) return;
    setSaving({ machineKey, harness, enabled });
    setError(undefined);
    try {
      await change({ machineKey, harness, kind: "enabled", id, enabled });
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Couldn’t save access. Try again.");
    } finally {
      setSaving(undefined);
    }
  };
  if (!harnesses.length) return <p className="apc-info">Choose agents in Manage.</p>;
  const issue = readError ?? error;
  const notice = issue && <div role="alert" className="apc-error apc-line">{issue}
    <button className="kit-btn" type="button" data-size="sm" onClick={() => { setError(undefined); retry(); }}>Retry</button>
  </div>;
  if (!available.length) return notice || <p className="apc-info">{ready ? "No available computer has this key." : "Checking computers…"}</p>;
  return (
    <div className="apc-computers">
      <div className="apc-access-pane">
        <div className="apc-devices" role="group" aria-label="Computers">
          {available.map(m => (
            <button type="button" key={m.key} disabled={!!saving} aria-pressed={machine?.key === m.key}
              title={label(m)} onClick={() => choose(m.key)}>
              <span className="apc-machine-mark" aria-hidden>
                {m.key === DAEX_CLOUD_WHERE_KEY ? <CloudMark size={18} brand /> :
                  <MachineAvatar colorKey={m.key} name={m.name} size={18}
                    platform={m.platform === "mac" || m.platform === "windows" || m.platform === "linux" ? m.platform : "unknown"}
                    formFactor={machineFormFactor({ name: m.name })} />}
              </span>
              <span data-ph-mask="">{label(m)}</span>
            </button>
          ))}
        </div>
        <div className="apc-device-select" data-ph-mask="">
          <SettingsSelect ariaLabel="Computer" value={machine?.key ?? ""} disabled={!!saving}
            options={[...(!machine ? [{ value: "", label: "Choose a computer" }] : []),
              ...available.map(m => ({ value: m.key, label: label(m) }))]}
            onChange={choose} style={{ width: "100%", height: 36 }} />
        </div>
        <div className="apc-permissions">
          {!machine ? <p className="apc-info">Choose another computer.</p>
            : <div role="group" aria-label={`Agents on ${label(machine)}`}>
                {harnesses.map(harness => {
                  const target = { machineKey: machine.key, harness };
                  const pending = saving?.machineKey === machine.key && saving.harness === harness;
                  const on = pending ? saving.enabled : isConnectionEnabled(preferences, target, id);
                  const isDefault = preferredConnection(preferences, target)?.id === id;
                  return (
                    <div key={harness} className="apc-permission">
                      <label htmlFor={`${switchId}-${harness}`}>
                        {harnessMark(harness, 18)}
                        <span>{HARNESS_LABELS[harness]}</span>
                        {isDefault && <small data-tone={on ? undefined : "warn"}>{on ? "Default" : "Default is off"}</small>}
                      </label>
                      <SettingsToggle id={`${switchId}-${harness}`} checked={on} disabled={!ready || !!saving}
                        label={`${name} for new ${HARNESS_LABELS[harness]} chats on ${label(machine)}`}
                        onChange={checked => void update(machine.key, harness, checked)} />
                      {isDefault && !on && <small>New {HARNESS_LABELS[harness]} chats wait until you turn it on or change the default.</small>}
                    </div>
                  );
                })}
                <small>Applies to new chats only.</small>
              </div>}
          {notice}
        </div>
      </div>
    </div>
  );
}
