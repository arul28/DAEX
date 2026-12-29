import { isTrackedAgentCliToolType } from "../../../shared/types";
import { useEffect, useRef, useState } from "react";
import { idleCleanupWhen, type CloudIdleCleanupEntry } from "../../../shared/adeCloud";
import { cloudComputerRestartOf } from "../../../shared/cloudComputerChange";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { useAppStore } from "../../state/appStore";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { navigateToAppTarget } from "../../lib/openExternal";
import { showToast } from "../app/toast/toastStore";
import { confirmDialog } from "../ui/dialog/confirm";
import {
  adeCloudLaneComputerForMachine,
  cloudLaneIndexFresh,
  forgetCloudLaneComputer,
  useAdeCloudLaneComputers,
  useCloudLaneComputer,
  useCloudRunnersForSession,
  type AdeCloudComputerFacts,
  type AdeCloudLaneComputer,
  type AdeCloudRunnerComputer,
} from "../../state/adeCloudLaneIndex";
import { clearCloudMachineWakeFailure, useCloudMachineWakeInFlight } from "../../lib/cloudMachineWake";
import { connectMachine } from "../../lib/machineConnect";
import { sameMachineKey } from "../../../shared/machineAddress";
import { ChatMachineWakeProvider, cloudWakeFailureSentence, useChatMachineWake } from "../chat/useChatMachineWake";
import { ChatRuntimeScopeProvider, useChatRuntimeScope } from "../chat/ChatRuntimeScope";
import { borrowedLead } from "./borrowedLead";
import { useAnchoredActionMenu, type AnchoredActionMenu } from "../remoteTargets/MachineActionsMenu";
import { callCloudMachineAction, confirmCloudSleep, type CloudSleepRunning } from "../remoteTargets/useCloudBoxActions";
import { refreshCloudMachines, useCloudMachines } from "../remoteTargets/useCloudMachines";
import { setChatDeviceSource } from "../terminals/chatDeviceSources";
import { requestWorkTool, useWorkToolsReachable } from "../terminals/workToolRequests";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { Z_LAYERS } from "../ui/zLayers";
import { CloudTierChangeDialog, type CloudSizeDialogMode } from "./CloudTierChangeDialog";
import { clearCloudLaneCaches, cloudLaneChangesAvailable, cloudLaneGrowDiskOffered, cloudLaneMovesAvailable } from "./cloudLaneActions";
import { cloudSizeLabel } from "./cloudLaneJobPresentation";
import { cloudLaneJobFor, openCloudLaneJobBar, useCloudLaneJobs } from "./cloudLaneStores";
import { cloudLanePower, cloudLaneStatusModel, type CloudLanePower } from "./cloudLaneStatus";
import { cloudLaneJobGrowsDiskOnly, cloudLaneJobIsLive, cloudLaneJobSizes } from "../../../shared/cloudLaneLife";
import { useLaneSetupStatusLine } from "../../state/chatLaunchStore";
import { CLOUD_COMPUTER_SIGNED_OUT_SENTENCE, CLOUD_MAC_NAME, cloudMachineAllows, cloudMacPhaseOf, type CloudComputerAction, type CloudComputerOs } from "../../../shared/cloudMac";
import { deleteCloudLaneWithCheck, freeCloudLaneWithConfirm } from "./deleteCloudLane";
import { canDeleteIdleComputerAnyway, deleteIdleComputerAnyway, heldIdleEntry, heldIdleSentences } from "./cloudIdleHeld";
import { forgetCloudComputerStatus, useCloudComputerStatus, useOpenOnlyLivePoll } from "./useCloudComputerStatus";
import { cloudLanePendingPower, holdCloudLanePendingPower, useCloudLanePendingPower } from "./cloudLanePendingPower";
import { signInCloudComputerAgain } from "./cloudSignInAgain";
import { useCloudLaneAwakeWatch } from "./cloudLaneAwakeWatch";
import { CloudMachineCard, useCardClock, type CloudMachineCardActions } from "./machineCard/CloudMachineCard";
import { CardItemRole, DuskPill } from "./machineCard/CloudMachineCardParts";
import { CloudOsGlyph } from "./machineCard/CloudOsBadge";
import { clearableGbOf, cloudPillStateWord, gbNumber } from "./machineCard/cloudMachineCardModel";
import "../remoteTargets/cloudBrand.css";
import "../remoteTargets/connections.css";
import { BRAND } from "../../../shared/brand";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { borrowedComputerNoun } from "../../../shared/cloudRunnerDeleteWords";

/** A scout's own computer: it has no lane, and `live` says this window is connected to it. */
type ScoutCloudComputer = AdeCloudComputerFacts & { instanceId: string; machineKey: string | null };

