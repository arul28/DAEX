import { connectGithubForCloud } from "../../../lib/githubConnect";
import { githubConnectInProgress, subscribeGithubAccountApp } from "../../../lib/useGithubAccountApp";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { Desktop } from "@phosphor-icons/react";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import {
  CLOUD_FREE_GITHUB_BANNER_ID,
  CLOUD_FREE_REFUSED_BANNER_ID,
  CLOUD_PLAN_LABELS,
  cloudAccountBanner,
  type CloudAccountBanner,
  cloudAccountComputers,
  cloudEarnedHoursOf,
  cloudReferralOf,
  cloudCreditsWaitingForGithub,
  cloudExtraHourCentsOf,
  cloudFreePlanOf,
  cloudFreePlanRefusedText,
  cloudCatalogOf,
  cloudPlanIdOf,
  cloudPlanLabelOf,
  cloudSmallHoursSentence,
  cloudSmallRateMilli,
  formatCloudCentsPerHour,
  formatCloudDate,
  formatCloudGb,
  planCleanupDoneSentence,
  timedWakesCancelledSentence,
  type CloudAccountState,
  type CloudPlanCleanupPick,
} from "../../../../shared/adeCloud";
import type { CloudLaneMachine } from "../../../../shared/cloudLaneLaunch";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPricingOf } from "../../../../shared/cloudAdPriceWords";
import { cloudTiers } from "../../../../shared/cloudTiers";
import { resolveSettingsHash } from "../../../../shared/settingsManifest";
import { useLocation } from "react-router-dom";
import { ipcErrorMessage } from "../../../lib/format";
import { showToast } from "../../app/toast/toastStore";
import { ADE_CLOUD_NAME, CloudLogo } from "../../remoteTargets/cloudBrand";
import type { CloudMachinesState } from "../../remoteTargets/useCloudMachines";
import { confirmDialog } from "../../ui/dialog";
import { Banner, type NoticeAction } from "../../ui/notice";
import { cloudFreeGithubHeroLine } from "./CloudFreeGithubNotice";
import { FreeModelsDayBar, freeModelsUsageInCards } from "../../usage/FreeModelsDayBar";
import { usageLeftLevel } from "../../usage/usageDesign";
import { CloudAlwaysAllowCard } from "../CloudAlwaysAllowCard";
import { isWebClientMode } from "../../../lib/webClientMode";
import { ADE_CLOUD_FREE_SPACE_ANCHOR, ADE_CLOUD_PLAN_ANCHOR, decodeSettingsHash } from "../settingsHash";
import { CloudLookInside } from "./CloudLookInside";
import { publicAssetUrl } from "../../../lib/publicAssetUrl";
import { cloudPlanMomentWords, dismissCloudPlanMoment, useCloudPlanMomentState } from "./cloudPlanMoment";
import { CloudFreeUpSpace } from "./CloudFreeUpSpace";
import { CLOUD_EXTRA_ANCHOR, CloudPlans } from "./CloudPlans";
import { CloudPlanLimitsDialog, planCleanupPickSentence } from "./CloudPlanLimitsDialog";
import { CloudIdleCleanupNotices } from "./CloudIdleCleanupNotice";
import { CloudUseTable, DiskAllocation, revealCloudRow, type RowStatus } from "./CloudUseTable";
import { laneGrowsDisk, laneMenuActions } from "./cloudRowActions";
import { openCloudUse } from "./openCloudUse";
import { useCloudUseGroups } from "./useCloudUsers";
import { CloudSizes } from "./CloudSizes";
import { CloudAdsBand } from "./CloudAdsBand";
import { CloudSignIns } from "./CloudSignIns";
import { AccountCode, CloudInviteCard } from "./CloudInvite";
import { usePromoInView } from "../../../lib/promoInView";
import { refreshCloudAccount } from "../../../state/cloudAccountStore";
import { CloudFreeModelsCard } from "./CloudFreeModelsCard";
import { useHasOwnComputer, useOwnWebComputers } from "../../../state/ownComputers";
import { useWebMachines } from "../../../webclient/workspace/WebWorkspaceContext";
import {
  dashLanes,
  heroBalanceParts,
  heroCreditsWorth,
  heroPeriodChip,
  hoursForecast,
  planName,
  prefersReducedMotion,
  type DashLane,
} from "./cloudDashboardModel";
import { clearCloudLaneCaches, cloudLaneLifeAvailable } from "../../cloudLane/cloudLaneActions";
import { deleteCloudLaneWithCheck, freeCloudLaneWithConfirm, useCloudLaneDeletes, type CloudLaneDeletePhase } from "../../cloudLane/deleteCloudLane";
import { cloudLaneJobFor, cloudLaneJobVisible, refreshCloudLanesWithoutComputer, useCloudLaneJobs, useCloudLanesWithoutComputer } from "../../cloudLane/cloudLaneStores";
import { CloudLaneJobCard } from "../../cloudLane/CloudLaneJobCard";
import { cloudLaneJobPresentation } from "../../cloudLane/cloudLaneJobPresentation";
import { cloudLaneJobIsLive, type CloudLaneJobSnapshot } from "../../../../shared/cloudLaneLife";
import { CloudLaneWithoutComputerNotice } from "../../cloudLane/CloudLaneWithoutComputer";
import { CloudSavedLaneWorkCard } from "../../cloudLane/CloudLaneSavedWork";
import { CloudTierChangeDialog, type CloudSizeDialogMode } from "../../cloudLane/CloudTierChangeDialog";
import { sleepLaneComputer, sleepRunnerComputer } from "../../cloudLane/CloudLaneHeaderButton";
import { runningChatsOf } from "./runningChatsOf";
import { cloudLanePendingPower, useCloudLanePendingVersion } from "../../cloudLane/cloudLanePendingPower";
import { isCloudRunnerMachine } from "../../../state/adeCloudLaneIndex";
import { signInCloudComputerAgain } from "../../cloudLane/cloudSignInAgain";
import { BRAND } from "../../../../shared/brand";
import { SETTINGS_FLASH_MS, keepCardInViewWhileSettling } from "../../../lib/settingsAnchorLanding";

