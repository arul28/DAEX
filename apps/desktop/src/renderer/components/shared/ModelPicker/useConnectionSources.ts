import { useCallback, useEffect, useMemo, useState } from "react";
import { isFreeModel } from "../../../../shared/freeModels";
import type { ModelDescriptor } from "../../../../shared/modelRegistry";
import { openCodeConsoleModelSource, OPENCODE_API_CONNECTION_PROVIDER_PREFIX } from "../../../../shared/apiConnections";
import type { ConnectionId } from "../../../../shared/connectionPreferences";
import {
  apiConnectionModelRows,
  consoleModelRows,
  initialSourceConnection,
  supportsPickerModel,
  withConsoleKey,
  withPickerConnection,
  type ModelPickerConnections,
  type PickerActiveConnection,
  type PickerConnection,
  type PickerHarness,
  type PickerModelRow,
  type PickerSource,
} from "./pickerConnections";

/** A replaced key keeps its id, so a choice also holds the version the person saw. */
type Choice = { id: ConnectionId; keyVersion?: string };

function choiceKey(harness: string, source: string, kind: PickerConnection["kind"]): string {
  return `${harness}|${source}|${kind === "account" ? "account" : "key"}`;
}

function openCodeProviderOf(modelId: string): string | undefined {
  return /^opencode\/([^/]+)\//.exec(modelId)?.[1];
}

/**
 * Which account or key each source tab shows. The choice belongs to one open
 * picker on one computer: it never reaches the host until a row is pressed, and
 * it ends when the computer changes or the key is replaced.
 */