/** What the pill sits on, in a sentence. */
const ownerWord = (runningKind: CloudSleepRunning) => (runningKind === "session" ? "session" : "chat");

type OwnCloudPillSubject =
  | { kind: "lane"; trackedCli?: boolean; computer: AdeCloudLaneComputer; displayName: string; pulseWhenWaking?: boolean }
  | { kind: "scout"; computer: ScoutCloudComputer; displayName: string; live: boolean; waking: boolean };

type CloudPillSubject =
  | OwnCloudPillSubject
  | { kind: "runner"; runner: AdeCloudRunnerComputer; hostCloudOs: CloudComputerOs | null };

function subjectComputer(subject: CloudPillSubject): Pick<
  AdeCloudLaneComputer,
  "instanceId" | "machineKey" | "state" | "os" | "macPhase" | "unsupported" | "unavailable" | "signedOut" | "restart"
> {
  return subject.kind === "runner" ? subject.runner : subject.computer;
}

function CloudPillCluster({
  own,
  runnerChatId,
  runnerLaneId,
  turnRunning,
  runningKind,
  trackedCli = false,
}: {
  own: OwnCloudPillSubject | null;
  runnerChatId: string | null;
  /** The session's real lane id (never a personal chat's internal workspace lane). */
  runnerLaneId: string | null;
  turnRunning: boolean;
  runningKind: CloudSleepRunning;
  trackedCli?: boolean;
}) {
  const allRunners = useCloudRunnersForSession(runnerChatId, runnerLaneId);
  const runners = own
    ? allRunners.filter((runner) => runner.instanceId !== own.computer.instanceId)
    : allRunners;
  if (!own && !runners.length) return null;
  const hostCloudOs: CloudComputerOs | null = own
    ? (own.computer.os === "mac" ? "mac" : "linux")
    : null;
  const multi = (own ? 1 : 0) + runners.length >= 2;
  const requestingTrackedCli = trackedCli || (own?.kind === "lane" && own.trackedCli === true);
  // One element for one pill or more: a pill's open card and dialogs stay when another computer comes or goes.
  return (
    <span className="adecm-pill-group">
      {own ? (
        <CloudComputerHeaderPill
          key={own.computer.instanceId}
          subject={own}
          turnRunning={turnRunning}
          runningKind={runningKind}
          multi={multi}
          requestingChatId={runnerChatId}
          trackedCli={requestingTrackedCli}
        />
      ) : null}
      {runners.map((runner) => (
        <CloudComputerHeaderPill
          key={runner.instanceId}
          subject={{ kind: "runner", runner, hostCloudOs }}
          turnRunning={turnRunning}
          runningKind={runningKind}
          multi={multi}
          requestingChatId={runnerChatId}
          trackedCli={requestingTrackedCli}
        />
      ))}
    </span>
  );
}

/**
 * The DAEX Cloud computer a chat or CLI session runs on: its lane's, else the
 * one its own binding names. A chat an agent started can sit in a lane the
 * account's list doesn't name (a computer lists one lane), and it runs there
 * all the same. A chat with no lane has no pill of its own.
 */
function useSessionCloudComputer(laneId: string | null, binding: OpenProjectBinding | null): AdeCloudLaneComputer | null {
  const laneComputer = useCloudLaneComputer(laneId);
  const { computers } = useAdeCloudLaneComputers();
  if (laneComputer || !laneId || binding?.kind !== "remote") return laneComputer;
  return adeCloudLaneComputerForMachine({ hostname: binding.hostname, targetId: binding.targetId }, computers);
}

/**
 * A cloud lane's (or borrowed runner's, or scout's) chat header: one Dusk
 * status pill per live cloud computer ("Linux · Awake", "Mac · borrowed · On"),
 * with an amber or red dot while idle cleanup plans to delete it. Opens the
 * Dusk Cloud Machine card (`CloudMachineCard`).
 */
export function CloudLaneHeaderButton({
  laneId,
  runnerChatId = null,
  runnerLaneId,
  turnRunning,
  runningKind = "chats",
  pulseWhenWaking,
  trackedCli = false,
}: {
  laneId: string | null;
  /** Optional chat session id: renders one pill per live borrowed DAEX Cloud runner alongside any cloud lane computer. */
  runnerChatId?: string | null;
  /** The session's real lane id for lane-owned runners; defaults to `laneId`, and must be null for personal chats. */
  runnerLaneId?: string | null;
  turnRunning: boolean;
  runningKind?: CloudSleepRunning;
  pulseWhenWaking?: boolean;
  trackedCli?: boolean;
}) {
  const scope = useChatRuntimeScope();
  // Only an open chat's or session's own computer: a draft (no chat id) runs where its picker says.
  const laneComputer = useSessionCloudComputer(laneId, runnerChatId && !scope.computerGone ? scope.binding : null);
  const own: OwnCloudPillSubject | null = laneComputer
    ? {
        kind: "lane",
        computer: laneComputer,
        pulseWhenWaking,
        trackedCli,
        displayName: laneComputer.laneName ? laneDisplayName({ name: laneComputer.laneName }) : "this lane",
      }
    : null;
  return (
    <CloudPillCluster
      own={own}
      runnerChatId={runnerChatId}
      runnerLaneId={runnerLaneId === undefined ? laneId : runnerLaneId}
      turnRunning={turnRunning}
      runningKind={runningKind}
      trackedCli={trackedCli}
    />
  );
}

