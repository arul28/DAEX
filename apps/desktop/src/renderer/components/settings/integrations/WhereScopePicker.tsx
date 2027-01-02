/**
 * Shared "Computers" (`WhereScope`) picker for connected apps and MCP servers:
 * - Three-way `.kit-seg`: All | Only | All but
 * - Real faces: `MachineAvatar` for computers and `CloudMark` for DAEX Cloud
 *   (kept as one logical selection, included in `All` unless opted out)
 * - Searchable automatically for long computer lists
 * - Explicit mode switches: moving to `Only` or `All but` never preselects or
 *   pre-excludes every computer, and ticking the last computer in `Only` never
 *   infers future-computer opt-in
 * - Marks `keptSeparate` computers with a `.kit-tag` ("Kept separate") and
 *   requires explicitly switching to `Only` to include them
 * - Preserves unknown/removed keys as "Removed computer" with a Remove button
 *   so an "All but" list never silently widens access
 * - Refuses empty "Only" and enforces the 64-computer `normalizeWhereScope`
 *   cap without silent truncation
 * - Shows an inline error + Retry if the computer list failed to load
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Desktop } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import {
  DAEX_CLOUD_WHERE_KEY,
  MAX_MACHINES_IN_LIST,
  formatWhereLabel,
  normalizeWhereScope,
  type WhereMachineOption,
  type WhereMode,
  type WhereScope,
} from "../../../../shared/whereScope";
import { MachineAvatar, machineFormFactor } from "../../remoteTargets/MachineIdentity";
import { CloudMark } from "../../remoteTargets/cloudBrand";
import { ScopeMenuShell } from "./ScopePickerShared";

const COMPUTER_MODES = [
  ["everywhere", "All"],
  ["only", "Only"],
  ["except", "All but"],
] as const;

const SEARCH_THRESHOLD = 8;

type PreparedMachine = {
  option: WhereMachineOption;
  isCloud: boolean;
  displayName: string;
  searchText: string;
};

function dedupeMachineKeys(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of list) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

export function WhereScopePicker({
  value,
  machines,
  loading = false,
  disabled,
  error,
  onRetry,
  inDialog = false,
  menuAlign,
  onChange,
}: {
  value: WhereScope;
  machines: readonly WhereMachineOption[];
  loading?: boolean;
  disabled?: boolean;
  error?: string | null;
  onRetry?: () => void;
  inDialog?: boolean;
  menuAlign?: "start" | "end";
  onChange: (next: WhereScope) => void;
}) {
  const normalized = useMemo(() => normalizeWhereScope(value), [value]);
  const [open, setOpen] = useState(false);
  const [draftMode, setDraftMode] = useState<WhereMode>(normalized.mode);
  const [draftMachines, setDraftMachines] = useState<string[]>(normalized.machines);
  const [query, setQuery] = useState("");
  const [limitError, setLimitError] = useState<string | null>(null);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const label = formatWhereLabel(normalized, machines);

  useEffect(() => {
    if (!open) {
      setDraftMode(normalized.mode);
      setDraftMachines(normalized.machines);
      setQuery("");
      setLimitError(null);
    }
  }, [open, normalized]);

  const preparedMachines = useMemo<PreparedMachine[]>(
    () =>
      machines.map((option) => {
        const isCloud = option.key === DAEX_CLOUD_WHERE_KEY;
        const displayName = option.name.trim() || (isCloud ? BRAND.CLOUD_NAME : option.key);
        const searchParts = [
          displayName,
          option.platform ?? "",
          isCloud ? `${BRAND.CLOUD_NAME} cloud` : "",
          option.isThisMachine ? "this computer" : "",
          option.keptSeparate ? "kept separate" : "",
        ];
        return {
          option,
          isCloud,
          displayName,
          searchText: searchParts.join(" ").toLowerCase(),
        };
      }),
    [machines],
  );

  const knownKeys = useMemo(() => new Set(machines.map((m) => m.key)), [machines]);
  const draftMachineSet = useMemo(() => new Set(dedupeMachineKeys(draftMachines)), [draftMachines]);
  const hasCloud = useMemo(() => knownKeys.has(DAEX_CLOUD_WHERE_KEY), [knownKeys]);
  const hasKeptSeparate = useMemo(() => machines.some((m) => Boolean(m.keptSeparate)), [machines]);

  // Never treat keys as removed while the computer list is still loading or failed to load.
  const removedKeys = useMemo(
    () => (loading || error ? [] : draftMachines.filter((key) => key !== DAEX_CLOUD_WHERE_KEY && !knownKeys.has(key))),
    [draftMachines, error, knownKeys, loading],
  );

  const showSearch = machines.length >= SEARCH_THRESHOLD;
  const trimmedQuery = query.trim().toLowerCase();

  const visibleMachines = useMemo(() => {
    if (!trimmedQuery) return preparedMachines;
    return preparedMachines.filter((item) => item.searchText.includes(trimmedQuery));
  }, [preparedMachines, trimmedQuery]);

  const visibleRemovedKeys = useMemo(() => {
    if (!trimmedQuery) return removedKeys;
    return removedKeys.filter((key) => "removed computer".includes(trimmedQuery) || key.toLowerCase().includes(trimmedQuery));
  }, [removedKeys, trimmedQuery]);

  const commit = (mode: WhereMode, list: readonly string[]): boolean => {
    const deduped = mode === "everywhere" ? [] : dedupeMachineKeys(list);
    if (mode === "only" && deduped.length === 0) return false;
    if (mode === "except" && deduped.length === 0) return false;
    if ((mode === "only" || mode === "except") && deduped.length > MAX_MACHINES_IN_LIST) {
      setLimitError(
        mode === "only"
          ? `Up to ${MAX_MACHINES_IN_LIST} computers can be listed in Only. Use All or All but instead.`
          : `Up to ${MAX_MACHINES_IN_LIST} computers can be left out in All but. Use Only instead.`,
      );
      return false;
    }
    setLimitError(null);
    onChange({ mode, machines: mode === "everywhere" ? [] : deduped });
    return true;
  };

  const isTicked = (machine: WhereMachineOption): boolean => {
    if (draftMode === "everywhere") return !machine.keptSeparate;
    if (draftMode === "only") return draftMachineSet.has(machine.key);
    return !machine.keptSeparate && !draftMachineSet.has(machine.key);
  };

  const switchMode = (nextMode: WhereMode) => {
    if (disabled || loading || nextMode === draftMode) return;
    setLimitError(null);

    if (nextMode === "everywhere") {
      setDraftMode("everywhere");
      setDraftMachines([]);
      if (normalized.mode === "everywhere") return;
      commit("everywhere", []);
      return;
    }

    if (nextMode === "only") {
      // Returning to an already-saved `only` scope after previewing another
      // uncommitted mode restores the saved selection cleanly.
      if (normalized.mode === "only") {
        setDraftMode("only");
        setDraftMachines(normalized.machines);
        return;
      }
      // Explicit `only` mode: never preselect every computer and never commit
      // prematurely before the user picks at least one computer.
      setDraftMode("only");
      setDraftMachines([]);
      return;
    }

    // `except`: restore an already-saved `except` list, or enter an explicit
    // draft waiting for the user to untick a computer to leave out.
    if (normalized.mode === "except") {
      setDraftMode("except");
      setDraftMachines(normalized.machines);
      return;
    }
    setDraftMode("except");
    setDraftMachines([]);
  };

  const toggleMachine = (machine: WhereMachineOption) => {
    if (disabled || loading || error) return;

    if (draftMode === "everywhere") {
      if (machine.keptSeparate) return;
      // Unticking from All moves to All but [this computer].
      const next = [machine.key];
      setDraftMode("except");
      setDraftMachines(next);
      commit("except", next);
      return;
    }

    if (draftMode === "except") {
      if (machine.keptSeparate) return;
      const alreadyListed = draftMachineSet.has(machine.key);
      const next = alreadyListed
        ? draftMachines.filter((k) => k !== machine.key)
        : dedupeMachineKeys([...draftMachines, machine.key]);
      if (!alreadyListed && next.length > MAX_MACHINES_IN_LIST) {
        setLimitError(`Up to ${MAX_MACHINES_IN_LIST} computers can be left out in All but. Use Only instead.`);
        return;
      }
      setLimitError(null);
      if (next.length === 0) {
        // Keep segmented mode and chip in sync when no exclusions remain.
        setDraftMode("everywhere");
        setDraftMachines([]);
        commit("everywhere", []);
        return;
      }
      setDraftMachines(next);
      commit("except", next);
      return;
    }

    // `only`: stays in `only` even if the last unticked computer is ticked,
    // so future computers are never opted in implicitly.
    const alreadyListed = draftMachineSet.has(machine.key);
    const next = alreadyListed
      ? draftMachines.filter((k) => k !== machine.key)
      : dedupeMachineKeys([...draftMachines, machine.key]);
    if (!alreadyListed && next.length > MAX_MACHINES_IN_LIST) {
      setLimitError(`Up to ${MAX_MACHINES_IN_LIST} computers can be listed in Only. Use All or All but instead.`);
      return;
    }
    setLimitError(null);
    setDraftMachines(next);
    if (next.length > 0) commit("only", next);
  };

  const removeUnknown = (key: string) => {
    if (disabled || loading) return;
    setLimitError(null);
    const next = draftMachines.filter((k) => k !== key);
    if (draftMode === "except" && next.length === 0) {
      setDraftMode("everywhere");
      setDraftMachines([]);
      commit("everywhere", []);
      return;
    }
    setDraftMachines(next);
    if (draftMode === "except") commit("except", next);
    else if (draftMode === "only" && next.length > 0) commit("only", next);
  };

  const emptyOnly = draftMode === "only" && draftMachines.length === 0;
  const emptyExcept = draftMode === "except" && draftMachines.length === 0;
  const listedCount = draftMachineSet.size;

  const modeSummary = (() => {
    if (draftMode === "everywhere") {
      if (hasKeptSeparate) return "New computers get it (except separate)";
      return hasCloud ? `Includes ${BRAND.CLOUD_NAME} & new computers` : "All current & future computers";
    }
    if (draftMode === "only") {
      if (draftMachineSet.has(DAEX_CLOUD_WHERE_KEY)) return `${listedCount} selected · includes future Cloud computers`;
      return listedCount === 0
        ? "New computers won't get it"
        : `${listedCount} selected · new ones excluded`;
    }
    return listedCount === 0
      ? "New computers get it"
      : `${listedCount} left out · new ones included`;
  })();

  const footerKind = error
    ? "error"
    : limitError
      ? "limit"
      : emptyOnly
        ? "empty-only"
        : emptyExcept
          ? "empty-except"
          : "none";

  return (
    <ScopeMenuShell
      open={open}
      onToggle={() => setOpen((prev) => !prev)}
      onClose={() => setOpen(false)}
      chipRef={chipRef}
      icon={<Desktop size={12} weight="bold" aria-hidden />}
      label={loading ? "Loading…" : label}
      disabled={disabled || loading}
      busy={Boolean(disabled || loading)}
      testId="where-scope-trigger"
      menuAriaLabel="Computers that can use this connection"
      segmentAriaLabel="Computer scope mode"
      modes={COMPUTER_MODES}
      activeMode={draftMode}
      onSelectMode={switchMode}
      modeSummary={modeSummary}
      showSearch={showSearch}
      searchQuery={query}
      onSearchChange={setQuery}
      searchPlaceholder="Search computers…"
      searchAriaLabel="Search computers"
      inDialog={inDialog}
      menuAlign={menuAlign}
      remeasureKey={`${draftMode}:${visibleMachines.length}:${visibleRemovedKeys.length}:${footerKind}:${showSearch ? 1 : 0}`}
      removedKeys={visibleRemovedKeys}
      removedLabel="Removed computer"
      removedAriaLabel="Remove missing computer from scope"
      onRemoveUnknown={removeUnknown}
      footer={error || limitError || emptyOnly || emptyExcept ? (
        <>
          {error ? (
            <div className="ade-scope-footer-warn" role="status" aria-live="polite">
              <span>{error}</span>
              {onRetry ? (
                <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" disabled={disabled || loading} onClick={onRetry}>
                  Retry
                </button>
              ) : null}
            </div>
          ) : null}
          {!error && limitError ? (
            <div className="ade-scope-footer-warn" role="status" aria-live="polite">
              <span>{limitError}</span>
            </div>
          ) : null}
          {!error && !limitError && emptyOnly ? (
            <div className="ade-scope-footer-warn" role="status" aria-live="polite">
              <span>Pick at least one computer.</span>
            </div>
          ) : !error && !limitError && emptyExcept ? (
            <div className="ade-scope-footer-hint" role="status" aria-live="polite">
              <span>Untick any computer to leave it out.</span>
            </div>
          ) : null}
        </>
      ) : null}
    >
      {machines.length === 0 ? (
        <div className="ade-scope-empty">{error ? "No computers loaded." : "No computers yet."}</div>
      ) : visibleMachines.length === 0 && visibleRemovedKeys.length === 0 ? (
        <div className="ade-scope-empty">
          <span>No matching computers.</span>
          {query ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="xs"
              onClick={() => setQuery("")}
            >
              Clear
            </button>
          ) : null}
        </div>
      ) : (
        visibleMachines.map(({ option: machine, isCloud, displayName }) => {
          const checked = isTicked(machine);
          const lockedSeparate = Boolean(machine.keptSeparate) && draftMode !== "only";
          return (
            <button
              key={machine.key}
              type="button"
              role="checkbox"
              aria-checked={checked}
              aria-disabled={disabled && !lockedSeparate && !error ? true : undefined}
              className="ade-where-item"
              disabled={lockedSeparate || Boolean(error)}
              title={lockedSeparate ? "This computer is kept separate — switch to Only to include it." : undefined}
              onClick={() => toggleMachine(machine)}
            >
              <span className="ade-where-check" data-checked={checked ? "true" : "false"} aria-hidden>
                {checked ? <Check size={10} weight="bold" /> : null}
              </span>
              <span className="ade-scope-face" aria-hidden>
                {isCloud ? (
                  <CloudMark size={16} brand />
                ) : (
                  <MachineAvatar
                    colorKey={machine.key}
                    name={displayName}
                    platform={machine.platform === "mac" || machine.platform === "windows" || machine.platform === "linux" ? machine.platform : "unknown"}
                    formFactor={machineFormFactor({ name: displayName })}
                    size={16}
                  />
                )}
              </span>
              <span className="ade-where-item-name" data-ph-mask={isCloud ? undefined : ""}>{displayName}</span>
              {machine.keptSeparate ? (
                <span className="kit-tag ade-scope-badge">Kept separate</span>
              ) : machine.isThisMachine ? (
                <span className="ade-scope-sub">This computer</span>
              ) : null}
            </button>
          );
        })
      )}
    </ScopeMenuShell>
  );
}
