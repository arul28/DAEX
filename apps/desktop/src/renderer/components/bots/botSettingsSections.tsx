import React, { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { ArrowsLeftRight, Bell, ChatCircleText, Cloud, Desktop, FolderSimple, Trash } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { CLOUD_COMPUTER_SIGNED_OUT_LABEL } from "../../../shared/cloudMac";
import { isSameProject } from "../../../shared/botRegistry";
import type { AgentChatSendArgs } from "../../../shared/types";
import type { BotSummary } from "../../../shared/types/bots";
import { setMainScout, useProjectMainScout, writeBotPart } from "../../state/botsStore";
import { rootAppStoreApi } from "../../state/appStore";
import { ipcErrorMessage } from "../../lib/format";
import { ModernRow, ModernRows, ModernSection, SettingsToggle } from "../settings/primitives";
import { confirmDialog } from "../ui/dialog/confirm";
import type { CtoSettingsExtraSection } from "../cto/CtoSettingsPage";
import { CTO_SETTINGS_GROUP } from "../cto/ctoSettingsUi";
import { deleteBotAsPerson, deleteBotConfirmCopy } from "./botActions";
import { useBotHome, useBotSignedOutComputer, useLocalDeviceId, type BotHomeView } from "./botHome";
import { useBotProjectOptions } from "./botProjectOptions";
import { readBorrowers } from "../cloudLane/cloudRunnerDeleteNotice";
import { CloudSignedOutBanner } from "../cloudLane/CloudSignedOutBanner";
import { BotMoveSheet } from "./BotComputerPanel";
import { createBotAgentChatApi, getBotActiveLaunchId, subscribeBotActiveLaunch } from "./botAgentChatApi";
import { isUnmadeCloudHome, ScoutCloudSizeRow, useScoutCloudComputer } from "./ScoutCloudSize";
import { TextingSection } from "./BotTexting";
import { useScoutTextingAsk, useScoutTexts, type ScoutTextingAsk } from "./scoutTexts";
import { botLookTintVar } from "./botTheme";
import "./botPill.css";

/**
 * A scout's workspace sections in Settings (Computer, Project, Texting,
 * Notifications, Delete) and its home badge. Shared by a scout's settings on /bots and the
 * project CTO's on /cto.
 */

export type BotHomeBadge = { label: string; tone: "live" | "cloud" | "warn" };

export function botHomeBadgeFor(home: BotHomeView): BotHomeBadge {
  return home.offline
    ? { label: `${home.label} · Offline`, tone: "warn" }
    : home.kind === "cloud"
      ? { label: home.resting && home.machineKey ? `${BRAND.CLOUD_NAME} · Resting` : BRAND.CLOUD_NAME, tone: "cloud" }
      : home.kind === "none"
        ? { label: "No computer yet", tone: "warn" }
        : { label: home.label, tone: "live" };
}

export function useBotWorkspaceExtraSections(
  bot: BotSummary | null,
  home: BotHomeView,
  onDeleted: () => void,
  onMoveOverride?: (() => void) | null,
  /** Settings is open: the texting state is read only then. */
  active = true,
): CtoSettingsExtraSection[] {
  const texting = useScoutTexts(active && bot != null, true);
  return useMemo<CtoSettingsExtraSection[]>(() => {
    if (!bot) return [];
    return [
      {
        id: "computer",
        label: "Computer",
        description: `Where ${bot.name} runs its chat, tools and routines.`,
        icon: home.kind === "cloud" ? <Cloud size={14} weight="bold" /> : <Desktop size={14} weight="bold" />,
        tone: "teal",
        group: "workspace",
        render: () => <ComputerSection bot={bot} home={home} onMoveOverride={onMoveOverride} />,
      },
      {
        id: "project",
        label: "Project",
        description: `Default repository and main ${BRAND.BOT_NOUN} placement.`,
        icon: <FolderSimple size={14} weight="bold" />,
        tone: "blue",
        group: "workspace",
        render: () => <ProjectSection bot={bot} />,
      },
      ...(texting ? [{
        id: "texting",
        label: "Texting",
        description: `Text ${bot.name} from your phone's Messages app.`,
        icon: <ChatCircleText size={14} weight="bold" />,
        tone: "green" as const,
        group: "workspace" as const,
        render: () => <TextingSection bot={bot} view={texting} />,
      }] : []),
      {
        id: "notifications",
        label: "Notifications",
        description: "Sound, push alerts and unread badges.",
        icon: <Bell size={14} weight="bold" />,
        tone: "red",
        group: "workspace",
        render: () => <NotificationsSection bot={bot} />,
      },
      {
        id: "delete",
        label: "Delete",
        description: `Permanently remove ${bot.name}.`,
        icon: <Trash size={14} weight="bold" />,
        tone: "red",
        group: "danger",
        danger: true,
        render: () => <DeleteSection bot={bot} onDeleted={onDeleted} />,
      },
    ];
  }, [bot, home, onDeleted, onMoveOverride, texting]);
}

/**
 * The workspace sections and home badge of a scout read by its own home view
 * (the project CTO's settings on /cto). Null scout: no sections, no badge.
 */
export function useScoutWorkspaceSettings(
  bot: BotSummary | null,
  active: boolean,
  /** Leaves Settings for the chat: the scout is gone, or was just asked something. */
  onClose: () => void,
  onMoveOverride: () => void,
): { extraSections: CtoSettingsExtraSection[]; homeBadge: BotHomeBadge | null; textingAsk: ScoutTextingAsk } {
  const home = useBotHome(bot, active);
  const botId = bot?.id ?? null;
  const sessionId = bot?.status?.sessionId ?? null;
  const send = useCallback(async (args: AgentChatSendArgs) => {
    if (botId) await createBotAgentChatApi(botId, { target: home.target, resting: home.resting, machineKey: home.machineKey, sessionId }).send(args);
  }, [botId, home, sessionId]);
  const textingAsk = useScoutTextingAsk(bot, home, sessionId, send, onClose);
  const extraSections = useBotWorkspaceExtraSections(bot, home, onClose, onMoveOverride, active);
  return { extraSections, homeBadge: bot ? botHomeBadgeFor(home) : null, textingAsk };
}

function ComputerSection({
  bot,
  home,
  onMoveOverride,
}: {
  bot: BotSummary;
  home: BotHomeView;
  onMoveOverride?: (() => void) | null;
}) {
  const [moving, setMoving] = useState(false);
  const tint = botLookTintVar(bot.look);
  const signedOutId = useBotSignedOutComputer(home);
  const launchId = useSyncExternalStore(subscribeBotActiveLaunch, () => getBotActiveLaunchId(bot.id));
  // No computer yet: nothing rests, it is made by the first message.
  const { machine: computer } = useScoutCloudComputer(bot, bot.home?.kind === "cloud");
  const unmade = isUnmadeCloudHome(bot.home) && !computer;
  const starting = unmade && launchId != null;
  const statusLine = home.kind === "none"
    ? "Choose a computer so it can start working."
    : home.offline
      ? `${home.label} is offline. Move it elsewhere or wait until it comes back.`
      : home.kind !== "cloud"
        ? `Running locally on ${home.label}.`
        : unmade
          ? (starting ? "Its computer is starting." : "Its computer starts with your first message.")
          : home.resting
            ? `Resting on ${BRAND.CLOUD_NAME}. Reading stays free; a message wakes it automatically.`
            : `Running on its own ${BRAND.CLOUD_NAME} computer.`;

  return (
    <ModernSection
      group={CTO_SETTINGS_GROUP}
      anchor="bot.computer"
      title="Home computer"
      hint={`Where ${bot.name} runs its chat, tools and routines`}
    >
      <div className="ade-scout-computer-card" style={{ "--scout-tint": tint } as React.CSSProperties}>
        <div className="ade-scout-computer-card-icon" aria-hidden>
          {home.kind === "cloud" ? <Cloud size={18} weight="duotone" /> : <Desktop size={18} weight="duotone" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[13.5px] font-semibold text-fg">
              {home.kind === "none" ? "No computer yet" : home.label}
            </span>
            <span className="ade-bot-pill">
              {signedOutId ? CLOUD_COMPUTER_SIGNED_OUT_LABEL : home.offline ? "Offline" : unmade ? (starting ? "Starting" : "Not started") : home.kind === "cloud" ? (home.resting ? "Resting" : "Live") : home.kind === "none" ? "Unassigned" : "Connected"}
            </span>
          </div>
          {signedOutId ? null : <p className="mt-0.5 text-[12px] text-[var(--kit-text-2)]">{statusLine}</p>}
        </div>
        <button
          type="button"
          className="kit-btn"
          data-size="sm"
          onClick={() => {
            if (onMoveOverride) onMoveOverride();
            else setMoving(true);
          }}
          data-testid="bot-settings-move-button"
        >
          <ArrowsLeftRight size={13} weight="bold" />
          Move…
        </button>
      </div>
      {bot.home?.kind === "cloud" ? <div className="mt-2.5"><ScoutCloudSizeRow bot={bot} starting={starting} /></div> : null}
      {signedOutId ? <CloudSignedOutBanner instanceId={signedOutId} phrase={`${bot.name}'s computer`} style={{ marginTop: 10 }} /> : null}
      <p className="mt-2.5 text-[11.5px] text-[var(--kit-text-3)]">
        Moving carries the full conversation, notes, instructions and routines over automatically.
      </p>
      {moving ? <BotMoveSheet bot={bot} onClose={() => setMoving(false)} /> : null}
    </ModernSection>
  );
}

function ProjectSection({ bot }: { bot: BotSummary }) {
  const localDeviceId = useLocalDeviceId();
  const [error, setError] = useState<string | null>(null);
  const options = useBotProjectOptions(localDeviceId, bot.project);
  const selected = options.find((option) => isSameProject(option.note, bot.project))?.key ?? "";
  const isCto = bot.kind === "cto";
  const { scout: mainScout } = useProjectMainScout(bot.project);
  return (
    <ModernSection group={CTO_SETTINGS_GROUP} anchor="bot.project" title="Project" hint={`The repository ${bot.name} starts lanes in by default`}>
      <ModernRows>
        <ModernRow
          title="Default project"
          hint={error
            ? <span style={{ color: "var(--kit-crit)" }}>{error}</span>
            : isCto ? "A CTO stays with its project. It can still work anywhere you ask." : "Optional. It can still work anywhere you ask."}
          control={(
            <select
              className="kit-input"
              style={{ width: 220 }}
              aria-label="Default project"
              disabled={isCto}
              value={selected}
              onChange={(event) => {
                const note = options.find((option) => option.key === event.target.value)?.note ?? null;
                setError(null);
                void writeBotPart({ part: "project", botId: bot.id, value: note }).catch((err) => setError(ipcErrorMessage(err) || "Couldn't save."));
              }}
            >
              <option value="">None</option>
              {options.map((option) => <option key={option.key} value={option.key}>{option.note.name}</option>)}
            </select>
          )}
        />
        {bot.project ? (
          <ModernRow
            title={`Main ${BRAND.BOT_NOUN}`}
            hint={`Shows next to Chat and CLI in ${bot.project.name}`}
            control={(
              <SettingsToggle
                label={`Main ${BRAND.BOT_NOUN} of ${bot.project.name}`}
                checked={mainScout?.id === bot.id}
                onChange={(next) => {
                  setError(null);
                  void setMainScout(bot, next).catch((err) => setError(ipcErrorMessage(err) || "Couldn't save."));
                }}
              />
            )}
          />
        ) : null}
      </ModernRows>
    </ModernSection>
  );
}

function NotificationsSection({ bot }: { bot: BotSummary }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <ModernSection group={CTO_SETTINGS_GROUP} anchor="bot.notifications" title="Notifications">
      <ModernRows>
        <ModernRow
          title="Mute"
          hint={error ? <span style={{ color: "var(--kit-crit)" }}>{error}</span> : "No sound, push or unread badge. “Needs you” still shows."}
          control={(
            <SettingsToggle
              label={`Mute ${bot.name}`}
              checked={bot.muted}
              onChange={(next) => {
                setError(null);
                void writeBotPart({ part: "mute", botId: bot.id, value: next }).catch((err) => setError(ipcErrorMessage(err) || "Couldn't save."));
              }}
            />
          )}
        />
      </ModernRows>
    </ModernSection>
  );
}

function DeleteSection({ bot, onDeleted }: { bot: BotSummary; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    await readBorrowers(rootAppStoreApi.getState().projectBinding);
    const confirmed = await confirmDialog({ ...deleteBotConfirmCopy(bot), destructive: true });
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      await deleteBotAsPerson(bot);
      onDeleted();
    } catch (err) {
      setError(ipcErrorMessage(err) || "Couldn't delete it.");
      setBusy(false);
    }
  };
  return (
    <ModernSection group={CTO_SETTINGS_GROUP} anchor="bot.delete" title={`Delete ${bot.name}`}>
      <ModernRows>
        <ModernRow
          title={`Delete this ${BRAND.BOT_NOUN}`}
          hint={error ? <span style={{ color: "var(--kit-crit)" }}>{error}</span> : "Its chat, memory and routines go for good."}
          control={(
            <button type="button" className="kit-btn" data-tone="crit" data-size="sm" disabled={busy} onClick={() => void remove()} data-testid="bot-delete-button">
              <Trash size={12} /> {busy ? "Deleting…" : "Delete"}
            </button>
          )}
        />
      </ModernRows>
    </ModernSection>
  );
}
