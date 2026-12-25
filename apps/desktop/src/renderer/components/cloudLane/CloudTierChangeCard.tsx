import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight } from "@phosphor-icons/react";
import { cloudCatalogOf, cloudHoursLeftMilli, idleDaysAfterGrowSentence, type CloudAccountState } from "../../../shared/adeCloud";
import type { CloudLaneJobSnapshot, CloudLaneTierTiming } from "../../../shared/cloudLaneLife";
import type { OpenProjectBinding } from "../../../shared/types/core";
import type { TerminalSessionSummary } from "../../../shared/types/sessions";
import { sameMachineKey } from "../../../shared/machineAddress";
import {
  cloudAllSizes,
  cloudMemoryDownText,
  cloudSizeInKind,
  cloudSizeKinds,
  cloudSizeRank,
  cloudSizeShortLabel,
  cloudSizeWithArticle,
  cloudTierChangeRateText,
  cloudTierHoursOnText,
  cloudTierKindOf,
  cloudTierShapeLabel,
  type CloudSizeId,
  type CloudTier,
  type CloudTierShape,
} from "../../../shared/cloudTiers";
import { cloudUnitWords, type CloudUnitWords } from "../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPricingOf, cloudTierRateNowMilli, type CloudAdsView } from "../../../shared/cloudAdPriceWords";
import { ipcErrorMessage } from "../../lib/format";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import type { CrossMachineMachineLanes } from "../../state/appStore";
import { useCrossMachineSessionById, useRetainedCrossMachineSlices, useSessionsForPin } from "../../state/crossMachineLanes";
import { useChatRuntimeScope } from "../chat/ChatRuntimeScope";
import { CloudMark, CloudSizeIcon } from "../remoteTargets/cloudBrand";
import { cn } from "../ui/cn";
import { confirmDialog } from "../ui/dialog";
import { Banner } from "../ui/notice";
import { noticeTone } from "../ui/notice/noticeTones";
import { CLOUD_LANE_LIFE_UNAVAILABLE, changeCloudLaneTier, cloudLaneChangesAvailable } from "./cloudLaneActions";
import { CloudSizeStepper } from "./CloudSizeStepper";
import {
  tierChangeAndroidNote,
  tierChangeDiskChoices,
  tierChangeDiskLine,
  tierChangeDiskOnlyWait,
  tierChangeCantRun,
  tierChangeMoveLoses,
  tierChangeRefusal,
  tierChangeWaitText,
  type TierChangeComputer,
} from "./cloudTierChangeFacts";
import "./cloudLane.css";
import { BRAND } from "../../../shared/brand";

/**
 * The one tier-change card: what changes, why, the new rate, what the hours
 * left mean at that size, and the wait. "Change size" starts once the
 * agent finishes its turn, or at once with "Stop the running turn and do it
 * now" ticked; "Not now" leaves the size as it is. A size of the other kind
 * is a move, which deletes the computer: its button says so in the warning
 * colour, and an agent's request asks once more before it starts.
 *
 * The same card serves a person's change (Settings › ADE Cloud, the chat's
 * ADE Cloud chip), with the size picker, and an agent's request
 * (`ade cloud resize --request`), with the size the agent asked for and its
 * reason. Account level: the change runs in this app's main process by the
 * computer's ADE Cloud id, with no pin, and goes on with the window closed.
 *
 * With `diskOnly` (Grow disk), it grows the disk at the size the computer
 * has: the same `sizeId` with a bigger `diskGb`, in the size's steps.
 */

export type CloudTierChangeFacts = {
  laneName: string;
  instanceId: string;
  /** The size it has now, offered for new computers or not. */
  fromSizeId: CloudSizeId | null;
  /** An agent's request names the size; a person picks it on the card. */
  toSizeId: CloudSizeId | null;
  /** The agent's reason, in its words; null for a person's change. */
  reason: string | null;
};

/** The list answered without the computer: it couldn't be read (`onReadAgain` asks again), or the computer is gone. */
export type TierChangeUnread = { why: "unreachable" | "gone"; onReadAgain: () => void };

/** The hours left, the plan's and the earned ones (as the ADE Cloud page counts them); null before the account is read. */
function hoursLeftOf(account: CloudAccountState | null): number | null {
  return account?.hours ? cloudHoursLeftMilli(account) : null;
}

