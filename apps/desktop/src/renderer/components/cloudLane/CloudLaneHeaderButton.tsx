import { useEffect, useRef, useState } from "react";
import { idleCleanupWhen, type CloudIdleCleanupEntry } from "../../../shared/adeCloud";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { useAppStore } from "../../state/appStore";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { navigateToAppTarget } from "../../lib/openExternal";
import { showToast } from "../app/toast/toastStore";
import { confirmDialog } from "../ui/dialog/confirm";
import { useCloudLaneComputer, type AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { ChatMachineWakeProvider, useChatMachineWake } from "../chat/useChatMachineWake";
import { ChatRuntimeScopeProvider, useChatRuntimeScope } from "../chat/ChatRuntimeScope";
import { useAnchoredActionMenu, type AnchoredActionMenu } from "../remoteTargets/MachineActionsMenu";
import { callCloudMachineAction, confirmCloudSleep, type CloudSleepRunning } from "../remoteTargets/useCloudBoxActions";
import { refreshCloudMachines, useCloudMachines } from "../remoteTargets/useCloudMachines";
import { requestWorkTool, useWorkToolsReachable } from "../terminals/workToolRequests";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { Z_LAYERS } from "../ui/zLayers";
import { CloudTierChangeDialog, type CloudSizeDialogMode } from "./CloudTierChangeDialog";
import { clearCloudLaneCaches, cloudLaneChangesAvailable, cloudLaneGrowDiskOffered, cloudLaneMovesAvailable } from "./cloudLaneActions";
import { cloudLaneJobFor, openCloudLaneJobBar, useCloudLaneJobs } from "./cloudLaneStores";
import { cloudLanePower, cloudLaneStatusModel, type CloudLanePower } from "./cloudLaneStatus";
import { useLaneSetupStatusLine } from "../../state/chatLaunchStore";
import { CLOUD_MAC_NAME, cloudMachineAllows, cloudMacPhaseOf, type CloudComputerAction } from "../../../shared/cloudMac";
import { deleteCloudLaneWithCheck, freeCloudLaneWithConfirm } from "./deleteCloudLane";
import { canDeleteIdleComputerAnyway, deleteIdleComputerAnyway, heldIdleEntry, heldIdleSentences } from "./cloudIdleHeld";
import { forgetCloudComputerStatus, useCloudComputerStatus, useOpenOnlyLivePoll } from "./useCloudComputerStatus";
import { cloudLanePendingPower, holdCloudLanePendingPower, useCloudLanePendingPower } from "./cloudLanePendingPower";
import { useCloudLaneAwakeWatch } from "./cloudLaneAwakeWatch";
import { CloudMachineCard, useCardClock, type CloudMachineCardActions } from "./machineCard/CloudMachineCard";
import { CardItemRole, DuskPill } from "./machineCard/CloudMachineCardParts";
import { CloudOsGlyph } from "./machineCard/CloudOsBadge";
import { clearableGbOf, cloudPillStateWord, gbNumber } from "./machineCard/cloudMachineCardModel";
import "../remoteTargets/cloudBrand.css";
import "../remoteTargets/connections.css";
import { BRAND } from "../../../shared/brand";
import { laneDisplayName } from "../../../shared/laneDisplayName";

/**
 * A cloud lane's chat header: one Dusk status pill for the lane's computer,
 * "Linux · Awake", "Mac · Stopped" (the OS mark and a dot on a narrow
 * window), with an amber or red dot while the idle cleanup plans to delete
 * it. It opens the Dusk Cloud Machine card (`CloudMachineCard`): what it is,
 * its live CPU, memory and disk, the price now and this run's cost, credits
 * and runway, trouble promoted under the header, the inspector, and what can
 * be done (B14-21).
 *
 * Account level, by the computer's ADE Cloud id, like the ADE Cloud page: no
 * pin. Reading never wakes the computer. Closed, the pill reads only the
 * mounted stores (no IPC, no timer). Open, the card reads the status and
 * the account's list once, then the status every 12 seconds while the
 * window is visible and the computer is on or starting
 * (`useOpenOnlyLivePoll`). Only Wake,
 * Sleep and Delete act on it. Wake is the chat's own wake (it also connects
 * the chat) when the chat's machine is this computer asleep, else the
 * account's wake by id. Nothing for a lane that isn't on ADE Cloud.
 *
 * `turnRunning`: this chat's turn (or, with `runningKind: "session"`, this CLI
 * session) is running, so Sleep asks first (sleep freezes the computer, and
 * the work may fail), as Sleep does everywhere.
 */
export function CloudLaneHeaderButton({ laneId, turnRunning, runningKind = "chats" }: { laneId: string | null; turnRunning: boolean; runningKind?: CloudSleepRunning }) {
  const computer = useCloudLaneComputer(laneId);
  const account = useCloudAccount();
  const machine = useChatMachineWake();
  const scope = useChatRuntimeScope();
  const menu = useAnchoredActionMenu();
  // The size dialog: a size change, or (Grow disk) the disk at the size it has.
  const [sizing, setSizing] = useState<CloudSizeDialogMode | null>(null);
  // A stop or start asked for here (or in the lane's panel) shows from the click.
  const pendingPower = useCloudLanePendingPower(computer?.instanceId);
  if (!computer) return null;
  const name = computer.laneName ? laneDisplayName({ name: computer.laneName }) : "this lane";
  const idle = account?.dueForDeletion?.find((entry) => entry.instanceId === computer.instanceId) ?? null;
  const held = heldIdleEntry(idle);
  const power = pendingPower ?? cloudLanePower({
    state: computer.state,
    waking: machine.waking,
    resting: machine.resting,
    online: scope.isRemote && scope.online,
    macPhase: computer.macPhase ?? null,
    unavailable: computer.unavailable === true,
  });
  // While it moves between states, the account's list reads again until it rests (bounded in `useCloudMachines`).
  const settling = power === "waking" || power === "stopping";
  const os = computer.os === "mac" ? "mac" : "linux";
  const stateWord = cloudPillStateWord({ os, power, macPhase: computer.macPhase ?? null, updating: computer.updating === true, unavailable: computer.unavailable === true });
  const noun = os === "mac" ? CLOUD_MAC_NAME : `${BRAND.CLOUD_NAME} computer`;
  // An amber or red dot: the idle cleanup plans to delete it (red once it kept it after a failed save).
  const alert = idle ? (held ? "crit" : "warn") : undefined;
  const title = [
    `${noun} · ${stateWord}`,
    idle ? (held ? heldIdleSentences(held, Date.now()) : `It will be ${idleCleanupWhen(idle.deletesAt, Date.now())} because it isn't used`) : null,
  ].filter(Boolean).join(". ");

  const wakeNow = async () => {
    if (cloudLanePendingPower(computer.instanceId)) return;
    forgetCloudComputerStatus(computer.instanceId);
    // The chat's own wake connects it too, and its failure shows in the chat (with Try again).
    // The person's own Wake, Start or Try again: Pricing v3 counts it as use.
    if (machine.resting) {
      await machine.wake({ pressed: true });
      return;
    }
    // A Mac's start (Start, Try again) reads Starting from the click, not after the server answers.
    const hold = holdCloudLanePendingPower(computer.instanceId, "waking");
    if (!hold) return;
    await noteCloudPersonStart(computer.instanceId);
    const result = await callCloudMachineAction({ instanceId: computer.instanceId, action: "wake" });
    if (result?.ok) hold.answered();
    else {
      hold.release();
      showToast({
        tone: "warning",
        title: `Couldn't wake ${name}'s computer`,
        message: result?.message || `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
      });
    }
    refreshCloudMachines();
  };

  return (
    <>
      <DuskPill
        buttonProps={menu.triggerProps}
        glyph={<CloudOsGlyph os={os} size={13} />}
        os={os === "mac" ? "Mac" : "Linux"}
        stateWord={stateWord}
        power={power}
        alert={alert}
        label={`${noun} of ${name}: ${stateWord}${idle ? ". Needs a look" : ""}`}
        title={title}
      />
      {menu.open ? (
        <CloudLaneStatusMenu
          menu={menu}
          computer={computer}
          name={name}
          power={power}
          idle={idle}
          turnRunning={turnRunning}
          runningKind={runningKind}
          onWake={() => void wakeNow()}
          onSize={() => setSizing("size")}
          onGrowDisk={() => setSizing("disk")}
        />
      ) : null}
      {sizing ? <CloudTierChangeDialog instanceId={computer.instanceId} laneName={name} initialMode={sizing} onClose={() => setSizing(null)} /> : null}
      {settling ? <CloudLaneSettleWatch /> : null}
      <CloudLaneAwakeWatch awake={power === "awake"} online={scope.isRemote && scope.online} />
    </>
  );
}

/**
 * Mounted only while the header's computer moves between states: it keeps the
 * account's list watched with the settle re-reads (`useCloudMachines`), so the
 * mark reaches Stopped or On by itself. Unmounted once it rests, and with it
 * the re-reads stop.
 */
function CloudLaneSettleWatch() {
  useCloudMachines(true);
  return null;
}

/** While the header shows its computer On: a stop by the server shows without a click (`cloudLaneAwakeWatch.ts`). */
function CloudLaneAwakeWatch({ awake, online }: { awake: boolean; online: boolean }) {
  useCloudLaneAwakeWatch(awake, online);
  return null;
}

/**
 * The cloud pill for a CLI session or shell on a cloud lane, in its header
 * (`CliSessionWorkSurfaceHeader`): the chat's own pill and card, given the
 * scope a chat pane gives it. `runtimePin` is the session's machine (the Work
 * row's pin; null for the tab's own machine), so the card's Wake connects the
 * session's machine, never the tab's. Nothing for a lane that isn't on
 * DAEX Cloud, and nothing is mounted (no scope, no watch) until it is. The
 * price lives in the card, not beside the pill.
 *
 * Sleep asks first while the session is open: its output-based state reads
 * idle during a quiet build, so only an ended session skips the question.
 */
export function SessionCloudLaneButton({ session, runtimePin }: { session: Pick<TerminalSessionSummary, "laneId" | "status">; runtimePin: OpenProjectBinding | null }) {
  const laneId = session.laneId ?? null;
  const computer = useCloudLaneComputer(laneId);
  const boundBinding = useAppStore((state) => state.projectBinding);
  if (!computer) return null;
  return (
    <ChatRuntimeScopeProvider pin={runtimePin} binding={runtimePin ?? boundBinding} laneId={laneId} sessionId={null}>
      <ChatMachineWakeProvider>
        <SessionWakeFailureToast name={computer.laneName ? laneDisplayName({ name: computer.laneName }) : "this lane"} />
        <CloudLaneHeaderButton laneId={laneId} turnRunning={session.status === "running"} runningKind="session" />
      </ChatMachineWakeProvider>
    </ChatRuntimeScopeProvider>
  );
}

/**
 * A terminal has no wake banner (`ChatMachineWakeBanner` is a chat's), so a
 * wake of the session's machine that fails says why in a toast. A failure
 * already standing when the header mounts is not told again.
 */
function SessionWakeFailureToast({ name }: { name: string }) {
  const { error } = useChatMachineWake();
  const toldRef = useRef(error);
  useEffect(() => {
    if (error && error !== toldRef.current) {
      showToast({ tone: "warning", title: `Couldn't wake ${name}'s computer`, message: error });
    }
    toldRef.current = error;
  }, [error, name]);
  return null;
}

/** How often the card's relative times ("Up 42m", "Idle sleep in 2m") move while it is open and visible. */
const MENU_TICK_MS = 30_000;

/** "3:40 PM": when the price with ads ends, on this computer's clock. */
const priceTimeText = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/**
 * The open card. Mounted only while open, so its reads (the account's list,
 * the status), its live poll and its clock run only then. Focus, Escape and
 * focus return are the shared action menu's (`useAnchoredActionMenu`); every
 * button is a menu item so the menu's keys reach it.
 */
function CloudLaneStatusMenu({
  menu,
  computer,
  name,
  power,
  idle,
  turnRunning,
  runningKind,
  onWake,
  onSize,
  onGrowDisk,
}: {
  menu: AnchoredActionMenu;
  computer: AdeCloudLaneComputer;
  name: string;
  power: CloudLanePower;
  idle: CloudIdleCleanupEntry | null;
  turnRunning: boolean;
  runningKind: CloudSleepRunning;
  onWake: () => void;
  onSize: () => void;
  onGrowDisk: () => void;
}) {
  const account = useCloudAccount();
  const viewerReachable = useWorkToolsReachable();
  // The account's list once on open (no settle polling): the size, disk, work and up-since. ↻ reads it again.
  const { result, refresh: refreshList } = useCloudMachines(true, { settle: false });
  const box = (result?.state === "ok" ? result.machines.find((entry) => entry.instanceId === computer.instanceId) ?? null : null) as CloudLaneMachine | null;
  const read = useCloudComputerStatus(computer.instanceId);
  // Open-only live: every 12 s while the window is visible and the computer is on or starting. Never a wake.
  useOpenOnlyLivePoll(read.refresh, power === "awake" || power === "waking");
  const now = useCardClock(MENU_TICK_MS);
  // The inspector opening or closing changes the card's height: the menu places itself again.
  const [layoutTurn, setLayoutTurn] = useState(0);
  // A size change or move of this lane: its step now, a way to its steps, and no sleep countdown.
  const jobs = useCloudLaneJobs();
  const job = cloudLaneJobFor(jobs, { instanceId: computer.instanceId, laneId: computer.laneId });
  // The lane's launch while it still sets the lane up (the store this window already follows).
  const setup = useLaneSetupStatusLine(computer.laneId);
  const mac = computer.os === "mac" || box?.os === "mac";
  const macPhase = box?.os === "mac" ? cloudMacPhaseOf(box.mac, box.status) : computer.macPhase ?? null;
  const model = cloudLaneStatusModel({ power, os: mac ? "mac" : "linux", box, status: read.status, account, now, job, setup, timeText: priceTimeText, inChat: runningKind === "chats" });
  const life = cloudLaneChangesAvailable();
  const held = heldIdleEntry(idle);
  // What the server refuses on this computer (`unsupported`); a Mac shows none of it before the list read says.
  const allows = (action: CloudComputerAction) => cloudMachineAllows(box ?? computer, action);
  // A Mac starts again with its drive; a lost drive can't (its saved work is in Lanes without a computer).
  // A Mac the server can't start now (`unavailable`) offers no start: its line says why. A start already asked for reads "waking".
  const startable = mac
    ? (power === "asleep" || (macPhase === "start_failed" && power === "trouble")) && !box?.unavailable && !computer.unavailable
    : power === "asleep";
  const updating = box?.update?.state === "updating" || box?.status === "updating" || computer.updating === true;
  const clearable = clearableGbOf(box?.diskUsage);

  const { run } = menu;

  const sleepNow = () => {
    forgetCloudComputerStatus(computer.instanceId);
    void sleepLaneComputer(computer.instanceId, name, turnRunning ? 1 : 0, runningKind, mac);
  };
  const cloudPage = () => navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-lanes" });

  const actions: CloudMachineCardActions = {
    onWake: startable ? run(onWake) : undefined,
    onSleep: power === "awake" && !model.changing ? run(sleepNow) : undefined,
    onResize: (life || cloudLaneMovesAvailable()) && !model.changing && allows("resize") ? run(onSize) : undefined,
    // A Linux computer's disk at the size it has (the size change's job, `disk` with `computerIdle`). Never a Mac (the server refuses it).
    onGrowDisk: cloudLaneGrowDiskOffered({ machine: box, mac, ready: power !== "trouble" && box?.state !== "deleting", changing: model.changing }) ? run(onGrowDisk) : undefined,
    onKeep: idle && window.ade.cloud?.keepIdleComputer ? run(() => void keepLaneComputer(computer.instanceId, name)) : undefined,
    onDeleteAnyway: held && canDeleteIdleComputerAnyway() ? run(() => void deleteIdleComputerAnyway(held)) : undefined,
    onDeleteLane: life ? run(() => void deleteCloudLaneWithCheck({ instanceId: computer.instanceId, laneName: name, askFirst: true })) : undefined,
    // A Mac whose drive is lost can't be freed (nothing to push from): the server refuses it.
    onFree: life && macPhase !== "drive_lost"
      ? run(() => void freeCloudLaneWithConfirm({
        instanceId: computer.instanceId,
        laneName: name,
        onDone: refreshCloudMachines,
        mac: mac ? { stopped: macPhase === "stopped" || macPhase === "start_failed" } : null,
      }))
      : undefined,
    onCloudPage: run(cloudPage),
    onManageAds: run(() => navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-ads" })),
    // The Work tools pane's Mac screen: the same viewer the chat's Mac uses. Only on Work, whose pane answers the request.
    onViewScreen: mac && viewerReachable ? run(() => requestWorkTool("mac-desktop")) : undefined,
    onShowJob: job && model.job
      ? run(() => {
        if (!openCloudLaneJobBar(job.jobId)) cloudPage();
      })
      : undefined,
    onClearCaches: !mac && box?.lane && clearable > 0 && isAdeAvailable(window.ade.cloud?.clearCaches)
      ? run(() => void clearLaneComputerCaches({ instanceId: computer.instanceId, box, name, asleep: power !== "awake" }))
      : undefined,
    onRetryStatus: read.retry,
  };

  return (
    <AnchoredMenu
      open
      anchorRef={menu.anchorRef}
      onClose={menu.close}
      placement="bottom-end"
      role="menu"
      aria-label={`${BRAND.CLOUD_NAME} computer of ${name}`}
      className="ade-cx-menu adecm-popover"
      zIndex={Z_LAYERS.contextMenu}
      onKeyDown={menu.closeOnEscape}
      // Anything that adds or drops a block: a change of state, the reads answering, the price, a change or setup.
      remeasureKey={`${power}:${startable ? 1 : 0}${box ? 1 : 0}${read.loading ? 1 : 0}${read.failed ? 1 : 0}${read.status ? 1 : 0}:${model.alerts.length}:${model.restingLines.length}${model.price ? 1 : 0}${model.job ? 1 : 0}${model.setup ? 1 : 0}${idle ? 1 : 0}:${layoutTurn}`}
    >
      <div ref={menu.menuRef} style={{ display: "contents" }}>
        <CardItemRole.Provider value="menuitem">
          <CloudMachineCard
            facts={{
              instanceId: computer.instanceId,
              os: mac ? "mac" : "linux",
              power,
              macPhase,
              laneName: name,
              box,
              status: read.status,
              account,
              updating,
              unavailable: box?.unavailable != null || computer.unavailable === true,
            }}
            model={model}
            idle={idle}
            now={now}
            statusFailed={read.failed}
            loading={read.loading}
            refreshing={read.refreshing}
            onRefresh={() => {
              read.refresh();
              refreshList();
            }}
            startable={startable}
            waking={power === "waking"}
            actions={actions}
            onLayoutChange={() => setLayoutTurn((value) => value + 1)}
          />
        </CardItemRole.Provider>
      </div>
    </AnchoredMenu>
  );
}

/**
 * Clear caches from the card: one confirm (a sleeping computer wakes for
 * it, the person's click), the clear on the lane's computer, a toast either
 * way, then the list read again.
 */
export async function clearLaneComputerCaches(input: { instanceId: string; box: CloudLaneMachine; name: string; asleep: boolean }): Promise<void> {
  const ok = await confirmDialog({
    title: `Clear caches on ${input.name}?`,
    message: `${input.asleep ? `${BRAND.NAME} wakes the computer, then deletes` : `${BRAND.NAME} deletes`} package and build caches and measures the disk again. Repositories, dependencies, images and emulators stay.`,
    confirmLabel: "Clear caches",
  });
  if (!ok) return;
  try {
    const { freedGb } = await clearCloudLaneCaches({ instanceId: input.instanceId, machine: input.box });
    // Its disk changed: the next status read (the card's own, after this) must not show the kept copy.
    forgetCloudComputerStatus(input.instanceId);
    showToast({ tone: "success", title: `Cleared caches on ${input.name}`, message: `Freed ${gbNumber(freedGb)} GB.` });
  } catch (error) {
    showToast({ tone: "error", title: `Couldn't clear caches on ${input.name}`, message: error instanceof Error ? error.message : String(error) });
  }
  refreshCloudMachines();
}

/** "Keep it" (the chat header, Manage lane): the server restarts the computer's idle clock with no wake. */
export async function keepLaneComputer(instanceId: string, name: string): Promise<void> {
  const result = await window.ade.cloud?.keepIdleComputer?.(instanceId).catch((error: unknown) => {
    console.warn("[cloud] keeping a lane's computer failed", error);
    return { ok: false, message: error instanceof Error ? error.message : undefined };
  });
  if (result?.ok) showToast({ tone: "success", title: `Kept ${name}'s computer`, message: `${BRAND.CLOUD_NAME} won't delete it. Its unused days count again from now.` });
  else showToast({ tone: "warning", title: `Couldn't keep ${name}'s computer`, message: result?.message || "Send a message in the lane to keep it." });
  refreshCloudMachines();
}

/**
 * Sleep (the chat header, Manage lane): the shared confirm, which asks when
 * chats run there, the IPC call, a toast either way, then the list read again.
 */
export async function sleepLaneComputer(instanceId: string, name: string, running: number, what: CloudSleepRunning = "chats", mac = false): Promise<void> {
  // One already in flight: its mark and toast say where it is.
  if (cloudLanePendingPower(instanceId)) return;
  // A Mac's sleep is its stop (the server saves its drive and lets the Mac go).
  if (!(await confirmCloudSleep(mac ? `${name}'s Mac` : `${name}'s computer`, running, what, mac))) return;
  // The stop takes seconds to answer (a Mac's longer): it reads Stopping from the click, with no second Stop.
  const hold = holdCloudLanePendingPower(instanceId, "stopping");
  if (!hold) return;
  const result = await callCloudMachineAction({ instanceId, action: "sleep" });
  if (result?.ok) {
    hold.answered();
    showToast({ tone: "info", title: mac ? `${name}'s Mac is stopping. Its drive is saved.` : `${name}'s computer is going to sleep.` });
  } else {
    hold.release();
    showToast({
      // A wait the server names (the Mac still saving its drive) is a notice, not a failure.
      tone: result?.retryLater ? "info" : "warning",
      title: mac ? `Couldn't stop ${name}'s Mac` : `Couldn't put ${name}'s computer to sleep`,
      message: result?.message || `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
    });
  }
  refreshCloudMachines();
}
