import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Plus, Trash } from "@phosphor-icons/react";
import { cloudCatalogOf, type CloudAccountState } from "../../../shared/adeCloud";
import type { CloudLaneWithoutComputer } from "../../../shared/cloudLaneLife";
import { withCloudLaneColor } from "../../../shared/cloudLaneLaunch";
import { cloudLaunchOs, cloudMacOfferOf, type CloudComputerOs } from "../../../shared/cloudMac";
import { cloudAllSizes, cloudTierOfShape, type CloudSizeId } from "../../../shared/cloudTiers";
import { repositoryLabel } from "../../../shared/codeHost";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { sameRepositoryNow } from "../../state/useRepositoryCopies";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { ipcErrorMessage } from "../../lib/format";
import { useAppStore, useRootAppStore } from "../../state/appStore";
import { showToast } from "../app/toast/toastStore";
import { startAdeCloudLaunch } from "../chat/launch/adeCloudLaunch";
import { originUrlForBinding } from "../lanes/laneMachines";
import { CloudMark } from "../remoteTargets/cloudBrand";
import { cn } from "../ui/cn";
import { CLOUD_LANE_LIFE_UNAVAILABLE, cloudLaneLifeAvailable } from "./cloudLaneActions";
import { listedProjectLanesNow } from "../../state/crossMachineLanes";
import { CloudLaneSavedWork } from "./CloudLaneSavedWork";
import { cloudLaneWithoutComputerRowNow, deleteCloudLaneWithoutComputer, keptLaneFateSentence } from "./cloudLanesWithoutComputer";
import "./cloudLane.css";
import { BRAND } from "../../../shared/brand";

/**
 * A lane kept without a computer, in Settings › ADE Cloud: its computer was
 * freed to save space, removed by the idle cleanup after its work was saved
 * (or by the old 30-day rule), or freed to fit a cheaper plan. Work that
 * wasn't on GitHub shows under it (`CloudLaneSavedWork`), and a new computer
 * for the lane gets it back. It says what happened in the shared words
 * (`keptLaneFateSentence`) and offers one next step, "New computer on the
 * same branch": a new ADE Cloud launch for the same lane id on
 * `origin/<branch>`, the same launch a new lane uses, so its card shows the
 * same steps. "Delete" removes the record, the lane's saved
 * chats and its saved work. In Work, Lanes and the chat the same lane shows
 * as a normal row with "Computer deleted"
 * (`CloudLaneComputerDeletedBanner`).
 */

/**
 * The size the old computer had, offered or not: the server makes a lane's
 * own last size again. The saved default when the catalog doesn't know it, or
 * for a Mac.
 */
export function cloudLaneRestartTier(lane: CloudLaneWithoutComputer, account: CloudAccountState | null, fallback: CloudSizeId): CloudSizeId {
  return (lane.type === "mac" ? null : cloudTierOfShape(lane, cloudAllSizes(cloudCatalogOf(account))))?.id ?? fallback;
}

/** Mac for a lane whose old computer was a Mac (`type: "mac"`, sent only while the server offers one); Linux otherwise. */
export function cloudLaneRestartOs(lane: CloudLaneWithoutComputer, account: CloudAccountState | null): CloudComputerOs {
  return cloudLaunchOs(lane.type === "mac" ? "mac" : "linux", cloudMacOfferOf(account));
}

/** The lane's branch on GitHub, as a new computer starts from it. */
export function cloudLaneRestartBranchRef(branchRef: string): string {
  return `origin/${branchRef.replace(/^origin\//, "")}`;
}

/** Why a new computer for this lane (its card's button, or a send in its chat) can't start from this window, or null. */
export function cloudLaneRestartProblem(lane: CloudLaneWithoutComputer, binding: OpenProjectBinding | null, originUrl: string | null): string | null {
  if (!cloudLaneLifeAvailable()) return CLOUD_LANE_LIFE_UNAVAILABLE;
  if (!lane.branchRef) return `${BRAND.NAME} never learned this lane's branch. Start a new lane on ${BRAND.CLOUD_NAME} instead.`;
  if (!binding) return `Open the lane's project in ${BRAND.NAME} to start it.`;
  const here = normalizeGitRemoteIdentity(originUrl);
  if (lane.projectOrigin && !sameRepositoryNow(here, lane.projectOrigin)) return `Open ${repositoryLabel(lane.projectOrigin) ?? "the lane's project"} in ${BRAND.NAME} to start it there.`;
  return null;
}

/**
 * "New computer on the same branch" for a lane kept without one: the problem
 * that blocks it here, whether a start runs, and the start (a failure shows a toast).
 */