/** The dashboard's element id; also looked up by `PendingInviteRedeemer`, which must not load this page. */
export const CLOUD_DASHBOARD_ID = "ade-cloud-dashboard";

const NO_MACHINES: CloudLaneMachine[] = [];

/** The settings anchors on this page: a deep link to one scrolls to its card. */
const CARD_ANCHORS = new Set(["cloud-invite", ADE_CLOUD_PLAN_ANCHOR, "cloud-plan", "cloud-ads", "cloud-sign-ins", "cloud-agent-limits", "cloud-sizes", "cloud-lanes", "cloud-machines", "cloud-ready", "cloud-connection"]);

/** The card anchor a hash names: its own text first, then a settings entry's. */
function anchorOfHash(hash: string): string | null {
  if (!hash) return null;
  const raw = decodeSettingsHash(hash).trim().toLowerCase();
  if (CARD_ANCHORS.has(raw) || raw === ADE_CLOUD_FREE_SPACE_ANCHOR) return raw;
  return resolveSettingsHash(raw)?.anchor ?? null;
}

/** Old anchors that now live inside another card. */
const ANCHOR_CARD: Record<string, string> = {
  [ADE_CLOUD_PLAN_ANCHOR]: "cloud-plan",
  "cloud-machines": "cloud-lanes",
  "cloud-ready": "cloud-lanes",
  "cloud-connection": CLOUD_DASHBOARD_ID,
};

const errorText = (error: unknown) => ipcErrorMessage(error) || `${ADE_CLOUD_NAME} couldn't do that. Try again in a moment.`;

/**
 * Settings › ADE Cloud: the one-stop page for the account's cloud. Everything
 * shows at once, nothing folds away: the credits and computers
 * against the plan, every computer the account pays for, the plans
 * side by side, the sizes, the sign-ins cloud computers use, and what agents
 * may do alone.
 *
 * Account level: everything goes through this app's main process with no pin,
 * except Clear caches, which runs on the lane's own computer through its
 * binding (`cloudLaneActions.ts`). It reads only what the computer list
 * already holds; nothing wakes a computer to look.
 */
