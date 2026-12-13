import { useMemo, useState } from "react";
import { ArrowRight } from "@phosphor-icons/react";
import { cloudCatalogOf, cloudHoursLeftMilli, type CloudAccountState } from "../../../shared/adeCloud";
import type { CloudLaneJobSnapshot, CloudLaneTierTiming } from "../../../shared/cloudLaneLife";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { cloudTierChangeRateText, cloudTierHoldsDisk, cloudTierHoursOnText, cloudTiers, type CloudTier, type CloudTierId } from "../../../shared/cloudTiers";
import { cloudUnitWords, type CloudUnitWords } from "../../../shared/cloudUnitWords";
import { cloudAdsViewOf, cloudPricingOf, cloudTierRateNowMilli, type CloudAdsView } from "../../../shared/cloudAdPriceWords";
import { ipcErrorMessage } from "../../lib/format";
import { CloudMark, CloudSizeIcon } from "../remoteTargets/cloudBrand";
import { CloudSizeCards } from "../settings/cloudDashboard/CloudSizeCards";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { noticeTone } from "../ui/notice/noticeTones";
import { CLOUD_LANE_LIFE_UNAVAILABLE, changeCloudLaneTier, cloudLaneChangesAvailable } from "./cloudLaneActions";
import { tierChangeAndroidNote, tierChangeDiskChoices, tierChangeDiskLine, type TierChangeComputer } from "./cloudTierChangeFacts";
import "./cloudLane.css";
import { BRAND } from "../../../shared/brand";

/**
 * The one tier-change card: what changes, why, the new rate, what the hours
 * left mean at that size, and the wait. "Change size" starts once the
 * agent finishes its turn, or at once with "Stop the running turn and do it
 * now" ticked; "Not now" leaves the size as it is.
 *
 * The same card serves a person's change (Settings › ADE Cloud, the chat's
 * ADE Cloud chip), with the four sizes to pick from, and an agent's request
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
  fromSizeId: CloudTierId | null;
  /** An agent's request names the size; a person picks it on the card. */
  toSizeId: CloudTierId | null;
  /** The agent's reason, in its words; null for a person's change. */
  reason: string | null;
};

/** How long a change takes, as the person reads it. A move makes a new computer and copies the lane. */
function waitText(move: boolean): string {
  return move
    ? "About 5 to 10 minutes: a new computer gets the lane's files, then the old one goes. Your files and chats stay."
    : "About 2 minutes: the computer restarts at the new size. Your files and chats stay.";
}

/**
 * What a disk-only grow does: the size change's job saves the chats, grows the
 * disk and starts the computer (a sleeping one too: the person's click wakes it).
 */
function diskOnlyWait(resting: boolean): string {
  return resting
    ? `A few minutes: ${BRAND.NAME} wakes the computer, grows the disk and starts it again, and it uses credits while it is on. A disk can't shrink later.`
    : `A few minutes: ${BRAND.NAME} saves the chats, grows the disk and starts again. Chats and agent CLIs that were working continue after it; a command running in a terminal stops. A disk can't shrink later.`;
}

/** The hours left, the plan's and the earned ones (as the ADE Cloud page counts them); null before the account is read. */
function hoursLeftOf(account: CloudAccountState | null): number | null {
  return account?.hours ? cloudHoursLeftMilli(account) : null;
}

