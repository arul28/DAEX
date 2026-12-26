import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { cloudAccountComputers } from "../../../shared/cloudComputerLimit";
import { cloudCatalogOf } from "../../../shared/adeCloud";
import { cloudAllSizes, cloudOfferedSize, cloudTierOfMachine, type CloudSizeId } from "../../../shared/cloudTiers";
import type { BotHome, BotMachineTarget, BotSummary } from "../../../shared/types/bots";
import type { BotComputerScreen, BotComputerSeat } from "../../../shared/botScreen";
import type { AgentChatRemoteWorkUse, AgentChatSessionSummary, OpenProjectBinding } from "../../../shared/types";
import type { DeviceKind } from "../../../shared/types/deviceSources";
import { compareSessionToolUse, sessionToolUseKey, type SessionToolUse } from "../../../shared/sessionToolUse";
import { refreshBots, writeBotPart } from "../../state/botsStore";
import { retryCloudAccountRead, useCloudAccount, useCloudAccountReadFailed } from "../../state/cloudAccountStore";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";
import { ADE_CLOUD_PLAN_ANCHOR, adeCloudSettingsRoute } from "../settings/settingsHash";
import { botCloudComputersLine } from "./NewBotSheet";
import type { WorkSidebarTab } from "../../state/appStore";
import { sessionToolUseLabel } from "../terminals/SessionToolUseMarks";
import { WORK_TOOL_COMPONENTS, type WorkToolPanelProps } from "../terminals/workToolPanels";
import { workCopyUseOn } from "../terminals/workToolCatalog";
import { desktopToolForMachinePlatform } from "../terminals/workTools";
import type { ToolMachine } from "../terminals/useToolMachines";
import { Dialog } from "../ui/dialog";
import { cn } from "../ui/cn";
import { useBotHomeResolver, type BotHomeView } from "./botHome";
import { botWhereIdOf, useBotWhereOptions } from "./botWhereOptions";
import { SCOUT_CLOUD_SIZE_DEFAULT, ScoutCloudSizeKept, ScoutCloudSizePick, scoutCloudSizeBlock, useScoutCloudComputer, withScoutCloudSize } from "./ScoutCloudSize";
import { useBotHomeProjectPin, useBotSeatPin } from "./useBotHomeProjectPin";
import { BotToolEmpty, BotToolPane, botToolPanelProps, isBotComputerTool, type BotToolSeat } from "./BotComputerTools";
import { BotAvatar } from "./avatar/BotAvatar";
import { botAnimalLabel } from "./avatar/BotLookPicker";
import { botLookTintVar } from "./botTheme";
import { RemoteOrLaneTool } from "../terminals/remoteWorkToolPanels";
import { ChatToolHoldStrip } from "../terminals/ToolHoldBar";
import { useChatToolHolds, useToolHoldFeed } from "../../state/toolHoldStore";
import type { ToolHold, ToolHoldKind } from "../../../shared/types/toolHolds";
import "./botPill.css";

/** What `bots.call({ method: "computerView" })` answers (`screen`, then `owner` and on, from homes that know them). */
type BotComputerView = {
  botId: string;
  sessionId: string | null;
  laneId: string | null;
  toolUse: SessionToolUse[];
  screen?: BotComputerScreen | null;
  owner?: BotComputerSeat | null;
  platform?: string | null;
  browserRoot?: string | null;
};

/** While it works, what it has open is read again once its steps pause this long. */
const WORKING_READ_MS = 1_500;
const WINDOWS_READ_MS = 700;

/** Its tools' owner; an older home's from what it does say. */
function seatOwnerOf(view: BotComputerView | null, homePin: OpenProjectBinding | null): BotComputerSeat | null {
  if (!view) return null;
  if (view.owner !== undefined) return view.owner;
  if (view.screen) return { ownerId: view.screen.ownerId, ownerKind: view.screen.ownerKind, projectId: view.screen.projectId };
  if (!view.laneId || !homePin) return null;
  return { ownerId: view.laneId, ownerKind: "lane", projectId: homePin.kind === "remote" ? homePin.projectId : "" };
}