/**
 * The same pill and card for a scout that lives on its own DAEX Cloud
 * computer, plus any borrowed DAEX Cloud computer its chat started.
 */
export function ScoutCloudHeaderButton({ name, instanceId, machineKey, live, waking = false, turnRunning, runnerChatId = null, runnerLaneId = null }: {
  name: string;
  instanceId: string | null;
  machineKey: string | null;
  /** This window is connected to the computer. */
  live: boolean;
  /** Something outside this window (a text) is waking it. */
  waking?: boolean;
  turnRunning: boolean;
  /** Optional scout chat session id so any borrowed computer shows beside the scout's own. */
  runnerChatId?: string | null;
  /** A scout chat has no real project lane: null keeps it out of lane-owned runners. */
  runnerLaneId?: string | null;
}) {
  const { cloudComputers } = useAdeCloudLaneComputers();
  const listed = cloudComputers.find((entry) => (
    entry.instanceId === instanceId || sameMachineKey(entry.machineKey, machineKey)
  )) ?? null;
  const id = listed?.instanceId ?? instanceId;
  // Not read in this window yet: one read, as an offline cloud chat reads its own.
  const watch = !listed?.facts && (instanceId || machineKey) ? <CloudLaneSettleWatch /> : null;
  const hasOwn = Boolean(id && (listed || live || !cloudLaneIndexFresh()));
  const facts: AdeCloudComputerFacts = listed?.facts
    ?? { state: live ? "running" : "asleep", ...(listed?.signedOut ? { signedOut: true as const } : {}) };
  const own: OwnCloudPillSubject | null = hasOwn && id
    ? {
        kind: "scout",
        computer: { ...facts, instanceId: id, machineKey: listed?.machineKey ?? machineKey },
        displayName: name,
        live,
        waking,
      }
    : null;
  return (
    <>
      <CloudPillCluster
        own={own}
        runnerChatId={runnerChatId}
        runnerLaneId={runnerLaneId}
        turnRunning={turnRunning}
        runningKind="chats"
      />
      {watch}
    </>
  );
}

