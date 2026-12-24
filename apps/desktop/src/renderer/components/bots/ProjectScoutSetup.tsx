import React, { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { normalizeBotName } from "../../../shared/botRegistry";
import { BOT_NAME_MAX_CHARS, BOTS_MAX_PER_ACCOUNT } from "../../../shared/types/bots";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import { ADE_CLOUD_PLAN_ANCHOR, adeCloudSettingsRoute } from "../settings/settingsHash";
import { writeStoredProjectRouteForProject } from "../app/projectRouteStorage";
import { Banner } from "../ui/notice/Banner";
import { openWorkDraftFromScout, StartModeSwitch } from "../work/StartModeSwitch";
import { BotLookEditor } from "./avatar/BotLookPicker";
import { botLookTintVar } from "./botTheme";
import { ScoutWhereAndBrainFields, useScoutSetupForm } from "./scoutSetupFields";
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
  const scopeKey = useAppStore(selectActiveProjectStateKey);
  const routeBindingKey = useAppStore((state) => state.projectBinding?.key ?? (state.project?.rootPath ? `local:${state.project.rootPath}` : null));
  const projectRootPath = useAppStore((state) => state.project?.rootPath ?? null);
  const setWorkViewState = useAppStore((state) => state.setWorkViewState);
  const projectDisplayName = useAppStore((state) => state.project?.displayName ?? "");
  const projectNote = useOpenProjectNote();

  const initialName = useMemo(
    () => normalizeBotName(projectDisplayName.slice(0, BOT_NAME_MAX_CHARS)) ?? "",
    [projectDisplayName],
  );
  const [editedName, setEditedName] = useState<string | null>(null);
  const name = editedName ?? initialName;

  const form = useScoutSetupForm({ name });
  const leftSetupRef = useRef(false);
  useEffect(() => () => {
    leftSetupRef.current = true;
  }, []);
  const blocked = !form.cleanName || !projectNote || form.busy || form.full || form.homeBlocked;

  const make = async () => {
    if (blocked || !projectNote) return;
    const summary = await form.createScout({ ...projectNote, mainAt: new Date().toISOString() });
    if (!summary) return;
    // Reset the project's remembered route off `/cto` so clicking the project
    // tab back from `/bots/<id>` lands on `/work` instead of bouncing back here.
    writeStoredProjectRouteForProject(routeBindingKey, projectRootPath, "/work");
    // Respect a Chat/CLI/Scouts navigation the person made while creation was in flight.
    if (!leftSetupRef.current) {
      navigate(scoutRoute(summary.id), { replace: true });
    }
  };

  const tint = botLookTintVar(form.look);
  const projectTitle = projectNote?.name || projectDisplayName || "this project";

  return (
    <div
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
                leftSetupRef.current = true;
                openWorkDraftFromScout(scopeKey, kind, setWorkViewState, navigate);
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
                Pick a look and where it lives. Tell it what you want it to do in its first message.
              </p>
            </div>

            <div className="ade-bot-setup-grid" style={{ "--scout-tint": tint } as React.CSSProperties}>
              <div className="ade-bot-setup-stage">
                <BotLookEditor
                  look={form.look}
                  onChange={form.setPickedLook}
                  name={name}
                  onNameChange={setEditedName}
                  onNameSubmit={() => void make()}
                  namePlaceholder="Name it"
                  nameMaxLength={BOT_NAME_MAX_CHARS}
                  autoFocusName={active}
                  heroSize={88}
                  compact
                />
              </div>

              <div className="ade-bot-setup-options">
                <ScoutWhereAndBrainFields
                  whereOptions={form.whereOptions}
                  where={form.where}
                  onSelectWhere={form.setWhereId}
                  cloudState={form.cloudState}
                  cloudLine={form.cloudLine}
                  cloudFull={form.cloudFull}
                  cloudSize={form.cloudSize}
                  onUpgradeCloud={() => navigate(adeCloudSettingsRoute(ADE_CLOUD_PLAN_ANCHOR))}
                  brain={form.brain}
                  brainModels={form.brainModels}
                  busy={form.busy}
                  onChangeBrain={form.setBrainPick}
                />

                {form.full ? (
                  <p className="ade-bot-cloud-note ade-bot-cloud-note--warn" role="alert">
                    {`An account can have ${BOTS_MAX_PER_ACCOUNT} ${BRAND.BOTS_NOUN}. Delete one to make another.`}
                  </p>
                ) : null}
                {form.error ? (
                  <Banner
                    layout="inline"
                    model={{
                      id: "project-scout-create-error",
                      tone: "error",
                      title: `Couldn't make ${projectTitle}'s ${BRAND.BOT_NOUN}`,
                      detail: form.error,
                      dismiss: { onDismiss: () => form.setError(null) },
                    }}
                  />
                ) : null}

                <div className="mt-2 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    className="kit-btn kit-btn-ghost"
                    disabled={form.busy}
                    onClick={() => {
                      leftSetupRef.current = true;
                      navigate("/bots");
                    }}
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
                    {form.busy ? "Making…" : `Make ${BRAND.BOT_NOUN}`}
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
