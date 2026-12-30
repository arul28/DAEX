import { apiBase, isLoopback } from "../../../../../shared/apiConnections";
import { directConnectionReason } from "../../../../../shared/connectionCompatibility";
import type { ConnectionSelection } from "../../../../../shared/connectionPreferences";
import { sameNativeKey, type NativeKeySource } from "../../../../../shared/nativeKeyLink";
import { whereAllowsMachine } from "../../../../../shared/whereScope";
import { defaultNeedsConfirm, isSelectedConnection, keyConnectionId, KEY_SOURCE_LABEL, type HarnessConnection } from "../accounts/connectionChoices";
import type { ConnectionSource } from "../accounts/connectionParts";
import type { HarnessConnections } from "../accounts/useHarnessConnections";
import type { ProviderKeyState } from "../keys/useAccountProviderKeys";

/** A personal machine can use a local endpoint. Cloud must also have the
 * original key behind a link, at the revision and scope the person chose. */
function cloudProblem(entry: HarnessConnection, harness: HarnessConnections["harness"], nativeKeys: NativeKeySource[]) {
  if (entry.problem) return entry.problem;
  const { row } = entry;
  const base = apiBase(row.baseUrl);
  if (!base || base.protocol !== "https:" || isLoopback(base)) return "Cloud chats need a public HTTPS endpoint.";
  if (row.nativeKeyRef && !nativeKeys.some(key => sameNativeKey(key.nativeKeyRef, row.nativeKeyRef)
    && whereAllowsMachine(key.where, null, true))) return "The linked key changed or is unavailable on Cloud.";
  if (!row.openCodeConsole && !row.models.some(model => !directConnectionReason(row, harness, "chat", model))) {
    return "Choose a compatible model under Manage before using this key.";
  }
  return null;
}

/** Only the new-chat selection can pin a payer. A source's first choice is
 * independent, even when the provider's own key and a saved key share a tab. */
export function cloudKeyChoices(
  connections: HarnessConnections,
  keys: ProviderKeyState | null,
  nativeKeys: NativeKeySource[],
) {
  const { harness, savedDefault, apiDefault, enabled } = connections;
  // Antigravity has no shared API route, even if an old preference names one.
  const used = harness === "antigravity" ? [] : connections.used.map(entry => ({
    ...entry, problem: cloudProblem(entry, harness, nativeKeys),
  }));
  const apiDefaultRow = used.find(entry => isSelectedConnection(apiDefault, entry)) ?? null;
  const apiDefaultStale = !!(apiDefault && apiDefaultRow && (apiDefault.source !== apiDefaultRow.source
    || defaultNeedsConfirm(apiDefault, apiDefaultRow.row.revision)));

  const saved = keys?.saved;
  const id = keys && keyConnectionId(keys.spec.store);
  const consent = saved?.useForCloudChats === true;
  const checking = !!(connections.lockedReason || keys?.loading || keys?.error);
  // Cloud uses the account version. storedKeyVersion belongs to the computer
  // answering the request, which may have an entirely different key.
  const native: ConnectionSelection | null = keys && id && saved?.here && saved.onAccount && saved.where
    && whereAllowsMachine(saved.where, null, true) && !saved.endpoint && !saved.rejectedAt && saved.keyVersion
    ? { id, source: keys.spec.store, keyVersion: saved.keyVersion } : null;
  const matches = !!(native && savedDefault && savedDefault.id === native.id && savedDefault.source === native.source
    && !defaultNeedsConfirm(savedDefault, native.keyVersion));
  const conflict = consent && !!savedDefault && !matches;
  const nativeActive = !!(!checking && native && consent && !conflict && enabled(native.id));
  const nativeOff = !!(native && consent && !enabled(native.id));
  const nativeIssue = !checking && (conflict || (consent && !native) || (!consent && !!savedDefault?.id.startsWith("key:")));
  const off = checking || conflict ? null
    : apiDefaultRow && !apiDefaultRow.problem && !enabled(apiDefaultRow.id) ? apiDefaultRow.id
      : nativeOff ? id : null;

  const sources: ConnectionSource[] = [];
  if (keys && native && saved) {
    sources.push({ id: native.source, label: KEY_SOURCE_LABEL[keys.spec.store],
      options: [{ id: native.id, keyVersion: native.keyVersion, label: `${saved.label} (provider key)`, off: !enabled(native.id) }] });
  }
  for (const entry of used) {
    const { row, source, sourceLabel } = entry;
    let group = sources.find(item => item.id === source);
    if (!group) {
      group = { id: source, label: sourceLabel, options: [] };
      sources.push(group);
    }
    group.options.push({ id: entry.id, label: row.name, keyVersion: row.revision,
      off: !!entry.problem || !row.revision || !enabled(entry.id) });
  }
  return { used, apiDefaultRow, apiDefaultStale, checking, native, nativeActive, nativeOff, nativeIssue, consent, conflict, off, sources };
}
