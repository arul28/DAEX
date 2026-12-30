import React, { useEffect, useMemo, useRef, useState } from "react";
import { CircleNotch } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { isAdeFreeModelId } from "../../../shared/adeFreeModels";
import { isConnectionHarness } from "../../../shared/connectionPreferences";
import { isFreeModelId } from "../../../shared/freeModels";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import type { AgentChatHandoffArgs, AgentChatModelCatalog, AgentChatModelCatalogModel, OpenProjectBinding } from "../../../shared/types";
import { parseHandoffConnection } from "../../../shared/types/chat";
import { applyCodexPresetToControls, askFirstNativeControls, summarizeNativeControls } from "../../lib/nativeLaunchControls";
import { machineErrorText } from "../../lib/machineErrorText";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { linkEpoch, linkReadyNow, useLinkEpochs } from "../../state/projectMachines";
import { uuid } from "../../webclient/sync/ids";
import { Dialog, openDialog } from "../ui/dialog";
import { openCodePermissionOptionsFor } from "../shared/permissionModePickerOptions";
import { getSharedRuntimeCatalog } from "../shared/ModelPicker/runtimeCatalogCache";
import { fetchSharedRuntimeCatalog } from "../shared/ModelPicker/sharedCatalogFetch";
import { useRuntimeCatalogVersion } from "../shared/ModelPicker/useRuntimeCatalogVersion";
import {
  SessionLaunchModelControls, useSessionLaunchConnections, type SessionLaunchModelConfig,
} from "../shared/SessionLaunchModelControls";

type Handoff = {
  awakePin: Extract<OpenProjectBinding, { kind: "remote" }>;
  sourceSessionId: string;
  mode: "brief" | "fork";
  submit: (args: AgentChatHandoffArgs, catalogModel?: string) => Promise<void>;
};

export function openCloudCliHandoff(props: Handoff): void {
  openDialog((close) => <CloudCliHandoffDialog {...props} close={close} />, {
    key: `cli-handoff:${props.awakePin.key}:${props.sourceSessionId}`,
  });
}

// The picker can offer saved API models outside the runtime catalog. Only
// native sign-ins and keys use this computer's model IDs. Free models from
// the account have their own entitlement and host-version checks in the picker.
function handoffModels(catalog: AgentChatModelCatalog) {
  const models = new Map<string, AgentChatModelCatalogModel>();
  for (const group of catalog.groups) for (const provider of group.providers) {
    for (const section of provider.subsections) for (const model of section.models) {
      if (model.credentialId || model.copilotCustomSource) continue;
      // A signed-out runtime can still run its native models with a Cloud key.
      // The picker checks the selected key, sign-in and runtime separately.
      if (model.provider === "claude" || model.provider === "codex" || model.provider === "antigravity"
        || (model.isAvailable && (model.provider === "copilot" || (model.provider === "opencode" && isFreeModelId(model.id))))) {
        models.set(model.id, model);
      }
    }
  }
  return models;
}

/** Only the actual picker change can populate draft. Never submit the hook's derived Settings default. */
function handoffArgs(
  { sourceSessionId, mode }: Handoff, draft: SessionLaunchModelConfig, models: ReadonlyMap<string, AgentChatModelCatalogModel>,
): AgentChatHandoffArgs {
  const { modelId, payer, presetId } = draft;
  const chosen = payer?.chosen;
  const connection = chosen?.connection;
  const free = !connection && isFreeModelId(modelId);
  if (!modelId || payer?.invalid || payer?.homeDefault || (presetId ?? null) !== (payer?.brain.presetId ?? null)
    || (free ? chosen || presetId || payer?.brain.credentialId || payer?.cloudKey
      : !connection || chosen?.by !== "person" || chosen.machineKey !== DAEX_CLOUD_WHERE_KEY)) {
    throw new Error("Choose a Chat account or API key and a model, or choose a free model.");
  }
  if (!presetId && !(free && isAdeFreeModelId(modelId))
    && (!models.has(modelId) || (connection && models.get(modelId)?.provider !== connection.harness))) {
    throw new Error("This computer no longer offers that model. Choose another one.");
  }
  if (connection && !isConnectionHarness(connection.harness)) {
    throw new Error("Choose a Chat account or API key and a model, or choose a free model.");
  }
  const targetConnection = connection && isConnectionHarness(connection.harness)
    ? { source: connection.source, id: connection.id, harness: connection.harness, ...(connection.keyVersion ? { keyVersion: connection.keyVersion } : {}) }
    : undefined;
  const harness = targetConnection?.harness ?? "opencode";
  const { permissionMode } = summarizeNativeControls(harness, draft.nativeControls);
  // The handoff carries a single mode. Codex custom policies have no such
  // mode, and OpenCode and Antigravity share a field but offer different modes.
  if (!permissionMode || (harness === "codex" && permissionMode !== "plan" && permissionMode !== "full-auto")
    || ((harness === "opencode" || harness === "antigravity")
    && !openCodePermissionOptionsFor(harness).some(option => option.value === draft.nativeControls.opencodePermissionMode))) {
    throw new Error("Choose a supported permission mode for this handoff.");
  }
  return {
    sourceSessionId, mode, targetModelId: modelId,
    ...(targetConnection ? { targetConnection } : {}),
    ...(presetId ? { targetPresetId: presetId } : {}),
    reasoningEffort: draft.reasoningEffort, fastMode: !presetId && draft.fastMode,
    permissionMode,
  };
}