function CloudComputerHeaderPill({
  subject,
  turnRunning,
  runningKind,
  multi,
  requestingChatId,
  trackedCli,
}: {
  subject: CloudPillSubject;
  turnRunning: boolean;
  runningKind: CloudSleepRunning;
  /** True when two or more cloud pills sit side by side in the header. */
  multi: boolean;
  /** The chat whose header opened this pill; a lane-owned runner still acts on that chat. */
  requestingChatId: string | null;
  trackedCli: boolean;
}) {
  const computer = subjectComputer(subject);
  const isRunner = subject.kind === "runner";
  const scout = subject.kind === "scout" ? subject : null;
  const account = useCloudAccount();
  const machine = useChatMachineWake();
  const scope = useChatRuntimeScope();
  // A scout's page has no chat scope around its header: its home says whether it is connected.
  const online = scout ? scout.live : !isRunner && scope.isRemote && scope.online;
  const scoutWaking = useCloudMachineWakeInFlight(scout && !scout.live ? computer.machineKey : null) || scout?.waking === true;
  const menu = useAnchoredActionMenu();
  const [sizing, setSizing] = useState<CloudSizeDialogMode | null>(null);
  const [deletingRunner, setDeletingRunner] = useState(false);
  // A stop or start asked for here (or in the lane's panel) shows from the click.
  const pendingPower = useCloudLanePendingPower(computer.instanceId);
  const laneJobs = useCloudLaneJobs(true);
  const activeJob = cloudLaneJobFor(laneJobs, { instanceId: computer.instanceId, laneId: subject.kind === "lane" ? subject.computer.laneId : null });
  const jobTransitioning = activeJob != null
    && (cloudLaneJobIsLive(activeJob) || (activeJob.phase === "online" && activeJob.requestResumePending === true));
  const jobToLabel = activeJob ? cloudSizeLabel(account, cloudLaneJobSizes(activeJob).to) : null;
  const os = computer.os === "mac" ? "mac" : "linux";
  const cardHeading = isRunner ? "Borrowed" : subject.displayName;
  const targetPhrase = isRunner
    ? `this ${ownerWord(runningKind)}'s ${borrowedComputerNoun(os)}`
    : `${subject.displayName}'s ${os === "mac" ? "Mac" : "computer"}`;
  const idle = account?.dueForDeletion?.find((entry) => entry.instanceId === computer.instanceId) ?? null;
  const held = heldIdleEntry(idle);
  // A chat on it that is online now is newer than the list read that said so.
  const signedOut = computer.signedOut === true && !online;
  const basePower: CloudLanePower = deletingRunner
    ? "stopping"
    : ((pendingPower === "waking" && scout?.live ? null : pendingPower) ?? cloudLanePower({
        state: computer.state,
        waking: scout ? scoutWaking : !isRunner && machine.waking,
        resting: !isRunner && machine.resting,
        online: isRunner ? computer.state === "running" : online,
        macPhase: computer.macPhase ?? null,
        unavailable: computer.unavailable === true,
      }));
  const power: CloudLanePower = !deletingRunner && jobTransitioning ? "waking" : basePower;
  // While it moves between states, the account's list reads again until it rests (bounded in `useCloudMachines`).
  const settling = power === "waking" || power === "stopping";
  const baseStateWord = deletingRunner
    ? "Deleting…"
    : cloudPillStateWord({ os, power: basePower, macPhase: computer.macPhase ?? null, restart: computer.restart, unavailable: computer.unavailable === true, signedOut });
  const stateWord = !deletingRunner && jobTransitioning && activeJob
    ? activeJob.phase === "waiting"
      ? "Changes when idle"
      : activeJob.phase === "online" && activeJob.requestResumePending
        ? "Resuming…"
        : cloudLaneJobGrowsDiskOnly(activeJob)
          ? "Growing disk…"
          : activeJob.kind === "move"
            ? (jobToLabel ? `Moving to ${jobToLabel}…` : "Moving…")
            : (jobToLabel ? `Resizing to ${jobToLabel}…` : "Resizing…")
    : !deletingRunner && activeJob?.phase === "online" && !activeJob.requestResumePending && power === "awake" && jobToLabel
      ? `${baseStateWord} · ${jobToLabel}`
      : baseStateWord;
  const noun = os === "mac" ? CLOUD_MAC_NAME : `${BRAND.CLOUD_NAME} computer`;
  const alert = idle ? (held ? "crit" : "warn") : signedOut ? "warn" : undefined;
  const titleHead = isRunner ? `Borrowed ${noun} · ${stateWord}` : `${noun} · ${stateWord}`;
  const title = [
    titleHead,
    signedOut ? CLOUD_COMPUTER_SIGNED_OUT_SENTENCE.replace(/\.$/, "") : null,
    idle ? (held ? heldIdleSentences(held, Date.now()) : `It will be ${idleCleanupWhen(idle.deletesAt, Date.now())} because it isn't used`) : null,
  ].filter(Boolean).join(". ");

  const wakeNow = async () => {
    if (cloudLanePendingPower(computer.instanceId) || deletingRunner) return;
    forgetCloudComputerStatus(computer.instanceId);
    if (!isRunner && machine.resting) {
      await machine.wake({ pressed: true });
      return;
    }
    const hold = holdCloudLanePendingPower(computer.instanceId, "waking");
    if (!hold) return;
    await noteCloudPersonStart(computer.instanceId, requestingChatId ?? scope.sessionId);
    if (scout && computer.machineKey) {
      // The account connect wakes it and connects this window, as a cloud chat's own Wake does.
      clearCloudMachineWakeFailure(computer.machineKey);
      await connectMachine(computer.machineKey).then(hold.answered, (error: unknown) => {
        hold.release();
        showToast({ tone: "warning", title: `Couldn't wake ${targetPhrase}`, message: cloudWakeFailureSentence(error, os === "mac", computer.restart) });
      });
      refreshCloudMachines();
      return;
    }
    const result = await callCloudMachineAction({ instanceId: computer.instanceId, action: "wake" });
    if (result?.ok) hold.answered();
    else {
      hold.release();
      showToast({
        tone: "warning",
        title: `Couldn't wake ${targetPhrase}`,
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
        borrowed={isRunner && multi}
        multi={multi}
        pulseWhenWaking={subject.kind === "lane" && subject.pulseWhenWaking}
        stateWord={stateWord}
        power={power}
        alert={alert}
        label={isRunner
          ? `Borrowed ${noun} for this ${ownerWord(runningKind)}: ${stateWord}${alert ? ". Needs a look" : ""}`
          : `${noun} of ${subject.displayName}${multi ? ` (this ${ownerWord(runningKind)}'s computer)` : ""}: ${stateWord}${alert ? ". Needs a look" : ""}`}
        title={title}
      />
      {menu.open ? (
        <CloudLaneStatusMenu
          menu={menu}
          subject={subject}
          cardHeading={cardHeading}
          targetPhrase={targetPhrase}
          power={power}
          signedOut={signedOut}
          idle={idle}
          turnRunning={turnRunning}
          runningKind={runningKind}
          requestingChatId={requestingChatId}
          trackedCli={trackedCli}
          deletingRunner={deletingRunner}
          onDeletingRunnerChange={setDeletingRunner}
          onWake={() => void wakeNow()}
          onSize={() => setSizing("size")}
          onGrowDisk={() => setSizing("disk")}
        />
      ) : null}
      {sizing ? <CloudTierChangeDialog instanceId={computer.instanceId} laneName={isRunner ? targetPhrase : cardHeading} initialMode={sizing} onClose={() => setSizing(null)} /> : null}
      {settling ? <CloudLaneSettleWatch /> : null}
      <CloudLaneAwakeWatch awake={power === "awake"} online={online} />
    </>
  );
}

function CloudLaneSettleWatch() {
  useCloudMachines(true);
  return null;
}

function CloudLaneAwakeWatch({ awake, online }: { awake: boolean; online: boolean }) {
  useCloudLaneAwakeWatch(awake, online);
  return null;
}

export function SessionCloudLaneButton({ session, runtimePin, pulseWhenWaking }: { pulseWhenWaking?: boolean; session: Pick<TerminalSessionSummary, "id" | "laneId" | "status" | "toolType"> & Partial<Pick<TerminalSessionSummary, "tracked">>; runtimePin: OpenProjectBinding | null }) {
  const laneId = session.laneId ?? null;
  const boundBinding = useAppStore((state) => state.projectBinding);
  const computer = useSessionCloudComputer(laneId, runtimePin ?? boundBinding);
  const borrowed = useCloudRunnersForSession(session.id, laneId);
  if (!computer && !borrowed.length) return null;
  return (
    <ChatRuntimeScopeProvider pin={runtimePin} binding={runtimePin ?? boundBinding} laneId={laneId} sessionId={null}>
      <ChatMachineWakeProvider>
        {computer ? <SessionWakeFailureToast name={computer.laneName ? laneDisplayName({ name: computer.laneName }) : "this lane"} /> : null}
        <CloudLaneHeaderButton pulseWhenWaking={pulseWhenWaking} laneId={laneId} runnerChatId={session.id} runnerLaneId={laneId} turnRunning={session.status === "running"} runningKind="session" trackedCli={session.tracked && isTrackedAgentCliToolType(session.toolType)} />
      </ChatMachineWakeProvider>
    </ChatRuntimeScopeProvider>
  );
}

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

const MENU_TICK_MS = 30_000;
const priceTimeText = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function CloudLaneStatusMenu({
  menu,
  subject,
  cardHeading,
  targetPhrase,
  power,
  signedOut,
  idle,
  turnRunning,
  runningKind,
  requestingChatId,
  trackedCli,
  deletingRunner,
  onDeletingRunnerChange,
  onWake,
  onSize,
  onGrowDisk,
}: {
  menu: AnchoredActionMenu;
  subject: CloudPillSubject;
  cardHeading: string;
  targetPhrase: string;
  power: CloudLanePower;
  signedOut: boolean;
  idle: CloudIdleCleanupEntry | null;
  turnRunning: boolean;
  runningKind: CloudSleepRunning;
  requestingChatId: string | null;
  trackedCli: boolean;
  deletingRunner: boolean;
  onDeletingRunnerChange: (deleting: boolean) => void;
  onWake: () => void;
  onSize: () => void;
  onGrowDisk: () => void;
}) {
  const computer = subjectComputer(subject);
  const isRunner = subject.kind === "runner";
  const hostCloudOs = subject.kind === "runner" ? subject.hostCloudOs : null;
  const laneId = subject.kind === "lane" ? subject.computer.laneId : null;
  const account = useCloudAccount();
  const scope = useChatRuntimeScope();
  const viewerReachable = useWorkToolsReachable();
  const { result, refresh: refreshList } = useCloudMachines(true, { settle: false });
  const box = (result?.state === "ok" ? result.machines.find((entry) => entry.instanceId === computer.instanceId) ?? null : null) as CloudLaneMachine | null;
  const read = useCloudComputerStatus(computer.instanceId);
  useOpenOnlyLivePoll(read.refresh, power === "awake" || power === "waking");
  const now = useCardClock(MENU_TICK_MS);
  const [layoutTurn, setLayoutTurn] = useState(0);
  const jobs = useCloudLaneJobs();
  // Only match real lane jobs by laneId; runner computers match only by instanceId.
  const job = cloudLaneJobFor(jobs, { instanceId: computer.instanceId, laneId });
  const changing = job != null && cloudLaneJobIsLive(job);
  const setup = useLaneSetupStatusLine(laneId);
  const mac = computer.os === "mac" || box?.os === "mac";
  const macPhase = box?.os === "mac" ? cloudMacPhaseOf(box.mac, box.status) : computer.macPhase ?? null;
  const cloudChatRunner = isRunner && hostCloudOs != null;
  const model = cloudLaneStatusModel({
    power,
    os: mac ? "mac" : "linux",
    box,
    status: read.status,
    account,
    now,
    signedOut,
    job,
    setup,
    timeText: priceTimeText,
    inChat: runningKind === "chats" || (trackedCli && runningKind === "session"),
    cloudChatRunner,
  });
  const runnerWhyLine = isRunner
    ? hostCloudOs != null
      ? `This ${ownerWord(runningKind)} runs on its ${hostCloudOs === "mac" ? "Mac" : "Linux computer"} and borrowed this one for ${mac ? "Mac" : "Linux"} work. Each has its own price.`
      : "The agent stays on this machine and uses this computer for its tools."
    : null;
  const life = cloudLaneChangesAvailable();
  const held = heldIdleEntry(idle);
  const allows = (action: CloudComputerAction) => cloudMachineAllows(box ?? computer, action);
  const startable = !deletingRunner && !changing && !signedOut && (mac
    ? (power === "asleep" || (macPhase === "start_failed" && power === "trouble")) && !box?.unavailable && !computer.unavailable
    : power === "asleep");
  const restart = cloudComputerRestartOf(box) ?? computer.restart ?? null;
  const clearable = clearableGbOf(box?.diskUsage);

  const { run } = menu;

  const sleepNow = () => {
    forgetCloudComputerStatus(computer.instanceId);
    if (isRunner) {
      void sleepRunnerComputer(computer.instanceId, targetPhrase, turnRunning ? 1 : 0, runningKind, mac);
    } else {
      void sleepLaneComputer(computer.instanceId, subject.displayName, turnRunning ? 1 : 0, runningKind, mac);
    }
  };
  const cloudPage = () => navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-lanes" });

  const ownerStays = hostCloudOs != null
    ? `This ${ownerWord(runningKind)} and its ${hostCloudOs === "mac" ? "Mac" : "Linux computer"} stay.`
    : `This ${ownerWord(runningKind)} and the code on its machine stay.`;

  const deleteBorrowedLabel = `Delete ${borrowedComputerNoun(computer.os)}`;
  const deleteRunnerNow = async () => {
    if (deletingRunner) return;
    const ok = await confirmDialog({
      title: `Delete ${targetPhrase}?`,
      message: borrowedLead("Anything saved only on it is gone.", `It stops and uses no more credits. ${ownerStays}`),
      confirmLabel: deleteBorrowedLabel,
      destructive: true,
      size: "sm",
    });
    if (!ok) return;
    onDeletingRunnerChange(true);
    const hold = holdCloudLanePendingPower(computer.instanceId, "stopping");
    try {
      const ask = { instanceId: computer.instanceId, action: "delete" as const, machineKey: box?.machineKey ?? computer.machineKey };
      let result = await callCloudMachineAction(ask);
      if (result && !result.ok && result.notSaved && await confirmDialog({
        title: `${BRAND.NAME} couldn't save a copy of ${targetPhrase}`,
        message: `${result.message} If you delete it now, work that isn't on GitHub is gone.`,
        confirmLabel: "Delete without a copy",
        destructive: true,
        size: "sm",
      })) result = await callCloudMachineAction({ ...ask, withoutCopy: true });
      if (result?.ok) {
        hold?.answered();
        forgetCloudLaneComputer(computer.instanceId, box?.machineKey ?? computer.machineKey);
        refreshCloudMachines();
      } else {
        hold?.release();
        onDeletingRunnerChange(false);
        showToast({
          tone: "warning",
          title: `Couldn't delete ${targetPhrase}`,
          message: result?.message || `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
        });
      }
    } catch (error) {
      hold?.release();
      onDeletingRunnerChange(false);
      showToast({
        tone: "warning",
        title: `Couldn't delete ${targetPhrase}`,
        message: error instanceof Error ? error.message : `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
      });
    }
  };

  const viewMacScreenNow = () => {
    if (subject.kind === "runner") {
      // Pin the requesting chat's screen tool to the borrowed Mac runner first so
      // WorkDesktopTool opens that Mac runner's display, even when a lane owns the runner.
      const requestingSessionId = requestingChatId ?? subject.runner.chatId;
      if (!requestingSessionId) return;
      void setChatDeviceSource({
        sessionId: requestingSessionId,
        pin: scope.pin,
        kind: "screen",
        machine: { kind: "cloud", os: "mac" },
      }).then((kept) => {
        if (kept) requestWorkTool("mac-desktop");
      });
      return;
    }
    requestWorkTool("mac-desktop");
  };

  const actions: CloudMachineCardActions = {
    onWake: startable ? run(onWake) : undefined,
    onSignIn: signedOut && !deletingRunner && !changing && power !== "waking" && power !== "stopping"
      ? run(() => void signInCloudComputerAgain(computer.instanceId, targetPhrase))
      : undefined,
    onSleep: !deletingRunner && !changing && power === "awake" ? run(sleepNow) : undefined,
    onResize: !deletingRunner && (life || cloudLaneMovesAvailable()) && !changing && allows("resize") ? run(onSize) : undefined,
    onGrowDisk: !deletingRunner && cloudLaneGrowDiskOffered({ machine: box, mac, ready: power !== "trouble" && box?.state !== "deleting", changing }) ? run(onGrowDisk) : undefined,
    onKeep: idle && !changing && window.ade.cloud?.keepIdleComputer
      ? run(() => void keepCloudComputer(
        computer.instanceId,
        targetPhrase,
        subject.kind === "lane"
          ? "Send a message in the lane to keep it."
          : isRunner
            ? `Run a tool or send a message in this ${ownerWord(runningKind)} to keep its ${borrowedComputerNoun(computer.os)}.`
            : `Send ${subject.displayName} a message to keep it.`,
      ))
      : undefined,
    onDeleteAnyway: held && !changing && canDeleteIdleComputerAnyway() ? run(() => void deleteIdleComputerAnyway(held)) : undefined,
    onDeleteLane: deletingRunner || changing
      ? undefined
      : isRunner
        ? run(() => void deleteRunnerNow())
        // A scout's computer goes with the scout, in its settings.
        : (life && subject.kind === "lane" ? run(() => void deleteCloudLaneWithCheck({ instanceId: computer.instanceId, laneName: subject.displayName, askFirst: true })) : undefined),
    deleteLabel: isRunner ? deleteBorrowedLabel : undefined,
    onFree: subject.kind === "lane" && !changing && life && macPhase !== "drive_lost"
      ? run(() => void freeCloudLaneWithConfirm({
        instanceId: computer.instanceId,
        laneName: subject.displayName,
        onDone: refreshCloudMachines,
        mac: mac ? { stopped: macPhase === "stopped" || macPhase === "start_failed" } : null,
      }))
      : undefined,
    onCloudPage: run(cloudPage),
    // Its price has no ads: they cover the chat's own computer.
    onManageAds: cloudChatRunner ? undefined : run(() => navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-ads" })),
    onViewScreen: mac && viewerReachable && !changing && (!isRunner || computer.state === "running") ? run(viewMacScreenNow) : undefined,
    onShowJob: job && model.job
      ? run(() => {
        if (!openCloudLaneJobBar(job.jobId)) cloudPage();
      })
      : undefined,
    onClearCaches: !isRunner && !mac && !changing && box?.lane && clearable > 0 && isAdeAvailable(window.ade.cloud?.clearCaches)
      ? run(() => void clearLaneComputerCaches({ instanceId: computer.instanceId, box, name: subject.displayName, asleep: power !== "awake" }))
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
      aria-label={isRunner ? `This ${ownerWord(runningKind)}'s ${borrowedComputerNoun(computer.os)}` : `${BRAND.CLOUD_NAME} computer of ${subject.displayName}`}
      className="ade-cx-menu adecm-popover"
      zIndex={Z_LAYERS.contextMenu}
      onKeyDown={menu.closeOnEscape}
      remeasureKey={`${power}:${deletingRunner ? 1 : 0}:${startable ? 1 : 0}${box ? 1 : 0}${read.loading ? 1 : 0}${read.failed ? 1 : 0}${read.status ? 1 : 0}:${model.alerts.length}:${model.restingLines.length}${model.price ? 1 : 0}${model.job ? 1 : 0}${model.setup ? 1 : 0}${idle ? 1 : 0}:${layoutTurn}`}
    >
      <div ref={menu.menuRef} style={{ display: "contents" }}>
        <CardItemRole.Provider value="menuitem">
          <CloudMachineCard
            facts={{
              instanceId: computer.instanceId,
              os: mac ? "mac" : "linux",
              power,
              macPhase,
              laneName: cardHeading,
              box,
              status: read.status,
              account,
              restart,
              unavailable: box?.unavailable != null || computer.unavailable === true,
              signedOut,
            }}
            model={model}
            whyLine={runnerWhyLine}
            idle={idle}
            idleDetail={subject.kind === "scout"
              ? `Its memory, skills and routines stay in your ${BRAND.NAME} account. Keep it to reset its unused days.`
              : isRunner
                ? `${ownerStays} Keep it to reset its unused days.`
                : undefined}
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

export async function clearLaneComputerCaches(input: { instanceId: string; box: CloudLaneMachine; name: string; asleep: boolean }): Promise<void> {
  const ok = await confirmDialog({
    title: `Clear caches on ${input.name}?`,
    message: `${input.asleep ? `${BRAND.NAME} wakes the computer, then deletes` : `${BRAND.NAME} deletes`} package and build caches and measures the disk again. Repositories, dependencies, images and emulators stay.`,
    confirmLabel: "Clear caches",
  });
  if (!ok) return;
  try {
    const { freedGb } = await clearCloudLaneCaches({ instanceId: input.instanceId, machine: input.box });
    forgetCloudComputerStatus(input.instanceId);
    showToast({ tone: "success", title: `Cleared caches on ${input.name}`, message: `Freed ${gbNumber(freedGb)} GB.` });
  } catch (error) {
    showToast({ tone: "error", title: `Couldn't clear caches on ${input.name}`, message: error instanceof Error ? error.message : String(error) });
  }
  refreshCloudMachines();
}

/** Keeps an idle DAEX Cloud computer (a lane's, a scout's, or a chat's borrowed runner). */
export async function keepCloudComputer(instanceId: string, targetPhrase: string, otherWay: string): Promise<void> {
  const result = await window.ade.cloud?.keepIdleComputer?.(instanceId).catch((error: unknown) => {
    console.warn("[cloud] keeping a computer failed", error);
    return { ok: false, message: error instanceof Error ? error.message : undefined };
  });
  if (result?.ok) showToast({ tone: "success", title: `Kept ${targetPhrase}`, message: `${BRAND.CLOUD_NAME} won't delete it. Its unused days count again from now.` });
  else showToast({ tone: "warning", title: `Couldn't keep ${targetPhrase}`, message: result?.message || otherWay });
  refreshCloudMachines();
}

export function keepLaneComputer(instanceId: string, name: string): Promise<void> {
  return keepCloudComputer(instanceId, `${name}'s computer`, "Send a message in the lane to keep it.");
}

/** `running`: how many of its chats run now, or null when the window can't tell; it then asks too. */
export async function sleepRunnerComputer(instanceId: string, targetPhrase: string, running: number | null, what: CloudSleepRunning = "chats", mac = false): Promise<void> {
  if (cloudLanePendingPower(instanceId)) return;
  if (!(await confirmCloudSleep(targetPhrase, running, what, mac))) return;
  const hold = holdCloudLanePendingPower(instanceId, "stopping");
  if (!hold) return;
  const result = await callCloudMachineAction({ instanceId, action: "sleep" });
  if (result?.ok) {
    hold.answered();
    showToast({ tone: "info", title: mac ? `Stopping ${targetPhrase}. Its drive is saved.` : `Putting ${targetPhrase} to sleep.` });
  } else {
    hold.release();
    showToast({
      tone: result?.retryLater ? "info" : "warning",
      title: mac ? `Couldn't stop ${targetPhrase}` : `Couldn't put ${targetPhrase} to sleep`,
      message: result?.message || `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
    });
  }
  refreshCloudMachines();
}

export async function sleepLaneComputer(instanceId: string, name: string, running: number | null, what: CloudSleepRunning = "chats", mac = false): Promise<void> {
  if (cloudLanePendingPower(instanceId)) return;
  if (!(await confirmCloudSleep(mac ? `${name}'s Mac` : `${name}'s computer`, running, what, mac))) return;
  const hold = holdCloudLanePendingPower(instanceId, "stopping");
  if (!hold) return;
  const result = await callCloudMachineAction({ instanceId, action: "sleep" });
  if (result?.ok) {
    hold.answered();
    showToast({ tone: "info", title: mac ? `${name}'s Mac is stopping. Its drive is saved.` : `${name}'s computer is going to sleep.` });
  } else {
    hold.release();
    showToast({
      tone: result?.retryLater ? "info" : "warning",
      title: mac ? `Couldn't stop ${name}'s Mac` : `Couldn't put ${name}'s computer to sleep`,
      message: result?.message || `This window can't reach ${BRAND.CLOUD_NAME}. Try it from the ${BRAND.NAME} desktop app.`,
    });
  }
  refreshCloudMachines();
}
