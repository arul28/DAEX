import React, { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { cloudAccountComputers } from "../../../shared/cloudComputerLimit";
import { defaultBotLookFor, newBotId, normalizeBotName } from "../../../shared/botRegistry";
import {
  BOT_NAME_MAX_CHARS,
  BOTS_MAX_PER_ACCOUNT,
  type BotId,
  type BotLook,
  type BotProjectNote,
  type BotRecord,
  type BotSummary,
} from "../../../shared/types/bots";
import { noteNewDraftRequested } from "../../lib/draftLaunchJobs";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import { botsSnapshot, noteBotMade, refreshBots, useBotIds } from "../../state/botsStore";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { retryCloudAccountRead, useCloudAccount, useCloudAccountReadFailed } from "../../state/cloudAccountStore";
import { ADE_CLOUD_PLAN_ANCHOR, adeCloudSettingsRoute } from "../settings/settingsHash";
import { writeStoredProjectRoute } from "../app/projectRouteStorage";
import { cn } from "../ui/cn";
import { StartModeSwitch } from "../work/StartModeSwitch";
import { BotLookEditor } from "./avatar/BotLookPicker";
import { BotBrainPicker, useBotHomeModelOptions } from "./BotBrainPicker";
import { botCloudComputersLine } from "./NewBotSheet";
import { botLookTintVar } from "./botTheme";
import { useBotWhereOptions } from "./botWhereOptions";
import { scoutRoute, useOpenProjectNote } from "./useMainScout";
import "./bots.css";
import "./botPill.css";
import "../cto/ctoPage.css";

/**
 * Ready-to-go setup screen shown on `/cto` when a project has no main scout yet.
 * Keeps the StartModeSwitch at the top so switching back to Chat or CLI is
 * seamless, and creates the project's main scout only when the person asks.
 */
export function ProjectScoutSetup({ active, ctoDeleted }: { active: boolean; ctoDeleted: boolean }) {
  const navigate = useNavigate();
  const pageRootRef = useRef<HTMLDivElement | null>(null);
  const scopeKey = useAppStore(selectActiveProjectStateKey);
  const routeBindingKey = useAppStore((state) => state.projectBinding?.key ?? (state.project?.rootPath ? `local:${state.project.rootPath}` : null));
  const projectRootPath = useAppStore((state) => state.project?.rootPath ?? null);
  const setWorkViewState = useAppStore((state) => state.setWorkViewState);
  const projectDisplayName = useAppStore((state) => state.project?.displayName ?? "");
  const projectNote = useOpenProjectNote();
  const { options: whereOptions, web } = useBotWhereOptions();
  const count = useBotIds().length;

  const initialName = useMemo(
    () => normalizeBotName(projectDisplayName.slice(0, BOT_NAME_MAX_CHARS)) ?? "",
    [projectDisplayName],
  );
  const [editedName, setEditedName] = useState<string | null>(null);
  const name = editedName ?? initialName;
  const setName = (next: string) => setEditedName(next);
  const [pickedLook, setPickedLook] = useState<BotLook | null>(null);
  const [whereId, setWhereId] = useState<string | null>(null);
  const [brainPick, setBrainPick] = useState<{ whereId: string; modelId: string; reasoningEffort: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingIdRef = useRef<BotId | null>(null);

  const takenLooks = useMemo(() => [...botsSnapshot().byId.values()].map((bot) => bot.look), []);
  const look = pickedLook ?? defaultBotLookFor(name.trim().toLowerCase() || "scout", takenLooks);

  const defaultWhere = whereOptions.find((option) => option.id === (web ? "cloud" : "this"))?.id ?? whereOptions[0]?.id ?? null;
  const where = whereOptions.find((option) => option.id === (whereId ?? defaultWhere)) ?? null;
  const brainModels = useBotHomeModelOptions(where?.models ?? null);
  const brain = brainPick && where && brainPick.whereId === where.id && brainModels.availableModelIds.includes(brainPick.modelId)
    ? brainPick
    : null;

  const full = count >= BOTS_MAX_PER_ACCOUNT;
  const cleanName = normalizeBotName(name);
  const cloudPicked = where?.id === "cloud";
  const cloudAccount = useCloudAccount(cloudPicked);
  const cloudOn = useAdeCloudEnabled(cloudPicked);
  const cloudReadFailed = useCloudAccountReadFailed(cloudPicked);
  const cloudLine = cloudPicked ? botCloudComputersLine(cloudAccountComputers(cloudAccount)) : null;
  const cloudState: "off" | "reading" | "failed" | "known" = !cloudPicked
    ? "known"
    : !cloudOn
      ? "off"
      : cloudLine
        ? "known"
        : cloudReadFailed ? "failed" : "reading";
  const cloudFull = cloudLine?.full ?? false;
  const blocked = !cleanName || !projectNote || busy || full || !where || cloudFull || cloudState !== "known";

  const make = async () => {
    if (blocked || !where || !cleanName) return;
    setBusy(true);
    setError(null);
    const isRetry = Boolean(pendingIdRef.current);
    const id = pendingIdRef.current ?? newBotId();
    pendingIdRef.current = id;
    const createdAt = new Date().toISOString();
    const record: BotRecord = { v: 1, id, kind: "bot", name: cleanName, look, createdAt, createdBy: { kind: "person" }, deletedAt: null };
    const home = where.home();
    const note: BotProjectNote = projectNote ? { ...projectNote, mainAt: createdAt } : null;
    try {
      const api = window.ade?.bots;
      if (!api) throw new Error(`This build can't make ${BRAND.BOTS_NOUN} yet.`);
      const homeWrite = await api.registryWrite({ part: "home", botId: id, value: home });
      if (!homeWrite.ok) throw new Error(homeWrite.message ?? `Couldn't save where the ${BRAND.BOT_NOUN} lives.`);
      if (note || isRetry) {
        const projectWrite = await api.registryWrite({ part: "project", botId: id, value: note ?? null });
        if (!projectWrite.ok) throw new Error(projectWrite.message ?? "Couldn't save its project.");
      }
      if (brain || isRetry) {
        const brainWrite = await api.registryWrite({
          part: "brain",
          botId: id,
          value: brain
            ? { modelId: brain.modelId, reasoningEffort: brain.reasoningEffort }
            : { modelId: null, reasoningEffort: null },
        });
        if (!brainWrite.ok) throw new Error(brainWrite.message ?? "Couldn't save its model.");
      }
      const wrote = await api.registryWrite({ part: "bot", botId: id, value: record });
      if (!wrote.ok) throw new Error(wrote.message ?? `Couldn't make the ${BRAND.BOT_NOUN}.`);
      const summary: BotSummary = {
        ...record,
        project: note,
        home,
        brain: brain ? { modelId: brain.modelId, reasoningEffort: brain.reasoningEffort } : null,
        muted: false,
        status: null,
        readSeq: 0,
      };
      noteBotMade(summary);
      pendingIdRef.current = null;
      void refreshBots();
      // Reset the project's remembered route off `/cto` so clicking the project
      // tab back from `/bots/<id>` lands on `/work` instead of bouncing back here.
      if (routeBindingKey) writeStoredProjectRoute(routeBindingKey, "/work");
      if (projectRootPath && projectRootPath !== routeBindingKey) writeStoredProjectRoute(projectRootPath, "/work");
      navigate(scoutRoute(id), { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : `Couldn't make the ${BRAND.BOT_NOUN}.`);
      void refreshBots();
      setBusy(false);
    }
  };

  const tint = botLookTintVar(look);
  const projectTitle = projectNote?.name || projectDisplayName || "this project";

  return (
    <div
      ref={pageRootRef}
      className="ade-cto-page"
      style={{ "--cto-accent": tint } as React.CSSProperties}
      data-testid="project-scout-setup"
    >
      <div className="ade-cto-main">
        <div className="ade-cto-header">
          <div className="col-start-2 justify-self-center">
            <StartModeSwitch
              mode="scout"
              visible={active}
              onPickScout={() => {}}
              onPickDraft={(kind) => {
                if (!scopeKey) return;
                noteNewDraftRequested(scopeKey);
                setWorkViewState(scopeKey, (prev) => ({
                  ...prev,
                  draftKind: kind,
                  activeItemId: null,
                  selectedItemId: null,
                  workSidebarOpen: false,
                  workViewMode: "list",
                  workFocusGrid: false,
                }));
                navigate("/work");
              }}
            />
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-6">
          <div className="ade-bot-setup-card mx-auto my-auto w-full max-w-[680px] rounded-2xl border border-fg/[0.08] bg-fg/[0.025] p-6 shadow-sm">
            <div className="mb-5">
              <h2 className="m-0 font-sans text-[15px] font-semibold text-fg">
                {ctoDeleted ? `New ${BRAND.BOT_NOUN} for ${projectTitle}` : `Set up ${projectTitle}'s ${BRAND.BOT_NOUN}`}
              </h2>
              <p className="mt-1 mb-0 font-sans text-[12px] text-[var(--kit-text-3)]">
                {`Pick a look and where it lives. Tell it what you want it to do in its first message.`}
              </p>
            </div>

            <div className="ade-bot-setup-grid" style={{ "--scout-tint": tint } as React.CSSProperties}>
              <div className="ade-bot-setup-stage">
                <BotLookEditor
                  look={look}
                  onChange={setPickedLook}
                  name={name}
                  onNameChange={setName}
                  onNameSubmit={() => void make()}
                  namePlaceholder="Name it"
                  nameMaxLength={BOT_NAME_MAX_CHARS}
                  autoFocusName={active}
                  heroSize={88}
                  compact
                />
              </div>

              <div className="ade-bot-setup-options">
                <fieldset className="flex flex-col gap-1.5">
                  <legend className="ade-bot-field-label mb-1.5">Where it lives</legend>
                  <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Where it lives">
                    {whereOptions.map((option) => {
                      const selected = option.id === where?.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => setWhereId(option.id)}
                          className={cn("ade-bot-where", selected && "is-selected")}
                        >
                          <span className="ade-bot-where-icon">{option.icon}</span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-[12.5px] font-medium text-fg">{option.label}</span>
                              {option.id === "cloud" ? (
                                <span className="ade-bot-pill">Always on</span>
                              ) : option.id === "this" ? (
                                <span className="ade-bot-pill">Instant</span>
                              ) : null}
                            </span>
                            {option.detail ? <span className="block truncate text-[11px] text-[var(--kit-text-3)]">{option.detail}</span> : null}
                          </span>
                          <span className="ade-bot-where-dot" aria-hidden />
                        </button>
                      );
                    })}
                  </div>
                  {cloudState === "reading" ? (
                    <div className="ade-bot-cloud-note" role="status">{`Reading your ${BRAND.CLOUD_NAME} plan…`}</div>
                  ) : cloudState === "failed" || cloudState === "off" ? (
                    <div className="ade-bot-cloud-note ade-bot-cloud-note--crit" role="status">
                      <span className="min-w-0 flex-1">
                        {cloudState === "off" ? `${BRAND.CLOUD_NAME} isn't available in this window.` : `Couldn't read your ${BRAND.CLOUD_NAME} plan.`}
                      </span>
                      {cloudState === "failed" ? (
                        <button type="button" className="ade-bot-inline-btn" onClick={retryCloudAccountRead}>Retry</button>
                      ) : null}
                    </div>
                  ) : null}
                  {cloudLine ? (
                    <div className={cn("ade-bot-cloud-note", cloudFull && "ade-bot-cloud-note--warn")}>
                      <span className="min-w-0 flex-1">{cloudLine.text}</span>
                      {cloudFull ? (
                        <button
                          type="button"
                          className="ade-bot-inline-btn"
                          onClick={() => navigate(adeCloudSettingsRoute(ADE_CLOUD_PLAN_ANCHOR))}
                        >
                          Upgrade
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </fieldset>

                {where ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="ade-bot-field-label">Brain <span className="ade-bot-field-opt">optional</span></span>
                    <BotBrainPicker
                      modelId={brain?.modelId ?? ""}
                      reasoningEffort={brain?.reasoningEffort ?? null}
                      availableModelIds={brainModels.availableModelIds}
                      disabled={busy || brainModels.loadingModels || brainModels.availableModelIds.length === 0}
                      emptyLabel={brainModels.loadingModels ? "Reading its models…" : brainModels.availableModelIds.length ? "Home picks" : "No models signed in there"}
                      onChange={(modelId, reasoningEffort) => setBrainPick({ whereId: where.id, modelId, reasoningEffort })}
                    />
                  </div>
                ) : null}

                {full ? (
                  <p className="ade-bot-cloud-note ade-bot-cloud-note--warn" role="alert">
                    {`An account can have ${BOTS_MAX_PER_ACCOUNT} ${BRAND.BOTS_NOUN}. Delete one to make another.`}
                  </p>
                ) : null}
                {error ? <p className="ade-bot-cloud-note ade-bot-cloud-note--crit" role="alert">{error}</p> : null}

                <div className="mt-2 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    className="kit-btn kit-btn-ghost"
                    disabled={busy}
                    onClick={() => navigate("/bots")}
                  >
                    {`Open ${BRAND.BOTS_TAB_LABEL}`}
                  </button>
                  <button
                    type="button"
                    className="kit-btn kit-btn-primary"
                    disabled={blocked}
                    onClick={() => void make()}
                    data-testid="project-scout-create-btn"
                  >
                    {busy ? "Making…" : `Make ${BRAND.BOT_NOUN}`}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