/** How long the credits last on the new size, at its price now (with ads while ads are on, as Settings counts it). */
function hoursText(leftMilli: number | null, tier: CloudTier | null, words: CloudUnitWords, view: CloudAdsView | null): string | null {
  return leftMilli == null || !tier ? null : cloudTierHoursOnText({ ...tier, multiplierMilli: cloudTierRateNowMilli(tier, view) }, leftMilli, words);
}

export type CloudTierTurnState = "busy" | "idle" | "unknown";

export type CloudTierSessionFacts = Pick<
  TerminalSessionSummary,
  "id" | "status" | "runtimeState" | "archivedAt" | "activeBackgroundTaskCount" | "backgroundWork"
>;

/** True when a session currently has an active running turn or live background work. */
export function isCloudTierSessionBusy(session: CloudTierSessionFacts): boolean {
  if (session.archivedAt) return false;
  return (session.status === "running" && session.runtimeState === "running")
    || (session.activeBackgroundTaskCount ?? 0) > 0
    || (session.backgroundWork?.workingCount ?? 0) > 0;
}

/** True when a remote project binding belongs to the target cloud computer being resized. */
export function bindingMatchesCloudTarget(input: {
  binding: OpenProjectBinding | null | undefined;
  targetInstanceId: string;
  targetMachineKey: string | null;
  retainedSlices: readonly Pick<CrossMachineMachineLanes, "binding" | "accountMachineKey">[];
}): boolean {
  const { binding, targetInstanceId, targetMachineKey, retainedSlices } = input;
  if (!binding || binding.kind !== "remote") return false;
  const normalizedTarget = targetInstanceId.trim().toLowerCase();
  if (!normalizedTarget) return false;
  if (
    binding.hostname?.trim().toLowerCase() === normalizedTarget
    || binding.targetId.trim().toLowerCase() === normalizedTarget
  ) {
    return true;
  }
  if (targetMachineKey) {
    for (const slice of retainedSlices) {
      if (slice.binding?.key === binding.key && slice.accountMachineKey && sameMachineKey(slice.accountMachineKey, targetMachineKey)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Aggregates sessions across all slices/pins verified to belong to the target
 * cloud computer (`targetInstanceId` / `targetMachineKey`), so an idle project
 * on another machine (or one idle slice on a multi-project box) can never mask
 * a running turn on the computer being resized.
 */
export function collectCloudTargetSessions(input: {
  targetInstanceId: string;
  targetMachineKey: string | null;
  pinMatchesTarget: boolean;
  directPinSessions: readonly CloudTierSessionFacts[] | null;
  retainedSlices: readonly Pick<CrossMachineMachineLanes, "binding" | "targetId" | "accountMachineKey" | "sessions">[];
}): CloudTierSessionFacts[] {
  const normalizedTarget = input.targetInstanceId.trim().toLowerCase();
  const byId = new Map<string, CloudTierSessionFacts>();
  const add = (sessions: readonly CloudTierSessionFacts[] | null | undefined) => {
    if (!sessions) return;
    for (const session of sessions) {
      const existing = byId.get(session.id);
      if (!existing || (!isCloudTierSessionBusy(existing) && isCloudTierSessionBusy(session))) {
        byId.set(session.id, session);
      }
    }
  };
  if (input.pinMatchesTarget) add(input.directPinSessions);
  for (const slice of input.retainedSlices) {
    const hostMatch = normalizedTarget !== "" && (
      (slice.binding?.kind === "remote" && slice.binding.hostname?.trim().toLowerCase() === normalizedTarget)
      || slice.targetId?.trim().toLowerCase() === normalizedTarget
    );
    const keyMatch = Boolean(input.targetMachineKey && slice.accountMachineKey && sameMachineKey(slice.accountMachineKey, input.targetMachineKey));
    if (hostMatch || keyMatch) add(slice.sessions);
  }
  return [...byId.values()];
}

/**
 * Resolves whether the target cloud computer is currently known resting
 * (`"idle"`), known running a turn (`"busy"`), or awake with machine-wide idle
 * state left to the main-process live check (`"unknown"`).
 *
 * Renderer session slices only cover projects open in this window, so an idle
 * list on an awake computer never skips the main-process machine-wide idle
 * check (`cloud.busyState` / `keep-awake.json`) — another project on the same
 * computer could still be mid-turn.
 */
export function resolveCloudTierTurnState(input: {
  resting: boolean;
  pinSessions: readonly CloudTierSessionFacts[] | null;
  requestedSession: CloudTierSessionFacts | null;
}): CloudTierTurnState {
  if (input.resting) return "idle";
  if (input.requestedSession && isCloudTierSessionBusy(input.requestedSession)) return "busy";
  if (input.pinSessions?.some(isCloudTierSessionBusy)) return "busy";
  return "unknown";
}

/**
 * Effective start timing for the tier-change card: when the chat/computer is
 * already known idle, start immediately (`"now"`) rather than parking on
 * wait-for-idle; when a turn is active (or state is unknown on an awake box),
 * default to `"idle"` unless the person explicitly opts into stopping now.
 */
export function resolveCloudTierTiming(turnState: CloudTierTurnState, stopTurn: boolean): CloudLaneTierTiming {
  if (turnState === "idle") return "now";
  return stopTurn ? "now" : "idle";
}

export function CloudTierChangeCard({
  facts,
  account,
  pickable,
  request = null,
  onStarted,
  onNotNow,
  notNowLabel = "Not now",
  notNowBusy = false,
  onStartingChange,
  className,
  headless = false,
  computer = null,
  unread = null,
  diskOnly = false,
  onShowSizes,
  onMoveChange,
}: {
  facts: CloudTierChangeFacts;
  account: CloudAccountState | null;
  /** The lane's computer's disk, for what the change does to it; null before the list is read. */
  computer?: TierChangeComputer | null;
  /** An agent's request: why `computer` is null once the list answered. Null while it is still being read. */
  unread?: TierChangeUnread | null;
  /** A person's change: the size picker shows and the person picks one. */
  pickable: boolean;
  /**
   * The agent's size request this card answers: its chat, and that chat's
   * runtime pin, which hears how the change ended from whatever runs it.
   */
  request?: { requestId: string; chatSessionId: string; chatPin: OpenProjectBinding | null } | null;
  onStarted?: (job: CloudLaneJobSnapshot) => void;
  onNotNow: () => void;
  /** An agent's request: "Keep the size", which ADE tells the agent. */
  notNowLabel?: string;
  /** The not-now answer is on its way. */
  notNowBusy?: boolean;
  /** The change is being asked for (true), and that ended (false): a "keep the size" button outside this card waits. */
  onStartingChange?: (starting: boolean) => void;
  className?: string;
  /** Inside a dialog whose title already names the change: no heading of its own. */
  headless?: boolean;
  /**
   * Grow the disk at the size it has (Grow disk on the machine card, the
   * lane's Computer tab and Settings › DAEX Cloud): the disk picker up front,
   * no size to pick. Its owner switches it (`CloudTierChangeDialog`).
   */
  diskOnly?: boolean;
  /** Disk only: "Pick a bigger size" turns the card into the size change (the owner sets `diskOnly` false). */
  onShowSizes?: (() => void) | null;
  /** The size shown is of the other kind, so the change is a move: the dialog around the card says it in its title. */
  onMoveChange?: (move: boolean) => void;
}) {
  // What it may change to, and the size it has now even where new computers can't pick that one: it is where the picker
  // starts, and a disk can still grow at it.
  const sizes = useMemo(
    () => cloudAllSizes(cloudCatalogOf(account)).filter((tier) => tier.offered || tier.id === facts.fromSizeId),
    [account, facts.fromSizeId],
  );
  const words = cloudUnitWords(account);
  const [picked, setPicked] = useState<CloudSizeId | null>(facts.toSizeId);
  const diskMode = diskOnly;
  const [busy, setBusy] = useState<CloudLaneTierTiming | null>(null);
  // Only shown and honored when a turn is running (or unknown on an awake box).
  const [stopTurn, setStopTurn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chatScope = useChatRuntimeScope();
  const sessionPin = request?.chatPin ?? chatScope.homeBinding;
  const cloudIndex = useAdeCloudLaneComputers();
  const retainedSlices = useRetainedCrossMachineSlices();
  const targetMachineKey = useMemo(() => {
    const targetInstanceId = facts.instanceId.trim().toLowerCase();
    const matchedCloud = cloudIndex.cloudComputers.find((entry) => entry.instanceId.toLowerCase() === targetInstanceId)
      ?? cloudIndex.computers.find((entry) => entry.instanceId.toLowerCase() === targetInstanceId)
      ?? null;
    return matchedCloud?.machineKey ?? null;
  }, [cloudIndex.cloudComputers, cloudIndex.computers, facts.instanceId]);
  const pinMatchesTarget = useMemo(
    () => bindingMatchesCloudTarget({
      binding: sessionPin,
      targetInstanceId: facts.instanceId,
      targetMachineKey,
      retainedSlices,
    }),
    [facts.instanceId, retainedSlices, sessionPin, targetMachineKey],
  );
  const directPinSessions = useSessionsForPin(pinMatchesTarget ? sessionPin : null);
  const requestedSession = useCrossMachineSessionById(pinMatchesTarget ? (request?.chatSessionId ?? null) : null);
  const resolvedSessions = useMemo(
    () => collectCloudTargetSessions({
      targetInstanceId: facts.instanceId,
      targetMachineKey,
      pinMatchesTarget,
      directPinSessions,
      retainedSlices,
    }),
    [directPinSessions, facts.instanceId, pinMatchesTarget, retainedSlices, targetMachineKey],
  );
  const turnState = resolveCloudTierTurnState({
    resting: computer?.resting === true,
    pinSessions: resolvedSessions,
    requestedSession,
  });
  const effectiveTiming = resolveCloudTierTiming(turnState, stopTurn);
  const from = sizes.find((tier) => tier.id === facts.fromSizeId) ?? null;
  const fromShape: CloudTierShape | null = computer?.type != null && computer.memoryGb != null
    ? { type: computer.type, cpu: computer.cpu ?? null, memoryGb: computer.memoryGb }
    : from;
  const fromType = computer?.type ? cloudTierKindOf(computer.type) : from?.type ?? null;
  // Until the person steps, the picker shows the size it has; at one the catalog doesn't list, the nearest of its kind.
  const startSize = useMemo(() => {
    if (from || !computer) return from;
    const kinds = cloudSizeKinds(sizes);
    const kind = kinds.find((entry) => entry.type === fromType) ?? kinds[0];
    return kind ? cloudSizeInKind(kind, { memoryGb: computer.memoryGb ?? 0 }) : null;
  }, [computer, from, fromType, sizes]);
  // A disk-only grow stays at the size it has: the same size with a bigger disk is the server's disk grow.
  const to = diskMode ? from : sizes.find((tier) => tier.id === picked) ?? (pickable ? startSize : null);
  const move = Boolean(fromType && to && fromType !== to.type);
  const changed = to != null && to.id !== facts.fromSizeId;
  useEffect(() => { onMoveChange?.(move); }, [move, onMoveChange]);
  const lessMemory = to && changed ? cloudMemoryDownText(fromShape?.memoryGb, to) : null;
  const available = cloudLaneChangesAvailable();
  const leftMilli = hoursLeftOf(account);
  // A borrowed computer pays the full price, ads or not.
  const adsView = cloudPricingOf(account) && !computer?.cloudChatRunner ? cloudAdsViewOf(account) : null;
  // The price paid now, like the picker's and the time left: with ads while they are on.
  const atNow = <T extends CloudTier>(tier: T): T => ({ ...tier, multiplierMilli: cloudTierRateNowMilli(tier, adsView) });
  const withAds = [from, to].some((tier) => tier != null && atNow(tier).multiplierMilli !== tier.multiplierMilli);
  const hours = hoursText(leftMilli, to, words, adsView);
  /** The price after the change and now; null before the account's own is read. */
  const rateChange = account && to ? `${cloudTierChangeRateText(from && atNow(from), atNow(to), words)}${withAds ? ", with ads" : ""}` : null;
  const cantRun = to && move ? tierChangeCantRun(to) : null;
  const warningText = { color: noticeTone("warning").text };
  const currentDiskGb = computer?.diskGb ?? null;
  // A size this computer's disk or files don't fit is refused, so it can't be started.
  const refusalOf = (tier: CloudTier) => tierChangeRefusal({ to: tier, computer, from: fromShape });
  const refusal = to ? refusalOf(to) : null;
  const diskFits = refusal == null;
  // The picker says a refusal itself.
  const diskLine = !to || !changed ? null : !refusal ? tierChangeDiskLine({ to, move, currentGb: currentDiskGb }) : pickable ? null : refusal;
  const diskGrow = useMemo(
    () => (to && (diskMode || (changed && !move)) ? tierChangeDiskChoices({ account, to, currentGb: currentDiskGb }) : { choices: [], why: null }),
    [account, changed, currentDiskGb, diskMode, move, to],
  );
  // The disk to grow to with the resize: none until the person picks one (a disk-only grow starts at the next step).
  const [growTo, setGrowTo] = useState<number | null>(null);
  const growDiskGb = growTo != null && diskGrow.choices.includes(growTo) ? growTo : diskMode ? diskGrow.choices[0] ?? null : null;
  // A bigger disk can shorten how long the computer may go unused: said before the grow, not after.
  const idleNote = account && currentDiskGb != null && growDiskGb != null ? idleDaysAfterGrowSentence(account.plan, currentDiskGb, growDiskGb) : null;
  // An agent's request can show before the computer is read: until then nobody knows whether the size fits it.
  const reading = !pickable && !diskMode && computer == null;
  // Something to start: a new size, or (disk only) a bigger disk at this size.
  const startable = diskMode ? growDiskGb != null : changed && !reading;
  const android = to && changed && fromType !== to.type
    ? tierChangeAndroidNote({ account, to, computer: computer ?? { diskGb: null, usedGb: null } })
    : null;

  /** The question before a move is open: another press never asks it twice. */
  const asking = useRef(false);
  // The question before a move leaves with the card (another window answered the request).
  const mounted = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    mounted.current = controller;
    return () => controller.abort();
  }, []);

  const start = async (timing: CloudLaneTierTiming) => {
    if (!to || !startable || !diskFits || notNowBusy || asking.current) return;
    if (move) {
      asking.current = true;
      const confirmed = await confirmDialog({
        title: `Delete this computer and move ${facts.laneName} to ${cloudSizeShortLabel(to)}?`,
        message: tierChangeMoveLoses(to),
        children: (
          <dl className="adecl-tier-facts adecl-move-facts">
            <dt>New size</dt><dd>{cloudSizeShortLabel(to)} ({cloudTierShapeLabel(to)})</dd>
            {lessMemory ? (<><dt>Memory</dt><dd style={warningText}>{lessMemory}</dd></>) : null}
            {cantRun ? (<><dt>Loses</dt><dd style={warningText}>{cantRun}</dd></>) : null}
            {rateChange ? (<><dt>Price</dt><dd>{rateChange}</dd></>) : null}
          </dl>
        ),
        confirmLabel: "Move and delete it",
        cancelLabel: "Go back",
        destructive: true,
        signal: mounted.current?.signal,
      }).finally(() => { asking.current = false; });
      if (!confirmed) return;
    }
    setBusy(timing);
    onStartingChange?.(true);
    setError(null);
    try {
      const job = await changeCloudLaneTier({
        instanceId: facts.instanceId,
        sizeId: to.id,
        timing,
        diskGb: growDiskGb,
        requestId: request?.requestId ?? null,
        requestedByChat: request?.chatSessionId ?? null,
        requestedByChatPin: request?.chatPin ?? null,
      });
      onStarted?.(job);
    } catch (startError) {
      setError(ipcErrorMessage(startError) || `${BRAND.NAME} couldn't ${diskMode ? "grow the disk" : "change the size"}. Try again in a moment.`);
    } finally {
      setBusy(null);
      onStartingChange?.(false);
    }
  };

  const title = diskMode
    ? `Grow the disk of ${facts.laneName}`
    : !to || !changed
    ? `Change the size of ${facts.laneName}`
    : move ? `Move ${facts.laneName} to ${cloudSizeWithArticle(cloudSizeShortLabel(to))} computer?` : `Change ${facts.laneName} to ${cloudSizeShortLabel(to)}?`;
  const startVerb = move && to ? `Move to ${cloudSizeShortLabel(to)}` : "Change size";
  const startLabel = diskMode
    ? (growDiskGb ? `Grow to ${growDiskGb} GB` : "Grow disk")
    : turnState === "busy" && !stopTurn
      ? `${move ? "Move" : "Change size"} when the turn ends`
      : turnState === "unknown" ? startVerb : `${startVerb} now`;

  return (
    <div className={cn("adecl-tier", className)} data-cloud-tier-card={request?.requestId ?? "person"}>
      {headless ? null : (
        <div className="adecl-tier-head">
          <span className="adecl-tier-mark" aria-hidden><CloudMark size={14} bold /></span>
          <b>{title}</b>
        </div>
      )}

      {diskMode ? (
        <DiskOnlyFacts
          to={to}
          read={computer != null}
          resting={computer?.resting === true}
          currentDiskGb={currentDiskGb}
          choices={diskGrow.choices}
          growDiskGb={growDiskGb}
          idleNote={idleNote}
          onGrowTo={setGrowTo}
          onSizes={onShowSizes ?? null}
        />
      ) : null}

      {pickable && !diskMode ? (
        <div className="adecl-tier-cards">
          <CloudSizeStepper
            tiers={sizes}
            value={to?.id ?? null}
            onPick={setPicked}
            leftMilli={leftMilli}
            words={words}
            // A borrowed computer's prices too are the account's: only the ads don't lower them.
            priced={cloudPricingOf(account) ? { view: adsView } : null}
            markId={facts.fromSizeId}
            refusalOf={refusalOf}
            // Not before the list says what the computer is now.
            disabled={to == null}
          />
        </div>
      ) : null}

      {to && !diskMode && (changed || !pickable) ? (
        <div className="adecl-tier-path" aria-label={`From ${from ? cloudSizeShortLabel(from) : "its size"} to ${cloudSizeShortLabel(to)}`}>
          <span className="adecl-tier-size">
            {from ? <CloudSizeIcon tier={from.id} size={16} /> : null}
            {from ? cloudSizeShortLabel(from) : "Now"}
          </span>
          <span className="adecl-tier-arrow" aria-hidden><ArrowRight size={12} /></span>
          <span className="adecl-tier-size" data-to="true">
            <CloudSizeIcon tier={to.id} size={16} />
            {cloudSizeShortLabel(to)}
          </span>
          {/* The picker above says the new rate; here only what it is now. No price before the account's own is read. */}
          <span className="adecl-tier-rate kit-num" data-face="ui">
            {!account ? null : !pickable ? rateChange
              : from ? `${words.hourly(atNow(from).multiplierMilli / 1000)} now` : null}
          </span>
        </div>
      ) : null}

      {changed && !diskMode ? (
        <dl className="adecl-tier-facts">
          {facts.reason ? (<><dt>Why</dt><dd>{facts.reason}</dd></>) : null}
          {lessMemory ? (<><dt>Memory</dt><dd style={warningText}>{lessMemory}</dd></>) : null}
          {cantRun ? (<><dt>Loses</dt><dd style={warningText}>{cantRun}</dd></>) : null}
          {hours && !pickable ? (<><dt>{words.Noun}</dt><dd>{hours}</dd></>) : null}
          {diskLine || diskGrow.choices.length || diskGrow.why ? (
            <>
              <dt>Disk</dt>
              <dd style={diskFits ? undefined : warningText}>
                {diskLine}
                {diskGrow.choices.length ? (
                  <label className="adecl-tier-grow">
                    <input
                      type="checkbox"
                      checked={growDiskGb != null}
                      onChange={(event) => setGrowTo(event.target.checked ? diskGrow.choices[0]! : null)}
                    />
                    <span>Grow it now to</span>
                    <select
                      className="kit-input"
                      data-size="sm"
                      aria-label="New disk size"
                      value={growDiskGb ?? diskGrow.choices[0]}
                      onChange={(event) => setGrowTo(Number(event.target.value))}
                    >
                      {diskGrow.choices.map((gb) => <option key={gb} value={gb}>{gb} GB</option>)}
                    </select>
                  </label>
                ) : diskGrow.why ? <span className="adecl-tier-sub">{diskGrow.why}</span> : null}
              </dd>
            </>
          ) : null}
          {android ? (<><dt>Android</dt><dd style={android.fits ? undefined : warningText}>{android.sentence}</dd></>) : null}
          {idleNote ? (<><dt>If unused</dt><dd>{idleNote}</dd></>) : null}
          <dt>{move ? "Move" : "Wait"}</dt>
          <dd>
            {to && move ? <span style={warningText}>{tierChangeMoveLoses(to)} </span> : null}
            {tierChangeWaitText(move)}{growDiskGb ? " Growing the disk adds a few minutes." : ""}
          </dd>
        </dl>
      ) : null}

      {error ? (
        <Banner
          layout="inline"
          style={{ marginTop: 6 }}
          model={{
            id: "cloud-tier-change-error",
            tone: "error",
            title: error,
            report: { surface: "cloud_tier_change" },
            dismiss: { onDismiss: () => setError(null) },
          }}
        />
      ) : null}
      {!reading ? null : unread?.why === "unreachable" ? (
        <Banner
          layout="inline"
          style={{ marginTop: 6 }}
          model={{
            id: "cloud-tier-change-unread",
            // Not an error: that one can be closed, and "Try again" is the only way on.
            tone: "warning",
            title: `${BRAND.NAME} can't reach ${BRAND.CLOUD_NAME} from here right now.`,
            detail: "The change can start once it has read this computer.",
            actions: [{ label: "Try again", onClick: unread.onReadAgain }],
          }}
        />
      ) : (
        <p className="adecl-muted" role="status">
          {unread ? `${BRAND.NAME} can't find this computer on ${BRAND.CLOUD_NAME} any more.` : `${BRAND.NAME} is reading this computer first.`}
        </p>
      )}
      {!available ? <p className="adecl-muted">{CLOUD_LANE_LIFE_UNAVAILABLE}</p> : null}

      <div className="adecl-tier-actions">
        {startable && turnState !== "idle" ? (
          <label className="adecl-tier-now-check">
            <input type="checkbox" checked={stopTurn} onChange={(event) => setStopTurn(event.target.checked)} />
            <span>{turnState === "busy" ? "Stop the running turn and do it now" : "Stop any running turn and do it now"}</span>
          </label>
        ) : <span />}
        <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={busy != null || notNowBusy} onClick={onNotNow}>{notNowLabel}</button>
        <button type="button" className={cn("kit-btn", move ? "adecl-btn-move" : "adecl-btn-sky")} data-size="sm" disabled={!startable || !available || !diskFits || busy != null || notNowBusy} onClick={() => void start(effectiveTiming)}>
          {busy ? "Starting…" : startLabel}
        </button>
      </div>
    </div>
  );
}

/**
 * A disk-only grow's facts: the disk now, the size it grows to (the size's
 * steps, up to its maximum), and what the restart does. At the maximum, a
 * bigger size is the way, and the link goes to the sizes.
 */
function DiskOnlyFacts({
  to,
  read,
  resting,
  currentDiskGb,
  choices,
  growDiskGb,
  idleNote,
  onGrowTo,
  onSizes,
}: {
  to: CloudTier | null;
  /** The computer list has answered for this computer. */
  read: boolean;
  resting: boolean;
  currentDiskGb: number | null;
  choices: readonly number[];
  growDiskGb: number | null;
  /** How much sooner the idle cleanup comes with the disk picked, when it does. */
  idleNote: string | null;
  onGrowTo: (gb: number) => void;
  onSizes: (() => void) | null;
}) {
  // The list read hasn't answered yet, it gave no disk size, or the catalog doesn't list this computer's size: nothing to pick.
  if (!read) return <p className="adecl-muted" role="status">Reading its disk…</p>;
  if (currentDiskGb == null) return <p className="adecl-muted">{BRAND.CLOUD_NAME} didn&apos;t say how big this computer&apos;s disk is, so {BRAND.NAME} can&apos;t grow it here.</p>;
  if (!to) return <p className="adecl-muted">{BRAND.NAME} can&apos;t tell this computer&apos;s size, so it can&apos;t grow the disk here.</p>;
  return (
    <dl className="adecl-tier-facts">
      <dt>Disk</dt>
      <dd>
        {growDiskGb != null ? (
          <label className="adecl-tier-grow">
            <span>{currentDiskGb} GB now. Grow it to</span>
            <select
              className="kit-input"
              data-size="sm"
              aria-label="New disk size"
              value={growDiskGb}
              onChange={(event) => onGrowTo(Number(event.target.value))}
            >
              {choices.map((gb) => <option key={gb} value={gb}>{gb} GB</option>)}
            </select>
          </label>
        ) : (
          <span>{currentDiskGb} GB, the most {cloudSizeShortLabel(to)} holds.{onSizes ? " A bigger size holds more." : ""}</span>
        )}
        {onSizes ? (
          <button type="button" className="kit-btn kit-btn-ghost adecl-tier-sizes-link" data-size="sm" onClick={onSizes}>
            {choices.length ? "Pick a bigger size instead" : "Pick a bigger size"}
          </button>
        ) : null}
      </dd>
      {idleNote ? (<><dt>If unused</dt><dd>{idleNote}</dd></>) : null}
      <dt>Wait</dt><dd>{tierChangeDiskOnlyWait(resting)}</dd>
    </dl>
  );
}