export const CLI_HANDOFF_UNSUPPORTED = `This computer can’t confirm the handoff. Check access and update ${BRAND.NAME} on it.`;

/** The host advertises this only for an eligible Cloud subscription CLI.
 * Web consumes the extra option locally to bypass its 15-second cache. */
export async function supportsCliHandoffChoice(awakePin: Handoff["awakePin"], sessionId: string): Promise<boolean> {
  const request = { sessionId, ...(isWebClientMode() ? { authoritative: true } : {}) };
  const capabilities = await window.ade.agentChat.getSessionCapabilities(request, awakePin);
  return capabilities?.handoffConnectionSupport === 1;
}

async function submitHandoff(
  { awakePin, submit }: Handoff, target: AgentChatHandoffArgs, requestIds: Map<string, string>,
  stillSelected: () => boolean, catalogModel?: string,
) {
  // Retain each attempt through refreshes and retries, including Free picks.
  const intent = JSON.stringify([awakePin.key, target]);
  const handoffRequestId = requestIds.get(intent) ?? uuid();
  const args = { ...target, handoffRequestId };
  parseHandoffConnection(args);
  const epoch = linkEpoch(awakePin.targetId);
  if (!linkReadyNow(awakePin.targetId)) throw new Error("Reconnect to this computer and try again.");
  if (!await supportsCliHandoffChoice(awakePin, target.sourceSessionId)) throw new Error(CLI_HANDOFF_UNSUPPORTED);
  if (!stillSelected() || !linkReadyNow(awakePin.targetId) || linkEpoch(awakePin.targetId) !== epoch) {
    throw new Error("The connection changed. Check your choice and try again.");
  }
  requestIds.set(intent, handoffRequestId);
  await submit(args, catalogModel);
}

