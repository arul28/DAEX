import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { normalizeBotName } from "../../../shared/botRegistry";
import { captureError } from "../../../shared/sentry/capture";
import type { AgentChatSessionSummary, CtoIdentity, CtoSnapshot, OpenProjectBinding } from "../../../shared/types";
import type { AgentChatFallbackChainView } from "../../../shared/chatFallbackChain";
import type { BotSummary } from "../../../shared/types/bots";
import { writeBotPart } from "../../state/botsStore";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { ipcErrorMessage } from "../../lib/format";
import { ModernRow, ModernRows, ModernSection } from "../settings/primitives";
import { CTO_SETTINGS_GROUP } from "../cto/ctoSettingsUi";
import { CtoSettingsPage, type CtoIdentityPatch, type CtoSettingsSection } from "../cto/CtoSettingsPage";
import { resolveModelSelection, useCtoModelOptions } from "../cto/useCtoModelOptions";
import type { CtoHomeBridge } from "../cto/ctoHomeBridge";
import { updateBotRecord } from "./avatar/botLookRegistry";
import { botCopyCall, type BotHomeView } from "./botHome";
import { useBotModelOptions } from "./useBotModelOptions";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../shared/types/apiCredentials";
import { machineScopePin } from "../../../shared/machineScope";
import { BotBrainPicker } from "./BotBrainPicker";
import { useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { CtoCopyBody } from "../cto/CtoAccountCopyView";
import { botPath } from "./BotsPage";
import { BotReadFailed } from "./BotReadFailed";
import { botHomeBadgeFor, useBotWorkspaceExtraSections } from "./botSettingsSections";

/**
 * A scout's settings: the CTO's (Look, Brain, Memory, Routines,
 * Instructions), then Project, Notifications and Delete.
 *
 * - The name, the look, the personality, the brain, the project, mute and
 *   delete are registry rows (account data, no pin): they save from anywhere,
 *   also while the home rests or is off.
 * - What lives on the home (memory, routines, instructions, the live model)
 *   is read from the saved copy while a DAEX Cloud home rests (with an explicit
 *   "Wake to change" action to edit); an own computer that is off says where
 *   they are.
 */

export function BotSettings({
  bot,
  home,
  bridge,
  projectPin = null,
  sessionId,
  liveSummary,
  section,
  onBack,
}: {
  bot: BotSummary;
  home: BotHomeView;
  bridge: CtoHomeBridge | null;
  /** The project runtime pin for a live project CTO scout (enables fallback chain editing). */
  projectPin?: OpenProjectBinding | null;
  sessionId: string | null;
  liveSummary: AgentChatSessionSummary | null;
  section: string | null;
  onBack: () => void;
}) {
  const navigate = useNavigate();
  const [identity, setIdentity] = useState<CtoIdentity | null>(null);
  const [fallbackView, setFallbackView] = useState<AgentChatFallbackChainView | null>(null);
  const [switchingModel, setSwitchingModel] = useState(false);
  // The home's sign-ins decide what it can run on, not this computer's.
  const { availableModelIds, loadingModels, providerAuthStatus, catalogScopeKey } = useBotModelOptions(bot, home);
  // This computer's own picker is right only when the scout lives here.
  const modelPickerScope = useMemo(
    () => (home.kind === "this" ? null : { providerAuthStatus, catalogScopeKey }),
    [catalogScopeKey, home.kind, providerAuthStatus],
  );
  const { openProviderSettings } = useCtoModelOptions(null);
  const target = home.live ? home.target : null;

  // The home's identity (instructions, personality, the live model) while it is live.
  useEffect(() => {
    setIdentity(null);
    if (!target) return undefined;
    let cancelled = false;
    void window.ade.bots.call<CtoSnapshot>({ botId: bot.id, method: "getState" }, target)
      .then((snapshot) => { if (!cancelled) setIdentity(snapshot?.identity ?? null); })
      .catch(() => {});
    return () => { cancelled = true; };
    // Keyed on the home's key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, home.key]);

  // Read fallback chain when this scout is a live project CTO reached by a project pin.
  const fallbackPinKey = projectPin?.key ?? null;
  useEffect(() => {
    setFallbackView(null);
    if (!projectPin || !sessionId || !window.ade?.agentChat?.getFallbackChain) return undefined;
    let cancelled = false;
    void window.ade.agentChat.getFallbackChain({ sessionId }, projectPin)
      .then((view) => { if (!cancelled) setFallbackView(view); })
      // The page falls back to the live summary's chain; the read failure is still reported.
      .catch((error) => captureError(error, { level: "warning", handled: true, fingerprint: ["bots", "settings-fallback-chain-read"] }));
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on pin key
  }, [fallbackPinKey, sessionId]);

  // A section that changes what lives on a resting cloud home: the person
  // wakes it explicitly ("Wake to change"). Opening a section never wakes it.
  const [waking, setWaking] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const wake = useCallback(() => {
    if (!home.resting || !home.target || waking) return;
    setWaking(true);
    setWakeError(null);
    const instanceId = home.target.cloudInstanceId;
    const machineId = home.target.machineId;
    // Explicit "Wake to change" press: record person start, start the cloud
    // computer, AND connect to it so `home.live` transitions to true and
    // unlocks Settings immediately on both Desktop and Web.
    void (async () => {
      if (instanceId) await noteCloudPersonStart(instanceId, sessionId);
      if (instanceId && window.ade.cloud?.machineAction) {
        const res = await window.ade.cloud.machineAction({ instanceId, action: "wake" });
        if (res && !res.ok) throw new Error(res.message);
      }
      if (machineId && window.ade.machines?.connect) {
        const res = await window.ade.machines.connect(machineId);
        if (!res.ok) throw new Error(res.message);
      } else if (!instanceId || !window.ade.cloud?.machineAction) {
        throw new Error(`Couldn't wake its ${BRAND.CLOUD_NAME} computer.`);
      }
    })()
      .catch((err) => setWakeError(ipcErrorMessage(err) || `Couldn't wake its ${BRAND.CLOUD_NAME} computer.`))
      .finally(() => setWaking(false));
  }, [home.resting, home.target, sessionId, waking]);

  const onIdentityChange = useCallback(async (patch: CtoIdentityPatch) => {
    const { name, avatar: _avatar, personality, ...rest } = patch;
    // The registry holds the name, the look and the personality: every client draws them from there.
    await updateBotRecord(bot, { name, personality });
    const normalizedName = name ? normalizeBotName(name) : "";
    const hasNameChange = Boolean(normalizedName && normalizedName !== bot.name);
    const homePatch = { ...rest, ...(personality ? { personality } : {}), ...(hasNameChange ? { name: normalizedName } : {}) };
    if (Object.keys(homePatch).length === 0) return;
    if (!target) {
      // Only what the home keeps needs it: the registry parts above are saved.
      if (Object.keys(rest).length === 0) return;
      throw new Error(home.offline ? `${home.label} is offline.` : "Waking its computer…");
    }
    const snapshot = await window.ade.bots.call<CtoSnapshot>({ botId: bot.id, method: "updateIdentity", args: { patch: homePatch } }, target);
    setIdentity(snapshot?.identity ?? null);
  }, [bot, home.label, home.offline, target]);

  const onModelChange = useCallback(async (modelId: string, reasoningEffort: string | null, useKey?: boolean) => {
    const selection = resolveModelSelection(modelId, reasoningEffort);
    if (!selection || switchingModel) return;
    const previous = identity?.modelPreferences;
    const sameModel = previous?.modelId === selection.modelId;
    const useApiKey = useKey ?? (sameModel && previous?.credentialId === DEFAULT_API_CREDENTIAL_ID);
    const keepRoute = sameModel && useKey === undefined;
    setSwitchingModel(true);
    try {
      // The registry's brain is the scout's main model everywhere (a new home reads it).
      await writeBotPart({ part: "brain", botId: bot.id, value: { modelId: selection.modelId, reasoningEffort: selection.reasoningEffort ?? null, ...(useApiKey ? { useApiKey: true } : {}) } });
      if (target) {
        const saved = await window.ade.bots.call<CtoSnapshot>({
          botId: bot.id,
          method: "updateIdentity",
          args: { patch: { modelPreferences: {
            ...(keepRoute ? previous : {}),
            provider: selection.provider,
            model: selection.model,
            modelId: selection.modelId,
            reasoningEffort: selection.reasoningEffort,
            ...(useApiKey ? { credentialId: DEFAULT_API_CREDENTIAL_ID } : {}),
          } } },
        }, target);
        setIdentity(saved?.identity ?? null);
        // Reconcile from the identity, including its credential. A bare update
        // would lose the key, and could move a running fallback back to main.
        await window.ade.bots.call({ botId: bot.id, method: "ensureSession", args: {} }, target);
      }
    } finally {
      setSwitchingModel(false);
    }
  }, [bot.id, identity, switchingModel, target]);

  const currentModelId = liveSummary?.modelId ?? identity?.modelPreferences?.modelId ?? bot.brain?.modelId ?? "";
  const currentEffort = liveSummary?.reasoningEffort ?? identity?.modelPreferences?.reasoningEffort ?? bot.brain?.reasoningEffort ?? null;

  const paneOverride = useCallback((pane: CtoSettingsSection): React.ReactNode | undefined => {
    if (pane === "look" || bridge) return undefined;
    if (home.offline) return <p className="ade-modern-muted">These live on {home.label}. They open once that computer is back.</p>;
    if (home.resting) {
      return (
        <RestingPane
          bot={bot}
          pane={pane}
          modelId={currentModelId}
          brain={{ reasoningEffort: currentEffort, availableModelIds, loadingModels, catalogScopeKey, switchingModel, onModelChange }}
          canWake={Boolean(home.target)}
          waking={waking}
          wakeError={wakeError}
          onWake={wake}
        />
      );
    }
    return <p className="ade-modern-muted">Loading…</p>;
  }, [availableModelIds, bot, bridge, catalogScopeKey, currentEffort, currentModelId, home.label, home.offline, home.resting, home.target, loadingModels, onModelChange, switchingModel, wake, wakeError, waking]);

  const onDeleted = useCallback(() => navigate("/bots"), [navigate]);
  const extraSections = useBotWorkspaceExtraSections(bot, home, onDeleted);
  const homeBadge = botHomeBadgeFor(home);

  return (
    <CtoSettingsPage
      bot={bot}
      botHomeBadge={homeBadge}
      name={bot.name}
      pin={projectPin}
      identity={identity}
      sessionId={sessionId}
      currentModelId={currentModelId}
      currentReasoningEffort={currentEffort}
      currentFastMode={liveSummary?.fastMode === true}
      availableModelIds={availableModelIds}
      modelPickerScope={modelPickerScope}
      loadingModels={loadingModels}
      switchingModel={switchingModel}
      signInHome={home.kind === "cloud" ? "cloud" : projectPin ?? (home.kind === "this"
        ? machineScopePin({ kind: "this", name: home.label })
        : target?.machineId ? machineScopePin({ kind: "remote", targetId: target.machineId, name: home.label }) : null)}
      onModelChange={onModelChange}
      // A read or saved view wins, also when it removed the chain (null).
      fallbackChain={fallbackView ? fallbackView.fallbackChain : liveSummary?.fallbackChain ?? null}
      fallbackChainState={fallbackView ? fallbackView.fallbackChainState : liveSummary?.fallbackChainState ?? null}
      onFallbackChainSaved={setFallbackView}
      onOpenProviderSettings={openProviderSettings}
      onIdentityChange={onIdentityChange}
      hideFallbackChain={!projectPin}
      section={section ?? "look"}
      onSectionChange={(next) => navigate(botPath(bot.id, next), { replace: true })}
      extraSections={extraSections}
      paneOverride={paneOverride}
      onBack={onBack}
    />
  );
}

/**
 * A section of a resting DAEX Cloud home: what the account copy last recorded
 * (reading it wakes nothing), and "Wake to change" for what only the computer
 * can change. Never shown asleep. Not made yet: it starts with its first message.
 */
function RestingPane({
  bot,
  pane,
  modelId,
  brain,
  canWake,
  waking,
  wakeError,
  onWake,
}: {
  bot: BotSummary;
  pane: CtoSettingsSection;
  modelId: string;
  /** Its brain while the computer rests or is not made: a pick is the registry row, read when it next starts. */
  brain: {
    reasoningEffort: string | null;
    availableModelIds: string[];
    loadingModels: boolean;
    catalogScopeKey: string;
    switchingModel: boolean;
    onModelChange: (modelId: string, reasoningEffort: string | null, useKey?: boolean) => Promise<void>;
  };
  canWake: boolean;
  waking: boolean;
  wakeError: string | null;
  onWake: () => void;
}) {
  const copyRead = useAdeCloudAccountRead(pane === "brain" ? null : botCopyCall(bot));
  const copy = copyRead.state.data?.available ? copyRead.state.data.copy : null;
  const [brainError, setBrainError] = useState<string | null>(null);
  const action = !canWake
    ? <p className="ade-modern-muted">Its {BRAND.CLOUD_NAME} computer starts with its first message; change these then.</p>
    : waking
      ? <p className="ade-modern-muted" role="status">Waking its {BRAND.CLOUD_NAME} computer…</p>
      : (
        <div className="flex items-center gap-2">
          <button type="button" className="kit-btn" data-size="sm" onClick={onWake} data-testid="bot-wake-to-change">{wakeError ? "Try again" : "Wake to change"}</button>
          {wakeError ? (
            <span className="text-[12px] text-[var(--kit-crit)]" role="alert" data-testid="bot-wake-failed">{wakeError}</span>
          ) : (
            <span className="ade-modern-muted">
              {pane === "brain" ? `Its ${BRAND.CLOUD_NAME} computer's sign-ins decide what it can run on.` : "Changes are made on its computer."}
            </span>
          )}
        </div>
      );
  if (pane === "brain") {
    // The pick is the account's brain row, saved now, computer or not; the
    // computer reads it when it starts (or wakes) and runs its next turn on it.
    const hint = brain.loadingModels
      ? "Reading its models…"
      : brainError
        ? <span style={{ color: "var(--kit-crit)" }}>{brainError}</span>
        : brain.switchingModel
          ? "Saving…"
          : canWake
            ? "Used from its next turn. Its computer stays asleep."
            : `Its ${BRAND.CLOUD_NAME} computer starts on this with its first message.`;
    return (
      <ModernSection group={CTO_SETTINGS_GROUP} anchor="bot.brain.resting" title="Brain">
        <ModernRows>
          <ModernRow
            title="Main model"
            hint={hint}
            control={(
              <BotBrainPicker
                modelId={modelId}
                reasoningEffort={brain.reasoningEffort}
                availableModelIds={brain.availableModelIds}
                modelsFromAccount
                signInHome="cloud"
                useApiKey={bot.brain?.useApiKey}
                catalogScopeKey={brain.catalogScopeKey}
                disabled={brain.switchingModel || brain.loadingModels || brain.availableModelIds.length === 0}
                keyDisabled={brain.switchingModel}
                emptyLabel={brain.availableModelIds.length ? "Not chosen yet" : "No models listed"}
                onChange={(next, effort, useKey) => {
                  setBrainError(null);
                  void brain.onModelChange(next, effort, useKey).catch((err) => setBrainError(ipcErrorMessage(err) || "Couldn't save."));
                }}
              />
            )}
          />
        </ModernRows>
      </ModernSection>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {copy ? <CtoCopyBody copy={copy} origin={bot.project?.origin ?? null} active homeName={BRAND.CLOUD_NAME} /> : copyRead.state.status === "failed" ? (
        <BotReadFailed what="what its computer saved" message={copyRead.state.message} onRetry={copyRead.retry} testId="bot-settings-read-failed" />
      ) : (
        <p className="ade-modern-muted">{copyRead.state.status === "loading" ? "Loading…" : "Nothing saved from its computer yet."}</p>
      )}
      {action}
    </div>
  );
}