export function CloudDashboard({ account, machines }: { account: CloudAccountState; machines: CloudMachinesState }) {
  // On the web, only a connected computer of the person's own answers for the
  // sign-ins; with all of them offline the account's cards show instead.
  const ownComputerOn = useOwnWebComputers().some((machine) => machine.status === "live");
  const ownComputer = useHasOwnComputer() && (!isWebClientMode() || ownComputerOn);
  // ADE Web with no computer of its own still reads and changes the
  // always-allowed list through a connected ADE Cloud computer, when one is connected.
  const connectedMachine = useWebMachines().some((machine) => machine.status === "live");
  // A lane kept without a computer: its options (a new computer, forget it) open under its row.
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [insideKey, setInsideKey] = useState<string | null>(null);
  const { hash, search, key: navigationKey } = useLocation();
  // A lane link to a lane kept without a computer (`?lane=<id>`): its row opens once it lists.
  const [freeing, setFreeing] = useState(() => anchorOfHash(hash) === ADE_CLOUD_FREE_SPACE_ANCHOR);
  useLayoutEffect(() => {
    const anchor = anchorOfHash(hash);
    if (anchor === ADE_CLOUD_FREE_SPACE_ANCHOR) setFreeing(true);
    const card = anchor ? ANCHOR_CARD[anchor] ?? anchor : null;
    if (!card) return;
    const element = document.getElementById(card);
    if (!element) return;
    element.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    element.classList.add("ade-settings-flash");
    const timer = window.setTimeout(() => element.classList.remove("ade-settings-flash"), SETTINGS_FLASH_MS);
    // A link to one lane (`?lane=`) ends on its row (`selectRow`), not the card's top.
    const stopSettling = new URLSearchParams(search).has("lane")
      ? () => undefined
      : keepCardInViewWhileSettling(element, document.getElementById(CLOUD_DASHBOARD_ID));
    return () => {
      window.clearTimeout(timer);
      stopSettling();
    };
  }, [hash, navigationKey, search]);
  // The size dialog for one lane: every size, or (`disk`) its disk at the size it has.
  const [sizing, setSizing] = useState<{ lane: DashLane; mode: CloudSizeDialogMode } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  // One clock per read: "ran 3 h ago" moves when the list is read again, not on a timer.
  const [now, setNow] = useState(() => Date.now());
  const result = machines.result?.state === "ok" ? machines.result : null;
  const list = (result?.machines ?? NO_MACHINES) as CloudLaneMachine[];
  // The web app with none of the account's computers online: the plan is read, the computers are not.
  const computersUnread = result?.computersUnread === true;
  const refresh = machines.refresh;

  useEffect(() => {
    setNow(Date.now());
  }, [machines.result]);
  const without = useCloudLanesWithoutComputer(cloudLaneLifeAvailable()).lanes;
  const listKey = list.map((machine) => machine.instanceId).join(",");
  useEffect(() => {
    refreshCloudLanesWithoutComputer();
  }, [listKey]);
  const jobs = useCloudLaneJobs(cloudLaneLifeAvailable());
  const deletes = useCloudLaneDeletes();

  // A lane whose delete went through leaves at once, before the next read of the list.
  const lanes = useMemo(() => {
    return dashLanes({ machines: list, account, without, now }).filter((lane) => !lane.instanceId || deletes.get(lane.instanceId) !== "deleted");
  }, [list, account, without, now, deletes]);
  // A Stop now or Start asked for here or in a lane's header reads from the click.
  const pendingVersion = useCloudLanePendingVersion();
  /** A lane's row says where its size change, its delete, or a stop or start just asked for is, in place. */
  const rowStatus = useCallback((lane: DashLane): RowStatus | null => {
    const deleting = lane.instanceId ? deletes.get(lane.instanceId) : undefined;
    // Nothing is checked on a borrowed computer: its question is open.
    if (deleting && !(deleting === "checking" && lane.machine && isCloudRunnerMachine(lane.machine))) return deleteRowStatus(deleting);
    if (!lane.instanceId) return null;
    const job = cloudLaneJobFor(jobs, { instanceId: lane.instanceId, laneId: lane.machine?.lane?.laneId ?? null });
    if (job) return jobRowStatus(job, account);
    const pending = cloudLanePendingPower(lane.instanceId);
    return pending ? { state: "starting", label: pending === "stopping" ? "Stopping" : lane.machine?.signedOut ? "Signing in" : "Starting", title: null } : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `pendingVersion` re-reads the pending marks.
  }, [account, deletes, jobs, pendingVersion]);
  const groups = useCloudUseGroups(lanes);
  // The lanes the table lists show their own saved work; the saved-work card shows the rest.
  const shownLaneIds = useMemo(
    () => new Set(lanes.flatMap((lane) => [lane.machine?.lane?.laneId, lane.without?.laneId]).filter((id): id is string => Boolean(id))),
    [lanes],
  );
  // Computers that still exist hold their own work (a Mac's drive, a Linux disk): their saves at rest are not
  // lost work, so the card leaves them out. Unread computers (the web with none online) leave nothing out.
  const liveMachineKeys = useMemo(
    () => (computersUnread ? null : new Set(list.flatMap((machine) => (machine.machineKey ? [machine.machineKey.toLowerCase()] : [])))),
    [computersUnread, list],
  );
  const jobOf = (lane: DashLane) => {
    const job = lane.instanceId ? cloudLaneJobFor(jobs, { instanceId: lane.instanceId, laneId: lane.machine?.lane?.laneId ?? null }) : null;
    return job && cloudLaneJobVisible(job) && job.phase !== "online" ? job : null;
  };
  // A size change shows under its computer's row; one whose computer isn't listed (being moved), above the table.
  const rowJobs = new Set(lanes.map((lane) => jobOf(lane)?.jobId));
  const otherJobs = [...jobs.values()].filter((job) => cloudLaneJobVisible(job) && job.phase !== "online" && !rowJobs.has(job.jobId));
  const inside = insideKey ? lanes.find((lane) => lane.key === insideKey) ?? null : null;
  useEffect(() => {
    if (insideKey && !inside) setInsideKey(null);
  }, [insideKey, inside]);

  const linkedLaneKey = useMemo(() => {
    const laneId = new URLSearchParams(search).get("lane")?.trim();
    return laneId ? `none:${laneId}` : null;
  }, [search]);
  const linkedLaneListed = linkedLaneKey != null && lanes.some((lane) => lane.key === linkedLaneKey);
  // Once per navigation: a later list refresh keeps the person's own pick,
  // and opening the same link again selects the row again.
  const linkedLaneOpened = useRef<string | null>(null);
  const linkedLaneRefreshed = useRef<string | null>(null);
  useEffect(() => {
    if (!linkedLaneKey) return;
    const visit = `${navigationKey}|${linkedLaneKey}`;
    if (linkedLaneOpened.current === visit) return;
    if (!linkedLaneListed) {
      // The lane may have lost its computer after the last read: read once more.
      if (linkedLaneRefreshed.current !== visit) {
        linkedLaneRefreshed.current = visit;
        refreshCloudLanesWithoutComputer();
      }
      return;
    }
    linkedLaneOpened.current = visit;
    setInsideKey(null);
    setOpenKey(linkedLaneKey);
    // The row is drawn once the look inside another one has closed.
    requestAnimationFrame(() => revealCloudRow(linkedLaneKey));
  }, [linkedLaneKey, linkedLaneListed, navigationKey]);
  const openInside = useCallback((key: string) => {
    const lane = lanes.find((entry) => entry.key === key);
    if (lane?.instanceId) setInsideKey(key);
  }, [lanes]);

  // A size change or move of this lane running now: no second change beside it.
  const laneJobRunning = (lane: DashLane) => {
    const job = lane.instanceId ? cloudLaneJobFor(jobs, { instanceId: lane.instanceId, laneId: lane.machine?.lane?.laneId ?? null }) : null;
    return job != null && cloudLaneJobIsLive(job);
  };

  const clearCaches = async (lane: DashLane) => {
    const asleep = lane.state !== "awake";
    const ok = await confirmDialog({
      title: `Clear caches on ${laneDisplayName(lane)}?`,
      message: `${asleep ? `${BRAND.NAME} wakes the computer, then deletes` : `${BRAND.NAME} deletes`} package and build caches and measures the disk again. Repositories, dependencies, images and emulators stay.`,
      confirmLabel: "Clear caches",
    });
    if (!ok) return;
    setBusyKey(lane.key);
    try {
      const { freedGb } = await clearCloudLaneCaches(lane);
      showToast({ tone: "success", title: `Cleared caches on ${laneDisplayName(lane)}`, message: `Freed ${formatCloudGb(freedGb)}.` });
      refresh();
    } catch (error) {
      showToast({ tone: "error", title: `Couldn't clear caches on ${laneDisplayName(lane)}`, message: errorText(error) });
    } finally {
      setBusyKey(null);
    }
  };

  const deleteLane = async (lane: DashLane) => {
    if (!lane.instanceId) return;
    setBusyKey(lane.key);
    try {
      await deleteCloudLaneWithCheck({ instanceId: lane.instanceId, laneName: laneDisplayName(lane), askFirst: true, onDeleted: refresh });
    } finally {
      setBusyKey(null);
    }
  };

  const freeLane = async (lane: DashLane) => {
    if (!lane.instanceId) return;
    setBusyKey(lane.key);
    try {
      await freeCloudLaneWithConfirm({
        instanceId: lane.instanceId,
        laneName: laneDisplayName(lane),
        onDone: refresh,
        mac: lane.mac ? { stopped: lane.mac.phase === "stopped" || lane.mac.phase === "start_failed" } : null,
      });
    } finally {
      setBusyKey(null);
    }
  };

  /** A Mac's Stop now: it asks first while a chat runs, and while the window can't tell. */
  const stopMac = async (lane: DashLane) => {
    const { instanceId, machine } = lane;
    if (!instanceId || !machine) return;
    setBusyKey(lane.key);
    const running = await runningChatsOf(machine).finally(() => setBusyKey(null));
    if (isCloudRunnerMachine(machine)) await sleepRunnerComputer(instanceId, "this borrowed Mac", running, "chats", true);
    else await sleepLaneComputer(instanceId, laneDisplayName(lane), running, "chats", true);
  };

  // The free plan's GitHub hold: the hero's line and the plan card's notice say it, with what to do.
  const accountBanner = cloudAccountBanner(account);
  const banner = accountBanner?.id === CLOUD_FREE_GITHUB_BANNER_ID || accountBanner?.id === CLOUD_FREE_REFUSED_BANNER_ID ? null : accountBanner;
  const hidden = list.length - lanes.filter((lane) => lane.instanceId).length;
  const referral = cloudReferralOf(account);
  const unitWords = cloudUnitWords(account);
  // "You're on Plus", while this session shows it (cloudPlanMoment.ts).
  const moment = useCloudPlanMomentState();
  const openBillingPortal = async () => {
    try {
      await window.ade.cloud?.openBillingPortal?.();
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't open billing", message: errorText(error) });
    }
  };

  return (
    <div id={CLOUD_DASHBOARD_ID} className="adecd" aria-label={`${ADE_CLOUD_NAME} dashboard`}>
      <CloudHero
        hidden={hidden}
        account={account}
        now={now}
        celebrating={moment != null}
        moment={moment ? { key: moment.key, ...cloudPlanMomentWords(moment) } : null}
        status={banner}
        onUpdateCard={window.ade.cloud?.openBillingPortal ? () => void openBillingPortal() : null}
      />
      {/* Paid: the plan card's bonus credits line says it. */}
      {referral && referral.promo?.state !== "paid" ? <AccountCode referral={referral} onDone={refreshCloudAccount} noun={unitWords.noun} scale={unitWords.scale} /> : null}

      <PlanNotices account={account} onChanged={refresh} />
      {/* A warning shows under its computer's row; one with no row here, or while another row's inside shows, stays on top. */}
      <CloudIdleCleanupNotices account={account} now={now} onChanged={refresh} shows={(instanceId) => inside != null || !lanes.some((lane) => lane.instanceId === instanceId)} />

      {otherJobs.length ? (
        <div className="adecd-jobs" aria-label="Size changes">
          {otherJobs.map((job) => <CloudLaneJobCard key={job.jobId} job={job} account={account} variant="panel" />)}
        </div>
      ) : null}

      <section id="cloud-lanes" className="kit-card adecd-card" aria-label={inside ? laneDisplayName(inside) : "Your cloud computers"}>
        {!inside ? (
          <header className="kit-card-head">
            <Desktop size={14} />
            Your cloud computers
            {lanes.length > 0 ? (
              <button type="button" className="ade-modern-btn" data-size="sm" style={{ marginLeft: "auto" }} onClick={() => setFreeing(true)}>Free up space</button>
            ) : null}
          </header>
        ) : null}
        <div className="kit-card-body" data-flush="true">
          {computersUnread ? <ComputersUnreadNotice onRetry={refresh} /> : null}
          {inside ? (
            <CloudLookInside
              lane={inside}
              now={now}
              busy={busyKey === inside.key}
              onBack={() => {
                setInsideKey(null);
                requestAnimationFrame(() => revealCloudRow(inside.key));
              }}
              onClear={() => void clearCaches(inside)}
              onGrowDisk={laneGrowsDisk(inside, laneJobRunning(inside)) ? () => setSizing({ lane: inside, mode: "disk" }) : null}
            />
          ) : (
            <CloudUseTable
              account={account}
              groups={groups}
              now={now}
              computersUnread={computersUnread}
              hidden={hidden}
              rowStatus={rowStatus}
              isBusy={(key) => busyKey === key}
              onOpen={(target) => void openCloudUse(target)}
              onDelete={(lane) => void deleteLane(lane)}
              onSignIn={(lane) => {
                if (lane.instanceId) void signInCloudComputerAgain(lane.instanceId, `${laneDisplayName(lane)}'s ${lane.isMac ? "Mac" : "computer"}`);
              }}
              below={({ lane }) => {
                if (!lane) return null;
                if (lane.without) return openKey === lane.key ? <CloudLaneWithoutComputerNotice lane={lane.without} account={account} /> : null;
                const job = jobOf(lane);
                if (job) return <CloudLaneJobCard job={job} account={account} variant="panel" />;
                // A delete on its way answers the warning.
                return lane.idle && !rowStatus(lane)
                  ? <CloudIdleCleanupNotices account={account} now={now} onChanged={refresh} shows={(instanceId) => instanceId === lane.instanceId} />
                  : null;
              }}
              menuActions={({ lane }) => {
                if (!lane) return [];
                if (lane.without) {
                  const open = openKey === lane.key;
                  return [{ key: "options", label: open ? "Hide its options" : "New computer, or forget the lane", icon: <Desktop size={13} />, onSelect: () => setOpenKey(open ? null : lane.key) }];
                }
                return laneMenuActions(lane, {
                  jobRunning: laneJobRunning(lane),
                  busy: busyKey === lane.key,
                  onLookInside: () => openInside(lane.key),
                  onSize: () => setSizing({ lane, mode: "size" }),
                  onGrowDisk: () => setSizing({ lane, mode: "disk" }),
                  onFree: () => void freeLane(lane),
                  onDelete: () => void deleteLane(lane),
                  onStop: () => void stopMac(lane),
                });
              }}
            />
          )}
        </div>
      </section>

      <CloudSizes account={account} />
      <CloudPlans account={account} onChanged={refresh} newPlanId={moment?.planId ?? null} />

      {/* Two columns of about the same height: sign-ins with the invite card
          under them, then the always-allowed list with DAEX Free Models (B14-2). */}
      {/* With no computer of the person's own (ADE Web), the sign-ins show as
          "Providers on ADE Cloud" below this page instead. The web app reads
          the always-allowed list from the account; on a server without that
          route it needs a connected computer (an ADE Cloud one will do). */}
      <CloudSavedLaneWorkCard shownLaneIds={shownLaneIds} liveMachineKeys={liveMachineKeys} />
      {ownComputer ? (
        <div className="adecd-pair">
          <div className="adecd-stack">
            <CloudSignIns />
            <CloudInviteCard account={account} onChanged={refresh} />
          </div>
          <div className="adecd-stack">
            <CloudAlwaysAllowCard />
            <CloudFreeModelsCard account={account} onChanged={refresh} />
          </div>
        </div>
      ) : (
        <div className="adecd-stack">
          {connectedMachine || isWebClientMode() ? <CloudAlwaysAllowCard /> : null}
          <CloudFreeModelsCard account={account} onChanged={refresh} />
          <CloudInviteCard account={account} onChanged={refresh} />
        </div>
      )}

      {freeing ? (
        <CloudFreeUpSpace account={account} lanes={lanes} now={now} onClose={() => setFreeing(false)} onDone={refresh} />
      ) : null}
      {sizing?.lane.instanceId ? (
        <CloudTierChangeDialog
          instanceId={sizing.lane.instanceId}
          laneName={laneDisplayName(sizing.lane)}
          initialMode={sizing.mode}
          onClose={() => { setSizing(null); refresh(); }}
        />
      ) : null}
    </div>
  );
}

