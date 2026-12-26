import React, { useState } from "react";
import { Desktop } from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { normalizeBotName } from "../../../shared/botRegistry";
import {
  BOT_NAME_MAX_CHARS,
  BOTS_MAX_PER_ACCOUNT,
  type BotId,
  type BotProjectNote,
} from "../../../shared/types/bots";
import { refreshBots, useBotsLoad, useProjectMainScout } from "../../state/botsStore";
import { ADE_CLOUD_PLAN_ANCHOR, adeCloudSettingsRoute } from "../settings/settingsHash";
import { SettingsToggle } from "../settings/primitives";
import { Dialog } from "../ui/dialog";
import { Banner } from "../ui/notice/Banner";
import { cn } from "../ui/cn";
import { BotLookEditor } from "./avatar/BotLookPicker";
import { botLookTintVar } from "./botTheme";
import { useBotProjectOptions } from "./botProjectOptions";
import { botCloudComputersLine, ScoutWhereAndBrainFields, useScoutSetupForm } from "./scoutSetupFields";
import "./botPill.css";

export { botCloudComputersLine };

/**
 * Making a scout: a name, a look (from the name until the person picks one),
 * where it lives and, if they like, a project. Nothing else: the person tells
 * it its job in its first message, on its page.
 *
 * The registry rows are written here (account data, no pin): the sub-rows,
 * then the record. A scout on one of the person's own computers is made there
 * by its first call; one on DAEX Cloud gets its computer with its first message.
 */

/** A plain chat becoming a scout: its home is fixed to the machine it lives on. */
export type NewBotAdopt = { machineId: string; machineKey: string | null; machineName: string; sessionId: string; title: string };

/**
 * An older brain has no `bots.adoptChat`: its refusal reads as "needs an
 * update", not as a failure. The router's own refusal for an older brain
 * ("… is too old for DAEX Scouts. Update it …", `botCallRouter.olderBrainError`)
 * carries no code of its own, so the wording is matched.
 */
function isMissingAction(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unknown (ade )?action|unsupported|not (a )?function|no handler|isn't available|is too old for/i.test(message);
}

