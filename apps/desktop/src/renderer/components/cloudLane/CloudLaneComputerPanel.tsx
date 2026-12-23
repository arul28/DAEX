import { useState, type ReactNode } from "react";
import { ArrowSquareOut, ArrowsOutLineVertical, Clock, Cpu, Moon, Package, SignIn, Trash } from "@phosphor-icons/react";
import { idleCleanupWhen } from "../../../shared/adeCloud";
import { cloudLaneJobIsLive } from "../../../shared/cloudLaneLife";
import type { TerminalSessionSummary } from "../../../shared/types";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { navigateToAppTarget } from "../../lib/openExternal";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { rootAppStoreApi, useRootAppStore } from "../../state/appStore";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { refreshCloudMachines } from "../remoteTargets/useCloudMachines";
import { CloudTierChangeDialog, type CloudSizeDialogMode } from "./CloudTierChangeDialog";
import { keepLaneComputer, sleepLaneComputer } from "./CloudLaneHeaderButton";
import { cloudLaneChangesAvailable, cloudLaneComputerOfLane, cloudLaneGrowDiskOffered, cloudLaneMovesAvailable } from "./cloudLaneActions";
import { cloudLanePower } from "./cloudLaneStatus";
import { CloudMachineHeroLive } from "./machineCard/CloudMachineCard";
import { useCloudLanePendingPower } from "./cloudLanePendingPower";
import { signInCloudComputerAgain } from "./cloudSignInAgain";
import { cloudLaneJobFor, useCloudLaneJobs } from "./cloudLaneStores";
import { CLOUD_COMPUTER_SIGN_IN_LABEL, CLOUD_COMPUTER_SIGNED_OUT_SENTENCE, cloudMachineAllows, cloudMacOfferOf } from "../../../shared/cloudMac";
import { freeCloudLaneWithConfirm } from "./deleteCloudLane";
import { canDeleteIdleComputerAnyway, deleteIdleComputerAnyway, heldIdleEntry, heldIdleSentences } from "./cloudIdleHeld";
import "./cloudLane.css";
import { BRAND } from "../../../shared/brand";

/**
 * Manage lane's Computer tab for an ADE Cloud lane: the Dusk machine card's
 * hero (what it is, its state, its live CPU, memory and disk, the inspector)
 * over what a person can do with the lane's computer, one row each (size, sleep, keep the lane and free the
 * computer, the ADE Cloud page). The Delete tab deletes the lane and its
 * computer together. Account level, by the computer's ADE Cloud id: it works
 * for a lane on any machine. Nothing when the lane has no computer.
 */