function CloudCliHandoffDialog(props: Handoff & { close: () => void }) {
  const { awakePin, mode, close } = props;
  const [account] = useState(accountReadStamp);
  const [draft, setDraft] = useState<SessionLaunchModelConfig>(() => ({
    sessionType: "chat", modelId: "", reasoningEffort: null, fastMode: false,
    // On Cloud every other Codex mode runs with full access. Require an explicit choice for that.
    nativeControls: applyCodexPresetToControls("plan", askFirstNativeControls()),
  }));
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ link: string; attempt: number; ok: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const requestIds = useRef(new Map<string, string>());
  const mounted = useRef(false);
  const link = useLinkEpochs([awakePin.targetId]);
  const online = linkReadyNow(awakePin.targetId);
  const sameAccount = isAccountReadCurrent(account);
  const selection = useSessionLaunchConnections({ pin: awakePin });
  const { connections, problem, refresh } = selection(draft);
  const cloud = connections?.machineKey === DAEX_CLOUD_WHERE_KEY;
  // Refreshes from a provider tab update the same machine's catalog.
  useRuntimeCatalogVersion(awakePin.key);
  const catalog = getSharedRuntimeCatalog(awakePin.key);
  const models = useMemo(() => catalog ? handoffModels(catalog) : new Map<string, AgentChatModelCatalogModel>(), [catalog]);
  const availableModelIds = useMemo(() => [...models.keys()], [models]);
  const connection = draft.payer?.chosen?.connection;
  const picker = useMemo(() => {
    if (!connections || !cloud) return undefined;
    // A paid OpenCode plan has no targetPresetId representation in this handoff.
    const harnesses = { ...connections.harnesses };
    delete harnesses.opencode;
    return { ...connections, harnesses, active: connection ?? null };
  }, [connections, cloud, connection]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!online || !sameAccount) return;
    let current = true;
    const finish = (ok: boolean) => {
      if (current) setLoaded({ link, attempt, ok });
    };
    void fetchSharedRuntimeCatalog({ scopeKey: awakePin.key, mode: "refresh-stale", pin: awakePin })
      .then(result => finish(result.status === "ok"), () => finish(false));
    return () => { current = false; };
  }, [awakePin, attempt, link, online, sameAccount]);

  const pending = loaded?.link !== link || loaded.attempt !== attempt;
  const loading = online && sameAccount && (pending || picker?.loading || picker?.machineRead?.status === "pending");
  const unavailable = !sameAccount ? "The account changed. Close this dialog and start again."
    : !online ? "Reconnect to this computer and try again."
    : !pending && (!loaded.ok || !catalog) ? "Couldn’t load Chat models from this computer."
    : !loading && !picker ? `Couldn’t verify the accounts on this ${BRAND.CLOUD_NAME} computer.`
    : picker?.error;
  let target: AgentChatHandoffArgs | undefined;
  let reason = draft.modelId ? problem : null;
  if (draft.modelId && !reason && !loading && !unavailable) {
    try { target = handoffArgs(props, draft, models); }
    catch (cause) { reason = machineErrorText(cause); }
  }
  const currentTarget = useRef(target);
  currentTarget.current = target;

  const confirm = async () => {
    if (submitting.current || !target) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const catalogModel = target.targetPresetId ? undefined : models.get(target.targetModelId)?.runtimeModelId;
      await submitHandoff(props, target, requestIds.current, () => mounted.current && isAccountReadCurrent(account)
        && JSON.stringify(target) === JSON.stringify(currentTarget.current), catalogModel);
      close();
    } catch (cause) {
      if (mounted.current) setError(machineErrorText(cause));
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const paid = connection && !connection.id.startsWith("account:");
  const providers = new Set([...models.values()].map(model => model.provider));
  const empty = !providers.has("opencode") && !Object.values(picker?.harnesses ?? {}).some(view =>
    view?.sources.some(source => source.connections.some(row => !row.blocked && !row.needsSignIn
      && (row.api ? row.api.models.length : providers.has(row.harness)))));
  const action = mode === "fork" ? "Fork into a chat" : "Hand off with a brief";
  return (
    <Dialog
      open title={action} size="sm" dismissible={!busy} hideClose={busy}
      onOpenChange={(open) => { if (!open && !submitting.current) close(); }}
      description={`Claude and ChatGPT subscriptions run in the CLI on ${BRAND.CLOUD_NAME}. Choose a model for the new chat. Your CLI stays as it is.`}
      actions={[
        { label: action, disabled: !target || busy, busy, onClick: () => void confirm() },
        { label: "Cancel", disabled: busy, onClick: close },
      ]}
    >
      <div className="flex flex-col gap-3 text-xs text-muted-fg">
        {loading ? (
          <div role="status" className="flex items-center gap-2">
            <CircleNotch size={14} className="animate-spin" /> Checking models and accounts…
          </div>
        ) : !unavailable && picker ? (
          <SessionLaunchModelControls
            config={{ ...draft, catalogScopeKey: awakePin.key }}
            connections={picker} disabled={busy} showSessionType={false} cloudCliHandoff
            pickerProps={{ runtimePin: awakePin, availableModelIds, constrainToAvailableModelIds: true,
              offersAdeFreeModels: true, listsHarnessPresets: false, emptyLabel: "Choose model" }}
            onChange={(patch) => {
              setError("");
              setDraft(previous => {
                if (patch.modelId === undefined) return { ...previous, ...patch };
                const next = { ...previous, reasoningEffort: null, ...patch };
                const harness = next.payer?.chosen?.connection?.harness ?? "opencode";
                // Auto and Config share a field, but each belongs to only one of these agents.
                if ((harness === "opencode" || harness === "antigravity")
                  && !openCodePermissionOptionsFor(harness).some(option => option.value === next.nativeControls.opencodePermissionMode)) {
                  next.nativeControls = { ...next.nativeControls, opencodePermissionMode: "edit" };
                }
                return next;
              });
            }}
          />
        ) : null}
        {error || unavailable || reason ? (
          <div role="alert" className="text-fg">{error || unavailable || reason}</div>
        ) : target && paid ? (
          <div>The provider bills this chat to the selected API key, separately from your subscription.</div>
        ) : !loading && !target && empty ? (
          <div>No connected models are available. Check Free models or connect an account in Settings.</div>
        ) : null}
        {online && sameAccount && !loading && (unavailable || error || reason || empty || picker?.machineRead?.status === "partial") ? (
          <button type="button" className="kit-btn kit-btn-ghost self-start" data-size="sm" disabled={busy}
            onClick={() => { setError(""); refresh(); setAttempt(n => n + 1); }}>
            Refresh models and accounts
          </button>
        ) : null}
      </div>
    </Dialog>
  );
}