export function NewBotSheet({ onClose, onMade, adopt = null }: { onClose: () => void; onMade: (id: BotId) => void; adopt?: NewBotAdopt | null }) {
  const navigate = useNavigate();
  const [name, setName] = useState(() => (adopt ? normalizeBotName(adopt.title.slice(0, BOT_NAME_MAX_CHARS)) ?? "" : ""));
  const [projectKey, setProjectKey] = useState<string>("");
  /** The person's own choice of "main scout"; null follows whether the project has one. */
  const [pickedMain, setPickedMain] = useState<boolean | null>(null);

  const form = useScoutSetupForm({ name, disabledHome: Boolean(adopt) });
  const projectChoices = useBotProjectOptions(form.localDeviceId);
  const project = projectChoices.find((option) => option.key === projectKey)?.note ?? null;
  // A project with no main scout yet (never created, or its CTO was deleted) gets this one unless the person says no.
  // Wait until the registry has finished loading before submitting the implicit default, and keep main on retry
  // if a previous attempt already wrote this same `pendingId` as the project's main scout.
  const { load: botsLoad, message: botsLoadMessage } = useBotsLoad();
  const projectMain = useProjectMainScout(project);
  const waitingProjectMain = Boolean(project) && pickedMain === null && botsLoad !== "ready";
  const main = pickedMain ?? (botsLoad === "ready" && (!projectMain.scout || projectMain.scout.id === form.pendingId));
  const blocked = !form.cleanName || form.busy || form.full || form.homeBlocked || waitingProjectMain;

  const adoptChat = async (from: NewBotAdopt, botName: string) => {
    const missing = `Needs an update on ${from.machineId === THIS_MACHINE_ID ? "this computer" : from.machineName}.`;
    const call = window.ade?.bots?.adoptChat;
    if (!call) throw new Error(missing);
    let answer: { botId: BotId };
    try {
      // This computer by its own id; another machine by its account key when known (the
      // router resolves a key the same way on the desktop and the web client).
      const machineId = from.machineId === THIS_MACHINE_ID ? THIS_MACHINE_ID : from.machineKey ?? from.machineId;
      answer = await call({ target: { machineId }, sessionId: from.sessionId, name: botName, look: form.look });
    } catch (err) {
      throw isMissingAction(err) ? new Error(missing) : err;
    }
    void refreshBots();
    onMade(answer.botId);
  };

  const make = async () => {
    if (blocked) return;
    if (adopt && form.cleanName) {
      form.setBusy(true);
      form.setError(null);
      try {
        await adoptChat(adopt, form.cleanName);
      } catch (err) {
        form.setError(err instanceof Error ? err.message : `Couldn't make the ${BRAND.BOT_NOUN}.`);
        form.setBusy(false);
      }
      return;
    }
    const note: BotProjectNote = project && main ? { ...project, mainAt: new Date().toISOString() } : project;
    const summary = await form.createScout(note);
    if (summary) onMade(summary.id);
  };

  const tint = botLookTintVar(form.look);

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !form.busy) onClose(); }}
      title={adopt ? `Make this a ${BRAND.BOT_NOUN}` : `New ${BRAND.BOT_NOUN}`}
      width={adopt ? 480 : 680}
      dismissible={!form.busy}
      testId="new-bot-sheet"
      actions={[
        { label: form.busy ? "Making…" : "Make it", onClick: () => void make(), disabled: blocked, variant: "solid" },
        { label: "Cancel", onClick: onClose, disabled: form.busy, variant: "secondary" },
      ]}
    >
      <div
        className={cn("ade-bot-setup-grid", adopt && "ade-bot-setup-grid--single")}
        style={{ "--scout-tint": tint } as React.CSSProperties}
      >
        <div className="ade-bot-setup-stage">
          <BotLookEditor
            look={form.look}
            onChange={form.setPickedLook}
            name={name}
            onNameChange={setName}
            onNameSubmit={() => void make()}
            namePlaceholder="Name it"
            nameMaxLength={BOT_NAME_MAX_CHARS}
            autoFocusName
            heroSize={92}
            compact={!adopt}
          />
        </div>

        <div className="ade-bot-setup-options">
          {adopt ? (
            <div className="flex flex-col gap-1.5" data-testid="new-bot-adopt-home">
              <span className="ade-bot-field-label">Where it lives</span>
              <div className="ade-bot-where is-selected" aria-label={`Lives on ${adopt.machineName}`}>
                <span className="ade-bot-where-icon"><Desktop size={14} /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium text-fg">{adopt.machineName}</span>
                  <span className="block truncate text-[11px] text-[var(--kit-text-3)]">Where the chat lives. Its history comes along.</span>
                </span>
              </div>
            </div>
          ) : (
            <ScoutWhereAndBrainFields
              whereOptions={form.whereOptions}
              where={form.where}
              onSelectWhere={form.setWhereId}
              cloudState={form.cloudState}
              cloudLine={form.cloudLine}
              cloudFull={form.cloudFull}
              cloudSize={form.cloudSize}
              onUpgradeCloud={() => { onClose(); navigate(adeCloudSettingsRoute(ADE_CLOUD_PLAN_ANCHOR)); }}
              brain={form.brain}
              brainModels={form.brainModels}
              busy={form.busy}
              onChangeBrain={form.setBrainPick}
              showUnreadHint
              testIdPrefix="new-bot"
            />
          )}

          {adopt ? null : (
            <div className="flex flex-col gap-2">
              <label className="flex flex-col gap-1.5">
                <span className="ade-bot-field-label">Project <span className="ade-bot-field-opt">optional</span></span>
                <select className="kit-input" value={projectKey} onChange={(event) => { setProjectKey(event.target.value); setPickedMain(null); }} aria-label="Project">
                  <option value="">None</option>
                  {projectChoices.map((option) => <option key={option.key} value={option.key}>{option.note.name}</option>)}
                </select>
              </label>
              {project ? (
                <>
                  <div className="ade-bot-main-toggle">
                    <div className="min-w-0 flex-1">
                      <div className="text-[12px] font-medium text-fg">{`Main ${BRAND.BOT_NOUN}`}</div>
                      <div className="text-[11px] text-[var(--kit-text-3)]">
                        {`Shows next to Chat and CLI in ${project.name}${projectMain.scout ? `, in place of ${projectMain.scout.name}` : ""}`}
                      </div>
                    </div>
                    <SettingsToggle label={`Main ${BRAND.BOT_NOUN} of ${project.name}`} checked={main} onChange={setPickedMain} />
                  </div>
                  {waitingProjectMain && botsLoad === "unavailable" ? (
                    <Banner
                      layout="inline"
                      model={{
                        id: "new-bot-registry-load-error",
                        tone: "error",
                        title: `Couldn't read your ${BRAND.BOTS_NOUN}`,
                        detail: botsLoadMessage ?? undefined,
                        actions: [{ label: "Retry", onClick: () => { void refreshBots(); } }],
                      }}
                    />
                  ) : null}
                </>
              ) : null}
            </div>
          )}

          {!adopt && form.where ? (
            <div className="ade-bot-setup-hint">
              {form.where.id === "cloud"
                ? `Starts its ${BRAND.CLOUD_NAME} computer on your first message. Move it anytime.`
                : `Ready on ${form.where.label} right away. Move it to ${BRAND.CLOUD_NAME} or another computer anytime.`}
            </div>
          ) : null}

          {form.full ? (
            <p className="ade-bot-cloud-note ade-bot-cloud-note--warn" role="alert">
              {`An account can have ${BOTS_MAX_PER_ACCOUNT} ${BRAND.BOTS_NOUN}. Delete one to make another.`}
            </p>
          ) : null}
          {form.error ? (
            <Banner
              layout="inline"
              model={{
                id: "new-bot-create-error",
                tone: "error",
                title: `Couldn't make the ${BRAND.BOT_NOUN}`,
                detail: form.error,
                dismiss: { onDismiss: () => form.setError(null) },
              }}
            />
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}