/** What the panel knows about a scout's tools: read once here, shown by its tabs and by the open tool. */
type BotComputer = {
  seat: BotToolSeat;
  /** Its other open tools (a phone, an app, a tool on another machine). */
  uses: SessionToolUse[];
  holds: ReadonlyMap<ToolHoldKind, ToolHold>;
  remoteWork: AgentChatRemoteWorkUse[];
  homePin: OpenProjectBinding | null;
  laneId: string | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
};

/**
 * A scout's browser, its screen and any other tool it has open. Looking starts
 * nothing; the person's own Start in a pane does. Read from the home when the
 * panel opens, when a turn ends, when its screen changes, and as it works while
 * a tool is on screen; never while a cloud home rests (that would wake it).
 */
export function useBotComputer({ bot, home, turnsFinished, turnActive, liveStep, openTool, onOpenTool }: {
  bot: BotSummary;
  home: BotHomeView;
  turnsFinished: number;
  turnActive: boolean;
  liveStep: string | null;
  /** The tool on screen: "browser", "screen", or another use's key; null while another tab shows. */
  openTool: string | null;
  onOpenTool: (tool: string | null) => void;
}): BotComputer {
  const [view, setView] = useState<BotComputerView | null>(null);
  const [remoteWork, setRemoteWork] = useState<AgentChatRemoteWorkUse[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const readAgain = useCallback(() => setAttempt((value) => value + 1), []);
  const target = home.live ? home.target : null;

  // A re-read of the same home (a turn ended, a window opened or closed, a Retry) keeps what is shown until the
  // answer comes, so an open live view stays mounted; another scout or home starts empty.
  const readHomeKey = `${bot.id}\u0000${home.key}`;
  const shownHomeKey = React.useRef<string | null>(null);
  useEffect(() => {
    const sameHome = shownHomeKey.current === readHomeKey;
    shownHomeKey.current = readHomeKey;
    if (!sameHome || !target) {
      setView(null);
      setRemoteWork([]);
    }
    setError(null);
    if (!target) return undefined;
    let cancelled = false;
    void window.ade.bots.call<BotComputerView>({ botId: bot.id, method: "computerView" }, target)
      .then((next) => { if (!cancelled) setView(next ?? null); })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); });
    return () => { cancelled = true; };
    // Keyed on the home's key: a rebuilt target for the same home reads nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, home.key, turnsFinished, attempt]);
  const watching = openTool != null;
  // The machines it drives through a work copy (`--machine`) are on its chat's
  // summary. Only an open tool shows them.
  useEffect(() => {
    if (!target || !watching) return undefined;
    let cancelled = false;
    void window.ade.bots.call<AgentChatSessionSummary | null>({ botId: bot.id, method: "chat.getSummary" }, target)
      .then((summary) => { if (!cancelled) setRemoteWork(Array.isArray(summary?.remoteWork) ? summary.remoteWork : []); })
      .catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id, home.key, turnsFinished, attempt, watching]);
  useEffect(() => {
    if (!turnActive || !watching) return undefined;
    const timer = setTimeout(readAgain, WORKING_READ_MS);
    return () => clearTimeout(timer);
  }, [liveStep, readAgain, turnActive, watching]);

  const homePin = useBotHomeProjectPin(bot, home);
  const read = seatOwnerOf(view, homePin);
  // One object per owner, so an effect keyed on it does not restart on each read.
  const owner = useMemo<BotComputerSeat | null>(
    () => read,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [read?.ownerId, read?.ownerKind, read?.projectId],
  );
  const pin = useBotSeatPin(home, owner, homePin);
  const ownerId = owner?.ownerId ?? null;
  const chatSessionId = view?.sessionId ?? null;
  // Holds on its tools: one read of a live home's brain, then its events. A
  // resting or offline home is never asked; its chat's card still says.
  useToolHoldFeed(chatSessionId, pin, home.live && pin != null, ownerId);
  const holds = useChatToolHolds(chatSessionId, ownerId);
  // A screen that starts or stops, or a window that opens or closes, reads it
  // again: the screen's own events through its pin; no poll.
  useEffect(() => {
    const api = window.ade.macDesktop;
    if (!api || !pin || !ownerId) return undefined;
    // An app that starts moves its windows many times: one read for the burst.
    let timer: number | null = null;
    const stop = api.onEvent((event) => {
      const own = event.type === "display-created" ? event.display.laneId === ownerId
        : (event.type === "display-destroyed" || event.type === "windows-changed") && event.laneId === ownerId;
      if (!own) return;
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(readAgain, event.type === "windows-changed" ? WINDOWS_READ_MS : 0);
    }, pin);
    return () => {
      stop();
      if (timer != null) window.clearTimeout(timer);
    };
    // Keyed on the pin's key: a rebuilt pin for the same copy subscribes nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerId, pin?.key, readAgain]);

  const browserUse = view?.toolUse?.find((use) => use.tool === "browser" && !use.machineKey?.trim()) ?? null;
  const uses = useMemo(() => {
    // Its own browser and screen have their tabs; the list is every other tool.
    const listed = [...(Array.isArray(view?.toolUse) ? view!.toolUse : [])]
      .filter((use) => !((use.tool === "browser" || use.tool === "desktop") && !use.machineKey?.trim()));
    // A device in the person's hands is shown even when this turn's marks
    // don't list it (handed over between turns): it is what they hand back.
    for (const [kind, hold] of holds) {
      const tool = HELD_USE_TOOL[kind];
      if (!tool || listed.some((use) => use.tool === tool && !use.machineKey?.trim())) continue;
      const since = hold.takenAt ?? hold.startedAt;
      listed.push({ tool, since, lastUsedAt: since, held: true });
    }
    return listed.sort(compareSessionToolUse);
  }, [holds, view]);
  // A listed tool that closed gives its room back.
  const openGone = openTool != null && !isBotComputerTool(openTool) && view != null
    && !uses.some((use) => sessionToolUseKey(use) === openTool);
  useEffect(() => {
    if (openGone) onOpenTool(null);
  }, [onOpenTool, openGone]);
  // While a tool is on screen, the one the scout hands over (or the person takes from a card) comes
  // up in its place. On another tab only its mark shows: the person's reading is not taken away.
  const held = useMemo(() => {
    for (const [kind, hold] of holds) {
      if (kind === "browser" || kind === "screen") return { tool: kind as string, holdId: hold.holdId };
      const use = uses.find((entry) => entry.tool === HELD_USE_TOOL[kind] && !entry.machineKey?.trim());
      if (use) return { tool: sessionToolUseKey(use), holdId: hold.holdId };
    }
    return null;
  }, [holds, uses]);
  const heldTool = held?.tool ?? null;
  useEffect(() => {
    if (heldTool && watching) onOpenTool(heldTool);
    // Keyed on the hold: coming to the tools later keeps the tab the person pressed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heldTool, held?.holdId, onOpenTool]);

  return {
    seat: {
      bot,
      home,
      owner,
      pin,
      sessionId: chatSessionId,
      platform: view?.platform ?? null,
      screen: view?.screen ?? null,
      browserRoot: view?.browserRoot ?? null,
      browserUse,
      onDisplayChange: readAgain,
    },
    uses,
    holds,
    remoteWork,
    homePin,
    laneId: view?.laneId ?? null,
    loading: !view,
    error: view ? null : error,
    retry: readAgain,
  };
}

/**
 * One open tool, edge to edge under the panel's tabs: the Work tab's own pane
 * for it, given the address of the place the scout drives it. A tool on
 * another machine goes through its work copy there (that machine's pin); its
 * browser and screen through the home's pin for the runtime that holds them
 * (`owner`). Never the tab's machine. With no live tool, one line says why and
 * what to do.
 */
export function BotToolPage({ computer, tool, takeOverSlot, onMove }: {
  computer: BotComputer;
  tool: string;
  /** Where the tool's Take over goes: the end of the panel's tab row. */
  takeOverSlot: HTMLElement | null;
  onMove: () => void;
}) {
  const { seat, uses, remoteWork, homePin, laneId } = computer;
  const { bot, home } = seat;
  const own = isBotComputerTool(tool) ? tool : null;
  const name = own === "browser" ? "browser" : "screen";
  if (home.kind === "none") {
    return (
      <BotToolEmpty tool={tool} title={`${bot.name} has no computer yet`} hint="Give it one, and its browser and screen open here.">
        <button type="button" className="kit-btn" data-size="sm" onClick={onMove}>Choose a computer</button>
      </BotToolEmpty>
    );
  }
  if (home.offline) return <BotToolEmpty tool={tool} title={`${home.label} isn't connected`} hint={`Its ${name} opens here when that computer is back.`} />;
  if (home.resting) {
    return <BotToolEmpty tool={tool} title={`Its ${name} opens while it works`} hint={`Send ${bot.name} a message to start its ${BRAND.CLOUD_NAME} computer.`} />;
  }
  // A failed re-read keeps the view it had, so a take-over shown in it stays put.
  if (computer.error) {
    return (
      <BotToolEmpty tool={tool} title={`Couldn't load what ${bot.name} has open`} hint={computer.error}>
        <button type="button" className="kit-btn" data-size="sm" onClick={computer.retry} data-testid="bot-computer-read-failed">Try again</button>
      </BotToolEmpty>
    );
  }
  if (own) {
    return (
      <BotToolPane
        key={`${own}:${seat.owner?.ownerId ?? "none"}:${seat.pin?.key ?? "none"}`}
        seat={seat}
        tool={own}
        remoteWork={remoteWork}
        loading={computer.loading}
        takeOverSlot={takeOverSlot}
      />
    );
  }
  const use = uses.find((entry) => sessionToolUseKey(entry) === tool) ?? null;
  if (!use) return <BotToolEmpty tool={tool} title="Connecting…" />;
  return (
    <BotToolViewer
      key={sessionToolUseKey(use)}
      bot={bot}
      use={use}
      laneId={laneId}
      sessionId={seat.sessionId}
      remoteWork={remoteWork}
      homePin={homePin}
      holdPin={seat.pin}
      takeOverSlot={takeOverSlot}
    />
  );
}

/* ── The live pane ── */

/** The tool mark of a held device; the browser and the screen have their own tabs. */
const HELD_USE_TOOL: Partial<Record<ToolHoldKind, SessionToolUse["tool"]>> = {
  ios: "ios-simulator",
  android: "android-emulator",
};

/** The Work tool that shows a tool use, and the device kind a work copy on another machine is chosen by. */
function workToolFor(use: SessionToolUse): { tool: WorkSidebarTab; kind: DeviceKind | null } | null {
  switch (use.tool) {
    case "browser": return { tool: "browser", kind: null };
    case "app-control": return { tool: "app-control", kind: "app" };
    case "ios-simulator": return { tool: "ios", kind: "ios" };
    case "android-emulator": return { tool: "android", kind: "android" };
    case "desktop": return {
      tool: use.desktopKind === "windows" ? "windows-desktop" : desktopToolForMachinePlatform(use.machinePlatform ?? (use.desktopKind === "linux" ? "linux" : "darwin")),
      kind: "screen",
    };
    default: return null;
  }
}

/**
 * The picked tool's live pane. A tool on another machine (`--machine`) is
 * shown through the scout's work copy there; a tool on the home through the
 * home's pin. When neither address is known here, it says so in one line
 * instead of reaching the tab's machine.
 */
function BotToolViewer({
  bot,
  use,
  laneId,
  sessionId,
  remoteWork,
  homePin,
  holdPin,
  takeOverSlot,
}: {
  bot: BotSummary;
  use: SessionToolUse;
  laneId: string | null;
  sessionId: string | null;
  remoteWork: AgentChatRemoteWorkUse[];
  homePin: OpenProjectBinding | null;
  /** The brain that runs the chat: where its take-overs live. */
  holdPin: OpenProjectBinding | null;
  takeOverSlot: HTMLElement | null;
}) {
  const mapped = workToolFor(use);
  const machineKey = use.machineKey?.trim() || null;
  const workCopy = machineKey ? workCopyUseOn(remoteWork, machineKey) : null;
  let props: WorkToolPanelProps | null = null;
  let cannot: string | null = null;
  if (!mapped) {
    cannot = "It has no live view here.";
  } else if (machineKey) {
    if (workCopy && mapped.tool === "browser") {
      // The browser has no device row to pick a machine by: its pane is
      // mounted on the work copy's machine directly, through that machine's
      // own pin once this window reaches it. Never the home's or the tab's.
      const Browser = WORK_TOOL_COMPONENTS.browser;
      return (
        <div className="ade-bot-viewer" data-testid="bot-tool-viewer" data-tool="browser">
          <ChatToolHoldStrip chatSessionId={sessionId} tool="browser" pin={holdPin} laneId={laneId} agentActivity={sessionToolUseLabel(use)} takeOverSlot={takeOverSlot} testIdPrefix="bot-tool">
          <RemoteOrLaneTool
            use={workCopy}
            testId="bot-browser-remote"
            renderLane={() => null}
            renderRemote={(remote, remotePin) => (
              <Browser
                key={`${remotePin.key}:${remote.workCopyLaneId}`}
                {...botToolPanelProps({ laneId: remote.workCopyLaneId, runtimePin: remotePin, sessionId, remoteWork })}
              />
            )}
          />
          </ChatToolHoldStrip>
        </div>
      );
    }
    if (!workCopy || !mapped.kind) {
      cannot = `${bot.name} drives this on ${use.machineName ?? "another computer"}; its live view shows from a chat there.`;
    } else {
      const machine: ToolMachine = {
        key: workCopy.machineKey,
        name: workCopy.machineName,
        platform: (workCopy.machinePlatform as NodeJS.Platform | null) ?? null,
        online: true,
        isChat: false,
        isViewer: false,
      };
      // The pane picks the work copy on `machine` and reads it through that
      // machine's own pin (`RemoteOrLaneTool`); `homePin` is only the chat's.
      props = botToolPanelProps({ laneId: workCopy.workCopyLaneId, runtimePin: homePin, sessionId, remoteWork, deviceMachines: { [mapped.kind]: machine } });
    }
  } else if (homePin && laneId) {
    props = botToolPanelProps({ laneId, runtimePin: homePin, sessionId, remoteWork });
  } else {
    cannot = `It has no live view here. Ask ${bot.name} for a screenshot.`;
  }
  if (!props || !mapped) {
    return <BotToolEmpty tool={use.tool} title={sessionToolUseLabel(use)} hint={cannot ?? "It has no live view here."} />;
  }
  const Panel = WORK_TOOL_COMPONENTS[mapped.tool];
  return (
    <div className="ade-bot-viewer" data-testid="bot-tool-viewer" data-tool={mapped.tool}>
      <ChatToolHoldStrip chatSessionId={sessionId} tool={mapped.tool} pin={holdPin} laneId={laneId} agentActivity={sessionToolUseLabel(use)} takeOverSlot={takeOverSlot} testIdPrefix="bot-tool">
        <Panel {...props} />
      </ChatToolHoldStrip>
    </div>
  );
}

/* ── Move ── */

const ADOPT_TRIES = 3;

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

function fromHomeHintOf(bot: BotSummary): {
  deviceId: string | null;
  machineKey: string | null;
  cloudInstanceId: string | null;
  sessionId: string | null;
} | null {
  const home = bot.home;
  if (!home) return null;
  if (home.kind === "cloud") {
    return {
      deviceId: home.deviceId ?? null,
      machineKey: home.machineKey ?? null,
      cloudInstanceId: home.instanceId ?? null,
      sessionId: bot.status?.sessionId ?? null,
    };
  }
  return {
    deviceId: home.deviceId ?? null,
    machineKey: null,
    cloudInstanceId: null,
    sessionId: bot.status?.sessionId ?? null,
  };
}

/**
 * Moves a scout to another home: flushes the old live home's latest account
 * copy (never waking a resting cloud computer), writes the registry's `home`
 * row (account data, no pin; the old home refuses its turns from then on),
 * then has the new home take notes, routines and the full conversation. A
 * DAEX Cloud home takes the copy and conversation when its computer starts.
 */
async function moveBotHome(
  bot: BotSummary,
  next: BotHome,
  target: BotMachineTarget | null,
  previousLiveTarget: BotMachineTarget | null,
): Promise<{ adopted: boolean }> {
  const fromHome = fromHomeHintOf(bot);
  // Best-effort flush of any debounced notes/turns on the old live home before the home row flips.
  if (previousLiveTarget) {
    await Promise.race([
      window.ade.bots.call({ botId: bot.id, method: "flushAccountCopy" }, previousLiveTarget).catch(() => null),
      pause(2_500),
    ]);
  }
  await writeBotPart({ part: "home", botId: bot.id, value: next });
  void refreshBots();
  if (next.kind === "cloud" || !target) return { adopted: false };
  for (let attempt = 0; attempt < ADOPT_TRIES; attempt += 1) {
    try {
      await window.ade.bots.call(
        { botId: bot.id, method: "adoptAccountCopy", args: { home: next, ...(fromHome ? { fromHome } : {}) } },
        target,
      );
      return { adopted: true };
    } catch {
      if (attempt < ADOPT_TRIES - 1) await pause(1500 * (attempt + 1));
    }
  }
  return { adopted: false };
}

export function BotMoveSheet({ bot, onClose }: { bot: BotSummary; onClose: () => void }) {
  const navigate = useNavigate();
  const { options, localDeviceId } = useBotWhereOptions();
  const resolve = useBotHomeResolver();
  const currentId = botWhereIdOf(bot.home, localDeviceId);
  const currentOption = options.find((option) => option.id === currentId) ?? null;
  const currentLabel = currentOption?.label ?? (bot.home?.kind === "cloud" ? BRAND.CLOUD_NAME : bot.home?.name ?? "No computer");
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const picked = options.find((option) => option.id === pickedId && option.id !== currentId) ?? null;
  const cloudPicked = picked?.id === "cloud";
  const cloudAccount = useCloudAccount(cloudPicked);
  const cloudOn = useAdeCloudEnabled(cloudPicked);
  const cloudReadFailed = useCloudAccountReadFailed(cloudPicked);
  // Moved off DAEX Cloud before, and its computer is still there: it goes back to that one.
  const { machine: kept, list: computersList } = useScoutCloudComputer(bot, cloudPicked);
  const cloudLine = cloudPicked ? botCloudComputersLine(cloudAccountComputers(cloudAccount)) : null;
  const cloudState: "off" | "reading" | "failed" | "known" = !cloudPicked
    ? "known"
    : !cloudOn
      ? "off"
      : computersList === "failed"
        ? "failed"
        : cloudLine && computersList === "read"
          ? "known"
          : cloudReadFailed ? "failed" : "reading";
  const cloudFull = !kept && (cloudLine?.full ?? false);
  const [cloudSizeId, setCloudSizeId] = useState<CloudSizeId>(SCOUT_CLOUD_SIZE_DEFAULT);
  const moveDisabled = !picked || busy || cloudFull || cloudState !== "known" || (cloudPicked && !kept && scoutCloudSizeBlock(cloudAccount, cloudSizeId) != null);
  const tint = botLookTintVar(bot.look);

  const move = async () => {
    if (moveDisabled || !picked) return;
    setBusy(true);
    setError(null);
    const home = picked.home();
    // The size its next new computer starts at: the kept one's, or the nearest offered when that one is no longer.
    const catalog = cloudCatalogOf(cloudAccount);
    const keptSize = kept ? cloudTierOfMachine(kept, cloudAllSizes(catalog)) : null;
    const next: BotHome = home.kind === "cloud"
      ? withScoutCloudSize(home, (keptSize && cloudOfferedSize(catalog, keptSize.id)?.id) ?? cloudSizeId)
      : home;
    try {
      const target = resolve({ home: next }).target;
      const previous = resolve({ home: bot.home });
      const previousLiveTarget = previous.live && !previous.resting ? previous.target : null;
      const { adopted } = await moveBotHome(bot, next, target, previousLiveTarget);
      if (next.kind !== "cloud" && !adopted) {
        setNote(`${bot.name} lives on ${picked.label} now. Its notes and conversation come along once that computer catches up.`);
        setBusy(false);
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Couldn't move ${bot.name}.`);
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title={`Move ${bot.name}`}
      width={472}
      dismissible={!busy}
      testId="bot-move-sheet"
      actions={note
        ? [{ label: "Done", onClick: onClose, variant: "solid" }]
        : [
            { label: busy ? "Moving…" : picked ? `Move to ${picked.label}` : "Pick a destination", onClick: () => void move(), disabled: moveDisabled, variant: "solid" },
            { label: "Cancel", onClick: onClose, disabled: busy, variant: "secondary" },
          ]}
    >
      <div className="ade-bot-move" style={{ "--scout-tint": tint } as React.CSSProperties}>
        <div className="ade-bot-move-hero">
          <div className="ade-bot-move-avatar">
            <span className="ade-bot-move-halo" aria-hidden />
            <BotAvatar
              look={bot.look}
              size={54}
              state={busy ? "thinking" : picked ? "signature" : "still"}
              playKey={picked?.id}
              title={`${bot.name}, ${botAnimalLabel(bot.look.animal)}`}
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[14px] font-semibold text-fg">{bot.name}</div>
            <div className="ade-bot-move-route" aria-label="Move route">
              <span className="ade-bot-route-chip">{currentLabel}</span>
              <ArrowRight size={12} weight="bold" className="ade-bot-route-arrow" aria-hidden />
              <span className={cn("ade-bot-route-chip", picked ? "ade-bot-route-chip--target" : "ade-bot-route-chip--empty")}>
                {picked ? picked.label : "Choose destination"}
              </span>
            </div>
          </div>
        </div>

        {note ? (
          <div className="ade-bot-move-note" role="status">
            <CheckCircle size={16} weight="fill" className="shrink-0 text-[var(--color-success,#30a46c)]" />
            <span>{note}</span>
          </div>
        ) : (
          <>
            {bot.status?.working ? (
              <div className="ade-bot-cloud-note ade-bot-cloud-note--warn" role="status" data-testid="bot-move-working-warning">
                <WarningCircle size={14} weight="fill" className="shrink-0" />
                <span>{bot.name} is working now. Moving stops its current turn and carries its saved history over.</span>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Where it lives">
              {options.map((option) => {
                const current = option.id === currentId;
                const selected = option.id === (pickedId ?? currentId);
                return (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={current || busy}
                    onClick={() => setPickedId(option.id)}
                    className={cn("ade-bot-where", selected && "is-selected", current && "is-current")}
                  >
                    <span className="ade-bot-where-icon">{option.icon}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[12.5px] font-medium text-fg">{option.label}</span>
                        {current ? <span className="ade-bot-pill">Current</span> : null}
                        {!current && option.id === "cloud" ? <span className="ade-bot-pill">Always on</span> : null}
                      </span>
                      {option.detail ? <span className="block truncate text-[11px] text-[var(--kit-text-3)]">{option.detail}</span> : null}
                    </span>
                    <span className="ade-bot-where-dot" aria-hidden />
                  </button>
                );
              })}
            </div>

            {cloudState === "reading" ? (
              <div className="ade-bot-cloud-note" role="status">
                {`Reading your ${BRAND.CLOUD_NAME} plan…`}
              </div>
            ) : cloudState === "failed" || cloudState === "off" ? (
              <div className="ade-bot-cloud-note ade-bot-cloud-note--crit" role="status">
                <span className="min-w-0 flex-1">
                  {cloudState === "off" ? `${BRAND.CLOUD_NAME} isn't available in this window.` : `Couldn't read your ${BRAND.CLOUD_NAME} ${computersList === "failed" ? "computers" : "plan"}.`}
                </span>
                {cloudState === "failed" ? (
                  <button type="button" className="ade-bot-inline-btn" onClick={() => { if (computersList === "failed") void refreshCloudMachines(); else retryCloudAccountRead(); }}>Retry</button>
                ) : null}
              </div>
            ) : null}
            {cloudPicked && cloudState === "known" && kept ? <ScoutCloudSizeKept account={cloudAccount} machine={kept} /> : null}
            {cloudPicked && cloudState === "known" && !kept && !cloudFull ? (
              <ScoutCloudSizePick account={cloudAccount} sizeId={cloudSizeId} onChoose={setCloudSizeId} disabled={busy} testId="bot-move-cloud-size" />
            ) : null}
            {cloudState === "known" && cloudLine && !kept ? (
              <div className={cn("ade-bot-cloud-note", cloudFull && "ade-bot-cloud-note--warn")}>
                <span className="min-w-0 flex-1">{cloudLine.text}</span>
                {cloudFull ? (
                  <button
                    type="button"
                    className="ade-bot-inline-btn"
                    onClick={() => { onClose(); navigate(adeCloudSettingsRoute(ADE_CLOUD_PLAN_ANCHOR)); }}
                  >
                    Upgrade
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="ade-bot-move-carry">
              <div className="ade-bot-move-carry-row">
                <CheckCircle size={13} weight="fill" className="ade-bot-move-carry-check" aria-hidden />
                <span>Full conversation, notes, rules and routines move with it.</span>
              </div>
              <div className="ade-bot-move-carry-row ade-bot-move-carry-row--muted">
                <span>Child chats already running on the old computer stay there.</span>
              </div>
            </div>
          </>
        )}
        {error ? <p className="ade-bot-cloud-note ade-bot-cloud-note--crit" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}