/** How long the credits last on the new size, at its price now (with ads while ads are on, as Settings counts it). */
function hoursText(leftMilli: number | null, tier: CloudTier | null, words: CloudUnitWords, view: CloudAdsView | null): string | null {
  return leftMilli == null || !tier ? null : cloudTierHoursOnText({ ...tier, multiplierMilli: cloudTierRateNowMilli(tier, view) }, leftMilli, words);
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
  className,
  headless = false,
  computer = null,
  diskOnly = false,
  onShowSizes,
}: {
  facts: CloudTierChangeFacts;
  account: CloudAccountState | null;
  /** The lane's computer's disk, for what the change does to it; null before the list is read. */
  computer?: TierChangeComputer | null;
  /** A person's change: the four sizes show and the person picks one. */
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
}) {
  const tiers = useMemo(() => cloudTiers(cloudCatalogOf(account)), [account]);
  const words = cloudUnitWords(account);
  const [picked, setPicked] = useState<CloudTierId | null>(facts.toSizeId);
  const diskMode = diskOnly;
  const [busy, setBusy] = useState<CloudLaneTierTiming | null>(null);
  // One action: by default the change starts once the agent finishes its turn.
  const [stopTurn, setStopTurn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const from = tiers.find((tier) => tier.id === facts.fromSizeId) ?? null;
  // A disk-only grow stays at the size it has: the same size with a bigger disk is the server's disk grow.
  const to = tiers.find((tier) => tier.id === (diskMode ? facts.fromSizeId : picked)) ?? null;
  const move = Boolean(from && to && from.type !== to.type);
  const changed = to != null && to.id !== facts.fromSizeId;
  const available = cloudLaneChangesAvailable();
  const leftMilli = hoursLeftOf(account);
  const hours = hoursText(leftMilli, to, words, cloudPricingOf(account) ? cloudAdsViewOf(account) : null);
  const currentDiskGb = computer?.diskGb ?? null;
  // A disk never shrinks: a size whose cap is below it is refused, so it can't be started.
  const diskFits = !to || cloudTierHoldsDisk(to, currentDiskGb);
  const diskLine = to && changed ? tierChangeDiskLine({ to, move, currentGb: currentDiskGb }) : null;
  const diskGrow = useMemo(
    () => (to && (diskMode || (changed && !move)) ? tierChangeDiskChoices({ account, to, currentGb: currentDiskGb }) : { choices: [], why: null }),
    [account, changed, currentDiskGb, diskMode, move, to],
  );
  // The disk to grow to with the resize: none until the person picks one (a disk-only grow starts at the next step).
  const [growTo, setGrowTo] = useState<number | null>(null);
  const growDiskGb = growTo != null && diskGrow.choices.includes(growTo) ? growTo : diskMode ? diskGrow.choices[0] ?? null : null;
  // Something to start: a new size, or (disk only) a bigger disk at this size.
  const startable = diskMode ? growDiskGb != null : changed;
  const android = to && changed && from?.type !== to.type
    ? tierChangeAndroidNote({ account, to, computer: computer ?? { diskGb: null, usedGb: null } })
    : null;

  const start = async (timing: CloudLaneTierTiming) => {
    if (!to || !startable || !diskFits) return;
    setBusy(timing);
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
    }
  };

  const title = diskMode
    ? `Grow the disk of ${facts.laneName}`
    : !to || !changed
    ? `Change the size of ${facts.laneName}`
    : move ? `Move ${facts.laneName} to a ${to.label} computer?` : `Change ${facts.laneName} to ${to.label}?`;
  const startLabel = diskMode ? (growDiskGb ? `Grow to ${growDiskGb} GB` : "Grow disk") : move ? "Move it" : "Change size";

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
          onGrowTo={setGrowTo}
          onSizes={onShowSizes ?? null}
        />
      ) : null}

      {pickable && !diskMode ? (
        <div className="adecl-tier-cards">
          <CloudSizeCards
            tiers={tiers}
            picked={picked}
            onPick={setPicked}
            leftMilli={leftMilli}
            markId={facts.fromSizeId}
            markLabel="Now"
            ariaLabel="New size"
            words={words}
            currentDiskGb={currentDiskGb}
          />
        </div>
      ) : null}

      {to && !diskMode ? (
        <div className="adecl-tier-path" aria-label={`From ${from?.label ?? "its size"} to ${to.label}`}>
          <span className="adecl-tier-size">
            {from ? <CloudSizeIcon tier={from.id} size={16} /> : null}
            {from?.label ?? "Now"}
          </span>
          <span className="adecl-tier-arrow" aria-hidden><ArrowRight size={12} /></span>
          <span className="adecl-tier-size" data-to="true">
            <CloudSizeIcon tier={to.id} size={16} />
            {to.label}
          </span>
          <span className="adecl-tier-rate kit-num">
            {cloudTierChangeRateText(from, to, words)}
          </span>
        </div>
      ) : null}

      {changed && !diskMode ? (
        <dl className="adecl-tier-facts">
          {facts.reason ? (<><dt>Why</dt><dd>{facts.reason}</dd></>) : null}
          {hours ? (<><dt>{words.Noun}</dt><dd>{hours}</dd></>) : null}
          {diskLine || diskGrow.choices.length || diskGrow.why ? (
            <>
              <dt>Disk</dt>
              <dd style={diskFits ? undefined : { color: noticeTone("warning").text }}>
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
          {android ? (<><dt>Android</dt><dd style={android.fits ? undefined : { color: noticeTone("warning").text }}>{android.sentence}</dd></>) : null}
          <dt>Wait</dt><dd>{waitText(move)}{growDiskGb ? " Growing the disk adds a few minutes." : ""}</dd>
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
      {!available ? <p className="adecl-muted">{CLOUD_LANE_LIFE_UNAVAILABLE}</p> : null}

      <div className="adecl-tier-actions">
        {startable && !computer?.resting ? (
          <label className="adecl-tier-now-check">
            <input type="checkbox" checked={stopTurn} onChange={(event) => setStopTurn(event.target.checked)} />
            <span>Stop the running turn and do it now</span>
          </label>
        ) : <span />}
        <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled={busy != null || notNowBusy} onClick={onNotNow}>{notNowLabel}</button>
        <button type="button" className="kit-btn adecl-btn-sky" data-size="sm" disabled={!startable || !available || !diskFits || busy != null} onClick={() => void start(stopTurn ? "now" : "idle")}>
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
  onGrowTo: (gb: number) => void;
  onSizes: (() => void) | null;
}) {
  // The list read hasn't answered yet, it gave no disk size, or this computer's size isn't one of the four: nothing to pick.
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
          <span>{currentDiskGb} GB, the most {to.label} holds.{onSizes ? " A bigger size holds more." : ""}</span>
        )}
        {onSizes ? (
          <button type="button" className="kit-btn kit-btn-ghost adecl-tier-sizes-link" data-size="sm" onClick={onSizes}>
            {choices.length ? "Pick a bigger size instead" : "Pick a bigger size"}
          </button>
        ) : null}
      </dd>
      <dt>Wait</dt><dd>{diskOnlyWait(resting)}</dd>
    </dl>
  );
}