export function useStartLaneOnNewComputer(lane: CloudLaneWithoutComputer | null, account: CloudAccountState | null) {
  const [busy, setBusy] = useState(false);
  const binding = useAppStore((state) => state.projectBinding);
  const tabLanes = useAppStore((state) => state.lanes);
  const defaultTier = useRootAppStore((state) => state.cloudDefaultTier);
  const originUrl = originUrlForBinding(binding);
  const problem = lane ? cloudLaneRestartProblem(lane, binding, originUrl) : null;
  const sizeId = useMemo(() => (lane ? cloudLaneRestartTier(lane, account, defaultTier) : defaultTier), [account, defaultTier, lane]);
  const launch = async (): Promise<boolean> => {
    if (!lane || problem || !binding || !lane.branchRef) return false;
    const outcome = await startAdeCloudLaunch({
      args: {
        kind: "lane",
        mode: "background",
        launchId: crypto.randomUUID(),
        laneId: lane.laneId,
        laneName: lane.laneName,
        title: lane.laneName,
        prompt: "",
        // The color the lane shows now (its saved chats'), else one no listed lane uses.
        laneConfig: withCloudLaneColor({ mode: "existing", branchRef: cloudLaneRestartBranchRef(lane.branchRef) }, listedProjectLanesNow(tabLanes), lane.laneId),
      },
      sizeId,
      os: lane ? cloudLaneRestartOs(lane, account) : "linux",
      originUrl,
      binding,
    });
    // A failed start shows on its own launch card (Launches), with Retry.
    if (outcome === "unsupported") {
      showToast({ tone: "error", title: `Couldn't start ${lane.laneName}`, message: `This ${BRAND.NAME} can't start ${BRAND.CLOUD_NAME} lanes. Update ${BRAND.NAME}, then try again.` });
      return false;
    }
    if (outcome === "failed") return false;
    showToast({ tone: "success", title: `Making a new ${cloudLaneRestartOs(lane, account) === "mac" ? "Mac" : "computer"} for ${lane.laneName}`, message: "It starts on the same branch. Its steps show under Launches." });
    return true;
  };
  const start = async (): Promise<void> => {
    if (!lane) return;
    setBusy(true);
    try {
      await launch();
    } catch (error) {
      showToast({ tone: "error", title: `Couldn't start ${lane.laneName}`, message: ipcErrorMessage(error) || "Try again in a moment." });
    } finally {
      setBusy(false);
    }
  };
  return { problem, busy, start, sizeId };
}

export function CloudLaneWithoutComputerNotice({
  lane,
  account,
  className,
}: {
  lane: CloudLaneWithoutComputer;
  account: CloudAccountState | null;
  className?: string;
}) {
  const { problem, busy: starting, start } = useStartLaneOnNewComputer(lane, account);
  const [deleting, setDeleting] = useState(false);
  const busy = starting || deleting;
  const problemId = `adecl-nocomp-why-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const onDelete = async () => {
    setDeleting(true);
    try {
      await deleteCloudLaneWithoutComputer(cloudLaneWithoutComputerRowNow(lane.laneId, lane, lane.laneName));
    } catch (error) {
      console.warn("[cloud] deleting a lane without a computer failed", error);
      showToast({ tone: "error", title: `Couldn't delete ${lane.laneName}`, message: ipcErrorMessage(error) || "Try again in a moment." });
    } finally {
      if (mounted.current) setDeleting(false);
    }
  };

  return (
    <div className={cn("adecl-nocomp", className)} data-cloud-lane-without-computer={lane.laneId}>
      <span className="adecl-nocomp-mark" aria-hidden><CloudMark size={14} brand /></span>
      <div className="adecl-nocomp-text">
        <span>{keptLaneFateSentence(lane)}</span>
        {problem ? <span id={problemId} role="status" className="adecl-muted">{problem}</span> : null}
        <CloudLaneSavedWork laneId={lane.laneId} laneName={lane.laneName} />
      </div>
      <div className="adecl-nocomp-actions">
        <button type="button" className="kit-btn adecl-btn-sky" data-size="xs" disabled={Boolean(problem) || busy} aria-describedby={problem ? problemId : undefined} onClick={() => void start()}>
          <Plus size={11} />
          {starting ? "Starting…" : cloudLaneRestartOs(lane, account) === "mac" ? "New Mac on the same branch" : "New computer on the same branch"}
        </button>
        {cloudLaneLifeAvailable() ? (
          <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" disabled={busy} onClick={() => void onDelete()} aria-label={`Delete ${lane.laneName}`}>
            <Trash size={11} />
            Delete
          </button>
        ) : null}
      </div>
    </div>
  );
}