/**
 * The night sky at the top: the plan and when it resets, then three parts in
 * a row (stacked when narrow): what is left of the plan's credits,
 * split by what used them; the cloud computers against the plan's limit; and
 * what happens past the plan. The numbers are said once on the page. Reads
 * only the account already in hand: no read, timer or call of its own.
 */
function CloudHero({
  hidden,
  account,
  now,
  celebrating,
  moment,
  status,
  onUpdateCard,
}: {
  hidden: number;
  account: CloudAccountState;
  now: number;
  /** A plan just landed: the plan's name glows once. */
  celebrating: boolean;
  /** "You're on Plus", once after a plan lands (`cloudPlanMoment.ts`): said inside the hero, dismissable. */
  moment: { key: string; title: string; detail: string } | null;
  /** Out of credits, nearly out, a failed payment: said inside the hero, in its own sky (`cloudAccountBanner`). */
  status: CloudAccountBanner | null;
  /** Opens the billing portal, for a failed payment; null where there is none. */
  onUpdateCard: (() => void) | null;
}) {
  // A connect still opening GitHub: the link waits, so a second press can't race it.
  const githubStarting = useSyncExternalStore(subscribeGithubAccountApp, () => githubConnectInProgress()?.kind === "starting");
  const words = cloudUnitWords(account);
  const catalog = cloudCatalogOf(account);
  const hours = account.hours;
  const earned = cloudEarnedHoursOf(account).leftMilli;
  const promo = cloudReferralOf(account)?.promo;
  // Paid: the bonus credits line says it, so no toast repeats it.
  const bonusRef = usePromoInView<HTMLLIElement>(earned > 0 && promo?.state === "paid" ? promo : null);
  const hoursPct = hours.includedMilli > 0 ? (hours.leftMilli / hours.includedMilli) * 100 : 0;
  // Small is free unless the account's catalog rates it (Free, sponsored cards off): then its time left shows too.
  const smallRateMilli = cloudSmallRateMilli(catalog);
  // Under Pricing v3, Free's Small with ads on is free: a message still starts it at 0 credits.
  const adsView = cloudPricingOf(account) ? cloudAdsViewOf(account) : null;
  const smallAdMilli = cloudTiers(catalog).find((tier) => tier.id === "small")?.adMultiplierMilli ?? null;
  const smallFreeNow = smallRateMilli <= 0 || (adsView?.available === true && adsView.on && smallAdMilli === 0);
  const forecast = hoursForecast(account, now, words);
  const worth = heroCreditsWorth(account, words);
  const parts = heroBalanceParts(account);
  const computers = cloudAccountComputers(account);
  const count = Math.max(0, computers.total - hidden);
  // The free plan refused (another account used a computer's free credits): the server's sentence, in a browser its own words.
  // On the free plan's rules only (`rules`, not the stored `plan`: a past-due paid plan is on them until it pays):
  // under paid rules the refusal no longer applies, and its sentence offers a smaller plan.
  const freePlan = cloudFreePlanOf(account);
  const blockedSentence = account.rules === "free" ? cloudFreePlanRefusedText(account, isWebClientMode() ? "browser" : "app") : null;
  // The free plan's GitHub rules hold its hours: one line here, the plan card says what to do.
  // Not on a refused plan: GitHub doesn't lift the refusal, its sentence says why.
  const githubLine = account.rules === "free" && freePlan.state !== "refused" && freePlan.github ? cloudFreeGithubHeroLine(freePlan.github) : null;
  const period = heroPeriodChip(account);
  const held = hours.includedMilli <= 0 && (githubLine || blockedSentence) && account.rules === "free";
  // Held credits aren't spent ones: no amber or red "running low" on a balance nobody used.
  const level = held ? null : usageLeftLevel(hoursPct);
  // No GitHub yet: the plan's free credits waiting for it (never "0 of 500"), and the one click that turns them on.
  // Bonus credits (invites, promo codes) keep their own line below (they run computers now).
  const waitingForGithub = cloudCreditsWaitingForGithub(account);
  const gateOpen = (account as CloudAccountState & { freeGithubGate?: "on" | "open" }).freeGithubGate === "open";
  const noGithub = !gateOpen && waitingForGithub.totalMilli > 0;
  const scrollTo = (id: string) => {
    const element = document.getElementById(id);
    element?.scrollIntoView({ block: "start", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    return element;
  };
  const toPlans = () => scrollTo("cloud-plan");
  // The extra switch lives on the plans card: go there and hand it focus.
  const toExtra = () => scrollTo(CLOUD_EXTRA_ANCHOR)?.querySelector<HTMLElement>("[role='switch'], input, button")?.focus({ preventScroll: true });
  const leftLabel = "Credits left";
  const planTotal = held ? cloudCatalogOf(account).plans.free.includedMilli : hours.includedMilli;
  const barParts = parts.filter((part) => part.milli > 0);
  const barTotal = Math.max(1, hours.includedMilli);
  const barAria = `${parts.map((part) => `${part.label} ${words.num(part.shownMilli)}`).join(", ")}, of ${words.num(hours.includedMilli)} ${words.noun}`;
  const extra = account.extraHours;
  const extraCents = cloudExtraHourCentsOf(cloudPlanIdOf(account), catalog) ?? catalog.extraHourCents;
  const keepsGoing = extra.available && extra.enabled;
  const freeModelsUsage = freeModelsUsageInCards(account.freeModels);
  // Small never uses credits (unless the catalog rates it), so only the bigger sizes pause.
  // Free credits held (GitHub rules, or another account used them here) don't come back at the reset, and nothing runs.
  const pauseLine = noGithub
    ? earned > 0
      ? "Your bonus credits run your computers now. Once GitHub is connected, the free credits do too."
      : "Once GitHub is connected, cloud computers run on your free credits."
    : held
    ? freePlan.state === "refused"
      ? earned > 0
        ? "Your bonus credits run your computers. Once they're used, cloud computers pause on this computer until you pick a paid plan."
        : "Cloud computers pause on this computer until you pick a paid plan."
      : freePlan.github?.state === "used"
      ? earned > 0
        ? "Your bonus credits run your computers. Once they're used, switch to another GitHub account or pick a paid plan to continue."
        : "Switch to another GitHub account or pick a paid plan to use cloud computers."
      : freePlan.github?.state === "checking"
      ? earned > 0
        ? "Your bonus credits run your computers. Once they're used, cloud computers wait until the GitHub check finishes."
        : "Cloud computers wait until the GitHub check finishes."
      : earned > 0
        ? "Your bonus credits run your computers. Once they're used, cloud computers wait until your GitHub account is 30 days old, or you add a card / pick a paid plan."
        : "Cloud computers wait until your GitHub account is 30 days old, or you add a card / pick a paid plan."
    : !smallFreeNow
    ? `When credits run out, cloud computers pause until the plan renews on ${formatCloudDate(account.billing.periodEnd)}.`
    : `When credits run out, bigger computers pause until the plan renews on ${formatCloudDate(account.billing.periodEnd)}. Small keeps working.`;
  return (
    <section className="adecd-citycard adecd-hero" aria-label={`${ADE_CLOUD_NAME}, ${planName(account)}`}>
      <img className="adecd-wallpaper" src={publicAssetUrl("scenes/1920/twilight-sky.webp")} alt="" draggable={false} />
      <header className="adecd-hero-head">
        <CloudLogo size={22} glow />
        <span className="adecd-hero-brand">{ADE_CLOUD_NAME}</span>
        <h2 className="adecd-hero-plan" data-celebrate={celebrating || undefined}>{cloudPlanLabelOf(account, catalog)}</h2>
        <span className="adecd-hero-period" data-tone={period.tone ?? undefined}>{period.text}</span>
        <span className="adecd-grow" />
        <button type="button" className={account.plan === "free" ? "adecd-cta" : "adecd-glassbtn"} onClick={toPlans}><span>Compare plans</span></button>
      </header>
      <div className="adecd-hero-parts">
        <div className="adecd-hero-part adecd-hero-balance" role="group" aria-label={leftLabel} data-level={level}>
          <span className="adecd-label" title={`${cloudSmallHoursSentence(catalog, words)} ${words.unitSentence}`.trim()}>{leftLabel}</span>
          <div className="adecd-hours-num">
            <b className="kit-num" data-face="ui">{words.num(noGithub ? waitingForGithub.leftMilli : hours.leftMilli)}</b>
            {/* Free hours held (GitHub rules, or another account used them here): the plan's own number, on hold, never "of 0". */}
            <span>{noGithub ? `free ${words.noun} with GitHub` : held ? `of ${words.num(planTotal)}, on hold` : `of ${words.num(planTotal)}`}</span>
          </div>
          {/* No GitHub yet: the free credits aren't on, so no bar or legend under them; the number above is what connecting turns on. */}
          {noGithub ? null : (
            <>
              <div className="adecd-bar" role="img" aria-label={barAria}>
                {barParts.map((part) => (
                  <span key={part.key} data-part={part.key} style={{ flexGrow: part.milli / barTotal }} />
                ))}
              </div>
              <ul className="adecd-legend" aria-hidden="true">
                {parts.map((part) => (
                  <li key={part.key} data-part={part.key}><i />{part.label} <b className="kit-num">{words.num(part.shownMilli)}</b></li>
                ))}
              </ul>
            </>
          )}
          <ul className="adecd-hours-notes">
            {blockedSentence ? <li data-tone="warn">{blockedSentence}</li> : null}
            {/* No GitHub yet: the line about it is the "when" line below, with its Connect GitHub link (the plan card's banner says the rest). */}
            {githubLine && !noGithub ? <li data-tone="warn">{githubLine} <button type="button" className="adecd-linkish" onClick={toPlans}>See how</button></li> : null}
            {worth || forecast ? <li>{[worth, forecast].filter(Boolean).join(" ")}</li> : null}
            {/* No GitHub yet: bonus credits run computers first (the "when" line says so). */}
            {earned > 0 ? <li ref={bonusRef} data-tone="lamp">{`${words.num(earned)} bonus ${words.noun}${noGithub ? "" : ", used after your plan's"}. They never expire.`}</li> : null}
            {/* What happens at zero: one line, with the same link the old card had. */}
            <li className="adecd-hero-when" data-on={keepsGoing || undefined}>
              {keepsGoing
                ? `When credits run out, computers keep going on extra credits at ${words.scale === 1 ? `${formatCloudCentsPerHour(extraCents)} each` : words.extraPrice(extraCents)}, billed after use.${extra.usedMilli > 0 ? ` ${words.milli(extra.usedMilli)} extra this month.` : ""}`
                : `${pauseLine}${account.plan === "free" && !held ? ` Paid plans can keep going ${words.scale === 1 ? `for ${formatCloudCentsPerHour(catalog.extraHourCents)} ${words.perUnit}` : `at ${words.extraPrice(catalog.extraHourCents)}`}.` : ""}`}
              {noGithub ? (
                <> <button type="button" className="adecd-linkish" disabled={githubStarting} onClick={() => connectGithubForCloud("cloud_dashboard")}>Connect GitHub</button></>
              ) : extra.available ? (
                <> <button type="button" className="adecd-linkish" onClick={toExtra}>{extra.enabled ? "Change" : "Turn on extra credits"}</button></>
              ) : account.plan === "free" ? (
                <> <button type="button" className="adecd-linkish" onClick={toPlans}>See paid plans</button></>
              ) : null}
            </li>
          </ul>
          {freeModelsUsage ? (
            <FreeModelsDayBar
              usage={freeModelsUsage}
              title={`${BRAND.NAME} Free Models`}
              hasNoBarModels={(account.freeModels?.noBarModelIds?.length ?? 0) > 0}
            />
          ) : null}
        </div>
        <div className="adecd-hero-part adecd-capacity">
          <div>
            <span className="adecd-label">Cloud computers in use</span>
            <div className="adecu-count">
              <b>{computers.limit > 0 ? `${count} of ${computers.limit}` : count}</b>
              <ComputerWindows total={count} limit={computers.limit} awake={Math.min(count, account.computers.awake)} />
            </div>
          </div>
          <DiskAllocation account={account} />
        </div>
      </div>
      <CloudAdsBand account={account} />
      {moment ? (
        <Banner
          layout="inline"
          surface="night"
          style={{ position: "relative", marginTop: 12 }}
          model={{
            id: `cloud-plan-moment-${moment.key}`,
            tone: "success",
            icon: <CloudLogo size={14} glow />,
            title: moment.title,
            detail: moment.detail,
            actions: [{ label: "See your plan", onClick: toPlans }],
            dismiss: { onDismiss: dismissCloudPlanMoment },
            report: false,
          }}
        />
      ) : null}
      {status ? (
        <Banner
          layout="inline"
          surface="night"
          style={{ position: "relative", marginTop: 12 }}
          model={{ ...status, actions: statusActions(status, account, { onExtra: toExtra, onPlans: toPlans, onUpdateCard }), report: false }}
        />
      ) : null}
    </section>
  );
}

/**
 * The plan's lit windows: one per computer the plan allows (up to 20), lit for
 * each computer the account has, glowing for each awake one, like the
 * buildings on the pricing page.
 */
function ComputerWindows({ total, limit, awake }: { total: number; limit: number; awake: number }) {
  const slots = Math.min(20, Math.max(limit, total));
  if (slots <= 0) return null;
  return (
    <span className="adecd-windows" aria-hidden="true" data-many={slots > 10 || undefined} style={{ "--adecd-window-cols": Math.min(slots, slots > 10 ? 10 : 5) } as CSSProperties}>
      {Array.from({ length: slots }, (_, index) => (
        <i key={index} data-state={index < awake ? "awake" : index < total ? "asleep" : undefined} />
      ))}
    </span>
  );
}

/** The one thing to do about the account's urgent line; none when there is nothing to do. */
function statusActions(
  status: CloudAccountBanner,
  account: CloudAccountState,
  to: { onExtra: () => void; onPlans: () => void; onUpdateCard: (() => void) | null },
): NoticeAction[] {
  if (status.id === "cloud-hours-past-due") return to.onUpdateCard ? [{ label: "Update card", variant: "primary", onClick: to.onUpdateCard }] : [];
  if (status.id === "cloud-hours-restored") return [];
  const extra = account.extraHours;
  if (!extra.available) return [{ label: "Compare plans", onClick: to.onPlans }];
  return extra.enabled ? [] : [{ label: `Turn on ${cloudUnitWords(account).extra.toLowerCase()}`, onClick: to.onExtra }];
}

/**
 * The web app's server list of computers failed (`computersUnread`): the plan
 * and the lanes kept without a computer still show; Try again reads the list
 * again, which wakes nothing.
 */
function ComputersUnreadNotice({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="adecd-unread">
      <Banner
        layout="inline"
        model={{
          id: "cloud-computers-unread",
          tone: "warning",
          title: `${BRAND.CLOUD_NAME} couldn't list your cloud computers`,
          detail: "Your plan and credits are up to date. Try again to list your computers and their lanes.",
          actions: [{ label: "Try again", onClick: onRetry }],
          report: { surface: "cloud_dashboard", code: "cloud_computers_read_failed" },
        }}
      />
    </div>
  );
}

function deleteRowStatus(phase: CloudLaneDeletePhase): RowStatus {
  return phase === "checking"
    ? { state: "starting", label: "Checking work", title: `${BRAND.NAME} checks first that its work is on GitHub.` }
    : { state: "starting", label: "Deleting", title: null };
}

function jobRowStatus(job: CloudLaneJobSnapshot, account: CloudAccountState | null): RowStatus | null {
  const { row, stepLine } = cloudLaneJobPresentation(job, account);
  return row ? { ...row, title: stepLine } : null;
}

/**
 * A cheaper plan's limits, what the last pick freed, and timed wakes that
 * were cancelled: each from the server's shared wording, so the app and the
 * emails say the same thing. Over a cheaper plan (in force, or a cancel made
 * in the billing portal waiting), the notice opens the same question as a
 * downgrade (CloudPlanLimitsDialog); while ADE frees a pick it says so.
 */
function PlanNotices({ account, onChanged }: { account: CloudAccountState; onChanged: () => void }) {
  const cleanup = account.planCleanup ?? null;
  const done = account.planCleanupDone ?? null;
  const wakes = account.timedWakesCancelled ?? null;
  const [asking, setAsking] = useState(false);
  if (!cleanup && !done && !wakes) return null;
  const plan = cleanup ? CLOUD_PLAN_LABELS[cleanup.planId] : "";
  const freeing = cleanup?.freeing ?? null;
  const freeingCount = freeing?.instanceIds.length ?? 0;
  const pickFor = async (pick: CloudPlanCleanupPick) => {
    if (!cleanup) return;
    const bridge = window.ade.cloud?.pickPlanCleanup;
    if (!bridge) throw new Error(`This version of ${BRAND.NAME} can't do that here.`);
    await bridge({ planId: cleanup.planId, ...pick });
    showToast({ tone: "success", title: planCleanupPickSentence(pick.push, pick.instanceIds.length) });
    onChanged();
  };
  return (
    <>
      {cleanup && freeing ? (
        <Banner
          layout="inline"
          model={{
            id: `cloud-plan-freeing-${freeing.at}`,
            tone: "info",
            busy: true,
            title: `${BRAND.NAME} is freeing ${freeingCount === 1 ? "1 computer" : `${freeingCount} computers`} to fit ${plan}`,
            detail: freeing.push
              ? `Each goes once its lanes' work is saved in ${BRAND.CLOUD_NAME}. Nothing is pushed. Their lanes and chats stay.`
              : "Their lanes and chats stay.",
            report: false,
          }}
        />
      ) : cleanup ? (
        <Banner
          layout="inline"
          model={{
            id: "cloud-plan-cleanup",
            tone: "warning",
            title: `You have more cloud computers than ${plan} allows`,
            detail: `${cleanup.sentence} ${cleanup.startsAt != null
              ? `You move to ${plan} on ${formatCloudDate(cleanup.startsAt)}. ${BRAND.NAME} deletes nothing on its own.`
              : `${BRAND.NAME} can't make a new computer until you have fewer. It deletes nothing on its own.`}`,
            actions: [{ label: "Choose what goes", variant: "primary", onClick: () => setAsking(true) }],
            report: false,
          }}
        />
      ) : null}
      {asking && cleanup && !freeing ? (
        <CloudPlanLimitsDialog
          cleanup={cleanup}
          mode="resolve"
          currentPlanLabel={cloudPlanLabelOf(account, cloudCatalogOf(account))}
          onClose={() => setAsking(false)}
          onPick={pickFor}
        />
      ) : null}
      {done ? <Banner layout="inline" model={{ id: `cloud-cleanup-done-${done.at}`, tone: "info", title: `${BRAND.NAME} freed computers for your plan`, detail: planCleanupDoneSentence(done), report: false }} /> : null}
      {wakes ? <Banner layout="inline" model={{ id: `cloud-wakes-${wakes.at}`, tone: "warning", title: "Timed wake-ups were cancelled", detail: timedWakesCancelledSentence(wakes), report: false }} /> : null}
    </>
  );
}