export function useConnectionSources(connections: ModelPickerConnections | null, value: string) {
  const scope = connections?.machineKey ?? null;
  const [choices, setChoices] = useState<{ scope: string | null; bySource: Readonly<Record<string, Choice>> }>({ scope, bySource: {} });
  // Dropped, not only hidden: going back to the first computer starts again.
  useEffect(() => () => setChoices({ scope: null, bySource: {} }), [scope]);

  const choose = useCallback((next: PickerConnection) => {
    setChoices((current) => ({
      scope,
      bySource: {
        ...(current.scope === scope ? current.bySource : {}),
        [choiceKey(next.harness, next.source, next.kind)]: { id: next.id, ...(next.keyVersion ? { keyVersion: next.keyVersion } : {}) },
      },
    }));
  }, [scope]);

  const openCodeByProvider = useMemo(() => {
    const byProvider = new Map<string, PickerConnection>();
    for (const source of connections?.harnesses.opencode?.sources ?? []) {
      for (const entry of source.connections) {
        if (entry.api && !entry.api.openCodeConsole) byProvider.set(OPENCODE_API_CONNECTION_PROVIDER_PREFIX + entry.api.id, entry);
      }
    }
    return byProvider;
  }, [connections]);
  // An OpenCode model ID names its connection, also when the host names none.
  const active = useMemo((): PickerActiveConnection | null => {
    if (connections?.active) return connections.active;
    const entry = openCodeByProvider.get(openCodeProviderOf(value) ?? "");
    return entry ? { harness: entry.harness, source: entry.source, id: entry.id } : null;
  }, [connections, openCodeByProvider, value]);
  // Continuing a legacy chat is not approval to start another model or plan.
  const nativePlan = connections?.existingChat && !active ? openCodeConsoleModelSource(value) : null;
  const missingPlans = useMemo(
    (): readonly PickerSource[] => connections?.harnesses.opencode?.missingPlans?.filter(source => source.id !== nativePlan) ?? [],
    [connections, nativePlan],
  );
  const resolvedChoice = useCallback((view: PickerHarness, source: PickerSource): {
    connection: PickerConnection | null;
    replaced: boolean;
  } => {
    const choice = choices.scope === scope ? choices.bySource[choiceKey(view.harness, source.id, source.kind)] : undefined;
    if (choice) {
      const exact = source.connections.find((entry) => entry.id === choice.id && entry.keyVersion === choice.keyVersion);
      if (exact) return { connection: exact, replaced: false };
      const sameId = source.connections.find((entry) => entry.id === choice.id);
      if (sameId) {
        return {
          connection: sameId,
          replaced: sameId.kind !== "account" && choice.keyVersion !== sameId.keyVersion,
        };
      }
      // The account or key chosen in this open picker disappeared. Hold it
      // rather than silently snapping to another payer on the same tab.
      if (!connections?.loading && !connections?.error && connections?.machineRead?.status !== "pending") {
        const noun = choice.id.startsWith("account:") ? "account" : "key";
        return {
          connection: {
            id: choice.id,
            harness: view.harness,
            source: source.id,
            sourceLabel: source.label,
            kind: source.kind,
            label: `Removed ${noun}`,
            blocked: source.blocked ?? {
              kind: "missing",
              reason: `The ${noun} you chose for ${source.label} is no longer here. Choose another one.`,
              actionLabel: "Open settings",
            },
          },
          replaced: false,
        };
      }
    }
    return {
      connection: initialSourceConnection(source, { active, harness: view.harness, preferred: view.preferred?.[source.id] }),
      replaced: false,
    };
  }, [active, choices, connections?.error, connections?.loading, connections?.machineRead?.status, scope]);

  const chosen = useCallback(
    (view: PickerHarness, source: PickerSource): PickerConnection | null => resolvedChoice(view, source).connection,
    [resolvedChoice],
  );
  const choiceReplaced = useCallback(
    (view: PickerHarness, source: PickerSource): boolean => resolvedChoice(view, source).replaced,
    [resolvedChoice],
  );

  /** The rows of one connection: a sign-in or native key runs the catalog's models, an API connection its own. */
  const rowsFor = useCallback((
    native: readonly ModelDescriptor[],
    connection: PickerConnection | null,
    source: PickerSource | undefined,
  ): ModelDescriptor[] => {
    if (connection?.api?.openCodeConsole) return consoleModelRows(connection, connections?.consoleModels ?? []);
    if (connection?.kind === "api") return apiConnectionModelRows(connection);
    if (connection) return native.filter((model) => supportsPickerModel(connection, model))
      .map((model) => withPickerConnection(model, connection));
    // The accounts are not read: the rows work as before, except where no account can run.
    const block = source?.blocked ?? null;
    return block ? native.map((model): PickerModelRow => ({ ...model, pickerBlock: block })) : [...native];
  }, [connections?.consoleModels]);

  /** Search only: every model of the saved API connections, once for each source. */
  const extraRows = useCallback((): ModelDescriptor[] => {
    if (!connections) return [];
    return Object.values(connections.harnesses).flatMap((view) => view.sources.flatMap((source) => {
      const first = chosen(view, source);
      const usable = source.connections.filter((entry) => entry.kind === "api" && !entry.blocked);
      const ordered = [...usable.filter((entry) => entry.id === first?.id), ...usable.filter((entry) => entry.id !== first?.id)];
      const seen = new Set<string>();
      return ordered.flatMap((entry) => rowsFor([], entry, source).filter((row) => {
        if (seen.has(row.providerModelId)) return false;
        seen.add(row.providerModelId);
        return true;
      }));
    }));
  }, [chosen, connections, rowsFor]);

  /** Names the saved connection behind an OpenCode row. Its model ID stays its identity. */
  const attachOpenCode = useCallback((model: ModelDescriptor): ModelDescriptor => {
    const plan = openCodeConsoleModelSource(model.id);
    const view = connections?.harnesses.opencode;
    if (nativePlan && model.id === value) return model;
    const source = plan && view?.sources.find(entry => entry.id === plan);
    if (source && view) {
      const selected = chosen(view, source);
      if (selected?.api?.openCodeConsole && selected.api.models.includes(model.id)) return withConsoleKey(model, selected);
    }
    if (plan) {
      const block = view?.missingPlans?.find(entry => entry.id === plan)?.blocked;
      return { ...model, pickerBlock: block ?? { kind: "missing", reason: "Choose a key that has this model in Settings." } } as PickerModelRow;
    }
    // A saved chat's model can be here before the catalog names its provider.
    const providerId = model.openCodeProviderId ?? openCodeProviderOf(model.id);
    const accountSource = view?.sources.find(item => item.kind === "account" && item.id === providerId);
    if (view && accountSource) {
      const login = chosen(view, accountSource);
      if (login) return withPickerConnection(model, login);
    }
    const connection = providerId ? openCodeByProvider.get(providerId) : undefined;
    if (!connection && connections?.openCodeAccountBlock && !isFreeModel(model) && !model.authTypes.includes("local")) {
      return { ...model, pickerBlock: connections.openCodeAccountBlock } as PickerModelRow;
    }
    return connection ? { ...model, pickerConnection: connection, pickerRowKey: model.id } as PickerModelRow : model;
  }, [chosen, connections, nativePlan, openCodeByProvider, value]);

  return useMemo(
    () => ({ active, chosen, choiceReplaced, choose, rowsFor, extraRows, attachOpenCode, missingPlans }),
    [active, attachOpenCode, choiceReplaced, choose, chosen, extraRows, missingPlans, rowsFor],
  );
}