export function CloudLaneComputerPanel({
  pin,
  laneId,
  laneName,
  onClose,
  onDelete,
}: {
  pin: OpenProjectBinding | null | undefined;
  laneId: string;
  laneName: string;
  /** Closes Manage lane: after a step that ends the computer, or opens another page. */
  onClose: () => void;
  /** Opens Manage lane's Delete tab, where the lane, its computer and its chats go together. */
  onDelete: () => void;
}) {
  const { computers } = useAdeCloudLaneComputers();
  const owned = cloudLaneComputerOfLane(pin, laneId, computers);
  const computer = owned ? computers.find((entry) => entry.instanceId === owned.instanceId) ?? null : null;
  const account = useCloudAccount();
  // The lane's chats with a turn running, in a project's list or another machine's: Sleep asks first.
  const runningChats = useRootAppStore((state) => runningChatIds([
    ...Object.values(state.sessionsCacheByProject).flat(),
    ...Object.values(state.crossMachineLanesByMachineId).flatMap((entry) => entry.sessions),
  ], laneId)).split(" ").filter(Boolean).length;
  // The size dialog: every size, or the disk at the size it has (Grow disk).
  const [sizing, setSizing] = useState<CloudSizeDialogMode | null>(null);
  const [freeing, setFreeing] = useState(false);
  const [deletingAnyway, setDeletingAnyway] = useState(false);
  // A stop asked for here or in the chat header: no second one while it runs.
  const pendingPower = useCloudLanePendingPower(computer?.instanceId);
  // A size change or move running for this lane: no Grow disk beside it (the server runs one change at a time).
  const jobs = useCloudLaneJobs(computer != null);
  const job = computer ? cloudLaneJobFor(jobs, { instanceId: computer.instanceId, laneId }) : null;
  if (!computer) {
    return <p className="adecl-muted">{BRAND.NAME} can&apos;t find this lane&apos;s computer right now. Open the {BRAND.CLOUD_NAME} page to see it.</p>;
  }
  const life = cloudLaneChangesAvailable();
  const awake = computer.state === "running" && pendingPower == null;
  const mac = computer.os === "mac";
  const idle = account?.dueForDeletion?.find((entry) => entry.instanceId === computer.instanceId) ?? null;
  const held = heldIdleEntry(idle);
  const power = pendingPower ?? cloudLanePower({ state: computer.state, waking: false, resting: false, online: false, macPhase: computer.macPhase ?? null, unavailable: computer.unavailable === true });

  const free = async () => {
    setFreeing(true);
    try {
      const mac = computer.os === "mac" ? { stopped: computer.macPhase === "stopped" || computer.macPhase === "start_failed" } : null;
      if (await freeCloudLaneWithConfirm({ instanceId: computer.instanceId, laneName, onDone: refreshCloudMachines, mac })) onClose();
    } finally {
      setFreeing(false);
    }
  };

  /** A computer the idle cleanup kept: only the computer goes, after one confirm. */
  const deleteAnyway = async (entry: NonNullable<typeof held>) => {
    setDeletingAnyway(true);
    try {
      if (await deleteIdleComputerAnyway(entry)) onClose();
    } finally {
      setDeletingAnyway(false);
    }
  };

  return (
    <div className="adecl-manage">
      {/* The Dusk machine card's hero: what it is, its state, and its live CPU, memory and disk (read while this tab shows). */}
      <CloudMachineHeroLive
        instanceId={computer.instanceId}
        os={mac ? "mac" : "linux"}
        power={computer.state === "deleting" ? "stopping" : power}
        deleting={computer.state === "deleting"}
        macPhase={computer.macPhase ?? null}
        laneName={laneName}
        inspector
        updating={computer.updating === true && computer.state !== "deleting"}
        unavailable={computer.unavailable === true}
        signedOut={computer.signedOut === true}
      />
      <ul className="adecl-manage-rows">
        {computer.signedOut ? (
          <ManageRow icon={<SignIn size={14} />} title={`Signed out of ${BRAND.NAME}`} hint={CLOUD_COMPUTER_SIGNED_OUT_SENTENCE} tone="warn">
            <button type="button" className="kit-btn" data-size="sm" disabled={pendingPower != null} onClick={() => void signInCloudComputerAgain(computer.instanceId, `${laneName}'s ${mac ? "Mac" : "computer"}`)}>
              {pendingPower === "waking" ? "Signing in…" : CLOUD_COMPUTER_SIGN_IN_LABEL}
            </button>
          </ManageRow>
        ) : null}
        {idle && window.ade.cloud?.keepIdleComputer ? (
          <ManageRow
            icon={<Clock size={14} />}
            title="Keep this computer"
            hint={held ? heldIdleSentences(held, Date.now()) : `It isn't used, so it is ${idleCleanupWhen(idle.deletesAt, Date.now())}.`}
            tone="warn"
          >
            <button type="button" className="kit-btn" data-size="sm" onClick={() => void keepLaneComputer(computer.instanceId, laneName)}>Keep it</button>
          </ManageRow>
        ) : null}
        {held && canDeleteIdleComputerAnyway() ? (
          <ManageRow icon={<Trash size={14} />} title="Delete only the computer" hint="The lane and its chats stay. Your next message makes a new computer." tone="crit">
            <button type="button" className="kit-btn" data-size="sm" data-tone="crit" disabled={deletingAnyway} onClick={() => void deleteAnyway(held)}>
              {deletingAnyway ? "Deleting…" : "Delete anyway"}
            </button>
          </ManageRow>
        ) : null}
        {(life || cloudLaneMovesAvailable()) && cloudMachineAllows(computer, "resize") ? (
          <ManageRow icon={<Cpu size={14} />} title="Size" hint="More CPU and memory use credits faster.">
            <button type="button" className="kit-btn" data-size="sm" onClick={() => setSizing("size")}>Change size</button>
          </ManageRow>
        ) : null}
        {/* A Linux computer's disk grows at the size it has; a Mac's drive can't (the server refuses `disk_grow`). */}
        {cloudLaneGrowDiskOffered({ machine: computer, mac, ready: power !== "trouble" && computer.state !== "deleting", changing: job != null && cloudLaneJobIsLive(job) }) ? (
          <ManageRow icon={<ArrowsOutLineVertical size={14} />} title="Disk" hint="More room for its repo, dependencies and caches. A disk can't shrink.">
            <button type="button" className="kit-btn" data-size="sm" onClick={() => setSizing("disk")}>Grow disk</button>
          </ManageRow>
        ) : null}
        {mac ? (
          <ManageRow icon={<Moon size={14} />} title="Stops on its own" hint={cloudMacOfferOf(account)?.keeps ?? "A Mac stops a few minutes after work ends. Only its drive is kept."}>
            {awake ? <button type="button" className="kit-btn" data-size="sm" onClick={() => void sleepLaneComputer(computer.instanceId, laneName, runningChats, "chats", true)}>Stop now</button> : <span />}
          </ManageRow>
        ) : awake ? (
          <ManageRow icon={<Moon size={14} />} title="Sleep" hint="A sleeping computer uses no credits. A message wakes it.">
            <button type="button" className="kit-btn" data-size="sm" onClick={() => void sleepLaneComputer(computer.instanceId, laneName, runningChats)}>Put to sleep</button>
          </ManageRow>
        ) : null}
        {/* A Mac whose drive is lost can't be freed (nothing to push from): the server refuses it. */}
        {life && computer.macPhase !== "drive_lost" ? (
          <ManageRow
            icon={<Package size={14} />}
            title={mac ? "Keep the lane, delete the Mac and its drive" : "Keep the lane, free its computer"}
            hint={mac
              ? `${BRAND.NAME} pushes the lane's work to GitHub, then deletes the Mac and its drive. Your next message starts a new Mac.`
              : `${BRAND.NAME} pushes its work, then removes the computer. Your next message makes a new one.`}
          >
            <button type="button" className="kit-btn" data-size="sm" disabled={freeing} onClick={() => void free()}>
              {freeing ? "Freeing…" : mac ? "Delete the Mac" : "Free computer"}
            </button>
          </ManageRow>
        ) : null}
        <ManageRow icon={<ArrowSquareOut size={14} />} title={mac ? "Drive and credits" : "Disk and credits"} hint={mac ? "Its drive, and the account's credits." : "What uses its disk, and the account's credits."}>
          <button
            type="button"
            className="kit-btn kit-btn-ghost"
            data-size="sm"
            onClick={() => {
              onClose();
              navigateToAppTarget({ kind: "settings", tab: "ade-cloud", anchor: "cloud-lanes" });
            }}
          >
            Open {BRAND.CLOUD_NAME}
          </button>
        </ManageRow>
        {life ? (
          <ManageRow icon={<Trash size={14} />} title="Delete lane and computer" hint="Its chats go too, unless you keep them." tone="crit">
            <button type="button" className="kit-btn" data-size="sm" data-tone="crit" onClick={onDelete}>Delete…</button>
          </ManageRow>
        ) : null}
      </ul>
      {sizing ? <CloudTierChangeDialog instanceId={computer.instanceId} laneName={laneName} initialMode={sizing} onClose={() => setSizing(null)} /> : null}
    </div>
  );
}

/** How many of a lane's chats run a turn now, read once (a menu's Stop now asks first when any do). */
export function laneRunningChatCountNow(laneId: string): number {
  const state = rootAppStoreApi.getState();
  return runningChatIds([
    ...Object.values(state.sessionsCacheByProject).flat(),
    ...Object.values(state.crossMachineLanesByMachineId).flatMap((entry) => entry.sessions),
  ], laneId).split(" ").filter(Boolean).length;
}

/** The ids of a lane's chats whose turn runs, once each, as one string: a store read that only changes when they do. */
function runningChatIds(sessions: readonly TerminalSessionSummary[], laneId: string): string {
  const ids = new Set(sessions.filter((session) => session.laneId === laneId && session.runtimeState === "running").map((session) => session.id));
  return [...ids].sort().join(" ");
}

function ManageRow({ icon, title, hint, tone, children }: { icon: ReactNode; title: string; hint: string; tone?: "warn" | "crit"; children: ReactNode }) {
  return (
    <li className="adecl-manage-row" data-tone={tone}>
      <span className="adecl-manage-ic" aria-hidden>{icon}</span>
      <span className="adecl-manage-text">
        <b>{title}</b>
        <span>{hint}</span>
      </span>
      {children}
    </li>
  );
}
