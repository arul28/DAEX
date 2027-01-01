import { useEffect, useRef, useState } from "react";
import { BRAND } from "../../../../../shared/brand";
import type { ConnectionSelection } from "../../../../../shared/connectionPreferences";
import { DAEX_CLOUD_WHERE_KEY } from "../../../../../shared/whereScope";
import { refreshConnectionPreferences, useConnectionPreferences } from "../../../../hooks/useConnectionPreferences";
import { useAccountScope } from "../../../../state/accountScopedStorage";
import { confirmDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { ProviderPanel } from "../../providerSectionPrimitives";
import { AddApiKeyButton, ApiKeyAccountCard, ApiKeySuggestionCard, useApiKeySheet, useKeySuggestion } from "../accounts/ApiKeyAccountCard";
import { defaultNeedsConfirm } from "../accounts/connectionChoices";
import type { ConnectionSource } from "../accounts/connectionParts";
import { ConnectionProblems, ConnectionRows, type KeyCardHarness } from "../accounts/ConnectionRows";
import { useHarnessConnections, type HarnessConnections } from "../accounts/useHarnessConnections";
import { KeyPlaceProvider, WHOLE_CLOUD_PLACE, type ProviderKeyState } from "../keys/useAccountProviderKeys";
import { cloudKeyChoices } from "./cloudKeyChoices";

type CloudProviderKeysProps = { keys: ProviderKeyState; onChanged?: () => void };

export function CloudProviderKeys(props: CloudProviderKeysProps) {
  // An open key sheet belongs to the account that opened it.
  const owner = useAccountScope();
  return <CloudKeyPanel key={owner ?? ""} {...props} />;
}

/** Saving or replacing a key never clears an independent default. */
function CloudKeyPanel({ keys, onChanged }: CloudProviderKeysProps) {
  const sheet = useApiKeySheet(keys, BRAND.CLOUD_NAME, () => {
    refreshConnectionPreferences();
    onChanged?.();
  });
  const harness = keys.provider === "grok" ? null : keys.provider;
  const suggestion = useKeySuggestion(keys, keys.provider, DAEX_CLOUD_WHERE_KEY);
  return (
    <ProviderPanel title={keys.provider === "antigravity" || keys.provider === "grok" ? `${BRAND.CLOUD_NAME} API key` : `${BRAND.CLOUD_NAME} API keys`}
      bodyStyle={{ gap: 10 }} actions={<AddApiKeyButton keys={keys} offered={suggestion.shown} onOpen={sheet.open} />}>
      {harness ? (
        <CloudKeyRows harness={harness} native={{ keys, sheet, suggestion }} />
      ) : (
        <CloudNativeOnlyKey native={{ keys, sheet, suggestion }} />
      )}
      {sheet.element}
    </ProviderPanel>
  );
}

/** A provider whose native API key runs on DAEX Cloud without third-party harness connections (Grok Build). */
function CloudNativeOnlyKey({ native }: { native: NativeControls }) {
  const { keys, sheet, suggestion } = native;
  const active = Boolean(keys.saved?.here && !keys.saved.rejectedAt && keys.saved.useForCloudChats);
  return (
    <KeyPlaceProvider value={WHOLE_CLOUD_PLACE}>
      {keys.error ? (
        <Banner layout="inline" model={{
          id: "cloud-key-read", tone: "warning", title: keys.error,
          actions: [
            ...(keys.cloudReplacementId || keys.personalCloudAccess
              ? [{ label: "Cloud key settings", variant: "secondary" as const, onClick: sheet.replace }] : []),
            { label: "Retry", variant: "secondary", onClick: () => void keys.reload() },
          ],
        }} />
      ) : null}
      <ApiKeyAccountCard keys={keys} inUse={active} onSelect={null} onManage={sheet.open} onReplace={sheet.replace} />
      {suggestion.shown ? <ApiKeySuggestionCard keys={keys} onDismiss={suggestion.dismiss} placeName={BRAND.CLOUD_NAME} onManage={sheet.open} /> : null}
      {keys.loading ? <p role="status">Checking for a saved key…</p>
        : !keys.error && !keys.saved?.here && !suggestion.shown ? <p>Add a key to use it on all your computers and {BRAND.CLOUD_NAME}. New Cloud chats don’t start on it unless you turn that on.</p> : null}
    </KeyPlaceProvider>
  );
}

export function CloudHarnessKeys({ harness }: { harness: KeyCardHarness }) {
  return (
    <ProviderPanel title="Saved API keys" bodyStyle={{ gap: 10 }}>
      <span className="ade-pv-signcard-note">{harness === "copilot"
        ? "These keys work in Copilot chats only. Your GitHub sign-in stays separate."
        : "These keys are separate from your OpenCode sign-ins."}</span>
      <CloudKeyRows harness={harness} />
    </ProviderPanel>
  );
}

type NativeControls = {
  keys: ProviderKeyState;
  sheet: ReturnType<typeof useApiKeySheet>;
  suggestion: ReturnType<typeof useKeySuggestion>;
};

function CloudKeyRows({ harness, native }: { harness: HarnessConnections["harness"]; native?: NativeControls }) {
  const state = useHarnessConnections({ harness, machineKey: DAEX_CLOUD_WHERE_KEY, placeName: BRAND.CLOUD_NAME });
  const { nativeKeys, loaded, saving, isCurrent } = useConnectionPreferences();
  const keys = native?.keys ?? null;
  const [changed, setChanged] = useState(false);
  const [asking, setAsking] = useState(false);
  const retry = () => {
    setChanged(false);
    state.refresh();
    void keys?.reload();
  };
  const connections: HarnessConnections = {
    ...state, refresh: retry, saving: state.saving || saving || asking,
    lockedReason: state.lockedReason ?? (!loaded && !saving ? "Checking connections…" : null),
  };
  const choice = cloudKeyChoices(connections, keys, nativeKeys);
  const { apiDefault, savedDefault } = connections;
  const { off } = choice;
  // Clearing a saved choice while automatic native billing is on would
  // silently hand the next chat to that key. Resolve the conflict first.
  const rows: HarnessConnections = {
    ...connections, used: choice.used, apiDefaultRow: choice.apiDefaultRow, apiDefaultStale: choice.apiDefaultStale,
    apiDefault: choice.checking || choice.conflict ? null : apiDefault,
  };
  const blocked = keys?.loading ? "Checking the key that new Cloud chats use."
    : keys?.error ? "Check the provider key above first."
      : keys && choice.consent ? `Turn off automatic use of your ${keys.spec.name} under Manage first.` : null;

  // Both dialogs can outlive a refresh or a change of account. Never
  // reapply an answer to a new version, even for a key with the same ID.
  const currentKeys = useRef(keys);
  currentKeys.current = keys;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const choose = async (selection: ConnectionSelection) => {
    if (!mounted.current) return;
    const current = currentKeys.current;
    if (!isCurrent() || current?.loading || current?.error || current?.provider !== keys?.provider
      || current?.pin?.key !== keys?.pin?.key || current?.saved !== keys?.saved) {
      setChanged(true);
      return;
    }
    setChanged(false);
    await connections.makeDefault(selection);
  };
  const confirmNative = async () => {
    if (!keys || !choice.native || !choice.consent || choice.nativeOff || choice.checking) return;
    setAsking(true);
    try {
      if (await confirmDialog({
        title: `Use your ${keys.spec.name} for new Cloud chats?`,
        message: `This replaces the saved default on every Cloud computer. New chats bill your ${keys.spec.billing} per use. Existing chats keep their own choice.`,
        confirmLabel: "Use for new Cloud chats",
      })) await choose(choice.native);
    } finally {
      setAsking(false);
    }
  };

  return (
    <KeyPlaceProvider value={WHOLE_CLOUD_PLACE}>
      {keys?.error && native ? (
        <Banner layout="inline" model={{
          id: "cloud-key-read", tone: "warning", title: keys.error,
          actions: [
            ...(keys.cloudReplacementId || keys.personalCloudAccess
              ? [{ label: "Cloud key settings", variant: "secondary" as const, onClick: native.sheet.replace }] : []),
            { label: "Retry", variant: "secondary", onClick: retry },
          ],
        }} />
      ) : null}
      <ConnectionProblems connections={rows} />
      {rows.apiDefault && (!rows.apiDefaultRow || rows.apiDefaultStale || rows.apiDefaultRow.problem) && !connections.error ? (
        <button type="button" className="kit-btn" data-size="sm" style={{ alignSelf: "flex-start" }}
          disabled={connections.saving} onClick={retry}>Check saved keys again</button>
      ) : null}
      {off ? <Banner layout="inline" model={{
        id: "cloud-default-off", tone: "warning", title: "The default key is off for new Cloud chats.",
        detail: "Existing chats keep their key. Turn it on or choose another default for new chats.",
        actions: [{ label: "Turn it on", variant: "secondary", busy: connections.saving,
          onClick: () => void connections.setEnabled(off, true) }],
      }} /> : null}
      {changed ? <Banner layout="inline" model={{
        id: "cloud-default-changed", tone: "warning", title: "The keys changed. Check them again before choosing a default.",
        actions: [{ label: "Retry", variant: "secondary", onClick: retry }],
      }} /> : null}
      {choice.nativeIssue && native && keys ? (
        <Banner layout="inline" model={{
          id: "cloud-key-default", tone: "warning",
          title: choice.conflict && choice.native?.id === savedDefault?.id ? "Confirm the current key for new Cloud chats."
            : choice.conflict ? "The saved default and Cloud billing choice don’t match."
              : "The key chosen for new Cloud chats is unavailable.",
          detail: choice.consent ? (
            <>
              {apiDefault ? <>The saved choice is {choice.apiDefaultRow
                ? <span data-ph-mask="">{choice.apiDefaultRow.row.name}</span> : "a key that is no longer available"}. </> : null}
              {choice.native?.id === savedDefault?.id && savedDefault ? "The saved choice doesn’t match this key’s current version. " : null}
              {choice.nativeOff ? "The provider key is off for new chats. " : null}
              Turn off automatic use of your {keys.spec.name} under Manage before clearing the choice or choosing another key.
            </>
          ) : "Clear this choice or select a key for new Cloud chats. Existing chats keep their own choice.",
          actions: [
            ...(choice.native && choice.consent && !choice.nativeOff
              ? [{ label: "Confirm provider key", variant: "secondary" as const, busy: connections.saving, onClick: () => void confirmNative() }] : []),
            ...(savedDefault && !choice.consent
              ? [{ label: "Clear default", variant: "secondary" as const, busy: connections.saving, onClick: () => void connections.clearDefault(savedDefault.source) }] : []),
            { label: "Retry", variant: "secondary", onClick: retry },
          ],
        }} />
      ) : null}
      {native && keys ? (
        <>
          <ApiKeyAccountCard keys={keys} connections={connections} inUse={choice.nativeActive} onSelect={null}
            onManage={native.sheet.open} onReplace={native.sheet.replace} />
          {native.suggestion.shown ? <ApiKeySuggestionCard keys={keys} onDismiss={native.suggestion.dismiss} placeName={BRAND.CLOUD_NAME} onManage={native.sheet.open} /> : null}
          {keys.loading ? <p role="status">Checking for a saved key…</p>
            : !keys.error && !keys.saved?.here && !native.suggestion.shown ? <p>Add a key to use it on all your computers and {BRAND.CLOUD_NAME}. New Cloud chats don’t start on it unless you turn that on.</p> : null}
        </>
      ) : null}
      {harness !== "antigravity" ? (
        <ConnectionRows connections={rows} defaultBlockedReason={blocked} onMakeDefault={choose} />
      ) : null}
      {!choice.checking ? <PickerChoices sources={choice.sources} connections={connections} /> : null}
    </KeyPlaceProvider>
  );
}

/** A source can have its own first choice even with no new-chat default. */
function PickerChoices({ sources, connections }: { sources: ConnectionSource[]; connections: HarnessConnections }) {
  const picks = sources.flatMap(source => {
    const saved = connections.preferred(source.id);
    const option = source.options.find(item => item.id === saved?.id);
    const stale = saved && (!option || defaultNeedsConfirm(saved, option.keyVersion));
    if (source.options.length < 2 && !stale) return [];
    return (
      <label key={source.id}>
        <span data-ph-mask="">{source.label}</span>
        <select className="ade-settings-select ade-cx-select" data-ph-mask="" disabled={connections.saving}
          value={stale ? "" : saved?.id ?? ""} onChange={event => {
            const pick = source.options.find(item => item.id === event.target.value);
            if (pick?.keyVersion && !pick.off) void connections.prefer({ source: source.id, id: pick.id, keyVersion: pick.keyVersion });
          }}>
          <option value="" disabled>{saved?.id.startsWith("account:") ? "Sign-in" : stale ? "Key changed or removed" : "Not set"}</option>
          {source.options.map(item => <option key={item.id} value={item.id} disabled={item.off}>
            {item.label}{item.off ? " (unavailable)" : ""}
          </option>)}
        </select>
      </label>
    );
  });
  if (!picks.length) return null;
  return (
    <div className="ade-cx-defaults">
      <details>
        <summary>Which key each tab shows first</summary>
        <p>These choices only set which key each tab shows first. They don’t change the default or authorize billing.</p>
        {picks}
      </details>
    </div>
  );
}
