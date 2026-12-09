/**
 * Provider-style clickable computer tile picker for adding or importing an MCP
 * server (matching `UseItOn` in `AccountComputersMenu.tsx`).
 *
 * Every computer (with real `MachineAvatar` / `CloudMark` for DAEX Cloud) is a
 * crisp toggle tile with a checkmark. Picking a subset emits an explicit
 * `{ mode: "only", machines }` scope so neither excluded computers nor future
 * machines receive the server's credentials; selecting every default computer
 * emits `{ mode: "everywhere", machines: [] }`.
 */

import { useMemo, useState } from "react";
import { Check } from "@phosphor-icons/react";
import {
  DAEX_CLOUD_WHERE_KEY,
  type WhereMachineOption,
  type WhereScope,
} from "../../../../shared/whereScope";
import { BRAND } from "../../../../shared/brand";
import { MachineAvatar, machineFormFactor } from "../../remoteTargets/MachineIdentity";
import { CloudMark } from "../../remoteTargets/cloudBrand";

function isMachineChecked(machine: WhereMachineOption, scope: WhereScope): boolean {
  if (scope.mode === "everywhere") return !machine.keptSeparate;
  if (scope.mode === "only") return scope.machines.includes(machine.key);
  return !machine.keptSeparate && !scope.machines.includes(machine.key);
}

export function McpComputersGrid({
  value,
  machines,
  loading = false,
  disabled = false,
  title = "Use it on",
  onChange,
}: {
  value: WhereScope;
  machines: readonly WhereMachineOption[];
  loading?: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (next: WhereScope) => void;
}) {
  const [emptyHint, setEmptyHint] = useState(false);

  const defaultKeys = useMemo(
    () => machines.filter((m) => !m.keptSeparate).map((m) => m.key),
    [machines],
  );
  const checkedKeys = useMemo(
    () => machines.filter((m) => isMachineChecked(m, value)).map((m) => m.key),
    [machines, value],
  );
  const allDefaultChecked =
    value.mode === "everywhere"
    || (defaultKeys.length > 0
      && checkedKeys.length === defaultKeys.length
      && defaultKeys.every((key) => checkedKeys.includes(key)));

  const toggle = (machine: WhereMachineOption) => {
    if (disabled) return;
    const current = new Set(checkedKeys);
    if (current.has(machine.key)) {
      if (current.size <= 1) {
        setEmptyHint(true);
        return;
      }
      current.delete(machine.key);
    } else {
      current.add(machine.key);
    }
    setEmptyHint(false);
    const nextKeys = machines.filter((m) => current.has(m.key)).map((m) => m.key);
    const matchesAllDefault =
      defaultKeys.length > 0
      && nextKeys.length === defaultKeys.length
      && defaultKeys.every((key) => current.has(key));
    if (matchesAllDefault) {
      onChange({ mode: "everywhere", machines: [] });
    } else {
      onChange({ mode: "only", machines: nextKeys });
    }
  };

  const selectAll = () => {
    if (disabled) return;
    setEmptyHint(false);
    onChange({ mode: "everywhere", machines: [] });
  };

  const cloudOption = machines.find((m) => m.key === DAEX_CLOUD_WHERE_KEY);
  const cloudIncluded = cloudOption ? checkedKeys.includes(cloudOption.key) : false;

  const securityHint = useMemo(() => {
    if (emptyHint) return "Pick at least one computer.";
    if (allDefaultChecked) {
      return cloudIncluded
        ? `Credentials sync encrypted to all your computers, including ${BRAND.CLOUD_NAME}.`
        : "Credentials sync encrypted to all your computers.";
    }
    if (cloudOption && !cloudIncluded) {
      return `Credentials sync only to the selected computers (excluded computers and ${BRAND.CLOUD_NAME} aren't sent them). New computers don't get it.`;
    }
    return "Credentials sync only to the selected computers (excluded computers aren't sent them). New computers don't get it.";
  }, [allDefaultChecked, cloudIncluded, cloudOption, emptyHint]);

  return (
    <div className="ade-mcp-useon" role="group" aria-label={title} data-testid="mcp-computers-grid">
      <div className="ade-mcp-useon-head">
        <span className="ade-mcp-useon-title">{title}</span>
        <span className="ade-mcp-useon-meta">
          {allDefaultChecked
            ? "All computers · new ones get it"
            : `${checkedKeys.length} of ${machines.length} selected`}
          {!allDefaultChecked && !disabled ? (
            <>
              {" · "}
              <button type="button" className="ade-app-inline-link" onClick={selectAll}>
                Select all
              </button>
            </>
          ) : null}
        </span>
      </div>

      {loading && machines.length === 0 ? (
        <div className="ade-modern-muted">Loading computers…</div>
      ) : (
        <div className="ade-mcp-useon-grid">
          {machines.map((machine) => {
            const isCloud = machine.key === DAEX_CLOUD_WHERE_KEY;
            const checked = checkedKeys.includes(machine.key);
            const subtitle = machine.keptSeparate
              ? (machine.isThisMachine ? "This computer · kept separate" : "Kept separate")
              : (machine.isThisMachine ? "This computer" : null);
            const platform = machine.platform === "mac" || machine.platform === "windows" || machine.platform === "linux"
              ? machine.platform
              : "unknown";
            return (
              <button
                key={machine.key}
                type="button"
                role="checkbox"
                aria-checked={checked}
                disabled={disabled}
                className="ade-mcp-tile"
                data-checked={checked ? "true" : undefined}
                data-testid={`mcp-computer-tile-${isCloud ? "cloud" : machine.key}`}
                onClick={() => toggle(machine)}
              >
                <span className="ade-mcp-tile-icon" aria-hidden>
                  {isCloud ? (
                    <CloudMark size={20} brand />
                  ) : (
                    <MachineAvatar
                      colorKey={machine.key}
                      name={machine.name}
                      platform={platform}
                      formFactor={machineFormFactor({ name: machine.name })}
                      size={22}
                    />
                  )}
                </span>
                <span className="ade-mcp-tile-text">
                  <span className="ade-mcp-tile-name" data-ph-mask="">{machine.name}</span>
                  {subtitle ? <span className="ade-mcp-tile-sub">{subtitle}</span> : null}
                </span>
                <span className="ade-mcp-tile-check" data-on={checked ? "true" : undefined} aria-hidden>
                  {checked ? <Check size={11} weight="bold" /> : null}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <p className="ade-mcp-useon-hint" data-warn={emptyHint ? "true" : undefined}>
        {securityHint}
      </p>
    </div>
  );
}
